/*---------------------------------------------------------------------------------------------
 *  StepFun 平台账户信息解析（余额）
 *  接口：GET https://api.stepfun.com/v1/accounts
 *  仅做结构校验与数值归一，金额单位为人民币元。
 *---------------------------------------------------------------------------------------------*/

/** 平台账户余额快照 */
export interface StepFunAccountBalance {
    /** 账户类型：prepaid 预付费 / postpaid 后付费 */
    type?: string;
    /** 当前账户可用余额 */
    balance: number;
    /** 累计充值金额 */
    totalCashBalance?: number;
    /** 累计赠送金额 */
    totalVoucherBalance?: number;
}

export type StepFunAccountParseResult =
    | { kind: 'account'; account: StepFunAccountBalance }
    | { kind: 'invalid'; error: string };

/** 人民币金额展示（¥12.50），非有限数值返回 '-' */
export function formatStepFunCurrency(amount: number): string {
    return Number.isFinite(amount) ? `\u00a5${amount.toFixed(2)}` : '-';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAmount(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

export function parseStepFunAccount(payload: unknown): StepFunAccountParseResult {
    if (!isRecord(payload)) {
        return { kind: 'invalid', error: 'payload must be an object' };
    }
    if (payload.object !== undefined && payload.object !== 'account') {
        return { kind: 'invalid', error: 'object must be "account"' };
    }

    const balance = parseAmount(payload.balance);
    if (balance === undefined) {
        return { kind: 'invalid', error: 'balance must be a number' };
    }

    const type =
        typeof payload.type === 'string' && payload.type.trim() ? payload.type.trim().toLowerCase() : undefined;
    const totalCashBalance = parseAmount(payload.total_cash_balance);
    const totalVoucherBalance = parseAmount(payload.total_voucher_balance);

    return {
        kind: 'account',
        account: {
            ...(type ? { type } : {}),
            balance,
            ...(totalCashBalance !== undefined ? { totalCashBalance } : {}),
            ...(totalVoucherBalance !== undefined ? { totalVoucherBalance } : {})
        }
    };
}
