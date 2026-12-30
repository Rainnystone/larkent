import { describe, expect, it } from 'vitest';
import { buildPiArgs } from '../../../src/agent/pi/argv.js';
import {
  PI_OPTIONS_PASTE_HINT,
  PiAgentOptionsError,
  mapPiEffectiveAccess,
  parsePiAgentOptions,
  piAccessStatus,
  piAgentOptionsSchema,
  piPolicyInputs,
  piToolsForAccess,
  preferencesModelIssue,
  requiredPiOptionsDiagnosticFields,
  runModelIssue,
} from '../../../src/agent/pi/options.js';

describe('pi agent options', () => {
  it('accepts the documented profile options and rejects anything else', () => {
    expect(piAgentOptionsSchema.parse({
      model: 'deepseek/deepseek-flash',
      thinking: 'max',
    })).toEqual({
      model: 'deepseek/deepseek-flash',
      thinking: 'max',
    });
    expect(piAgentOptionsSchema.parse({})).toEqual({});
    expect(() => piAgentOptionsSchema.parse({ unknown: 1 })).toThrow(/unknown pi agent option: unknown/);
    expect(() => piAgentOptionsSchema.parse({ access: 'full' })).toThrow(/unknown pi agent option: access/);
    expect(() => piAgentOptionsSchema.parse({ provider: 'deepseek' })).toThrow(/unknown pi agent option: provider/);
    expect(() => piAgentOptionsSchema.parse({ model: 'deepseek-flash' })).toThrow(/invalid pi agent option model/);
    expect(() => piAgentOptionsSchema.parse({ model: 'deepseek/deepseek flash' })).toThrow(/invalid pi agent option model/);
    expect(() => piAgentOptionsSchema.parse({ model: 'deepseek/deepseek-flash:max' })).toThrow(/invalid pi agent option model/);
    expect(() => piAgentOptionsSchema.parse({ model: ' deepseek/deepseek-flash ' })).toThrow(/invalid pi agent option model/);
    expect(() => piAgentOptionsSchema.parse({ model: 42 })).toThrow(/invalid pi agent option model/);
    expect(() => piAgentOptionsSchema.parse({ thinking: 'turbo' })).toThrow(/invalid pi agent option thinking/);
    expect(() => piAgentOptionsSchema.parse({ thinking: 3 })).toThrow(/invalid pi agent option thinking/);
  });

  it('tolerates the per-run policy bag without treating it as profile options', () => {
    expect(parsePiAgentOptions({
      access: 'workspace',
      permissionMode: 'acceptEdits',
      sandbox: 'workspace-write',
      runId: 'run-1',
    }, false)).toEqual({ access: 'workspace' });
    expect(() => parsePiAgentOptions({ access: 'root' }, false)).toThrow(/invalid pi agent option access/);
  });

  it('reports both missing required options with a paste-ready snippet', () => {
    expect(PI_OPTIONS_PASTE_HINT).toContain('请在 profile 的 "agent" 对象内补上');
    expect(PI_OPTIONS_PASTE_HINT).toContain(
      '"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }',
    );
    expect(PI_OPTIONS_PASTE_HINT).not.toContain('"agent.options":');
    const missing = requiredPiOptionsDiagnosticFields({});
    expect(missing.map((issue) => issue.field)).toEqual([
      'agent.options.model',
      'agent.options.thinking',
    ]);
    expect(missing[0]).toMatchObject({
      field: 'agent.options.model',
      expected: 'provider/model',
      actual: 'missing',
    });
    expect(missing[1]).toMatchObject({
      field: 'agent.options.thinking',
      expected: 'off|minimal|low|medium|high|xhigh|max',
      actual: 'missing',
    });
    expect(missing[0]?.detail).toContain(PI_OPTIONS_PASTE_HINT);
    expect(missing[1]?.detail).toContain(PI_OPTIONS_PASTE_HINT);
    expect(requiredPiOptionsDiagnosticFields({ model: 'deepseek/deepseek-flash' })).toHaveLength(1);
    expect(requiredPiOptionsDiagnosticFields({ thinking: 'max' })).toHaveLength(1);
    expect(requiredPiOptionsDiagnosticFields({
      model: 'deepseek/deepseek-flash',
      thinking: 'max',
    })).toEqual([]);
  });

  it('throws structured preflight diagnostics for invalid stored options', () => {
    const cases: Array<{
      options: unknown;
      field: string;
      expected: string;
      actual: string;
    }> = [
      {
        options: { model: 'deepseek-flash' },
        field: 'agent.options.model',
        expected: 'provider/id',
        actual: 'deepseek-flash',
      },
      {
        options: { thinking: 'turbo' },
        field: 'agent.options.thinking',
        expected: 'off|minimal|low|medium|high|xhigh|max',
        actual: 'turbo',
      },
      {
        options: { permission: 'full' },
        field: 'agent.options',
        expected: 'model|thinking',
        actual: 'permission',
      },
    ];
    for (const item of cases) {
      let caught: unknown;
      try {
        piAgentOptionsSchema.parse(item.options);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PiAgentOptionsError);
      const diagnostic = (caught as PiAgentOptionsError).diagnostic;
      expect(diagnostic).toMatchObject({
        code: 'agent-options-invalid',
        agentId: 'pi',
        agentName: 'Pi',
        field: item.field,
        expected: item.expected,
        actual: item.actual,
      });
      expect(diagnostic.detail).toContain('"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }');
    }
  });

  it('rejects a non-default preferences.model instead of silently ignoring it', () => {
    expect(preferencesModelIssue('deepseek/deepseek-flash')).toMatchObject({
      field: 'preferences.model',
      expected: 'default',
      actual: 'deepseek/deepseek-flash',
    });
    expect(preferencesModelIssue('deepseek/deepseek-flash').detail).toMatch(/agent\.options\.model/);
  });

  it('diagnoses run-level model overrides separately from preferences.model', () => {
    expect(runModelIssue('deepseek/deepseek-flash')).toMatchObject({
      field: 'model',
      expected: 'unset',
      actual: 'deepseek/deepseek-flash',
    });
    expect(runModelIssue('deepseek/deepseek-flash').detail).toMatch(/agent\.options\.model/);
  });

  it('maps all three access levels without inventing extra options', () => {
    expect(mapPiEffectiveAccess('read-only')).toEqual({ access: 'read-only' });
    expect(mapPiEffectiveAccess('workspace')).toEqual({ access: 'workspace' });
    expect(mapPiEffectiveAccess('full')).toEqual({ access: 'full' });
  });

  it('keeps the policy fingerprint inputs empty', () => {
    expect(piPolicyInputs({})).toEqual({});
    expect(piPolicyInputs({ model: 'deepseek/deepseek-flash', thinking: 'max' })).toEqual({});
    expect(piPolicyInputs({ access: 'workspace' })).toEqual({});
  });

  it('maps access to Pi tool whitelists and disables extensions and MCP outside full', () => {
    expect(piToolsForAccess('read-only')).toEqual(['read', 'grep', 'find', 'ls']);
    expect(piToolsForAccess('workspace')).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write']);
    expect(piToolsForAccess('full')).toBeUndefined();
  });

  it('states the runtime access honestly, including the lack of a sandbox', () => {
    expect(piAccessStatus('read-only')).toContain('--tools read,grep,find,ls');
    expect(piAccessStatus('read-only')).toMatch(/无沙箱/);
    expect(piAccessStatus('workspace')).toContain('--tools read,grep,find,ls,edit,write');
    expect(piAccessStatus('workspace')).toMatch(/无沙箱/);
    expect(piAccessStatus('full')).toMatch(/无沙箱/);
    expect(piAccessStatus('full')).toMatch(/默认工具/);
  });
});

describe('buildPiArgs', () => {
  const base = {
    model: 'deepseek/deepseek-flash',
    thinking: 'max' as const,
    systemPromptFile: '/tmp/lark-pi-xyz/append-system-prompt.md',
    access: 'read-only' as const,
  };

  it('builds the reviewed argv order for read-only with no positional prompt and no -p', () => {
    expect(buildPiArgs(base)).toEqual([
      '--mode', 'json',
      '--model', 'deepseek/deepseek-flash',
      '--thinking', 'max',
      '--append-system-prompt', '/tmp/lark-pi-xyz/append-system-prompt.md',
      '--no-approve',
      '--offline',
      '--tools', 'read,grep,find,ls',
      '--no-extensions',
      '--no-mcp',
    ]);
    expect(buildPiArgs(base)).not.toContain('-p');
    expect(buildPiArgs(base)).not.toContain('--print');
  });

  it('adds --session-id only for resume and omits tool flags for full access', () => {
    expect(buildPiArgs({ ...base, access: 'full' })).toEqual([
      '--mode', 'json',
      '--model', 'deepseek/deepseek-flash',
      '--thinking', 'max',
      '--append-system-prompt', '/tmp/lark-pi-xyz/append-system-prompt.md',
      '--no-approve',
      '--offline',
    ]);
    expect(buildPiArgs({ ...base, access: 'workspace', sessionId: 'sess-1' })).toEqual([
      '--mode', 'json',
      '--model', 'deepseek/deepseek-flash',
      '--thinking', 'max',
      '--append-system-prompt', '/tmp/lark-pi-xyz/append-system-prompt.md',
      '--no-approve',
      '--offline',
      '--session-id', 'sess-1',
      '--tools', 'read,grep,find,ls,edit,write',
      '--no-extensions',
      '--no-mcp',
    ]);
  });
});
