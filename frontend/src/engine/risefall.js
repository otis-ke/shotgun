// Rise/Fall bot for the Trade page: reads one market tick by tick, picks Rise or Fall, and trades it in stop loss rounds.
import { DigitFeed, DigitTrader } from './digits.js'

const KEEP = 2000, WARMUP = 300, PRIOR = 2000   // a strategy's recent record counts against this many 50/50 trades, or luck would decide
export const DURATIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

/** Indicators for every tick, from that tick and earlier ones only. */
export function indicators(p) {
  const n = p.length, fast = new Float64Array(n), slow = new Float64Array(n), sd = new Float64Array(n), z = new Float64Array(n), rsi = new Float64Array(n).fill(50), dir = new Int8Array(n)
  let up = 0, down = 0, s = 0, s2 = 0
  for (let i = 0; i < n; i++) {
    const v = p[i] - p[0], d = i ? p[i] - p[i - 1] : 0
    fast[i] = i ? fast[i - 1] + (v - fast[i - 1]) * (2 / 11) : v
    slow[i] = i ? slow[i - 1] + (v - slow[i - 1]) * (2 / 41) : v
    s += v; s2 += v * v
    if (i >= 20) { const u = p[i - 20] - p[0]; s -= u; s2 -= u * u }
    if (i >= 19) { const m = s / 20; sd[i] = Math.sqrt(Math.max(0, s2 / 20 - m * m)); z[i] = sd[i] > 1e-9 ? (v - m) / sd[i] : 0 }
    up += (Math.max(d, 0) - up) / 14; down += (Math.max(-d, 0) - down) / 14
    rsi[i] = up + down > 0 ? (100 * up) / (up + down) : 50
    dir[i] = Math.sign(d)
  }
  return { n, p, fast, slow, sd, z, rsi, dir }
}

/** Each returns 1 (Rise), -1 (Fall) or 0 (wait) for tick i. */
export const READERS = {
  trend: { name: 'Trend', about: 'Follows the direction of the last 40 ticks.', at: (f, i) => { const g = f.fast[i] - f.slow[i]; return Math.abs(g) > f.sd[i] * 0.5 ? Math.sign(g) : 0 } },
  momentum: { name: 'Momentum', about: 'Goes with 3 moves in a row.', at: (f, i) => (f.dir[i] && f.dir[i] === f.dir[i - 1] && f.dir[i] === f.dir[i - 2] ? f.dir[i] : 0) },
  reversal: { name: 'Reversal', about: 'Bets on a turn after a stretched move.', at: (f, i) => (f.z[i] > 2 ? -1 : f.z[i] < -2 ? 1 : 0) },
  rsi: { name: 'RSI', about: 'Buys oversold, sells overbought.', at: (f, i) => (f.rsi[i] > 70 ? -1 : f.rsi[i] < 30 ? 1 : 0) },
}

/** How a reader's calls did: Deriv enters on the next tick and settles `ticks` later; an equal price loses. One trade at a time. */
export function record(f, reader, ticks, from = 40, to = f.n) {
  let wins = 0, trades = 0
  for (let i = from; i + ticks + 1 < to; i++) {
    const d = READERS[reader].at(f, i)
    if (!d) continue
    trades++; wins += Math.sign(f.p[i + 1 + ticks] - f.p[i + 1]) === d ? 1 : 0
    i += ticks
  }
  return { wins, trades, chance: (wins + PRIOR / 2) / (trades + PRIOR) }
}

export const RF_STRATEGIES = {
  auto: { name: 'Auto', about: 'Tests all four on this market\'s last 2,000 ticks and uses the best one that has a signal.' },
  ...Object.fromEntries(Object.entries(READERS).map(([k, { name, about }]) => [k, { name, about }])),
}

/** What the bot would do now. pick is null while there is no signal. */
export function readMarket(prices, ticks, strategy, payouts = {}) {
  const f = indicators(prices), i = f.n - 1
  const rows = Object.keys(READERS).map((id) => { const r = record(f, id, ticks), side = i < 40 ? 0 : READERS[id].at(f, i); return { id, name: READERS[id].name, side: side > 0 ? 'rise' : side < 0 ? 'fall' : null, ...r, win_rate: r.trades ? r.wins / r.trades : null } })
  const able = rows.filter((r) => r.side && (strategy === 'auto' ? r.chance >= 0.5 : r.id === strategy)).sort((a, b) => b.chance - a.chance)[0]
  const payout = able ? payouts[able.side] ?? null : null
  const pick = able && payout != null ? { id: able.side, label: able.side === 'rise' ? 'Rise' : 'Fall', by: able.name, chance: able.chance, payout, need: 1 / (1 + payout), ev: able.chance * (1 + payout) - 1 } : null
  return { rows, pick, trend: f.fast[i] > f.slow[i] ? 'up' : 'down', rsi: f.rsi[i], stretch: f.z[i] }
}

export class RiseFallFeed extends DigitFeed {
  constructor(o) { super(o); this.key = 'risefall'; this.keep = KEEP; this.ticks = 5 }
  async quoteAll(symbol, stake = 1) {
    this.payouts = {}
    for (const [side, direction] of [['rise', 'UP'], ['fall', 'DOWN']]) {
      if (symbol !== this.symbol) return
      const ticks = this.ticks
      for (let k = 0; k < 4 && symbol === this.symbol && ticks === this.ticks; k++) {   // Deriv limits how often it can be asked
        try { const p = await this.exe.quote(symbol, { family: 'rise_fall', duration: ticks, duration_unit: 't' }, direction, stake); if (symbol === this.symbol && ticks === this.ticks) this.payouts[side] = p; break } catch { await new Promise((r) => setTimeout(r, 1500 * (k + 1))) }
      }
      this.bus.publish(this.key, { symbol })
    }
  }
  read(strategy) {
    if (!this.symbol || !this.prices.length) return { symbol: this.symbol, error: this.error, n: 0 }
    const k = [this.symbol, this.epoch, this.ticks, strategy, this.payouts.rise, this.payouts.fall].join()
    if (this.memo?.k !== k) this.memo = { k, v: readMarket(this.prices, this.ticks, strategy, this.payouts) }
    return { symbol: this.symbol, n: this.prices.length, price: this.prices.at(-1).toFixed(this.dec), payouts: { ...this.payouts }, ...this.memo.v }
  }
}

/** The digit bot's rounds, stop loss and martingale, with Rise/Fall signals. */
export class RiseFallTrader extends DigitTrader {
  get id() { return 'risefall' }
  get title() { return 'rise/fall bot' }
  get storeKey() { return 'risefall_bot' }
  get strategies() { return RF_STRATEGIES }
  get defaults() { return { ...super.defaults, strategy: 'auto', duration: 5 } }
  check(c) {
    super.check(c)
    if (!DURATIONS.includes(c.duration)) throw Object.assign(new Error('duration must be 1 to 10 ticks'), { status: 400 })
    return c
  }
  configure(changes) {
    const c = super.configure(changes)
    if (c.duration !== this.feed.ticks) { this.feed.ticks = c.duration; if (this.feed.symbol) this.feed.quoteAll(this.feed.symbol, c.stake).catch(() => {}) }
    return c
  }
  ladderPayout() { return 0.86 }   // the lowest Rise/Fall payout seen is 0.88
  quotes(stake) { return this.feed.quoteAll(this.feed.symbol, stake) }
  choose() { const d = this.feed.read(this.config().strategy); return d.n >= WARMUP ? d.pick : null }
  waiting() {
    if (this.feed.prices.length < WARMUP) return 'Collecting ticks'
    const auto = this.config().strategy === 'auto', best = auto && this.feed.read('auto').rows.some((r) => r.chance >= 0.5)
    return auto && !best ? 'Auto is holding back: all four were right less than half the time here. Try another market or trade length, or pick one yourself.' : 'Reading the market, waiting for a signal'
  }
  order(x) { return { direction: x.id === 'rise' ? 'UP' : 'DOWN', contract: { family: 'rise_fall', duration: this.feed.ticks, duration_unit: 't' } } }
  outcome() { return {} }
  status() { return { ...this.feed.read(this.config().strategy), bot: this.botStatus() } }
}
