export interface MiniMaxQuotaWindow {
    limitType: '5h' | 'weekly';
    remaining?: number;
    modelName?: string;
}

export function formatMiniMaxQuotaRemaining(remaining: number | undefined): string {
    return remaining !== undefined && Number.isFinite(remaining) ? `${remaining}%` : '-';
}

export function formatMiniMaxQuotaSummary(limits: ReadonlyArray<MiniMaxQuotaWindow>): string {
    let weekly: number | undefined;
    let fiveHour: number | undefined;
    for (const { limitType, remaining } of limits) {
        if (remaining === undefined || !Number.isFinite(remaining)) {
            continue;
        }
        if (limitType === 'weekly') {
            weekly = Math.min(weekly ?? remaining, remaining);
        } else {
            fiveHour = Math.min(fiveHour ?? remaining, remaining);
        }
    }
    return weekly !== undefined && fiveHour !== undefined ?
            `${weekly}% (${fiveHour}%)`
        :   formatMiniMaxQuotaRemaining(weekly ?? fiveHour);
}

export function formatMiniMaxQuotaWindowLabel(
    { limitType, modelName }: Pick<MiniMaxQuotaWindow, 'limitType' | 'modelName'>,
    translate: (en: string, zh: string) => string
): string {
    const window = limitType === '5h' ? translate('Every 5 Hours', '每 5 小时') : translate('Weekly quota', '每周限额');
    return modelName ? `${window} (${modelName})` : window;
}
