import { describe, expect, it } from 'vitest';
import { PiJsonlTranslator } from '../../../src/agent/pi/jsonl.js';
import type { AgentEvent } from '../../../src/agent/types.js';

const SESSION = '01a2c572-893c-70ee-a694-45dc74004ba4';

function session(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'session', version: 3, id: SESSION, timestamp: '2026-12-30T05:35:47.518Z', cwd: '/tmp/work', ...extra };
}
function assistantStart(): Record<string, unknown> {
  return { type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } };
}
function update(event: Record<string, unknown>): Record<string, unknown> {
  return { type: 'message_update', assistantMessageEvent: event };
}
function assistantEnd(input: {
  text?: string;
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const {
    text = '',
    stopReason = 'stop',
    errorMessage,
    provider = 'deepseek',
    model = 'deepseek-flash',
    usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 99, reasoning: 1, cost: { total: 0.25 } },
  } = input;
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      provider,
      model,
      stopReason,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      content: [
        { type: 'thinking', thinking: 'thought' },
        ...(text ? [{ type: 'text', text }] : []),
      ],
      usage,
    },
  };
}
function settled(aborted = false): Record<string, unknown> {
  return { type: 'agent_settled', aborted };
}

function run(lines: readonly unknown[], finish?: 'normal' | 'interrupted' | 'timeout'): AgentEvent[] {
  const translator = new PiJsonlTranslator();
  const events: AgentEvent[] = [];
  for (const line of lines) events.push(...translator.translate(line));
  if (finish) events.push(...translator.finish(finish));
  return events;
}

const visible = (events: readonly AgentEvent[]): AgentEvent[] =>
  events.filter((event) => event.type !== 'liveness');

describe('PiJsonlTranslator: answer-only and session', () => {
  it('maps session, deltas, final text, model, usage and done normal', () => {
    const translator = new PiJsonlTranslator();
    const events: AgentEvent[] = [];
    for (const line of [
      session(),
      { type: 'agent_start' },
      { type: 'turn_start' },
      assistantStart(),
      update({ type: 'text_start', contentIndex: 1 }),
      update({ type: 'text_delta', contentIndex: 1, delta: 'NO_' }),
      update({ type: 'text_delta', contentIndex: 1, delta: 'PRINT_FLAG_OK' }),
      update({ type: 'text_end', contentIndex: 1, content: 'NO_PRINT_FLAG_OK' }),
      assistantEnd({ text: 'NO_PRINT_FLAG_OK' }),
      { type: 'turn_end' },
      { type: 'agent_end' },
      settled(false),
    ]) {
      events.push(...translator.translate(line));
    }
    expect(visible(events)).toEqual([
      { type: 'system', resumeHandle: SESSION, cwd: '/tmp/work' },
      { type: 'system', model: 'deepseek/deepseek-flash' },
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
        costUsd: 0.25,
      },
      { type: 'final_text', content: 'NO_PRINT_FLAG_OK' },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'normal' },
    ]);
    expect(events.filter((event) => event.type === 'liveness')).toHaveLength(2);
    expect(translator.terminalEmitted()).toBe(true);
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 0, anomalies: 0 });
    expect(translator.translate(settled(false))).toEqual([]);
    expect(translator.finish('interrupted')).toEqual([]);
    expect(translator.fail('late')).toEqual([]);
  });

  it('emits the session header only once, including cwd', () => {
    const events = visible(run([
      session(),
      session({ id: 'second-session', cwd: '/tmp/other' }),
      assistantStart(),
      assistantEnd({ text: 'ok' }),
      settled(false),
    ]));
    expect(events.filter((event) => event.type === 'system' && event.resumeHandle)).toEqual([
      { type: 'system', resumeHandle: SESSION, cwd: '/tmp/work' },
    ]);
    expect(events.at(-1)).toEqual({
      type: 'done',
      resumeHandle: SESSION,
      terminationReason: 'normal',
    });
  });

  it('omits the resume handle and cwd when no session header was received', () => {
    const events = visible(run([
      assistantStart(),
      assistantEnd({ text: 'ok' }),
      settled(false),
    ]));
    expect(events).toEqual([
      { type: 'system', model: 'deepseek/deepseek-flash' },
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
        costUsd: 0.25,
      },
      { type: 'final_text', content: 'ok' },
      { type: 'done', terminationReason: 'normal' },
    ]);
  });

  it('emits a model without a provider prefix when provider is absent', () => {
    const events = visible(run([
      assistantStart(),
      assistantEnd({ text: 'ok', provider: '' }),
      settled(false),
    ]));
    expect(events.find((event) => event.type === 'system' && event.model)).toEqual({
      type: 'system',
      model: 'deepseek-flash',
    });
  });

  it('accepts an empty assistant answer as no final_text', () => {
    const events = visible(run([
      assistantStart(),
      assistantEnd({ text: '' }),
      settled(false),
    ]));
    expect(events.some((event) => event.type === 'final_text')).toBe(false);
    expect(events.at(-1)).toEqual({
      type: 'done',
      terminationReason: 'normal',
    });
  });
});

describe('PiJsonlTranslator: thinking and text authority', () => {
  it('streams thinking deltas and appends only the missing suffix on thinking_end', () => {
    const events = run([
      assistantStart(),
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'We ' }),
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'need ' }),
      update({ type: 'thinking_end', contentIndex: 0, content: 'We need to reply.' }),
    ]);
    expect(events).toEqual([
      { type: 'thinking', delta: 'We ' },
      { type: 'thinking', delta: 'need ' },
      { type: 'thinking', delta: 'to reply.' },
    ]);
  });

  it('does not duplicate equal thinking_end content and ignores a diverged authority', () => {
    expect(run([
      assistantStart(),
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'abc' }),
      update({ type: 'thinking_end', contentIndex: 0, content: 'abc' }),
    ])).toEqual([
      { type: 'thinking', delta: 'abc' },
    ]);
    expect(run([
      assistantStart(),
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'abc' }),
      update({ type: 'thinking_end', contentIndex: 0, content: 'xyz' }),
    ])).toEqual([
      { type: 'thinking', delta: 'abc' },
    ]);
  });

  it('appends a missing text suffix from text_end and keeps one final_text', () => {
    const events = visible(run([
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 1, delta: 'NO_' }),
      update({ type: 'text_end', contentIndex: 1, content: 'NO_PRINT_FLAG_OK' }),
      assistantEnd({ text: 'NO_PRINT_FLAG_OK' }),
      settled(false),
    ]));
    expect(events.find((event) => event.type === 'final_text')).toEqual({
      type: 'final_text',
      content: 'NO_PRINT_FLAG_OK',
    });
    expect(events.find((event) => event.type === 'done')?.terminationReason).toBe('normal');
  });

  it('releases streamed text as progress when text_end diverges and uses the authoritative content', () => {
    const events = visible(run([
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 1, delta: 'stale draft' }),
      update({ type: 'text_end', contentIndex: 1, content: 'edited answer' }),
      assistantEnd({ text: 'edited answer' }),
      settled(false),
    ]));
    expect(events).toEqual([
      { type: 'text', delta: 'stale draft\n\n' },
      { type: 'system', model: 'deepseek/deepseek-flash' },
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
        costUsd: 0.25,
      },
      { type: 'final_text', content: 'edited answer' },
      { type: 'done', terminationReason: 'normal' },
    ]);
  });
});

describe('PiJsonlTranslator: tools', () => {
  it('pairs tool_execution_start/end, serializes text blocks and marks errors', () => {
    const events = visible(run([
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 0, delta: 'Let me check.' }),
      assistantEnd({
        stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, reasoning: 0, cost: { total: 0 } },
      }),
      {
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'ls',
        args: { path: '.' },
      },
      { type: 'tool_execution_update', toolCallId: 'call_1', partialResult: { content: [{ type: 'text', text: 'partial' }] } },
      {
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'ls',
        result: { content: [{ type: 'text', text: 'hello.txt' }, { type: 'image', data: 'x' }] },
        isError: false,
      },
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 0, delta: 'Done.' }),
      assistantEnd({ text: 'Done.' }),
      settled(false),
    ]));
    expect(events).toEqual([
      { type: 'text', delta: 'Let me check.\n\n' },
      { type: 'tool_use', id: 'call_1', name: 'ls', input: { path: '.' } },
      { type: 'tool_result', id: 'call_1', output: 'hello.txt\n{"type":"image","data":"x"}', isError: false },
      { type: 'system', model: 'deepseek/deepseek-flash' },
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
        costUsd: 0.25,
      },
      { type: 'final_text', content: 'Done.' },
      { type: 'done', terminationReason: 'normal' },
    ]);
  });

  it('serializes string and object tool results and strips terminal text', () => {
    const events = visible(run([
      assistantStart(),
      assistantEnd({ stopReason: 'toolUse' }),
      { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'read', args: { path: 'a' } },
      { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'read', result: '\u001b[31mred\u001b[0m', isError: true },
      { type: 'tool_execution_start', toolCallId: 'call_2', toolName: 'read', args: {} },
      { type: 'tool_execution_end', toolCallId: 'call_2', toolName: 'read', result: { stdout: 'hi' }, isError: false },
      assistantStart(),
      assistantEnd({ text: 'ok' }),
      settled(false),
    ]));
    expect(events.filter((event) => event.type === 'tool_result')).toEqual([
      { type: 'tool_result', id: 'call_1', output: 'red', isError: true },
      { type: 'tool_result', id: 'call_2', output: '{"stdout":"hi"}', isError: false },
    ]);
  });

  it('flags duplicate starts and orphan ends as anomalies and still closes open tools at settlement', () => {
    const translator = new PiJsonlTranslator();
    const events: AgentEvent[] = [];
    events.push(...translator.translate(assistantStart()));
    events.push(...translator.translate({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'ls', args: {} }));
    events.push(...translator.translate({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'ls', args: {} }));
    events.push(...translator.translate({ type: 'tool_execution_end', toolCallId: 'call_x', toolName: 'ls' }));
    expect(translator.protocolDrift().anomalies).toBe(2);
    events.push(...translator.translate(assistantEnd({ text: 'done' })));
    events.push(...translator.translate(settled(false)));
    expect(visible(events)).toContainEqual({
      type: 'tool_result',
      id: 'call_1',
      output: 'Tool did not complete before the run ended.',
      isError: true,
    });
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
  });

  it('does not terminate on message_end stopReason toolUse and accumulates usage across turns', () => {
    const translator = new PiJsonlTranslator();
    const events: AgentEvent[] = [];
    for (const line of [
      session(),
      assistantStart(),
      assistantEnd({ stopReason: 'toolUse', usage: { input: 100, output: 10, cacheRead: 20, reasoning: 3, cost: { total: 1 } } }),
      { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'ls', args: {} },
      { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'ls', result: { content: [{ type: 'text', text: 'x' }] }, isError: false },
      { type: 'turn_end' },
      { type: 'turn_start' },
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 0, delta: 'final' }),
      assistantEnd({ text: 'final', usage: { input: 50, output: 5, cacheRead: 10, reasoning: 2, cost: { total: 2 } } }),
      { type: 'turn_end' },
      { type: 'agent_end' },
    ]) {
      events.push(...translator.translate(line));
    }
    expect(translator.terminalEmitted()).toBe(false);
    events.push(...translator.translate(settled(false)));
    expect(translator.terminalEmitted()).toBe(true);
    expect(visible(events).filter((event) => event.type === 'usage')).toEqual([
      { type: 'usage', inputTokens: 150, outputTokens: 15, cachedInputTokens: 30, reasoningOutputTokens: 5, costUsd: 3 },
    ]);
    expect(visible(events).at(-2)).toEqual({ type: 'final_text', content: 'final' });
    expect(visible(events).at(-1)).toEqual({ type: 'done', resumeHandle: SESSION, terminationReason: 'normal' });
  });
});

describe('PiJsonlTranslator: terminal matrix', () => {
  it('turns a JSON-mode assistant error into an error terminal (no done)', () => {
    const events = visible(run([
      session(),
      assistantStart(),
      assistantEnd({ stopReason: 'error', text: '' }),
      settled(false),
    ]));
    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION, cwd: '/tmp/work' },
      { type: 'system', model: 'deepseek/deepseek-flash' },
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
        costUsd: 0.25,
      },
      { type: 'error', message: 'pi assistant message ended with error', terminationReason: 'failed' },
    ]);
  });

  it('carries errorMessage (truncated) for stopReason error', () => {
    const long = 'x'.repeat(5000);
    const events = visible(run([
      assistantStart(),
      assistantEnd({ stopReason: 'error', errorMessage: long }),
      settled(false),
    ]));
    const error = events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ type: 'error', terminationReason: 'failed' });
    if (error?.type === 'error') expect(error.message).toHaveLength(4096);
  });

  it('reports truncated responses for stopReason length', () => {
    const events = visible(run([
      assistantStart(),
      assistantEnd({ stopReason: 'length', errorMessage: 'max tokens' }),
      settled(false),
    ]));
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'pi response was truncated (stopReason=length): max tokens',
      terminationReason: 'failed',
    });
  });

  it('reports missing assistant messages and unsupported stop reasons', () => {
    expect(visible(run([settled(false)])).at(-1)).toEqual({
      type: 'error',
      message: 'pi finished without an assistant message',
      terminationReason: 'failed',
    });
    expect(visible(run([
      assistantStart(),
      assistantEnd({ stopReason: 'toolUse' }),
      settled(false),
    ])).at(-1)).toEqual({
      type: 'error',
      message: 'pi settled with unsupported stopReason: toolUse',
      terminationReason: 'failed',
    });
  });

  it('maps aborted agent_settled to done interrupted with heldBack partial text', () => {
    const events = run([
      session(),
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 0, delta: 'partial answer' }),
      settled(true),
    ]);
    expect(events).toContainEqual({ type: 'text', delta: 'partial answer', heldBack: true });
    expect(events.at(-1)).toEqual({
      type: 'done',
      resumeHandle: SESSION,
      terminationReason: 'interrupted',
    });
  });

  it('maps finish reasons and fail() without agent_settled', () => {
    expect(run([session(), assistantStart(), update({ type: 'text_delta', contentIndex: 0, delta: 'half' })], 'interrupted'))
      .toContainEqual({ type: 'done', resumeHandle: SESSION, terminationReason: 'interrupted' });
    expect(visible(run([session(), assistantStart()], 'timeout'))).toEqual([
      { type: 'system', resumeHandle: SESSION, cwd: '/tmp/work' },
      { type: 'error', message: 'pi timed out', terminationReason: 'timeout' },
    ]);
    expect(visible(run([session()], 'normal')).at(-1)).toEqual({
      type: 'error',
      message: 'pi stream ended before an agent_settled event',
      terminationReason: 'failed',
    });
    const defaultFinish = new PiJsonlTranslator();
    defaultFinish.translate(session());
    expect(visible(defaultFinish.finish()).at(-1)).toEqual({
      type: 'error',
      message: 'pi stream ended before an agent_settled event',
      terminationReason: 'failed',
    });
    const translator = new PiJsonlTranslator();
    translator.translate(session());
    expect(translator.fail('connection lost')).toEqual([
      { type: 'error', message: 'connection lost', terminationReason: 'failed' },
    ]);
    expect(translator.fail('again')).toEqual([]);
  });

  it('uses pending text only as fallback when the final assistant text is empty', () => {
    const events = visible(run([
      assistantStart(),
      update({ type: 'text_delta', contentIndex: 0, delta: 'streamed answer' }),
      assistantEnd({ text: '' }),
      settled(false),
    ]));
    expect(events.find((event) => event.type === 'final_text')).toEqual({
      type: 'final_text',
      content: 'streamed answer',
    });
  });
});

describe('PiJsonlTranslator: protocol drift', () => {
  it('ignores known non-answer events without counting drift', () => {
    const events = run([
      session(),
      { type: 'agent_start' },
      { type: 'turn_start' },
      { type: 'message_start', message: { role: 'system', content: [] } },
      { type: 'message_end', message: { role: 'system', content: [] } },
      { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'message_end', message: { role: 'user', content: [] } },
      { type: 'message_start', message: { role: 'toolResult', content: [] } },
      { type: 'message_end', message: { role: 'toolResult', content: [] } },
      assistantStart(),
      update({ type: 'start' }),
      update({ type: 'text_start', contentIndex: 0 }),
      update({ type: 'thinking_start', contentIndex: 0 }),
      update({ type: 'toolcall_start', contentIndex: 1 }),
      update({ type: 'toolcall_delta', contentIndex: 1, delta: '{}' }),
      update({ type: 'toolcall_end', contentIndex: 1, toolCall: { id: 'x', name: 'ls', arguments: {} } }),
      update({ type: 'done' }),
      update({ type: 'error', error: 'ignored' }),
      { type: 'queue_update' },
      { type: 'thinking_level_changed' },
      { type: 'session_info_changed' },
      { type: 'entry_appended' },
      { type: 'compaction_start' },
      { type: 'compaction_end' },
      { type: 'auto_retry_start' },
      { type: 'auto_retry_end' },
      { type: 'summarization_retry_start' },
      { type: 'summarization_retry_end' },
      { type: 'tool_execution_update', toolCallId: 'x' },
      { type: 'turn_end' },
      { type: 'agent_end', willRetry: true },
      assistantEnd({ text: 'ok' }),
      settled(false),
    ]);
    expect(events.some((event) => event.type === 'final_text')).toBe(true);
  });

  it('counts truly unknown event types and malformed records as drift', () => {
    const translator = new PiJsonlTranslator();
    translator.translate({ type: 'brand_new_event' });
    translator.translate({ type: 'message_update' });
    translator.translate(null);
    translator.translate({ noType: true });
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 1, anomalies: 3 });
  });
});
