import { normalize, type LarkChannel, type NormalizedMessage, type RawMessageEvent } from '@larksuite/channel';
import { formatZonedDateTime } from '../automations/confirm-card';
import { isRegisteredSlashCommand } from '../commands';
import type { BackfillPreferences } from '../config/schema';
import type { ProfileMode } from '../config/profile-schema';
import { log, reportMetric } from '../core/logger';
import type { BackfillLedger } from './backfill-ledger';
import type { ChatMode } from './chat-mode-cache';
import type { KnownChat } from './lark-info';
import { createMergeForwardFetch } from './quote';
import { feishuTokenInvalidCode } from './feishu-error';
import { isSelfSender } from './self-message';

export const WATERMARK_MARGIN_MS = 120_000;

export const BACKFILL_DELAY_LINE = 'bot 刚恢复在线，正在补回复离线期间收到的消息。';

export interface BackfillMark {
  detectedAt: number;
  delayAnnounced: boolean;
}

export interface BackfillChannel {
  botIdentity?: { openId: string; name?: string };
  listChats(opts?: { pageSize?: number; maxPages?: number }): Promise<Array<{ id: string; name: string }>>;
  getChatMode?(chatId: string): Promise<'p2p' | 'group' | 'topic'>;
  fetchRawMessage?: LarkChannel['fetchRawMessage'];
  rawClient: {
    im: {
      v1: {
        message: {
          list(req?: { params: Record<string, unknown> }): Promise<unknown>;
        };
      };
    };
  };
}

export interface RunBackfillDeps {
  fromMs: number;
  since?: number;
  channel: BackfillChannel;
  ledger: BackfillLedger;
  prefs: BackfillPreferences;
  profile: {
    mode: ProfileMode;
    access: { allowedChats: string[] };
    automations?: { enabled?: boolean };
  };
  now?: () => number;
  marks: Map<string, BackfillMark>;
  isClosing?: () => boolean;
  refreshKnownChats?: (chats: KnownChat[]) => void;
  sessionChatIds?: string[];
  botAppId?: string;
  requireMentionForChat?: (chatId: string) => boolean;
  canRespond?: (msg: NormalizedMessage) => boolean;
  resolveThreadId?: (msg: NormalizedMessage) => Promise<string | undefined>;
  postDelayLine?: (target: NormalizedMessage, text: string) => Promise<void>;
  intake: (msg: NormalizedMessage) => Promise<void>;
}

export function resolveBackfillWindow(input: {
  now: number;
  since: number;
  incompleteFrom?: number;
  lookbackMs: number;
}): { windowStart: number; windowEnd: number } {
  const origin = Math.min(input.since, input.incompleteFrom ?? input.since);
  return {
    windowStart: Math.max(input.now - input.lookbackMs, origin - WATERMARK_MARGIN_MS),
    windowEnd: input.now,
  };
}

export function formatBackfillLatenessHint(input: {
  createTimeMs: number;
  nowMs: number;
  timeZone: string;
  delayAnnounced: boolean;
}): string {
  const ageMs = Math.max(0, input.nowMs - input.createTimeMs);
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  const sent = formatZonedDateTime(input.timeZone, input.createTimeMs);
  const today = formatZonedDateTime(input.timeZone, input.nowMs);
  const sentAt = sent.slice(0, 10) === today.slice(0, 10) ? sent.slice(11) : sent;
  return (
    `以下用户消息发于 ${sentAt}（约 ${minutes} 分钟前），bot 离线期间未处理；消息中的相对时间按发送时刻理解。` +
    (input.delayAnnounced
      ? 'bridge 已自行告知延迟，直接回答用户请求。'
      : '回复开头先用一句话简短说明这是 bot 离线期间收到、较晚补上的回复，再回答用户请求。')
  );
}

export function createBackfillRun(): (deps: RunBackfillDeps) => Promise<boolean> {
  let inFlight: Promise<boolean> | undefined;
  const launch = (deps: RunBackfillDeps): Promise<boolean> => {
    if (inFlight) {
      log.info('backfill', 'coalesced');
      return inFlight;
    }
    inFlight = runBackfill(deps).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
  return launch;
}

export async function runBackfill(deps: RunBackfillDeps): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  const startedAt = Date.now();
  const identity = deps.channel.botIdentity;
  if (!deps.prefs.enabled) {
    log.info('backfill', 'skip-disabled', gapFields(deps.ledger, now));
    return true;
  }
  if (!identity?.openId) {
    log.info('backfill', 'skip-no-identity', gapFields(deps.ledger, now));
    return true;
  }
  const origin = deps.since ?? deps.fromMs;
  const window = {
    windowStart: deps.fromMs,
    windowEnd: now,
  };
  // Persist incompleteFrom before any network so a crash or abort keeps the
  // window. The synchronous mark returns this scan's ownership token; later
  // marks bump the ledger epoch, so completion may clear only what this scan
  // marked and actually covered.
  const scanToken = deps.ledger.markScanIncomplete(origin);
  await deps.ledger.flush();

  log.info('backfill', 'trigger', {
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
  });

  let listed: Array<{ id: string; name: string }> = [];
  let chatsFetchFailed = false;
  try {
    listed = await deps.channel.listChats({ pageSize: 100, maxPages: 5 });
  } catch (error) {
    log.warn('backfill', 'chats-fetch-failed', { err: errorMessage(error) });
    chatsFetchFailed = true;
  }
  if (!chatsFetchFailed) {
    deps.refreshKnownChats?.(listed.map((chat) => ({
      id: chat.id,
      name: chat.name || '(无名)',
    })));
  }

  const resolveMode = createChatModeResolver(deps.channel);
  const listedIds = new Set(listed.map((chat) => chat.id));
  const classified = await classifySessionP2pIds(
    resolveMode,
    deps.sessionChatIds ?? [],
    listedIds,
    deps.prefs.maxChats,
  );
  const sessionP2pIds = classified.ids;
  const combined = [
    ...listed,
    ...[...sessionP2pIds]
      .filter((chatId) => !listedIds.has(chatId))
      .map((chatId) => ({ id: chatId, name: '' })),
  ];
  const inScope = selectInScopeChats(combined, sessionP2pIds, deps.prefs, deps.profile);
  log.info('backfill', 'chats', {
    listed: listed.length,
    inScope: inScope.chats.length,
    truncated: inScope.dropped,
  });
  if (inScope.dropped > 0) {
    log.info('backfill', 'chats-truncated', { dropped: inScope.dropped });
  }

  let enqueuedTotal = 0;
  let fetchFailures = 0;
  let aborted = false;
  let truncatedFrom: number | undefined;
  for (const chat of inScope.chats) {
    if (deps.isClosing?.()) {
      aborted = true;
      break;
    }
    const result = await scanChat({
      chatId: chat.id,
      window,
      now,
      deps,
      botOpenId: identity.openId,
      sessionP2pIds,
      resolveMode,
    });
    if (result === 'aborted') {
      aborted = true;
      break;
    }
    if (result === 'fetch-failed') fetchFailures += 1;
    else {
      enqueuedTotal += result.enqueued;
      if (result.truncatedFrom !== undefined) {
        truncatedFrom = truncatedFrom === undefined
          ? result.truncatedFrom
          : Math.min(truncatedFrom, result.truncatedFrom);
      }
    }
  }

  if (aborted) {
    log.info('backfill', 'aborted');
    return false;
  }

  const durationMs = Date.now() - startedAt;
  if (fetchFailures > 0 || chatsFetchFailed || classified.unresolved > 0) {
    deps.ledger.markScanIncomplete(origin);
    log.info('backfill', 'incomplete', {
      chats: inScope.chats.length,
      enqueuedTotal,
      fetchFailures,
      modeLookupFailures: classified.unresolved,
      durationMs,
    });
    reportMetric('backfill_enqueued', enqueuedTotal);
    reportMetric('backfill_duration_ms', durationMs);
    if (fetchFailures > 0) reportMetric('backfill_chat_fetch_failed', fetchFailures);
    return false;
  }

  deps.ledger.markScanComplete(window.windowEnd, now, scanToken, window.windowStart);
  if (truncatedFrom !== undefined) deps.ledger.markScanIncomplete(truncatedFrom);
  log.info('backfill', 'done', {
    chats: inScope.chats.length,
    enqueuedTotal,
    durationMs,
    windowEnd: window.windowEnd,
  });
  reportMetric('backfill_enqueued', enqueuedTotal);
  reportMetric('backfill_duration_ms', durationMs);
  return true;
}

function selectInScopeChats(
  listed: Array<{ id: string; name: string }>,
  sessionP2pIds: Set<string>,
  prefs: BackfillPreferences,
  profile: { mode: ProfileMode; access: { allowedChats: string[] } },
): { chats: Array<{ id: string; name: string }>; dropped: number } {
  let scoped = listed;
  if (prefs.chats.length > 0) {
    const allow = new Set(prefs.chats);
    scoped = scoped.filter((chat) => sessionP2pIds.has(chat.id) || allow.has(chat.id));
  }
  switch (profile.mode) {
    case 'team':
      break;
    case 'personal': {
      const allow = new Set(profile.access.allowedChats);
      scoped = scoped.filter((chat) => sessionP2pIds.has(chat.id) || allow.has(chat.id));
      break;
    }
    default: {
      const _exhaustive: never = profile.mode;
      return _exhaustive;
    }
  }
  const dropped = Math.max(0, scoped.length - prefs.maxChats);
  return {
    chats: dropped > 0 ? capCombinedChats(scoped, sessionP2pIds, prefs.maxChats) : scoped,
    dropped,
  };
}

function capCombinedChats(
  scoped: Array<{ id: string; name: string }>,
  sessionP2pIds: Set<string>,
  maxChats: number,
): Array<{ id: string; name: string }> {
  const p2p: Array<{ id: string; name: string }> = [];
  const groups: Array<{ id: string; name: string }> = [];
  for (const chat of scoped) {
    if (sessionP2pIds.has(chat.id)) p2p.push(chat);
    else groups.push(chat);
  }
  const keptP2p = p2p.slice(0, maxChats);
  const keptGroups = groups.slice(0, Math.max(0, maxChats - keptP2p.length));
  const keep = new Set([...keptP2p, ...keptGroups].map((chat) => chat.id));
  return scoped.filter((chat) => keep.has(chat.id));
}

async function scanChat(input: {
  chatId: string;
  window: { windowStart: number; windowEnd: number };
  now: number;
  deps: RunBackfillDeps;
  botOpenId: string;
  sessionP2pIds: Set<string>;
  resolveMode: (chatId: string) => Promise<ChatMode>;
}): Promise<{ enqueued: number; truncatedFrom?: number } | 'fetch-failed' | 'aborted'> {
  const { chatId, window, now, deps, botOpenId, sessionP2pIds, resolveMode } = input;
  let rawItems: HistoryItem[];
  try {
    rawItems = await listChatHistory(deps.channel, chatId, window, deps.prefs.maxRawPerChat);
  } catch (error) {
    const status = httpStatus(error);
    log.warn('backfill', 'chat-fetch-failed', {
      chatId,
      err: errorMessage(error),
      ...(errorCode(error) !== undefined ? { code: errorCode(error) } : {}),
      ...(status !== undefined ? { status } : {}),
    });
    if (isNonRetryableChatError(error)) return { enqueued: 0 };
    return 'fetch-failed';
  }

  const chatType: ChatMode = sessionP2pIds.has(chatId) ? 'p2p' : 'group';
  if (chatType !== 'p2p' && await isTopicPartial(resolveMode, chatId, rawItems)) {
    log.info('backfill', 'topic-partial', { chatId });
  }

  const mentions: NormalizedMessage[] = [];
  let skippedProcessed = 0;
  let skippedCommand = 0;
  for (const item of rawItems) {
    const filtered = await filterHistoryItem(item, chatId, chatType, botOpenId, deps);
    if (filtered.kind === 'mention') mentions.push(filtered.msg);
    else if (filtered.kind === 'processed') skippedProcessed += 1;
    else if (filtered.kind === 'command') skippedCommand += 1;
  }

  const newestFirst = [...mentions].sort((a, b) => (
    b.createTime - a.createTime || (b.messageId < a.messageId ? -1 : b.messageId > a.messageId ? 1 : 0)
  ));
  const truncated = newestFirst.slice(deps.prefs.maxMentionsPerChat);
  const survivors = newestFirst.slice(0, deps.prefs.maxMentionsPerChat)
    .sort((a, b) => a.createTime - b.createTime || (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0));
  if (truncated.length > 0) {
    log.info('backfill', 'mentions-truncated', { chatId, count: truncated.length });
  }

  const truncatedFrom = truncated.length > 0
    ? Math.min(...truncated.map((msg) => msg.createTime))
    : undefined;
  let enqueued = 0;
  const delayAnnounced = new Set<string>();
  for (const survivor of survivors) {
    if (deps.isClosing?.()) return 'aborted';
    const announcedBefore = deps.marks.get(survivor.messageId)?.delayAnnounced === true;
    const wantsDelayLine = !deps.prefs.dryRun && !announcedBefore && deps.canRespond?.(survivor) !== false;
    const target = wantsDelayLine ? await resolveDelayTarget(deps, survivor) : undefined;
    const msg = target ?? survivor;
    const scope = msg.threadId ? `${msg.chatId}:${msg.threadId}` : msg.chatId;
    const fields = {
      chatId,
      msgId: msg.messageId,
      ageMs: Math.max(0, now - msg.createTime),
      scope,
    };
    if (deps.prefs.dryRun) {
      log.info('backfill', 'would-enqueue', fields);
      enqueued += 1;
      continue;
    }
    if (target && !delayAnnounced.has(scope) && await postDelayLine(deps, target)) {
      delayAnnounced.add(scope);
    }
    deps.marks.set(msg.messageId, { detectedAt: now, delayAnnounced: announcedBefore || delayAnnounced.has(scope) });
    log.info('backfill', 'enqueued', fields);
    await deps.intake(msg);
    enqueued += 1;
  }

  log.info('backfill', 'chat-scanned', {
    chatId,
    raw: rawItems.length,
    mentions: mentions.length,
    enqueued,
    skippedProcessed,
    skippedCommand,
    truncated: truncated.length,
  });
  return { enqueued, ...(truncatedFrom !== undefined ? { truncatedFrom } : {}) };
}

async function resolveDelayTarget(
  deps: RunBackfillDeps,
  msg: NormalizedMessage,
): Promise<NormalizedMessage | undefined> {
  if (msg.threadId || !deps.resolveThreadId) return msg;
  try {
    const threadId = await deps.resolveThreadId(msg);
    return threadId ? { ...msg, threadId } : msg;
  } catch (error) {
    log.warn('backfill', 'delay-thread-resolve-failed', {
      chatId: msg.chatId,
      msgId: msg.messageId,
      err: errorMessage(error),
    });
    return undefined;
  }
}

async function postDelayLine(deps: RunBackfillDeps, target: NormalizedMessage): Promise<boolean> {
  if (!deps.postDelayLine) return false;
  try {
    await deps.postDelayLine(target, BACKFILL_DELAY_LINE);
    return true;
  } catch (error) {
    log.warn('backfill', 'delay-line-failed', {
      chatId: target.chatId,
      msgId: target.messageId,
      err: errorMessage(error),
    });
    return false;
  }
}

async function filterHistoryItem(
  item: HistoryItem,
  chatId: string,
  chatType: ChatMode,
  botOpenId: string,
  deps: RunBackfillDeps,
): Promise<
  | { kind: 'mention'; msg: NormalizedMessage }
  | { kind: 'processed' }
  | { kind: 'command' }
  | { kind: 'drop' }
> {
  if (item.deleted === true || !item.message_id) {
    log.info('backfill', 'skip-deleted', { msgId: item.message_id, chatId });
    return { kind: 'drop' };
  }
  const senderId = item.sender?.id;
  if (isSelfSender({
    senderId,
    senderType: item.sender?.sender_type,
    chatType,
    botOpenId,
    botAppId: deps.botAppId,
  })) {
    log.info('backfill', 'skip-self', { msgId: item.message_id, chatId });
    return { kind: 'drop' };
  }
  let msg: NormalizedMessage;
  try {
    msg = await normalizeHistoryItem(item, chatId, chatType, deps.channel, botOpenId);
  } catch (error) {
    log.warn('backfill', 'normalize-failed', {
      chatId,
      msgId: item.message_id,
      err: errorMessage(error),
    });
    return { kind: 'drop' };
  }
  switch (chatType) {
    case 'p2p':
      break;
    case 'group':
    case 'topic':
      if ((deps.requireMentionForChat?.(chatId) ?? true) && !msg.mentionedBot) {
        return { kind: 'drop' };
      }
      break;
    default: {
      const _exhaustive: never = chatType;
      return _exhaustive;
    }
  }
  if (deps.ledger.has(msg.messageId)) {
    log.info('backfill', 'skip-processed', { msgId: msg.messageId, chatId });
    return { kind: 'processed' };
  }
  if (isBackfillCommand(msg.content, deps.profile.automations?.enabled === true)) {
    log.info('backfill', 'skip-command', { msgId: msg.messageId, chatId });
    return { kind: 'command' };
  }
  return { kind: 'mention', msg };
}

async function normalizeHistoryItem(
  item: HistoryItem,
  chatId: string,
  chatType: ChatMode,
  channel: BackfillChannel,
  botOpenId: string,
): Promise<NormalizedMessage> {
  const mentions = mapMentions(item.mentions);
  const raw: RawMessageEvent = {
    sender: {
      sender_id: { ...(item.sender?.id ? { open_id: item.sender.id } : {}) },
      ...(item.sender?.sender_type ? { sender_type: item.sender.sender_type } : {}),
    },
    message: {
      message_id: item.message_id ?? '',
      chat_id: item.chat_id || chatId,
      chat_type: rawChatType(chatType),
      message_type: item.msg_type ?? 'text',
      content: item.body?.content ?? '',
      ...(item.create_time !== undefined ? { create_time: String(item.create_time) } : {}),
      ...(mentions ? { mentions } : {}),
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      ...(item.root_id ? { root_id: item.root_id } : {}),
      ...(item.parent_id ? { parent_id: item.parent_id } : {}),
    },
  };
  if (!item.sender?.sender_type) {
    log.info('backfill', 'sender-type-missing', {
      msgId: item.message_id,
      chatId,
    });
  }
  const fetchRaw = channel.fetchRawMessage?.bind(channel);
  const fetchSubMessages = fetchRaw
    ? createMergeForwardFetch({ fetchRawMessage: fetchRaw })
    : async () => [];
  const msg = await normalize(raw, {
    botIdentity: {
      openId: botOpenId,
      name: channel.botIdentity?.name ?? '',
    },
    stripBotMentions: true,
    fetchSubMessages,
    includeRaw: true,
  });
  msg.raw ??= raw;
  return msg;
}

async function listChatHistory(
  channel: BackfillChannel,
  chatId: string,
  window: { windowStart: number; windowEnd: number },
  maxRawPerChat: number,
): Promise<HistoryItem[]> {
  const kept: HistoryItem[] = [];
  let seen = 0;
  let pageToken: string | undefined;
  do {
    const res = await channel.rawClient.im.v1.message.list({
      params: {
        container_id_type: 'chat',
        container_id: chatId,
        start_time: String(Math.floor(window.windowStart / 1000)),
        end_time: String(Math.ceil(window.windowEnd / 1000)),
        sort_type: 'ByCreateTimeDesc',
        page_size: 50,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const data = asRecord(res)?.data;
    const payload = asRecord(data);
    const items = Array.isArray(payload?.items)
      ? payload.items
      : Array.isArray(payload?.messages)
        ? payload.messages
        : [];
    let capped = false;
    for (const raw of items) {
      const item = asHistoryItem(raw);
      if (!item) continue;
      seen += 1;
      kept.push(item);
      if (kept.length >= maxRawPerChat) {
        capped = true;
        break;
      }
    }
    pageToken = !capped && payload?.has_more === true && typeof payload.page_token === 'string'
      ? payload.page_token
      : undefined;
  } while (pageToken);
  if (seen >= maxRawPerChat) {
    log.info('backfill', 'raw-truncated', {
      chatId,
      seen,
      kept: kept.length,
      dropped: seen - kept.length,
    });
  }
  return kept;
}

const SESSION_CHAT_MODE_CONCURRENCY = 8;

async function classifySessionP2pIds(
  resolveMode: (chatId: string) => Promise<ChatMode>,
  sessionChatIds: string[],
  listedIds: Set<string>,
  maxChats: number,
): Promise<{ ids: Set<string>; unresolved: number }> {
  const ids = new Set<string>();
  let unresolved = 0;
  await mapPool(
    uniqueSessionChatIds(sessionChatIds, listedIds, maxChats),
    SESSION_CHAT_MODE_CONCURRENCY,
    async (chatId) => {
      try {
        if (await resolveMode(chatId) === 'p2p') ids.add(chatId);
      } catch (error) {
        const status = httpStatus(error);
        if (!isNonRetryableChatError(error)) unresolved += 1;
        log.warn('backfill', 'mode-resolve-failed', {
          chatId,
          err: errorMessage(error),
          ...(status !== undefined ? { status } : {}),
        });
      }
    },
  );
  return { ids, unresolved };
}

function uniqueSessionChatIds(
  sessionChatIds: string[],
  listedIds: Set<string>,
  maxChats: number,
): string[] {
  const unlisted: string[] = [];
  const listed: string[] = [];
  const seen = new Set<string>();
  for (const scope of sessionChatIds) {
    if (scope.startsWith('auto:') || scope.startsWith('meeting:')) continue;
    const chatId = chatIdFromScope(scope);
    if (!chatId || seen.has(chatId)) continue;
    seen.add(chatId);
    if (listedIds.has(chatId)) listed.push(chatId);
    else unlisted.push(chatId);
  }
  return [...unlisted, ...listed].slice(0, maxChats);
}

async function isTopicPartial(
  resolveMode: (chatId: string) => Promise<ChatMode>,
  chatId: string,
  items: HistoryItem[],
): Promise<boolean> {
  if (items.some((item) => Boolean(item.thread_id))) return true;
  try {
    return await resolveMode(chatId) === 'topic';
  } catch {
    return false;
  }
}

function createChatModeResolver(
  channel: BackfillChannel,
): (chatId: string) => Promise<ChatMode> {
  const cache = new Map<string, ChatMode>();
  return async (chatId) => {
    const hit = cache.get(chatId);
    if (hit) return hit;
    const mode = await resolveChatMode(channel, chatId);
    cache.set(chatId, mode);
    return mode;
  };
}

function rawChatType(chatType: ChatMode): 'p2p' | 'group' {
  switch (chatType) {
    case 'p2p':
      return 'p2p';
    case 'group':
    case 'topic':
      return 'group';
    default: {
      const _exhaustive: never = chatType;
      return _exhaustive;
    }
  }
}

async function resolveChatMode(
  channel: BackfillChannel,
  chatId: string,
): Promise<ChatMode> {
  if (!channel.getChatMode) return 'group';
  return await channel.getChatMode(chatId);
}

function chatIdFromScope(scope: string): string {
  const cut = scope.indexOf(':');
  return (cut === -1 ? scope : scope.slice(0, cut)).trim();
}

function isBackfillCommand(content: string, automationsEnabled: boolean): boolean {
  const options = { automationsEnabled };
  if (isRegisteredSlashCommand(content, options)) return true;
  const stripped = content.replace(/^@\S+\s+/, '').trim();
  return stripped !== content && isRegisteredSlashCommand(stripped, options);
}

function mapMentions(raw: unknown): NonNullable<RawMessageEvent['message']['mentions']> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const mentions: NonNullable<RawMessageEvent['message']['mentions']> = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.key !== 'string') continue;
    const id = entry.id;
    if (typeof id === 'string') {
      mentions.push({
        key: entry.key,
        id: { open_id: id },
        ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
      });
      continue;
    }
    if (isRecord(id)) {
      mentions.push({
        key: entry.key,
        id: {
          ...(typeof id.open_id === 'string' ? { open_id: id.open_id } : {}),
          ...(typeof id.user_id === 'string' ? { user_id: id.user_id } : {}),
          ...(typeof id.union_id === 'string' ? { union_id: id.union_id } : {}),
        },
        ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
      });
    }
  }
  return mentions.length > 0 ? mentions : undefined;
}

interface HistoryItem {
  message_id?: string;
  deleted?: boolean;
  chat_id?: string;
  thread_id?: string;
  root_id?: string;
  parent_id?: string;
  msg_type?: string;
  create_time?: string | number;
  body?: { content?: string };
  mentions?: unknown;
  sender?: { id?: string; sender_type?: string };
}

function asHistoryItem(raw: unknown): HistoryItem | undefined {
  if (!isRecord(raw)) return undefined;
  const sender = isRecord(raw.sender)
    ? {
        ...(typeof raw.sender.id === 'string' ? { id: raw.sender.id } : {}),
        ...(typeof raw.sender.sender_type === 'string' ? { sender_type: raw.sender.sender_type } : {}),
      }
    : undefined;
  const body = isRecord(raw.body) && typeof raw.body.content === 'string'
    ? { content: raw.body.content }
    : undefined;
  return {
    ...(typeof raw.message_id === 'string' ? { message_id: raw.message_id } : {}),
    ...(raw.deleted === true ? { deleted: true } : {}),
    ...(typeof raw.chat_id === 'string' ? { chat_id: raw.chat_id } : {}),
    ...(typeof raw.thread_id === 'string' ? { thread_id: raw.thread_id } : {}),
    ...(typeof raw.root_id === 'string' ? { root_id: raw.root_id } : {}),
    ...(typeof raw.parent_id === 'string' ? { parent_id: raw.parent_id } : {}),
    ...(typeof raw.msg_type === 'string' ? { msg_type: raw.msg_type } : {}),
    ...(typeof raw.create_time === 'string' || typeof raw.create_time === 'number'
      ? { create_time: raw.create_time }
      : {}),
    ...(body ? { body } : {}),
    ...(raw.mentions !== undefined ? { mentions: raw.mentions } : {}),
    ...(sender ? { sender } : {}),
  };
}

function gapFields(ledger: BackfillLedger, now: number): { gapMs?: number } {
  const lastLiveAt = ledger.getLiveAt();
  return lastLiveAt === undefined ? {} : { gapMs: now - lastLiveAt };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): number | string | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.code === 'number' || typeof error.code === 'string') return error.code;
  const nested = isRecord(error.response) && isRecord(error.response.data)
    ? error.response.data.code
    : undefined;
  return typeof nested === 'number' || typeof nested === 'string' ? nested : undefined;
}

function httpStatus(error: unknown): number | undefined {
  if (!isRecord(error) || !isRecord(error.response)) return undefined;
  const status = error.response.status;
  return typeof status === 'number' ? status : undefined;
}

function isNonRetryableChatError(error: unknown): boolean {
  if (feishuTokenInvalidCode(error) !== undefined) return false;
  const status = httpStatus(error);
  return status !== undefined
    && status >= 400
    && status < 500
    && status !== 408
    && status !== 429;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function mapPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      await fn(item);
    }
  };
  const n = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
}
