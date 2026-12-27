// Autopilot: scans every open Deriv market, measures simple rules on real history, ranks them by expected
// value at the payout Deriv quotes, waits for the winning setup and trades it with bounded staking.
//
// Every rule is measured twice: on older data (to pick it) and on newer data it was not picked on (to check it).
// Thousands of rules are tried per scan, so some always look good by luck; only a rule that survives the second
// test after correcting for the number of rules tried is "proven". A real account trades proven rules only.

import { DerivError } from './deriv.js'
import { buildProposal } from './execution.js'

const now = () => Date.now() / 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------- features ----------------
export function tickFeatures(prices, decimals) {
  const n = prices.length, k = 10 ** decimals
  const digit = new Int8Array(n), dir = new Int8Array(n), run = new Int16Array(n), even25 = new Float32Array(n)
  let evens = 0
  for (let i = 0; i < n; i++) {
    digit[i] = Math.round(prices[i] * k) % 10
    dir[i] = i ? Math.sign(prices[i] - prices[i - 1]) : 0
    run[i] = i && digit[i] % 2 === digit[i - 1] % 2 ? run[i - 1] + 1 : 1   // length of the current even/odd run
    evens += digit[i] % 2 === 0 ? 1 : 0
    if (i >= 25) evens -= digit[i - 25] % 2 === 0 ? 1 : 0
    even25[i] = i >= 24 ? evens / 25 : 0.5
  }
  return { n, prices, digit, dir, run, even25, z: zScore(prices, 20) }
}

function zScore(x, w) {
  const out = new Float64Array(x.length), base = x[0] || 0   // offset keeps the running squares accurate
  let s = 0, s2 = 0
  for (let i = 0; i < x.length; i++) {
    const v = x[i] - base; s += v; s2 += v * v
    if (i >= w) { const u = x[i - w] - base; s -= u; s2 -= u * u }
    if (i >= w - 1) { const m = s / w, sd = Math.sqrt(Math.max(0, s2 / w - m * m)); out[i] = sd > 1e-12 ? (v - m) / sd : 0 }
  }
  return out
}

export function candleFeatures(c) {   // [{epoch, open, high, low, close}], closed candles only
  const close = c.map((x) => +x.close), n = close.length, sma = (w) => { const o = new Float64Array(n); let s = 0; for (let i = 0; i < n; i++) { s += close[i]; if (i >= w) s -= close[i - w]; o[i] = i >= w - 1 ? s / w : NaN } return o }
  return { n, open: c.map((x) => +x.open), close, epoch: c.map((x) => +x.epoch), dir: Int8Array.from(c, (x) => Math.sign(x.close - x.open)), z: zScore(close, 20), m20: sma(20), m100: sma(100) }
}

// ---------------- rules: a contract + the setup it waits for ----------------
const all3 = (f, i, d) => i > 1 && f.dir[i] === d && f.dir[i - 1] === d && f.dir[i - 2] === d
export const SETUPS = {
  any: ['every tick', () => true],
  after_even: ['last digit even', (f, i) => f.digit[i] % 2 === 0], after_odd: ['last digit odd', (f, i) => f.digit[i] % 2 === 1],
  evens3: ['3+ evens in a row', (f, i) => f.digit[i] % 2 === 0 && f.run[i] >= 3], odds3: ['3+ odds in a row', (f, i) => f.digit[i] % 2 === 1 && f.run[i] >= 3],
  even_hot: ['evens hot (16+ of last 25)', (f, i) => f.even25[i] >= 0.64], even_cold: ['evens cold (9 or fewer of 25)', (f, i) => f.even25[i] <= 0.36],
  low_digit: ['last digit 0-4', (f, i) => f.digit[i] < 5], high_digit: ['last digit 5-9', (f, i) => f.digit[i] > 4],
  up1: ['last move up', (f, i) => f.dir[i] > 0], down1: ['last move down', (f, i) => f.dir[i] < 0],
  up3: ['3 moves up', (f, i) => all3(f, i, 1)], down3: ['3 moves down', (f, i) => all3(f, i, -1)],
  stretched_up: ['price stretched above average', (f, i) => f.z[i] > 2], stretched_down: ['price stretched below average', (f, i) => f.z[i] < -2],
  dip: ['dip in an uptrend', (f, i) => f.m20[i] > f.m100[i] && f.z[i] < -1], rally: ['rally in a downtrend', (f, i) => f.m20[i] < f.m100[i] && f.z[i] > 1],
}
const PARITY = ['any', 'after_even', 'after_odd', 'evens3', 'odds3', 'even_hot', 'even_cold'], HALF = ['any', 'low_digit', 'high_digit']
const MOVES = ['any', 'up1', 'down1', 'up3', 'down3', 'stretched_up', 'stretched_down'], TREND = [...MOVES, 'dip', 'rally']
const digits = (label, family, direction, digit, fair, payout, setups, win) =>
  ({ label, src: 'ticks', direction, fair, payout, setups, span: 1, win: (f, i) => win(f.digit[i + 1]), contract: { family, duration: 1, duration_unit: 't', ...(digit == null ? {} : { digit }) } })
// Rise/Fall on ticks: Deriv enters on the next tick and settles N ticks later; an equal price loses.
const move = (up) => ({ label: `${up ? 'Rise' : 'Fall'} 5 ticks`, src: 'ticks', direction: up ? 'UP' : 'DOWN', fair: 0.5, payout: 0.916, setups: MOVES, span: 6,
  win: (f, i) => (up ? f.prices[i + 6] > f.prices[i + 1] : f.prices[i + 6] < f.prices[i + 1]), contract: { family: 'rise_fall', duration: 5, duration_unit: 't' } })
const bars = (up, b) => ({ label: `${up ? 'Rise' : 'Fall'} ${b * 5} min`, src: 'candles', direction: up ? 'UP' : 'DOWN', fair: 0.5, payout: 0.9, setups: TREND, span: b,
  win: (f, i) => (f.epoch[i + b] - f.epoch[i] !== b * 300 ? null : up ? f.close[i + b] > f.open[i + 1] : f.close[i + b] < f.open[i + 1]), contract: { family: 'rise_fall', duration: b * 5, duration_unit: 'm' } })
export const CONTRACTS = {
  even: digits('Even', 'digits_even_odd', 'UP', null, 0.5, 0.923, PARITY, (d) => d % 2 === 0),
  odd: digits('Odd', 'digits_even_odd', 'DOWN', null, 0.5, 0.923, PARITY, (d) => d % 2 === 1),
  over4: digits('Over 4', 'digits_over_under', 'UP', 4, 0.5, 0.923, HALF, (d) => d > 4),
  under5: digits('Under 5', 'digits_over_under', 'DOWN', 5, 0.5, 0.923, HALF, (d) => d < 5),
  over0: digits('Over 0', 'digits_over_under', 'UP', 0, 0.9, 0.087, HALF, (d) => d > 0),
  under9: digits('Under 9', 'digits_over_under', 'DOWN', 9, 0.9, 0.087, HALF, (d) => d < 9),
  over2: digits('Over 2', 'digits_over_under', 'UP', 2, 0.7, 0.389, HALF, (d) => d > 2),
  under7: digits('Under 7', 'digits_over_under', 'DOWN', 7, 0.7, 0.389, HALF, (d) => d < 7),
  over1: digits('Over 1', 'digits_over_under', 'UP', 1, 0.8, 0.22, HALF, (d) => d > 1),
  under8: digits('Under 8', 'digits_over_under', 'DOWN', 8, 0.8, 0.22, HALF, (d) => d < 8),
  over5: digits('Over 5', 'digits_over_under', 'UP', 5, 0.4, 1.38, HALF, (d) => d > 5),
  under4: digits('Under 4', 'digits_over_under', 'DOWN', 4, 0.4, 1.38, HALF, (d) => d < 4),
  over6: digits('Over 6', 'digits_over_under', 'UP', 6, 0.3, 2.12, HALF, (d) => d > 6),
  under3: digits('Under 3', 'digits_over_under', 'DOWN', 3, 0.3, 2.12, HALF, (d) => d < 3),
  over7: digits('Over 7', 'digits_over_under', 'UP', 7, 0.2, 3.55, HALF, (d) => d > 7),
  under2: digits('Under 2', 'digits_over_under', 'DOWN', 2, 0.2, 3.55, HALF, (d) => d < 2),
  rise5t: move(true), fall5t: move(false), rise5m: bars(true, 1), fall5m: bars(false, 1), rise15m: bars(true, 3), fall15m: bars(false, 3),
}
/** The bots. `tested`: flat-stake result per 100 staked on unseen ticks and candles, 26-27 Dec 2026 (docs/AUTOPILOT.md). `flat`: a win pays too little to recover a loss, so stakes never rise. */
export const BOTS = {
  high_payout: { name: '95% Payout', pays: '+95%', tested: -2.5, contracts: ['even', 'odd', 'over4', 'under5'], about: 'Even, Odd, Over 4 and Under 5. One win pays back almost one loss, so martingale can recover with small raises.' },
  big_win: { name: 'Big Win', pays: '+143% to +221%', tested: -3.3, contracts: ['over5', 'under4', 'over6', 'under3'], about: 'Wins 3 or 4 times in 10, and each win pays more than a loss costs.' },
  jackpot: { name: 'Jackpot', pays: '+372%', tested: -5.9, contracts: ['over7', 'under2'], about: 'Wins 2 times in 10. One win pays for more than three losses, but long losing runs are normal.' },
  low_cost: { name: 'Low-Cost Digits', pays: '+9% to +23%', tested: -1.2, contracts: ['over0', 'under9', 'over1', 'under8'], flat: true, about: 'Over 0/1 and Under 8/9. Wins 8 or 9 times in 10, but one loss can wipe out 4 to 11 wins.' },
  even_odd: { name: 'Even/Odd Reader', pays: '+95%', tested: -2.1, contracts: ['even', 'odd'], about: 'Reads digit runs and hot or cold evens, then picks the side.' },
  over_under: { name: 'Over/Under', pays: '+40% to +95%', tested: -1.6, contracts: ['over4', 'under5', 'over2', 'under7'], about: 'Bets that the last digit lands high or low.' },
  rise_fall: { name: 'Rise/Fall Sprint', pays: '+89%', tested: -3.5, contracts: ['rise5t', 'fall5t'], about: 'Momentum and stretched prices over 5 ticks.' },
  price_action: { name: 'Price Action', pays: 'about +90%', tested: -7.2, contracts: ['rise5m', 'fall5m', 'rise15m', 'fall15m'], about: 'Trends, dips and reversals on 5-minute candles.' },
  all: { name: 'Full Scanner', pays: '+9% to +95%', tested: -1.8, contracts: Object.keys(CONTRACTS).filter((k) => !['over5', 'under4', 'over6', 'under3', 'over7', 'under2'].includes(k)), about: 'Even/Odd, Over/Under, Rise/Fall and candles together, on every open market.' },
}
/** Deriv's cut per 1 staked if the digits or moves are random. */
export const cost = (contract, payout) => 1 - CONTRACTS[contract].fair * (1 + payout)

// ---------------- evidence ----------------
const zOf = (w, n, be) => (n ? (w / n - be) / Math.sqrt((be * (1 - be)) / n) : 0)
const MIN_Z = 4   // Autopilot rescans all day and each scan is another chance for luck, so one scan must be overwhelming
const PRIOR = 2000   // a rule must overcome this many imaginary fair-odds trades before its win rate is believed

/** Win record of every rule on one market. src: 'ticks' | 'candles'. */
export function measure(symbol, src, f, contracts = Object.keys(CONTRACTS)) {
  const out = [], cut = Math.floor(f.n * 0.6)
  for (const cid of contracts) {
    const c = CONTRACTS[cid]
    if (c.src !== src) continue
    for (const sid of c.setups) {
      const hit = SETUPS[sid][1], r = [0, 0, 0, 0]   // picked: wins, trades; unseen: wins, trades
      for (let i = src === 'ticks' ? 25 : 100; i + c.span < f.n; i++) {
        if (i < cut && i + c.span >= cut) continue   // no trade may straddle the two samples
        if (!hit(f, i)) continue
        const won = c.win(f, i)
        if (won === null) continue
        const k = i < cut ? 0 : 2
        r[k] += won ? 1 : 0; r[k + 1]++
        i += c.span - 1   // one trade at a time, as in live trading
      }
      if (r[1] + r[3] >= 100) out.push(score({ id: `${symbol}|${cid}|${sid}`, symbol, contract: cid, setup: sid, r }, c.payout))
    }
  }
  return out
}

/** Expected value per unit staked at `payout`, shrunk towards fair odds; z-scores against breakeven. */
export function score(rule, payout) {
  const [w1, n1, w2, n2] = rule.r, be = 1 / (1 + payout), n = n1 + n2, fair = CONTRACTS[rule.contract].fair
  return { ...rule, payout, breakeven: be, trades: n, win_rate: (w1 + w2) / n, unseen_win_rate: n2 ? w2 / n2 : null,
    ev: ((w1 + w2 + PRIOR * fair) / (n + PRIOR)) * (1 + payout) - 1, z_picked: zOf(w1, n1, be), z_unseen: zOf(w2, n2, be), proven: false }
}

/** One-sided critical z for probability p (Acklam's tail approximation, plenty for p < 0.05). */
export function critical(p) {
  const q = Math.sqrt(-2 * Math.log(p))
  return q - (2.515517 + 0.802853 * q + 0.010328 * q * q) / (1 + 1.432788 * q + 0.189269 * q * q + 0.001308 * q ** 3)
}

/** Marks rules (with a real Deriv quote) whose edge holds on unseen data after correcting for how many rules got that far. Best first. */
export function rank(rules) {
  const finalists = rules.filter((x) => x.r[1] >= 300 && x.r[3] >= 200 && x.z_picked >= 2)
  const need = Math.max(MIN_Z, critical(0.05 / Math.max(1, finalists.length)))
  for (const x of rules) x.proven = false
  // a market where the price barely moves looks unbeatable, but Deriv does not sell the contract there: no quote, no edge
  for (const x of finalists) x.proven = !!x.quoted && x.z_unseen >= need && x.ev > 0
  return { rules: [...rules].sort((a, b) => b.proven - a.proven || b.ev - a.ev), tested: rules.length, finalists: finalists.length, need: +need.toFixed(2), proven: rules.filter((x) => x.proven).length }
}

// ---------------- staking ----------------
/** Stakes of one losing sequence. auto: each step wins back the sequence's losses plus the first step's profit. */
export function ladder({ staking, base_stake: base, multiplier, max_steps: steps }, payout) {
  const out = [base]
  if (staking !== 'martingale') return out
  let lost = base
  for (let s = 1; s <= steps; s++) {
    const st = Math.ceil((multiplier ? base * multiplier ** s : (lost + base * payout) / payout) * 100) / 100
    out.push(st); lost += st
  }
  return out
}

export const DEFAULTS = {
  bot: 'high_payout', evidence: 'best', staking: 'martingale', multiplier: null, max_steps: 2,
  stake_pct: 0.2, take_profit_pct: 2, stop_loss_pct: 2, auto_restart: true,   // percent of the balance when a round starts
  max_trades: 1000, max_minutes: 480, rescan_minutes: 10,                    // trades and minutes cover the whole run
}
// Deriv accepts 0.35, but rounds payouts to whole cents, so tiny stakes pay less: Even pays 89% at 0.35 and 94% at 0.70. Bets that pay little per win need 1.
const MIN_STAKE = 1, MIN_STAKE_HIGH = 0.7
const LIMITS = { stake_pct: [0.01, 2], multiplier: [1.1, 5], max_steps: [1, 8], take_profit_pct: [0.1, 50], stop_loss_pct: [0.1, 10], max_trades: [1, 5000], max_minutes: [1, 1440], rescan_minutes: [2, 120] }
export function checkConfig(c) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }) }
  for (const k of Object.keys(c)) if (!(k in DEFAULTS)) bad(`unknown autopilot setting ${k}`)
  if (!Object.hasOwn(BOTS, c.bot)) bad('choose a bot')
  if (!['proven', 'best'].includes(c.evidence)) bad('evidence must be proven or best')
  if (!['flat', 'martingale'].includes(c.staking)) bad('staking must be flat or martingale')
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (k === 'multiplier' && c[k] == null) continue
    if (typeof c[k] !== 'number' || !(c[k] >= lo && c[k] <= hi)) bad(`${k.replaceAll('_', ' ')} must be between ${lo} and ${hi}`)
  }
  for (const k of ['max_steps', 'max_trades']) if (!Number.isInteger(c[k])) bad(`${k.replaceAll('_', ' ')} must be a whole number`)
  if (BOTS[c.bot].flat && c.staking !== 'flat') bad(`${BOTS[c.bot].name} uses flat stakes: its wins are too small to recover a loss by raising the stake`)
  if (typeof c.auto_restart !== 'boolean') bad('auto restart must be on or off')
  if (c.stake_pct >= c.stop_loss_pct) bad('the first stake must be smaller than the stop loss')
  return c
}

const lowest = (c) => Math.min(...(c.contracts || BOTS[c.bot].contracts).map((id) => CONTRACTS[id].payout))
/** Every bet pays at least about 80%. */
const paysWell = (c) => lowest(c) >= MIN_RECOVERY_PAYOUT
/** The smallest payout a martingale trade may have: rounds are sized for it. Bigger wins recover a loss with smaller raises. */
const recoveryPayout = (c) => (lowest(c) >= 1 ? lowest(c) * 0.95 : MIN_RECOVERY_PAYOUT)
const cents = (x) => Math.floor(x * 100 + 1e-6) / 100
/** One round's money amounts, sized from the balance. Raises are dropped until a full losing run fits every limit. */
export function plan(c, balance, limits, dayRoom = Infinity) {
  const floor = Math.max(paysWell(c) ? MIN_STAKE_HIGH : MIN_STAKE, limits.min_stake), biggest = Math.min(limits.max_stake, (balance * limits.max_exposure_pct) / 100)
  const base = Math.max(floor, cents(Math.min((balance * c.stake_pct) / 100, biggest)))
  const out = { balance, base, take_profit: cents((balance * c.take_profit_pct) / 100), stop_loss: cents(Math.min((balance * c.stop_loss_pct) / 100, dayRoom)), steps: 0, ladder: [], problem: null }
  if (dayRoom < floor) return { ...out, problem: 'your daily loss limit is reached (Settings)' }
  for (let n = c.staking === 'martingale' ? c.max_steps : 0; n >= 0; n--) {
    const l = ladder({ ...c, base_stake: base, max_steps: n }, recoveryPayout(c))
    if (l.at(-1) <= biggest && l.reduce((a, b) => a + b, 0) <= out.stop_loss) return { ...out, steps: n, ladder: l }
  }
  if (out.stop_loss < cents((balance * c.stop_loss_pct) / 100)) return { ...out, problem: 'your daily loss limit is reached (Settings)' }
  return { ...out, problem: `the balance of ${balance.toFixed(2)} is too small: the smallest stake is ${floor.toFixed(2)} and the stop loss is only ${out.stop_loss.toFixed(2)}` }
}

/** plan() for the connected account, inside what is left of today's loss limit. */
export function accountPlan(c, client, risk) {
  const balance = client.account?.balance
  if (balance == null) return null
  const limits = risk.config(), st = risk.state(balance, client.health.loginid)
  return plan(c, balance, limits, cents((st.day_start_balance * limits.max_daily_loss_pct) / 100 + st.daily_pnl))
}

export const pctOf = (profit, stake) => `${profit > 0 ? '+' : ''}${Math.round((profit / stake) * 100)}%`
/** Money won and lost, for the average win and average loss. */
export const tally = (s, profit) => { const k = profit > 0 ? 'won' : 'lost'; s[k] = +((s[k] || 0) + Math.abs(profit)).toFixed(2) }

/** Wait until an execute() result is settled, reconciling first if its outcome is unknown. null: nothing was bought. */
export async function settled(exe, store, res) {
  let cid = res.contract_id
  if (!res.ok) {
    if (res.status !== 'UNKNOWN') return null
    await waitFor(() => !exe.unresolvedOrders().length, 180000, 1000)
    const o = store.where('orders', (y) => y.coid === res.coid)[0]
    if (o?.status !== 'BOUGHT') return null
    cid = o.contract_id
  }
  const row = () => store.where('trades', (t) => t.contract_id === cid)[0]
  for (let k = 0; row()?.status === 'open'; k++) { await sleep(250); if (k % 20 === 19) await exe.pollOpen() }   // even after Stop: the result still counts
  return row()
}

// ---------------- the trader ----------------
const MIN_RECOVERY_PAYOUT = 0.8   // recovering a loss on a smaller payout needs huge stakes
const TICKS_KEPT = 50000, WATCH = 6, SCAN_PARALLEL = 4
/** Deriv limits how fast it can be asked and drops busy connections: slow down, reconnect and ask again. */
export async function patient(client, fn, tries = 6) {
  for (let k = 1; ; k++) {
    try { return await fn() } catch (e) {
      const refused = e instanceof DerivError && !/ratelimit/i.test(e.code || '')
      if (refused || k >= tries) throw e
      if (e instanceof DerivError) await sleep(1500 * k)
      else if (!(await client.waitReady(30000))) throw e
    }
  }
}
const waitFor = async (fn, ms, step = 250) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(step) } return false }

export class Autopilot {
  constructor({ client, exe, store, risk, bus }) {
    Object.assign(this, { client, exe, store, risk, bus })
    this.ticks = new Map(); this.candles = new Map(); this.board = null; this.watching = new Map(); this.payouts = new Map()
    this.running = false; this.runId = 0; this.session = null; this.scanning = null; this.note = 'Stopped'
  }

  config() {
    const saved = Object.entries(this.store.kv('autopilot_config', {}) || {}).filter(([k]) => k in DEFAULTS)   // skip settings of older versions
    return { ...DEFAULTS, ...Object.fromEntries(saved) }
  }
  /** The next round's amounts at the current balance, inside what is left of today's loss limit. */
  sizing() { return accountPlan(this.config(), this.client, this.risk) }
  configure(changes) {
    if (this.running) throw Object.assign(new Error('stop Autopilot before changing its settings'), { status: 400 })
    const cfg = checkConfig({ ...this.config(), ...changes })
    this.store.setKv('autopilot_config', cfg)
    return cfg
  }

  say(note, log = false) {
    this.note = note
    if (log) this.store.audit('autopilot', note)
    this.bus.publish('autopilot', { note })
  }

  get real() { return !this.client.health.is_virtual }
  /** Real money never trades an unproven rule, whatever the setting says. */
  evidence() { return this.real ? 'proven' : this.config().evidence }

  status() {
    const c = this.config(), b = this.board, r = this.running ? this.session.round : null
    return { running: this.running, note: this.note, config: c, evidence: this.evidence(), real: this.real, scanning: this.scanning, bots: BOTS, session: this.session,
      plan: r ? { ...r.plan } : this.sizing(), watching: [...this.watching.keys()],
      board: b && { at: b.at, markets: b.markets, tested: b.tested, finalists: b.finalists, need: b.need, proven: b.proven,
        rules: b.rules.filter((x) => x.quoted).slice(0, 25).map((x) => ({ ...x, label: CONTRACTS[x.contract].label, setup_label: SETUPS[x.setup][0] })) } }
  }

  start() {
    if (this.running) return
    if (this.busy?.()) throw Object.assign(new Error('stop the Digit Analyser bot first: one bot at a time'), { status: 400 })
    checkConfig(this.config())
    const [ok, why] = this.exe.tradingPermission()
    if (!ok) throw Object.assign(new Error(why), { status: 400 })
    if (this.real && this.store.kv('mode', 'demo') !== 'full') throw Object.assign(new Error('choose Full auto in Settings before running Autopilot on a real account'), { status: 400 })
    this.running = true
    this.payouts.clear()
    this.session = { started: now(), ended: null, pnl: 0, trades: 0, wins: 0, staked: 0, worst: 0, won: 0, lost: 0, reason: null, last: null, round: null, rounds: [], curve: [0], trail: [] }
    this.say('Autopilot started', true)
    const id = ++this.runId
    this.loop(id).catch((e) => { console.error('autopilot', e); if (id === this.runId) this.stop(`stopped after an error: ${e.message}`) })
  }

  stop(reason = 'stopped by you') {
    if (!this.running) return
    this.running = false; this.runId++
    if (this.session) { this.session.ended = now(); this.session.reason = reason }
    this.unwatch([])
    this.say(`Autopilot ${reason}. Session result ${this.session.pnl.toFixed(2)} over ${this.session.trades} trades.`, true)
  }

  /** Size a new round from the balance as it is now. */
  newRound(p = this.sizing()) {
    const s = this.session
    s.round = { n: s.rounds.length + 1, plan: p, pnl: 0, trades: 0, step: 0 }
    this.say(`Round ${s.round.n}: first stake ${p.base.toFixed(2)}, take profit ${p.take_profit.toFixed(2)}, stop loss ${p.stop_loss.toFixed(2)}`, true)
  }

  /** Take profit or stop loss: close the round. The loop then rescans every market and starts the next one. */
  endRound(result) {
    const s = this.session, r = s.round
    s.rounds.push({ n: r.n, result, pnl: r.pnl, trades: r.trades, ended: now() })
    s.round = null
    this.say(`Round ${r.n} ${result === 'tp' ? 'reached take profit' : 'hit stop loss'}: ${r.pnl.toFixed(2)} over ${r.trades} trades`, true)
    if (!this.config().auto_restart) this.stop(result === 'tp' ? 'reached your take profit' : 'hit your stop loss')
  }

  // ---------- scanning ----------
  async markets() { return (await this.client.activeSymbols()).filter((s) => s.exchange_is_open && !s.is_trading_suspended) }

  /** Add recent history to what is already held, so the evidence grows for as long as Autopilot runs. */
  async pullTicks(s) {
    const old = this.ticks.get(s.symbol), pages = old ? 1 : 2
    const seen = new Map(old ? old.epochs.map((e, i) => [e, old.prices[i]]) : [])
    let end = 'latest', dec = old?.dec
    for (let p = 0; p < pages; p++) {
      const r = await patient(this.client, () => this.client.request({ ticks_history: s.symbol, style: 'ticks', count: 5000, end }))
      const t = r.history?.times || []
      dec ??= r.pip_size ?? Math.max(0, Math.round(-Math.log10(s.pip_size || s.pip || 0.01)))
      t.forEach((e, i) => seen.set(+e, +r.history.prices[i]))
      if (t.length < 100) break
      end = String(t[0] - 1)
    }
    const epochs = [...seen.keys()].sort((a, b) => a - b).slice(-TICKS_KEPT)
    this.ticks.set(s.symbol, { epochs, prices: epochs.map((e) => seen.get(e)), dec })
  }

  /** The contracts Deriv sells on this market right now, from its own catalogue. */
  async sold(symbol, wanted) {
    try { await patient(this.client, () => this.exe.contractsFor(symbol)) } catch (e) { if (e instanceof DerivError) return []; throw e }
    const out = []
    for (const cid of wanted) {
      const c = CONTRACTS[cid]
      const type = buildProposal(c.contract, c.direction, symbol, 1, 'USD').contract_type
      if (!(await this.exe.checkAvailable(symbol, type, c.contract))) out.push(cid)
    }
    return out
  }

  async pullCandles(s) {
    const c = await patient(this.client, () => this.client.candles(s.symbol, 300, 5000))
    this.candles.set(s.symbol, c.slice(0, -1).map((x) => ({ epoch: +x.epoch, open: +x.open, high: +x.high, low: +x.low, close: +x.close })))
  }

  async scan() {
    if (this.scanning) return this.board
    const wanted = BOTS[this.config().bot].contracts, id = this.runId
    this.scanning = { done: 0, total: 0 }
    try {
      const list = await this.markets(), queue = [...list], rules = []
      this.scanning.total = list.length
      const work = async () => {
        while (queue.length && id === this.runId) {
          const s = queue.shift()
          const contracts = await this.sold(s.symbol, wanted)
          for (const [src, pull] of [['ticks', 'pullTicks'], ['candles', 'pullCandles']]) {
            if (!contracts.some((x) => CONTRACTS[x].src === src)) continue
            try {
              await this[pull](s)
              const raw = this[src].get(s.symbol)
              rules.push(...measure(s.symbol, src, src === 'ticks' ? tickFeatures(raw.prices, raw.dec) : candleFeatures(raw), contracts))
            } catch (e) { if (!(e instanceof DerivError)) throw e }   // Deriv has no such history for this market: skip it
            await sleep(0)
          }
          this.scanning.done++
          this.bus.publish('autopilot', { scanning: { ...this.scanning } })
        }
      }
      await Promise.all(Array.from({ length: SCAN_PARALLEL }, work))
      if (id !== this.runId) return this.board
      await this.requote(rules)
      this.board = { at: now(), markets: list.length, ...rank(rules) }
      this.store.audit('autopilot', `scanned ${list.length} markets, ${this.board.tested} rules: ${this.board.proven} proven`)
      return this.board
    } finally { this.scanning = null; this.bus.publish('autopilot', {}) }
  }

  /** Replace assumed payouts with Deriv's own quotes for the rules that could be traded. */
  async requote(rules) {
    const top = new Set()
    for (const x of rules.filter((y) => y.z_picked >= 2).sort((a, b) => b.z_unseen - a.z_unseen).slice(0, 80).concat([...rules].sort((a, b) => b.ev - a.ev).slice(0, 40))) top.add(`${x.symbol}|${x.contract}`)
    const id = this.runId, stake = this.sizing()?.base || 10   // cent rounding makes small stakes pay less, so quote the real one
    for (const k of [...top]) {   // one at a time: Deriv stops answering quotes sent in bursts
      if (id !== this.runId) return
      if (this.payouts.get(k)?.at > now() - 3600) continue
      const [symbol, cid] = k.split('|')
      try {
        await sleep(150)
        this.payouts.set(k, { at: now(), payout: await patient(this.client, () => this.exe.quote(symbol, CONTRACTS[cid].contract, CONTRACTS[cid].direction, stake)) })
      } catch (e) {
        if (e instanceof DerivError && !/ratelimit/i.test(e.code || '')) this.payouts.set(k, { at: now(), payout: null })   // not offered here
      }
    }
    for (let i = rules.length - 1; i >= 0; i--) {
      const q = this.payouts.get(`${rules[i].symbol}|${rules[i].contract}`)
      if (!q) continue
      if (q.payout == null) rules.splice(i, 1)
      else rules[i] = { ...score(rules[i], q.payout), quoted: true }
    }
  }

  // ---------- live watching ----------
  /** The rules worth waiting for now, best first, on at most WATCH markets. */
  picks() {
    const c = this.config(), min = c.staking === 'martingale' ? recoveryPayout(c) : 0
    const sold = (this.board?.rules || []).filter((x) => x.payout >= min && this.payouts.get(`${x.symbol}|${x.contract}`)?.payout)
    const cheapest = new Map()   // Deriv pays less for the same bet on some markets: an unproven setup only trades where its cut is lowest
    for (const x of sold) cheapest.set(x.contract, Math.min(cheapest.get(x.contract) ?? 1, cost(x.contract, x.payout)))
    const pool = sold.filter((x) => x.proven || (this.evidence() === 'best' && cost(x.contract, x.payout) <= cheapest.get(x.contract) + 0.003))
    const syms = new Set(), out = []
    for (const x of pool) { if (!syms.has(x.symbol) && syms.size >= WATCH) continue; syms.add(x.symbol); out.push(x); if (out.length >= 12) break }
    return out
  }

  async watch(picks) {
    const want = new Set(picks.map((x) => `${x.symbol}|${CONTRACTS[x.contract].src}`))
    await this.unwatch(want)
    for (const k of want) {
      if (this.watching.has(k)) continue
      const [symbol, src] = k.split('|')
      this.watching.set(k, { fresh: false })
      const payload = src === 'ticks' ? { ticks: symbol } : { ticks_history: symbol, style: 'candles', granularity: 300, count: 2, end: 'latest', adjust_start_time: 1 }
      try { await this.client.subscribe(`auto:${k}`, payload, (m) => this.onStream(k, symbol, src, m)) } catch { this.watching.delete(k) }
    }
  }

  unwatch(keep) {
    const keepSet = new Set(keep), gone = [...this.watching.keys()].filter((k) => !keepSet.has(k))
    for (const k of gone) this.watching.delete(k)
    return Promise.all(gone.map((k) => this.client.unsubscribe(`auto:${k}`)))
  }

  onStream(k, symbol, src, m) {
    const w = this.watching.get(k)
    if (!w) return
    if (src === 'ticks' && m.tick) {
      const h = this.ticks.get(symbol), e = +m.tick.epoch
      if (!h || e <= h.epochs.at(-1)) return
      h.epochs.push(e); h.prices.push(+m.tick.quote)
      if (h.epochs.length > TICKS_KEPT + 5000) { h.epochs.splice(0, 5000); h.prices.splice(0, 5000) }
      w.fresh = true
    } else if (src === 'candles' && m.ohlc) {   // the forming candle; it is closed once a later one opens
      const o = m.ohlc, open = +o.open_time, h = this.candles.get(symbol)
      if (h && w.bar && w.bar.epoch < open && w.bar.epoch > (h.at(-1)?.epoch ?? 0)) { h.push(w.bar); w.fresh = true }
      w.bar = { epoch: open, open: +o.open, high: +o.high, low: +o.low, close: +o.close }
    }
  }

  /** The best watched rule whose setup is present on data that has just arrived. */
  entry(picks) {
    const fresh = new Map()
    for (const [k, w] of this.watching) if (w.fresh) { w.fresh = false; fresh.set(k, true) }
    const cache = new Map()
    for (const x of picks) {
      const src = CONTRACTS[x.contract].src, k = `${x.symbol}|${src}`
      if (!fresh.has(k)) continue
      if (!cache.has(k)) { const h = this[src].get(x.symbol); cache.set(k, src === 'ticks' ? tickFeatures(h.prices.slice(-200), h.dec) : candleFeatures(h.slice(-200))) }
      const f = cache.get(k)
      if (SETUPS[x.setup][1](f, f.n - 1)) return x
    }
    return null
  }

  // ---------- trading ----------
  roundOver() {
    const r = this.session.round
    if (!r) return null
    if (r.pnl >= r.plan.take_profit) return 'tp'
    return r.plan.stop_loss + r.pnl < r.plan.base ? 'sl' : null   // less than one stake left
  }
  done() {
    const s = this.session, c = this.config()
    if (s.trades >= c.max_trades) return `finished ${c.max_trades} trades`
    if (now() - s.started >= c.max_minutes * 60) return `finished its ${c.max_minutes} minutes`
    return null
  }

  async loop(id) {
    const live = () => this.running && this.runId === id
    let next = 0, picks = []
    while (live()) {
      const end = this.done()
      if (end) return this.stop(end)
      if (this.store.kv('global_stop')) return this.stop('stopped by the emergency stop')
      if (!this.client.health.authorized) { this.say('Waiting for the Deriv connection'); await sleep(2000); continue }
      const over = this.roundOver()
      if (over) { this.endRound(over); next = 0; continue }
      const sus = this.risk.suspension()
      if (sus && sus.kind !== 'streak') return this.stop(`stopped by the risk manager: ${sus.reason}`)
      if (!this.session.round) {
        const p = this.sizing()
        if (!p) { await sleep(1000); continue }
        if (p.problem) return this.stop(`stopped: ${p.problem}`)
      }
      if (now() >= next) {
        this.say('Scanning every open market...')
        try { await this.scan() } catch (e) { this.say(`Scan interrupted: ${e.message}. Trying again.`); await sleep(5000); continue }
        if (!live()) return
        next = now() + this.config().rescan_minutes * 60
        picks = this.picks()
        await this.watch(picks)
      }
      if (!picks.length) { this.say(`${this.evidence() === 'proven' ? 'No proven edge' : 'Nothing tradable'} in ${this.board.tested} setups on ${this.board.markets} markets, so no trade. Next scan at ${new Date(next * 1000).toLocaleTimeString()}.`); await sleep(2000); continue }
      if (!this.session.round) { const p = this.sizing(); if (!p || p.problem) continue; this.newRound(p) }
      const x = this.entry(picks)
      if (!x) { this.say(`Watching ${this.watching.size} market feeds for the best entry`); await sleep(100); continue }
      await this.trade(x, id)
    }
  }

  async trade(x, id) {
    const c = this.config(), s = this.session, r = s.round, p = r.plan, spec = CONTRACTS[x.contract]
    const steps = ladder({ ...c, base_stake: p.base, max_steps: p.steps }, x.payout)
    if (r.step >= steps.length) r.step = 0
    let stake = steps[r.step]
    const room = Math.round((p.stop_loss + r.pnl) * 100) / 100
    if (stake > room) {   // never risk more than what is left of the stop loss
      r.step = 0; stake = p.base   // roundOver() already made sure one first stake fits
    }
    const step = r.step   // the raise this trade is on
    const what = `${spec.label} on ${x.symbol} (${SETUPS[x.setup][0]})`
    this.say(`Buying ${what}, stake ${stake.toFixed(2)}${r.step ? `, recovery step ${r.step}` : ''}`)
    const res = await this.exe.execute({ bot_id: 'autopilot', symbol: x.symbol, direction: spec.direction, contract: spec.contract, stake, confidence: null,
      payout_assumption: (x.payout * 0.99) / 0.95,   // execution allows 5% slippage; Autopilot allows 1%, or the edge is gone
      features: { rule: x.id, step: r.step, ev: x.ev, proven: x.proven } })
    if (!res.ok) {
      const no = `Not bought: ${res.message}`
      this.say(no, this.refused !== no)   // log a repeated refusal once
      this.refused = no
      if (res.status === 'RISK_REJECTED' && r.step) r.step = 0   // the risk manager outranks the recovery ladder
      if (res.status !== 'UNKNOWN') { await sleep(res.status === 'RISK_REJECTED' ? 15000 : 2000); return }
    }
    const t = await settled(this.exe, this.store, res)
    if (!t) return
    const profit = t.profit || 0
    s.trades++; s.staked = +(s.staked + stake).toFixed(2); s.pnl = +(s.pnl + profit).toFixed(2); s.worst = Math.min(s.worst, s.pnl)
    r.trades++; r.pnl = +(r.pnl + profit).toFixed(2)
    tally(s, profit)
    if (profit > 0) { s.wins++; r.step = 0 } else r.step = r.step < steps.length - 1 ? r.step + 1 : 0
    s.last = { ts: now(), what, stake, profit, margin: profit / stake, step }
    s.trail = [s.last, ...s.trail].slice(0, 12)
    s.curve.push(s.pnl)
    if (s.curve.length > 400) s.curve = s.curve.filter((_, i) => i % 2 === 0 || i === s.curve.length - 1)
    if (id === this.runId) this.say(`${profit > 0 ? 'Won' : 'Lost'} ${Math.abs(profit).toFixed(2)} (${pctOf(profit, stake)} of the stake) on ${what}`)
    this.bus.publish('autopilot', {})
  }
}
