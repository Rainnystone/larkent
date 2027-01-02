import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentSpawnEnv } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import {
  AgentPreflightError,
  checkAgentAvailability,
  type AgentAvailability,
  type AgentPreflightDiagnostic,
} from '../preflight';
import { runJsonlCli, wrapParsedTranslator } from '../runner/jsonl-cli-runner';
import {
  mergeAgentOptions,
  runAgentOptions,
  type AgentAdapter,
  type AgentBotIdentity,
  type AgentRun,
  type AgentRunOptions,
} from '../types';
import { buildPiArgs } from './argv';
import { PiJsonlTranslator } from './jsonl';
import { PiLaunchError, resolvePiLaunch, type PiLaunch } from './launch';
import {
  hasRequiredPiOptions,
  PI_OPTIONS_PASTE_HINT,
  PiAgentOptionsError,
  parsePiAgentOptions,
  preferencesModelIssue,
  requiredPiOptionsDiagnosticFields,
  runModelIssue,
  type PiRequiredOptionIssue,
  type ValidatedPiRunOptions,
} from './options';

const PI_AGENT_ID = 'pi';
const PI_DISPLAY_NAME = 'Pi';

type PiOptionsValidation =
  | { ok: true; options: ValidatedPiRunOptions }
  | { ok: false; diagnostic: AgentPreflightDiagnostic };

export interface PiAdapterOptions {
  binary?: string;
  agentOptions?: unknown;
  /** profile.preferences.model; Pi rejects a non-default value instead of ignoring it. */
  preferenceModel?: string;
  stopGraceMs?: number;
  larkChannel?: LarkChannelEnvContext;
}

export class PiAdapter implements AgentAdapter {
  readonly id = PI_AGENT_ID;
  readonly displayName = PI_DISPLAY_NAME;

  private readonly binary: string;
  private readonly profileOptions: unknown;
  private readonly preferenceModel: string | undefined;
  private readonly defaultStopGraceMs: number;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: PiAdapterOptions = {}) {
    this.binary = opts.binary ?? 'pi';
    this.profileOptions = opts.agentOptions;
    this.preferenceModel = opts.preferenceModel;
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
    const validation = this.validateOptions(this.profileOptions);
    if (!validation.ok) return availabilityFailure(validation.diagnostic);
    const resolved = this.resolveLaunch();
    if (!resolved.ok) return availabilityFailure(resolved.diagnostic);
    const launch = resolved.launch;
    return checkAgentAvailability({
      agentId: PI_AGENT_ID,
      agentName: PI_DISPLAY_NAME,
      command: launch.command,
      binaryPath: launch.command,
      args: [...launch.argsPrefix, '--version'],
      includeRawOutput: true,
    });
  }

  async prepareRun(opts?: AgentRunOptions): Promise<void> {
    if (opts) {
      const validation = this.validateRunOptions(opts);
      if (!validation.ok) throw optionsSpawnFailed(validation.diagnostic);
    }
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'pi binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for PiAdapter.run');
    }
    const validation = this.validateRunOptions(opts);
    if (!validation.ok) throw optionsSpawnFailed(validation.diagnostic);
    const options = validation.options;
    const access = options.access ?? 'read-only';

    const resolved = this.resolveLaunch();
    if (!resolved.ok) {
      const message = resolved.error instanceof PiLaunchError
        ? 'pi launcher unavailable'
        : 'pi launcher resolution failed';
      throw new SpawnFailed(message, resolved.error, resolved.diagnostic.code, resolved.diagnostic);
    }
    const launch = resolved.launch;

    const systemPromptFile = writeSystemPromptFile(
      buildBridgeSystemPrompt(this.botIdentity, opts.promptVariant),
    );
    try {
      return runJsonlCli({
        runId: opts.runId,
        binaryPath: launch.command,
        argv: [
          ...launch.argsPrefix,
          ...buildPiArgs({
            model: options.model,
            thinking: options.thinking,
            systemPromptFile: systemPromptFile.path,
            ...(opts.resumeHandle ? { sessionId: opts.resumeHandle } : {}),
            access,
          }),
        ],
        cwd: opts.cwd,
        env: agentSpawnEnv(process.env, buildLarkChannelEnv(this.larkChannel, opts.toolEnv)),
        stdin: opts.prompt,
        translator: wrapParsedTranslator(new PiJsonlTranslator(), PI_AGENT_ID),
        cleanup: () => systemPromptFile.cleanup(),
        stopGraceMs: opts.stopGraceMs ?? this.defaultStopGraceMs,
        spawnName: PI_AGENT_ID,
        emptyStdoutDestroyMs: 50,
        missingTerminalOnSuccess: 'pi exited before an agent_settled event',
        logFields: {
          hasSession: Boolean(opts.resumeHandle),
          model: options.model,
          thinking: options.thinking,
          access,
          promptChars: opts.prompt.length,
        },
      });
    } catch (err) {
      systemPromptFile.cleanup();
      throw err;
    }
  }

  private resolveLaunch():
    | { ok: true; launch: PiLaunch }
    | { ok: false; error: unknown; diagnostic: AgentPreflightDiagnostic } {
    try {
      return { ok: true, launch: resolvePiLaunch({ binary: this.binary }) };
    } catch (err) {
      if (err instanceof PiLaunchError) {
        return { ok: false, error: err, diagnostic: launchDiagnostic(this.binary, err) };
      }
      return {
        ok: false,
        error: err,
        diagnostic: {
          code: 'agent-binary-resolve-failed',
          agentId: PI_AGENT_ID,
          agentName: PI_DISPLAY_NAME,
          command: this.binary,
          binaryPath: this.binary,
          detail: errorMessage(err),
        },
      };
    }
  }

  private validateRunOptions(opts: AgentRunOptions): PiOptionsValidation {
    return this.validateOptions(
      mergeAgentOptions(this.profileOptions, runAgentOptions(opts)),
      opts.model,
    );
  }

  private validateOptions(rawOptions: unknown, runModel?: string): PiOptionsValidation {
    if (this.preferenceModel && this.preferenceModel !== 'default') {
      return {
        ok: false,
        diagnostic: this.optionDiagnostic(preferencesModelIssue(this.preferenceModel)),
      };
    }
    if (runModel) {
      return { ok: false, diagnostic: this.optionDiagnostic(runModelIssue(runModel)) };
    }
    let parsed: ReturnType<typeof parsePiAgentOptions>;
    try {
      parsed = parsePiAgentOptions(rawOptions, false);
    } catch (err) {
      if (err instanceof PiAgentOptionsError) {
        return {
          ok: false,
          diagnostic: { ...err.diagnostic, command: this.binary },
        };
      }
      return {
        ok: false,
        diagnostic: {
          code: 'agent-options-invalid',
          agentId: PI_AGENT_ID,
          agentName: PI_DISPLAY_NAME,
          command: this.binary,
          field: 'agent.options',
          expected: 'provider/model model and thinking level',
          actual: 'invalid',
          detail: errorMessage(err) + '\n' + PI_OPTIONS_PASTE_HINT,
        },
      };
    }
    if (!hasRequiredPiOptions(parsed)) {
      return {
        ok: false,
        diagnostic: missingOptionsDiagnostic(
          this.binary,
          requiredPiOptionsDiagnosticFields(parsed),
        ),
      };
    }
    return { ok: true, options: parsed };
  }

  private optionDiagnostic(issue: {
    field: string;
    expected: string;
    actual: string;
    detail: string;
  }): AgentPreflightDiagnostic {
    return {
      code: 'agent-options-invalid',
      agentId: PI_AGENT_ID,
      agentName: PI_DISPLAY_NAME,
      command: this.binary,
      field: issue.field,
      expected: issue.expected,
      actual: issue.actual,
      detail: issue.detail,
    };
  }
}

function missingOptionsDiagnostic(
  command: string,
  issues: readonly PiRequiredOptionIssue[],
): AgentPreflightDiagnostic {
  const first = issues[0]!;
  const detail = issues.length === 1
    ? first.detail
    : '缺少必填选项：' + issues.map((issue) => issue.field).join('、') + '。\n' + PI_OPTIONS_PASTE_HINT;
  return {
    code: 'agent-options-invalid',
    agentId: PI_AGENT_ID,
    agentName: PI_DISPLAY_NAME,
    command,
    field: first.field,
    expected: first.expected,
    actual: first.actual,
    detail,
  };
}

function launchDiagnostic(command: string, err: PiLaunchError): AgentPreflightDiagnostic {
  return {
    code: err.code,
    agentId: PI_AGENT_ID,
    agentName: PI_DISPLAY_NAME,
    command,
    binaryPath: command,
    detail: err.detail ? err.message + '\n' + err.detail : err.message,
  };
}

function availabilityFailure(diagnostic: AgentPreflightDiagnostic): AgentAvailability {
  return { ok: false, error: new AgentPreflightError(diagnostic), diagnostic };
}

function optionsSpawnFailed(diagnostic: AgentPreflightDiagnostic): SpawnFailed {
  return new SpawnFailed(
    'pi options invalid',
    new AgentPreflightError(diagnostic),
    diagnostic.code,
    diagnostic,
  );
}

function writeSystemPromptFile(content: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-pi-'));
  const path = join(dir, 'append-system-prompt.md');
  try {
    writeFileSync(path, content, 'utf8');
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return {
    path,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
