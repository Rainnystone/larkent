import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL,
  isDefaultModel,
  modelLabel,
  normalizeModelSelection,
  resolveModelArg,
  supportedModels,
} from '../../../src/agent/models.js';

describe('agent model catalog', () => {
  it('offers a distinct catalog per agent kind, each led by the default sentinel', () => {
    const claude = supportedModels('claude');
    const codex = supportedModels('codex');
    expect(claude[0]?.value).toBe(DEFAULT_MODEL);
    expect(codex[0]?.value).toBe(DEFAULT_MODEL);
    expect(claude.map((m) => m.value)).toContain('claude-opus-4-8');
    expect(codex.map((m) => m.value)).toContain('gpt-5-codex');
    expect(claude.map((m) => m.value)).not.toContain('gpt-5-codex');
    const grok = supportedModels('grok');
    expect(grok[0]?.value).toBe(DEFAULT_MODEL);
    expect(grok.map((m) => m.value)).toContain('grok-4.7');
    expect(grok.map((m) => m.value)).not.toContain('grok-build');
    expect(grok.map((m) => m.value)).not.toContain('gpt-5-codex');
    const cursor = supportedModels('cursor');
    expect(cursor[0]?.value).toBe(DEFAULT_MODEL);
    expect(cursor.map((m) => m.value)).toContain('composer-2.5');
    expect(cursor.map((m) => m.value)).not.toContain('gpt-5-codex');
    const antigravity = supportedModels('antigravity');
    expect(antigravity[0]?.value).toBe(DEFAULT_MODEL);
    expect(antigravity.map((m) => m.value)).toContain('claude-sonnet-4-6');
    expect(antigravity.map((m) => m.value)).toContain('gpt-oss-120b-medium');
    expect(antigravity.map((m) => m.value)).not.toContain('gpt-5-codex');
  });

  it('offers only the default sentinel for MiniMax Code', () => {
    // mcode resolves models as provider/model and silently falls back to
    // another model for an unknown id, so the bridge must not offer one.
    expect(supportedModels('minimax-code').map((m) => m.value)).toEqual([DEFAULT_MODEL]);
    expect(normalizeModelSelection('minimax-code', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(resolveModelArg('minimax-code', 'gpt-5-codex')).toBeUndefined();
  });

  it('offers only the default sentinel for Pi because the model lives in agent.options', () => {
    expect(supportedModels('pi').map((m) => m.value)).toEqual([DEFAULT_MODEL]);
    expect(normalizeModelSelection('pi', 'deepseek/deepseek-flash')).toBe(DEFAULT_MODEL);
    expect(resolveModelArg('pi', 'deepseek/deepseek-flash')).toBeUndefined();
  });

  it('treats unset and the default sentinel as "use agent default"', () => {
    expect(isDefaultModel(undefined)).toBe(true);
    expect(isDefaultModel('')).toBe(true);
    expect(isDefaultModel(DEFAULT_MODEL)).toBe(true);
    expect(isDefaultModel('claude-opus-4-8')).toBe(false);
  });

  it('coerces unknown / cross-agent selections back to the default option', () => {
    expect(normalizeModelSelection('claude', 'claude-opus-4-8')).toBe('claude-opus-4-8');
    // A Codex model left over after switching a profile to Claude is invalid.
    expect(normalizeModelSelection('claude', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(normalizeModelSelection('claude', undefined)).toBe(DEFAULT_MODEL);
  });

  it('resolves the --model argument, omitting it for the default', () => {
    expect(resolveModelArg('claude', 'claude-sonnet-5')).toBe('claude-sonnet-5');
    expect(resolveModelArg('claude', DEFAULT_MODEL)).toBeUndefined();
    expect(resolveModelArg('claude', undefined)).toBeUndefined();
    // Cross-agent value → no flag rather than a broken model.
    expect(resolveModelArg('codex', 'claude-opus-4-8')).toBeUndefined();
  });

  it.each(['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
    'preserves an explicit current Codex model %s instead of reverting to the CLI default',
    (model) => {
      expect(normalizeModelSelection('codex', model)).toBe(model);
      expect(resolveModelArg('codex', model)).toBe(model);
      expect(resolveModelArg('claude', model)).toBeUndefined();
    },
  );

  it.each(['opus', 'sonnet', 'haiku', 'fable'])(
    'preserves the selected Claude CLI alias %s through normalization and argv resolution',
    (model) => {
      expect(normalizeModelSelection('claude', model)).toBe(model);
      expect(resolveModelArg('claude', model)).toBe(model);
      expect(resolveModelArg('codex', model)).toBeUndefined();
    },
  );

  it('labels a stored value using the picker option text', () => {
    expect(modelLabel('claude', 'claude-opus-4-8')).toBe('Opus 4.8');
    expect(modelLabel('claude', DEFAULT_MODEL)).toContain('跟随默认');
  });
});
