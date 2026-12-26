// Live last-digit analysis of one market: distribution, runs, a prediction for the next tick, and an honest score of it.
import { CONTRACTS, tickFeatures } from './autopilot.js'

const KEEP = 1000, WARMUP = 500, PRIOR = 200
export const SHOWN = ['even', 'odd', 'over4', 'under5', 'over1', 'under8', 'over0', 'under9']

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
  even() { const [w, n] = this.seen.get(this.state) || [0, 0]; return (w + PRIOR / 2) / (n + PRIOR) }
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
    const need = payout == null ? null : 1 / (1 + payout)
    return { id, label: c.label, fair: c.fair, seen: n > 1 ? hits / (n - 1) : null, payout, need, cost: payout == null ? null : 1 - c.fair * (1 + payout) }
  })
  const need = rows.find((r) => r.id === side).need, chance = Math.max(pEven, 1 - pEven)
  return { n, counts, uneven_p: unevenness(counts), last: digits.slice(-30), run: { side: n ? (digits[n - 1] % 2 ? 'odd' : 'even') : null, length: run },
    even_share: n ? counts.filter((_, d) => d % 2 === 0).reduce((a, b) => a + b, 0) / n : null,
    prediction: { side, chance, need, worth_it: need != null && chance > need }, score: { made, right, recent: recent.slice(-30) }, rows }
}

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
  async quoteAll(symbol) {
    for (const id of SHOWN) {
      if (symbol !== this.symbol) return
      try { const p = await this.exe.quote(symbol, CONTRACTS[id].contract, CONTRACTS[id].direction); if (symbol === this.symbol) this.payouts[id] = p } catch { /* not sold here */ }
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
