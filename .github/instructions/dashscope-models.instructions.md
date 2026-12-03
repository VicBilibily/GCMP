---
applyTo: "src/providers/config/dashscope.json"
description: "阿里云百炼（DashScope）模型清单维护规则：Coding Plan 停售、套餐清单核对与定价口径"
---

# 阿里云百炼模型清单维护规则

通道路由、字段写法与定价结构以配置内既有条目为准，保持同系列一致；本文件只记录无法从配置推导的维护决策。

## 数据源

官方文档（help.aliyun.com/zh/model-studio/）：[模型目录](https://help.aliyun.com/zh/model-studio/text-generation-model)、[模型调用价格](https://help.aliyun.com/zh/model-studio/model-pricing)、[Token Plan 个人版](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview)、[Token Plan 团队版](https://help.aliyun.com/zh/model-studio/token-plan-team-overview)；单个模型的上下文、最大输入/输出与原价以 `https://help.aliyun.com/zh/model-studio/<model-id>` 模型信息页为准。

## Coding Plan 已停售

`dashscope-coding` 通道已停售：仅维护既有 4 条存量条目（qwen3.7-plus、qwen3.6-plus、kimi-k2.5、glm-5），**不得随官方文档清单新增模型**；存量订阅用户仍可调用。

## 套餐通道核对

- 个人版与团队版以对应文档"支持的模型"清单为权威名单；清单中已消失的调用名应从配置移除（如 `deepseek-v3.2`）。
- 官方套餐文档可能滞后：MiniMax 2.x 系列（M2.1/M2.5/M2.7）均已下线，即使仍出现在官方清单或价格页中也不得收录（MiniMax-M3 起为现役系列）。
- 两通道清单可能不同（如个人版无 qwen3.6-plus、Kimi、MiniMax），不得互相套用。
- 目录"旧版模型"章节的模型（qwen3.8-max、qwen3.7/3.6/3.5 系列等）仍在线，保留；已下线的预览名（如 `qwen4-max-preview`，自动路由正式版）不收录。

## 定价口径

- 按量与套餐条目均以价格页 RMB 刊例为准；厂商官方 USD 价可与百炼 RMB 并存（如 kimi-k3）。
- 缓存命中价仅在官方公布数值时写入（kimi-k3.1-pro 1.3、MiniMax-M2.5 0.42）；仅标注"上下文缓存享有折扣"未公布价格的，沿用既有条目的缓存价。
- 限时活动价一律不入配置：夜间折扣（22:00–8:00 部分模型 4/5 折）、上新限时折扣、首购/抢购优惠。
- 按输入长度阶梯计价的模型（MiniMax-M3、qwen3.7-flash 等）用 `contextSizeMin` 阶梯表达；DeepSeek 系列峰谷用 `cron`（高峰 8:00–22:00）表达。

## 收录范围

不收录图像/视频/语音/OCR、`decision-model` 等非编码对话模型；已有独立 provider 覆盖的第三方模型（小米 MiMo、阶跃 StepFun 等）不在按量通道重复扩充。

修改后运行 `npx prettier --check src/providers/config/dashscope.json`、`npm run typecheck`；核对模型 id 唯一、通道路由一致、`maxInputTokens + maxOutputTokens` 等于 `contextSize[0]`。
