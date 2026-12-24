// End-to-end test of the in-browser engine against the mock Deriv server (tests/mock_deriv.py):
// sign-in, status, market data, analysis, backtest, validation, execution + settlement, gates.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const PY = process.env.PYTHON || `${ROOT}.venv/Scripts/python.exe`
const PORT = 8790 + Math.floor(Math.random() * 100)
let mock, api, CONFIG, testing, restUrl

before(async () => {
  mock = spawn(PY, ['-m', 'tests.mock_deriv', '--port', String(PORT), '--candle-seconds', '0.3'], { cwd: ROOT })
  await new Promise((resolve, reject) => {
    mock.stdout.on('data', (d) => {
      const rest = String(d).match(/mock REST on (\S+)/)
      if (rest) restUrl = rest[1]
      if (String(d).includes('mock Deriv on')) resolve()
    })
    mock.on('exit', (c) => reject(new Error(`mock exited ${c}`)))
    setTimeout(() => reject(new Error('mock did not start')), 15000)
  })
  const m = await import('../src/engine/local-api.js')
  ;({ localApi: api, CONFIG, __testing: testing } = m)
  CONFIG.restUrl = restUrl
})

after(async () => { try { await api('/auth/logout', { method: 'POST' }) } catch { /* ignore */ } mock?.kill() })

const call = (path, method = 'GET', body) => api(path, { method, body })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('unauthenticated calls are rejected', async () => {
  await assert.rejects(call('/status'), (e) => e.status === 401)
  assert.equal((await call('/site')).static, true)
})

test('the Python-server build still reads its Deriv redirect address', async () => {
  const { readOAuthRedirect } = await import('../src/credentials.js')
  assert.deepEqual(readOAuthRedirect('?acct1=CR1&token1=a1-abcdefgh&cur1=usd&acct2=VRTC2&token2=a1-zyxwvuts&cur2=usd'),
    [{ loginid: 'CR1', token: 'a1-abcdefgh', currency: 'usd' }, { loginid: 'VRTC2', token: 'a1-zyxwvuts', currency: 'usd' }])
  assert.deepEqual(readOAuthRedirect('?hi=1'), [])
})

test('token pasting is gone: only a "Log in with Deriv" access token signs in', async () => {
  const site = await call('/site')
  assert.equal(site.oauth_ready, false); assert.equal(site.oauth_app_id, ''); assert.equal('app_id' in site, false)
  await assert.rejects(call('/site/app-id', 'PUT', { app_id: 'x1' }), (e) => e.status === 404)
  await assert.rejects(call('/auth/deriv', 'POST', { accounts: [{ token: 'pat_otis' }], app_id: 'app1' }), (e) => e.status === 401 && /log in with Deriv/.test(e.message))
  await assert.rejects(call('/site/oauth-app-id', 'PUT', { app_id: 'not an id!' }), (e) => e.status === 400)
  await assert.rejects(call('/status'), (e) => e.status === 401)
})

test('sign-in explains a wrong app id or a refused login', async () => {
  const tok = { access_token: 'oat_otis' }
  await assert.rejects(call('/auth/deriv', 'POST', tok), (e) => e.status === 400 && /no Deriv app id/.test(e.message))
  await assert.rejects(call('/auth/deriv', 'POST', { ...tok, app_id: '1089' }), (e) => e.status === 401 && /does not accept app id "1089"/.test(e.message))
  await assert.rejects(call('/auth/deriv', 'POST', { ...tok, app_id: 'otistradesetup' }), (e) => e.status === 401 && /looks like the app's name/.test(e.message))
  await assert.rejects(call('/auth/deriv', 'POST', { access_token: 'nonsense', app_id: 'oauthApp123' }), (e) => e.status === 401 && /Deriv refused the login/.test(e.message))
  await call('/site/oauth-app-id', 'PUT', { app_id: null })
  await assert.rejects(call('/status'), (e) => e.status === 401)
})

const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) } }

/** Plays the user's part on Deriv's login page: follow the authorize URL, come back with ?code&state. */
async function derivLogin(url, user) {
  const r = await fetch(`${url}&login_as=${user}`, { redirect: 'manual' })
  assert.equal(r.status, 302)
  return new URL(r.headers.get('location'))
}

test('"Log in with Deriv": OAuth code + PKCE exchanged in the browser, then trading accounts', async () => {
  const oauth = await import('../src/oauth.js')
  Object.assign(oauth.OAUTH, { authorizeUrl: `${restUrl}/oauth2/auth`, tokenUrl: `${restUrl}/oauth2/token` })
  const redirect = 'https://otistrade.online/'
  assert.equal((await call('/site')).oauth_ready, false)
  await assert.rejects(oauth.authorizeUrl({ clientId: '', redirect, storage: memoryStorage() }), /no Deriv app id/)
  assert.deepEqual(await call('/site/oauth-app-id', 'PUT', { app_id: 'oauthApp123' }), { oauth_app_id: 'oauthApp123', oauth_ready: true })

  // the URL carries a PKCE challenge, never the verifier
  const storage = memoryStorage()
  const url = await oauth.authorizeUrl({ clientId: 'oauthApp123', redirect, storage })
  const q = new URL(url).searchParams
  assert.equal(q.get('client_id'), 'oauthApp123'); assert.equal(q.get('redirect_uri'), redirect)
  assert.equal(q.get('code_challenge_method'), 'S256'); assert.equal(q.get('scope'), 'trade')
  const pending = JSON.parse(storage.getItem('ot:oauth_pending'))
  assert.equal(q.get('code_challenge'), await oauth.codeChallenge(pending.verifier))
  assert.ok(!url.includes(pending.verifier))
  assert.equal(new URL(await oauth.authorizeUrl({ clientId: 'x', redirect, storage: memoryStorage(), signup: true })).searchParams.get('prompt'), 'registration')

  const back = await derivLogin(url, 'otis')
  assert.equal(back.origin + back.pathname, redirect)
  const cb = oauth.readCallback(back.search)
  const t = await oauth.finishLogin(cb, { storage })
  assert.match(t.accessToken, /^oat_/); assert.equal(t.clientId, 'oauthApp123'); assert.ok(t.expiresAt > Date.now())
  assert.equal(storage.getItem('ot:oauth_pending'), null)                                  // verifier is single use
  await assert.rejects(oauth.finishLogin(cb, { storage }), /not from this browser/)       // replay fails

  const r = await call('/auth/deriv', 'POST', { access_token: t.accessToken, expires_at: t.expiresAt, app_id: t.clientId })
  assert.equal(r.user.accounts.length, 2)
  assert.ok(r.user.accounts.find((a) => a.loginid === r.user.active_loginid).is_virtual)   // demo first
  const s = await call('/status')
  assert.equal(s.health.authorized, true); assert.equal(s.health.is_virtual, true); assert.ok(s.balance > 0)
  await call('/auth/logout', 'POST')
})

test('OAuth return trips that must be refused', async () => {
  const oauth = await import('../src/oauth.js')
  const redirect = 'https://otistrade.online/'
  assert.equal(oauth.readCallback('?foo=1'), null)
  await assert.rejects(oauth.finishLogin(oauth.readCallback('?error=access_denied&error_description=User+cancelled'), { storage: memoryStorage() }), /User cancelled/)
  // forged state (login CSRF)
  let storage = memoryStorage()
  let back = await derivLogin(await oauth.authorizeUrl({ clientId: 'oauthApp123', redirect, storage }), 'otis')
  await assert.rejects(oauth.finishLogin({ ...oauth.readCallback(back.search), state: 'attacker' }, { storage }), /not from this browser/)
  // too slow
  storage = memoryStorage()
  back = await derivLogin(await oauth.authorizeUrl({ clientId: 'oauthApp123', redirect, storage }), 'otis')
  await assert.rejects(oauth.finishLogin(oauth.readCallback(back.search), { storage, now: Date.now() + 11 * 60 * 1000 }), /too long/)
  // a stolen code is useless without this browser's verifier
  storage = memoryStorage()
  back = await derivLogin(await oauth.authorizeUrl({ clientId: 'oauthApp123', redirect, storage }), 'otis')
  const p = JSON.parse(storage.getItem('ot:oauth_pending')); p.verifier = 'guessed-verifier-guessed-verifier-123'
  storage.setItem('ot:oauth_pending', JSON.stringify(p))
  await assert.rejects(oauth.finishLogin(oauth.readCallback(back.search), { storage }), /PKCE verification failed/)
})

test('an expired "Log in with Deriv" session signs out', async () => {
  await call('/auth/deriv', 'POST', { access_token: 'oat_otis', expires_at: Date.now() + 1500 })
  assert.equal((await call('/status')).health.authorized, true)
  await sleep(1700)
  await assert.rejects(call('/status'), (e) => e.status === 401)
})

test('a Deriv login with only a demo account trades on demo', async () => {
  const r = await call('/auth/deriv', 'POST', { access_token: 'oat_demoonly-user', app_id: 'oauthApp123' })
  assert.equal(r.user.accounts.length, 1)
  const s = await call('/status')
  assert.equal(s.health.authorized, true)
  assert.ok(s.balance > 0)
  assert.deepEqual(s.trading_permission, [true, 'demo account'])
  await call('/auth/logout', 'POST')
})

test('one Deriv login covers demo and real; demo is the default', async () => {
  const r = await call('/auth/deriv', 'POST', { access_token: 'oat_otis' })   // app id remembered
  assert.equal(r.user.accounts.length, 2)
  assert.ok(r.user.accounts.find((a) => a.loginid === r.user.active_loginid).is_virtual)
  const s = await call('/status')
  assert.equal(s.health.authorized, true)
  assert.equal(s.health.is_virtual, true)
  assert.ok(s.balance > 0)
  assert.deepEqual(s.trading_permission, [true, 'demo account'])
})

test('market data, analysis and bots', async () => {
  assert.ok((await call('/markets/symbols')).length > 0)
  const c = await call('/markets/candles?symbol=R_100&granularity=60&count=300')
  assert.equal(c.length, 300)
  const a = await call('/markets/analysis?symbol=R_100&granularity=60')
  assert.ok(a.regime.name && Object.keys(a.signals).length === 6 && a.indicators.rsi !== undefined)
  const bots = await call('/bots')
  assert.equal(bots.length, 7)
  assert.equal((await call('/strategies')).length, 6)
  const d = await call('/dashboard')
  assert.ok(d.risk.limits && d.stats)
})

test('backtest runs on Deriv history', async () => {
  const r = await call('/backtest', 'POST', { strategies: ['trend', 'breakout'], symbol: 'R_50', granularity: 60, days: 1,
    contract: { family: 'rise_fall', duration_bars: 3, payout_ratio: 0.9 } })
  assert.ok(r.bars >= 1000)
  assert.ok(r.results.trend.stats && r.results.breakout.stats)
  const wf = await call('/backtest', 'POST', { strategies: ['scalping'], symbol: 'R_50', granularity: 60, days: 1, walk_forward: true, folds: 2 })
  assert.ok('passed_validation' in wf.results.scalping)
})

test('walk-forward validation stores a version and feeds calibration', async () => {
  const v = await call('/bots/breakout/validate', 'POST', { days: 1, folds: 2, optimise: false, symbol: 'R_25', overrides: { granularity: 60 } })
  assert.ok(['proposed', 'rejected'].includes(v.status))
  const b = await call('/bots/breakout')
  assert.ok(b.versions.some((x) => x.version === v.version))
  if (v.status === 'rejected') await assert.rejects(call(`/bots/breakout/deploy/${v.version}`, 'POST'), (e) => e.status === 400)
  const cal = await call('/analytics/calibration')
  if (v.oos_stats.trades) assert.ok(cal.calibration.breakout.samples > 0)
})

test('execution: order recorded before buy, settles, no duplicates', async () => {
  const r = await testing.runtime()
  const req = { bot_id: 'trend', symbol: 'R_100', direction: 'UP', contract: { family: 'rise_fall', duration: 1, duration_unit: 'm' },
    confidence: 80, signal_id: 999001, payout_assumption: 0.9 }
  const res = await r.exe.execute(req)
  assert.equal(res.status, 'BOUGHT', res.message)
  assert.equal((await r.exe.execute(req)).status, 'DUPLICATE')
  const order = r.store.where('orders', (o) => o.coid === res.coid)[0]
  assert.equal(order.status, 'BOUGHT')
  for (let i = 0; i < 40 && r.store.where('trades', (t) => t.contract_id === res.contract_id)[0].status === 'open'; i++) await sleep(150)
  const t = r.store.where('trades', (x) => x.contract_id === res.contract_id)[0]
  assert.ok(['won', 'lost'].includes(t.status))
  const perf = await call('/analytics/performance')
  assert.equal(perf.equity_curve.length, 1)
  assert.equal((await call('/trades')).length, 1)
})

test('manual trades: placed by hand on demo, then on real after switching accounts', async () => {
  const bad = (b, re) => assert.rejects(call('/trades/manual', 'POST', { symbol: 'R_50', direction: 'UP', stake: 1, duration: 5, duration_unit: 't', ...b }), (e) => e.status === 400 && re.test(e.message))
  await bad({ direction: 'SIDEWAYS' }, /Rise or Fall/)
  await bad({ stake: 0 }, /stake/)
  await bad({ duration: 99, duration_unit: 't' }, /duration/)
  await bad({ stake: 1e6 }, /max stake/)
  const demo = await call('/trades/manual', 'POST', { symbol: 'R_50', direction: 'UP', stake: 2, duration: 5, duration_unit: 't' })
  assert.equal(demo.status, 'BOUGHT'); assert.ok(demo.contract_id)
  const t = (await call('/trades')).find((x) => String(x.contract_id) === String(demo.contract_id))
  assert.equal(t.bot_id, 'manual'); assert.equal(t.stake, 2); assert.equal(t.is_virtual, true)
  const order = (await call('/orders')).find((o) => o.coid === demo.coid)
  assert.equal(order.status, 'BOUGHT'); assert.equal(order.request.contract_type, 'CALL'); assert.equal(order.request.duration_unit, 't')

  const s = await call('/status')
  const real = s.user.accounts.find((a) => !a.is_virtual)
  await call('/account/switch', 'POST', { loginid: real.loginid })
  const s2 = await call('/status')
  assert.equal(s2.health.is_virtual, false); assert.equal(s2.health.loginid, real.loginid)
  assert.equal(s2.trading_permission[0], false)                       // bots still need explicit real-money authorization
  const live = await call('/trades/manual', 'POST', { symbol: 'R_25', direction: 'DOWN', stake: 1, duration: 1, duration_unit: 'm' })
  assert.equal(live.status, 'BOUGHT')                                  // a trade the user places by hand goes through
  assert.equal((await call('/trades')).find((x) => String(x.contract_id) === String(live.contract_id)).is_virtual, false)
  await call('/account/switch', 'POST', { loginid: s.user.accounts.find((a) => a.is_virtual).loginid })
  assert.equal((await call('/status')).health.is_virtual, true)
})

test('emergency stop blocks trading and bots', async () => {
  await call('/emergency-stop', 'POST')
  await assert.rejects(call('/bots/trend/start', 'POST'), (e) => e.status === 409)
  const r = await testing.runtime()
  assert.equal((await r.exe.execute({ bot_id: 'trend', symbol: 'R_75', direction: 'UP', contract: {}, signal_id: 999002 })).status, 'BLOCKED')
  await call('/emergency-stop', 'DELETE')
  const b = await call('/bots/trend/start', 'POST')
  assert.equal(b.running, true)
  await call('/bots/trend/stop', 'POST')
})

test('risk settings are validated', async () => {
  await assert.rejects(call('/risk', 'PUT', { risk_pct_per_trade: 20 }), (e) => e.status === 400)
  assert.equal((await call('/risk', 'PUT', { max_open_trades: 2 })).max_open_trades, 2)
})

test('real account needs explicit authorization', async () => {
  const s = await call('/status')
  const real = s.user.accounts.find((a) => !a.is_virtual)
  await call('/account/switch', 'POST', { loginid: real.loginid })
  const s2 = await call('/status')
  assert.equal(s2.health.is_virtual, false)
  assert.equal(s2.trading_permission[0], false)
  await assert.rejects(call('/mode', 'PUT', { mode: 'full' }), (e) => e.status === 400)
  await assert.rejects(call('/deriv/authorize-real', 'POST', { loginid: real.loginid, confirmation: 'yes' }), (e) => e.status === 400)
  await call('/deriv/authorize-real', 'POST', { loginid: real.loginid, confirmation: 'I ACCEPT REAL MONEY RISK' })
  assert.equal((await call('/status')).trading_permission[0], true)
  await call('/deriv/authorize-real', 'DELETE')
})

test('statistics cover only the active account', async () => {
  const s = await call('/status'), trades = await call('/trades')
  const mine = trades.filter((t) => t.loginid === s.user.active_loginid && t.status !== 'open').length
  assert.ok(trades.every((t) => t.loginid) && trades.length > mine)
  assert.equal((await call('/dashboard')).stats.trades, mine)
})

test('backup and restore: no login inside, bots stay stopped, foreign files refused', async () => {
  const b = JSON.parse(JSON.stringify(await call('/data/export'))), n = (await call('/trades')).length
  assert.ok(n > 0 && !JSON.stringify(b).includes('oat_'))
  await assert.rejects(call('/data/import', 'POST', { hello: 1 }), (e) => e.status === 400)
  await assert.rejects(call('/data/import', 'POST', { ...b, user: 'deriv:other' }), (e) => e.status === 400 && /different/.test(e.message))
  const r = await testing.runtime()
  for (let i = 0; i < 60 && r.exe.openTrades().length; i++) { await r.exe.pollOpen(); await sleep(200) }
  r.store.setKv('real_trading_authorization', null)
  b.data['kv:real_trading_authorization'] = { authorized: true, loginid: r.sess.active_loginid }
  assert.equal((await call('/data/import', 'POST', b)).trades, n)
  assert.equal(r.store.kv('real_trading_authorization'), null)            // a file can never authorize real money
  assert.ok((await call('/bots')).every((x) => !x.enabled && !x.running))
})

test('only one tab runs the engine', { skip: !globalThis.navigator?.locks && 'no Web Locks in this Node' }, async () => {
  await call('/auth/logout', 'POST')
  let free
  await new Promise((got) => { navigator.locks.request('ot:engine', () => new Promise((f) => { free = f; got() })) })   // "another tab"
  await call('/auth/deriv', 'POST', { access_token: 'oat_otis' })
  await assert.rejects(call('/status'), (e) => e.status === 409 && /another tab/.test(e.message))
  free()
  assert.equal((await call('/status')).health.authorized, true)
})

test('sign out clears the session', async () => {
  await call('/auth/logout', 'POST')
  await assert.rejects(call('/status'), (e) => e.status === 401)
})
