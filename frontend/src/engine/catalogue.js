// Every contract type the manual Trade page offers: what the user fills in, and the Deriv proposal it becomes.
// What a market really sells, and for how long, always comes from Deriv's own contracts_for answer.
const side = (type, label, up) => ({ type, label, up })
export const GROUPS = {
  rise_fall: { name: 'Rise / Fall', about: 'Will the price end higher or lower than where it starts?', sides: [side('CALL', 'Rise', true), side('PUT', 'Fall', false)], needs: [] },
  rise_fall_equal: { name: 'Rise / Fall (equal wins)', about: 'Like Rise / Fall, but ending at the same price also wins. Pays a little less.', sides: [side('CALLE', 'Rise or equal', true), side('PUTE', 'Fall or equal', false)], needs: [] },
  higher_lower: { name: 'Higher / Lower', about: 'Will it end above or below a price you choose? Further away pays more.', sides: [side('HIGHER', 'Higher', true), side('LOWER', 'Lower', false)], needs: ['barrier'] },
  touch: { name: 'Touch / No Touch', about: 'Will the price reach your barrier at any moment before the end?', sides: [side('ONETOUCH', 'Touch', true), side('NOTOUCH', 'No touch', false)], needs: ['barrier'] },
  even_odd: { name: 'Even / Odd', about: 'Is the last digit even or odd?', sides: [side('DIGITEVEN', 'Even', true), side('DIGITODD', 'Odd', false)], needs: [] },
  over_under: { name: 'Over / Under', about: 'Is the last digit over or under your number?', sides: [side('DIGITOVER', 'Over', true), side('DIGITUNDER', 'Under', false)], needs: ['digit'] },
  match_differ: { name: 'Matches / Differs', about: 'Is the last digit exactly your number, or any other?', sides: [side('DIGITMATCH', 'Matches', true), side('DIGITDIFF', 'Differs', false)], needs: ['digit'] },
  ends: { name: 'Ends In / Out', about: 'Will it finish inside or outside your price range?', sides: [side('EXPIRYRANGE', 'Ends inside', true), side('EXPIRYMISS', 'Ends outside', false)], needs: ['barrier', 'barrier2'] },
  stays: { name: 'Stays In / Goes Out', about: 'Will it stay in your price range the whole time?', sides: [side('RANGE', 'Stays inside', true), side('UPORDOWN', 'Goes outside', false)], needs: ['barrier', 'barrier2'] },
  asian: { name: 'Asian', about: 'Is the last tick above or below the average of all the ticks?', sides: [side('ASIANU', 'Above average', true), side('ASIAND', 'Below average', false)], needs: [] },
  ticks: { name: 'High / Low Tick', about: 'Pick which of the 5 ticks will be the highest or the lowest.', sides: [side('TICKHIGH', 'Highest', true), side('TICKLOW', 'Lowest', false)], needs: ['tick'] },
  runs: { name: 'Only Ups / Only Downs', about: 'Every tick must move the same way.', sides: [side('RUNHIGH', 'Only ups', true), side('RUNLOW', 'Only downs', false)], needs: [] },
  reset: { name: 'Reset', about: 'Rise / Fall with a second chance: the start price resets halfway if you are behind.', sides: [side('RESETCALL', 'Reset up', true), side('RESETPUT', 'Reset down', false)], needs: [] },
  accumulator: { name: 'Accumulators', about: 'Your stake grows every tick while the price stays in a narrow band. One jump outside loses it all. Close any time.', sides: [side('ACCU', 'Buy accumulator', true)], needs: ['growth', 'take_profit'], open: true },
  multiplier: { name: 'Multipliers', about: 'Profit follows the price move, multiplied. The most you can lose is your stake. Close any time.', sides: [side('MULTUP', 'Up', true), side('MULTDOWN', 'Down', false)], needs: ['multiplier', 'take_profit', 'stop_loss'], open: true },
  turbo: { name: 'Turbos', about: 'Pays more the further the price ends from the barrier. Touching the barrier loses the stake.', sides: [side('TURBOSLONG', 'Long', true), side('TURBOSSHORT', 'Short', false)], needs: ['per_point'] },
  vanilla: { name: 'Vanillas', about: 'Pays for every point past the strike price when it ends.', sides: [side('VANILLALONGCALL', 'Call', true), side('VANILLALONGPUT', 'Put', false)], needs: ['strike'] },
}
export const TYPE_INFO = Object.fromEntries(Object.entries(GROUPS).flatMap(([group, g]) => g.sides.map((s) => [s.type, { ...s, group, open: !!g.open }])))

const SECS = { s: 1, m: 60, h: 3600, d: 86400 }
const span = (x) => { const m = /^(\d+)([tsmhd])$/.exec(String(x || '')); return m && { n: +m[1], u: m[2] } }
/** What contracts_for says this market sells, as {group: {durations: [{unit, min, max}], barrier, ...}}. */
export function offered(contractsFor) {
  const out = {}
  for (const [id, g] of Object.entries(GROUPS)) {
    const rows = (contractsFor.available || []).filter((c) => c.contract_type === g.sides[0].type)
    if (!rows.length) continue
    const o = { durations: [], barriers: {} }
    for (const c of rows) {
      const lo = span(c.min_contract_duration), hi = span(c.max_contract_duration)
      if (lo && hi) {
        if (lo.u === 't') { o.durations.push({ unit: 't', min: lo.n, max: hi.n }); o.barriers.t = [c.barrier ?? c.high_barrier, c.low_barrier] }
        else {
          const a = lo.n * SECS[lo.u], b = hi.n * SECS[hi.u]
          for (const [u, k] of Object.entries(SECS)) {
            const min = Math.max(1, Math.ceil(a / k)), max = Math.min(Math.floor(b / k), { s: 3600, m: 1440, h: 24, d: 365 }[u])
            if (max >= min && !(u === 'd' && lo.u !== 'd') && !(u !== 'd' && lo.u === 'd')) { o.durations.push({ unit: u, min, max }); o.barriers[u] = [c.barrier ?? c.high_barrier, c.low_barrier] }
          }
        }
      }
      if (c.multiplier_range) o.multipliers = c.multiplier_range
      if (c.growth_rate_range) o.growth = c.growth_rate_range
      if (c.payout_choices && !o.per_point) o.per_point = c.payout_choices.map(Number)
    }
    o.durations.sort((a, b) => 'tsmhd'.indexOf(a.unit) - 'tsmhd'.indexOf(b.unit))
    out[id] = o
  }
  return out
}

const refuse = (m) => { throw Object.assign(new Error(m), { status: 400 }) }
const money = (v, name) => { if (v == null || v === '') return null; if (!(+v > 0)) refuse(`${name} must be above 0`); return Math.round(+v * 100) / 100 }
const offset = (v, name) => { const s = String(v ?? '').trim(); if (!/^[+-]?\d+(\.\d+)?$/.test(s)) refuse(`enter ${name} as a number, for example +0.50`); return s }
/** The Deriv proposal (without currency) for one side of a manual trade. */
export function manualProposal(f) {
  const info = TYPE_INFO[f.type]
  if (!info) refuse('choose a contract type')
  if (!/^\w{2,30}$/.test(String(f.symbol || ''))) refuse('choose a market')
  const stake = +f.stake, g = GROUPS[info.group], p = { amount: Math.round(stake * 100) / 100, basis: 'stake', symbol: f.symbol, contract_type: f.type }
  if (!(stake > 0)) refuse('enter a stake above 0')
  if (!g.open) {
    const n = Math.round(+f.duration)
    if (!(n > 0) || !'tsmhd'.includes(f.duration_unit || '-')) refuse('choose a duration')
    p.duration = n; p.duration_unit = f.duration_unit
  }
  if (g.needs.includes('barrier')) p.barrier = offset(f.barrier, 'the barrier')
  if (g.needs.includes('barrier2')) { p.barrier2 = offset(f.barrier2, 'the lower barrier'); if (+p.barrier <= +p.barrier2) refuse('the upper barrier must be above the lower one') }
  if (g.needs.includes('digit')) { const d = +f.digit; if (!Number.isInteger(d) || d < 0 || d > 9) refuse('choose a digit from 0 to 9'); p.barrier = String(d) }
  if (g.needs.includes('tick')) { const t = +f.tick; if (!Number.isInteger(t) || t < 1 || t > 5) refuse('choose a tick from 1 to 5'); p.selected_tick = t }
  if (g.needs.includes('strike')) p.barrier = offset(f.strike, 'the strike')
  if (g.needs.includes('growth')) { if (!(+f.growth > 0)) refuse('choose a growth rate'); p.growth_rate = +f.growth }
  if (g.needs.includes('multiplier')) { if (!(+f.multiplier > 0)) refuse('choose a multiplier'); p.multiplier = +f.multiplier }
  if (g.needs.includes('per_point')) { if (!(+f.per_point > 0)) refuse('choose a payout per point'); p.payout_per_point = +f.per_point }
  const tp = g.needs.includes('take_profit') ? money(f.take_profit, 'take profit') : null, sl = g.needs.includes('stop_loss') ? money(f.stop_loss, 'stop loss') : null
  if (tp || sl) p.limit_order = { ...(tp && { take_profit: tp }), ...(sl && { stop_loss: sl }) }
  return p
}

/** The same for turbos: "Available payout per points are 0.05, 0.04, ...". */
export const pointChoices = (message) => (/payout per points? are (.+)/i.exec(message || '')?.[1].match(/\d+(\.\d+)?/g)?.map(Number) || null)
/** "Barriers available are +1.98, +1.04, ..." -> the choices, when Deriv refuses a barrier. */
export const barrierChoices = (message) => (/Barriers available are (.+)/i.exec(message || '')?.[1].match(/[+-]?\d+(\.\d+)?/g) || null)
