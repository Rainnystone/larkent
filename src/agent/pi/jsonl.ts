import type { AgentEvent } from '../types';
import { FinalAnswerCore, type ProtocolDriftState } from '../final-answer/core';
import {
  finiteNumber,
  isRecord,
  nonEmptyString,
  truncate,
} from '../final-answer/values';
import { stripTerminalText } from '../terminal-text';

interface LastAssistant {
  text: string;
  stopReason: string | undefined;
  errorMessage: string | undefined;
}

interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
}

const IGNORED_EVENTS = new Set([
  'agent_start',
  'turn_start',
  'turn_end',
  'agent_end',
  'queue_update',
  'thinking_level_changed',
  'session_info_changed',
  'entry_appended',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'summarization_retry_start',
  'summarization_retry_end',
  'tool_execution_update',
]);

const IGNORED_ASSISTANT_UPDATES = new Set([
  'start',
  'text_start',
  'thinking_start',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'done',
  'error',
]);

/**
 * Translates Pi's --mode json event stream (Pi 1.12.0) into bridge
 * AgentEvents. The session header carries the resume handle, answer deltas
 * flow through FinalAnswerCore, tool calls pair on toolCallId, and
 * agent_settled is the only terminal. JSON mode still exits 0 for assistant
 * errors, so message_end.stopReason and errorMessage decide the outcome.
 */
export class PiJsonlTranslator {
  private readonly core = new FinalAnswerCore({
    accumulation: 'delta',
    preTool: 'progress',
    separator: 'line',
    clean: (text) => stripTerminalText(text),
    hasAnswer: (text) => text.trim() !== '',
  });
  private sessionId: string | undefined;
  private resumeHandleEmitted = false;
  private assistantSeq = 0;
  private readonly textBuffers = new Map<number, string>();
  private readonly thinkingBuffers = new Map<number, string>();
  private readonly openTools = new Set<string>();
  private lastAssistant: LastAssistant | undefined;
  private lastModel: string | undefined;
  private readonly usageTotals: UsageTotals = {};

  translate(raw: unknown): AgentEvent[] {
    if (this.core.terminalEmitted()) return [];
    if (!isRecord(raw) || typeof raw.type !== 'string') {
      this.core.anomaly();
      return [];
    }
    switch (raw.type) {
      case 'session':
        return this.translateSession(raw);
      case 'message_start':
      case 'message_end':
        return this.translateMessage(raw);
      case 'message_update':
        return this.translateMessageUpdate(raw);
      case 'tool_execution_start':
        return this.translateToolStart(raw);
      case 'tool_execution_end':
        return this.translateToolEnd(raw);
      case 'agent_settled':
        return this.translateSettled(raw);
      default:
        if (IGNORED_EVENTS.has(raw.type)) return [];
        this.core.unknown(raw.type);
        return [];
    }
  }

  finish(reason: string = 'failed'): AgentEvent[] {
    if (this.core.terminalEmitted()) return [];
    if (reason === 'interrupted') {
      return this.core.accept({
        type: 'complete',
        terminal: this.doneEvent('interrupted'),
      });
    }
    if (reason === 'timeout') {
      return this.core.accept({
        type: 'complete',
        terminal: { type: 'error', message: 'pi timed out', terminationReason: 'timeout' },
      });
    }
    return this.fail('pi stream ended before an agent_settled event');
  }

  fail(message: string): AgentEvent[] {
    return this.core.accept({
      type: 'error',
      message: truncate(message, 4096),
      terminationReason: 'failed',
    });
  }

  protocolDrift(): ProtocolDriftState {
    return this.core.protocolDrift();
  }

  terminalEmitted(): boolean {
    return this.core.terminalEmitted();
  }

  private translateSession(raw: Record<string, unknown>): AgentEvent[] {
    const id = nonEmptyString(raw.id);
    if (!id) {
      this.core.anomaly();
      return [];
    }
    if (this.sessionId === undefined) this.sessionId = id;
    if (this.resumeHandleEmitted) return [];
    this.resumeHandleEmitted = true;
    const cwd = nonEmptyString(raw.cwd);
    return this.core.accept({
      type: 'system',
      resumeHandle: this.sessionId,
      ...(cwd ? { cwd } : {}),
    });
  }

  private translateMessage(raw: Record<string, unknown>): AgentEvent[] {
    const message = isRecord(raw.message) ? raw.message : undefined;
    const role = message ? nonEmptyString(message.role) : undefined;
    if (!message || !role) {
      this.core.anomaly();
      return [];
    }
    if (role !== 'assistant') return [];
    if (raw.type === 'message_start') {
      this.assistantSeq += 1;
      this.textBuffers.clear();
      this.thinkingBuffers.clear();
      return [];
    }
    this.acceptAssistantEnd(message);
    return [];
  }

  private acceptAssistantEnd(message: Record<string, unknown>): void {
    this.lastAssistant = {
      text: assistantText(message.content),
      stopReason: nonEmptyString(message.stopReason),
      errorMessage: nonEmptyString(message.errorMessage),
    };
    const provider = nonEmptyString(message.provider);
    const model = nonEmptyString(message.model);
    if (model) this.lastModel = provider ? provider + '/' + model : model;
    this.addUsage(message.usage);
    this.textBuffers.clear();
    this.thinkingBuffers.clear();
  }

  private translateMessageUpdate(raw: Record<string, unknown>): AgentEvent[] {
    const event = isRecord(raw.assistantMessageEvent) ? raw.assistantMessageEvent : undefined;
    const type = event ? nonEmptyString(event.type) : undefined;
    if (!event || !type) {
      this.core.anomaly();
      return [];
    }
    const index = finiteNumber(event.contentIndex) ?? 0;
    switch (type) {
      case 'thinking_delta': {
        const delta = nonEmptyString(event.delta);
        if (!delta) return [];
        this.thinkingBuffers.set(index, (this.thinkingBuffers.get(index) ?? '') + delta);
        return [{ type: 'thinking', delta }];
      }
      case 'thinking_end': {
        const content = typeof event.content === 'string' ? event.content : undefined;
        if (content === undefined) return [];
        const accumulated = this.thinkingBuffers.get(index) ?? '';
        this.thinkingBuffers.delete(index);
        if (content === accumulated || !content.startsWith(accumulated)) return [];
        const suffix = content.slice(accumulated.length);
        return suffix ? [{ type: 'thinking', delta: suffix }] : [];
      }
      case 'text_delta': {
        const delta = nonEmptyString(event.delta);
        if (!delta) return [];
        this.textBuffers.set(index, (this.textBuffers.get(index) ?? '') + delta);
        return this.core.accept({ type: 'answer', text: delta, messageId: this.messageIdFor(index) });
      }
      case 'text_end': {
        const content = typeof event.content === 'string' ? event.content : undefined;
        if (content === undefined) return [];
        const accumulated = this.textBuffers.get(index) ?? '';
        this.textBuffers.delete(index);
        if (content === accumulated) return [];
        const messageId = this.messageIdFor(index);
        if (content.startsWith(accumulated)) {
          const suffix = content.slice(accumulated.length);
          return suffix ? this.core.accept({ type: 'answer', text: suffix, messageId }) : [];
        }
        const events = this.core.accept({ type: 'boundary' });
        events.push(...this.core.accept({ type: 'answer', text: content, messageId }));
        return events;
      }
      default:
        if (IGNORED_ASSISTANT_UPDATES.has(type)) return [];
        this.core.unknown('assistant.' + type);
        return [];
    }
  }

  private messageIdFor(index: number): string {
    return this.assistantSeq + ':' + index;
  }

  private translateToolStart(raw: Record<string, unknown>): AgentEvent[] {
    const id = nonEmptyString(raw.toolCallId);
    const name = nonEmptyString(raw.toolName);
    if (!id || !name || this.openTools.has(id)) {
      this.core.anomaly();
      return [];
    }
    this.openTools.add(id);
    const events = this.core.accept({ type: 'boundary', toolId: id });
    events.push(...this.core.accept({
      type: 'tool_use',
      id,
      name,
      input: raw.args ?? {},
    }));
    return events;
  }

  private translateToolEnd(raw: Record<string, unknown>): AgentEvent[] {
    const id = nonEmptyString(raw.toolCallId);
    if (!id || !this.openTools.has(id)) {
      this.core.anomaly();
      return [];
    }
    this.openTools.delete(id);
    return this.core.accept({
      type: 'tool_result',
      id,
      output: serializeToolResult(raw.result),
      isError: raw.isError === true,
    });
  }

  private translateSettled(raw: Record<string, unknown>): AgentEvent[] {
    const prefix = this.terminalPrefix();
    if (raw.aborted === true) {
      return this.core.accept({
        type: 'complete',
        terminal: this.doneEvent('interrupted'),
        prefix,
      });
    }
    const last = this.lastAssistant;
    if (!last) {
      return this.core.accept({
        type: 'complete',
        terminal: {
          type: 'error',
          message: 'pi finished without an assistant message',
          terminationReason: 'failed',
        },
        prefix,
      });
    }
    switch (last.stopReason) {
      case 'stop':
        return this.core.accept({
          type: 'complete',
          terminal: this.doneEvent('normal'),
          ...(last.text ? { content: last.text } : {}),
          prefix,
        });
      case 'error':
        return this.core.accept({
          type: 'complete',
          terminal: {
            type: 'error',
            message: truncate(
              last.errorMessage ?? 'pi assistant message ended with error',
              4096,
            ),
            terminationReason: 'failed',
          },
          prefix,
        });
      case 'length': {
        const message = last.errorMessage
          ? 'pi response was truncated (stopReason=length): ' + last.errorMessage
          : 'pi response was truncated (stopReason=length)';
        return this.core.accept({
          type: 'complete',
          terminal: {
            type: 'error',
            message: truncate(message, 4096),
            terminationReason: 'failed',
          },
          prefix,
        });
      }
      default:
        return this.core.accept({
          type: 'complete',
          terminal: {
            type: 'error',
            message: truncate(
              'pi settled with unsupported stopReason: ' + (last.stopReason ?? 'unknown'),
              4096,
            ),
            terminationReason: 'failed',
          },
          prefix,
        });
    }
  }

  private terminalPrefix(): AgentEvent[] {
    const prefix: AgentEvent[] = [];
    if (this.lastModel) prefix.push({ type: 'system', model: this.lastModel });
    const usage = this.usageEvent();
    if (usage) prefix.push(usage);
    return prefix;
  }

  private usageEvent(): AgentEvent | undefined {
    const totals = this.usageTotals;
    if (
      totals.inputTokens === undefined
      && totals.outputTokens === undefined
      && totals.cachedInputTokens === undefined
      && totals.reasoningOutputTokens === undefined
      && totals.costUsd === undefined
    ) {
      return undefined;
    }
    return {
      type: 'usage',
      ...(totals.inputTokens !== undefined ? { inputTokens: totals.inputTokens } : {}),
      ...(totals.outputTokens !== undefined ? { outputTokens: totals.outputTokens } : {}),
      ...(totals.cachedInputTokens !== undefined ? { cachedInputTokens: totals.cachedInputTokens } : {}),
      ...(totals.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: totals.reasoningOutputTokens } : {}),
      ...(totals.costUsd !== undefined ? { costUsd: totals.costUsd } : {}),
    };
  }

  private addUsage(value: unknown): void {
    if (!isRecord(value)) return;
    this.addUsageNumber('inputTokens', finiteNumber(value.input));
    this.addUsageNumber('outputTokens', finiteNumber(value.output));
    this.addUsageNumber('cachedInputTokens', finiteNumber(value.cacheRead));
    this.addUsageNumber('reasoningOutputTokens', finiteNumber(value.reasoning));
    const cost = isRecord(value.cost) ? finiteNumber(value.cost.total) : undefined;
    this.addUsageNumber('costUsd', cost);
  }

  private addUsageNumber(key: keyof UsageTotals, value: number | undefined): void {
    if (value === undefined) return;
    this.usageTotals[key] = (this.usageTotals[key] ?? 0) + value;
  }

  private doneEvent(
    reason: 'normal' | 'interrupted',
  ): Extract<AgentEvent, { type: 'done' }> {
    return {
      type: 'done',
      ...(this.sessionId ? { resumeHandle: this.sessionId } : {}),
      terminationReason: reason,
    };
  }
}

function assistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
    }
  }
  return text;
}

function serializeToolResult(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return stripTerminalText(value);
  if (isRecord(value) && Array.isArray(value.content)) {
    const parts = value.content.map((item) => {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        return item.text;
      }
      return safeJson(item);
    });
    return stripTerminalText(parts.join('\n'));
  }
  return stripTerminalText(safeJson(value));
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
