import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react'
import { api, connectEvents, session, fmt, STATIC } from './api'
import Dashboard from './dashboard/Dashboard'
import Autopilot from './autopilot/Autopilot'
import Digits from './digits/Digits'
import Trade from './trade/Trade'
import Bots from './bots/Bots'
import Charts from './charts/Charts'
import Analytics from './analytics/Analytics'
import Backtest from './analytics/Backtest'
import History from './history/History'
import Signals from './history/Signals'
import Logs from './history/Logs'
import Settings from './settings/Settings'
import Admin from './settings/Admin'
import { readOAuthRedirect } from './credentials'
import { readCallback } from './oauth'
import Login from './login/Login'
import { CookieNotice, flag, goToDeriv, Logo, PolicyLinks, SIGNED_OUT } from './login/shared'

const Live = createContext(null)
export const useLive = () => useContext(Live)

const PAGES = [
  ['dashboard', 'Dashboard', Dashboard], ...(STATIC ? [['trade', 'Trade', Trade], ['autopilot', 'Autopilot', Autopilot], ['digits', 'Digit Analyser', Digits]] : []), ['bots', 'Bot Center', Bots], ['signals', 'Signals', Signals],
  ['charts', 'Charts & Analysis', Charts], ['backtest', 'Backtesting', Backtest], ['analytics', 'Analytics', Analytics],
  ['history', 'Trade History', History], ['logs', 'Activity Log', Logs], ['settings', 'Settings', Settings],
  ['admin', 'Admin', Admin, true],
]

function useSite() {
  const [site, setSite] = useState(null)
  const load = useCallback(() => api('/site').then((s) => { setSite(s); document.title = s.brand }).catch(() => {}), [])
  useEffect(() => { load() }, [load])
  return [site, load]
}

function AccountSwitcher({ status, refresh }) {
  const u = status?.user
  const [busy, setBusy] = useState(false)
  if (!u) return null
  return (
    <select disabled={busy} value={u.active_loginid} onChange={async (e) => {
      setBusy(true)
      try { await api('/account/switch', { method: 'POST', body: { loginid: e.target.value } }) } catch (x) { alert(x.message) }
      setBusy(false); refresh()
    }}>
      {u.accounts.map((a) => <option key={a.loginid} value={a.loginid}>{a.is_virtual ? 'DEMO' : 'REAL'} · {a.loginid} · {a.currency}</option>)}
    </select>
  )
}

export default function App() {
  const [site] = useSite()
  const [authed, setAuthed] = useState(() => !!session.get() && !readOAuthRedirect().length && !readCallback())
  const [page, setPage] = useState(() => location.hash.slice(1) || 'dashboard')
  const [status, setStatus] = useState(null)
  const [wsUp, setWsUp] = useState(false)
  const [ticks, setTicks] = useState({})
  const [pending, setPending] = useState(0)
  const listeners = useRef(new Set())

  const [engineErr, setEngineErr] = useState(null)
  const refreshStatus = useCallback(() => api('/status').then((s) => { setStatus(s); setEngineErr(null) })
    .catch((e) => { if (e.status === 409) { setStatus(null); setEngineErr(e.message) } }), [])
  const onLogin = useCallback(() => setAuthed(true), [])
  useEffect(() => { const f = () => setAuthed(false); window.addEventListener('dat-logout', f); return () => window.removeEventListener('dat-logout', f) }, [])
  useEffect(() => { if (authed) location.hash = page }, [page, authed])

  useEffect(() => {
    if (!authed) return
    refreshStatus()
    const loadPending = () => api('/signals?status=pending&limit=200').then((s) => setPending(s.length)).catch(() => {})
    loadPending()
    const t = setInterval(() => { refreshStatus(); loadPending() }, 10000)
    const stop = connectEvents((m) => {
      if (m.type === 'tick') setTicks((p) => ({ ...p, [m.data.symbol]: m.data }))
      if (['connection', 'balance', 'mode', 'emergency_stop', 'reconciled'].includes(m.type)) refreshStatus()
      if (['signal', 'signal_update', 'approval_needed'].includes(m.type)) loadPending()
      listeners.current.forEach((fn) => fn(m))
    }, setWsUp)
    return () => { clearInterval(t); stop() }
  }, [authed, refreshStatus])

  if (!authed) return <Login site={site} onDone={onLogin} />

  const subscribe = (fn) => { listeners.current.add(fn); return () => listeners.current.delete(fn) }
  const isAdmin = status?.user?.is_admin
  const pages = PAGES.filter((p) => !p[3] || isAdmin)
  const Page = (pages.find((p) => p[0] === page) || pages[0])[2]
  const h = status?.health
  const estop = status?.emergency_stop
  const minsLeft = status?.session_expires_at ? Math.max(0, Math.ceil((status.session_expires_at - Date.now() / 1000) / 60)) : null
  const signOut = async (everywhere = false) => {
    try { await api(`/auth/logout${everywhere ? '?everywhere=true' : ''}`, { method: 'POST' }) } catch { /* ignore */ }
    flag.set(SIGNED_OUT, true)
    session.clear(); setAuthed(false)
  }

  return (
    <Live.Provider value={{ status, refreshStatus, ticks, subscribe, setPage, site, signOut }}>
      <div className="shell">
        <nav className="side">
          <div className="brand"><Logo size={30} /><span>{site?.brand}<small>{site?.tagline}</small></span></div>
          {pages.map(([id, label]) => (
            <button key={id} className={`nav ${page === id ? 'active' : ''}`} onClick={() => setPage(id)}>
              {label}{id === 'signals' && pending > 0 && <span className="count">{pending}</span>}
            </button>
          ))}
          <div className="spacer" />
          <div className="mini" style={{ padding: '0 10px 6px' }}>{status?.user?.fullname || status?.user?.email}</div>
          <button className="nav" onClick={() => signOut(false)}>Sign out</button>
          <div style={{ padding: '6px 10px' }}><PolicyLinks /></div>
        </nav>
        <div className="main">
          <div className="topbar">
            <span className="mono"><span className={`dot ${h?.connected ? 'on' : 'off'}`} /></span>
            <AccountSwitcher status={status} refresh={refreshStatus} />
            <span className="mono">{fmt.money(status?.balance, status?.currency)}</span>
            <span className="badge active">MODE: {status?.mode?.toUpperCase() || '—'}</span>
            {!wsUp && <span className="badge pending">live feed reconnecting</span>}
            {status?.practice && <span className="badge up">PRACTICE MONEY</span>}
            {status?.practice && site?.oauth_ready && <button className="btn sm primary" onClick={() => {
              if ((status.autopilot || status.digit_bot) && !window.confirm('Logging in stops the bot that is running. Continue?')) return
              goToDeriv(site).catch((e) => alert(e.message))
            }}>Log in with Deriv</button>}
            {status?.autopilot && <span className="badge running">AUTOPILOT ON</span>}
            {status?.digit_bot && <span className="badge running">DIGIT BOT ON</span>}
            {status?.suspension && <span className="badge down">SUSPENDED: {status.suspension.reason}</span>}
            {status?.unresolved_orders > 0 && <span className="badge pending">{status.unresolved_orders} order(s) reconciling</span>}
            {h?.authorized && !h?.is_virtual && <span className="badge down">REAL MONEY</span>}
            {minsLeft !== null && minsLeft <= 15 && <span className="badge pending" title="Deriv logins expire. Bots pause until you are signed in again.">Deriv login ends in {minsLeft} min</span>}
            <span className="grow" />
            <button className={`estop ${estop ? 'active' : ''}`} onClick={async () => {
              if (estop) { if (confirm('Clear emergency stop? Bots stay stopped until you start them.')) await api('/emergency-stop', { method: 'DELETE' }) }
              else await api('/emergency-stop', { method: 'POST' })
              refreshStatus()
            }}>{estop ? 'E-STOP ACTIVE — CLEAR' : 'EMERGENCY STOP'}</button>
          </div>
          <div className="page">{engineErr ? <div className="alert err">{engineErr}</div> : <Page />}</div>
        </div>
      </div>
      <CookieNotice />
    </Live.Provider>
  )
}
