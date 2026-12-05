import { describe, expect, it } from 'vitest';
import { MinimaxCodeJsonlTranslator } from '../../../src/agent/minimax-code/jsonl.js';
import type { AgentEvent } from '../../../src/agent/types.js';

const SESSION = 'mvs_test_session';

function envelope(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    sequence: 1,
    timestampMs: 1,
    runId: 'exec_turn_test',
    sessionId: SESSION,
    turnId: 'turn_test',
    type,
    ...extra,
  };
}

const itemStarted = (item: unknown) => envelope('item.started', { item });
const itemUpdated = (item: unknown) => envelope('item.updated', { item });
const itemCompleted = (item: unknown) => envelope('item.completed', { item });
const execCompleted = (result: Record<string, unknown>) => envelope('exec.completed', {
  result: {
    schemaVersion: 1,
    type: 'exec.result',
    runId: 'exec_turn_test',
    sessionId: SESSION,
    turnId: 'turn_test',
    ...result,
  },
});

function run(lines: readonly unknown[], finish?: 'normal' | 'interrupted' | 'timeout'): AgentEvent[] {
  const translator = new MinimaxCodeJsonlTranslator();
  const events: AgentEvent[] = [];
  for (const line of lines) events.push(...translator.translate(line));
  if (finish) events.push(...translator.finish(finish));
  return events;
}

/** Liveness records arm the idle watchdog; the ordering contract is the rest. */
const visible = (events: readonly AgentEvent[]): AgentEvent[] =>
  events.filter((event) => event.type !== 'liveness');

describe('MinimaxCodeJsonlTranslator', () => {
  it('maps an answer-only run to resume handle, model, usage, final_text and done', () => {
    const events = visible(run([
      envelope('exec.started'),
      envelope('session.started'),
      envelope('turn.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'TRANSCRIPT' }),
      itemUpdated({ id: 'm1:message', type: 'agent_message', contentDelta: '-OK' }),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'TRANSCRIPT-OK' }),
      envelope('turn.completed', {
        model: { providerId: 'minimax', modelId: 'MiniMax-M4', variant: 'thinking' },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, reasoningTokens: 1, totalTokens: 18 },
      }),
      execCompleted({ status: 'succeeded', output: 'TRANSCRIPT-OK' }),
    ]));

    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'system', model: 'minimax/MiniMax-M4#thinking' },
      { type: 'usage', inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, reasoningOutputTokens: 1 },
      { type: 'final_text', content: 'TRANSCRIPT-OK' },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'normal' },
    ]);
  });

  it('emits a liveness record for every streamed answer delta', () => {
    const events = run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'a' }),
      itemUpdated({ id: 'm1:message', type: 'agent_message', contentDelta: 'b' }),
      execCompleted({ status: 'succeeded', output: 'ab' }),
    ]);
    expect(events.filter((event) => event.type === 'liveness')).toHaveLength(2);
  });

  it('prefers the exec result output over the streamed deltas', () => {
    const events = run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'draft' }),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'draft' }),
      execCompleted({ status: 'succeeded', output: 'authoritative answer' }),
    ]);
    expect(events.find((event) => event.type === 'final_text')).toEqual({
      type: 'final_text',
      content: 'authoritative answer',
    });
  });

  it('falls back to the accumulated answer when the result carries no output', () => {
    const events = run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'streamed ' }),
      itemUpdated({ id: 'm1:message', type: 'agent_message', contentDelta: 'answer' }),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'streamed answer' }),
      execCompleted({ status: 'succeeded' }),
    ]);
    expect(events.find((event) => event.type === 'final_text')).toEqual({
      type: 'final_text',
      content: 'streamed answer',
    });
  });

  it('completes an answer that only arrives as a finished item', () => {
    const events = visible(run([
      envelope('session.started'),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'whole answer' }),
      execCompleted({ status: 'succeeded', output: 'whole answer' }),
    ]));
    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'final_text', content: 'whole answer' },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'normal' },
    ]);
  });

  it('takes the authoritative text when the finished item diverges from the deltas', () => {
    const events = run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'stale draft' }),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'edited answer' }),
      execCompleted({ status: 'succeeded' }),
    ]);
    expect(events.find((event) => event.type === 'final_text')).toEqual({
      type: 'final_text',
      content: 'edited answer',
    });
  });

  it('shows narration before a tool as progress and keeps it out of the answer', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'Let me check.' }),
      itemCompleted({ id: 'm1:message', type: 'agent_message', content: 'Let me check.' }),
      itemStarted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 1, input: { command: 'echo hello', timeout: 30 } },
      }),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: {
          id: 'call_1',
          name: 'bash',
          status: 2,
          input: { command: 'echo hello', timeout: 30 },
          output: { stdout: 'hello\n', exitCode: 0 },
        },
      }),
      itemStarted({ id: 'm2:message', type: 'agent_message', contentDelta: 'Done.' }),
      itemCompleted({ id: 'm2:message', type: 'agent_message', content: 'Done.' }),
      execCompleted({ status: 'succeeded', output: 'Done.' }),
    ]));

    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'text', delta: 'Let me check.\n\n' },
      { type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo hello', timeout: 30 } },
      { type: 'tool_result', id: 'call_1', output: '{"stdout":"hello\\n","exitCode":0}', isError: false },
      { type: 'final_text', content: 'Done.' },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'normal' },
    ]);
  });

  it('pairs a tool call that only arrives as a finished item', () => {
    const events = visible(run([
      envelope('session.started'),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'read', status: 'completed', input: { path: 'README.md' }, output: 'contents' },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));

    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'README.md' } },
      { type: 'tool_result', id: 'call_1', output: 'contents', isError: false },
      { type: 'final_text', content: 'ok' },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'normal' },
    ]);
  });

  it('emits exactly one result per call across repeated updates', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 'in_progress', input: { command: 'sleep 1' } },
      }),
      itemUpdated({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 'running', input: { command: 'sleep 1' } },
      }),
      itemUpdated({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 'finished', output: { stdout: 'done' } },
      }),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 2, output: { stdout: 'done' } },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));

    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'tool_result')).toEqual([
      { type: 'tool_result', id: 'call_1', output: '{"stdout":"done"}', isError: false },
    ]);
  });

  it('marks a failed tool call and a non-zero shell exit as errors', () => {
    const failed = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:tool:0', type: 'tool_call', toolCall: { id: 'call_1', name: 'bash', status: 1, input: { command: 'false' } } }),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 3, error: 'exit 1' },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));
    expect(failed.find((event) => event.type === 'tool_result')).toEqual({
      type: 'tool_result',
      id: 'call_1',
      output: 'exit 1',
      isError: true,
    });

    const nonZeroExit = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:tool:0', type: 'tool_call', toolCall: { id: 'call_1', name: 'bash', status: 1, input: { command: 'ls /missing' } } }),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'bash', status: 2, output: { stdout: '', exitCode: 2 } },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));
    expect(nonZeroExit.find((event) => event.type === 'tool_result')).toMatchObject({ isError: true });
  });

  it('keeps a completed non-shell tool successful regardless of an exit field', () => {
    const events = visible(run([
      envelope('session.started'),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', name: 'grep', status: 2, input: { pattern: 'x' }, output: { exitCode: 1 } },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({ isError: false });
  });

  it('closes an unfinished tool call at the terminal event', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:tool:0', type: 'tool_call', toolCall: { id: 'call_1', name: 'bash', status: 1, input: { command: 'sleep 30' } } }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));
    expect(events.filter((event) => event.type === 'tool_result')).toEqual([
      { type: 'tool_result', id: 'call_1', output: 'Tool did not complete before the run ended.', isError: true },
    ]);
  });

  it('keeps one call when a later tool update drops the name or adds an id', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { name: 'bash', status: 1, input: { command: 'sleep 1' } },
      }),
      itemUpdated({ id: 'm1:tool:0', type: 'tool_call', toolCall: { id: 'call_1', status: 'running' } }),
      itemCompleted({
        id: 'm1:tool:0',
        type: 'tool_call',
        toolCall: { id: 'call_1', status: 2, output: { stdout: 'done' } },
      }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));

    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'm1:tool:0', name: 'bash', input: { command: 'sleep 1' } },
    ]);
    expect(events.filter((event) => event.type === 'tool_result')).toEqual([
      { type: 'tool_result', id: 'm1:tool:0', output: '{"stdout":"done"}', isError: false },
    ]);
  });

  it('does not repeat a finished reasoning item that diverges from its deltas', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:reasoning', type: 'reasoning', contentDelta: 'stale thinking' }),
      itemCompleted({ id: 'm1:reasoning', type: 'reasoning', content: 'edited thinking' }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));

    expect(events.filter((event) => event.type === 'thinking')).toEqual([
      { type: 'thinking', delta: 'stale thinking' },
    ]);
  });

  it('maps reasoning items to thinking deltas and completes the suffix', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:reasoning', type: 'reasoning', contentDelta: 'looking ' }),
      itemCompleted({ id: 'm1:reasoning', type: 'reasoning', content: 'looking closer' }),
      execCompleted({ status: 'succeeded', output: 'ok' }),
    ]));
    expect(events.filter((event) => event.type === 'thinking')).toEqual([
      { type: 'thinking', delta: 'looking ' },
      { type: 'thinking', delta: 'closer' },
    ]);
  });

  it('maps a cancelled run to an interrupted done that keeps the session handle', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'partial' }),
      envelope('turn.failed', { status: 'cancelled', durationMs: 10 }),
      execCompleted({ status: 'cancelled' }),
    ]));
    expect(events).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'text', delta: 'partial', heldBack: true },
      { type: 'done', resumeHandle: SESSION, terminationReason: 'interrupted' },
    ]);
  });

  it('maps timeout and limit_exceeded to terminal errors', () => {
    const timeout = visible(run([
      envelope('session.started'),
      execCompleted({ status: 'timeout', error: { category: 'runtime', code: 'RUN_TIMEOUT', message: 'run timed out' } }),
    ]));
    expect(timeout.at(-1)).toEqual({
      type: 'error',
      message: 'run timed out',
      terminationReason: 'timeout',
    });

    const limited = visible(run([
      envelope('session.started'),
      execCompleted({ status: 'limit_exceeded', error: { code: 'MAX_STEPS', message: 'step limit reached' } }),
    ]));
    expect(limited.at(-1)).toEqual({
      type: 'error',
      message: 'step limit reached',
      terminationReason: 'failed',
    });
  });

  it('invalidates the resume handle when the run needs interactive continuation', () => {
    for (const code of ['INTERACTION_NOT_AVAILABLE', 'QUESTIONNAIRE_REQUIRED']) {
      const events = visible(run([
        envelope('session.resumed'),
        execCompleted({ status: 'failed', error: { category: 'runtime', code, message: 'needs the TUI' } }),
      ]));
      expect(events.at(-1)).toEqual({
        type: 'error',
        message: 'needs the TUI',
        terminationReason: 'failed',
        invalidateResume: SESSION,
      });
    }
  });

  it('keeps the resume handle on an ordinary failure', () => {
    const events = visible(run([
      envelope('session.started'),
      execCompleted({ status: 'failed', error: { code: 'MODEL_ERROR', message: 'provider rejected the request' } }),
    ]));
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'provider rejected the request',
      terminationReason: 'failed',
    });
  });

  it('ignores unknown events and counts protocol drift without throwing', () => {
    const translator = new MinimaxCodeJsonlTranslator();
    expect(translator.translate(envelope('not.a.real.event'))).toEqual([]);
    expect(translator.translate({ nonsense: true })).toEqual([]);
    expect(translator.translate(envelope('item.started', { item: { id: 'x', type: 'mystery' } }))).toEqual([]);
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 2, anomalies: 1 });
  });

  it('emits nothing after a terminal event', () => {
    const translator = new MinimaxCodeJsonlTranslator();
    translator.translate(envelope('session.started'));
    translator.translate(execCompleted({ status: 'succeeded', output: 'ok' }));
    expect(translator.terminalEmitted()).toBe(true);
    expect(translator.translate(itemStarted({ id: 'm2:message', type: 'agent_message', contentDelta: 'late' }))).toEqual([]);
    expect(translator.finish('normal')).toEqual([]);
    expect(translator.fail('late failure')).toEqual([]);
  });

  it('releases held text on an interrupted finish and fails an unterminated stream', () => {
    const interrupted = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'before stop' }),
    ], 'interrupted'));
    expect(interrupted.at(-1)).toEqual({
      type: 'done',
      resumeHandle: SESSION,
      terminationReason: 'interrupted',
    });
    expect(interrupted.at(-2)).toEqual({ type: 'text', delta: 'before stop', heldBack: true });

    const unterminated = visible(run([envelope('session.started')], 'normal'));
    expect(unterminated.at(-1)).toEqual({
      type: 'error',
      message: 'mcode stream ended before an exec.completed event',
      terminationReason: 'failed',
    });
  });

  it('reports a runner timeout as a terminal timeout error', () => {
    const events = visible(run([
      envelope('session.started'),
      itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'partial' }),
    ], 'timeout'));
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'mcode exec timed out',
      terminationReason: 'timeout',
    });
  });

  it('flushes buffered progress before a runner failure', () => {
    const translator = new MinimaxCodeJsonlTranslator();
    const events: AgentEvent[] = [];
    events.push(...translator.translate(envelope('session.started')));
    events.push(...translator.translate(itemStarted({ id: 'm1:message', type: 'agent_message', contentDelta: 'partial' })));
    events.push(...translator.fail('mcode exited with code 2: mcode exec failed'));
    expect(visible(events)).toEqual([
      { type: 'system', resumeHandle: SESSION },
      { type: 'text', delta: 'partial\n\n' },
      { type: 'error', message: 'mcode exited with code 2: mcode exec failed', terminationReason: 'failed' },
    ]);
  });
});
