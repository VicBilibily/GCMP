import { ProtoMessage } from '../handlers/devin/wire';

export interface DevinQuota {
    plan: string;
    periods: { label: 'daily' | 'weekly'; remaining: number; resetAt?: number }[];
}

// GetUserStatus #1.user_status #13.plan_status。只保留配额，不存储账号身份或整份响应。
export function decodeDevinQuota(bytes: Uint8Array): DevinQuota {
    const status = new ProtoMessage(bytes).message(1)?.message(13);
    const plan = status?.message(1);
    const periods: DevinQuota['periods'] = [];
    for (const [index, label] of (['daily', 'weekly'] as const).entries()) {
        if (plan?.number(36 + index)) {
            continue;
        }
        const reset = status?.number(17 + index);
        const resetAt = reset && reset > 0 && reset < 8640000000000 ? reset * 1000 : undefined;
        const remaining = status?.number(14 + index) ?? (resetAt ? 0 : undefined);
        if (remaining !== undefined && remaining >= 0 && remaining <= 100) {
            periods.push({ label, remaining, resetAt });
        }
    }
    return { plan: plan?.string(2) ?? '', periods };
}
