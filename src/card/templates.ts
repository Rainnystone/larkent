import { randomBytes } from 'node:crypto';

/** Command cards re-rendered in place on every click; each button names its card in `value.card`. */
export type CommandCardKind = 'ws' | 'status' | 'help' | 'resume';

interface ButtonSpec {
  text: string;
  value: Record<string, unknown>;
  style?: 'primary' | 'danger' | 'default';
}

function button(spec: ButtonSpec): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    type: spec.style ?? 'default',
    value: spec.value,
  };
}

function divMd(content: string): object {
  return { tag: 'div', text: { tag: 'lark_md', content } };
}

function actions(buttons: ButtonSpec[], card?: CommandCardKind): object {
  return {
    tag: 'action',
    actions: buttons.map((spec) => button(card ? { ...spec, value: { ...spec.value, card } } : spec)),
  };
}

/**
 * A copy of a card whose button values lead with one new click id. The SDK
 * drops a click whose value was already seen on that message, so a card
 * re-rendered this way accepts the same button again.
 */
export function withFreshClickId(card: object): object {
  const a = randomBytes(6).toString('base64url');
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const rec = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, visit(value)]));
    if (rec.tag === 'button' && rec.value && typeof rec.value === 'object') rec.value = { a, ...rec.value };
    return rec;
  };
  return visit(card) as object;
}

const HR: object = { tag: 'hr' };

function shell(title: string, elements: object[]): object {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: title } },
    elements,
  };
}

export function workspacesCard(current: string | undefined, named: Record<string, string>): object {
  const entries = Object.entries(named);
  const elements: object[] = [];

  elements.push(divMd(`当前 cwd：\`${escapeCode(current ?? '(未设置)')}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('暂无命名工作目录。'));
    elements.push(
      divMd('💡 发送 `/ws save <name>` 把当前 cwd 存为命名工作目录'),
    );
  } else {
    elements.push(HR);
    entries.forEach(([name, path], i) => {
      const marker = path === current ? '  ← 当前' : '';
      elements.push(divMd(`**${escapeMd(name)}** → \`${escapeCode(path)}\`${marker}`));
      elements.push(
        actions([
          { text: '切换到此处', value: { cmd: 'ws.use', name }, style: 'primary' },
          { text: '删除', value: { cmd: 'ws.remove', name }, style: 'danger' },
        ], 'ws'),
      );
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell('📂 工作目录', elements);
}

export interface StatusInfo {
  profileName: string;
  cwd?: string;
  sessionId?: string;
  emptySessionText?: string;
  sessionStale: boolean;
  /** Operator-facing resume caveat from metadata (e.g. Pi --session-id cwd semantics). */
  sessionNote?: string;
  agentName: string;
  runtimeAccess: {
    label: string;
    value: string;
  };
  larkCliStatus?: 'app' | 'user-ready' | 'user-missing' | 'check-failed';
  activeRun: boolean;
  activeScopes?: string[];
  activeCommentScopes?: string[];
  queue?: { active: number; waiting: number; cap: number };
  /** True when this scope's chat flush is blocked (run or hung outbound). */
  chatBusy?: boolean;
  /** Messages waiting in this scope's chat debounce queue. */
  chatWaiting?: number;
  ownerState: string;
  /** Session scope (= chatId or chatId:threadId in topic groups). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
}

export function formatLocalDateTime(ms: number, now: Date = new Date(ms)): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export function formatStatusRuntimeAccess(access: {
  label: string;
  value: string;
}): { label: string; value: string } {
  const label =
    access.label === 'permission' ? '权限' : access.label === 'sandbox' ? '沙箱' : access.label;
  return { label, value: formatStatusRuntimeAccessValue(access.value) };
}

function formatStatusRuntimeAccessValue(value: string): string {
  const stripped = value
    .replace(/\s*\([^)]*--[^)]*\)/g, '')
    .replace(/\s*\([^)]*\s-p\)/g, '')
    .trim();
  switch (stripped) {
    case 'force':
    case 'bypassPermissions':
    case 'always-proceed':
    case 'auto':
      return '自动批准';
    case 'plan':
      return '计划模式';
    case 'acceptEdits':
      return '允许编辑';
    default:
      return stripped;
  }
}

export function formatLarkCliStatus(
  status: NonNullable<StatusInfo['larkCliStatus']>,
): string {
  switch (status) {
    case 'app':
      return '应用身份';
    case 'user-ready':
      return '用户身份已就绪';
    case 'user-missing':
      return '用户身份未配置';
    case 'check-failed':
      return '检查失败';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? ' ⚠️ 旧 cwd，下一条会新建' : ''}`
    : (info.emptySessionText ?? '(无)');
  // For topic groups, surface that the scope is per-topic so the user
  // knows /cd / /new only affect this topic.
  const scopeLine =
    info.chatMode === 'topic'
      ? `\`${escapeCode(info.scope)}\` _（话题独立 session）_`
      : `\`${escapeCode(info.scope)}\``;
  const cwdLine = info.cwd ? `\`${escapeCode(info.cwd)}\`` : '(未设置)';
  const queueLine = info.queue
    ? `${info.queue.active}/${info.queue.cap} active, ${info.queue.waiting} waiting`
    : 'unknown';
  const access = formatStatusRuntimeAccess(info.runtimeAccess);
  const lines = [
    `🧭 **scope**: ${scopeLine}`,
    `🧩 **profile**: ${escapeMd(info.profileName)}`,
    `📁 **cwd**: ${cwdLine}`,
    `🔗 **session**: ${sessionLine}`,
    ...(info.sessionNote ? [`ℹ️ **会话说明**: ${escapeMd(info.sessionNote)}`] : []),
    `🤖 **agent**: ${escapeMd(info.agentName)}`,
    `🛡 **${escapeMd(access.label)}**: ${escapeMd(access.value)}`,
    ...(info.larkCliStatus ? [`🔐 **lark-cli**: ${formatLarkCliStatus(info.larkCliStatus)}`] : []),
    `🏃 **active run**: ${info.activeRun || info.chatBusy ? 'yes' : 'no'}`,
    ...(info.chatBusy || (info.chatWaiting ?? 0) > 0
      ? [`📬 **chat queue**: ${info.chatBusy ? 'busy' : 'idle'}, ${info.chatWaiting ?? 0} waiting`]
      : []),
    ...(info.activeScopes && info.activeScopes.length > 0
      ? [
          `🏃 **active scopes**: ${info.activeScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    ...(info.activeCommentScopes && info.activeCommentScopes.length > 0
      ? [
          `📝 **comment runs**: ${info.activeCommentScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    `🚦 **queue**: ${queueLine}`,
    `👤 **owner API**: ${escapeMd(info.ownerState)}`,
  ];
  return shell('📊 当前状态', [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '🆕 新会话', value: { cmd: 'new' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '💡 帮助', value: { cmd: 'help' } },
    ], 'status'),
  ]);
}

export interface ResumeEntry {
  sessionId: string;
  displayId?: string;
  preview: string;
  relTime: string;
  lineCount?: number;
  detail?: string;
  current?: boolean;
}

/** `limit` is the `/resume N` the card lists, kept so a re-render lists as many. */
export function resumeCard(cwd: string, entries: ResumeEntry[], limit?: number): object {
  const elements: object[] = [];
  elements.push(divMd(`当前 cwd：\`${escapeCode(cwd)}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('此 cwd 下没有历史会话。'));
    return shell('🔁 恢复历史会话', elements);
  }

  elements.push(HR);
  entries.forEach((e, i) => {
    const marker = e.current ? '  ← 当前' : '';
    const detail = e.detail ?? `${e.lineCount ?? 0} 条`;
    const displayId = e.displayId ?? e.sessionId;
    elements.push(
      divMd(
        `**${i + 1}.** ${escapeMd(e.preview)}${marker}\n\`${displayId.slice(0, 8)}…\` · ${e.relTime} · ${escapeMd(detail)}`,
      ),
    );
    elements.push(
      actions([
        {
          text: e.current ? '已是当前会话' : '▸ 恢复此会话',
          value: { cmd: 'resume.use', arg: e.sessionId, ...(limit ? { limit } : {}) },
          style: e.current ? 'default' : 'primary',
        },
      ], 'resume'),
    );
    if (i < entries.length - 1) elements.push(HR);
  });

  return shell('🔁 恢复历史会话', elements);
}

export function interruptionNoticeCard(input: {
  body: string;
  continueToken?: string;
  dismissToken?: string;
}): object {
  const elements: object[] = [divMd(input.body)];
  if (input.continueToken && input.dismissToken) {
    elements.push(HR);
    elements.push(
      actions([
        {
          text: '继续',
          value: { cmd: 'notice.continue', notice_token: input.continueToken },
          style: 'primary',
        },
        {
          text: '暂不',
          value: { cmd: 'notice.dismiss', notice_token: input.dismissToken },
        },
      ]),
    );
  }
  return shell('中断通知', elements);
}

export function helpCard(agentName = 'Agent'): object {
  const escapedAgentName = escapeMd(agentName);
  return shell('💡 使用帮助', [
    divMd(
      [
        '**命令列表**',
        '',
        '- `/new` `/reset` — 清空当前 chat 的会话',
        '- `/new chat [name]` — 新建群+新会话，自动拉你进群',
        '- `/resume [N]` — 列出并恢复历史会话（最多 N 条）',
        '- `/cd <path>` — 切换工作目录（会重置 session）',
        '- `/ws list|save <name>|use <name>|remove <name>` — 工作目录',
        '- `/account` — 查看当前应用；`/account change` 换 appId/secret 并重连',
        '- `/config` — 调整偏好、访问控制和 lark-cli 身份策略',
        '- `/status` — 当前状态',
        '- `/stop` — 结束当前正在跑的任务（也可点卡片底部 ⏹ 终止 按钮）',
        '- `/stop comment:<scopeHash>` — 管理员停止云文档评论任务',
        '- `/timeout [N|0|off|default]` — 当前 session 的探活分钟数,`/config` 改全局默认',
        '- `/timeout comment:<scopeHash> N` — 管理员设置云文档评论任务探活',
        '- `/ps` — 列出本机所有 bot,标识当前正在回复的那个',
        '- `/exit <id|#>` — 关掉指定 bot(用 `/ps` 看 id/序号)',
        '- `/reconnect` — 强制重连 WebSocket(网络抖动后 bot 没反应时用)',
        `- \`/doctor [描述]\` — 把日志和描述交给 ${escapedAgentName} 自助诊断`,
        '- `/help` — 本帮助',
        '',
        `其他内容直接交给 ${escapedAgentName}。`,
      ].join('\n'),
    ),
    HR,
    actions([
      { text: '📊 状态', value: { cmd: 'status' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '🆕 新会话', value: { cmd: 'new' } },
    ], 'help'),
  ]);
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(s: string): string {
  return s.replace(/`/g, "'");
}
