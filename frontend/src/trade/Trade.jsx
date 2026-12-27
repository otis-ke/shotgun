import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, fmt } from '../api'
import { useLive } from '../App'
import { Card, pnlCls, SourceNote, useApi } from '../components'
import { LiveChart } from '../dashboard/Dashboard'
import { TYPE_INFO } from '../engine/catalogue.js'
import RiseFallBot from './RiseFallBot'

const nameOf = (type) => TYPE_INFO[type]?.label.replace('Buy accumulator', 'Accumulator') || type
const UNIT = { t: 'ticks', s: 'seconds', m: 'minutes', h: 'hours', d: 'days' }
const FAMILIES = [['Up and down', ['rise_fall', 'rise_fall_equal', 'higher_lower', 'touch', 'reset', 'runs', 'asian', 'ticks']], ['Digits', ['even_odd', 'over_under', 'match_differ']], ['Ranges', ['ends', 'stays']], ['Growth', ['accumulator', 'multiplier', 'turbo', 'vanilla']]]
const START = { symbol: 'R_100', group: 'rise_fall', stake: '1', duration: 5, duration_unit: 't', barrier: '', barrier2: '', digit: 5, tick: 1, strike: '', growth: 0.03, multiplier: '', per_point: '', take_profit: '', stop_loss: '' }
const signed = (v) => (v == null ? '' : String(v))

/** Fields that fit the chosen contract on the chosen market. */
function defaults(f, id, o) {
  const d = o.durations.find((x) => x.unit === f.duration_unit) || o.durations[0], unit = d?.unit ?? 't'
  const [hi, lo] = o.barriers[unit] || []
  return { ...f, group: id, duration_unit: unit, duration: d ? Math.min(d.max, Math.max(d.min, id === f.group ? +f.duration || d.min : d.unit === 't' ? 5 : +f.duration || d.min)) : f.duration,
    barrier: signed(hi), barrier2: signed(lo) || (hi && /^\+/.test(hi) ? hi.replace('+', '-') : ''), strike: signed(hi),
    multiplier: o.multipliers?.[0] ?? '', growth: o.growth?.includes(0.03) ? 0.03 : o.growth?.[0] ?? '', per_point: o.per_point ? Math.min(...o.per_point) : '' }
}

function Positions({ rows, live, cur, reload }) {
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(null)
  const close = async (cid) => { setBusy(cid); setErr(null); try { await api(`/trades/${cid}/sell`, { method: 'POST' }) } catch (e) { setErr(e.message) } setBusy(null); reload() }
  return (
    <Card title={`Open trades (${rows.length})`}>
      {err && <div className="alert err">{err}</div>}
      {!rows.length ? <div className="empty">Trades you place appear here with their live profit.</div> : rows.map((t) => {
        const u = live[t.contract_id] || {}
        return <div key={t.contract_id} className="pos"><div><b>{nameOf(t.contract_type)}</b><span>{t.symbol} · stake {fmt.num(t.stake)}{u.ticks != null && ` · ${u.ticks} ticks`}</span></div>
          <div className="num"><b className={pnlCls(u.profit)}>{u.profit == null ? '…' : fmt.money(u.profit, cur)}</b><span>{u.current_spot != null ? `now ${u.current_spot}` : 'waiting for the first tick'}</span></div>
          <button className="btn" disabled={!u.can_sell || busy === t.contract_id} title={u.can_sell ? '' : 'Deriv does not allow closing this trade right now'} onClick={() => close(t.contract_id)}>{u.can_sell && u.bid != null ? `Close for ${fmt.num(u.bid)}` : 'Close'}</button></div>
      })}
    </Card>
  )
}

export default function Trade() {
  const { status, ticks, subscribe } = useLive()
  const [symbols] = useApi('/markets/symbols')
  const [f, setF] = useState(START)
  const [cat, setCat] = useState(null)
  const [quotes, setQuotes] = useState([])
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(null)
  const [live, setLive] = useState({})
  const [trades, reloadTrades] = useApi('/trades?limit=40&bot_id=manual', [], 15000)
  const [open, reloadOpen] = useApi('/trades?status=open&limit=100', [], 5000)
  const reload = useCallback(() => { reloadTrades(); reloadOpen() }, [reloadTrades, reloadOpen])
  const cur = status?.currency || 'USD', h = status?.health || {}, real = h.authorized && !h.is_virtual
  const set = (k) => (e) => setF((p) => ({ ...p, [k]: e.target.value }))
  const seq = useRef(0)

  useEffect(() => subscribe((m) => {
    if (m.type === 'contract_update') setLive((p) => ({ ...p, [m.data.contract_id]: m.data }))
    if (m.type === 'trade_opened' || m.type === 'trade_closed') reload()
  }), [subscribe, reload])

  useEffect(() => {
    let on = true
    setCat(null); setQuotes([]); setMsg(null)
    if (!h.connected) return
    api(`/trade/contracts?symbol=${f.symbol}`).then((c) => { if (!on) return; setCat(c.groups); setF((p) => { const id = c.groups[p.group] ? p.group : Object.keys(c.groups)[0]; return id ? defaults(p, id, c.groups[id]) : p }) })
      .catch((e) => on && setMsg({ bad: true, text: e.message }))
    return () => { on = false }
  }, [f.symbol, h.connected])

  const g = cat?.[f.group], key = JSON.stringify(f)
  useEffect(() => {   // Deriv's own price, asked again every 3 seconds while the page is open
    if (!g) return
    const id = ++seq.current
    let timer
    const ask = async () => {
      if (!document.hidden) {
        const q = await api('/trade/quotes', { method: 'POST', body: { ...f, types: g.sides.map((s) => s.type) } }).catch((e) => g.sides.map((s) => ({ type: s.type, error: e.message })))
        if (id !== seq.current) return
        setQuotes(q)
        const choices = q.find((x) => x.choices)?.choices
        if (choices && g.needs.includes('strike') && !choices.includes(String(f.strike))) return setF((p) => ({ ...p, strike: choices[Math.floor(choices.length / 2)] }))
        const pp = q.find((x) => x.per_point)?.per_point
        if (pp && !pp.includes(+f.per_point)) return setF((p) => ({ ...p, per_point: Math.min(...pp) }))
      }
      timer = setTimeout(ask, 3000)
    }
    timer = setTimeout(ask, 350)
    return () => { clearTimeout(timer); seq.current++ }
  }, [key, g])   // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (id) => { setQuotes([]); setMsg(null); setF((p) => defaults(p, id, cat[id])) }
  const buy = async (s, q) => {
    if (real && !window.confirm(`REAL MONEY: buy ${g.name}, ${s.label}, on ${f.symbol} for ${fmt.money(q.ask, cur)} on account ${h.loginid}? You can lose the whole stake.`)) return
    setBusy(s.type); setMsg(null)
    try { const r = await api('/trade/buy', { method: 'POST', body: { ...f, type: s.type, expected_margin: q.margin } }); setMsg({ text: `Bought ${s.label} on ${f.symbol}. Contract ${r.contract_id}.` }); reload() } catch (e) { setMsg({ bad: true, text: e.message }) }
    setBusy(null)
  }

  const markets = useMemo(() => { const m = {}; for (const s of symbols || []) (m[s.submarket || s.market] ||= []).push(s); return m }, [symbols])
  const tick = ticks[f.symbol], q0 = quotes.find((q) => !q.error), least = !q0 && /at least ([\d.]+\d)/.exec(quotes.map((q) => q.error).join(' '))?.[1], dur = g?.durations.find((d) => d.unit === f.duration_unit)
  const levels = useMemo(() => {
    if (!q0?.spot) return []
    const at = (v, title) => ({ price: /^[+-]/.test(String(v)) ? q0.spot + +v : +v, color: '#f5a524', title })
    return [...(g?.needs.includes('barrier') && f.barrier ? [at(f.barrier, 'barrier')] : []), ...(g?.needs.includes('barrier2') && f.barrier2 ? [at(f.barrier2, 'barrier')] : []), ...(g?.needs.includes('strike') && f.strike ? [at(f.strike, 'strike')] : [])]
  }, [q0?.spot, f.barrier, f.barrier2, f.strike, g])
  const closed = (trades || []).filter((t) => t.status !== 'open' && (!t.loginid || t.loginid === h.loginid)).slice(0, 12)

  return (
    <>
      <div className="row between"><h1>Trade</h1><SourceNote /></div>
      <div className="grid trade-grid">
        <div className="col">
          <Card title="Market" right={<span className="tickprice">{q0?.spot ?? tick?.close ?? '…'}</span>}>
            <select className="wide" aria-label="Market" value={f.symbol} onChange={set('symbol')}>{!symbols && <option>{f.symbol}</option>}{Object.entries(markets).map(([k, l]) => <optgroup key={k} label={k}>{l.map((s) => <option key={s.symbol} value={s.symbol} disabled={!s.open}>{s.name}{s.open ? '' : ' (closed now)'}</option>)}</optgroup>)}</select>
            <div style={{ marginTop: 10 }}><LiveChart symbol={f.symbol} gran={60} tick={tick} height={300} levels={levels} /></div>
          </Card>
          <RiseFallBot symbol={f.symbol} onMarket={(symbol) => setF((p) => ({ ...p, symbol }))} cur={cur} />
          <Positions rows={(open || []).filter((t) => !t.loginid || t.loginid === h.loginid)} live={live} cur={cur} reload={reload} />
          <Card title="Your recent manual trades">
            {!closed.length ? <div className="empty">Nothing yet.</div> : <div className="scroll"><table><thead><tr><th>Trade</th><th>Market</th><th className="num">Stake</th><th className="num">Profit</th><th className="num">Margin</th></tr></thead>
              <tbody>{closed.map((t) => <tr key={t.contract_id}><td>{nameOf(t.contract_type)}</td><td>{t.symbol}</td><td className="num">{fmt.num(t.stake)}</td><td className={`num ${pnlCls(t.profit)}`}>{fmt.num(t.profit)}</td><td className={`num ${pnlCls(t.profit)}`}>{t.profit > 0 ? '+' : ''}{Math.round((t.profit / t.stake) * 100)}%</td></tr>)}</tbody></table></div>}
          </Card>
        </div>
        <Card title="New trade" right={<span className={`badge ${real ? 'down' : 'up'}`}>{h.authorized ? (status?.practice ? 'PRACTICE' : `${real ? 'REAL MONEY' : 'DEMO'} ${h.loginid}`) : 'connecting…'}</span>} className="ticket">
          {!cat ? <div className="empty">{msg?.text || 'Asking Deriv what this market offers…'}</div> : <>
            {FAMILIES.map(([name, ids]) => ids.some((id) => cat[id]) && <div key={name} className="fam"><span>{name}</span><div>{ids.filter((id) => cat[id]).map((id) => <button key={id} aria-pressed={id === f.group} onClick={() => choose(id)}>{cat[id].name}</button>)}</div></div>)}
            {g && <>
              <p className="about">{g.about}</p>
              {g.needs.includes('digit') && <div className="digits" role="group" aria-label="Your digit">{[...Array(10).keys()].map((d) => <button key={d} aria-pressed={+f.digit === d} onClick={() => setF({ ...f, digit: d })}>{d}</button>)}</div>}
              {g.needs.includes('tick') && <div className="digits five" role="group" aria-label="Which tick">{[1, 2, 3, 4, 5].map((d) => <button key={d} aria-pressed={+f.tick === d} onClick={() => setF({ ...f, tick: d })}>{d}</button>)}</div>}
              <div className="form">
                <label className="f">Stake ({cur})<input type="number" min="0.35" step="0.5" value={f.stake} onChange={set('stake')} /></label>
                {!g.open && <label className="f">Duration{dur ? ` (${dur.min} to ${dur.max})` : ''}<span className="join"><input type="number" min={dur?.min} max={dur?.max} value={f.duration} onChange={set('duration')} />
                  <select aria-label="Duration unit" value={f.duration_unit} onChange={(e) => setF(defaults({ ...f, duration_unit: e.target.value, duration: 5 }, f.group, g))}>{g.durations.map((d) => <option key={d.unit} value={d.unit}>{UNIT[d.unit]}</option>)}</select></span></label>}
                {g.needs.includes('barrier') && <label className="f">{g.needs.includes('barrier2') ? 'Upper barrier' : 'Barrier'}<input value={f.barrier} onChange={set('barrier')} /></label>}
                {g.needs.includes('barrier2') && <label className="f">Lower barrier<input value={f.barrier2} onChange={set('barrier2')} /></label>}
                {g.needs.includes('strike') && <label className="f">Strike (from the price now)<select value={f.strike} onChange={set('strike')}>{(q0?.choices || [f.strike]).map((x) => <option key={x}>{x}</option>)}</select></label>}
                {g.needs.includes('growth') && <label className="f">Growth per tick<select value={f.growth} onChange={set('growth')}>{g.growth.map((x) => <option key={x} value={x}>{Math.round(x * 100)}%</option>)}</select></label>}
                {g.needs.includes('multiplier') && <label className="f">Multiplier<select value={f.multiplier} onChange={set('multiplier')}>{g.multipliers.map((x) => <option key={x} value={x}>×{x}</option>)}</select></label>}
                {g.needs.includes('per_point') && <label className="f">Payout per point<select value={f.per_point} onChange={set('per_point')}>{(quotes.find((q) => q.per_point)?.per_point || g.per_point || [f.per_point]).map((x) => <option key={x}>{x}</option>)}</select></label>}
                {g.needs.includes('take_profit') && <label className="f">Take profit ({cur}, optional)<input type="number" min="0" placeholder="none" value={f.take_profit} onChange={set('take_profit')} /></label>}
                {g.needs.includes('stop_loss') && <label className="f">Stop loss ({cur}, optional)<input type="number" min="0" placeholder="none" value={f.stop_loss} onChange={set('stop_loss')} /></label>}
              </div>
              <div className="chip-row">{[1, 2, 5, 10, 25].map((x) => <button key={x} onClick={() => setF({ ...f, stake: String(x) })}>{x}</button>)}</div>
              {(g.needs.includes('barrier') || g.needs.includes('strike')) && <div className="mini">+ or − means points above or below the start price.</div>}
              <div className="sides">{g.sides.map((s) => {
                const q = quotes.find((x) => x.type === s.type)
                return <button key={s.type} className={`buy ${s.up ? 'go-up' : 'go-down'}`} disabled={!q || !!q.error || !!busy || !h.authorized} onClick={() => buy(s, q)}>
                  <b>{busy === s.type ? 'Buying…' : s.label}</b>
                  {!q ? <span>getting Deriv&apos;s price…</span> : q.error ? <span>{q.error}</span> : q.margin != null ? <><strong>+{fmt.pct(q.margin, 0)}</strong><span>win {fmt.money(q.payout - q.ask, cur)} · lose {fmt.money(q.ask, cur)}</span><em>needs {fmt.pct(q.breakeven)} wins to break even</em></>
                    : <><strong>{q.units != null ? `${q.units} per point` : g.open ? 'Open trade' : ''}</strong><span>{q.commission != null ? `commission ${fmt.num(q.commission)}` : q.band ? `band ±${q.band} per tick` : q.barrier ? `barrier ${q.barrier}` : ''}</span><em>most you can lose: {fmt.money(q.ask, cur)}</em></>}</button>
              })}</div>
              {least && <button className="btn wide" onClick={() => setF({ ...f, stake: least })}>Set stake to Deriv&apos;s minimum for this: {least}</button>}
              {q0?.text && <p className="mini">Deriv&apos;s terms: {q0.text}</p>}
            </>}
            {msg && <div className={`alert ${msg.bad ? 'err' : 'info'}`} role="status">{msg.text}</div>}
            <div className="mini">Payouts are Deriv&apos;s live quotes, refreshed every 3 seconds.</div></>}
        </Card>
      </div>
    </>
  )
}
