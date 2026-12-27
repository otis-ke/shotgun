import { useEffect, useState } from 'react'
import { api, fmt } from '../api'
import { useLive } from '../App'
import { Action, Card, Curve, Kpi, Margins, pnlCls, SourceNote, Trail, useApi } from '../components'

const pct = (x, d = 1) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`)

const NUMBERS = [['stake', 'Stake', 0.5], ['stop_loss', 'Stop loss', 1], ['take_profit', 'Take profit (optional)', 1], ['max_steps', 'Max raises in a row', 1]]
const TESTED = { high: -2.4, big: -3.4, jackpot: -5.8, smart: -1.3, safe: -1.3, parity: -2.1, half: -2.5 }   // per 100 bet, 26-27 Dec 2026, docs/AUTOPILOT.md

/** Run/Stop, strategy, the bet it would place now, and results. */
function Trader({ d, reload, cur }) {
  const b = d.bot, s = b.session, x = d.pick, p = b.plan, on = b.running
  const [f, setF] = useState({ ...b.config, take_profit: b.config.take_profit ?? '' }), flat = b.strategies[f.strategy].flat, evenCut = d.rows.find((y) => y.id === 'even').cost
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const save = () => api('/digits/bot', { method: 'PUT', body: { ...f, ...Object.fromEntries(NUMBERS.map(([k]) => [k, k === 'take_profit' && f[k] === '' ? null : +f[k]])) } })
  const choose = async (k) => { const next = { ...f, strategy: k }; setF(next); await api('/digits/bot', { method: 'PUT', body: { strategy: k } }).catch(() => {}); reload() }
  const run = async () => { await save(); await api('/digits/start', { method: 'POST' }) }
  const r = s?.round, tp = s?.rounds.filter((y) => y.result === 'tp').length, sl = s?.rounds.filter((y) => y.result === 'sl').length
  return (
    <div className={`card trader ${on ? 'live' : ''}`}>
      <div className="runbar">
        {on ? <Action className="btn bad big" onClick={() => api('/digits/stop', { method: 'POST' })} onDone={reload}>■ Stop</Action>
          : <Action className="btn go big" disabled={b.real} onClick={run} onDone={reload}>▶ Run</Action>}
        <div className="runnote" role="status"><b>{on ? 'Trading' : 'Stopped'}</b><span>{b.real ? 'Practice and demo accounts only. Switch account to run this bot.' : b.note}</span></div>
        <div className="bignum"><span>Profit</span><b className={pnlCls(s?.pnl)}>{fmt.money(s?.pnl ?? 0, cur)}</b></div>
      </div>
      <div className="picker four" role="radiogroup" aria-label="Strategy">{Object.entries(b.strategies).map(([k, y]) =>
        <button key={k} role="radio" aria-checked={f.strategy === k} disabled={on} className={`pick ${f.strategy === k ? 'on' : ''}`} onClick={() => choose(k)}><b>{y.name}</b><strong className="pays">{y.pays}<small>profit per win</small></strong><span>{y.about}</span><em>Backtest: {TESTED[k].toFixed(1)} per 100 bet</em></button>)}</div>
      <div className="grid g2" style={{ marginTop: 14 }}>
        <div>
          <div className="betnow"><div><span>{s?.placing ? 'Trade open' : 'Best bet now'}</span><b>{s?.placing?.label || x?.label || 'Reading payouts…'}</b></div>
            {x && <div className="betnums"><span>Cautious estimate <b>{pct(x.chance)}</b></span><span>Needs <b>{pct(x.need)}</b></span><span>Win pays <b className="up">+{pct(x.payout, 0)}</b> of the stake</span></div>}</div>
          {x && <div className="wins">{d.counts.map((_, i) => <i key={i} className={x.wins_on.includes(i) ? 'w' : ''}>{i}</i>)}<span>green digits win</span></div>}
          <div className="form" style={{ marginTop: 12 }}>{NUMBERS.map(([k, l, step]) => <label key={k} className="f">{l}<input type="number" step={step} placeholder="none" disabled={on || (k === 'max_steps' && (flat || f.staking === 'flat'))} value={f[k]} onChange={set(k)} /></label>)}
            <label className="f">After a loss<select disabled={on || flat} value={flat ? 'flat' : f.staking} onChange={set('staking')}><option value="martingale">Martingale (raise stake)</option><option value="flat">Keep stake the same</option></select></label></div>
          {flat && <div className="mini">Martingale is off here: these wins are too small to recover a loss.</div>}
          {evenCut > 0.03 && <div className="alert warn" style={{ marginTop: 10 }}>This market pays less per win. Volatility 25 (1s), 10, 25, 50 and 75 pay more for the same bets.</div>}
          <label className="row check"><input type="checkbox" disabled={on} checked={f.auto_restart} onChange={(e) => setF({ ...f, auto_restart: e.target.checked })} /><span>After take profit or stop loss, start the next round. The stop loss then counts per round.</span></label>
          {p && <div className="mini">{p.problem ? <b className="down">Cannot trade: {p.problem}.</b> : `Saved settings: stakes ${p.ladder.map((y) => y.toFixed(2)).join(' → ')}, take profit ${p.take_profit == null ? 'none' : fmt.money(p.take_profit, cur)}, stop loss ${fmt.money(p.stop_loss, cur)}.`}</div>}
        </div>
        <div>
          <div className="kpis three"><Kpi label="Trades" value={s?.trades ?? 0} /><Kpi label="Win rate" value={s?.trades ? pct(s.wins / s.trades) : '—'} />
            <Kpi label="Rounds won / lost" value={s ? `${tp} / ${sl}` : '—'} /></div>
          {r && <div className="mini" style={{ marginTop: 8 }}>Round {r.n}: <b className={pnlCls(r.pnl)}>{fmt.money(r.pnl, cur)}</b>, stops at {r.plan.take_profit != null && `+${r.plan.take_profit} or `}−{r.plan.stop_loss}</div>}
          <Margins s={s} cur={cur} />
          <Curve points={s?.curve} cur={cur} />
          <Trail rows={(s?.trail || []).map((t) => ({ ...t, key: t.id, text: <>{t.label}{t.digit != null && <> → digit <b>{t.digit}</b></>}</> }))} />
        </div>
      </div>
    </div>
  )
}

function Ring({ digit, share, current, best, worst }) {
  const r = 30, c = 2 * Math.PI * r, fill = Math.min(1, share / 0.2)   // a full ring is 20%, twice the fair share
  return (
    <div className={`ring ${current ? 'now' : ''} ${best ? 'hi' : worst ? 'lo' : ''}`} aria-label={`digit ${digit}: ${pct(share)}`}>
      <svg viewBox="0 0 72 72" aria-hidden="true"><circle cx="36" cy="36" r={r} /><circle className="arc" cx="36" cy="36" r={r} strokeDasharray={`${fill * c} ${c}`} transform="rotate(-90 36 36)" /></svg>
      <b>{digit}</b><span>{pct(share)}</span>
    </div>
  )
}

export default function Digits() {
  const { subscribe, status } = useLive()
  const [symbols] = useApi('/markets/symbols')
  const [symbol, setSymbol] = useState(null)
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [rev, setRev] = useState(0)
  useEffect(() => { api('/digits').then((x) => setSymbol(x.symbol || 'R_10')).catch((e) => setErr(e.message)) }, [])   // a running bot keeps its market
  useEffect(() => {
    if (!symbol) return
    let on = true, last = 0
    const pull = () => api('/digits').then((x) => on && x.symbol === symbol && setD(x)).catch(() => {})
    setErr(null)
    api('/digits', { method: 'PUT', body: { symbol } }).then(pull).catch((e) => on && setErr(e.message))
    const off = subscribe((m) => { if (m.type === 'digits' && Date.now() - last > 400) { last = Date.now(); pull() } })
    return () => { on = false; off() }
  }, [symbol, subscribe, rev])
  useEffect(() => () => { api('/digits', { method: 'PUT', body: { symbol: null } }).catch(() => {}) }, [])
  const list = (symbols || []).filter((s) => /^(R_|1HZ|JD|RD)/.test(s.symbol))
  const p = d?.prediction, hi = d?.counts && Math.max(...d.counts), lo = d?.counts && Math.min(...d.counts)
  return (
    <>
      <div className="row between"><h1>Digit Analyser</h1><SourceNote />
        <label className="row">Market <select value={symbol || ''} disabled={d?.bot.running} onChange={(e) => { setD(null); setSymbol(e.target.value) }}>{(list.length ? list : [{ symbol: symbol || '', name: symbol || 'Loading…' }]).map((s) => <option key={s.symbol} value={s.symbol}>{s.name}</option>)}</select></label></div>
      {err && <div className="alert err">{err}</div>}
      {!d?.n ? !err && <div className="card empty">Loading the last 1,000 ticks…</div> : <>
        <Trader d={d} reload={() => setRev((x) => x + 1)} cur={status?.currency || 'USD'} />
        <div className="grid g-main">
          <Card title="Last digit, last 1,000 ticks" right={<span className="tickprice">{d.price.slice(0, -1)}<b>{d.price.at(-1)}</b></span>}>
            <div className="rings">{d.counts.map((c, i) => <Ring key={i} digit={i} share={c / d.n} current={d.last.at(-1) === i} best={c === hi} worst={c === lo} />)}</div>
            <div className="split" role="img" aria-label={`even ${pct(d.even_share)}, odd ${pct(1 - d.even_share)}`}><i style={{ width: pct(d.even_share) }}>Even {pct(d.even_share)}</i><i>Odd {pct(1 - d.even_share)}</i></div>
            <div className="chips">{d.last.map((x, i) => <span key={i} className={x % 2 ? 'odd' : 'even'}>{x}</span>)}</div>
            <div className="mini">{d.uneven_p < 0.01 ? 'These digits are more uneven than chance usually produces. Check again in 1,000 ticks: it rarely lasts.' : `Normal randomness: fair digits look at least this uneven ${pct(d.uneven_p, 0)} of the time.`} Current run: {d.run.length} {d.run.side}.</div>
          </Card>
          <Card title="Next tick prediction">
            <div className={`predict ${p.side}`}><b>{p.side === 'even' ? 'EVEN' : 'ODD'}</b><span>{pct(p.chance)} chance</span></div>
            <div className="meter"><i style={{ width: `${Math.min(100, Math.max(0, (p.chance - 0.45) * 1000))}%` }} />{p.need && <em style={{ left: `${Math.min(100, (p.need - 0.45) * 1000)}%` }} />}</div>
            <div className="mini">Needs {pct(p.need)} to profit at Deriv&apos;s payout. {p.need && (p.worth_it ? 'The estimate is above that, but it is a small sample.' : 'Below that, so this is not a good trade.')}</div>
            <div className="kpis" style={{ marginTop: 14 }}>
              <Kpi label={`Correct, last ${d.score.made}`} value={`${d.score.right} (${pct(d.score.right / d.score.made)})`} />
              <Kpi label="Needed" value={pct(p.need)} /></div>
            <div className="chips ok">{d.score.recent.map((x, i) => <span key={i} className={x ? 'won' : 'lost'} title={x ? 'correct' : 'wrong'}>{x ? '✓' : '✗'}</span>)}</div>
          </Card>
        </div>
        <Card title="Every bet compared on this market">
          <div className="scroll"><table><thead><tr><th>Bet</th><th className="num">Came up</th><th className="num">Fair chance</th><th className="num">Needed to profit</th><th className="num">Win pays per 1</th><th className="num">Deriv&apos;s cut</th></tr></thead>
            <tbody>{d.rows.map((r) => <tr key={r.id}><td><b>{r.label}</b></td><td className="num">{pct(r.seen)}</td><td className="num">{pct(r.fair, 0)}</td><td className="num">{pct(r.need)}</td><td className="num">{fmt.num(r.payout, 3)}</td>
              <td className={`num ${r.cost != null && r.cost < 0.02 ? 'up' : 'warn'}`}>{pct(r.cost)}</td></tr>)}</tbody></table></div>
          <div className="mini" style={{ marginTop: 8 }}>A lower cut means you lose more slowly on average. It differs between markets: compare Volatility 10 with Volatility 100.</div>
        </Card></>}
    </>
  )
}
