import type { AgentInput, AgentResult } from './agent.types';
import { TaskError } from '../config';
import { changedRepositories, CoderWorkspace } from '../workspaces/coder-workspace';
/**
 * Fails the run when the CLI has no login stored in the workspace: an operator decision (log in
 * there once), never a capacity wait. `test` is a shell test on files under the workspace HOME.
 */
export async function requireWorkspaceLogin(
  ws: CoderWorkspace,
  input: AgentInput,
  provider: string,
  test: string,
  message: string,
) {
  const login = await ws.run(['sh', '-c', test], {
    taskId: input.taskId,
    provider,
    timeoutMs: 15000,
    at: 'none',
    agent: 'login-check',
  });
  if (!login.success) throw new TaskError(message, false);
}
/**
 * Runs an agent in the company's workspace and checks the operator's clones before and after:
 * a run that changed one fails naming it, and a read-only run that changed its own task folder
 * fails too. Nothing is undone.
 */
export async function guardedRemoteRun(
  ws: CoderWorkspace,
  input: AgentInput,
  run: () => Promise<AgentResult>,
): Promise<AgentResult> {
  const own = async () =>
    (
      await ws.run(
        ['sh', '-c', 'git rev-parse HEAD; GIT_OPTIONAL_LOCKS=0 git status --porcelain | sha1sum'],
        { taskId: input.taskId, agent: 'readonly-check', timeoutMs: 60000 },
      )
    ).stdout;
  const before = await ws.protectSnapshot(input.taskId);
  const ownBefore = input.readOnly ? await own() : undefined;
  const result = await run();
  const changed = changedRepositories(before, await ws.protectSnapshot(input.taskId));
  if (changed.length)
    throw new TaskError(
      `O agente alterou repositórios fora da pasta da tarefa: ${changed.join(', ')}. Se foi você editando no VS Code ao mesmo tempo, repita a tarefa. Nada foi desfeito.`,
      false,
    );
  if (ownBefore !== undefined && ownBefore !== (await own()))
    throw new TaskError(
      'Execução somente leitura (revisor/planejador) alterou a pasta da tarefa',
      false,
    );
  return result;
}
