import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type Anthropic from '@anthropic-ai/sdk';
import type { ModelChatResponseOptions, ModelConfig } from '../../types/sharedTypes';
import { configProviders } from '../../providers/config';
import { applyAnthropicThinkingConfiguration } from './anthropicThinkingConfig';

type ThinkingParams = Parameters<typeof applyAnthropicThinkingConfiguration>[0];

const adaptiveModel: Pick<ModelConfig, 'thinking'> = {
    thinking: ['enabled', 'adaptive']
};

const autoModel: Pick<ModelConfig, 'thinking'> = {
    thinking: ['auto']
};

const enabledOnlyModel: Pick<ModelConfig, 'thinking'> = {
    thinking: ['enabled']
};

const disableCapableModel: Pick<ModelConfig, 'thinking'> = {
    thinking: ['enabled', 'disabled']
};

const forcedReasoningModel: Pick<ModelConfig, 'reasoningEffort'> = {
    reasoningEffort: ['high', 'max', 'low']
};

const builtInAnthropicModels: ModelConfig[] = Object.values(configProviders).flatMap(provider =>
    provider.models.filter(model => model.sdkMode === 'anthropic')
);

function getExtraBodyThinking(
    model: Pick<ModelConfig, 'extraBody'>
): { type?: string; budget_tokens?: number } | undefined {
    return (model.extraBody as { thinking?: { type?: string; budget_tokens?: number } } | undefined)?.thinking;
}

const thinkingOptionModels = builtInAnthropicModels.filter(model => model.thinking?.length);
const reasoningOptionModels = builtInAnthropicModels.filter(model => model.reasoningEffort?.length);
const preconfiguredThinkingModels = builtInAnthropicModels.filter(model => Boolean(getExtraBodyThinking(model)?.type));
const passThroughAnthropicModels = builtInAnthropicModels.filter(
    model => !model.thinking && !model.reasoningEffort && !getExtraBodyThinking(model)?.type
);
const builtInThinkingOptions = Array.from(new Set(thinkingOptionModels.flatMap(model => model.thinking ?? []))).sort();

function applyConfig(
    params: ThinkingParams,
    settings: Pick<ModelChatResponseOptions, 'thinking' | 'reasoningEffort'> | undefined,
    modelConfig: Pick<ModelConfig, 'thinking' | 'reasoningEffort' | 'thinkingFormat'>,
    options?: { disableThinking?: boolean }
): ThinkingParams {
    const nextParams: ThinkingParams = {
        thinking:
            params.thinking ?
                ({
                    ...(params.thinking as unknown as Record<string, unknown>)
                } as unknown as ThinkingParams['thinking'])
            :   undefined,
        output_config:
            params.output_config ?
                ({
                    ...(params.output_config as unknown as Record<string, unknown>)
                } as unknown as ThinkingParams['output_config'])
            :   undefined
    };

    applyAnthropicThinkingConfiguration(nextParams, settings, modelConfig, options);
    return nextParams;
}

function getInitialParamsFromModel(model: Pick<ModelConfig, 'extraBody'>): ThinkingParams {
    const extraBody = model.extraBody as
        | { thinking?: ThinkingParams['thinking']; output_config?: ThinkingParams['output_config'] }
        | undefined;
    return {
        thinking: extraBody?.thinking,
        output_config: extraBody?.output_config
    };
}

function toExpectedAnthropicEffort(
    reasoningEffort: NonNullable<ModelChatResponseOptions['reasoningEffort']>,
    model: Pick<ModelConfig, 'thinkingFormat'>
): NonNullable<ThinkingParams['output_config']>['effort'] {
    switch (reasoningEffort) {
        case 'none':
        case 'minimal':
            return undefined;
        case 'xhigh':
            return model.thinkingFormat === 'effort-only' ? 'xhigh' : 'max';
        default:
            return reasoningEffort;
    }
}

function getExpectedThinkingTypeForReasoning(
    model: Pick<ModelConfig, 'thinking' | 'extraBody' | 'thinkingFormat'>
): string | undefined {
    const extraBodyThinking = getExtraBodyThinking(model)?.type;
    if (model.thinkingFormat === 'effort-only') {
        return extraBodyThinking;
    }
    if (extraBodyThinking === 'enabled' || extraBodyThinking === 'adaptive') {
        return extraBodyThinking;
    }
    return model.thinking?.includes('adaptive') ? 'adaptive' : 'enabled';
}

function assertNoAnthropicBudgetTokensOutsideEnabled(params: ThinkingParams, label: string): void {
    const thinking = params.thinking as { type?: string; budget_tokens?: number } | undefined;
    if (thinking?.type !== 'enabled') {
        assert.equal(
            Object.prototype.hasOwnProperty.call(thinking ?? {}, 'budget_tokens'),
            false,
            `${label}: non-enabled thinking should not retain budget_tokens`
        );
    }
}

describe('applyAnthropicThinkingConfiguration', () => {
    it('显式 adaptive 会保留 format/display，补齐默认 effort，并移除 budget_tokens', () => {
        const format = {
            type: 'json_schema',
            schema: {
                answer: { type: 'string' }
            }
        };
        const params = applyConfig(
            {
                thinking: {
                    type: 'enabled',
                    display: 'omitted',
                    budget_tokens: 2048
                } as ThinkingParams['thinking'],
                output_config: {
                    format
                } as ThinkingParams['output_config']
            },
            { thinking: 'adaptive' },
            adaptiveModel
        );

        assert.deepEqual(params.thinking, {
            type: 'adaptive',
            display: 'omitted'
        });
        assert.deepEqual(params.output_config, {
            format,
            effort: 'medium'
        });
    });

    it('reasoningEffort=none 会关闭 thinking，但保留 output_config.format', () => {
        const format = {
            type: 'json_schema',
            schema: {
                answer: { type: 'string' }
            }
        };
        const params = applyConfig(
            {
                thinking: {
                    type: 'adaptive',
                    display: 'summarized'
                } as ThinkingParams['thinking'],
                output_config: {
                    effort: 'high',
                    format
                } as ThinkingParams['output_config']
            },
            { reasoningEffort: 'none' },
            adaptiveModel
        );

        assert.deepEqual(params.thinking, { type: 'disabled' });
        assert.deepEqual(params.output_config, { format });
    });

    it('effort-only 模式忽略 thinking 选项，不自动开启思考', () => {
        const params = applyConfig(
            {},
            { thinking: 'disabled', reasoningEffort: 'high' },
            {
                thinking: ['enabled', 'disabled'],
                reasoningEffort: ['high', 'none'],
                thinkingFormat: 'effort-only'
            }
        );

        assert.equal(params.thinking, undefined);
        assert.deepEqual(params.output_config, { effort: 'high' });
    });

    it('effort-only 模式 reasoningEffort=none/minimal 时仍关闭 thinking', () => {
        for (const reasoningEffort of ['none', 'minimal'] as const) {
            const params = applyConfig(
                {},
                { reasoningEffort },
                {
                    thinking: ['enabled', 'disabled'],
                    reasoningEffort: ['high', 'none', 'minimal'],
                    thinkingFormat: 'effort-only'
                }
            );

            assert.deepEqual(params.thinking, { type: 'disabled' });
            assert.equal(params.output_config, undefined);
        }
    });

    it('非 effort-only 模式 thinking 设置优先于 reasoningEffort', () => {
        const params = applyConfig(
            {},
            { thinking: 'disabled', reasoningEffort: 'high' },
            {
                thinking: ['enabled', 'disabled'],
                reasoningEffort: ['high', 'none']
            }
        );

        assert.deepEqual(params.thinking, { type: 'disabled' });
        assert.equal(params.output_config, undefined);
    });

    it('reasoningEffort 会尊重 extraBody 里已有的 enabled+budget_tokens，同时合并 effort', () => {
        const format = {
            type: 'json_schema',
            schema: {
                answer: { type: 'string' }
            }
        };
        const params = applyConfig(
            {
                thinking: {
                    type: 'enabled',
                    display: 'summarized',
                    budget_tokens: 4096
                } as ThinkingParams['thinking'],
                output_config: {
                    format
                } as ThinkingParams['output_config']
            },
            { reasoningEffort: 'high' },
            adaptiveModel
        );

        assert.deepEqual(params.thinking, {
            type: 'enabled',
            display: 'summarized',
            budget_tokens: 4096
        });
        assert.deepEqual(params.output_config, {
            format,
            effort: 'high'
        });
    });

    it('子请求禁用思考时只移除 effort，不清空其他 output_config 字段', () => {
        const format = {
            type: 'json_schema',
            schema: {
                answer: { type: 'string' }
            }
        };
        const params = applyConfig(
            {
                output_config: {
                    effort: 'max',
                    format
                } as ThinkingParams['output_config']
            },
            undefined,
            disableCapableModel,
            { disableThinking: true }
        );

        assert.deepEqual(params.thinking, { type: 'disabled' });
        assert.deepEqual(params.output_config, { format });
    });

    it('thinking 声明不含 disabled 的模型在子请求中省略 thinking 而非发送 disabled', () => {
        for (const model of [enabledOnlyModel, adaptiveModel, autoModel]) {
            const params = applyConfig(
                {
                    thinking: { type: 'enabled' } as ThinkingParams['thinking'],
                    output_config: { effort: 'high' } as ThinkingParams['output_config']
                },
                undefined,
                model,
                { disableThinking: true }
            );

            assert.equal(params.thinking, undefined, JSON.stringify(model.thinking));
            assert.equal(params.output_config, undefined, JSON.stringify(model.thinking));
        }
    });

    it('reasoningEffort 不含 none/minimal 的模型在子请求中省略 thinking 而非发送 disabled', () => {
        const params = applyConfig(
            {
                thinking: { type: 'enabled' } as ThinkingParams['thinking'],
                output_config: { effort: 'max' } as ThinkingParams['output_config']
            },
            undefined,
            forcedReasoningModel,
            { disableThinking: true }
        );

        assert.equal(params.thinking, undefined);
        assert.equal(params.output_config, undefined);
    });

    it('thinking=auto 会原样透传，不做本地 adaptive/enabled 映射', () => {
        const params = applyConfig(
            {
                thinking: {
                    type: 'enabled',
                    display: 'summarized',
                    budget_tokens: 2048
                } as ThinkingParams['thinking']
            },
            { thinking: 'auto' },
            autoModel
        );

        assert.deepEqual(params.thinking, {
            type: 'auto',
            display: 'summarized'
        });
        assert.equal(params.output_config, undefined);
    });

    it('显式 enabled 不再注入默认 budget_tokens，仅透传显式配置', () => {
        const params = applyConfig({}, { thinking: 'enabled' }, enabledOnlyModel);

        assert.deepEqual(params.thinking, { type: 'enabled' });
        assert.equal(params.output_config, undefined);
    });

    it('普通模式的 reasoningEffort=xhigh 仍映射为 max', () => {
        const params = applyConfig({}, { reasoningEffort: 'xhigh' }, adaptiveModel);

        assert.deepEqual(params.thinking, { type: 'adaptive' });
        assert.deepEqual(params.output_config, { effort: 'max' });
    });

    it('effort-only 原样透传 xhigh，未配置 thinking 时不注入开关', () => {
        const params = applyConfig(
            {},
            { reasoningEffort: 'xhigh' },
            { reasoningEffort: ['low', 'xhigh', 'max'], thinkingFormat: 'effort-only' }
        );

        assert.deepEqual(params.output_config, { effort: 'xhigh' });
        assert.equal(params.thinking, undefined);
    });

    it('effort-only 原样透传 xhigh，保留显式 thinking 和结构化输出配置', () => {
        const thinking = { type: 'enabled', budget_tokens: 4096, display: 'summarized' } as const;
        const format: Anthropic.Messages.JSONOutputFormat = { type: 'json_schema', schema: { type: 'object' } };
        const params = applyConfig(
            { thinking, output_config: { format } },
            { reasoningEffort: 'xhigh' },
            { ...adaptiveModel, thinkingFormat: 'effort-only' }
        );

        assert.deepEqual(params.thinking, thinking);
        assert.deepEqual(params.output_config, { effort: 'xhigh', format });
    });

    it('普通模式辅助请求清理已有 xhigh 并保留结构化输出配置', () => {
        const format: Anthropic.Messages.JSONOutputFormat = { type: 'json_schema', schema: { type: 'object' } };
        for (const allowDisable of [false, true]) {
            const params = applyConfig(
                { output_config: { effort: 'xhigh', format } },
                undefined,
                { reasoningEffort: allowDisable ? ['none', 'xhigh'] : ['low', 'xhigh', 'max'] },
                { disableThinking: true }
            );

            assert.deepEqual(params.thinking, allowDisable ? { type: 'disabled' } : undefined);
            assert.deepEqual(params.output_config, { format });
        }
    });

    it('辅助请求清理空 effort，但不会因此添加 thinking.disabled', () => {
        const format: Anthropic.Messages.JSONOutputFormat = { type: 'json_schema', schema: { type: 'object' } };
        const params = applyConfig({ output_config: { effort: null, format } }, undefined, disableCapableModel, {
            disableThinking: true
        });

        assert.equal(params.thinking, undefined);
        assert.deepEqual(params.output_config, { format });
    });

    it('显式 disabled 会清理 effort，但保留 output_config 的其他字段', () => {
        const format = {
            type: 'json_schema',
            schema: {
                answer: { type: 'string' }
            }
        };
        const params = applyConfig(
            {
                thinking: {
                    type: 'enabled',
                    display: 'summarized',
                    budget_tokens: 2048
                } as ThinkingParams['thinking'],
                output_config: {
                    effort: 'high',
                    format
                } as ThinkingParams['output_config']
            },
            { thinking: 'disabled' },
            adaptiveModel
        );

        assert.deepEqual(params.thinking, { type: 'disabled' });
        assert.deepEqual(params.output_config, { format });
    });

    it('当前内置 Anthropic 模型 thinking 选项仅为 disabled/enabled', () => {
        assert.deepEqual(
            builtInThinkingOptions,
            ['disabled', 'enabled'],
            '如果未来新增 auto/adaptive 内置模型，需要同时补 strict Anthropic enabled/budget_tokens 兼容测试'
        );
    });

    it('当前所有内置 Anthropic 模型都落在受测兼容分支中', () => {
        assert.ok(builtInAnthropicModels.length > 0, 'expected built-in anthropic models to exist');

        const coveredModelIds = new Set<string>(
            [
                ...thinkingOptionModels,
                ...reasoningOptionModels,
                ...preconfiguredThinkingModels,
                ...passThroughAnthropicModels
            ].map(model => model.id)
        );

        const uncovered = builtInAnthropicModels.filter(model => !coveredModelIds.has(model.id));

        assert.deepEqual(
            uncovered.map(model => model.id),
            [],
            `uncovered anthropic models: ${uncovered.map(model => model.id).join(', ')}`
        );
    });

    it('无 thinking / reasoning 配置的内置 Anthropic 模型保持透传，不被 helper 误改', () => {
        assert.ok(passThroughAnthropicModels.length > 0, 'expected pass-through anthropic models');

        for (const model of passThroughAnthropicModels) {
            assert.deepEqual(
                applyConfig({}, undefined, model),
                { thinking: undefined, output_config: undefined },
                `${model.id}: no settings should remain untouched`
            );
            assert.deepEqual(
                applyConfig({}, undefined, model, { disableThinking: true }),
                { thinking: undefined, output_config: undefined },
                `${model.id}: sub-request disable should still remain untouched`
            );
        }
    });

    it('所有内置 Anthropic 模型声明的 thinking 选项都能生成兼容请求', () => {
        for (const model of thinkingOptionModels) {
            for (const thinkingOption of model.thinking ?? []) {
                const label = `${model.id} thinking=${thinkingOption}`;
                const params = applyConfig(getInitialParamsFromModel(model), { thinking: thinkingOption }, model);

                assert.ok(
                    thinkingOption === 'enabled' || thinkingOption === 'disabled',
                    `${label}: built-in anthropic thinking options should currently stay within enabled/disabled`
                );

                if (thinkingOption === 'disabled') {
                    assert.equal((params.thinking as { type?: string } | undefined)?.type, 'disabled', label);
                    assert.equal((params.output_config as { effort?: string } | undefined)?.effort, undefined, label);
                } else {
                    assert.equal((params.thinking as { type?: string } | undefined)?.type, 'enabled', label);

                    const initialThinkingType = (
                        getInitialParamsFromModel(model).thinking as { type?: string } | undefined
                    )?.type;
                    if (initialThinkingType !== 'enabled') {
                        assert.equal(
                            (params.thinking as { budget_tokens?: number } | undefined)?.budget_tokens,
                            undefined,
                            `${label}: helper-enabled thinking should not inject default budget_tokens`
                        );
                    }
                }

                assertNoAnthropicBudgetTokensOutsideEnabled(params, label);
            }
        }
    });

    it('所有内置 Anthropic 模型声明的 reasoningEffort 选项都能生成兼容请求', () => {
        for (const model of reasoningOptionModels) {
            for (const reasoningEffort of model.reasoningEffort ?? []) {
                const label = `${model.id} reasoningEffort=${reasoningEffort}`;
                const params = applyConfig(getInitialParamsFromModel(model), { reasoningEffort }, model);
                const expectedEffort = toExpectedAnthropicEffort(reasoningEffort, model);

                if (!expectedEffort) {
                    assert.equal((params.thinking as { type?: string } | undefined)?.type, 'disabled', label);
                    assert.equal((params.output_config as { effort?: string } | undefined)?.effort, undefined, label);
                } else {
                    assert.equal(
                        (params.thinking as { type?: string } | undefined)?.type,
                        getExpectedThinkingTypeForReasoning(model),
                        label
                    );
                    assert.equal(
                        (params.output_config as { effort?: string } | undefined)?.effort,
                        expectedEffort,
                        label
                    );
                }

                assertNoAnthropicBudgetTokensOutsideEnabled(params, label);
            }
        }
    });

    it('所有带 extraBody.thinking 的内置 Anthropic 模型在无配置时保持原样，并可在子请求中安全关闭', () => {
        assert.ok(preconfiguredThinkingModels.length > 0, 'expected built-in anthropic models with extraBody.thinking');

        for (const model of preconfiguredThinkingModels) {
            const initialParams = getInitialParamsFromModel(model);
            const noopParams = applyConfig(initialParams, undefined, model);
            assert.deepEqual(
                noopParams,
                initialParams,
                `${model.id}: helper should preserve extraBody thinking when no settings are provided`
            );

            const disabledParams = applyConfig(initialParams, undefined, model, { disableThinking: true });
            assert.equal(
                (disabledParams.thinking as { type?: string } | undefined)?.type,
                'disabled',
                `${model.id}: sub-request should disable thinking`
            );
            assert.equal(
                (disabledParams.output_config as { effort?: string } | undefined)?.effort,
                undefined,
                `${model.id}: sub-request should clear effort`
            );
        }
    });

    it('所有内置 Anthropic 模型在启用思考后，子请求都能安全关闭思考', () => {
        for (const model of builtInAnthropicModels) {
            const reasoningOption = model.reasoningEffort?.find(option => option !== 'none' && option !== 'minimal');
            const thinkingOption = model.thinking?.find(option => option !== 'disabled');
            const settings =
                reasoningOption ?
                    ({ reasoningEffort: reasoningOption } satisfies Pick<ModelChatResponseOptions, 'reasoningEffort'>)
                : thinkingOption ? ({ thinking: thinkingOption } satisfies Pick<ModelChatResponseOptions, 'thinking'>)
                : undefined;

            const initialParams = applyConfig(getInitialParamsFromModel(model), settings, model);
            const disabledParams = applyConfig(initialParams, undefined, model, { disableThinking: true });

            if (initialParams.thinking || initialParams.output_config?.effort !== undefined) {
                // 模型不支持关闭思考时（thinking 声明不含 disabled，或 reasoningEffort 不含 none/minimal）省略 thinking
                const omitsThinking =
                    (model.thinking !== undefined &&
                        model.thinking.length > 0 &&
                        !model.thinking.includes('disabled')) ||
                    (model.reasoningEffort !== undefined &&
                        model.reasoningEffort.length > 0 &&
                        !model.reasoningEffort.includes('none') &&
                        !model.reasoningEffort.includes('minimal'));
                if (omitsThinking) {
                    assert.equal(
                        disabledParams.thinking,
                        undefined,
                        `${model.id}: sub-request should omit thinking when disabled is unsupported`
                    );
                } else {
                    assert.equal(
                        (disabledParams.thinking as { type?: string } | undefined)?.type,
                        'disabled',
                        `${model.id}: sub-request should disable thinking`
                    );
                }
                assert.equal(
                    (disabledParams.output_config as { effort?: string } | undefined)?.effort,
                    undefined,
                    `${model.id}: sub-request should remove reasoning effort`
                );
                assertNoAnthropicBudgetTokensOutsideEnabled(disabledParams, `${model.id} sub-request disable`);
            }
        }
    });
});
