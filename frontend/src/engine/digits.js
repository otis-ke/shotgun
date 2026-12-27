// Live last-digit analysis of one market: distribution, runs, a prediction for the next tick, and an honest score of it.
import { accountPlan, CONTRACTS, ladder, pctOf, settled, tally, tickFeatures } from './autopilot.js'

const KEEP = 1000, WARMUP = 500, PRIOR = 200
const BET_PRIOR = 5000   // when choosing a bet, recent digits count against this many fair ones: believing them more made the bot chase luck into bets with a bigger cut
const now = () => Date.now() / 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CORE = ['even', 'odd', 'over4', 'under5', 'over1', 'under8', 'over0', 'under9']
export const SHOWN = ['even', 'odd', 'over4', 'under5', 'over5', 'under4', 'over6', 'under3', 'over7', 'under2', 'over1', 'under8', 'over0', 'under9']

/** Probability that fair digits look at least this uneven (chi-square, 9 degrees of freedom, Wilson-Hilferty). */
export function unevenness(counts) {
  const n = counts.reduce((a, b) => a + b, 0)
  if (!n) return 1
  const chi = counts.reduce((a, c) => a + (c - n / 10) ** 2 / (n / 10), 0), k = 2 / 81
  const z = (Math.cbrt(chi / 9) - (1 - k)) / Math.sqrt(k), t = 1 / (1 + 0.2316419 * Math.abs(z))
  const tail = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return z > 0 ? tail : 1 - tail
}

/** Chance that the next digit is even, from what followed the same even/odd state before, pulled towards 50%. */
export class ParityReader {
  constructor() { this.seen = new Map(); this.state = null }
  key(d) { const h = this.last = [...(this.last || []), d % 2].slice(-3); return h.length === 3 ? h.join('') : null }
  add(d) {
    if (this.state) { const s = this.seen.get(this.state) || [0, 0]; s[0] += d % 2 === 0 ? 1 : 0; s[1]++; this.seen.set(this.state, s) }
    this.state = this.key(d)
  }
  even(prior = PRIOR) { const [w, n] = this.seen.get(this.state) || [0, 0]; return (w + prior / 2) / (n + prior) }
}

/** digits: oldest first. payouts: {contract: profit per 1 staked}, from Deriv's own quotes. */
export function analyse(digits, payouts = {}) {
  const counts = Array(10).fill(0), n = digits.length, reader = new ParityReader()
  let right = 0, made = 0
  const recent = []
  digits.forEach((d, i) => {
    counts[d]++
    if (i >= WARMUP) {   // predict each digit from the earlier ones only, then score it
      const p = reader.even(), ok = (p >= 0.5) === (d % 2 === 0)
      made++; right += ok ? 1 : 0
      recent.push(ok)
    }
    reader.add(d)
  })
  let run = n ? 1 : 0
  while (run < n && digits[n - 1 - run] % 2 === digits[n - 1] % 2) run++
  const pEven = reader.even(), side = pEven >= 0.5 ? 'even' : 'odd'
  const rows = SHOWN.map((id) => {
    const c = CONTRACTS[id], payout = payouts[id] ?? null
    let hits = 0
    for (let i = 0; i + 1 < n; i++) if (c.win({ digit: digits }, i)) hits++
    const need = payout == null ? null : 1 / (1 + payout), seen = n > 1 ? hits / (n - 1) : null
    const chance = id === 'even' ? reader.even(BET_PRIOR) : id === 'odd' ? 1 - reader.even(BET_PRIOR) : (hits + c.fair * BET_PRIOR) / (Math.max(0, n - 1) + BET_PRIOR)
    return { id, label: c.label, fair: c.fair, seen, chance, ev: payout == null ? null : chance * (1 + payout) - 1, payout, need, cost: payout == null ? null : 1 - c.fair * (1 + payout) }
  })
  const need = rows.find((r) => r.id === side).need, chance = Math.max(pEven, 1 - pEven)
  return { n, counts, uneven_p: unevenness(counts), last: digits.slice(-30), run: { side: n ? (digits[n - 1] % 2 ? 'odd' : 'even') : null, length: run },
    even_share: n ? counts.filter((_, d) => d % 2 === 0).reduce((a, b) => a + b, 0) / n : null,
    prediction: { side, chance, need, worth_it: need != null && chance > need }, score: { made, right, recent: recent.slice(-30) }, rows }
}

export const STRATEGIES = {
  high: { name: '95% payout', pays: '+95%', bets: ['even', 'odd', 'over4', 'under5'], about: 'Best of Even, Odd, Over 4 and Under 5. One win pays back almost one loss.' },
  big: { name: 'Big win', pays: '+143% to +221%', bets: ['over5', 'under4', 'over6', 'under3'], about: 'Wins 3 or 4 times in 10, and each win pays more than a loss costs.' },
  jackpot: { name: 'Jackpot', pays: '+372%', bets: ['over7', 'under2'], about: 'Wins 2 times in 10. Long losing runs are normal.' },
  smart: { name: 'Smart pick', pays: '+9% to +95%', flat: true, bets: CORE, about: 'Weighs recent digits against Deriv\'s cut on all eight bets, every tick.' },
  safe: { name: 'High win rate', pays: '+9% to +23%', flat: true, bets: ['over0', 'under9', 'over1', 'under8'], about: 'Over 0/1 and Under 8/9. Wins 8 or 9 times in 10, but one loss can wipe out 4 to 11 wins.' },
  parity: { name: 'Even / Odd', pays: '+95%', bets: ['even', 'odd'], about: 'Follows the next-tick prediction from recent digit runs.' },
  half: { name: 'Over 4 / Under 5', pays: '+95%', bets: ['over4', 'under5'], about: 'Bets on the half of the digits that came up more.' },
}
/** The digits that win a bet. */
export const winners = (id) => [...Array(10).keys()].filter((d) => CONTRACTS[id].win({ digit: [0, d] }, 0))
/** The strategy's bet with the highest expected value at Deriv's payout. */
export const bestBet = (rows, strategy) => rows.filter((r) => r.ev != null && STRATEGIES[strategy].bets.includes(r.id)).sort((a, b) => b.ev - a.ev)[0] || null

export class DigitFeed {
  constructor({ client, exe, bus }) { Object.assign(this, { client, exe, bus }); this.symbol = null; this.prices = []; this.payouts = {}; this.epoch = 0; this.error = null }

  async watch(symbol) {
    if (symbol === this.symbol) return
    this.symbol = symbol; this.prices = []; this.epoch = 0; this.dec = null; this.payouts = {}; this.error = null
    if (!symbol) return this.client.unsubscribe('digits')
    try {
      await this.client.subscribe('digits', { ticks_history: symbol, style: 'ticks', count: KEEP, end: 'latest' }, (m) => this.onMessage(symbol, m))
    } catch (e) { if (symbol === this.symbol) { this.error = e.message; this.symbol = null } throw e }
    this.quoteAll(symbol).catch(() => {})
  }

  /** One at a time: Deriv stops answering quotes sent in bursts. */
  async quoteAll(symbol, stake = 10, ids = SHOWN) {
    for (const id of ids) {
      if (symbol !== this.symbol) return
      try { const p = await this.exe.quote(symbol, CONTRACTS[id].contract, CONTRACTS[id].direction, stake); if (symbol === this.symbol) this.payouts[id] = p } catch { /* not sold here */ }
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  onMessage(symbol, m) {
    if (symbol !== this.symbol) return
    if (m.history) { this.dec = m.pip_size ?? 2; this.prices = m.history.prices.map(Number); this.epoch = +m.history.times.at(-1) || 0 }
    else if (m.tick && +m.tick.epoch > this.epoch) {
      this.dec ??= m.tick.pip_size ?? 2
      this.epoch = +m.tick.epoch; this.prices.push(+m.tick.quote)
      if (this.prices.length > KEEP) this.prices.shift()
    }
    this.bus.publish('digits', { symbol })
  }

  status() {
    if (!this.symbol || !this.prices.length) return { symbol: this.symbol, error: this.error, n: 0 }
    const digits = [...tickFeatures(this.prices, this.dec).digit]
    return { symbol: this.symbol, price: this.prices.at(-1).toFixed(this.dec), ...analyse(digits, this.payouts) }
  }
}

export const TRADER_DEFAULTS = { strategy: 'high', staking: 'martingale', max_steps: 2, stake_pct: 0.2, take_profit_pct: 2, stop_loss_pct: 2, auto_restart: true, max_trades: 500 }
const LIMITS = { stake_pct: [0.01, 2], take_profit_pct: [0.1, 50], stop_loss_pct: [0.1, 10], max_steps: [1, 8], max_trades: [1, 5000] }
const refuse = (m) => { throw Object.assign(new Error(m), { status: 400 }) }
export function checkTrader(c) {
  for (const k of Object.keys(c)) if (!(k in TRADER_DEFAULTS)) refuse(`unknown setting ${k}`)
  if (!Object.hasOwn(STRATEGIES, c.strategy)) refuse('choose a strategy')
  if (typeof c.auto_restart !== 'boolean') refuse('auto restart must be on or off')
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) if (typeof c[k] !== 'number' || !(c[k] >= lo && c[k] <= hi)) refuse(`${k.replaceAll('_', ' ')} must be between ${lo} and ${hi}`)
  if (!['flat', 'martingale'].includes(c.staking)) refuse('staking must be flat or martingale')
  for (const k of ['max_steps', 'max_trades']) if (!Number.isInteger(c[k])) refuse(`${k.replaceAll('_', ' ')} must be a whole number`)
  if (c.stake_pct >= c.stop_loss_pct) refuse('the stake must be smaller than the stop loss')
  return c
}

/** Trades the analyser's best bet on the market being watched, one trade at a time. Martingale raises are bounded by the stop loss.
    Its picks are not proven to beat Deriv's cut, so it runs on practice and demo accounts only. */
export class DigitTrader {
  constructor({ feed, client, exe, store, risk, bus, busy }) {
    Object.assign(this, { feed, client, exe, store, risk, bus, busy })
    this.running = false; this.runId = 0; this.session = null; this.note = 'Ready. Press Run to start trading.'
  }

  config() { return { ...TRADER_DEFAULTS, ...Object.fromEntries(Object.entries(this.store.kv('digit_bot', {}) || {}).filter(([k]) => k in TRADER_DEFAULTS)) } }
  configure(changes) {
    if (this.running) refuse('stop the bot before changing its settings')
    const cfg = checkTrader({ ...this.config(), ...changes })
    this.store.setKv('digit_bot', cfg)
    return cfg
  }
  /** Low-paying strategies stay flat: a raise could not recover their losses. */
  staking() { const c = this.config(); return STRATEGIES[c.strategy].flat ? 'flat' : c.staking }
  sizing() { const c = this.config(); return accountPlan({ ...c, staking: this.staking(), contracts: STRATEGIES[c.strategy].bets }, this.client, this.risk) }
  get real() { return !this.client.health.is_virtual }
  say(note, log = false) { this.note = note; if (log) this.store.audit('digit bot', note); this.bus.publish('digits', { note }) }

  status() {
    const d = this.feed.status(), c = this.config(), pick = d.n ? bestBet(d.rows, c.strategy) : null
    return { ...d, pick: pick && { ...pick, wins_on: winners(pick.id) },
      bot: { running: this.running, note: this.note, config: c, real: this.real, session: this.session, plan: this.session?.round?.plan || this.sizing(),
        strategies: Object.fromEntries(Object.entries(STRATEGIES).map(([k, { name, about, pays, flat }]) => [k, { name, about, pays, flat: !!flat }])) } }
  }

  start() {
    if (this.running) return
    if (this.busy?.()) refuse('stop Autopilot first: one bot at a time')
    if (this.real) refuse('The digit bot trades practice and demo money only: its picks are not proven to beat Deriv\'s cut. Switch to a demo account.')
    checkTrader(this.config())
    const [ok, why] = this.exe.tradingPermission()
    if (!ok) refuse(why)
    if (!this.feed.symbol) refuse('choose a market first')
    this.running = true
    this.session = { started: now(), ended: null, reason: null, pnl: 0, trades: 0, wins: 0, staked: 0, won: 0, lost: 0, round: null, rounds: [], curve: [0], trail: [], placing: null }
    this.say(`Started on ${this.feed.symbol}`, true)
    const id = ++this.runId
    this.loop(id).catch((e) => { console.error('digit bot', e); if (id === this.runId) this.stop(`stopped after an error: ${e.message}`) })
  }

  stop(reason = 'stopped by you') {
    if (!this.running) return
    this.running = false; this.runId++
    const s = this.session
    s.ended = now(); s.reason = reason
    this.say(this.summary() + (s.placing ? ' One trade is still open.' : ''), true)
  }
  summary() { const s = this.session; return `Bot ${s.reason}. Result ${s.pnl.toFixed(2)} over ${s.trades} trades.` }

  /** Close the round once its take profit is reached or less than one stake of its stop loss is left. */
  roundOver() {
    const s = this.session, r = s.round
    if (!r) return
    const result = r.pnl >= r.plan.take_profit ? 'tp' : r.plan.stop_loss + r.pnl < r.plan.base ? 'sl' : null
    if (!result) return
    s.rounds.push({ n: r.n, result, pnl: r.pnl, trades: r.trades }); s.round = null
    this.say(`Round ${r.n} ${result === 'tp' ? 'reached take profit' : 'hit stop loss'}: ${r.pnl.toFixed(2)}`, true)
    if (!this.config().auto_restart) this.stop(result === 'tp' ? 'reached your take profit' : 'hit your stop loss')
  }

  async loop(id) {
    const live = () => this.running && this.runId === id, c = this.config()
    let seen = this.feed.epoch
    while (live()) {
      if (this.session.trades >= c.max_trades) return this.stop(`finished ${c.max_trades} trades`)
      if (this.store.kv('global_stop')) return this.stop('stopped by the emergency stop')
      const sus = this.risk.suspension()
      if (sus && sus.kind !== 'streak') return this.stop(`stopped by the risk manager: ${sus.reason}`)
      if (!this.client.health.authorized) { this.say('Waiting for the Deriv connection'); await sleep(2000); continue }
      this.roundOver()
      if (!live()) return
      if (!this.session.round) {
        const p = this.sizing()
        if (!p) { await sleep(1000); continue }
        if (p.problem) return this.stop(`stopped: ${p.problem}`)
        this.say('Checking Deriv\'s payouts for your stake')
        await this.feed.quoteAll(this.feed.symbol, p.base, STRATEGIES[c.strategy].bets)
        if (!live()) return
        if (!Object.keys(this.feed.payouts).length) { this.say('No digit payouts from Deriv for this market yet. Trying again.'); await sleep(5000); continue }
        this.session.round = { n: this.session.rounds.length + 1, plan: p, pnl: 0, trades: 0, step: 0 }
        seen = this.feed.epoch
      }
      if (this.feed.epoch <= seen) { await sleep(50); continue }   // decide only on a tick that has just arrived
      seen = this.feed.epoch
      const d = this.feed.status(), x = d.n >= WARMUP ? bestBet(d.rows, c.strategy) : null
      if (!x) { this.say('Collecting ticks'); continue }
      await this.trade(x, id)
    }
  }

  async trade(x, id) {
    const s = this.session, r = s.round, spec = CONTRACTS[x.id], steps = ladder({ staking: this.staking(), base_stake: r.plan.base, max_steps: r.plan.steps }, x.payout)
    if (steps[r.step] > Math.round((r.plan.stop_loss + r.pnl) * 100) / 100) r.step = 0   // never risk more than what is left of the stop loss
    const step = r.step, stake = steps[step]
    s.placing = { label: x.label, stake }
    this.say(`Trading ${x.label}, stake ${stake.toFixed(2)}${step ? `, recovery step ${step}` : ''}`)
    try {
      const res = await this.exe.execute({ bot_id: 'digits', symbol: this.feed.symbol, direction: spec.direction, contract: spec.contract, stake, confidence: null,
        payout_assumption: (x.payout * 0.99) / 0.95, features: { bet: x.id, chance: x.chance, ev: x.ev } })
      const t = await settled(this.exe, this.store, res)
      if (!t) {
        const no = `Not bought: ${res.message}`
        if (id === this.runId) this.say(no, this.refused !== no)
        this.refused = no
        if (res.status === 'RISK_REJECTED') r.step = 0
        await sleep(res.status === 'RISK_REJECTED' ? 5000 : 1500)
        return
      }
      const profit = t.profit || 0, digit = t.exit_spot == null || this.feed.dec == null ? null : +(+t.exit_spot).toFixed(this.feed.dec).at(-1)
      s.trades++; s.wins += profit > 0 ? 1 : 0; s.staked = +(s.staked + stake).toFixed(2); s.pnl = +(s.pnl + profit).toFixed(2)
      r.trades++; r.pnl = +(r.pnl + profit).toFixed(2)
      r.step = profit > 0 || step >= steps.length - 1 ? 0 : step + 1
      tally(s, profit)
      s.trail = [{ id: t.contract_id, ts: now(), label: x.label, digit, stake, profit, margin: profit / stake, step }, ...s.trail].slice(0, 20)
      s.curve.push(s.pnl)
      if (s.curve.length > 400) s.curve = s.curve.filter((_, i) => i % 2 === 0 || i === s.curve.length - 1)
      if (id === this.runId) this.say(`${profit > 0 ? 'Won' : 'Lost'} ${Math.abs(profit).toFixed(2)} (${pctOf(profit, stake)} of the stake) on ${x.label}${digit == null ? '' : `: the digit was ${digit}`}`)
      else if (s === this.session && !this.running) this.say(this.summary())   // it was open when the bot stopped
    } finally { s.placing = null; this.bus.publish('digits', {}) }
  }
}
