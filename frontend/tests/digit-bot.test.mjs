// Digit bot: bet choice, rounds, limits and the practice-only rule (no network).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyse, bestBet, DigitTrader, STRATEGIES, winners } from '../src/engine/digits.js'
import { DEFAULT_RISK, RiskManager } from '../src/engine/risk.js'
import { Store } from '../src/engine/store.js'

const PAY = { over5: 1.425, under4: 1.425, over6: 2.205, under3: 2.205, over7: 3.715, under2: 3.715, even: 0.952, odd: 0.952, over4: 0.952, under5: 0.952, over1: 0.232, under8: 0.232, over0: 0.095, under9: 0.095 }
let seed = 7
const random = () => Array.from({ length: 1000 }, () => { seed = (seed * 48271) % 2147483647; return Math.floor((seed / 2147483647) * 10) })
const fair = random()
const wait = async (fn, ms = 20000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)) } }

function rig(win, cfg = {}, { virtual = true, busy = false, limits = {} } = {}) {
  const store = new Store(`t${Math.random()}`), risk = new RiskManager(store, 'A'), client = { account: { balance: 1000 }, health: { is_virtual: virtual, authorized: true, loginid: 'A' } }
  store.setKv('risk_config', { ...DEFAULT_RISK, max_trades_per_hour: 5000, max_daily_loss_pct: 10, ...limits })
  risk.recordBalance(1000, 'A')
  const orders = [], feed = { symbol: 'R_10', dec: 3, payouts: {}, epoch: 1, async quoteAll() { this.payouts = PAY }, status() { return { symbol: 'R_10', ...analyse(fair, this.payouts) } } }
  const tick = setInterval(() => { feed.epoch++ }, 2)
  const exe = { tradingPermission: () => [true, ''], unresolvedOrders: () => [], pollOpen: async () => {}, execute: async (o) => {
    const rd = risk.check({ balance: client.account.balance, symbol: o.symbol, loginid: 'A', stake: o.stake, rounds: true })
    if (!rd.approved) return { ok: false, status: 'RISK_REJECTED', message: rd.reasons.join('; ') }
    const profit = win(orders.length) ? +(o.stake * 0.232).toFixed(2) : -o.stake
    orders.push(o); client.account.balance += profit
    store.insert('trades', { contract_id: `c${orders.length}`, loginid: 'A', bot_id: o.bot_id, symbol: o.symbol, stake: o.stake, status: profit > 0 ? 'won' : 'lost', profit, sell_time: Date.now() / 1000, exit_spot: 123.45 })
    return { ok: true, contract_id: `c${orders.length}` } } }
  const bot = new DigitTrader({ feed, client, exe, store, risk, bus: { publish() {} }, busy: () => busy })
  bot.configure(cfg)
  return { bot, orders, risk, end: async () => { try { await wait(() => !bot.running) } finally { clearInterval(tick); bot.stop() } }, quit: () => { bot.stop(); clearInterval(tick) } }
}

test('the best bet follows the strategy and names its winning digits', () => {
  const { rows } = analyse(fair, PAY)
  for (const [k, s] of Object.entries(STRATEGIES)) assert.ok(s.bets.includes(bestBet(rows, k).id))
  let cheap = 0
  for (let k = 0; k < 200; k++) cheap += STRATEGIES.safe.bets.includes(bestBet(analyse(random(), PAY).rows, 'smart').id) ? 1 : 0
  assert.ok(cheap > 140, `${cheap} of 200`)                                                  // random digits: mostly the bets with the smallest cut
  assert.equal(bestBet(analyse(fair, {}).rows, 'smart'), null)                               // no payouts, no bet
  assert.deepEqual(winners('over1'), [2, 3, 4, 5, 6, 7, 8, 9]); assert.deepEqual(winners('odd'), [1, 3, 5, 7, 9]); assert.deepEqual(winners('under8'), [0, 1, 2, 3, 4, 5, 6, 7])
  const skew = analyse(fair.map((d, i) => (i % 2 ? 0 : d)), PAY)                             // half the digits are 0
  assert.ok(winners(bestBet(skew.rows, 'safe').id).includes(0))                              // never bets against the hot digit
})

test('martingale raises after a loss, resets after a win, and stays inside the stop loss', async () => {
  const { bot, orders, end } = rig((k) => k === 2, { strategy: 'high', staking: 'martingale', max_steps: 2, stop_loss_pct: 4, max_trades: 6 })
  bot.start(); await end()
  const s = orders.map((o) => o.stake)
  assert.ok(s[1] > s[0] && s[2] > s[1]); assert.equal(s[3], s[0]); assert.ok(s[4] > s[3])
  assert.ok(bot.session.rounds.every((r) => r.pnl >= -40)); assert.equal(bot.session.trail.at(-1).margin, -1)
  const low = rig(() => false, { strategy: 'safe', staking: 'martingale', max_trades: 4 }); low.bot.start(); await low.end()
  assert.ok(low.orders.every((o) => o.stake === low.orders[0].stake))                       // small wins cannot recover a loss, so no raises
})

test('Run trades with a flat stake, records digits, and Stop stops', async () => {
  const { bot, orders, quit } = rig((k) => k % 5 !== 4, { staking: 'flat', max_trades: 5000 })
  bot.start(); await wait(() => orders.length >= 8); quit()
  const n = orders.length; await new Promise((r) => setTimeout(r, 100))
  assert.ok(orders.length - n <= 1 && !bot.running)
  assert.ok(orders.every((o) => o.stake === 2 && o.bot_id === 'digits'))
  assert.equal(bot.session.trail[0].digit, 0)                                                // 123.450 at 3 decimals ends in 0
  assert.match(bot.session.reason, /by you/)
})

test('take profit and stop loss close rounds; the daily loss limit ends the run', async () => {
  const up = rig(() => true, { auto_restart: false, take_profit_pct: 0.2 }); up.bot.start(); await up.end()
  assert.equal(up.bot.session.rounds[0].result, 'tp'); assert.match(up.bot.session.reason, /take profit/)
  const down = rig(() => false, { stake_pct: 0.5, stop_loss_pct: 1 }, { limits: { max_daily_loss_pct: 3 } }); down.bot.start(); await down.end()
  assert.ok(down.bot.session.rounds.length > 1 && down.bot.session.rounds.every((r) => r.result === 'sl' && r.pnl >= -10))
  assert.ok(down.bot.session.pnl >= -30); assert.match(down.bot.session.reason, /daily loss/)
  assert.equal(down.risk.state(970, 'A').consecutive_losses, 0)                             // never pauses the other bots
})

test('real accounts, a second bot and bad settings are refused', () => {
  const real = rig(() => true, {}, { virtual: false }); assert.throws(() => real.bot.start(), /practice and demo/); real.quit()
  const two = rig(() => true, {}, { busy: true }); assert.throws(() => two.bot.start(), /one bot/)
  assert.throws(() => two.bot.configure({ strategy: 'x' }), /strategy/); assert.throws(() => two.bot.configure({ stake_pct: 2, stop_loss_pct: 1 }), /smaller/); two.quit()
})
