// Integration tests: start server.mjs on a free loopback port with a throwaway data dir
// and drive it over HTTP, the way orcad and a browser do. Run: npm test (node --test).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PASSWORD = 'correct horse battery staple'
const b64 = (b) => Buffer.from(b).toString('base64url')
const sha = (v) => createHash('sha256').update(v).digest()

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function startAuth(extraEnv = {}) {
  const port = await freePort()
  const dataDir = mkdtempSync(join(tmpdir(), 'orca-auth-test-'))
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, PORT: String(port), AUTH_ISSUER: base, OWNER_PASSWORD: PASSWORD, AUTH_DATA_DIR: dataDir, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  for (let i = 0; i < 100 && !output.includes('listening'); i++) await new Promise((r) => setTimeout(r, 50))
  assert.match(output, /listening/, output)
  return {
    base,
    output: () => output,
    stop: () => {
      child.kill()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

let auth
before(async () => {
  auth = await startAuth({ SERVER_SIGN_IN_INTERVAL_S: '1' })
})
after(() => auth.stop())

const post = (path, body, token) =>
  fetch(`${auth.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  })
const form = (path, fields) => fetch(`${auth.base}${path}`, { method: 'POST', body: new URLSearchParams(fields) })
const VERIFY = '/v1/desktop/auth/server-sign-in/verify'

function pkce() {
  const verifier = b64(randomBytes(32))
  return {
    verifier,
    body: {
      clientId: 'orca-server',
      scope: 'openid profile email offline_access',
      codeChallenge: b64(sha(verifier)),
      codeChallengeMethod: 'S256',
      state: b64(randomBytes(32)),
      nonce: b64(randomBytes(32)),
      localProfileId: 'default',
      machineLabel: 'dev-dsk2',
      machinePlatform: 'linux'
    }
  }
}

async function startRequest(overrides = {}) {
  const flow = pkce()
  Object.assign(flow.body, overrides)
  const res = await post('/v1/server-sign-in/requests', flow.body)
  assert.equal(res.status, 201)
  return { ...flow, request: await res.json() }
}

const poll = async ({ requestId, claimToken }) => {
  const res = await post('/v1/server-sign-in/requests/poll', { requestId, claimToken })
  return { status: res.status, body: await res.json() }
}
const approve = (requestId, password = PASSWORD) => form(VERIFY, { request: requestId, action: 'approve', password })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('the client probe finds the server client and nothing else', async () => {
  assert.equal((await fetch(`${auth.base}/v1/desktop/auth/clients/orca-server`)).status, 200)
  assert.equal((await fetch(`${auth.base}/v1/desktop/auth/clients/orca-desktop`)).status, 200)
  assert.equal((await fetch(`${auth.base}/v1/desktop/auth/clients/someone-else`)).status, 404)
  assert.equal((await fetch(`${auth.base}/v1/desktop/auth/clients/%E0%A4%A`)).status, 404)
})

test('a request answers in the shape orcad checks', async () => {
  const { request } = await startRequest()
  assert.match(request.requestId, /^[A-Za-z0-9_-]{22}$/)
  assert.match(request.claimToken, /^[A-Za-z0-9_-]{43}$/)
  assert.match(request.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  const link = new URL(request.verificationUrl)
  assert.equal(link.origin, auth.base)
  assert.equal(link.pathname, VERIFY)
  assert.equal(request.intervalSeconds, 1)
  assert.equal(request.expiresInSeconds, 600)
})

test('a request with account-move context is accepted', async () => {
  await startRequest({ previousUserId: 'owner', previousEmail: 'a@b.c', linkOwnerUserIds: ['owner'], linkedBotNames: ['bot'] })
})

test('bad requests are refused with 400', async () => {
  for (const override of [
    { clientId: 'orca-desktop' },
    { codeChallengeMethod: 'plain' },
    { codeChallenge: 'short' },
    { state: '' },
    { nonce: 7 },
    { localProfileId: undefined },
    { machinePlatform: 'beos' },
    { linkedBotNames: 'not-a-list' }
  ]) {
    const { body } = pkce()
    const res = await post('/v1/server-sign-in/requests', { ...body, ...override })
    assert.equal(res.status, 400, JSON.stringify(override))
  }
})

test('a wrong claim token looks exactly like an unknown request', async () => {
  const { request } = await startRequest()
  const wrong = await poll({ requestId: request.requestId, claimToken: b64(randomBytes(32)) })
  const unknown = await poll({ requestId: b64(randomBytes(16)), claimToken: request.claimToken })
  const missing = await poll({})
  assert.deepEqual(wrong, { status: 404, body: { error: 'unknown_request' } })
  assert.deepEqual(unknown, wrong)
  assert.deepEqual(missing, wrong)
  const close = await post('/v1/server-sign-in/requests/close', { requestId: request.requestId, claimToken: 'nope' })
  assert.equal(close.status, 404)
  assert.equal((await poll(request)).body.status, 'pending')
})

test('polling faster than the interval gets slow_down with a longer interval', async () => {
  const { request } = await startRequest()
  assert.deepEqual((await poll(request)).body, { status: 'pending' })
  assert.deepEqual((await poll(request)).body, { status: 'slow_down', intervalSeconds: 6 })
  await sleep(1100)
  assert.deepEqual((await poll(request)).body, { status: 'slow_down', intervalSeconds: 11 })
})

test('approve: password, then the code exchanges once, with PKCE, for the owner', async () => {
  const { request, verifier, body } = await startRequest()
  const page = await fetch(request.verificationUrl)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes(request.userCode))
  assert.ok(html.includes('dev-dsk2'))
  assert.ok(!html.includes(request.claimToken))

  const wrong = await approve(request.requestId, 'not the password')
  assert.equal(wrong.status, 401)
  assert.deepEqual((await poll(request)).body, { status: 'pending' })

  assert.equal((await approve(request.requestId)).status, 200)
  // Approved requests cannot be answered again.
  assert.equal((await form(VERIFY, { request: request.requestId, action: 'deny' })).status, 404)

  const { status, body: answer } = await poll(request)
  assert.equal(status, 200)
  assert.equal(answer.status, 'approved')
  assert.match(answer.code, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(answer.redirectUri, request.verificationUrl)
  assert.deepEqual((await poll(request)).body, answer, 'a lost answer can be fetched again')

  const exchange = {
    code: answer.code,
    codeVerifier: verifier,
    nonce: body.nonce,
    redirectUri: answer.redirectUri,
    state: body.state,
    localProfileId: body.localProfileId
  }
  const session = await post('/v1/desktop/auth/session', exchange)
  assert.equal(session.status, 200)
  const tokens = await session.json()
  assert.equal(tokens.cloud.userId, 'owner')
  assert.equal(tokens.capabilities.flags['relay.use'], true)

  assert.equal((await post('/v1/desktop/auth/session', exchange)).status, 400, 'code is single use')
  assert.equal((await poll(request)).status, 404, 'request is finished once the code is spent')

  const refreshed = await (await post('/v1/desktop/auth/refresh', { refreshToken: tokens.refreshToken })).json()
  assert.equal(refreshed.cloud.cloudProfileId, tokens.cloud.cloudProfileId)

  const publicKey = randomBytes(32)
  const relay = await post(
    '/v1/desktop/auth/relay-token',
    { relayHostId: b64(sha(publicKey)).slice(0, 16), hostPublicKeyB64: publicKey.toString('base64') },
    refreshed.accessToken
  )
  assert.equal(relay.status, 200)
  const { relayToken } = await relay.json()
  const claims = JSON.parse(Buffer.from(relayToken.split('.')[1], 'base64url').toString())
  assert.equal(claims.sub, 'owner')
  assert.equal(claims.aud, 'orca-relay')

  const logs = auth.output()
  for (const secret of [request.claimToken, answer.code, tokens.accessToken, tokens.refreshToken, relayToken]) {
    assert.ok(!logs.includes(secret), 'secrets never reach the log')
  }
})

test('the exchange refuses a wrong verifier, redirectUri, state or nonce, and burns the code', async () => {
  for (const tamper of ['codeVerifier', 'redirectUri', 'state', 'nonce']) {
    const { request, verifier, body } = await startRequest()
    await approve(request.requestId)
    const { body: answer } = await poll(request)
    const exchange = {
      code: answer.code,
      codeVerifier: verifier,
      nonce: body.nonce,
      redirectUri: answer.redirectUri,
      state: body.state
    }
    exchange[tamper] = tamper === 'redirectUri' ? 'http://127.0.0.1:1/auth/callback' : b64(randomBytes(32))
    assert.equal((await post('/v1/desktop/auth/session', exchange)).status, 400, tamper)
    exchange[tamper] = { codeVerifier: verifier, redirectUri: answer.redirectUri, state: body.state, nonce: body.nonce }[tamper]
    assert.equal((await post('/v1/desktop/auth/session', exchange)).status, 400, `${tamper}: code was burned`)
    assert.deepEqual((await poll(request)).body, { status: 'expired' })
  }
})

test('deny and close', async () => {
  const denied = await startRequest()
  assert.equal((await form(VERIFY, { request: denied.request.requestId, action: 'deny' })).status, 200)
  assert.deepEqual((await poll(denied.request)).body, { status: 'denied' })
  assert.equal((await approve(denied.request.requestId)).status, 404)

  const closed = await startRequest()
  const res = await post('/v1/server-sign-in/requests/close', {
    requestId: closed.request.requestId,
    claimToken: closed.request.claimToken
  })
  assert.equal(res.status, 200)
  assert.equal((await poll(closed.request)).status, 404)
  assert.equal((await fetch(closed.request.verificationUrl)).status, 404)
})

test('typing the user code finds the request; wrong codes are throttled', async () => {
  const { request } = await startRequest()
  const form0 = await fetch(`${auth.base}${VERIFY}`)
  assert.equal(form0.status, 200)
  const found = await form(VERIFY, { action: 'lookup', user_code: request.userCode.toLowerCase() })
  assert.equal(found.status, 200)
  assert.ok((await found.text()).includes(`value="${request.requestId}"`))

  const misses = await Promise.all(
    Array.from({ length: 10 }, () => form(VERIFY, { action: 'lookup', user_code: 'ZZZZ-ZZZZ' }))
  )
  assert.ok(misses.every((r) => r.status === 404))
  assert.equal((await form(VERIFY, { action: 'lookup', user_code: request.userCode })).status, 429)
})

test('requests expire after expiresInSeconds', async () => {
  const short = await startAuth({ SERVER_SIGN_IN_TTL_S: '1', SERVER_SIGN_IN_INTERVAL_S: '1' })
  try {
    const res = await fetch(`${short.base}/v1/server-sign-in/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(pkce().body)
    })
    const request = await res.json()
    assert.equal(request.expiresInSeconds, 1)
    await sleep(1200)
    const answer = await fetch(`${short.base}/v1/server-sign-in/requests/poll`, {
      method: 'POST',
      body: JSON.stringify({ requestId: request.requestId, claimToken: request.claimToken })
    })
    assert.deepEqual(await answer.json(), { status: 'expired' })
    assert.equal((await fetch(request.verificationUrl)).status, 404)
    const late = await fetch(`${short.base}${VERIFY}`, {
      method: 'POST',
      body: new URLSearchParams({ request: request.requestId, action: 'approve', password: PASSWORD })
    })
    assert.equal(late.status, 404)
  } finally {
    short.stop()
  }
})

test('the desktop sign-in still works', async () => {
  const verifier = b64(randomBytes(32))
  const params = {
    client_id: 'orca-desktop',
    redirect_uri: 'http://127.0.0.1:55555/auth/callback',
    state: b64(randomBytes(16)),
    nonce: b64(randomBytes(16)),
    code_challenge: b64(sha(verifier)),
    local_profile_id: 'desk'
  }
  const login = await fetch(`${auth.base}/v1/desktop/auth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ ...params, action: 'login', password: PASSWORD })
  })
  assert.equal(login.status, 302)
  const code = new URL(login.headers.get('location')).searchParams.get('code')
  const session = await post('/v1/desktop/auth/session', {
    code,
    codeVerifier: verifier,
    nonce: params.nonce,
    redirectUri: params.redirect_uri,
    state: params.state
  })
  assert.equal(session.status, 200)
})
