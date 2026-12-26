// Autopilot: evidence maths, staking, session limits and practice settlement (no network).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Autopilot, checkConfig, critical, DEFAULTS, ladder, measure, rank, tickFeatures } from '../src/engine/autopilot.js'
import { settle } from '../src/engine/paper.js'
import { RiskManager } from '../src/engine/risk.js'
import { Store } from '../src/engine/store.js'

function rng(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
const walk = (seed, n) => { const r = rng(seed), p = [100000]; while (p.length < n) p.push(p.at(-1) + Math.floor(r() * 41) - 20); return p.map((x) => x / 100) }

const quoted = (rules) => rules.map((x) => ({ ...x, quoted: true }))

test('random prices: no edge is called proven', () => {
  const rules = []
  for (let k = 1; k <= 25; k++) rules.push(...quoted(measure(`M${k}`, 'ticks', tickFeatures(walk(k * 101, 8000), 2))))
  const b = rank(rules)
  assert.ok(b.tested > 500)
  assert.equal(b.proven, 0)
})

test('a real edge is found and ranked first', () => {
  const r = rng(5), p = [1000]   // after an even last digit the next digit is even 65% of the time
  while (p.length < 10000) { let q = p.at(-1) + Math.floor(r() * 21) - 10; if (p.at(-1) % 2 === 0 && q % 2 && r() < 0.3) q++; p.push(q) }
  const all = [...measure('EDGE', 'ticks', tickFeatures(p.map((x) => x / 100), 2)), ...measure('FAIR', 'ticks', tickFeatures(walk(9, 10000), 2))]
  assert.equal(rank(all).proven, 0)   // not sold by Deriv: never proven, however good it looks
  const b = rank(quoted(all))
  assert.ok(b.proven > 0)
  assert.equal(b.rules[0].symbol, 'EDGE'); assert.equal(b.rules[0].contract, 'even')
  assert.ok(b.rules.filter((x) => x.proven).every((x) => x.symbol === 'EDGE'))
})

test('critical z matches the normal distribution', () => {
  for (const [p, z] of [[0.05, 1.645], [0.01, 2.326], [0.001, 3.09]]) assert.ok(Math.abs(critical(p) - z) < 0.01)
})

test('martingale recovers losses, is bounded, and must fit the stop loss', () => {
  const c = { ...DEFAULTS, base_stake: 1, max_steps: 3 }, l = ladder(c, 0.92)
  assert.equal(l.length, 4)
  l.forEach((x, i) => { const lost = l.slice(0, i).reduce((a, b) => a + b, 0); assert.ok(x * 0.92 - lost >= 0.9199) })   // a win at any step nets the first profit
  assert.deepEqual(ladder({ ...c, staking: 'flat' }, 0.92), [1])
  assert.deepEqual(ladder({ ...c, multiplier: 2 }, 0.92), [1, 2, 4, 8])
  assert.throws(() => checkConfig({ ...c, max_steps: 5, stop_loss: 20 }), /stop loss/)
  assert.throws(() => checkConfig({ ...c, max_steps: 9 }), /max steps/)
  assert.throws(() => checkConfig({ ...c, base_stake: NaN }), /base stake/)
})

/** An Autopilot whose trades are decided by `outcome(k)`; the real risk manager is used. */
function rig(outcome, cfg, { virtual = true, limits = {} } = {}) {
  const store = new Store(`ap${Math.random()}`), risk = new RiskManager(store, 'A'), stakes = []
  risk.updateConfig({ max_consecutive_losses: 1000, max_trades_per_hour: 100000, max_daily_loss_pct: 100, max_drawdown_pct: 100, max_exposure_pct: 100, max_stake: 1000, ...limits })
  store.setKv('autopilot_config', { ...DEFAULTS, evidence: 'best', ...cfg })
  let bal = 1000
  const exe = { tradingPermission: () => [true, ''], unresolvedOrders: () => [], pollOpen: async () => {}, execute: async (r) => {
    const d = risk.check({ balance: bal, symbol: r.symbol, loginid: 'A', stake: r.stake })
    if (!d.approved) return { ok: false, status: 'RISK_REJECTED', message: d.reasons.join() }
    const won = outcome(stakes.length), profit = won ? +(r.stake * 0.92).toFixed(2) : -r.stake
    stakes.push(r.stake); bal += profit
    store.insert('trades', { contract_id: String(stakes.length), loginid: 'A', symbol: r.symbol, status: won ? 'won' : 'lost', profit, stake: r.stake, sell_time: Date.now() / 1000 })
    return { ok: true, contract_id: String(stakes.length) } } }
  const a = new Autopilot({ client: { health: { authorized: true, is_virtual: virtual }, unsubscribe: async () => {} }, exe, store, risk, bus: { publish() {} } })
  const rule = { id: 'x', symbol: 'R_100', contract: 'even', setup: 'any', payout: 0.92, ev: 0, proven: false }
  a.running = true; a.runId = 1; a.session = { started: Date.now() / 1000, pnl: 0, trades: 0, wins: 0, step: 0, lost: 0, staked: 0, worst: 0 }
  return { a, stakes, store, play: async (n) => { for (let i = 0; i < n && a.running; i++) { const end = a.done(); if (end) { a.stop(end); break } await a.trade(rule, 1) } } }
}

test('stakes rise after losses, reset after a win and after the last step', async () => {
  const { stakes, play } = rig((k) => k === 2 || k === 6, { max_steps: 2, multiplier: 2, stop_loss: 100 })
  await play(8)
  assert.deepEqual(stakes, [1, 2, 4, 1, 2, 4, 1, 1])
})

test('the stop loss can never be exceeded, even when every trade loses', async () => {
  for (const cfg of [{ max_steps: 2, stop_loss: 20 }, { max_steps: 3, stop_loss: 33.33, base_stake: 1.7 }, { staking: 'flat', stop_loss: 5.5, base_stake: 2 }]) {
    const { a, play } = rig(() => false, cfg)
    await play(500)
    assert.equal(a.running, false)
    assert.ok(a.session.pnl >= -cfg.stop_loss - 1e-9, `${a.session.pnl}`)
    assert.match(a.session.reason, /stop loss/)
  }
})

test('stops at the profit target and at the trade limit', async () => {
  const win = rig(() => true, { take_profit: 5 }); await win.play(100)
  assert.match(win.a.session.reason, /profit target/); assert.ok(win.a.session.pnl >= 5 && win.a.session.pnl < 6)
  const few = rig((k) => k % 2 === 0, { max_trades: 7 }); await few.play(100)
  assert.equal(few.stakes.length, 7)
})

test('a real account never trades an unproven rule', () => {
  const { a } = rig(() => true, { evidence: 'best' }, { virtual: false })
  a.board = { rules: [{ symbol: 'R_100', contract: 'even', setup: 'any', payout: 0.92, proven: false }, { symbol: 'R_50', contract: 'odd', setup: 'any', payout: 0.92, proven: true },
    { symbol: 'R_25', contract: 'over1', setup: 'any', payout: 0.22, proven: true }] }
  a.payouts.set('R_100|even', { payout: 0.92 }); a.payouts.set('R_50|odd', { payout: 0.92 }); a.payouts.set('R_25|over1', { payout: 0.22 })
  assert.deepEqual(a.picks().map((x) => x.symbol), ['R_50'])
  a.running = false
  assert.throws(() => a.start(), /Full auto/)
})

test('practice contracts settle by Deriv rules', () => {
  const t = [1000.12, 1000.15, 1000.11, 1000.18, 1000.12, 1000.12, 1000.3].map((price, i) => ({ epoch: 101 + i, price })), c = (type, duration, x = {}) => ({ type, duration, duration_unit: 't', decimals: 2, start: 100, ...x })
  assert.equal(settle(c('DIGITEVEN', 1), t, 0).won, true)
  assert.equal(settle(c('DIGITODD', 1), t, 0).won, false)
  assert.equal(settle(c('DIGITOVER', 1, { barrier: '1' }), t, 0).won, true)
  assert.equal(settle(c('DIGITUNDER', 1, { barrier: '2' }), t, 0).won, false)
  assert.equal(settle(c('CALL', 5), t, 0).won, false)      // equal price loses
  assert.equal(settle(c('PUT', 5), t, 0).won, false)
  assert.equal(settle(c('CALL', 6), t, 0).won, true)
  assert.equal(settle(c('CALL', 9), t, 0), null)           // not finished
  assert.equal(settle(c('CALL', 1, { duration_unit: 'm' }), t, 150), null)
  assert.equal(settle(c('CALL', 1, { duration_unit: 'm' }), t, 161).won, true)
})
