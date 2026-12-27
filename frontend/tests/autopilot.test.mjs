// Autopilot: evidence maths, staking, session limits and practice settlement (no network).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Autopilot, BOTS, checkConfig, CONTRACTS, critical, DEFAULTS, ladder, measure, plan, rank, tickFeatures } from '../src/engine/autopilot.js'
import { analyse, unevenness } from '../src/engine/digits.js'
import { settle } from '../src/engine/paper.js'
import { DEFAULT_RISK, RiskManager } from '../src/engine/risk.js'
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
  const c = { ...DEFAULTS, staking: 'martingale', base_stake: 1, max_steps: 3 }, l = ladder(c, 0.92)
  assert.equal(l.length, 4)
  l.forEach((x, i) => { const lost = l.slice(0, i).reduce((a, b) => a + b, 0); assert.ok(x * 0.92 - lost >= 0.9199) })   // a win at any step nets the first profit
  assert.deepEqual(ladder({ ...c, staking: 'flat' }, 0.92), [1])
  assert.deepEqual(ladder({ ...c, multiplier: 2 }, 0.92), [1, 2, 4, 8])
  assert.throws(() => checkConfig({ ...DEFAULTS, stake_pct: 2, stop_loss_pct: 2 }), /stop loss/)
  assert.throws(() => checkConfig({ ...DEFAULTS, max_steps: 9 }), /max steps/)
  assert.throws(() => checkConfig({ ...DEFAULTS, stake_pct: NaN }), /stake pct/)
})

test('a round is sized from the balance and always fits its limits', () => {
  const M = { ...DEFAULTS, bot: 'all', staking: 'martingale' }, wide = { ...DEFAULT_RISK, max_stake: 500 }, p = plan(M, 10000, wide)
  assert.deepEqual([p.base, p.take_profit, p.stop_loss, p.steps], [20, 200, 200, 2])
  assert.equal(plan(M, 200, wide).steps, 1); assert.equal(plan(M, 100, wide).steps, 0)            // small account: fewer raises
  assert.match(plan(M, 10, wide).problem, /too small/)
  assert.match(plan(M, 1000, wide, 0.1).problem, /daily loss/)
  for (const bal of [18, 50, 137, 1000, 25000]) for (const max_steps of [1, 3, 5]) for (const stop_loss_pct of [2, 5, 10]) for (const room of [Infinity, bal * 0.01]) {
    const q = plan({ ...M, max_steps, stop_loss_pct }, bal, DEFAULT_RISK, room)
    if (q.problem) continue
    assert.ok(q.ladder.reduce((a, b) => a + b, 0) <= Math.min(bal * stop_loss_pct / 100, room) + 1e-9)
    assert.ok(q.ladder.at(-1) <= Math.min(DEFAULT_RISK.max_stake, bal * DEFAULT_RISK.max_exposure_pct / 100) + 1e-9)
  }
})

test('high-payout bots: every bet pays 80% or more, small lots, and small raises recover a loss', () => {
  for (const id of ['high_payout', 'big_win', 'jackpot']) for (const c of BOTS[id].contracts) assert.ok(CONTRACTS[c].payout > 0.9)
  const wide = { ...DEFAULT_RISK, max_stake: 500, max_exposure_pct: 50 }, at = (bot, bal = 1000, x = {}) => plan({ ...DEFAULTS, bot, max_steps: 8, stop_loss_pct: 5, ...x }, bal, wide)
  assert.equal(at('high_payout', 100).base, 0.7); assert.equal(at('low_cost', 100, { staking: 'flat' }).base, 1)       // smaller lots where payouts allow it
  assert.ok(at('jackpot').steps > at('big_win').steps && at('big_win').steps > at('high_payout').steps)              // bigger wins need smaller raises, so more fit
  for (const id of ['high_payout', 'big_win', 'jackpot']) {
    const p = at(id), l = ladder({ ...DEFAULTS, base_stake: p.base, max_steps: p.steps }, CONTRACTS[BOTS[id].contracts[0]].payout)
    assert.ok(l.reduce((a, b) => a + b, 0) <= p.stop_loss)                                                            // the planned worst case covers the real ladder
    l.forEach((x, i) => assert.ok(x * CONTRACTS[BOTS[id].contracts[0]].payout >= l.slice(0, i).reduce((a, b) => a + b, 0)))
  }
})

test('each trade records its profit margin', async () => {
  const { a, play } = rig((k) => k === 1, { max_steps: 2, multiplier: 2, stop_loss_pct: 10, max_trades: 3 })
  await play()
  const [c, b, first] = a.session.trail
  assert.deepEqual([first.margin, first.step, b.margin, b.step, c.step], [-1, 0, 0.92, 1, 0])
  assert.deepEqual([a.session.won, a.session.lost], [1.84, 2])
})

/** An Autopilot whose trades are decided by `outcome(k)`; the real risk manager is used. */
function rig(outcome, cfg, { virtual = true, limits = {} } = {}) {
  const store = new Store(`ap${Math.random()}`), risk = new RiskManager(store, 'A'), stakes = []
  risk.updateConfig({ max_consecutive_losses: 1000, max_trades_per_hour: 100000, max_daily_loss_pct: 100, max_drawdown_pct: 100, max_exposure_pct: 100, max_stake: 1000, ...limits })
  store.setKv('autopilot_config', { ...DEFAULTS, bot: 'all', staking: 'martingale', evidence: 'best', stake_pct: 0.1, ...cfg })
  let bal = 1000
  risk.recordBalance(bal, 'A')
  const exe = { tradingPermission: () => [true, ''], unresolvedOrders: () => [], pollOpen: async () => {}, execute: async (r) => {
    const d = risk.check({ balance: bal, symbol: r.symbol, loginid: 'A', stake: r.stake, rounds: true })
    if (!d.approved) return { ok: false, status: 'RISK_REJECTED', message: d.reasons.join() }
    const won = outcome(stakes.length), profit = won ? +(r.stake * 0.92).toFixed(2) : -r.stake
    stakes.push(r.stake); bal = +(bal + profit).toFixed(2); client.account.balance = bal
    store.insert('trades', { contract_id: String(stakes.length), bot_id: 'autopilot', loginid: 'A', symbol: r.symbol, status: won ? 'won' : 'lost', profit, stake: r.stake, sell_time: Date.now() / 1000 })
    return { ok: true, contract_id: String(stakes.length) } } }
  const client = { account: { balance: bal }, health: { authorized: true, is_virtual: virtual, loginid: 'A' }, unsubscribe: async () => {} }
  const a = new Autopilot({ client, exe, store, risk, bus: { publish() {} } })
  const rule = { id: 'x', symbol: 'R_100', contract: 'even', setup: 'any', payout: 0.92, ev: 0, proven: false }
  a.running = true; a.runId = 1; a.session = { started: Date.now() / 1000, pnl: 0, trades: 0, wins: 0, staked: 0, worst: 0, round: null, rounds: [], curve: [0], trail: [] }
  let scans = 0
  a.scan = async () => { scans++; a.board = { rules: [rule], markets: 1, tested: 1 } }; a.picks = () => [rule]; a.watch = async () => {}; a.entry = () => rule
  return { a, stakes, store, risk, scans: () => scans, play: () => a.loop(1) }   // the real loop, with the market replaced
}

test('stakes rise after losses, reset after a win and after the last step', async () => {
  const { stakes, play } = rig((k) => k === 2 || k === 6, { max_steps: 2, multiplier: 2, stop_loss_pct: 10, max_trades: 8 })
  await play()
  assert.deepEqual(stakes, [1, 2, 4, 1, 2, 4, 1, 1])
})

test('no round loses more than its stop loss, and the daily loss limit ends the run', async () => {
  for (const cfg of [{ max_steps: 2 }, { max_steps: 3, stop_loss_pct: 3.3, stake_pct: 0.17 }, { staking: 'flat', stop_loss_pct: 0.55, stake_pct: 0.2 }]) {
    const { a, play, scans } = rig(() => false, cfg, { limits: { max_daily_loss_pct: 5 } })
    await play()
    const s = a.session, sl = cfg.stop_loss_pct ?? 2
    assert.ok(s.rounds.length > 1)                                   // it started again after a stop loss
    assert.ok(s.rounds.every((r) => r.result === 'sl' && r.pnl >= -10 * sl - 1e-9))
    assert.ok(scans() >= s.rounds.length)                            // with a fresh scan every time
    assert.ok(s.pnl >= -50 - 1e-9, `${s.pnl}`)
    assert.match(s.reason, /daily loss/)
  }
})

test('take profit starts a new round sized to the bigger balance', async () => {
  const { a, play, scans, stakes } = rig(() => true, { stake_pct: 0.5, max_trades: 60 }); await play()
  assert.ok(a.session.rounds.length >= 3 && a.session.rounds.every((r) => r.result === 'tp'))
  assert.equal(scans(), a.session.rounds.length + (a.session.round ? 1 : 0))
  assert.ok(stakes.at(-1) > stakes[0])
  assert.match(a.session.reason, /60 trades/)
  const once = rig(() => true, { auto_restart: false }); await once.play()
  assert.equal(once.a.session.rounds.length, 1); assert.match(once.a.session.reason, /take profit/)
})

test('a losing streak never pauses Autopilot, and its losses never pause the bots', async () => {
  const { stakes, risk, play } = rig((k) => k % 8 === 7, { staking: 'flat', stop_loss_pct: 5, max_trades: 40 }, { limits: { max_consecutive_losses: 3 } })
  risk.suspend('3 consecutive losses - cooldown', 60, 'streak')
  await play()
  assert.equal(stakes.length, 40)
  assert.equal(risk.state(1000, 'A').consecutive_losses, 0)
  assert.equal(risk.check({ balance: 1000, symbol: 'R_10', loginid: 'A' }).approved, false)   // the bots keep their own cooldown
})

test('a real account never trades an unproven rule', () => {
  const { a } = rig(() => true, { evidence: 'best' }, { virtual: false })
  delete a.picks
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

test('digit analysis: counts, runs, cost, and no false confidence on random digits', () => {
  const r = rng(3), fair = Array.from({ length: 1000 }, () => Math.floor(r() * 10)), a = analyse(fair, { even: 0.953, odd: 0.953, over1: 0.232 })
  assert.equal(a.counts.reduce((x, y) => x + y, 0), 1000); assert.equal(a.score.made, 500)
  assert.ok(a.uneven_p > 0.01 && a.score.right > 200 && a.score.right < 300)
  assert.ok(Math.abs(a.rows.find((x) => x.id === 'over1').cost - 0.0144) < 1e-6)
  assert.equal(analyse([1, 2, 4, 6, 8]).run.length, 4)
  assert.ok(Math.abs(unevenness([120, 80, 110, 90, 100, 100, 100, 100, 100, 100]) - 0.35) < 0.01)   // chi-square 10 on 9 degrees of freedom
  assert.ok(unevenness([300, 78, 78, 78, 78, 78, 78, 78, 77, 77]) < 1e-6)
  const alt = analyse(Array.from({ length: 1000 }, (_, i) => i % 2))   // perfectly predictable
  assert.equal(alt.score.right, 500); assert.equal(alt.prediction.side, 'even'); assert.ok(alt.prediction.chance > 0.7)
})

test('unproven setups trade only on the markets where Deriv keeps least; the low-cost bot never raises stakes', () => {
  const { a } = rig(() => true, {}), rule = (symbol, payout) => ({ symbol, contract: 'over1', setup: 'any', payout, proven: false })
  delete a.picks
  a.config = () => ({ ...DEFAULTS, bot: 'low_cost', staking: 'flat' })
  a.board = { rules: [rule('R_100', 0.22), rule('R_10', 0.232), rule('JD25', 0.232)] }
  for (const x of a.board.rules) a.payouts.set(`${x.symbol}|over1`, { payout: x.payout })
  assert.deepEqual(a.picks().map((x) => x.symbol), ['R_10', 'JD25'])
  assert.throws(() => checkConfig({ ...DEFAULTS, bot: 'low_cost', staking: 'martingale' }), /flat/)
  assert.throws(() => checkConfig({ ...DEFAULTS, bot: 'nope' }), /choose a bot/)
})
