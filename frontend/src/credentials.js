/** Deriv redirects back with ?acct1=..&token1=..&cur1=..&acct2=.. after its own login page. */
export function readOAuthRedirect(search = globalThis.location?.search || '') {
  const q = new URLSearchParams(search)
  const accounts = []
  for (let i = 1; q.get(`token${i}`); i++) {
    accounts.push({ loginid: q.get(`acct${i}`), token: q.get(`token${i}`), currency: q.get(`cur${i}`) })
  }
  return accounts
}
