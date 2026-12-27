import { useCallback, useEffect, useRef, useState } from 'react'
import { api, fmt } from '../api'
import { useLive } from '../App'
import { Action, Curve, Kpi, Margins, pnlCls, Trail } from '../components'

const pct = (x, d = 1) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`)
const NUMBERS = ['stake', 'stop_loss', 'max_steps', 'duration']
const BEST = 'R_100'   // highest tick Rise/Fall payout of the volatility indices, 27 Dec 2026 (docs/AUTOPILOT.md)

/** Reads the market chosen on the Trade page and trades Rise or Fall on it. */
export default function RiseFallBot({ symbol, onMarket, cur }) {
  const { subscribe } = useLive()
  const [d, setD] = useState(null)
  const [f, setF] = useState(null)
  const [err, setErr] = useState(null)
  const want = useRef(symbol)
  want.current = symbol
  const pull = useCallback(() => api('/risefall').then((x) => { setD(x); setF((p) => p || { ...x.bot.config, take_profit: x.bot.config.take_profit ?? '' }) }).catch((e) => setErr(e.message)), [])
  const watch = useCallback(() => api('/risefall', { method: 'PUT', body: { symbol: want.current } }).then(() => setErr(null)).catch((e) => setErr(e.message)).then(pull), [pull])
  useEffect(() => { watch() }, [symbol, watch])
  useEffect(() => {
    let last = 0
    return subscribe((m) => { if (m.type === 'risefall' && Date.now() - last > 400) { last = Date.now(); pull() } })
  }, [subscribe, pull])
  useEffect(() => () => { api('/risefall', { method: 'PUT', body: { symbol: null } }).catch(() => {}) }, [])   // leaving the page; a running bot keeps going
  const on = !!d?.bot.running
  useEffect(() => {   // after a stop, or once another bot has let go of the feed
    if (!d || on || (d.symbol === symbol && !err)) return
    const t = setTimeout(watch, 3000)
    return () => clearTimeout(t)
  }, [d, on, symbol, err, watch])
  if (!d || !f) return <div className="card rfbot"><h2>Rise/Fall bot</h2><div className="empty">{err || 'Reading the market…'}</div></div>

  const b = d.bot, s = b.session, x = d.pick, p = b.plan, r = s?.round, flat = f.staking === 'flat'
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const body = (y) => ({ ...y, ...Object.fromEntries(NUMBERS.map((k) => [k, +y[k]])), take_profit: y.take_profit === '' ? null : +y.take_profit })
  const save = (y = f) => api('/risefall/bot', { method: 'PUT', body: body(y) })
  const choose = (k, v) => { const y = { ...f, [k]: v }; setF(y); api('/risefall/bot', { method: 'PUT', body: { [k]: v } }).then(pull).catch(() => {}) }
  const run = async () => { await save(); await api('/risefall/start', { method: 'POST' }) }
  return (
    <div className={`card trader rfbot ${on ? 'live' : ''}`}>
      <div className="runbar">
        {on ? <Action className="btn bad big" onClick={() => api('/risefall/stop', { method: 'POST' })} onDone={pull}>■ Stop</Action>
          : <Action className="btn go big" disabled={b.real || !d.n} onClick={run} onDone={pull}>▶ Run</Action>}
        <div className="runnote" role="status"><b>Rise/Fall bot{on && ` on ${d.symbol}`}</b><span>{b.real ? 'Practice and demo accounts only for now. Switch account to run it.' : b.note}</span></div>
        <div className="bignum"><span>Profit</span><b className={pnlCls(s?.pnl)}>{fmt.money(s?.pnl ?? 0, cur)}</b></div>
      </div>
      {err && !on && <div className="alert warn" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="form">
        <label className="f">Stake ({cur})<input type="number" min="0.35" step="0.5" disabled={on} value={f.stake} onChange={set('stake')} /></label>
        <label className="f">Stop loss ({cur})<input type="number" min="0.35" step="1" disabled={on} value={f.stop_loss} onChange={set('stop_loss')} /></label>
        <label className="f">Take profit ({cur}, optional)<input type="number" min="0" step="1" placeholder="none" disabled={on} value={f.take_profit} onChange={set('take_profit')} /></label>
      </div>
      <div className="chips strat" role="radiogroup" aria-label="Analysis">{Object.entries(b.strategies).map(([k, y]) => <button key={k} role="radio" aria-checked={f.strategy === k} disabled={on} title={y.about} onClick={() => choose('strategy', k)}>{y.name}</button>)}</div>
      <div className="mini">{b.strategies[f.strategy].about} Backtest at 5 ticks: about 6 lost per 100 bet, 2 on Volatility 100. One-tick trades there lose 11.</div>
      {!d.n ? <div className="empty">{d.error || 'Loading the last 2,000 ticks…'}</div> : <>
        <div className="betnow" style={{ marginTop: 12 }}><div><span>{s?.placing ? 'Trade open' : 'Signal now'}</span><b className={x ? (x.id === 'rise' ? 'up' : 'down') : ''}>{s?.placing?.label || x?.label || 'Wait'}</b></div>
          <div className="betnums"><span>Trend <b>{d.trend}</b></span><span>RSI <b>{d.rsi.toFixed(0)}</b></span>{d.payouts.rise != null && <><span>Win pays <b className="up">+{pct(d.payouts.rise, 0)}</b></span><span>Needs <b>{pct(1 / (1 + d.payouts.rise))}</b> wins</span></>}</div></div>
        {!on && d.symbol !== BEST && d.payouts.rise != null && d.payouts.rise < 0.915 && <div className="mini" style={{ marginTop: 8 }}>Volatility 100 usually pays more for this trade. <button className="link" onClick={() => onMarket(BEST)}>Use Volatility 100</button></div>}
        <div className="scroll"><table><thead><tr><th>Analysis</th><th>Says</th><th className="num">Right, last {d.n.toLocaleString()} ticks</th></tr></thead>
          <tbody>{d.rows.map((y) => <tr key={y.id}><td>{y.name}</td><td className={y.side === 'rise' ? 'up' : y.side === 'fall' ? 'down' : 'muted'}>{y.side === 'rise' ? '▲ Rise' : y.side === 'fall' ? '▼ Fall' : 'wait'}</td><td className="num">{pct(y.win_rate)} of {y.trades}</td></tr>)}</tbody></table></div></>}
      <details className="more"><summary>More options</summary>
        <div className="form">
          <label className="f">Trade length (ticks)<select disabled={on} value={f.duration} onChange={(e) => choose('duration', +e.target.value)}>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n}>{n}</option>)}</select></label>
          <label className="f">After a loss<select disabled={on} value={f.staking} onChange={set('staking')}><option value="martingale">Martingale (raise stake)</option><option value="flat">Keep stake the same</option></select></label>
          {!flat && <label className="f">Max raises in a row<input type="number" min="1" max="20" disabled={on} value={f.max_steps} onChange={set('max_steps')} /></label>}
        </div>
        <label className="row check"><input type="checkbox" disabled={on} checked={f.auto_restart} onChange={(e) => setF({ ...f, auto_restart: e.target.checked })} /><span>Start a new round after take profit or stop loss</span></label>
      </details>
      <div className="mini">{f.auto_restart ? `Each round can lose up to ${f.stop_loss || '—'} ${cur}, then a new round starts. Untick “Start a new round” in More options to stop there.` : `Stops for good after losing ${f.stop_loss || '—'} ${cur}.`}{p && !p.problem && p.ladder.length > 1 && on ? ` Stakes: ${p.ladder.map((y) => y.toFixed(2)).join(' → ')}.` : ''}{p?.problem ? <b className="down"> Cannot trade: {p.problem}.</b> : ''}</div>
      {s && <>
        <div className="kpis three" style={{ marginTop: 12 }}><Kpi label="Trades" value={s.trades} /><Kpi label="Win rate" value={s.trades ? pct(s.wins / s.trades) : '—'} />
          <Kpi label={r ? `Round ${r.n}` : 'Rounds'} value={r ? fmt.money(r.pnl, cur) : s.rounds.length} cls={pnlCls(r?.pnl)} /></div>
        <Margins s={s} cur={cur} />
        <Curve points={s.curve} cur={cur} />
        <Trail rows={s.trail.slice(0, 8).map((t) => ({ ...t, key: t.id, text: `${t.label} (${t.by})` }))} /></>}
    </div>
  )
}
