import { describe, expect, it } from 'vitest';
import { mergeAgentOptions } from '../../../src/agent/types.js';
import { MinimaxCodeAdapter } from '../../../src/agent/minimax-code/adapter.js';
import { buildMinimaxCodeArgs, MAX_MINIMAX_CODE_FILES } from '../../../src/agent/minimax-code/argv.js';
import {
  mapMinimaxCodeEffectiveAccess,
  minimaxCodeAccessStatus,
  minimaxCodeAgentOptionsSchema,
  minimaxCodePolicyInputs,
  parseMinimaxCodeAgentOptions,
  resolveMinimaxCodePermission,
} from '../../../src/agent/minimax-code/options.js';

describe('minimax-code agent options', () => {
  it('accepts the documented profile options and rejects anything else', () => {
    expect(minimaxCodeAgentOptionsSchema.parse({
      permission: 'smart',
      ptc: true,
      promptMode: 'coding',
      effort: 'high',
      maxSteps: 12,
      timeout: '2m',
    })).toEqual({
      permission: 'smart',
      ptc: true,
      promptMode: 'coding',
      effort: 'high',
      maxSteps: 12,
      timeout: '2m',
    });
    expect(() => minimaxCodeAgentOptionsSchema.parse({ unknown: 1 })).toThrow(/unknown minimax-code agent option: unknown/);
    expect(() => minimaxCodeAgentOptionsSchema.parse({ access: 'full' })).toThrow(/unknown minimax-code agent option: access/);
    expect(() => minimaxCodeAgentOptionsSchema.parse({ permission: 'ask' })).toThrow(/invalid minimax-code agent option permission/);
    expect(() => minimaxCodeAgentOptionsSchema.parse({ promptMode: 'chat' })).toThrow(/invalid minimax-code agent option promptMode/);
    expect(() => minimaxCodeAgentOptionsSchema.parse({ maxSteps: 0 })).toThrow(/invalid minimax-code agent option maxSteps/);
    expect(() => minimaxCodeAgentOptionsSchema.parse({ timeout: ' ' })).toThrow(/invalid minimax-code agent option timeout/);
  });

  it('tolerates the per-run policy bag without treating it as profile options', () => {
    expect(parseMinimaxCodeAgentOptions({
      access: 'workspace',
      unsupported: 'read-only',
      permissionMode: 'acceptEdits',
      sandbox: 'workspace-write',
      runId: 'run-1',
    }, false)).toEqual({ access: 'workspace', unsupported: 'read-only' });
  });

  it('maps the three bridge access levels without inventing a permission', () => {
    expect(mapMinimaxCodeEffectiveAccess('read-only')).toEqual({
      access: 'read-only',
      unsupported: 'read-only',
    });
    expect(mapMinimaxCodeEffectiveAccess('workspace')).toEqual({ access: 'workspace' });
    expect(mapMinimaxCodeEffectiveAccess('full')).toEqual({ access: 'full' });
  });

  it('resolves the permission flag from an explicit option, then the policy default', () => {
    expect(resolveMinimaxCodePermission({ permission: 'smart' })).toBe('smart');
    expect(resolveMinimaxCodePermission({ access: 'workspace' })).toBe('full');
    expect(resolveMinimaxCodePermission({})).toBe('full');
  });

  it('keeps an explicit profile permission over the policy-mapped run options', () => {
    // The executor merges mapEffectiveAccess() over the profile options, so a
    // mapped permission would make agent.options.permission unreachable.
    const runOptions = mergeAgentOptions(mapMinimaxCodeEffectiveAccess('workspace'), {
      permissionMode: undefined,
      sandbox: undefined,
    });
    const merged = mergeAgentOptions({ permission: 'smart' }, runOptions);
    expect(resolveMinimaxCodePermission(parseMinimaxCodeAgentOptions(merged, false))).toBe('smart');
  });

  it('feeds only the resume-affecting inputs that are actually set into the policy fingerprint', () => {
    // An unset option must not move the fingerprint: with no agent options
    // every non-Codex kind keeps the one shared policy fingerprint.
    expect(minimaxCodePolicyInputs({})).toEqual({});
    expect(minimaxCodePolicyInputs({ ptc: false })).toEqual({});
    expect(minimaxCodePolicyInputs({ promptMode: 'work', permission: 'off', ptc: true })).toEqual({
      promptMode: 'work',
      permission: 'off',
      ptc: true,
    });
  });

  it('states the runtime access honestly for every level', () => {
    expect(minimaxCodeAccessStatus('read-only')).toMatch(/unsupported/);
    expect(minimaxCodeAccessStatus('workspace')).toMatch(/--permission full/);
    expect(minimaxCodeAccessStatus('full')).toMatch(/--permission full/);
  });
});

describe('buildMinimaxCodeArgs', () => {
  const base = {
    cwd: '/workspace',
    systemPrompt: 'SYSTEM',
    permission: 'full' as const,
  };

  it('builds the headless stream-json invocation with the prompt on stdin', () => {
    expect(buildMinimaxCodeArgs(base)).toEqual([
      'exec',
      '--output-format',
      'stream-json',
      '--permission',
      'full',
      '--no-ptc',
      '--cwd',
      '/workspace',
      '--append-system-prompt',
      'SYSTEM',
      '--input',
      '-',
    ]);
  });

  it('keeps --input - last so the prompt always arrives on stdin', () => {
    const argv = buildMinimaxCodeArgs({
      ...base,
      sessionId: 'mvs_1',
      model: 'minimax/MiniMax-M4',
      promptMode: 'coding',
      effort: 'high',
      maxSteps: 5,
      timeout: '90s',
      files: ['/tmp/a.png', '/tmp/b.png'],
      ptc: true,
    });
    expect(argv.at(-2)).toBe('--input');
    expect(argv.at(-1)).toBe('-');
    expect(argv).toContain('--ptc');
    expect(argv).not.toContain('--no-ptc');
    expect(argv.slice(argv.indexOf('--session'), argv.indexOf('--session') + 2)).toEqual(['--session', 'mvs_1']);
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2)).toEqual(['--model', 'minimax/MiniMax-M4']);
    expect(argv.slice(argv.indexOf('--prompt-mode'), argv.indexOf('--prompt-mode') + 2)).toEqual(['--prompt-mode', 'coding']);
    expect(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(argv.slice(argv.indexOf('--max-steps'), argv.indexOf('--max-steps') + 2)).toEqual(['--max-steps', '5']);
    expect(argv.slice(argv.indexOf('--timeout'), argv.indexOf('--timeout') + 2)).toEqual(['--timeout', '90s']);
    expect(argv.filter((arg) => arg === '--file')).toHaveLength(2);
  });
});

describe('MinimaxCodeAdapter access refusal', () => {
  const readOnly = { access: 'read-only', unsupported: 'read-only' } as const;

  it('refuses a read-only run before spawning anything', async () => {
    const adapter = new MinimaxCodeAdapter({ binary: '/nonexistent/mcode' });
    await expect(adapter.prepareRun({
      runId: 'run-1',
      prompt: 'hello',
      cwd: '/workspace',
      agentOptions: readOnly,
    })).rejects.toThrow(/read-only/);
  });

  it('refuses with an identifiable diagnostic instead of a bare error', async () => {
    const adapter = new MinimaxCodeAdapter({ binary: '/nonexistent/mcode' });
    await expect(adapter.prepareRun({
      runId: 'run-1',
      prompt: 'hello',
      cwd: '/workspace',
      agentOptions: readOnly,
    })).rejects.toMatchObject({
      code: 'agent-access-unsupported',
      diagnostic: {
        code: 'agent-access-unsupported',
        agentId: 'minimax-code',
        agentName: 'MiniMax Code',
        field: 'permissions.defaultAccess',
        actual: 'read-only',
      },
    });
  });

  it('refuses a read-only run in run() as well', () => {
    const adapter = new MinimaxCodeAdapter({ binary: '/nonexistent/mcode' });
    expect(() => adapter.run({
      runId: 'run-1',
      prompt: 'hello',
      cwd: '/workspace',
      agentOptions: readOnly,
    })).toThrow(/read-only/);
  });

  it('caps --file attachments at the mcode limit', () => {
    // mcode 0.8.3 rejects the 21st --file: "You can attach up to 20 files."
    expect(MAX_MINIMAX_CODE_FILES).toBe(20);
  });

  it('refuses more attachments than mcode exec accepts', () => {
    const adapter = new MinimaxCodeAdapter({ binary: '/nonexistent/mcode' });
    const images = Array.from({ length: MAX_MINIMAX_CODE_FILES + 1 }, (_, index) => `/tmp/image-${index}.png`);
    expect(() => adapter.run({
      runId: 'run-1',
      prompt: 'hello',
      cwd: '/workspace',
      images,
    })).toThrow(/--file/);
  });
});
