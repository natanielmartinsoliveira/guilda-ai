import { Injectable, OnModuleInit } from '@nestjs/common';
import { DataSource, EntityTarget, IsNull, LessThan } from 'typeorm';
import { Channel, ConsumeMessage } from 'amqplib';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { attachmentsDir, revisionFolder } from '../attachments/attachments';
import { AgentInput, ATTACHMENTS_MOUNT } from '../agents/agent.types';
import { config, TaskError, log, redact } from '../config';
import {
  Task,
  Issue,
  Project,
  PullRequest,
  Outbox,
  AgentRun,
  Revision,
  StepPlan,
  StoryPlan,
  Decision,
  Clarification,
} from '../database/entities';
import {
  clarificationsFrom,
  clarificationsText,
  failureReason,
  MAX_QUESTIONS,
  NeedsInput,
  parseQuestions,
} from './decisions';
import {
  AgentRouter,
  CapacityError,
  roleTargets,
  RouterInput,
} from '../agents/agent-router.service';
import { AiRole } from '../tenants/tenants';
import { resolveHarness } from '../agents/harness';
import { DockerRunnerService } from '../agents/docker-runner.service';
import { auditable, ProcessRunnerService } from '../agents/process-runner.service';
import { TaskWorkspaces } from '../workspaces/task-workspaces.service';
import { TaskWorkspace } from '../workspaces/task-workspace';
import { CoderWorkspace } from '../workspaces/coder-workspace';
import {
  commentText,
  EVIDENCE_DIR,
  evidencePrompt,
  evidenceQuestion,
  readManifest,
} from '../evidence/evidence';
import { evidenceDir, kitDir } from '../evidence/evidence-store';
import { renderPrompt } from '../prompts/prompt-files';
import { projectLessons } from '../prompts/lessons';
import { cardSignature, fence, suspiciousPassages } from './injection';
import { isApproval } from '../methods/approval';
import { captureLesson } from '../prompts/lesson-capture';
import { language, t } from '../i18n';
import { loadMethod } from '../methods/method';
import { routeFromAnswer, routeQuestion, triageCard } from '../methods/route-choice';
import { formatsFor } from '../formats/formats';
import { MethodRunner, porcelainPaths, readOutcome, under } from '../methods/runner';
/** A rehearsal that was published as a draft PR (it is a delivery now). */
const promoted = (rehearsal: unknown) =>
  !!(rehearsal as { promoted?: boolean } | undefined)?.promoted;
import type { DecisionQuestion } from '../database/entities';
import { mapBrief } from '../methods/brief';
import { failingTests, failureDigest, onlyPreexisting } from './test-failures';
import { knowledgeList, uploadKnowledge } from '../knowledge/knowledge';
import {
  mergeRequestComment,
  MergeRequestReview,
  MergeRequestTests,
  preexisting,
} from '../reviews/mr-review';
import { SandboxService } from '../agents/sandbox.service';
import { GitRemote, GitService } from '../git/git.service';
import { MessagingService } from '../messaging/messaging.service';
import { DB_POOL } from '../database/data-source';
import { TenantRegistry, ProjectContext } from '../tenants/tenant-registry.service';
import { SourceEvent, SourceReporter } from '../sources/source-reporter.service';
import { assertTransition } from './status';
import { backOnly, frontSection } from './front-split';
import { DesignResult, DesignService } from '../design/design.service';
import { OrchestratorService } from './orchestrator.service';
import { notifyDecision, notifyPr, notifyRehearsal } from '../telegram/notify';
import { telegramEnabled } from '../telegram/enabled';
import { ChecksResult, ChecksService, checksSummary } from '../checks/checks.service';
import {
  parsePrSections,
  prTitle,
  parseReview,
  parseTag,
  renderPrTemplate,
  reviewSummary,
  Review,
  ReviewOutcome,
  withProjectRules,
} from './pr-description';
const messageSchema = z
  .object({
    taskId: z.uuid(),
    issueId: z.uuid(),
    type: z.enum(['CODE', 'REVISE', 'REVIEW']),
    // Informational: the provider actually used is chosen per run by the credential fallback.
    provider: z.enum(['codex', 'claude', 'openrouter', 'gemini']).nullish(),
    revisionId: z.uuid().nullish(),
  })
  .refine((m) => (m.type === 'REVISE') === !!m.revisionId);
/** One commit per sub-task, named after its card so the tracker links it. */
export const stepCommit = (key: string, title: string, pattern?: string) =>
  (pattern ? prTitle(pattern, key, title) : `feat(ai): ${key} ${title}`).slice(0, 200);
/** Tasks and revisions share status, attempts, stage and result semantics. */
type Job = Task | Revision;
type JobEntity = typeof Task | typeof Revision;
interface JobRun {
  kind: 'task' | 'revision';
  entity: JobEntity;
  job: Job;
  tenantId: string;
  outbox: { taskId: string; revisionId?: string };
  execute(): Promise<void>;
  /** Feedback after the delivery is settled; must never throw. */
  succeeded(): Promise<void>;
  failed(error: string): Promise<void>;
}
interface WorkContext {
  tenant: ProjectContext['tenant'];
  /** Project configuration (tenants.yaml). */
  cfg: ProjectContext['project'];
  host: ProjectContext['host'];
  issue: Issue;
  /** Project row (database). */
  project: Project;
  remote: GitRemote;
  /** Where the task's working copy lives (this machine or the company's Coder workspace). */
  ws: TaskWorkspace;
}
interface ChangeSpec {
  task: Task;
  job: Job;
  entity: JobEntity;
  ctx: WorkContext;
  /** Leaves the workspace on the branch base and records job.result.baseSha on first run. */
  prepareBase(): Promise<void>;
  prompt(): Promise<{ prompt: string; attachments?: AgentInput['attachments'] }>;
  commitMessage: string;
  /** Card text to plan before coding (cards without sub-tasks), when a planner is set. */
  planFor?: string;
  /** The card's Front-end part, done after the rest by the frontend role, in its own commit. */
  front?: FrontPhase;
  /** Runs once the change is committed, before push or the end of a rehearsal. */
  afterCommit?(): Promise<void>;
  /** What the base's failing tests are to the delivery (a standard-flow route's baseline). */
  baseline?: 'discount' | 'improve';
  /** Rounds of the fixer (a standard-flow route's fixes; default TEST_FIX_ATTEMPTS). */
  fixes?: number;
}
interface FrontPhase {
  /** Where the design comes from; may stop for the operator (before any AI is spent). */
  design(clarifications: Clarification[]): Promise<DesignResult>;
  prompt(
    design: DesignResult,
  ): Promise<{ prompt: string; attachments?: AgentInput['attachments'] }>;
  backCommitMessage: string;
  commitMessage: string;
}
/**
 * Acks and nacks on a channel that closed during the run (another task of the company failed, or
 * RabbitMQ restarted) throw; the job state is already saved and the redelivery settles the
 * message, so that must never turn into a failure of the job.
 */
function settle(action: () => void) {
  try {
    action();
  } catch {
    log('worker.settle_skipped');
  }
}
const NO_CHANGES = (error: unknown) =>
  error instanceof TaskError && error.message.startsWith('NO_CHANGES');
@Injectable()
export class TaskWorkerService implements OnModuleInit {
  constructor(
    private readonly db: DataSource,
    private readonly messaging: MessagingService,
    private readonly router: AgentRouter,
    private readonly sandbox: SandboxService,
    private readonly git: GitService,
    private readonly tenants: TenantRegistry,
    private readonly reporter: SourceReporter,
    private readonly containers: DockerRunnerService,
    private readonly orchestrator: OrchestratorService,
    private readonly checks: ChecksService,
    private readonly design: DesignService = new DesignService(),
    // Shared with GitService in the worker module: the task's workspace binding.
    private readonly workspaces: TaskWorkspaces = new TaskWorkspaces(new ProcessRunnerService(db)),
  ) {}
  onModuleInit() {
    // One queue per company, each with its own limit: a busy company never holds back another.
    const slots = this.tenants
      .all()
      .map((t) => ({ tenantId: t.id, concurrency: t.worker.concurrency }));
    // The legacy queue adds one; some connections stay free for the outbox and short queries.
    const atOnce = 1 + slots.reduce((sum, s) => sum + s.concurrency, 0);
    if (atOnce > DB_POOL - 5)
      throw new Error(
        `worker: up to ${atOnce} tasks at once (1 + every company's worker.concurrency) do not fit the database pool of ${DB_POOL}`,
      );
    this.messaging.consume((m, c) => this.handle(m, c), slots);
  }
  async handle(message: ConsumeMessage, channel: Channel) {
    let body: z.infer<typeof messageSchema>;
    try {
      body = messageSchema.parse(JSON.parse(message.content.toString()));
    } catch {
      settle(() => channel.nack(message, false, false));
      return;
    }
    const lock = this.db.createQueryRunner();
    await lock.connect();
    try {
      // Session lock per task: the task and its revisions never run concurrently, and it is
      // released by PostgreSQL if the worker dies.
      await lock.query('SELECT pg_advisory_lock(hashtext($1))', [body.taskId]);
      const task = await this.db.getRepository(Task).findOneBy({ id: body.taskId });
      if (!task || task.issueId !== body.issueId) {
        settle(() => channel.nack(message, false, false));
        return;
      }
      if (body.type === 'REVIEW') {
        if (task.type !== 'REVIEW') {
          settle(() => channel.nack(message, false, false));
          return;
        }
        await this.runJob(
          {
            kind: 'task',
            entity: Task,
            job: task,
            tenantId: task.tenantId,
            outbox: { taskId: task.id },
            execute: () => this.reviewMergeRequest(task),
            succeeded: () => this.reviewDone(task),
            failed: (error) => this.taskFailed(task, error),
          },
          message,
          channel,
        );
        return;
      }
      if (body.type === 'CODE') {
        if (task.type !== 'CODE') {
          settle(() => channel.nack(message, false, false));
          return;
        }
        await this.runJob(
          {
            kind: 'task',
            entity: Task,
            job: task,
            tenantId: task.tenantId,
            outbox: { taskId: task.id },
            execute: () => this.execute(task),
            succeeded: () => this.taskDone(task),
            failed: (error) => this.taskFailed(task, error),
          },
          message,
          channel,
        );
        return;
      }
      const revision = await this.db
        .getRepository(Revision)
        .findOneBy({ id: body.revisionId!, taskId: task.id });
      if (!revision) {
        settle(() => channel.nack(message, false, false));
        return;
      }
      await this.runJob(
        {
          kind: 'revision',
          entity: Revision,
          job: revision,
          tenantId: task.tenantId,
          outbox: { taskId: task.id, revisionId: revision.id },
          execute: () => this.revise(task, revision),
          succeeded: () => this.revisionDone(task, revision),
          failed: (error) => this.revisionFailed(task, revision, error),
        },
        message,
        channel,
      );
    } finally {
      await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [body.taskId]).catch(() => {});
      await lock.release();
    }
  }
  private async runJob(run: JobRun, message: ConsumeMessage, channel: Channel) {
    const { job, kind } = run;
    const entity = run.entity as EntityTarget<Job>;
    const repo = this.db.getRepository<Job>(entity);
    const ids = { taskId: run.outbox.taskId, revisionId: run.outbox.revisionId };
    if (job.status === 'SUCCESS') {
      settle(() => channel.ack(message));
      return;
    }
    // WAITING: only the operator's answer queues the job again; a stale message is dropped.
    if (job.status === 'FAILED' || job.status === 'CANCELLED' || job.status === 'WAITING') {
      settle(() => channel.nack(message, false, false));
      return;
    }
    if (job.attempts >= config().MAX_ATTEMPTS) {
      const error = 'Retry limit reached after interrupted attempt';
      await this.db.transaction(async (em) => {
        await em.update(entity, job.id, { status: 'FAILED', error });
        const decision = await em.save(Decision, this.failureDecision(run, error));
        await notifyDecision(em, decision.id);
      });
      settle(() => channel.nack(message, false, false));
      return;
    }
    if (job.status === 'RUNNING') {
      // Previous worker died. Its session lock is gone; close incomplete audit records.
      await this.db.getRepository(AgentRun).update(
        { taskId: run.outbox.taskId, status: 'RUNNING' },
        {
          status: 'FAILED',
          stderr: 'Worker interrupted',
          exitCode: -1,
          finishedAt: new Date(),
        },
      );
    } else assertTransition(job.status, 'RUNNING');
    job.status = 'RUNNING';
    job.attempts++;
    job.error = null;
    await repo.save(job);
    log(`${kind}.started`, { ...ids, provider: job.provider, attempt: job.attempts });
    try {
      await run.execute();
      assertTransition(job.status, 'SUCCESS');
      job.status = 'SUCCESS';
      job.stage = job.result?.rehearsal && !promoted(job.result.rehearsal) ? 'REHEARSED' : 'DONE';
      await repo.save(job);
      log(`${kind}.success`, { ...ids, status: job.status });
      settle(() => channel.ack(message));
      await run.succeeded();
    } catch (caught) {
      let error = caught;
      if (error instanceof NeedsInput) {
        // Copied out: TypeScript does not keep the narrowing of a `let` inside callbacks.
        const questions = error.questions;
        const asked = await this.db.getRepository(Decision).countBy({
          taskId: run.outbox.taskId,
          revisionId: run.outbox.revisionId ?? IsNull(),
          type: 'question',
        });
        if (error.unlimited || asked < MAX_QUESTIONS) {
          // The AI asked instead of guessing: wait for the operator, without spending an attempt.
          assertTransition(job.status, 'WAITING');
          job.status = 'WAITING';
          job.stage = 'WAITING_INPUT';
          job.attempts--;
          job.error = null;
          await this.db.transaction(async (em) => {
            await em.save(entity, job);
            const decision = await em.save(Decision, {
              tenantId: run.tenantId,
              taskId: run.outbox.taskId,
              revisionId: run.outbox.revisionId ?? null,
              type: 'question',
              status: 'open',
              // Questions come from an agent that read the workspace: never forward a secret.
              questions: questions.map((q) => ({
                text: redact(q.text),
                ...(q.options ? { options: q.options.map(redact) } : {}),
                ...(q.brief ? { brief: mapBrief(q.brief, redact) } : {}),
              })),
            });
            await notifyDecision(em, decision.id);
          });
          log(`${kind}.waiting_input`, { ...ids, questions: questions.length });
          settle(() => channel.ack(message));
          return;
        }
        error = new TaskError(
          `Card ambíguo demais: ${MAX_QUESTIONS} rodadas de dúvidas e ainda há perguntas: ${questions
            .map((q) => q.text)
            .join(' | ')
            .slice(0, 1500)}`,
        );
      }
      job.error = redact(`${job.stage}: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof CapacityError) {
        // Nothing is wrong with the job: wait for the first credential to recover.
        // The attempt is given back so waiting never exhausts MAX_ATTEMPTS.
        assertTransition(job.status, 'PENDING');
        job.status = 'PENDING';
        job.stage = 'WAITING_CAPACITY';
        job.attempts--;
        job.result = { ...job.result, agentAttempts: error.attempts };
        await this.db.transaction(async (em) => {
          await em.save(entity, job);
          await em.save(Outbox, { ...run.outbox, availableAt: error.until });
        });
        log(`${kind}.waiting_capacity`, { ...ids, until: error.until.toISOString() });
        settle(() => channel.nack(message, false, false));
        return;
      }
      const retry =
        error instanceof TaskError && error.retryable && job.attempts < config().MAX_ATTEMPTS;
      assertTransition(job.status, retry ? 'PENDING' : 'FAILED');
      job.status = retry ? 'PENDING' : 'FAILED';
      await this.db.transaction(async (em) => {
        await em.save(entity, job);
        if (retry)
          await em.save(Outbox, {
            ...run.outbox,
            availableAt: new Date(Date.now() + config().RETRY_DELAY_MS * job.attempts),
          });
        else {
          const decision = await em.save(Decision, this.failureDecision(run, job.error!));
          await notifyDecision(em, decision.id);
        }
      });
      log(`${kind}.failed`, { ...ids, status: job.status, error: job.error, retry });
      // A failure that keeps coming back on the project becomes a suggested lesson.
      if (!retry && job.error) await captureLesson(this.db, run.outbox.taskId, job.error);
      // Failed delivery retained in DLQ; a retry has its own durable outbox record.
      settle(() => channel.nack(message, false, false));
      if (job.status === 'FAILED') await run.failed(job.error);
    }
  }
  /** A final failure becomes the operator's decision: retry, retry with instructions, cancel. */
  private failureDecision(run: JobRun, error: string): Partial<Decision> {
    return {
      tenantId: run.tenantId,
      taskId: run.outbox.taskId,
      revisionId: run.outbox.revisionId ?? null,
      type: 'failure',
      status: 'open',
      reason: failureReason(error),
      details: error.slice(-4000),
    };
  }
  /**
   * Tracker feedback happens after the delivery is settled and can never change its outcome.
   * `key` targets another card of the same source (a sub-task); default: the task's card.
   */
  private async report(task: Task, event: SourceEvent, key?: string) {
    try {
      const issue = await this.db.getRepository(Issue).findOneByOrFail({ id: task.issueId });
      await this.reporter.report(
        this.tenants.tenant(task.tenantId),
        { source: issue.source, externalKey: key ?? issue.externalKey },
        event,
      );
    } catch (error) {
      log('source.report_failed', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  private async taskDone(task: Task) {
    // Rehearsal: nothing was published, so no PR notice; the card only shows the delivery done.
    if (task.result?.rehearsal && !promoted(task.result.rehearsal)) {
      await this.report(task, { type: 'built' });
      return this.announceRehearsal(task, task.result.rehearsal);
    }
    const prUrl = String(task.result?.prUrl);
    const issue = await this.db.getRepository(Issue).findOneBy({ id: task.issueId });
    // Best effort, like tracker feedback: a failed warning never changes the delivery.
    if (telegramEnabled())
      await this.db
        .transaction((em) =>
          notifyPr(em, {
            tenantId: task.tenantId,
            taskId: task.id,
            card: issue?.externalKey ?? '',
            title: issue?.title ?? '',
            prUrl,
          }),
        )
        .catch((error: unknown) =>
          log('telegram.enqueue_failed', {
            taskId: task.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    if (issue?.meta?.story) {
      await this.report(task, { type: 'pr', prUrl });
      // A sub-task started on its own: the rest of the story is not this delivery's.
      if (issue.meta.single) return;
      return this.advanceStory(task, issue.meta.story);
    }
    const steps = issue?.meta?.steps ?? [];
    if (!steps.length) return this.report(task, { type: 'pr', prUrl });
    await this.report(
      task,
      { type: 'step-done', prUrl, commit: String(task.result?.commitSha) },
      steps[0].key,
    );
    if (steps.length > 1)
      await this.report(task, { type: 'pr-opened', prUrl, remaining: steps.length - 1 });
    await this.advance(task, prUrl);
  }
  /** The review's outcome goes to the source (move, or back to whoever owned the card before). */
  private async reviewDone(task: Task) {
    const review = task.result?.mrReview as MergeRequestReview | undefined;
    if (!review) return;
    await this.report(task, {
      type: 'reviewed',
      approved: !!review.approved,
      ...(review.previousOwner ? { previousOwner: review.previousOwner } : {}),
    });
  }
  /**
   * The code review of the merge request a card points to (a REVIEW task): its branch checked
   * out at the commit under review, the project's tests, then the reviewer, read-only and with
   * the company's references. The review goes to the merge request as one comment; nothing is
   * committed or pushed.
   */
  async reviewMergeRequest(task: Task) {
    const ctx = await this.context(task);
    const state = (task.result ??= {});
    const mr = state.mrReview as MergeRequestReview;
    // Commented already (a retry after the comment went out): the review is done.
    if (mr.commented) return;
    await this.stage(task, Task, 'WORKSPACE');
    await this.git.prepare(task, mr.sourceBranch, ctx.remote, {
      resetToBase: true,
      hidden: ctx.cfg.hiddenFiles,
    });
    // The target branch, for the diff: the clone holds only the merge request's.
    await this.git.git(
      task,
      ['fetch', '--no-tags', ctx.remote.url, `refs/heads/${mr.targetBranch}`],
      { remote: ctx.remote },
    );
    mr.base = (await this.git.git(task, ['merge-base', 'FETCH_HEAD', 'HEAD'])).trim();
    mr.head = (await this.git.git(task, ['rev-parse', 'HEAD'])).trim();
    await uploadKnowledge(ctx.ws, ctx.tenant.packDir, ctx.cfg.knowledge);
    const tests = await this.mergeRequestTests(task, ctx);
    state.mrTests = tests;
    // Dependencies that would not install say nothing about the merge request: the review
    // stops here, before any comment, until the environment is fixed and it is retried.
    if (!tests.ran)
      throw new TaskError(`Dependency preparation failed: ${tests.output ?? ''}`.slice(0, 3000));
    await this.stage(task, Task, 'REVIEW');
    // A company without a reviewer of its own reviews with its coder's credentials.
    const run = await this.router.run(
      ctx.tenant,
      roleTargets(ctx.tenant, 'reviewer').length ? 'reviewer' : 'coder',
      {
        taskId: task.id,
        tenantId: task.tenantId,
        workspace: task.workspace,
        ...(ctx.ws.kind === 'coder' ? { remote: ctx.ws as CoderWorkspace } : {}),
        readOnly: true,
        phase: 'review',
        prompt: await this.render(ctx, 'mr-review.md', {
          NUMBER: String(mr.number),
          SOURCE: mr.sourceBranch,
          TARGET: mr.targetBranch,
          BASE: mr.base,
          TESTS: tests.passed
            ? t('review.mr.promptPassed', { command: tests.command })
            : `${t('review.mr.promptFailed', {
                command: tests.command,
                code: String(tests.exitCode),
                output: tests.output ?? '',
              })}${
                tests.baseline && !tests.baseline.passed
                  ? t('review.mr.promptBaseline', {
                      base: mr.base!.slice(0, 8),
                      output: tests.baseline.output ?? '',
                    })
                  : ''
              }`,
          ISSUE: `${task.instructions}\n\nMerge request !${mr.number}: ${mr.title}\n${mr.description}`,
        }),
      },
      async () => {},
    );
    this.record(task, run.attempts, run.credential.provider);
    if (!run.result.success)
      throw new TaskError(`Reviewer failed: ${run.result.errorText ?? run.result.stderr}`, true);
    const review = parseReview(run.result.message);
    if (!review) throw new TaskError('Reviewer answered without a valid <revisao> block', true);
    // Failing tests never pass a review, whatever the reader thought of the code.
    mr.verdict = review.verdict;
    mr.issues = review.issues;
    mr.summary = review.summary;
    mr.approved = review.verdict === 'aprovado' && (tests.passed || preexisting(tests));
    await this.stage(task, Task, 'COMMENT');
    await ctx.host.commentOnPullRequest(
      ctx.cfg.repository,
      mr.number,
      redact(mergeRequestComment(mr, tests)),
    );
    mr.commented = true;
    await this.db.getRepository(Task).save(task);
    // The checkout served the reading only: its folder (dependencies included) goes now.
    await ctx.ws
      .destroy()
      .then(() => (state.discarded = true))
      .catch((error: unknown) =>
        log('review.discard_failed', {
          taskId: task.id,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error),
        }),
      );
  }
  /** The project's prepare and tests on the merge request's code (no fixer: nothing is changed). */
  private async mergeRequestTests(task: Task, ctx: WorkContext): Promise<MergeRequestTests> {
    const command = ctx.cfg.test.join(' ');
    const tail = (r: { stdout: string; stderr: string }) =>
      auditable(redact(`${r.stdout}\n${r.stderr}`.trim()).split('\n').slice(-40).join('\n'));
    if (ctx.cfg.prepare.length) {
      await this.stage(task, Task, 'DEPENDENCIES');
      const r = await this.command(task, ctx, ctx.cfg.prepare, 'dependencies', true);
      if (!r.success) return { ran: false, passed: false, command, output: tail(r) };
    }
    const run = async () => {
      const before = await this.git.changedPaths(task);
      const r = await this.command(task, ctx, ctx.cfg.test, 'tester', false);
      await this.git.revertSideEffects(task, before);
      return r;
    };
    await this.stage(task, Task, 'TESTS');
    const r = await run();
    const tests: MergeRequestTests = {
      ran: true,
      passed: r.success,
      command,
      exitCode: r.exitCode,
      output: tail(r),
    };
    if (r.success) return tests;
    // Failing: the same suite where the merge request leaves its target. What already failed
    // there is not the merge request's doing.
    // The branch never moves (the workspace's guard): the files take the base's content, the
    // ones the merge request added go away, and HEAD is restored afterwards.
    await this.stage(task, Task, 'BASELINE');
    const mr = task.result!.mrReview as MergeRequestReview;
    const added = (
      await this.git.git(task, ['diff', '--name-only', '--diff-filter=A', mr.base!, 'HEAD'])
    )
      .split('\n')
      .filter(Boolean);
    await this.git.git(task, ['checkout', mr.base!, '--', '.']);
    try {
      if (added.length) await this.git.git(task, ['rm', '-q', '--ignore-unmatch', '--', ...added]);
      const b = await run();
      tests.baseline = { passed: b.success, exitCode: b.exitCode, output: tail(b) };
    } finally {
      await this.git.git(task, ['reset', '-q', '--hard', 'HEAD']);
    }
    return tests;
  }
  /**
   * A method's own phases run before the project's tests, so its base was never measured: with
   * baselineTests, the tests run once on the commit the task started from, and what already
   * failed there never counts against the delivery. The branch never moves (the workspace's
   * guard): the work not committed yet is stashed (some routes commit after the tests), the files
   * take the base's content, the ones the task added go away, and HEAD and the stash come back
   * afterwards.
   */
  private async methodBaseline(spec: ChangeSpec) {
    const { task, job, ctx } = spec;
    const state = job.result!;
    if (!ctx.cfg.baselineTests || state.baseline || !state.baseSha) return;
    const base = String(state.baseSha);
    const added = (
      await this.git.git(task, ['diff', '--name-only', '--diff-filter=A', base, 'HEAD'])
    )
      .split('\n')
      .filter(Boolean);
    const pending = (await this.git.git(task, ['status', '--porcelain'])).trim() !== '';
    if (pending)
      await this.git.git(task, [
        'stash',
        'push',
        '-q',
        '--include-untracked',
        '-m',
        'guilda baseline',
      ]);
    try {
      await this.git.git(task, ['checkout', base, '--', '.']);
      try {
        if (added.length)
          await this.git.git(task, ['rm', '-q', '--ignore-unmatch', '--', ...added]);
        await this.baseline(spec);
      } finally {
        await this.git.git(task, ['reset', '-q', '--hard', 'HEAD']);
      }
    } finally {
      if (pending) await this.git.git(task, ['stash', 'pop', '-q']);
    }
  }
  /** Telegram: the rehearsal is ready to be checked in the workspace. Best effort. */
  private async announceRehearsal(task: Task, rehearsal: unknown, revision?: number) {
    if (!telegramEnabled()) return;
    const r = rehearsal as { workspace: string; branch: string; commitSha: string };
    const issue = await this.db.getRepository(Issue).findOneBy({ id: task.issueId });
    await this.db
      .transaction((em) =>
        notifyRehearsal(em, {
          tenantName: this.tenants.tenant(task.tenantId).name,
          card: issue?.externalKey ?? '',
          title: issue?.title ?? '',
          workspace: r.workspace,
          branch: r.branch,
          commitSha: r.commitSha,
          revision,
          evidence: (task.result?.evidence as { shots?: unknown[] } | undefined)?.shots?.length,
        }),
      )
      .catch((error: unknown) =>
        log('telegram.enqueue_failed', {
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }
  /** Queues the next sub-task step, or closes the delivery when every step is in. */
  private async advance(task: Task, prUrl: string) {
    try {
      const progress = await this.orchestrator.nextStep(task);
      if (progress.state === 'queued')
        await this.report(task, { type: 'step-started' }, progress.step.key);
      if (progress.state === 'complete') await this.report(task, { type: 'completed', prUrl });
    } catch (error) {
      log('task.advance_failed', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  private async taskFailed(task: Task, error: string) {
    await this.report(task, { type: 'failed', error });
    // A stacked chain stops here until this sub-task is retried; the story card says why.
    const issue = await this.db.getRepository(Issue).findOneBy({ id: task.issueId });
    const story = issue?.meta?.story;
    if (story)
      await this.report(
        task,
        { type: 'failed', error: `${issue.externalKey}: ${error}` },
        story.key,
      );
  }
  /** Stacked sub-tasks: the next one starts from this branch; the story card follows along. */
  private async advanceStory(task: Task, story: StoryPlan) {
    try {
      const progress = await this.orchestrator.nextStackedStep(task);
      if (progress.state === 'queued')
        await this.report(task, { type: 'step-started' }, progress.step.key);
      if (progress.state === 'complete')
        await this.report(task, { type: 'story-done', branch: story.branch }, story.key);
    } catch (error) {
      log('task.advance_failed', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.report(
        task,
        {
          type: 'failed',
          error: `não foi possível iniciar a próxima sub-tarefa: ${error instanceof Error ? error.message : String(error)}`,
        },
        story.key,
      );
    }
  }
  private async revisionDone(task: Task, revision: Revision) {
    // Rehearsal: nothing published, nobody to tell but the operator.
    if (revision.result?.rehearsal)
      return this.announceRehearsal(task, revision.result.rehearsal, revision.number);
    await this.commentRevision(task, revision);
    const prUrl = String(revision.result?.prUrl);
    const commit = String(revision.result?.commitSha);
    if (revision.origin !== 'jira-subtask')
      return this.report(task, { type: 'revised', prUrl, commit });
    await this.report(
      task,
      { type: 'step-done', prUrl, commit },
      revision.externalKey ?? undefined,
    );
    await this.advance(task, prUrl);
  }
  private async revisionFailed(task: Task, revision: Revision, error: string) {
    await this.commentRevision(task, revision);
    // The chain stops here until this step is retried; both cards say why.
    if (revision.origin === 'jira-subtask' && revision.externalKey)
      await this.report(task, { type: 'failed', error }, revision.externalKey);
    await this.report(task, {
      type: 'failed',
      error: revision.externalKey ? `${revision.externalKey}: ${error}` : error,
    });
  }
  private async stage(job: Job, entity: JobEntity, stage: string) {
    job.stage = stage;
    await this.db.getRepository<Job>(entity as EntityTarget<Job>).save(job);
    log('job.stage', { id: job.id, provider: job.provider, status: job.status, stage });
  }
  private async context(task: Task): Promise<WorkContext> {
    const issue = await this.db.getRepository(Issue).findOneByOrFail({ id: task.issueId });
    const project = await this.db.getRepository(Project).findOneByOrFail({ id: issue.projectId });
    if (project.tenantId !== task.tenantId || issue.tenantId !== task.tenantId)
      throw new TaskError('Task, issue and project belong to different tenants');
    // Provider policy (ai.providers) is enforced per credential by the AgentRouter.
    const { tenant, project: cfg, host } = this.tenants.project(task.tenantId, project.key);
    const ssh = host.gitSshCommand?.();
    const remote = {
      url: host.cloneUrl(cfg.repository),
      authHeader: host.gitAuthHeader(),
      ...(ssh ? { sshCommand: ssh } : {}),
    };
    // Before any git work: the git service runs every command in this workspace.
    const ws = this.workspaces.bind(task, cfg.workspace);
    return { tenant, cfg, host, issue, project, remote, ws };
  }
  /** Issue attachments plus, for a revision, its own files (in a subfolder of the same mount). */
  private attachments(task: Task, issue: Issue, revision?: Revision) {
    const files = [
      ...(issue.attachments ?? []),
      ...(revision?.attachments ?? []).map((a) => ({
        ...a,
        name: `${revisionFolder(revision!.id)}/${a.name}`,
      })),
    ];
    if (!files.length) return undefined;
    const dir = attachmentsDir(task.tenantId, issue.source, issue.externalId);
    if (!existsSync(dir))
      throw new TaskError(`Attachments missing on disk: ${files.map((f) => f.name).join(', ')}`);
    return { dir, files };
  }
  /** A prompt of the project, its company pack or the core (the first that has it). */
  private render(ctx: WorkContext, template: string, values: Record<string, string>) {
    // The card is text from outside: fenced by a marker it cannot guess (see injection.ts).
    const card =
      values.ISSUE !== undefined
        ? { ISSUE: fence(values.ISSUE, (code) => t('prompt.untrusted', { code })) }
        : {};
    return renderPrompt(
      template,
      {
        LESSONS: projectLessons(ctx.tenant.packDir, ctx.cfg.id),
        KNOWLEDGE: knowledgeList(ctx.cfg.knowledge),
        ...values,
        ...card,
      },
      ctx.tenant.packDir,
      ctx.cfg.id,
    );
  }
  /** mount: where the agent sees them (the sandbox mount, or the task folder in a workspace). */
  private listAttachments(attachments?: AgentInput['attachments'], mount = ATTACHMENTS_MOUNT) {
    return attachments
      ? attachments.files
          .map((f) => `- ${mount}/${f.name} (${f.contentType}, ${f.size} bytes)`)
          .join('\n')
      : 'Nenhum.';
  }
  /**
   * Project commands (prepare, test): in the project's container when it declares a docker
   * runner (services reachable through its network), otherwise in the bubblewrap sandbox,
   * where tests get no network.
   */
  private command(
    task: Task,
    ctx: WorkContext,
    argv: string[],
    agent: 'dependencies' | 'tester',
    network: boolean,
  ) {
    // In the company's workspace: its own tools and services (docker) run the tests.
    if (ctx.ws.kind === 'coder')
      return ctx.ws.run(argv, { taskId: task.id, agent, timeoutMs: config().TEST_TIMEOUT_MS });
    const opts = {
      cwd: task.workspace,
      taskId: task.id,
      tenantId: task.tenantId,
      agent,
      timeoutMs: config().TEST_TIMEOUT_MS,
    };
    return ctx.cfg.runner
      ? this.containers.run(ctx.cfg.runner, argv, opts)
      : this.sandbox.run(argv[0], argv.slice(1), opts, network);
  }
  /**
   * Agent → diff → tests → review → commit → push, resumable after a crash at any step.
   * Shared by the first implementation and by revisions; only the base and prompt differ.
   * With a front part: design, back (coder, own commit), front (frontend role), then the rest.
   */
  private async applyChange(spec: ChangeSpec) {
    const { task, job, entity, ctx } = spec;
    const state = (job.result ??= {});
    const front = spec.front;
    if (!state.commitSha) {
      await this.stage(job, entity, 'WORKSPACE');
      await spec.prepareBase();
      const head = await this.git.git(task, ['rev-parse', 'HEAD']);
      // A crash between the back commit and its checkpoint: the commit itself says what it is.
      if (
        front &&
        state.backSha === undefined &&
        head !== state.baseSha &&
        (await this.git.git(task, ['log', '-1', '--format=%s'])) === front.backCommitMessage
      )
        state.backSha = head;
      // Nothing done yet. With a front part, a recorded back (even an empty one) is not redone.
      const fresh = head === state.baseSha && state.backSha === undefined;
      // Resumed after the back commit: only the front is left.
      const frontLeft = !!front && (fresh || head === state.backSha);
      // Set when an agent works in this run; used to hand failing tests back to it.
      let agentInput: RouterInput | undefined;
      if (fresh && ctx.cfg.prepare.length) {
        await this.stage(job, entity, 'DEPENDENCIES');
        const r = await this.command(task, ctx, ctx.cfg.prepare, 'dependencies', true);
        if (!r.success) throw new TaskError(`Dependency preparation failed: ${r.stderr}`);
      }
      // Everything the operator settled for this task applies to every prompt from now on.
      const settled = clarificationsFrom(
        await this.db.getRepository(Decision).findBy({ taskId: task.id, status: 'answered' }),
      );
      const notes = clarificationsText(settled);
      // The design comes first: when it is missing, the job stops before any AI is spent.
      let design: DesignResult | undefined;
      if (frontLeft) {
        await this.stage(job, entity, 'DESIGN');
        design = await front.design(settled);
      }
      // The tests on the base, before the agent: what already fails is handed to it.
      const failing = fresh && ctx.cfg.baselineTests ? await this.baseline(spec) : undefined;
      if (fresh) {
        const coder = await spec.prompt();
        if (failing) coder.prompt += `\n\n${failing}`;
        agentInput = await this.implement(spec, 'coder', coder, notes, !!front);
        if (front) {
          await this.testAndFix(spec, agentInput);
          state.backSha = (await this.commitIfChanged(spec, front.backCommitMessage)) ?? head;
          // Checkpoint now: a crash before the front must not look like a finished job.
          await this.db.getRepository<Job>(entity as EntityTarget<Job>).save(job);
        }
      }
      if (frontLeft)
        agentInput = await this.implement(
          spec,
          'frontend',
          await front.prompt(design!),
          notes,
          // After a real back, a front with nothing to change (already done, or not needed) is fine.
          state.backSha !== state.baseSha,
        );
      await this.testAndFix(spec, agentInput);
      await this.checkAndFix(spec, agentInput);
      // A second model reviews the change before anyone else sees it; findings go back to the
      // agent a bounded number of times. Resumed commits were reviewed (or not) already.
      if (agentInput) await this.reviewLoop(spec, agentInput, front ? 'frontend' : 'coder');
      if (front && frontLeft) {
        const sha = await this.commitIfChanged(spec, front.commitMessage);
        if (!sha && state.backSha === state.baseSha)
          throw new TaskError('NO_CHANGES: agent produced no changes');
        // With a back commit in between, the PR and the reviewer report the whole change.
        state.changes = {
          ...((state.changes as object | undefined) ?? {}),
          files: await this.git.changedSince(task, String(state.baseSha)),
        };
        state.commitSha = sha ?? String(state.backSha);
      } else if (fresh) {
        // Revalidate after tests: tests can also change files.
        state.changes = await this.git.validateChanges(task);
        await this.stage(job, entity, 'COMMIT');
        state.commitSha = await this.commitWork(
          task,
          ctx,
          spec.commitMessage,
          (state.changes as { files: string[] }).files,
        );
      } else state.commitSha = head;
      await this.stage(job, entity, 'COMMITTED');
    }
    // After the commit and before anything leaves (test evidence of a free-surface edit).
    if (spec.afterCommit) await spec.afterCommit();
    // Rehearsal: nothing leaves the workspace (a promoted one is a PR delivery now).
    if (ctx.cfg.delivery === 'rehearsal' && !promoted(spec.task.result?.rehearsal)) return;
    await this.stage(job, entity, 'PUSH');
    // Never forced: a revision whose branch moved meanwhile is rejected, not overwritten.
    await this.git.push(task, String(state.commitSha), ctx.remote);
  }
  /**
   * One agent run (coder or frontend) from its base: the plan (coder only) and the operator's
   * clarifications in the prompt; questions stop the job; the change is validated. Returns its
   * input, so failing tests and reviews go back to the same agent.
   */
  private async implement(
    spec: ChangeSpec,
    role: 'coder' | 'frontend',
    built: { prompt: string; attachments?: AgentInput['attachments'] },
    notes: string,
    allowEmpty: boolean,
  ): Promise<RouterInput> {
    const { task, job, entity, ctx } = spec;
    const state = job.result!;
    // Every agent run starts from its base commit: a previous run may have been cut off by a
    // crash, an exhausted credential or a wait for capacity, leaving partial edits.
    const base = String(role === 'frontend' ? (state.backSha ?? state.baseSha) : state.baseSha);
    const reset = () => this.git.resetTo(task, base);
    await reset();
    const common = {
      taskId: task.id,
      tenantId: task.tenantId,
      attachments: built.attachments,
      // Resolved per run: a `git pull` in the harness repository applies immediately.
      harness: ctx.tenant.harness ? await resolveHarness(ctx.tenant.harness) : undefined,
      workspace: task.workspace,
      ...(ctx.ws.kind === 'coder' ? { remote: ctx.ws as CoderWorkspace } : {}),
    };
    // Cards without sub-tasks get a plan first, when the tenant names a planner. Kept in the job
    // result, so a resumed run does not pay for it again.
    if (role === 'coder' && spec.planFor && state.plan === undefined) {
      state.plan = await this.plan(spec, common, `${spec.planFor}${notes}`);
      await this.stage(job, entity, 'PLANNED');
    }
    await this.stage(job, entity, role === 'coder' ? 'AGENT' : 'FRONTEND');
    // Project rules (e.g. translations) and, with a PR template, the request for its prose.
    const prompt = await withProjectRules(
      `${
        role === 'coder' && state.plan
          ? `${built.prompt}\n\nPlano do arquiteto (siga-o; ajuste só se o código mostrar que está errado):\n${String(state.plan)}`
          : built.prompt
      }${notes}`,
      ctx.cfg,
      ctx.tenant.packDir,
      formatsFor(ctx.tenant, ctx.cfg).pullRequest.sections,
    );
    const input: RouterInput = { ...common, prompt };
    const run = await this.router.run(ctx.tenant, role, input, reset);
    job.provider = run.credential.provider;
    // A rerun replaces its own earlier attempts; the coder keeps only the planner's.
    state.agentAttempts = [
      ...((state.agentAttempts as { role?: string }[] | undefined) ?? []).filter((a) =>
        role === 'coder' ? a.role === 'planner' : a.role !== 'frontend',
      ),
      ...run.attempts,
    ];
    const result = run.result;
    if (!result.success) throw new TaskError(`Agent failed: ${result.errorText ?? result.stderr}`);
    const questions = parseQuestions(result.message);
    if (questions.length) {
      // Nothing built on a guess survives: back to the base before waiting.
      await this.git.resetTo(task, String(state.baseSha));
      throw new NeedsInput(questions);
    }
    state.summary = auditable(result.stdout.slice(-12000));
    if (result.message) state.message = auditable(result.message.slice(-20000));
    await this.stage(job, entity, 'DIFF');
    try {
      state.changes = await this.git.validateChanges(task);
    } catch (error) {
      // A back with nothing to do (a screen-only card) goes straight to the front.
      if (!(allowEmpty && NO_CHANGES(error))) throw error;
    }
    return input;
  }
  /** Commits what is in the workspace; undefined when there is nothing to commit. */
  private async commitIfChanged(spec: ChangeSpec, message: string) {
    const { task, job, entity, ctx } = spec;
    try {
      job.result!.changes = await this.git.validateChanges(task);
    } catch (error) {
      if (NO_CHANGES(error)) return undefined;
      throw error;
    }
    await this.stage(job, entity, 'COMMIT');
    return this.commitWork(task, ctx, message, (job.result!.changes as { files: string[] }).files);
  }
  private record(job: Job, attempts: unknown[], provider?: Job['provider']) {
    const state = job.result!;
    state.agentAttempts = [...((state.agentAttempts as unknown[] | undefined) ?? []), ...attempts];
    if (provider) job.provider = provider;
  }
  /** Tests always run, including after a crash between commit and DB checkpoint. */
  private async testAndFix(spec: ChangeSpec, agentInput?: RouterInput) {
    const { task, job, entity, ctx } = spec;
    const state = job.result!;
    const test = ctx.cfg.test;
    const quality = ctx.cfg.quality;
    // The tests, then the project's quality gate in order, stopping at the first that fails.
    const gate: { step: string; command: string[]; minimum?: number; pattern?: string }[] = [
      { step: 'test', command: test },
      ...(quality?.lint ? [{ step: 'lint', command: quality.lint }] : []),
      ...(quality?.typecheck ? [{ step: 'typecheck', command: quality.typecheck }] : []),
      ...(quality?.coverage ? [{ step: 'coverage', ...quality.coverage }] : []),
    ];
    // The last run that failed only in the base's tests (its output feeds an improving fixer).
    let lastPreexisting: { stdout: string; stderr: string } | undefined;
    const runTests = async () => {
      lastPreexisting = undefined;
      await this.stage(job, entity, 'TESTS');
      const passed: string[] = [];
      for (const g of gate) {
        const before = await this.git.changedPaths(task);
        let r = await this.command(task, ctx, g.command, 'tester', false);
        // Naming no failing test where the base named some, the run ended before its summary
        // (crashed or killed): once more, before it reads as the change's fault.
        const atBase = (state.baseline as { failures?: string[] } | undefined)?.failures;
        if (
          !r.success &&
          g.step === 'test' &&
          atBase?.length &&
          !failingTests(`${r.stdout}\n${r.stderr}`).size
        ) {
          log('tests.unreadable_rerun', { taskId: task.id, exitCode: r.exitCode });
          await this.git.revertSideEffects(task, before);
          r = await this.command(task, ctx, g.command, 'tester', false);
        }
        // Tests may delete fixtures or write files: that is not part of the change.
        const reverted = await this.git.revertSideEffects(task, before);
        let detail: string | undefined;
        if (r.success && g.step === 'coverage') {
          const share = Number(new RegExp(g.pattern!).exec(`${r.stdout}\n${r.stderr}`)?.[1]);
          detail = Number.isFinite(share)
            ? share < g.minimum!
              ? `coverage ${share}% below the minimum ${g.minimum}%`
              : undefined
            : `coverage: the pattern ${g.pattern} found no percentage in the output`;
          if (detail) r = { ...r, success: false, stderr: `${detail}\n${r.stderr}` };
        }
        const tail = auditable(
          // From a company's workspace only a short tail is kept here.
          ctx.ws.kind === 'coder'
            ? r.stdout.trimEnd().split('\n').slice(-40).join('\n')
            : r.stdout.slice(-8000),
        );
        if (g.step === 'test')
          state.validation = {
            command: g.command,
            exitCode: r.exitCode,
            stdout: tail,
            ...(reverted.length ? { revertedSideEffects: reverted.slice(0, 50) } : {}),
          };
        // The quality gate's steps beside the tests: what passed, and where it stopped.
        else
          state.quality = {
            passed: [...passed],
            ...(r.success ? {} : { failed: g.step, command: g.command, detail, stdout: tail }),
          };
        // Only tests that already failed on the base: the change did not break them.
        const preexisting =
          !r.success && g.step === 'test'
            ? onlyPreexisting(
                `${r.stdout}\n${r.stderr}`,
                (state.baseline as { failures?: string[] } | undefined)?.failures,
              )
            : undefined;
        if (preexisting) {
          state.validation = { ...(state.validation as object), preexisting };
          lastPreexisting = r;
        } else if (!r.success) return { ...r, step: g.step, command: g.command, detail };
        passed.push(g.step);
      }
      if (gate.length > 1) state.quality = { passed };
      return {
        success: true,
        stdout: '',
        stderr: '',
        exitCode: 0,
        step: 'test',
        command: test,
        detail: undefined as string | undefined,
      };
    };
    let validation = await runTests();
    // Failing tests go back to the agent, a bounded number of times. Its edits are kept
    // (no reset): the fix builds on them. Improving, the base's failures are the target too.
    const maxFixes = spec.fixes ?? config().TEST_FIX_ATTEMPTS;
    const improve = spec.baseline === 'improve';
    const remaining = () =>
      (state.validation as { preexisting?: string[] } | undefined)?.preexisting?.length ?? 0;
    const atBase = (state.baseline as { failures?: string[] } | undefined)?.failures?.length ?? 0;
    let best = remaining() || atBase;
    for (
      let fix = 1;
      (!validation.success || (improve && remaining() > 0)) && agentInput && fix <= maxFixes;
      fix++
    ) {
      await this.stage(job, entity, 'FIXING');
      const failed = validation.success && lastPreexisting ? lastPreexisting : validation;
      // Every failing test by cause first (the whole run), then the end of the output.
      const full = `${failed.stdout}\n${failed.stderr}`;
      const digest = failureDigest(full);
      const output = digest
        ? `${digest}\n\n${full.slice(-(12000 - digest.length))}`
        : full.slice(-12000);
      const fixInput: RouterInput = {
        ...agentInput,
        prompt: await this.render(ctx, 'fixer.md', {
          ATTEMPT: String(fix),
          MAX: String(maxFixes),
          COMMAND: (validation.command ?? []).join(' '),
          OUTPUT: redact(validation.detail ? `${validation.detail}\n${output}` : output),
          TASK_PROMPT: agentInput.prompt,
        }),
      };
      const run = await this.router.run(ctx.tenant, 'fixer', fixInput, async () => {});
      this.record(job, run.attempts, run.credential.provider);
      state.fixAttempts = Number(state.fixAttempts ?? 0) + 1;
      if (!run.result.success)
        throw new TaskError(
          `Agent failed while fixing tests: ${run.result.errorText ?? run.result.stderr}`,
        );
      // The fixer restates the PR block when it changes what was done.
      if (run.result.message?.includes('<pr>'))
        state.message = auditable(run.result.message.slice(-20000));
      state.changes = await this.git.validateChanges(task);
      validation = await runTests();
      // Improving: a round that fixed none of the base's tests ends the rounds.
      if (improve && validation.success) {
        if (remaining() >= best) break;
        best = remaining();
      }
    }
    // Improving: the delivery must leave fewer of the base's tests failing than it found.
    if (improve && validation.success && atBase && remaining() >= atBase)
      throw new TaskError(
        `Tests failed: the delivery fixed none of the ${atBase} tests failing on the base`,
      );
    if (!validation.success)
      throw new TaskError(
        validation.step === 'test'
          ? // From a workspace the output often comes on stdout only: its tail says what failed.
            `Tests failed: ${[
              validation.stdout.trim().split('\n').slice(-30).join('\n'),
              validation.stderr.trim(),
            ]
              .filter(Boolean)
              .join('\n')
              .slice(-3000)}`
          : `Quality gate failed (${validation.step}): ${validation.detail ?? validation.stderr}`,
      );
  }
  /**
   * The project's tests on the prepared base, before any agent. Failing, their output is kept on
   * the task and returned as a note for the agent's prompt; passing, nothing to add.
   */
  private async baseline(spec: ChangeSpec) {
    const { task, job, entity, ctx } = spec;
    await this.stage(job, entity, 'BASELINE');
    const before = await this.git.changedPaths(task);
    const r = await this.command(task, ctx, ctx.cfg.test, 'tester', false);
    await this.git.revertSideEffects(task, before);
    const digest = r.success ? '' : failureDigest(`${r.stdout}\n${r.stderr}`, 4000);
    const output = redact(
      digest
        ? `${digest}\n\n${`${r.stdout}\n${r.stderr}`.trim().slice(-4000)}`
        : `${r.stdout}\n${r.stderr}`.trim().slice(-6000),
    );
    // The tests failing before any change, by name: they never count against the change.
    const failures = r.success ? [] : [...failingTests(`${r.stdout}\n${r.stderr}`)];
    // Fixing the suite needs to know what fails: a run that fails naming no test (it crashed or
    // was killed) would read as a clean base and leave the agent nothing to do.
    if (!r.success && !failures.length && spec.baseline === 'improve')
      throw new TaskError(t('baseline.unreadable', { exit: String(r.exitCode), output }));
    job.result!.baseline = {
      exitCode: r.exitCode,
      ...(r.success ? {} : { output, ...(failures.length ? { failures } : {}) }),
    };
    if (r.success) return undefined;
    return t('baseline.failing', { command: ctx.cfg.test.join(' '), output });
  }
  /**
   * Local security checks on what the change introduced. New findings go back to the fixer
   * (same budget as failing tests), and the tests run again after each fix. A tool that cannot
   * run is reported in the PR but never blocks.
   */
  private async checkAndFix(spec: ChangeSpec, agentInput?: RouterInput) {
    const { task, job, entity, ctx } = spec;
    const cfg = ctx.cfg.checks;
    if (!cfg) return;
    const state = job.result!;
    const maxFixes = config().TEST_FIX_ATTEMPTS;
    for (let fix = 0; ; fix++) {
      await this.stage(job, entity, 'CHECKS');
      const result: ChecksResult = await this.checks.run(task, cfg, String(state.baseSha));
      state.checks = { ...result, blocking: cfg.blocking, reportOnly: cfg.reportOnly };
      const blocking = cfg.blocking
        ? result.findings.filter((f) => !cfg.reportOnly.includes(f.tool))
        : [];
      if (!blocking.length) return;
      const list = blocking
        .map(
          (f) => `- [${f.tool}] ${f.rule} em ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`,
        )
        .join('\n');
      if (!agentInput || fix >= maxFixes)
        throw new TaskError(`Security checks failed:\n${list.slice(0, 3000)}`);
      await this.stage(job, entity, 'FIXING_CHECKS');
      const run = await this.router.run(
        ctx.tenant,
        'fixer',
        {
          ...agentInput,
          prompt: await this.render(ctx, 'checks.md', {
            ATTEMPT: String(fix + 1),
            MAX: String(maxFixes),
            FINDINGS: redact(list),
            TASK_PROMPT: agentInput.prompt,
          }),
        },
        async () => {},
      );
      this.record(job, run.attempts, run.credential.provider);
      if (!run.result.success)
        throw new TaskError(
          `Agent failed while fixing security findings: ${run.result.errorText ?? run.result.stderr}`,
        );
      if (run.result.message?.includes('<pr>'))
        state.message = auditable(run.result.message.slice(-20000));
      state.changes = await this.git.validateChanges(task);
      await this.testAndFix(spec, agentInput);
    }
  }
  /**
   * Optional roles (planner, reviewer) are best effort: no capacity or a broken answer means
   * the delivery goes on without them, and the PR says so.
   */
  private async optionalRun(spec: ChangeSpec, role: AiRole, input: RouterInput) {
    try {
      const run = await this.router.run(spec.ctx.tenant, role, input, async () => {});
      this.record(spec.job, run.attempts);
      if (!run.result.success)
        return { skipped: redact(run.result.errorText ?? run.result.stderr).slice(-500) };
      return { message: run.result.message ?? '' };
    } catch (error) {
      if (error instanceof CapacityError) this.record(spec.job, error.attempts);
      return {
        skipped: redact(error instanceof Error ? error.message : String(error)).slice(-500),
      };
    }
  }
  /** Read-only planning of a card without sub-tasks; '' when there is no planner or no plan. */
  private async plan(spec: ChangeSpec, base: Omit<RouterInput, 'prompt'>, issue: string) {
    if (!roleTargets(spec.ctx.tenant, 'planner').length) return '';
    await this.stage(spec.job, spec.entity, 'PLANNING');
    const out = await this.optionalRun(spec, 'planner', {
      ...base,
      readOnly: true,
      prompt: await this.render(spec.ctx, 'planner.md', {
        ISSUE: issue,
        RULES: spec.ctx.cfg.instructions ?? 'Nenhuma.',
        ATTACHMENTS: this.listAttachments(base.attachments, spec.ctx.ws.attachmentsPath),
        REPOSITORY: spec.ctx.issue.repository,
      }),
    });
    const questions = parseQuestions(out.message);
    if (questions.length) throw new NeedsInput(questions);
    const plan = parseTag(out.message, 'plano');
    if (!plan)
      log('agent.plan_skipped', { id: spec.job.id, reason: out.skipped ?? 'no <plano> block' });
    return auditable((plan ?? '').slice(0, 20000));
  }
  private async reviewLoop(
    spec: ChangeSpec,
    coderInput: RouterInput,
    role: 'coder' | 'frontend' = 'coder',
  ) {
    const { task, job, entity, ctx } = spec;
    if (!roleTargets(ctx.tenant, 'reviewer').length) return;
    const state = job.result!;
    const rounds: Review[] = [];
    const save = (final: ReviewOutcome['final'], skipped?: string) => {
      state.review = { final, rounds, ...(skipped ? { skipped } : {}) } satisfies ReviewOutcome;
    };
    for (let round = 1; round <= ctx.tenant.ai.review.rounds; round++) {
      await this.stage(job, entity, 'REVIEW');
      // Since the job's base: a back commit made earlier in this job is part of the change.
      // In a company's workspace the diff stays there: the reviewer reads it itself.
      const remote = ctx.ws.kind === 'coder';
      const diff = remote
        ? { text: '', untracked: (await this.git.changedPaths(task)).untracked }
        : await this.git.diff(task, String(state.baseSha));
      const out = await this.optionalRun(spec, 'reviewer', {
        ...coderInput,
        readOnly: true,
        prompt: await this.render(ctx, 'code-review.md', {
          TASK_PROMPT: coderInput.prompt,
          DIFF: remote
            ? `(Leia a mudança na pasta da tarefa: \`git diff ${String(state.baseSha)}\` e \`git status\`.)`
            : diff.text.slice(0, 80000) || '(sem alterações em arquivos existentes)',
          NEW_FILES: diff.untracked.map((f) => `- ${f}`).join('\n') || 'Nenhum.',
          TRUNCATED:
            !remote && diff.text.length > 80000
              ? 'O diff acima foi truncado: leia os arquivos alterados.'
              : '',
        }),
      });
      const review = parseReview(out.message);
      if (!review) {
        const reason = out.skipped ?? 'resposta sem bloco <revisao>';
        log('agent.review_skipped', { id: job.id, reason });
        return save(rounds.length ? 'changes-addressed' : 'skipped', reason);
      }
      rounds.push(review);
      if (review.verdict === 'aprovado') return save('approved');
      // Findings go back to the agent that wrote last (same role and fallback).
      await this.stage(job, entity, 'REVIEW_FIX');
      const run = await this.router.run(
        ctx.tenant,
        role,
        {
          ...coderInput,
          prompt: await this.render(ctx, 'review-fix.md', {
            ISSUES: review.issues ?? review.summary ?? '',
            TASK_PROMPT: coderInput.prompt,
          }),
        },
        async () => {},
      );
      this.record(job, run.attempts, run.credential.provider);
      if (!run.result.success)
        throw new TaskError(
          `Agent failed while applying the review: ${run.result.errorText ?? run.result.stderr}`,
        );
      if (run.result.message?.includes('<pr>'))
        state.message = auditable(run.result.message.slice(-20000));
      state.changes = await this.git.validateChanges(task);
      await this.testAndFix(spec, coderInput);
      await this.checkAndFix(spec, coderInput);
    }
    save('changes-addressed');
  }
  /** Prompt for one step of a sub-task delivery, with the whole plan as context. */
  private stepPrompt(
    ctx: WorkContext,
    task: Task,
    issue: Issue,
    steps: Pick<StepPlan, 'key' | 'title' | 'body'>[],
    current: number,
    attachments: AgentInput['attachments'],
    story?: StoryPlan,
  ) {
    const step = steps[current];
    const base = String(task.result!.baseSha);
    return this.render(ctx, 'subtask.md', {
      DELIVERY: story
        ? 'uma branch e um PR por sub-tarefa, cada uma a partir da anterior'
        : 'um PR, um commit por sub-tarefa',
      PREVIOUS: story
        ? `veja com \`git log -n 20\`; a branch partiu de ${base}`
        : `veja com \`git log ${base}..HEAD\` e \`git diff ${base}..HEAD\``,
      ISSUE: story ? `${story.title}\n\n${story.body}` : task.instructions,
      PLAN: steps
        .map(
          (s, i) =>
            `${i + 1}. ${s.key} — ${s.title} (${i < current ? 'concluída' : i === current ? 'ATUAL' : 'próxima'})`,
        )
        .join('\n'),
      STEP_KEY: step.key,
      STEP_TITLE: step.title,
      STEP_BODY: step.body || '(sem descrição; use o título e a história)',
      ATTACHMENTS: this.listAttachments(attachments, this.workspaces.of(task).attachmentsPath),
      REPOSITORY: issue.repository,
      BRANCH: task.branch,
      TASK: task.id,
    });
  }
  async execute(task: Task) {
    const ctx = await this.context(task);
    const { issue, project, cfg } = ctx;
    const meta = issue.meta ?? {};
    const steps = meta.steps ?? [];
    const story = meta.story;
    // Stacked sub-tasks start from the previous one's branch and merge into the story branch.
    const base = meta.baseRef ?? project.defaultBranch;
    const target = meta.prTarget ?? project.defaultBranch;
    task.result ??= {};
    if (task.result.promote) return this.promote(task, ctx, steps, target);
    const stepBody = story
      ? (story.steps[meta.stepIndex ?? 0]?.body ?? task.instructions)
      : task.instructions;
    // Cards and story sub-tasks with a Front-end section, when the company has a front role.
    const frontPart =
      !steps.length && roleTargets(ctx.tenant, 'frontend').length
        ? frontSection(stepBody, formatsFor(ctx.tenant, ctx.cfg).card)
        : undefined;
    const commitMessage = story
      ? stepCommit(issue.externalKey, issue.title, cfg.commitMessage)
      : steps.length
        ? stepCommit(steps[0].key, steps[0].title, cfg.commitMessage)
        : cfg.commitMessage
          ? stepCommit(issue.externalKey, issue.title, cfg.commitMessage)
          : `feat(ai): implement ${issue.externalKey}`;
    await this.screenCard(task, stepBody);
    if (cfg.method && !meta.route) await this.chooseRoute(task, ctx);
    // A method route runs the method's phases; a standard-flow route of a method runs the core
    // flow with the method's hooks before it and its text after the prompt.
    const runner = cfg.method ? this.methodRunner(task, ctx) : undefined;
    const standardRoute = runner?.route.flow === 'standard' ? runner : undefined;
    if (runner && !standardRoute) await this.applyMethod(task, ctx, base);
    else
      await this.applyChange({
        task,
        job: task,
        entity: Task,
        ctx,
        prepareBase: async () => {
          // No recorded base: first run, or a retry that starts over from the current base tip.
          const first = !task.result!.baseSha;
          if (
            first &&
            meta.ensureBase &&
            base !== project.defaultBranch &&
            !(await this.git.remoteBranchExists(task, ctx.remote, base))
          ) {
            // The story branch is created from the default branch tip by its first sub-task.
            await this.git.prepare(task, project.defaultBranch, ctx.remote, {
              resetToBase: true,
              newBranch: true,
              hidden: cfg.hiddenFiles,
            });
            const tip = await this.git.git(task, ['rev-parse', 'HEAD']);
            await this.git.ensureRemoteBranch(task, ctx.remote, base, tip);
          }
          await this.git.prepare(task, base, ctx.remote, {
            resetToBase: first,
            newBranch: true,
            hidden: cfg.hiddenFiles,
          });
          await uploadKnowledge(ctx.ws, ctx.tenant.packDir, cfg.knowledge);
          if (standardRoute) await standardRoute.prepare(first);
          if (first) {
            task.result!.baseSha = await this.git.git(task, ['rev-parse', 'HEAD']);
            await this.stage(task, Task, 'PREPARED');
          }
        },
        prompt: async () => {
          const attachments = this.attachments(task, issue);
          // A sub-task delivery starts with its first step only.
          const prompt = story
            ? await this.stepPrompt(
                ctx,
                task,
                issue,
                story.steps,
                meta.stepIndex ?? 0,
                attachments,
                story,
              )
            : steps.length
              ? await this.stepPrompt(ctx, task, issue, steps, 0, attachments)
              : await this.render(ctx, 'coder.md', {
                  ISSUE: task.instructions,
                  ATTACHMENTS: this.listAttachments(
                    attachments,
                    this.workspaces.of(task).attachmentsPath,
                  ),
                  REPOSITORY: issue.repository,
                  BRANCH: task.branch,
                  TASK: task.id,
                });
          const extra = standardRoute?.append();
          const surface = extra ? `\n\n${extra}` : '';
          return {
            prompt: `${frontPart ? `${prompt}\n\n${await backOnly(ctx.tenant.packDir, ctx.cfg.id)}` : prompt}${surface}`,
            attachments,
          };
        },
        // Sub-tasks already are the plan; a card without them gets one from the planner.
        planFor: story || steps.length ? undefined : task.instructions,
        commitMessage,
        // After the commit, before anything leaves: the method's reading of what the core
        // delivered (its after prompt), then the test evidence.
        baseline: standardRoute?.route.baseline,
        fixes: standardRoute?.route.fixes,
        ...(standardRoute && (standardRoute.route.evidence || standardRoute.route.after)
          ? {
              afterCommit: async () => {
                if (standardRoute.route.after) {
                  await this.stage(task, Task, 'ANALYSIS');
                  const files =
                    (task.result!.changes as { files?: string[] } | undefined)?.files ?? [];
                  await standardRoute.analyse(files);
                  await this.db.getRepository(Task).save(task);
                }
                if (standardRoute.route.evidence)
                  await this.collectEvidence(task, ctx, standardRoute.routeId);
              },
            }
          : {}),
        front: frontPart
          ? {
              backCommitMessage: `${commitMessage} (back-end)`,
              commitMessage: `${commitMessage} (front-end)`,
              design: (clarifications) =>
                this.design.prepare({
                  tenant: ctx.tenant,
                  texts: [stepBody, clarificationsText(clarifications), story?.body ?? ''],
                  about: `${issue.title}\n${frontPart}`,
                  clarifications,
                  images: (issue.attachments ?? []).filter((a) =>
                    a.contentType.startsWith('image/'),
                  ).length,
                  dir: attachmentsDir(task.tenantId, issue.source, issue.externalId),
                }),
              prompt: async (design) => {
                const own = this.attachments(task, issue);
                const attachments = design.files.length
                  ? {
                      dir: attachmentsDir(task.tenantId, issue.source, issue.externalId),
                      files: [...(own?.files ?? []), ...design.files],
                    }
                  : own;
                const prompt = await this.render(ctx, 'frontend.md', {
                  DESIGN: design.note,
                  BACK: String(task.result!.message ?? 'A fase de back não deixou resumo.'),
                  ISSUE: story ? `${story.title}\n\n${story.body}` : '',
                  STEP_KEY: issue.externalKey,
                  STEP_TITLE: issue.title,
                  STEP_BODY: stepBody,
                  FRONT: frontPart,
                  ATTACHMENTS: this.listAttachments(
                    attachments,
                    this.workspaces.of(task).attachmentsPath,
                  ),
                  REPOSITORY: issue.repository,
                  BRANCH: task.branch,
                  TASK: task.id,
                });
                return { prompt, attachments };
              },
            }
          : undefined,
      });
    if (cfg.delivery === 'rehearsal') {
      // Nothing published: where to look, for the operator to check by hand.
      task.result.rehearsal = {
        workspace: ctx.ws.label,
        branch: task.branch,
        commitSha: String(task.result.commitSha),
        files: (task.result.changes as { files?: string[] } | undefined)?.files ?? [],
        tests: String((task.result.validation as { stdout?: string } | undefined)?.stdout ?? ''),
      };
      return;
    }
    await this.openPullRequest(task, ctx, steps, target, {
      draft: cfg.delivery === 'draft',
      reviewers: cfg.pullRequest.reviewers,
    });
  }
  /**
   * A finished rehearsal becomes a draft PR: on the current base branch, one commit with only
   * the delivery's files (the method's own paths excluded), the company identity and the PR
   * title as message. The rehearsal's own history stays under refs/ai-dev-team/rehearsal/<id>.
   * When the base branch changed the same files since the rehearsal, nothing is sent. A retry
   * after the commit (push or PR failed) publishes that same commit again, never a new one.
   */
  private async promote(task: Task, ctx: WorkContext, steps: StepPlan[], target: string) {
    const state = task.result!;
    const rehearsal = state.rehearsal as Record<string, unknown>;
    await this.stage(task, Task, 'PROMOTE');
    let sha = state.promoteSha as string | undefined;
    if (sha) await this.git.git(task, ['checkout', '-B', task.branch, sha]);
    else {
      const built = await this.buildPromotion(task, ctx, target);
      sha = built.sha;
      state.promoteSha = sha;
      state.changes = { files: built.files };
      await this.db.getRepository(Task).save(task);
    }
    await this.stage(task, Task, 'PUSH');
    await this.git.push(task, sha, ctx.remote);
    state.commitSha = sha;
    await this.openPullRequest(task, ctx, steps, target, { draft: true, reviewers: [] });
    rehearsal.promoted = true;
    delete state.promote;
    delete state.promoteSha;
  }
  /** The promotion commit on the fetched base branch: only the delivery's files, literally. */
  private async buildPromotion(task: Task, ctx: WorkContext, target: string) {
    const state = task.result!;
    const exclude = ctx.cfg.method
      ? loadMethod(ctx.tenant.packDir!, ctx.cfg.method.name).publish.exclude
      : [];
    const base = String(state.baseSha);
    // The rehearsal's tip: kept under a ref the first time (the branch moves below).
    const ref = `refs/ai-dev-team/rehearsal/${task.id}`;
    let tip = await this.git.git(task, ['rev-parse', '--verify', '-q', ref]).catch(() => '');
    if (!tip) {
      tip = String((state.rehearsal as { commitSha?: string }).commitSha ?? state.commitSha);
      await this.git.git(task, ['update-ref', ref, tip]);
    }
    const list = (out: string) => out.split('\0').filter(Boolean);
    const files = list(
      await this.git.git(task, ['diff', '--name-only', '-z', '--no-renames', base, tip]),
    ).filter((f) => !exclude.some((e) => under(f, e)));
    if (!files.length)
      throw new TaskError('NO_CHANGES: o ensaio não mudou nada fora do que o método guarda', false);
    // Paths are literal, never patterns ("app/[id]/page.tsx" is that file only).
    const literal = (paths: string[]) => paths.map((p) => `:(literal)${p}`);
    await this.git.git(task, ['fetch', '--no-tags', ctx.remote.url, `refs/heads/${target}`], {
      remote: ctx.remote,
    });
    const head = await this.git.git(task, ['rev-parse', 'FETCH_HEAD']);
    try {
      await this.git.git(task, ['diff', '--quiet', base, head, '--', ...literal(files)]);
    } catch {
      throw new TaskError(
        `O ${target} mudou nos mesmos arquivos desde o ensaio; refaça a entrega sobre ele`,
        false,
      );
    }
    await this.git.git(task, ['checkout', '-B', task.branch, head]);
    // ls-tree paths are literal already.
    const present = list(
      await this.git.git(task, ['ls-tree', '-r', '-z', '--name-only', tip, '--', ...files]),
    );
    if (present.length) await this.git.git(task, ['checkout', tip, '--', ...literal(present)]);
    const gone = files.filter((f) => !present.includes(f));
    if (gone.length) await this.git.git(task, ['rm', '-q', '--', ...literal(gone)]);
    // Only these paths, whatever else may be staged.
    await this.git.git(task, ['commit', '-m', this.prTitleFor(ctx), '--', ...literal(files)], {
      author: { name: ctx.tenant.git.authorName, email: ctx.tenant.git.authorEmail },
    });
    return { sha: await this.git.git(task, ['rev-parse', 'HEAD']), files };
  }
  /** The project's PR title ("{key} - {title}" style), also the message of a promotion. */
  private prTitleFor(ctx: WorkContext) {
    const { cfg, issue } = ctx;
    return (
      cfg.pullRequest.title
        ? prTitle(cfg.pullRequest.title, issue.externalKey, issue.title)
        : cfg.pullRequest.template
          ? `${issue.externalKey} ${issue.title}`
          : `AI: ${issue.externalKey} ${issue.title}`
    ).slice(0, 256);
  }
  private async openPullRequest(
    task: Task,
    ctx: WorkContext,
    steps: StepPlan[],
    target: string,
    opts: { draft: boolean; reviewers: string[] },
  ) {
    const { cfg, issue } = ctx;
    task.result ??= {};
    await this.stage(task, Task, 'PULL_REQUEST');
    const prSections = formatsFor(ctx.tenant, cfg).pullRequest.sections;
    const body = cfg.pullRequest.template
      ? await renderPrTemplate(
          cfg,
          config().TENANTS_FILE,
          {
            key: issue.externalKey,
            title: issue.title,
            url: issue.url,
            branch: task.branch,
            body: issue.body,
            changedFiles: (task.result.changes as { files?: string[] } | undefined)?.files ?? [],
            testsPassed:
              (task.result.validation as { exitCode?: number } | undefined)?.exitCode === 0,
            testCommand: cfg.test,
            sections: parsePrSections(task.result.message as string | undefined, prSections),
            review: task.result.review as ReviewOutcome | undefined,
            checks: task.result.checks as (ChecksResult & { blocking?: boolean }) | undefined,
          },
          prSections,
        )
      : this.defaultPrBody(task, issue, steps);
    // The method's reading of the change, when its route has one.
    const analysis = task.result.analysis as string | undefined;
    // Tests that already failed before the change: named, so nobody blames the change for them.
    const preexisting = (task.result.validation as { preexisting?: string[] } | undefined)
      ?.preexisting;
    const fullBody = [
      body,
      ...(preexisting?.length
        ? [`## ${t('pr.preexisting')}\n\n${preexisting.map((n) => `- \`${n}\``).join('\n')}`]
        : []),
      ...(analysis ? [`## ${t('pr.analysis')}\n\n${analysis}`] : []),
    ].join('\n\n');
    const pr = await ctx.host.ensurePullRequest(ctx.cfg.repository, {
      branch: task.branch,
      base: target,
      title: this.prTitleFor(ctx),
      body: fullBody.slice(0, 60000),
      draft: opts.draft,
      reviewers: opts.reviewers,
    });
    await this.db.getRepository(PullRequest).upsert(
      {
        taskId: task.id,
        host: ctx.host.id,
        externalId: pr.id,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        branch: task.branch,
        baseBranch: target,
        state: pr.state,
      },
      ['taskId'],
    );
    task.result.prUrl = pr.url;
  }
  private defaultPrBody(task: Task, issue: Issue, steps: StepPlan[]) {
    // Without a tracker link (API/VS Code tasks), the request itself is the reviewer's context.
    const origin =
      issue.closingRef ??
      (issue.url ? `Source: ${issue.url}` : `### Request\n${issue.body.slice(0, 20000)}`);
    const plan = steps.length
      ? `\n\n### Sub-tasks (one commit each, in this order)\n${steps.map((s) => `- ${s.key} ${s.title}`).join('\n')}`
      : '';
    return `## AI Dev Team\n\n${origin}${plan}\n\n### Agent\n${task.provider}\n\n### Task\n${task.id}: ${issue.externalKey} ${issue.title}\n\n### Changes\n${JSON.stringify(task.result?.changes ?? {})}\n\n### Validation\n${JSON.stringify(task.result?.validation ?? {})}\n\n### Review\n${reviewSummary(task.result?.review as ReviewOutcome | undefined)}\n\n### Security checks\n${checksSummary(task.result?.checks as (ChecksResult & { blocking?: boolean }) | undefined)}\n\n### Automated\nThis PR was created by the AI Dev Team. Comment \`/ai <instructions>\` to request changes.`;
  }
  /** A new commit on the PR branch, on top of whatever is there now (human commits included). */
  /**
   * A project with a company method (methods/<name>/ of its pack): the method's phases do the
   * work, and the core prepares the workspace, turns every stop into a decision, runs the
   * project's tests and checks, and delivers.
   */
  private async applyMethod(task: Task, ctx: WorkContext, base: string) {
    const runner = this.methodRunner(task, ctx);
    await runner.run(base);
    if (ctx.cfg.delivery === 'rehearsal') {
      // The finished rehearsal may advance something the method keeps (e.g. a specification).
      await runner.finishRehearsal();
      return;
    }
    await this.stage(task, Task, 'PUSH');
    await this.git.push(task, String(task.result!.commitSha), ctx.remote);
  }
  /**
   * A card that reads like instructions to the AI (rules overridden, secrets asked for, data sent
   * out) waits for the operator before any agent sees it. Clearing it holds for that text only:
   * a changed card is screened again. Any other answer asks again.
   */
  private async screenCard(task: Task, stepBody: string) {
    const text =
      stepBody === task.instructions ? task.instructions : `${task.instructions}\n${stepBody}`;
    const passages = suspiciousPassages(text);
    if (!passages.length) return;
    const signature = cardSignature(text);
    if (task.result?.cardCleared === signature) return;
    const go = t('injection.go');
    const question = {
      text: t('injection.question', { passages: passages.map((p) => `- ${p}`).join('\n') }),
      options: [go],
    };
    const reply = (
      (
        await this.db
          .getRepository(Decision)
          .findBy({ taskId: task.id, type: 'question', status: 'answered' })
      )
        .filter((d) => d.questions?.[0]?.text === question.text && d.answeredAt)
        .sort((a, b) => b.answeredAt!.getTime() - a.answeredAt!.getTime())[0]?.answer as
        { answers?: string[] } | undefined
    )?.answers?.[0];
    if (reply !== undefined && (reply.trim() === go || isApproval(reply))) {
      task.result = { ...(task.result ?? {}), cardCleared: signature };
      await this.db.getRepository(Task).save(task);
      log('task.card_cleared', { taskId: task.id, passages: passages.length });
      return;
    }
    log('task.card_suspicious', { taskId: task.id, passages: passages.length });
    throw new NeedsInput([question], true);
  }
  /**
   * A task of a method that came without a route (a card with no route tag): the operator picks
   * one of the method's routes; an answer that names none is asked again.
   */
  private async chooseRoute(task: Task, ctx: WorkContext) {
    const method = loadMethod(ctx.tenant.packDir!, ctx.cfg.method!.name);
    // The method's triage suggests a route from the card; the person still picks one.
    const question = routeQuestion(
      method,
      language(),
      triageCard(method, `${ctx.issue.title}\n${task.instructions}`, language()),
    );
    const last = (
      await this.db
        .getRepository(Decision)
        .findBy({ taskId: task.id, type: 'question', status: 'answered' })
    )
      .filter((d) => d.questions?.[0]?.text === question.text && d.answeredAt)
      .sort((a, b) => b.answeredAt!.getTime() - a.answeredAt!.getTime())[0];
    const answer = (last?.answer as { answers?: string[] } | undefined)?.answers?.[0];
    const route = answer === undefined ? undefined : routeFromAnswer(method, language(), answer);
    if (!route) throw new NeedsInput([question], true);
    ctx.issue.meta = { ...(ctx.issue.meta ?? {}), route };
    await this.db.getRepository(Issue).save(ctx.issue);
  }
  /** The runner of the project's method for this task. */
  private methodRunner(task: Task, ctx: WorkContext) {
    const spec = { task, job: task, entity: Task, ctx } as unknown as ChangeSpec;
    return new MethodRunner(
      {
        db: this.db,
        git: this.git,
        router: this.router,
        stage: (t, stage) => this.stage(t, Task, stage),
        record: (t, attempts, provider) => this.record(t, attempts as never, provider as never),
        tests: async () => {
          await this.methodBaseline(spec);
          await this.testAndFix(spec);
          await this.checkAndFix(spec);
        },
        evidence: (route) => this.collectEvidence(task, ctx, route),
        board: (step) => this.report(task, { type: 'phase', board: step }),
      },
      task,
      ctx,
      ctx.issue.meta?.route,
    );
  }
  /**
   * Test evidence for the company's audit: the agent starts the system in the workspace and
   * runs a Playwright script that prints only through our kit (frame with the real URL and the
   * capture time, credentials masked). Prints and trace come back here; nothing is committed and
   * the kit folder is removed. A run that does not reach the result asks the operator.
   */
  private async collectEvidence(task: Task, ctx: WorkContext, route: string) {
    const ev = ctx.cfg.evidence;
    if (!ev) return;
    if (ctx.ws.kind !== 'coder')
      throw new TaskError('Evidência de teste só roda em workspace do Coder', false);
    const state = task.result!;
    // The operator chose to go on without evidence (nothing to show, e.g. only unit tests).
    if ((state.evidence as { skipped?: boolean } | undefined)?.skipped) return;
    // Its own questions (a standard-flow route has no method questions): the answer is a note.
    const ask = async (question: DecisionQuestion): Promise<never> => {
      state.evidenceAsked = question.text;
      await this.db.getRepository(Task).save(task);
      throw new NeedsInput([question], true);
    };
    const asked = state.evidenceAsked as string | undefined;
    state.evidenceAsked = undefined;
    const reply = asked
      ? (
          (
            await this.db
              .getRepository(Decision)
              .findBy({ taskId: task.id, type: 'question', status: 'answered' })
          )
            .filter((d) => d.questions?.[0]?.text === asked && d.answeredAt)
            .sort((a, b) => b.answeredAt!.getTime() - a.answeredAt!.getTime())[0]?.answer as
            { answers?: string[] } | undefined
        )?.answers?.[0]
      : undefined;
    if (reply?.trim() === t('evidence.skip')) {
      state.evidence = { skipped: true };
      log('evidence.skipped', { taskId: task.id });
      return;
    }
    const notes = [
      ...((state.evidenceNotes as string[] | undefined) ?? []),
      ...(reply ? [reply] : []),
    ];
    state.evidenceNotes = notes;
    await this.stage(task, Task, 'EVIDENCE');
    await ctx.ws.remove(EVIDENCE_DIR);
    const formats = formatsFor(ctx.tenant, ctx.cfg);
    const method = ctx.cfg.method ? this.methodRunner(task, ctx) : undefined;
    const kit = await kitDir(ev.playwright, formats.evidence.timezone);
    try {
      await ctx.ws.upload(kit, EVIDENCE_DIR);
    } finally {
      await rm(kit, { recursive: true, force: true });
    }
    const out = await this.router.run(
      ctx.tenant,
      'coder',
      {
        taskId: task.id,
        tenantId: task.tenantId,
        workspace: task.workspace,
        remote: ctx.ws as CoderWorkspace,
        timeoutMs: ev.timeoutMinutes * 60000,
        // A project with a method: the evidence runs with what the method's agent has (its
        // environment, folders and allowed commands), e.g. the project's runtime on the PATH.
        ...(method
          ? {
              env: method.env(),
              addDirs: method.method.agent.addDirs,
              allowedTools: method.method.agent.allowedTools,
            }
          : {}),
        prompt: await evidencePrompt(
          {
            material: task.instructions,
            route,
            notes,
            version: ev.playwright,
          },
          ctx.tenant.packDir,
          ctx.cfg.id,
        ),
      },
      async () => {},
    );
    this.record(task, out.attempts, out.credential.provider);
    // The evidence touches nothing of the delivery: a commit or a stray file it left (compose
    // override, seed, .env) is undone, so neither is pushed nor blamed on the delivery later.
    const delivered = String(state.commitSha);
    const head = await this.git.git(task, ['rev-parse', 'HEAD']);
    const stray = porcelainPaths(
      await this.git.git(task, ['status', '--porcelain', '-z', '--untracked-files=all']),
    );
    if (head !== delivered || stray.length) {
      await this.git.git(task, ['reset', '--hard', delivered]);
      await this.git.git(task, ['clean', '-fd']);
      log('evidence.restored', { taskId: task.id, moved: head !== delivered, files: stray.length });
    }
    const outcome = out.result.success
      ? readOutcome(out.result.message)
      : {
          done: false as const,
          pending: out.result.errorText ?? out.result.stderr.slice(-2000),
          options: [] as string[],
        };
    if (!outcome.done) await ask(evidenceQuestion(outcome.pending, outcome.options));
    const manifest = readManifest(
      (await ctx.ws.readText(`${EVIDENCE_DIR}/out/manifest.json`, 200000)) ?? '',
    );
    if ('problem' in manifest)
      return ask(evidenceQuestion(t('evidence.invalid', { problem: manifest.problem })));
    const dir = evidenceDir(task.tenantId, task.id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const shot of manifest.shots) {
      const png = await ctx.ws.readFile(`${EVIDENCE_DIR}/out/${shot.file}`, 15 * 1024 * 1024);
      if (!png?.length)
        return ask(evidenceQuestion(t('evidence.missingPrint', { file: shot.file })));
      await writeFile(join(dir, shot.file), png);
    }
    const trace = await ctx.ws.readFile(`${EVIDENCE_DIR}/out/trace.zip`, 50 * 1024 * 1024);
    if (trace?.length) await writeFile(join(dir, 'trace.zip'), trace);
    state.evidence = {
      shots: manifest.shots,
      comment: await commentText(manifest.shots, formats.evidence, ctx.tenant.packDir),
      ...(trace?.length ? { trace: 'trace.zip' } : {}),
    };
    await ctx.ws.remove(EVIDENCE_DIR);
    await this.db.getRepository(Task).save(task);
  }
  /** A method that commits its own work never gets `git add --all`: only the files of the change. */
  private commitWork(task: Task, ctx: WorkContext, message: string, files: string[]) {
    const author = { name: ctx.tenant.git.authorName, email: ctx.tenant.git.authorEmail };
    return ctx.cfg.method && this.methodRunner(task, ctx).method.commits === 'method'
      ? this.git.commitPaths(task, files, message, author)
      : this.git.commit(task, message, author);
  }
  async revise(task: Task, revision: Revision) {
    // A method may refuse adjustments (e.g. a change after delivery is a new task on its route).
    // A standard-flow route is the core's own flow: it takes adjustments like any task.
    const rctx = await this.context(task);
    const runner = rctx.cfg.method ? this.methodRunner(task, rctx) : undefined;
    const standardRoute = runner?.route.flow === 'standard' ? runner : undefined;
    if (runner && !standardRoute && runner.method.revisions === 'refuse')
      throw new TaskError(
        runner.message('revisionRefused', 'This method does not take adjustments'),
      );
    // A rehearsal is adjusted in its own workspace folder: no PR, nothing fetched or pushed.
    // A promoted one is a PR delivery: adjusted like any other.
    const rehearsal = promoted(task.result?.rehearsal)
      ? undefined
      : (task.result?.rehearsal as Record<string, unknown> | undefined);
    if (rehearsal?.discarded) throw new TaskError('Ensaio descartado: crie uma nova tarefa');
    if (task.status !== 'SUCCESS' || !task.result?.baseSha)
      throw new TaskError('Task has no pull request to revise');
    const ctx = await this.context(task);
    const { issue, project } = ctx;
    const pr = rehearsal
      ? undefined
      : await this.db.getRepository(PullRequest).findOneBy({ taskId: task.id });
    if (!rehearsal && !pr) throw new TaskError('Task has no pull request to revise');
    const previous = await this.db.getRepository(Revision).find({
      where: { taskId: task.id, number: LessThan(revision.number) },
      order: { number: 'ASC' },
    });
    revision.result ??= {};
    // Sub-task steps use the delivery plan; other revisions are review feedback.
    const steps = issue.meta?.steps ?? [];
    const step =
      revision.origin === 'jira-subtask'
        ? steps.findIndex((s) => s.key === revision.externalKey)
        : -1;
    if (revision.origin === 'jira-subtask' && step < 0)
      throw new TaskError(`Sub-task ${revision.externalKey} is not in the delivery plan`);
    await this.applyChange({
      task,
      job: revision,
      entity: Revision,
      ctx,
      baseline: standardRoute?.route.baseline,
      fixes: standardRoute?.route.fixes,
      prepareBase: async () => {
        await this.git.prepare(task, project.defaultBranch, ctx.remote, {
          hidden: ctx.cfg.hiddenFiles,
        });
        await uploadKnowledge(ctx.ws, ctx.tenant.packDir, ctx.cfg.knowledge);
        if (!revision.result!.baseSha) {
          // Rehearsal: on top of the local commit; otherwise on top of the PR branch as it is.
          const head = rehearsal
            ? await this.git.git(task, ['rev-parse', 'HEAD'])
            : await this.git.fetchBranch(task, ctx.remote);
          await this.git.resetTo(task, head);
          revision.result!.baseSha = head;
          await this.stage(revision, Revision, 'PREPARED');
        }
      },
      prompt: async () => {
        const attachments = this.attachments(task, issue, revision);
        if (step >= 0)
          return {
            prompt: await this.stepPrompt(ctx, task, issue, steps, step, attachments),
            attachments,
          };
        const prompt = await this.render(ctx, 'reviser.md', {
          BASE: String(task.result!.baseSha),
          ISSUE: task.instructions,
          HISTORY:
            previous
              .map((r) => `- #${r.number} (${r.status}): ${r.instructions.slice(0, 2000)}`)
              .join('\n') || 'Nenhuma.',
          REQUEST: revision.instructions,
          ATTACHMENTS: this.listAttachments(attachments, this.workspaces.of(task).attachmentsPath),
          REPOSITORY: issue.repository,
          BRANCH: task.branch,
          TASK: task.id,
        });
        return { prompt, attachments };
      },
      commitMessage:
        step >= 0
          ? stepCommit(steps[step].key, steps[step].title, ctx.cfg.commitMessage)
          : ctx.cfg.commitMessage
            ? `${stepCommit(issue.externalKey, issue.title, ctx.cfg.commitMessage)} (revision ${revision.number})`.slice(
                0,
                200,
              )
            : `fix(ai): ${issue.externalKey} revision ${revision.number}`,
    });
    if (rehearsal) {
      // The rehearsal now points at the adjusted commit and the whole change since its base.
      const updated = {
        ...rehearsal,
        commitSha: String(revision.result.commitSha),
        files: await this.git.changedSince(task, String(task.result.baseSha)),
      };
      task.result = { ...task.result, rehearsal: updated };
      await this.db.getRepository(Task).save(task);
      revision.result.rehearsal = updated;
      return;
    }
    revision.result.prUrl = pr!.url;
  }
  /** The PR conversation is where a revision was asked for, so its outcome goes there. */
  private async commentRevision(task: Task, revision: Revision) {
    try {
      const ctx = await this.context(task);
      if (!ctx.cfg.pullRequest.revisionComments) return;
      const pr = await this.db.getRepository(PullRequest).findOneBy({ taskId: task.id });
      if (!pr) return;
      const request = revision.instructions.slice(0, 300).replace(/\n/g, '\n> ');
      // The agent's answer to the reviewer: what it did for each point, what it did not and why.
      const answer = parseTag(revision.result?.message as string | undefined, 'resposta');
      const text =
        revision.status === 'SUCCESS'
          ? `AI Dev Team aplicou a revisão #${revision.number} (commit ${String(revision.result?.commitSha).slice(0, 7)}, ${revision.provider}), testes aprovados.${answer ? `\n\n${redact(answer).slice(0, 4000)}` : ''}\n\n> ${request}`
          : `AI Dev Team não conseguiu aplicar a revisão #${revision.number}: ${redact(revision.error ?? '').slice(0, 1500)}\n\n> ${request}`;
      await ctx.host.commentOnPullRequest(ctx.cfg.repository, pr.number, text);
    } catch (error) {
      log('revision.comment_failed', {
        revisionId: revision.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
