// Rise/Fall bot: signals, records without looking ahead, rounds and orders (no network).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indicators, READERS, readMarket, record, RiseFallFeed, RiseFallTrader } from '../src/engine/risefall.js'
import { RiskManager } from '../src/engine/risk.js'
import { Store } from '../src/engine/store.js'

let seed = 11
const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
const walk = (n, drift = 0) => { let p = 1000; return Array.from({ length: n }, () => +(p += rnd() - 0.5 + drift).toFixed(2)) }
const PAY = { rise: 0.92, fall: 0.92 }

test('readers point the right way', () => {
  const up = indicators(Array.from({ length: 80 }, (_, i) => 100 + i)), down = indicators(Array.from({ length: 80 }, (_, i) => 200 - i)), flat = indicators(Array(80).fill(100))
  assert.deepEqual([READERS.trend.at(up, 79), READERS.trend.at(down, 79), READERS.momentum.at(up, 79), READERS.momentum.at(down, 79), READERS.rsi.at(up, 79), READERS.rsi.at(down, 79)], [1, -1, 1, -1, -1, 1])
  const jump = indicators([...walk(60), 1100]); assert.equal(READERS.reversal.at(jump, 60), -1)
  for (const r of Object.values(READERS)) assert.equal(r.at(flat, 79), 0)
})

test('signals use past ticks only, and results follow Deriv\'s entry and exit ticks', () => {
  const p = walk(400), a = indicators(p), b = indicators([...p.slice(0, 300), ...walk(100, 5)])
  for (const r of Object.values(READERS)) for (let i = 40; i < 300; i++) assert.equal(r.at(a, i), r.at(b, i))
  const f = { n: 6, p: [1, 2, 3, 4, 9, 5], dir: [0, 1, 1, 1, 1, -1] }
  assert.deepEqual(record(f, 'momentum', 1, 3, 6), { wins: 0, trades: 1, chance: 1000 / 2001 })   // signal at tick 3, enters at 9, exits at 5: Rise lost
  const equal = { ...f, p: [1, 2, 3, 4, 5, 5] }; assert.equal(record(equal, 'momentum', 1, 3, 6).wins, 0)
})

test('auto picks the best reader that has a signal; no signal or no payout means no trade', () => {
  let n = 0
  for (let k = 0; k < 40; k++) {
    const r = readMarket(walk(1500), 3, 'auto', PAY), able = r.rows.filter((x) => x.side && x.chance >= 0.5)
    if (!able.length) { assert.equal(r.pick, null); continue }
    n++; assert.equal(r.pick.chance, Math.max(...able.map((x) => x.chance))); assert.ok(r.pick.chance < 0.56)   // luck in random prices is not believed
  }
  assert.ok(n > 5)
  assert.equal(readMarket(walk(1500, 2), 3, 'trend', PAY).pick.id, 'rise'); assert.equal(readMarket(walk(1500, 2), 3, 'trend').pick, null)
})

function rig(win, cfg = {}, virtual = true) {
  const store = new Store(`rf${Math.random()}`), risk = new RiskManager(store, 'A'), client = { account: { balance: 1000 }, health: { is_virtual: virtual, authorized: true, loginid: 'A' } }, orders = [], bus = { publish() {} }
  const exe = { tradingPermission: () => [true, ''], unresolvedOrders: () => [], pollOpen: async () => {}, quote: async () => 0.92, execute: async (o) => {
    const profit = win(orders.length) ? +(o.stake * 0.92).toFixed(2) : -o.stake
    orders.push(o); store.insert('trades', { contract_id: `c${orders.length}`, bot_id: o.bot_id, stake: o.stake, status: profit > 0 ? 'won' : 'lost', profit, sell_time: Date.now() / 1000 })
    return { ok: true, contract_id: `c${orders.length}` } } }
  const feed = new RiseFallFeed({ client, exe, bus }); Object.assign(feed, { symbol: 'R_100', dec: 2, epoch: 1, prices: walk(1000, 2) })
  const bot = new RiseFallTrader({ feed, client, exe, store, risk, bus, busy: () => false })
  bot.configure({ strategy: 'trend', auto_restart: false, ...cfg })
  const tick = setInterval(() => { feed.epoch++ }, 2)
  return { bot, orders, end: async () => { const t = Date.now(); while (bot.running && Date.now() - t < 15000) await new Promise((r) => setTimeout(r, 5)); clearInterval(tick); bot.stop() } }
}

test('trades the signal with martingale until the stop loss or take profit', async () => {
  const down = rig(() => false, { stake: 2, stop_loss: 30, duration: 3 }); down.bot.start(); await down.end()
  const s = down.orders.map((o) => o.stake)
  assert.ok(s[1] > s[0] && s[2] > s[1] && s[3] === s[0]); assert.ok(down.bot.session.pnl >= -30); assert.match(down.bot.session.reason, /stop loss/)
  assert.ok(down.orders.every((o) => o.bot_id === 'risefall' && o.direction === 'UP' && o.contract.family === 'rise_fall' && o.contract.duration === 3))
  const up = rig(() => true, { stake: 5, take_profit: 10 }); up.bot.start(); await up.end()
  assert.match(up.bot.session.reason, /take profit/); assert.equal(up.orders.length, 3)
})

test('quick page changes never leave two feeds of one market open', async () => {
  const live = new Map(), wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const client = { async subscribe(k, p) { await this.unsubscribe(k); if ([...live.values()].includes(p.ticks_history)) throw new Error('AlreadySubscribed'); await wait(5); live.set(k, p.ticks_history) }, async unsubscribe(k) { await wait(3); live.delete(k) } }
  const feed = new RiseFallFeed({ client, exe: { quote: async () => 0.9 }, bus: { publish() {} } })
  await Promise.all(['R_100', null, 'R_100', 'R_10', null, 'R_100'].map((s) => feed.watch(s)))
  assert.deepEqual([...live.values()], ['R_100']); assert.equal(feed.symbol, 'R_100')
})

test('Auto says why it is not trading when every reader does badly', async () => {
  const { bot, end } = rig(() => true, { strategy: 'auto' }); await end()
  const rows = (chance) => ({ rows: [{ chance }, { chance: 0.49 }] })
  bot.feed.read = () => rows(0.48); assert.match(bot.waiting(), /holding back/)
  bot.feed.read = () => rows(0.51); assert.match(bot.waiting(), /waiting for a signal/)
})

test('its settings are its own, and real accounts and bad settings are refused', async () => {
  const { bot, end } = rig(() => true); await end()
  assert.equal(bot.config().strategy, 'trend'); assert.equal(bot.store.kv('digit_bot'), null)
  assert.throws(() => bot.configure({ duration: 11 }), /1 to 10/); assert.throws(() => bot.configure({ stake: null }), /enter a stake/); assert.throws(() => bot.configure({ stop_loss: null }), /enter a stop loss/); assert.throws(() => bot.configure({ strategy: 'high' }), /strategy/)
  const real = rig(() => true, {}, false); assert.throws(() => real.bot.start(), /practice and demo/); await real.end()
})
