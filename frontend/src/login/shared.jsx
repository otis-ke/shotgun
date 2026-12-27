import { useState } from 'react'
import { authorizeUrl, redirectUri } from '../oauth'

// Returning visitors skip the login screen: Deriv's OAuth page sends anyone already signed in to
// Deriv straight back here with fresh tokens. An explicit sign-out turns this off until the next login.
export const flag = {
  get: (k) => { try { return localStorage.getItem(k) === '1' } catch { return false } },
  set: (k, on) => { try { on ? localStorage.setItem(k, '1') : localStorage.removeItem(k) } catch { /* ignore */ } },
}
export const RETURNING = 'ot:returning', SIGNED_OUT = 'ot:signed_out'
const BASE = import.meta.env.BASE_URL

/** Send the browser to Deriv's own login page. */
export async function goToDeriv(site, signup = false) {
  flag.set(SIGNED_OUT, false)
  location.assign(site.static ? await authorizeUrl({ clientId: site.oauth_app_id, redirect: redirectUri(), signup, affiliate: site.affiliate }) : signup ? site.signup_url : site.oauth_url)
}

export function Logo({ size = 40, busy = false }) {
  return (
    <svg className={`logo ${busy ? 'busy' : ''}`} width={size} height={size} viewBox="0 0 48 48" role="img" aria-label="Otis Trade logo">
      <circle className="logo-ring" cx="24" cy="24" r="21" pathLength="100" />
      <g className="logo-bar b1"><path d="M16 17v17" /><rect x="13" y="22" width="6" height="8" rx="1.5" /></g>
      <g className="logo-bar b2"><path d="M24 12v22" /><rect x="21" y="17" width="6" height="12" rx="1.5" /></g>
      <g className="logo-bar b3"><path d="M32 13v18" /><rect x="29" y="15" width="6" height="9" rx="1.5" /></g>
    </svg>
  )
}

export function PolicyLinks() {
  return <span className="mini"><a href={`${BASE}terms.html`}>Terms & Risk</a> · <a href={`${BASE}privacy.html`}>Privacy Policy</a> · <a href={`${BASE}cookies.html`}>Cookie Policy</a></span>
}

export function CookieNotice() {
  const [seen, setSeen] = useState(() => flag.get('ot:cookie_notice'))
  if (seen) return null
  return (
    <div className="cookie-notice" role="dialog" aria-label="Cookie notice">
      <span>We use only strictly necessary browser storage to keep you signed in and save your settings - no ads, no tracking. See our <a href={`${BASE}cookies.html`}>Cookie Policy</a>.</span>
      <button className="btn sm primary" onClick={() => { flag.set('ot:cookie_notice', true); setSeen(true) }}>OK</button>
    </div>
  )
}
