// Manual Trade page: proposals, practice settlement of every contract type, closing early (no network).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { barrierChoices, GROUPS, manualProposal, offered, pointChoices, TYPE_INFO } from '../src/engine/catalogue.js'
import { ExecutionEngine } from '../src/engine/execution.js'
import { openProfit, PaperClient, settle, step } from '../src/engine/paper.js'
import { authorizeUrl } from '../src/oauth.js'
import { RiskManager } from '../src/engine/risk.js'
import { Store } from '../src/engine/store.js'

const T = (prices, gap = 1) => prices.map((price, i) => ({ epoch: 101 + i * gap, price }))
const base = { stake: 10, payout: 20, start: 100, decimals: 2 }
const plain = (c, prices) => settle({ ...base, duration_unit: 't', ...c }, T(prices), 0)
const path = (c, ticks) => { const k = { ...base, ...c }; for (const t of ticks) { const r = step(k, t); if (r) return r } return null }

test('every contract type becomes a valid proposal, and bad input is refused', () => {
  const f = { symbol: 'R_10', stake: 5, duration: 5, duration_unit: 't', barrier: '+0.5', barrier2: '-0.5', digit: 0, tick: 2, strike: '+0.00', growth: 0.03, multiplier: 100, per_point: 2, take_profit: '3', stop_loss: '' }
  for (const type of Object.keys(TYPE_INFO)) { const p = manualProposal({ ...f, type }); assert.equal(p.contract_type, type); assert.equal(p.amount, 5); assert.equal('duration' in p, !GROUPS[TYPE_INFO[type].group].open) }
  assert.equal(manualProposal({ ...f, type: 'DIGITOVER' }).barrier, '0')
  assert.deepEqual(manualProposal({ ...f, type: 'MULTUP' }).limit_order, { take_profit: 3 })
  for (const [bad, why] of [[{ type: 'X' }, /contract/], [{ type: 'CALL', stake: 0 }, /stake/], [{ type: 'CALL', duration: 0 }, /duration/], [{ type: 'DIGITOVER', digit: 12 }, /digit/], [{ type: 'ONETOUCH', barrier: 'abc' }, /barrier/], [{ type: 'RANGE', barrier: '-1', barrier2: '+1' }, /upper/], [{ type: 'CALL', symbol: '' }, /market/]])
    assert.throws(() => manualProposal({ ...f, ...bad }), why)
  assert.deepEqual(barrierChoices('ContractBuyValidationError: Barriers available are +1.980, +0.000, -1.040.'), ['+1.980', '+0.000', '-1.040'])
  assert.deepEqual(pointChoices('X: Available payout per points are 0.05, 0.01.'), [0.05, 0.01])
})

test('the catalogue shows only what Deriv sells, with its durations', () => {
  const o = offered({ available: [{ contract_type: 'CALL', min_contract_duration: '1t', max_contract_duration: '10t', barrier: '+0.1' }, { contract_type: 'CALL', min_contract_duration: '15s', max_contract_duration: '1d', barrier: '+0.3' }, { contract_type: 'MULTUP', min_contract_duration: '0', max_contract_duration: '0', multiplier_range: [100, 200] }] })
  assert.deepEqual(Object.keys(o), ['rise_fall', 'multiplier'])
  assert.deepEqual(o.rise_fall.durations.map((d) => [d.unit, d.min, d.max]), [['t', 1, 10], ['s', 15, 3600], ['m', 1, 1440], ['h', 1, 24]])
  assert.deepEqual(o.multiplier.multipliers, [100, 200])
})

test('practice settlement: contracts decided at the end', () => {
  const p = [10, 11, 12, 13, 12.5, 12]
  const won = (type, x = {}) => plain({ type, duration: 5, ...x }, p).won
  assert.ok(won('CALLE') && won('HIGHER', { barrier: '+1.9' }) && !won('HIGHER', { barrier: '+2' }) && won('LOWER', { barrier: '+3' }))
  assert.ok(won('EXPIRYRANGE', { barrier: '+3', barrier2: '-1' }) && won('EXPIRYMISS', { barrier: '+1', barrier2: '-1' }))
  assert.ok(won('TICKHIGH', { selected_tick: 4 }) && won('TICKLOW', { selected_tick: 1 }) && !won('TICKHIGH', { selected_tick: 1 }))
  assert.ok(won('ASIANU') && !won('ASIAND'))                                       // last of 5 ticks is 12.5, average 11.7
  assert.ok(won('RUNHIGH', { duration: 3 }) && !won('RUNHIGH', { duration: 4 }) && !won('RUNLOW', { duration: 2 }))
  assert.ok(plain({ type: 'CALLE', duration: 1 }, [10, 10]).won && !plain({ type: 'CALL', duration: 1 }, [10, 10]).won)
  assert.ok(plain({ type: 'DIGITMATCH', duration: 1, barrier: '7' }, [10.07]).won && plain({ type: 'DIGITDIFF', duration: 1, barrier: '7' }, [10.08]).won)
  assert.equal(plain({ type: 'VANILLALONGCALL', duration: 5, barrier: '+0.5', units: 10 }, p).profit, 5)   // 1.5 points past the strike x 10, less the stake of 10
  assert.equal(plain({ type: 'VANILLALONGPUT', duration: 5, barrier: '+0', units: 10 }, p).profit, -10)
})

test('practice settlement: contracts where every tick matters', () => {
  const up = T([10, 11, 10.5, 10.2, 10.1, 10.3])
  assert.equal(path({ type: 'ONETOUCH', duration: 5, duration_unit: 't', barrier: '+1' }, up).won, true)
  assert.equal(path({ type: 'NOTOUCH', duration: 5, duration_unit: 't', barrier: '+1' }, up).won, false)
  assert.equal(path({ type: 'NOTOUCH', duration: 5, duration_unit: 't', barrier: '-1' }, up).won, true)
  assert.equal(path({ type: 'RANGE', duration: 5, duration_unit: 't', barrier: '+2', barrier2: '-1' }, up).won, true)
  assert.equal(path({ type: 'UPORDOWN', duration: 5, duration_unit: 't', barrier: '+2', barrier2: '-1' }, up).won, false)
  assert.equal(path({ type: 'RESETCALL', duration: 5, duration_unit: 't' }, T([10, 9, 8, 8.5, 8.2, 8.1])).won, true)    // reset at tick 2 to 8, ends 8.1
  assert.equal(path({ type: 'RESETPUT', duration: 5, duration_unit: 't' }, T([10, 9, 8, 8.5, 8.2, 8.1])).won, true)
  const late = [...T([10, 10.1], 30), { epoch: 159, price: 10.2 }, { epoch: 161, price: 99 }]                            // the jump comes after the end
  assert.equal(path({ type: 'NOTOUCH', duration: 1, duration_unit: 'm', barrier: '+5' }, late).won, true)
  assert.equal(path({ type: 'NOTOUCH', duration: 1, duration_unit: 'm', barrier: '+5' }, late.slice(0, 3)), null)           // not over yet
  assert.equal(path({ type: 'TURBOSLONG', duration: 5, duration_unit: 't', barrier: '-1', units: 10 }, up).profit, 3)
  assert.equal(path({ type: 'TURBOSSHORT', duration: 5, duration_unit: 't', barrier: '+1', units: 10 }, up).profit, -10)     // barrier reached
})

test('multipliers match the exit prices Deriv quoted; accumulators grow, knock out and take profit', () => {
  // Deriv, 27 Dec 2026: Volatility 10, stake 10, x400, commission 0.19, spot 4998.576: take profit 5 at 5005.064, stop loss 5 at 4992.566, stop out at 4986.318
  const at = (last) => openProfit({ type: 'MULTUP', stake: 10, multiplier: 400, commission: 0.19, run: { entry: 4998.576, last } })
  assert.ok(Math.abs(at(5005.064) - 5) <= 0.01 && Math.abs(at(4992.566) + 5) <= 0.01 && Math.abs(at(4986.318) + 10) <= 0.01)
  assert.equal(at(4900), -10)                                                      // never more than the stake
  const m = { type: 'MULTUP', multiplier: 400, commission: 0.19, spot: 4998.576, take_profit: 5, stop_loss: 5 }
  assert.ok(path(m, T([4998.6, 5005.2])).profit >= 5); assert.ok(path(m, T([4998.6, 4992.5])).profit <= -5)
  const a = { type: 'ACCU', growth: 0.03, band: 0.001 }
  assert.equal(path(a, T([100, 100.05, 100.2])).profit, -10)                       // moved more than 0.1% in one tick
  assert.equal(path({ ...a, take_profit: 0.6 }, T([100, 100.05, 100.1, 100.1])).profit, 0.6)
  assert.equal(path({ ...a, max_ticks: 3 }, T([100, 100, 100, 100, 100])).profit, 0.92)
})

/** A practice client whose market data is `ticks`; no socket. */
function practice(ticks, quote) {
  const store = new Store(`tr${Math.random()}`), c = new PaperClient(store)
  Object.assign(c.health, { connected: true, authorized: true, loginid: 'PRACTICE', currency: 'USD', is_virtual: true })
  c.account = { balance: 10000 }
  c.request = async (p) => p.proposal ? { proposal: { id: 'q', ask_price: p.amount, spot: ticks[0].price, spot_time: 100, ...quote } } : { pip_size: 2, history: { times: ticks.map((t) => t.epoch), prices: ticks.map((t) => t.price) } }
  const risk = new RiskManager(store, 'PRACTICE'), exe = new ExecutionEngine(c, store, risk, { refresh() {} }, { publish() {} })
  return { c, exe, store, buy: (f) => exe.execute({ bot_id: 'manual', manual: true, symbol: 'R_10', direction: 'UP', stake: f.stake, proposal: manualProposal({ symbol: 'R_10', ...f }), payout_assumption: f.expected || 0 }) }
}

test('buy, watch and close a multiplier on the practice account; money always adds up', async () => {
  const ticks = T([100, 100.1]), p = practice(ticks, { payout: 0, commission: 0.1 })
  const r = await p.buy({ type: 'MULTUP', stake: 10, multiplier: 100 })
  assert.ok(r.ok, r.message); assert.equal(p.c.book.balance, 9990)
  await p.c.settleAll()
  const poc = p.c.poc(r.contract_id)
  assert.equal(poc.profit, 0.9); assert.equal(poc.is_valid_to_sell, 1); assert.equal(poc.bid_price, 10.9)
  await p.exe.sell(r.contract_id)
  assert.equal(p.c.book.balance, 10000.9); assert.equal(p.store.where('trades', () => true)[0].status, 'won')
  await assert.rejects(p.c.sell(r.contract_id), /already closed/)
  p.exe.reconcileSoon = () => {}
})

test('a loss that has already happened cannot be sold away, and a worse payout is refused', async () => {
  const ticks = T([100, 100.01]), p = practice(ticks, { payout: 0, contract_details: { tick_size_barrier: 0.001, maximum_ticks: 85 } })
  const r = await p.buy({ type: 'ACCU', stake: 10, growth: 0.03 })
  await p.c.settleAll()
  ticks.push({ epoch: 103, price: 105 })                                            // knocked out before the button was pressed
  await p.exe.sell(r.contract_id)
  assert.equal(p.c.book.balance, 9990); assert.equal(p.store.where('trades', () => true)[0].profit, -10)
  const q = practice(ticks, { payout: 15 }), no = await q.buy({ type: 'CALL', stake: 10, duration: 5, duration_unit: 't', expected: 0.9 })
  assert.equal(no.status, 'PAYOUT_TOO_LOW'); assert.equal(q.c.book.balance, 10000)
})

test('sign-up links carry the partner token only when there is one', async () => {
  const storage = { setItem() {} }, o = { clientId: 'x', redirect: 'https://otistrade.online/', storage }
  assert.match(await authorizeUrl({ ...o, signup: true, affiliate: 'TOK' }), /prompt=registration&t=TOK&utm_medium=affiliate/)
  assert.doesNotMatch(await authorizeUrl({ ...o, affiliate: 'TOK' }), /TOK/); assert.doesNotMatch(await authorizeUrl({ ...o, signup: true }), /[?&]t=/)
})
