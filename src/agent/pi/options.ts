import {
  asAgentOptionsObject,
  type AgentOptionsSchema,
  type EffectiveAccess,
} from '../types';

export const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

const ACCESS_LEVELS = ['read-only', 'workspace', 'full'] as const;
const PROFILE_KEYS = new Set(['model', 'thinking']);
const MODEL_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/;

export const PI_OPTIONS_PASTE_HINT =
  '请在 profile 配置中补上：\n"agent.options": { "model": "deepseek/deepseek-flash", "thinking": "max" }';

export const PI_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const;
export const PI_WORKSPACE_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write'] as const;

export interface PiAgentOptions {
  /** Pi model id in explicit provider/id form, e.g. deepseek/deepseek-flash. */
  model?: string;
  thinking?: PiThinkingLevel;
}

/** Per-run policy inputs merged in by mapPiEffectiveAccess. */
export interface PiRunOptions extends PiAgentOptions {
  access?: EffectiveAccess;
}

export interface PiAccessFlags {
  access: EffectiveAccess;
}

export interface PiRequiredOptionIssue {
  field: 'agent.options.model' | 'agent.options.thinking';
  expected: string;
  actual: 'missing';
  detail: string;
}

export interface PiPreferenceModelIssue {
  field: 'preferences.model';
  expected: 'default';
  actual: string;
  detail: string;
}

export function parsePiAgentOptions(
  value: unknown,
  strict = false,
): PiRunOptions {
  const raw = asAgentOptionsObject(value, 'pi');
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!PROFILE_KEYS.has(key)) {
        throw new Error(`unknown pi agent option: ${key}`);
      }
    }
  }
  const options: PiRunOptions = {};
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !MODEL_PATTERN.test(raw.model)) {
      throw new Error(`invalid pi agent option model: ${String(raw.model)}`);
    }
    options.model = raw.model;
  }
  if (raw.thinking !== undefined) {
    if (!isThinkingLevel(raw.thinking)) {
      throw new Error(`invalid pi agent option thinking: ${String(raw.thinking)}`);
    }
    options.thinking = raw.thinking;
  }
  if (raw.access !== undefined) {
    if (!isAccess(raw.access)) {
      throw new Error(`invalid pi agent option access: ${String(raw.access)}`);
    }
    options.access = raw.access;
  }
  return options;
}

export const piAgentOptionsSchema: AgentOptionsSchema = {
  parse: (value) => parsePiAgentOptions(value, true),
};

/**
 * Pi has no resume policy coupling (see piPolicyInputs), so the fingerprint
 * inputs stay empty for every configuration.
 */
export function piPolicyInputs(_options: unknown): Record<string, unknown> {
  return {};
}

export function mapPiEffectiveAccess(access: EffectiveAccess): PiAccessFlags {
  switch (access) {
    case 'read-only':
    case 'workspace':
    case 'full':
      return { access };
    default: {
      const _never: never = access;
      return _never;
    }
  }
}

/**
 * Fail-closed pre-run check: profile creation tolerates missing options, but a
 * Pi run must never fall back to Pi's own global default provider/model.
 */
export function requiredPiOptionsDiagnosticFields(
  options: PiRunOptions,
): PiRequiredOptionIssue[] {
  const issues: PiRequiredOptionIssue[] = [];
  if (!options.model) {
    issues.push({
      field: 'agent.options.model',
      expected: 'provider/model',
      actual: 'missing',
      detail: `缺少 Pi 模型配置（需 provider/id 形状）。${PI_OPTIONS_PASTE_HINT}`,
    });
  }
  if (!options.thinking) {
    issues.push({
      field: 'agent.options.thinking',
      expected: PI_THINKING_LEVELS.join('|'),
      actual: 'missing',
      detail: `缺少 Pi thinking 配置。${PI_OPTIONS_PASTE_HINT}`,
    });
  }
  return issues;
}

export function preferencesModelIssue(model: string): PiPreferenceModelIssue {
  return {
    field: 'preferences.model',
    expected: 'default',
    actual: model,
    detail:
      `Pi 的模型不使用 preferences.model（当前值：${model}）；请把模型改配到 agent.options.model（provider/id 形状），并把 preferences.model 保持为 default。`,
  };
}

export function piToolsForAccess(
  access: EffectiveAccess,
): readonly string[] | undefined {
  switch (access) {
    case 'read-only':
      return PI_READ_ONLY_TOOLS;
    case 'workspace':
      return PI_WORKSPACE_TOOLS;
    case 'full':
      return undefined;
    default: {
      const _never: never = access;
      return _never;
    }
  }
}

/**
 * Honest runtime access status: Pi has no sandbox, so the tool whitelist does
 * not provide path isolation. Never claim read-only isolates the filesystem.
 */
export function piAccessStatus(access: EffectiveAccess): string {
  switch (access) {
    case 'read-only':
      return 'read-only（--tools read,grep,find,ls --no-extensions --no-mcp；Pi 无沙箱，read/grep/find 仍可读取工作区外路径）';
    case 'workspace':
      return 'workspace（--tools read,grep,find,ls,edit,write --no-extensions --no-mcp；Pi 无沙箱，edit/write 可写工作区外路径）';
    case 'full':
      return 'full（使用 Pi 默认工具与扩展/MCP，不传工具白名单；Pi 无沙箱）';
    default: {
      const _never: never = access;
      return _never;
    }
  }
}

function isThinkingLevel(value: unknown): value is PiThinkingLevel {
  return typeof value === 'string' && (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

function isAccess(value: unknown): value is EffectiveAccess {
  return typeof value === 'string' && (ACCESS_LEVELS as readonly string[]).includes(value);
}
