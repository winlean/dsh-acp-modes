# dsh-acp-modes

给 DeepSeek Harness 增加**固定的 ACP 模式**：一个模式绑定一个本机 Agent Client Protocol（ACP）CLI。选中该模式后，提示词、模型、对话循环和工具都由外部 CLI 掌管；DSH 保留聊天界面、会话日志、取消操作、审批入口和结构化提问对话框，并锁住模式的 DSH 模型路由。可选的内置 MCP 工具桥还能按白名单，把 DSH 已连接的工具（例如 Notion 插件）提供给外部 CLI。

当前 bundle 包含并验证了两个模式：

- **Antigravity (ACP)** — 使用本机 Google Antigravity CLI：`~/.local/bin/agy acp --process-per-session`
- **Codex (ACP)** — 通过本机 `codex-acp` 适配器使用 Codex CLI：`~/.local/bin/codex-acp`。需要 Codex CLI 已登录（`codex login`），并安装适配器（例如 `npm install -g --prefix ~/.local @agentclientprotocol/codex-acp@2.17.0`）。

在 DSH **0.4.0-alpha.1** 上安装（`engines.dsh` 为 `^0.4.0-alpha.1`）；本机验证版本：Antigravity CLI `1.6.1`、Codex CLI `0.179.0`、`codex-acp` `2.17.0`。DSH 从 0.3.x 升级到 0.4.0-alpha.1 后需要重新加载或重启 DSH；旧版本声明会导致整个 ACP bundle 被版本检查跳过，表现为 ACP 预设和模型提供方消失。

## 使用

1. 先在终端确认外部 CLI 已经登录并且能启动 ACP：

   ```sh
   ~/.local/bin/agy models
   ```

   Codex 需要先完成 `codex login`，再确认 `~/.local/bin/codex-acp` 存在（适配器安装命令见上）。

2. 安装并启用 `dsh-acp-modes` bundle（本工作区已经安装）。
3. 新建会话，在 **Agent 预设**选择器中选择 **Antigravity (ACP)** 或 **Codex (ACP)**。
4. 发送消息。消息（当前轮的文字、已保存图片和文件路径引用）会发送到外部 CLI，回复的正文和思考内容会流式进入 DSH。

### 这个模式里什么由谁管理

| 项目 | 管理者 |
|---|---|
| 提示词、系统指令、上下文压缩、内部循环 | 外部 ACP CLI |
| 实际使用的模型、推理强度、CLI 内部工具 | 外部 ACP CLI |
| 会话界面、消息日志、取消、运行状态 | DSH |
| 工具权限审批 | 默认走 DSH 的审批界面（`permission: ask`） |
| 结构化提问/多选 | 外部 CLI 发起 ACP form elicitation，DSH 用原生选择题对话框呈现 |

选中 ACP 模式时，插件会把外部 CLI 的**模型**和**思考强度**分开接入 DSH：

- 优先读取 `session/new` 的 `configOptions`：`model` 下拉选项成为 DSH 的模型列表，`thought_level` 下拉选项成为 Effort（思考强度）选项；
- Antigravity 还会返回非标准的 `models.availableModels`，其中用组合 ID 表示“基础模型 + 思考强度”（例如 `gemini-4-neon-high`、`gemini-4-carbon-high`）。插件只用这些组合项推导每个基础模型实际可选的思考强度（Neon/Helium/Hydrogen 有 low/medium/high/xhigh，Carbon 与 Claude 有 low/medium/high，Orchestrator 没有思考强度），不再把组合 ID 当成模型名展示；
- 如果没有 `models.availableModels`（Codex ACP 适配器属于这种情况），插件默认通过临时 ACP 会话逐个切换模型，读取该模型实际的 `thought_level` 选项；适配器明确拒绝选择的模型会从 DSH 模型中剔除。这样 Codex 每个模型的 Effort 列表也是准确的；
- 如果 mode 配置了 `modelsFile`（内置 Codex 模式指向 `~/.codex/models_cache.json`），插件还会把 CLI 上报的模型与该文件交叉过滤：只保留 `visibility` 不为 `hide` 且 `supported_in_api` 不为 `false` 的 `slug`/`id`。文件里的 `context_window` 与 `effective_context_window_percent` 会作为该模型的上下文窗口（例如 272000 × 95% = 258400）。Codex 适配器在上游模型列表刷新超时后可能继续上报已隐藏/不可用模型，这一步会把这些模型从 DSH 列表中隐藏；文件缺失或无效时不应用过滤；
- `modelsFile` 里的 `supported_reasoning_levels` 会直接映射为每个模型的 Effort（保留顺序和 description）；只要当前可见模型的 Effort 元数据都完整，插件就**跳过逐模型切换探测**。如果文件缺少某个模型的 `supported_reasoning_levels`，仍按旧逻辑通过 ACP 逐模型探测补齐。这样 Codex 的模型目录预热不再为每个模型多发一次 `session/set_config_option`；
- 发现过程中如果 `session/new` 没有返回模型目录，插件会再启动一个临时 ACP 会话重试一次，避免偶尔的空目录把单个占位模型缓存下来；
- 没有 `configOptions` 模型下拉框时，才退回使用 `models.availableModels` 的组合模型 ID（此时思考强度仍混在模型名里，这是 CLI 没有提供独立控制项时的回退）；两者都没有时使用 mode 配置的 `model` / `modelName` 占位模型。

所以 Antigravity 下 DSH 模型选择器显示基础模型（Gemini Neon、Gemini Carbon、Claude Opus 5.5 等），Codex 下显示适配器上报且未被 `modelsFile` 隐藏的可用 GPT 模型（GPT-6.3-Astra、GPT-6.2-Sol 等）；Effort 行单独显示所选模型支持的思考强度，不再出现“Gemini Neon (High)”这类把思考强度写进模型名的条目。发现过程仍会启动一个临时 ACP 会话；结果在内存中缓存 5 分钟，插件启动时后台预热一次，刷新后会发出 `llm/models-updated` 让 DSH 模型目录重新加载。CLI 的模型列表可能随账号/时间变化，插件每次重新发现都会使用当时的结果。

进入 ACP 模式时会默认选中 CLI 自己的当前模型。改选模型或 Effort 后，下一轮发送前会通过标准 `configOptions` 分别设置 `model` 与 `thought_level`；只有 CLI 不提供标准 `configOptions` 时才用 `session/set_model` 发送组合模型 ID。选择会记入 DSH 的会话日志。DSH 的默认 Effort 使用 CLI 当前有效的思考强度；若目标模型不支持当前强度，则使用该模型可选的最强一档（例如 Antigravity 的 High），所以 DSH Effort 显示与实际发送的强度一致。

模型选择锁定的是 **DSH provider 路由**，以及 CLI 实际提供的模型和思考强度：在 ACP 模式中改选 DeepSeek 等其他提供方会被拒绝；在其他预设中选择 ACP 专用路由会被拒绝；CLI 未列出的模型 ID、或所选模型不支持的思考强度也会被拒绝。ACP 会话选择 CLI 模型时，插件会绕过 `sessionController.selectModel` 的全局默认保存，只更新当前会话，因此不会把用户的默认模型改成 ACP 路由。空白会话首轮前切回 Standard 等模式会恢复进入 ACP 前的非 ACP 模型。

插件热重载或更新后会先保留会话日志中已选的 ACP 模型和 Effort，不会因为新插件实例的 CLI 模型目录尚未重新发现而把它们改回默认模型；等真实 CLI 目录发现完成后再校验。如果发现结果里模型已不存在、或该模型不再支持已选 Effort，才会回退到当前 CLI 默认模型。已经因旧版本更新被重置过的会话需要手动再选一次，之后更新会保留选择。

Web 客户端半会按当前会话再过滤一次模型选择器：在 ACP 会话中只显示当前模式对应的 provider 分组（例如 Codex 会话看不到 DeepSeek 或 Antigravity），在 Standard 等其他会话中隐藏所有 ACP provider 分组。`/model` 命令和输入框的模型按钮使用同一份过滤结果；Host 端的 provider 锁仍然保留作为第二道防线。客户端只拿到 Host 配置里安全同步的 `clientModes`（preset 与 provider），不会拿到命令行参数或环境变量。

### DSH MCP 工具桥（可选）

内置的 Antigravity 与 Codex 模式都配置了 `mcpTools: ['mcp__*']`，让外部 CLI 通过一个自动生成的本地 MCP server（名为 `dsh_tools`）看到 DSH 中已连接的工具，例如 Notion 插件提供的 `mcp__notion__*` 工具。桥本身是通用的，不包含任何 Notion 专用逻辑：

- `mcpTools` 是该模式暴露的 DSH 工具名 glob（`*` 通配，例如 `mcp__*`、`mcp__notion__*` 或具体工具名）；留空则不启用桥。只有该 DSH Agent 作用域实际可见的工具才可能被暴露。
- 每次 ACP `session/new` 时，插件为该 DSH 会话生成一个 stdio MCP server 条目：命令是 DSH 当前运行的 Node/Electron 运行时，参数是 bundle 内的 `mcp-server.js`。helper 通过只监听 `127.0.0.1` 的临时 HTTP RPC 端口访问 DSH Host，并携带随机的会话级 bearer token；ACP 状态销毁时撤销 token，插件卸载时关闭端口。
- helper 的工具发现与执行都转发回 DSH Host，调用 `ctx.tools` 和当前 DSH Agent，因此复用 DSH 的工具策略、审批和连接器授权。Notion 插件的 OAuth 凭据留在 DSH Host，不会交给外部 CLI。
- 默认 `toolLoading: on-demand` 的 MCP 工具（Notion 插件默认如此）不会出现在 Agent 工具列表里。桥会在列工具前通过 `mcpManager.probe` 获取该 server 的原始工具名，再在对应 DSH Agent 作用域调用 `mcp__<server>__load_tools`，之后才把加载出的工具暴露出去；`load_tools` 本身不暴露。
- 外部 CLI 看到的工具名会去掉已知的 DSH MCP 前缀，例如 `mcp__notion__notion-search` 显示为 `notion-search`；重名时回退到完整 DSH 名。外部 CLI 随后会按自己的 MCP 规则再加一层命名空间。

**安全与成本**：`mcpTools` 是暴露边界。默认的 `mcp__*` 会把 Notion 插件的写入/删除工具也一起暴露，并让外部 CLI 在 `tools/list` 时收到该连接器全部工具定义（本机当前 64 个），增加其上下文占用。如果只需要只读能力，请收窄为具体工具名，例如：

```yaml
mcpTools:
  - mcp__notion__notion-search
  - mcp__notion__notion-fetch
  - mcp__notion__notion-get-self
```

也可以把 DSH 原生工具名加入 `mcpTools`，但原生工具可能需要 DSH 会话和审批上下文，默认不启用。外部 CLI 自己的 ACP 权限流程仍然照常适用；桥不改变“外部 CLI 的工具调用不显示为 DSH 工具行”的限制。使用 Notion 工具前，需要先在 DSH 的 **Plugins** 页面安装并连接 Notion 插件。

### 选择对话框（ACP Elicitation）

当 DSH 的 `userQuestions` 服务可用时，插件会在 ACP `initialize` 中声明 `clientCapabilities.elicitation.form`。外部 CLI 发出 `elicitation/create`（`mode: "form"`）时，插件把 `requestedSchema` 转成 DSH 的选择题/多选/文本题，通过 `ctx.userQuestions.ask()` 在对应 DSH 会话显示；用户回答后，再把结果按 ACP `content` 返回给 CLI。

转换规则：

- `string` 的 `enum` / `oneOf` → 单选；`array` 的 `enum` / `anyOf` → 多选；没有枚举的 `string` → 文本输入；`boolean` → Yes/No；`number` / `integer` → 数字输入。
- 保留字段 id、标题、说明、默认值，并检查必填、`minLength` / `maxLength`、`pattern`、`min` / `max`、`minItems` / `maxItems` 等约束。`format` 只作为提示展示，最终仍由外部 CLI 校验；必填项缺失或答案不符合已检查的约束时，本次 elicitation 会被拒绝，不会回传错误类型的内容。
- DSH 的选择题界面始终允许自由输入。对没有配对 Other 字段的枚举/多选字段，如果自由输入不在声明选项中，本次 elicitation 会被拒绝；需要自由文本时，外部 CLI 应提供单独的 `string` 字段。
- Antigravity 会在每个选择题旁附带一个独立的 `<id>_other` 自由文本字段（标题为 `Other`）。插件会把它们合并到父选择题的 DSH 内置 Other 输入，不再生成额外的题卡：选中的选项回传到主字段，用户填写的自定义答案回传到 `<id>_other`。因此 Agy 的三个提问只显示三张题卡，而不是六张；没有配对 `<id>_other` 的普通自由文本字段仍按独立问题显示。
- 官方 `codex-acp` `2.17.0` 的 Codex user-input form 会为带自由输入的问题额外提供 `<id>_note` 字段和合成的 `None of the above` 选项。插件会把它们合并到父选择题的 DSH 内置 Other：不再显示第二张 “Additional answer or note” 题卡，也不显示合成的 `None of the above`；填写 Other 时回传主字段 `None of the above` 和 `<id>_note`（同时选中普通选项时两者都保留）。同步和异步 Codex 提问都使用实际字段标题作为题面，而不是通用提示 “Codex needs your input to continue.”。
- 只支持 `mode: "form"`。URL 模式、自定义模式、`object` 等未支持字段类型会直接拒绝；没有字段的表单显示 Continue/Cancel 确认。
- 没有可用的客户端答题器、当前会话 Agent 不存在或提问被取消时，插件拒绝/取消该请求，不会伪造回答。
- 问题作为当前会话的 DSH 原生提问卡显示在输入区；用户提交有效回答后，插件会把对应的问答记录为 DSH 原生的 `user-question-reply` 消息写入会话日志，在聊天消息列表里显示为标准问答气泡，并在重启续接的 transcript 中保留（取消/拒绝或未通过校验时不落盘）。对 `codex-acp` 的异步提问（`_meta.codex.delivery === "async"`），如果原回合已经结束才提交回答，插件会把它作为新的 DSH 跟进回合提交，让问答气泡和 Codex 的后续回复都能正常进入 DSH 消息列表。

这是 ACP 的标准 `elicitation/create` 通道。外部 CLI 是否把某种交互（例如 Codex 的 Plan 模式 `request_user_input`）映射到这个通道，取决于该 CLI 的 ACP 适配器；插件不接管 CLI 自己的模式或权限流程。普通 MCP 表单 elicitation 在适配器支持时会走同一通道。

旧版 `codex-acp` `1.13.0` 会把 Codex 的 `request_user_input`（`item/tool/requestUserInput`）转成标题以 `User input` 开头、`toolCall.kind: other`、并带有 `rawInput.question` 的 `session/request_permission` 请求。插件会识别这种请求并改用同一个 DSH 选择题界面，再把用户选中的选项映射回对应的 permission option；它不会被当作普通工具审批，也不会被 `permission` 预设自动放行或拒绝。普通工具审批仍按原来的权限规则处理。新版官方适配器提供标准 ACP elicitation / 异步问题能力，插件保留上述 permission 形状兼容，便于旧版适配器继续使用。

### 聊天中的文件链接与代码文件名

外部 CLI 常把代码引用写成 `[文件名](file:///绝对路径)`，也会在反引号里写文件名（例如 `` `MainScreen.kt` ``）。DSH 的 Markdown 渲染只把显式本地路径当作可打开的文件链接；带 `file://` 协议的链接会变成没有本地打开处理的普通锚点，而反引号文件名只有 DSH 自己记录到本轮写过/编辑过对应文件时才会变成可点击的 mention。ACP 模式的活动由外部 CLI 执行，DSH 没有这些工具记录，所以这些引用点击没有反应。

插件会在 ACP 助手正文流式输出时做两类兼容转换：

- 把 Markdown 行内链接/图片的目标以及 `<file:...>` 自动链接中的 `file:` URL 改写成本地路径（例如 `[SpeechProviders.kt](/Users/.../SpeechProviders.kt)`）；链接文字、标题和 `#L24` / `#L24-L30` 行号片段保留，空格和括号按 URL 编码，Windows `file:///C:/...` 去掉多余的前导 `/`。
- 只处理本机 `file:` URL；`https:`、相对路径、`mailto:`、`javascript:`、`file://server/...` 等其他目标保持原样。
- 收集本轮 ACP `tool_call` / `tool_call_update` 的 `locations` 和 diff 路径（读取与编辑路径都参与）；助手正文里反引号的代码文件名如果等于完整路径、唯一的 basename 或唯一路径后缀，并且对应文件当前存在，就改写成带代码标签的本地文件链接。歧义或未知的代码词保持原样；不会扫描整个仓库。
- 围栏代码块（反引号或 `~~~`）原样保留；行内代码只有在能唯一匹配到本轮 ACP 工具文件时才加链接。
- 转换发生在流式文本块内，分块边界不会漏链接；文本块结束前未闭合的片段按原文输出。会话日志会记录转换后的文本，后续续接也使用转换后的链接。
- **只影响之后新生成的助手文本**；升级/重载前已经保存的历史消息（包括旧的 `file://` 链接和旧的反引号文件名）不会回溯改写。
- 只处理助手正文里的 Markdown 链接、`<file:...>` 自动链接和可解析的内联代码文件名。参考式链接定义、裸露的 `file://` 文本、思考/工具内容和 ACP `resource_link` 内容块不在此处理范围。

### ACP 助手图片输出

外部 CLI 在 `agent_message_chunk` 中返回 `type: "image"` 图片时，插件通过 DSH 的附件服务保存图片，并把 DSH 原生 assistant `image` 内容块写回同一条助手消息；文本、思考和图片的先后顺序与 ACP 发送顺序一致。显示由 DSH Chat 的原生图片渲染负责，插件不新增自定义卡片。

- 只映射助手正文 `agent_message_chunk` 的 `image` 块；`agent_thought_chunk` 的图片（DSH 没有 reasoning-image 块）、`audio`、`resource_link` 和 `resource` 不显示。
- 图片格式、字节数、数量和像素限制沿用 DSH 附件服务；格式不支持、超出限制、缺少附件服务或保存失败时跳过该图片，不把整轮 ACP 回复变成错误。每种跳过原因每轮最多写一条 Host 警告日志，便于诊断。
- 输出图片能力不依赖 mode 的 `supportsImages` 字段；该字段仍只控制 DSH 用户图片输入和向 ACP 发送用户图片。
- **provider 兼容性**：DSH 的 DeepSeek 与 pi-ai 标准模型适配器当前只接受用户消息里的图片，不支持助手消息携带图片。正常 ACP 会话会锁定 ACP provider；如果通过非正常途径把带有助手图片的会话切到这些 provider，后续模型请求可能报 `UNSUPPORTED_CONTENT`。ACP 模式下本插件只向外部 CLI 转发人类文本，不把 DSH 的助手图片发回 ACP。
- 升级前未保存的 ACP 图片不会回溯；升级后新产生的图片会作为普通助手消息内容持久化。
- 新 ACP 子进程再续接历史时，助手图片会以 `[image: 名称]` 文本占位出现在重建的 transcript 中；没有新人类消息的后续 step 会空完成，不再重放旧的助手文本或图片。

### 隐藏聊天里的上下文注入行

DSH 会把模型输入里的工具注册表增删、运行环境/时间上下文、技能目录、权限和模型变更提示等保存为独立的 `context` 对话节点，在 Chat 里显示成“工具已更新”“上下文注入”等折叠行。它们不是人类对话，也不是外部 CLI 返回的正文；在 ACP 会话中尤其频繁。

客户端半在 `conversation.chat.node` 插槽用更高优先级（`priority: -1`）为 `context` 键注册一个空渲染器，因此这些行在 Chat 中不再显示：

- 隐藏范围包括工具增删引起的“工具已更新”、运行环境/时间上下文、技能目录、权限/模型变更通知等所有 `context` 行；普通用户消息、助手回复、工具调用卡片、审批卡片和提问对话框不受影响。
- 只影响展示。这些事件仍保留在会话日志中，续接、重放/分叉和 Trajectory 视图仍能看到；模型实际收到的上下文也没有被删掉。
- 这是客户端模块的修改。重新加载插件并刷新 DSH 页面后，已有会话里的这些行也会一起消失；浏览器如果仍显示旧界面，先刷新页面。

### 缓存命中与上下文

ACP 的 token 统计最终进入 DSH 正常的用量显示：

- **缓存命中**：插件把 `session/prompt` 返回的 `usage.cachedReadTokens` / `cachedWriteTokens` 归一化后作为 DSH 的 `usage` chunk；DSH 会分别记录未缓存输入、缓存读取/写入和输出 token，用量面板据此显示缓存命中率和命中数。Codex 适配器通常会报告 `cachedReadTokens`（本机实测缓存读取约 9k–12k token）；Antigravity 在 CLI 报告非零缓存 token 时也会显示。若某个 CLI 把 `cachedReadTokens` 报为 0，插件不会凭空推断命中。
- **上下文**：DSH 的上下文环使用 `request/context` 的 `contextWindow` 和最近一次提示侧 token 压力。模型目录里的 `contextWindow` 决定窗口大小：优先使用 `modelsFile` 中该模型的 `context_window` × `effective_context_window_percent`（Codex 的 `gpt-6.2-astra` 为 258400，500k 模型为 475000），其次使用 ACP `session/update` 的 `usage_update.size`（该值会记录到对应模型，供后续请求使用），最后才回退到 mode 的 `contextWindow`（Antigravity 当前为 1048576，与其上报值一致）。`usage_update.size` 在本轮请求已经发出后到达，因此不会改写本轮已经记录的 `request/context`，而是修正后续轮次。

由于 DSH 原本就有用量与上下文显示，插件不额外造一个面板；修复的是让 ACP 上报的数据准确进入这些现有位置。

### 插话（Steer）

ACP 模式把一次外部 CLI `session/prompt` 当作一个 DSH model step。正常排队消息（`next-turn`/queue）仍然等当前 prompt 结束后再处理；但人类用“插话发送”（`next-step`/steer）发送消息时，如果该 ACP prompt 仍在运行，插件会：

1. 向 ACP agent 发送 `session/cancel`，中断当前 prompt；
2. 把已经产生的部分输出作为当前 step 正常结束（不是 DSH 的取消/abort），保留会话状态；
3. 让 DSH 在同一个回合的下一步领取插话消息，并立即把它作为新的 ACP prompt 发给同一个 CLI 会话。

因此插话会立刻打断外部 CLI 当前的长回复，而不是等它完整结束。代价是当前外部 CLI 回复会被截断，未完成的 CLI 工具操作也可能被取消；如果离开当前 prompt 前已有部分正文，它会作为一条 assistant 消息保留。排队发送（非插话）不会触发取消。两个内置 CLI 都支持 `session/cancel`；如果未来接入的 CLI 不响应取消，插话仍会等它的当前 prompt 结束。测试和实时验证见下文。

### Codex (ACP) 适配说明

本机的 Codex CLI `0.179.0` 没有原生 `codex acp` 子命令，bundle 使用官方 [@agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) `2.17.0` 作为 ACP 适配器。这个 npm 包自带兼容的 Codex `0.179.0`，也可以设置 `CODEX_PATH` 指向现有 Codex；适配器使用 `~/.codex` 登录状态，不读取 DSH 的凭据。Codex 模式的 `command` 当前配置为 `~/.local/bin/codex-acp`，如果适配器安装在其他位置，修改这个路径即可。2.17.0 已在本机经本插件验证 ACP v1 握手、模型列表、模型/思考强度切换、真实 prompt 和工具调用任务。

Codex 适配器通过 `configOptions` 提供 `model` 与 `reasoning_effort`（category 为 `thought_level`），没有 `models.availableModels`，因此插件优先读取 `modelsFile`（`~/.codex/models_cache.json`）里每个模型的 `supported_reasoning_levels` 来填充 Effort；所有可见模型的元数据完整时不再逐模型探测。如果缓存文件缺失或某个模型缺少 `supported_reasoning_levels`，插件回退到临时 ACP 会话逐模型探测，探测时适配器拒绝选择的模型不会显示。模型列表来自适配器/Codex 账号，会随账号和上游刷新变化。Codex 模式配置的 `modelsFile` 还用于处理上游模型列表刷新超时的旧问题：Codex 适配器在这个场景会临时上报已隐藏/不可用模型（本机实测出现过 12 个列表，其中 `gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.5` 在实际使用时返回 model is not supported）；插件用 Codex 自己缓存的可见模型列表过滤，当前只显示 9 个可用模型。缓存文件尚未生成或缺失时退回适配器列表。登录状态由 Codex CLI 管理；如果提示未登录，先在终端执行 `codex login`。

旧版 `codex-acp` `1.13.0` 没有把 Codex 的 `request_user_input` 转成 ACP `elicitation/create`；它使用 `session/request_permission`（标题形如 `User input: ...`）。插件已识别这种 permission 形状并呈现为 DSH 选择题，见“选择对话框”一节。新版官方适配器在其文档中提供标准 ACP elicitation / 异步问题通道，但本机尚未重新触发 `request_user_input` 做真实往返；该工具是否出现在 Codex 当前模式中仍由 Codex 自己决定。

旧版 `codex-acp` `1.13.0` 会把 Codex 的多个 reasoning summary 作为连续的 `agent_thought_chunk` 发出，段间没有分隔符，DSH 的“思考”区会显示成一整串。官方 `2.17.0` 在 `item/reasoning/summaryPartAdded` 时发出文本为 `"\n\n"` 的 `agent_thought_chunk`，多个摘要会被分开。本机已用安装后的真实适配器验证：`gpt-6.3-astra` + `persistent` 的长工具任务产生了多条 reasoning 摘要，DSH 流中的合并文本为 `**摘要**\n\n**摘要**`。短任务或较低 effort 时 Codex 可能不产生 reasoning summary，这属于上游行为。

安装或升级适配器后，需要重启 DSH 或新开 Codex 会话；已经在运行的 Codex ACP 子进程不会自动切换到新的适配器版本。

模式预设本身不提供 DSH 的 `bash`、文件读写、技能或压缩工具；profile 级的 MCP 工具可以通过上面的 DSH MCP 工具桥按白名单提供给外部 CLI。外部 CLI 的工具活动不会显示成 DSH 的工具调用行，只会显示正文/思考流、原生助手图片，以及需要审批时的审批请求。

## 审批与安全边界

每个 mode 的 `permission` 有三个值：

- `ask`（默认）：同时完成两层对齐：
  1. **主动模式同步**：每次发送 prompt 前，插件会读取当前会话的 DSH 权限预设（`permissionPresets.current`），通过 ACP 的 `session/set_config_option`（`mode`）或 `session/set_mode` 同步给外部 CLI（优先使用 mode 配置的 `permissionModes`，否则按常见模式名自动匹配）。内置 Codex 模式把 `read-only` / `workspace-write` / `auto` / `danger-full-access` 分别同步到 Codex 的 `read-only` / `workspace-write` / `agent` / `agent-full-access`；内置 Antigravity 模式分别同步到 `default` / `accept-edits` / `auto` / `auto`。
  2. **被动权限回调**：当外部 CLI 发起 ACP `session/request_permission` 时，按当前 DSH 权限预设回应：
  - **完全权限**（`danger-full-access` + `approval: never`）：自动选择 ACP 的 `allow_once`（没有则 `allow_always`），不弹审批。
  - **仅可查看**（`read-only`）：自动放行 `read`、`search`、`think`、`fetch` 类型；在 `autoApproveExecute` 为 true 时，还会自动放行能保守判定为只读的 `execute` shell 查询（支持解包如 `['/bin/zsh', '-lc', 'ls -la']` 的 shell argv 包装）。其余 `edit`、`delete`、`move`、`switch_mode`、`other`、缺失 `kind` 以及无法判定的 `execute` 请求选择拒绝选项。
  - **工作区内修改**（`workspace-write`）：按 DSH 原生工具的可见审批规则对齐。`read`、`search`、`think`、`fetch` 自动放行；`execute` 在 `autoApproveExecute` 为 true（默认）时**全部**自动放行（包括 `git`、`adb` 等查询），为 false 时转交审批。`edit`、`delete`、`move`、`write` 只有在 ACP 提供的 `locations` / diff / `rawInput` 目标路径（含 `old_path`/`new_path`、`source`/`destination`、`paths`/`files`、`file://` 与 `~/` 展开）全部位于当前会话工作区内时才自动放行；越界、没有路径或无法解析时转交 `ctx.approval.request`。其他类型同样转交审批。DSH 返回 `allowed-once` 时只选择 `allow_once`；返回 `allowed-always`/`allowed-session` 时优先 `allow_once`、无则 `allow_always`；拒绝、取消、没有审批器、超出回合等情况选择 `reject_once`/`reject_always`；没有拒绝选项时返回 `cancelled`。如果工具只提供 `allow_always` 而没有 `allow_once`，`allowed-once` 也会拒绝。
  - **Auto review / `custom` / 权限预设不可用**：回退到 DSH 审批（受当前 approval 策略约束），不会在 ACP 模式下自动放行；Auto review 的逐调用审查不了解外部 CLI 的工具调用。
- `allow`：不询问，自动选择 `allow_once`（没有则 `allow_always`）。
- `reject`：不询问，选择拒绝选项。

**例外：** ACP `elicitation/create` 以及 Codex 以 `User input...` permission 发来的选择题不是工具审批；只要 DSH 选择题界面可用，就会询问用户，不受这里的 `permission` 预设影响。没有可用答题界面时，这类请求会被拒绝/取消。

审批卡片的标题（`displayReason`）会带上工具标题、`rawInput`（例如 `command`）、关联路径/行号，以及最多两段简短的内容/编辑路径，便于看清到底批准什么；这些展示信息最多 1000 字。写入审批审计日志的 `reason` 只保留工具标题和类型，不持久化原始命令或其他输入。

**重要：外部 CLI 是 DSH Host 启动的普通子进程，不受 DSH 文件沙箱（例如 workspace-write）约束。** 上面的权限预设映射只处理外部 CLI 主动发起的 ACP 权限请求：**仅可查看**按 ACP `tool.kind` 和下面的只读 shell 判断放行/拒绝，并不阻止外部 CLI 在没有权限请求的情况下自己写文件；**工作区内修改**下 `execute` 全部自动放行，文件修改仅按 ACP 请求里的路径信息做工作区判断，外部 CLI 自己执行的命令仍不受工作区限制；**完全权限**只表示自动放行 ACP 权限请求。真正的文件边界仍要依靠外部 CLI 自身的沙箱或启动参数。不要把 `permission` 改成 `allow`，除非你愿意让该 CLI 自动执行所有工具操作。

只读 shell 判断是一个**保守的界面启发式，不是沙箱**，现在只用于 `read-only` 预设（`workspace-write` 下 `execute` 全部自动放行）：只接受少量命令（`ls`、`cat`、`head`、`tail`、`wc`、`stat`、`du`、`df`、`echo`、`printf`、`grep`、`rg`、`find`、`jq` 等），且只允许 `&&` / `|` 连接的安全形式；重定向、命令替换、后台、分组、未加引号的通配符、写操作、`git` 和无法识别的命令仍会被拒绝。`find` 的 `-exec*` / `-delete` / `-fprint*`、`rg` 的 `--pre` / 搜索压缩包选项、`file -C` 会被明确排除。外部 CLI 自身的 shell 配置（别名、函数等）不受这个判断控制；如果需要完全禁止 execute 自动放行，将 mode 的 `autoApproveExecute` 设为 false。

子进程环境来自 DSH 子进程服务的清洗后环境，再叠加该 mode 的 `env`。凭据优先使用 CLI 自己的登录状态（Antigravity 使用系统钥匙串，Codex 使用 `~/.codex` 登录状态）；不要把密钥直接写进共享配置。

DSH MCP 工具桥不会绕过 ACP 权限处理；外部 CLI 对 MCP 工具的权限请求仍走上面的 `permission` 规则。桥暴露哪些 DSH 工具由 `mcpTools` 白名单决定，被暴露工具的调用会在 DSH 工具层按该 Agent 的工具策略执行。

## 配置与添加其他 ACP CLI

bundle 的 `cordis.patch.yml` 同时声明了两件事：

1. `acp-modes` Host 插件、它的一组 `modes` 配置，以及供浏览器模型选择器过滤的 `clientModes`（preset/provider 映射）；
2. 对应的 `@deepseek-ai/dsh-agent-preset` 行，决定模式在 Agent 预设选择器里的名称、说明和顺序。

**每个 mode 都需要一个同 id 的 preset 声明**。Host 插件会按 Agent 当前组合的 preset id 匹配 mode。`preset`、`provider` 都不能重复；一个 `provider` 只暴露它配置的 ACP 模式模型，可选模型列表来自该外部 CLI。

顶层 `clientModes` 是浏览器端模型选择器过滤所用的安全映射，每项只包含 `preset` 与 `provider`。新增 ACP mode 时要把它的 preset/provider 同时加入 `clientModes`；否则 Host 锁仍然有效，但该模式与其他 provider 不会在客户端选择器里互相隐藏。

### mode 字段

| 字段 | 默认值 | 含义 |
|---|---|---|
| `preset` | 必填 | 对应的 Agent preset id |
| `provider` | 必填 | 唯一的 DSH LLM 路由 id |
| `model` | 必填 | 回退/占位模型 id：模型发现完成前或 CLI 不提供模型列表时使用；若 CLI 列表包含该 id 则作为普通可选模型，否则作为“使用 CLI 当前默认模型”的占位 |
| `displayName` | 同 `provider` | 模型选择器显示的提供方名称 |
| `modelName` | 同 `model` | 占位模型的显示名称；CLI 模型名称优先使用发现结果 |
| `modelsFile` | 无 | 可选的 JSON 模型可用性文件（如 `~/.codex/models_cache.json`）：按 `models[].slug`/`id` 与 CLI 上报列表取交集，跳过 `visibility: "hide"` 或 `supported_in_api: false` 的条目；文件缺失或无效时不应用过滤；同时读取 `context_window` / `effective_context_window_percent` 作为每个模型的上下文窗口，并在 `supported_reasoning_levels` 完整时直接提供每个模型的 Effort、跳过逐模型探测 |
| `command` | 必填 | ACP 可执行文件：绝对路径、`~/...` 或 PATH 名称 |
| `args` | `[]` | 启动 ACP stdio 服务的参数 |
| `permission` | `ask` | `ask` / `allow` / `reject` |
| `permissionModes` | `{}` | 可选的 DSH 权限预设 → 外部 ACP 会话模式映射（如 `read-only`、`workspace-write`、`auto`、`danger-full-access`、`custom`），用于每轮发送前通过 `session/set_config_option` / `session/set_mode` 同步外部 CLI 的实际模式 |
| `autoApproveExecute` | `true` | `read-only` 下自动放行保守判定为只读的 `execute`；`workspace-write` 下自动放行全部 `execute`。设为 `false` 则 execute 走审批/拒绝。只读 ACP 类型、工作区内文件修改判断不受此开关影响 |
| `env` | `{}` | 显式附加给子进程的环境变量；不要放共享密钥 |
| `supportsImages` | `false` | 是否向 DSH 声明图片输入并把当前轮图片转成 ACP image block；内置 Antigravity 与 Codex 模式已开启 |
| `contextWindow` | `1048576` | 该 ACP 路由的上下文窗口回退值；模型级 `modelsFile` 或 ACP `usage_update.size` 优先 |
| `mcpTools` | `[]` | 通过内置 DSH MCP 工具桥暴露给外部 CLI 的 DSH 工具名 glob（如 `mcp__*`）；留空禁用。内置 Antigravity 与 Codex 模式默认配置为 `['mcp__*']` |
| `startupTimeoutMs` | `30000` | ACP `initialize` + `session/new` 的总超时 |
| `disposeEofGraceMs` | `6000` | 关闭 stdin 后等待子进程退出的宽限 |
| `disposeGraceMs` | `3000` | 升级终止/取消清理的宽限 |
| `maxBootstrapChars` | `120000` | Host 重启后重放旧对话文本的最大字符数 |

### 添加更多 ACP CLI 的示例（未在本机验证）

以 Gemini CLI 为例；启动参数和命令名请以你安装的 CLI 版本为准（Gemini CLI 官方 ACP 文档使用 `gemini --acp`）：

1. 在 `acp-modes` 的 `modes` 数组追加：

   ```yaml
   - preset: gemini-acp
     provider: gemini-acp
     model: gemini
     displayName: Gemini CLI (ACP)
     modelName: Gemini CLI
     command: gemini
     args: [--acp]
     permission: ask
     mcpTools: [mcp__*]
     env: {}
   ```

   `mcpTools` 留空会禁用该模式的 DSH 工具桥；如果不需要把 DSH 连接器工具暴露给这个 CLI，可以省略。

2. 在插件配置顶层的 `clientModes` 数组追加同一组 preset/provider（让浏览器端模型选择器也能隐藏其他 provider）：

   ```yaml
   - preset: gemini-acp
     provider: gemini-acp
   ```

3. 在 `cordis.patch.yml` 新增同 id 的 preset 行（内置 Antigravity 与 Codex 已占用 order 20 和 21，所以这里用 22）：

   ```yaml
   - id: preset-gemini-acp
     name: "@deepseek-ai/dsh-agent-preset"
     config:
       id: gemini-acp
       name: Gemini CLI (ACP)
       description: 由本机 Gemini CLI 接管提示词、模型与工具。
       order: 22
       plugins: []
   ```

4. 重新组合该 bundle（在 **Plugins** 里关闭再启用，或重启 DSH），然后新建会话。

其他 ACP CLI 同理，常见启动命令包括 `opencode acp`、Gemini CLI 的 ACP 模式，以及 Claude 的 ACP 适配器。它们都**没有在本机验证**；Codex 的 `codex-acp` 已作为内置 Codex (ACP) 模式接入，见上文。未安装或未登录时，发送消息会在 ACP 启动/握手阶段返回诊断。

## 会话续接与限制

- 每个 DSH 会话映射到一个长驻 ACP 子进程和一个 ACP 会话；正常多轮消息只把**新的用户消息**发给同一个外部会话。
- ACP 会话不可跨 DSH Host 重启恢复。Host 重启、子进程意外退出、或在**同一会话内回滚/编辑已发送的历史消息**后，下一次请求会自动重建 ACP 会话，并把 DSH 中最后一条助手回复之前的旧用户/助手文本与助手图片占位裁剪到 `maxBootstrapChars` 以内作为续接上下文重放，同时完整保留之后所有未回答人类消息及其图片/文件附件。这是文本重建，不是协议级会话恢复；外部 CLI 的内部工具状态不会恢复。
- 助手正文中的 `resource_link` 与嵌入式文本 `resource` 会转为 Markdown 链接或文本并经过本地路径改写，不再静默丢弃；`audio` 与思考图片仍忽略。
- DSH 中不显示 ACP 的 `tool_call`、`tool_call_update`、计划等内部事件；只显示助手文本、推理文本和原生助手图片。因此外部 CLI 执行工具时，DSH 中可能只有正文更新、图片或等待状态。
- DSH 可能在没有新人类消息时启动新的模型 step（例如 approval policy 变更、runtime-context 快照等内部上下文更新）。这些 DSH 内部上下文不会发送给外部 ACP CLI；插件让该 step 空完成，不重放上一轮的 ACP 回答，因此不会在 Chat 中出现同一答案两次。
- 仅当 mode 的 `supportsImages: true` 时，DSH 才接受当前轮图片输入；这些图片会经 DSH 附件服务读取后以 ACP image block 发送。内置 Antigravity 与 Codex 模式已开启；其他 CLI 只在确认其 ACP `promptCapabilities.image` 支持后再开启。旧对话重放中的图片只保留 `[image: 名称]` 占位，文件附件以本机路径文字引用发送。
- 用户消息之外的所有 DSH 消息（系统提示词、运行时上下文、模型注入内容等）不会发送给 ACP。仅当 `source.kind === "user"` 或没有 source 的 user 消息会被视为用户输入。
- 该模式预设本身不挂载 DSH 的压缩、技能、MCP 或工具插件；profile 级插件仍可能为此会话附上 DSH 系统段或发起辅助 LLM 调用。这些系统段不会发送给 ACP（只发送人类消息）。DSH MCP 工具桥是例外：它按 `mcpTools` 把 profile 中已连接的工具单独提供给外部 CLI。
- 通过 DSH MCP 工具桥执行的调用由外部 CLI 发起，在 DSH 工具层完成；它们不会成为 DSH 聊天中的工具调用行，也不写入该 ACP 会话的 DSH 工具调用记录。桥依赖 ACP agent 对客户端 stdio MCP server 的支持；内置 Codex 与 Antigravity 已验证可用。
- DSH 的会话标题调用不会发给外部 CLI：插件解析 DSH 标题请求里的 JSON 输入并截取本地文本作为标题，所以标题是短的文本摘录，不是模型摘要。`purpose` 为 `timeline-report` 等其他 DSH 辅助 LLM 调用会返回 `ACP_AUXILIARY_UNSUPPORTED`；**ACP 会话不生成 Timeline 报告**（Timeline 需要严格 JSON 的辅助调用，本模式不执行）。
- ACP `authenticate` 交互登录流程没有实现。若 CLI 要求登录，请先在终端登录。
- ACP 结构化提问只支持 `mode: "form"` 的 primitive 字段；URL/custom mode、嵌套 `object` / `array` of objects 或无法映射的字段会被拒绝。真实外部 CLI 是否发出这种提问、以及是否走 `elicitation/create`，由 CLI 自己的 ACP 适配器和模式决定。

## 验证与开发

```sh
cd dsh-acp-modes
npm test
```

测试覆盖：只转发人类消息、同一 ACP 会话多轮、优先 `allow_once`/拒绝选项、审批卡片的命令/路径展示、权限预设映射（完全权限自动放行、仅可查看按 tool kind 与只读 shell 白名单放行/拒绝、工作区内修改放行全部 execute 并按 ACP 路径信息放行工作区内文件修改、Auto/custom 回退）、工作区内修改路径判断（`locations` / diff / `rawInput`、越界和缺失路径仍审批）、保守只读 shell 识别（`&&`/`|`、引号、重定向/命令替换/后台/分组/写操作的拒绝、`find -exec`、`rg --pre`、`file -C` 等排除）、`autoApproveExecute` 开关、模型与思考强度分开展示（按模型推导 effort 与默认强度、configOptions-only 时逐模型探测并剔除拒绝的模型）、`modelsFile` 可见性过滤及每模型上下文窗口、`modelsFile` 的 `supported_reasoning_levels` 直接提供 Effort 并跳过探测、缺失元数据时回退探测、`session/set_model`（组合 ID 回退）与 `session/set_config_option`（`model` 与 `thought_level` 分别下发）、缓存读取 token 归一化、ACP `usage_update.size` 上下文窗口精化、无效 effort 拒绝、`sessionController.selectModel` 选择 CLI 模型/强度不写全局默认、provider 锁定与未列出模型拒绝、浏览器端按会话 provider 过滤（ACP 会话只保留本模式 provider，非 ACP 会话隐藏 ACP provider）、`clientModes` 安全配置、聊天上下文注入行隐藏（以 `priority: -1` 替换 `conversation.chat.node` 的 `context` 渲染器）、空白会话切换 ACP 预设后立即同步模型并在切回时恢复、插件重载时同步已有 ACP 会话、**插件重载时在 CLI 目录到达前保留已选模型与 Effort、真实目录到达后有效选择不被重写**、人类插话取消当前 ACP prompt 并作为下一步发送（同时验证 next-turn/context splice 不会触发取消）、卸载时恢复原方法、超时/取消/续接/token 归一化、标题/不支持的辅助调用不污染外部会话、ACP form elicitation 能力声明与问答映射（单选/多选/文本/布尔/数字、必填与非法回答校验、假 ACP agent 协议往返）、Agy `_other` 合并（三个提问不翻倍为六题、Other 回传）、Codex `User input...` permission 转回答题 UI、官方 codex-acp 2.17.0 的 `_note`/合成 `None of the above` 合并（单卡提问、同步/异步题面、Other 以及选项+Other 回传）、ACP 正文文本流中的 `file://` 链接改写（真实 Agy 输出格式、分块、围栏/行内代码保护、空格/括号编码、行号片段）、ACP 内联代码文件名解析（工具路径采集、唯一 basename/后缀/完整路径、歧义保持原样、特殊字符链接目标、代码围栏和链接标签保护）、ACP 助手图片输出（agent_message_chunk image → DSH 附件与原生 assistant image block、文本/图片顺序、thought image 忽略、缺少附件/超限/保存失败时跳过并告警、续接 transcript 占位）、DSH 内部上下文注入的 no-new step 不重放 ACP 答案并避免重复输出，以及 DSH MCP 工具桥（白名单与工具名映射、loopback token 鉴权与撤销、on-demand 工具探测与加载、仅匹配 server 才探测、`session/new` 注入桥条目、helper MCP 初始化/列表/调用转发）。

真实环境验证结果：

- 较早（引入 CLI 模型目录前）的直接 `agy acp` 两轮 smoke test，以及通过运行中 Host 创建真实新会话的 `ACP_DSH_OK` / `ACP_DSH_TWO` 回复均已成功，证明 ACP 进程、流式桥和会话续接可用；当时的固定单模型行为已被本次 CLI 模型目录替代。
- 2026-12-21 权限预设映射复测（运行中的 Host 的 `permissionPresets` 服务 + 已安装 `AcpSessionPool` + 假 ACP agent）：设为 `danger-full-access` 后 `execute` 权限请求自动选中 `allow`；设为 `read-only` 后 `read` 自动选中 `allow`、`execute` 自动选中 `deny`。`workspace-write` 的逐次审批由单元测试覆盖；为避免弹出交互式审批，live 复测未发送该路径的请求。后续的只读 shell 优化已经改变这条旧记录中的 `execute` 行为，当前规则见前面的“审批与安全边界”。
- 2026-12-21 模型目录对接首轮复测（旧实现，运行中的 Host + 真实 Antigravity CLI）：`ctx.llm.listModels('antigravity-acp')` 曾直接返回 `models.availableModels` 的 23 个组合 ID（另一轮曾观察到 14 个），而 CLI 同时返回的 `configOptions` 已把基础模型与 `thought_level` 分开；该旧实现被本轮拆分替代。
- 2026-12-21 模型/思考强度分离复测（运行中的 Host + 真实 Antigravity CLI）：`ctx.llm.listModels('antigravity-acp')` 返回 8 个基础模型（`Gemini Neon`、`Gemini Carbon`、`Helium`、`Hydrogen`、`Orchestrator (Neon)`、`Orchestrator (Carbon)`、`Claude Opus 5.5`、`Claude Sonnet 5.5`）；`resolveModelInfo` 返回按模型区分的 Effort（Neon/Helium/Hydrogen 为 low/medium/high/xhigh，Carbon 与 Claude 为 low/medium/high，Orchestrator 无思考强度）和默认 `high`。新建 `antigravity-acp` 会话后 DSH 模型为 `antigravity-acp/gemini-4-neon`；依次通过 `sessionController.selectModel` 选择 `gemini-4-carbon` + `high` 和同一模型的 `low` 都成功，`agent.model.current()` 的 `reasoningEffort` 分别为 `high`/`low`；为 Carbon 选择不支持的 `xhigh` 被拒且模型保持不变；改选 DeepSeek provider 被 `Model selection is locked by ACP mode ...` 拒绝；全局默认模型保持 `deepseek-official/deepseek-flash`。随后真实发送一轮消息，请求头为 `antigravity-acp/gemini-4-carbon` + `reasoningEffort: low`，回复 `ACP_MODEL_OK`，turn 状态为 completed。
- 2026-12-21 Codex (ACP) 复测（运行中的 Host + 本机 Codex CLI 0.179.0 + codex-acp 1.13.0）：`ctx.llm.listModels('codex-acp')` 返回 9 个模型，`resolveModelInfo` 返回逐模型 Effort（例如 `gpt-6.3-astra` 为 low/medium/high/xhigh/max/ultra/persistent，`gpt-6.2-astra` 少 persistent，`gpt-6-luna` 少 ultra/persistent）和默认 `medium`；适配器初始列表里无法选择的模型已被探测剔除。新建 `codex-acp` 会话后 DSH 模型为 `codex-acp/gpt-6.3-astra`；通过 `sessionController.selectModel` 选择 `gpt-6.2-astra` + `high` 成功，再选该模型不支持的 `persistent` 被拒且模型保持；改选 DeepSeek provider 被拒绝；全局默认模型保持 `deepseek-official/deepseek-flash`。随后真实发送一轮消息，请求头为 `codex-acp/gpt-6.2-astra` + `reasoningEffort: high`，回复 `CODEX_ACP_OK`，turn 状态为 completed。
- 2026-12-21 模型列表隐藏复测（运行中的 Host）：Codex 适配器在上游模型列表刷新超时时曾临时上报 12 个模型，其中 `gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.5` 在实际 prompt 时返回 `session model is not supported`；加入 `modelsFile: ~/.codex/models_cache.json` 过滤后，`ctx.llm.listModels('codex-acp')` 只返回 Codex 缓存中可见的 9 个模型。Antigravity 侧也补了空模型目录重试，复测 `ctx.llm.listModels('antigravity-acp')` 返回 8 个基础模型。
- 2026-12-21 浏览器端模型选择器过滤验证（运行中的 Host）：`clientModules` graph 包含 `dsh-acp-modes` 客户端节点，`immediately: true`，依赖 model-selection 与 session-controller；该节点同步的 `config` 只有 `clientModes`（两个 preset/provider 对，不含命令行或 env），`/plugins` bundle 可正常返回 200。客户端过滤逻辑用 Node VM 测试覆盖（ACP 会话只保留当前 provider、非 ACP 会话隐藏 ACP provider、`/model` 与输入框共用同一目录、配置更新会刷新）。由于浏览器控制不可用，模型菜单的实际点击和外观仍没有做视觉验证；页面若仍显示旧列表，刷新页面即可加载新的客户端模块。
- 2026-12-21 DSH MCP 工具桥真实会话验证（运行中的 Host + 本机 Codex CLI 0.179.0 / codex-acp 1.13.0 + Antigravity CLI 1.6.1，Notion 插件已安装并连接、64 个工具）：在旧测试会话（Codex `session-4f1afa12`、Antigravity `session-f1fea9c5`）上临时取消归档并设为完全权限，发送要求通过 `dsh_tools` 桥调用 `notion-get-self` 的消息；两个模式都返回包含真实 Notion 工作区与用户名称的回复，完成后工具作用域包含加载出的 Notion 工具（共 74 个工具，含 64 个 Notion 工具）。验证结束后会话恢复 `workspace-write` 并重新归档。测试时临时测试会话使用了完全权限以自动放行 ACP 权限请求。
- 2026-12-21 插件更新模型保留验证（运行中的 Host + Codex 会话）：在该会话手动选择 `gpt-6.2-astra` + `high` 后重载 `dsh-acp-modes`；目录重新发现完成后，会话日志没有新增把选择改回默认模型的事件，选择保持 `gpt-6.2-astra` + `high`。旧实现会在重载时先写入配置的 `codex` 占位模型，再在目录到达后写入默认 `gpt-6.3-astra`。
- 2026-12-21 缓存与上下文验证（运行中的 Host，重载后）：`ctx.llm.resolveModelInfo` 对 Codex 的 `gpt-6.2-astra`/`gpt-6.3-astra` 返回上下文窗口 `258400`、对 `gpt-6.2-sol` 返回 `475000`；Antigravity 的 `gemini-4-neon`/`gemini-4-carbon` 返回 `1048576`。真实 ACP 会话最近一次 assistant 用量记录为 `uncachedInputTokens: 152`、`cacheReadTokens: 12401`、`outputTokens: 19`、`totalTokens: 12572`，缓存读取已与未缓存输入分开进入 DSH 用量统计。
- 2026-12-21 插话验证（运行中的 Host + Codex 会话）：发送长文请求后 0.8 秒通过 DSH `agent.steer` 插话；第一条 assistant 消息在插话发生时被中断（空正文，实测 0 字符），下一个 DSH step 立即把插话发给同一个 ACP 会话并得到 `STEER_OK`，整个过程在同一个 turn 内完成（插话到首条消息约 0ms，到 `STEER_OK` 约 7.5s）。修改前同一操作会先等待 900 词作文完整返回，再处理插话。Antigravity 侧直接 ACP `session/cancel` 探测返回 `stopReason: cancelled`（取消到响应约 9ms）。
- 2026-12-21 ACP 选择对话框验证（真实 Antigravity CLI 1.6.1 + `AcpSessionPool` + 桩 `userQuestions` 答题器）：让 CLI 使用交互提问工具后，CLI 发出 `elicitation/create`（`mode: "form"`，包含 Alpha/Beta 选项和配对的 Other 字段）；插件映射为 DSH 问题并由桩答题器选择 Alpha，CLI 最终回复 `You chose Alpha (probe answer)`。这验证了能力声明、CLI 到插件的请求、表单映射和回答回传；DSH Web 选择题卡片的实际外观和点击仍未做视觉验证。
- 2026-12-21 Agy 提问合并验证（真实 Antigravity CLI 1.6.1 + `AcpSessionPool` + 桩 `userQuestions` 答题器）：让 CLI 一次性提三个单选题后，DSH 收到三张题卡（`q1`/`q2`/`q3`，没有重复的 `q1_other` 等题卡）；对 `q1`/`q3` 填 Other 文本、`q2` 选“大”，CLI 最终回复“颜色：紫色、大小：大、模式：中速”，确认显式 Other 字段会正确回传到 `<id>_other`。浏览器中的选择题卡片外观和点击仍未做视觉验证。
- 2026-12-23 聊天上下文注入行隐藏验证（运行中的桌面客户端）：客户端模块重新加载后，实时插槽清单显示 `conversation.chat.node` 的 `context` 键已由 `dsh-acp-modes` 以 `priority: -1` 占用，原生 `priority: 0` 占用为 inactive；客户端单测覆盖空渲染器注册和卸载清理。未做逐行屏幕截图核对；如果页面仍显示旧行，刷新 DSH 页面即可。
- 2026-12-23 ACP 助手图片输出验证（fake ACP agent + 假 attachments 服务）：ACP 在文本前后各发送一个图片内容块时，DSH 流按 `text → image → text` 的块顺序输出，图片经附件服务保存为原生 assistant `image` block（引用保存后的 attachment）；thought image 被忽略，缺少附件、超限和保存失败时跳过图片且文本仍正常完成，并写入每轮每原因一条 Host 告警。另用 DSH 自己的 `BlockAssembler` 复验了同一条流可以组装出带附件引用的 `image` 块，检查了 built client 的 `AssistantMarkdown` 原生图片分支，运行中客户端的 `conversation.chat.message.images` 插槽有活动渲染器；全套 81 项测试通过。运行中 Chat 的实际图片显示、两个内置 CLI 是否会发出 ACP 图片，以及 provider 切换未做视觉/真实会话验证。
- 2026-12-23 ACP 重复回答修复验证：从一个真实 Codex ACP 会话日志确认，step 1 完成后 DSH 因 `user-approval` 和 `runtime-context` 注入又启动 step 2；旧逻辑在 no-new 时重放上一轮答案，导致两个 step 输出相同文本。修复后无新人类消息的 step 只返回 `finish(stop)`，不再调用 ACP prompt 或重放答案；回归测试覆盖纯重试和 approval/runtime-context 场景，全套 81 项通过。
- 2026-12-23 ACP 助手图片 UX 复核（子代理）：复核发现并修正了 image `block-start` 在 DSH 客户端没有占位块、可能显示未知块的问题（改为只发完整 `block-end`），忽略 `agent_thought_chunk` 图片以避免内部图片变成可见答案图片，为跳过图片补充每轮去重告警，并让新的 ACP 进程在续接 transcript 中用文本占位保留旧助手图片。对应单测已加入；真实 Chat 视觉验证和真实 CLI 图片输出仍不可用。
- 2026-12-23 Codex ACP 适配器升级验证：从旧 `codex-acp` `1.13.0` 升级到官方 `@agentclientprotocol/codex-acp` `2.17.0`（安装到 `~/.local`，自带 Codex `0.179.0`）。用本插件的真实 `AcpSessionPool` 探测：ACP v1 握手和 `session/new` 成功，经 `modelsFile` 过滤后仍发现 9 个模型；选择非默认的 `gpt-6.2-astra` + `high`、真实 prompt（返回 `391`）以及写文件并运行 `node:test` 的工具任务均成功。用 `gpt-6.3-astra` + `persistent` 的长工具任务得到多条 reasoning 摘要，DSH 流中的合并文本带 `\n\n` 分隔（例如 `**摘要**\n\n**摘要**`），验证了思考摘要的分隔。另观察到新版适配器在 ACP 进程立即退出时会向 stderr 打印 app-server 退出/发布命令日志，不影响已完成轮次。插件全套 81 项测试通过；旧包和 `~/.local/bin/codex-acp-1.13.0` 保留用于回退。
- 2026-12-24 Codex 提问去重验证（官方 `codex-acp` `2.17.0` + 本插件的真实 `AcpSessionPool` + 桩 `userQuestions` 答题器）：让 Codex prompt 触发一次带选项与自由输入的提问。修复前 DSH 收到 `question_0` 和 `question_0_note` 两张题卡（第二张标题为 “Additional answer or note”）；修复后只收到一张题卡，选项也不包含合成的 `None of the above`，DSH 内置 Other 的自定义答案回传后 Codex 最终回复了该答案。全套 83 项测试通过。DSH 的提问卡在输入区显示，不写入聊天记录；这是当前 ACP 提问桥的原生呈现边界。
- 2026-12-24 模型目录优化验证：用真实 Codex CLI `0.179.0` + `codex-acp` `2.17.0` 读取 `~/.codex/models_cache.json`，目录返回 `perModelEfforts: true`、9 个可见模型，`gpt-6.3-astra` 的 Effort 直接为 low/medium/high/xhigh/max/ultra/persistent，不再为每个模型逐次调用 `session/set_config_option` 探测；随后用 `gpt-6.3-astra` + `persistent` 发送真实 prompt，返回 `MODEL_CACHE_OK`。`modelsFile` 缺少某模型 `supported_reasoning_levels` 时仍有回退到逐模型探测的单元测试。全套 85 项测试通过。
- 2026-12-24 DSH 0.4.0-alpha.1 兼容修复：DSH 升级后，`engines.dsh: ^0.3.0-rc.4` 被版本检查拒绝（bundle error `incompatible-version`），整个 ACP bundle、`acp-modes` 行和两个 ACP preset 未加载，模型选择器只剩 DSH 自带的 DeepSeek provider。将要求更新为 `^0.4.0-alpha.1`，按 0.3.0-rc.4→0.4.0-alpha.1 升级指南核对 LLM adapter、SessionController/Agent model、agent preset、client session list、modelDirectories 和 slot API，未发现需要额外迁移的接口；重新启用 bundle 后 `include:acp-modes`、`preset-antigravity-acp`、`preset-codex-acp` 均恢复 active。全套 85 项测试通过。浏览器端刷新页面后才会加载当前 client bundle。
- 2026-12-25 ACP 权限规则对齐验证（真实 Agy CLI `1.6.1` + 本插件 `AcpSessionPool` + 桩审批器，DSH `workspace-write` 预设）：与 DSH 原生工具可见规则对齐后，`workspace-write` 下 `execute` 全部自动放行，`edit`/`delete`/`move` 仅在 ACP 提供的工作区内路径时自动放行。让 Agy 在临时工作区执行 `git status --short` 并 `touch write-permission-probe.txt`，审批调用为 0，文件成功创建；假 ACP 测试验证工作区内 `edit` 自动放行、越界或无路径的 `edit` 仍触发审批，以及 `read-only` 安全 shell 放行/非只读拒绝和 `autoApproveExecute: false` 回退审批。全套 90 项测试通过。
- Codex CLI 0.179.0 + `codex-acp` 1.13.0 的选择对话框探测：尝试让其调用 `request_user_input` 时，本机默认模式下 CLI 没有触发该工具，因此没有观察到真实往返；该版本适配器源码把 `request_user_input` 转成 `session/request_permission`（不是 ACP elicitation），插件对这种 permission 形状的映射已由 fake ACP agent 测试覆盖，但没有在真实 Codex 中触发。标准 ACP form elicitation 通道则已在上一条 Antigravity 实测中验证。
- 2026-12-21 ACP 文件链接核查（真实 Antigravity 会话日志）：hanna 工作区的最近 ACP 会话中有 39 条助手消息包含 `[文件名](file:///...)` 形式的链接，共 405 个 `](file:` 目标；DSH 的 Markdown 渲染只识别显式本地路径，因此 `file://` 锚点没有本地打开行为。用本插件的 `rewriteFileLinks` 处理这些真实正文后，405 个 Markdown `file://` 目标全部转为本地路径，围栏和行内代码保持原样。浏览器中的实际点击仍未做视觉验证。
- 2026-12-21 ACP 内联代码文件名验证：直接探测 Agy ACP 的 `read_file` / `edit_file` 更新，确认 `tool_call` / `tool_call_update` 的 `locations` 带有绝对文件路径；fake ACP agent 测试覆盖了把本轮工具路径解析为正文中反引号文件名的本地文件链接（完整路径、唯一 basename、路径后缀、歧义保持原样、特殊字符编码、代码围栏和链接标签保护）。浏览器里的实际点击尚未验证；已有历史消息不会回溯改写。
- 界面渲染（模式选择器的实际外观、图标、亮暗主题）和真实人工审批卡片没有做视觉验证：当前电脑的 CUA helper 缺少 macOS 辅助功能与屏幕录制权限。验证会话已归档，避免在侧栏留下新的测试条目。

## 文件

- `index.js` — 配置校验、专用 LLM 适配器、CLI 模型目录接入、provider 锁定与会话选择桥接
- `mcp-bridge.js` — Host 端 DSH MCP 工具桥：白名单、会话 token、on-demand 工具加载与 loopback RPC
- `mcp-server.js` — 由 ACP agent 启动的 MCP stdio helper，把 list/call 转发给 Host 桥
- `client.js` — Web 客户端半：按会话 preset 过滤模型选择器的 provider 分组，并隐藏聊天里的上下文注入行
- `acp-session.js` — ACP 子进程/会话池、模型发现与切换、流式桥接（含原生助手图片输出）、审批和清理
- `elicitation.js` — ACP form elicitation 与 DSH `userQuestions` 之间的字段和答案转换
- `file-links.js` — 流式把 ACP 助手正文中的 `file://` Markdown 链接和可解析的内联代码文件名归一化为 DSH 可打开的本地路径
- `prompt.js` — DSH 消息到 ACP prompt 的筛选、图片转换与续接文本
- `cordis.patch.yml` — Host 插件、Antigravity/Codex mode 与 preset 声明
- `tests/` — 测试和假 ACP agent（未发布到 `files` 列表）

## 参考资料

- [Gemini CLI ACP Mode](https://geminicli.com/docs/cli/acp-mode)
- [OpenCode ACP Support](https://opencode.ai/docs/acp/)
- [Agent Client Protocol](https://agentclientprotocol.com/)
