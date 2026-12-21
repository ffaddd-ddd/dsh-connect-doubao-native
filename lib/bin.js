#!/usr/bin/env node
/**
 * Standalone CLI for dsh-connect-doubao-native.
 *
 *   dsh plugin --profile desktop exec dsh-connect-doubao-native login
 *   dsh plugin --profile desktop exec dsh-connect-doubao-native status [--json] [--verify]
 *   dsh plugin --profile desktop exec dsh-connect-doubao-native doctor [--json]
 *   dsh plugin --profile desktop exec dsh-connect-doubao-native logout
 *
 * `login` runs a plugin-owned Doubao Passport QR login (same flow as the Doubao
 * app's scan login), then stores the cookie jar in ~/.dsh/doubao-native-session.json.
 * After that the desktop client is not needed at all.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startDoubaoQrLogin, pollDoubaoQrLogin } from './auth.js'
import { browserDoubaoLogin } from './browser-login.js'
import { persistSession, readPersistedSession, sessionCacheFile, pluginSessionFile } from './index.js'

const VERSION = '0.4.1'

function argValue(name) {
  const prefix = `--${name}=`
  const hit = process.argv.find(a => a.startsWith(prefix))
  if (hit) return hit.slice(prefix.length)
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0) return process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--') ? process.argv[idx + 1] : 'true'
  return undefined
}
const hasFlag = name => process.argv.includes(`--${name}`) || process.argv.some(a => a.startsWith(`--${name}=`))
const action = (process.argv[2] || 'help').toLowerCase().replace(/^-+/, '')

function mask(v) {
  const s = String(v || '')
  if (!s) return ''
  if (s.length <= 8) return '*'.repeat(s.length)
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

function cookieHeaderOf(session) {
  const cookies = { ...(session?.cookies || {}) }
  if (session?.sessionid) cookies.sessionid = session.sessionid
  if (session?.msToken) cookies.msToken = session.msToken
  return Object.entries(cookies).filter(([k, v]) => k && v).map(([k, v]) => `${k}=${v}`).join('; ')
}

function usage() {
  console.log(`dsh-connect-doubao-native ${VERSION}

用法：
  dsh-connect-doubao-native login [--timeout=秒]                  # 打开真实浏览器登录豆包并保存插件自有登录态（无需桌面客户端）
  dsh-connect-doubao-native login --qr [--no-open] [--timeout=秒] # 旧版纯接口扫码登录（部分账号会被豆包 2046 风控拦下）
  dsh-connect-doubao-native status [--json] [--verify]          # 查看登录态（--verify 在线校验）
  dsh-connect-doubao-native doctor [--json]                     # 诊断缓存与运行环境
  dsh-connect-doubao-native logout                             # 清除插件保存的登录态
  dsh-connect-doubao-native help

登录后，在 DSH 的模型选择器里直接使用「豆包（桌面端）」下的全部模型即可；豆包客户端可以不开。
插件自有登录态（browser/QR）：${pluginSessionFile()}
桌面端兼容缓存：${sessionCacheFile()}`)
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch { /* best-effort */ }
}

function loginPage(state) {
  const color = state.status === 'confirmed' ? '#0a7a32' : state.status === 'expired' ? '#b3261e' : '#1f6feb'
  const title = state.status === 'confirmed' ? '登录成功' : state.status === 'expired' ? '登录已过期' : '登录豆包'
  const sub = state.status === 'confirmed'
    ? '登录态已保存到插件缓存，现在可以关闭本页面并回到 DSH。'
    : state.status === 'expired'
      ? '请回到终端重新执行 login 获取新的二维码。'
      : '请使用豆包 App（或抖音 App）扫描二维码，并在手机上确认登录。二维码过期会自动刷新。'
  const version = state.version || 1
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;font-family:system-ui,"Microsoft YaHei",sans-serif;color:#1f2328}
.card{background:#fff;padding:32px 40px;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center;max-width:440px}
h1{margin:0 0 8px;font-size:22px;color:${color}}p{margin:8px 0 20px;font-size:14px;color:#57606a;line-height:1.6}
img{width:240px;height:240px;display:block;margin:0 auto 16px;border:1px solid #eee;border-radius:8px}
.status{font-size:13px;color:#8c959f;word-break:break-all}</style></head>
<body><div class="card"><h1>${title}</h1><p>${sub}</p>${state.status === 'expired' ? '' : `<img id="qr" src="/qr.png?v=${version}" alt="豆包登录二维码">`}
<div class="status" id="s">状态：${state.label || state.status}</div></div>
<script>let ver=${version};setInterval(async()=>{try{const j=await (await fetch('/status')).json();document.getElementById('s').textContent='状态：'+j.label;if(j.version&&j.version!==ver){ver=j.version;const img=document.getElementById('qr');if(img)img.src='/qr.png?v='+ver;}if(j.status==='confirmed'||j.status==='expired')setTimeout(()=>location.reload(),800)}catch(e){}},1500)</script>
</body></html>`
}

function saveQrPng(dataUrl, qrPath) {
  try {
    const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(dataUrl || '')
    if (m) writeFileSync(qrPath, Buffer.from(m[1], 'base64'), { mode: 0o600 })
  } catch { /* QR file is a convenience */ }
}

async function cmdBrowserLogin() {
  const timeoutSec = Math.max(30, Math.min(900, Number(argValue('timeout')) || 300))
  try {
    const result = await browserDoubaoLogin({
      timeoutSec,
      onStatus: text => { console.log(text) },
    })
    persistSession({
      sessionid: result.sessionid,
      ...(result.msToken ? { msToken: result.msToken } : {}),
      cookies: result.cookies,
      source: 'browser',
    })
    console.log(`LOGIN_OK sessionid=${mask(result.sessionid)} cookies=${Object.keys(result.cookies || {}).length} saved=${pluginSessionFile()}`)
    process.exit(0)
  } catch (error) {
    console.error(`登录失败：${error?.message || error}`)
    process.exit(1)
  }
}

async function cmdLogin() {
  // Default to a real browser session: bare Passport QR polling triggers Doubao
  // risk control (error_code=2046) on some accounts. `--qr` keeps the headless flow.
  if (!hasFlag('qr') && process.env.DSH_DOUBAO_LOGIN_QR !== '1') {
    return await cmdBrowserLogin()
  }
  const noOpen = hasFlag('no-open') || process.env.DSH_DOUBAO_NO_OPEN === '1'
  const timeoutSec = Math.max(30, Math.min(600, Number(argValue('timeout')) || 300))
  let session
  try {
    session = await startDoubaoQrLogin()
  } catch (error) {
    console.error(`登录失败：${error?.message || error}`)
    process.exit(1)
  }
  const qrPath = join(homedir(), '.dsh', 'doubao-native-login-qr.png')
  mkdirSync(dirname(qrPath), { recursive: true })
  saveQrPng(session.qrDataUrl, qrPath)

  const state = { status: 'waiting', label: '等待扫码', updatedAt: Date.now(), version: 1 }
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ status: state.status, label: state.label, updatedAt: state.updatedAt, version: state.version }))
      return
    }
    if (url.pathname === '/qr.png') {
      const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(session.qrDataUrl || '')
      if (m) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        res.end(Buffer.from(m[1], 'base64'))
        return
      }
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(loginPage(state))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const pageUrl = `http://127.0.0.1:${port}/`
  const overallDeadline = Date.now() + timeoutSec * 1000
  console.log(`LOGIN_URL=${pageUrl}`)
  console.log(`QR_IMAGE=${qrPath}`)
  console.log(`请使用豆包 App（或抖音 App）扫描二维码并在手机上确认登录（登录窗口约 ${timeoutSec} 秒，二维码过期会自动刷新）…`)
  if (!noOpen) openBrowser(pageUrl)

  async function refreshQr(reason) {
    try {
      const next = await startDoubaoQrLogin()
      session = next
      saveQrPng(session.qrDataUrl, qrPath)
      state.status = 'waiting'
      state.label = '二维码已刷新，请扫码'
      state.version = (state.version || 1) + 1
      state.updatedAt = Date.now()
      console.log(`${reason}，已刷新二维码，请重新扫码…`)
      return true
    } catch (error) {
      console.error(`刷新二维码失败：${error?.message || error}`)
      return false
    }
  }

  let done = false
  let exitCode = 1
  let lastPoll = 0
  while (!done && Date.now() < overallDeadline) {
    if (Date.now() >= (session.expiresAtMs || Infinity) - 3000) {
      await refreshQr('二维码即将过期')
      await new Promise(r => setTimeout(r, 1000))
      lastPoll = 0
      continue
    }
    if (Date.now() - lastPoll < 1500) {
      await new Promise(r => setTimeout(r, 500))
      continue
    }
    lastPoll = Date.now()
    let result
    try {
      result = await pollDoubaoQrLogin(session)
    } catch (error) {
      console.error(`登录失败：${error?.message || error}`)
      state.status = 'expired'
      state.label = String(error?.message || error)
      state.updatedAt = Date.now()
      break
    }
    if (result.status === 'scanned' && state.status !== 'scanned') {
      state.status = 'scanned'
      state.label = '已扫码，请在手机上确认'
      state.updatedAt = Date.now()
      console.log('已扫码，请在手机上确认登录…')
    } else if (result.status === 'verify') {
      const label = `需要在手机上完成身份验证：${result.description || '豆包要求验证身份'}`
      if (state.status !== 'verify') {
        state.status = 'verify'
        state.label = label
        state.updatedAt = Date.now()
        console.log(`豆包要求身份验证（error_code=${result.errorCode || 2046}）：${result.description || ''}`)
        if (result.verifyUrl) console.log(`VERIFY_URL=${result.verifyUrl}`)
        console.log('请在手机豆包 App 弹出的身份验证页面按提示完成验证（不要直接退出）；若手机只提示“暂不支持此操作”，请换用豆包 App 扫码重试。')
      }
    } else if (result.status === 'expired') {
      await refreshQr('二维码已过期')
      lastPoll = 0
      await new Promise(r => setTimeout(r, 1000))
      continue
    } else if (result.status === 'confirmed') {
      persistSession({
        sessionid: result.sessionid,
        ...(result.msToken ? { msToken: result.msToken } : {}),
        cookies: result.cookies,
        source: 'qr',
      })
      state.status = 'confirmed'
      state.label = '登录成功'
      state.updatedAt = Date.now()
      done = true
      exitCode = 0
      console.log(`LOGIN_OK sessionid=${mask(result.sessionid)} cookies=${Object.keys(result.cookies || {}).length} saved=${pluginSessionFile()}`)
      break
    } else {
      state.status = 'waiting'
      state.label = result.status === 'pending' ? '等待授权循环' : '等待扫码'
      state.updatedAt = Date.now()
    }
    await new Promise(r => setTimeout(r, 1500))
  }
  if (!done) {
    state.status = 'expired'
    state.label = '登录超时'
    state.updatedAt = Date.now()
    if (exitCode !== 0) console.error('登录超时，请重新执行 login。')
  }
  if (done) await new Promise(r => setTimeout(r, 700))
  await new Promise(resolve => server.close(resolve))
  try { if (existsSync(qrPath)) unlinkSync(qrPath) } catch { /* best-effort */ }
  process.exit(exitCode)
}

function rawCacheInfo() {
  const vault = pluginSessionFile()
  const file = existsSync(vault) ? vault : sessionCacheFile()
  if (!existsSync(file)) return { file, exists: false }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return {
      file,
      exists: true,
      savedAt: raw.savedAt ? new Date(raw.savedAt).toISOString() : undefined,
      source: raw.source || 'desktop',
      cookies: raw.cookies && typeof raw.cookies === 'object' ? Object.keys(raw.cookies).length : 0,
      sessionidMasked: mask(raw.sessionid || raw.cookies?.sessionid),
      hasMsToken: !!(raw.msToken || raw.cookies?.msToken),
    }
  } catch (error) {
    return { file, exists: true, error: String(error?.message || error) }
  }
}

async function cmdStatus() {
  const info = rawCacheInfo()
  const session = readPersistedSession()
  let verify
  if (hasFlag('verify')) {
    if (!session) verify = { ok: false, error: 'no local session' }
    else {
      try {
        const res = await fetch('https://www.doubao.com/alice/conversation/list', {
          method: 'POST',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
            accept: 'application/json, text/plain, */*',
            'content-type': 'application/json',
            cookie: cookieHeaderOf(session),
          },
          body: JSON.stringify({ index: 0, batch_size: 1 }),
          signal: AbortSignal.timeout(15_000),
        })
        const json = await res.json().catch(() => null)
        verify = { ok: res.ok && Number(json?.code) === 0, http: res.status, code: json?.code ?? null }
      } catch (error) {
        verify = { ok: false, error: String(error?.message || error) }
      }
    }
  }
  const out = { loggedIn: !!session, ...info, ...(verify ? { verify } : {}) }
  if (hasFlag('json')) {
    console.log(JSON.stringify(out, null, 2))
  } else {
    if (!session) {
      console.log('豆包插件登录态：未登录')
      console.log(`缓存文件：${info.file}${info.exists ? '（存在但不可用/已过期）' : '（不存在）'}`)
      console.log('运行 login 扫码登录：dsh plugin --profile desktop exec dsh-connect-doubao-native login')
    } else {
      console.log('豆包插件登录态：已登录')
      console.log(`来源：${out.source}  保存时间：${out.savedAt || '未知'}`)
      console.log(`sessionid：${out.sessionidMasked}  msToken：${out.hasMsToken ? '有' : '无'}  cookies：${out.cookies}`)
      console.log(`缓存文件：${out.file}`)
    }
    if (verify) console.log(`在线校验：${verify.ok ? '通过' : `失败（${verify.error || `HTTP ${verify.http} code ${verify.code}`}）`}`)
  }
  process.exit(0)
}

function cmdDoctor() {
  const info = rawCacheInfo()
  const out = {
    version: VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cacheFile: info.file,
    cacheExists: info.exists,
    loggedIn: !!readPersistedSession(),
    desktopClientHelper: existsSync(join(dirname(fileURLToPath(import.meta.url)), 'session.ps1')),
    env: {
      keepConversations: process.env.DSH_DOUBAO_KEEP_CONVERSATIONS === '1',
      skipMemoryScan: process.env.DSH_DOUBAO_SKIP_MEMORY_SCAN === '1',
      cacheHours: process.env.DSH_DOUBAO_SESSION_CACHE_HOURS || 'unset (never expires locally)',
    },
  }
  if (hasFlag('json')) console.log(JSON.stringify(out, null, 2))
  else {
    console.log(`dsh-connect-doubao-native ${out.version}`)
    console.log(`Node：${out.node}  平台：${out.platform}`)
    console.log(`登录态：${out.loggedIn ? '已登录' : '未登录'}  缓存：${out.cacheFile}`)
    console.log(`桌面客户端扫描脚本：${out.desktopClientHelper ? '存在' : '缺失'}`)
    console.log(`保留豆包对话记录：${out.env.keepConversations ? '是' : '否（默认自动删除）'}`)
  }
  process.exit(0)
}

function cmdLogout() {
  try {
    for (const file of [pluginSessionFile(), sessionCacheFile()]) {
      if (existsSync(file)) unlinkSync(file)
    }
    console.log(`已清除插件登录态：${pluginSessionFile()}`)
  } catch (error) {
    console.error(`清除失败：${error?.message || error}`)
    process.exit(1)
  }
  process.exit(0)
}

if (action === 'login') await cmdLogin()
else if (action === 'status') await cmdStatus()
else if (action === 'doctor') cmdDoctor()
else if (action === 'logout') cmdLogout()
else if (action === 'version' || action === '--version') { console.log(VERSION); process.exit(0) }
else { usage(); process.exit(action === 'help' ? 0 : 0) }