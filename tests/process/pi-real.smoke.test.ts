import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PiAdapter } from '../../src/agent/pi/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';

// Smoke test against the real `pi` CLI. Skipped unless explicitly enabled:
// it spends model quota and requires Node.js >= 22.19.0 with a logged-in Pi
// (tested with 1.12.0). `PI_REAL_SMOKE_MODEL` may override the model but must
// keep the explicit provider/id form; thinking stays max. Sessions go to a
// temporary PI_CODING_AGENT_SESSION_DIR and a temporary cwd, so the user's
// ~/.pi/agent configuration and sessions are not touched.
//   PI_REAL_SMOKE=1 pnpm exec vitest run tests/process/pi-real.smoke.test.ts
const RUN = process.env.PI_REAL_SMOKE === '1';
const MODEL = (process.env.PI_REAL_SMOKE_MODEL ?? 'deepseek/deepseek-flash').trim();
const THINKING = 'max' as const;
const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe.skipIf(!RUN)('PiAdapter real binary smoke', () => {
  it('runs a prompt and resumes the session', async () => {
    expect(MODEL).toMatch(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/);
    const dir = await mkdtemp(join(tmpdir(), 'pi-real-cwd-'));
    const sessionDir = await mkdtemp(join(tmpdir(), 'pi-real-sessions-'));
    dirs.push(dir, sessionDir);
    const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    try {
      const adapter = new PiAdapter({
        agentOptions: { model: MODEL, thinking: THINKING },
      });

      const first = await collect(
        adapter.run({
          runId: 'r1',
          prompt: 'Reply with exactly: BRIDGE-SMOKE-PI-1. Do not call any tool.',
          cwd: dir,
        }).events,
      );
      const system = first.find((e) => e.type === 'system');
      const firstFinal = first.find((e) => e.type === 'final_text');
      const firstDone = first.find((e) => e.type === 'done');
      expect(system?.resumeHandle).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(first.some((e) => e.type === 'system' && e.model === MODEL)).toBe(true);
      expect(first.some((e) => e.type === 'usage')).toBe(true);
      expect(firstFinal?.content).toContain('BRIDGE-SMOKE-PI-1');
      expect(firstDone?.terminationReason).toBe('normal');
      expect(firstDone?.resumeHandle).toBe(system?.resumeHandle);

      const second = await collect(
        adapter.run({
          runId: 'r2',
          prompt:
            'What exact token did I ask you to reply with earlier? Answer with just the token. Do not call any tool.',
          cwd: dir,
          resumeHandle: system!.resumeHandle!,
        }).events,
      );
      const secondSystem = second.find((e) => e.type === 'system');
      const secondFinal = second.find((e) => e.type === 'final_text');
      const secondDone = second.find((e) => e.type === 'done');
      expect(secondSystem?.resumeHandle).toBe(system?.resumeHandle);
      expect(secondFinal?.content).toContain('BRIDGE-SMOKE-PI-1');
      expect(secondDone?.terminationReason).toBe('normal');
      expect(secondDone?.resumeHandle).toBe(system?.resumeHandle);
    } finally {
      if (previousSessionDir === undefined) {
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      } else {
        process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
      }
    }
  }, 180_000);
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}
