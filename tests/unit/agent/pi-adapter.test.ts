import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../../../src/agent/pi/adapter.js';
import { formatAgentPreflightDiagnostic } from '../../../src/agent/preflight.js';
import { log } from '../../../src/core/logger.js';

const VALID_OPTIONS = { model: 'deepseek/deepseek-flash', thinking: 'max' };
const SNIPPET = '"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(prefix = 'pi-adapter-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(name: string, source: string): string {
  const dir = tempDir();
  const file = join(dir, name);
  writeFileSync(file, source, 'utf8');
  return file;
}

function missingBinary(): string {
  return join(tempDir(), 'missing-pi-cli.mjs');
}

describe('PiAdapter preflight diagnostics', () => {
  it('passes availability when the resolved Pi script reports a version', async () => {
    const binary = writeScript(
      'cli.mjs',
      'if (process.argv.includes("--version")) { console.log("1.12.0"); } else { process.exit(1); }',
    );
    const adapter = new PiAdapter({ binary, agentOptions: VALID_OPTIONS });
    await expect(adapter.checkAvailability()).resolves.toEqual({ ok: true, version: '1.12.0' });
    await expect(adapter.isAvailable()).resolves.toBe(true);
    await expect(adapter.prepareRun({ runId: 'r1', prompt: 'hi', cwd: '/tmp' })).resolves.toBeUndefined();
  });

  it('fails closed with the paste-ready snippet when model/thinking options are missing', async () => {
    const adapter = new PiAdapter({ binary: missingBinary() });
    const availability = await adapter.checkAvailability();
    expect(availability.ok).toBe(false);
    if (availability.ok) throw new Error('expected unavailable');
    expect(availability.diagnostic).toMatchObject({
      code: 'agent-options-invalid',
      agentId: 'pi',
      agentName: 'Pi',
      field: 'agent.options.model',
      expected: 'provider/model',
      actual: 'missing',
    });
    expect(availability.diagnostic.detail).toContain('agent.options.thinking');
    expect(availability.diagnostic.detail).toContain(SNIPPET);
    const text = formatAgentPreflightDiagnostic(availability.diagnostic);
    expect(text).toContain(SNIPPET);
    expect(text).toContain('agent-options-invalid');

    await expect(adapter.prepareRun({ runId: 'r1', prompt: 'hi', cwd: '/tmp' })).rejects.toMatchObject({
      code: 'agent-options-invalid',
      diagnostic: {
        code: 'agent-options-invalid',
        agentId: 'pi',
        agentName: 'Pi',
        field: 'agent.options.model',
        actual: 'missing',
      },
    });
    expect(() => adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' })).toThrow();
  });

  it('returns structured diagnostics for invalid saved options before spawning', async () => {
    const binary = missingBinary();
    const adapter = new PiAdapter({
      binary,
      agentOptions: { model: 'deepseek/deepseek-flash', thinking: 'turbo' },
    });
    const availability = await adapter.checkAvailability();
    expect(availability).toMatchObject({
      ok: false,
      diagnostic: {
        code: 'agent-options-invalid',
        agentId: 'pi',
        agentName: 'Pi',
        command: binary,
        field: 'agent.options.thinking',
        expected: 'off|minimal|low|medium|high|xhigh|max',
        actual: 'turbo',
      },
    });
    if (!availability.ok) {
      expect(availability.diagnostic.detail).toContain(SNIPPET);
      expect(availability.diagnostic.detail).toContain('支持的 thinking 级别');
      const text = formatAgentPreflightDiagnostic(availability.diagnostic);
      expect(text).toContain('agent-options-invalid');
      expect(text).toContain(SNIPPET);
    }
    await expect(adapter.prepareRun()).rejects.toMatchObject({ code: 'agent-options-invalid' });
  });

  it('rejects a non-default preferences.model on the profile', async () => {
    const adapter = new PiAdapter({
      binary: missingBinary(),
      agentOptions: VALID_OPTIONS,
      preferenceModel: 'deepseek/deepseek-flash',
    });
    const availability = await adapter.checkAvailability();
    expect(availability).toMatchObject({
      ok: false,
      diagnostic: {
        code: 'agent-options-invalid',
        field: 'preferences.model',
        expected: 'default',
        actual: 'deepseek/deepseek-flash',
      },
    });
    await expect(adapter.prepareRun({ runId: 'r1', prompt: 'hi', cwd: '/tmp' })).rejects.toMatchObject({
      code: 'agent-options-invalid',
      diagnostic: { field: 'preferences.model', expected: 'default' },
    });
    expect(() => adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' })).toThrow();
  });

  it('rejects a run-level model with a run-scoped diagnostic', async () => {
    const adapter = new PiAdapter({ binary: missingBinary(), agentOptions: VALID_OPTIONS });
    await expect(adapter.prepareRun({
      runId: 'r1',
      prompt: 'hi',
      cwd: '/tmp',
      model: 'deepseek/deepseek-flash',
    })).rejects.toMatchObject({
      code: 'agent-options-invalid',
      diagnostic: {
        code: 'agent-options-invalid',
        field: 'model',
        expected: 'unset',
        actual: 'deepseek/deepseek-flash',
      },
    });
    expect(() => adapter.run({
      runId: 'r1',
      prompt: 'hi',
      cwd: '/tmp',
      model: 'deepseek/deepseek-flash',
    })).toThrow();
  });

  it('maps a missing binary to agent-binary-not-found with the search detail', async () => {
    const binary = missingBinary();
    const adapter = new PiAdapter({ binary, agentOptions: VALID_OPTIONS });
    await expect(adapter.prepareRun()).rejects.toMatchObject({
      code: 'agent-binary-not-found',
      diagnostic: {
        code: 'agent-binary-not-found',
        agentId: 'pi',
        agentName: 'Pi',
        command: binary,
      },
    });
  });

  it('preserves Pi engine/version failure output verbatim in the diagnostic', async () => {
    const message = 'Error: Pi requires Node.js >= 22.19.0 (current: v22.12.0)';
    const binary = writeScript(
      'cli.mjs',
      `console.error(${JSON.stringify(message)}); process.exit(1);`,
    );
    const adapter = new PiAdapter({ binary, agentOptions: VALID_OPTIONS });
    const availability = await adapter.checkAvailability();
    expect(availability).toMatchObject({
      ok: false,
      diagnostic: {
        code: 'agent-version-check-nonzero-exit',
        exitCode: 1,
        stderrExcerpt: message,
      },
    });
    if (!availability.ok) {
      expect(formatAgentPreflightDiagnostic(availability.diagnostic)).toContain(message);
    }
  });

  (process.platform === 'win32' ? it : it.skip)(
    'reports launcher-unsupported with the cli.js remedy for an unresolvable Windows shim',
    async () => {
      const dir = tempDir();
      const shim = join(dir, 'pi.cmd');
      writeFileSync(shim, '@echo off\r\n"node" "%~dp0missing-entry.js" %*\r\n', 'utf8');
      const adapter = new PiAdapter({ binary: shim, agentOptions: VALID_OPTIONS });
      const availability = await adapter.checkAvailability();
      expect(availability).toMatchObject({
        ok: false,
        diagnostic: { code: 'agent-binary-launcher-unsupported' },
      });
      if (!availability.ok) {
        expect(availability.diagnostic.detail).toContain('dist/bundle/cli.js');
        expect(formatAgentPreflightDiagnostic(availability.diagnostic)).toContain('dist/bundle/cli.js');
      }
    },
  );
});

describe('PiAdapter stderr observability', () => {
  it('surfaces the missing-session Pi stderr warning through the runner warn log', async () => {
    const warningLine =
      'Warning: No project session found with id "sess-old" in current directory; creating a new session';
    const events = [
      { type: 'session', version: 3, id: 'sess-warn-1', timestamp: '2026-12-30T05:00:00.000Z', cwd: '/tmp/work' },
      { type: 'message_start', message: { role: 'assistant', content: [] } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'OK' } },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'deepseek',
          model: 'deepseek-flash',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'OK' }],
          usage: { input: 1, output: 1, cacheRead: 0, reasoning: 0, cost: { total: 0 } },
        },
      },
      { type: 'agent_settled', aborted: false },
    ];
    const script = [
      `console.error(${JSON.stringify(warningLine)});`,
      'process.stdin.resume();',
      'process.stdin.on("end", () => {',
      `  for (const line of ${JSON.stringify(events)}) console.log(JSON.stringify(line));`,
      '});',
    ].join('\n');
    const binary = writeScript('cli.mjs', script);
    const cwd = tempDir();
    const adapter = new PiAdapter({ binary, agentOptions: VALID_OPTIONS });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const run = adapter.run({ runId: 'warn-1', prompt: 'hi', cwd });
      const collected = [];
      for await (const event of run.events) collected.push(event);
      expect(await run.waitForExit(5000)).toBe(true);
      expect(collected).toContainEqual({
        type: 'done',
        resumeHandle: 'sess-warn-1',
        terminationReason: 'normal',
      });
      expect(warn).toHaveBeenCalledWith('agent', 'stderr', { line: warningLine });
    } finally {
      warn.mockRestore();
    }
  });
});
