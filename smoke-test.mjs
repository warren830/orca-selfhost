// End-to-end check of a deployed relay, the way the Orca desktop drives it:
// PKCE sign-in -> session -> refresh -> relay-token -> headless server sign-in (request ->
// browser approval -> poll -> session -> relay-token) -> /v1/assign -> host control WebSocket upgrade.
// Usage: node smoke-test.mjs https://dxxxx.cloudfront.net <owner-password>
// Borrows `ws` from the Orca checkout that build-artifacts.sh uses (ORCA_DIR, default ~/code/orca).
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'

const orcaDir = process.env.ORCA_DIR ?? `${homedir()}/code/orca`
const require = createRequire(`${orcaDir}/cloud/apps/relay/package.json`)
const WebSocket = require('ws')

const [base, password] = process.argv.slice(2)
if (!base || !password) throw new Error('usage: node smoke-test.mjs <base-url> <owner-password>')

const b64 = (b) => Buffer.from(b).toString('base64url')
const sha = (v) => createHash('sha256').update(v).digest()
let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}
const timed = async (fn) => {
  const t = performance.now()
  const value = await fn()
  return [value, Math.round(performance.now() - t)]
}
const post = (path, body, token) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  })
// An error page (e.g. a CloudFront 502) should fail its check, not crash the run.
const json = (res) => res.json().catch(() => ({}))

const verifier = b64(randomBytes(32))
const state = b64(randomBytes(16))
const nonce = b64(randomBytes(16))
const redirect = 'http://127.0.0.1:55555/auth/callback'
const params = {
  client_id: 'orca-desktop', redirect_uri: redirect, state, nonce,
  code_challenge: b64(sha(verifier)), local_profile_id: 'smoke-test'
}

const [page, pageMs] = await timed(() =>
  fetch(`${base}/v1/desktop/auth/authorize?${new URLSearchParams({ ...params, response_type: 'code', code_challenge_method: 'S256', scope: 'openid' })}`))
check('authorize page', page.status === 200, `${page.status}, ${pageMs}ms`)

const login = await fetch(`${base}/v1/desktop/auth/authorize`, {
  method: 'POST', redirect: 'manual',
  body: new URLSearchParams({ ...params, action: 'login', password })
})
const location = login.headers.get('location')
check('password login redirects to loopback', login.status === 302 && location?.startsWith(redirect), String(login.status))
const code = location && new URL(location).searchParams.get('code')

const session = await json(await post('/v1/desktop/auth/session',
  { code, codeVerifier: verifier, nonce, redirectUri: redirect, state, localProfileId: 'smoke-test' }))
check('session exchange', Boolean(session.accessToken) && session.capabilities?.flags?.['relay.use'] === true)

const refreshed = await json(await post('/v1/desktop/auth/refresh', { refreshToken: session.refreshToken }))
check('refresh keeps identity', refreshed.cloud?.cloudProfileId === session.cloud?.cloudProfileId)

const publicKey = randomBytes(32)
const relayHostId = b64(sha(publicKey)).slice(0, 16)
const tokenResponse = await post('/v1/desktop/auth/relay-token',
  { relayHostId, hostPublicKeyB64: publicKey.toString('base64') }, refreshed.accessToken)
const { relayToken } = await json(tokenResponse)
check('relay token minted', tokenResponse.status === 200 && Boolean(relayToken), String(tokenResponse.status))

const [assign, assignMs] = await timed(() => post('/v1/assign', { v: 1, relayHostId, reconnect: true }, relayToken))
const assignment = await json(assign)
check('director assignment', assign.status === 200 && assignment.cellUrl === base, `${assign.status}, ${assignMs}ms, cell ${assignment.cellUrl}`)

// Headless server sign-in (`orca auth login` on a machine without a browser):
// probe -> request -> owner approves in the browser -> poll -> same session exchange.
const probe = await fetch(`${base}/v1/desktop/auth/clients/orca-server`)
check('server sign-in client probe', probe.status === 200, String(probe.status))

const serverVerifier = b64(randomBytes(32))
const serverFlow = {
  clientId: 'orca-server', scope: 'openid profile email offline_access',
  codeChallenge: b64(sha(serverVerifier)), codeChallengeMethod: 'S256',
  state: b64(randomBytes(32)), nonce: b64(randomBytes(32)), localProfileId: 'smoke-test-server',
  machineLabel: 'smoke-test', machinePlatform: 'linux'
}
const started = await post('/v1/server-sign-in/requests', serverFlow)
const signInRequest = await json(started)
check('server sign-in request',
  (started.status === 200 || started.status === 201) &&
  /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(signInRequest.userCode ?? '') &&
  String(signInRequest.verificationUrl).startsWith(`${base}/`), String(started.status))

const claim = { requestId: signInRequest.requestId, claimToken: signInRequest.claimToken }
const approvalPage = signInRequest.verificationUrl ? await fetch(signInRequest.verificationUrl) : null
const approved = await fetch(`${base}/v1/desktop/auth/server-sign-in/verify`, {
  method: 'POST', body: new URLSearchParams({ request: claim.requestId ?? '', action: 'approve', password })
})
const pollAnswer = await json(await post('/v1/server-sign-in/requests/poll', claim))
check('server sign-in approved in the browser',
  approvalPage?.status === 200 && approved.status === 200 && pollAnswer.status === 'approved' && Boolean(pollAnswer.code),
  `page ${approvalPage?.status}, approve ${approved.status}, poll ${pollAnswer.status}`)

const serverSession = await json(await post('/v1/desktop/auth/session', {
  code: pollAnswer.code, codeVerifier: serverVerifier, nonce: serverFlow.nonce,
  redirectUri: pollAnswer.redirectUri, state: serverFlow.state, localProfileId: serverFlow.localProfileId
}))
check('server sign-in session exchange', Boolean(serverSession.accessToken))

const serverKey = randomBytes(32)
const serverRelayToken = await post('/v1/desktop/auth/relay-token',
  { relayHostId: b64(sha(serverKey)).slice(0, 16), hostPublicKeyB64: serverKey.toString('base64') },
  serverSession.accessToken)
check('relay token for a server-signed-in host', serverRelayToken.status === 200, String(serverRelayToken.status))

const admin = await fetch(`${base}/v1/admin/drain`, { method: 'POST' })
check('admin routes blocked at the edge', admin.status === 404, String(admin.status))

const rejected = await post('/v1/assign', { v: 1, relayHostId }, refreshed.accessToken)
check('relay rejects non-relay tokens', rejected.status === 401, String(rejected.status))

// A real host would now send its signed hello; opening the socket proves the upgrade
// survives CloudFront with the Authorization header intact.
await new Promise((resolve) => {
  const started = performance.now()
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/host/control`, {
    headers: { authorization: `Bearer ${relayToken}` }
  })
  ws.once('open', () => {
    check('host control WebSocket upgrade through CloudFront', true, `${Math.round(performance.now() - started)}ms`)
    ws.close()
    resolve()
  })
  ws.once('unexpected-response', (_req, res) => {
    check('host control WebSocket upgrade through CloudFront', false, `HTTP ${res.statusCode}`)
    resolve()
  })
  ws.once('error', (error) => {
    check('host control WebSocket upgrade through CloudFront', false, error.message)
    resolve()
  })
})

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
