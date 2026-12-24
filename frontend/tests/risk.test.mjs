// Regression tests for the risk limits and validation gates (no server needed).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BotManager, Configs, DEFAULT_BOTS, wholeCandles } from '../src/engine/bots.js'
import { RiskManager } from '../src/engine/risk.js'
import { STRATEGIES } from '../src/engine/strategies.js'
import { Store } from '../src/engine/store.js'

let n = 0
const setup = (loginid = 'DEMO1') => { const store = new Store(`t${++n}`); return { store, risk: new RiskManager(store, loginid) } }
const now = () => Date.now() / 1000
const trade = (store, status, ts, loginid = 'DEMO1', profit = -1) =>
  store.insert('trades', { contract_id: String(++n), symbol: 'R_50', status, profit, stake: 1, sell_time: ts, loginid })
const check = (risk, loginid = 'DEMO1') => risk.check({ balance: 1000, symbol: 'R_100', loginid })
const later = (hours, fn) => { const real = Date.now, t = real() + hours * 3600e3; Date.now = () => t; try { return fn() } finally { Date.now = real } }

test('a losing streak pauses trading, then trading resumes after the cooldown', () => {
  const { store, risk } = setup()
  for (let i = 0; i < 3; i++) trade(store, 'lost', now() - 10 + i)
  assert.equal(check(risk).approved, false)
  later(0.5, () => assert.equal(check(risk).approved, false))
  later(2, () => {
    assert.equal(check(risk).approved, true)
    for (let i = 0; i < 3; i++) trade(store, 'lost', now() + i / 10)   // a new streak pauses it again
    assert.equal(check(risk).approved, false)
  })
})

test('resuming by hand also starts a new streak', () => {
  const { store, risk } = setup()
  for (let i = 0; i < 3; i++) trade(store, 'lost', now() - 10 + i)
  assert.equal(check(risk).approved, false)
  risk.resume()
  assert.equal(check(risk).approved, true)
})

test('demo losses do not block the real account, and real losses still do', () => {
  const { store, risk: demo } = setup('DEMO1'), real = new RiskManager(store, 'REAL1')
  trade(store, 'lost', now() - 5, 'DEMO1', -50)
  assert.equal(check(demo, 'DEMO1').approved, false)
  assert.equal(check(real, 'REAL1').approved, true)
  trade(store, 'lost', now() - 4, 'REAL1', -50)
  assert.equal(check(real, 'REAL1').approved, false)
})

test('every default bot is validated on the duration it trades', () => {
  for (const [id, b] of Object.entries(DEFAULT_BOTS)) assert.ok(wholeCandles(b.contract, b.granularity), id)
  assert.equal(wholeCandles({ family: 'rise_fall', duration: 3, duration_unit: 'm' }, 300), false)
})

test('a real account only trades a version that passed validation', async () => {
  const run = async (isVirtual, passed) => {
    const { store } = setup(), configs = new Configs(store), sent = []
    configs.seedDefaults()
    store.update('bot_configs', (r) => r.bot_id === 'trend', { validation: { passed_validation: passed } })
    const bots = new BotManager({ client: { health: { is_virtual: isVirtual } }, feed: { onCandleClosed() {} }, store, configs, bus: { publish() {} },
      exe: { openTrades: () => [], execute: async (r) => { sent.push(r); return { ok: true, contract_id: '1' } } },
      memory: { calibrator: () => ({ ready: true, n: 100, pWin: () => 0.7 }) } })   // calibration alone looks profitable
    store.setKv('mode', 'full')
    const latest = STRATEGIES.trend.latest
    STRATEGIES.trend.latest = () => ({ direction: 'UP', score: 90, strategy: 'trend', reasons: [] })
    try { await bots.evaluate('trend', 'R_100', 300, { t: [1] }, {}, { regime: { name: 'quiet' }, indicators: {} }) } finally { STRATEGIES.trend.latest = latest }
    return sent.length
  }
  assert.equal(await run(false, false), 0)
  assert.equal(await run(false, true), 1)
  assert.equal(await run(true, false), 1)
})

test('risk limits cannot be blanked or made negative', () => {
  const { risk } = setup()
  for (const bad of [{ max_open_trades: null }, { max_stake: -1 }, { max_daily_loss_pct: NaN }, { cooldown_minutes: 0 }]) assert.throws(() => risk.updateConfig(bad), /must be/)
  risk.updateConfig({ fixed_stake: null, daily_profit_target_pct: null, min_balance: 0 })
})

test('a failed restore keeps the existing data', () => {
  const { store } = setup()
  trade(store, 'won', now())
  const before = store.dump(), circular = {}; circular.self = circular
  assert.throws(() => store.restore({ trades: circular }))
  assert.deepEqual(store.dump(), before)
})
