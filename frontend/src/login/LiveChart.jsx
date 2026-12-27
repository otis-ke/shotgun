import { useEffect, useState } from 'react'
import { PUBLIC_WS_URL } from '../engine/deriv.js'

const SHOWN = 48, W = 560, H = 230, STEP = W / (SHOWN - 2)

/** The login page's picture: real prices from Deriv's public feed, drawn as they arrive. */
export default function LiveChart() {
  const [t, setT] = useState({ n: 0, dec: 2, prices: [] })
  useEffect(() => {
    let ws, timer, on = true, wait = 2000
    const open = () => {
      ws = new WebSocket(PUBLIC_WS_URL)
      ws.onopen = () => { wait = 2000; ws.send(JSON.stringify({ ticks_history: '1HZ10V', style: 'ticks', count: SHOWN, end: 'latest', subscribe: 1 })) }
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.history) setT({ n: 0, dec: m.pip_size ?? 2, prices: m.history.prices.map(Number) })
        else if (m.tick) setT((p) => ({ ...p, n: p.n + 1, prices: [...p.prices, +m.tick.quote].slice(-SHOWN) }))
      }
      ws.onclose = () => { if (on) { timer = setTimeout(open, wait); wait = Math.min(wait * 2, 30000) } }
    }
    open()
    return () => { on = false; clearTimeout(timer); ws.close() }
  }, [])
  const p = t.prices
  if (p.length < 2) return <div className="hero-chart waiting"><i /><i /><i /><i /><i /></div>
  const lo = Math.min(...p), hi = Math.max(...p), y = (v) => 24 + (1 - (v - lo) / (hi - lo || 1)) * (H - 48), x0 = W - 20 - (p.length - 1) * STEP
  const line = p.map((v, i) => `${(x0 + i * STEP).toFixed(1)},${y(v).toFixed(1)}`).join(' '), last = p.at(-1), up = last >= p.at(-2), text = last.toFixed(t.dec)
  return (
    <div className="hero-chart">
      <div className="row between"><span className="live-tag"><i />LIVE · Volatility 10 (1s) Index</span><b className={`mono ${up ? 'up' : 'down'}`}>{text}</b></div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="hero-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#4c9cff" stopOpacity=".35" /><stop offset="1" stopColor="#4c9cff" stopOpacity="0" /></linearGradient>
          <linearGradient id="hero-line" x1="0" x2="1"><stop offset="0" stopColor="#7b61ff" /><stop offset="1" stopColor="#22c38e" /></linearGradient></defs>
        {[0.25, 0.5, 0.75].map((k) => <line key={k} x1="0" x2={W} y1={H * k} y2={H * k} />)}
        <g key={t.n} className="slide" style={{ '--step': `${STEP}px` }}><polygon points={`${x0},${H} ${line} ${W - 20},${H}`} /><polyline points={line} />
          <circle className="pulse" cx={W - 20} cy={y(last)} r="5" /><circle className="tip" cx={W - 20} cy={y(last)} r="4" /></g>
      </svg>
      <div className="hero-digits"><span>Last digits</span>{p.slice(-10).map((v, i, a) => { const d = +v.toFixed(t.dec).at(-1); return <b key={t.n + i} className={`${d % 2 ? 'odd' : 'even'} ${i === a.length - 1 ? 'new' : ''}`}>{d}</b> })}</div>
    </div>
  )
}
