import type { ModelChatResponseOptions, ModelConfig, ModelTokenPricing } from '../../types/sharedTypes';
import { ProtoMessage } from './wire';
import { DevinError } from './connect';

type Effort = NonNullable<ModelChatResponseOptions['reasoningEffort']>;
const EFFORTS: Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

interface Variant {
    uid: string;
    effort?: Effort;
    tokenPricing?: ModelTokenPricing;
}

interface CatalogRow extends Variant {
    id: string;
    name: string;
    window: number;
    images: boolean;
    recommended: boolean;
}

export interface DevinModel extends ModelConfig {
    devinVariants?: Variant[];
}

function parsePricing(row: ProtoMessage): ModelTokenPricing | undefined {
    const rates = new Map<string, number>();
    for (const price of row.messages(32)) {
        const rate = price.number(2);
        if (rate !== undefined && Number.isFinite(rate) && rate >= 0 && /^1M tokens$/i.test(price.string(3))) {
            rates.set(price.string(1).toLowerCase(), Number(rate.toPrecision(7)));
        }
    }
    const inputPrice = rates.get('input');
    const outputPrice = rates.get('output');
    if (inputPrice !== undefined && outputPrice !== undefined) {
        return {
            inputPrice,
            outputPrice,
            cacheReadPrice: rates.get('cached input'),
            cacheWritePrice: rates.get('cache write')
        };
    }
}

function parseRow(row: ProtoMessage): CatalogRow | undefined {
    const uid = row.string(22);
    const window = row.number(18) ?? 0;
    if (
        !/^[\w.-]+$/.test(uid) ||
        /^fusion-/i.test(uid) ||
        row.number(4) ||
        !Number.isSafeInteger(window) ||
        window < 4
    ) {
        return;
    }
    const label = row.string(1);
    // 只折叠能无歧义还原的推理档位。Fast / Priority 作为独立模型展示，避免暗中切到高价档。
    const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max)(-fast|-priority|-lightning)?$/i.exec(uid);
    const effort = EFFORTS.find(level => level === match?.[2].toLowerCase());
    const suffix = match?.[3]?.toLowerCase() ?? '';
    const id = match ? match[1] + suffix : uid;
    const familyName = (row.message(30)?.string(1) || label || match?.[1] || uid)
        .replace(/\s+(?:Fast|Priority|Lightning)$/i, '')
        .replace(/\s+(?:None|Minimal|Low|Medium|High|XHigh|Max)(?: Thinking)?$/i, '');
    const speed = suffix ? ' ' + suffix[1].toUpperCase() + suffix.slice(2) : '';
    const name = match ? familyName + speed : label || uid;
    return {
        uid,
        id,
        name,
        effort,
        window,
        images: row.number(5) === 1,
        recommended: row.number(31) === 1,
        tokenPricing: parsePricing(row)
    };
}

export function decodeCatalog(bytes: Uint8Array): DevinModel[] {
    const families = new Map<string, CatalogRow[]>();
    const seen = new Set<string>();
    let hasDisabledRows = false;
    for (const message of new ProtoMessage(bytes).messages(1)) {
        if (message.string(22) && message.number(4)) {
            hasDisabledRows = true;
        }
        const row = parseRow(message);
        if (!row || seen.has(row.uid)) {
            continue;
        }
        seen.add(row.uid);
        const rows = families.get(row.id) ?? [];
        rows.push(row);
        families.set(row.id, rows);
    }
    if (!families.size && !hasDisabledRows) {
        throw new DevinError('Invalid model catalog.');
    }
    const models: DevinModel[] = [];
    for (const [id, rows] of families) {
        const base = rows.find(row => !row.effort);
        // 例如 swe-1-7 的最高档就是无后缀的原生 UID，不能擅自拼接 "-max"。
        if (base && rows.length > 1 && id === 'swe-1-7' && !rows.some(row => row.effort === 'max')) {
            base.effort = 'max';
        }
        // 折叠后的 ID 不能覆盖另一个系列的实际 UID。
        const keepUid = base ? rows.length > 1 && !base.effort : seen.has(id);
        const groups = keepUid ? rows.map(row => [row]) : [rows];
        for (const group of groups) {
            const preferred =
                group.find(row => row.recommended) ?? group.find(row => row.effort === 'medium') ?? group[0];
            const window = Math.min(...group.map(row => row.window));
            const maxOutputTokens = Math.min(64_000, Math.floor(window / 4));
            const efforts = EFFORTS.filter(level => group.some(row => row.effort === level));
            models.push({
                id: keepUid ? preferred.uid : id,
                name: keepUid ? preferred.uid : preferred.name,
                tooltip: `Devin · ${preferred.uid}`,
                sdkMode: 'devin',
                maxInputTokens: window - maxOutputTokens,
                maxOutputTokens,
                contextSize: [window, ...[512_000, 256_000, 128_000].filter(size => size < window)],
                capabilities: { toolCalling: true, imageInput: group.every(row => row.images) },
                tokenPricing: preferred.tokenPricing,
                reasoningEffort: efforts.length > 1 ? efforts : undefined,
                reasoningDefault: preferred.effort,
                devinVariants: group.map(({ uid, effort, tokenPricing }) => ({
                    uid,
                    effort,
                    tokenPricing: billingPricing(tokenPricing)
                }))
            });
        }
    }
    return models;
}

// 目录给出整笔写入单价。GCMP 已对写入 token 收取输入单价，计费时只叠加差额。
function billingPricing(pricing?: ModelTokenPricing): ModelTokenPricing | undefined {
    if (pricing?.cacheWritePrice === undefined) {
        return pricing;
    }
    return { ...pricing, cacheWritePrice: Math.max(0, pricing.cacheWritePrice - pricing.inputPrice) };
}

export function resolveVariant(model: DevinModel, configuration?: ModelChatResponseOptions): Variant {
    const effort = configuration?.reasoningEffort ?? model.reasoningDefault;
    if (model.devinVariants) {
        const variant = model.devinVariants.find(row => row.effort === effort);
        if (!variant) {
            throw new DevinError('The selected reasoning effort is unavailable. Refresh the model list.');
        }
        return variant;
    }
    if (effort && !model.reasoningEffort?.includes(effort)) {
        throw new DevinError('Unsupported reasoning effort.');
    }
    // 目录暂时不可用时，只对内置的 SWE 预设按档位拼接 UID。
    const uid = model.model ?? (effort ? `${model.id}-${effort}` : model.id);
    return { uid, effort, tokenPricing: model.tokenPricing };
}
