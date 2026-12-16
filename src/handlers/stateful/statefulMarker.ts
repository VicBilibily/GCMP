/*---------------------------------------------------------------------------------------------
 *  模型消息中的 Stateful Marker 处理器
 *  参考: Microsoft vscode-copilot-chat src/platform/endpoint/common/statefulMarkerContainer.tsx
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CustomDataPartMimeTypes, isStatefulMarkerMimeType } from '../types';
import {
    decodeGCMPStatefulMarkerPayload,
    describeStatefulMarkerPayload,
    encodeStatefulMarkerPayload,
    type StatefulMarkerPayloadDiagnostic
} from './statefulMarkerCodec';
import type { GeminiContent } from '../gemini/geminiType';
import type { AgentRole } from '../classification/requestClassification';

// 当前 console.warn 确保该模块在 node:test 环境中也能独立运行

export interface IStatefulMarkerContainer {
    type: typeof CustomDataPartMimeTypes.StatefulMarker;
    value: StatefulMarkerWithModel;
}

export type GeminiSignedPartKind = 'text' | 'thought' | 'standalone';

export interface GeminiThoughtSignatureMarker {
    signature: string;
    callId?: string;
    name?: string;
    partKind?: GeminiSignedPartKind;
    partIndex?: number;
}

export interface GeminiToolCallMarker {
    localCallId: string;
    upstreamCallId?: string;
    name: string;
}

/**
 * 当前 assistant 轮次发出的工具调用（本地 callId + 入参 JSON）。
 *
 * 宿主在 stateful 增量模式下只回传「带 marker 的空 assistant 消息 + 新的 tool result」，
 * assistant 正文与工具调用会被剥离。只存 thinking 的通道（Anthropic / OpenAI Chat / Responses）
 * 必须靠这份记录重建 tool_use / tool_calls / function_call，否则 tool result 会对不上 id。
 */
export interface StatefulMarkerToolCall {
    id: string;
    name: string;
    argumentsJson: string;
}

const StatefulMarkerExtension = 'vicanent.gcmp';
type StatefulMarkerExtension = 'vicanent.gcmp';
export interface StatefulMarkerContainer {
    extension: StatefulMarkerExtension;
    provider: string;
    modelId: string;
    sdkMode: 'openai' | 'openai-responses' | 'anthropic' | 'gemini' | 'devin';
    statefulCredentialId?: string;
    /** 会话ID，标识会话上下文 */
    sessionId: string;
    /** 子代理会话ID，用于负载均衡粘滞与用量归属 */
    subSessionId?: string;
    continuity?: {
        version: 1;
        scope: 'chain' | 'subagent';
        agentRole: AgentRole;
    };
    balanceAffinity?: {
        slot: string;
        balanceKey: string;
        credentialId: string;
    };
    /** 响应ID，模型返回响应标识 */
    responseId: string;
    /** 需要跨轮次稳定回传的完整思考内容 */
    completeThinking?: string;
    /** 需要跨轮次稳定回传的完整签名内容（signature_delta 累积） */
    completeSignature?: string;
    /** Devin 的二进制签名需与签名类型、实际模型 UID 一起回放。 */
    devin?: {
        uid: string;
        signature?: string;
        signatureType?: string;
        geminiSignature?: string;
        thinkingRedacted?: boolean;
    };
    /**
     * 当前 assistant 轮次的加密推理内容（按模型格式原样持久化，供历史 ThinkingPart 被剥离时恢复）
     * - openai-responses：encryptedReasoning[].encryptedContent + 原始 reasoningId
     * - anthropic：encryptedThinkingData[]（redacted_thinking 的 data，按原顺序保留多个块）
     */
    encryptedReasoning?: Array<{ encryptedContent: string; reasoningId?: string }>;
    /** anthropic redacted_thinking 的加密 data 列表（按原顺序） */
    encryptedThinkingData?: string[];
    /** Gemini thoughtSignature，工具调用按 callId、其他 Part 按类型与序号持久化 */
    geminiThoughtSignatures?: GeminiThoughtSignatureMarker[];
    /** Gemini 原始模型响应，保留多轮请求要求的 Part 顺序与签名位置 */
    geminiContents?: GeminiContent[];
    /** Gemini 实际请求端点与 wire model 的不可逆身份摘要 */
    geminiRequestIdentity?: string;
    /** VS Code 本地 callId 与 Gemini 上游 callId 的对应关系 */
    geminiToolCalls?: GeminiToolCallMarker[];
    /** 当前 assistant 轮次是否发生过工具调用 */
    hasToolCalls?: boolean;
    /** 当前 assistant 轮次的工具调用明细，供 stateful 增量历史重建 tool_use / tool_calls / function_call */
    toolCalls?: StatefulMarkerToolCall[];
    /** 跨轮次持久化的 API 实际 usage（归一化格式），供下轮增量 token 预估 */
    usage?: MarkerUsage;
}

/** 归一化的跨轮次 usage 数据 */
export interface MarkerUsage {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
}

export interface StatefulMarkerWithModel {
    modelId: string;
    /** 实际传递保存的 marker */
    marker: StatefulMarkerContainer;
}

export function encodeStatefulMarker(modelId: string, marker: Omit<StatefulMarkerContainer, 'extension'>): Uint8Array {
    return encodeStatefulMarkerPayload(modelId, { ...marker, extension: StatefulMarkerExtension });
}

export function decodeStatefulMarker(data: Uint8Array): StatefulMarkerWithModel | undefined {
    return decodeGCMPStatefulMarkerPayload(data);
}

interface StatefulMarkerDiagnostic extends StatefulMarkerPayloadDiagnostic {
    messageIndex: number;
    partIndex: number;
    role: 'assistant' | 'system' | 'user' | 'unknown';
    nativeDataPart: boolean;
}

export function getStatefulMarkerDiagnostics(
    messages: readonly vscode.LanguageModelChatMessage[],
    modelId: string
): {
    dataPartCount: number;
    otherDataPartCount: number;
    markerCount: number;
    assistantMarkerCount: number;
    validMarkerCount: number;
    scanTruncated: boolean;
    scanFailed: boolean;
    markers: StatefulMarkerDiagnostic[];
} {
    const result = {
        dataPartCount: 0,
        otherDataPartCount: 0,
        markerCount: 0,
        assistantMarkerCount: 0,
        validMarkerCount: 0,
        scanTruncated: false,
        scanFailed: false,
        markers: [] as StatefulMarkerDiagnostic[]
    };
    let scannedParts = 0;
    try {
        result.scanTruncated = messages.length > 4096;
        scan: for (
            let messageIndex = messages.length - 1;
            messageIndex >= Math.max(0, messages.length - 4096);
            messageIndex--
        ) {
            const message = messages[messageIndex];
            const role =
                message.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant'
                : message.role === vscode.LanguageModelChatMessageRole.System ? 'system'
                : message.role === vscode.LanguageModelChatMessageRole.User ? 'user'
                : 'unknown';
            for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
                if (scannedParts++ >= 16384) {
                    result.scanTruncated = true;
                    break scan;
                }
                const part = message.content[partIndex];
                if (typeof part !== 'object' || part === null || !('mimeType' in part)) {
                    continue;
                }
                result.dataPartCount++;
                if (!isStatefulMarkerMimeType(part.mimeType)) {
                    result.otherDataPartCount++;
                    continue;
                }
                const diagnostic = describeStatefulMarkerPayload('data' in part ? part.data : undefined, modelId);
                result.markerCount++;
                if (role === 'assistant') {
                    result.assistantMarkerCount++;
                }
                if (diagnostic.decodeStatus === 'valid') {
                    result.validMarkerCount++;
                }
                result.markers.push({
                    ...diagnostic,
                    messageIndex,
                    partIndex,
                    role,
                    nativeDataPart: part instanceof vscode.LanguageModelDataPart
                });
                if (result.markerCount === 16) {
                    result.scanTruncated ||= messageIndex > 0 || partIndex > 0;
                    break scan;
                }
            }
        }
    } catch {
        result.scanFailed = true;
    }
    return result;
}

/** Gets stateful markers from the messages, from the most to least recent */
export function* getAllStatefulMarkersAndIndicies(messages: readonly vscode.LanguageModelChatMessage[]) {
    for (let idx = messages.length - 1; idx >= 0; idx--) {
        const message = messages[idx];
        if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
            for (let partIdx = message.content.length - 1; partIdx >= 0; partIdx--) {
                const part = message.content[partIdx];
                if (part instanceof vscode.LanguageModelDataPart && isStatefulMarkerMimeType(part.mimeType)) {
                    const statefulMarker = decodeStatefulMarker(part.data);
                    if (statefulMarker) {
                        yield { statefulMarker: statefulMarker, index: idx };
                    }
                }
            }
        }
    }
    return undefined;
}

function isMarkerDataPart(part: unknown): part is { mimeType: string; data: Uint8Array } {
    return (
        typeof part === 'object' &&
        part !== null &&
        'mimeType' in part &&
        typeof (part as { mimeType?: unknown }).mimeType === 'string' &&
        'data' in part &&
        (part as { data?: unknown }).data instanceof Uint8Array
    );
}

function normalizeMarkerToolCalls(value: unknown): StatefulMarkerToolCall[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const calls: StatefulMarkerToolCall[] = [];
    for (const item of value) {
        if (typeof item !== 'object' || item === null) {
            continue;
        }
        const { id, name, argumentsJson } = item as Partial<StatefulMarkerToolCall>;
        if (
            typeof id !== 'string' ||
            id.trim() === '' ||
            typeof name !== 'string' ||
            name.trim() === '' ||
            typeof argumentsJson !== 'string'
        ) {
            continue;
        }
        calls.push({ id, name, argumentsJson });
    }
    return calls;
}

/**
 * 读取 assistant 消息里 StatefulMarker 记录的工具调用。
 *
 * 只认最新的 marker；provider / sdkMode 不匹配时返回空，避免把别的通道的调用塞进当前协议。
 * 工具调用不是 provider 私有的不透明状态，因此不随凭据轮换（filterStatefulReplay）而丢弃。
 */
export function getReplayableToolCalls(
    content: readonly unknown[],
    expected: { provider: string; sdkMode: StatefulMarkerContainer['sdkMode'] }
): StatefulMarkerToolCall[] {
    for (let index = content.length - 1; index >= 0; index--) {
        const part = content[index];
        if (!isMarkerDataPart(part) || !isStatefulMarkerMimeType(part.mimeType)) {
            continue;
        }
        const marker = decodeStatefulMarker(part.data)?.marker;
        if (!marker || marker.provider !== expected.provider || marker.sdkMode !== expected.sdkMode) {
            return [];
        }
        return normalizeMarkerToolCalls(marker.toolCalls);
    }
    return [];
}
