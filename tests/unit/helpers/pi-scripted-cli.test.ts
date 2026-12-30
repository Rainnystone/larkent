import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiJsonlTranslator } from '../../../src/agent/pi/jsonl.js';
import { resolvePiLaunch } from '../../../src/agent/pi/launch.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import { spawnProcessSync } from '../../../src/platform/spawn.js';
import { installControlledKindCli } from '../../helpers/controlled-kind-cli.js';
import {
  adapterDisplayName,
  defaultBinaryName,
  envBinVarName,
  jsonlScript,
  pinAgentKind,
  pinProfileOptions,
} from '../../helpers/scripted-jsonl-cli.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('Pi scripted CLI helpers', () => {
  it('exposes Pi names, env bin var, options, and shared kind switch', () => {
    expect(pinAgentKind('pi')).toBe('pi');
    expect(defaultBinaryName('pi')).toBe('pi');
    expect(envBinVarName('pi')).toBe('LARK_CHANNEL_PI_BIN');
    expect(adapterDisplayName('pi')).toBe('Pi');
    expect(pinProfileOptions('pi')).toEqual({ model: 'deepseek/deepseek-flash', thinking: 'max' });
    expect(pinProfileOptions('claude')).toEqual({});
  });

  it('emits a realistic Pi stream that the real translator settles as a normal answer', () => {
    const script = jsonlScript('pi', 'success');
    expect(script.lines[0]).toMatchObject({ type: 'session', id: 'PIN_PI_SESSION', cwd: '/tmp' });
    expect(script.lines.at(-1)).toEqual({ type: 'agent_settled', aborted: false });
    const translator = new PiJsonlTranslator();
    const events: AgentEvent[] = [];
    for (const line of script.lines) events.push(...translator.translate(line));
    const visible = events.filter((event) => event.type !== 'liveness');
    expect(visible).toContainEqual({ type: 'system', resumeHandle: 'PIN_PI_SESSION', cwd: '/tmp' });
    expect(visible).toContainEqual({ type: 'system', model: 'deepseek/deepseek-flash' });
    expect(visible).toContainEqual({ type: 'final_text', content: 'PINNED_ANSWER' });
    expect(visible.at(-1)).toEqual({
      type: 'done',
      resumeHandle: 'PIN_PI_SESSION',
      terminationReason: 'normal',
    });
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 0, anomalies: 0 });
    expect(jsonlScript('pi', 'error')).toMatchObject({
      lines: [],
      stderr: 'PINNED_ERROR\n',
      exitCode: 1,
    });
  });

  it('controlled Pi CLI maps the session placeholder and answer while dropping fixture cwd', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-controlled-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fake = await installControlledKindCli(dir, 'pi', 'A');
    await fake.setScript(jsonlScript('pi', 'success'));
    await fake.release();
    const launch = resolvePiLaunch({ binary: fake.path });
    const result = spawnProcessSync(launch.command, [...launch.argsPrefix, '--mode', 'json'], {
      encoding: 'utf8',
      input: 'controlled prompt',
      timeout: 10000,
    });
    expect(result.error).toBeFalsy();
    expect(result.status).toBe(0);
    const translator = new PiJsonlTranslator();
    const events: AgentEvent[] = [];
    for (const line of String(result.stdout).trim().split('\n')) {
      events.push(...translator.translate(JSON.parse(line)));
    }
    const visible = events.filter((event) => event.type !== 'liveness');
    expect(visible).toContainEqual({ type: 'system', resumeHandle: fake.resumeHandle });
    expect(visible).toContainEqual({ type: 'final_text', content: 'ANSWER_A' });
    expect(visible.at(-1)).toEqual({
      type: 'done',
      resumeHandle: fake.resumeHandle,
      terminationReason: 'normal',
    });
    const script = JSON.parse(await readFile(`${fake.path}.script.json`, 'utf8')) as {
      lines: unknown[];
    };
    const serialized = JSON.stringify(script.lines);
    expect(serialized).not.toContain('PIN_PI_SESSION');
    expect(serialized).not.toContain('PINNED_ANSWER');
    expect(serialized).not.toContain('/tmp');
    expect(serialized).toContain(fake.resumeHandle);
  });
});
