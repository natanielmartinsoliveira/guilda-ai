import { CodexProvider } from '../src/agents/codex.provider';
import { GeminiProvider } from '../src/agents/gemini.provider';
type Answer = { success: boolean; exitCode: number; stdout: string; stderr: string };
const ok = (stdout = ''): Answer => ({ success: true, exitCode: 0, stdout, stderr: '' });
const fail: Answer = { success: false, exitCode: 1, stdout: '', stderr: '' };
const GEMINI_HELP = '--prompt --output-format --approval-mode --skip-trust --include-directories';
const CODEX_HELP = '--ask-for-approval';
const CODEX_EXEC_HELP = '--json --sandbox --ephemeral --config --image';
function workspace(
  cli: 'gemini' | 'codex',
  script: { login?: Answer; snapshot?: (n: number) => string } = {},
) {
  let snapshots = 0;
  const ws: any = {
    kind: 'coder',
    label: 'ws:/root/ai/t',
    attachmentsPath: '/root/ai/t/.ai-dev-team/attachments',
    cfg: { name: 'ws', protect: ['/workspaces'] },
    upload: jest.fn(),
    protectSnapshot: jest.fn(async () => script.snapshot?.(++snapshots) ?? 'same\n'),
    run: jest.fn(async (argv: string[]) => {
      const line = argv.join(' ');
      if (line === 'gemini --help') return ok(GEMINI_HELP);
      if (line === 'codex --help') return ok(CODEX_HELP);
      if (line === 'codex exec --help') return ok(CODEX_EXEC_HELP);
      if (line.includes('.gemini') || line.includes('auth.json')) return script.login ?? ok();
      if (argv[0] === 'gemini') return ok(JSON.stringify({ response: 'Feito.' }));
      if (argv[0] === 'codex')
        return ok(
          JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'Feito.' },
          }),
        );
      if (line.includes('rev-parse')) return ok('head\nhash');
      return ok();
    }),
  };
  const local = { run: jest.fn() };
  const input: any = {
    taskId: 't',
    tenantId: 'initech',
    credentialId: 'corp',
    prompt: 'faça',
    workspace: '/tmp/x',
    timeoutMs: 1000,
    remote: ws,
  };
  const call = () =>
    ws.run.mock.calls.find((c: any[]) => c[0][0] === cli && !c[0].includes('--help'));
  return { ws, local, input, call };
}
describe('gemini in the coder workspace', () => {
  test('runs gemini there, headless, with the prompt on stdin and no key from here', async () => {
    const { local, input, call } = workspace('gemini');
    const r = await new GeminiProvider(local as any, local as any).execute({
      ...input,
      model: 'gemini-2.5-pro',
    });
    expect(r).toMatchObject({ success: true, message: 'Feito.' });
    const [argv, opts] = call();
    expect(argv).toEqual(
      expect.arrayContaining([
        '--approval-mode',
        'auto_edit',
        '--output-format',
        'json',
        '--model',
        'gemini-2.5-pro',
      ]),
    );
    expect(opts).toMatchObject({ input: 'faça', provider: 'gemini', agent: 'coder' });
    expect(JSON.stringify(opts.env ?? {})).not.toMatch(/GEMINI_API_KEY/);
    expect(local.run).not.toHaveBeenCalled();
  });
  test('read-only runs use plan mode', async () => {
    const { local, input, call } = workspace('gemini');
    await new GeminiProvider(local as any, local as any).execute({
      ...input,
      readOnly: true,
      role: 'reviewer',
    });
    expect(call()[0]).toEqual(expect.arrayContaining(['--approval-mode', 'plan']));
  });
  test('no key stored in the workspace: an operator decision, and gemini never runs', async () => {
    const { local, input, call } = workspace('gemini', { login: fail });
    await expect(
      new GeminiProvider(local as any, local as any).execute(input),
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringMatching(/GEMINI_API_KEY/),
    });
    expect(call()).toBeUndefined();
  });
  test('a protected repository changed during the run fails the task', async () => {
    const { local, input } = workspace('gemini', {
      snapshot: (n) => (n === 1 ? '/workspaces/a h b s1\n' : '/workspaces/a h b s2\n'),
    });
    await expect(
      new GeminiProvider(local as any, local as any).execute(input),
    ).rejects.toMatchObject({
      message: expect.stringContaining('/workspaces/a'),
    });
  });
});
describe('codex in the coder workspace', () => {
  test('runs codex exec there with the stored login and the prompt on stdin', async () => {
    const { local, input, call } = workspace('codex');
    const r = await new CodexProvider(local as any, local as any).execute({
      ...input,
      effort: 'high',
    });
    expect(r).toMatchObject({ success: true, message: 'Feito.' });
    const [argv, opts] = call();
    expect(argv.slice(0, 4)).toEqual(['codex', '--ask-for-approval', 'never', 'exec']);
    expect(argv).toEqual(
      expect.arrayContaining([
        '--json',
        '--sandbox',
        'workspace-write',
        '-c',
        'model_reasoning_effort="high"',
        '-',
      ]),
    );
    expect(opts).toMatchObject({ input: 'faça', provider: 'codex' });
    expect(local.run).not.toHaveBeenCalled();
  });
  test('read-only runs use the read-only sandbox', async () => {
    const { local, input, call } = workspace('codex');
    await new CodexProvider(local as any, local as any).execute({ ...input, readOnly: true });
    expect(call()[0]).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
  });
  test('no codex login in the workspace: an operator decision, and codex never runs', async () => {
    const { local, input, call } = workspace('codex', { login: fail });
    await expect(
      new CodexProvider(local as any, local as any).execute(input),
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringMatching(/codex login/),
    });
    expect(call()).toBeUndefined();
  });
  test('other endpoints (a key from here) are refused in the workspace', async () => {
    const { local, input, ws } = workspace('codex');
    await expect(
      new CodexProvider(local as any, local as any).execute(input, 'openrouter'),
    ).rejects.toThrow(/workspace Coder/);
    expect(ws.run).not.toHaveBeenCalled();
  });
});
