import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LIST_AUTH_SCOPES,
  PULL_AUTH_SCOPES,
  authPromptStatus,
  classifyChatFailure,
  loginWarningNotice,
  nextAfterAuthorization,
  planPullFollowUp,
  reauthPromptScopes,
} from '../../../web/src/views/user-auth-flow';

describe('console user authorization flow', () => {
  it('keeps distinct minimal scope sets for the list and pull entries', () => {
    expect(LIST_AUTH_SCOPES).toEqual(['im:chat:read']);
    expect(PULL_AUTH_SCOPES).toEqual(['im:chat:read', 'im:chat.members:write_only']);
    expect(reauthPromptScopes(null)).toEqual(LIST_AUTH_SCOPES);
    expect(reauthPromptScopes('oc_1')).toEqual(PULL_AUTH_SCOPES);
  });

  it('maps a pull scope gap to incremental authorization carrying the pending chat', () => {
    const follow = planPullFollowUp(
      {
        ok: false,
        pending: false,
        needAuth: true,
        reason: 'scope',
        message: '拉bot进群需要额外授权（添加群成员）',
      },
      'oc_1',
    );
    expect(follow).toEqual({
      kind: 'authorize-scope',
      chatId: 'oc_1',
      scopes: PULL_AUTH_SCOPES,
      message: '拉bot进群需要额外授权（添加群成员）',
    });
    expect(planPullFollowUp({ ok: false, pending: false, needAuth: true, reason: 'scope' }, 'oc_1')).toEqual({
      kind: 'authorize-scope',
      chatId: 'oc_1',
      scopes: PULL_AUTH_SCOPES,
      message: '拉bot进群需要额外授权（添加群成员）',
    });
  });

  it('starts authorization for a never-authorized pull without calling it reauth', () => {
    expect(
      planPullFollowUp({ ok: false, pending: false, needAuth: true, message: '需要先完成飞书用户身份授权' }, 'oc_9'),
    ).toEqual({
      kind: 'authorize-scope',
      chatId: 'oc_9',
      scopes: PULL_AUTH_SCOPES,
      message: '需要先完成飞书用户身份授权',
    });
  });

  it('maps a pull reauth failure to the re-authorization prompt without starting a device flow', () => {
    const follow = planPullFollowUp(
      {
        ok: false,
        pending: false,
        needAuth: true,
        reason: 'reauth',
        message: '飞书授权已过期或被撤销，请重新授权',
      },
      'oc_2',
    );
    expect(follow).toEqual({
      kind: 'reauth-prompt',
      chatId: 'oc_2',
      message: '飞书授权已过期或被撤销，请重新授权',
    });
    expect(follow).not.toHaveProperty('scopes');
  });

  it('keeps ordinary pull failures ordinary', () => {
    expect(planPullFollowUp({ ok: false, pending: false, message: '把 bot 拉进群失败：network' }, 'oc_1')).toEqual({
      kind: 'error',
      message: '把 bot 拉进群失败：network',
    });
    expect(planPullFollowUp({ ok: true, pending: true, message: '已发送，等待群主/管理员通过' }, 'oc_1')).toEqual({
      kind: 'pending',
    });
    expect(planPullFollowUp({ ok: true, pending: false }, 'oc_1')).toEqual({ kind: 'added' });
  });

  it('maps list/search failures to the prompt they need and keeps other failures ordinary', () => {
    expect(classifyChatFailure({ reason: 'reauth' })).toEqual({ kind: 'reauth' });
    expect(classifyChatFailure({ reason: 'scope' })).toEqual({ kind: 'scope' });
    expect(classifyChatFailure({ message: 'search failed' })).toEqual({ kind: 'error', message: 'search failed' });
    expect(classifyChatFailure(new Error('列出群失败：network unreachable'))).toEqual({
      kind: 'error',
      message: '列出群失败：network unreachable',
    });
  });

  it('shapes the re-authorization prompt and keeps a list scope gap on a usable authorization', () => {
    const previous = {
      loggedIn: true,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
    };
    expect(authPromptStatus(previous, 'reauth')).toEqual({
      ...previous,
      loggedIn: false,
      needsReauth: true,
    });
    expect(authPromptStatus(null, 'reauth')).toEqual({ loggedIn: false, scopes: [], needsReauth: true });

    const scopeGap = authPromptStatus(previous, 'scope');
    expect(scopeGap).toEqual({
      loggedIn: true,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat.members:write_only'],
    });
    expect(scopeGap).not.toHaveProperty('needsReauth');
  });

  it('resumes the pending pull after a missing-scope authorization succeeds', () => {
    expect(
      nextAfterAuthorization({ loggedIn: true, scopes: ['im:chat:read', 'im:chat.members:write_only'] }, 'oc_1'),
    ).toEqual({ kind: 'retry-pull', chatId: 'oc_1' });
    expect(nextAfterAuthorization({ loggedIn: true, scopes: ['im:chat:read'] }, null)).toEqual({
      kind: 'list-chats',
    });
    expect(nextAfterAuthorization({ loggedIn: false, scopes: [] }, null)).toEqual({ kind: 'idle' });
  });

  it('returns a one-time warning notice only when login completion carries no-refresh-token details', () => {
    expect(loginWarningNotice({ ok: true })).toBeNull();
    const warning = {
      message: 'no refresh token message',
      cause: 'app has not enabled Refresh user_access_token',
      settingsUrl: 'https://open.feishu.cn/app/cli_x/safe',
    };
    expect(loginWarningNotice({ ok: true, refreshTokenIssued: false, warning })).toEqual({
      title: '授权成功，但本次登录没有拿到 refresh_token',
      ...warning,
    });
  });

  it('MyChatsPane uses the flow helpers and adds no expiry, pending-refresh banner or manual refresh control', () => {
    const source = readFileSync(join(process.cwd(), 'web/src/views/ConfigView.tsx'), 'utf8');
    expect(source).toContain('planPullFollowUp');
    expect(source).toContain('nextAfterAuthorization');
    expect(source).toContain('loginWarningNotice');
    expect(source).toContain('reauthPromptScopes');
    expect(source).toContain('classifyChatFailure');
    expect(source).toContain('authPromptStatus');
    expect(source).toContain('toast.warning(');
    expect(source).toContain('status.needsReauth');
    expect(source).toContain('你的飞书授权已过期或被撤销，请重新授权。');
    expect(source).toContain('status.needsReauth ? "重新授权"');
    expect(source).not.toContain('refreshExpiresAt');
    expect(source).not.toContain('expiresAt');
    expect(source).not.toMatch(/待刷新|刷新授权|手动刷新/);
  });
});
