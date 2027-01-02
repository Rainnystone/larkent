import { describe, expect, it } from 'vitest';
import {
  accessToClaudePermissionMode,
  clampAccess,
} from '../../../src/config/permissions';
import {
  createDefaultProfileConfig,
  effectiveLarkCliIdentity,
  normalizeProfileConfig,
} from '../../../src/config/profile-schema';
import { getShowToolCalls } from '../../../src/config/schema';

const app = {
  id: 'cli_test',
  secret: '${APP_SECRET}',
  tenant: 'feishu' as const,
};

describe('profile schema', () => {
  it('defaults Claude sandbox to danger-full-access through canonical permissions', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    expect(cfg.schemaVersion).toBe(3);
    expect(cfg.agentKind).toBe('claude');
    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'full',
      maxAccess: 'full',
    });
    expect(cfg.sandbox).toMatchObject({
      default: 'danger-full-access',
      max: 'danger-full-access',
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
  });

  it('defaults Codex sandbox to danger-full-access to match Claude bridge local tool access', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: { app },
      codex: { binaryPath: '/usr/local/bin/codex' },
    });

    expect(cfg.sandbox).toMatchObject({
      default: 'danger-full-access',
      max: 'danger-full-access',
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
  });

  it('defaults deployment mode to team and parses personal', () => {
    const fresh = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app } });
    expect(fresh.mode).toBe('team');

    const personal = createDefaultProfileConfig({ agentKind: 'claude', mode: 'personal', accounts: { app } });
    expect(personal.mode).toBe('personal');

    // Unknown / missing values normalize to team (this fork's open default).
    const legacy = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
    });
    expect(legacy.mode).toBe('team');
    const bogus = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      mode: 'nonsense',
      accounts: { app },
    });
    expect(bogus.mode).toBe('team');
  });

  it('effectiveLarkCliIdentity passes the stored preset through in both modes', () => {
    // Fork behavior: team mode no longer forces bot-only.
    expect(
      effectiveLarkCliIdentity({ mode: 'team', larkCli: { identityPreset: 'user-default' } }),
    ).toBe('user-default');
    expect(
      effectiveLarkCliIdentity({ mode: 'personal', larkCli: { identityPreset: 'user-default' } }),
    ).toBe('user-default');
    expect(
      effectiveLarkCliIdentity({ mode: 'team', larkCli: { identityPreset: 'bot-only' } }),
    ).toBe('bot-only');
  });

  it('hard-errors unknown agentKind and lists the registry kinds', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'nope',
        accounts: { app },
      }),
    ).toThrow(/unknown agent kind: nope.*claude, codex, kimi, grok, cursor/);
  });

  it('requires codex configuration when agentKind is codex', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'codex',
        accounts: { app },
      }),
    ).toThrow(/codex/i);
  });

  it('rejects sandbox defaults that exceed max capability as a permission error', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        sandbox: {
          defaultMode: 'workspace-write',
          maxMode: 'read-only',
        },
      }),
    ).toThrow(/permission/i);
  });

  it('keeps access at profile top level without legacy open semantics', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      preferences: {
        messageReply: 'markdown',
      },
      access: {
        allowedUsers: [],
        allowedChats: [],
        admins: [],
      },
    });

    expect(cfg.preferences).not.toHaveProperty('access');
    expect(JSON.stringify(cfg)).not.toMatch(/access\.semantics|legacy-open|explicit/);
    expect(cfg.access).toEqual({
      allowedUsers: [],
      allowedChats: [],
      admins: [],
      requireMentionInGroup: true,
    });
  });

  it('hides tool-call chatter unless the operator explicitly enables it', () => {
    expect(
      getShowToolCalls({
        accounts: { app: { id: 'cli_test', secret: 'x', tenant: 'feishu' } },
      }),
    ).toBe(false);
    expect(
      getShowToolCalls({
        accounts: { app: { id: 'cli_test', secret: 'x', tenant: 'feishu' } },
        preferences: { showToolCalls: false },
      }),
    ).toBe(false);
    expect(
      getShowToolCalls({
        accounts: { app: { id: 'cli_test', secret: 'x', tenant: 'feishu' } },
        preferences: { showToolCalls: true },
      }),
    ).toBe(true);
  });

  it('drops invalid legacy message reply values instead of blocking config load', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      preferences: {
        messageReply: 'plain-text',
        showToolCalls: false,
      } as never,
    });

    expect(cfg.preferences).toEqual({
      showToolCalls: false,
    });
  });

  it('normalizes workspaces to a default working directory only', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    expect(cfg.workspaces).toEqual({});
  });

  it('defaults lark-cli identity to user-default without legacy global source fields', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    // Fork default: user-default (bot identity remains the no-auth fallback).
    expect(cfg.larkCli).toEqual({ identityPreset: 'user-default' });
    expect(cfg.larkCli).not.toHaveProperty('configSource');
    expect(cfg.larkCli).not.toHaveProperty('workspaceMode');
  });

  it('normalizes lark-cli user identity import state without preserving invalid fields', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      larkCli: {
        identityPreset: 'user-default',
        configSource: 'legacy-global',
        workspaceMode: 'shared',
        localUserImport: {
          status: 'imported',
          attemptedAt: '2026-06-04T01:02:03.000Z',
          importedAt: '2026-06-04T01:03:03.000Z',
          reason: 'same-app-local-user',
          token: 'must-not-survive',
        },
      },
    });

    expect(cfg.larkCli).toEqual({
      identityPreset: 'user-default',
      localUserImport: {
        status: 'imported',
        attemptedAt: '2026-06-04T01:02:03.000Z',
        importedAt: '2026-06-04T01:03:03.000Z',
        reason: 'same-app-local-user',
      },
    });
    expect(JSON.stringify(cfg.larkCli)).not.toContain('legacy-global');
    expect(JSON.stringify(cfg.larkCli)).not.toContain('workspaceMode');
    expect(JSON.stringify(cfg.larkCli)).not.toContain('token');
  });

  it('tolerates legacy workspace root fields without preserving them', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      workspaces: {
        default: '/repo',
        trusted: ['/repo'],
        trustedRoots: ['/repo'],
        defaultWorkspaces: ['/repo'],
        riskFlags: ['legacy-home'],
      },
    });

    expect(cfg.workspaces).toEqual({ default: '/repo' });
  });

  it('drops comment config while tolerating legacy comment fields', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      comments: {
        enabled: false,
        allowUsers: ['ou-user'],
        allowGroups: ['oc-chat'],
        allowlist: {
          docs: ['doc-b', 'doc-a', 'doc-a'],
          wikiSpaces: ['space-a'],
          folders: ['folder-a'],
        },
        bindings: {
          'doc-a': { workspace: '/repo/a', readOnly: true },
        },
        workspace: '/repo/comment',
        rateLimit: {
          perOperatorPerMin: 7,
          perDocPerMin: 13,
        },
      },
    });

    expect(cfg.comments).not.toHaveProperty('enabled');
    expect(cfg.comments).not.toHaveProperty('allowlist');
    expect(cfg.comments).not.toHaveProperty('allowUsers');
    expect(cfg.comments).not.toHaveProperty('allowGroups');
    expect(cfg.comments).not.toHaveProperty('allowedDocuments');
    expect(cfg.comments).not.toHaveProperty('bindings');
    expect(cfg.comments).not.toHaveProperty('workspace');
    expect(cfg.comments).not.toHaveProperty('rateLimit');
    expect(cfg.comments).toEqual({});
  });

  it('does not enable comment rate limits by default', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    expect(cfg.comments).toEqual({});
  });

  it('seeds attachment limits from the runtime policy', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    expect(cfg.attachments).toMatchObject({
      maxCount: 10,
      maxBytes: 100 * 1024 * 1024,
      maxFileBytes: 25 * 1024 * 1024,
      imageMaxBytes: 25 * 1024 * 1024,
    });
  });

  it('keeps legacy Codex binary metadata and user-home defaults without keeping public flags', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'codex',
      accounts: { app },
      codex: {
        binaryPath: '/usr/local/bin/codex',
        realpath: '/opt/codex/bin/codex',
        version: 'codex 1.2.3',
        sha256: 'abc123',
        owner: 501,
        mode: 0o755,
        flags: ['--sandbox', 'workspace-write'],
      },
    });

    expect(cfg.codex).toMatchObject({
      binaryPath: '/usr/local/bin/codex',
      realpath: '/opt/codex/bin/codex',
      version: 'codex 1.2.3',
      sha256: 'abc123',
      owner: 501,
      mode: 0o755,
      inheritCodexHome: true,
      ignoreUserConfig: false,
      ignoreRules: true,
    });
    expect(cfg.codex).not.toHaveProperty('flags');
  });

  it('preserves explicit Codex home isolation when configured', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'codex',
      accounts: { app },
      codex: {
        binaryPath: '/usr/local/bin/codex',
        inheritCodexHome: false,
      },
    });

    expect(cfg.codex?.inheritCodexHome).toBe(false);
  });

  it('defaults Claude permissions to full/full and derives legacy sandbox for runtime compatibility', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'full',
      maxAccess: 'full',
    });
    expect(cfg.sandbox).toMatchObject({
      default: 'danger-full-access',
      max: 'danger-full-access',
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
  });

  it('keeps agent.options through createDefault and v3 normalize', () => {
    const created = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app },
      options: { permissionMode: 'acceptEdits' },
    });
    expect(created.agent.options).toEqual({ permissionMode: 'acceptEdits' });

    const roundTrip = normalizeProfileConfig(created);
    expect(roundTrip.agent.options).toEqual({ permissionMode: 'acceptEdits' });

    const loaded = normalizeProfileConfig({
      schemaVersion: 3,
      agent: { kind: 'cursor', options: { sandbox: 'read-only' } },
      agentKind: 'cursor',
      accounts: { app },
    });
    expect(loaded.agent.options).toEqual({ sandbox: 'read-only' });

    const antigravity = normalizeProfileConfig({
      schemaVersion: 3,
      agent: { kind: 'antigravity', options: { printTimeout: '15m' } },
      agentKind: 'antigravity',
      accounts: { app },
    });
    expect(antigravity.agent.options).toEqual({ printTimeout: '15m' });
    expect(
      normalizeProfileConfig({
        schemaVersion: 3,
        agent: { kind: 'antigravity', options: { printTimeout: '0s' } },
        agentKind: 'antigravity',
        accounts: { app },
      }).agent.options,
    ).toEqual({ printTimeout: '0s' });
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 3,
        agent: { kind: 'antigravity', options: { printTimeout: 'nope' } },
        agentKind: 'antigravity',
        accounts: { app },
      }),
    ).toThrow(/invalid antigravity agent option printTimeout/);
  });

  it('validates Pi agent.options strictly while allowing optionless profile creation', () => {
    const defaults = createDefaultProfileConfig({
      agentKind: 'pi',
      accounts: { app },
    });
    expect(defaults.agent.kind).toBe('pi');
    expect(defaults.agent.options).toBeUndefined();

    const created = createDefaultProfileConfig({
      agentKind: 'pi',
      accounts: { app },
      options: { model: 'deepseek/deepseek-flash', thinking: 'max' },
    });
    expect(created.agent.options).toEqual({
      model: 'deepseek/deepseek-flash',
      thinking: 'max',
    });
    const roundTrip = normalizeProfileConfig(created);
    expect(roundTrip.agent.options).toEqual({
      model: 'deepseek/deepseek-flash',
      thinking: 'max',
    });
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 3,
        agent: { kind: 'pi', options: { model: 'deepseek-flash' } },
        agentKind: 'pi',
        accounts: { app },
      }),
    ).toThrow(/invalid pi agent option model/);
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 3,
        agent: { kind: 'pi', options: { thinking: 'turbo' } },
        agentKind: 'pi',
        accounts: { app },
      }),
    ).toThrow(/invalid pi agent option thinking/);
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 3,
        agent: { kind: 'pi', options: { permission: 'full' } },
        agentKind: 'pi',
        accounts: { app },
      }),
    ).toThrow(/unknown pi agent option: permission/);
  });
  it('aligns Codex history with agent.binaryPath when the two fields disagree', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 3,
      agent: { kind: 'codex', binaryPath: '/opt/pinned/codex-a' },
      agentKind: 'codex',
      accounts: { app },
      codex: { binaryPath: '/opt/pinned/codex-b', inheritCodexHome: true },
    });
    expect(cfg.agent.binaryPath).toBe('/opt/pinned/codex-a');
    expect(cfg.codex?.binaryPath).toBe('/opt/pinned/codex-a');
  });

  it('defaults Codex permissions to full/full and derives danger-full-access for Codex runtime', () => {
    const cfg = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: { app },
      codex: { binaryPath: '/usr/local/bin/codex' },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'full',
      maxAccess: 'full',
    });
    expect(cfg.sandbox).toMatchObject({
      default: 'danger-full-access',
      max: 'danger-full-access',
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
  });

  it('maps legacy sandbox aliases into canonical permissions when permissions are absent', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      sandbox: {
        defaultMode: 'read-only',
        maxMode: 'workspace-write',
      },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'read-only',
      maxAccess: 'workspace',
    });
    expect(cfg.sandbox).toMatchObject({
      defaultMode: 'read-only',
      maxMode: 'workspace-write',
    });
  });

  it('lets canonical permissions win over stale legacy sandbox fields', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'codex',
      accounts: { app },
      codex: { binaryPath: '/usr/local/bin/codex' },
      permissions: {
        defaultAccess: 'workspace',
        maxAccess: 'workspace',
      },
      sandbox: {
        defaultMode: 'danger-full-access',
        maxMode: 'danger-full-access',
      },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'workspace',
      maxAccess: 'workspace',
    });
    expect(cfg.sandbox).toMatchObject({
      defaultMode: 'workspace-write',
      maxMode: 'workspace-write',
    });
  });

  it('rejects permission defaults that exceed max access', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        permissions: {
          defaultAccess: 'full',
          maxAccess: 'workspace',
        },
      }),
    ).toThrow(/permission/i);
  });

  it('uses Claude permissionMode override when deriving Claude runtime permissions', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      permissions: {
        defaultAccess: 'full',
        maxAccess: 'full',
        claude: {
          permissionMode: 'default',
        },
      },
    });

    expect(accessToClaudePermissionMode('full', cfg.permissions)).toBe('default');
  });

  it('clamps access by both profile and capability maximums', () => {
    expect(clampAccess('full', 'workspace', 'full')).toBe('workspace');
    expect(clampAccess('workspace', 'full', 'read-only')).toBe('read-only');
    expect(clampAccess('read-only', 'full', 'full')).toBe('read-only');
  });

  it('keeps legacy sandbox access when canonical permissions only set Claude override', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      sandbox: {
        defaultMode: 'read-only',
        maxMode: 'read-only',
      },
      permissions: {
        claude: {
          permissionMode: 'plan',
        },
      },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'read-only',
      maxAccess: 'read-only',
      claude: {
        permissionMode: 'plan',
      },
    });
  });

  it('rejects Claude permission overrides wider than max access', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        permissions: {
          maxAccess: 'read-only',
          claude: {
            permissionMode: 'bypassPermissions',
          },
        },
      }),
    ).toThrow(/permission/i);
  });

  it('does not let Claude override exceed the current access at runtime mapping time', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      permissions: {
        defaultAccess: 'read-only',
        maxAccess: 'full',
        claude: {
          permissionMode: 'bypassPermissions',
        },
      },
    });

    expect(accessToClaudePermissionMode('read-only', cfg.permissions)).toBe('plan');
  });

  it('rejects array-shaped permissions config', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        permissions: [],
      }),
    ).toThrow(/permission/i);
  });

  it('rejects array-shaped sandbox config', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        sandbox: [],
      }),
    ).toThrow(/sandbox/i);
  });

  it('rejects array-shaped Claude permissions config', () => {
    expect(() =>
      normalizeProfileConfig({
        schemaVersion: 2,
        agentKind: 'claude',
        accounts: { app },
        permissions: {
          claude: [],
        },
      }),
    ).toThrow(/permission/i);
  });

  it('does not raise legacy default access when only canonical max access is explicit', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      sandbox: {
        defaultMode: 'read-only',
        maxMode: 'danger-full-access',
      },
      permissions: {
        maxAccess: 'workspace',
      },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'read-only',
      maxAccess: 'workspace',
    });
  });

  it('clamps default access from full defaults when only canonical max access is explicit', () => {
    const cfg = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app },
      permissions: {
        maxAccess: 'workspace',
      },
    });

    expect(cfg.permissions).toMatchObject({
      defaultAccess: 'workspace',
      maxAccess: 'workspace',
    });
  });

  it('strips the six legacy reliability flags and the leftover notice toggle', () => {
    const fresh = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app } });
    expect(fresh.reliability).toBeUndefined();
    const onlyLegacy = normalizeProfileConfig({
      schemaVersion: 3,
      agentKind: 'claude',
      accounts: { app },
      reliability: {
        lostMessage: false,
        shortGapScan: true,
        runOutcome: false,
        cliSignatures: false,
        journal: false,
        journalRecover: false,
      },
    });
    expect(onlyLegacy.reliability).toBeUndefined();
  });

  it('strips reliability.notice so old profiles load and save without the toggle', () => {
    const stripped = normalizeProfileConfig({
      schemaVersion: 3,
      agentKind: 'claude',
      accounts: { app },
      reliability: {
        notice: true,
        lostMessage: false,
        shortGapScan: true,
        runOutcome: false,
        cliSignatures: false,
        journal: false,
        journalRecover: false,
      },
    });
    expect(stripped.reliability).toBeUndefined();
    const off = normalizeProfileConfig({
      schemaVersion: 3,
      agentKind: 'claude',
      accounts: { app },
      reliability: { notice: false },
    });
    expect(off.reliability).toBeUndefined();
  });
});
