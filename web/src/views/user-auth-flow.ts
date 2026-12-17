import type { AddBotResult, LoginCompleteResult, UserAuthStatus } from "../lib/types";

/** Minimal scopes for the list/search entry (view-groups). */
export const LIST_AUTH_SCOPES = ["im:chat:read"];
/** Minimal scopes for the pull-bot entry (view-groups + add-member). */
export const PULL_AUTH_SCOPES = ["im:chat:read", "im:chat.members:write_only"];
/** Fallback wording when a scope-gap result carries no message. */
const ADD_BOT_SCOPE_MESSAGE = "拉bot进群需要额外授权（添加群成员）";

/** Scopes needed by the authorization flow that opened the re-auth prompt. */
export function reauthPromptScopes(pendingPull: string | null): string[] {
  return pendingPull ? [...PULL_AUTH_SCOPES] : [...LIST_AUTH_SCOPES];
}

export type ChatFailureOutcome =
  | { kind: "reauth" }
  | { kind: "scope" }
  | { kind: "error"; message: string };

/** Map a chat listing/search failure to the prompt it needs; other failures stay ordinary errors. */
export function classifyChatFailure(error: unknown): ChatFailureOutcome {
  const reason = error && typeof error === "object" ? (error as { reason?: unknown }).reason : undefined;
  if (reason === "reauth") return { kind: "reauth" };
  if (reason === "scope") return { kind: "scope" };
  return { kind: "error", message: errorMessage(error) };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  return message === undefined ? String(error) : String(message);
}

/**
 * Shape the status the authorization prompt renders from. A definitive auth
 * failure marks the stored authorization as needing re-authorization; a list
 * scope gap keeps the usable authorization and identity, drops the missing view
 * scope so the prompt asks for it, and never claims the authorization expired.
 */
export function authPromptStatus(
  previous: UserAuthStatus | null,
  reason: "reauth" | "scope",
): UserAuthStatus {
  const base = previous ?? { loggedIn: false, scopes: [] };
  return {
    loggedIn: reason === "scope",
    ...(base.userName ? { userName: base.userName } : {}),
    ...(base.openId ? { openId: base.openId } : {}),
    scopes: reason === "scope" ? base.scopes.filter((scope) => scope !== "im:chat:read") : [...base.scopes],
    ...(reason === "reauth" ? { needsReauth: true } : {}),
  };
}

export type PullFollowUp =
  | { kind: "authorize-scope"; chatId: string; scopes: string[]; message: string }
  | { kind: "reauth-prompt"; chatId: string; message: string }
  | { kind: "error"; message: string }
  | { kind: "pending" }
  | { kind: "added" };

/** Decide what the console does after a pull-bot result. */
export function planPullFollowUp(result: AddBotResult, chatId: string): PullFollowUp {
  if (result.needAuth) {
    if (result.reason === "reauth") {
      return {
        kind: "reauth-prompt",
        chatId,
        message: result.message ?? "飞书授权已失效，请重新授权",
      };
    }
    return {
      kind: "authorize-scope",
      chatId,
      scopes: [...PULL_AUTH_SCOPES],
      message:
        result.message ?? (result.reason === "scope" ? ADD_BOT_SCOPE_MESSAGE : "需要先完成飞书用户身份授权"),
    };
  }
  if (!result.ok) return { kind: "error", message: result.message ?? "把 bot 拉进群失败" };
  return result.pending ? { kind: "pending" } : { kind: "added" };
}

export type PostAuthAction =
  | { kind: "retry-pull"; chatId: string }
  | { kind: "list-chats" }
  | { kind: "idle" };

/** After a login completes, resume the pending pull if there is one. */
export function nextAfterAuthorization(status: UserAuthStatus | null, pendingPull: string | null): PostAuthAction {
  if (pendingPull) return { kind: "retry-pull", chatId: pendingPull };
  if (status?.loggedIn && LIST_AUTH_SCOPES.some((scope) => status.scopes.includes(scope))) {
    return { kind: "list-chats" };
  }
  return { kind: "idle" };
}

export interface LoginWarningNotice {
  title: string;
  message: string;
  cause: string;
  settingsUrl?: string;
}

/** One-time notice shown when a successful login did not receive a refresh token. */
export function loginWarningNotice(result: LoginCompleteResult): LoginWarningNotice | null {
  if (!result.ok || !result.warning) return null;
  return {
    title: "授权成功，但本次登录没有拿到 refresh_token",
    message: result.warning.message,
    cause: result.warning.cause,
    ...(result.warning.settingsUrl ? { settingsUrl: result.warning.settingsUrl } : {}),
  };
}
