/**
 * dsh-connect-doubao-native
 *
 * Connects the locally signed-in Doubao desktop client to DeepSeek Harness as a
 * native LLM provider (`doubao-native`).
 *
 * How it works:
 *  - Session: the Doubao desktop client keeps an exclusive lock on its Chromium
 *    Cookies SQLite file while running, so instead of reading the cookie jar we
 *    read the plaintext session cookie values out of the client's NetworkService
 *    process memory (same-user, Windows) via a small PowerShell helper
 *    (`lib/session.ps1`). No API key and no separate login flow are needed.
 *  - Upstream: the client's own `POST https://www.doubao.com/chat/completion`
 *    endpoint (SSE), using the installed client's version / device identity.
 *  - Prompt: Doubao's chat endpoint takes one prompt string, so the DSH
 *    message history is flattened into a single transcript. When DSH declares
 *    tools, a textual `doubao-tool` fence contract is appended to the prompt
 *    and the model's fenced JSON blocks are turned back into DSH `tool-call`
 *    blocks.
 *  - Work-mode tool bridge: 「工作」 menu models are sent as 工作任务 turns
 *    (full `general_task_param`: local runtime, workspace, device identity).
 *    The server-side Agent-GeneralTask then dispatches local workspace
 *    commands through `/alice/office/tool_local/*` instead of running its own
 *    cloud sandbox. While the SSE stream is open a responder polls
 *    `msg/ack` using `option.unique_key`, applies `.sessions/` bookkeeping
 *    locally, and maps real file operations (`ensure_dir`, `ensure_file`,
 *    `write_file`, `append_file`) onto the tools this DSH request declared
 *    (`run_code`, `pwsh`, `write`, ...). The mapped calls are yielded as
 *    DSH `tool-call` blocks together with any `doubao-tool` fence calls; the
 *    next DSH step is sent as a continuation of the same Doubao conversation
 *    (`conversation_id` + only the delta messages such as `[tool result: ...]`).
 *  - Models: both menus advertised by the installed client are read from its
 *    Preferences cache (with a static fallback): the "工作" (work) model menu
 *    (自动 / 豆包 2.2 Turbo / DeepSeek V4.1 Flash / Kimi / Qwen / GLM / ...,
 *    sent with agent_mode 1 and mode_id 3) and the "对话" (chat) models
 *    (快速 / 专家, agent_mode 2, mode_id 1). Model ids are the client's
 *    `model_item_key` values, and each model keeps its own reasoning-effort
 *    ladder, context window and (work menu only) badge text.
 */

import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

/** Cordis plugin name. */
export const name = 'dsh-connect-doubao-native'
/** Required Cordis services. */
export const inject = ['llm']

/** Provider route id shown in the DSH model picker. */
export const PROVIDER_ID = 'doubao-native'
const PROVIDER_NAME = '豆包（桌面端）'
const CHAT_ENDPOINT = 'https://www.doubao.com/chat/completion'
const TOOL_LOCAL_ACK_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/ack'
const TOOL_LOCAL_UPLOAD_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/upload_command_result'
const TOOL_LOCAL_COMPLETE_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/complete'
const TOOL_LOCAL_TOOL_RESULT_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/upload_tool_call_result'
const TOOL_LOCAL_TOOL_RESULT_V2_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/upload_tool_call_result_v2'
const DOUBAO_BOT_ID = '7338286299411103781'
const DOUBAO_AID = '582478'
const TOOL_FENCE_LANG = 'doubao-tool'
const MAX_PROMPT_BYTES = 200_000
const MAX_TOOL_RESULT_CHARS = 24_000
const SESSION_TTL_MS = 120_000
const TASK_SESSION_TTL_MS = 30 * 60_000
const SESSION_PS1 = fileURLToPath(new URL('./session.ps1', import.meta.url))
/** Stable per-process environment id sent as general_task_param.client_option.client_env_id. */
const CLIENT_ENV_ID = randomUUID()

/** Client effort names by numeric level (mirrors the stock menus). */
const EFFORT_NAMES = { 3: '低', 4: '中', 5: '高', 6: '极高', 7: '最高', 8: '自动' }

/** Work-mode ("工作") rows: [model_item_key, item_id, label, default_level, levels, context_window, tag]. */
const FALLBACK_WORK_ROWS = [
  ['9', 9, '自动', 8, [3, 4, 5, 8], 256000, '小额免费'],
  ['seed-2-2-preview', 10001, '豆包 2.2 Turbo', 5, [3, 4, 5], 256000, '限时优惠 0.05x'],
  ['person-deepseek-v4-1-flash-261017', 10001, 'DeepSeek V4.1 Flash', 5, [3, 4, 5, 6, 7], 300000, '1214 更新 0.01x'],
  ['seed-lite-7b', 10001, '豆包 2.1 Lite', 8, [3, 4, 5, 8], 256000, '限时优惠 0.01x'],
  ['5', 5, '豆包 2.1 Pro', 5, [3, 4, 5], 256000, '0.65x'],
  ['person-kimi-k3-1-pro-highspeed-261111', 10001, 'Kimi K3.1 Pro 高速', 5, [3, 4, 5, 6, 7], 300000, '1.44x'],
  ['person-kimi-k3-1-pro-261111', 10001, 'Kimi K3.1 Pro', 5, [3, 4, 5, 6, 7], 300000, '0.95x'],
  ['person-qwen4-max', 10001, 'Qwen 4 Max', 5, [3, 5, 6], 300000, '0.47x'],
  ['person-glm-5-4', 10001, 'GLM 5.4', 5, [3, 5, 7], 300000, '0.80x'],
  ['person-deepseek-v4-pro-ga-260813', 10001, 'DeepSeek V4 Pro', 5, [3, 4, 5, 6, 7], 300000, '0.46x'],
  ['person-kimi-k3-261111', 10001, 'Kimi K3', 5, [3, 4, 5, 6, 7], 300000, '1.48x'],
  ['person-glm-5-3-261111', 10001, 'GLM 5.3', 5, [3, 5, 7], 300000, '0.80x'],
  ['person-glm-5-3-flash-261111', 10001, 'GLM 5.3 Flash', 5, [3, 5, 7], 300000, '0.08x'],
  ['person-qwen3-8-max', 10001, 'Qwen 3.8 Max', 5, [3, 5, 6], 300000, '0.74x'],
  ['person-qwen3-8-flash', 10001, 'Qwen 3.8 Flash', 5, [3, 5, 6], 300000, '0.05x'],
  ['person-minimax-m4', 10001, 'MiniMax M4', 5, [3, 4, 5, 6, 7], 300000, '0.38x'],
  ['person-minimax-m4-highspeed', 10001, 'MiniMax M4 高速', 5, [3, 4, 5, 6, 7], 300000, '0.76X'],
  ['person-mimo-v2-6-pro', 10001, 'MiMo V2.6 Pro', 5, [3, 4, 5], 300000, '0.07x'],
  ['person-mimo-v2-6-flash', 10001, 'MiMo V2.6 Flash', 5, [3, 4, 5], 300000, '0.03x'],
  ['person-step-5', 10001, 'Step 5', 5, [3, 4, 5, 6, 7], 300000, '0.38x'],
]

/** Chat-mode ("对话") rows, same shape as the work rows. */
const FALLBACK_CHAT_ROWS = [
  ['0', 0, '快速', 3, [3, 4, 5], 256000, ''],
  ['3', 3, '专家', 4, [3, 4, 5], 256000, ''],
]

function levelToEffortId(level) {
  if (level === 3) return 'low'
  if (level === 4) return 'mid'
  if (level === 5) return 'high'
  if (level === 6) return 'xhigh'
  if (level === 7) return 'max'
  if (level === 8) return 'auto'
  return `level-${level}`
}

function tagToBadge(tag) {
  const text = str(tag).trim()
  if (!text) return undefined
  return { text, tone: /免费|优惠/.test(text) ? 'success' : 'neutral' }
}

function makeModel({ key, itemId, label, work, agentMode, modeId, efforts, defaultLevel, contextWindow, tag, extraParams }) {
  const displayLabel = work && label === '自动' ? '豆包 自动' : (work ? label : `豆包 ${label}`)
  return {
    key,
    itemId,
    label,
    work,
    name: displayLabel,
    description: work ? `豆包桌面端「工作」模式 · ${label}` : `豆包桌面端「对话」模式 · ${label}`,
    agentMode,
    modeId,
    extraParams: isPlainObject(extraParams) ? extraParams : {},
    efforts,
    defaultLevel,
    contextWindow,
    badge: work ? tagToBadge(tag) : undefined,
  }
}

function makeStaticModel(row, work) {
  const [key, itemId, label, defaultLevel, levels, contextWindow, tag] = row
  const efforts = levels.map(level => ({ id: levelToEffortId(level), name: EFFORT_NAMES[level] || `档位 ${level}`, level }))
  return makeModel({ key, itemId, label, work, agentMode: work ? 1 : 2, modeId: work ? '3' : '1', efforts, defaultLevel, contextWindow, tag, extraParams: {} })
}

function fallbackModels() {
  return [
    ...FALLBACK_WORK_ROWS.map(row => makeStaticModel(row, true)),
    ...FALLBACK_CHAT_ROWS.map(row => makeStaticModel(row, false)),
  ]
}

function modelFromMenuItem(item, mode, work) {
  const key = str(item?.model_item_key)
  if (!key) return null
  const cfg = item.reasoning_effort_config || {}
  const opts = Array.isArray(cfg.option_list) ? cfg.option_list : []
  const efforts = opts
    .filter(o => Number.isFinite(Number(o?.level)))
    .map(o => {
      const level = Number(o.level)
      return { id: levelToEffortId(level), name: str(o.name) || EFFORT_NAMES[level] || `档位 ${level}`, level }
    })
    .sort((a, b) => a.level - b.level)
  const extra = isPlainObject(item.model_extra_params) ? item.model_extra_params : {}
  const ctx = Number(extra.total_window_size)
  const tags = (Array.isArray(item.tag_list) ? item.tag_list : []).map(t => str(t?.text)).filter(Boolean)
  return makeModel({
    key,
    itemId: Number.isFinite(Number(item.item_id)) ? Number(item.item_id) : 0,
    label: str(item.name) || key,
    work,
    agentMode: Number(mode?.agent_mode) || (work ? 1 : 2),
    modeId: String(mode?.mode_id ?? (work ? '3' : '1')),
    efforts: efforts.length ? efforts : FALLBACK_CHAT_ROWS[0][4].map(level => ({ id: levelToEffortId(level), name: EFFORT_NAMES[level], level })),
    defaultLevel: Number.isFinite(Number(cfg.default_level)) ? Number(cfg.default_level) : (efforts[0]?.level ?? 5),
    contextWindow: Number.isFinite(ctx) && ctx > 0 ? ctx : (work ? 256000 : 256000),
    tag: tags.join(' '),
    extraParams: extra,
  })
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Build an Error carrying a DSH-normalizable failure (`failure` + own `code`). */
function llmError(code, message, extra = {}) {
  const err = new Error(message)
  err.code = code
  err.failure = { message, code, ...extra }
  return err
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function byteLength(s) {
  return Buffer.byteLength(s, 'utf8')
}

function estimateTokens(text) {
  let ascii = 0
  let other = 0
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) ascii += 1
    else other += 1
  }
  return Math.ceil(ascii / 4 + other)
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

function truncateChars(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[已截断，原长 ${text.length} 字符]`
}

function tailPrefixLen(text, token) {
  const max = Math.min(token.length - 1, text.length)
  for (let n = max; n > 0; n--) {
    if (text.endsWith(token.slice(0, n))) return n
  }
  return 0
}

// ---------------------------------------------------------------------------
// Local Doubao client identity (paths, versions, device id)
// ---------------------------------------------------------------------------

function candidates(envName, list) {
  const out = []
  if (process.env[envName]) out.push(process.env[envName])
  for (const p of list) if (p) out.push(p)
  return out.filter(Boolean)
}

function findUserDataDir() {
  const local = process.env.LOCALAPPDATA || ''
  const list = candidates('DOUBAO_NATIVE_USER_DATA', [
    local && join(local, 'Doubao', 'User Data'),
    local && join(local, 'DoubaoWork', 'User Data'),
    'E:\\DoubaoWork\\User Data',
    'E:\\Doubao\\User Data',
    'D:\\Doubao\\User Data',
  ])
  return list.find(dir => existsSync(join(dir, 'Local State'))) || list[0] || ''
}

function findAppDir() {
  const local = process.env.LOCALAPPDATA || ''
  const list = candidates('DOUBAO_NATIVE_APP_DIR', [
    'D:\\doubao\\app',
    local && join(local, 'Doubao', 'app'),
    local && join(local, 'DoubaoWork', 'app'),
    'E:\\DoubaoWork\\app',
    'E:\\Doubao\\app',
    'C:\\Program Files\\Doubao\\app',
  ])
  return list.find(dir => existsSync(join(dir, 'manifest.json'))) || list[0] || ''
}

let identityCache = null

/**
 * Read the installed client's identity used by the /chat/completion query
 * string. Missing files degrade to sane defaults instead of failing.
 */
export function readClientIdentity() {
  if (identityCache) return identityCache
  const userDataDir = findUserDataDir()
  const appDir = findAppDir()
  let pcVersion = '2.41.10'
  let chromiumVersion = '147.0.7727.149'
  let deviceId = ''
  let runtimeVersion = '3.39.0'

  try {
    const manifest = JSON.parse(readFileSync(join(appDir, 'manifest.json'), 'utf8'))
    if (str(manifest.version)) pcVersion = manifest.version
  } catch { /* keep default */ }

  try {
    const names = readdirSync(appDir)
    const found = names
      .map(n => /^(\d+\.\d+\.\d+\.\d+)\.manifest$/.exec(n)?.[1])
      .filter(Boolean)
    if (found.length) chromiumVersion = found[0]
  } catch { /* keep default */ }

  try {
    if (userDataDir) {
      const state = JSON.parse(readFileSync(join(userDataDir, 'Local State'), 'utf8'))
      const id = state?.aha?.device?.device_id
      if (str(id)) deviceId = id
    }
  } catch { /* keep default */ }

  try {
    const fpFile = join(process.env.USERPROFILE || '', '.dsh', 'doubao-browser-fingerprint.json')
    if (existsSync(fpFile)) {
      const fp = JSON.parse(readFileSync(fpFile, 'utf8'))
      if (str(fp?.query?.pc_version)) pcVersion = fp.query.pc_version
      if (str(fp?.query?.runtime_version)) runtimeVersion = fp.query.runtime_version
    }
  } catch { /* keep default */ }

  identityCache = {
    userDataDir,
    appDir,
    pcVersion,
    chromiumVersion,
    deviceId: deviceId || '1000000000000001',
    runtimeVersion,
  }
  return identityCache
}

// ---------------------------------------------------------------------------
// Model catalog (read from the client's Preferences cache, static fallback)
// ---------------------------------------------------------------------------

/** Parse the work and chat model menus out of the client's Preferences cache. */
function discoverModels(userDataDir) {
  if (!userDataDir) return null
  const prefsFile = join(userDataDir, 'Default', 'Preferences')
  if (!existsSync(prefsFile)) return null
  const prefs = JSON.parse(readFileSync(prefsFile, 'utf8'))
  const raw = prefs?.saman?.local_storage_for_web?.['frontend-request-cache']
  if (typeof raw !== 'string' || raw.length === 0) return null
  const cache = JSON.parse(raw)
  let data = null
  for (const entry of Object.values(cache || {})) {
    const candidate = entry?.data?.modeSelectData
    if (candidate?.menuConfV2?.mode_list) { data = candidate; break }
  }
  if (!data) return null
  const rawList = data.menuConfV2.mode_list
  const modeList = Array.isArray(rawList) ? rawList : (rawList?.item_list || [])
  // Work mode: agent_mode === 1 ("工作"). Chat mode: agent_mode === 2 ("对话").
  const workMode = modeList.find(m => Number(m?.agent_mode) === 1)
  const chatMode = modeList.find(m => Number(m?.agent_mode) === 2) || modeList.find(m => String(m?.mode_id) === '1')
  const models = []
  for (const item of workMode?.model_list?.item_list || []) {
    const model = modelFromMenuItem(item, workMode, true)
    if (model) models.push(model)
  }
  for (const item of chatMode?.model_list?.item_list || []) {
    const model = modelFromMenuItem(item, chatMode, false)
    if (model) models.push(model)
  }
  return models.length ? models : null
}

/** Every model offered by the desktop client: work menu first, then chat models. */
export function getModels() {
  try {
    const { userDataDir } = readClientIdentity()
    const found = discoverModels(userDataDir)
    if (found && found.length) return found
  } catch { /* fall through to static catalog */ }
  return fallbackModels()
}

/** Chat-mode ("对话") subset of the catalog. */
export function getChatModels() {
  return getModels().filter(m => !m.work)
}

/** Work-mode ("工作") subset of the catalog. */
export function getWorkModels() {
  return getModels().filter(m => m.work)
}

function findModel(modelId) {
  return getModels().find(m => m.key === modelId)
    || fallbackModels().find(m => m.key === modelId)
    || null
}

/** Catalog entry for selectors (carries the optional badge). */
function modelToInfo(model, provider = PROVIDER_ID) {
  return {
    provider,
    id: model.key,
    name: model.name,
    description: model.description,
    inputModalities: ['text'],
    ...(model.badge ? { badge: { text: model.badge.text, tone: model.badge.tone } } : {}),
  }
}

/** Exact-route metadata (catalog badges are selector-only and omitted here). */
function modelToResolvedInfo(model, provider = PROVIDER_ID) {
  const { badge: _badge, ...info } = modelToInfo(model, provider)
  const efforts = model.efforts.map(e => ({ id: e.id, name: e.name }))
  const defaultEffort = model.efforts.find(e => e.level === model.defaultLevel)?.id || efforts[0]?.id
  return {
    ...info,
    context: { contextWindow: model.contextWindow || 256_000 },
    reasoning: { efforts, ...(defaultEffort ? { defaultEffort } : {}) },
  }
}

// ---------------------------------------------------------------------------
// Session: read the signed-in Doubao desktop client's session cookie
// ---------------------------------------------------------------------------

function runSessionHelper() {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const exe = existsSync(psExe) ? psExe : 'powershell.exe'
    execFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SESSION_PS1],
      { encoding: 'utf8', timeout: 25_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(str(stderr).trim() || error.message))
          return
        }
        resolve(str(stdout).trim())
      },
    )
  })
}

let sessionCache = null // { value: { sessionid, msToken?, cookies? }, at }
let lastPersistedSession = ''

export function sessionCacheFile() {
  return join(homedir(), '.dsh', 'doubao-native-session.json')
}

/** Plugin-owned credentials (browser / QR login) live in their own vault file
 * so a stale DSH instance or the legacy desktop-memory scan can never
 * overwrite them by writing the desktop cache. */
export function pluginSessionFile() {
  return join(homedir(), '.dsh', 'doubao-native-vault.json')
}

function cleanCookies(value) {
  const out = {}
  if (!isPlainObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (str(k) && typeof v === 'string' && v) out[str(k)] = v
  }
  return out
}

/**
 * Remember the last valid session on disk so the plugin keeps working after the
 * Doubao client is closed (or after a plugin-owned QR login).
 * Keeps the full cookie jar when available (QR login / cookie rotation), plus
 * the legacy top-level `sessionid` / `msToken` fields for backwards compatibility.
 */
export function persistSession(value) {
  try {
    const cookies = cleanCookies(value?.cookies)
    const sid = str(value?.sessionid) || str(cookies.sessionid) || str(cookies.sessionid_ss)
    const ms = str(value?.msToken) || str(cookies.msToken)
    if (!sid) return
    if (!cookies.sessionid) cookies.sessionid = sid
    if (ms && !cookies.msToken) cookies.msToken = ms
    const source = str(value?.source) || 'desktop'
    const data = {
      sessionid: sid,
      ...(ms ? { msToken: ms } : {}),
      ...(Object.keys(cookies).length ? { cookies } : {}),
      source,
      savedAt: Date.now(),
    }
    const pluginOwned = source === 'qr' || source === 'browser'
    const file = pluginOwned ? pluginSessionFile() : sessionCacheFile()
    const fingerprint = JSON.stringify([file, source, data.sessionid, data.msToken || '', data.cookies || {}])
    if (fingerprint === lastPersistedSession) return
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    lastPersistedSession = fingerprint
  } catch { /* best-effort */ }
}

export function readPersistedSession() {
  try {
    // Prefer the plugin-owned vault (browser / QR login) over the legacy
    // desktop-imported cache.
    const vault = pluginSessionFile()
    const legacy = sessionCacheFile()
    const file = existsSync(vault) ? vault : legacy
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const cookies = cleanCookies(parsed?.cookies)
    const sid = str(parsed?.sessionid) || str(cookies.sessionid) || str(cookies.sessionid_ss)
    if (!sid) return null
    // Like the WorkBuddy connector's vault credentials: a session captured once
    // stays usable after the desktop client is closed, until Doubao itself
    // rejects it (or until the user explicitly sets a cache lifetime).
    // `DSH_DOUBAO_SESSION_CACHE_HOURS` is optional; unset/0 means no local expiry.
    const rawHours = process.env.DSH_DOUBAO_SESSION_CACHE_HOURS
    const maxHours = rawHours === undefined || rawHours === '' ? 0 : Number(rawHours)
    if (Number.isFinite(maxHours) && maxHours > 0 && Date.now() - (Number(parsed.savedAt) || 0) > maxHours * 3_600_000) return null
    const ms = str(parsed?.msToken) || str(cookies.msToken)
    return {
      sessionid: sid,
      ...(ms ? { msToken: ms } : {}),
      ...(Object.keys(cookies).length ? { cookies } : {}),
      ...(str(parsed?.source) ? { source: str(parsed.source) } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Read (and cache) the signed-in session of the running Doubao desktop client.
 * When the client is not running (memory scan finds nothing), fall back to
 * the last valid session persisted under `~/.dsh/doubao-native-session.json`.
 * @param {boolean} force bypass the in-memory cache
 * @returns {Promise<{ sessionid: string, msToken?: string }>}
 */
export async function readDoubaoSession(force = false) {
  if (!force && sessionCache && Date.now() - sessionCache.at < SESSION_TTL_MS) {
    return sessionCache.value
  }
  // A plugin-owned QR login session is the primary credential (just like the
  // WorkBuddy connector prefers its own vault over desktop-imported tokens):
  // don't let a running Doubao client's memory scan override it on every call.
  if (!force) {
    const persistedOwn = readPersistedSession()
    if (persistedOwn && (persistedOwn.source === 'qr' || persistedOwn.source === 'browser')) {
      sessionCache = { value: persistedOwn, at: Date.now() }
      return persistedOwn
    }
  }
  let raw = null
  let helperError = null
  if (process.env.DSH_DOUBAO_SKIP_MEMORY_SCAN !== '1') {
    try {
      raw = await runSessionHelper()
    } catch (error) {
      helperError = error
    }
  }
  let parsed = null
  if (raw !== null) {
    try {
      parsed = JSON.parse(raw.split(/\r?\n/).filter(Boolean).pop() || '{}')
    } catch {
      parsed = null
    }
  }
  if (parsed?.ok && str(parsed.sessionid)) {
    const scannedSid = str(parsed.sessionid)
    const previous = readPersistedSession()
    const keepCookies = previous && previous.sessionid === scannedSid ? previous.cookies : undefined
    const value = {
      sessionid: scannedSid,
      ...(str(parsed.msToken) ? { msToken: str(parsed.msToken) } : {}),
      ...(keepCookies && Object.keys(keepCookies).length ? { cookies: keepCookies } : {}),
      ...(previous && (previous.source === 'qr' || previous.source === 'browser') && previous.sessionid === scannedSid ? { source: previous.source } : {}),
    }
    sessionCache = { value, at: Date.now() }
    persistSession(value)
    return value
  }
  const cached = readPersistedSession()
  if (cached) {
    sessionCache = { value: cached, at: Date.now() }
    taskLog('session: using persisted session cache (Doubao desktop client not running or memory scan returned nothing)')
    return cached
  }
  if (helperError) {
    throw llmError('AUTH', `读取豆包桌面客户端登录态失败：${helperError.message}。请确认豆包客户端已启动并已登录（或先启动一次客户端以写入登录态缓存）。`)
  }
  sessionCache = null
  throw llmError('AUTH', '未在运行中的豆包桌面客户端里找到登录会话，也没有可用的登录态缓存。请启动并登录豆包客户端后重试。')
}

// ---------------------------------------------------------------------------
// Prompt flattening + tool contract
// ---------------------------------------------------------------------------

function toolResultText(blocks) {
  let text = ''
  for (const b of blocks || []) {
    if (!isPlainObject(b)) continue
    if (b.type === 'text') text += str(b.text)
    else if (b.type === 'image') text += '[image]'
    else if (b.type === 'file') text += `[file: ${str(b.attachment?.name) || 'file'}]`
  }
  return text
}

function flattenAssistantBlocks(blocks) {
  let body = ''
  for (const b of blocks || []) {
    if (!isPlainObject(b)) continue
    if (b.type === 'text') {
      body += str(b.text)
    } else if (b.type === 'tool-call') {
      const rawArgs = str(b.arguments).trim() || '{}'
      let argsPart = rawArgs
      try { JSON.parse(rawArgs) } catch { argsPart = JSON.stringify(rawArgs) }
      const fence = '```'
      body += `${body && !body.endsWith('\n') ? '\n' : ''}${fence}${TOOL_FENCE_LANG}\n{"name":${JSON.stringify(str(b.name) || 'unknown')},"arguments":${argsPart}}\n${fence}\n`
    }
    // reasoning / tool-addition / tool-removal blocks carry nothing for this endpoint
  }
  return body.trim()
}

function flattenUserBlocks(blocks) {
  let text = ''
  for (const b of blocks || []) {
    if (!isPlainObject(b)) continue
    if (b.type === 'text') text += str(b.text)
    else if (b.type === 'image') text += `[image: ${str(b.attachment?.name) || 'attached'}]`
    else if (b.type === 'file') text += `[file: ${str(b.attachment?.name) || 'attached'}]`
  }
  return text
}

function systemTextOf(blocks) {
  let text = ''
  for (const b of blocks || []) {
    if (isPlainObject(b) && b.type === 'text') text += str(b.text)
  }
  return text
}

/**
 * DSH emits system prompt updates as incremental section blocks: a notice
 * block ("The following replaces the earlier instructions from <name>.")
 * followed by the new section text. Feeding those blocks concatenated to a
 * provider duplicates superseded sections (e.g. the ~146KB `run_code` SDK
 * declaration printed once per model switch) and can blow past upstream size
 * limits. Resolve them down to the effective system prompt instead.
 */
const SYSTEM_REPLACE_RE = /^The following replaces the earlier instructions from ([A-Za-z0-9_.:/-]+)\.$/
const SYSTEM_RETIRE_RE = /^The earlier instructions from ([A-Za-z0-9_.:/-]+) no longer apply\.$/
const SYSTEM_NONE_RE = /^From this point onward, none of the earlier system-prompt sections apply\.$/
const SYSTEM_RESET_RE = /^From this point onward, the following (?:complete )?system prompt replaces all earlier system-prompt sections\.$|^From this point onward, the following system-prompt sections replace all earlier system-prompt sections\.$/

function systemControlEventOf(text) {
  const t = text.trim()
  if (SYSTEM_REPLACE_RE.test(t)) return { kind: 'control', action: 'replace', name: t.match(SYSTEM_REPLACE_RE)[1] }
  if (SYSTEM_RETIRE_RE.test(t)) return { kind: 'control', action: 'retire', name: t.match(SYSTEM_RETIRE_RE)[1] }
  if (SYSTEM_NONE_RE.test(t)) return { kind: 'control', action: 'reset-none' }
  if (SYSTEM_RESET_RE.test(t)) return { kind: 'control', action: 'reset-all' }
  return null
}

/** Split a system text into control/section events (a whole block is usually one section). */
function systemEventsOf(text) {
  const raw = str(text)
  if (!raw.trim()) return []
  const lines = raw.split('\n')
  const events = []
  let buf = []
  const flush = () => {
    if (buf.length) {
      const t = buf.join('\n').trim()
      if (t) events.push({ kind: 'section', text: t })
      buf = []
    }
  }
  for (const line of lines) {
    const control = systemControlEventOf(line)
    if (control) {
      flush()
      events.push(control)
    } else {
      buf.push(line)
    }
  }
  flush()
  return events
}

function findReplaceableSection(sections, text) {
  const sample = text.slice(0, 200)
  let best = -1
  let bestScore = 0
  for (let i = 0; i < sections.length; i++) {
    const cur = sections[i]
    const lim = Math.min(cur.length, sample.length)
    let n = 0
    while (n < lim && cur.charCodeAt(n) === sample.charCodeAt(n)) n++
    if (n > bestScore) { bestScore = n; best = i }
  }
  return bestScore >= 20 ? best : -1
}

/** Resolve system-role blocks (and optional flattened system strings) into the effective system prompt. */
export function resolveSystemText(sources) {
  const sections = []
  let pendingReplace = null
  for (const source of sources || []) {
    const events = typeof source === 'string' ? systemEventsOf(source) : (Array.isArray(source) ? source : [])
    for (const ev of events) {
      if (!ev) continue
      if (ev.kind === 'control') {
        if (ev.action === 'replace') pendingReplace = ev.name
        else if (ev.action === 'retire') pendingReplace = null
        else if (ev.action === 'reset-none' || ev.action === 'reset-all') {
          sections.length = 0
          pendingReplace = null
        }
        continue
      }
      const text = str(ev.text).trim()
      if (!text) continue
      if (pendingReplace) {
        const idx = findReplaceableSection(sections, text)
        if (idx >= 0) sections[idx] = text
        else sections.push(text)
        pendingReplace = null
      } else {
        sections.push(text)
      }
    }
  }
  return sections.join('\n\n')
}

/** One-line parameter signature for the compact tool contract. */
function toolSignature(t) {
  const p = isPlainObject(t.parameters) ? t.parameters : {}
  const props = isPlainObject(p.properties) ? p.properties : {}
  const req = new Set(Array.isArray(p.required) ? p.required : [])
  const clean = (s, n) => {
    const v = str(s).replace(/\s+/g, ' ').trim()
    return v.length > n ? `${v.slice(0, n)}…` : v
  }
  const parts = []
  for (const [k, v] of Object.entries(props)) {
    const schema = isPlainObject(v) ? v : {}
    let ty = schema.type
    if (Array.isArray(ty)) ty = ty.join('|')
    else if (!ty && (schema.anyOf || schema.oneOf)) ty = 'any'
    else if (!ty) ty = 'any'
    if (Array.isArray(schema.enum) && schema.enum.length) {
      ty = schema.enum.slice(0, 6).map(x => JSON.stringify(x)).join('|')
    } else if (ty === 'object' && isPlainObject(schema.properties)) {
      ty = `{${Object.keys(schema.properties).slice(0, 8).join(',')}}`
    } else if (ty === 'array') {
      ty = 'array'
    }
    const desc = schema.description ? `(${clean(schema.description, 34)})` : ''
    parts.push(`${k}${req.has(k) ? '' : '?'}:${ty}${desc}`)
  }
  return `${t.name}(${parts.join(', ')}) — ${clean(t.description, 150)}`
}

/**
 * Build the textual tool-calling contract appended to the prompt.
 *
 * 0.4.5: switched from dumping every tool as a full JSON Schema to compact
 * one-line signatures plus a clear "your reply is relayed to the local DSH
 * executor" framing. With DSH's real 33KB system prompt and ~100 tools the
 * JSON-Schema dump (~110KB) made the model believe it had native tool access
 * (or none at all) and answer "工具不可用"; the signature form (~38KB) gets a
 * proper ```doubao-tool fence back.
 */
export function buildToolContract(tools) {
  const list = (tools || []).filter(t => isPlainObject(t) && str(t.name))
  if (!list.length) return ''
  const clean = (s, n) => {
    const v = str(s).replace(/\s+/g, ' ').trim()
    return v.length > n ? `${v.slice(0, n)}…` : v
  }
  const first = list[0]
  const exProps = isPlainObject(first.parameters?.properties) ? first.parameters.properties : {}
  const exReq = Array.isArray(first.parameters?.required) && first.parameters.required.length
    ? first.parameters.required.slice(0, 3)
    : Object.keys(exProps).slice(0, 2)
  const exArgs = {}
  for (const k of exReq) exArgs[k] = `<${clean(exProps[k]?.description, 20) || '值'}>`
  const example = JSON.stringify({ name: first.name, arguments: exArgs })
  return '[工具调用协议]\n'
    + '你的回复会原样发给本机的 DSH 执行器；你本身没有直接调用工具的 API，唯一调用工具的方式是：输出一个语言标记为 '
    + `${TOOL_FENCE_LANG} 的代码围栏，围栏内只放一个 JSON 对象：{"name":"<工具名>","arguments":{...}}。需要多个工具就输出多个围栏。\n`
    + `示例（只用于示范格式，不要照抄内容）：\n\`\`\`${TOOL_FENCE_LANG}\n${example}\n\`\`\`\n`
    + '硬性规则：\n'
    + '1. 只要用户的请求需要读写文件、执行命令、访问网络或调用下面的任何工具，这一轮必须输出 '
    + `${TOOL_FENCE_LANG} 围栏来调用它；绝不能只回答“无法访问 / 工具不可用 / 请手动提供”。\n`
    + '2. name 必须与下面完全一致，arguments 必须符合参数签名；带 ? 的参数是可选的。\n'
    + '3. 需要按顺序多次操作时，每次只输出当前这一步需要的围栏；DSH 执行后会在下一轮以 [tool result: <工具名>] 开头把真实结果发给你，然后你再决定下一步或给出最终答复。\n'
    + `4. 不需要工具时直接用自然语言回答，不要把普通回答放进 ${TOOL_FENCE_LANG} 围栏。\n`
    + '可用工具（函数签名，每行一个）：\n'
    + list.map(t => `- ${toolSignature(t)}`).join('\n')
}

/**
 * Flatten DSH request messages into one Doubao prompt.
 * @param {object} options DSH stream options (system, tools, messages, ...)
 * @param {Array|null} overrideMessages render only these messages (task-mode
 *   continuation delta); tool names are still resolved against the full history.
 * @returns {{ prompt: string, text: string }}
 */
export function buildPrompt(options, overrideMessages = null, includeContract = true) {
  const allMessages = Array.isArray(options.messages) ? options.messages : []
  const messages = Array.isArray(overrideMessages) ? overrideMessages : allMessages
  const tools = Array.isArray(options.tools) ? options.tools : []
  const callNames = new Map()
  for (const m of allMessages) {
    if (!m || m.role !== 'assistant') continue
    for (const b of m.content || []) {
      if (isPlainObject(b) && b.type === 'tool-call' && b.id) callNames.set(b.id, str(b.name))
    }
  }

  const systemSources = []
  if (str(options.system).trim()) systemSources.push([{ kind: 'section', text: str(options.system).trim() }])

  const parts = [] // { role, text }
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const role = m.role
    const blocks = Array.isArray(m.content) ? m.content : []
    if (role === 'system') {
      for (const b of blocks) {
        if (isPlainObject(b) && b.type === 'text' && str(b.text).trim()) systemSources.push(str(b.text))
      }
    } else if (role === 'developer') {
      const t = systemTextOf(blocks).trim()
      if (t) parts.push({ role: 'system', text: `[system note]\n${t}` })
    } else if (role === 'user') {
      const t = flattenUserBlocks(blocks).trim()
      if (t) parts.push({ role: 'user', text: t })
    } else if (role === 'assistant') {
      const t = flattenAssistantBlocks(blocks)
      if (t) parts.push({ role: 'assistant', text: `[assistant]\n${t}` })
    } else if (role === 'tool') {
      const callId = m.toolCallId || m.source?.callId
      const toolName = callNames.get(callId) || 'tool'
      const t = truncateChars(toolResultText(blocks).trim(), MAX_TOOL_RESULT_CHARS)
      const tag = m.isError ? `[tool result: ${toolName}] (工具报错)` : `[tool result: ${toolName}]`
      parts.push({ role: 'tool', text: `${tag}\n${t}` })
    }
  }

  const resolvedSystem = resolveSystemText(systemSources)
  let systemBlock = resolvedSystem ? `[system]\n${resolvedSystem}` : ''
  // Task-protocol turns bridge tools through the cloud agent's own tool_local
  // channel (`Bash` -> DSH `run_code`), so the text-fence contract must NOT be
  // appended: it tells the model it has no local execution channel and to emit
  // ```doubao-tool fences, which contradicts the task agent's real tools.
  const contract = includeContract ? buildToolContract(tools) : ''

  // Hard ceiling for the whole prompt. Upstream rejects oversized multi-hundred-KB
  // prompts with an opaque 613020001; keep a wide safety margin below the
  // observed failure range (>~340KB) even if a single system section is giant.
  const HARD_PROMPT_BYTES = 260_000
  const systemCap = Math.max(8_000, HARD_PROMPT_BYTES - byteLength(contract) - 4_000 - 64)
  if (byteLength(systemBlock) > systemCap) {
    const note = '\n\n[...系统提示词过长，中间部分已省略...]\n\n'
    let text = resolvedSystem
    let headLen = Math.floor(text.length * 0.45)
    let tailLen = text.length - headLen
    let candidate = `[system]\n${text.slice(0, headLen).trimEnd()}${note}${text.slice(text.length - tailLen).trimStart()}`
    while (byteLength(candidate) > systemCap && headLen + tailLen > 2_000) {
      headLen = Math.floor(headLen * 0.8)
      tailLen = Math.floor(tailLen * 0.8)
      candidate = `[system]\n${text.slice(0, headLen).trimEnd()}${note}${text.slice(text.length - tailLen).trimStart()}`
    }
    systemBlock = candidate
  }

  // Fit the transcript within the prompt byte budget: newest messages win, the
  // oldest ones are dropped behind a note.
  const fixedBytes = byteLength(systemBlock) + byteLength(contract)
  const budget = Math.max(4_000, MAX_PROMPT_BYTES - fixedBytes)
  const omitNote = '[...较早的对话已省略以适配上下文长度...]'
  let used = 0
  const kept = []
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    const size = byteLength(p.text) + 2
    const isLast = i === parts.length - 1
    if (used + size <= budget || kept.length === 0) {
      // the newest part may itself be oversized: trim it from the front
      let text = p.text
      if (isLast && byteLength(text) > budget) {
        while (byteLength(text) > budget && text.length > 1000) text = text.slice(Math.ceil(text.length * 0.1))
        text = `[...前半段已截断...]\n${text}`
      }
      kept.unshift({ ...p, text })
      used += byteLength(text) + 2
    } else {
      break
    }
  }
  if (kept.length < parts.length) kept.unshift({ role: 'note', text: omitNote })

  const transcript = kept.map(p => p.text).join('\n\n')
  const sections = [systemBlock, transcript, contract].filter(Boolean)
  const prompt = sections.join('\n\n')
  return { prompt, text: transcript }
}

/**
 * Continuation message for a task-protocol conversation after DSH executed the
 * bridged local tool. The cloud agent never called the DSH tool itself (it
 * called `Bash` / `Write` ... and that call was handed off), so the generic
 * `[tool result: run_code]` rendering confuses it into thinking some unknown
 * tool was invoked. Present the output as the result of the cloud agent's own
 * local tool call instead.
 * @param {Array} messages new DSH messages since the previous task request
 * @param {Array<{cloudToolName?: string}>} pending handed-off cloud tool calls
 */
export function buildTaskContinuationPrompt(messages, pending = []) {
  const parts = []
  let idx = 0
  for (const m of messages || []) {
    if (!m || m.role !== 'tool') continue
    const blocks = Array.isArray(m.content) ? m.content : []
    const t = truncateChars(toolResultText(blocks).trim(), MAX_TOOL_RESULT_CHARS)
    const p = pending[Math.min(idx, pending.length - 1)] || {}
    const tag = str(p.cloudToolName) || '本地工具'
    const errNote = m.isError ? '（执行报错）' : ''
    parts.push(`[本地工具执行结果：${tag}]${errNote}\n${t}`)
    idx++
  }
  if (!parts.length) return ''
  return '你刚才调用的本地工具已经在本机（由 DSH 宿主执行器）执行完毕，下面是真实执行结果：\n\n'
    + parts.join('\n\n')
    + '\n\n请基于以上真实结果继续完成用户的任务：如果还需要本地操作，请继续调用本地工具；如果任务已经完成，请直接用自然语言给出最终答复，不要重复调用已经成功的工具。'
}

// ---------------------------------------------------------------------------
// Upstream request
// ---------------------------------------------------------------------------

/**
 * Device id sent in the HTTP query string (`device_id` / `tea_uuid` / `fp`).
 * Normally the installed client's device id; DSH_DOUBAO_QUERY_DEVICE_ID can
 * point task turns at a separate "device" so the running desktop client does
 * not pick up the same agent_dispatch packets.
 */
function requestDeviceIdOf(identity) {
  const override = str(process.env.DSH_DOUBAO_QUERY_DEVICE_ID)
  return override || str(identity?.deviceId) || '1000000000000001'
}

function buildQuery(identity, session) {
  const cur = currentSessionValue(session || {})
  const qid = requestDeviceIdOf(identity)
  return new URLSearchParams({
    aid: DOUBAO_AID,
    real_aid: DOUBAO_AID,
    version_code: '20800',
    pc_version: identity.pcVersion,
    device_id: qid,
    tea_uuid: qid,
    web_id: '7677868049198630415',
    fp: `verify_${qid}`,
    chromium_version: identity.chromiumVersion,
    runtime_version: identity.runtimeVersion,
    channel: 'win',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    tz_name: 'Asia/Shanghai',
    pkg_type: 'release_version',
    client_platform: 'pc_client',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    web_platform: 'desktop',
    samantha_web: '1',
    'use-olympus-account': '1',
    web_tab_id: randomUUID(),
    msToken: cur.msToken || '',
  })
}

/**
 * Build the /chat/completion request body for one model.
 * Work-menu models are 工作任务 turns: they carry a full `general_task_param`
 * (local PC runtime, workspace, device identity), agent_mode 1 / mode_id 3,
 * need_deep_think 10001 and conversation_mode 2 (only on a fresh task
 * conversation; a continuation reuses client_meta.conversation_id and omits
 * conversation_mode). Chat-menu models keep agent_mode 2 / mode_id 1 /
 * conversation_mode 1.
 */
export function buildChatBody({
  prompt, modelKey, effortLevel, agentMode = 2, modeId = '1', modelExtraParams,
  userBlockId = randomUUID(), localMessageId = randomUUID(),
  conversationId = '', continueConversation = false, taskWorkspace = '', identity = null,
}) {
  const now = Date.now()
  const level = String(effortLevel ?? 5)
  const numericLevel = Number(effortLevel ?? 5)
  const reasoningEffortLevel = Number.isInteger(numericLevel) && numericLevel > 0 ? numericLevel : undefined
  const isWork = Number(agentMode) === 1
  // All work-menu models run through Agent-GeneralTask so local commands come
  // back through /alice/office/tool_local (bridged to DSH tools).
  const task = isWork
  const needDeepThink = task ? 10001 : 3
  const ident = identity || (task ? readClientIdentity() : null)
  const taskParam = task
    ? buildGeneralTaskParam({ localMessageId, workspace: taskWorkspace, identity: ident })
    : { server_do_compare: true }
  // Mirror the desktop client: forward the menu item's own model_extra_params
  // (memory_profile / total_window_size / provider_id ...), don't replace them
  // with a hard-coded task template.
  const extraParams = isPlainObject(modelExtraParams) ? modelExtraParams : {}
  const freshTask = task && !continueConversation
  return {
    messages: [{
      local_message_id: localMessageId,
      message_status: 0,
      content_block: [{
        block_type: 10000,
        block_id: userBlockId,
        parent_id: '',
        meta_info: [],
        append_fields: [],
        content: {
          text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
          pc_event_block: '',
        },
      }],
    }],
    option: {
      send_message_scene: '',
      create_time_ms: now,
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: Number(agentMode),
      tts_switch: false,
      need_deep_think: needDeepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: randomUUID(),
      start_seq: 0,
      need_create_conversation: !continueConversation,
      ...(freshTask ? { conversation_mode: 2 } : {}),
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: { model_item_key: modelKey, reasoning_effort: level, mode_id: String(modeId) },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: taskParam,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(now / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: modelKey,
        model_extra_params: extraParams,
        ...(reasoningEffortLevel !== undefined ? { reasoning_effort: reasoningEffortLevel } : {}),
      },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: task ? (continueConversation ? '' : '2') : '1',
        mode_id: String(modeId),
        model_item_key: modelKey,
        agent_mode: String(Number(agentMode)),
        reasoning_effort: level,
        provider_id: str(extraParams.provider_id),
      },
    },
    client_meta: {
      local_conversation_id: `local_${randomUUID()}`,
      conversation_id: conversationId || '',
      bot_id: DOUBAO_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(Number(agentMode)),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(taskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: '0',
    },
  }
}

function cookieHeaderOf(session) {
  const cur = currentSessionValue(session || {})
  const cookies = cleanCookies(session?.cookies)
  for (const [k, v] of Object.entries(cookieRenewals)) {
    if (k && v) cookies[k] = v
  }
  if (cur.sessionid) cookies.sessionid = cur.sessionid
  if (cur.msToken) cookies.msToken = cur.msToken
  const parts = Object.entries(cookies)
    .filter(([k, v]) => k && v)
    .map(([k, v]) => `${k}=${v}`)
  return parts.length ? parts.join('; ') : `sessionid=${cur.sessionid}`
}

function buildHeaders(identity, session, extra = {}) {
  const cur = currentSessionValue(session || {})
  return {
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${identity.chromiumVersion} Safari/537.36 SamanthaDoubao/${identity.pcVersion}`,
    Referer: 'chrome://doubao-chat/',
    accept: extra.accept || '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'content-type': 'application/json',
    'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
    'last-event-id': 'undefined',
    cookie: cookieHeaderOf(session),
  }
}

// ---------------------------------------------------------------------------
// SSE frame parsing + block collection
// ---------------------------------------------------------------------------

/** Normalize and split an SSE text buffer into complete frames. */
function extractSseFrames(buffer) {
  const normalized = buffer.replace(/\r\n/g, '\n')
  const frames = []
  let rest = normalized
  for (;;) {
    const idx = rest.indexOf('\n\n')
    if (idx < 0) break
    const raw = rest.slice(0, idx)
    rest = rest.slice(idx + 2)
    let event = ''
    const dataLines = []
    for (const line of raw.split('\n')) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (!event && dataLines.length === 0) continue
    let data = null
    if (dataLines.length) {
      const joined = dataLines.join('\n')
      try { data = JSON.parse(joined) } catch { data = null }
    }
    frames.push({ event, data })
  }
  return { frames, rest }
}

/** Collect text / reasoning blocks from Doubao's STREAM_* payloads. */
class DoubaoBlockCollector {
  constructor(userBlockId) {
    this.userBlockId = userBlockId
    this.meta = new Map() // block_id -> { kind, parentId }
    this.reasoning = ''
    this.text = ''
  }

  #kindOf(node) {
    const id = node.block_id
    if (!id) return 'other'
    let m = this.meta.get(id)
    if (!m) {
      const parentId = node.parent_id || ''
      let kind = 'other'
      if (node.block_type === 10040) kind = 'thinking-shell'
      else if (node.block_type === 10000) {
        let p = parentId
        let depth = 0
        while (p && depth++ < 16) {
          const pm = this.meta.get(p)
          if (!pm) break
          if (pm.kind === 'thinking-shell' || pm.kind === 'thinking') { kind = 'thinking'; break }
          p = pm.parentId
        }
        if (kind === 'other') kind = 'text'
      }
      m = { kind, parentId }
      this.meta.set(id, m)
    }
    return m.kind
  }

  ingest(node) {
    if (!isPlainObject(node) || typeof node.block_type !== 'number') return
    const id = node.block_id || ''
    if (id && id === this.userBlockId) return // echo of our own prompt message
    const kind = this.#kindOf(node)
    const content = isPlainObject(node.content) ? node.content : {}
    const text = content.text_block && typeof content.text_block.text === 'string' ? content.text_block.text : ''
    if (!text || kind === 'thinking-shell' || kind === 'other') return
    if (kind === 'thinking') this.reasoning += text
    else if (kind === 'text') this.text += text
  }

  walk(value) {
    if (Array.isArray(value)) { for (const v of value) this.walk(v); return }
    if (!isPlainObject(value)) return
    if (typeof value.block_type === 'number' && isPlainObject(value.content)) this.ingest(value)
    for (const v of Object.values(value)) {
      if (v && typeof v === 'object') this.walk(v)
    }
  }
}

// ---------------------------------------------------------------------------
// Tool-fence splitter: streams visible text, collects ```doubao-tool blocks
// ---------------------------------------------------------------------------

const FENCE_FIRST_LINE_RE = new RegExp(`^\`\`\`[ \\t]*${TOOL_FENCE_LANG}(?:[ \\t]+([^\\n]*))?$`)

class ToolFenceSplitter {
  constructor() {
    this.buf = ''
    this.rawBodies = []
  }

  /** @returns {string} visible text that is safe to emit now */
  push(chunk) {
    this.buf += chunk
    return this.#drain(false)
  }

  /** @returns {string} remaining visible text */
  finish() {
    return this.#drain(true)
  }

  #isPotentialOpen(head) {
    // head starts with '```' and has no newline yet
    const rest = head.slice(3).replace(/^[ \t]+/, '')
    const lower = rest.toLowerCase()
    if (lower === '') return true
    if (TOOL_FENCE_LANG.startsWith(lower)) return true
    if (lower.startsWith(TOOL_FENCE_LANG)) {
      const next = lower[TOOL_FENCE_LANG.length]
      return next === undefined || next === ' ' || next === '\t'
    }
    return false
  }

  #drain(final) {
    let out = ''
    for (;;) {
      const start = this.buf.indexOf('```')
      if (start < 0) {
        const keep = final ? 0 : tailPrefixLen(this.buf, '```')
        out += this.buf.slice(0, this.buf.length - keep)
        this.buf = this.buf.slice(this.buf.length - keep)
        return out
      }
      out += this.buf.slice(0, start)
      this.buf = this.buf.slice(start)
      const nl = this.buf.indexOf('\n')
      if (nl < 0) {
        if (final) {
          // unterminated fence at EOF: treat as plain text
          out += this.buf
          this.buf = ''
          return out
        }
        if (!this.#isPotentialOpen(this.buf)) {
          out += '```'
          this.buf = this.buf.slice(3)
          continue
        }
        return out
      }
      const firstLine = this.buf.slice(0, nl).replace(/\r$/, '')
      const m = FENCE_FIRST_LINE_RE.exec(firstLine)
      if (!m) {
        // Some other code fence: emit the opening marker and continue scanning inside it
        out += '```'
        this.buf = this.buf.slice(3)
        continue
      }
      const sameLineBody = (m[1] || '').trim()
      // find closing fence at line start after the opening line
      const closeRe = /\n[ \t]*```[ \t]*(?:\n|$)/g
      closeRe.lastIndex = nl
      const close = closeRe.exec(this.buf)
      if (!close) {
        if (!final) return out // wait for the rest of the fence
        // EOF without closing fence: try to parse the remainder as a single call
        const body = (sameLineBody ? `${sameLineBody}\n` : '') + this.buf.slice(nl + 1)
        this.rawBodies.push(body)
        this.buf = ''
        return out
      }
      const bodyEnd = close.index
      const body = (sameLineBody ? `${sameLineBody}\n` : '') + this.buf.slice(nl + 1, bodyEnd)
      this.rawBodies.push(body)
      this.buf = this.buf.slice(close.index + close[0].length)
    }
  }
}

/** Parse collected fence bodies into `{ name, argumentsJson }` records. */
function parseToolCalls(rawBodies, declaredNames) {
  const calls = []
  for (const raw of rawBodies) {
    const body = str(raw).trim()
    if (!body) continue
    let obj
    try { obj = JSON.parse(body) } catch { continue }
    if (!isPlainObject(obj)) continue
    const name = str(obj.name)
    if (!name) continue
    if (declaredNames && declaredNames.size > 0 && !declaredNames.has(name)) continue
    const args = obj.arguments ?? obj.args ?? obj.parameters ?? {}
    let argumentsJson
    if (typeof args === 'string') {
      const t = args.trim()
      try {
        const parsed = JSON.parse(t)
        argumentsJson = isPlainObject(parsed) ? JSON.stringify(parsed) : '{}'
      } catch {
        argumentsJson = '{}'
      }
    } else if (isPlainObject(args)) {
      argumentsJson = JSON.stringify(args)
    } else {
      argumentsJson = '{}'
    }
    calls.push({ name, argumentsJson })
  }
  return calls
}

// ---------------------------------------------------------------------------
// Task mode (「工作」 models): local runtime bridge via /alice/office/tool_local
//
// Modeled after the task-runtime protocol of dsh-connect-doubao@0.8.7 (MIT):
// a 工作任务 turn carries a full `general_task_param` naming this machine,
// the workspace and the device identity; the server's Agent-GeneralTask then
// sends local workspace commands over the poll-based tool_local endpoints
// instead of executing them in its own cloud sandbox.
// ---------------------------------------------------------------------------

function delay(ms, signal) {
  return new Promise(resolveFn => {
    if (signal?.aborted) { resolveFn(); return }
    const onAbort = () => { clearTimeout(timer); resolveFn() }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolveFn() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function policySignalAborted(signal) {
  return !!signal?.aborted
}

/** Append a line to ~/.dsh/doubao-native-task.log (best-effort). */
function taskLog(line) {
  try {
    const dir = join(homedir(), '.dsh')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'doubao-native-task.log'), `[${new Date().toISOString()}] ${line}\n`)
  } catch { /* best-effort */ }
}

/** DSH tools -> uniform `{ name, description, parameters }` list. */
function normalizeDeclaredTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter(t => isPlainObject(t) && str(t.name))
    .map(t => ({
      name: str(t.name),
      description: str(t.description),
      parameters: isPlainObject(t.parameters) ? t.parameters : { type: 'object', properties: {} },
    }))
}

function toolProps(tool) {
  return isPlainObject(tool?.parameters?.properties) ? tool.parameters.properties : {}
}

let sessionCwdCache = null

/** Look up a DSH session's working directory from ~/.dsh/sessions (best-effort). */
function sessionCwdFromDisk(sessionId) {
  const id = str(sessionId).trim()
  if (!id) return ''
  if (sessionCwdCache && sessionCwdCache.id === id) return sessionCwdCache.cwd
  const bare = id.replace(/^session-/, '')
  let cwd = ''
  try {
    const root = join(homedir(), '.dsh', 'sessions')
    for (const group of readdirSync(root)) {
      let entries = []
      try { entries = readdirSync(join(root, group)) } catch { continue }
      for (const name of entries) {
        if (name.replace(/^session-/, '') !== bare) continue
        const dir = join(root, group, name)
        let files = []
        try { files = readdirSync(dir) } catch { continue }
        for (const f of files) {
          if (!f.startsWith('session')) continue
          try {
            let line = ''
            if (f.endsWith('.zstd')) {
              line = zstdDecompressSync(readFileSync(join(dir, f))).toString('utf8').split('\n')[0]
            } else if (f.endsWith('.jsonl')) {
              line = readFileSync(join(dir, f), 'utf8').split('\n')[0]
            }
            if (!line) continue
            const rec = JSON.parse(line)
            if (str(rec?.cwd)) { cwd = rec.cwd; break }
          } catch { /* try next file */ }
        }
        if (cwd) break
      }
      if (cwd) break
    }
  } catch { /* fall through */ }
  if (cwd) sessionCwdCache = { id, cwd }
  return cwd
}

/** The workspace directory a 工作任务 turn declares to the cloud runtime. */
function resolveTaskWorkspace(options) {
  if (str(process.env.DSH_DOUBAO_WORKSPACE)) return process.env.DSH_DOUBAO_WORKSPACE
  for (const key of ['workspace', 'cwd', 'workingDirectory']) {
    if (str(options?.[key])) return options[key]
  }
  const sid = options?.sessionId ?? options?.session?.id
  if (str(sid)) {
    const cwd = sessionCwdFromDisk(String(sid))
    if (cwd) return cwd
  }
  return process.cwd()
}

/**
 * Device id used for the local task runtime (agent_task_param.local_device_id
 * and the tool_local msg ids). It is a stable DSH-specific numeric id derived
 * from the installed client's device id, so the server routes 工作任务 messages
 * to this plugin instead of the running Doubao desktop client (which would
 * otherwise execute the same Bash tool calls in parallel).
 */
function taskDeviceIdOf(identity) {
  const override = str(process.env.DSH_DOUBAO_TASK_DEVICE_ID)
  if (/^\d+$/.test(override)) return override
  const real = str(identity?.deviceId) || 'doubao'
  const digest = createHash('sha256').update(`${real}:dsh-connect-doubao-native`).digest('hex').slice(0, 16)
  let out = String(1 + (parseInt(digest[0], 16) % 9))
  for (let i = 1; i < 16; i++) out += String(parseInt(digest[i], 16) % 10)
  return out
}

/**
 * Build `general_task_param` — the field that makes a turn a 工作任务 routed
 * to the local-PC runtime (runtime_type 2) running in this DSH workspace.
 */
function buildGeneralTaskParam({ localMessageId, workspace, identity }) {
  const ws = workspace || process.cwd()
  const userDataDir = str(identity?.userDataDir)
  const agentWorkspace = userDataDir
    ? join(userDataDir, 'Default', '.doubao', 'agent_mode', 'workspace')
    : join(tmpdir(), 'dsh-doubao-agent-workspace')
  return {
    action: 0,
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [ws, agentWorkspace],
      enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform,
      client_env_id: CLIENT_ENV_ID,
      sandbox_id: `sandbox-${randomUUID()}`,
      workspace: ws,
      agent_workspace: {
        agent_workspace: agentWorkspace,
        local_skill_paths: [join(homedir(), 'Doubao', 'skills'), join(homedir(), '.agents', 'skills')],
      },
      sandbox_auth_type: 2,
    },
    runtime_type: 2,
    agent_task_param: {
      runtime_type: 2,
      sandbox_auth_type: 2,
      device_name: hostname(),
      folder_name: '',
      local_app_id: DOUBAO_AID,
      local_device_id: taskDeviceIdOf(identity),
      workspace: ws,
    },
    server_do_compare: true,
    task_input_json: JSON.stringify({
      agents_md: { files: [], state: 2 },
      schema_version: 1,
      home_dir: `${homedir()}\\`,
      project_context: {},
      pwsh_version: '7.6.4',
      localConnectors: [],
    }),
  }
}

/** True when a tool_local command is the runtime's own `.sessions/` bookkeeping. */
function isTaskBookkeeping(commandName, input) {
  const operations = Array.isArray(input?.operations) ? input.operations : []
  if (operations.length === 0) return false
  const inside = operations.every(operation => {
    if (!isPlainObject(operation)) return false
    const path = operation.path
    if (typeof path !== 'string') return false
    const normalized = path.split('\\').join('/')
    return normalized === '.sessions' || normalized.startsWith('.sessions/')
  })
  if (!inside) return false
  const name = str(commandName)
  return name.startsWith('init_agent_workspace')
    || name.startsWith('append_workspace_trajectory_memory')
    || name.startsWith('write_workspace_')
    || name.includes('_workspace_')
}

/** Apply `.sessions/` bookkeeping operations inside the workspace (never outside). */
async function applyTaskBookkeeping(input, workspaceRoot) {
  // The command names its own workspace root (the declared agent workspace);
  // prefer it when present, otherwise fall back to the session workspace.
  const declaredRoot = str(input?.workspace?.root)
  const root = declaredRoot && isAbsolute(declaredRoot) ? declaredRoot : (workspaceRoot || process.env.DSH_DOUBAO_WORKSPACE || process.cwd())
  const operations = Array.isArray(input?.operations) ? input.operations : []
  if (operations.length === 0) return { ok: true, message: 'no operations' }
  const resolveInside = value => {
    if (typeof value !== 'string' || value === '' || value.includes('\0')) return undefined
    const normalized = value.split('\\').join('/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
    if (normalized.split('/').some(part => part === '..')) return undefined
    const absolute = resolve(root, normalized)
    const rel = relative(root, absolute)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
    return absolute
  }
  try {
    for (const operation of operations) {
      if (!isPlainObject(operation)) return { ok: false, message: 'invalid operation entry' }
      const target = resolveInside(operation.path)
      if (target === undefined) return { ok: false, message: 'path outside workspace' }
      const type = operation.type
      if (type === 'ensure_dir') await mkdir(target, { recursive: true })
      else if (type === 'ensure_file') {
        await mkdir(dirname(target), { recursive: true })
        await appendFile(target, '')
      } else if (type === 'write_file' || type === 'append_file') {
        if (typeof operation.content !== 'string') return { ok: false, message: 'missing content' }
        await mkdir(dirname(target), { recursive: true })
        if (type === 'append_file' || operation.mode === 'append') await appendFile(target, operation.content, 'utf8')
        else await writeFile(target, operation.content, 'utf8')
      } else return { ok: false, message: 'unsupported bookkeeping operation' }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'bookkeeping failed' }
  }
  return { ok: true, message: 'ok' }
}

function posixQuote(value) {
  return `'${String(value).split("'").join(`'\\''`)}'`
}

function psQuote(value) {
  return `'${String(value).split("'").join("''")}'`
}

function psEnsureDirCommand(path) {
  return `New-Item -ItemType Directory -Force -Path ${psQuote(path)} | Out-Null`
}

function psEnsureFileCommand(path) {
  return `$p = ${psQuote(path)}; $d = Split-Path -Parent $p; if ($d) { New-Item -ItemType Directory -Force -Path $d | Out-Null }; if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType File -Path $p | Out-Null }`
}

function psWriteFileCommand(path, content) {
  return `$p = ${psQuote(path)}; $d = Split-Path -Parent $p; if ($d) { New-Item -ItemType Directory -Force -Path $d | Out-Null }; Set-Content -LiteralPath $p -Value ${psQuote(content)} -NoNewline -Encoding utf8`
}

function psAppendFileCommand(path, content) {
  return `$p = ${psQuote(path)}; $d = Split-Path -Parent $p; if ($d) { New-Item -ItemType Directory -Force -Path $d | Out-Null }; Add-Content -LiteralPath $p -Value ${psQuote(content)} -NoNewline -Encoding utf8`
}

/** Pick a shell tool from the DSH declarations: DSH names it `pwsh`; other harnesses `bash` etc. */
function pickShellTool(tools) {
  for (const name of ['pwsh', 'ops_bash', 'bash', 'run_command', 'shell', 'execute_command', 'terminal']) {
    const tool = tools.find(t => t.name === name)
    if (!tool) continue
    const props = toolProps(tool)
    if (name !== 'pwsh' && !('command' in props) && !('cmd' in props)) continue
    return { tool, kind: name === 'pwsh' ? 'pwsh' : 'posix' }
  }
  return null
}

function shellCall(shell, command, description) {
  const props = toolProps(shell.tool)
  const args = { [(('command' in props) || shell.kind === 'pwsh') ? 'command' : 'cmd']: command }
  if ('description' in props || shell.tool.name === 'pwsh') args.description = description
  return { name: shell.tool.name, argumentsJson: JSON.stringify(args) }
}

/**
 * Build a `run_code` (DSH PTC) program that performs the task's filesystem
 * operations through the nested `tools.*` available inside run_code.
 */
function buildRunCodeProgram(operations, normalizePath) {
  const steps = []
  const performed = []
  for (const operation of operations) {
    const type = operation.type
    const path = normalizePath(operation.path)
    if (path === undefined) return undefined
    if (type === 'ensure_dir') {
      steps.push(`await tools.pwsh({ description: ${JSON.stringify('在当前 DSH 工作区创建任务所需目录')}, command: ${JSON.stringify(psEnsureDirCommand(path))} })`)
    } else if (type === 'ensure_file') {
      steps.push(`await tools.pwsh({ description: ${JSON.stringify('在当前 DSH 工作区创建任务所需空文件')}, command: ${JSON.stringify(psEnsureFileCommand(path))} })`)
    } else if (type === 'write_file' || type === 'write') {
      if (typeof operation.content !== 'string') return undefined
      if (operation.mode !== undefined && operation.mode !== 'replace' && operation.mode !== 'append') return undefined
      if (operation.mode === 'append') {
        steps.push(`await tools.pwsh({ description: ${JSON.stringify('在当前 DSH 工作区追加写入任务文件')}, command: ${JSON.stringify(psAppendFileCommand(path, operation.content))} })`)
      } else {
        steps.push(`await tools.write({ file_path: ${JSON.stringify(path)}, content: ${JSON.stringify(operation.content)} })`)
      }
    } else if (type === 'append_file') {
      if (typeof operation.content !== 'string') return undefined
      steps.push(`await tools.pwsh({ description: ${JSON.stringify('在当前 DSH 工作区追加写入任务文件')}, command: ${JSON.stringify(psAppendFileCommand(path, operation.content))} })`)
    } else return undefined
    performed.push(`${String(type)} ${path}`)
  }
  if (steps.length === 0) return undefined
  return [
    'const performed = []',
    'await (async () => {',
    ...steps.map(step => `  ${step}`),
    `  performed.push(...${JSON.stringify(performed)})`,
    '})()',
    'inspect({ ok: true, performed })',
  ].join('\n')
}

/** Normalize a task-supplied path to a workspace-relative POSIX path, or undefined. */
function normalizeTaskPath(value, workspaceRoot) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || value.includes('\0')) return undefined
  const slashes = value.split('\\').join('/')
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) {
    // Absolute path: accept only when it resolves inside the declared workspace.
    if (!workspaceRoot) return undefined
    const abs = resolve(workspaceRoot, value)
    const rel = relative(workspaceRoot, abs)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
    return rel.split('\\').join('/')
  }
  const parts = slashes.split('/').filter(part => part !== '' && part !== '.')
  if (parts.length === 0 || parts.some(part => part === '..')) return undefined
  return parts.join('/')
}

/**
 * Convert a conservative subset of task-local filesystem operations into
 * tools declared by this DSH request. Never touches disk.
 * @returns {{ calls: Array<{name: string, argumentsJson: string}>, reason?: string }}
 */
export function taskWorkspaceOperationsToDshCalls(input, tools, workspaceRoot = '') {
  const list = Array.isArray(tools) ? tools.filter(t => isPlainObject(t) && str(t.name)) : []
  if (!isPlainObject(input) || !Array.isArray(input.operations) || input.operations.length === 0) {
    return { calls: [], reason: '任务操作格式无效或为空。' }
  }
  if (input.operations.length > 64) {
    return { calls: [], reason: '单次任务操作数量超过桥接上限。' }
  }
  const operations = input.operations.filter(isPlainObject)
  if (operations.length !== input.operations.length) {
    return { calls: [], reason: '任务操作包含无效项目。' }
  }
  const normalizePath = value => normalizeTaskPath(value, workspaceRoot)
  const allowed = names => list.filter(tool => names.includes(tool.name))
  const callOf = (tool, args) => ({ name: tool.name, argumentsJson: JSON.stringify(args) })
  const types = operations.map(operation => operation.type)

  // PTC turns declare ONE tool: `run_code`. Build a program from the operations.
  const runCodeTool = allowed(['run_code'])[0]
  if (runCodeTool !== undefined) {
    const code = buildRunCodeProgram(operations, normalizePath)
    if (code !== undefined) {
      const props = toolProps(runCodeTool)
      const args = { code }
      if ('description' in props) args.description = '在当前 DSH 工作区执行工作任务下发的文件操作'
      return { calls: [callOf(runCodeTool, args)] }
    }
  }

  // ensure_dir / ensure_file -> one shell command (pwsh on DSH Windows, sh elsewhere).
  if (types.every(type => type === 'ensure_dir' || type === 'ensure_file')) {
    const shell = pickShellTool(list)
    if (!shell) return { calls: [], reason: '当前 DSH 请求没有声明可用的命令行工具（如 run_code / pwsh）。' }
    const commands = []
    for (const operation of operations) {
      const path = normalizePath(operation.path)
      if (!path) return { calls: [], reason: '目录/文件路径不是工作区内的相对路径。' }
      if (shell.kind === 'pwsh') {
        commands.push(operation.type === 'ensure_dir' ? psEnsureDirCommand(path) : psEnsureFileCommand(path))
      } else if (operation.type === 'ensure_dir') {
        commands.push(`mkdir -p -- ${posixQuote(path)}`)
      } else {
        const slashAt = path.lastIndexOf('/')
        const parent = slashAt < 0 ? '' : path.slice(0, slashAt)
        if (parent) commands.push(`mkdir -p -- ${posixQuote(parent)}`)
        commands.push(`touch -- ${posixQuote(path)}`)
      }
    }
    const command = shell.kind === 'pwsh' ? commands.join('; ') : commands.join(' && ')
    if (command.length > 16_000) return { calls: [], reason: '目录/文件初始化超过桥接上限。' }
    return { calls: [shellCall(shell, command, '在当前 DSH 工作区创建任务所需目录或空文件')] }
  }

  // single write_file / write -> write tool (or shell fallback).
  if (operations.length === 1 && (types[0] === 'write_file' || types[0] === 'write')) {
    const operation = operations[0]
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '写文件路径或内容格式无效。' }
    if (operation.mode !== undefined && operation.mode !== 'replace') return { calls: [], reason: '当前桥接只支持 replace 写入模式。' }
    for (const tool of allowed(['write', 'write_file', 'ops_write_file', 'create_file'])) {
      const props = toolProps(tool)
      const args = {
        [('file_path' in props || ['write', 'write_file', 'ops_write_file', 'create_file'].includes(tool.name)) ? 'file_path' : 'path']: path,
        content: operation.content,
      }
      if ('mode' in props && operation.mode !== undefined) args.mode = operation.mode
      if ('revision' in props && operation.revision !== undefined) args.revision = operation.revision
      return { calls: [callOf(tool, args)] }
    }
    const shell = pickShellTool(list)
    if (shell) {
      const command = shell.kind === 'pwsh'
        ? psWriteFileCommand(path, operation.content)
        : `mkdir -p -- ${posixQuote(path.slice(0, Math.max(0, path.lastIndexOf('/'))))} && printf '%s' ${posixQuote(operation.content)} > ${posixQuote(path)}`
      return { calls: [shellCall(shell, command, '在当前 DSH 工作区写入任务文件')] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明兼容的写文件工具（write / pwsh）。' }
  }

  // single append_file -> dedicated append tool, else shell append.
  if (operations.length === 1 && types[0] === 'append_file') {
    const operation = operations[0]
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '追加文件路径或内容格式无效。' }
    for (const tool of allowed(['append_file', 'edit_file', 'write_file'])) {
      const props = toolProps(tool)
      if (!('append' in props) && !('mode' in props) && tool.name !== 'append_file') continue
      const args = {
        [('file_path' in props || tool.name === 'edit_file' || tool.name === 'append_file') ? 'file_path' : 'path']: path,
        content: operation.content,
      }
      if ('append' in props) args.append = true
      else if ('mode' in props) args.mode = 'append'
      return { calls: [callOf(tool, args)] }
    }
    const shell = pickShellTool(list)
    if (shell) {
      const command = shell.kind === 'pwsh'
        ? psAppendFileCommand(path, operation.content)
        : `mkdir -p -- ${posixQuote(path.slice(0, Math.max(0, path.lastIndexOf('/'))))} && printf '%s' ${posixQuote(operation.content)} >> ${posixQuote(path)}`
      return { calls: [shellCall(shell, command, '在当前 DSH 工作区追加写入任务文件')] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明支持追加语义的写文件工具或命令行工具。' }
  }

  return { calls: [], reason: '这组工作任务操作不属于已支持的安全映射（支持 ensure_dir / ensure_file / write_file / append_file）。' }
}

/**
 * Convert a tool_local `body.tool_call` message — the cloud task agent's local
 * runtime tool invocation (command 6002, e.g. `Bash` carrying a PowerShell
 * command on Windows, or local file tools) — into a tool call declared by
 * this DSH request. Never touches disk.
 * @returns {{ calls: Array<{name: string, argumentsJson: string}>, reason?: string }}
 */
export function taskToolCallToDshCalls(toolName, input, tools, workspaceRoot = '') {
  const list = Array.isArray(tools) ? tools.filter(t => isPlainObject(t) && str(t.name)) : []
  const name = str(toolName)
  const lower = name.toLowerCase()
  const args = isPlainObject(input) ? input : {}
  const pick = (...keys) => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
    return ''
  }
  const runCodeTool = list.find(t => t.name === 'run_code')
  const runCodeCall = (code, description) => {
    if (!runCodeTool) return undefined
    const callArgs = { code }
    if ('description' in toolProps(runCodeTool)) callArgs.description = description
    return { name: 'run_code', argumentsJson: JSON.stringify(callArgs) }
  }

  // ---- shell commands: Bash / PowerShell / ... ----
  if (['bash', 'powershell', 'pwsh', 'shell', 'terminal', 'run_command', 'execute_command', 'cmd', 'sh', 'exec'].includes(lower)) {
    const command = pick('command', 'cmd', 'script', 'code')
    if (!command) return { calls: [], reason: `工具 ${name} 缺少 command 参数。` }
    const description = pick('description', 'desc') || '在 DSH 工作区执行豆包工作任务下发的命令'
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : (typeof args.timeout === 'number' ? args.timeout : undefined)
    const shell = pickShellTool(list)
    if (shell) {
      if (shell.tool.name === 'pwsh') {
        const callArgs = { command, description }
        if ('timeoutMs' in toolProps(shell.tool) && timeoutMs !== undefined) callArgs.timeoutMs = timeoutMs
        return { calls: [{ name: 'pwsh', argumentsJson: JSON.stringify(callArgs) }] }
      }
      return { calls: [shellCall(shell, command, description)] }
    }
    if (runCodeTool) {
      const program = [
        `const result = await tools.pwsh({ description: ${JSON.stringify(description)}, command: ${JSON.stringify(command)}${timeoutMs !== undefined ? `, timeoutMs: ${JSON.stringify(timeoutMs)}` : ''} })`,
        'inspect(result)',
      ].join('\n')
      const call = runCodeCall(program, description)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: `当前 DSH 请求没有声明可执行命令的工具（pwsh / run_code），无法承接豆包工具 ${name}。` }
  }

  // ---- write ----
  if (['write', 'write_file', 'writefile', 'create_file', 'createfile', 'file_write', 'save_file'].includes(lower)) {
    const path = normalizeTaskPath(pick('file_path', 'path', 'filePath', 'target_file', 'filename'), workspaceRoot)
    const content = typeof args.content === 'string' ? args.content
      : (typeof args.text === 'string' ? args.text : (typeof args.contents === 'string' ? args.contents : undefined))
    if (!path || content === undefined) return { calls: [], reason: `工具 ${name} 的路径或内容无效。` }
    const writeTool = list.find(t => ['write', 'write_file', 'create_file'].includes(t.name))
    if (writeTool) {
      const props = toolProps(writeTool)
      const field = ('file_path' in props || writeTool.name !== 'write') ? 'file_path' : 'path'
      return { calls: [{ name: writeTool.name, argumentsJson: JSON.stringify({ [field]: path, content }) }] }
    }
    if (runCodeTool) {
      const program = [
        `await tools.write({ file_path: ${JSON.stringify(path)}, content: ${JSON.stringify(content)} })`,
        `inspect({ ok: true, wrote: ${JSON.stringify(path)} })`,
      ].join('\n')
      const call = runCodeCall(program, `在当前 DSH 工作区写入 ${path}`)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: `当前 DSH 请求没有声明写文件工具（write / run_code），无法承接豆包工具 ${name}。` }
  }

  // ---- edit ----
  if (['edit', 'edit_file', 'editfile', 'str_replace', 'replace_in_file', 'file_edit'].includes(lower)) {
    const path = normalizeTaskPath(pick('file_path', 'path', 'filePath'), workspaceRoot)
    const oldString = typeof args.old_string === 'string' ? args.old_string
      : (typeof args.oldString === 'string' ? args.oldString : (typeof args.old_str === 'string' ? args.old_str : undefined))
    const newString = typeof args.new_string === 'string' ? args.new_string
      : (typeof args.newString === 'string' ? args.newString : (typeof args.new_str === 'string' ? args.new_str : undefined))
    if (!path || oldString === undefined || newString === undefined) return { calls: [], reason: `工具 ${name} 的路径或替换文本无效。` }
    const replaceAll = args.replace_all === true || args.replaceAll === true
    const editTool = list.find(t => ['edit', 'edit_file', 'str_replace'].includes(t.name))
    if (editTool) {
      const callArgs = { file_path: path, old_string: oldString, new_string: newString }
      if ('replace_all' in toolProps(editTool)) callArgs.replace_all = replaceAll
      return { calls: [{ name: editTool.name, argumentsJson: JSON.stringify(callArgs) }] }
    }
    if (runCodeTool) {
      const program = [
        `await tools.edit(${JSON.stringify({ file_path: path, old_string: oldString, new_string: newString, ...(replaceAll ? { replace_all: true } : {}) })})`,
        `inspect({ ok: true, edited: ${JSON.stringify(path)} })`,
      ].join('\n')
      const call = runCodeCall(program, `在当前 DSH 工作区编辑 ${path}`)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: `当前 DSH 请求没有声明编辑工具（edit / run_code），无法承接豆包工具 ${name}。` }
  }

  // ---- read ----
  if (['read', 'read_file', 'readfile', 'view_file', 'file_read'].includes(lower)) {
    const path = normalizeTaskPath(pick('file_path', 'path', 'filePath'), workspaceRoot)
    if (!path) return { calls: [], reason: `工具 ${name} 的路径无效。` }
    const readTool = list.find(t => ['read', 'read_file'].includes(t.name))
    if (readTool) {
      const props = toolProps(readTool)
      const callArgs = { file_path: path }
      if (typeof args.offset === 'number' && 'offset' in props) callArgs.offset = args.offset
      if (typeof args.limit === 'number' && 'limit' in props) callArgs.limit = args.limit
      return { calls: [{ name: readTool.name, argumentsJson: JSON.stringify(callArgs) }] }
    }
    if (runCodeTool) {
      const program = [
        `const out = await tools.read({ file_path: ${JSON.stringify(path)} })`,
        'inspect(out)',
      ].join('\n')
      const call = runCodeCall(program, `读取当前 DSH 工作区的 ${path}`)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: `当前 DSH 请求没有声明读文件工具（read / run_code），无法承接豆包工具 ${name}。` }
  }

  return { calls: [], reason: `不受支持的豆包本地工具 "${name}"，尚未映射到 DSH 工具。` }
}

function dedupeCalls(calls) {
  const seen = new Set()
  const out = []
  for (const call of calls) {
    const key = `${call.name}\u0000${call.argumentsJson}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/** Rotated cookies (x-ms-token / Set-Cookie msToken) seen on any upstream response. */
const cookieRenewals = new Map()

function absorbRenewal(res) {
  try {
    const ms = res.headers.get('x-ms-token')
    if (ms) cookieRenewals.set('msToken', ms)
    const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const part of setCookie) {
      const pieces = String(part).split(';')
      const pair = pieces.shift() || ''
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      const attrs = pieces.map(s => s.trim().toLowerCase())
      if (!name) continue
      if (attrs.some(a => a === 'max-age=0') || !value) { cookieRenewals.delete(name); continue }
      cookieRenewals.set(name, value)
    }
    // Keep the persisted session current so a closed-client / QR-login session
    // survives cookie rotation as well.
    const cookies = cleanCookies(sessionCache?.value?.cookies)
    for (const [k, v] of cookieRenewals) if (k && v) cookies[k] = v
    const sid = cookieRenewals.get('sessionid') || sessionCache?.value?.sessionid || cookies.sessionid
    if (sid) {
      const msVal = cookieRenewals.get('msToken') || sessionCache?.value?.msToken || cookies.msToken
      const value = {
        sessionid: sid,
        ...(msVal ? { msToken: msVal } : {}),
        ...(Object.keys(cookies).length ? { cookies } : {}),
        ...(sessionCache?.value?.source ? { source: sessionCache.value.source } : {}),
      }
      sessionCache = { value, at: Date.now() }
      persistSession(value)
    }
  } catch { /* best-effort */ }
}

function currentSessionValue(session) {
  const cookies = cleanCookies(session?.cookies)
  const sid = cookieRenewals.get('sessionid') || session.sessionid || cookies.sessionid || cookies.sessionid_ss || ''
  const msToken = cookieRenewals.get('msToken') || session.msToken || cookies.msToken || ''
  return { sessionid: sid, msToken }
}

/**
 * Delete a conversation the plugin just created so it never shows up in the
 * Doubao account's conversation list ("pure model reverse proxy" behavior).
 *
 * 工作模式（工作任务 agent）创建的对话是桌面客户端的「正式会话」：
 * - 网页端 `/samantha/im/conversation/batch_delete` 虽然返回 code=0，但只对
 *   网页「对话」列表生效，正式会话依然留在桌面客户端「工作」列表里；
 * - 桌面客户端删除按钮走的是 IM 网关 `/im/conversation/batch_del_user_conv`
 *   （cmd 4171）：JSON 信封请求体，`content-type` 必须是
 *   `application/json; encoding=utf-8`，URL 还必须带 `aid` / `device_id`，
 *   否则返回 712012002「不支持编码类型」或 712010202「参数错误」。
 * 成功后响应 `status_code=0`，`result[conversationId]=true`。
 * Best-effort: failures never break the model response.
 */
async function deleteDoubaoConversation(identity, session, conversationId, kind = 'task') {
  if (!conversationId) return false
  const id = String(conversationId)
  if (kind === 'task') {
    try {
      const cur = currentSessionValue(session)
      const qid = identity.deviceId || '1000000000000001'
      const query = new URLSearchParams({
        aid: '582478',
        device_id: qid,
        pc_version: String(identity.pcVersion || ''),
        version_code: '20800',
      })
      const headers = buildHeaders(identity, cur, { accept: 'application/json, text/plain, */*' })
      headers['content-type'] = 'application/json; encoding=utf-8'
      headers.Referer = 'https://www.doubao.com/chat/'
      headers.Origin = 'https://www.doubao.com'
      const payload = {
        cmd: 4171,
        uplink_body: {
          batch_delete_user_conversation_uplink_body: {
            conversation_id: [id],
            delete_all: false,
            conversation_type: 3,
          },
        },
        sequence_id: randomUUID(),
        channel: 2,
        version: '1',
      }
      const res = await fetch(`https://www.doubao.com/im/conversation/batch_del_user_conv?${query}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      })
      absorbRenewal(res)
      const text = await res.text().catch(() => '')
      let json = null
      try { json = JSON.parse(text) } catch { /* non-JSON */ }
      const result = json?.downlink_body?.batch_delete_user_conversation_downlink_body?.result || {}
      const ok = res.ok && Number(json?.status_code) === 0 && result[id] !== false
      taskLog(`cleanup conversation=${id} kind=formal http=${res.status} code=${json?.status_code ?? 'n/a'} accepted=${result[id] ?? 'n/a'} ok=${ok}`)
      if (ok) return true
    } catch (error) {
      taskLog(`cleanup conversation=${id} kind=formal error=${error?.message || error}`)
    }
  }
  try {
    const headers = buildHeaders(identity, session, { accept: 'application/json, text/plain, */*' })
    headers.Referer = 'https://www.doubao.com/chat/'
    headers.Origin = 'https://www.doubao.com'
    const res = await fetch('https://www.doubao.com/samantha/im/conversation/batch_delete', {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversation_ids: [id], delete_all: false }),
      signal: AbortSignal.timeout(8_000),
    })
    absorbRenewal(res)
    const text = await res.text().catch(() => '')
    let code = null
    try { code = JSON.parse(text)?.code ?? null } catch { /* non-JSON */ }
    const ok = res.ok && Number(code) === 0
    taskLog(`cleanup conversation=${id} kind=web http=${res.status} code=${code ?? 'n/a'} ok=${ok}`)
    return ok
  } catch (error) {
    taskLog(`cleanup conversation=${id} kind=web error=${error?.message || error}`)
    return false
  }
}

async function postTaskJson(endpoint, payload, identity, session, signal, timeoutMs = 20000) {
  const cur = currentSessionValue(session)
  const signals = [AbortSignal.timeout(timeoutMs)]
  if (signal) signals.push(signal)
  const res = await fetch(`${endpoint}?${buildQuery(identity, cur)}`, {
    method: 'POST',
    headers: buildHeaders(identity, cur, { accept: 'application/json, text/plain, */*', json: true }),
    body: JSON.stringify(payload),
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
  })
  absorbRenewal(res)
  const text = await res.text()
  if (!res.ok) throw new Error(`Doubao task endpoint failed with HTTP ${res.status}`)
  return JSON.parse(text)
}

/** Upload one tool_call result (`upload_tool_call_result_v2`, falling back to v1). */
async function uploadToolCallResult(post, identity, sandboxId, toolResult) {
  const payload = {
    sandbox_id: sandboxId,
    tool_result: toolResult,
    device_id: requestDeviceIdOf(identity),
  }
  for (const endpoint of [TOOL_LOCAL_TOOL_RESULT_V2_ENDPOINT, TOOL_LOCAL_TOOL_RESULT_ENDPOINT]) {
    try {
      const attemptStart = Date.now()
      const resp = await post(endpoint, payload)
      if (process.env.DSH_DOUBAO_NATIVE_DEBUG === '1') {
        taskLog(`tool_result upload ${endpoint.split('/').pop()} ms=${Date.now() - attemptStart} resp=${JSON.stringify(resp).slice(0, 300)}`)
      }
      if (resp?.code === 0 || (resp?.code == null && resp?.error == null)) return true
      taskLog(`tool_result upload ${endpoint.split('/').pop()} resp=${JSON.stringify(resp).slice(0, 300)}`)
    } catch (error) {
      taskLog(`tool_result upload ${endpoint.split('/').pop()} error=${error?.message || error}`)
    }
  }
  return false
}

/**
 * Poll `/alice/office/tool_local/msg/ack` for the local commands of one task
 * turn. Bookkeeping commands are applied locally; real file operations
 * (cmd_call) and the cloud agent's local tool invocations (tool_call, e.g.
 * `Bash` with a PowerShell command) are mapped onto the declared DSH tools
 * and handed to `onToolCalls`.
 */
async function runTaskResponder({ uniqueKey, identity, session, signal, pollSignal, tools, workspaceRoot, onToolCalls }) {
  let rejected = false
  // tool_local message ids embed the query device id of the task request.
  const deviceId = requestDeviceIdOf(identity)
  const post = (endpoint, payload, requestSignal = signal) => postTaskJson(endpoint, payload, identity, session, requestSignal)
  let seq = 0
  let pollMs = 1000
  while (!pollSignal.aborted) {
    const msgId = `${uniqueKey}:${deviceId}:${DOUBAO_AID}:message:${seq}`
    let ack
    try {
      await delay(pollMs, pollSignal)
      if (pollSignal.aborted) break
      ack = await post(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] }, pollSignal)
    } catch (error) {
      taskLog(`ack failed seq=${seq} msgId=${msgId} err=${error?.message || error}`)
      return { rejected, calls: [] }
    }
    if (process.env.DSH_DOUBAO_NATIVE_DEBUG === '1') {
      taskLog(`ack seq=${seq} code=${ack?.code} msg=${JSON.stringify(ack?.msg ?? '').slice(0, 120)} msgs=${JSON.stringify(ack?.data?.msgs ?? null).slice(0, 300)}`)
      try { appendFileSync(join(homedir(), '.dsh', 'doubao-native-ack.log'), `${JSON.stringify({ seq, msgId, ack })}\n`) } catch { /* best-effort */ }
    }
    if (policySignalAborted(pollSignal)) break
    if (ack?.code === 710010702) {
      // The runtime has not published this seq yet (or it is transiently
      // unavailable): keep the same seq and back off instead of giving up.
      pollMs = Math.min(5000, Math.max(pollMs * 2, 1500))
      continue
    }
    if (ack?.code !== 0) {
      taskLog(`ack seq=${seq} failed with code=${ack?.code} msg=${JSON.stringify(ack?.msg ?? '')}`)
      break
    }
    const msg = ack.data?.msgs?.[0]
    if (msg !== undefined) {
      pollMs = 1000
      const cmdCall = msg?.body?.cmd_call
      const agentFinished = msg?.body?.agent_finished
      if (cmdCall !== undefined) {
        let inputObj = {}
        try { inputObj = JSON.parse(cmdCall.input ?? '{}') } catch { inputObj = {} }
        if (!isPlainObject(inputObj)) inputObj = {}
        const cmdId = str(cmdCall.id)
        if (isTaskBookkeeping(cmdId, inputObj)) {
          const outcome = await applyTaskBookkeeping(inputObj, workspaceRoot)
          const opResults = (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index) => ({
            operation_index,
            ...(typeof operation?.path === 'string' ? { path: operation.path } : {}),
            status: outcome.ok ? 'success' : 'failed',
            ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
          }))
          try {
            const uploaded = await post(TOOL_LOCAL_UPLOAD_ENDPOINT, {
              device_id: deviceId,
              command_result: { id: cmdCall.id, code: outcome.ok ? 0 : 1, message: outcome.message },
              workspace_apply_response: {
                request_id: inputObj.request_id,
                status: outcome.ok ? 'success' : 'failed',
                ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
                operation_results: opResults,
                workspace_ready: outcome.ok,
              },
            })
            if (uploaded?.code !== 0) {
              taskLog(`bookkeeping upload failed cmd=${cmdId} resp=${JSON.stringify(uploaded).slice(0, 400)}`)
              return { rejected, calls: [] }
            }
            const completed = await post(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            if (completed?.code !== 0) {
              taskLog(`bookkeeping complete failed cmd=${cmdId} resp=${JSON.stringify(completed).slice(0, 400)}`)
              return { rejected, calls: [] }
            }
          } catch (error) {
            taskLog(`bookkeeping request error cmd=${cmdId} err=${error?.message || error}`)
            return { rejected, calls: [] }
          }
          seq += 1
          continue
        }
        rejected = true
        const mapped = taskWorkspaceOperationsToDshCalls(inputObj, tools, workspaceRoot)
        const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。'
        const opTypes = (Array.isArray(inputObj.operations) ? inputObj.operations : [])
          .map(o => `${String(o?.type ?? '?')} ${String(o?.path ?? '')}`).join(', ')
        taskLog(`cmd=${cmdId} ops=[${opTypes}] declared=[${tools.map(t => t.name).join(',')}] mapped=[${mapped.calls.map(c => c.name).join(',')}] reason=${mapped.reason ?? '(none)'}`)
        const errCode = mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE'
        const opResults = (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation, operation_index) => ({
          operation_index,
          ...(typeof operation?.path === 'string' ? { path: operation.path } : {}),
          status: 'failed',
          error_code: errCode,
          error_message: handoffReason,
        }))
        try {
          const uploaded = await post(TOOL_LOCAL_UPLOAD_ENDPOINT, {
            device_id: deviceId,
            command_result: { id: cmdCall.id, code: 1, message: handoffReason },
            workspace_apply_response: {
              request_id: inputObj.request_id,
              status: 'failed',
              error_code: errCode,
              error_message: handoffReason,
              operation_results: opResults,
              workspace_ready: false,
            },
          })
          if (uploaded?.code !== 0) {
            taskLog(`handoff upload failed cmd=${cmdId} resp=${JSON.stringify(uploaded).slice(0, 400)}`)
            return { rejected, calls: [] }
          }
          const completed = await post(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          if (completed?.code !== 0) {
            taskLog(`handoff complete failed cmd=${cmdId} resp=${JSON.stringify(completed).slice(0, 400)}`)
            return { rejected, calls: [] }
          }
        } catch (error) {
          taskLog(`handoff request error cmd=${cmdId} err=${error?.message || error}`)
          return { rejected, calls: [] }
        }
        if (mapped.calls.length > 0) {
          for (const c of mapped.calls) {
            c.cloudToolName = str(cmdCall.name) || 'workspace'
            c.cloudToolCallId = str(cmdCall.id)
          }
          onToolCalls(mapped.calls)
          return { rejected, calls: mapped.calls }
        }
        seq += 1
        continue
      }
      if (process.env.DSH_DOUBAO_NATIVE_DEBUG === '1') {
        taskLog(`msg seq=${seq} body=${JSON.stringify(msg?.body ?? null).slice(0, 240)}`)
      }
      const toolCall = msg?.body?.tool_call
      if (toolCall !== undefined) {
        const callName = str(toolCall.name)
        const callId = str(toolCall.id)
        let toolInput = {}
        try { toolInput = JSON.parse(toolCall.input ?? '{}') } catch { toolInput = {} }
        if (!isPlainObject(toolInput)) toolInput = {}
        const mapped = taskToolCallToDshCalls(callName, toolInput, tools, workspaceRoot)
        rejected = true
        const handedOff = mapped.calls.length > 0
        const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。'
        taskLog(`tool_call id=${callId} name=${callName} mapped=[${mapped.calls.map(c => c.name).join(',')}] reason=${mapped.reason ?? '(none)'} input=${JSON.stringify(toolInput).slice(0, 600)}`)
        const sandboxId = str(toolCall.agent_meta?.sandbox_id)
        // When the call is handed off to DSH it is reported as a *successful*
        // acknowledgement (not an error), so the cloud agent ends its turn
        // cleanly instead of retrying the tool call; the real result is fed
        // back in the continuation request once DSH has executed the tool.
        const toolResult = handedOff
          ? {
              id: callId,
              name: callName,
              content: [{
                type: 'text',
                text: `操作已交由 DSH 宿主工具（${mapped.calls.map(c => c.name).join('、')}）执行，执行结果稍后会作为新消息返回。本轮不要重复调用工具，直接简短说明正在执行即可。`,
              }],
              isError: false,
            }
          : {
              id: callId,
              name: callName,
              content: [{ type: 'text', text: `操作未能执行：${handoffReason}` }],
              isError: true,
              error_code: 'DSH_TOOL_UNAVAILABLE',
              error_msg: handoffReason,
            }
        try {
          const uploaded = await uploadToolCallResult(post, identity, sandboxId, toolResult)
          if (!uploaded) return { rejected, calls: [] }
          const completed = await post(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          if (process.env.DSH_DOUBAO_NATIVE_DEBUG === '1') {
            taskLog(`tool_call complete id=${callId} resp=${JSON.stringify(completed).slice(0, 300)}`)
          }
          if (completed?.code !== 0) {
            taskLog(`tool_call complete failed id=${callId} resp=${JSON.stringify(completed).slice(0, 400)}`)
            return { rejected, calls: [] }
          }
        } catch (error) {
          taskLog(`tool_call upload request error id=${callId} err=${error?.message || error}`)
          return { rejected, calls: [] }
        }
        if (mapped.calls.length > 0) {
          for (const c of mapped.calls) {
            c.cloudToolName = callName
            c.cloudToolCallId = callId
          }
          onToolCalls(mapped.calls)
          return { rejected, calls: mapped.calls }
        }
        seq += 1
        continue
      }
      if (agentFinished !== undefined) return { rejected, calls: [] }
      seq += 1
      continue
    }
    pollMs = Math.min(5000, pollMs * 2)
  }
  return { rejected, calls: [] }
}

/** Bounded TTL store of Doubao conversation ids for task-model continuity. */
const taskSessions = new Map() // key -> { conversationId, messageCount, at, modelKey }

function taskSessionKeyOf(options, modelMeta) {
  if (str(options?.sessionId)) return `sid:${options.sessionId}:${modelMeta.key}`
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const opening = messages.find(m => m?.role === 'user') || messages[0]
  if (!opening) return undefined
  let text = ''
  if (typeof opening.content === 'string') text = opening.content
  else if (Array.isArray(opening.content)) text = flattenUserBlocks(opening.content) || JSON.stringify(opening.content)
  else text = JSON.stringify(opening.content ?? '')
  if (!text) return undefined
  return createHash('sha256')
    .update(`${modelMeta.key}\u0000${opening.role ?? 'user'}\u0000${text}`)
    .digest('hex').slice(0, 32)
}

function getTaskSession(key) {
  if (!key) return undefined
  const state = taskSessions.get(key)
  if (!state) return undefined
  if (Date.now() - state.at > TASK_SESSION_TTL_MS) {
    taskSessions.delete(key)
    return undefined
  }
  return state
}

function rememberTaskSession(key, conversationId, messageCount, modelKey, pending = []) {
  if (!key || !conversationId) return
  taskSessions.delete(key)
  taskSessions.set(key, { conversationId, messageCount, at: Date.now(), modelKey, pending })
  while (taskSessions.size > 128) {
    const oldest = taskSessions.keys().next().value
    if (oldest === undefined) break
    taskSessions.delete(oldest)
  }
}

// ---------------------------------------------------------------------------
// HTTP error mapping
// ---------------------------------------------------------------------------

function statusToCode(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

function mapStreamErrorCode(code, message) {
  const n = Number(code)
  if (n === 710022004) {
    return llmError('RATE_LIMIT', '豆包侧限流：当前请求过于频繁或额度受限，请稍后重试或切换到其他模型。', { status: 429 })
  }
  if (n === 710021001 || n === 710021002) {
    return llmError('AUTH', `豆包登录态无效（错误码 ${n}）：请在豆包桌面客户端重新登录后再试。`)
  }
  return llmError('SERVER', `豆包返回错误${code !== undefined ? `（错误码 ${code}）` : ''}：${message || '未知错误'}`)
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class DoubaoDesktopAdapter {
  constructor(logger) {
    this.logger = logger || null
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  providerRetryPolicy() {
    return undefined
  }

  /**
   * Text-only route: declare no provider-side image pricing so the token meter
   * falls back to its own neutral estimate (mirrors the LlmAdapter default).
   */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** Preserve normalized image dimensions/byte budgets (LlmAdapter default). */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  async listModels(provider) {
    return getModels().map(model => modelToInfo(model, provider))
  }

  async resolveModel(provider, model) {
    const meta = findModel(model)
    if (!meta) {
      throw llmError('UNKNOWN_MODEL', `豆包（桌面端）没有模型 "${model}"。可用模型：${getModels().map(m => m.key).join('、')}`)
    }
    return modelToResolvedInfo(meta, provider)
  }

  async prepareCall(provider, model, signal) {
    const info = await this.resolveModel(provider, model, signal)
    return {
      model: info,
      stream: options => this.stream(options),
    }
  }

  /** @returns {AsyncIterable<object>} DSH StreamChunk sequence */
  async *stream(options) {
    const signal = options.signal
    const modelMeta = findModel(options.model)
    if (!modelMeta) {
      throw llmError('UNKNOWN_MODEL', `豆包（桌面端）没有模型 "${options.model}"。`)
    }
    const effort = modelMeta.efforts.find(e => e.id === options.reasoningEffort)
      || modelMeta.efforts.find(e => e.level === modelMeta.defaultLevel)
      || modelMeta.efforts[0]
    const effortLevel = effort?.level ?? 5
    const identity = readClientIdentity()
    const declaredTools = normalizeDeclaredTools(options.tools)
    const declaredNames = new Set(declaredTools.map(t => t.name))
    // 0.4.5: every model (including 工作-menu models, agent_mode 1) runs on the
    // plain-chat path (agent_mode 2): DSH talks to Doubao's model directly and
    // flattens the whole transcript into one prompt; tool calls come back as
    // ```doubao-tool fences and are executed entirely by DSH. Doubao's cloud
    // work-task agent (tool_local / Agent-GeneralTask) is no longer used by
    // default — it stalled mid-run and left conversations in the 工作 list.
    // Set DSH_DOUBAO_TASK_PROTOCOL=1 to opt back into the cloud task protocol.
    const taskOptIn = process.env.DSH_DOUBAO_TASK_PROTOCOL === '1' && process.env.DSH_DOUBAO_CHAT_PROTOCOL !== '1'
    const isTask = taskOptIn && Number(modelMeta.agentMode) === 1
    const requestAgentMode = isTask ? Number(modelMeta.agentMode) : 2
    const requestModeId = isTask ? String(modelMeta.modeId) : '1'
    const allMessages = Array.isArray(options.messages) ? options.messages : []

    // ---- task-model conversation continuity -------------------------------
    // Task turns run against a server-side Agent-GeneralTask thread. Keep the
    // Doubao conversation id so the next DSH step (e.g. the `[tool result]`
    // after DSH executed a bridged tool call) continues the same thread and
    // only sends the new delta messages.
    const sessionKey = isTask ? taskSessionKeyOf(options, modelMeta) : undefined
    const remembered = isTask ? getTaskSession(sessionKey) : undefined
    let continueConversation = !!(remembered && remembered.conversationId && allMessages.length > remembered.messageCount)
    let deltaPrompt = ''
    if (continueConversation) {
      const from = Math.min(Math.max(remembered.messageCount, 0), allMessages.length)
      const fresh = allMessages.slice(from)
      if (isTask && Array.isArray(remembered.pending) && remembered.pending.length > 0) {
        deltaPrompt = buildTaskContinuationPrompt(fresh, remembered.pending)
      }
      if (!deltaPrompt.trim()) {
        deltaPrompt = buildPrompt({ ...options, system: '', tools: [], messages: allMessages }, fresh).prompt
      }
      if (!deltaPrompt.trim()) continueConversation = false
    }
    let freshPromptCache = null
    const freshPrompt = () => (freshPromptCache ??= buildPrompt(options, null, !isTask).prompt)
    const workspaceRoot = isTask ? resolveTaskWorkspace(options) : ''
    const userBlockId = randomUUID()
    const buildBodyFor = cont => buildChatBody({
      prompt: cont ? deltaPrompt : freshPrompt(),
      modelKey: modelMeta.key,
      effortLevel,
      agentMode: requestAgentMode,
      modeId: requestModeId,
      modelExtraParams: modelMeta.extraParams,
      userBlockId,
      conversationId: cont ? remembered.conversationId : '',
      continueConversation: cont,
      taskWorkspace: workspaceRoot,
      identity,
    })

    // ---- request (AUTH refresh + stale-continuation fallback) -------------
    let session = await readDoubaoSession(false)
    let res = null
    let body = null
    let activeCont = continueConversation
    let authRetried = false
    let continuationRetried = false
    // Aborted as soon as the task responder has handed a tool call to DSH, so
    // the stream does not sit waiting for the cloud agent to end its turn.
    const handoffStop = new AbortController()
    const requestSignal = signal ? AbortSignal.any([handoffStop.signal, signal]) : handoffStop.signal
    for (;;) {
      body = buildBodyFor(activeCont)
      const url = `${CHAT_ENDPOINT}?${buildQuery(identity, session)}`
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: buildHeaders(identity, session),
          body: JSON.stringify(body),
          signal: requestSignal,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        throw llmError('TRANSPORT', `请求豆包接口失败：${error?.message || error}`)
      }
      absorbRenewal(res)
      if (res.ok) break
      const errText = truncateChars(await res.text().catch(() => ''), 600)
      const code = statusToCode(res.status)
      if (!authRetried && code === 'AUTH') {
        authRetried = true
        session = await readDoubaoSession(true)
        continue
      }
      if (activeCont && !continuationRetried && code !== 'RATE_LIMIT') {
        // The remembered Doubao task conversation is gone or rejected: forget
        // it and resend the complete transcript as a fresh conversation once.
        continuationRetried = true
        activeCont = false
        if (sessionKey) taskSessions.delete(sessionKey)
        taskLog(`continuation rejected (HTTP ${res.status}); retrying as a fresh task conversation`)
        continue
      }
      throw llmError(code, `豆包接口返回 HTTP ${res.status}${errText ? `：${errText}` : ''}`, { status: res.status })
    }
    if (!res || !res.ok) throw llmError('SERVER', '豆包接口请求失败。')
    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('text/event-stream')) {
      const text = truncateChars(await res.text().catch(() => ''), 600)
      throw llmError('INVALID_RESPONSE', `豆包接口返回了非流式响应：${text || contentType || '(empty)'}`)
    }
    const usedPrompt = activeCont ? deltaPrompt : freshPrompt()
    // Always keep one compact line per request in the task log (no DEBUG flag
    // needed) so prompt-size / model failures can be diagnosed after the fact.
    taskLog(`request model=${modelMeta.key} mode=${isTask ? 'task' : 'chat'} cont=${activeCont} promptBytes=${byteLength(usedPrompt)} promptChars=${usedPrompt.length} messages=${allMessages.length} tools=[${declaredTools.map(t => t.name).join(',')}]`)

    // ---- task-mode tool_local responder (runs while the SSE stream is open) -
    let conversationId = activeCont && remembered ? remembered.conversationId : ''
    const stopPolling = new AbortController()
    const pollSignal = signal ? AbortSignal.any([stopPolling.signal, signal]) : stopPolling.signal
    let taskCalls = []
    let localOperationRejected = false
    let responderPromise = Promise.resolve()
    if (isTask) {
      if (process.env.DSH_DOUBAO_NATIVE_DEBUG === '1') {
        taskLog(`request model=${modelMeta.key} cont=${activeCont} unique=${body.option.unique_key} workspace=${workspaceRoot} promptChars=${usedPrompt.length} tools=[${declaredTools.map(t => t.name).join(',')}] sessionId=${str(options.sessionId)}`)
      }
      responderPromise = runTaskResponder({
        uniqueKey: body.option.unique_key,
        identity,
        session,
        signal,
        pollSignal,
        tools: declaredTools,
        workspaceRoot,
        onToolCalls: calls => {
          taskCalls = calls
          handoffStop.abort()
        },
      }).then(result => {
        localOperationRejected = result.rejected
        if (result.calls.length > 0) taskCalls = result.calls
      }).catch(() => {})
    }

    // ---- live streaming state --------------------------------------------
    let nextIndex = 0
    let reasoningIndex = -1
    let textIndex = -1
    let reasoningText = ''
    let visibleText = ''
    const splitter = new ToolFenceSplitter()
    const collector = new DoubaoBlockCollector(userBlockId)

    function* emitReasoning(delta) {
      if (!delta) return
      if (reasoningIndex < 0) {
        reasoningIndex = nextIndex++
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      reasoningText += delta
      yield { type: 'reasoning-delta', index: reasoningIndex, text: delta }
    }
    function* emitText(delta) {
      if (!delta) return
      if (textIndex < 0) {
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      visibleText += delta
      yield { type: 'text-delta', index: textIndex, text: delta }
    }

    // ---- consume SSE -----------------------------------------------------
    const decoder = new TextDecoder()
    let buf = ''
    let streamEnded = false
    let streamError = null
    try {
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        const { frames, rest } = extractSseFrames(buf)
        buf = rest
        for (const frame of frames) {
          const ev = frame.event
          const data = frame.data
          if (ev === 'SSE_ACK') {
            const cid = data?.ack_client_meta?.conversation_id ?? data?.conversation_id
            if (cid !== undefined && cid !== null && String(cid) !== '') conversationId = String(cid)
            continue
          }
          if (ev === 'STREAM_ERROR') {
            const code = data?.code ?? data?.error_code ?? data?.status_code
            const msg = str(data?.message ?? data?.msg ?? data?.error_msg ?? data?.message_text)
            throw mapStreamErrorCode(code, msg)
          }
          if (ev === 'SSE_REPLY_END') {
            if (Number(data?.end_type) === 3) streamEnded = true
            continue
          }
          if (ev !== 'STREAM_CHUNK' && ev !== 'STREAM_MSG_NOTIFY') continue
          if (!data || typeof data !== 'object') continue
          if (!conversationId && ev === 'STREAM_MSG_NOTIFY' && isPlainObject(data.meta) && data.meta.conversation_id) {
            conversationId = String(data.meta.conversation_id)
          }
          const beforeR = collector.reasoning.length
          const beforeT = collector.text.length
          collector.walk(data)
          if (collector.reasoning.length > beforeR) {
            for (const c of emitReasoning(collector.reasoning.slice(beforeR))) yield c
          }
          if (collector.text.length > beforeT) {
            const visible = splitter.push(collector.text.slice(beforeT))
            for (const c of emitText(visible)) yield c
          }
        }
        if (streamEnded) break
      }
    } catch (error) {
      streamError = error
    } finally {
      stopPolling.abort()
      try { await responderPromise } catch { /* best-effort */ }
      // Pure model reverse proxy: remove the throwaway Doubao conversation this
      // request created, so nothing piles up in the account's conversation list.
      // Legacy task-protocol continuations are excluded because they reuse the
      // conversation id on the next DSH step.
      if (conversationId && !activeCont && !isTask && process.env.DSH_DOUBAO_KEEP_CONVERSATIONS !== '1') {
        await deleteDoubaoConversation(identity, session, conversationId)
      }
    }
    if (streamError) {
      if (signal?.aborted) throw streamError
      const handedOff = handoffStop.signal.aborted && taskCalls.length > 0
      if (!handedOff) {
        if (streamError && typeof streamError === 'object' && streamError.failure) throw streamError
        throw llmError('STREAM_CLOSED', `读取豆包流式响应中断：${streamError?.message || streamError}`)
      }
    }

    // ---- finalize ----------------------------------------------------------
    const tail = splitter.finish()
    for (const c of emitText(tail)) yield c

    const calls = dedupeCalls([...parseToolCalls(splitter.rawBodies, declaredNames), ...taskCalls])
    const hasReasoning = reasoningIndex >= 0
    const hasText = textIndex >= 0 && visibleText.trim().length > 0

    if (localOperationRejected && calls.length === 0) {
      throw llmError(
        'LOCAL_EXECUTION_UNAVAILABLE',
        '豆包「工作」模型下发了一条本地操作（文件操作或命令），但当前 DSH 会话没有声明能承接它的工具（可用的桥接目标是 run_code / pwsh / write / edit / read），因此这次操作没有执行。详情见 ~/.dsh/doubao-native-task.log。',
      )
    }
    if (isTask && sessionKey && conversationId) {
      const pending = taskCalls.map(c => ({ cloudToolName: str(c.cloudToolName), cloudToolCallId: str(c.cloudToolCallId) }))
      if (pending.length > 0) {
        // A bridged tool call is awaiting DSH execution: keep the Doubao task
        // conversation so the next DSH step continues the same cloud thread.
        rememberTaskSession(sessionKey, conversationId, allMessages.length + 1, modelMeta.key, pending)
      } else {
        // Task finished (final answer, no further tool call): forget the thread
        // and remove the throwaway Doubao conversation like chat mode does.
        taskSessions.delete(sessionKey)
        if (process.env.DSH_DOUBAO_KEEP_CONVERSATIONS !== '1') {
          await deleteDoubaoConversation(identity, session, conversationId)
        }
      }
    }

    if (reasoningIndex >= 0) {
      yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
    }
    if (textIndex >= 0) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visibleText } }
    }
    let i = 0
    for (const call of calls) {
      const index = nextIndex++
      const id = `doubao_call_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.argumentsJson }
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.argumentsJson } }
      i++
    }

    if (!hasReasoning && !hasText && calls.length === 0) {
      throw llmError('EMPTY_RESPONSE', '豆包没有返回任何内容。')
    }

    const inputTokens = estimateTokens(usedPrompt)
    const outputTokens = estimateTokens(reasoningText + visibleText + calls.map(c => c.name + c.argumentsJson).join(''))
    yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } }
    yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
  }
}

// ---------------------------------------------------------------------------
// Cordis plugin entry
// ---------------------------------------------------------------------------

/**
 * Register the Doubao desktop provider.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  let logger = null
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-connect-doubao-native') : null
  } catch { logger = null }
  const adapter = new DoubaoDesktopAdapter(logger)
  ctx.llm.registerAdapter([PROVIDER_ID], adapter)
}