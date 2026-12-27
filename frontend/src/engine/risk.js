// Stake and stop loss. Every bot has just these two money settings. Autopilot, the digit bot and the Rise/Fall bot keep their
// own; the values here are for the Bot Center bots together, counted per UTC day. Trades placed by hand have no limit at all.
// What is always refused: an unknown balance, a stake under Deriv's minimum, and a stake above the balance.
export const MIN_STAKE = 0.35
export const DEFAULT_RISK = { stake: 1, stop_loss: 20 }

/** Everything that is not a Bot Center bot. */
export const OWN_STOP = ['autopilot', 'digits', 'risefall', 'manual', 'external']
const now = () => Date.now() / 1000
export const utcDayStart = (ts = now()) => { const d = new Date(ts * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000 }
const CLOSED = ['won', 'lost', 'sold']
const r2 = (x) => Math.round(x * 100) / 100
/** Rows belong to one Deriv account; rows saved before accounts were recorded count for every account. */
export const forAccount = (loginid) => (r) => !r.loginid || !loginid || r.loginid === loginid

export class RiskManager {
  /** loginid: the Deriv account the stop loss protects. Demo and real never share losses. */
  constructor(store, loginid = null) { this.store = store; this.loginid = loginid; this.reserved = new Map() }

  /** Settings of older versions (daily limits, cooldowns, stake caps) are ignored. */
  config() { return { ...DEFAULT_RISK, ...Object.fromEntries(Object.entries(this.store.kv('risk_config', {}) || {}).filter(([k]) => k in DEFAULT_RISK)) } }

  updateConfig(changes) {
    const bad = Object.keys(changes).filter((k) => !(k in DEFAULT_RISK))
    if (bad.length) throw new Error(`unknown setting ${bad.join(', ')}`)
    for (const [k, v] of Object.entries(changes)) if (typeof v !== 'number' || !Number.isFinite(v) || v < MIN_STAKE) throw new Error(`${k.replace('_', ' ')} must be a number, ${MIN_STAKE} or more`)
    const cfg = { ...this.config(), ...changes }
    if (cfg.stake > cfg.stop_loss) throw new Error('the stop loss must be at least one stake')
    this.store.setKv('risk_config', cfg)
    this.store.audit('risk', 'stake and stop loss updated', { changes })
    return cfg
  }

  /** Start counting the Bot Center stop loss again from zero. */
  resume() { this.store.setKv(`stop_from:${this.loginid || 'default'}`, now()); this.store.audit('risk', 'stop loss count restarted by user') }

  state(balance, loginid) {
    const day0 = utcDayStart(), trades = this.store.where('trades', forAccount(loginid)), from = Math.max(day0, this.store.kv(`stop_from:${loginid || 'default'}`, 0) || 0)
    const sum = (rows, k) => r2(rows.reduce((s, t) => s + (t[k] || 0), 0)), theirs = (t) => !OWN_STOP.includes(t.bot_id)
    const closed = trades.filter((t) => CLOSED.includes(t.status)), open = [...trades.filter((t) => t.status === 'open'), ...this.reserved.values()], exposure = sum(open, 'stake')
    return { balance, daily_pnl: sum(closed.filter((t) => t.sell_time >= day0), 'profit'), open_trades: open.length, exposure, exposure_pct: balance ? Math.round((exposure / balance) * 1e5) / 1e3 : null,
      bots_pnl: sum(closed.filter((t) => theirs(t) && t.sell_time > from), 'profit'), bots_open: sum(open.filter(theirs), 'stake'), limits: this.config() }
  }

  /** stake: chosen by the caller, otherwise the Bot Center stake. own: the caller has its own stop loss, or is a trade placed by hand. */
  check({ balance, loginid, stake: chosen = null, own = false }) {
    if (balance == null) return { approved: false, stake: 0, reasons: ['account balance unknown'] }
    const cfg = this.config(), r = [], stake = r2(chosen ?? cfg.stake)
    if (!(stake >= MIN_STAKE)) r.push(`stake ${stake} is below Deriv's minimum of ${MIN_STAKE}`)
    if (stake > balance) r.push(`stake ${stake} is more than your balance of ${balance}`)
    if (!own) {
      const st = this.state(balance, loginid)
      if (r2(st.bots_pnl - st.bots_open - stake) < -cfg.stop_loss) r.push(`stop loss of ${cfg.stop_loss} reached for today (Settings)`)
    }
    return { approved: !r.length, stake: r.length ? 0 : stake, reasons: r.length ? r : ['ok'] }
  }

  reserve(coid, symbol, stake, botId) { this.reserved.set(coid, { symbol, stake, bot_id: botId }) }
  release(coid) { this.reserved.delete(coid) }
}
