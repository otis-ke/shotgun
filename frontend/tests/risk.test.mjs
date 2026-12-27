// Stake, stop loss and validation gates (no server needed).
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
const check = (risk, loginid = 'DEMO1', x = {}) => risk.check({ balance: 1000, loginid, ...x })

test('losing streaks, many trades and big stakes are allowed until the stop loss', () => {
  const { store, risk } = setup()
  for (let i = 0; i < 19; i++) trade(store, 'lost', now() - 10 + i / 10)
  assert.equal(check(risk).approved, true)                                       // exactly one stake of the stop loss is left
  trade(store, 'lost', now() - 1)
  assert.match(check(risk).reasons[0], /stop loss of 20/)
  assert.equal(check(risk, 'DEMO1', { own: true, stake: 1000 }).approved, true)   // by hand, or a bot with its own stop loss: only the balance limits it
  risk.resume(); assert.equal(check(risk).approved, true)
})

test('open bot trades count against the stop loss; trades by hand and other bots do not', () => {
  const { store, risk } = setup()
  for (const bot_id of ['manual', 'autopilot', 'digits', 'risefall']) store.insert('trades', { contract_id: bot_id, bot_id, status: 'lost', profit: -500, stake: 500, sell_time: now(), loginid: 'DEMO1' })
  assert.equal(check(risk).approved, true)
  risk.reserve('x', 'R_10', 19.5, 'trend'); assert.equal(check(risk).approved, false)
  risk.release('x'); assert.equal(check(risk).approved, true)
})

test('impossible stakes are refused, and settings of older versions are ignored', () => {
  const { store, risk } = setup()
  assert.match(check(risk, 'DEMO1', { stake: 1001, own: true }).reasons[0], /balance/); assert.match(check(risk, 'DEMO1', { stake: 0.1, own: true }).reasons[0], /minimum/)
  assert.equal(check(risk, 'DEMO1', { stake: NaN, own: true }).approved, false); assert.equal(check(risk, 'DEMO1', { balance: null }).approved, false)
  store.setKv('risk_config', { max_stake: 1, max_trades_per_hour: 1, stake: 2 })
  assert.deepEqual(risk.config(), { stake: 2, stop_loss: 20 })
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

test('stake and stop loss cannot be blanked or made impossible', () => {
  const { risk } = setup()
  for (const bad of [{ stake: null }, { stake: 0 }, { stop_loss: -1 }, { stop_loss: NaN }]) assert.throws(() => risk.updateConfig(bad), /must be/)
  assert.throws(() => risk.updateConfig({ stake: 50 }), /at least one stake/); assert.throws(() => risk.updateConfig({ max_stake: 5 }), /unknown/)
  assert.deepEqual(risk.updateConfig({ stake: 50, stop_loss: 5000 }), { stake: 50, stop_loss: 5000 })
})

test('a failed restore keeps the existing data', () => {
  const { store } = setup()
  trade(store, 'won', now())
  const before = store.dump(), circular = {}; circular.self = circular
  assert.throws(() => store.restore({ trades: circular }))
  assert.deepEqual(store.dump(), before)
})
