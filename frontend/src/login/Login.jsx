import { useCallback, useEffect, useState } from 'react'
import { api, session } from '../api'
import { readOAuthRedirect } from '../credentials'
import { finishLogin, readCallback } from '../oauth'
import LiveChart, { Ticker, useLivePrices } from './LiveChart'
import { CookieNotice, flag, goToDeriv, Logo, PolicyLinks, RETURNING, SIGNED_OUT } from './shared'

const FEATURES = [['95', 'Bigger payouts', 'Modes that pay 95%, 143%, 221% or 372% of your stake when a trade wins.'], ['◎', 'Digit Analyser', 'Reads the last 1,000 digits and trades the best bet for your strategy.'],
  ['⇅', 'Rounds with limits', 'Take profit and stop loss sized to your account, on every round.'], ['%', 'Margin on every trade', 'See what each trade paid or cost, next to its stake.']]

export default function Login({ site, onDone }) {
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(null)   // what the user is waiting for
  const isStatic = !!site?.static, prices = useLivePrices()
  const ready = site ? (site.oauth_ready ?? true) : false   // the Python server build always has its own app id
  const done = useCallback((r, viaOAuth) => { session.set(r.token); flag.set(RETURNING, viaOAuth); flag.set(SIGNED_OUT, false); onDone() }, [onDone])
  const failed = useCallback((e) => { flag.set(RETURNING, false); setErr(e.message); setBusy(null) }, [])
  const start = useCallback((signup = false) => { setErr(null); setBusy('Taking you to Deriv…'); goToDeriv(site, signup).catch(failed) }, [site, failed])

  useEffect(() => {   // Back from Deriv's page shows this page as it was left: make the buttons work again
    const f = (e) => { if (e.persisted) { flag.set(RETURNING, false); setBusy(null) } }
    window.addEventListener('pageshow', f)
    return () => window.removeEventListener('pageshow', f)
  }, [])

  useEffect(() => {
    if (!site) return
    const cb = isStatic ? readCallback() : null
    if (cb) {   // back from Deriv's login page
      history.replaceState(null, '', location.pathname)   // the one-time code must not linger in the address bar
      setBusy('Finishing your login…'); setErr(null)
      finishLogin(cb)
        .then((t) => api('/auth/deriv', { method: 'POST', body: { access_token: t.accessToken, expires_at: t.expiresAt, app_id: t.clientId } }))
        .then((r) => done(r, true)).catch(failed)
      return
    }
    const legacy = isStatic ? [] : readOAuthRedirect()
    if (legacy.length) {
      history.replaceState(null, '', location.pathname); setBusy('Finishing your login…')
      api('/auth/deriv', { method: 'POST', body: { accounts: legacy } }).then((r) => done(r, true)).catch(failed)
    } else if (ready && flag.get(RETURNING) && !flag.get(SIGNED_OUT)) start()
  }, [site])   // eslint-disable-line react-hooks/exhaustive-deps

  const practice = () => api('/auth/practice', { method: 'POST' }).then((r) => done(r, false)).catch(failed)
  return (
    <div className="landing">
      <div className="glow g1" aria-hidden="true" /><div className="glow g2" aria-hidden="true" /><div className="glow g3" aria-hidden="true" /><div className="floor" aria-hidden="true" />
      <header><Logo size={38} /><b>{site?.brand || 'Otis Trade'}</b><span className="grow" />
        {ready && !busy && <button className="btn head-login" onClick={() => start()}>Log in</button>}</header>
      <Ticker all={prices} />
      <main>
        <section className="pitch">
          <h1>Your bots.<br />Your rules.<br /><em>Live on Deriv.</em></h1>
          <p>Scan the markets, read the digits and test every strategy on live prices, before you risk anything.</p>
          {busy || !site ? <div className="going" role="status"><Logo size={54} busy /><span>{busy || 'Loading…'}</span></div> : <>
            {ready ? <button className="cta" onClick={() => start()}>Log in with Deriv<span aria-hidden="true">→</span></button> : <div className="alert info">Deriv login is being set up and will be available shortly.</div>}
            <div className="alt">
              {isStatic && <button className="btn" onClick={practice}>Try it with practice money</button>}
              {isStatic && ready ? <button className="btn" onClick={() => start(true)}>Create a Deriv account</button> : <a className="btn" href={site.signup_url} target="_blank" rel="noreferrer">Create a Deriv account</a>}
            </div>
            <div className="mini">You enter your password on Deriv&apos;s own website. We never see it. You start on your demo account if you have one.</div></>}
          {err && <div className="alert err" role="alert">{err}</div>}
        </section>
        <section className="show"><LiveChart all={prices} /></section>
      </main>
      <section className="features" aria-label="What you get">{FEATURES.map(([i, t, d]) => <div key={t}><i aria-hidden="true">{i}</i><b>{t}</b><span>{d}</span></div>)}</section>
      <footer><div className="mini">Trading involves risk, and automated strategies can lose money. In our tests no bot made a lasting profit, so start on a demo account. {site?.brand || 'Otis Trade'} is an independent application and is not operated by Deriv.</div><PolicyLinks /></footer>
      <CookieNotice />
    </div>
  )
}
