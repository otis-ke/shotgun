import { useEffect, useState } from 'react'
import { api, fmt } from '../api'
import { useLive } from '../App'
import { Action, Card, Kpi, pnlCls, useApi } from '../components'

const ICONS = { low_cost: '◎', even_odd: '½', over_under: '⇅', rise_fall: '↗', price_action: '▮', all: '✦' }
const NUMBERS = [['take_profit_pct', 'Take profit (% of account)', 0.1], ['stop_loss_pct', 'Stop loss (% of account)', 0.1], ['stake_pct', 'First stake (% of account)', 0.05], ['max_trades', 'Whole run: max trades', 1], ['max_minutes', 'Whole run: max minutes', 5], ['rescan_minutes', 'Rescan every (min)', 1]]

function Curve({ points, cur }) {
  if (!points || points.length < 2) return <div className="empty">The profit line appears after the first trade.</div>
  const lo = Math.min(0, ...points), hi = Math.max(0, ...points), h = hi - lo || 1, y = (v) => 4 + (1 - (v - lo) / h) * 112, x = (i) => (i / (points.length - 1)) * 600
  const line = points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' '), up = points.at(-1) >= 0
  return <svg className={`curve ${up ? 'up' : 'down'}`} viewBox="0 0 600 120" preserveAspectRatio="none" role="img" aria-label={`Session profit ${fmt.money(points.at(-1), cur)}`}>
    <line x1="0" x2="600" y1={y(0)} y2={y(0)} /><polygon points={`0,${y(0)} ${line} 600,${y(0)}`} /><polyline points={line} /></svg>
}

export default function Autopilot() {
  const { subscribe, status } = useLive()
  const [a, reload, err] = useApi('/autopilot', [], 3000)
  const [f, setF] = useState(null)
  useEffect(() => { let t = 0; return subscribe((m) => { if (m.type === 'autopilot' && Date.now() - t > 700) { t = Date.now(); reload() } }) }, [subscribe, reload])
  useEffect(() => { if (a && !f) setF({ ...a.config, multiplier: a.config.multiplier ?? '' }) }, [a, f])
  if (err) return <div className="alert err">{err}</div>
  if (!a || !f) return <div className="muted">Loading…</div>
  const s = a.session, b = a.board, cur = status?.currency || 'USD', locked = a.running
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const bot = a.bots[f.bot], pick = (id) => setF({ ...f, bot: id, staking: a.bots[id].flat ? 'flat' : f.staking })
  const save = () => api('/autopilot', { method: 'PUT', body: { ...f, ...Object.fromEntries([...NUMBERS.map(([k]) => k), 'max_steps'].map((k) => [k, +f[k]])), multiplier: f.multiplier === '' ? null : +f.multiplier } })
  const start = async () => {
    await save()
    if (a.real && !window.confirm(`REAL MONEY: let Autopilot trade ${status.health.loginid}? It can lose up to ${f.stop_loss_pct}% of the account per round${f.auto_restart ? ', and starts new rounds until your daily loss limit in Settings' : ''}.`)) return
    await api('/autopilot/start', { method: 'POST' })
  }
  const p = a.plan, r = s?.round, sum = p?.ladder.reduce((x, y) => x + y, 0)
  return (
    <>
      <div className="row between"><h1>Autopilot <span className="muted">{bot.name}</span></h1>
        <span className="row">{!a.running ? <Action className="btn primary" onClick={start} onDone={reload}>Start Autopilot</Action>
          : <Action className="btn bad" onClick={() => api('/autopilot/stop', { method: 'POST' })} onDone={reload}>Stop</Action>}</span></div>
      <div className={`alert ${a.running ? 'info' : 'warn'}`} role="status">{a.note}{a.scanning && ` (${a.scanning.done}/${a.scanning.total || '…'} markets)`}</div>
      <div className="picker" role="radiogroup" aria-label="Choose a bot">{Object.entries(a.bots).map(([id, x]) =>
        <button key={id} role="radio" aria-checked={f.bot === id} disabled={locked} className={`pick ${f.bot === id ? 'on' : ''}`} onClick={() => pick(id)}><i aria-hidden="true">{ICONS[id]}</i><b>{x.name}</b><span>{x.about}</span><em>Backtest: {x.tested.toFixed(1)} per 100 bet</em></button>)}</div>
      <div className="kpis">
        <Kpi label="Session profit" value={fmt.money(s?.pnl ?? 0, cur)} cls={pnlCls(s?.pnl)} />
        <Kpi label="Trades" value={s?.trades ?? 0} />
        <Kpi label="Win rate" value={s?.trades ? fmt.pct(s.wins / s.trades) : '—'} />
        <Kpi label="Profit per 1 staked" value={s?.staked ? fmt.num(s.pnl / s.staked, 3) : '—'} cls={pnlCls(s?.pnl)} />
        <Kpi label="Lowest point" value={fmt.money(s?.worst ?? 0, cur)} cls="down" />
        <Kpi label={r ? `Round ${r.n} (TP ${p.take_profit} / SL ${p.stop_loss})` : 'Round'} value={r ? fmt.money(r.pnl, cur) : '—'} cls={pnlCls(r?.pnl)} />
        <Kpi label="Rounds: TP / SL hit" value={s ? `${s.rounds.filter((x) => x.result === 'tp').length} / ${s.rounds.filter((x) => x.result === 'sl').length}` : '—'} />
        <Kpi label="Proven edges found" value={b ? b.proven : '—'} cls={b?.proven ? 'up' : ''} />
      </div>

      <div className="grid g2">
        <Card title="This session">
          <Curve points={s?.curve} cur={cur} />
          <div className="trail">{(s?.trail || []).map((t) => <div key={t.ts} className="row between"><span>{t.what}</span><span className={`mono ${pnlCls(t.profit)}`}>{t.profit > 0 ? '+' : ''}{t.profit.toFixed(2)}</span></div>)}</div>
          <label className="f" style={{ marginTop: 6 }}>When to trade
            <select disabled={locked || a.real} value={a.real ? 'proven' : f.evidence} onChange={set('evidence')}>
              <option value="proven">Only when an edge is proven (safest)</option>
              <option value="best">Best-ranked setups, even if unproven (demo and practice only)</option>
            </select></label>
          <div className="mini" style={{ marginTop: 8 }}>{a.real ? 'Real money trades proven edges only.' : f.evidence === 'best' ? 'Unproven setups are expected to lose slowly to Deriv\'s margin. Use this to watch Autopilot work, not to judge profit.' : 'If nothing is proven, Autopilot keeps scanning and does not trade.'}</div>
        </Card>
        <Card title="Money and risk">
          <div className="form">{NUMBERS.map(([k, l, step]) => <label key={k} className="f">{l}<input type="number" step={step} disabled={locked} value={f[k]} onChange={set(k)} /></label>)}
            <label className="f">After a loss<select disabled={locked} value={f.staking} onChange={set('staking')} title={bot.flat ? 'This bot always uses flat stakes' : ''}><option value="martingale" disabled={bot.flat}>Martingale (raise stake)</option><option value="flat">Keep stake the same</option></select></label>
            {f.staking === 'martingale' && <><label className="f">Max raises in a row<input type="number" min="1" max="5" disabled={locked} value={f.max_steps} onChange={set('max_steps')} /></label>
              <label className="f">Multiply by<input type="number" step="0.1" placeholder="auto" disabled={locked} value={f.multiplier} onChange={set('multiplier')} /></label></>}</div>
          <label className="row" style={{ gap: 8, marginTop: 10, flexWrap: 'nowrap' }}><input type="checkbox" disabled={locked} checked={f.auto_restart} onChange={(e) => setF({ ...f, auto_restart: e.target.checked })} /><span>After take profit or stop loss, rescan and start the next round</span></label>
          <div className="mini" style={{ margin: '10px 0' }}>{!p ? '' : p.problem ? <b className="down">Cannot trade: {p.problem}. </b> : <>At a balance of {fmt.money(p.balance, cur)}: take profit {fmt.money(p.take_profit, cur)}, stop loss {fmt.money(p.stop_loss, cur)}, stakes <span className="mono">{p.ladder.map((x) => x.toFixed(2)).join(' → ')}</span> (a full losing run costs {sum.toFixed(2)}). </>}{f.staking === 'martingale' && 'Martingale wins small amounts often and loses a large one now and then; it does not change the average result. '}There is no cooldown after losses. Your daily loss and drawdown limits in Settings end the run.</div>
          <Action disabled={locked} onClick={save} onDone={reload}>Save</Action>
        </Card>
      </div>

      <Card title={b ? `Market ranking: ${b.tested.toLocaleString()} setups on ${b.markets} markets, ${fmt.ago(b.at)}` : 'Market ranking'}>
        {!b ? <div className="empty">Start Autopilot to scan every open market.</div> : <>
          <div className="mini" style={{ marginBottom: 8 }}>{!b.finalists ? 'No setup beat Deriv\'s margin clearly enough on older data to be a candidate.' : `Setups that looked good on older data: ${b.finalists}. Confirmed on newer data: ${b.proven}.`}</div>
          <div className="scroll"><table><thead><tr><th>Market</th><th>Trade</th><th>Setup</th><th className="num">Tested trades</th><th className="num">Win rate</th><th className="num">On newer data</th><th className="num">Needed</th><th className="num">Expected per 1</th><th>Edge</th></tr></thead>
            <tbody>{b.rules.map((x) => <tr key={x.id}><td className="mono">{x.symbol}</td><td>{x.label}</td><td className="mini">{x.setup_label}</td><td className="num">{x.trades.toLocaleString()}</td><td className="num">{fmt.pct(x.win_rate)}</td>
              <td className="num">{fmt.pct(x.unseen_win_rate)}</td><td className="num">{fmt.pct(x.breakeven)}</td><td className={`num ${pnlCls(x.ev)}`}>{fmt.num(x.ev, 3)}</td><td><span className={`badge ${x.proven ? 'up' : ''}`}>{x.proven ? 'proven' : 'unproven'}</span></td></tr>)}</tbody></table></div></>}
      </Card>
    </>
  )
}
