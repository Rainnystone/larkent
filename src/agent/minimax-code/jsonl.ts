import type { AgentEvent } from '../types';
import { FinalAnswerCore, type ProtocolDriftState } from '../final-answer/core';
import {
  finiteNumber,
  isRecord,
  nonEmptyString,
  truncate,
} from '../final-answer/values';
import { stripTerminalText } from '../terminal-text';
import { isShellTool } from '../shell-tool';

/**
 * Translates `mcode exec --output-format stream-json` NDJSON into bridge
 * AgentEvents. The projector emits one envelope per event
 * (`schemaVersion`/`sequence`/`runId`/`sessionId`/`turnId`/`type`) and these
 * shapes (mcode 0.8.3):
 *
 *   {"type":"exec.started"}
 *   {"type":"session.started"}            // "session.resumed" with --session
 *   {"type":"turn.started"}
 *   {"type":"item.started","item":{"id":"<msg>:message","type":"agent_message","contentDelta":"…"}}
 *   {"type":"item.updated","item":{"id":"<msg>:reasoning","type":"reasoning","contentDelta":"…"}}
 *   {"type":"item.completed","item":{"id":"<msg>:message","type":"agent_message","content":"…"}}
 *   {"type":"item.completed","item":{"id":"<msg>:tool:0","type":"tool_call","toolCall":{…}}}
 *   {"type":"turn.completed","model":{…},"usage":{…}}
 *   {"type":"turn.failed","status":"cancelled","error":{…}}
 *   {"type":"model.replaced","requestedModel":{…},"actualModel":{…}}
 *   {"type":"exec.completed","result":{"type":"exec.result","status":…,"output":…,"error":…}}
 *
 * `contentDelta` is incremental; `content` on a completed item is the whole
 * item text. `exec.completed` is the only terminal record, and
 * `result.output` is mcode's own answer selection (messages that carry tool
 * calls are excluded), so it wins over the streamed deltas.
 */
export class MinimaxCodeJsonlTranslator {
  private readonly core = new FinalAnswerCore({
    accumulation: 'delta',
    // mcode excludes tool-carrying messages from the answer, so narration
    // before a tool is progress and never a fallback answer.
    preTool: 'progress',
    separator: 'line',
    clean: cleanAnswerText,
    hasAnswer: hasAnswerText,
  });
  private sessionId: string | undefined;
  private resumeHandleEmitted = false;
  private readonly itemText = new Map<string, string>();
  private readonly openTools = new Map<string, string>();
  /** item id -> the call id chosen when that item's call was first seen. */
  private readonly itemToolIds = new Map<string, string>();
  private readonly finishedTools = new Set<string>();
  private lastUsage: AgentEvent | undefined;
  private lastModel: string | undefined;

  translate(raw: unknown): AgentEvent[] {
    if (this.core.terminalEmitted()) return [];
    if (!isRecord(raw) || typeof raw.type !== 'string') {
      this.core.anomaly();
      return [];
    }
    const sessionId = nonEmptyString(raw.sessionId);
    if (sessionId) this.sessionId = sessionId;

    switch (raw.type) {
      case 'session.started':
      case 'session.resumed':
        return this.resumeHandleEvent(sessionId);
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        return this.translateItem(raw.type, raw.item);
      case 'turn.completed':
        this.rememberTurn(raw);
        return [];
      case 'exec.completed':
        return this.translateExecCompleted(raw);
      case 'exec.started':
      case 'turn.started':
      case 'turn.failed':
      case 'model.replaced':
        return [];
      default:
        this.core.unknown(raw.type);
        return [];
    }
  }

  finish(reason: string = 'failed'): AgentEvent[] {
    if (this.core.terminalEmitted()) return [];
    if (reason === 'interrupted') {
      return this.core.accept({ type: 'complete', terminal: this.doneEvent('interrupted') });
    }
    if (reason === 'timeout') {
      return this.core.accept({
        type: 'complete',
        terminal: { type: 'error', message: 'mcode exec timed out', terminationReason: 'timeout' },
      });
    }
    return this.fail('mcode stream ended before an exec.completed event');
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

  private resumeHandleEvent(sessionId: string | undefined): AgentEvent[] {
    if (this.resumeHandleEmitted || !sessionId) return [];
    this.resumeHandleEmitted = true;
    return this.core.accept({ type: 'system', resumeHandle: sessionId });
  }

  private translateItem(eventType: string, item: unknown): AgentEvent[] {
    if (!isRecord(item)) {
      this.core.anomaly();
      return [];
    }
    const id = nonEmptyString(item.id);
    const type = nonEmptyString(item.type);
    if (!id || !type) {
      this.core.anomaly();
      return [];
    }
    switch (type) {
      case 'agent_message':
        return this.acceptMessage(id, item, eventType === 'item.completed');
      case 'reasoning':
        return this.acceptReasoning(id, item, eventType === 'item.completed');
      case 'tool_call':
        return this.acceptToolCall(id, item, eventType);
      default:
        this.core.unknown(`item.${type}`);
        return [];
    }
  }

  private acceptMessage(
    id: string,
    item: Record<string, unknown>,
    completed: boolean,
  ): AgentEvent[] {
    const events: AgentEvent[] = [];
    const delta = nonEmptyString(item.contentDelta);
    if (delta) {
      this.appendItemText(id, delta);
      events.push(...this.core.accept({ type: 'answer', text: delta, messageId: id }));
    }
    if (!completed) return events;

    const content = typeof item.content === 'string' ? item.content : undefined;
    const accumulated = this.itemText.get(id) ?? '';
    this.itemText.delete(id);
    if (content === undefined || content === accumulated) return events;
    if (content.startsWith(accumulated)) {
      events.push(...this.core.accept({
        type: 'answer',
        text: content.slice(accumulated.length),
        messageId: id,
      }));
      return events;
    }
    // The finished item diverged from its deltas (edited or partially dropped).
    // Release what was streamed as progress and keep the authoritative text.
    events.push(...this.core.accept({ type: 'boundary' }));
    events.push(...this.core.accept({ type: 'answer', text: content, messageId: id }));
    return events;
  }

  private acceptReasoning(
    id: string,
    item: Record<string, unknown>,
    completed: boolean,
  ): AgentEvent[] {
    const events: AgentEvent[] = [];
    const delta = nonEmptyString(item.contentDelta);
    if (delta) {
      this.appendItemText(id, delta);
      events.push({ type: 'thinking', delta });
    }
    if (!completed) return events;

    const content = typeof item.content === 'string' ? item.content : undefined;
    const accumulated = this.itemText.get(id) ?? '';
    this.itemText.delete(id);
    if (content === undefined || content === accumulated) return events;
    // Thinking deltas cannot be retracted, so a finished item that diverged
    // from what was streamed must not be appended again as a second copy.
    if (!content.startsWith(accumulated)) return events;
    const suffix = content.slice(accumulated.length);
    if (suffix) events.push({ type: 'thinking', delta: suffix });
    return events;
  }

  private acceptToolCall(
    itemId: string,
    item: Record<string, unknown>,
    eventType: string,
  ): AgentEvent[] {
    const toolCall = isRecord(item.toolCall) ? item.toolCall : undefined;
    if (!toolCall) {
      this.core.anomaly();
      return [];
    }
    // Pair on the item id, not on a per-event recomputation: a later update
    // may add `toolCall.id` or carry only status and output, and re-deriving
    // the id would split one call into an unclosed one plus a second call.
    const id = this.itemToolIds.get(itemId) ?? nonEmptyString(toolCall.id) ?? itemId;
    const name = nonEmptyString(toolCall.name) ?? this.openTools.get(id);
    if (!name) {
      this.core.anomaly();
      return [];
    }
    this.itemToolIds.set(itemId, id);

    const events: AgentEvent[] = [];
    // A fresh item.started may reuse a completed id; later updates must not
    // reopen or re-close the same call.
    const reopen = !this.openTools.has(id)
      && (eventType === 'item.started' || !this.finishedTools.has(id));
    if (reopen) {
      this.finishedTools.delete(id);
      this.openTools.set(id, name);
      events.push(...this.core.accept({ type: 'boundary', toolId: id }));
      events.push(...this.core.accept({
        type: 'tool_use',
        id,
        name,
        input: toolCall.input ?? {},
      }));
    }

    const status = normalizeToolStatus(toolCall.status);
    const hasResult = toolCall.output !== undefined || toolCall.error !== undefined;
    const terminal = eventType === 'item.completed'
      || ((status === 'finished' || status === 'failed') && hasResult);
    if (!terminal || !this.openTools.has(id)) return events;

    const openName = this.openTools.get(id) ?? name;
    this.openTools.delete(id);
    this.finishedTools.add(id);
    const output = toolCall.output !== undefined ? toolCall.output : toolCall.error;
    events.push(...this.core.accept({
      type: 'tool_result',
      id,
      output: serializeToolOutput(output),
      isError: status === 'failed'
        || (toolCall.output === undefined && toolCall.error !== undefined)
        || shellExitedNonZero(openName, output),
    }));
    return events;
  }

  private appendItemText(id: string, text: string): void {
    this.itemText.set(id, (this.itemText.get(id) ?? '') + text);
  }

  private rememberTurn(raw: Record<string, unknown>): void {
    const model = modelId(raw.model);
    if (model) this.lastModel = model;
    const usage = usageEvent(raw.usage);
    if (usage) this.lastUsage = usage;
  }

  private takeUsage(): AgentEvent | undefined {
    const usage = this.lastUsage;
    this.lastUsage = undefined;
    return usage;
  }

  private translateExecCompleted(raw: Record<string, unknown>): AgentEvent[] {
    const result = isRecord(raw.result) ? raw.result : {};
    const sessionId = nonEmptyString(result.sessionId)
      ?? nonEmptyString(raw.sessionId)
      ?? this.sessionId;
    if (sessionId) this.sessionId = sessionId;

    const prefix: AgentEvent[] = [];
    if (sessionId && !this.resumeHandleEmitted) {
      this.resumeHandleEmitted = true;
      prefix.push({ type: 'system', resumeHandle: sessionId });
    }
    const model = this.lastModel ?? modelId(result.model);
    if (model) prefix.push({ type: 'system', model });
    const usage = this.takeUsage() ?? usageEvent(result.usage);
    if (usage) prefix.push(usage);

    const status = nonEmptyString(result.status);
    const error = isRecord(result.error) ? result.error : undefined;
    const errorCode = nonEmptyString(error?.code);
    const message = nonEmptyString(error?.message)
      ?? errorCode
      ?? `mcode exec ${status ?? 'ended without a status'}`;
    // A session parked on a pending questionnaire or permission request cannot
    // be resumed headlessly; the bridge must drop it and start a new session.
    const invalidateResume = sessionId && errorCode && NEEDS_INTERACTION.has(errorCode)
      ? sessionId
      : undefined;
    const output = nonEmptyString(result.output);

    switch (status) {
      case 'succeeded':
        return this.core.accept({
          type: 'complete',
          terminal: this.doneEvent('normal'),
          ...(output ? { content: output } : {}),
          prefix,
        });
      case 'cancelled':
        return this.core.accept({
          type: 'complete',
          terminal: this.doneEvent('interrupted'),
          prefix,
        });
      case 'timeout':
        return this.core.accept({
          type: 'complete',
          terminal: {
            type: 'error',
            message: truncate(message, 4096),
            terminationReason: 'timeout',
            ...(invalidateResume ? { invalidateResume } : {}),
          },
          prefix,
        });
      default:
        return this.core.accept({
          type: 'complete',
          terminal: {
            type: 'error',
            message: truncate(message, 4096),
            terminationReason: 'failed',
            ...(invalidateResume ? { invalidateResume } : {}),
          },
          prefix,
        });
    }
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

const NEEDS_INTERACTION = new Set([
  'INTERACTION_NOT_AVAILABLE',
  'QUESTIONNAIRE_REQUIRED',
]);

type ToolStatus = 'started' | 'finished' | 'failed' | undefined;

/** mcode reports tool status as 1/2/3 or as a lifecycle word. */
function normalizeToolStatus(value: unknown): ToolStatus {
  if (typeof value === 'number') {
    if (value === 1) return 'started';
    if (value === 2) return 'finished';
    if (value === 3) return 'failed';
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case '1':
    case 'started':
    case 'running':
    case 'in_progress':
      return 'started';
    case '2':
    case 'completed':
    case 'succeeded':
    case 'success':
    case 'finished':
      return 'finished';
    case '3':
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return undefined;
  }
}

function cleanAnswerText(text: string): string {
  return stripTerminalText(text);
}

function hasAnswerText(value: string): boolean {
  return value.trim() !== '';
}

function modelId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const model = nonEmptyString(value.modelId);
  if (!model) return undefined;
  const provider = nonEmptyString(value.providerId);
  const variant = nonEmptyString(value.variant);
  const base = provider ? `${provider}/${model}` : model;
  return variant ? `${base}#${variant}` : base;
}

function usageEvent(value: unknown): AgentEvent | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = finiteNumber(value.inputTokens);
  const outputTokens = finiteNumber(value.outputTokens);
  const cachedInputTokens = finiteNumber(value.cacheReadTokens);
  const reasoningOutputTokens = finiteNumber(value.reasoningTokens);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedInputTokens === undefined
    && reasoningOutputTokens === undefined
  ) {
    return undefined;
  }
  return {
    type: 'usage',
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

/** A finished shell call can still carry a non-zero process exit status. */
function shellExitedNonZero(name: string, output: unknown): boolean {
  if (!isShellTool(name) || !isRecord(output)) return false;
  const exitCode = exitCodeOf(output) ?? exitCodeOf(output.details);
  return exitCode !== undefined && exitCode !== 0;
}

function exitCodeOf(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  return finiteNumber(value.exitCode) ?? finiteNumber(value.exit_code);
}

function serializeToolOutput(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return stripTerminalText(value);
  try {
    return JSON.stringify(value, (_key, part) => (
      typeof part === 'string' ? stripTerminalText(part) : part
    ));
  } catch {
    return stripTerminalText(String(value));
  }
}
