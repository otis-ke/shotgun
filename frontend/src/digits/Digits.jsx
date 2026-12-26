import { useEffect, useState } from 'react'
import { api, fmt } from '../api'
import { useLive } from '../App'
import { Card, Kpi, useApi } from '../components'

const pct = (x, d = 1) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`)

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
  const { subscribe } = useLive()
  const [symbols] = useApi('/markets/symbols')
  const [symbol, setSymbol] = useState('R_10')
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  useEffect(() => {
    let on = true, last = 0
    const pull = () => api('/digits').then((x) => on && x.symbol === symbol && setD(x)).catch(() => {})
    setD(null); setErr(null)
    api('/digits', { method: 'PUT', body: { symbol } }).then(pull).catch((e) => on && setErr(e.message))
    const off = subscribe((m) => { if (m.type === 'digits' && Date.now() - last > 400) { last = Date.now(); pull() } })
    return () => { on = false; off() }
  }, [symbol, subscribe])
  useEffect(() => () => { api('/digits', { method: 'PUT', body: { symbol: null } }).catch(() => {}) }, [])
  const list = (symbols || []).filter((s) => /^(R_|1HZ|JD|RD)/.test(s.symbol))
  const p = d?.prediction, hi = d?.counts && Math.max(...d.counts), lo = d?.counts && Math.min(...d.counts)
  return (
    <>
      <div className="row between"><h1>Digit Analyser</h1>
        <label className="row">Market <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>{(list.length ? list : [{ symbol, name: symbol }]).map((s) => <option key={s.symbol} value={s.symbol}>{s.name}</option>)}</select></label></div>
      {err && <div className="alert err">{err}</div>}
      {!d?.n ? !err && <div className="card empty">Loading the last 1,000 ticks…</div> : <>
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
            <div className="mini">Needs {pct(p.need)} to profit at Deriv&apos;s payout. {p.need && (p.worth_it ? 'The estimate is above that, but it is a small sample. Autopilot tests it properly before calling it proven.' : 'Below that, so this is not a good trade.')}</div>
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
