// Practice account: Deriv's real live prices and real payout quotes (public feed, no login), pretend money.
// It answers the same calls as a signed-in DerivClient, so bots, Autopilot, risk limits and history run unchanged.
import { DerivClient, DerivError, PUBLIC_WS_URL } from './deriv.js'

export const PAPER_ACCOUNT = { loginid: 'PRACTICE', currency: 'USD', is_virtual: true }
const START = 10000, KEY = 'paper'

const SPAN = { s: 1, m: 60, h: 3600, d: 86400 }
const PATH = ['ONETOUCH', 'NOTOUCH', 'RANGE', 'UPORDOWN', 'RESETCALL', 'RESETPUT', 'ACCU', 'MULTUP', 'MULTDOWN', 'TURBOSLONG', 'TURBOSSHORT']   // every tick matters, not just the last
const OPEN_ENDED = ['ACCU', 'MULTUP', 'MULTDOWN']
const PLAIN = ['CALL', 'PUT', 'CALLE', 'PUTE', 'HIGHER', 'LOWER', 'EXPIRYRANGE', 'EXPIRYMISS', 'ASIANU', 'ASIAND', 'TICKHIGH', 'TICKLOW', 'RUNHIGH', 'RUNLOW', 'VANILLALONGCALL', 'VANILLALONGPUT',
  'DIGITEVEN', 'DIGITODD', 'DIGITOVER', 'DIGITUNDER', 'DIGITMATCH', 'DIGITDIFF']
/** "+0.5" is a distance from the entry price; "5020.4" is a price. */
const level = (entry, b) => (/^[+-]/.test(String(b)) ? entry + +b : +b)
const cut2 = (x) => Math.floor(x * 100 + 1e-6) / 100

/** Profit now of an accumulator or multiplier, from the running state. */
export function openProfit(c) {
  const r = c.run
  if (!r) return 0
  if (c.type === 'ACCU') return +(cut2(c.stake * (1 + c.growth) ** r.n) - c.stake).toFixed(2)
  const move = (r.last / r.entry - 1) * (c.type === 'MULTUP' ? 1 : -1)
  return Math.max(-c.stake, Math.round((c.stake * c.multiplier * move - (c.commission || 0)) * 100) / 100)
}

/** Feeds one tick to a path contract. Returns {won, profit, entry, exit, epoch} once it is decided. */
export function step(c, t) {
  const r = c.run, end = c.duration_unit === 't' || !c.duration ? null : c.start + c.duration * SPAN[c.duration_unit]
  const over = (won, exit = t, profit = null) => ({ won, profit: profit == null ? (won ? +(c.payout - c.stake).toFixed(2) : -c.stake) : +profit.toFixed(2), entry: c.run.entry, exit: exit.price, epoch: exit.epoch })
  if (!r) {
    if (t.epoch <= c.start && c.type !== 'MULTUP' && c.type !== 'MULTDOWN') return null
    c.run = { entry: c.type.startsWith('MULT') && c.spot ? c.spot : t.price, n: 0, last: t.price, at: t.epoch, from: t.epoch, mid: null }
    if (!c.type.startsWith('MULT')) return null
    return step(c, { ...t, first: true })
  }
  if (t.epoch <= r.at && !t.first) return null
  const prev = r.last, prevAt = r.at, expired = end != null && t.epoch > end   // the last tick at or before the end already counted
  if (!expired) { r.n++; r.last = t.price; r.at = t.epoch }
  const done = expired || (c.duration_unit === 't' && r.n >= c.duration), exit = expired ? { price: prev, epoch: prevAt } : t, p = exit.price
  if (c.type === 'ACCU') {
    if (Math.abs(t.price - prev) > prev * c.band) { r.n--; return over(false) }
    const g = openProfit(c)
    return (c.take_profit && g >= c.take_profit) || r.n >= (c.max_ticks || Infinity) ? over(true, t, g) : null
  }
  if (OPEN_ENDED.includes(c.type)) {
    const g = openProfit(c)
    return g <= -c.stake || (c.stop_loss && g <= -c.stop_loss) || (c.take_profit && g >= c.take_profit) ? over(g > 0, t, g) : null
  }
  if (c.type.startsWith('RESET')) {
    const up = c.type === 'RESETCALL', half = c.duration_unit === 't' ? r.n >= Math.floor(c.duration / 2) : t.epoch >= c.start + (end - c.start) / 2
    if (r.mid == null && half) r.mid = c.duration_unit !== 't' && t.epoch > c.start + (end - c.start) / 2 ? prev : t.price
    if (!done) return null
    const from = up ? Math.min(r.entry, r.mid ?? r.entry) : Math.max(r.entry, r.mid ?? r.entry)
    return over(up ? p > from : p < from, exit)
  }
  if (c.type.startsWith('TURBOS')) {
    const long = c.type === 'TURBOSLONG', b = level(r.entry, c.barrier)
    if (!expired && (long ? t.price <= b : t.price >= b)) return over(false)
    if (!done) return null
    const pay = cut2(c.units * Math.abs(p - b)); return over(pay > c.stake, exit, pay - c.stake)
  }
  const hi = level(r.entry, c.barrier), lo = c.barrier2 == null ? null : level(r.entry, c.barrier2)
  const hit = !expired && (lo != null ? t.price >= hi || t.price <= lo : hi >= r.entry ? t.price >= hi : t.price <= hi)
  const good = c.type === 'ONETOUCH' || c.type === 'UPORDOWN'
  return hit ? over(good) : done ? over(!good, exit) : null
}

/** Did the contract win? ticks: [{epoch, price}] after purchase, oldest first. null = not decided yet. */
export function settle(c, ticks, serverNow) {
  const entry = ticks[0]
  if (!entry) return null
  let exit
  if (c.duration_unit === 't') {
    // digits, Asian and High/Low Tick use the N ticks after purchase; the others enter on the next tick and settle N ticks later
    exit = ticks[/^(DIGIT|ASIAN|TICK)/.test(c.type) ? c.duration - 1 : c.duration]
    if (!exit) return null
  } else {
    const end = c.start + c.duration * { s: 1, m: 60, h: 3600, d: 86400 }[c.duration_unit]
    if (serverNow <= end) return null
    exit = ticks.filter((t) => t.epoch <= end).at(-1) || entry
  }
  const d = Math.round(exit.price * 10 ** c.decimals) % 10, b = +c.barrier
  const x = exit.price, e = entry.price, seen = ticks.slice(0, c.duration).map((t) => t.price), mean = seen.reduce((a, v) => a + v, 0) / seen.length, chosen = ticks[(c.selected_tick || 1) - 1]?.price
  const all = (up) => ticks.slice(1, c.duration + 1).every((t, i) => (up ? t.price > ticks[i].price : t.price < ticks[i].price))
  const inside = c.barrier2 != null && x < level(e, c.barrier) && x > level(e, c.barrier2)
  if (c.type.startsWith('VANILLA')) {   // pays per point past the strike
    const pay = cut2(c.units * Math.max(0, (x - level(e, c.barrier)) * (c.type === 'VANILLALONGCALL' ? 1 : -1)))
    return { won: pay > c.stake, profit: +(pay - c.stake).toFixed(2), entry: e, exit: x, epoch: exit.epoch }
  }
  const won = { CALLE: x >= e, PUTE: x <= e, HIGHER: x > level(e, c.barrier), LOWER: x < level(e, c.barrier), EXPIRYRANGE: inside, EXPIRYMISS: !inside,
    ASIANU: x > mean, ASIAND: x < mean, TICKHIGH: chosen === Math.max(...seen), TICKLOW: chosen === Math.min(...seen), RUNHIGH: all(true), RUNLOW: all(false), DIGITMATCH: d === b, DIGITDIFF: d !== b,
    CALL: exit.price > entry.price, PUT: exit.price < entry.price, DIGITEVEN: d % 2 === 0, DIGITODD: d % 2 === 1, DIGITOVER: d > b, DIGITUNDER: d < b }[c.type]
  return { won, entry: entry.price, exit: exit.price, epoch: exit.epoch }
}

export class PaperClient extends DerivClient {
  constructor(store, url = PUBLIC_WS_URL) {
    super(url)
    this.store = store; this.quotes = new Map(); this.watchers = new Map(); this.serverNow = 0
    this.book = store.kv(KEY) || { balance: START, next: 1, contracts: {} }
  }
  save() { this.store.setKv(KEY, this.book) }

  async onConnected() {
    Object.assign(this.health, { authorized: true, ...PAPER_ACCOUNT })
    this.account = { balance: this.book.balance, currency: 'USD' }
    this.emit('authorized', { loginid: PAPER_ACCOUNT.loginid, is_virtual: true })
    await super.onConnected()
    clearInterval(this.settler)
    this.settler = setInterval(() => this.settleAll(), 1000)
  }
  stop() { clearInterval(this.settler); super.stop() }

  async subscribe(key, payload, cb) {   // account streams are answered here; market streams go to Deriv
    if (payload.balance) { this.watchers.set(key, cb); cb({ balance: { balance: this.book.balance, currency: 'USD' } }); return null }
    if (payload.proposal_open_contract) { this.watchers.set(key, cb); return null }
    return super.subscribe(key, payload, cb)
  }
  async unsubscribe(key) { if (!this.watchers.delete(key)) return super.unsubscribe(key) }

  async proposal(p) {
    const q = await super.proposal(p)
    this.quotes.set(q.id, { p, q, ask: +q.ask_price, payout: +q.payout, spot_time: +q.spot_time || +q.date_start || Math.floor(Date.now() / 1000) })
    if (this.quotes.size > 200) this.quotes.delete(this.quotes.keys().next().value)
    return q
  }

  async buy(id, max) {
    const q = this.quotes.get(id)
    if (!q) throw new DerivError('InvalidContractProposal', 'this price has expired')
    this.quotes.delete(id)
    const type = q.p.contract_type, d = q.q.contract_details || {}, lim = q.p.limit_order || {}
    if (![...PLAIN, ...PATH].includes(type) || q.p.cancellation || ((type === 'CALL' || type === 'PUT') && q.p.barrier)) throw new DerivError('OfferingsValidationError', 'the practice account does not support this contract')
    if (q.ask > max + 0.01) throw new DerivError('PriceMoved', 'the price has moved')
    if (q.ask > this.book.balance) throw new DerivError('InsufficientBalance', 'practice balance is too low')
    const cid = `9${String(this.book.next++).padStart(9, '0')}`
    this.book.balance = +(this.book.balance - q.ask).toFixed(2)
    this.book.contracts[cid] = { type: q.p.contract_type, symbol: q.p.symbol, duration: q.p.duration, duration_unit: q.p.duration_unit, barrier: q.p.barrier,
      stake: q.ask, payout: q.payout, start: q.spot_time, bought: Math.floor(Date.now() / 1000),
      ...(q.p.barrier2 != null && { barrier2: q.p.barrier2 }), ...(q.p.selected_tick && { selected_tick: q.p.selected_tick }),
      ...(type === 'ACCU' && { growth: q.p.growth_rate, band: +d.tick_size_barrier, max_ticks: +d.maximum_ticks || null, take_profit: +lim.take_profit || null }),
      ...(type.startsWith('MULT') && { multiplier: q.p.multiplier, commission: +q.q.commission || 0, spot: +q.q.spot, take_profit: +lim.take_profit || null, stop_loss: +lim.stop_loss || null }),
      ...(type.startsWith('TURBOS') && { barrier: String(q.q.barrier_spot_distance ?? d.barrier_spot_distance), units: +q.q.display_number_of_contracts }),
      ...(type.startsWith('VANILLA') && { units: +q.q.display_number_of_contracts }) }
    this.save(); this.pushBalance()
    return { contract_id: cid, buy_price: q.ask, payout: q.payout, purchase_time: Math.floor(Date.now() / 1000) }
  }

  pushBalance() { this.watchers.get('balance')?.({ balance: { balance: this.book.balance, currency: 'USD' } }) }

  poc(cid) {
    const c = this.book.contracts[cid]
    if (!c) throw new DerivError('InvalidContract', 'unknown practice contract')
    const r = c.result, live = !r && c.run ? { entry_spot: c.run.entry, current_spot: c.run.last, tick_count: c.run.n } : {}, open = !r && OPEN_ENDED.includes(c.type)
    return { ...live, ...(open && { is_valid_to_sell: c.run ? 1 : 0, bid_price: +(c.stake + openProfit(c)).toFixed(2) }), contract_id: cid, is_sold: r ? 1 : 0, status: r ? (r.won ? 'won' : 'lost') : 'open', profit: r ? r.profit : open ? +openProfit(c).toFixed(2) : 0, buy_price: c.stake,
      entry_spot: r?.entry, exit_tick: r?.exit, sell_time: r?.epoch }
  }

  async settleAll() {
    if (this.settling || !this.health.connected) return
    this.settling = true
    try {
      for (const [cid, c] of Object.entries(this.book.contracts)) if (!c.result) { try { await this.settleOne(cid, c) } catch { /* tried again next second */ } }
      const done = Object.keys(this.book.contracts).filter((k) => this.book.contracts[k].result)
      if (done.length > 300) { for (const k of done.slice(0, 100)) delete this.book.contracts[k]; this.save() }
    } finally { this.settling = false }
  }

  finish(cid, c, r) {
    c.result = r
    if (r.profit > -c.stake) this.book.balance = +(this.book.balance + c.stake + r.profit).toFixed(2)
    this.save(); this.pushBalance()
    this.watchers.get(`poc:${cid}`)?.({ proposal_open_contract: this.poc(cid) })
  }

  /** Path contracts read every tick since the last look, a page at a time. */
  async walk(cid, c) {
    for (let page = 0; page < 4; page++) {
      const from = c.cursor ?? c.start, wide = from + 3000 < Date.now() / 1000
      const r = await this.request({ ticks_history: c.symbol, style: 'ticks', start: from, end: wide ? String(from + 3000) : 'latest', count: 5000 })
      const ticks = (r.history?.times || []).map((e, i) => ({ epoch: +e, price: +r.history.prices[i] })).filter((x) => x.epoch > (c.run?.at ?? c.start))
      if (c.result) return   // sold while we were asking
      for (const t of ticks) { const res = step(c, t); if (res) return this.finish(cid, c, res) }
      c.cursor = wide ? from + 3000 : c.run?.at ?? c.start
      if (!wide) break
    }
    this.watchers.get(`poc:${cid}`)?.({ proposal_open_contract: this.poc(cid) })
  }

  async settleOne(cid, c) {
    if (PATH.includes(c.type)) return this.walk(cid, c)
    const secs = c.duration_unit === 't' ? 0 : c.duration * { s: 1, m: 60, h: 3600, d: 86400 }[c.duration_unit]
    const t = Math.floor(Date.now() / 1000)
    if (secs && t < c.bought + secs) return
    const grab = async (start, count, end = 'latest') => {
      const r = await this.request({ ticks_history: c.symbol, style: 'ticks', start, end, count })
      c.decimals ??= r.pip_size
      return (r.history?.times || []).map((e, i) => ({ epoch: +e, price: +r.history.prices[i] })).filter((x) => x.epoch > c.start)
    }
    let ticks
    if (secs) {   // the entry tick, then the last ticks before expiry (long contracts hold more ticks than one page)
      const end = c.start + secs, first = (await grab(c.start, 1000, String(c.start + 60)))[0]
      const last = await grab(Math.max(c.start, end - 60), 1000)
      if (!first || !last.some((x) => x.epoch > end)) return   // wait until the feed has passed the expiry time
      ticks = [first, ...last.filter((x) => x.epoch > first.epoch)]
    } else ticks = await grab(c.start, 1000)
    const r = settle(c, ticks, ticks.at(-1)?.epoch ?? 0)
    if (!r) return
    this.finish(cid, c, { ...r, profit: r.profit ?? (r.won ? +(c.payout - c.stake).toFixed(2) : -c.stake) })
  }

  async balance() { return { balance: this.book.balance, currency: 'USD' } }
  async contractStatus(cid) { return this.poc(cid) }
  list(open) { return Object.entries(this.book.contracts).filter(([, c]) => !c.result === open).map(([cid, c]) => ({ contract_id: cid, symbol: c.symbol, underlying_symbol: c.symbol,
    contract_type: c.type, buy_price: c.stake, purchase_time: c.bought, payout: c.payout, sell_price: c.result ? +(c.stake + c.result.profit).toFixed(2) : 0, sell_time: c.result?.epoch })) }
  async portfolio() { return this.list(true) }
  async profitTable(limit = 50) { return this.list(false).slice(-limit).reverse() }
  async statement() { return [] }
  async sell(cid) {
    const c = this.book.contracts[cid]
    if (!c || c.result) throw new DerivError('InvalidSellContractProposal', 'this contract is already closed')
    if (!OPEN_ENDED.includes(c.type)) throw new DerivError('NotSupported', 'on the practice account only accumulators and multipliers can be closed early')
    if (!c.run) throw new DerivError('InvalidSellContractProposal', 'wait for the first tick')
    await this.walk(cid, c)   // up to the newest tick first: a loss that has already happened cannot be sold away
    if (c.result) return { sold_for: +(c.stake + c.result.profit).toFixed(2) }
    const profit = +openProfit(c).toFixed(2)
    this.finish(cid, c, { won: profit > 0, profit, entry: c.run.entry, exit: c.run.last, epoch: Math.max(c.run.at, Math.floor(Date.now() / 1000)) })
    return { sold_for: +(c.stake + profit).toFixed(2) }
  }
}
