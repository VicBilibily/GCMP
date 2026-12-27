# GCMP - Multi-Provider AI Chat Models for GitHub Copilot

English | **[中文](README.md)**

[![CI](https://github.com/VicBilibily/GCMP/actions/workflows/ci.yml/badge.svg)](https://github.com/VicBilibily/GCMP/actions)
[![License](https://img.shields.io/badge/License-MIT-orange)](https://github.com/VicBilibily/GCMP/blob/main/LICENSE)

> [!IMPORTANT]
> **Maintenance status update**: The [VS Code 1.146 announcement](https://code.visualstudio.com/updates/v1_146#_copilot-harness-and-deprecation-of-the-local-harness) deprecates the Local harness and schedules its removal for **February 2027**.

> **Current progress**: Because other harnesses have not integrated well into IDE workflows, GCMP **has resumed active maintenance** and is now implementing **Copilot Harness compatibility**. Until that work is complete, Local Agent remains the stable option; progress and known limitations will be tracked in the release notes.

Integrates leading Chinese AI model providers into GitHub Copilot Chat, giving developers richer, more locally-tuned AI coding assistant options.
Currently supports **ZhipuAI**, **MiniMax**, **MoonshotAI**, **DeepSeek**, **Alibaba Cloud DashScope**, **Volcengine**, **Tencent Cloud**, **Xiaomi MiMo**, **Baidu Qianfan**, **StepFun**, **Ant Ling**, **XunFei Astron**, and **LongCat** as native providers.
The **Compatible Provider** also supports third-party services implementing OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Gemini GenerateContent APIs. OpenAI Responses models can optionally use experimental WebSocket transport; HTTP streaming remains the default.

## 🚀 Quick Start

### 1. Install the Extension

Requires **VS Code 1.138.0 or later**.

Search for `GCMP` in the VS Code Extension Marketplace, or use the identifier: [`vicanent.gcmp`](https://marketplace.visualstudio.com/items?itemName=vicanent.gcmp)

**Optional code completion**: Install the separate [FIM / NES extension](https://marketplace.visualstudio.com/items?itemName=vicanent.gcmp-fim-nes) as needed.

### 2. Get Started

1. Open the `GitHub Copilot Chat` panel in VS Code
2. Click `Manage Models` at the bottom of the model selector, then choose a provider from the list
3. On first use, you'll be prompted to set an API Key. Complete the configuration and return to the model selector to enable the model
4. Select your target model in the model selector and start chatting with the AI assistant

### 3. Configure VS Code Utility and GCMP Auxiliary Models (Recommended)

VS Code uses background models for **utility tasks** like title generation, commit messages, search, and intent detection. GCMP does not override defaults owned by VS Code or other extensions. When utility models are not fully configured and the main-agent fallback is not enabled, startup guidance offers manual configuration of `chat.utilityModel` and `chat.utilitySmallModel`, or sets `chat.byokUtilityModelDefault` to `mainAgent` after you confirm. GCMP features such as commit message generation and vision analysis still require their own model selections.

GCMP is implementing Copilot Harness compatibility. Until that work is complete, select Local Agent for stable use. Startup guidance recommends switching to Local Agent only when no related global chat preference has been set; an explicit enabled or disabled setting suppresses the prompt. You can still select the mode in Auxiliary Preferences. Settings are saved globally only after confirmation, without changing workspace settings. Existing chats may require starting a new chat and selecting Local Agent again.

> 💡 **Quick configuration entry**: hover the Token-usage icon in the status bar and click the `Set auxiliary preferences` link at the bottom of the daily-statistics popup to open a visual panel for unified configuration of all the models below. You can also run `GCMP: Set Auxiliary Preferences` from the command palette.

<details>
<summary>Click to expand detailed parameter descriptions</summary>

```jsonc
{
    // General utility tasks: title generation, summaries, intent classification, rename suggestions, terminal commands/fixes, search, VS Code Q&A
    "chat.utilityModel": "gcmp.deepseek/gcmp.deepseek:::deepseek-v4-pro",
    // Lightweight utility tasks: commit messages, branch names, progress messages, todo tracking
    "chat.utilitySmallModel": "gcmp.deepseek/gcmp.deepseek:::deepseek-flash",
    // Inline Chat default model
    "inlineChat.defaultModel": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    // Agent-mode sub-agents for exploration/planning (e.g., codebase search, plan generation)
    "chat.exploreAgent.defaultModel": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    "chat.planAgent.defaultModel": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    // GitHub Copilot Chat dedicated agents (Ask / Implement / Explore)
    "github.copilot.chat.askAgent.model": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    "github.copilot.chat.implementAgent.model": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    "github.copilot.chat.exploreAgent.model": "GLM-4.7 (CodingPlan) (gcmp.zhipu)",
    // GCMP built-in commit message generation model
    "gcmp.commit.model": {
        "provider": "zhipu",
        "model": "glm-4.7"
    },
    // GCMP built-in vision analysis model (must support image input)
    "gcmp.vision.model": {
        "provider": "zhipu",
        "model": "glm-4.6v"
    }
}
```

> **Recommendation**: Use a fast-responding model for `utilitySmallModel` (for example, `deepseek-flash`). You can pair it with `maxInputTokens: 16384` or a similarly low limit for quick tasks.
>
> When editing `settings.json`, place the cursor on the value and use VS Code IntelliSense to choose from registered models.
>
> You can also run `GCMP: Set Auxiliary Preferences` from the command palette to open a visual panel for unified configuration of all the models above.
>
> Shortcut entry: hover the Token-usage icon in the status bar and click the `Set auxiliary preferences` link at the bottom of the daily-statistics popup to open the same panel.

- `chat.utilitySmallModel`: Lightweight utility tasks. Covers `chat-title`, `git-commit-message`, `git-branch-name`, `inline-progress-message`, `prompt-categorizer`, `todo-tracker`, `rename-suggestions`, `terminal-command/quickfix/explain`, and `workspace-search`.
- `chat.utilityModel`: General utility tasks. Covers `settings-resolver`, `explain-code`, and `vscode-qa`.
- `inlineChat.defaultModel`: Inline Chat default model, used for in-editor inline chat (`Ctrl+I` / right-click "Chat Inline").
- `chat.exploreAgent.defaultModel`: Explore sub-agent default model, used for `search-subagent` codebase exploration and search.
- `chat.planAgent.defaultModel`: Plan sub-agent default model, used for planning and task decomposition in Agent mode.
- `github.copilot.chat.askAgent.model`: Ask Agent default model, used for Ask-mode Q&A.
- `github.copilot.chat.implementAgent.model`: Implement Agent default model, used for Implement-mode code generation.
- `github.copilot.chat.exploreAgent.model`: Explore Agent default model, used for Explore-mode codebase exploration.
- `gcmp.commit.model`: GCMP built-in commit message generation model.
- `gcmp.vision.model`: GCMP built-in vision analysis model; choose a model that supports image input.

</details>

## 🤖 Built-in AI Model Providers

> This extension primarily includes first-tier providers with self-developed models (e.g., major cloud vendors with model R&D capabilities). For third-party model access, use the Compatible Provider and select the corresponding API protocol.

### [**ZhipuAI**](https://bigmodel.cn/)

- **Model list**: See [config/zhipu.json](src/providers/config/zhipu.json) (Coding Plan / PayGo / Free models).
- **Plans**: [Coding Plan](https://bigmodel.cn/glm-coding).
    - **Usage tracking**: The status bar shows remaining GLM Coding Plan quota; the China site also supports booster credits and in-use pack lists.
- **Balance query**: Shows account balance in the status bar, with details in the tooltip and config panel.
- **International site**: Supports switching to the [international site (z.ai)](https://z.ai/model-api).
- **Search**: Integrated `Web Search MCP` and `Web Search API`, supports `#zhipuWebSearch` for web searches.
    - `Web Search MCP` mode is enabled by default. Coding Plan includes: Lite (100/month), Pro (1,000/month), Max (4,000/month).
    - Disable MCP mode in settings to use the `Web Search API` pay-per-request billing.

### [**MiniMax**](https://platform.minimaxi.com/login)

- **Model list**: See [config/minimax.json](src/providers/config/minimax.json).
- **Plans**: Supports [M Plan](https://platform.minimax.io/docs/m-plan/intro), [legacy Token Plan](https://platform.minimax.io/docs/m-plan/token-plan-notice), and pay-as-you-go. Existing subscription keys can be reused.
- **Subscription features**: Use `#minimaxWebSearch`, view remaining quota in the status bar, and switch between China and international endpoints in the wizard.

### [**MoonshotAI**](https://platform.kimi.com/)

- **Model list**: See [config/moonshot.json](src/providers/config/moonshot.json) (Membership / PayGo).
- **Plans**: [Membership](https://www.kimi.com/coding) — Kimi membership plan includes the `Kimi For Coding` coding-model benefit.
    - **Search**: Integrated Kimi Search web search tool, supports `#kimiWebSearch`.
    - **Usage tracking**: Status bar displays remaining quota, top-up wallet balance and expiration, and rate-limit reset time.
- **Balance query**: Status bar displays current account balance.

### [**DeepSeek**](https://platform.deepseek.com/)

- **Model list**: See [config/deepseek.json](src/providers/config/deepseek.json).
- **Search**: Provides the `#deepseekWebSearch` web search tool for AI use.
- **Balance query**: Status bar displays current account balance.

### [**Alibaba Cloud DashScope**](https://bailian.console.aliyun.com/) - AliDashScope

- **Model list**: See [config/dashscope.json](src/providers/config/dashscope.json) ([Coding Plan](https://www.aliyun.com/benefit/scene/codingplan) / [Token Plan (Team)](https://www.aliyun.com/benefit/scene/tokenplan) / [Token Plan (Personal)](https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/overview) / PayGo).

### [**Volcengine**](https://www.volcengine.com/product/ark)

- **Model list**: See [config/volcengine.json](src/providers/config/volcengine.json) ([Coding Plan](https://www.volcengine.com/activity/codingplan) / [Agent Plan](https://www.volcengine.com/activity/agentplan) / Doubao series / PayGo).
- **Key configuration**: Supports separate [Coding Plan API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey) and [Agent Plan API Key](https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement?LLM=%7B%7D&advancedActiveKey=agentPlan). Setup wizard guides you through plan type selection.
- **Usage & balance**: Shows Agent Plan AFP remaining quota (5-hour / weekly / monthly), reset times and account balance in the status bar, the API Key manager panel and request history. Quota queries use a separate Access Key (IAM access key with read-only `ArkReadOnlyAccess` and `BillingCenterReadOnlyAccess` permissions), configured via the `GCMP: Set Volcengine Quota Access Key` command and stored separately from the inference API key.

### [**Tencent Cloud**](https://cloud.tencent.com/product/hunyuan)

- **Model list**: See [config/tencent.json](src/providers/config/tencent.json) ([Token Plan](https://console.cloud.tencent.com/tokenhub/tokenplan) / [Token Plan Enterprise](https://console.cloud.tencent.com/tokenhub/tokenplan-e) / [TokenHub](https://console.cloud.tencent.com/tokenhub/models)).
- **Key configuration**: Tencent Cloud API keys are categorized into [Token Plan API Key](https://console.cloud.tencent.com/tokenhub/tokenplan), [Token Plan Enterprise API Key](https://console.cloud.tencent.com/tokenhub/tokenplan-e), and [TokenHub API Key](https://console.cloud.tencent.com/tokenhub/apikey). Each must be generated from the correct key management page.

### [**Xiaomi MiMo**](https://platform.xiaomimimo.com/#/console/api-keys)

- **Model list**: See [config/xiaomimimo.json](src/providers/config/xiaomimimo.json) (PayGo / Token Plan).
- **Plans**: [Token Plan](https://platform.xiaomimimo.com/#/token-plan).
    - [Regional clusters](https://platform.xiaomimimo.com/#/docs/tokenplan/subscription?target=快速指南): Switch between `China (cn)`, `Singapore (sgp)`, and `Europe (ams)` clusters. Refer to the [subscription management](https://platform.xiaomimimo.com/#/console/plan-manage) page for details.
- **Key configuration**: Supports separate [Xiaomi MiMo API Key](https://platform.xiaomimimo.com/#/console/api-keys) and [Token Plan API Key](https://platform.xiaomimimo.com/#/console/plan-manage).

### [**Baidu Qianfan**](https://cloud.baidu.com/product-s/qianfan_home)

- **Model list**: See [config/baidu.json](src/providers/config/baidu.json) (PayGo / [Token Plan](https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6) / [Token Plan Enterprise](https://cloud.baidu.com/doc/qianfan/s/ymq8wwch2)).
- **Key configuration**: Supports separate [Baidu Qianfan API Key](https://console.bce.baidu.com/qianfan/ais/console/apiKey), [Token Plan API Key](https://console.bce.baidu.com/qianfan/resource/token-plan), and [Token Plan Enterprise API Key](https://console.bce.baidu.com/qianfan/resource/token-plan-enterprise/my-subscription).

### [**StepFun**](https://platform.stepfun.com/)

- **Model list**: See [config/stepfun.json](src/providers/config/stepfun.json) ([Step Plan](https://platform.stepfun.com/step-plan) / PayGo).
- **Usage and balance**: View remaining quota, reset times, and account balance in the status bar, API key manager, and request history.
- **Web search**: `#stepfunWebSearch` supports category filters and works with a Step Plan subscription or pay-per-request billing.

### [**Ant Ling**](https://www.ant-ling.com/)

Ant Group's open-source MoE-architecture LLM family, accessed via Anthropic mode.

- **Model list**: See [config/antling.json](src/providers/config/antling.json).
- **Free quota**: [500,000 free tokens per day](https://developer.ant-ling.com/zh-CN/docs/models/price/) (input + output shared).

### [**XunFei Astron**](https://maas.xfyun.cn/)

LLM service platform under iFLYTEK, accessed via Anthropic SDK mode with dual-plan key management.

- **Model list**: See [config/xfyun.json](src/providers/config/xfyun.json) ([Coding Plan](https://maas.xfyun.cn/packageSubscription) / [Token Plan](https://maas.xfyun.cn/tokenPlan)).
- **Key configuration**: Supports separate [Coding Plan API Key](https://maas.xfyun.cn/packageSubscription) and [Token Plan API Key](https://maas.xfyun.cn/tokenPlan). Setup wizard guides you through plan type selection.

### [**LongCat**](https://longcat.chat/platform/) - LongCat

Agentic models from the LongCat API platform, accessed via Anthropic SDK mode.

- **Model list**: See [config/longcat.json](src/providers/config/longcat.json).

### CLI Coding Tool API Providers

> The following providers are themselves AI coding CLI tools (similar to Claude Code) that expose API endpoints for third-party access to their aggregated model capabilities.

### [**OpenCode**](https://opencode.ai/)

- **Model list**: See [config/opencode.json](src/providers/config/opencode.json) ([Go](https://opencode.ai/go?ref=2TEVV934MY)).

### [**Hyper**](https://hyper.charm.land/) - Charm Hyper

- **Model list**: See [config/hyper.json](src/providers/config/hyper.json).

### [**ClinePass**](https://docs.cline.bot/getting-started/clinepass) - Cline's official model subscription service

- **Model list**: See [config/clinepass.json](src/providers/config/clinepass.json).
- **Usage tracking**: Status bar displays plan cycle remaining usage, reset time, and total utilization.

### [**CommandCode**](https://commandcode.ai/) - Coding CLI and model subscription focused on open models

- **Model list**: See [config/commandcode.json](src/providers/config/commandcode.json) ([GOAT Plan](https://commandcode.ai/docs/plans/goat)).
- **Usage tracking**: Status bar displays plan cycle remaining usage, reset time, and account balance.

### OAuth Coding Assistant Providers

> ⚠️ **Risk Warning**: The following providers access APIs by simulating OAuth authentication of official CLI tools. **This may violate third-party terms of service and carries the risk of account bans.** Use only if you are fully informed and voluntarily accept the risks.

### [**Codex CLI**](https://chatgpt.com/codex) - OpenAI Codex

OpenAI's official coding assistant Codex CLI tool. Supports authentication via the `codex` CLI (requires local installation).

```bash
npm install -g @openai/codex@latest
```

- **Supported models**: See [config/codex.json](src/providers/config/codex.json).
- **Usage tracking**: Status bar displays remaining ChatGPT subscription cycle quota.
- **Independent proxy settings**: use this machine's `gcmp.machineOverrides.codex.proxy` to assign a dedicated proxy for Codex requests without affecting other machines.
- **Responses system instructions and caching**: `useRoleDeveloper: true` places system instructions in the first `developer` message in `input` and takes precedence over `useInstructions`. It applies only to `openai-responses` and requires a model that supports the role. When disabled or omitted, `useInstructions: true` uses top-level `instructions`; otherwise, the first `user` message is used. Placement is no longer inferred from the model name. The Codex GPT-6.2 Sol / Astra presets explicitly enable `useRoleDeveloper` to make repeated instructions eligible for caching; you can enable it for other compatible models. The model editor exposes a checkbox under Advanced Settings, and the field is also available in custom models and model overrides. Request-scoped guidance supplied through `extraBody.instructions` stays at the top level. Keep conversation history, tool results, and tool definitions stable; see [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching). This does not guarantee a fixed cache-hit rate.
- **Reasoning diagnostics**: When the server supplies `input_transformations`, the output log entry `Responses API reasoning removals` counts removed reasoning items by reason, such as `prefix_mismatch`, without logging the original items. Removals consisting only of normal `turn_boundary` entries use Debug level; other removal reasons use Warning level.

```json
{
    "gcmp.machineOverrides": {
        "codex": {
            "proxy": "http://127.0.0.1:10808"
        }
    }
}
```

### [**Grok Build**](https://x.ai/cli) - xAI Grok Build

xAI's official Grok Build coding assistant CLI tool. Supports OAuth authentication via the `grok` CLI (requires local installation).

```bash
# macOS / Linux
curl -fsSL https://x.ai/cli/install.sh | bash

# Windows PowerShell
irm https://x.ai/cli/install.ps1 | iex
```

- **Supported models**: See [config/grok.json](src/providers/config/grok.json).
- **Usage tracking**: The status bar displays remaining Grok/SuperGrok subscription quota and reset time. Weekly quota is preferred; unified-billing accounts show monthly quota.
- **Independent proxy settings**: use this machine's `gcmp.machineOverrides.grok.proxy` for Grok requests. Set `GROK_CLI_CHAT_PROXY_BASE_URL` to override the Grok CLI billing service base URL.

### [**Devin**](https://devin.ai)

Run `GCMP: Manage Devin Sign-in and Models` and paste the code shown in your browser, or import the Devin CLI `credentials.toml` file.

## ⚙️ Advanced Configuration

GCMP supports customizing AI model behavior parameters through VS Code settings for a more personalized experience.

> 📝 **Note**: All `settings.json` parameter changes take effect immediately.

<details>
<summary>Click to expand advanced configuration details</summary>

### General Model Parameters & Extra Features

```jsonc
{
    "gcmp.retry.enabled": true, // Enable auto retry (default true), disable to stop on failure
    "gcmp.retry.maxAttempts": 3 // 1-10, only effective for retryable errors
}
```

- `gcmp.retry.enabled` defaults to `true`. When enabled, automatically retries retryable errors like 429 rate limit, 503 service unavailable. Set to `false` to disable retries entirely and stop immediately on failure.
- `gcmp.retry.maxAttempts` defaults to `3`, controlling the maximum automatic retry count for 429, 502/503/504 server errors, and network connectivity failures.
- Retry delays increase cumulatively (1s → 3s → 6s → 10s → 15s), capped at 15s.
- During retries, the status bar shows retry progress (e.g., `Model retry #2/3 in 3s`), automatically cleared when the model starts returning data.
- `gcmp.maxTokens` is **deprecated**: this setting no longer takes effect; each model now automatically uses its own `maxOutputTokens` configuration.

#### Provider-Level Retry Configuration Override

Use `gcmp.providerOverrides.{provider}.retry` to set per-provider retry strategies that override global `gcmp.retry.*` behavior. `maxAttempts` is NOT capped at 1-10, allowing any positive integer or `-1` (unlimited retries).

```jsonc
{
    "gcmp.providerOverrides": {
        "xfyun": {
            "retry": {
                "enabled": true,
                "maxAttempts": 15, // Not capped at 1-10
                "maxDelayMs": 30000 // Max delay cap 30s
            },
            "retry.xfyun-coding": {
                // Sub-provider independent strategy (higher priority)
                "enabled": true,
                "maxAttempts": 20,
                "maxDelayMs": 60000
            }
        }
    }
}
```

**Merge priority** (field-level merge, each field falls back independently):

```
providerOverrides["retry.{subProvider}"] → providerOverrides.retry → built-in preset → global default
```

**Special semantics**:

| Value                    | Meaning                                                             |
| ------------------------ | ------------------------------------------------------------------- |
| `maxAttempts = -1`       | Unlimited retries (exit only on non-retryable errors)               |
| `maxAttempts = 0`        | Disable retries (override path, equivalent to `enabled: false`)     |
| `preset.maxAttempts = 0` | Does not reduce global `maxAttempts`; use override to force disable |
| `enabled = false`        | Takes effect per the `enabled` field merge priority                 |

#### Provider-Level Rate Limiting (`limit`)

Use `gcmp.providerOverrides.{provider}.limit` to set request rate limits per provider. Four optional dimensions; `0` or omitted means unlimited for that dimension. Whichever dimension hits its cap first throttles the request (pacing delay or FIFO queue).

| Field      | Meaning                                                                      |
| ---------- | ---------------------------------------------------------------------------- |
| `rpm`      | Max requests per minute (paced)                                              |
| `rps`      | Max requests per second (paced)                                              |
| `tpm`      | Max tokens per minute (estimated from input, paced)                          |
| `parallel` | Max concurrent in-flight requests; excess requests wait FIFO for a free slot |

```jsonc
{
    "gcmp.providerOverrides": {
        "dashscope": {
            "limit": { "rpm": 60, "parallel": 3 },
            // Sub-provider specific limit (higher priority)
            "limit.dashscope-coding": { "rpm": 30 },
            "models": [
                // Model-level limit: overrides same-named provider dimensions field-by-field,
                // and uses an isolated provider::model bucket
                { "id": "deepseek-v4-pro", "limit": { "tpm": 100000 } }
            ]
        }
    }
}
```

**Merge priority** (same as retry, field-level merge):

```
providerOverrides["limit.{subProvider}"] → providerOverrides.limit → built-in preset
```

**Cross-instance behavior**: multiple local VS Code windows share a Leader-authoritative rate-limit bucket (Leader is elected automatically between windows); dimensions always follow the Leader's local configuration and config edits take effect immediately. When the Leader is unavailable, windows fall back to per-window local buckets and re-probe every 60 seconds, returning to strict cross-instance mode once it recovers. When a window closes or disconnects, its queued requests and held quotas are reclaimed automatically and never block other windows. Remote windows (SSH/WSL/containers) always use compatibility mode: they do not participate in Leader elections, heartbeats, or handoffs, and neither IPC nor file-based coordination is started. Each window uses its local rate-limit bucket, generates today's Token statistics at startup on its current host, and independently schedules statistics, balance, model/CLI metadata refreshes and expired-log cleanup. Periodic tasks still respect user activity, cache expiration, and retention settings. This does not affect the local windows' Leader. The status bar displays "Compatibility Mode".

> Feature-specific settings such as `gcmp.commit.enabled`, `gcmp.vision.model`, and `gcmp.zhipu.search.enableMCP` are documented in their respective feature sections, not here.

#### Status-Bar Balance Warning Threshold

Balance-based status bars show a yellow background when the available balance is at or below `20` by default, and a red background for negative balances. Use `gcmp.providerOverrides.{provider}.balanceWarning` to override the threshold per provider; set it to `0` to highlight only overdrawn accounts.

```jsonc
{
    "gcmp.providerOverrides": {
        "deepseek": {
            "balanceWarning": 10
        },
        "moonshot": {
            "balanceWarning": 30
        },
        "compatible": {
            // Compatible providers without an explicit threshold use this default
            "balanceWarning": 20
        }
    }
}
```

- Applies to DeepSeek, Moonshot, balance-only Zhipu/CommandCode views, and every balance provider in the Compatible status bar.
- The value uses the unit returned by the provider. Usage-plan status bars still warn by usage percentage.
- Changing the setting repaints the current cached status immediately without sending another balance query.

#### Debugging & HAR Capture

```jsonc
{
    "gcmp.debug.captureHar": false, // Capture supported HTTP requests as HAR files (default false)
    "gcmp.debug.harRetentionCount": 7 // Number of recent HAR files to keep per VS Code instance (0 = disable count-based cleanup only; 2-hour hard deletion still applies)
}
```

- When `gcmp.debug.captureHar` is enabled, GCMP writes HAR 1.2 files under `globalStorage/har/`, grouped by VS Code instance and date, to help diagnose compatibility and gateway issues.
- FIM / NES completions, Gist sync, and CLI OAuth refresh requests skip capture by default to avoid recording sensitive credentials and high-frequency duplicate traffic.
- Responses WebSocket requests are not captured in HAR. Separate usage statistics and request records still apply; usage is not fabricated when the server does not provide it.
- Credentials in sensitive headers, URL query parameters, and redirect URLs are redacted before writing, but request and response bodies are stored as-is. Keep HAR files secure.
- HAR files rotate at least every 30 minutes; files older than 2 hours are force-deleted when a new recording starts or a file rotates.
- `harRetentionCount` controls how many recent files each process keeps by count; setting it to `0` disables only count-based cleanup, while the 2-hour hard deletion still runs.

#### Proxy & System Certificate Settings

```jsonc
{
    "gcmp.proxy": "http://127.0.0.1:7890", // Optional global proxy, full URL recommended
    "gcmp.machineOverrides": {
        "dashscope": {
            "proxy": "http://127.0.0.1:7891", // Provider proxy for this machine
            "models": [
                {
                    "id": "deepseek-v3.2",
                    "proxy": "noproxy" // Bypass proxies only for this model on this machine
                }
            ]
        },
        "codex": {
            "proxy": "noproxy" // Bypass proxies for all Codex models on this machine
        }
    },
    "gcmp.tls.useSystemCertificates": true // Append OS root CAs (enabled by default)
}
```

- `gcmp.proxy` acts as the default proxy for all extension network requests, including chat requests, FIM / NES completions, web search tools, MCP clients, status-bar quota/balance queries, Compatible Provider model discovery requests, and CLI OAuth refresh calls.
- `gcmp.machineOverrides` is the machine-scoped override entry excluded from Settings Sync. It currently supports a provider-level `proxy` or model-level entries under `models[]` in each Remote SSH window's Remote settings.
- Provider IDs in `gcmp.machineOverrides` are case-sensitive and must exactly match the provider ID in the model or built-in configuration; for example, `Acme` and `acme` are different providers.
- `gcmp.providerOverrides.<provider>.proxy` and built-in provider `models[].proxy` remain supported and participate in Settings Sync. Use `gcmp.machineOverrides` when each machine needs a different proxy. Direct `gcmp.compatibleModels[*].proxy` values remain model-owned settings.
- Proxy precedence is: matching `gcmp.machineOverrides.<provider>.models[]` entry → model-owned `model.proxy` → `gcmp.machineOverrides.<provider>.proxy` → matching `gcmp.providerOverrides.<provider>.models[]` entry → `gcmp.providerOverrides.<provider>.proxy` → built-in provider proxy → `gcmp.proxy` → VS Code `http.proxy` → environment variables (`HTTPS_PROXY` / `HTTP_PROXY`) → **System proxy (auto-detected)**.
- Supports `host:port` shorthand (e.g., `127.0.0.1:7890`), but using a full URL like `http://127.0.0.1:7890` is recommended.
- Set to `noproxy` to bypass all proxies (including system proxies and configured ones). When any layer in the proxy chain is set to `noproxy`, fallback short-circuits immediately.
- When no explicit proxy is configured, the extension automatically detects system proxy settings from the Windows Registry or macOS `scutil`.
- > ⚠️ PAC (Proxy Auto-Config) is not supported. If your system proxy uses PAC, it will be ignored — use an explicit proxy URL instead.
- `gcmp.tls.useSystemCertificates` appends operating-system trusted root certificates to Node.js' default CA list, which is useful behind enterprise proxies, internal gateways, or locally installed private root CAs.
- Authenticated proxy URLs are supported; usernames and passwords are automatically redacted in logs.

#### Provider Configuration Overrides

GCMP uses the synchronized `gcmp.providerOverrides` setting for provider defaults, including the original synchronized proxy fields. Use `gcmp.machineOverrides` for machine-specific proxy overrides; these take precedence.

| Provider Type                        | Supported Fields                                        | models[]                               |
| ------------------------------------ | ------------------------------------------------------- | -------------------------------------- |
| **Built-in** (deepseek/zhipu etc.)   | `baseUrl`, `proxy`, `customHeader`, `retry`, `models[]` | ✅ Full model add/override             |
| **Known** (aihubmix/openrouter etc.) | `proxy`, `customHeader`, `retry`                        | ❌ Use `gcmp.compatibleModels` instead |
| **Custom** (from compatibleModels)   | `proxy`, `customHeader`, `retry`                        | ❌ Use `gcmp.compatibleModels` instead |
| **compatible** itself                | `proxy`, `customHeader`, `retry`                        | ❌ Use `gcmp.compatibleModels` instead |

**Override precedence**:

```
model-level non-proxy settings > providerOverrides.{provider} > providerOverrides.compatible
```

- `providerOverrides.compatible` acts as global defaults for all Compatible Provider models
- Proxy: `machineOverrides.{provider}.models[]` > `model.proxy` > `machineOverrides.{provider}.proxy` > `providerOverrides.{provider}.models[].proxy` > `providerOverrides.{provider}.proxy` > built-in provider proxy > `gcmp.proxy` > VS Code `http.proxy` > environment variables
- Custom headers: `providerOverrides.{provider}.customHeader` > model `customHeader` > `providerOverrides.compatible.customHeader`
- Retry: `providerOverrides["retry.{subProvider}"]` > `providerOverrides.retry` > built-in preset > global `gcmp.retry.*`

**Configuration example**:

```jsonc
{
    "gcmp.providerOverrides": {
        "dashscope": {
            "models": [
                {
                    "id": "deepseek-v3.2", // Add extra model: not in suggestions, but allows custom additions
                    "name": "Deepseek-V3.2 (DashScope)",
                    "tooltip": "DeepSeek-V3.2 introduces DeepSeek Sparse Attention and is the first DeepSeek model to integrate thinking into tool usage.",
                    "maxInputTokens": 128000,
                    "maxOutputTokens": 16000,
                    "capabilities": {
                        "toolCalling": true,
                        "imageInput": false
                    }
                }
            ]
        },
        "aihubmix": {
            "customHeader": { "X-Custom": "value" },
            "retry": {
                // provider-level retry override
                "enabled": true,
                "maxAttempts": 5,
                "maxDelayMs": 30000
            }
        }
    }
}
```

</details>

## 🔌 Compatible Custom Model Support

GCMP provides a **Compatible Provider** for OpenAI Chat Completions / Responses, Anthropic Messages, and Gemini GenerateContent APIs. Use `gcmp.compatibleModels` to select the API protocol and customize model parameters, including extended request parameters. Available capabilities depend on the model and server implementation.

1. Launch the configuration wizard via the `GCMP: Compatible Provider Settings` command.
2. Edit the `gcmp.compatibleModels` setting in `settings.json`.

<details>
<summary>Click to expand custom model configuration details</summary>

### Built-in Known Provider IDs and Display Names

> Aggregation/relay providers may receive built-in special adaptations and are generally not listed as standalone providers.<br/>
> If you need built-in or special adaptation support, please submit an Issue with relevant information.<br/>
> Known providers support synchronized `proxy`, `customHeader`, and `retry` overrides through `gcmp.providerOverrides.{providerId}`. Use `gcmp.machineOverrides.{providerId}` for machine-specific proxies.

| Provider ID     | Provider Name                                                 | Description | Balance Query   |
| --------------- | ------------------------------------------------------------- | ----------- | --------------- |
| **aiping**      | [**AI Ping**](https://aiping.cn/#?invitation_code=UV5BVMCVJF) |             | Account balance |
| **aihubmix**    | [**AIHubMix**](https://aihubmix.com/?aff=xb8N)                | 10% off     | API Key balance |
| **orcarouter**  | [**OrcaRouter**](https://www.orcarouter.ai/console)           | [Presets](src/providers/config/orcarouter.json) | Spendable / Wallet |
| **openrouter**  | [**OpenRouter**](https://openrouter.ai/)                      |             | Account balance |
| **siliconflow** | [**SiliconFlow**](https://cloud.siliconflow.cn/i/tQkcsZbJ)    |             | Account balance |

**Configuration example**:

```jsonc
{
    "gcmp.compatibleModels": [
        {
            "id": "glm-4.7",
            "name": "GLM-4.7",
            "provider": "zhipu",
            "model": "glm-4.7",
            "sdkMode": "openai",
            "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
            // "proxy": "http://127.0.0.1:7890", // Optional: applies only to this model and to the "Fetch Models" probe request
            // "sdkMode": "anthropic",
            // "baseUrl": "https://open.bigmodel.cn/api/anthropic",
            "maxInputTokens": 128000,
            "maxOutputTokens": 4096,
            "capabilities": {
                "toolCalling": true, // Model must support tool calling in Agent mode
                "imageInput": false
            },
            // customHeader and extraBody are optional
            "customHeader": {
                "X-Model-Specific": "value",
                "X-Custom-Key": "${APIKEY}"
            },
            "extraBody": {
                "temperature": 0.1,
                "top_p": 0.9,
                // "top_p": null, // Some providers don't support temperature + top_p simultaneously
                "thinking": { "type": "disabled" }
            }
            // "webSearchTool": true, // Optional: enable web search (only effective when sdkMode=anthropic or openai-responses)
            // "nativeTools": [{ "type": "web_search" }] // Optional: inject native tools (only effective when sdkMode=openai-responses)
            // "cacheTtl": "1h" // Optional: Anthropic prompt cache TTL (anthropic SDK mode only); omit for the default 5m. 1h cache writes cost about 2x base input price
        }
    ]
}
```

> Tip: For OpenAI Responses / compatible proxies, explicitly setting `extraBody.include` to `null` or `[]` disables both encrypted and plain historical reasoning replay; plain text does not replace ciphertext. Include `reasoning.encrypted_content` in that array to request and replay encrypted reasoning. GPT models never replay plain reasoning; other models allow plain replay only when `include` is not explicitly configured. Replay uses only the current messages or StatefulMarker data retained in them, without restoring trimmed or lost reasoning state.

- `gcmp.compatibleModels[*].proxy` applies only to the current custom model. When you click "Fetch Models" after entering `baseUrl`, the same proxy setting is also used for the discovery request.

### `sdkMode`

`gcmp.compatibleModels[*].sdkMode` specifies the request/streaming parsing mode. Available values: `openai` (default), `openai-sse`, `openai-responses`, `anthropic`, and `gemini-sse` (Gemini GenerateContent SSE).

`gemini-sse` uses `x-goog-api-key` for official Google endpoints and `Authorization: Bearer` for third-party gateways, then calls `/v1beta/models/{model}:streamGenerateContent?alt=sse`; `customHeader` can override or remove the default authentication header. `extraBody.generationConfig` is merged into `generationConfig`, while other fields are forwarded at the Gemini GenerateContent request top level (except protected core fields such as `contents`, `tools`, and `systemInstruction`). Supported `serviceTier` values are `unspecified`, `standard`, `flex`, and `priority`.

### Responses WebSocket (Experimental): `useWebSocket`

`useWebSocket` is available only for models whose effective `sdkMode` is `openai-responses`, and is disabled by default. Select OpenAI Responses in the Compatible model editor, then enable "Use WebSocket (experimental)", or set it in the model configuration in `settings.json`:

```jsonc
{
    "gcmp.providerOverrides": {
        "codex": {
            "models": [
                {
                    "id": "gpt-5.6-sol",
                    "useWebSocket": true // Opt in to experimental WebSocket support
                }
            ]
        }
    },
    "gcmp.compatibleModels": [
        {
            "id": "responses-example",
            "name": "Responses Example",
            "provider": "your-provider",
            "model": "your-responses-model",
            "sdkMode": "openai-responses",
            "baseUrl": "https://api.example.com/v1",
            "useWebSocket": true,
            "maxInputTokens": 128000,
            "maxOutputTokens": 4096,
            "capabilities": {
                "toolCalling": true,
                "imageInput": false
            }
        }
    ]
}
```

Replace the provider, model, URL, and capability limits with actual values and configure the corresponding API key. Keep `baseUrl` as the HTTPS API base URL; do not change it to `wss://`. For a built-in Responses model, set `useWebSocket: true` on its existing `id` under `gcmp.providerOverrides.<provider>.models[]`; its inherited effective mode must be `openai-responses`. Do not put this setting in `extraBody`.

- **Request scope**: Only requests identified as main-agent or subagent conversations use WebSocket. Summaries, SDK compaction, titles, other auxiliary tasks, and independent requests without reliable classification still use HTTP. This is routing by purpose, not failure fallback.
- **Compatibility and fallback**: The server must implement the Responses WebSocket protocol; an HTTP Responses endpoint is not necessarily compatible. Failed Agent WebSocket requests do not automatically fall back to HTTP. To use HTTP, set the model's `useWebSocket` to `false` or remove the field.
- **Context continuation**: When session identity, request parameters, and the history prefix allow it, connections are reused and only new input is sent with `previous_response_id`; otherwise, the current full input is sent. Each request still includes the original full request's `instructions` and `tools`, rather than relying on the server to inherit them.
- **Tool and state limits**: WebSocket requests always send `parallel_tool_calls: false`. Native `custom` tools and native `compaction` are unsupported. Trimmed history is treated as the current input; lost reasoning state is not restored.
- **Diagnostics**: Existing proxy and certificate settings still apply. WebSocket is not captured in HAR, so a missing HAR entry does not mean no request was sent. This feature is experimental, not a claim of verified compatibility with every provider or gateway.

### Anthropic prompt cache TTL: `cacheTtl`

Models with `sdkMode=anthropic` can configure `gcmp.compatibleModels[*].cacheTtl`:

- Omitted (default): no `ttl` field is written, so Anthropic's default 5-minute cache applies — identical to previous behavior
- `"5m"` / `"1h"`: every block-level `cache_control` breakpoint in the request carries this TTL uniformly; mixed TTLs (which cause 400s) can never occur
- `"1h"` suits sessions with idle gaps longer than 5 minutes but under 1 hour; cache writes cost about 2x base input price, while cache reads remain 0.1x

Note: a top-level `cache_control` in `extraBody` is stripped with a warning (it stacks with the 4 auto-injected block-level breakpoints and exceeds the limit, or mixes TTLs into a 400). Use `cacheTtl` instead.

### Custom provider balance/usage query example: intelligent merge of `usage` + `usages`

For a `Compatible` custom provider, you can configure the following under `gcmp.providerOverrides.{providerId}`:

- `usage`: optional; configures a single query endpoint. One response can contain multiple quotas through a `fields` array. It can also provide shared defaults for `usages`.
- `usages`: optional; configures multiple named query modes, such as different URLs, authentication, or query parameters. Each mode inherits defaults from `usage`; a `fields` array replaces the entire inherited array rather than merging items.

`fields.balance` computed fields now support `sum` / `subtract` / `multiply` / `divide`, and `paths` can contain JSON field paths, constant numbers (for example, `500000`), or nested computed field objects, which is useful for conversions like `Ticket / 500000` or `(total - used) / 500000`.

```json
{
    "balance": {
        "operation": "divide",
        "paths": [
            {
                "operation": "subtract",
                "paths": [
                    "data.subscriptions[0].subscription.amount_total",
                    "data.subscriptions[0].subscription.amount_used"
                ]
            },
            500000
        ]
    }
}
```

Nested objects are evaluated first, and their results then participate in the outer calculation.

Use `[*]` in a path to match every item in an array and sum the target field. For example, `data.subscriptions[*].subscription.amount_total` sums `amount_total` across all subscriptions. If the array or field is missing, or a value cannot be parsed as a finite number, it is treated as `0`; this also applies inside nested calculations and to `fields.paid` and `fields.granted`.

```json
{
    "balance": {
        "operation": "divide",
        "paths": [
            {
                "operation": "subtract",
                "paths": [
                    "data.subscriptions[*].subscription.amount_total",
                    "data.subscriptions[*].subscription.amount_used"
                ]
            },
            500000
        ]
    }
}
```

In other words:

- configure only `usage`: a single query mode, which can return multiple quota entries through a `fields` array
- use `usages` when multiple query modes are needed; each mode sends its own query, even if the URLs are identical
- configure neither `usage` nor `usages`: no balance/usage query will be registered for this custom provider

For built-in known provider `usage` / `usages` reference configurations, see the source file [src/utils/config/knownProviders.ts](src/utils/config/knownProviders.ts).

> Note: the provider key in `gcmp.providerOverrides` must match `gcmp.compatibleModels[*].provider` **exactly**, including letter case.

For example, the following [NekoCode](https://nekocode.ai?aff=U9XPRBID)-related snippet is closer to a real-world `settings.json` setup:

- the model in `gcmp.compatibleModels` uses `provider: "NekoCode"`; additional models can share this provider
- `gcmp.providerOverrides.NekoCode.usage` defines the default query URL `https://api2.nekoapi.ai/v1/usage` and the shared field path `balance`
- `gcmp.providerOverrides.NekoCode.usages.pay` resolves to the same final query config as `usage`, and only adds the display name `Balance`
- `gcmp.providerOverrides.NekoCode.usages.sub` overrides the query URL to `https://api2.nekoapi.ai/v1/user/balance` and the balance field to `remaining`

```json
{
    "gcmp.compatibleModels": [
        {
            "id": "nekocode:gpt-5.5",
            "name": "GPT-5.5 (NekoCode)",
            "provider": "NekoCode",
            "model": "gpt-5.5",
            "sdkMode": "openai-responses",
            "baseUrl": "https://api2.nekoapi.ai/v1",
            "proxy": "noproxy",
            "maxInputTokens": 272000,
            "maxOutputTokens": 128000,
            "capabilities": {
                "toolCalling": true,
                "imageInput": true
            },
            "reasoningDefault": "xhigh",
            "reasoningEffort": ["none", "low", "medium", "high", "xhigh"],
            "extraBody": {
                "store": false,
                "reasoning": {
                    "effort": "xhigh",
                    "summary": "auto"
                }
            },
            "useInstructions": true,
            "customHeader": {
                "version": "0.134.0",
                "user-agent": "codex-tui/0.134.0 (Windows 10.0.26200; x86_64) unknown (codex-tui; 0.134.0)",
                "originator": "codex-tui"
            }
        }
    ],
    "gcmp.providerOverrides": {
        "NekoCode": {
            "usage": {
                "url": "https://api2.nekoapi.ai/v1/usage",
                "fields": {
                    "balance": "balance"
                }
            },
            "usages": {
                "pay": {
                    "displayName": "Balance",
                    "url": "https://api2.nekoapi.ai/v1/usage"
                },
                "sub": {
                    "displayName": "Subscription",
                    "url": "https://api2.nekoapi.ai/v1/user/balance",
                    "fields": {
                        "balance": "remaining"
                    }
                }
            }
        }
    }
}
```

The effective behavior of this configuration is:

- `providerOverrides.NekoCode` applies to all compatible models whose `provider` is `"NekoCode"`, including `GPT-5.5 (NekoCode)` above
- `pay` inherits `usage.fields.balance = "balance"`
- `sub` uses the overridden `fields.balance = "remaining"`
- because `pay` resolves to the same final query config as `usage`, no extra duplicate `default` mode will be emitted

The status bar will therefore query and display two named modes:

- `NekoCode / Balance`
- `NekoCode / Subscription`

</details>

## 💡 FIM / NES Inline Completion Suggestions

Starting with **0.29.0**, FIM / NES is an optional companion extension. To use completion, manually install [`AI Chat Models - FIM/NES Completion`](https://marketplace.visualstudio.com/items?itemName=vicanent.gcmp-fim-nes) from the Marketplace.

**Upgrading from an earlier version**: Existing `gcmp.fimCompletion.*` and `gcmp.nesCompletion.*` settings keep their names and can be reused after installing the companion. Upgrading only the main extension does not restore completion. FIM and NES are disabled by default and can be enabled as needed. API keys are still managed by the main extension; they do not need to be entered again.

- **FIM**: Predicts and completes missing code at the cursor position based on context, suitable for single-line/short snippet completion.
- **NES**: Provides intelligent code suggestions based on editing context, supporting multi-line code generation.

> **Important**: An API Key must be configured and verified in a chat model first. Select `GitHub Copilot Inline Completion via GCMP` in the Output panel to view debug info. These use general-purpose LLMs **not specifically trained for code completion**, so results may not match Copilot's native Tab completion.

<details>
<summary>Click to expand detailed configuration</summary>

### FIM / NES Inline Completion Model Configuration

FIM and NES completions use separate model configurations, configurable via `gcmp.fimCompletion.modelConfig` and `gcmp.nesCompletion.modelConfig`.

> **Proxy Configuration**: FIM and NES support a `proxy` field to set a dedicated proxy address (e.g., `http://127.0.0.1:7890`) for debugging under different network conditions. Authenticated proxies are supported; user credentials are automatically redacted in logs.

- **Enable FIM completion mode** (recommended: DeepSeek, Qwen, and other FIM-supporting models):
    - Tested with `DeepSeek`, `SiliconFlow`, and special support for `Alibaba Cloud DashScope`.

```jsonc
{
    "gcmp.fimCompletion.enabled": true, // Enable FIM completion
    "gcmp.fimCompletion.debounceMs": 500, // Debounce delay for auto-triggered completion
    "gcmp.fimCompletion.timeoutMs": 5000, // FIM completion request timeout
    "gcmp.fimCompletion.modelConfig": {
        "provider": "deepseek", // Provider ID; for others, add an OpenAI Compatible custom model provider and set API Key first
        "baseUrl": "https://api.deepseek.com/beta", // ⚠️ DeepSeek FIM requires the beta endpoint
        // "baseUrl": "https://api.siliconflow.cn/v1", // SiliconFlow (provider: `siliconflow`)
        // "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1", // DashScope (provider: `dashscope`)
        // "proxy": "http://127.0.0.1:7890", // Optional: set a dedicated proxy
        "model": "deepseek-chat",
        "maxTokens": 100
        // "extraBody": { "top_p": 0.9 }
    }
}
```

- **Enable NES manual completion mode**:

````jsonc
{
    "gcmp.nesCompletion.enabled": true, // Enable NES completion
    "gcmp.nesCompletion.debounceMs": 500, // Debounce delay for auto-triggered completion
    "gcmp.nesCompletion.timeoutMs": 10000, // NES completion request timeout
    "gcmp.nesCompletion.manualOnly": true, // Enable manual `Alt+/` shortcut trigger
    "gcmp.nesCompletion.modelConfig": {
        "provider": "zhipu", // Provider ID; for others, add an OpenAI Compatible custom model provider and set API Key first
        "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4", // OpenAI Chat Completion Endpoint BaseUrl
        // "proxy": "http://127.0.0.1:7890", // Optional: set a dedicated proxy
        "model": "glm-4.7", // Recommended: use a performant model; check logs for ``` markdown code fences
        "maxTokens": 200,
        "extraBody": {
            // GLM-4.7 enables thinking by default; disable for faster completion responses
            "thinking": { "type": "disabled" }
        }
    }
}
````

- **Mixed FIM + NES completion mode**:

> - **Auto-trigger + manualOnly: false**: Intelligently selects provider based on cursor position
>     - Cursor at end of line → FIM (suitable for completing current line)
>     - Cursor not at end of line → NES (suitable for mid-line editing)
>     - If NES returns no result or meaningless completion, falls back to FIM
> - **Auto-trigger + manualOnly: true**: Only initiates FIM requests (NES requires manual trigger)
> - **Manual trigger** (press `Alt+/`): Directly invokes NES, no FIM request
> - **Mode toggle** (press `Shift+Alt+/`): Switch between auto/manual (affects NES only)

#### [MistralAI Coding](https://console.mistral.ai/codestral) FIM Configuration Example

```jsonc
{
    "gcmp.compatibleModels": [
        {
            "id": "codestral-latest",
            "name": "codestral-latest",
            "provider": "mistral",
            "baseUrl": "https://codestral.mistral.ai/v1",
            "sdkMode": "openai",
            "maxInputTokens": 32000,
            "maxOutputTokens": 4096,
            "capabilities": {
                "toolCalling": true,
                "imageInput": false
            }
        }
    ],
    "gcmp.fimCompletion.enabled": true,
    "gcmp.fimCompletion.debounceMs": 500,
    "gcmp.fimCompletion.timeoutMs": 5000,
    "gcmp.fimCompletion.modelConfig": {
        "provider": "mistral",
        "baseUrl": "https://codestral.mistral.ai/v1/fim",
        // "proxy": "http://127.0.0.1:7890", // Optional: set a dedicated proxy
        "model": "codestral-latest",
        "extraBody": { "code_annotations": null },
        "maxTokens": 100
    }
}
```

### Circuit Breaker

When FIM or NES completion requests fail consecutively, the circuit breaker temporarily pauses requests to prevent endless retries, saving both resources and costs.

**Three-state model**:

| State        | Description                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------- |
| **Closed**   | Normal operation — requests pass through, failures are counted                              |
| **Open**     | Tripped — all requests are rejected, cooldown countdown begins                              |
| **HalfOpen** | Cooldown elapsed — allows one probe request; success restores Closed, failure re-trips Open |

**Workflow**:

1. Consecutive failures reach `failureThreshold` → breaker transitions Closed → Open
2. In Open state, all requests are immediately rejected; wait `cooldownSeconds` seconds
3. After cooldown, the first `allowRequest()` enters HalfOpen and issues one probe request
4. Probe succeeds (`recordSuccess()`) → back to Closed, service restored
5. Probe fails (`recordFailure()`) → back to Open, cooldown restarts. **One retry per cooldown cycle** (once every 30 seconds by default) until success or manual "Retry Now"
6. Request cancelled by user (`recordCancellation()`) → probe slot is returned, re-probing allowed

**Notification**: A warning popup appears on the first Open transition (throttled to once per 30 seconds), offering "Retry Now" to reset the breaker or "View Settings" to navigate to the configuration page.

**Configuration**:

```jsonc
{
    // FIM circuit breaker settings (enabled by default)
    "gcmp.fimCompletion.circuitBreaker": {
        "enabled": true, // Enable circuit breaker
        "failureThreshold": 10, // Default 10, range 2-60
        "cooldownSeconds": 30 // Default 30, range 10-300
    },
    // NES circuit breaker settings (enabled by default)
    "gcmp.nesCompletion.circuitBreaker": {
        "enabled": true, // Enable circuit breaker
        "failureThreshold": 5, // Default 5, range 2-20
        "cooldownSeconds": 30 // Default 30, range 10-300
    }
}
```

> Configuration changes take effect immediately, no VS Code restart needed.

### Keyboard Shortcuts

| Shortcut      | Action                                 |
| ------------- | -------------------------------------- |
| `Alt+/`       | Manually trigger completion (NES mode) |
| `Shift+Alt+/` | Toggle NES manual trigger mode         |

</details>

## 📊 Token Usage Statistics

GCMP includes comprehensive token usage tracking to help you monitor and manage AI model consumption.

<details>
<summary>Click to expand feature details</summary>

### Key Features

- **Persistent logging**: File-based logging with no storage limits, supporting long-term data retention
- **Usage tracking**: Records model and usage information for each API request, including:
    - Model info (provider, model ID, model name)
    - Token usage (estimated input, actual input, output, cache, reasoning, etc.)
    - Request status (estimated/completed/failed)
- **Multi-dimensional statistics**: View data by date, provider, model, hour, etc.
    - **Hourly detail**: Supports three-level nesting by hour, provider, and model
        - ⏰ Hour level: Total data for that hour
        - 📦 Provider level: Aggregated data for that provider in that hour
        - ├─ Model level: Detailed data for that model in that hour
        - Providers and models sorted by request count descending; those with no valid requests are hidden
- **Real-time status bar**: Status bar displays today's token usage, auto-refreshing every 30 seconds
- **Incremental estimation**: Supports delta estimation based on the previous request's actual API usage. The WebView detail view shows a "this request" increment column (`~+xx`) to help track per-request token growth in long conversations
- **Visual view**: WebView detail view supports viewing history and paginated request records
- **Request balance and quota snapshots**: Displays the cached balance or remaining quota associated with the credentials actually used at dispatch beside the key label, with offline historical details
- **Request kind classification**: Records and displays the Copilot request kind for each request (e.g., main agent, title generation, commit message, search subagent, vision recognition) so you can track the actual consumption of background utility tasks
- **Real-time Request Metrics**: Displays time-to-first-token (TTFT) and time-per-output-token (TPOT) in real time during streaming, naturally refreshed by actual usage once completed
- **Real-time Output Token Estimation**: Streaming-phase output tokens and output speed (tokens/s) are estimated in real time via tokenizer; the output column shows the "last received estimation delta" (`+xx tks`), replaced by actual usage once completed
- **Cache hit rate visualization**: The input column combines cache hit count and total input, showing the cache hit rate to help judge cache strategy effectiveness
- **Client cost estimation**: Supports peak/off-peak tiered pricing, service-tier billing, and context-size conditional tiers. Estimated costs are displayed inline below token counts, integrated in the status bar, detail view, and multi-day trend view
- **Dual-currency cost display**: Pricing configs support listing both USD and RMB, marked by each model's native settlement currency; costs are displayed in dual currencies across the status bar (in Chinese locale), detail view, sidebar date list and session records, and multi-day trend view, with a new USD/RMB currency switch view
- **Multi-day cost view**: Cost trend line chart and cost card summary in the multi-day trend view
- **Error classification and retry safeguard**: Permanent errors — daily/monthly hard quota exhaustion, billing or plan limits, requests exceeding model context limits — are no longer misclassified as rate limits and retried repeatedly; unlimited retry mode (`maxAttempts=-1`) now has a 30-minute total elapsed time safeguard

### How to Use

- **View statistics**: Click the token usage indicator in the status bar, or run `GCMP: View Today's Token Usage Details` from the command palette
- **History**: View statistics for any date in the detail view
- **Data management**: Open the log storage directory for manual management

### Request Balance and Quota Snapshots

- **View details**: Request records show a balance or remaining-quota summary beside the key label. Hover or focus the summary to see details and query times. Native providers and multiple Compatible queries are supported; historical snapshots work offline and use the current UI language.
- **Cache boundary**: At actual dispatch, the request reads existing valid cached data for the credentials being used. Saving a snapshot does not make an additional query. Its query time can precede the request start; it is not a real-time balance or the actual charge for that request.
- **Missing data**: A snapshot may be unavailable if no query has completed, a query failed without a valid cache, or the cache expired. Another key's balance is never substituted.
- **Refresh scheduling**: After a dispatched request ends, refresh notifications are coalesced per provider within each window, with a default 2-second delay and at least 30 seconds between scheduled refreshes. Notifications during cooldown retain one trailing refresh; periodic and manual refreshes remain available.
- **No historical backfill**: Later refreshes update current status-bar data without overwriting saved request snapshots. Older requests without snapshots are not backfilled with current quota values.

### Configuration

```jsonc
{
    "gcmp.usages.retentionDays": 100 // Number of days to retain historical data (0 = permanent)
}
```

</details>

## 📝 Commit Message Generation

GCMP supports automatically reading repository changes (staged/unstaged/new files) before committing, extracting key diff snippets, and combining relevant historical commits with the repository's overall commit style (in auto mode) to generate commit messages that match your project's conventions.

To avoid sending noisy or potentially sensitive content to the model, commit message generation applies an extra filtering pass before diff analysis:

- Automatically omits large lockfile / snapshot diff bodies such as `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, and `*.snap`
- Automatically skips common sensitive files such as `.env*`, certificate/private key files, and files under `.aws` / `.ssh` / `.gnupg` / `.docker`
- Lets you add your own sensitive file matching rules through `gcmp.commit.sensitiveFiles`

<details>
<summary>Click to expand usage details</summary>

### System Requirements

- **vscode.git extension**: This feature depends on VS Code's built-in `vscode.git` extension to access Git repository information
    - The extension automatically detects Git availability; related buttons are hidden when Git is unavailable
    - If you've disabled the `vscode.git` extension, the commit message generation feature will be unavailable

### Entry Points: Git Source Control View

- Repository title bar button: `Generate Commit Message`
- Change group buttons:
    - On "Staged Changes": `Generate Commit Message - Staged Changes`
    - On "Changes": `Generate Commit Message - Unstaged Changes`

### Generation Scope (staged / working tree)

- `Generate Commit Message`: Default behavior, **analyzes staged + working tree** (tracked + untracked).
- `Generate Commit Message - Staged Changes`: Only analyzes **staged**, suitable for "incremental/split commits".
- `Generate Commit Message - Unstaged Changes`: Only analyzes **working tree** (tracked + untracked), excluding staged.

> Multi-repo workspaces: If the current workspace contains multiple Git repositories, GCMP will attempt to infer the repository from the SCM area you clicked; if inference fails, a repository selector will appear.

### Model Selection & Configuration

This feature calls models via the **VS Code Language Model API**.

- On first use or when no model is configured, you'll be guided to select a model (or manually run `GCMP: Select Commit Message Model`).
- Related settings:

```jsonc
{
    "gcmp.commit.enabled": true, // Enable built-in commit message generation (default true, will be removed in next major version)
    "gcmp.commit.language": "chinese", // Generation language: chinese / english (fallback when auto mode language is unclear)
    "gcmp.commit.format": "auto", // Commit message format: auto (default) / see format details below
    "gcmp.commit.customInstructions": "", // Custom instructions (only effective when format=custom)
    "gcmp.commit.sensitiveFiles": ["*.pem", "**/.env.local", "secrets/**"], // Extra sensitive file path patterns excluded from diff analysis
    "gcmp.commit.model": {
        "provider": "zhipu", // Model provider (providerKey, e.g., zhipu / minimax / compatible)
        "model": "glm-4.7" // Model ID (corresponding to VS Code Language Model's model.id)
    }
}
```

### `gcmp.commit.sensitiveFiles` Filter Rules

`gcmp.commit.sensitiveFiles` extends the built-in sensitive file filtering rules. It accepts a list of simple glob-like strings:

- `*.pem`: matches any `.pem` file
- `**/.env.local`: matches `.env.local` in any directory
- `secrets/**`: matches all files under the `secrets/` directory
- `**/private/*.key`: matches `.key` files under any `private` directory

When a file matches, it is excluded from commit diff analysis and is not sent to the model for commit message generation.

### `gcmp.commit.format` Format Reference & Examples

> Note: The examples below illustrate format patterns only; actual content is auto-generated based on your diff.

- `auto`: Auto-infer (references repository history language/style; falls back to `plain` + `gcmp.commit.language` when unclear). Default and recommended.

- `plain`: Concise one-liner, no type/scope/emoji (suitable for quick commits).

- `custom`: Fully controlled by your custom instructions (`gcmp.commit.customInstructions`).

- `conventional`: Conventional Commits (may include scope, typically "title + optional body points").

```text
feat(commit): add commit message generation

- Support staged / unstaged separate generation
- Auto-include relevant historical commits as reference
```

- `angular`: Angular style (`type(scope): summary`, semantically similar to conventional).

```text
feat(commit): add SCM entry points

- Add entry points to repository title bar and change group bar
```

- `karma`: Karma style (leans towards "single line", kept short).

```text
fix(commit): fix multi-repo selection
```

- `semantic`: Semantic `type: message` (no scope; may include body points).

```text
feat: add commit message generation

- Auto-identify key diffs from changes
```

- `emoji`: Emoji prefix (no type).

```text
✨ Add commit message generation
```

- `emojiKarma`: Emoji + Karma (emoji + `type(scope): msg`).

```text
✨ feat(commit): add commit message generation

- Better aligned with existing repository commit style
```

- `google`: Google style (`Type: Description`).

```text
Feat: Add commit message generation

- Support auto language and format selection based on repo style
```

- `atom`: Atom style (`:emoji: message`).

```text
:sparkles: Add commit message generation
```

</details>

## 👁️ Vision Analysis Tools

GCMP includes a set of dedicated vision analysis tools for converting images/screenshots into actionable development artifacts, extracting text, diagnosing errors, understanding technical diagrams, analyzing data visualizations, and comparing UI differences. All vision analysis is delegated to native multimodal GCMP models without relying on third-party MCP backends.

<details>
<summary>Click to expand vision analysis tool details</summary>

### Tool List

| Tool Reference                    | Purpose                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `#gcmpUiToArtifact`               | Convert UI screenshots into front-end code, AI prompts, design specs, or natural language descriptions   |
| `#gcmpExtractTextFromScreenshot`  | Extract and recognize text (OCR) from screenshots, supporting code, terminal output, documents, etc.     |
| `#gcmpDiagnoseErrorScreenshot`    | Analyze error dialogs, stack traces, and exception screenshots to identify root causes and suggest fixes |
| `#gcmpUnderstandTechnicalDiagram` | Analyze architecture diagrams, flowcharts, UML, ER diagrams, and system design diagrams                  |
| `#gcmpAnalyzeDataVisualization`   | Extract trends, anomalies, and actionable insights from charts, graphs, and dashboards                   |
| `#gcmpUiDiffCheck`                | Compare expected/reference UI screenshots against actual implementations to identify visual differences  |
| `#gcmpAnalyzeImage`               | General image analysis for visual content not covered by specialized tools                               |

### How to Use

Vision tools are invoked via `#` references, e.g. `#gcmpUiToArtifact`. When calling a tool, you can paste images, screenshots, or reference image file paths, and the model will generate the corresponding artifact or analysis based on the image content. All tools share the same vision analysis model configuration.

### Configuring the Vision Analysis Model

Vision tools rely on a multimodal model specified by `gcmp.vision.model`. If unset, a selection wizard is launched on first use; you can also manually run `GCMP: Select Vision Analysis Model` or configure it through the `GCMP: Set Auxiliary Preferences` panel.

```json
{
    "gcmp.vision.model": {
        "provider": "zhipu",
        "model": "glm-4.6v"
    }
}
```

- The selected model must support image input (`capabilities.imageInput: true`).
- Built-in provider models, Compatible Provider models with image input support, and GitHub Copilot native multimodal models are all supported (set `provider` to `copilot` and `model` to the Copilot model ID).
- If unset, the model selection wizard is launched automatically on first use, so you don't need to fill in JSON manually in advance.

</details>

## 🗝️ API Key Management Panel

GCMP provides a unified API Key management panel to maintain multiple configuration sets per provider/slot (site + key + note) and switch between them at any time.

### How to Use

Run `GCMP: Manage API Keys` from the command palette.

### Key Features

- **Multiple config sets**: each provider slot can hold several configurations (custom name + site + key + note) with add/edit/delete/activate/deactivate; the status bar refreshes immediately after panel operations and model list caches are invalidated per slot.
- **CLI authentication integrated**: Codex / Grok auth status and subscription quota are shown directly in the panel, with terminal sign-in and credential import/refresh; removing authentication now locates the credential file in the file manager for manual deletion.
- **Gist backup & restore**: config sets can be backed up to a GitHub Secret Gist and restored across devices (file `gcmp-configsets.json`, description starts with `GCMP ConfigSets`); slot and item metadata stay human-readable while each item's apiKey is encrypted individually (AES-256-GCM), with optional custom passphrase support.

<details>
<summary>View encryption and security documentation for Gist backup</summary>

### Storage Architecture

| Layer              | Description                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| **Remote Storage** | GitHub **Secret Gist** (private), file named `gcmp-configsets.json` (description starts with `GCMP ConfigSets`); metadata stays plaintext, only apiKey fields are encrypted individually |
| **Encryption**     | **AES-256-GCM** (authenticated encryption — confidentiality + integrity)                         |
| **Key Derivation** | **scrypt** (N=16384, r=8, p=1) with `GitHub User ID + fixed pepper + optional custom passphrase` |
| **Authentication** | VS Code built-in **GitHub OAuth** via `vscode.authentication` API                                |
| **Token Scope**    | First-time authorization requests `gist` scope; subsequent operations reuse the session silently |

### Encryption Flow

```
GitHub numeric ID + pepper + [custom passphrase] → scrypt(N=16384, r=8, p=1) → AES-256 key
                                                                                 ↓
Each API Key → Random Salt(32B) + Random IV(16B) → AES-256-GCM → Salt+IV+Tag+Ciphertext → JSON
```

- Each key is encrypted with an **independent random salt and initialization vector** — the same plaintext produces different ciphertext each time
- The encrypted payload includes `Salt`, `IV`, `Tag` (authentication tag), and `Ciphertext`, all hex-encoded
- **Decryption depends on the GitHub numeric user ID**: the same GitHub account derives the same encryption key across devices

### Custom Encryption Passphrase

> Since this extension is **open source**, the encryption method (pepper, scrypt parameters, etc.) is visible in the source code. If you want to treat synced Gist data as truly confidential across devices, you must set a custom encryption passphrase.

- Select "Set Passphrase" from the panel's **Gist Sync** menu; you'll be asked to enter it twice for confirmation
- The passphrase is combined with the GitHub user ID and pepper for key derivation — all three are required (minimum 8 characters)
- **After changing the passphrase, data encrypted with the old passphrase cannot be decrypted** (different derived key)
- The passphrase is stored locally via VS Code `SecretStorage` (OS-level encryption) and is never uploaded to any server
- Different devices sharing the same GitHub account need to use the **same passphrase** to decrypt each other's data

#### Passphrase Verification on Restore

If the local passphrase doesn't match the one used during upload, a prompt will appear on restore:

- **Passphrase set but decryption fails** → prompts that the passphrase may have changed; guides you to enter the previous one
- **No passphrase set but data is undecryptable** → prompts that the data may have been encrypted with a passphrase on another device; guides you to enter it
- After entering the passphrase, it is verified automatically: if decryption succeeds, the correct passphrase is stored for future use
- If only some keys can be decrypted, a mismatch count is shown

#### Cross-Device Guidance

When setting the passphrase, a notice is displayed explaining that all devices must use the same passphrase:

- **First-time setup**: reminds you to remember the passphrase and set it on all devices
- **Changing passphrase**: reminds you to update it on all devices

#### Data Compatibility

- When setting/changing the passphrase with existing Gist data, you can choose **"Set & Re-upload"** to immediately rewrite the remote data with the new passphrase
- Clearing the passphrase requires confirmation; existing encrypted data will become undecryptable afterwards

### Security Notes

- The Gist is visible in the user's Gist list; **with a custom passphrase configured**, its content can be treated as confidential backup data against offline attackers
- Without a custom passphrase, do not treat this scheme as strong confidentiality against a determined offline attacker
- The encryption key is never transmitted over the network
- Local API keys are stored via VS Code's built-in `SecretStorage` (OS-level encrypted storage)
- All network requests use HTTPS

</details>

---

## 🤝 Contributing

We welcome community contributions! Whether it's reporting bugs, suggesting features, or submitting code, you can help make this project better.

### Development Setup

```bash
# Clone the project
git clone https://github.com/VicBilibily/GCMP.git
cd GCMP
# Install dependencies
npm install
# Open in VS Code and press F5 to start extension debugging
```

## 💰 Sponsor

If you find this project helpful, consider supporting its continued development by [viewing the sponsor QR code](donate.jpg).

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
