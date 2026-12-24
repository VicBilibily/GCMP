# 更新日志

本文档记录了 GCMP (AI Chat Models) 扩展的最近主要更改。

## [0.29.15] - 2026-12-24

### 新增

- **火山方舟用量与余额查询**：可在状态栏、API Key 管理面板和用量记录中查看个人版 Agent Plan 的 AFP 剩余额度（5 小时 / 每周 / 每月）、重置时间与账户余额。通过 `GCMP: 设置火山方舟配额 Access Key` 命令配置独立的 IAM Access Key，需具备方舟及费用中心只读权限，凭据与推理 API Key 分开存储。 [#476](https://github.com/VicBilibily/GCMP/pull/476)

### 变更

- **模型同步上下文窗口**：同步器支持作者默认源显式放开大窗口，避免新增或重复同步时将其错误收紧至默认上限；未显式声明大窗口的模型保持原有上限，远端已声明的窗口仍作为约束。

---

### Added

- **Volcengine usage and balance queries**: View personal Agent Plan AFP remaining quota (five-hour, weekly, and monthly), reset times, and account balance in the status bar, the API key manager, and request history. Configure a separate IAM Access Key with read-only Ark and Billing permissions through `GCMP: Set Volcengine Quota Access Key`; credentials are stored separately from the inference API key. [#476](https://github.com/VicBilibily/GCMP/pull/476)

### Changed

- **Model sync context windows**: The sync tool now honors larger context windows explicitly declared in author defaults, avoiding unintended reductions to the default cap when adding or repeatedly syncing models. Models without an explicit larger window retain the existing cap, and remote-declared window limits still apply.

## [0.29.14] - 2026-12-17

### 新增

- **Devin 通道**：运行 `GCMP: 管理 Devin 登录和模型`，粘贴浏览器授权码或导入 Devin CLI 的 `credentials.toml` 即可登录。GCMP 会自动加载当前账号可用的模型，支持多轮流式对话、并行工具调用和 Token 用量统计。可为 Devin 单独配置代理、限流和请求重试。 [#473](https://github.com/VicBilibily/GCMP/pull/473)

---

### Added

- **Devin provider**: Run `GCMP: Manage Devin Sign-in and Models` to sign in with a code from your browser or import the Devin CLI `credentials.toml` file. GCMP automatically loads the models available to your account and supports multi-turn streaming chat, parallel tool calls, and token usage tracking. You can configure proxy settings, rate limits, and request retries separately for Devin. [#473](https://github.com/VicBilibily/GCMP/pull/473)

## [0.29.13] - 2026-12-15

### 修复

- **Compatible 原生工具数组校验与透传**：模型编辑器的 `nativeTools` 字段此前按 JSON 对象校验和格式化，合法的工具数组会被判为无效，提供商特有的工具参数（如 `x_search` 的 `allowed_x_handles`）也会被字段白名单拒绝。现在 `nativeTools` 的实时校验与格式化复用保存时的数组校验并保留这些参数；Compatible 通道同时把 `nativeTools` 与 `webSearchTool` 一并传给请求处理器。 [#470](https://github.com/VicBilibily/GCMP/issues/470)

---

### Fixed

- **Compatible native tool array validation and pass-through**: The model editor's `nativeTools` field was previously validated and formatted as a JSON object, so valid tool arrays were rejected and provider-specific tool options (such as `x_search`'s `allowed_x_handles`) were blocked by the field whitelist. `nativeTools` live validation and formatting now reuse the save-time array validation and preserve those options; the Compatible channel also passes `nativeTools` together with `webSearchTool` to the request handlers. [#470](https://github.com/VicBilibily/GCMP/issues/470)

## [0.29.12] - 2026-12-10

### 修复

- **子代理工具调用重建**：子代理在宿主剥离历史的嵌套会话中，从第二轮起仅收到 StatefulMarker 占位 assistant 与新工具结果，此前转换出的请求缺少与结果配对的工具调用，导致 MiniMax M4（`tool id not found (2013)`）、DeepSeek（`No tool call found for tool output`）等端点整轮 400。现在 Anthropic、Responses 与 Chat Completions 转换器按 marker 中的调用记录补齐缺失的 `tool_use` / `function_call` / `tool_calls`，恢复的调用并入统一去重与 ID 重映射，Chat 通道确保并行工具结果全部回传后再发送图片与普通消息，并保持 reasoning 与工具调用的回传顺序；补齐按 call id 去重，完整历史下输出不变。 [#467](https://github.com/VicBilibily/GCMP/issues/467)
- **Responses 终态消息身份校验**：部分 Responses 兼容端点会在 `response.completed` 中以新的消息 ID 重发已流式输出的 assistant 消息，此前会因身份不一致而重复输出同一段文本。现在仅当终态 `output` 布局与流式阶段一致、且终态消息文本与已流式内容逐字相同时，才把终态消息 ID 归一回流式 ID 参与校验与合并；布局不一致或内容存在差异时拒绝 ID 变更，按终态 ID 继续校验。终态消息 ID 重复或重标识后的 ID 被复用等身份异常统一抛出 `Responses text identity mismatch` 错误。

---

### Fixed

- **Subagent tool call reconstruction**: In nested sessions where the host strips history, subagents received only a StatefulMarker placeholder assistant message plus new tool results from the second round on; the converted requests previously lacked tool calls paired with those results, causing full-round 400 failures on endpoints such as MiniMax M4 (`tool id not found (2013)`) and DeepSeek (`No tool call found for tool output`). The Anthropic, Responses, and Chat Completions converters now rebuild the missing `tool_use` / `function_call` / `tool_calls` from the calls recorded in the marker. Restored calls join the unified deduplication and ID remapping; the Chat channel sends images and normal messages only after all parallel tool results are returned, preserving the output order of reasoning and tool calls. Rebuilding is deduplicated by call id, so output remains unchanged with complete history. [#467](https://github.com/VicBilibily/GCMP/issues/467)
- **Responses terminal message identity validation**: Some Responses-compatible endpoints re-emit an assistant message already streamed under a new message ID in `response.completed`, which previously duplicated the delivered text. The terminal message ID is now mapped back to the streamed ID for validation and merging only when the terminal `output` layout matches the streamed phase and the terminal message text is verbatim identical to the streamed content; layout mismatches or content differences reject the ID change, and validation continues under the terminal ID. Identity anomalies such as duplicate terminal message IDs or reuse of a re-identified ID now raise a `Responses text identity mismatch` error.

## [0.29.11] - 2026-12-08

### 新增

- **智谱加油包额度查询**：国内站 Coding Plan 新增加油包查询。状态栏在 5 小时或周限额耗尽时，于括号内显示已生效且未到期的加油包剩余积分（含待接续使用的包），没有可用积分时仍显示 `0%`；悬停与配置面板列出正在扣减的加油包（序号、名称、可用积分、过期时间）。状态栏随加油包到期重绘并触发刷新，历史用量保留查询时的额度，时间按宿主时区显示；某轮查询失败时按无套餐或无数据处理，下一次查询成功后恢复。

### 修复

- **智谱百分比显示**：剩余百分比收敛到 0–100% 并去除浮点长尾。

### 变更

- **智谱余额显示**：有套餐且余额低于 ¥0.01 时摘要不显示余额；确认无套餐时只显示账户余额，余额查询失败显示 `-`，不以加油包积分代替。

---

### Added

- **Zhipu booster pack quota queries**: Coding Plan on the China site now queries booster packs. When the five-hour or weekly quota is exhausted, the status bar shows remaining credits from active, unexpired packs in parentheses, including packs awaiting their turn, and still shows `0%` when no credits are available. The tooltip and config panel list the packs currently being consumed, with row number, name, available credits, and expiry. The status bar redraws as booster packs expire and triggers a refresh, while usage history keeps the values captured at query time and renders times in the host time zone; a round with failed queries is treated as no plan or no data and recovers on the next successful query.

### Fixed

- **Zhipu percentage display**: Remaining percentages are clamped to 0–100% and stripped of floating-point tails.

### Changed

- **Zhipu balance display**: With a plan, the summary hides balances below ¥0.01. When the plan query confirms there is no plan, only the account balance is shown, or `-` if the balance query fails, without substituting booster credits.

## [0.29.10] - 2026-12-04

### 修复

- **MiniMax 额度查询与显示**：兼容新版及按模型分组的额度响应，统一状态栏与历史记录展示；周额度按加成显示，低额度告警按加成前比例判断，有限窗口余额全部未知时不再覆盖已有快照。
- **MiniMax 搜索结果校验**：HTTP 成功但业务失败或结果格式无效时返回错误，避免误报搜索完成；保留合法空结果。
- **MiniMax 远端配置兼容**：旧远端清单缺少思考兼容字段时补齐内置默认配置，避免清单覆盖导致兼容设置失效。

### 变更

- **MiniMax 套餐标识**：向导、命令与状态栏统一使用 M Plan 名称，原有订阅密钥、命令 ID 和设置保持兼容。

---

### Fixed

- **MiniMax quota queries and display**: Added support for newer and model-grouped quota responses, with consistent display in the status bar and request history. Weekly quota displays include boosts, while low-quota warnings use the unboosted percentage. Responses with unknown balances for all limited windows no longer overwrite existing snapshots.
- **MiniMax search result validation**: Business errors and malformed results now fail even when HTTP succeeds, instead of being reported as completed searches. Valid empty results remain supported.
- **MiniMax remote configuration compatibility**: Older remote catalogs missing thinking compatibility fields now inherit bundled defaults, preventing catalog overrides from dropping those settings.

### Changed

- **MiniMax plan naming**: The wizard, commands, and status bar now use the M Plan name. Existing subscription keys, command IDs, and settings remain compatible.

## [0.29.9] - 2026-12-03

### 新增

- **StepFun 用量与余额查询**：新增 StepFun 套餐用量与账户余额查询，可在状态栏、API Key 管理面板和用量记录中查看套餐剩余额度、重置时间与账户余额。

### 修复

- **Anthropic effort-only 推理档位**：Compatible/Anthropic 通道的 effort-only 模型现将请求的推理档位原样写入 `output_config.effort`，SDK 未声明的档位（如 xhigh）不再被误判为不支持而关闭思考；`none` / `minimal` 仍会关闭思考，非 effort-only 模型沿用既有档位映射。

---

### Added

- **StepFun usage and balance queries**: Added StepFun plan usage and account balance queries. Remaining quota, reset times, and account balance are now visible in the status bar, the API key manager, and request history.

### Fixed

- **Anthropic effort-only reasoning levels**: effort-only models on the Compatible/Anthropic channel now write the requested reasoning effort to `output_config.effort` verbatim; levels not declared by the SDK (such as xhigh) no longer incorrectly disable thinking. `none` / `minimal` still disable thinking, and non-effort-only models keep the existing effort mapping.

## [0.29.8] - 2026-11-25

### 修复

- **DeepSeek 思考回传**：Responses 通道对 DeepSeek 严格回显端点改为只回传明文 `reasoning_text`，不再回传端点不予识别的 `encrypted_content`；停留在工具调用轮次时，思考内容被宿主剥离则补非空占位，避免整轮 400 导致会话卡死。 [#466](https://github.com/VicBilibily/GCMP/issues/466)
- **思考占位判定**：占位与明文回放改为依据最终请求体中的 `reasoning.effort`、`thinking.type` 和 `enable_thinking` 判定，模型设置、`extraBody` 覆盖、`extraBody: null` 删除及辅助请求降级下的结果与最终请求一致；DeepSeek 系识别改用生效的提供商、模型名与 `baseUrl`，覆盖兼容提供商中映射为 DeepSeek 的模型。
- **思考明文回放**：非严格回显端点在思考内容被宿主剥离时，仍从会话标记回放明文 reasoning，避免多轮工具调用丢失思考上下文。

---

### Fixed

- **DeepSeek reasoning replay**: The Responses channel now sends only plaintext `reasoning_text` to strict-replay DeepSeek endpoints and no longer sends `encrypted_content`, which those endpoints do not recognize. When a turn stops on a tool call and the host strips its thinking, a non-empty placeholder is injected instead, preventing a 400 that stalls the session. [#466](https://github.com/VicBilibily/GCMP/issues/466)
- **Reasoning placeholder decision**: Placeholder and plaintext replay decisions now follow the final request body (`reasoning.effort`, `thinking.type`, `enable_thinking`), so results match the outgoing request under model settings, `extraBody` overrides, `extraBody: null` removals, and sub-request downgrades. DeepSeek family detection now uses the effective provider, model name, and `baseUrl`, covering models mapped to DeepSeek behind a compatible provider.
- **Plaintext reasoning replay**: Non-strict endpoints now replay plaintext reasoning from the session marker when the host strips thinking content, preserving thinking context across tool-call turns.

## [0.29.7] - 2026-11-18

### 新增

- **Responses 系统指令传递**：模型编辑器与模型配置新增 `useRoleDeveloper` 选项。开启后，将系统指令放在 `input` 的首条 `developer` 消息中，使稳定指令可以参与提示缓存；关闭后，仍由 `useInstructions` 决定使用顶层 `instructions` 或首条 `user` 消息。
- **Responses 推理状态诊断**：服务端返回 `input_transformations` 时，按原因统计被移除的推理项，例如前缀不匹配；日志不记录原始推理内容。

### 修复

- **远程模型清单兼容**：缓存加载或刷新时，同名远程模型未提供 `useRoleDeveloper` 布尔值则保留内置设置，避免旧清单意外关闭该选项；远程显式设置的 `false` 仍可关闭，用户模型覆盖仍优先。

### 备注

- **OpenAI 提示缓存规则**：从 GPT-6.2 起，Responses API 将顶层 `instructions` 放在 `input` 之后。即使其余输入命中缓存，这部分指令仍按未缓存输入计费。OpenAI 建议将可复用指令放在 `input` 的首条 `developer` 消息中，顶层 `instructions` 留给仅在本轮生效的指导。参见 [OpenAI 提示缓存指南](https://developers.openai.com/api/docs/guides/prompt-caching)。

---

### Added

- **Responses system instruction placement**: Added `useRoleDeveloper` to the model editor and model configuration. When enabled, system instructions become the first `developer` message in `input`, making stable instructions eligible for prompt caching. When disabled, `useInstructions` still selects between top-level `instructions` and the first `user` message.
- **Responses reasoning diagnostics**: When the server returns `input_transformations`, removed reasoning items are counted by reason, such as a prefix mismatch. The original reasoning content is not logged.

### Fixed

- **Remote model catalog compatibility**: On cache load or refresh, a matching remote model without a boolean `useRoleDeveloper` value retains the bundled setting, preventing older catalogs from disabling it unintentionally. An explicit remote `false` can still disable it, and user overrides retain precedence.

### Notes

- **OpenAI prompt caching rules**: Starting with GPT-6.2, the Responses API places top-level `instructions` after `input`. Those tokens are billed as uncached input even when the rest of the prompt hits the cache. OpenAI recommends putting reusable instructions in the first `developer` message in `input` and reserving top-level `instructions` for guidance specific to the current turn. See the [OpenAI prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching).

## [0.29.6] - 2026-11-02

### 修复

- **Responses 流完整性**：HTTP 与 WebSocket 请求统一要求明确终态；对账流式正文增量与完成快照，检测缺失、矛盾及乱序内容，避免静默丢失或重复输出。
- **SSE 错误与分帧处理**：改进 OpenAI 兼容及 Gemini 流对缺失 Content-Type、不同换行格式和上游 JSON 错误响应的处理；流式请求失败或取消时保留已收到的用量，清理异常不覆盖原始错误。
- **服务端错误重试**：将可重试的 HTTP 服务端错误范围扩展至 500–599，同时继续排除已识别的永久性配额、余额和账单错误。 [#456](https://github.com/VicBilibily/GCMP/issues/456)

---

### Fixed

- **Responses stream integrity**: HTTP and WebSocket requests now consistently require an explicit terminal event. Streamed text deltas are reconciled with completion snapshots, and missing, contradictory, or out-of-order content is rejected instead of being silently lost or duplicated.
- **SSE errors and framing**: Improved handling of missing Content-Type headers, line-ending variants, and upstream JSON error responses in OpenAI-compatible and Gemini streams. Streaming failures and cancellations retain usage received so far, and cleanup errors no longer mask the original failure.
- **Server-error retries**: Expanded retryable HTTP server errors to the full 500–599 range while continuing to exclude recognized permanent quota, balance, and billing errors. [#456](https://github.com/VicBilibily/GCMP/issues/456)

## [0.29.5] - 2026-10-28

### 修复

- **工具结果图片历史恢复**：恢复历史工具结果中被宿主剥离的图片，优先使用原会话资源，并在资源不可用时对受支持的图片工具安全回读源文件；兼容无资源 URI、宿主合并文本、重复调用 ID 和多图结果，避免图片静默丢失。 [#455](https://github.com/VicBilibily/GCMP/issues/455)
- **跨协议图片传递**：完善 OpenAI Chat、Responses、Anthropic 和 Gemini 通道的工具结果图片转换，保留工具调用关联、图片顺序和历史请求续传语义。

---

### Fixed

- **Historical tool-result image recovery**: Restored images stripped from historical tool results by the host. Recovery prefers the original session resource and safely falls back to source files for supported image tools when the resource is unavailable. URI-less markers, merged host text, reused call IDs, and multi-image results are handled without silently dropping images. [#455](https://github.com/VicBilibily/GCMP/issues/455)
- **Cross-protocol image delivery**: Improved tool-result image conversion for OpenAI Chat, Responses, Anthropic, and Gemini while preserving tool-call association, image ordering, and historical request continuation semantics.

## [0.29.4] - 2026-10-28

### 新增

- **工具结果图片回传**：OpenAI Chat / Responses 通道支持将工具结果中的 PNG、JPEG、GIF 和 WebP 图片回传给支持图像输入的模型，并关联原工具调用；完善并行工具调用与结果的配对顺序，避免附图打断工具结果链，同时修复 Chat 模式下混合用户内容的消息顺序问题。

### 修复

- **无输出 WebSocket 重试**：Responses WebSocket 请求遇到首事件超时、空闲超时或无终态断线时，若尚未上报输出，可按现有自动重试开关和次数限制重新尝试；已上报输出或用户取消的请求不自动重放。
- **WebSocket 接入点协议**：Responses WebSocket 按接入点原协议将 HTTP 映射为 WS、HTTPS 映射为 WSS，不再拒绝非回环 HTTP 接入点，改善兼容网关接入。

### 变更

- **网页搜索结果与调用提示**：智谱AI、Kimi、MiniMax、DeepSeek 和阶跃星辰搜索工具统一返回包含提供商、查询词、结果数量与完成状态的结构化结果，并在调用提示中展示本次查询词。

---

### Added

- **Tool result images**: OpenAI Chat / Responses channels now send PNG, JPEG, GIF, and WebP images from tool results to models that support image input, associating them with the originating tool call. Improved parallel tool call/result pairing prevents supplemental images from interrupting the tool result sequence, and Chat mode preserves message ordering when user content is mixed with tool results.

### Fixed

- **WebSocket retries before output**: Responses WebSocket requests can retry after first-event timeouts, idle timeouts, or disconnections without a terminal event when no output has been reported, subject to the existing automatic retry setting and attempt limit. Requests that have reported output or been canceled by the user are not automatically replayed.
- **WebSocket endpoint protocols**: Responses WebSocket now maps HTTP endpoints to WS and HTTPS endpoints to WSS, preserving the configured protocol. Non-loopback HTTP endpoints are no longer rejected, improving support for compatible gateways.

### Changed

- **Web search results and invocation messages**: Zhipu AI, Kimi, MiniMax, DeepSeek, and StepFun search tools now return a consistent structured result containing the provider, query, result count, and completion status. Invocation messages also display the current query.

## [0.29.3] - 2026-10-25

### 修复

- **远程统计与维护**：修复远程窗口可能持续显示统计加载中的问题，启动时主动刷新当日统计；余额查询、统计对账、元数据刷新和日志保留清理不再依赖 Leader 调度。
- **元数据缓存一致性**：改进并发刷新时的缓存合并与写入，避免过期数据覆盖较新缓存，并防止不同来源的旧数据导致 CLI 版本信息回退。
- **元数据生命周期**：扩展清理开始时即停止元数据刷新，使失效的命令和异步响应不再继续写入缓存或更新已释放的提供商。

### 变更

- **远程窗口兼容模式**：SSH、WSL、Dev Container 等远程扩展宿主自动使用兼容模式，不参与 Leader 选举及 IPC/文件协调；限流和认证刷新由各宿主独立处理，状态栏使用专用图标和兼容模式提示进行区分，本地窗口行为保持不变。

---

### Fixed

- **Remote Statistics and Maintenance**: Fixed remote windows potentially remaining stuck loading statistics and added a startup refresh of today's statistics. Balance queries, statistics reconciliation, metadata refreshes, and retention cleanup no longer depend on Leader scheduling.
- **Metadata Cache Consistency**: Improved cache merging and writes during concurrent refreshes to prevent stale data from overwriting newer caches and older data from different sources from downgrading cached CLI versions.
- **Metadata Lifecycle**: Metadata refreshes now stop at the start of extension cleanup, preventing invalidated commands and asynchronous responses from continuing to write caches or update disposed providers.

### Changed

- **Remote Window Compatibility Mode**: Remote extension hosts such as SSH, WSL, and Dev Containers automatically use compatibility mode without participating in Leader election or IPC/file coordination. Each host handles rate limiting and authentication refresh independently, with a dedicated status bar icon and compatibility-mode tooltip. Local window behavior is unchanged.

## [0.29.2] - 2026-10-21

### 新增

- **请求余额与额度快照**：在请求实际派发时记录所用凭据对应的余额或剩余额度，在 Key 标签旁展示摘要，悬停或聚焦可查看明细；支持原生提供商及 Compatible 多项查询结果，并可离线查看历史快照，按当前界面语言展示。未保存快照的旧请求不会使用当前额度回填。

### 修复

- **额度缓存与跨窗口同步**：完善多 Key 额度缓存的时间与归属校验，保留各项真实查询时间，防止旧结果覆盖较新数据；忽略无效或未来的同步时间戳，避免后续正常更新被阻塞。

### 变更

- **统计同步与自动刷新**：状态栏、用量详情和多日分析增加周期校正，改善通知遗漏、主实例交接、详情读取失败及慢查询后的刷新恢复，并减少稳定历史统计的重复读取。
- **余额刷新调度**：请求完成后通知状态栏进行受限后台刷新，按提供商合并通知，默认延迟 2 秒、调度间隔至少 30 秒，冷却期内的新通知保留一次尾部刷新；周期和手动刷新继续生效，刷新结果不会回填已记录的请求快照。

---

### Added

- **Request balance and quota snapshots**: Records the balance or remaining quota associated with the credentials actually used when a request is dispatched. Summaries appear beside the key label, with details available on hover or focus. Supports native providers and multiple Compatible query results, offline history viewing, and the current UI language. Older requests without snapshots are not backfilled with current quota values.

### Fixed

- **Quota caching and cross-window synchronization**: Improved credential and timestamp validation for multi-key quota caches, preserving each query's original completion time and preventing older results from replacing newer data. Invalid or future synchronization timestamps are ignored so they cannot block subsequent valid updates.

### Changed

- **Statistics synchronization and automatic refresh**: Added periodic reconciliation for status bars, usage details, and multi-day analysis, improving refresh recovery after missed notifications, Leader handoff, detail read failures, and slow queries while reducing repeated reads of unchanged historical statistics.
- **Balance refresh scheduling**: Completed requests notify the status bar to schedule rate-limited background refreshes. Notifications are coalesced per provider, with a default 2-second delay, at least 30 seconds between scheduled refreshes, and one trailing refresh for notifications received during cooldown. Periodic and manual refreshes remain available, and refreshed values never overwrite recorded request snapshots.

## [0.29.1] - 2026-10-20

### 新增

- **实验性 Responses WebSocket 通道**：OpenAI Responses 模式新增可选 WebSocket 传输，通过 `useWebSocket` 启用，默认关闭，支持连接复用、多轮上下文续传与工具调用；模型编辑器和 JSON 设置同步提供配置与校验。
- **DeepSeek 网页搜索**：新增独立 `#deepseekWebSearch` 工具，使用 DeepSeek API Key 搜索网页，支持结果数量、地域及正文获取设置。

### 修复

- **思考内容与上下文回放**：保留带签名的空思考块，完善 Anthropic / Gemini 历史消息及加密推理的跨轮回放；归一 SDK 回放中的加密推理 ID，避免上下文续传不匹配。
- **SDK 请求与会话统计**：完善 SDK 请求分类、用量缓存与回放缓存，增强会话恢复的隔离，减少不同会话之间的关联干扰。
- **流式请求中断与资源释放**：完善取消、异常终态、重试判定和传输清理，避免清理失败覆盖原始请求错误，并限制会话事件文件的并发读取。

### 变更

- **HAR 请求诊断**：增强请求生命周期与传输恢复诊断，完善 HAR 录制的关闭、脱敏和错误处理，便于排查流式请求异常。

---

### Added

- **Experimental Responses WebSocket channel**: OpenAI Responses mode now supports optional WebSocket transport via `useWebSocket`, disabled by default, with connection reuse, multi-turn context continuation, and tool calls. Configuration and validation are available in the model editor and JSON settings.
- **DeepSeek web search**: Added the standalone `#deepseekWebSearch` tool, using a DeepSeek API key to search the web with configurable result counts, localization, and full-content retrieval.

### Fixed

- **Thinking and context replay**: Preserved signed empty thinking blocks and improved Anthropic / Gemini history replay and encrypted reasoning across turns. Encrypted reasoning IDs are normalized in SDK replay to prevent context continuation mismatches.
- **SDK requests and session statistics**: Improved SDK request classification, usage and replay caching, and session recovery isolation to reduce cross-session association interference.
- **Stream interruption and resource cleanup**: Improved cancellation, error finalization, retry decisions, and transport cleanup. Cleanup failures no longer obscure the original request error, and concurrent reads of session event files are bounded.

### Changed

- **HAR request diagnostics**: Improved request lifecycle and transport recovery diagnostics, along with HAR recording shutdown, redaction, and error handling for troubleshooting streaming failures.

## [0.29.0] - 2026-10-15

### 新增

- **Gemini 原生通道**：新增 `gemini` SSE 模式，支持 GenerateContent 流式请求、`v1` / `v1beta` 接入点、工具调用、多模态消息与思考签名回放，并统一取消、终态和用量处理。
- **API Key 自动故障切换**：配置集可按请求失败自动切换可用凭据，支持失败凭据临时隔离、轮次级粘滞与跨窗口状态协调，减少同轮请求反复切换 Key。
- **加权负载均衡**：配置集新增负载均衡与权重设置，由主实例统一分配凭据，支持子代理子会话分配、凭据租约和主实例交接；无可用主实例时回退到当前可用凭据。
- **多 Key 配额与请求身份**：状态栏集中展示多套凭据的配额与余额，用量面板记录请求实际使用的 Key 身份和配置名，便于核对各配置的消耗。
- **多额度用量查询**：Compatible 用量查询支持数组项拆分、多额度命名、`[*]` 数值汇总，以及展示名称的字段路径、前缀和后缀配置。
- **机器级代理覆盖**：新增 `gcmp.machineOverrides`，可为当前机器单独配置提供商或模型代理，不随配置同步影响其他设备。

### 变更

- **FIM / NES 改为可选安装**：代码补全拆分至 `vicanent.gcmp-fim-nes`，不再包含在主扩展中，也不会自动安装。旧用户如需继续使用补全，须在扩展市场手动安装子扩展；原有补全设置和主扩展 API Key 可继续使用，聊天功能不依赖补全扩展。
- **启动引导与辅助偏好**：不再覆盖 VS Code 或其他扩展的默认设置；辅助模型与 Local Agent 偏好仅在用户确认后写入全局配置。辅助偏好面板新增聊天模式设置，已有明确全局偏好时不再显示对应启动提示。
- **跨窗口用量与统计体验**：按需定向查询用量明细，优先显示轻量统计并预取相邻页面，减少重复读取和窗口间缓存副本；增强历史统计恢复、持久化与主实例交接的一致性。启动时尚无已知主实例可从本地读取当日摘要，收到权威快照后接管展示。
- **请求分类与子代理思考**：统一 SDK 与 Copilot Chat 的请求作用域和分类元数据，子代理请求保留显式思考配置与默认思考强度。
- **请求字段移除**：自定义请求头中的 `null` 可移除同名内置头；`extraBody` 中的 `null` 在自动参数注入后生效，可用于移除自动添加的同名字段。
- **服务等级与模型缓存**：扩充 OpenAI 官方服务等级配置，支持 `fast` / `ultrafast`；模型信息缓存改为进程内复用，减少启动等待与重复构建，并提高远程元数据刷新频率。
- **安装要求**：主扩展与补全扩展均要求 VS Code 1.138.0 或更高版本。

### 移除

- **上下文占用状态栏**：移除上下文窗口占用比例状态栏，保留请求 Token 增量预估、限流与用量统计。
- **百炼 MCP 搜索工具**：移除内置 DashScope MCP 联网搜索工具；其他提供商搜索工具和模型自身的联网搜索能力不受此项移除影响。

---

### Added

- **Native Gemini channel**: Added the `gemini` SSE mode for streaming GenerateContent requests, `v1` / `v1beta` endpoints, tool calls, multimodal messages, and thought-signature replay, with unified cancellation, terminal state, and usage handling.
- **Automatic API key failover**: Configuration sets can switch credentials after request failures, with temporary credential quarantine, turn-level stickiness, and cross-window coordination to avoid repeated key changes within a turn.
- **Weighted load balancing**: Configuration sets support weighted credential allocation coordinated by the Leader, including subagent-session assignment, credential leases, and Leader handoff. Requests fall back to the current available credentials when no Leader is available.
- **Multi-key quotas and request identity**: Status bars consolidate quotas and balances across credentials. Usage records include the actual key identity and configuration name used by each request.
- **Multiple usage entries**: Compatible usage queries support array-based quota entries, named quotas, `[*]` numeric aggregation, and display names configured with field paths, prefixes, and suffixes.
- **Machine-specific proxy overrides**: Added `gcmp.machineOverrides` for provider-level or model-level proxies on the current machine without affecting other devices through configuration sync.

### Changed

- **Optional FIM / NES installation**: Completion moved to `vicanent.gcmp-fim-nes`; it is no longer bundled with the main extension or installed automatically. Existing users must manually install the companion from the Marketplace to continue using completion. Existing completion settings and main-extension API keys can be reused, and chat does not depend on the companion.
- **Startup guidance and auxiliary preferences**: Defaults owned by VS Code or other extensions are no longer overridden. Utility model and Local Agent preferences are saved globally only after confirmation. Auxiliary Preferences now includes chat mode settings, and explicit global preferences suppress the corresponding startup prompt.
- **Cross-window usage and statistics**: Usage details are queried on demand through targeted responses, with lightweight summaries and neighboring-page prefetch to reduce repeated reads and duplicate caches. Historical statistics recovery, persistence, and Leader handoff are more consistent. On startup without a known Leader, the daily summary can be read locally until an authoritative snapshot takes over.
- **Request classification and subagent thinking**: SDK and Copilot Chat requests share consistent scope and classification metadata. Subagent requests preserve explicit thinking settings and default reasoning effort.
- **Request field removal**: `null` custom headers can remove matching built-in headers. `null` fields in `extraBody` are applied after automatic parameter injection to remove matching generated fields.
- **Service tiers and model caching**: Expanded official OpenAI service tier settings with `fast` / `ultrafast`. Model information is cached and reused in-process to reduce startup waits and repeated builds, with more frequent remote metadata refreshes.
- **Installation requirements**: Both the main and completion extensions require VS Code 1.138.0 or later.

### Removed

- **Context usage status bar**: Removed the context-window usage percentage status bar while retaining incremental request token estimates, rate limiting, and usage statistics.
- **DashScope MCP search tool**: Removed the built-in DashScope MCP web search tool. Other providers' search tools and model-native web search capabilities are unaffected by this removal.

## [0.28.4] - 2026-09-19

### 新增

- **用量查询计算字段支持嵌套子表达式**：Compatible 用量查询配置的计算字段（`sum` / `subtract` / `multiply` / `divide`）的 `paths` 现支持嵌套计算字段对象，子表达式先行计算再参与外层运算，可实现 `(总额 - 已用) / 500000` 这类余额换算；`gcmp-settings` JSON Schema 同步更新。
- **余额状态栏警告阈值**：余额状态栏默认在可用余额不高于 20 时显示黄色背景，负余额显示红色背景；可通过 `gcmp.providerOverrides.<provider>.balanceWarning` 为各提供商单独覆盖警告阈值。 [#415](https://github.com/VicBilibily/GCMP/issues/415)

### 修复

- **Kimi 新会员体系额度查询**：适配 Kimi 2026-09 新会员体系，额度接口仅返回 5 小时与月度限额（`limit_month_code`）时不再误报"未获取到剩余额度数据"；额度摘要按来源显示"每周额度"或"每月额度"；同时兼容旧 `usage` / `limits` 字段缺失或条目残缺的情况。

---

### Added

- **Nested sub-expressions in usage computed fields**: computed fields (`sum` / `subtract` / `multiply` / `divide`) in Compatible usage query configs now accept nested computed-field objects in `paths`; inner expressions are evaluated before the outer operation, enabling conversions like `(total - used) / 500000`. The `gcmp-settings` JSON Schema was updated accordingly.
- **Balance status-bar warning thresholds**: balance status bars now use a yellow background when the available balance is at or below 20 by default, and a red background for negative balances; `gcmp.providerOverrides.<provider>.balanceWarning` can override the warning threshold per provider. [#415](https://github.com/VicBilibily/GCMP/issues/415)

### Fixed

- **Kimi quota query for the new membership system**: adapted to Kimi's 2026-09 membership, where the usage API returns only 5-hour and monthly limits (`limit_month_code`); these accounts no longer report "no remaining quota data". The quota summary is labeled "Weekly quota" or "Monthly quota" based on its source. The parser also tolerates missing or malformed legacy `usage` / `limits` fields.

## [0.28.3] - 2026-09-16

### 新增

- **阿里云百炼接入点切换（国内站 / 国际站）**：新增 `GCMP: 设置 阿里云百炼 接入点` 命令与 `gcmp.dashscope.endpoint` 设置（`cn-beijing` / `ap-southeast-1`），配置向导菜单内亦可切换；对所有百炼模型（标准、Coding Plan、Token Plan）生效，仅替换请求主机（`dashscope.aliyuncs.com` → `dashscope-intl.aliyuncs.com`、`coding.dashscope.aliyuncs.com` → `coding-intl.dashscope.aliyuncs.com`、`token-plan.cn-beijing.maas.aliyuncs.com` → `token-plan.ap-southeast-1.maas.aliyuncs.com`），路径保持不变；DashScope MCP 联网搜索工具同步跟随接入点。

### 变更

- **百炼 Qwen3.8 系列切换至 OpenAI Responses 兼容协议**：DashScope 渠道的 Qwen3.8 Max / Flash（标准、Token Plan 与个人 Token Plan）请求协议由 Anthropic 兼容切换为 OpenAI Responses 兼容，模型自带的 `web_search` 联网搜索随之恢复可用；使用自带搜索时建议在工具选择中关闭内置 `gcmp_dashscopeWebSearch` 工具，避免重复计费。 [#397](https://github.com/VicBilibily/GCMP/issues/397)

---

### Added

- **Alibaba Cloud DashScope endpoint switch (China / International)**: added the `GCMP: Set DashScope Endpoint` command and the `gcmp.dashscope.endpoint` setting (`cn-beijing` / `ap-southeast-1`), also available from the configuration wizard menu; it applies to every DashScope model (standard, Coding Plan and Token Plan) by replacing only the request host (`dashscope.aliyuncs.com` → `dashscope-intl.aliyuncs.com`, `coding.dashscope.aliyuncs.com` → `coding-intl.dashscope.aliyuncs.com`, `token-plan.cn-beijing.maas.aliyuncs.com` → `token-plan.ap-southeast-1.maas.aliyuncs.com`) while keeping paths unchanged; the DashScope MCP web search tool follows the same endpoint.

### Changed

- **DashScope Qwen3.8 series switched to the OpenAI Responses-compatible API**: Qwen3.8 Max / Flash on DashScope (standard, Token Plan and personal Token Plan) now use the OpenAI Responses-compatible protocol instead of the Anthropic-compatible one, restoring the models' built-in `web_search`; when using built-in search, disable the bundled `gcmp_dashscopeWebSearch` tool in the tool picker to avoid duplicate charges. [#397](https://github.com/VicBilibily/GCMP/issues/397)

## [0.28.2] - 2026-09-14

### 修复

- **远程模型元数据配置兼容性**：内置模型配置的 `baseUrl`、`endpoint` 与 `provider` 改按内置白名单校验，允许同一主机的多协议接入点正常切换。
- **自定义请求头与会话占位符**：Compatible 模型及各 SDK 通道支持在自定义请求头和 `extraBody` 中使用 `${SESSIONID}` 占位符，并统一完成会话 ID 替换。
- **远程元数据生成兼容性**：修复配置生成脚本读取带 UTF-8 BOM 的 JSON 文件时解析失败的问题。
- **OpenAI 兼容流正文重复输出**：修复部分网关同时返回 `delta` 与 `message` 时，OpenAI 模式因 SDK 快照字段别名导致正文分片被重复上报的问题。 [#407](https://github.com/VicBilibily/GCMP/issues/407)

---

### Fixed

- **Remote model metadata compatibility**: Built-in model configuration now validates `baseUrl`, `endpoint`, and `provider` against internal allowlists, allowing protocol switching between endpoints on the same host.
- **Custom headers and session placeholders**: Compatible models and SDK channels now support `${SESSIONID}` in custom headers and `extraBody`, with session ID substitution applied consistently.
- **Remote metadata generation compatibility**: Fixed configuration generation failures when reading JSON files containing a UTF-8 BOM.
- **Duplicate text in OpenAI-compatible streams**: Fixed duplicated streamed text in OpenAI mode when some gateways return both `delta` and `message`, causing SDK snapshot field aliasing to report the same content twice. [#407](https://github.com/VicBilibily/GCMP/issues/407)

## [0.28.1] - 2026-09-10

### 修复

- **热更新模型在设置界面不可见**：辅助模型设置与视觉模型向导改经 `getConfigProvider()` 读取配置，合并远程热更新清单后展示模型。 [#398](https://github.com/VicBilibily/GCMP/issues/398)

---

### Fixed

- **Hot-updated models missing in settings UIs**: The auxiliary model settings panel and vision wizard now read provider configs via `getConfigProvider()`, merging the remote hot-update manifest when listing models. [#398](https://github.com/VicBilibily/GCMP/issues/398)

## [0.28.0] - 2026-09-09

### 新增

- **远程元数据分发机制与官网站点（gcmp.dev）**：扩展激活时与每 15 分钟定时从官网拉取远程元数据（Claude Code / Codex TUI 版本等），按 contentHash 增量缓存；新增 `GCMP: Refresh Remote Metadata` 手动刷新命令；官网同步上线，提供首页、文档与模型清单页。
- **远程模型清单热更新**：内置提供商的模型列表支持经远端清单增量更新；多窗口间由 Leader 实例统一拉取并写磁盘缓存，其余窗口经跨实例事件重读，行为一致；扩展开发宿主直接合并本仓库清单，与生产效果一致。
- **仅远端发布模型（remote-extra）**：免费额度、临时测试等可能随时失效的模型不再内置进插件包，经远端清单发布与下线，无需等待发版；构建期强校验未知 provider、模型 id 冲突与禁止字段（`baseUrl`/`endpoint`/`proxy` 等）；首个仅远端模型为 DeepSeek-V4.1-Flash (抢先体验)。
- **Codex User-Agent 自动生成与归一化**：对齐 codex CLI 官方实现生成 User-Agent（originator/版本/操作系统/终端标识），Codex 模型请求与额度查询统一携带；GPT 模型经 OpenAI Compatible 通道透传时自动补齐。
- **Claude Code User-Agent 自动补齐**：Anthropic Compatible 通道的 Claude 模型请求自动携带 Claude Code 风格 User-Agent。
- **Grok-4.6 补全 xhigh 推理强度**：Grok 与 OpenCode 通道的 Grok-4.6 模型支持 xhigh 推理强度。 [#396](https://github.com/VicBilibily/GCMP/issues/396)

### 修复

- **工具调用 ID 冲突与分片完成时机**：同一响应内重复的工具调用 id 自动改名避免相互覆盖；统一 OpenAI / Responses / Anthropic 各通道工具调用分片缓存的完成与重放时机，修复失败收尾误提交不完整工具调用、单 choice 完成误清理其他 choice 同 index 分片等问题。
- **流终态重复上报**：Responses 通道在 processor 已收口时不再重复 flush reporter，避免完成统计重复上报；同步修正 Codex 远程元数据字段。

### 移除

- **旧版 V1 Gist 同步下线**：移除旧版 QuickPick 同步界面（`GCMP: 管理/同步 API Key` 命令）、旧版 Gist 数据迁移入口（首次打开提示与「迁移旧版 Gist 数据」菜单项）及 V1 数据读写通道。API Key 跨设备备份请使用「API Key 管理」面板的 Gist 备份与恢复。

---

### Added

- **Remote metadata distribution & official site (gcmp.dev)**: Remote metadata (Claude Code / Codex TUI versions, etc.) is fetched on activation and every 15 minutes with contentHash-based incremental caching; added the `GCMP: Refresh Remote Metadata` command; the official site is live with home, docs, and model list pages.
- **Remote model list hot-update**: Built-in providers' model lists can be updated incrementally via a remote manifest; the Leader instance fetches and writes the disk cache while other windows reload via inter-instance events; the extension development host merges this repo's manifest directly, matching production behavior.
- **Remote-only models (remote-extra)**: Free-quota or temporary test models that may expire at any time are no longer bundled; they are published and retired via a remote manifest without shipping a release. Build-time validation rejects unknown providers, built-in id conflicts, and forbidden fields (`baseUrl`/`endpoint`/`proxy`, etc.). The first remote-only model is DeepSeek-V4.1-Flash (Preview).
- **Codex User-Agent generation & normalization**: Generates the User-Agent aligned with the official codex CLI implementation (originator/version/OS/terminal), applied to Codex model requests and quota queries; GPT models relayed through the OpenAI Compatible channel are patched automatically.
- **Claude Code User-Agent auto-fill**: Claude model requests on the Anthropic Compatible channel automatically carry a Claude Code-style User-Agent.
- **xhigh reasoning effort for Grok-4.6**: Grok-4.6 on both Grok and OpenCode channels now supports the xhigh reasoning effort. [#396](https://github.com/VicBilibily/GCMP/issues/396)

### Fixed

- **Tool call ID conflicts & chunk finalize timing**: Duplicate tool call ids within one response are auto-renamed to avoid clobbering; chunk-cache finalize/replay timing is unified across OpenAI / Responses / Anthropic channels, fixing cases where failed finalization committed incomplete tool calls or one choice's completion discarded another choice's chunks at the same index.
- **Duplicate terminal stream reporting**: The Responses channel no longer flushes the reporter again after the processor has finalized, preventing duplicate completion reporting; Codex remote metadata fields were corrected accordingly.

### Removed

- **Legacy V1 Gist sync retired**: Removed the legacy QuickPick sync UI (`GCMP: Manage / Sync API Keys` command), the legacy Gist migration entry points (first-open prompt and the "Migrate legacy Gist data" menu item), and the V1 data read/write pipeline. For cross-device API key backup, use the Gist backup & restore in the API Key management panel.

## 历史版本（仅保留现存主要功能）

### 0.27.0 - 0.27.14 (2026-08-20 - 2026-09-03)

- **API Key 管理面板**：新增 `gcmp.configSet.manage` 统一面板，按提供商/槽位管理多套配置（站点 + Key + 备注），支持 Gist 备份与跨设备恢复；Codex / Grok CLI 认证状态与订阅余量并入面板展示
- **跨实例多维度限流与任期机制**：provider 配置新增 `limit` 字段（rpm/rps/tpm/parallel 四个维度，支持子 provider 与模型级逐级覆盖），多个 VS Code 窗口共享 Leader 权威限流桶，超限时 FIFO 排队或匀速延迟；限流桶引入权威任期，Leader 切换经快照交接保持计数，不可用时自动降级单窗口本地桶
- **新增 `effort-only` thinkingFormat**：忽略 thinking 开关并将 reasoningEffort 原样透传（不做值映射），对 OpenAI（含 Responses）与 Anthropic 处理逻辑生效
- **新增 CommandCode 提供商与用量查询**：GOAT Plan 套餐模型经 OpenAI 兼容端点接入，状态栏与 API Key 管理面板支持余额与限频查询
- **智谱余额查询**：配额查询新增账户余额明细，tooltip 与 API Key 管理面板可查看累计充值、赠送金额、消费金额、可用余额
- **状态栏增强**：CommandCode 状态栏 tooltip 动态显示订阅套餐名称；多套配置的提供商 tooltip 底部新增 API Key 管理页切换链接

### 0.26.0 - 0.26.39 (2026-07-19 - 2026-08-20)

- **Token 定价与客户端成本估算**：支持输入/输出/缓存读/缓存写分项定价，按峰谷时段、服务等级与上下文大小分档；预估成本内联显示在 Token 下方，支持 USD/RMB 双币种与多日成本趋势图，并基于上一轮实际用量做增量预估
- **多窗口跨实例协同（Leader / Follower）**：基于本地 IPC 广播在多 VS Code 窗口间同步状态栏、实时指标、配置与 API Key 变更，IPC 不可用时自动降级文件系统轮询
- **状态栏用量查询扩充**：新增 OpenCode Go 套餐用量、Grok 订阅额度、Charm Hyper 余额、Kimi 加油包钱包与 ClinePass 用量查询展示
- **Token 用量视图增强**：新增多日成本趋势图、活跃日期多会话实时跟踪、正式会话标题回填与压缩后会话恢复桥接、按提供商统计的缓存命中率显示，并优化视图刷新性能
- **Anthropic 提示缓存自动管理**：自动注入与清理缓存断点、统一 `cacheTtl` 配置；重试改由外层统一调度，遵循服务端 `retry-after` / `x-should-retry` 头
- **加密思维链持久化**：StatefulMarker 将加密 reasoning / redacted_thinking 跨轮次持久化，ThinkingPart 被剥离时自动恢复
- **调试可观测**：新增 HAR 请求录制（自动脱敏、按时间轮换清理）

### 0.25.0 - 0.25.44 (2026-06-21 - 2026-07-17)

- **视觉分析工具集**：新增 7 个视觉分析工具（`#gcmpUiToArtifact`、`#gcmpExtractTextFromScreenshot`、`#gcmpDiagnoseErrorScreenshot`、`#gcmpUnderstandTechnicalDiagram`、`#gcmpAnalyzeDataVisualization`、`#gcmpUiDiffCheck`、`#gcmpAnalyzeImage`），统一由 `gcmp.vision.model` 配置的多模态模型驱动，支持 GitHub Copilot 原生视觉模型
- **辅助工具模型设置面板**：新增 `GCMP: 设置辅助工具模型` 命令与可视化面板，统一配置 Commit / Vision / Utility / Copilot Agent 模型
- **请求来源分类（requestKind）**：新增请求分类器，区分主 Agent、终端命令、代码解释、搜索子 Agent 等请求类型，并据此控制子请求思考模式
- **Compatible 提供商余额查询配置化**：支持通过 `gcmp.providerOverrides` 的 `usage` 字段声明式配置余额查询（JSON 路径提取、加减运算、成功条件判断）

### 0.23.0 - 0.24.16 (2026-05-30 - 2026-06-21)

- **Grok Build CLI (OAuth) 接入**：新增 `gcmp.grok` 提供商，支持通过 Grok Build OAuth 登录态访问 xAI 编程模型
- **全局代理链路统一**：新增 `gcmp.proxy`、`gcmp.tls.useSystemCertificates`，扩展提供商与模型级 `proxy` 覆盖；统一聊天请求、FIM/NES、模型发现、搜索、图片理解、状态栏查询、CLI OAuth 刷新及 MCP 客户端的代理感知链路
- **多日消耗分析视图**：用量面板新增「多日分析」标签页，支持跨日期趋势统计与可视化
- **重试开关**：新增 `gcmp.retry.enabled`（默认 `true`）

### 0.22.0 - 0.22.27 (2026-04-24 - 2026-05-30)

- **国际化与展示**：新增中英双语界面自动切换、ChatGPT 用量重置倒计时、Copilot 上下文窗口 `usage` 数据回传

### 0.21.0 - 0.21.20 (2026-03-27 - 2026-04-23)

- **模型配置能力**：新增模型级 `thinking`、`reasoningEffort` 选项，允许手动调整模型思考模式及思考强度
- **请求重试机制**：统一由通用 Provider 处理自动重试，新增 `gcmp.retry.maxAttempts` 配置项

### 0.20.0 - 0.20.11 (2026-03-05 - 2026-03-23)

- **Codex CLI 认证支持**：新增 OpenAI Codex (Codex CLI) 提供商支持

### 0.18.0 - 0.19.17 (2026-01-23 - 2026-02-28)

- **Token 统计可视化**：新增平均输出速度、首 Token 延迟、小时统计图表等可视化功能

### 0.17.0 - 0.17.11 (2026-01-16 - 2026-01-22)

- **Commit 消息生成**：新增 AI 驱动的提交消息生成功能，支持多仓库场景和自动推断提交风格

### 0.16.0 - 0.16.26 (2025-12-29 - 2026-01-15)

- **Token消耗统计功能**：新增完整的 Token 消耗统计系统，包括文件日志记录、多格式支持、智能统计、状态栏显示、WebView 详细视图和数据管理
- **OpenAI Responses API 支持**：新增 `openai-responses` SDK 模式，支持思维链、Token 统计和缓存增量传递

### 0.14.0 - 0.15.23 (2025-11-30 - 2025-12-23)

- **NES 代码补全**：新增 Next Edit Suggestions (NES) 代码补全功能，整合 FIM 和 NES 两种模式，现由可选补全扩展提供

### 0.9.0 - 0.13.6 (2025-10-29 - 2025-11-29)

- **核心架构演进**：新增 `OpenAI / Anthropic Compatible` Provider，支持 `extraBody` 和自定义 Header

### 早期版本 (0.1.0 - 0.8.2)

早期版本实现了扩展的核心功能和基础架构，包括：多提供商支持（智谱AI、MoonshotAI、DeepSeek 等）、国内云厂商支持（阿里云百炼、火山方舟等）、联网搜索、编辑工具优化、配置系统、Token 计算、多 SDK 支持、思维链输出、兼容模式支持、自动重试机制等
