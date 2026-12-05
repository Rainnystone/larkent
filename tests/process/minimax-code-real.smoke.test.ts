import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MinimaxCodeAdapter } from '../../src/agent/minimax-code/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';

// Smoke test against the real `mcode` binary. Skipped unless explicitly
// enabled: it spends model quota and requires a logged-in MiniMax Code CLI.
//   MCODE_REAL_SMOKE=1 npx vitest run tests/process/minimax-code-real.smoke.test.ts
// Both turns are tool-free on purpose: the adapter's tool-event translation is
// covered by unit tests and synthetic boundaries, not by a paid probe.
const RUN = process.env.MCODE_REAL_SMOKE === '1';
const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe.skipIf(!RUN)('MinimaxCodeAdapter real binary smoke', () => {
  it('runs a prompt and resumes the session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'minimax-code-real-'));
    dirs.push(dir);
    const adapter = new MinimaxCodeAdapter();

    const first = await collect(
      adapter.run({
        runId: 'r1',
        prompt: 'Reply with exactly: BRIDGE-SMOKE-1. Do not call any tool.',
        cwd: dir,
      }).events,
    );
    const system = first.find((e) => e.type === 'system');
    const finalText = first.find((e) => e.type === 'final_text');
    const done = first.find((e) => e.type === 'done');
    expect(system?.resumeHandle).toMatch(/^mvs_[0-9a-f]{32}$/i);
    expect(first.some((e) => e.type === 'system' && e.model)).toBe(true);
    expect(first.some((e) => e.type === 'usage')).toBe(true);
    expect(finalText?.content).toContain('BRIDGE-SMOKE-1');
    expect(done?.terminationReason).toBe('normal');
    expect(done?.resumeHandle).toBe(system?.resumeHandle);

    const second = await collect(
      adapter.run({
        runId: 'r2',
        prompt: 'What exact token did I ask you to reply with earlier? Answer with just the token. Do not call any tool.',
        cwd: dir,
        resumeHandle: system!.resumeHandle!,
      }).events,
    );
    const secondFinal = second.find((e) => e.type === 'final_text');
    expect(secondFinal?.content).toContain('BRIDGE-SMOKE-1');
    expect(second.find((e) => e.type === 'done')?.terminationReason).toBe('normal');
  }, 180_000);
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}
