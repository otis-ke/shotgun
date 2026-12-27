// The Trade page's Rise/Fall bot on recorded ticks: each reader alone, and Auto, which every 500 ticks re-tests the four on the last 2,000.
// Run: node rise-fall-backtest.mjs <folder with one <symbol>.json each: [[epoch, price], ...]>
import fs from 'node:fs'
const { indicators, READERS, record } = await import('../../frontend/src/engine/risefall.js')
const { plan, ladder, MONEY } = await import('../../frontend/src/engine/autopilot.js')
const dir = process.argv[2], S = fs.readdirSync(dir).map((f) => f.slice(0, -5)), PAY = { R_100: 0.92, '1HZ10V': 0.90, '1HZ100V': 0.90 }
const F = Object.fromEntries(S.map((s) => [s, indicators(JSON.parse(fs.readFileSync(`${dir}/${s}.json`)).map((x) => x[1]))])), ids = Object.keys(READERS)
const win = (f, i, d, t) => Math.sign(f.p[i + 1 + t] - f.p[i + 1]) === d
function auto(f, t) {
  const out = []; let order = []
  for (let i = 2000, next = 0; i + t + 1 < f.n; i++) {
    if (i >= next) { order = ids.map((id) => [id, record(f, id, t, i - 2000, i).chance]).filter((x) => x[1] >= 0.5).sort((a, b) => b[1] - a[1]); next = i + 500 }
    const d = order.map(([id]) => READERS[id].at(f, i)).find(Boolean)
    if (d) { out.push(win(f, i, d, t)); i += t }
  }
  return out
}
const show = (w, n, back) => `${((w / n) * 100).toFixed(1)}% of ${n}, ${((back / n - 1) * 100).toFixed(1)}`
console.log('win rate of trades, result per 100 bet, all markets')
for (const t of [1, 3, 5, 10]) {
  const line = ids.map((id) => { let w = 0, n = 0, b = 0; for (const s of S) { const r = record(F[s], id, t); w += r.wins; n += r.trades; b += r.wins * (1 + (PAY[s] || 0.88)) } return `${id} ${show(w, n, b)}` })
  let w = 0, n = 0, b = 0; for (const s of S) { const h = auto(F[s], t), k = h.filter(Boolean).length; w += k; n += h.length; b += k * (1 + (PAY[s] || 0.88)) }
  console.log(`${t} ticks | auto ${show(w, n, b)} | ${line.join(' | ')}`)
}
console.log('\nVolatility 100 alone, auto:'); for (const t of [1, 3, 5, 10]) { const h = auto(F.R_100, t), k = h.filter(Boolean).length; console.log(`${t} ticks ${show(k, h.length, k * 1.92)}`) }
console.log('\nrounds, stake 1, stop loss 20, take profit 10, 92% payout, all markets, auto 1 tick')
const H = S.flatMap((s) => auto(F[s], 1))
for (const c of [{ staking: 'flat' }, { max_steps: 2 }, { max_steps: 3 }]) {
  const p = plan({ ...MONEY, ...c, payout: 0.86 }, 1000), l = ladder({ ...MONEY, ...c, base_stake: 1, max_steps: p.steps }, 0.92); let N = 0, tp = 0, sum = 0
  for (let i = 0; i < H.length;) { let v = 0, z = 0; for (; i < H.length; i++) { if (l[z] > 20 + v) z = 0; const g = H[i] ? l[z] * 0.92 : -l[z]; v += g; z = g > 0 || z >= l.length - 1 ? 0 : z + 1; if (v >= 10 || 20 + v < 1) { N++; tp += v >= 10; sum += v; i++; break } } }
  console.log(`${c.staking || 'martingale'} ${p.steps} raises: ${N} rounds, ${((tp / N) * 100).toFixed(0)}% reach take profit, average ${(sum / N).toFixed(2)}`)
}
