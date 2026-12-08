import { Injectable } from '@nestjs/common';
import { AgentInput, AgentProvider, AgentResult, ATTACHMENTS_MOUNT } from './agent.types';
import { ProcessRunnerService } from './process-runner.service';
import { SandboxService } from './sandbox.service';
import { config, TaskError } from '../config';
import type { CoderWorkspace } from '../workspaces/coder-workspace';
import { guardedRemoteRun, requireWorkspaceLogin } from './remote-agent';
/** Gemini CLI reads its global context file from here (HOME is the sandbox's throwaway home). */
const GEMINI_CONTEXT = '/home/agent/.gemini/GEMINI.md';
/**
 * Gemini CLI (Google AI Studio key). The prompt goes through stdin; -p only switches to
 * headless mode. Edits are auto-approved, shell commands are not: headless mode denies them,
 * so the agent never runs commands (the orchestrator runs the project's tests). Read-only runs
 * use plan mode. Needs Node 20+ as the system `node`, the only one the sandbox sees.
 */
@Injectable()
export class GeminiProvider implements AgentProvider {
  constructor(
    private readonly runner: ProcessRunnerService,
    private readonly sandbox: SandboxService,
  ) {}
  async execute(input: AgentInput) {
    if (input.remote) return this.executeRemote(input, input.remote);
    const bin = config().GEMINI_BIN;
    const help = await this.runner.run(bin, ['--help'], {
      cwd: input.workspace,
      taskId: input.taskId,
      agent: 'capability-check',
      provider: 'gemini',
      timeoutMs: 15000,
    });
    if (!help.success || !HEADLESS.every((f) => help.stdout.includes(f)))
      throw new TaskError(
        'Installed Gemini CLI lacks required headless options (needs Node 20+); inspect gemini --help',
      );
    if (!input.apiKey) throw new TaskError('Gemini credentials require apiKey');
    const result = await this.sandbox.run(
      bin,
      // Attachments live outside the workspace: they must be added to it to be readable.
      geminiArgs(help.stdout, input, ATTACHMENTS_MOUNT),
      {
        cwd: input.workspace,
        taskId: input.taskId,
        tenantId: input.tenantId,
        credentialId: input.credentialId,
        apiKey: input.apiKey,
        apiKeyEnv: 'GEMINI_API_KEY',
        attachmentsDir: input.attachments?.dir,
        // The harness instructions become Gemini's global context; it has no skills/subagents.
        homeMounts: input.harness?.instructions
          ? [{ source: input.harness.instructions, target: GEMINI_CONTEXT }]
          : [],
        readOnly: input.readOnly,
        agent: input.role ?? 'coder',
        provider: 'gemini',
        timeoutMs: input.timeoutMs,
        input: input.prompt,
      },
    );
    return parseGemini(result);
  }
  /**
   * Inside the company's Coder workspace, with the key or login stored there ($HOME/.gemini):
   * the key never travels on a command line, and the operator's clones are checked before and
   * after, as with Claude.
   */
  private async executeRemote(input: AgentInput, ws: CoderWorkspace) {
    const help = await ws.run(['gemini', '--help'], {
      taskId: input.taskId,
      provider: 'gemini',
      timeoutMs: 30000,
      at: 'none',
      agent: 'capability-check',
    });
    if (!help.success || !HEADLESS.every((f) => help.stdout.includes(f)))
      throw new TaskError(
        `Gemini CLI do workspace ${ws.cfg.name} ausente ou sem as opções não interativas; confira gemini --help`,
      );
    await requireWorkspaceLogin(
      ws,
      input,
      'gemini',
      // Headless, the CLI also needs the auth type chosen in settings.json.
      '(grep -qs "^GEMINI_API_KEY=." "$HOME/.gemini/.env" || test -s "$HOME/.gemini/oauth_creds.json") && grep -qs selectedType "$HOME/.gemini/settings.json"',
      `Gemini sem chave no workspace ${ws.cfg.name}: grave GEMINI_API_KEY=… em ~/.gemini/.env e {"security":{"auth":{"selectedType":"gemini-api-key"}}} em ~/.gemini/settings.json lá dentro (ou faça o login do gemini no terminal do workspace)`,
    );
    if (input.attachments) await ws.upload(input.attachments.dir, '.ai-dev-team/attachments');
    const result = await guardedRemoteRun(ws, input, () =>
      ws.run(['gemini', ...geminiArgs(help.stdout, input, ws.attachmentsPath)], {
        taskId: input.taskId,
        agent: input.role ?? 'coder',
        provider: 'gemini',
        timeoutMs: input.timeoutMs,
        input: input.prompt,
        env: input.env,
      }),
    );
    return parseGemini(result);
  }
}
const HEADLESS = ['--prompt', '--output-format', '--approval-mode'];
/** Headless flags: edits auto-approved (plan mode when read-only), JSON out, prompt on stdin. */
function geminiArgs(help: string, input: AgentInput, attachments: string) {
  return [
    '--approval-mode',
    input.readOnly ? 'plan' : 'auto_edit',
    ...(help.includes('--skip-trust') ? ['--skip-trust'] : []),
    '--output-format',
    'json',
    ...(input.model ? ['--model', input.model] : []),
    ...(input.attachments && help.includes('--include-directories')
      ? ['--include-directories', attachments]
      : []),
    '--prompt',
    'Siga as instruções recebidas na entrada acima.',
  ];
}
function parseGemini(result: AgentResult): AgentResult {
  const out = geminiOutput(result.stdout);
  if (!result.success || out.error)
    return { ...result, success: false, errorText: out.error ?? undefined };
  if (out.response === undefined)
    return { ...result, success: false, stderr: 'Gemini returned invalid JSON' };
  return { ...result, raw: out.raw, message: out.response };
}
/** `gemini -o json` prints {response, stats} or {error: {type, message, code}}. */
export function geminiOutput(stdout: string) {
  // Warnings may precede the JSON document.
  const start = stdout.indexOf('{');
  let raw: { response?: unknown; error?: { message?: string; code?: unknown } } | undefined;
  try {
    raw = start < 0 ? undefined : JSON.parse(stdout.slice(start));
  } catch {
    raw = undefined;
  }
  const error = raw?.error
    ? [raw.error.code && `status ${String(raw.error.code)}`, raw.error.message]
        .filter(Boolean)
        .join(': ')
    : undefined;
  return {
    raw,
    error,
    response: typeof raw?.response === 'string' ? raw.response : undefined,
  };
}
