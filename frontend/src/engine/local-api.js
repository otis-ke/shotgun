// In-browser replacement for the Python REST API. The dashboard calls the same paths; each signed-in
// Deriv user gets their own runtime (Deriv connection, feed, bots, risk, execution, memory) inside
// this tab, and all data stays in this browser. Bots trade only while the tab is open.
import { PerformanceMemory } from './ai.js'
import { BotManager, Configs, DEFAULT_BOTS, MarketFeed, botStats, durationBars, wholeCandles } from './bots.js'
import { analyze } from './analysis.js'
import { DerivClient, listAccounts, otpUrl, PUBLIC_WS_URL, REST_URL } from './deriv.js'
import { ExecutionEngine } from './execution.js'
import { computeAll } from './indicators.js'
import { Autopilot } from './autopilot.js'
import { barrierChoices, GROUPS, manualProposal, offered, pointChoices, TYPE_INFO } from './catalogue.js'
import { DigitFeed, DigitTrader } from './digits.js'
import { RiseFallFeed, RiseFallTrader } from './risefall.js'
import { JOBS } from './jobs.js'
import { PAPER_ACCOUNT, PaperClient } from './paper.js'
import { forAccount, RiskManager } from './risk.js'
import { frameFromCandles } from './series.js'
import { getItem, setItem, Store } from './store.js'
import { STRATEGIES } from './strategies.js'

const env = import.meta.env || {}
export const CONFIG = {
  brand: env.VITE_BRAND_NAME || 'Otis Trade',
  tagline: env.VITE_BRAND_TAGLINE || 'Automated trading for Deriv accounts',
  supportEmail: env.VITE_SUPPORT_EMAIL || '',
  appId: env.VITE_DERIV_APP_ID || '',
  restUrl: env.VITE_DERIV_REST_URL || REST_URL,
  publicWsUrl: env.VITE_DERIV_PUBLIC_WS_URL || PUBLIC_WS_URL,
  signupUrl: 'https://deriv.com/signup/',
  affiliate: env.VITE_DERIV_AFFILIATE_TOKEN || '',
}
const REAL_CONFIRM = 'I ACCEPT REAL MONEY RISK'
// Deriv's current API needs an app id from developers.deriv.com with every personal access token
// (legacy app ids such as 1089 are refused). Set at build time (VITE_DERIV_APP_ID) or in the browser.
// "Log in with Deriv" runs on the site owner's OAuth app registered at developers.deriv.com: set once at
// build time (VITE_DERIV_APP_ID) or saved in the browser from the login screen.
const OAUTH_APP_ID_KEY = 'ot:oauth_app_id'
export const oauthAppId = () => String(getItem(OAUTH_APP_ID_KEY) || CONFIG.appId || '')
const cleanAppId = (v) => {
  const id = v == null || v === '' ? null : String(v).trim()
  if (id && !/^[\w-]{1,64}$/.test(id)) fail(400, 'that does not look like a Deriv app id')
  return id
}
const SESSION = 'ot:session'
const now = () => Date.now() / 1000

class HttpError extends Error { constructor(status, message) { super(message); this.status = status } }
const fail = (status, message) => { throw new HttpError(status, message) }

// ---------------- event bus (replaces the server WebSocket) ----------------
const listeners = new Set()
export const bus = { publish: (type, data) => listeners.forEach((fn) => { try { fn({ type, data }) } catch (e) { console.error(e) } }) }
export function localEvents(onMessage, onState) {
  listeners.add(onMessage)
  onState?.(true)
  return () => listeners.delete(onMessage)
}

// ---------------- background jobs ----------------
let worker = null, jobSeq = 0
const jobWaiters = new Map()
function runJob(kind, payload) {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return Promise.resolve().then(() => JOBS[kind](payload))
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => { const w = jobWaiters.get(data.id); jobWaiters.delete(data.id); data.error ? w.reject(new HttpError(400, data.error)) : w.resolve(data.result) }
  }
  const id = ++jobSeq
  return new Promise((resolve, reject) => { jobWaiters.set(id, { resolve, reject }); worker.postMessage({ id, kind, payload }) })
}

// ---------------- runtime per signed-in user ----------------
class Runtime {
  constructor(sess) {
    const acct = sess.accounts.find((a) => a.loginid === sess.active_loginid) || sess.accounts[0]
    this.sess = sess
    this.store = new Store(sess.uid)
    const id = sess.app_id || oauthAppId()
    this.client = sess.paper ? new PaperClient(this.store, CONFIG.publicWsUrl)
      : new DerivClient(() => otpUrl(acct.token, id, acct.loginid, CONFIG.restUrl), { account: acct })
    this.feed = new MarketFeed(this.client)
    this.risk = new RiskManager(this.store, acct.loginid)
    this.memory = new PerformanceMemory(this.store)
    this.configs = new Configs(this.store)
    this.exe = new ExecutionEngine(this.client, this.store, this.risk, this.memory, bus)
    this.bots = new BotManager({ client: this.client, feed: this.feed, exe: this.exe, store: this.store, configs: this.configs, memory: this.memory, bus })
    this.autopilot = new Autopilot({ client: this.client, exe: this.exe, store: this.store, risk: this.risk, bus })
    this.digits = new DigitFeed({ client: this.client, exe: this.exe, bus })
    this.digitBot = new DigitTrader({ feed: this.digits, client: this.client, exe: this.exe, store: this.store, risk: this.risk, bus, busy: () => this.autopilot.running || this.riseFall.running })
    this.riseFall = new RiseFallTrader({ feed: new RiseFallFeed({ client: this.client, exe: this.exe, bus }), client: this.client, exe: this.exe, store: this.store, risk: this.risk, bus, busy: () => this.autopilot.running || this.digitBot.running })
    this.riseFall.feed.ticks = this.riseFall.config().duration
    this.autopilot.busy = () => this.digitBot.running || this.riseFall.running
    this.watched = new Map()
    this.history = new Map()
  }

  async start() {
    this.configs.seedDefaults()
    this.memory.refresh()
    this.client.on((kind, data) => this.onConn(kind, data))
    this.feed.onTick((_, t) => bus.publish('tick', t))
    this.client.start()
    await this.client.waitReady(10000)
    this.bots.restoreEnabled()
    let n = 0
    this.timer = setInterval(() => this.tick(++n).catch((e) => console.warn('monitor', e)), 30000)
  }

  stop() {
    clearInterval(this.timer)
    this.autopilot.stop('stopped because the session ended')
    this.digitBot.stop('stopped because the session ended')
    this.riseFall.stop('stopped because the session ended')
    for (const [b, rt] of Object.entries(this.bots.rt)) if (rt.running) this.bots.stopBot(b, false).catch(() => {})
    this.client.stop()
  }

  async onConn(kind, data) {
    bus.publish('connection', { event: kind, ...data, health: this.client.health })
    if (kind === 'disconnected') this.store.audit('connection', 'Deriv connection lost', { error: data.error }, 'WARN')
    if (kind === 'auth_failed') { this.store.audit('security', `Deriv rejected the saved login: ${data.error}`, {}, 'WARN'); signOutLocal(); globalThis.window?.dispatchEvent(new Event('dat-logout')) }
    if (kind === 'authorized') {
      this.store.audit('connection', `authorized ${data.loginid} (virtual=${data.is_virtual})`)
      try { await this.client.subscribe('balance', { balance: 1 }, (m) => this.onBalance(m)) } catch { /* ignore */ }
      this.exe.reconcile()
    }
  }

  onBalance(msg) {
    const b = msg.balance
    if (b?.balance == null) return
    this.client.account.balance = +b.balance
    bus.publish('balance', { balance: b.balance, currency: b.currency })
  }

  async tick(n) {
    if (this.client.health.authorized) {
      if (this.exe.unresolvedOrders().length) await this.exe.reconcile()
      await this.exe.pollOpen()
    }
    if (n % 120 === 0) await this.bots.checkDegradation()
    if (n % 2 === 0 && this.client.health.authorized && this.client.account.balance != null) {
      this.store.insert('equity', { ts: now(), balance: this.client.account.balance, currency: this.client.health.currency, loginid: this.client.health.loginid })
    }
  }

  /** Historical candles for backtests/validation (paginated, cached for this tab). */
  async candles(symbol, gran, start, end) {
    const key = `${symbol}:${gran}`, cached = this.history.get(key) || []
    const have = cached.filter((c) => c.epoch >= start && c.epoch <= end)
    if (have.length >= ((end - start) / gran) * 0.97) return have
    if (!this.client.health.connected) fail(503, 'market data connection is down - try again shortly')
    const data = await this.client.historyRange(symbol, gran, start, end)
    if (!data.length) fail(503, 'no historical data returned')
    const merged = new Map([...cached, ...data].map((c) => [+c.epoch, { epoch: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }]))
    this.history.set(key, [...merged.values()].sort((a, b) => a.epoch - b.epoch))
    return data.map((c) => ({ epoch: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }))
  }
}

let runtime = null, starting = null

// Two tabs would each run the bots and buy every signal twice, so one tab per browser holds the engine.
const ENGINE_LOCK = 'ot:engine'
let releaseTab = null
function acquireTab() {
  if (releaseTab || !globalThis.navigator?.locks) return Promise.resolve()
  return new Promise((resolve, reject) => {
    navigator.locks.request(ENGINE_LOCK, { signal: AbortSignal.timeout(1500) }, () => new Promise((free) => { releaseTab = free; resolve() }))
      .catch(() => reject(new HttpError(409, `${CONFIG.brand} is already open in another tab. Use that tab, or close it and reload this one.`)))
  })
}
function shutdown() { runtime?.stop(); runtime = null; starting = null; releaseTab?.(); releaseTab = null }

const session = () => {   // a "Log in with Deriv" session ends when Deriv's access token expires (no refresh tokens)
  const s = getItem(SESSION)
  if (s?.expires_at && s.expires_at <= now()) { shutdown(); setItem(SESSION, null); return null }
  return s
}
export function signOutLocal() { shutdown(); setItem(SESSION, null) }

async function rt() {
  const s = session()
  if (!s) fail(401, 'not signed in')
  if (runtime && runtime.sess.uid === s.uid && runtime.sess.active_loginid === s.active_loginid) return runtime
  if (!starting) {
    const mine = starting = acquireTab().then(async () => {
      runtime?.stop()
      const r = new Runtime(s)
      await r.start()
      if (starting !== mine) { r.stop(); fail(401, 'signed out') }   // signed out while connecting
      runtime = r
      return r
    }).finally(() => { if (starting === mine) starting = null })
  }
  return starting
}

const publicUser = (s) => ({ id: s.uid, email: s.email, fullname: s.fullname, is_admin: false, active_loginid: s.active_loginid,
  accounts: s.accounts.map(({ loginid, currency, is_virtual }) => ({ loginid, currency, is_virtual })) })

const signupUrl = () => (CONFIG.affiliate ? `${CONFIG.signupUrl}?t=${encodeURIComponent(CONFIG.affiliate)}` : CONFIG.signupUrl)

// ---------------- routes ----------------
const routes = []
const on = (method, pattern, fn) => routes.push([method, new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn])
const CLOSED = ['won', 'lost', 'sold']

on('GET', '/site', () => ({ brand: CONFIG.brand, tagline: CONFIG.tagline, support_email: CONFIG.supportEmail,
  signup_url: signupUrl(), oauth_app_id: oauthAppId(), oauth_ready: !!oauthAppId(), affiliate: CONFIG.affiliate || null, static: true }))

on('PUT', '/site/oauth-app-id', ({ body }) => {
  setItem(OAUTH_APP_ID_KEY, cleanAppId(body.app_id))
  return { oauth_app_id: oauthAppId(), oauth_ready: !!oauthAppId() }
})

// Signs in with the access token "Log in with Deriv" returned; it lists the demo/real Options accounts it can trade.
on('POST', '/auth/deriv', async ({ body }) => {
  if (!body.access_token) fail(401, 'log in with Deriv first')
  const pats = [String(body.access_token)]
  if (body.app_id) setItem(OAUTH_APP_ID_KEY, cleanAppId(body.app_id))
  const id = oauthAppId()
  if (!id) fail(400, 'this site has no Deriv app id yet - see "Enable Log in with Deriv"')
  const results = await Promise.allSettled(pats.map((t) => listAccounts(t, id, CONFIG.restUrl)))
  const byId = new Map(), errors = []
  results.forEach((r, i) => {
    if (r.status !== 'fulfilled') return errors.push(r.reason?.message || String(r.reason))
    for (const a of r.value) {
      if (a.status && a.status !== 'active') continue
      if (!byId.has(a.account_id)) byId.set(a.account_id, { loginid: a.account_id, currency: a.currency || 'USD', is_virtual: a.account_type !== 'real', token: pats[i] })
    }
  })
  const verified = [...byId.values()]
  if (!verified.length) {
    if (errors.some((e) => /Invalid application/i.test(e))) {
      const looksLikeName = !/\d/.test(id)   // Deriv's ids are random-looking codes of letters and digits; names rarely have digits
      fail(401, `Deriv does not accept app id "${id}". ` + (looksLikeName
        ? "That looks like the app's name. Enter its app id instead: open developers.deriv.com → Dashboard → Registered apps and copy the id shown for your app (a code of about 20 letters and digits)."
        : 'Copy the app id from developers.deriv.com → Dashboard → Registered apps (older app ids such as 1089 no longer work).'))
    }
    fail(401, errors.length ? `Deriv refused the login: ${[...new Set(errors)].join('; ')}` : 'your Deriv login has no active Options accounts')
  }
  // the Options API exposes no user id; the account ids identify the user
  const uid = `deriv:${verified.map((a) => a.loginid).sort()[0]}`
  const prev = session()
  const keep = prev?.uid === uid && verified.some((a) => a.loginid === prev.active_loginid) ? prev.active_loginid : null
  const s = { uid, email: '', fullname: '', created_at: now(), app_id: id,
    ...(body.expires_at ? { expires_at: +body.expires_at / 1000 } : {}),
    active_loginid: keep || (verified.find((a) => a.is_virtual) || verified[0]).loginid,   // demo first - real money is never the default
    accounts: verified }
  signOutLocal()
  setItem(SESSION, s)
  new Store(uid).audit('security', 'signed in with Deriv')
  return { token: 'browser-session', user: publicUser(s) }
})

// Practice account: live Deriv prices and payouts, pretend money, no login needed.
on('POST', '/auth/practice', () => {
  const s = { uid: 'practice', email: '', fullname: 'Practice', created_at: now(), paper: true, active_loginid: PAPER_ACCOUNT.loginid, accounts: [PAPER_ACCOUNT] }
  signOutLocal()
  setItem(SESSION, s)
  return { token: 'browser-session', user: publicUser(s) }
})

on('GET', '/auth/me', () => { const s = session(); if (!s) fail(401, 'not signed in'); return publicUser(s) })

on('POST', '/auth/logout', async ({ query }) => {
  const r = runtime
  if (r && query.get('revoke') === 'true') {
    for (const [b, x] of Object.entries(r.bots.rt)) if (x.running) await r.bots.stopBot(b)
    r.store.audit('security', 'signed out and stopped all bots')
  }
  signOutLocal()
  return { ok: true }
})

on('POST', '/account/switch', async ({ body }) => {
  const s = session(); if (!s) fail(401, 'not signed in')
  if (!s.accounts.some((a) => a.loginid === body.loginid)) fail(400, `account ${body.loginid} not linked`)
  await rt()   // only the tab that runs the engine may switch accounts
  if (runtime && Object.values(runtime.bots.rt).some((x) => x.running)) fail(400, 'stop all bots before switching account')
  if (runtime?.autopilot.running) fail(400, 'stop Autopilot before switching account')
  if (runtime?.digitBot.running) fail(400, 'stop the Digit Analyser bot before switching account')
  if (runtime?.riseFall.running) fail(400, 'stop the Rise/Fall bot before switching account')
  setItem(SESSION, { ...s, active_loginid: body.loginid })
  new Store(s.uid).audit('security', `active account switched to ${body.loginid}`)
  const r = await rt()
  return { loginid: r.client.health.loginid, is_virtual: r.client.health.is_virtual }
})

on('GET', '/status', async () => {
  const r = await rt(), c = r.client
  return { user: publicUser(r.sess), health: c.health, mode: r.bots.mode(), emergency_stop: r.store.kv('global_stop'),
    real_authorization: r.store.kv('real_trading_authorization'),
    trading_permission: r.exe.tradingPermission(), balance: c.account.balance ?? null, currency: c.health.currency,
    practice: !!r.sess.paper, autopilot: r.autopilot.running, digit_bot: r.digitBot.running, rise_fall_bot: r.riseFall.running, session_expires_at: r.sess.expires_at ?? null, unresolved_orders: r.exe.unresolvedOrders().length, market_feed: c.health.connected }
})

on('POST', '/deriv/authorize-real', async ({ body }) => {
  const r = await rt(), h = r.client.health
  if (!h.authorized || h.is_virtual) fail(400, 'switch to your REAL account first')
  if (body.loginid !== h.loginid) fail(400, `account id mismatch (active: ${h.loginid})`)
  if (body.confirmation !== REAL_CONFIRM) fail(400, `type exactly: "${REAL_CONFIRM}"`)
  r.store.setKv('real_trading_authorization', { authorized: true, loginid: h.loginid, at: now() })
  r.store.audit('security', `REAL-MONEY trading authorized for ${h.loginid}`, {}, 'WARN')
  return { authorized: true }
})
on('DELETE', '/deriv/authorize-real', async () => {
  const r = await rt(); r.store.setKv('real_trading_authorization', null); r.store.audit('security', 'real-money authorization revoked'); return { authorized: false }
})

on('GET', '/account/transactions', async ({ query }) => {
  const r = await rt(), n = +(query.get('limit') || 50)
  try { return { statement: await r.client.statement(n), profit_table: await r.client.profitTable(n) } } catch (e) { fail(503, e.message) }
})

function pnlSince(store, ts, loginid) {
  return +store.where('trades', (t) => forAccount(loginid)(t) && t.sell_time >= ts && CLOSED.includes(t.status)).reduce((s, t) => s + (t.profit || 0), 0).toFixed(2)
}

on('GET', '/dashboard', async () => {
  const r = await rt(), d = new Date(), bal = r.client.account.balance ?? null
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000
  const week = day - ((d.getUTCDay() + 6) % 7) * 86400, month = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000
  const me = r.sess.active_loginid, st = botStats(r.store, null, me), risk = r.risk.state(bal, me)
  return {
    balance: bal, currency: r.client.health.currency, available_balance: bal != null ? +(bal - risk.exposure).toFixed(2) : null,
    pnl: { total: st.net_profit, daily: pnlSince(r.store, day, me), weekly: pnlSince(r.store, week, me), monthly: pnlSince(r.store, month, me) },
    stats: st, risk, open_trades: r.exe.openTrades().sort((a, b) => b.buy_time - a.buy_time),
    active_bots: Object.entries(r.bots.rt).filter(([, x]) => x.running).map(([b]) => b),
    recent_signals: r.store.all('signals').slice(-25).reverse(), market: Object.values(r.bots.snapshots),
    prices: r.feed.lastPrice, mode: r.bots.mode(), health: r.client.health,
  }
})

on('GET', '/markets/symbols', async () => {
  const r = await rt()
  try {
    return (await r.client.activeSymbols()).map((x) => ({ symbol: x.symbol, name: x.display_name, market: x.market_display_name,
      submarket: x.submarket_display_name, open: !!x.exchange_is_open }))
  } catch (e) { fail(503, e.message) }
})

on('GET', '/markets/candles', async ({ query }) => {
  const r = await rt(), symbol = query.get('symbol'), gran = +(query.get('granularity') || 60), count = +(query.get('count') || 500)
  const df = r.feed.frame(symbol, gran, false)
  if (df && df.close.length >= 10) {
    return df.t.slice(-count).map((t, i, a) => { const k = df.t.length - a.length + i; return { time: t, open: df.open[k], high: df.high[k], low: df.low[k], close: df.close[k] } })
  }
  try {
    return (await r.client.candles(symbol, gran, count)).map((c) => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }))
  } catch (e) { fail(503, e.message) }
})

on('POST', '/markets/watch', async ({ body }) => {
  const r = await rt(), key = `${body.symbol}:${body.granularity || 60}`
  if (!r.watched.has(key)) {
    if (r.watched.size >= 6) {   // keep a handful of live chart streams per tab
      const [old] = [...r.watched.entries()].sort((a, b) => a[1] - b[1])[0]
      r.watched.delete(old)
      const i = old.lastIndexOf(':'); await r.feed.release(old.slice(0, i), +old.slice(i + 1))
    }
    await r.feed.ensure(body.symbol, body.granularity || 60)
  }
  r.watched.set(key, now())
  return { ok: true }
})

on('GET', '/markets/analysis', async ({ query }) => {
  const r = await rt(), symbol = query.get('symbol'), gran = +(query.get('granularity') || 300)
  let df = r.feed.frame(symbol, gran)
  if (!df || df.close.length < 100) {
    const raw = await r.client.candles(symbol, gran, 1000)
    df = frameFromCandles(raw.slice(0, -1))
  }
  if (df.close.length < 60) fail(400, 'not enough market data yet')
  const f = computeAll(df), snap = analyze(symbol, gran, df, f)
  snap.signals = {}
  for (const sid of Object.keys(STRATEGIES)) {
    let params = null
    try { params = r.configs.active(sid).params } catch { /* defaults */ }
    try { snap.signals[sid] = STRATEGIES[sid].latest(df, f, params) } catch { snap.signals[sid] = null }
  }
  return snap
})

const bot = (r, id) => { if (!(id in r.bots.rt)) fail(404, 'unknown bot'); return id }

on('GET', '/bots', async () => { const r = await rt(); return Object.keys(r.bots.rt).map((b) => r.bots.status(b)) })
on('GET', '/bots/:id', async ({ p }) => {
  const r = await rt(); bot(r, p.id)
  return { ...r.bots.status(p.id), versions: r.configs.versions(p.id).slice(0, 30), degradation: r.configs.degradation(p.id, r.sess.active_loginid) }
})
on('POST', '/bots/:id/start', async ({ p }) => { const r = await rt(); bot(r, p.id); await r.bots.startBot(p.id); return r.bots.status(p.id) })
on('POST', '/bots/:id/stop', async ({ p }) => { const r = await rt(); bot(r, p.id); await r.bots.stopBot(p.id); return r.bots.status(p.id) })
on('PATCH', '/bots/:id', async ({ p, body }) => {
  const r = await rt(); bot(r, p.id)
  r.configs.updateOperational(p.id, body)
  if ('symbols' in body) await r.bots.restartBot(p.id)
  return r.bots.status(p.id)
})

let busyJob = false
async function exclusive(fn) {
  if (busyJob) fail(429, 'a backtest or validation is already running in this tab')
  busyJob = true
  try { return await fn() } finally { busyJob = false }
}

on('POST', '/bots/:id/validate', async ({ p, body }) => {
  const r = await rt(); bot(r, p.id)
  const days = body.days ?? 30, folds = body.folds ?? 4
  if (!(days >= 1 && days <= 365) || !(folds >= 2 && folds <= 8)) fail(400, 'days 1-365, folds 2-8')
  const cand = r.configs.candidate(p.id, body.overrides || {})
  if (!wholeCandles(cand.contract, cand.granularity)) {
    fail(400, `a ${cand.contract.duration}${cand.contract.duration_unit} contract can't be tested on ${cand.granularity / 60}-minute candles - make the duration a whole number of candles`)
  }
  return exclusive(async () => {
    const end = Math.floor(now())
    const candles = await r.candles(body.symbol || cand.symbols[0], cand.granularity, end - Math.floor(days * 86400), end)
    if (candles.length < 800) fail(400, `only ${candles.length} candles - use a longer period`)
    const c = cand.contract
    const cfg = { family: c.family || 'rise_fall', duration_bars: durationBars(c, cand.granularity), payout_ratio: cand.payout_assumption ?? 0.9,
      barrier_atr_mult: c.barrier_atr_mult ?? 1.0, multiplier: c.multiplier || 50, sl_pct: c.sl_pct_of_stake || 50, tp_pct: c.tp_pct_of_stake || 50,
      cooldown_bars: cand.cooldown_bars ?? 1 }
    const wf = await runJob('validate', { candles, strategy: cand.strategy, params: cand.params, cfg, folds, optimise: body.optimise ?? true })
    const res = r.configs.saveValidation(p.id, cand, wf, { bars: candles.length, from: candles[0].epoch, to: candles.at(-1).epoch })
    r.memory.refresh()
    return res
  })
})

on('POST', '/bots/:id/deploy/:ver', async ({ p }) => {
  const r = await rt(); bot(r, p.id); r.configs.deploy(p.id, +p.ver); await r.bots.restartBot(p.id); return r.bots.status(p.id)
})

on('GET', '/digits', async () => (await rt()).digitBot.status())
on('PUT', '/digits/bot', async ({ body }) => (await rt()).digitBot.configure(body))
on('POST', '/digits/start', async () => { const r = await rt(); r.digitBot.start(); return r.digitBot.status() })
on('POST', '/digits/stop', async () => { const r = await rt(); r.digitBot.stop(); return r.digitBot.status() })
on('PUT', '/digits', async ({ body }) => { const r = await rt(); if (r.digitBot.running && (body.symbol || null) !== r.digits.symbol) { if (body.symbol) fail(400, 'stop the bot before changing market'); return r.digitBot.status() } if (r.riseFall.running && body.symbol && body.symbol === r.riseFall.feed.symbol) fail(400, 'the Rise/Fall bot is trading this market: choose another one, or stop that bot'); try { await r.digits.watch(body.symbol || null) } catch (e) { fail(400, e.message) } return r.digitBot.status() })
on('GET', '/risefall', async () => (await rt()).riseFall.status())
on('PUT', '/risefall/bot', async ({ body }) => (await rt()).riseFall.configure(body))
on('POST', '/risefall/start', async () => { const r = await rt(); r.riseFall.start(); return r.riseFall.status() })
on('POST', '/risefall/stop', async () => { const r = await rt(); r.riseFall.stop(); return r.riseFall.status() })
// A running bot keeps its market while the user looks at another one.
on('PUT', '/risefall', async ({ body }) => { const r = await rt(); if (!r.riseFall.running) { if (body.symbol && (r.autopilot.running || r.digitBot.running)) fail(400, `${r.autopilot.running ? 'Autopilot' : 'The Digit Analyser bot'} is running. Stop it to use the Rise/Fall bot.`); try { await r.riseFall.feed.watch(body.symbol || null) } catch (e) { fail(400, e.code === 'AlreadySubscribed' ? 'another part of the app is reading this market. Trying again in a moment.' : e.message) } } return r.riseFall.status() })
on('GET', '/autopilot', async () => (await rt()).autopilot.status())
on('PUT', '/autopilot', async ({ body }) => (await rt()).autopilot.configure(body))
on('POST', '/autopilot/start', async () => { const r = await rt(); r.autopilot.start(); return r.autopilot.status() })
on('POST', '/autopilot/stop', async () => { const r = await rt(); r.autopilot.stop(); return r.autopilot.status() })

on('GET', '/signals', async ({ query }) => {
  const r = await rt(), st = query.get('status'), b = query.get('bot_id'), n = Math.min(+(query.get('limit') || 100), 1000)
  return r.store.where('signals', (s) => (!st || s.status === st) && (!b || s.bot_id === b)).slice(-n).reverse()
})
on('POST', '/signals/:id/approve', async ({ p }) => { const r = await rt(); return r.bots.approve(+p.id) })
on('POST', '/signals/:id/reject', async ({ p }) => { const r = await rt(); r.bots.reject(+p.id); return { ok: true } })

on('GET', '/trades', async ({ query }) => {
  const r = await rt(), st = query.get('status'), b = query.get('bot_id'), n = Math.min(+(query.get('limit') || 200), 5000)
  return r.store.where('trades', (t) => (!st || t.status === st) && (!b || t.bot_id === b)).sort((a, b2) => b2.buy_time - a.buy_time).slice(0, n)
})
// A trade placed by hand on whichever account (demo or real) is active. Same safety path as the bots:
// order recorded before the buy, never re-sent, tracked to settlement.
const UNITS = { t: [1, 10], s: [15, 3600], m: [1, 1440], h: [1, 24], d: [1, 365] }
on('POST', '/trades/manual', async ({ body }) => {
  const symbol = String(body.symbol || '').trim()
  if (!/^[\w]{2,30}$/.test(symbol)) fail(400, 'choose a market')
  if (!['UP', 'DOWN'].includes(body.direction)) fail(400, 'choose Rise or Fall')
  const stake = +body.stake, duration = Math.round(+body.duration), unit = String(body.duration_unit || 't')
  if (!(stake > 0)) fail(400, 'enter a stake above 0')
  if (!UNITS[unit] || !(duration >= UNITS[unit][0] && duration <= UNITS[unit][1])) fail(400, `duration must be ${UNITS[unit]?.join('-') || ''} ${unit}`.trim())
  const r = await rt()
  const res = await r.exe.execute({ bot_id: 'manual', manual: true, symbol, direction: body.direction, stake, payout_assumption: 0,
    contract: { family: 'rise_fall', duration, duration_unit: unit } })
  if (!res.ok) fail(400, res.message)
  return res
})

// ---------- the Trade page: every contract type Deriv sells on a market ----------
on('GET', '/trade/contracts', async ({ query }) => {
  const r = await rt()
  try { return { groups: Object.fromEntries(Object.entries(offered(await r.exe.contractsFor(query.get('symbol')))).map(([k, o]) => [k, { ...o, name: GROUPS[k].name, about: GROUPS[k].about, sides: GROUPS[k].sides, needs: GROUPS[k].needs, open: !!GROUPS[k].open }])) } } catch (e) { fail(e.status || 503, e.message) }
})
/** Deriv's live price for each side: what a win pays, and how often it must win to break even. */
on('POST', '/trade/quotes', async ({ body }) => {
  const r = await rt(), out = []
  for (const type of (body.types || []).slice(0, 2)) {
    try {
      const p = manualProposal({ ...body, type }), q = await r.client.proposal({ ...p, currency: r.client.health.currency || 'USD' }), ask = +q.ask_price, payout = +q.payout || 0, d = q.contract_details || {}
      out.push({ type, ask, payout, margin: payout ? payout / ask - 1 : null, breakeven: payout ? ask / payout : null, text: q.longcode, spot: +q.spot, at: +q.spot_time,
        commission: q.commission ?? null, max_payout: d.maximum_payout ?? null, max_ticks: d.maximum_ticks ?? null, band: d.tick_size_barrier_percentage ?? null, units: q.display_number_of_contracts ?? null, barrier: d.barrier ?? null, high: d.high_barrier ?? null, low: d.low_barrier ?? null,
        choices: q.barrier_choices || null, per_point: q.payout_choices?.map(Number) || null })
    } catch (e) { out.push({ type, error: String(e.message).replace(/^\w+: /, ''), choices: barrierChoices(e.message), per_point: pointChoices(e.message) }) }
  }
  return out
})
on('POST', '/trade/buy', async ({ body }) => {
  const p = manualProposal(body), r = await rt(), up = TYPE_INFO[body.type].up
  const res = await r.exe.execute({ bot_id: 'manual', manual: true, symbol: p.symbol, direction: up ? 'UP' : 'DOWN', stake: p.amount, proposal: p, payout_assumption: +body.expected_margin || 0, features: { contract: p } })
  if (!res.ok) fail(400, res.status === 'PAYOUT_TOO_LOW' ? 'the payout dropped more than 5% before the trade was placed, so nothing was bought. Try again.' : res.message)
  return res
})
/** Where the prices on screen come from, and how old the newest one is. */
on('GET', '/source', async () => { const h = (await rt()).client.health; return { host: 'api.derivws.com', connected: h.connected, at: h.last_price_at ?? null, prices: h.prices ?? 0 } })

on('POST', '/trades/:cid/sell', async ({ p }) => {
  const r = await rt()
  if (!r.store.where('trades', (t) => t.contract_id === p.cid).length) fail(404, 'trade not found')
  try { return await r.exe.sell(p.cid) } catch (e) { fail(400, e.message) }
})
on('GET', '/orders', async ({ query }) => { const r = await rt(); return r.store.all('orders').slice(-(+(query.get('limit') || 100))).reverse() })

on('GET', '/risk', async () => { const r = await rt(); return r.risk.state(r.client.account.balance ?? null, r.client.health.loginid) })
on('PUT', '/risk', async ({ body }) => { const r = await rt(); try { return r.risk.updateConfig(body) } catch (e) { fail(400, e.message) } })
on('POST', '/risk/resume', async () => { const r = await rt(); r.risk.resume(); return { ok: true } })

on('GET', '/mode', async () => ({ mode: (await rt()).bots.mode() }))
on('PUT', '/mode', async ({ body }) => ({ mode: (await rt()).bots.setMode(body.mode) }))
on('POST', '/emergency-stop', async () => { const r = await rt(); r.autopilot.stop('stopped by the emergency stop'); r.digitBot.stop('stopped by the emergency stop'); r.riseFall.stop('stopped by the emergency stop'); return r.bots.emergencyStop('dashboard') })
on('DELETE', '/emergency-stop', async () => { (await rt()).bots.clearEmergencyStop(); return { ok: true } })

on('POST', '/backtest', async ({ body }) => {
  const r = await rt()
  const b = { symbol: 'R_100', granularity: 300, days: 30, contract: { family: 'rise_fall', duration_bars: 3, payout_ratio: 0.9 }, params: {}, walk_forward: false, folds: 4, min_score: 0, ...body }
  const bad = (b.strategies || []).filter((x) => !STRATEGIES[x])
  if (bad.length || !b.strategies?.length) fail(400, `unknown strategies ${bad.join(', ')}`)
  if (!(b.days > 0 && b.days <= 365)) fail(400, 'days must be 1-365')
  return exclusive(async () => {
    const end = Math.floor(now())
    const candles = await r.candles(b.symbol, b.granularity, end - Math.floor(b.days * 86400), end)
    const cfg = { ...b.contract, min_score: b.min_score }
    const params = Object.fromEntries(b.strategies.map((x) => { let p = b.params[x]; if (!p) { try { p = r.configs.active(x).params } catch { p = null } } return [x, p] }))
    const results = await runJob('backtest', { candles, strategies: b.strategies, params, cfg, walk: b.walk_forward, folds: b.folds })
    return { symbol: b.symbol, granularity: b.granularity, bars: candles.length, from: candles[0].epoch, to: candles.at(-1).epoch,
      breakeven_win_rate: +(1 / (1 + (cfg.payout_ratio ?? 0.9))).toFixed(4), results }
  })
})

on('GET', '/strategies', () => Object.values(STRATEGIES).map((x) => ({ id: x.id, name: x.name, description: x.description, default_params: x.default_params, param_space: x.param_space })))

on('GET', '/analytics/performance', async () => {
  const r = await rt(), me = r.sess.active_loginid, trades = r.store.where('trades', (t) => forAccount(me)(t) && CLOSED.includes(t.status)).sort((a, b) => a.sell_time - b.sell_time)
  let eq = 0
  const curve = [], daily = {}
  for (const t of trades) {
    eq += t.profit || 0
    curve.push({ time: Math.floor(t.sell_time), value: +eq.toFixed(2) })
    const d = new Date(t.sell_time * 1000).toISOString().slice(0, 10)
    daily[d] = +((daily[d] || 0) + (t.profit || 0)).toFixed(2)
  }
  return { equity_curve: curve, daily_pnl: Object.keys(daily).sort().map((k) => ({ date: k, pnl: daily[k] })),
    by_bot: Object.fromEntries(Object.keys(DEFAULT_BOTS).map((b) => [b, botStats(r.store, b, me)])), balance_history: r.store.where('equity', forAccount(me)).slice(-2000) }
})
on('GET', '/analytics/calibration', async () => { const r = await rt(); return { calibration: r.memory.summary(), regimes: r.memory.regimeTable() } })
on('GET', '/analytics/degradation', async () => { const r = await rt(); return Object.keys(DEFAULT_BOTS).map((b) => r.configs.degradation(b, r.sess.active_loginid)) })

on('GET', '/logs', async ({ query }) => {
  const r = await rt(), cat = query.get('category'), n = Math.min(+(query.get('limit') || 200), 2000)
  return r.store.where('audit', (a) => !cat || a.category === cat).slice(-n).reverse()
})
// ---------------- backup: all history lives in this browser, so the user needs a way to keep it ----------------
const BACKUP = 'otis-trade-backup'
const NEVER_RESTORED = ['kv:real_trading_authorization', 'kv:mode', 'kv:global_stop']   // safety switches stay as they are now
const TABLES = ['signals', 'trades', 'orders', 'audit', 'equity', 'bot_configs']
on('GET', '/data/export', async () => { const r = await rt(); return { format: BACKUP, version: 1, user: r.sess.uid, exported_at: now(), data: r.store.dump() } })
on('POST', '/data/import', async ({ body }) => {
  const r = await rt()
  if (body.format !== BACKUP || body.version !== 1 || !body.data || typeof body.data !== 'object') fail(400, 'this is not an Otis Trade backup file')
  if (body.user !== r.sess.uid) fail(400, 'this backup belongs to a different Deriv login')
  if (TABLES.some((t) => body.data[t] != null && !(Array.isArray(body.data[t]) && body.data[t].every((x) => x && typeof x === 'object')))) fail(400, 'this backup file is damaged')
  if (!body.data.bot_configs?.length) fail(400, 'this backup file is damaged')
  if (r.autopilot.running || r.digitBot.running || r.riseFall.running || Object.values(r.bots.rt).some((x) => x.running)) fail(400, 'stop all bots before restoring a backup')
  if (r.exe.openTrades().length || r.exe.unresolvedOrders().length) fail(400, 'wait for open trades to finish before restoring a backup')
  const now_ = r.store.dump(), data = Object.fromEntries(Object.entries(body.data).filter(([k]) => !NEVER_RESTORED.includes(k)))
  for (const k of Object.keys(now_)) if (NEVER_RESTORED.includes(k)) data[k] = now_[k]
  data.bot_configs = data.bot_configs.map((c) => ({ ...c, params: { ...c.params, enabled: false } }))   // nothing starts by itself
  r.store.restore(data)
  r.configs.seedDefaults(); r.memory.refresh()
  r.store.audit('security', 'data restored from a backup file')
  return { trades: r.store.all('trades').length }
})
on('POST', '/data/clear-history', async () => { const r = await rt(); r.store.clearHistory(); r.store.audit('security', 'signals, activity log and balance history cleared'); return { ok: true } })
on('POST', '/system/reconcile', async () => (await rt()).exe.reconcile())

on('GET', '/admin/overview', () => fail(403, 'admin only'))
on('GET', '/admin/errors', () => fail(403, 'admin only'))

export const __testing = { runtime: rt }

/** Same contract as the server: resolves with JSON data or throws {status, message}. */
export async function localApi(path, { method = 'GET', body } = {}) {
  const url = new URL(path, 'http://local')
  for (const [m, re, fn] of routes) {
    if (m !== method) continue
    const match = url.pathname.match(re)
    if (match) return fn({ p: match.groups || {}, query: url.searchParams, body: body || {} })
  }
  fail(404, `no route ${method} ${url.pathname}`)
}
