import { useEffect, useState } from 'react'
import { PUBLIC_WS_URL } from '../engine/deriv.js'

const SHOWN = 48, W = 560, H = 230, STEP = W / (SHOWN - 2)
export const MARKETS = { '1HZ25V': 'Volatility 25 (1s)', R_10: 'Volatility 10', R_25: 'Volatility 25', R_50: 'Volatility 50', R_75: 'Volatility 75', R_100: 'Volatility 100', JD25: 'Jump 25' }

/** Live prices of the markets above from Deriv's public feed: {symbol: {n, dec, prices}}. */
export function useLivePrices() {
  const [all, setAll] = useState({})
  useEffect(() => {
    let ws, timer, on = true, wait = 2000
    const open = () => {
      ws = new WebSocket(PUBLIC_WS_URL)
      ws.onopen = () => { wait = 2000; for (const s of Object.keys(MARKETS)) ws.send(JSON.stringify({ ticks_history: s, style: 'ticks', count: SHOWN, end: 'latest', subscribe: 1 })) }
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.history) setAll((a) => ({ ...a, [m.echo_req.ticks_history]: { n: 0, dec: m.pip_size ?? 2, prices: m.history.prices.map(Number) } }))
        else if (m.tick) setAll((a) => { const p = a[m.tick.symbol]; return p ? { ...a, [m.tick.symbol]: { ...p, n: p.n + 1, prices: [...p.prices, +m.tick.quote].slice(-SHOWN) } } : a })
      }
      ws.onclose = () => { if (on) { timer = setTimeout(open, wait); wait = Math.min(wait * 2, 30000) } }
    }
    open()
    return () => { on = false; clearTimeout(timer); ws.close() }
  }, [])
  return all
}

/** The moving strip of live prices. */
export function Ticker({ all }) {
  const items = Object.keys(MARKETS).filter((s) => all[s]?.prices.length > 1)
  if (items.length < 3) return <div className="ticker" aria-hidden="true" />
  const row = (hidden) => <div className="ticker-row" aria-hidden={hidden}>{items.map((s) => {
    const p = all[s].prices, up = p.at(-1) >= p[0], move = (p.at(-1) / p[0] - 1) * 100
    return <span key={s}><b>{MARKETS[s]}</b><i className="mono">{p.at(-1).toFixed(all[s].dec)}</i><em className={up ? 'up' : 'down'}>{up ? '▲' : '▼'} {Math.abs(move).toFixed(3)}%</em></span>
  })}</div>
  return <div className="ticker"><div className="ticker-move">{row(false)}{row(true)}</div></div>
}

/** The sign-in page's picture: real prices, drawn as they arrive. */
export default function LiveChart({ all }) {
  const [symbol, setSymbol] = useState('1HZ25V')
  const t = all[symbol], p = t?.prices || []
  if (p.length < 2) return <div className="hero-chart waiting"><i /><i /><i /><i /><i /></div>
  const lo = Math.min(...p), hi = Math.max(...p), y = (v) => 24 + (1 - (v - lo) / (hi - lo || 1)) * (H - 48), x0 = W - 20 - (p.length - 1) * STEP
  const line = p.map((v, i) => `${(x0 + i * STEP).toFixed(1)},${y(v).toFixed(1)}`).join(' '), last = p.at(-1), up = last >= p.at(-2), text = last.toFixed(t.dec)
  return (
    <div className="hero-chart">
      <div className="row between"><span className="live-tag"><i />LIVE · {MARKETS[symbol]} Index</span><b className={`mono ${up ? 'up' : 'down'}`}>{text}</b></div>
      <svg key={symbol} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="hero-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#4c9cff" stopOpacity=".42" /><stop offset="1" stopColor="#7b61ff" stopOpacity="0" /></linearGradient>
          <linearGradient id="hero-line" x1="0" x2="1"><stop offset="0" stopColor="#7b61ff" /><stop offset=".55" stopColor="#4c9cff" /><stop offset="1" stopColor="#22c38e" /></linearGradient></defs>
        {[0.25, 0.5, 0.75].map((k) => <line key={k} x1="0" x2={W} y1={H * k} y2={H * k} />)}
        <line className="now-line" x1="0" x2={W} y1={y(last)} y2={y(last)} />
        <g key={t.n} className="slide" style={{ '--step': `${STEP}px` }}><polygon points={`${x0},${H} ${line} ${W - 20},${H}`} /><polyline points={line} />
          <circle className="pulse" cx={W - 20} cy={y(last)} r="5" /><circle className="tip" cx={W - 20} cy={y(last)} r="4" /></g>
      </svg>
      <div className="hero-digits"><span>Last digits</span>{p.slice(-10).map((v, i, a) => { const d = +v.toFixed(t.dec).at(-1); return <b key={t.n + i} className={`${d % 2 ? 'odd' : 'even'} ${i === a.length - 1 ? 'new' : ''}`}>{d}</b> })}</div>
      <div className="hero-tabs" role="group" aria-label="Choose a market to watch">{['1HZ25V', 'R_10', 'R_50', 'R_75', 'JD25'].map((s) => <button key={s} aria-pressed={s === symbol} onClick={() => setSymbol(s)}>{MARKETS[s].replace('Volatility', 'Vol')}</button>)}</div>
    </div>
  )
}
