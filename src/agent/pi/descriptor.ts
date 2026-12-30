import { defineDescriptor } from '../definition';
import { PiAdapter } from './adapter';
import { resolvePiLaunch } from './launch';
import { piMetadata } from './metadata';

export const piDescriptor = defineDescriptor({
  ...piMetadata,
  acceptsImagePaths: false,
  acceptsRawResumeHandle: true,
  listResumeHistory: async () => [],
  detectionOrder: 8,
  stderrSignatures: Object.freeze([]),
  resolveProfileBinary: (profile) => profile.agent.binaryPath,
  detectBinary: async (command) => resolvePiLaunch({ binary: command ?? 'pi' }).resolvedPath,
  create: ({ profile, larkChannel }) => new PiAdapter({
    binary: profile.agent.binaryPath ?? piMetadata.binaryNames[0],
    agentOptions: profile.agent.options,
    preferenceModel: profile.preferences.model,
    larkChannel,
  }),
});
