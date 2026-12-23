/*---------------------------------------------------------------------------------------------
 *  Volcengine 火山方舟 个人版 Agent Plan 套餐用量与账户余额查询
 *  接口：POST https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01
 *        POST https://ark.cn-beijing.volcengineapi.com/?Action=GetPersonalPlan&Version=2024-01-01
 *        POST https://billing.volcengineapi.com/?Action=QueryBalanceAcct&Version=2022-01-01
 *  鉴权：Access Key ID + Secret Access Key 的 HMAC-SHA256 V4 签名（见 ./volcengineSigner），
 *        与推理用的 API Key 是两套凭据。
 *  解析与纯格式化见 ../parsers/volcengineUsage、../parsers/volcengineDisplay。
 *---------------------------------------------------------------------------------------------*/

import { VersionManager } from '../../utils/runtime/versionManager';
import { StatusLogger } from '../../utils/runtime/statusLogger';
import { t } from '../../utils/runtime/l10n';
import { ConfigManager } from '../../utils/config/configManager';
import {
    VolcengineQuotaCredentialManager,
    type VolcengineQuotaCredential
} from '../../utils/config/volcengineQuotaCredential';
import { buildVolcengineSignedRequest } from './volcengineSigner';
import {
    parseVolcengineAccountBalance,
    parseVolcengineAfpUsage,
    parseVolcenginePersonalPlan,
    type VolcengineAccountBalance,
    type VolcengineAfpUsage,
    type VolcenginePersonalPlan
} from '../parsers/volcengineUsage';
import {
    buildVolcengineBalanceTable,
    buildVolcengineDetails,
    buildVolcengineLimitsTable,
    buildVolcengineSummary,
    VOLCENGINE_WINDOW_ORDER,
    type VolcengineUsageSnapshot
} from '../parsers/volcengineDisplay';
import { formatQuotaDate } from '../format';
import type { QuotaQueryResult, QuotaTable } from '../types';

export type { VolcengineUsageSnapshot } from '../parsers/volcengineDisplay';

const ARK_HOST = 'ark.cn-beijing.volcengineapi.com';
const ARK_SERVICE = 'ark';
const ARK_VERSION = '2024-01-01';
const BILLING_HOST = 'billing.volcengineapi.com';
const BILLING_SERVICE = 'billing';
const BILLING_VERSION = '2022-01-01';
const REGION = 'cn-beijing';

export class VolcengineApiError extends Error {
    readonly code: string | undefined;
    readonly httpStatus: number;

    constructor(message: string, code: string | undefined, httpStatus: number) {
        super(message);
        this.name = 'VolcengineApiError';
        this.code = code;
        this.httpStatus = httpStatus;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface VolcengineApiCallOptions {
    host: string;
    service: string;
    version: string;
    action: string;
    body: Record<string, unknown>;
}

async function callVolcengineApi(
    credential: VolcengineQuotaCredential,
    options: VolcengineApiCallOptions
): Promise<unknown> {
    const signed = buildVolcengineSignedRequest({
        accessKeyId: credential.accessKeyId,
        secretAccessKey: credential.secretAccessKey,
        host: options.host,
        service: options.service,
        action: options.action,
        version: options.version,
        body: options.body,
        region: REGION
    });
    const headers = { ...(signed.init.headers as Record<string, string>), 'User-Agent': VersionManager.getUserAgent('Volcengine') };
    const response = await ConfigManager.fetchWithProxy(
        signed.url,
        { ...signed.init, headers },
        { providerKey: 'volcengine' }
    );
    const responseText = await response.text();
    let payload: unknown;
    try {
        payload = JSON.parse(responseText);
    } catch {
        throw new Error(t('Volcengine API response is not valid JSON.', '火山方舟 API 响应不是有效 JSON'));
    }

    const metadata = isRecord(payload) && isRecord(payload.ResponseMetadata) ? payload.ResponseMetadata : undefined;
    const rawError = metadata && isRecord(metadata.Error) ? metadata.Error : undefined;
    if (rawError) {
        const code = typeof rawError.Code === 'string' ? rawError.Code : undefined;
        const message = typeof rawError.Message === 'string' ? rawError.Message : 'Unknown error';
        throw new VolcengineApiError(
            `${options.action} failed: ${code ?? 'Unknown error'}: ${message}`,
            code,
            response.status
        );
    }
    if (!response.ok) {
        throw new VolcengineApiError(
            `${options.action} failed with HTTP ${response.status}`,
            undefined,
            response.status
        );
    }
    const result = isRecord(payload) ? payload.Result : undefined;
    if (result === undefined || result === null) {
        throw new Error(t('Volcengine API response has no Result.', '火山方舟 API 响应缺少 Result 字段'));
    }
    return result;
}

function isNoPlanError(error: unknown): boolean {
    return error instanceof VolcengineApiError && error.code === 'ResourceNotFound.Plan';
}

/** 查询个人版 Agent Plan 套餐信息；未订阅（ResourceNotFound.Plan）时返回 undefined。 */
export async function fetchVolcenginePersonalPlan(
    credential: VolcengineQuotaCredential
): Promise<VolcenginePersonalPlan | undefined> {
    try {
        const result = await callVolcengineApi(credential, {
            host: ARK_HOST,
            service: ARK_SERVICE,
            version: ARK_VERSION,
            action: 'GetPersonalPlan',
            body: { Plan: 'AgentPlan' }
        });
        const parsed = parseVolcenginePersonalPlan(result);
        if (parsed.kind === 'invalid') {
            throw new Error(t('Invalid Volcengine personal plan response: {0}', '火山方舟套餐信息响应无效: {0}', parsed.error));
        }
        return parsed.value;
    } catch (error) {
        if (isNoPlanError(error)) {
            return undefined;
        }
        throw error;
    }
}

export async function fetchVolcengineAfpUsage(
    credential: VolcengineQuotaCredential
): Promise<VolcengineAfpUsage> {
    const result = await callVolcengineApi(credential, {
        host: ARK_HOST,
        service: ARK_SERVICE,
        version: ARK_VERSION,
        action: 'GetAFPUsage',
        body: {}
    });
    const parsed = parseVolcengineAfpUsage(result);
    if (parsed.kind === 'invalid') {
        throw new Error(t('Invalid Volcengine AFP usage response: {0}', '火山方舟 AFP 用量响应无效: {0}', parsed.error));
    }
    return parsed.value;
}

export async function fetchVolcengineAccountBalance(
    credential: VolcengineQuotaCredential
): Promise<VolcengineAccountBalance> {
    const result = await callVolcengineApi(credential, {
        host: BILLING_HOST,
        service: BILLING_SERVICE,
        version: BILLING_VERSION,
        action: 'QueryBalanceAcct',
        body: {}
    });
    const parsed = parseVolcengineAccountBalance(result);
    if (parsed.kind === 'invalid') {
        throw new Error(
            t('Invalid Volcengine account balance response: {0}', '火山方舟账户余额响应无效: {0}', parsed.error)
        );
    }
    return parsed.value;
}

/**
 * 并行查询套餐信息、AFP 用量与账户余额；一路失败不影响其他路的成功结果，
 * 全部失败时抛出用量查询的错误。
 */
export async function fetchVolcengineUsage(
    credential: VolcengineQuotaCredential
): Promise<VolcengineUsageSnapshot> {
    const [planResult, usageResult, accountResult] = await Promise.allSettled([
        fetchVolcenginePersonalPlan(credential),
        fetchVolcengineAfpUsage(credential),
        fetchVolcengineAccountBalance(credential)
    ]);
    if (planResult.status === 'rejected') {
        StatusLogger.debug(`[Volcengine] Personal plan query failed: ${String(planResult.reason)}`);
    }
    if (usageResult.status === 'rejected') {
        StatusLogger.debug(`[Volcengine] AFP usage query failed: ${String(usageResult.reason)}`);
    }
    if (accountResult.status === 'rejected') {
        StatusLogger.debug(`[Volcengine] Account balance query failed: ${String(accountResult.reason)}`);
    }

    const snapshot: VolcengineUsageSnapshot = {};
    if (planResult.status === 'fulfilled' && planResult.value) {
        snapshot.plan = planResult.value;
    }
    if (usageResult.status === 'fulfilled') {
        snapshot.usage = usageResult.value;
    }
    if (accountResult.status === 'fulfilled') {
        snapshot.account = accountResult.value;
    }
    if (!snapshot.plan && !snapshot.usage && !snapshot.account) {
        throw usageResult.status === 'rejected' ? usageResult.reason : new Error(t('Volcengine quota query failed.', '火山方舟配额查询失败'));
    }
    return snapshot;
}

export function formatVolcengineUsage(snapshot: VolcengineUsageSnapshot, lastUpdated: string): QuotaQueryResult {
    const tables: QuotaTable[] = [];
    const usage = snapshot.usage;
    const hasWindows =
        !!usage && VOLCENGINE_WINDOW_ORDER.some(({ key }) => usage[key] !== undefined);
    if (usage && hasWindows) {
        tables.push(buildVolcengineLimitsTable(usage, t, formatQuotaDate));
    }
    if (snapshot.account) {
        const balanceTable = buildVolcengineBalanceTable(snapshot.account, t);
        if (balanceTable) {
            tables.push(balanceTable);
        }
    }

    return {
        metricType: hasWindows ? 'usage' : 'balance',
        summary: buildVolcengineSummary(snapshot),
        tables,
        details: buildVolcengineDetails(snapshot, t),
        lastUpdated
    };
}

/** 面板入口：读取全局 Volcengine 配额 Access Key 后查询。 */
export async function queryVolcengineQuota(lastUpdated: string): Promise<QuotaQueryResult> {
    const credential = await VolcengineQuotaCredentialManager.getCredential();
    if (!credential) {
        throw new Error(
            t(
                'Volcengine quota Access Key is not configured. Run "GCMP: Set Volcengine Quota Access Key" first.',
                '未配置火山方舟配额的 Access Key，请先运行「GCMP: 设置火山方舟配额 Access Key」'
            )
        );
    }
    return formatVolcengineUsage(await fetchVolcengineUsage(credential), lastUpdated);
}
