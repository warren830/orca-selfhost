// Minimal single-user stand-in for the private Orca Cloud desktop auth API.
// It implements just enough of /v1/desktop/auth/* (and /v1/server-sign-in/* for headless
// `orca auth login`) for Orca to sign in and mint relay host-control tokens for a self-hosted relay.
import { createServer } from 'node:http'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SignJWT, jwtVerify, generateKeyPair, exportJWK, importJWK } from 'jose'

const env = process.env
const PORT = Number(env.PORT ?? 8787)
// Loopback unless told otherwise; the host's systemd unit opens it to the private subnet.
const HOST = env.HOST ?? '127.0.0.1'
const ISSUER = required('AUTH_ISSUER').replace(/\/$/, '')
const CLIENT_ID = env.AUTH_CLIENT_ID ?? 'orca-desktop'
// Headless `orca auth login`; must match the server's ORCA_CLOUD_SERVER_CLIENT_ID if it sets one.
const SERVER_CLIENT_ID = env.AUTH_SERVER_CLIENT_ID ?? 'orca-server'
const OWNER_EMAIL = env.OWNER_EMAIL ?? 'owner@localhost'
const OWNER_PASSWORD = required('OWNER_PASSWORD')
const DATA_DIR = env.AUTH_DATA_DIR ?? './data'
const ACCESS_TTL_S = 12 * 3600
const REFRESH_TTL_S = 365 * 24 * 3600
const RELAY_TOKEN_TTL_S = 15 * 60
const CODE_TTL_MS = 5 * 60_000
const SERVER_SIGN_IN_TTL_S = Number(env.SERVER_SIGN_IN_TTL_S ?? 600)
const SERVER_SIGN_IN_INTERVAL_S = Number(env.SERVER_SIGN_IN_INTERVAL_S ?? 5)
const USER_ID = 'owner'

for (const [name, value] of [['SERVER_SIGN_IN_TTL_S', SERVER_SIGN_IN_TTL_S], ['SERVER_SIGN_IN_INTERVAL_S', SERVER_SIGN_IN_INTERVAL_S]]) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
}
if (OWNER_PASSWORD.length < 12) throw new Error('OWNER_PASSWORD must be at least 12 characters')

function required(name) {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

// ---------- keys (generated once, persisted in DATA_DIR) ----------
mkdirSync(DATA_DIR, { recursive: true })
const relayKeyPath = join(DATA_DIR, 'relay-signing-key.json')
const sessionSecretPath = join(DATA_DIR, 'session-secret')

if (!existsSync(relayKeyPath)) {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const jwk = await exportJWK(privateKey)
  jwk.kid = randomBytes(8).toString('hex')
  writeFileSync(relayKeyPath, JSON.stringify(jwk), { mode: 0o600 })
}
if (!existsSync(sessionSecretPath)) {
  writeFileSync(sessionSecretPath, randomBytes(48).toString('base64url'), { mode: 0o600 })
}
const relayPrivateJwk = JSON.parse(readFileSync(relayKeyPath, 'utf8'))
const relayPrivateKey = await importJWK(relayPrivateJwk, 'ES256')
const { d: _d, ...relayPublicJwk } = relayPrivateJwk
const jwks = { keys: [{ ...relayPublicJwk, use: 'sig', alg: 'ES256' }] }
const sessionSecret = new TextEncoder().encode(readFileSync(sessionSecretPath, 'utf8').trim())

// ---------- helpers ----------
const sha256 = (value) => createHash('sha256').update(value).digest()
const b64url = (buf) => Buffer.from(buf).toString('base64url')
const nowS = () => Math.floor(Date.now() / 1000)

function sameSecret(a, b) {
  return timingSafeEqual(sha256(a), sha256(b))
}

function profileIdFor(localProfileId) {
  return `p-${b64url(sha256(String(localProfileId ?? 'default'))).slice(0, 16)}`
}

async function signSessionToken(typ, prof, ttl) {
  return new SignJWT({ typ, prof })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER_ID)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(nowS() + ttl)
    .setJti(b64url(randomBytes(12)))
    .sign(sessionSecret)
}

async function verifySessionToken(token, typ) {
  try {
    const { payload } = await jwtVerify(token, sessionSecret, { issuer: ISSUER, algorithms: ['HS256'] })
    return payload.typ === typ && payload.sub === USER_ID && typeof payload.prof === 'string' ? payload : null
  } catch {
    return null
  }
}

function cloudSummary(prof) {
  return { cloudProfileId: prof, userId: USER_ID, email: OWNER_EMAIL, displayName: 'Owner' }
}

const capabilities = () => ({ flags: { 'relay.use': true }, refreshedAt: Date.now() })

async function sessionResponse(prof) {
  const accessToken = await signSessionToken('access', prof, ACCESS_TTL_S)
  const refreshToken = await signSessionToken('refresh', prof, REFRESH_TTL_S)
  return {
    accessToken,
    refreshToken,
    expiresAt: (nowS() + ACCESS_TTL_S) * 1000,
    cloud: cloudSummary(prof),
    organizations: [],
    capabilities: capabilities()
  }
}

function send(res, status, body, headers = {}) {
  const isString = typeof body === 'string'
  res.writeHead(status, {
    'content-type': isString ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...(isString ? { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' } : {}),
    ...headers
  })
  res.end(isString ? body : JSON.stringify(body))
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJson(req) {
  try {
    const parsed = JSON.parse((await readBody(req)) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if (error.status) throw error
    throw Object.assign(new Error('invalid json'), { status: 400 })
  }
}

async function bearerSession(req) {
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '')
  return match ? verifySessionToken(match[1], 'access') : null
}

function isLoopbackCallback(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/auth/callback'
  } catch {
    return false
  }
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// ---------- authorization codes + login throttle ----------
const pendingCodes = new Map()
let failedLogins = []

function loginThrottled() {
  const cutoff = Date.now() - 15 * 60_000
  failedLogins = failedLogins.filter((t) => t > cutoff)
  return failedLogins.length >= 10
}

setInterval(() => {
  const now = Date.now()
  for (const [code, entry] of pendingCodes) if (entry.expiresAt < now) pendingCodes.delete(code)
  // Keep finished requests a while so a late poll reads expired/denied instead of an unknown request.
  for (const [id, request] of requests) {
    if (request.expiresAt + CODE_TTL_MS < now && !pendingCodes.has(request.code)) dropRequest(id)
  }
}, 60_000).unref()

const AUTHORIZE_FIELDS = ['client_id', 'redirect_uri', 'state', 'nonce', 'code_challenge', 'local_profile_id']

function validateAuthorizeParams(params) {
  if (params.client_id !== CLIENT_ID) return 'unknown client_id'
  if (params.response_type !== undefined && params.response_type !== 'code') return 'unsupported response_type'
  if (params.code_challenge_method !== undefined && params.code_challenge_method !== 'S256')
    return 'unsupported code_challenge_method'
  if (!isLoopbackCallback(params.redirect_uri)) return 'redirect_uri must be a 127.0.0.1 loopback callback'
  if (!params.state || !params.nonce || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge ?? ''))
    return 'missing state, nonce or code_challenge'
  return null
}

function loginPage(params, message = '') {
  const hidden = AUTHORIZE_FIELDS.map(
    (name) => `<input type="hidden" name="${name}" value="${escapeHtml(params[name] ?? '')}">`
  ).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Orca self-hosted sign-in</title>
<style>body{font-family:system-ui;max-width:360px;margin:15vh auto;padding:0 16px}
input[type=password]{width:100%;padding:8px;font-size:16px;box-sizing:border-box}
button{margin-top:12px;padding:8px 16px;font-size:15px}.err{color:#c00}</style></head><body>
<h2>Orca relay sign-in</h2>
${message ? `<p class="err">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/v1/desktop/auth/authorize">${hidden}
<input type="password" name="password" placeholder="Password" autofocus required>
<button type="submit" name="action" value="login">Sign in</button>
<button type="submit" name="action" value="cancel" formnovalidate>Cancel</button></form></body></html>`
}

function redirectTo(res, redirectUri, query) {
  const url = new URL(redirectUri)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  res.writeHead(302, { location: url.toString(), 'cache-control': 'no-store' })
  res.end()
}

// ---------- server sign-in (headless `orca auth login`) ----------
// The server sends a PKCE challenge and gets a request id, a claim token and a user code.
// The owner opens the verification page, checks the code, enters the password and approves;
// the server's next poll gets a one-time code it exchanges at /v1/desktop/auth/session.
const VERIFY_PATH = '/v1/desktop/auth/server-sign-in/verify'
const MACHINE_PLATFORMS = new Set(['macos', 'windows', 'linux'])
// No vowels (no accidental words) and no 0/O, 1/I lookalikes; still within the client's [A-Z0-9].
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789'
const MAX_OPEN_REQUESTS = 20
const SLOW_DOWN_STEP_S = 5
const requests = new Map() // requestId -> request
const requestIdByUserCode = new Map()
const dummyClaimHash = sha256(randomBytes(32))
let failedUserCodes = []

function newUserCode() {
  for (;;) {
    let code = ''
    for (let i = 0; i < 8; i++) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]
    code = `${code.slice(0, 4)}-${code.slice(4)}`
    if (!requestIdByUserCode.has(code)) return code
  }
}

function dropRequest(requestId) {
  const request = requests.get(requestId)
  if (!request) return
  requests.delete(requestId)
  requestIdByUserCode.delete(request.userCode)
  if (request.code) pendingCodes.delete(request.code)
}

// Same answer and the same work whether the id is unknown or the claim token is wrong.
function claimRequest(body) {
  const request = typeof body.requestId === 'string' ? requests.get(body.requestId) : undefined
  const claimHash = sha256(typeof body.claimToken === 'string' ? body.claimToken : '')
  const matches = timingSafeEqual(claimHash, request?.claimHash ?? dummyClaimHash)
  return request && matches ? request : null
}

const optionalString = (value, max) => value === undefined || (typeof value === 'string' && value.length <= max)
const optionalStrings = (value, count, max) =>
  value === undefined || (Array.isArray(value) && value.length <= count && value.every((v) => optionalString(v, max)))

function validateServerSignInRequest(body) {
  if (body.clientId !== SERVER_CLIENT_ID) return 'unknown clientId'
  if (body.codeChallengeMethod !== 'S256') return 'unsupported codeChallengeMethod'
  if (typeof body.codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.codeChallenge))
    return 'invalid codeChallenge'
  for (const name of ['state', 'nonce', 'localProfileId']) {
    if (typeof body[name] !== 'string' || !body[name] || body[name].length > 512) return `invalid ${name}`
  }
  if (!optionalString(body.scope, 512) || !optionalString(body.machineLabel, 256)) return 'invalid scope or machineLabel'
  if (!MACHINE_PLATFORMS.has(body.machinePlatform)) return 'invalid machinePlatform'
  // Account-move context newer servers send; this single-user service only checks the shape.
  if (!optionalString(body.previousUserId, 256) || !optionalString(body.previousEmail, 320)) return 'invalid previous account'
  if (!optionalStrings(body.linkOwnerUserIds, 8, 256) || !optionalStrings(body.linkedBotNames, 5, 256))
    return 'invalid links'
  return null
}

function userCodeThrottled() {
  const cutoff = Date.now() - 15 * 60_000
  failedUserCodes = failedUserCodes.filter((t) => t > cutoff)
  return failedUserCodes.length >= 10
}

function serverSignInPage(title, inner, status = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui;max-width:420px;margin:12vh auto;padding:0 16px}
input[type=password],input[type=text]{width:100%;padding:8px;font-size:16px;box-sizing:border-box}
button{margin-top:12px;padding:8px 16px;font-size:15px}.err{color:#c00}
.code{font:600 28px ui-monospace,monospace;letter-spacing:2px;margin:8px 0}dt{color:#666;margin-top:8px}</style></head><body>
<h2>${escapeHtml(title)}</h2>${status ? `<p class="err">${escapeHtml(status)}</p>` : ''}${inner}</body></html>`
}

function userCodeForm(message = '') {
  return serverSignInPage(
    'Sign in an Orca server',
    `<form method="post" action="${VERIFY_PATH}"><p>Enter the code your server's terminal shows.</p>
<input type="text" name="user_code" placeholder="XXXX-XXXX" autocomplete="off" autocapitalize="characters" autofocus required>
<button type="submit" name="action" value="lookup">Continue</button></form>`,
    message
  )
}

function approvalPage(request, message = '') {
  return serverSignInPage(
    'Sign in an Orca server',
    `<p>A server is asking to sign in to this Orca account. Approve only if you started
<code>orca auth login</code> on it and its terminal shows this code:</p>
<div class="code">${escapeHtml(request.userCode)}</div>
<dl><dt>Machine</dt><dd>${escapeHtml(request.machineLabel || 'unnamed')} (${escapeHtml(request.machinePlatform)})</dd></dl>
<form method="post" action="${VERIFY_PATH}">
<input type="hidden" name="request" value="${escapeHtml(request.id)}">
<input type="password" name="password" placeholder="Password" autofocus required>
<button type="submit" name="action" value="approve">Approve</button>
<button type="submit" name="action" value="deny" formnovalidate>Deny</button></form>`,
    message
  )
}

const finishedPage = (text) => serverSignInPage('Sign in an Orca server', `<p>${escapeHtml(text)}</p>`)

function openRequest(requestId) {
  const request = typeof requestId === 'string' ? requests.get(requestId) : undefined
  return request && request.status === 'pending' && request.expiresAt > Date.now() ? request : null
}

async function handleVerifyPost(req, res) {
  const form = Object.fromEntries(new URLSearchParams(await readBody(req)))
  if (form.action === 'lookup') {
    if (userCodeThrottled()) return send(res, 429, userCodeForm('Too many attempts, try again later.'))
    const userCode = String(form.user_code ?? '').trim().toUpperCase()
    const request = openRequest(requestIdByUserCode.get(userCode))
    if (!request) {
      failedUserCodes.push(Date.now())
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return send(res, 404, userCodeForm('That code is not valid or has expired.'))
    }
    return send(res, 200, approvalPage(request))
  }

  const request = openRequest(form.request)
  if (!request) return send(res, 404, finishedPage('This sign-in request has expired or was already answered.'))
  if (form.action === 'deny') {
    request.status = 'denied'
    return send(res, 200, finishedPage('Denied. The server was not signed in.'))
  }
  if (form.action !== 'approve') return send(res, 400, approvalPage(request))
  if (loginThrottled()) return send(res, 429, approvalPage(request, 'Too many attempts, try again later.'))
  if (!sameSecret(form.password ?? '', OWNER_PASSWORD)) {
    failedLogins.push(Date.now())
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return send(res, 401, approvalPage(request, 'Wrong password.'))
  }
  // The request may have changed while the password check waited.
  if (openRequest(request.id) !== request) {
    return send(res, 404, finishedPage('This sign-in request has expired or was already answered.'))
  }
  const code = b64url(randomBytes(32))
  pendingCodes.set(code, {
    clientId: request.clientId,
    userId: USER_ID,
    requestId: request.id,
    challenge: request.challenge,
    redirectUri: request.redirectUri,
    state: request.state,
    nonce: request.nonce,
    localProfileId: request.localProfileId,
    expiresAt: Date.now() + CODE_TTL_MS
  })
  request.status = 'approved'
  request.code = code
  request.approvedBy = USER_ID
  console.log(`[orca-auth] server sign-in approved for machine ${JSON.stringify(request.machineLabel)}`)
  return send(res, 200, finishedPage('Approved. Go back to the server terminal; it finishes signing in by itself.'))
}

function pollAnswer(request) {
  const now = Date.now()
  if (request.status === 'approved') {
    // Repeat the same code until it is spent or expires, in case an answer was lost in transit.
    return pendingCodes.has(request.code)
      ? { status: 'approved', code: request.code, redirectUri: request.redirectUri }
      : { status: 'expired' }
  }
  if (request.status === 'denied') return { status: 'denied' }
  if (request.expiresAt <= now) return { status: 'expired' }
  const last = request.lastPollAt
  request.lastPollAt = now
  // Allow for timer jitter; a client that keeps its interval never sees slow_down.
  if (last !== undefined && now - last < request.intervalSeconds * 1000 - 500) {
    request.intervalSeconds += SLOW_DOWN_STEP_S
    return { status: 'slow_down', intervalSeconds: request.intervalSeconds }
  }
  return { status: 'pending' }
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url ?? '/', ISSUER)
  const route = `${req.method} ${url.pathname}`

  if (route === 'GET /health') return send(res, 200, { ok: true })
  if (route === 'GET /.well-known/jwks.json') return send(res, 200, jwks)

  if (route === 'GET /v1/desktop/auth/authorize') {
    const params = Object.fromEntries(url.searchParams)
    const problem = validateAuthorizeParams(params)
    if (problem) return send(res, 400, `<p>${escapeHtml(problem)}</p>`)
    return send(res, 200, loginPage(params))
  }

  if (route === 'POST /v1/desktop/auth/authorize') {
    const params = Object.fromEntries(new URLSearchParams(await readBody(req)))
    const problem = validateAuthorizeParams(params)
    if (problem) return send(res, 400, `<p>${escapeHtml(problem)}</p>`)
    if (params.action === 'cancel') {
      return redirectTo(res, params.redirect_uri, { error: 'access_denied', state: params.state })
    }
    if (loginThrottled()) return send(res, 429, loginPage(params, 'Too many attempts, try again later.'))
    if (!sameSecret(params.password ?? '', OWNER_PASSWORD)) {
      failedLogins.push(Date.now())
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return send(res, 401, loginPage(params, 'Wrong password.'))
    }
    const code = b64url(randomBytes(32))
    pendingCodes.set(code, {
      clientId: CLIENT_ID,
      userId: USER_ID,
      challenge: params.code_challenge,
      redirectUri: params.redirect_uri,
      state: params.state,
      nonce: params.nonce,
      localProfileId: params.local_profile_id,
      expiresAt: Date.now() + CODE_TTL_MS
    })
    return redirectTo(res, params.redirect_uri, { code, state: params.state })
  }

  if (route === 'POST /v1/desktop/auth/session') {
    const body = await readJson(req)
    const entry = pendingCodes.get(body.code)
    pendingCodes.delete(body.code)
    const verifierOk =
      entry && typeof body.codeVerifier === 'string' && b64url(sha256(body.codeVerifier)) === entry.challenge
    if (
      !entry ||
      entry.expiresAt < Date.now() ||
      !verifierOk ||
      body.redirectUri !== entry.redirectUri ||
      body.state !== entry.state ||
      body.nonce !== entry.nonce
    ) {
      return send(res, 400, { error: 'invalid_grant' })
    }
    // A server sign-in is finished once its code is spent; later polls get unknown_request.
    if (entry.requestId) dropRequest(entry.requestId)
    return send(res, 200, await sessionResponse(profileIdFor(entry.localProfileId ?? body.localProfileId)))
  }

  if (req.method === 'GET' && url.pathname.startsWith('/v1/desktop/auth/clients/')) {
    let clientId = ''
    try {
      clientId = decodeURIComponent(url.pathname.slice('/v1/desktop/auth/clients/'.length))
    } catch {}
    if (clientId === SERVER_CLIENT_ID) return send(res, 200, { clientId, kind: 'server' })
    if (clientId === CLIENT_ID) return send(res, 200, { clientId, kind: 'desktop' })
    return send(res, 404, { error: 'unknown_client' })
  }

  if (route === 'POST /v1/server-sign-in/requests') {
    const body = await readJson(req)
    const problem = validateServerSignInRequest(body)
    if (problem) return send(res, 400, { error: 'invalid_request', message: problem })
    const now = Date.now()
    const open = [...requests.values()].filter((r) => r.status === 'pending' && r.expiresAt > now).length
    if (open >= MAX_OPEN_REQUESTS) return send(res, 429, { error: 'too_many_requests' })
    const id = b64url(randomBytes(16))
    const claimToken = b64url(randomBytes(32))
    const verificationUrl = `${ISSUER}${VERIFY_PATH}?${new URLSearchParams({ request: id })}`
    const request = {
      id,
      claimHash: sha256(claimToken),
      userCode: newUserCode(),
      clientId: body.clientId,
      challenge: body.codeChallenge,
      state: body.state,
      nonce: body.nonce,
      localProfileId: body.localProfileId,
      machineLabel: body.machineLabel ?? '',
      machinePlatform: body.machinePlatform,
      // Handed back on approval and checked again at the code exchange.
      redirectUri: verificationUrl,
      intervalSeconds: SERVER_SIGN_IN_INTERVAL_S,
      expiresAt: now + SERVER_SIGN_IN_TTL_S * 1000,
      status: 'pending'
    }
    requests.set(id, request)
    requestIdByUserCode.set(request.userCode, id)
    return send(res, 201, {
      requestId: id,
      claimToken,
      userCode: request.userCode,
      verificationUrl,
      intervalSeconds: SERVER_SIGN_IN_INTERVAL_S,
      expiresInSeconds: SERVER_SIGN_IN_TTL_S
    })
  }

  if (route === 'POST /v1/server-sign-in/requests/poll') {
    const request = claimRequest(await readJson(req))
    if (!request) return send(res, 404, { error: 'unknown_request' })
    return send(res, 200, pollAnswer(request))
  }

  if (route === 'POST /v1/server-sign-in/requests/close') {
    const request = claimRequest(await readJson(req))
    if (!request) return send(res, 404, { error: 'unknown_request' })
    dropRequest(request.id)
    return send(res, 200, {})
  }

  if (route === `GET ${VERIFY_PATH}`) {
    const requestId = url.searchParams.get('request')
    if (!requestId) return send(res, 200, userCodeForm())
    const request = openRequest(requestId)
    if (!request) return send(res, 404, finishedPage('This sign-in request has expired or was already answered.'))
    return send(res, 200, approvalPage(request))
  }

  if (route === `POST ${VERIFY_PATH}`) return handleVerifyPost(req, res)

  if (route === 'POST /v1/desktop/auth/refresh') {
    const body = await readJson(req)
    const claims = typeof body.refreshToken === 'string' ? await verifySessionToken(body.refreshToken, 'refresh') : null
    if (!claims) return send(res, 401, { error: 'invalid_grant' })
    return send(res, 200, await sessionResponse(claims.prof))
  }

  if (route === 'POST /v1/desktop/auth/logout') {
    await readBody(req).catch(() => '')
    return send(res, 200, {})
  }

  // Everything below needs a valid access token.
  const session = await bearerSession(req)

  if (route === 'POST /v1/desktop/auth/capabilities' || route === 'POST /v1/desktop/auth/org') {
    if (!session) return send(res, 401, { error: 'unauthorized' })
    return send(res, 200, { cloud: cloudSummary(session.prof), organizations: [], capabilities: capabilities() })
  }

  if (route === 'POST /v1/desktop/auth/profile') {
    if (!session) return send(res, 401, { error: 'unauthorized' })
    return send(res, 200, await sessionResponse(session.prof))
  }

  if (route === 'POST /v1/desktop/auth/relay-token') {
    if (!session) return send(res, 401, { error: 'unauthorized' })
    const body = await readJson(req)
    const relayHostId = String(body.relayHostId ?? '')
    const publicKey = Buffer.from(String(body.hostPublicKeyB64 ?? ''), 'base64')
    // The relay host id is derived from the host key; refuse tokens for an id the caller cannot own.
    if (
      !/^[A-Za-z0-9_-]{16}$/.test(relayHostId) ||
      publicKey.length !== 32 ||
      b64url(sha256(publicKey)).slice(0, 16) !== relayHostId
    ) {
      return send(res, 400, { error: 'invalid_relay_host' })
    }
    const exp = nowS() + RELAY_TOKEN_TTL_S
    const relayToken = await new SignJWT({ prof: session.prof, relayHostId, purpose: 'host-control' })
      .setProtectedHeader({ alg: 'ES256', kid: relayPrivateJwk.kid })
      .setSubject(USER_ID)
      .setIssuer(ISSUER)
      .setAudience('orca-relay')
      .setIssuedAt()
      .setExpirationTime(exp)
      .sign(relayPrivateKey)
    return send(res, 200, { relayToken, expiresAt: exp * 1000 })
  }

  return send(res, 404, { error: 'not_found' })
}

createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (!res.headersSent) send(res, error.status ?? 500, { error: error.status ? error.message : 'internal_error' })
    if (!error.status) console.error('[orca-auth]', error)
  })
}).listen(PORT, HOST, () => console.log(`[orca-auth] listening on ${HOST}:${PORT}, issuer ${ISSUER}`))
