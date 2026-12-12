/** 统一处理 Anthropic 的 thinking / output_config，兼容 auto 透传与 effort 保留；budget_tokens 仅透传显式配置，不做默认注入。 */

import Anthropic from '@anthropic-ai/sdk';
import type { ModelChatResponseOptions, ModelConfig } from '../../types/sharedTypes';
import { canDisableThinking } from '../thinkingSupport';

type AnthropicThinking = Anthropic.MessageCreateParamsStreaming['thinking'];
type AnthropicOutputEffort = Exclude<NonNullable<Anthropic.Messages.OutputConfig['effort']>, null>;
type CompatibleOutputEffort = Exclude<NonNullable<ModelChatResponseOptions['reasoningEffort']>, 'none' | 'minimal'>;
// 兼容端点可通过 effort-only 使用 SDK 尚未声明的推理档位。
type AnthropicOutputConfig =
    | (Omit<Anthropic.Messages.OutputConfig, 'effort'> & { effort?: CompatibleOutputEffort | null })
    | undefined;
type AnthropicThinkingType = NonNullable<AnthropicThinking>['type'];
type CompatibleThinkingType = AnthropicThinkingType | Extract<RequestedThinkingType, 'auto'>;
type RequestedThinkingType = NonNullable<ModelChatResponseOptions['thinking']>;
type RequestedReasoningEffort = NonNullable<ModelChatResponseOptions['reasoningEffort']>;
type ExistingThinking = {
    type?: string;
    display?: 'summarized' | 'omitted' | null;
    budget_tokens?: number | null;
} & Record<string, unknown>;
type ExistingOutputConfig = (NonNullable<AnthropicOutputConfig> & Record<string, unknown>) | undefined;

interface ApplyAnthropicThinkingConfigurationOptions {
    disableThinking?: boolean;
}

const anthropicEffortMap = {
    none: undefined,
    minimal: undefined,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'max',
    max: 'max'
} satisfies Record<RequestedReasoningEffort, AnthropicOutputEffort | undefined>;

export function applyAnthropicThinkingConfiguration(
    params: Pick<Anthropic.MessageCreateParamsStreaming, 'thinking'> & { output_config?: AnthropicOutputConfig },
    settings: (Pick<ModelChatResponseOptions, 'thinking'> & { readonly reasoningEffort?: unknown }) | undefined,
    modelConfig: Pick<ModelConfig, 'thinking' | 'reasoningEffort' | 'thinkingFormat'>,
    options?: ApplyAnthropicThinkingConfigurationOptions
): void {
    const effortOnly = modelConfig.thinkingFormat === 'effort-only';
    const requestedEffort = settings?.reasoningEffort;
    if (settings?.thinking && !effortOnly) {
        const requestedType = settings.thinking;
        params.thinking = buildThinkingConfig(requestedType, params.thinking);

        if (requestedType === 'adaptive') {
            params.output_config = mergeOutputConfigEffort(
                params.output_config,
                getOutputConfigEffort(params.output_config) ?? 'medium'
            );
        } else if (requestedType === 'disabled') {
            params.output_config = removeOutputConfigEffort(params.output_config);
        }
    } else if (isRequestedReasoningEffort(requestedEffort)) {
        if (requestedEffort === 'none' || requestedEffort === 'minimal') {
            params.thinking = { type: 'disabled' };
            params.output_config = removeOutputConfigEffort(params.output_config);
        } else {
            if (!effortOnly) {
                const currentType = normalizeThinkingType(params.thinking);
                const requestedType: CompatibleThinkingType =
                    currentType === 'enabled' || currentType === 'adaptive' || currentType === 'auto' ? currentType
                    : modelConfig.thinking?.includes('adaptive') === true ? 'adaptive'
                    : 'enabled';
                params.thinking = buildThinkingConfig(requestedType, params.thinking);
            }
            const effort = effortOnly ? requestedEffort : anthropicEffortMap[requestedEffort];
            params.output_config = mergeOutputConfigEffort(params.output_config, effort);
        }
    }

    if (options?.disableThinking && (params.thinking || params.output_config?.effort !== undefined)) {
        if (params.thinking || params.output_config?.effort != null) {
            // 模型不支持关闭思考时，省略 thinking 而不是发送 disabled。
            params.thinking = canDisableThinking(modelConfig) ? { type: 'disabled' } : undefined;
        }
        params.output_config = removeOutputConfigEffort(params.output_config);
    }
}

function normalizeThinkingType(thinking: AnthropicThinking): CompatibleThinkingType | undefined {
    const type = (thinking as ExistingThinking | undefined)?.type;
    if (type === 'enabled' || type === 'adaptive' || type === 'disabled' || type === 'auto') {
        return type;
    }
    return undefined;
}

function buildThinkingConfig(
    targetType: CompatibleThinkingType,
    currentThinking: AnthropicThinking
): AnthropicThinking {
    if (targetType === 'disabled') {
        return { type: 'disabled' };
    }

    const nextThinking: ExistingThinking = currentThinking ? { ...(currentThinking as ExistingThinking) } : {};
    nextThinking.type = targetType;

    if (targetType !== 'enabled') {
        delete nextThinking.budget_tokens;
    }

    return nextThinking as AnthropicThinking;
}

function mergeOutputConfigEffort(
    outputConfig: AnthropicOutputConfig,
    effort: CompatibleOutputEffort
): AnthropicOutputConfig {
    return {
        ...outputConfig,
        effort
    };
}

function removeOutputConfigEffort(outputConfig: AnthropicOutputConfig): AnthropicOutputConfig {
    if (!outputConfig) {
        return undefined;
    }

    const nextOutputConfig: Record<string, unknown> = { ...(outputConfig as ExistingOutputConfig) };
    delete nextOutputConfig.effort;

    return Object.entries(nextOutputConfig).some(([, value]) => value !== undefined) ?
            (nextOutputConfig as AnthropicOutputConfig)
        :   undefined;
}

function getOutputConfigEffort(outputConfig: AnthropicOutputConfig): AnthropicOutputEffort | undefined {
    const effort = outputConfig?.effort;
    switch (effort) {
        case 'low':
        case 'medium':
        case 'high':
        case 'max':
            return effort;
        default:
            return undefined;
    }
}

function isRequestedReasoningEffort(value: unknown): value is RequestedReasoningEffort {
    return typeof value === 'string' && Object.hasOwn(anthropicEffortMap, value);
}
