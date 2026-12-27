import { useEffect, useRef, useState, useCallback } from 'react'
import { createChart, CandlestickSeries, LineSeries, HistogramSeries, LineStyle } from 'lightweight-charts'
import { api, fmt } from './api'

export function Kpi({ label, value, cls = '' }) {
  return <div className="kpi"><div className="l">{label}</div><div className={`v ${cls}`}>{value}</div></div>
}

export const pnlCls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '')

export function Badge({ v, cls }) { return <span className={`badge ${cls ?? v}`}>{v}</span> }

export function Card({ title, right, children, className = '' }) {
  return (
    <div className={`card ${className}`}>
      {(title || right) && <div className="row between" style={{ marginBottom: 10 }}>{title && <h2 style={{ margin: 0 }}>{title}</h2>}{right}</div>}
      {children}
    </div>
  )
}

/** Session profit after each trade. */
export function Curve({ points, cur }) {
  if (!points || points.length < 2) return <div className="empty">The profit line appears after the first trade.</div>
  const lo = Math.min(0, ...points), hi = Math.max(0, ...points), h = hi - lo || 1, y = (v) => 4 + (1 - (v - lo) / h) * 112, x = (i) => (i / (points.length - 1)) * 600
  const line = points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' '), up = points.at(-1) >= 0
  return <svg className={`curve ${up ? 'up' : 'down'}`} viewBox="0 0 600 120" preserveAspectRatio="none" role="img" aria-label={`Session profit ${fmt.money(points.at(-1), cur)}`}>
    <line x1="0" x2="600" y1={y(0)} y2={y(0)} /><polygon points={`0,${y(0)} ${line} 600,${y(0)}`} /><polyline points={line} /></svg>
}

export function useApi(path, deps = [], interval = 0) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(async () => {
    if (!path) return
    try { setData(await api(path)); setError(null) } catch (e) { setError(e.message) }
  }, [path])
  useEffect(() => {
    load()
    if (!interval) return
    const t = setInterval(load, interval)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, ...deps])
  return [data, load, error, setData]
}

export function Action({ onClick, children, className = 'btn', confirm, disabled, onDone }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  return (
    <span className="row" style={{ gap: 6 }}>
      <button className={className} disabled={busy || disabled} onClick={async () => {
        if (confirm && !window.confirm(confirm)) return
        setBusy(true); setErr(null)
        try { const r = await onClick(); onDone?.(r) } catch (e) { setErr(e.message) } finally { setBusy(false) }
      }}>{busy ? '…' : children}</button>
      {err && <span className="down mini">{err}</span>}
    </span>
  )
}

const chartOpts = (h) => ({
  height: h,
  layout: { background: { color: 'transparent' }, textColor: '#7d8a9c', fontFamily: 'IBM Plex Mono' },
  grid: { vertLines: { color: '#1a212b' }, horzLines: { color: '#1a212b' } },
  rightPriceScale: { borderColor: '#222b37' },
  timeScale: { borderColor: '#222b37', timeVisible: true, secondsVisible: false },
  crosshair: { mode: 0 },
})

/** Candlestick chart with optional overlays and horizontal levels. Live bars via `liveBar`. */
export function CandleChart({ candles, overlays = [], levels = [], liveBar, height = 420, markers = [] }) {
  const el = useRef(null)
  const chart = useRef(null)
  const series = useRef(null)
  const over = useRef([])
  const lines = useRef([])

  useEffect(() => {
    const c = createChart(el.current, { ...chartOpts(height), autoSize: true })
    series.current = c.addSeries(CandlestickSeries, {
      upColor: '#22c38e', downColor: '#f0506e', borderVisible: false, wickUpColor: '#22c38e', wickDownColor: '#f0506e',
    })
    chart.current = c
    return () => { c.remove(); chart.current = null }
  }, [height])

  useEffect(() => {
    if (!series.current || !candles) return
    series.current.setData(candles)
    over.current.forEach((s) => chart.current.removeSeries(s))
    over.current = overlays.map((o) => {
      const s = chart.current.addSeries(LineSeries, { color: o.color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
      s.setData(o.data)
      return s
    })
    chart.current.timeScale().fitContent()
  }, [candles, overlays])

  useEffect(() => {
    if (!series.current) return
    lines.current.forEach((l) => series.current.removePriceLine(l))
    lines.current = levels.map((lv) => series.current.createPriceLine({
      price: lv.price, color: lv.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: lv.title,
    }))
  }, [levels, candles])

  useEffect(() => {
    if (liveBar && series.current && candles?.length) {
      try { series.current.update(liveBar) } catch { /* older bar */ }
    }
  }, [liveBar, candles])

  return <div ref={el} className="chart" style={{ height }} />
}

export function LineChart({ data, height = 240, color = '#4c9cff', histogram = false }) {
  const el = useRef(null)
  useEffect(() => {
    const c = createChart(el.current, { ...chartOpts(height), autoSize: true })
    const s = histogram
      ? c.addSeries(HistogramSeries, { color })
      : c.addSeries(LineSeries, { color, lineWidth: 2 })
    s.setData(histogram ? (data || []).map((d) => ({ ...d, color: d.value >= 0 ? '#22c38e' : '#f0506e' })) : (data || []))
    c.timeScale().fitContent()
    return () => c.remove()
  }, [data, height, color, histogram])
  return <div ref={el} className="chart sm" style={{ height }} />
}

export function ema(values, n) {
  const k = 2 / (n + 1); let prev = null
  return values.map((v, i) => {
    if (i < n - 1) return null
    if (prev === null) prev = values.slice(0, n).reduce((a, b) => a + b, 0) / n
    else prev = v * k + prev * (1 - k)
    return prev
  })
}

export function bollinger(values, n = 20, k = 2) {
  return values.map((_, i) => {
    if (i < n - 1) return null
    const w = values.slice(i - n + 1, i + 1)
    const m = w.reduce((a, b) => a + b, 0) / n
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n)
    return { up: m + k * sd, mid: m, lo: m - k * sd }
  })
}

/** Proof of where prices come from: Deriv's own server and the time it stamped on the newest price. */
export function SourceNote() {
  const [s, setS] = useState(null)
  useEffect(() => { const f = () => api('/source').then(setS).catch(() => {}); f(); const t = setInterval(f, 1500); return () => clearInterval(t) }, [])
  const age = s?.at ? Math.max(0, Math.round(Date.now() / 1000 - s.at)) : null, ok = s?.connected && age != null && age < 15
  return <span className={`source ${ok ? 'ok' : ''}`} title={s ? `${s.prices.toLocaleString()} price messages received from ${s.host} since you opened the app` : ''}><i />{!s?.connected ? 'Reconnecting to Deriv…' : `Live from Deriv${age == null ? '' : ` · price ${age < 2 ? 'now' : `${age}s ago`}`}`}</span>
}

/** What a win brings in against what a loss costs: the number that decides whether a win rate is good enough. */
export function Margins({ s, cur }) {
  if (!s?.trades) return null
  const losses = s.trades - s.wins, win = s.wins ? s.won / s.wins : 0, loss = losses ? s.lost / losses : 0, ready = win > 0 && loss > 0
  return (
    <div className="margins"><div><span>Average win</span><b className="up">{win ? `+${fmt.money(win, cur)}` : '—'}</b></div><div><span>Average loss</span><b className="down">{loss ? `−${fmt.money(loss, cur)}` : '—'}</b></div>
      <div><span>Wins to cover one loss</span><b>{ready ? (loss / win).toFixed(1) : '—'}</b></div></div>
  )
}

/** Recent trades with the profit margin of each one. */
export function Trail({ rows }) {
  if (!rows.length) return null
  return (
    <div className="trail"><table><thead><tr><th>Trade</th><th className="num">Stake</th><th className="num">Profit</th><th className="num">Margin</th></tr></thead>
      <tbody>{rows.map((t) => <tr key={t.key}><td>{t.text}{t.step > 0 && <small className="step">raise {t.step}</small>}</td><td className="num">{t.stake.toFixed(2)}</td><td className={`num ${pnlCls(t.profit)}`}>{t.profit > 0 ? '+' : ''}{t.profit.toFixed(2)}</td><td className={`num ${pnlCls(t.profit)}`}>{t.profit > 0 ? '+' : ''}{Math.round((t.profit / t.stake) * 100)}%</td></tr>)}</tbody></table></div>
  )
}

export function Stat({ label, value, cls }) { return <div><b className={cls}>{value}</b><span>{label}</span></div> }

export const statusFor = (h) => h?.connected ? (h.authorized ? (h.is_virtual ? 'DEMO' : 'REAL') : 'MARKET DATA') : 'OFFLINE'
export { fmt }
