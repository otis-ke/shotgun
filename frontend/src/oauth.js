// "Log in with Deriv": OAuth 2.0 authorization-code flow with PKCE against auth.deriv.com.
// The site has no server, so the code is exchanged for an access token straight from the browser
// (Deriv's token endpoint answers form-encoded POSTs cross-origin). Nothing secret is stored here:
// PKCE replaces a client secret, and the verifier + CSRF state live only in sessionStorage for 10 minutes.

export const OAUTH = {
  authorizeUrl: 'https://auth.deriv.com/oauth2/auth',
  tokenUrl: 'https://auth.deriv.com/oauth2/token',
  scope: 'trade',
}
const PENDING = 'ot:oauth_pending'
const MAX_AGE_MS = 10 * 60 * 1000

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const randomString = () => b64url(crypto.getRandomValues(new Uint8Array(32)))
export async function codeChallenge(verifier) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
}

/** The address Deriv returns to: the site's root, exactly as registered with the app. */
export const redirectUri = (loc = globalThis.location, base = import.meta.env?.BASE_URL || '/') => `${loc.origin}${base}`

/** Builds the Deriv login URL and remembers the PKCE verifier and CSRF state for the return trip. */
export async function authorizeUrl({ clientId, redirect, signup = false, affiliate = null, storage = globalThis.sessionStorage, now = Date.now() }) {
  if (!clientId) throw new Error('this site has no Deriv app id yet')
  const state = randomString(), verifier = randomString()
  storage.setItem(PENDING, JSON.stringify({ state, verifier, redirect, clientId, at: now }))
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: OAUTH.scope,
    state, code_challenge: await codeChallenge(verifier), code_challenge_method: 'S256' })
  if (signup) { q.set('prompt', 'registration'); if (affiliate) { q.set('t', affiliate); q.set('utm_medium', 'affiliate') } }
  return `${OAUTH.authorizeUrl}?${q}`
}

/** What Deriv put in the address bar on return: {code, state} or {error}, or null if this isn't a return. */
export function readCallback(search = globalThis.location?.search || '') {
  const q = new URLSearchParams(search)
  if (q.get('error')) return { error: q.get('error_description') || q.get('error') }
  if (q.get('code') && q.get('state')) return { code: q.get('code'), state: q.get('state') }
  return null
}

/** Checks the returned state against the one we sent, then trades the code for an access token. */
export async function finishLogin(cb, { storage = globalThis.sessionStorage, now = Date.now(), tokenUrl = OAUTH.tokenUrl, fetchFn = globalThis.fetch } = {}) {
  let pending = null
  try { pending = JSON.parse(storage.getItem(PENDING) || 'null') } catch { /* corrupt */ }
  storage.removeItem(PENDING)   // single use, whatever happens next
  if (cb.error) throw new Error(`Deriv login was not completed: ${cb.error}`)
  if (!pending || pending.state !== cb.state) throw new Error('This login link is not from this browser. Please log in again.')
  if (now - pending.at > MAX_AGE_MS) throw new Error('The login took too long. Please log in again.')
  let r
  try {
    r = await fetchFn(tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: pending.clientId, code: cb.code,
        redirect_uri: pending.redirect, code_verifier: pending.verifier }) })
  } catch { throw new Error('Could not reach Deriv to finish logging in. Check your connection and try again.') }
  const body = await r.json().catch(() => ({}))
  if (!r.ok || !body.access_token) throw new Error(`Deriv refused the login: ${body.error_description || body.error || r.status}`)
  return { accessToken: body.access_token, expiresAt: now + 1000 * (+body.expires_in || 3600), clientId: pending.clientId }
}
