import { describe, expect, it } from 'vitest';
import {
  AGENT_KINDS,
  descriptorFor,
  isAgentKind,
  requireAgentKind,
  unknownAgentKindMessage,
} from '../../../src/agent/registry.js';
import { capabilityForProfile } from '../../../src/agent/capability.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';

describe('agent registry', () => {
  it.each(['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi'] as const)(
    'creates independent %s profile adapters with descriptor capabilities', (kind) => {
      const profile = createDefaultProfileConfig({
        agentKind: kind,
        ...(kind === 'codex' ? { codex: { binaryPath: '/fake/codex' } } : {}),
        accounts: { app: { id: 'fake-app', secret: 'fake-secret', tenant: 'feishu' } },
      });
      profile.agent.binaryPath = '/fake/' + kind;
      if (profile.codex) profile.codex.binaryPath = '/fake/legacy-codex';
      const descriptor = descriptorFor(kind);
      const context = { profile, profileDir: '/fake/profile' };
      const first = descriptor.create(context);
      const second = descriptor.create(context);
      expect(first).not.toBe(second);
      expect(first.id).toBe(kind);
      expect(second.id).toBe(kind);
      expect(capabilityForProfile(profile)).toEqual(descriptor.capability(profile));
    },
  );

  it('lists kinds in registry order with no default', () => {
    expect(AGENT_KINDS).toEqual(['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi']);
    expect(AGENT_KINDS[0]).not.toBe('grok');
  });

  it('looks up descriptors without a claude fallthrough', () => {
    for (const kind of AGENT_KINDS) {
      expect(descriptorFor(kind).kind).toBe(kind);
      expect(descriptorFor(kind).displayName.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['claude', '--resume', 'claude-session'],
    ['codex', 'resume', 'codex-thread'],
    ['kimi', '-S', 'kimi-session'],
    ['grok', '-r', 'grok-session'],
    ['cursor', '--resume', 'cursor-session'],
    ['antigravity', '--conversation', 'antigravity-session'],
    ['devin', '-r', 'devin-session'],
    ['minimax-code', '--session', 'minimax-code-session'],
    ['pi', '--session-id', 'pi-session'],
  ] as const)('keeps %s metadata', (kind, flag, sessionKind) => {
    const descriptor = descriptorFor(kind);
    expect(descriptor.resume.flag).toBe(flag);
    expect(descriptor.sessionKind).toBe(sessionKind);
    expect(
      descriptor.capability({
        permissions: { defaultAccess: 'workspace', maxAccess: 'full' },
      }),
    ).toMatchObject({ agentId: kind, sessionKind });
  });

  it('rejects unknown kinds and lists AGENT_KINDS', () => {
    expect(isAgentKind('nope')).toBe(false);
    expect(() => requireAgentKind('nope')).toThrow(/claude, codex, kimi, grok, cursor, antigravity/);
    expect(unknownAgentKindMessage('nope')).toContain('nope');
  });

  it('exposes Pi metadata, honest runtime access, and no native history', async () => {
    const descriptor = descriptorFor('pi');
    const profile = createDefaultProfileConfig({
      agentKind: 'pi',
      accounts: { app: { id: 'fake-app', secret: 'fake-secret', tenant: 'feishu' } },
      options: { model: 'deepseek/deepseek-flash', thinking: 'max' },
    });
    expect(descriptor).toMatchObject({
      kind: 'pi',
      displayName: 'Pi',
      binaryNames: ['pi'],
      envBinVar: 'LARK_CHANNEL_PI_BIN',
      replyMode: 'final-answer',
      sessionKind: 'pi-session',
      promptInjection: 'append-system-prompt',
      supportsNativeHistory: false,
      requireInstalled: true,
      acceptsImagePaths: false,
      acceptsRawResumeHandle: true,
      detectionOrder: 8,
    });
    expect(descriptor.models.map((model) => model.value)).toEqual(['default']);
    expect(descriptor.resume).toMatchObject({ flag: '--session-id', label: 'session' });
    expect(descriptor.resume.requiresPolicyMatch).toBeUndefined();
    expect(descriptor.resume.note).toContain('跨 cwd');
    expect(descriptor.maxImageAttachments).toBeUndefined();
    expect(descriptor.stderrSignatures).toEqual([]);
    expect(descriptor.runtimeAccess(profile).value).toContain('Pi 无沙箱');
    await expect(descriptor.listResumeHistory({
      profile,
      profileDir: '/fake/profile',
      cwd: '/fake/workspace',
      limit: 10,
    })).resolves.toEqual([]);
  });
  it('builds capability from the descriptor kind', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'kimi',
      accounts: {
        app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' },
      },
    });
    expect(capabilityForProfile(profile).agentId).toBe('kimi');
  });
});
