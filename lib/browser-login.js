/**
 * Browser-backed Doubao login.
 *
 * Some accounts get blocked in the bare Passport QR flow with error_code=2046
 * ("为保证账号安全，暂不支持此操作"), because Doubao wants a real browser
 * session/device fingerprint. This module launches a real Chromium browser
 * (Chrome/Edge) with a dedicated profile + CDP debugging port, lets the user
 * log in with whatever flow Doubao asks for (QR / SMS / identity verification),
 * then grabs the resulting doubao.com cookie jar from the browser and stores it
 * as the plugin-owned credential. The desktop Doubao client is not involved.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DOUBAO_URL = 'https://www.doubao.com/chat/'
const DOUBAO_COOKIE_HOST = /(^|\.)doubao\.com$/i

function browserCandidates() {
  const env = process.env.DSH_DOUBAO_BROWSER
  const list = env ? [env] : []
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    list.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge')
  }
  return list.filter(Boolean)
}

export function findBrowserExecutable() {
  for (const p of browserCandidates()) {
    if (p && existsSync(p)) return p
  }
  return ''
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function waitForDevTools(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return await res.json()
    } catch (error) {
      lastError = error?.message || String(error)
    }
    await sleep(300)
  }
  throw new Error(`浏览器调试端口未就绪（${lastError || 'timeout'}）`)
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let nextId = 0
    const pending = new Map()
    let settled = false
    const failAll = (error) => {
      for (const [, p] of pending) p.reject(error)
      pending.clear()
    }
    ws.addEventListener('open', () => {
      settled = true
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++nextId
            pending.set(id, { resolve: res, reject: rej })
            try {
              ws.send(JSON.stringify({ id, method, params }))
            } catch (error) {
              pending.delete(id)
              rej(error)
            }
          })
        },
        close() { try { ws.close() } catch { /* ignore */ } },
      })
    })
    ws.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')) } catch { return }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'))
        else p.resolve(msg.result)
      }
    })
    ws.addEventListener('error', () => {
      const error = new Error('无法连接浏览器调试端口')
      if (!settled) reject(error)
      failAll(error)
    })
    ws.addEventListener('close', () => {
      const error = new Error('浏览器调试连接已关闭')
      if (!settled) reject(error)
      failAll(error)
    })
  })
}

async function pageTarget(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    const targets = await res.json()
    const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl)
    return pages.find(t => /doubao\.com/i.test(t.url || '')) || pages[0] || null
  } catch {
    return null
  }
}

function cookiesFromCdp(list) {
  const cookies = {}
  for (const c of list || []) {
    const domain = String(c.domain || '').replace(/^\./, '')
    if (!DOUBAO_COOKIE_HOST.test(domain)) continue
    if (!c.name || typeof c.value !== 'string' || !c.value) continue
    cookies[c.name] = c.value
  }
  return cookies
}

async function readBrowserState(port) {
  const target = await pageTarget(port)
  if (!target) return null
  let cdp
  try {
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Network.enable')
    const cookieResult = await cdp.send('Network.getAllCookies')
    const cookies = cookiesFromCdp(cookieResult?.cookies || [])
    let localStorageMsToken = ''
    try {
      const evalResult = await cdp.send('Runtime.evaluate', {
        expression: `(() => { try { return localStorage.getItem('msToken') || sessionStorage.getItem('msToken') || '' } catch { return '' } })()`,
        returnByValue: true,
      })
      localStorageMsToken = String(evalResult?.result?.value || '')
    } catch { /* optional */ }
    const url = String(target.url || '')
    return { cookies, localStorageMsToken, url }
  } catch {
    return null
  } finally {
    try { cdp?.close() } catch { /* ignore */ }
  }
}

/**
 * Launch a real browser, wait for the user to finish Doubao login, and return
 * the doubao.com cookie jar. The browser window is closed when done.
 * @param {{ timeoutSec?: number, onStatus?: (text: string) => void }} options
 */
export async function browserDoubaoLogin(options = {}) {
  const timeoutSec = Math.max(30, Math.min(900, Number(options.timeoutSec) || 300))
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {}
  const browser = findBrowserExecutable()
  if (!browser) {
    throw new Error('没有找到 Chrome 或 Edge 浏览器。请安装 Chrome/Edge，或用环境变量 DSH_DOUBAO_BROWSER 指定浏览器可执行文件路径。')
  }
  const profileDir = process.env.DSH_DOUBAO_BROWSER_PROFILE || join(homedir(), '.dsh', 'doubao-browser-profile')
  try { mkdirSync(profileDir, { recursive: true, mode: 0o700 }) } catch { /* ignore */ }
  const port = await freePort()
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2',
    '--window-size=1180,860',
    '--new-window',
    DOUBAO_URL,
  ]
  onStatus(`正在打开浏览器登录页面（${browser}）…`)
  const child = spawn(browser, args, { stdio: 'ignore', detached: false, windowsHide: false })
  let browserWs = ''
  let browserCdp = null
  let closed = false
  const closeBrowser = async () => {
    if (closed) return
    closed = true
    try {
      if (browserCdp) {
        await Promise.race([browserCdp.send('Browser.close'), sleep(1000)])
        browserCdp.close()
      }
    } catch { /* ignore */ }
    try { if (!child.killed) child.kill() } catch { /* ignore */ }
  }
  try {
    let versionInfo = null
    try {
      versionInfo = await waitForDevTools(port)
      browserWs = versionInfo?.webSocketDebuggerUrl || ''
    } catch (error) {
      throw new Error(`浏览器已启动但无法连接调试端口：${error?.message || error}。如果已有同配置的浏览器窗口在运行，请先关闭它再重试。`)
    }
    if (browserWs) {
      try { browserCdp = await connectCdp(browserWs) } catch { /* closing is best-effort */ }
    }
    onStatus('浏览器已打开豆包页面。请在弹出的浏览器窗口中完成登录（扫码、手机号验证码或页面要求的身份验证都可以），登录成功后会自动保存并关闭窗口。')
    const deadline = Date.now() + timeoutSec * 1000
    let lastNotice = ''
    let state = null
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error('浏览器窗口已被关闭，登录未完成。')
      state = await readBrowserState(port)
      if (state) {
        const cookies = state.cookies || {}
        const sessionid = cookies.sessionid || cookies.sessionid_ss || ''
        const msToken = cookies.msToken || state.localStorageMsToken || ''
        if (sessionid) {
          if (msToken && !cookies.msToken) cookies.msToken = msToken
          onStatus('检测到豆包登录态，正在保存并关闭浏览器窗口…')
          return { status: 'confirmed', sessionid, msToken, cookies, url: state.url }
        }
        const notice = /login/i.test(state.url)
          ? '等待在浏览器中完成登录…'
          : '浏览器已打开豆包，等待登录成功…'
        if (notice !== lastNotice) { lastNotice = notice; onStatus(notice) }
      }
      await sleep(1200)
    }
    throw new Error(`等待浏览器登录超时（${timeoutSec} 秒）。请重新执行 login。`)
  } finally {
    await closeBrowser()
  }
}