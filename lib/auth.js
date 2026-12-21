/**
 * Doubao Passport QR login (plugin-owned credential, no desktop client needed).
 *
 * Protocol mirrors the Doubao desktop/web passport flow:
 *   1. GET /  and /chat/login           -> collect ttwid / csrf cookies
 *   2. GET /passport/safe/csrf_token/   -> passport_csrf_token
 *   3. GET /passport/web/get_qrcode/    -> token + QR PNG
 *   4. poll /passport/web/check_qrconnect/ until status=confirmed
 *   5. follow redirect_url (optional)   -> response carries sessionid cookie
 *
 * The resulting cookie jar is stored in ~/.dsh/doubao-native-session.json and
 * used by the plugin exactly like a session captured from the desktop client.
 */

const DOUBAO_ORIGIN = 'https://www.doubao.com'
const LOGIN_AID = '497858'
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'

/** Simple per-host cookie jar (we only ever talk to www.doubao.com). */
export class CookieJar {
  constructor(initial = {}) {
    this.map = new Map()
    if (initial && typeof initial === 'object') {
      for (const [name, value] of Object.entries(initial)) {
        if (name && typeof value === 'string' && value) this.map.set(name, value)
      }
    }
  }

  addFromResponse(res) {
    let parts = []
    try {
      if (typeof res.headers.getSetCookie === 'function') parts = res.headers.getSetCookie()
      else if (res.headers.get('set-cookie')) parts = [res.headers.get('set-cookie')]
    } catch { parts = [] }
    for (const raw of parts) {
      const pieces = String(raw).split(';')
      const pair = pieces.shift() || ''
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      const attrs = pieces.map(s => s.trim().toLowerCase())
      const deleted = attrs.some(a => a === 'max-age=0') || value === ''
      if (deleted) { this.map.delete(name); continue }
      if (name) this.map.set(name, value)
    }
  }

  get(name) { return this.map.get(name) || '' }

  header() {
    return [...this.map.entries()].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ')
  }

  toObject() { return Object.fromEntries(this.map) }
}

/** fetch() with a cookie jar and manual redirect handling (so Set-Cookie on 302 is kept). */
export async function fetchWithJar(jar, url, options = {}) {
  let current = url
  let opts = { ...options }
  for (let hop = 0; hop < 10; hop++) {
    const headers = { ...(opts.headers || {}) }
    const cookie = jar.header()
    if (cookie) headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie
    const res = await fetch(current, { ...opts, headers, redirect: 'manual' })
    jar.addFromResponse(res)
    const status = res.status
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = res.headers.get('location')
      if (!location) return res
      try { await res.arrayBuffer() } catch { /* drain */ }
      current = new URL(location, current).toString()
      if (status === 303) opts = { ...opts, method: 'GET', body: undefined, headers: { ...(opts.headers || {}), 'content-type': undefined } }
      continue
    }
    return res
  }
  throw new Error('too many redirects during Doubao login')
}

async function readJsonResponse(res) {
  const text = await res.text().catch(() => '')
  try { return JSON.parse(text) } catch { return null }
}

function firstStr(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return ''
}

/**
 * Start a plugin-owned Doubao QR login.
 * @returns {Promise<{
 *   jar: CookieJar, token: string, csrf: string, aid: string,
 *   qrDataUrl: string, qrImageUrl: string, expiresAtMs: number,
 *   webName: string, description: string
 * }>}
 */
export async function startDoubaoQrLogin() {
  const jar = new CookieJar()
  const ua = process.env.DSH_DOUBAO_LOGIN_UA || DEFAULT_UA
  const commonHeaders = {
    'User-Agent': ua,
    'accept-language': 'zh-CN,zh;q=0.9',
  }

  // 1) Visit the homepage + login page first. The homepage 302 sets ttwid; without
  // it the phone scan cannot be correlated with check_qrconnect's token.
  await fetchWithJar(jar, `${DOUBAO_ORIGIN}/`, { headers: { ...commonHeaders, accept: 'text/html,application/xhtml+xml' } })
  await fetchWithJar(jar, `${DOUBAO_ORIGIN}/chat/login`, { headers: { ...commonHeaders, accept: 'text/html,application/xhtml+xml' } })

  // 2) CSRF token
  let csrf = ''
  try {
    const csrfRes = await fetchWithJar(jar, `${DOUBAO_ORIGIN}/passport/safe/csrf_token/?aid=${LOGIN_AID}`, {
      headers: { ...commonHeaders, accept: 'application/json, text/plain, */*', referer: `${DOUBAO_ORIGIN}/chat/login` },
    })
    const csrfJson = await readJsonResponse(csrfRes)
    csrf = firstStr(csrfJson?.data?.passport_csrf_token, jar.get('passport_csrf_token'))
  } catch { /* fall through to jar cookie */ }
  if (!csrf) csrf = jar.get('passport_csrf_token')
  if (!csrf) throw new Error('豆包登录：没能获取 passport_csrf_token。')

  // 3) QR code
  const next = encodeURIComponent(`${DOUBAO_ORIGIN}/chat/`)
  const qrRes = await fetchWithJar(jar, `${DOUBAO_ORIGIN}/passport/web/get_qrcode/?next=${next}&aid=${LOGIN_AID}`, {
    headers: {
      ...commonHeaders,
      accept: 'application/json, text/plain, */*',
      referer: `${DOUBAO_ORIGIN}/chat/login`,
      'x-tt-passport-csrf-token': csrf,
    },
  })
  const qrJson = await readJsonResponse(qrRes)
  const data = qrJson?.data || {}
  const token = firstStr(data.token)
  const qrDataUrl = firstStr(data.qrcode)
  if (!token || !qrDataUrl) {
    throw new Error(`豆包登录：获取二维码失败（HTTP ${qrRes.status}，${firstStr(qrJson?.message, data.description) || '无返回'}）。`)
  }
  let description = ''
  try {
    const copy = JSON.parse(firstStr(data.copywriting) || '{}')
    description = firstStr(copy.desc, copy.title)
  } catch { /* optional */ }
  const expireSec = Number(data.expire_time)
  const expiresAtMs = Number.isFinite(expireSec) && expireSec > 1_700_000_000
    ? (expireSec > 1e12 ? expireSec : expireSec * 1000)
    : Date.now() + 180_000
  return {
    jar,
    token,
    csrf,
    aid: LOGIN_AID,
    qrDataUrl,
    qrImageUrl: firstStr(data.qrcode_index_url),
    expiresAtMs,
    webName: firstStr(data.web_name, '豆包'),
    description,
  }
}

/**
 * Poll a QR login once.
 * @returns {Promise<{status:'new'|'scanned'|'confirmed'|'expired'|'pending', sessionid?:string, msToken?:string, cookies?:Record<string,string>, redirectUrl?:string}>}
 */
export async function pollDoubaoQrLogin(session) {
  const ua = process.env.DSH_DOUBAO_LOGIN_UA || DEFAULT_UA
  const next = encodeURIComponent(DOUBAO_ORIGIN)
  const url = `${DOUBAO_ORIGIN}/passport/web/check_qrconnect/?next=${next}&token=${encodeURIComponent(session.token)}&aid=${encodeURIComponent(session.aid)}`
  let res
  try {
    res = await fetchWithJar(session.jar, url, {
      headers: {
        'User-Agent': ua,
        accept: 'application/json, text/plain, */*',
        referer: `${DOUBAO_ORIGIN}/chat/login`,
        'x-tt-passport-csrf-token': session.csrf,
      },
    })
  } catch (error) {
    return { status: 'pending', error: error?.message || String(error) }
  }
  if (res.status === 202 || res.status === 404) return { status: 'pending' }
  const text = await res.text().catch(() => '')
  let body = null
  try { body = JSON.parse(text) } catch { body = null }
  if (process.env.DSH_DOUBAO_LOGIN_DEBUG === '1') {
    try { console.error(`[login-debug] http=${res.status} body=${text.slice(0, 1000)}`) } catch { /* debug only */ }
  }
  if (!body) return { status: 'pending' }
  const data = body.data || {}
  const code = data.error_code ?? body.error_code
  const desc = firstStr(data.description, data.desc).toLowerCase()
  if (desc.includes('expired') || desc.includes('过期')) return { status: 'expired' }
  if (Number(code) === 2046) {
    return {
      status: 'verify',
      errorCode: 2046,
      description: firstStr(data.description, data.desc) || '需要完成身份验证',
      verifyUrl: firstStr(data.url),
    }
  }
  if (body.message && body.message !== 'success') return { status: 'pending' }
  if (Number(code) !== 0) return { status: 'pending' }
  const status = firstStr(data.status) || 'new'
  if (status !== 'confirmed') return { status: status === 'scanned' ? 'scanned' : 'new' }

  // confirmed: sessionid may already be in Set-Cookie on this response, or a redirect carries it.
  let redirectUrl = ''
  try {
    if (data.redirect_url) {
      const target = new URL(String(data.redirect_url), `${DOUBAO_ORIGIN}/`).toString()
      redirectUrl = target
      await fetchWithJar(session.jar, target, {
        headers: { 'User-Agent': ua, accept: 'text/html,application/xhtml+xml,application/json,*/*', referer: `${DOUBAO_ORIGIN}/chat/login` },
      })
    }
  } catch { /* keep cookies collected so far */ }

  const cookies = session.jar.toObject()
  const sessionid = cookies.sessionid || cookies.sessionid_ss || ''
  if (!sessionid) {
    throw new Error('扫码已确认，但返回的 cookie 中没有 sessionid（可能登录态未被该账号下发）。')
  }
  const msToken = cookies.msToken || ''
  return { status: 'confirmed', sessionid, msToken, cookies, redirectUrl }
}

export { DOUBAO_ORIGIN, LOGIN_AID }