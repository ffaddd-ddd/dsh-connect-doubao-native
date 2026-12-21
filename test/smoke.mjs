// Smoke test for dsh-connect-doubao-native (runs the adapter directly, no DSH host needed).
// Usage: node test/smoke.mjs [--live]
// Without --live it only checks catalog / prompt / body building (no network, no session read).
import { DoubaoDesktopAdapter, PROVIDER_ID, buildChatBody, buildPrompt, buildTaskContinuationPrompt, getChatModels, getModels, getWorkModels, readClientIdentity, resolveSystemText, taskToolCallToDshCalls, taskWorkspaceOperationsToDshCalls } from '../lib/index.js'

const live = process.argv.includes('--live')

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exitCode = 1 } else console.log('ok  :', msg)
}

const adapter = new DoubaoDesktopAdapter()

// --- adapter surface: must mirror every method of DSH's LlmAdapter base class ---
for (const fn of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
  assert(typeof adapter[fn] === 'function', `adapter implements LlmAdapter.${fn}()`)
}
assert(adapter.imageRequestPricing('doubao-native', 'seed-2-2-preview') === undefined, 'imageRequestPricing returns undefined (no provider image pricing, token meter uses neutral estimate)')
const target = adapter.imageRequestTarget('doubao-native', 'seed-2-2-preview', { width: 10, height: 20, bytes: 30 })
assert(target.width === 10 && target.height === 20 && target.maxImageBytes === 30 && target.imageTargetBytes === 30, 'imageRequestTarget preserves image dims and byte budgets')

// --- catalog ---
const models = await adapter.listModels(PROVIDER_ID)
console.log('models:', models.map(m => `${m.id}=${m.name}`).join(', '))
assert(models.length >= 20, 'catalog advertises the work-menu models plus chat models')
assert(getWorkModels().length >= 18, 'work-mode models present')
assert(getChatModels().length >= 2, 'chat-mode models present')
const ids = new Set(models.map(m => m.id))
for (const id of ['9', 'seed-2-2-preview', 'person-deepseek-v4-1-flash-261017', 'seed-lite-7b', '5', 'person-kimi-k3-1-pro-261111', 'person-qwen4-max', 'person-glm-5-4', '0', '3']) {
  assert(ids.has(id), `catalog contains ${id}`)
}
const turbo = models.find(m => m.id === 'seed-2-2-preview')
console.log('badge of seed-2-2-preview:', JSON.stringify(turbo?.badge))
assert(turbo?.name === '豆包 2.2 Turbo' && turbo?.badge?.text?.includes('0.05x'), 'work model name and badge come from the client menu')

const resolved = await adapter.resolveModel(PROVIDER_ID, 'person-deepseek-v4-1-flash-261017')
assert(resolved.context?.contextWindow === 300000, 'deepseek flash exposes its 300k context window')
assert(resolved.reasoning?.efforts?.length === 5 && resolved.reasoning.defaultEffort === 'high', 'deepseek flash exposes 5 efforts, default high')
console.log('resolved flash:', JSON.stringify({ name: resolved.name, defaultEffort: resolved.reasoning.defaultEffort, efforts: resolved.reasoning.efforts.map(e => e.id + ':' + e.name) }))

const resolvedChat = await adapter.resolveModel(PROVIDER_ID, '3')
assert(resolvedChat.reasoning?.efforts?.length === 3 && resolvedChat.reasoning.defaultEffort === 'mid', 'chat expert model exposes reasoning efforts')
console.log('resolved 3:', JSON.stringify({ name: resolvedChat.name, defaultEffort: resolvedChat.reasoning.defaultEffort, efforts: resolvedChat.reasoning.efforts.map(e => e.id + ':' + e.name) }))

const resolvedAuto = await adapter.resolveModel(PROVIDER_ID, '9')
assert(resolvedAuto.reasoning?.efforts?.some(e => e.id === 'auto') && resolvedAuto.reasoning.defaultEffort === 'auto', 'auto model maps level 8 to effort "auto"')

// --- request bodies ---
const workBody = buildChatBody({ prompt: 'hi', modelKey: 'seed-2-2-preview', effortLevel: 5, agentMode: 1, modeId: '3', modelExtraParams: { memory_profile: '256k', total_window_size: '256000' } })
assert(workBody.option.agent_mode === 1 && workBody.option.conversation_init_ext.mode_id === '3', 'work body uses agent_mode 1 / mode_id 3')
assert(workBody.option.aggregate_params.conversation_mode === '2' && workBody.option.aggregate_params.agent_mode === '1', 'work body aggregate_params carries work mode')
assert(workBody.ext.agent_mode === '1' && workBody.ext.use_deep_think === '10001' && workBody.option.need_deep_think === 10001, 'work body is a 工作任务 turn (need_deep_think 10001)')
assert(workBody.option.conversation_mode === 2 && workBody.option.need_create_conversation === true, 'fresh task turn carries conversation_mode 2 and creates the conversation')
assert(workBody.option.model_config.model_extra_params.memory_profile === '256k' && workBody.option.model_config.model_extra_params.total_window_size === '256000', 'task body forwards the menu model_extra_params (memory_profile / total_window_size)')
assert(workBody.option.model_config.reasoning_effort === 5 && typeof workBody.option.model_config.reasoning_effort === 'number', 'model_config.reasoning_effort is a number like the desktop client')
const gtp = workBody.option.general_task_param
assert(gtp.runtime_type === 2 && gtp.agent_task_param?.runtime_type === 2 && Array.isArray(gtp.thread_local_message_id) && gtp.thread_local_message_id.length === 1, 'general_task_param declares the local runtime and thread message id')
assert(gtp.client_option?.enable_sandbox === true && typeof gtp.client_option?.workspace === 'string' && gtp.client_option.workspace.length > 0, 'general_task_param carries workspace + sandbox flag')
assert(gtp.client_option?.agent_workspace?.agent_workspace?.endsWith('agent_mode\\workspace') || gtp.client_option?.agent_workspace?.agent_workspace?.includes('agent_mode'), 'general_task_param carries the agent workspace and skill paths')
assert(typeof gtp.agent_task_param?.local_device_id === 'string' && gtp.agent_task_param?.local_app_id === '582478', 'general_task_param carries device identity')
assert(JSON.parse(workBody.ext.general_task_param).runtime_type === 2, 'ext.general_task_param is the same task param as JSON')
const contBody = buildChatBody({ prompt: '[tool result: run_code] ok', modelKey: 'seed-2-2-preview', effortLevel: 5, agentMode: 1, modeId: '3', conversationId: 'cid-1', continueConversation: true })
assert(contBody.option.need_create_conversation === false && contBody.option.conversation_mode === undefined && contBody.option.aggregate_params.conversation_mode === '', 'task continuation reuses the conversation and omits conversation_mode')
assert(contBody.client_meta.conversation_id === 'cid-1' && contBody.option.need_deep_think === 10001, 'task continuation carries client_meta.conversation_id')
assert(contBody.option.general_task_param.runtime_type === 2, 'task continuation still declares general_task_param')
const chatBody = buildChatBody({ prompt: 'hi', modelKey: '3', effortLevel: 4 })
assert(chatBody.option.agent_mode === 2 && chatBody.option.conversation_init_ext.mode_id === '1' && chatBody.ext.agent_mode === '2', 'chat body keeps agent_mode 2 / mode_id 1')
assert(chatBody.option.need_deep_think === 3 && chatBody.option.general_task_param.runtime_type === undefined && chatBody.option.model_config.model_extra_params && Object.keys(chatBody.option.model_config.model_extra_params).length === 0, 'chat body keeps deep think 3 and plain general_task_param')

// --- task-mode tool bridge (task_local cmd_call -> DSH tool calls) ---
const runCodeTool = { name: 'run_code', description: 'PTC', parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['code'] } }
const pwshTool = { name: 'pwsh', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } }
const writeTool = { name: 'write', description: 'write', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } }
const req = { request_id: 'req-1' }
{
  const mapped = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'ensure_dir', path: 'demo' }, { type: 'write_file', path: 'demo/hello.txt', content: 'hello world' }] }, [runCodeTool], 'D:\\Work\\proj')
  assert(mapped.calls.length === 1 && mapped.calls[0].name === 'run_code', 'run_code preset: operations map to one run_code call')
  const args = JSON.parse(mapped.calls[0].argumentsJson)
  assert(typeof args.code === 'string' && args.code.includes('tools.write') && args.code.includes('demo/hello.txt') && args.code.includes('hello world'), 'run_code program writes the file via nested tools.write')
  assert(!/^\s*return\b/m.test(args.code), 'run_code program avoids top-level return')
  assert(typeof args.description === 'string', 'run_code call carries description when declared')
}
{
  const mapped = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'ensure_dir', path: 'demo' }, { type: 'ensure_file', path: 'demo/hello.txt' }] }, [pwshTool], 'D:\\Work\\proj')
  assert(mapped.calls.length === 1 && mapped.calls[0].name === 'pwsh', 'ensure ops map to a pwsh call')
  const args = JSON.parse(mapped.calls[0].argumentsJson)
  assert(args.command.includes('New-Item -ItemType Directory') && args.command.includes("'demo/hello.txt'") && args.description, 'pwsh command creates dir + empty file with description')
}
{
  const mapped = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'write_file', path: 'demo/hello.txt', content: 'hello world' }] }, [writeTool], 'D:\\Work\\proj')
  assert(mapped.calls.length === 1 && mapped.calls[0].name === 'write', 'write_file maps to DSH write tool')
  const args = JSON.parse(mapped.calls[0].argumentsJson)
  assert(args.file_path === 'demo/hello.txt' && args.content === 'hello world', 'write call carries file_path and content')
}
{
  const mapped = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'append_file', path: 'demo/hello.txt', content: "more 'text'" }] }, [pwshTool], 'D:\\Work\\proj')
  assert(mapped.calls.length === 1 && mapped.calls[0].name === 'pwsh', 'append_file falls back to pwsh Add-Content')
  const args = JSON.parse(mapped.calls[0].argumentsJson)
  assert(args.command.includes('Add-Content') && args.command.includes("more ''text''"), 'pwsh single quotes are doubled')
}
{
  const mapped = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'write_file', path: 'C:\\outside\\outside.txt', content: 'x' }] }, [runCodeTool], 'D:\\Work\\proj')
  assert(mapped.calls.length === 0 && !!mapped.reason, 'absolute path outside workspace is rejected')
  const inside = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'write_file', path: 'D:\\Work\\proj\\demo\\a.txt', content: 'x' }] }, [writeTool], 'D:\\Work\\proj')
  assert(inside.calls.length === 1 && JSON.parse(inside.calls[0].argumentsJson).file_path === 'demo/a.txt', 'absolute path inside workspace is normalized to relative')
  const traversal = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'write_file', path: '../evil.txt', content: 'x' }] }, [runCodeTool], 'D:\\Work\\proj')
  assert(traversal.calls.length === 0 && !!traversal.reason, 'path traversal is rejected')
  const unsupported = taskWorkspaceOperationsToDshCalls({ ...req, operations: [{ type: 'delete_file', path: 'demo/hello.txt' }] }, [runCodeTool], 'D:\\Work\\proj')
  assert(unsupported.calls.length === 0 && !!unsupported.reason, 'unsupported operation returns a reason instead of a call')
}

// --- task-mode tool_call (cloud agent local tools: Bash/Write/Edit/Read) -> DSH tool calls ---
{
  const editTool = { name: 'edit', description: 'edit', parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['file_path', 'old_string', 'new_string'] } }
  const ws = 'C:\\Work\\proj'
  const bash = taskToolCallToDshCalls('Bash', { command: 'Get-ChildItem', description: '列出目录', sandbox_permissions: 'use_default' }, [pwshTool], ws)
  assert(bash.calls.length === 1 && bash.calls[0].name === 'pwsh', 'Bash maps to declared pwsh tool directly')
  assert(JSON.parse(bash.calls[0].argumentsJson).command === 'Get-ChildItem', 'pwsh call keeps command')

  const bashViaCode = taskToolCallToDshCalls('Bash', { command: 'echo hi', description: '打招呼' }, [runCodeTool], ws)
  assert(bashViaCode.calls.length === 1 && bashViaCode.calls[0].name === 'run_code', 'Bash falls back to run_code preset')
  const bashProgram = JSON.parse(bashViaCode.calls[0].argumentsJson).code
  assert(bashProgram.includes('tools.pwsh(') && bashProgram.includes('echo hi') && bashProgram.includes('inspect('), 'run_code program calls tools.pwsh and inspects result')

  const writeAbs = taskToolCallToDshCalls('Write', { file_path: 'C:\\Work\\proj\\demo\\hello.txt', content: 'hello world' }, [runCodeTool], ws)
  assert(writeAbs.calls.length === 1 && JSON.parse(writeAbs.calls[0].argumentsJson).code.includes('"demo/hello.txt"'), 'Write normalizes absolute in-workspace path to relative')
  const writeToolCall = taskToolCallToDshCalls('Write', { file_path: 'demo/hello.txt', content: 'hello world' }, [writeTool], ws)
  assert(writeToolCall.calls.length === 1 && writeToolCall.calls[0].name === 'write' && JSON.parse(writeToolCall.calls[0].argumentsJson).content === 'hello world', 'Write maps to declared DSH write tool')

  const editCall = taskToolCallToDshCalls('Edit', { file_path: 'demo/hello.txt', old_string: 'a', new_string: 'b', replace_all: true }, [editTool], ws)
  assert(editCall.calls.length === 1 && editCall.calls[0].name === 'edit' && JSON.parse(editCall.calls[0].argumentsJson).replace_all === true, 'Edit maps to declared DSH edit tool')

  const readCall = taskToolCallToDshCalls('Read', { file_path: 'demo/hello.txt' }, [runCodeTool], ws)
  assert(readCall.calls.length === 1 && JSON.parse(readCall.calls[0].argumentsJson).code.includes('tools.read'), 'Read falls back to run_code preset')

  const globCall = taskToolCallToDshCalls('Glob', { pattern: 'demo/*.txt', path: ws }, [runCodeTool], ws)
  assert(globCall.calls.length === 0 && !!globCall.reason, 'unsupported Doubao tool returns a reason instead of a call')
  const outside = taskToolCallToDshCalls('Write', { file_path: 'C:\\Windows\\evil.txt', content: 'x' }, [runCodeTool], ws)
  assert(outside.calls.length === 0 && !!outside.reason, 'Write outside the workspace is rejected')
}

// --- prompt flattening ---
const promptBuilt = buildPrompt({
  system: '你是一个助手。',
  tools: [{ name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: '读一下 README' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '# README' }] },
    { role: 'user', content: [{ type: 'text', text: '总结一下' }] },
  ],
})
assert(promptBuilt.prompt.includes('[system]'), 'system block present')
assert(promptBuilt.prompt.includes('```doubao-tool\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'), 'assistant tool-call rendered as doubao-tool fence')
assert(promptBuilt.prompt.includes('[tool result: read_file]'), 'tool result tagged with tool name')
assert(promptBuilt.prompt.includes('[工具调用协议]'), 'tool contract appended')
console.log('prompt chars:', promptBuilt.prompt.length)

// --- task-protocol prompt shape: no fence contract; continuation styled as the cloud tool's own result ---
{
  const taskPrompt = buildPrompt({
    system: 'DSH system',
    tools: [{ name: 'run_code', description: '执行代码', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '列一下文件' }] }],
  }, null, false)
  assert(!taskPrompt.prompt.includes('[工具调用协议]'), 'task prompt omits the doubao-tool fence contract')
  assert(taskPrompt.prompt.includes('列一下文件') && taskPrompt.prompt.includes('DSH system'), 'task prompt keeps system and transcript')
  const contPrompt = buildTaskContinuationPrompt([
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'demo.txt' }] },
  ], [{ cloudToolName: 'Bash' }])
  assert(contPrompt.includes('[本地工具执行结果：Bash]') && contPrompt.includes('demo.txt'), 'task continuation presents DSH output as the cloud tool result')
  assert(contPrompt.includes('最终答复'), 'task continuation asks for a final answer once the task is done')
  assert(buildTaskContinuationPrompt([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], [{ cloudToolName: 'Bash' }]) === '', 'task continuation ignores non-tool messages')
}

// --- DSH incremental system prompt updates: later replace-notices supersede old sections ---
{
  const bigOldSdk = '## Writing code for run_code\n\n`run_code` takes two required arguments. ' + 'declare const x: number\n'.repeat(4000)
  const bigNewSdk = '## Writing code for run_code\n\n`run_code` takes two required arguments. ' + 'declare const x: number\n'.repeat(4100)
  const resolved = resolveSystemText([
    'You are an AI agent powered by DeepSeek Harness.',
    'You are a coding agent powered by the deepseek-v4.1-flash model.',
    'Extra rule that is never replaced.',
    bigOldSdk,
    'The following replaces the earlier instructions from deployment:persona-prefix.',
    'You are a coding agent powered by the person-deepseek-v4-1-flash-261017 model.',
    'The following replaces the earlier instructions from tools:sdk.',
    bigNewSdk,
  ])
  assert(resolved.includes('Extra rule that is never replaced.'), 'unrelated system sections survive replacements')
  assert(resolved.includes('person-deepseek-v4-1-flash-261017'), 'persona prefix replaced by the latest version')
  assert(!resolved.includes('deepseek-v4.1-flash model'), 'old persona prefix dropped after replacement')
  assert(resolved.split('## Writing code for run_code').length === 2, 'old run_code SDK section replaced, not duplicated')
  assert(resolved.includes('declare const x: number\n'.repeat(4100).trimEnd()), 'new SDK section kept')
  assert((resolved.match(/declare const x: number/g) || []).length === 4100, 'only one copy of the SDK declaration remains')
  const resolvedPrompt = buildPrompt({
    tools: [{ name: 'run_code', description: '执行代码', parameters: { type: 'object', properties: {} } }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }, { type: 'text', text: 'You are a coding agent powered by the old model.' }, { type: 'text', text: bigOldSdk }] },
      { role: 'system', content: [{ type: 'text', text: 'The following replaces the earlier instructions from deployment:persona-prefix.' }, { type: 'text', text: 'You are a coding agent powered by the new model.' }, { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' }, { type: 'text', text: bigNewSdk }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  assert(resolvedPrompt.prompt.includes('new model') && !resolvedPrompt.prompt.includes('old model'), 'buildPrompt resolves system replacement notices')
  assert((resolvedPrompt.prompt.match(/declare const x: number/g) || []).length === 4100, 'buildPrompt keeps a single resolved SDK copy')
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function ask(model, text, extra = {}) {
  const chunks = []
  let final = null
  for await (const c of adapter.stream({
    provider: PROVIDER_ID, model,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    ...extra,
  })) {
    chunks.push(c)
    if (c.type === 'finish') final = c
  }
  const visible = chunks.filter(c => c.type === 'block-end' && c.block.type === 'text').map(c => c.block.text).join('')
  const reasoning = chunks.filter(c => c.type === 'block-end' && c.block.type === 'reasoning').map(c => c.block.text).join('')
  const calls = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  return { final, visible, reasoning, calls }
}

if (live) {
  const identity = readClientIdentity()
  console.log('identity:', JSON.stringify({ pcVersion: identity.pcVersion, chromiumVersion: identity.chromiumVersion, deviceId: identity.deviceId ? 'yes' : 'no' }))

  // --- live call 1: work model plain text ---
  console.log('\n--- live: work model (豆包 2.2 Turbo) plain question ---')
  const r1 = await ask('seed-2-2-preview', '用一句话回答：1+1 等于几？', { reasoningEffort: 'high' })
  console.log('finish:', JSON.stringify(r1.final), '| reasoning chars:', r1.reasoning.length, '| text:', r1.visible.slice(0, 200))
  assert(r1.final?.reason?.kind === 'stop', 'work model finishes with stop')
  assert(r1.visible.includes('2'), 'work model answers the question')
  await sleep(3000)

  // --- live call 2: chat model plain text ---
  console.log('\n--- live: chat model (豆包 专家) plain question ---')
  const r2 = await ask('3', '用一句话回答：2+3 等于几？')
  console.log('finish:', JSON.stringify(r2.final), '| reasoning chars:', r2.reasoning.length, '| text:', r2.visible.slice(0, 200))
  assert(r2.final?.reason?.kind === 'stop', 'chat model finishes with stop')
  assert(r2.visible.includes('5'), 'chat model answers the question')
  await sleep(3000)

  // --- live call 3: work model tool contract (plain-chat fence protocol; opt out of the default task protocol) ---
  console.log('\n--- live: work model (DeepSeek V4.1 Flash) tool call via chat protocol ---')
  const toolDef = [{ name: 'write_file', description: '把文本内容写入指定路径的文件（会覆盖已有内容）', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径' }, content: { type: 'string', description: '要写入的文本' } }, required: ['path', 'content'] } }]
  process.env.DSH_DOUBAO_CHAT_PROTOCOL = '1'
  const r3 = await ask('person-deepseek-v4-1-flash-261017', '请用 write_file 工具把 demo/hello.txt 写成 hello world。', { reasoningEffort: 'low', tools: toolDef })
  delete process.env.DSH_DOUBAO_CHAT_PROTOCOL
  console.log('finish:', JSON.stringify(r3.final))
  console.log('tool calls:', JSON.stringify(r3.calls))
  assert(r3.final?.reason?.kind === 'tool-calls', 'tool request finishes with tool-calls')
  assert(r3.calls.length >= 1 && r3.calls[0].name === 'write_file', 'tool call parsed with declared name')
  const callArgs = r3.calls.length ? JSON.parse(r3.calls[0].arguments) : {}
  assert(String(callArgs.path || '').includes('hello.txt') && String(callArgs.content || '').includes('hello world'), 'tool arguments carry path and content')
  assert(!r3.visible.includes('doubao-tool'), 'doubao-tool fence is not leaked into visible text')
  await sleep(3000)

  // --- live call 4: another work model (third-party model routed by the client) ---
  console.log('\n--- live: work model (Qwen 4 Max) plain question ---')
  const r4 = await ask('person-qwen4-max', '用一句话回答：5+6 等于几？', { reasoningEffort: 'high' })
  console.log('finish:', JSON.stringify(r4.final), '| text:', r4.visible.slice(0, 200))
  assert(r4.final?.reason?.kind === 'stop', 'third-party work model finishes with stop')
  assert(r4.visible.includes('11'), 'third-party work model answers the question')
}
console.log(process.exitCode ? '\nSMOKE: FAILED' : '\nSMOKE: PASSED')