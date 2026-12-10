---
applyTo: "src/providers/config/volcengine.json"
description: "火山方舟（Volcengine）模型清单维护规则：下线核对、预置策略与校验要点"
---

# 火山方舟模型清单维护规则

通道路由、字段写法与定价以配置内既有条目为准，保持同系列一致；本文件只记录无法从配置推导的维护决策。

## 数据源与下线核对

以官网文档为准（页面地址后追加 `.md` 可取 Markdown 原文）：[模型列表](https://ark.volcengine.com/docs/model-list.md)、[模型价格](https://www.volcengine.com/docs/82379/1544106)、[模型下线公告](https://ark.volcengine.com/docs/coding-plan-personal-model-deprecation) 及 Coding Plan / Agent Plan 套餐概览。

- 必须同时核对下线公告，不能只按"可用模型"表补全；`即将下线`、已下线的模型一律不收录。
- 不收录 Embedding、图像/视频/语音生成、Harness 等非编码对话模型。

## 预置策略

- 豆包系列只预置 `doubao-seed-evolving`，数字版本不预置。
- 按量计费只预置 `doubao-seed-evolving` 与 DeepSeek 系列，GLM/Kimi 等第三方模型仅保留在套餐通道。
- Auto 模型（`ark-code-latest`）不预置。
- 模型收录以各通道官方支持清单为准：新模型通常先在 Agent Plan 上架、后进入 Coding Plan，两通道不必严格一致；Coding Plan 未收录的模型先仅预置 Agent Plan 通道，待其进入 Coding Plan 后再补齐。

## 字段与校验

- `maxInputTokens + maxOutputTokens` 必须等于对应上下文窗口档位；`maxOutputTokens` 统一取 64000，官网标称更高也按此保守值。
- 思考参数写法与同系列既有条目保持一致；不支持关闭思考的模型不得提供 `thinking: ["enabled", "disabled"]` 开关。

修改后运行 `npx prettier --check src/providers/config/volcengine.json`、`npm run typecheck`、`npm test`；核对模型 id 唯一、通道路由一致、`reasoningDefault` 包含于 `reasoningEffort`。
