# dsh-connect-doubao-native

把豆包（Doubao）模型以**纯模型反代**的方式接入 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)：

- **DSH 负责 agent、工具调用和上下文**；豆包只负责回答问题。
- **插件自己登录豆包**：内置真实 Chrome/Edge 浏览器登录（默认，独立 vault 长期保存登录态）与纯接口扫码登录（`login --qr`），**不需要一直开着豆包桌面客户端**，也不依赖任何 API Key。
- 兼容从本机已登录的豆包桌面客户端读取登录态（可选，用于无感迁移）。
- 豆包侧每次请求产生的临时对话会**自动删除**，不在豆包账号的对话列表里堆积。
- 注册为 DSH 原生模型供应商 **「豆包（桌面端）」**（route id：`doubao-native`），共 **22 个模型**（「工作」模式 20 个 + 「对话」模式 2 个）。

> 本项目与豆包（字节跳动）官方无关，使用的是豆包客户端/网页端自己的接口与登录态，仅供个人学习与自用。模型额度与计费仍走你自己的豆包账号。

## 提供的模型

模型清单实时读自已安装客户端「工作」/「对话」模式菜单（`Preferences` → `frontend-request-cache` 的 `modeSelectData.menuConfV2`），读不到时退回内置目录。模型 id 即客户端的 `model_item_key`，每个模型保留自己的推理强度档位、上下文窗口和客户端菜单标签。

### 「工作」模式模型（20 个）

| 模型 id | 显示名 | 推理强度档位（默认） | 上下文 |
| --- | --- | --- | --- |
| `9` | 豆包 自动（小额免费） | 低 / 中 / 高 / 自动（自动） | 256k |
| `seed-2-2-preview` | 豆包 2.2 Turbo（限时优惠 0.05x） | 低 / 中 / 高（高） | 256k |
| `person-deepseek-v4-1-flash-261017` | DeepSeek V4.1 Flash（1214 更新 0.01x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `seed-lite-7b` | 豆包 2.1 Lite（限时优惠 0.01x） | 低 / 中 / 高 / 自动（自动） | 256k |
| `5` | 豆包 2.1 Pro（0.65x） | 低 / 中 / 高（高） | 256k |
| `person-kimi-k3-1-pro-highspeed-261111` | Kimi K3.1 Pro 高速（1.44x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-kimi-k3-1-pro-261111` | Kimi K3.1 Pro（0.95x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-qwen4-max` | Qwen 4 Max（0.47x） | 低 / 高 / 极高（高） | 300k |
| `person-glm-5-4` | GLM 5.4（0.80x） | 低 / 高 / 最高（高） | 300k |
| `person-deepseek-v4-pro-ga-260813` | DeepSeek V4 Pro（0.46x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-kimi-k3-261111` | Kimi K3（1.48x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-glm-5-3-261111` | GLM 5.3（0.80x） | 低 / 高 / 最高（高） | 300k |
| `person-glm-5-3-flash-261111` | GLM 5.3 Flash（0.08x） | 低 / 高 / 最高（高） | 300k |
| `person-qwen3-8-max` | Qwen 3.8 Max（0.74x） | 低 / 高 / 极高（高） | 300k |
| `person-qwen3-8-flash` | Qwen 3.8 Flash（0.05x） | 低 / 高 / 极高（高） | 300k |
| `person-minimax-m4` | MiniMax M4（0.38x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-minimax-m4-highspeed` | MiniMax M4 高速（0.76X） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |
| `person-mimo-v2-6-pro` | MiMo V2.6 Pro（0.07x） | 低 / 中 / 高（高） | 300k |
| `person-mimo-v2-6-flash` | MiMo V2.6 Flash（0.03x） | 低 / 中 / 高（高） | 300k |
| `person-step-5` | Step 5（0.38x） | 低 / 中 / 高 / 极高 / 最高（高） | 300k |

> 括号里的倍率/优惠标签来自豆包客户端菜单，仅作徽标展示；实际按豆包账号额度计费。

### 「对话」模式模型（2 个）

| 模型 id | 显示名 | 推理强度 |
| --- | --- | --- |
| `0` | 豆包 快速 | 低 / 中 / 高（低） |
| `3` | 豆包 专家 | 低 / 中 / 高（中） |

## 工作原理

```
DSH ──GenerateOptions──▶ DoubaoDesktopAdapter.stream()
                            │
                            ├─ 1. 登录态：
                            │     首选 ~/.dsh/doubao-native-session.json
                            │     （插件自带扫码登录 / 豆包客户端会话缓存）；
                            │     客户端开着时也可扫描其 NetworkService 内存拿 sessionid。
                            │
                            ├─ 2. 把 DSH 会话压平成一段 prompt：
                            │     system + 多轮消息 + 工具调用协议（仅「对话」模式模型）
                            │
                            ├─ 3. POST https://www.doubao.com/chat/completion（SSE）
                            │     「工作」模式 20 个模型默认按工作任务发送：
                            │       agent_mode 1 / mode_id 3 / conversation_mode 2（续轮复用 conversation_id）
                            │       带上 general_task_param（本机工作区 + DSH 专属 local_device_id）
                            │     并轮询 /alice/office/tool_local/msg/ack 接住云端 agent 的本地工具调用
                            │       （Bash → run_code/pwsh，Write/Edit/Read → 对应 DSH 工具）
                            │     「对话」模式 2 个模型（或 DSH_DOUBAO_CHAT_PROTOCOL=1）按普通对话发送：
                            │       agent_mode 2 / mode_id 1 / conversation_mode 1
                            │     都带上模型自己的 model_item_key 与 model_extra_params
                            │
                            ├─ 4. 解析 STREAM_CHUNK：
                            │     「工作」模式：tool_local 里的 tool_call → DSH tool-call 块；
                            │       DSH 执行完后，插件把结果作为「本地工具执行结果」续轮回灌同一个云端任务对话
                            │     「对话」模式：reasoning 块 → reasoning-delta；text 块 → text-delta；
                            │       ```doubao-tool {...}``` 围栏 → DSH tool-call 块
                            │     （工具始终由 DSH 执行，下一轮把结果回灌 prompt/续轮）
                            │
                            └─ 5. 请求结束后删除本次临时对话（「工作」模式走 /im/conversation/batch_del_user_conv，
                                  否则走 /samantha/im/conversation/batch_delete；
                                  可用 DSH_DOUBAO_KEEP_CONVERSATIONS=1 关闭）
```

### 登录态：插件自有登录（真实浏览器优先）

默认执行 `dsh-connect-doubao-native login` 会启动一个独立的 Chrome/Edge 窗口打开豆包网页：

1. 用户在真实浏览器里完成豆包登录（扫码、手机号验证码或页面要求的身份验证均可）；
2. 插件通过浏览器调试端口读取 `doubao.com` 的完整 cookie jar（含 HttpOnly 的 `sessionid`），写入插件自有 vault `~/.dsh/doubao-native-vault.json`（仅当前用户可读写）；
3. 登录成功后浏览器窗口自动关闭，之后豆包桌面客户端可以完全不开。

如果账号走裸接口扫码不被风控拦（`error_code=2046` 表示需要真实浏览器/身份验证），可以用 `login --qr` 走纯 Passport 扫码流程（本地二维码页面）。旧 CLI 的 `lib/auth.js` 扫码实现仍然保留。

登录后 DSH 每次请求都从 vault 读取，服务端响应轮换的 `x-ms-token` / `Set-Cookie` 会自动回写 vault。vault 与旧的桌面端缓存 `~/.dsh/doubao-native-session.json` 分开保存，运行中的旧 DSH 实例或桌面客户端内存扫描不会覆盖插件自有登录态。若豆包侧让登录态失效，重新执行一次 `login` 即可；也兼容从运行中的豆包桌面客户端自动抓取登录态（`lib/session.ps1`，Windows）。

### 工具调用（「工作」模式：tool_local 桥；「对话」模式：文本围栏桥）

豆包 `/chat/completion` 没有 OpenAI 式原生 `tools` 字段。普通对话请求里豆包服务端会注入自己的产品身份提示，模型会把压平后的 `[system]` 提示词当成用户粘贴的内容，通常不会按 `doubao-tool` 围栏调用工具，所以插件对两类模型用了不同的桥：

**「工作」模式 20 个模型（`agent_mode 1`，默认，0.4.3 起）**——走豆包自己的「工作任务」agent：

1. 请求带上 `general_task_param`（工作区、`runtime_type: 2`、由本机设备 ID 派生的 DSH 专属 `local_device_id`），让云端 agent 的本地工具调用下发到本插件而不是豆包桌面客户端；
2. 插件作为客户端壳子轮询 `/alice/office/tool_local/msg/ack`，应答工作区初始化命令（`cmd_call`），并接住云端 agent 的 `tool_call`（例如 `Bash` → DSH `run_code`/`pwsh`，`Write`/`Edit`/`Read` → DSH `write`/`edit`/`read`）；
3. 插件给云端回一个「已交由本机宿主执行，结果下条消息返回」的工具结果并结束本轮；DSH 执行完工具后，下一轮请求复用同一个云端对话（`conversation_id` + 仅发送增量），把结果作为「本地工具执行结果：<云端工具名>」回灌给云端 agent，由它继续下一步或给出最终答复；
4. 任务结束（云端给出最终答复、没有新的工具调用）时自动删除豆包侧对话记录；
5. 这条路径不需要客户端在线，也不要求开启豆包桌面客户端；`DSH_DOUBAO_TASK_PROTOCOL=0`（或 `DSH_DOUBAO_CHAT_PROTOCOL=1`）可强制退回普通对话 + 文本围栏。

**「对话」模式 2 个模型（`agent_mode 2`）**——文本围栏桥：

1. DSH 请求带 `tools` 时，在 prompt 末尾追加「[工具调用协议]」段（工具 JSON Schema + 调用格式 + 硬性规则）；
2. 流式过程中 `ToolFenceSplitter` 过滤 ```` ```doubao-tool ```` 围栏，避免漏进可见文本；
3. 流结束后把围栏里的 `{"name":"...","arguments":{...}}` 解析成 DSH `tool-call` 块（`finish.reason.kind = 'tool-calls'`），DSH 执行后以 `[tool result: 工具名]` 回灌；历史里的 `tool-call` 块也会还原成同样的围栏格式。

### 自动清理对话记录

每次请求都会在豆包服务端新建一个临时对话（SSE_ACK 返回 `conversation_id`），插件在任务结束/流中断后把它删掉，避免账号对话列表里越堆越多。

- **「工作」模式（默认）**：请求走的是豆包桌面客户端的工作任务通道，创建的对话属于桌面端「工作」列表里的**正式会话**。`/samantha/im/conversation/batch_delete` 虽然返回 `code=0`，但不会把它从「工作」列表里删掉。插件改用桌面客户端删除按钮真正走的 IM 网关接口 `POST /im/conversation/batch_del_user_conv`（`cmd: 4171`）：请求体是 JSON 信封 `{"cmd":4171,"uplink_body":{"batch_delete_user_conversation_uplink_body":{"conversation_id":["…"],"delete_all":false,"conversation_type":3}},"sequence_id":"<uuid>","channel":2,"version":"1"}`，`content-type` 必须是 `application/json; encoding=utf-8`，URL 还必须带 `aid` / `device_id` 等客户端 query 参数（缺了会返回 `712012002 不支持编码类型` 或 `712010202 参数错误`）。成功后 `status_code=0` 且 `result[conversationId]=true`。
- **「对话」模式 / 回退**：仍用 `POST /samantha/im/conversation/batch_delete`。
- 需要保留记录时设 `DSH_DOUBAO_KEEP_CONVERSATIONS=1`。

## 安装

要求：DSH `0.3.0-rc.1` 及以上（`<0.4.0-0`）、Node.js 22+。不依赖任何 npm 包。

### 从源码 / GitHub 安装

```powershell
git clone https://github.com/ffaddd-ddd/dsh-connect-doubao-native.git
dsh plugin --profile desktop add "file:.\dsh-connect-doubao-native"
```

### 从 tarball 安装

```powershell
node node_modules/npm/bin/npm-cli.js pack        # 在源码目录生成 dsh-connect-doubao-native-0.4.4.tgz
dsh plugin --profile desktop add .\dsh-connect-doubao-native-0.4.4.tgz
```

> 升级或改源码后，先 `dsh plugin --profile desktop remove dsh-connect-doubao-native` 再 `add`，然后**重启 DSH**（bundle 插件重启后生效）。Windows 下若 DSH 运行时持有锁，可删除 profile 目录的 `package.json.lock*` 再重试。

### 登录

```powershell
dsh plugin --profile desktop exec dsh-connect-doubao-native login
```

会打开一个独立的 Chrome/Edge 窗口进入豆包网页，在窗口里完成登录（扫码或手机号验证码等）即可；登录成功后窗口自动关闭并把登录态保存到 `~/.dsh/doubao-native-vault.json`。之后在 DSH 模型选择器里选择「豆包（桌面端）」下的任一模型。部分账号的裸接口扫码会被豆包风控拦截（`2046`），所以默认使用真实浏览器登录；需要旧版纯接口扫码时用 `login --qr`。

其他 CLI 命令：

```powershell
dsh plugin --profile desktop exec dsh-connect-doubao-native status [--json] [--verify]
dsh plugin --profile desktop exec dsh-connect-doubao-native doctor [--json]
dsh plugin --profile desktop exec dsh-connect-doubao-native logout
```

> 如果 `dsh plugin ... exec` 在你的环境里卡住或找不到命令，可以直接运行已安装插件里的 CLI：
> ```powershell
> node "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-connect-doubao-native\lib\bin.js" login
> ```
> 其余命令把 `login` 换成 `status --verify` / `doctor` / `logout` 即可。

如果本机已经登录并运行着豆包桌面客户端，也可以不执行 `login`：插件首次调用时会自动读取其登录态并写入缓存。但 `login` 是完全不依赖桌面客户端的插件自有登录方式。

## 环境变量（可选）

| 变量 | 作用 |
| --- | --- |
| `DSH_DOUBAO_SESSION_CACHE_HOURS` | 登录态缓存最长可用小时数；默认不设置＝不按时间过期（直到豆包接口返回登录失效）。 |
| `DSH_DOUBAO_SKIP_MEMORY_SCAN=1` | 跳过豆包客户端进程内存扫描，强制只用插件缓存。 |
| `DSH_DOUBAO_KEEP_CONVERSATIONS=1` | 不自动删除豆包侧的临时对话记录。 |
| `DSH_DOUBAO_NATIVE_DEBUG=1` | 把工具调用/ack 等细节日志写入 `~/.dsh/doubao-native-task.log`（每次请求的 `request ...` 一行默认就会写）。 |
| `DOUBAO_NATIVE_USER_DATA` | 指定豆包 `User Data` 目录（默认自动探测 `%LOCALAPPDATA%\Doubao\User Data` 等）。 |
| `DOUBAO_NATIVE_APP_DIR` | 指定豆包安装目录（默认自动探测常见路径，用于读版本号）。 |
| `DSH_DOUBAO_QUERY_DEVICE_ID` | 覆盖请求查询串里的 `device_id` / `tea_uuid` / `fp`（排查用）。 |
| `DSH_DOUBAO_WORKSPACE` / `DSH_DOUBAO_TASK_DEVICE_ID` | 仅旧版工作任务协议（`DSH_DOUBAO_TASK_PROTOCOL=1`）使用。 |
| `DSH_DOUBAO_TASK_PROTOCOL=1` | 实验性回退：工作模式模型改回 0.2.x 的 Agent-GeneralTask + `tool_local` 桥接。 |
| `DSH_DOUBAO_LOGIN_UA` | 覆盖扫码登录时使用的 User-Agent。 |
| `DSH_DOUBAO_NO_OPEN=1` | `login --qr` 时不自动打开浏览器（只打印 URL/二维码文件）。 |
| `DSH_DOUBAO_BROWSER` | 浏览器登录使用的 Chrome/Edge 可执行文件路径（默认自动查找）。 |
| `DSH_DOUBAO_BROWSER_PROFILE` | 浏览器登录使用的独立用户数据目录（默认 `~/.dsh/doubao-browser-profile`）。 |
| `DSH_DOUBAO_LOGIN_QR=1` | 强制 `login` 使用旧版纯接口扫码流程（等同 `--qr`）。 |

## 已知限制

- **非官方接口**：使用的是豆包自己的私有接口与登录态，可能因客户端/服务端升级而失效；短时间高频调用会被豆包侧限流（错误码 `710022004`，映射为 `RATE_LIMIT`）。仅供个人本机自用，**不要分发登录态缓存**。
- **登录态失效**：豆包没有公开的 OAuth refreshToken 接口；插件会长期保存 cookie 并回写服务端轮换的 cookie，但若豆包侧判定 sessionid 失效，需要重新执行一次 `login`（不需要桌面客户端）。
- **仅 Windows 需要 PowerShell 辅助脚本**：`lib/session.ps1` 仅在从运行中的豆包客户端抓会话时使用；扫码登录和纯缓存调用跨平台可用。
- **第三方模型由豆包服务端代调**：工作模式里的 DeepSeek / Kimi / Qwen / GLM / MiniMax / MiMo / Step 走豆包侧路由，模型自称「豆包」属正常，实际可用模型与倍率以豆包菜单为准。
- **工作模式不返回思考正文**：摘要样式只显示回答文本；对话模式的「豆包 专家」有 reasoning 块。
- **文本围栏工具调用的固有局限**：模型不一定每次都遵守 `doubao-tool` 围栏格式；涉及「天气/查资料」等字样时，豆包可能触发自带联网搜索直接作答而不走 DSH 工具。解析失败或未声明的工具调用会被忽略。
- **每次请求都是新会话**：`/chat/completion` 是单轮 prompt，插件把 DSH 历史压平后整体发送；prompt 超过 200 KB 时会从最旧对话开始省略（总量 260 KB 硬上限），并会按 DSH 的系统提示词替换语义合并 `role: system` 消息。token 计数为估算值。
- **无图片输入**：模型声明为 `text` 模态，图片/文件会被投影成占位文本。
- **自动删除对话**：默认删除插件创建的临时对话（best-effort，失败不影响回答，详见 `~/.dsh/doubao-native-task.log` 的 `cleanup ...` 行）。

## 排错

| 现象 | 处理 |
| --- | --- |
| 模型选择器里没有「豆包（桌面端）」 | 确认已 `dsh plugin --profile desktop add` 并**重启** DSH；查看 DSH 日志里 `dsh-connect-doubao-native` 有无加载报错。 |
| `AUTH`：未找到登录会话 | 执行 `dsh plugin --profile desktop exec dsh-connect-doubao-native login` 扫码登录；或启动一次已登录的豆包桌面客户端让插件自动写入缓存。 |
| `AUTH`：登录态无效 | 重新执行 `login` 扫码；或在客户端重新登录后重试。 |
| `RATE_LIMIT`（710022004） | 被豆包侧限流：停一会儿再试，或换一个模型。 |
| `EMPTY_RESPONSE` | 豆包没返回内容，重试或换模型。 |
| `613020001` 请求过大 | 检查 `~/.dsh/doubao-native-task.log` 最近一条 `request model=... promptBytes=...`；插件默认有 200KB/260KB 上限，若仍超限请缩短会话。 |
| 工具调用没发生 | 全部模型走 `doubao-tool` 文本围栏：把任务说得更明确（「请用 xxx 工具…」）；看 task log 里最近一条 `request ... tools=[...]` 确认 DSH 有没有声明工具。 |
| 豆包对话列表里仍有记录 | 默认会自动删除；若设了 `DSH_DOUBAO_KEEP_CONVERSATIONS=1` 请去掉；或看 task log 的 `cleanup conversation=... ok=...`。 |

## 开发与测试

```powershell
# 离线检查（目录、请求体、prompt 压平、工具协议拼装；不发网络请求）
node test/smoke.mjs

# 真机冒烟（会调用豆包接口；需要已登录的豆包会话）
node test/smoke.mjs --live
```

CLI 可单独运行：

```powershell
node lib/bin.js login
node lib/bin.js status --verify
node lib/bin.js doctor
node lib/bin.js logout
```

### 目录结构

```
dsh-connect-doubao-native/
├─ package.json            # dsh.bundle.patch 清单 / exports / bin
├─ cordis.patch.yml        # 向 DSH profile insert 本插件
├─ locale/{zh,en}.json     # 展示元数据
├─ icons/icon.svg          # 供应商图标
├─ lib/
│  ├─ index.js             # Cordis 入口 + DoubaoDesktopAdapter + prompt/SSE/工具围栏 + 自动清理
│  ├─ auth.js              # 豆包 Passport 扫码登录与 cookie jar
│  ├─ browser-login.js     # 真实 Chrome/Edge 登录并通过 CDP 读取 cookie jar
│  ├─ bin.js               # CLI：login / status / doctor / logout
│  └─ session.ps1          # 可选：读取运行中的豆包客户端登录态（Windows 内存扫描）
└─ test/smoke.mjs          # 离线 + 真机冒烟
```

### 关键实现位置（`lib/index.js`）

- `readDoubaoSession()` / `readPersistedSession()` / `persistSession()`：登录态读取、长期缓存与 cookie 轮换回写
- `readClientIdentity()`：`pc_version` / `chromium_version` / `device_id`
- `getModels()` / `getWorkModels()` / `getChatModels()` / `discoverModels()`：读取客户端菜单模型目录，退回内置目录
- `buildChatBody()` / `buildQuery()` / `buildHeaders()`：豆包 `/chat/completion` 请求体与请求头
- `buildPrompt()` / `buildToolContract()` / `resolveSystemText()`：DSH 消息压平为 prompt
- `DoubaoBlockCollector` / `extractSseFrames()`：解析 SSE 帧与 `content_block`
- `ToolFenceSplitter` / `parseToolCalls()`：流式过滤 `doubao-tool` 围栏并转成 tool-call
- `deleteDoubaoConversation()`：删除本次临时对话
- `DoubaoDesktopAdapter`：完整实现 DSH `LlmAdapter` 的 8 个方法（`providerInfo` / `providerRetryPolicy` / `imageRequestPricing` / `imageRequestTarget` / `listModels` / `resolveModel` / `prepareCall` / `stream`）

### 客户端接口勘察（2026-12）

对照豆包桌面端 `local_webcontents` 资源核验后的结论：

- 豆包客户端**没有**对外可用的官方「纯模型 API / API Key / OpenAI 兼容端点」；聊天模型调用只有 cookie 鉴权的 `POST /chat/completion`（主客户端，protobuf-JSON）与 `POST /samantha/chat/completion`（AI 侧栏）。
- 鉴权依赖 `sessionid` 等 cookie，由服务端 `Set-Cookie` 轮换；没有可脱离浏览器的 `refresh_token` 接口。客户端 API 表中的 `/oauth/token` 是第三方应用 OAuth 授权码换取接口（`app_key/code/device_id/version_tag/Base`），与模型调用无关。
- 当前模型菜单可通过 `POST /alice/slot/mode_model/menu` 获取；实测返回 22 个模型（工作模式 20 个 + 对话模式 2 个），并给出每个模型的 `model_extra_params`（如 `memory_profile: "300k_230"`、`total_window_size: "300000"`）。
- 豆包服务端会统一注入自身产品/身份提示，模型自称「豆包」不能作为底层是否串模型的证据；客户端请求能保证的是所选 `model_item_key` 与请求字段一致，实际底层调度在豆包服务端，外部无法独立验证。需要可验证的独立模型时，应使用火山方舟/DeepSeek 等官方 API Key。

## 更新记录

- **0.4.4**：修复「工作」模式临时对话残留在豆包客户端「工作」对话栏的问题——任务对话属于桌面端正式会话，网页端 `samantha/im/conversation/batch_delete` 删不掉；改用桌面客户端删除按钮的 IM 网关接口 `/im/conversation/batch_del_user_conv`（cmd 4171，JSON 信封 + `content-type: application/json; encoding=utf-8` + `aid`/`device_id` query），网页端接口保留作回退。
- **0.4.3**：「工作」模式 20 个模型默认改回「工作任务」`tool_local` 桥（`agent_mode 1 / mode_id 3`）：云端 agent 的本地 `tool_call`（`Bash` / `Write` / `Edit` / `Read`）由插件作为客户端壳子经 `/alice/office/tool_local/*` 接住并映射成 DSH 工具调用；DSH 执行完的结果以「本地工具执行结果：<云端工具名>」续轮回灌同一云端对话（修复续轮被云端当成未知 `run_code` 工具而重复调用的问题），任务结束时自动删除豆包侧对话。任务模式不再附加 `doubao-tool` 文本围栏协议（它与云端 agent 自己的本地工具冲突）。普通对话 + 文本围栏仍用于「对话」模式模型，可用 `DSH_DOUBAO_CHAT_PROTOCOL=1` 强制启用。
- **0.4.2**：按桌面客户端真实请求体修正 `model_extra_params`——转发菜单里每个模型自己的 `memory_profile` / `total_window_size` / `provider_id`，不再用写死的 `input_token_limit: 256k` 覆盖；`model_config.reasoning_effort` 改为与服务端一致的整数档位。
- **0.4.1**：默认登录改为真实 Chrome/Edge 浏览器登录（通过 CDP 读取完整 cookie jar），绕过裸接口扫码的 2046 风控；插件自有登录态改存独立 vault `~/.dsh/doubao-native-vault.json`，避免被旧 DSH 实例或桌面端缓存覆盖；识别 2046 身份验证并给出明确提示；保留 `login --qr` 纯接口扫码。
- **0.4.0**：新增插件自有扫码登录（`login` / `status` / `doctor` / `logout` CLI），登录后不再依赖豆包桌面客户端；支持保存完整 cookie jar 并自动回写轮换 cookie；每次纯模型请求结束后自动删除豆包侧临时对话（`DSH_DOUBAO_KEEP_CONVERSATIONS=1` 可保留）；恢复开源发布。
- **0.3.1**：登录态缓存默认不再按 72 小时过期，客户端关闭后长期可用。
- **0.3.0**：工作模式模型改用普通对话请求（`agent_mode 2 / mode_id 1`），全部 22 个模型统一由 DSH 执行工具，不再走工作任务 `tool_local` 执行通道。
- **0.2.5**：按 DSH 系统提示词替换语义合并 `role: system`，修复长会话切换模型 `613020001`；每次请求记录 `request ...` 日志。
- **0.2.4**：登录态持久缓存、`x-ms-token` 轮换回写。
- **0.2.3**：工作模式模型工具桥接（旧 `tool_local` 协议）。
- **0.2.2**：补齐 `LlmAdapter` 方法（`imageRequestPricing` 等）。
- **0.2.0**：接入客户端「工作」模式 20 个模型。
- **0.1.0**：接入「对话」模式 2 个模型。

## 开源协议与致谢

本项目代码采用 **MIT License**（见 [`LICENSE`](LICENSE)）。参考的第三方项目及其原始许可声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)：

- [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) — **MIT**，Copyright (c) 2026 LaoDing。仅参考其插件形态、插件自有凭据缓存与 CLI 设计思路；本项目**没有**使用 WorkBuddy 的接口协议，也未复制其源码。
- [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao) — **MIT**，Copyright (c) 2026 Wahwayhale。参考其对豆包 `/chat/completion` 请求体、SSE 帧格式与工具围栏协议的研究；本插件为独立实现。
- [Lyco-team/lilyco-switch / switch-protocol](https://github.com/Lyco-team/lilyco-switch) — **MIT OR Apache-2.0**。仅参考公开的豆包 Passport 扫码登录协议流程，JavaScript 实现为独立编写。

如果后续引入任何第三方源码，请按对应原作者的许可保留版权与许可声明。

## License

MIT。第三方组件/协议参考的版权与许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。