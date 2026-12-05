import {
  asAgentOptionsObject,
  type AgentOptionsSchema,
  type EffectiveAccess,
} from '../types';

const PERMISSIONS = ['smart', 'full', 'off'] as const;
const PROMPT_MODES = ['tui', 'coding', 'work'] as const;
const ACCESS_LEVELS = ['read-only', 'workspace', 'full'] as const;

/** `mcode exec --permission`: headless rejects `ask`, so it is not offered. */
export type MinimaxCodePermission = (typeof PERMISSIONS)[number];
export type MinimaxCodePromptMode = (typeof PROMPT_MODES)[number];

export interface MinimaxCodeAgentOptions {
  /** Overrides the policy-derived `--permission` value. */
  permission?: MinimaxCodePermission;
  /** Opt into Programmatic Tool Calling (`run_code`); off by default. */
  ptc?: boolean;
  /** `--prompt-mode`; a resumed session must keep the mode it was created with. */
  promptMode?: MinimaxCodePromptMode;
  effort?: string;
  maxSteps?: number;
  timeout?: string;
}

/** Per-run policy inputs merged in by `mapEffectiveAccess`. */
export interface MinimaxCodeRunOptions extends MinimaxCodeAgentOptions {
  access?: EffectiveAccess;
  unsupported?: 'read-only';
}

export interface MinimaxCodeAccessFlags {
  access: EffectiveAccess;
  /** Set when the bridge access cannot be enforced headlessly. */
  unsupported?: 'read-only';
}

const PROFILE_KEYS = new Set([
  'permission',
  'ptc',
  'promptMode',
  'effort',
  'maxSteps',
  'timeout',
]);

export const MINIMAX_CODE_UNSUPPORTED_ACCESS_MESSAGE =
  'MiniMax Code headless 运行无法强制 read-only：mcode exec 只有 smart/full/off 三档权限，'
  + 'smart 遇到需要确认的操作会让整轮失败。已拒绝本次运行；'
  + '请把该 profile 的 permissions 调整为 workspace 或 full。';

export function parseMinimaxCodeAgentOptions(
  value: unknown,
  strict = false,
): MinimaxCodeRunOptions {
  const raw = asAgentOptionsObject(value, 'minimax-code');
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!PROFILE_KEYS.has(key)) {
        throw new Error(`unknown minimax-code agent option: ${key}`);
      }
    }
  }
  const options: MinimaxCodeRunOptions = {};
  if (raw.permission !== undefined) {
    if (!isPermission(raw.permission)) {
      throw new Error(`invalid minimax-code agent option permission: ${String(raw.permission)}`);
    }
    options.permission = raw.permission;
  }
  if (raw.ptc !== undefined) {
    if (typeof raw.ptc !== 'boolean') {
      throw new Error('invalid minimax-code agent option ptc');
    }
    options.ptc = raw.ptc;
  }
  if (raw.promptMode !== undefined) {
    if (!isPromptMode(raw.promptMode)) {
      throw new Error(`invalid minimax-code agent option promptMode: ${String(raw.promptMode)}`);
    }
    options.promptMode = raw.promptMode;
  }
  if (raw.effort !== undefined) {
    if (typeof raw.effort !== 'string' || !raw.effort.trim()) {
      throw new Error('invalid minimax-code agent option effort');
    }
    options.effort = raw.effort;
  }
  if (raw.maxSteps !== undefined) {
    if (
      typeof raw.maxSteps !== 'number'
      || !Number.isSafeInteger(raw.maxSteps)
      || raw.maxSteps < 1
    ) {
      throw new Error('invalid minimax-code agent option maxSteps');
    }
    options.maxSteps = raw.maxSteps;
  }
  if (raw.timeout !== undefined) {
    if (typeof raw.timeout !== 'string' || !raw.timeout.trim()) {
      throw new Error('invalid minimax-code agent option timeout');
    }
    options.timeout = raw.timeout;
  }
  if (raw.access !== undefined) {
    if (!isAccess(raw.access)) {
      throw new Error(`invalid minimax-code agent option access: ${String(raw.access)}`);
    }
    options.access = raw.access;
  }
  if (raw.unsupported !== undefined) {
    if (raw.unsupported !== 'read-only') {
      throw new Error(`invalid minimax-code agent option unsupported: ${String(raw.unsupported)}`);
    }
    options.unsupported = raw.unsupported;
  }
  return options;
}

export const minimaxCodeAgentOptionsSchema: AgentOptionsSchema = {
  parse: (value) => parseMinimaxCodeAgentOptions(value, true),
};

/**
 * Only the inputs that decide whether a stored session may be resumed: mcode
 * requires a resumed session to keep its `--prompt-mode`, and permission / PTC
 * change what the resumed turn may do.
 *
 * An input that is not configured contributes nothing, so a profile without
 * agent options keeps the same policy fingerprint as every other non-Codex
 * kind. `ptc: false` is the adapter default and therefore also contributes
 * nothing.
 *
 * `effort`, `maxSteps` and `timeout` are deliberately excluded: mcode only
 * requires a resumed session to keep its `--prompt-mode`, and the other three
 * are per-run knobs that do not decide whether a stored session may resume.
 */
export function minimaxCodePolicyInputs(options: unknown): Record<string, unknown> {
  const parsed = parseMinimaxCodeAgentOptions(options, false);
  const inputs: Record<string, unknown> = {};
  if (parsed.promptMode) inputs.promptMode = parsed.promptMode;
  if (parsed.permission) inputs.permission = parsed.permission;
  if (parsed.ptc === true) inputs.ptc = true;
  return inputs;
}

/**
 * mcode headless has no read-only or workspace-write tier: `smart` asks for
 * confirmation and fails the whole turn, so unattended runs need `full`.
 * read-only therefore fails closed instead of silently running with full access.
 *
 * This deliberately contributes no `permission`: the executor merges the
 * mapped flags over the profile's `agent.options`, so emitting one here would
 * make an explicit profile `permission` unreachable.
 */
export function mapMinimaxCodeEffectiveAccess(access: EffectiveAccess): MinimaxCodeAccessFlags {
  switch (access) {
    case 'read-only':
      return { access, unsupported: 'read-only' };
    case 'workspace':
    case 'full':
      return { access };
    default: {
      const _never: never = access;
      return _never;
    }
  }
}

/** An explicit profile `permission` wins; every enforceable access level runs `full`. */
export function resolveMinimaxCodePermission(
  options: MinimaxCodeRunOptions,
): MinimaxCodePermission {
  return options.permission ?? 'full';
}

export function minimaxCodeAccessStatus(access: EffectiveAccess): string {
  if (access === 'read-only') {
    return 'unsupported（mcode headless 无法强制只读；该档位会拒绝运行，请改用 workspace 或 full）';
  }
  return 'full（mcode --permission full；headless 无法限制 workspace-write）';
}

function isPermission(value: unknown): value is MinimaxCodePermission {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);
}

function isPromptMode(value: unknown): value is MinimaxCodePromptMode {
  return typeof value === 'string' && (PROMPT_MODES as readonly string[]).includes(value);
}

function isAccess(value: unknown): value is EffectiveAccess {
  return typeof value === 'string' && (ACCESS_LEVELS as readonly string[]).includes(value);
}
