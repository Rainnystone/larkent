import type { ProfileConfig } from '../../config/profile-schema';
import { BRIDGE_SYSTEM_PROMPT } from '../bridge-system-prompt';
import {
  defineMetadata,
  FOLLOW_DEFAULT,
  type CapabilityShape,
} from '../definition';
import {
  mapMinimaxCodeEffectiveAccess,
  minimaxCodeAccessStatus,
  minimaxCodeAgentOptionsSchema,
  minimaxCodePolicyInputs,
} from './options';

export function minimaxCodeCapability(
  profile?: Pick<ProfileConfig, 'permissions'>,
): CapabilityShape<'minimax-code', 'minimax-code-session'> {
  const maxAccess = profile?.permissions.maxAccess ?? 'full';
  return {
    agentId: 'minimax-code',
    sessionKind: 'minimax-code-session',
    promptInjection: 'append-system-prompt',
    systemPrompt: BRIDGE_SYSTEM_PROMPT,
    // mcode exposes no machine-readable session list, so the bridge cannot
    // offer its own history picker for this kind.
    supportsNativeHistory: false,
    callback: {
      marker: '__bridge_cb',
      legacyMarkers: [],
    },
    permissions: { maxAccess },
  };
}

export const minimaxCodeMetadata = defineMetadata({
  kind: 'minimax-code',
  displayName: 'MiniMax Code',
  binaryNames: ['mcode'],
  envBinVar: 'LARK_CHANNEL_MCODE_BIN',
  // mcode resolves models from its own provider config as `provider/model`, and
  // an unknown id silently falls back to another model, so the bridge only
  // offers "follow the CLI default".
  models: [FOLLOW_DEFAULT],
  replyMode: 'final-answer',
  resume: { flag: '--session', label: 'session' },
  sessionKind: 'minimax-code-session',
  promptInjection: 'append-system-prompt',
  supportsNativeHistory: false,
  requireInstalled: true,
  missingInstallMessage:
    '未检测到 MiniMax Code CLI（mcode）。请先安装并执行 `mcode login` 登录后再创建 minimax-code profile。',
  agentOptionsSchema: minimaxCodeAgentOptionsSchema,
  policyInputs: minimaxCodePolicyInputs,
  mapEffectiveAccess: mapMinimaxCodeEffectiveAccess,
  capability: (profile) => minimaxCodeCapability(profile),
  runtimeAccess: (profile) => ({
    label: 'permission',
    value: minimaxCodeAccessStatus(profile.permissions.defaultAccess),
  }),
});
