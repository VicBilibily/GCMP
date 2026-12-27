/**
 * Opt-in, disabled-by-default VS Code Copilot Harness memory/context helper
 * backed by Claude-Mem (:37777).
 */
import type {
    RequestClassification,
    RequestClassificationMetadata
} from '../handlers/classification/requestClassification';
import { resolveRequestBehavior } from '../handlers/classification/requestBehavior';
import { isConversationCompactionPromptText } from '../handlers/conversationCompactionPrompt';
import {
    ClaudeMemClient,
    type ClaudeMemClientConfig,
    type ClaudeMemRecallResult,
    type ClaudeMemResponse
} from './claudeMemClient';

export interface CopilotHarnessMessagePartLike {
    value?: unknown;
}

export interface CopilotHarnessMessageLike {
    role?: unknown;
    content?: unknown;
}

export interface CopilotHarnessMemoryResult<TMessage extends CopilotHarnessMessageLike> {
    applied: boolean;
    messages: TMessage[];
    contextBlock?: string;
    recall?: ClaudeMemRecallResult;
}

function extractMessageText(content: unknown): string {
    if (typeof content === 'string') {
        return content;
    }
    if (!Array.isArray(content)) {
        return '';
    }
    const parts: string[] = [];
    for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as CopilotHarnessMessagePartLike).value === 'string') {
            parts.push((part as CopilotHarnessMessagePartLike).value as string);
        }
    }
    return parts.join('\n');
}

function isUserRole(role: unknown): boolean {
    // vscode.LanguageModelChatMessageRole.User === 1
    return role === 1 || role === 'user';
}

export function extractLatestUserQueryText(messages: readonly CopilotHarnessMessageLike[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg || !isUserRole(msg.role)) {
            continue;
        }
        const text = extractMessageText(msg.content).trim();
        if (!text) {
            continue;
        }
        if (isConversationCompactionPromptText(text)) {
            return '';
        }
        return text;
    }
    return '';
}

export function formatCopilotHarnessMemoryBlock(recall: ClaudeMemRecallResult, maxItems = 5): string | undefined {
    if (!recall.ok) {
        return undefined;
    }
    const lines: string[] = [];
    if (recall.context && recall.context.trim()) {
        lines.push(recall.context.trim());
    }
    for (const obs of recall.observations.slice(0, maxItems)) {
        const idPart = obs.id !== undefined ? `#${obs.id}` : '';
        const kindPart = obs.obs_type ?? obs.type ?? 'observation';
        const titlePart = typeof obs.title === 'string' && obs.title.trim() ? obs.title.trim() : '';
        const bodyPart =
            typeof obs.narrative === 'string' && obs.narrative.trim() ? obs.narrative.trim()
            : typeof obs.text === 'string' && obs.text.trim() ? obs.text.trim()
            : '';
        const header = [idPart, kindPart ? `[${kindPart}]` : '', titlePart].filter(Boolean).join(' ');
        if (header || bodyPart) {
            lines.push(`- ${header}${header && bodyPart ? ': ' : ''}${bodyPart}`);
        }
    }
    if (lines.length === 0) {
        return undefined;
    }
    return `<claude-mem-context>\n${lines.join('\n')}\n</claude-mem-context>`;
}

export async function buildCopilotHarnessMemoryContext<TMessage extends CopilotHarnessMessageLike>(
    messages: TMessage[],
    configOrGetter: ClaudeMemClientConfig | (() => ClaudeMemClientConfig),
    options: {
        classification?: RequestClassification | (RequestClassificationMetadata & { requestKind: string });
        limit?: number;
        createMemoryMessage?: (contextBlock: string) => TMessage;
    } = {}
): Promise<CopilotHarnessMemoryResult<TMessage>> {
    const cfg = typeof configOrGetter === 'function' ? configOrGetter() : configOrGetter;
    if (cfg.enabled !== true) {
        return { applied: false, messages };
    }

    if (options.classification) {
        const behavior = resolveRequestBehavior(options.classification as RequestClassification);
        if (behavior.auxiliaryResponse !== undefined) {
            return { applied: false, messages };
        }
    }

    const query = extractLatestUserQueryText(messages);
    if (!query) {
        return { applied: false, messages };
    }

    const client = new ClaudeMemClient(cfg);
    const recall = await client.recall({ query, limit: options.limit ?? 5 });
    const contextBlock = formatCopilotHarnessMemoryBlock(recall);
    if (!contextBlock) {
        return { applied: false, messages, recall };
    }

    const memoryMessage =
        options.createMemoryMessage ?
            options.createMemoryMessage(contextBlock)
        :   ({ role: 1, content: [{ value: contextBlock }] } as unknown as TMessage);

    return {
        applied: true,
        messages: [memoryMessage, ...messages],
        contextBlock,
        recall
    };
}

export async function saveCopilotHarnessMemory(
    params: {
        text: string;
        title?: string;
        type?: string;
        project?: string;
        metadata?: Record<string, unknown>;
    },
    configOrGetter: ClaudeMemClientConfig | (() => ClaudeMemClientConfig)
): Promise<ClaudeMemResponse<unknown>> {
    const cfg = typeof configOrGetter === 'function' ? configOrGetter() : configOrGetter;
    const client = new ClaudeMemClient(cfg);
    return client.saveMemory(params);
}
