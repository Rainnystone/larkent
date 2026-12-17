import { SpawnFailed } from '../../runtime/errors';
import { agentSpawnEnv } from '../spawn-env';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import { runJsonlCli, wrapParsedTranslator } from '../runner/jsonl-cli-runner';
import {
  mergeAgentOptions,
  runAgentOptions,
  type AgentAdapter,
  type AgentBotIdentity,
  type AgentRun,
  type AgentRunOptions,
} from '../types';
import { buildMinimaxCodeArgs, MAX_MINIMAX_CODE_FILES } from './argv';
import { MinimaxCodeJsonlTranslator } from './jsonl';
import {
  MINIMAX_CODE_UNSUPPORTED_ACCESS_MESSAGE,
  parseMinimaxCodeAgentOptions,
  resolveMinimaxCodePermission,
  type MinimaxCodeRunOptions,
} from './options';

export interface MinimaxCodeAdapterOptions {
  binary?: string;
  agentOptions?: unknown;
  stopGraceMs?: number;
  larkChannel?: LarkChannelEnvContext;
}

export class MinimaxCodeAdapter implements AgentAdapter {
  readonly id = 'minimax-code';
  readonly displayName = 'MiniMax Code';

  private readonly binary: string;
  private readonly profileOptions: unknown;
  private readonly defaultStopGraceMs: number;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: MinimaxCodeAdapterOptions = {}) {
    this.binary = opts.binary ?? 'mcode';
    this.profileOptions = opts.agentOptions;
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'minimax-code',
      agentName: 'MiniMax Code',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  async prepareRun(opts?: AgentRunOptions): Promise<void> {
    // Refuse an unenforceable access level before spending a binary probe.
    if (opts) this.assertRunnable(this.runOptions(opts));
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'mcode binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for MinimaxCodeAdapter.run');
    }
    const options = this.runOptions(opts);
    this.assertRunnable(options);
    const files = opts.images ?? [];
    if (files.length > MAX_MINIMAX_CODE_FILES) {
      throw new Error(
        `mcode exec accepts at most ${MAX_MINIMAX_CODE_FILES} --file attachments; got ${files.length}`,
      );
    }

    return runJsonlCli({
      runId: opts.runId,
      binaryPath: this.binary,
      argv: buildMinimaxCodeArgs({
        cwd: opts.cwd,
        systemPrompt: buildBridgeSystemPrompt(this.botIdentity, opts.promptVariant),
        permission: resolveMinimaxCodePermission(options),
        ptc: options.ptc === true,
        ...(opts.resumeHandle ? { sessionId: opts.resumeHandle } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(options.promptMode ? { promptMode: options.promptMode } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
        ...(options.timeout ? { timeout: options.timeout } : {}),
        ...(files.length > 0 ? { files } : {}),
      }),
      cwd: opts.cwd,
      env: agentSpawnEnv(process.env, buildLarkChannelEnv(this.larkChannel, opts.toolEnv)),
      stdin: opts.prompt,
      translator: wrapParsedTranslator(new MinimaxCodeJsonlTranslator(), 'mcode'),
      stopGraceMs: opts.stopGraceMs ?? this.defaultStopGraceMs,
      spawnName: 'mcode',
      emptyStdoutDestroyMs: 50,
      missingTerminalOnSuccess: 'mcode exited before an exec.completed event',
      logFields: {
        hasSession: Boolean(opts.resumeHandle),
        // The policy access level cannot be enforced headlessly, so record the
        // permission the process actually runs with.
        permission: resolveMinimaxCodePermission(options),
        promptChars: opts.prompt.length,
        files: files.length,
        model: opts.model,
      },
    });
  }

  private runOptions(opts: AgentRunOptions): MinimaxCodeRunOptions {
    return parseMinimaxCodeAgentOptions(
      mergeAgentOptions(this.profileOptions, runAgentOptions(opts)),
      false,
    );
  }

  private assertRunnable(options: MinimaxCodeRunOptions): void {
    if (!options.unsupported) return;
    // A bare Error would reach the operator as an unclassified failure; a
    // diagnostic keeps the reason identifiable in logs and in the CLI.
    throw new SpawnFailed(
      MINIMAX_CODE_UNSUPPORTED_ACCESS_MESSAGE,
      undefined,
      'agent-access-unsupported',
      {
        code: 'agent-access-unsupported',
        agentId: 'minimax-code',
        agentName: 'MiniMax Code',
        command: this.binary,
        field: 'permissions.defaultAccess',
        expected: 'workspace | full',
        actual: 'read-only',
      },
    );
  }
}
