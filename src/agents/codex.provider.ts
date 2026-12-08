import { Injectable } from '@nestjs/common';
import { AgentInput, AgentProvider, AgentResult, ATTACHMENTS_MOUNT } from './agent.types';
import type { CoderWorkspace } from '../workspaces/coder-workspace';
import { guardedRemoteRun, requireWorkspaceLogin } from './remote-agent';
/** Matches CODEX_HOME set by the sandbox. */
const CODEX_HOME = '/home/agent/.codex';
/**
 * Other model providers reached through the Codex CLI. They must accept the OpenAI Responses
 * API as Codex sends it: Codex no longer supports chat completions (wire_api = "chat"), and
 * always sends fields such as client_metadata and non-function tools. Groq rejects those (and
 * its free tier allows less per minute than one Codex request); Gemini has no Responses API.
 */
export const CODEX_ENDPOINTS = {
  openrouter: {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
  },
} as const;
export type CodexEndpoint = keyof typeof CODEX_ENDPOINTS;
import { ProcessRunnerService } from './process-runner.service';
import { SandboxService } from './sandbox.service';
import { config, TaskError } from '../config';
@Injectable()
export class CodexProvider implements AgentProvider {
  constructor(
    private readonly runner: ProcessRunnerService,
    private readonly sandbox: SandboxService,
  ) {}
  /** endpoint: OpenAI itself, or one of CODEX_ENDPOINTS (key in that endpoint's variable). */
  async execute(input: AgentInput, endpoint: 'openai' | CodexEndpoint = 'openai') {
    if (input.remote) {
      if (endpoint !== 'openai')
        throw new TaskError(
          `Codex via ${endpoint} não roda no workspace Coder (só a conta OpenAI)`,
        );
      return this.executeRemote(input, input.remote);
    }
    const other = endpoint === 'openai' ? undefined : CODEX_ENDPOINTS[endpoint];
    const bin = config().CODEX_BIN;
    const execHelp = await codexCapabilities((args) =>
      this.runner.run(bin, args, {
        cwd: input.workspace,
        taskId: input.taskId,
        agent: 'capability-check',
        provider: 'codex',
        timeoutMs: 15000,
      }),
    );
    // Harness: instructions become Codex's global AGENTS.md; skills go to its skills folder.
    // Codex has no subagents, so harness agents are not used here.
    const harness = input.harness;
    const homeMounts = [
      ...(harness?.instructions
        ? [{ source: harness.instructions, target: `${CODEX_HOME}/AGENTS.md` }]
        : []),
      ...(harness?.skills ?? []).map((s) => ({
        source: s.path,
        target: `${CODEX_HOME}/skills/${s.name}`,
      })),
    ];
    const overrides = [
      ...effortOverride(input),
      ...(other
        ? [
            `model_provider="${endpoint}"`,
            `model_providers.${endpoint}.name="${other.name}"`,
            `model_providers.${endpoint}.base_url="${other.baseUrl}"`,
            `model_providers.${endpoint}.env_key="${other.keyEnv}"`,
            `model_providers.${endpoint}.wire_api="responses"`,
          ]
        : []),
    ];
    if (overrides.length && !execHelp.includes('--config'))
      throw new TaskError('Installed Codex lacks -c/--config overrides');
    const result = await this.sandbox.run(
      bin,
      codexArgs(execHelp, input, ATTACHMENTS_MOUNT, overrides),
      {
        cwd: input.workspace,
        taskId: input.taskId,
        tenantId: input.tenantId,
        credentialId: input.credentialId,
        apiKey: input.apiKey,
        attachmentsDir: input.attachments?.dir,
        homeMounts,
        readOnly: input.readOnly,
        ...(other ? { apiKeyEnv: other.keyEnv } : {}),
        agent: input.role ?? 'coder',
        provider: other ? endpoint : 'codex',
        timeoutMs: input.timeoutMs,
        input: input.prompt,
      },
      true,
      'codex',
    );
    return parseCodex(result);
  }
  /**
   * Inside the company's Coder workspace, with the login stored there ($HOME/.codex, from
   * `codex login`): nothing is mounted, and the operator's clones are checked before and after.
   */
  private async executeRemote(input: AgentInput, ws: CoderWorkspace) {
    const execHelp = await codexCapabilities((args) =>
      ws.run(['codex', ...args], {
        taskId: input.taskId,
        provider: 'codex',
        timeoutMs: 30000,
        at: 'none',
        agent: 'capability-check',
      }),
    );
    await requireWorkspaceLogin(
      ws,
      input,
      'codex',
      'test -s "${CODEX_HOME:-$HOME/.codex}/auth.json"',
      `Codex sem login no workspace ${ws.cfg.name}: abra o terminal do workspace e rode codex login`,
    );
    if (input.attachments) await ws.upload(input.attachments.dir, '.ai-dev-team/attachments');
    const overrides = effortOverride(input);
    if (overrides.length && !execHelp.includes('--config'))
      throw new TaskError('Codex do workspace sem -c/--config');
    const result = await guardedRemoteRun(ws, input, () =>
      ws.run(['codex', ...codexArgs(execHelp, input, ws.attachmentsPath, overrides)], {
        taskId: input.taskId,
        agent: input.role ?? 'coder',
        provider: 'codex',
        timeoutMs: input.timeoutMs,
        input: input.prompt,
        env: input.env,
      }),
    );
    return parseCodex(result);
  }
}
/** Checks the CLI's noninteractive options; returns `codex exec --help` (optional flags). */
async function codexCapabilities(help: (args: string[]) => Promise<AgentResult>) {
  let globalHelp = '',
    execHelp = '';
  for (const args of [['--help'], ['exec', '--help']]) {
    const r = await help(args);
    if (args[0] === 'exec') execHelp = r.stdout;
    else globalHelp = r.stdout;
    if (
      !r.success ||
      (args[0] === 'exec' && (!r.stdout.includes('--json') || !r.stdout.includes('--sandbox')))
    )
      throw new TaskError(
        'Installed Codex does not expose exec --json --sandbox; inspect codex exec --help',
      );
  }
  if (!globalHelp.includes('--ask-for-approval'))
    throw new TaskError('Codex lacks noninteractive approval policy');
  return execHelp;
}
/** -c values are TOML; effort is schema-validated, so quoting is safe. */
function effortOverride(input: AgentInput) {
  return input.effort
    ? [`model_reasoning_effort="${input.effort === 'max' ? 'xhigh' : input.effort}"`]
    : [];
}
/** `codex exec` with the prompt on stdin; attachments: the folder images are read from. */
function codexArgs(execHelp: string, input: AgentInput, attachments: string, overrides: string[]) {
  const optional = ['--ephemeral', '--ignore-user-config', '--ignore-rules'].filter((flag) =>
    execHelp.includes(flag),
  );
  // Images go to the model natively; other files are read from the folder via the prompt.
  const images = (input.attachments?.files ?? [])
    .filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.contentType))
    .map((f) => `${attachments}/${f.name}`);
  // --image takes several values; the following flag ends the list, never the "-" prompt.
  const imageArgs = images.length && execHelp.includes('--image') ? ['--image', ...images] : [];
  return [
    '--ask-for-approval',
    'never',
    'exec',
    ...imageArgs,
    ...(input.model ? ['--model', input.model] : []),
    ...overrides.flatMap((o) => ['-c', o]),
    '--json',
    '--sandbox',
    input.readOnly ? 'read-only' : 'workspace-write',
    ...optional,
    '-',
  ];
}
function parseCodex(result: AgentResult): AgentResult {
  return result.success
    ? { ...result, message: codexMessage(result.stdout) }
    : { ...result, errorText: codexErrors(result.stdout) };
}
/** Text of the last agent message in `codex exec --json` output (JSONL). */
export function codexMessage(stdout: string): string | undefined {
  let last: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      const item = event.item ?? event.msg;
      if (item?.type === 'agent_message') last = item.text ?? item.message ?? last;
    } catch {
      // Not an event line.
    }
  }
  return last;
}
/** Messages of error/failed events in `codex exec --json` output (JSONL), agent chatter excluded. */
export function codexErrors(stdout: string): string | undefined {
  const messages: string[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: { type?: string; message?: string; error?: { message?: string }; msg?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    // Older CLI versions nest the event under "msg".
    const e = (event.msg && typeof event.msg === 'object' ? event.msg : event) as typeof event;
    if (!/error|failed/i.test(e.type ?? '')) continue;
    const message = e.error?.message ?? e.message;
    if (message) messages.push(message);
  }
  return messages.length ? messages.join('\n') : undefined;
}
