// Practice account: Deriv's real live prices and real payout quotes (public feed, no login), pretend money.
// It answers the same calls as a signed-in DerivClient, so bots, Autopilot, risk limits and history run unchanged.
import { DerivClient, DerivError, PUBLIC_WS_URL } from './deriv.js'

export const PAPER_ACCOUNT = { loginid: 'PRACTICE', currency: 'USD', is_virtual: true }
const START = 10000, KEY = 'paper'

/** Did the contract win? ticks: [{epoch, price}] after purchase, oldest first. null = not decided yet. */
export function settle(c, ticks, serverNow) {
  const entry = ticks[0]
  if (!entry) return null
  let exit
  if (c.duration_unit === 't') {
    // digits settle on the Nth tick after purchase; Rise/Fall enters on the next tick and settles N ticks later
    exit = ticks[c.type.startsWith('DIGIT') ? c.duration - 1 : c.duration]
    if (!exit) return null
  } else {
    const end = c.start + c.duration * { s: 1, m: 60, h: 3600, d: 86400 }[c.duration_unit]
    if (serverNow <= end) return null
    exit = ticks.filter((t) => t.epoch <= end).at(-1) || entry
  }
  const d = Math.round(exit.price * 10 ** c.decimals) % 10, b = +c.barrier
  const won = { CALL: exit.price > entry.price, PUT: exit.price < entry.price, DIGITEVEN: d % 2 === 0, DIGITODD: d % 2 === 1, DIGITOVER: d > b, DIGITUNDER: d < b }[c.type]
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
    this.quotes.set(q.id, { p, ask: +q.ask_price, payout: +q.payout, spot_time: +q.spot_time || +q.date_start || Math.floor(Date.now() / 1000) })
    if (this.quotes.size > 200) this.quotes.delete(this.quotes.keys().next().value)
    return q
  }

  async buy(id, max) {
    const q = this.quotes.get(id)
    if (!q) throw new DerivError('InvalidContractProposal', 'this price has expired')
    this.quotes.delete(id)
    if (!['CALL', 'PUT', 'DIGITEVEN', 'DIGITODD', 'DIGITOVER', 'DIGITUNDER'].includes(q.p.contract_type) || (q.p.contract_type === 'CALL' || q.p.contract_type === 'PUT') && q.p.barrier) {
      throw new DerivError('OfferingsValidationError', 'the practice account trades Rise/Fall, Even/Odd and Over/Under only')
    }
    if (q.ask > max + 0.01) throw new DerivError('PriceMoved', 'the price has moved')
    if (q.ask > this.book.balance) throw new DerivError('InsufficientBalance', 'practice balance is too low')
    const cid = `9${String(this.book.next++).padStart(9, '0')}`
    this.book.balance = +(this.book.balance - q.ask).toFixed(2)
    this.book.contracts[cid] = { type: q.p.contract_type, symbol: q.p.symbol, duration: q.p.duration, duration_unit: q.p.duration_unit, barrier: q.p.barrier,
      stake: q.ask, payout: q.payout, start: q.spot_time, bought: Math.floor(Date.now() / 1000) }
    this.save(); this.pushBalance()
    return { contract_id: cid, buy_price: q.ask, payout: q.payout, purchase_time: Math.floor(Date.now() / 1000) }
  }

  pushBalance() { this.watchers.get('balance')?.({ balance: { balance: this.book.balance, currency: 'USD' } }) }

  poc(cid) {
    const c = this.book.contracts[cid]
    if (!c) throw new DerivError('InvalidContract', 'unknown practice contract')
    const r = c.result
    return { contract_id: cid, is_sold: r ? 1 : 0, status: r ? (r.won ? 'won' : 'lost') : 'open', profit: r ? r.profit : 0, buy_price: c.stake,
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

  async settleOne(cid, c) {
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
    c.result = { ...r, profit: r.won ? +(c.payout - c.stake).toFixed(2) : -c.stake }
    if (r.won) this.book.balance = +(this.book.balance + c.payout).toFixed(2)
    this.save(); this.pushBalance()
    this.watchers.get(`poc:${cid}`)?.({ proposal_open_contract: this.poc(cid) })
  }

  async balance() { return { balance: this.book.balance, currency: 'USD' } }
  async contractStatus(cid) { return this.poc(cid) }
  list(open) { return Object.entries(this.book.contracts).filter(([, c]) => !c.result === open).map(([cid, c]) => ({ contract_id: cid, symbol: c.symbol, underlying_symbol: c.symbol,
    contract_type: c.type, buy_price: c.stake, purchase_time: c.bought, payout: c.payout, sell_price: c.result?.won ? c.payout : 0, sell_time: c.result?.epoch })) }
  async portfolio() { return this.list(true) }
  async profitTable(limit = 50) { return this.list(false).slice(-limit).reverse() }
  async statement() { return [] }
  async sell() { throw new DerivError('NotSupported', 'practice contracts run to expiry') }
}
