import type { ProfileConfig } from '../../config/profile-schema';
import { BRIDGE_SYSTEM_PROMPT } from '../bridge-system-prompt';
import {
  defineMetadata,
  FOLLOW_DEFAULT,
  type CapabilityShape,
} from '../definition';
import {
  mapPiEffectiveAccess,
  piAccessStatus,
  piAgentOptionsSchema,
  piPolicyInputs,
} from './options';

export function piCapability(
  profile?: Pick<ProfileConfig, 'permissions'>,
): CapabilityShape<'pi', 'pi-session'> {
  const maxAccess = profile?.permissions.maxAccess ?? 'full';
  return {
    agentId: 'pi',
    sessionKind: 'pi-session',
    promptInjection: 'append-system-prompt',
    systemPrompt: BRIDGE_SYSTEM_PROMPT,
    // Pi has no session list API the bridge can consume; /resume uses the
    // bridge session catalog/store instead.
    supportsNativeHistory: false,
    callback: {
      marker: '__bridge_cb',
      legacyMarkers: [],
    },
    permissions: { maxAccess },
  };
}

export const piMetadata = defineMetadata({
  kind: 'pi',
  displayName: 'Pi',
  binaryNames: ['pi'],
  envBinVar: 'LARK_CHANNEL_PI_BIN',
  // Pi resolves models from its own provider config and its global default is
  // m365/claude-opus (which 429s here), so the bridge never offers a model
  // picker and instead requires agent.options.model/thinking.
  models: [FOLLOW_DEFAULT],
  replyMode: 'final-answer',
  // --session-id opens an existing session in the current cwd or creates one;
  // it does not fail for an unknown id like --session does.
  resume: {
    flag: '--session-id',
    label: 'session',
    note:
      'Pi 的 --session-id 跨 cwd 找不到同 id 会话时会新建会话，旧上下文会丢失（Pi 会在 stderr 警告，bridge 日志会记录该 stderr 行）。',
  },
  sessionKind: 'pi-session',
  promptInjection: 'append-system-prompt',
  supportsNativeHistory: false,
  requireInstalled: true,
  missingInstallMessage:
    '未检测到 Pi CLI（pi）。请先安装 Node.js >= 22.19.0 与 `npm i -g @earendil-works/pi-coding-agent`，并完成 Pi 自身的登录/认证后再创建 pi profile。',
  agentOptionsSchema: piAgentOptionsSchema,
  policyInputs: piPolicyInputs,
  mapEffectiveAccess: mapPiEffectiveAccess,
  capability: (profile) => piCapability(profile),
  runtimeAccess: (profile) => ({
    label: 'permission',
    value: piAccessStatus(profile.permissions.defaultAccess),
  }),
});
