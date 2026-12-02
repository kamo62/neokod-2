import { JiraReadError } from "../auto/jira.ts";
import type { AutoAdmissionPort, AutoIssueTracker, AutoRunRequest, AutoRunView } from "../auto/types.ts";
import { EngineError } from "../engine/store.ts";
import type { NeokodEngine } from "../engine/engine.ts";
import type { RunningProviderTurn } from "../engine/ports.ts";
import { AzureDevOpsPublicationPort, DraftPublisher, GitHubPublicationPort, PublicationEvidenceUnavailable, SqlitePublicationStore } from "../publication/index.ts";
import { hashCanonicalPayload } from "../shared/canonical.ts";
import type { RunProfileConfig, ThreadRecord } from "../shared/types.ts";

export interface PublicationTarget {
  owner: string;
  repo: string;
  token: string;
  projectId: string;
  azureProject?: string;
}

type Stage = "queued" | "implementing" | "checking" | "reviewing" | "publishing" | "publication_unknown" | "completed" | "held" | "unknown";

interface ManagedRun {
  threadId: string;
  turnId: string;
  request: AutoRunRequest;
  stage: Stage;
  startedAt: number | null;
  reason: string | null;
  draftPrUrl: string | null;
}

interface ReviewVerdict {
  commit: string;
  verdict: "approve" | "request_changes";
  summary: string;
  findings: string[];
}

function parseReview(output: string, commit: string): ReviewVerdict {
  const clean = output.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, "");
  let review: ReviewVerdict;
  try {
    review = JSON.parse(clean) as ReviewVerdict;
  } catch {
    throw new EngineError("INVALID_REVIEW", 409, "The reviewer did not return a JSON verdict.");
  }
  if (review?.commit !== commit || !["approve", "request_changes"].includes(review.verdict)
    || typeof review.summary !== "string" || !review.summary.trim()
    || !Array.isArray(review.findings) || review.findings.some((item) => typeof item !== "string")) {
    throw new EngineError("INVALID_REVIEW", 409, "The reviewer verdict does not match the exact candidate or expected format.");
  }
  return review;
}

export class AutoEngine implements AutoAdmissionPort {
  private timer?: ReturnType<typeof setInterval>;
  private processing?: Promise<void>;
  private reviewer?: { threadId: string; handle: RunningProviderTurn };
  private closing = false;
  private retryAt = 0;
  private resolving = false;

  constructor(
    private readonly engine: NeokodEngine,
    private readonly tracker: AutoIssueTracker,
    private readonly publications: readonly PublicationTarget[] = [],
  ) {
    engine.store.db.exec(`
      CREATE TABLE IF NOT EXISTS managed_auto_runs (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id),
        record TEXT NOT NULL
      )
    `);
  }

  start(): void {
    if (this.timer) return;
    for (const run of this.list()) {
      if (run.stage === "checking" || run.stage === "reviewing") {
        this.update(run, "unknown", `The host restarted during ${run.stage}. Confirm the external process outcome before retrying.`);
      }
      if (run.stage === "held" || run.stage === "completed") this.release(run);
    }
    this.timer = setInterval(() => this.kick(), 250);
    this.timer.unref();
    this.kick();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    await this.reviewer?.handle.interrupt();
    await this.processing;
  }

  validate(profile: RunProfileConfig & { concurrency?: number; publishDraftPr?: boolean }): void {
    const project = this.engine.store.getProject(profile.projectId);
    if (!project || profile.targetBranch !== project.defaultBranch || profile.checkPresetId !== project.checkPresetId
      || profile.checkPresetId === "none") {
      throw new EngineError("INVALID_AUTO_PROFILE", 400, "Choose the project's default branch and a configured check preset.");
    }
    if (profile.concurrency !== undefined && profile.concurrency !== 1) {
      throw new EngineError("INVALID_AUTO_CONCURRENCY", 400, "This host runs one managed implementation at a time.");
    }
    for (const role of [profile.implementer, profile.reviewer]) {
      if (!role || !this.engine.getProviderStatuses().some((status) => status.id === role.providerId
        && status.available && status.models.some(({ id }) => id === role.model))) {
        throw new EngineError("AUTO_PROVIDER_UNAVAILABLE", 400, "Select available implementer and reviewer models.");
      }
    }
    if (profile.publishDraftPr && (!this.publications.some((target) => target.projectId === profile.projectId) || project.isFixture)) {
      throw new EngineError("AUTO_PUBLICATION_UNAVAILABLE", 400, "Draft publication is unavailable for this project.");
    }
  }

  async admit(request: AutoRunRequest): Promise<AutoRunView> {
    const { issue, profile } = request;
    if (!this.engine.store.hasCommand(request.commandId, "issue.admit")) this.validate({ ...profile, publishDraftPr: request.publishDraftPr });
    const receipt = await this.engine.admitIssueRun({
      commandId: request.commandId,
      issue,
      profile,
      policyId: request.policyId,
      policyRevision: request.policyRevision,
      prompt: [
        `Implement Jira issue ${issue.issueKey}: ${issue.title}`,
        issue.description,
        ...issue.acceptanceCriteria,
      ].join("\n"),
      deferDispatch: true,
    });
    const { thread, turn, competing } = receipt.result;
    if (!competing && turn && !this.read(thread.id)) {
      this.save({
        threadId: thread.id, turnId: turn.id, request, stage: "queued",
        startedAt: null, reason: null, draftPrUrl: null,
      });
    }
    this.kick();
    return this.getRun(thread.id)!;
  }

  getAdmission(commandId: string): AutoRunView | null {
    const run = this.list().find(({ request }) => request.commandId === commandId);
    return run ? this.getRun(run.threadId) : null;
  }

  async recoverAdmission(request: AutoRunRequest): Promise<AutoRunView | null> {
    if (!this.engine.store.hasCommand(request.commandId, "issue.admit")) return null;
    return this.admit(request);
  }

  findIssueRun(trackerId: string, issueId: string, revision: string): AutoRunView | null {
    const existing = this.engine.findIssueRun(trackerId, issueId, revision);
    if (!existing || (!existing.active && existing.thread.issueRef?.issueRevision !== revision)) return null;
    return this.getRun(existing.thread.id);
  }

  getRun(threadId: string): AutoRunView | null {
    const thread = this.engine.store.getThread(threadId);
    if (!thread) return null;
    const run = this.read(threadId);
    const fallback = thread.status === "queued" ? "queued"
      : ["launching", "running", "stopping"].includes(thread.status) ? "implementing"
      : thread.status === "completed" ? "completed"
      : thread.status === "outcome_unknown" ? "unknown" : "held";
    const stage = run?.stage ?? fallback;
    const state = stage === "queued" || stage === "completed" ? stage
      : stage === "held" || stage === "unknown" || stage === "publication_unknown" ? "needs_attention" : "running";
    return {
      threadId,
      state,
      reason: run?.reason ?? thread.statusReason,
      holdsSlot: stage !== "held" && stage !== "completed",
      retryable: stage === "held",
      draftPrUrl: run?.draftPrUrl ?? null,
    };
  }

  async stop(threadId: string, commandId: string): Promise<unknown> {
    const run = this.read(threadId);
    if (run?.stage === "reviewing" && this.reviewer?.threadId === threadId) {
      await this.reviewer.handle.interrupt();
      return { stopping: true };
    }
    if (run && !["queued", "implementing"].includes(run.stage)) {
      throw new EngineError("AUTO_STOP_UNAVAILABLE", 409, "This stage cannot be interrupted safely.");
    }
    const result = await this.engine.stopTurn(commandId, threadId);
    this.kick();
    return result;
  }

  async resolveUnknown(threadId: string, commandId: string): Promise<void> {
    const hash = hashCanonicalPayload({ threadId, action: "auto.resolve" });
    if (this.engine.store.lookupCommand(commandId, hash)) return;
    if (this.resolving) throw new EngineError("AUTO_RESOLVING", 409, "A reconciliation is already underway.");
    this.resolving = true;
    try {
      await this.processing;
      const run = this.read(threadId);
      const thread = this.engine.store.getThread(threadId);
      if (!run || !thread || !["unknown", "publication_unknown"].includes(run.stage)) {
        throw new EngineError("AUTO_NOT_OUTCOME_UNKNOWN", 409, "This run has no unresolved outcome.");
      }
      let settled: ManagedRun;
      if (run.stage === "publication_unknown") {
        const publisher = this.publisherFor(thread, run.turnId);
        if (!publisher) throw new EngineError("AUTO_NO_PUBLICATION_TARGET", 409, "Restore the publication configuration to reconcile this run.");
        const result = await publisher.publisher.reconcileAfterOperatorReview(run.turnId);
        if (result.status === "outcome_unknown") throw new EngineError("AUTO_PUBLICATION_UNVERIFIED", 409, result.reason);
        settled = result.status === "published"
          ? { ...run, stage: "completed", reason: null, draftPrUrl: result.pullRequest.url }
          : { ...run, stage: "held", reason: result.reason };
      } else {
        if (thread.status === "outcome_unknown") {
          await this.engine.resolveUnknownOutcome(`${run.turnId}:resolve-engine`, threadId, true);
        }
        settled = { ...run, stage: "held", reason: "Operator confirmed the interrupted process has stopped. The ticket can be retried." };
      }
      this.save(settled, { commandId, hash });
      this.release(settled);
      this.retryAt = 0;
    } finally {
      this.resolving = false;
      this.kick();
    }
  }

  private list(): ManagedRun[] {
    return this.engine.store.db.query<{ record: string }, []>(
      "SELECT record FROM managed_auto_runs ORDER BY rowid",
    ).all().map(({ record }) => JSON.parse(record) as ManagedRun);
  }

  private read(threadId: string): ManagedRun | null {
    const row = this.engine.store.db.query<{ record: string }, [string]>(
      "SELECT record FROM managed_auto_runs WHERE thread_id = ?",
    ).get(threadId);
    return row ? JSON.parse(row.record) as ManagedRun : null;
  }

  private save(run: ManagedRun, receipt?: { commandId: string; hash: string }): void {
    const event = this.engine.store.runInTransaction(() => {
      this.engine.store.db.query(
        "INSERT INTO managed_auto_runs VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET record = excluded.record",
      ).run(run.threadId, JSON.stringify(run));
      if (receipt) this.engine.store.insertCommandReceipt(receipt.commandId, "auto.resolve", receipt.hash, { threadId: run.threadId }, new Date().toISOString());
      return this.engine.store.appendEvent("auto.event", run.threadId, run.turnId, {
        kind: "stage", stage: run.stage, reason: run.reason, draftPrUrl: run.draftPrUrl,
      }, new Date().toISOString());
    });
    this.engine.emitExternalEvent(event);
  }

  private update(run: ManagedRun, stage: Stage, reason: string | null = null, draftPrUrl = run.draftPrUrl): ManagedRun {
    const next = { ...run, stage, reason, draftPrUrl };
    this.save(next);
    return next;
  }

  private finish(run: ManagedRun, stage: "held" | "completed", reason: string | null = null, url: string | null = null): void {
    this.release(this.update(run, stage, reason, url));
  }

  private release(run: ManagedRun): void {
    this.engine.settleIssueRun(`${run.turnId}:settle`, run.threadId, run.reason ?? "Managed run completed.");
  }

  private kick(): void {
    if (this.closing || this.resolving || this.processing || this.retryAt > Date.now()) return;
    this.processing = this.advance().catch((error: unknown) => {
      const cause = error instanceof PublicationEvidenceUnavailable ? error.cause : error;
      this.retryAt = Date.now() + Math.max(5_000, cause instanceof JiraReadError ? cause.retryAfterMs ?? 0 : 0);
      console.error("Managed run advancement failed.", error instanceof EngineError ? error.message : "Unexpected host error.");
    }).finally(() => { this.processing = undefined; });
  }

  private async advance(): Promise<void> {
    const runs = this.list();
    const current = runs.find(({ stage }) => stage === "implementing" || stage === "publishing" || stage === "publication_unknown");
    if (current) return this.advanceCurrent(current);
    if (runs.some(({ stage }) => stage === "unknown" || stage === "checking" || stage === "reviewing")) return;
    const next = runs.find(({ stage }) => stage === "queued");
    if (!next) return;

    const turn = this.engine.store.getTurn(next.turnId);
    if (turn?.status !== "queued") {
      this.finish(next, "held", turn?.statusReason ?? "The queued turn is unavailable.");
      return;
    }
    if (!await this.revalidate(next)) return;
    this.update({ ...next, startedAt: Date.now() }, "implementing");
    this.engine.dispatchQueuedTurn(next.turnId);
  }

  private async revalidate(run: ManagedRun): Promise<boolean> {
    try {
      const issue = await this.tracker.getIssue(run.request.issue.issueId);
      const result = this.engine.revalidateQueuedIssueRun(run.threadId, run.turnId, issue);
      if (!result.valid) this.finish(run, "held", result.reason);
      return result.valid;
    } catch (error) {
      if (!(error instanceof JiraReadError) || error.transient) throw error;
      await this.engine.stopTurn(`${run.turnId}:revalidation-failed`, run.threadId);
      this.finish(run, "held", error.message);
      return false;
    }
  }

  private async advanceCurrent(run: ManagedRun): Promise<void> {
    const thread = this.engine.store.getThread(run.threadId);
    const turn = this.engine.store.getTurn(run.turnId);
    if (!thread || !turn) {
      this.update(run, "unknown", "The managed attempt is missing its thread or turn.");
      return;
    }
    if (run.stage === "publishing" || run.stage === "publication_unknown") {
      await this.publish(run, thread);
      return;
    }
    if (turn.status === "queued") {
      if (await this.revalidate(run)) this.engine.dispatchQueuedTurn(run.turnId);
      return;
    }
    if (turn.status === "outcome_unknown") {
      this.update(run, "unknown", turn.statusReason);
      return;
    }
    if (turn.status === "failed" || turn.status === "cancelled") {
      this.finish(run, "held", turn.statusReason ?? `Implementation ${turn.status}.`);
      return;
    }
    if (turn.status !== "completed") {
      if (run.startedAt && Date.now() - run.startedAt >= run.request.timeoutMs && turn.status !== "stopping") {
        await this.engine.stopTurn(`${run.turnId}:timeout`, run.threadId);
      }
      return;
    }
    try {
      await this.checkAndReview(run, thread);
    } catch (error) {
      this.finish(run, "held", error instanceof EngineError ? error.message : "Could not record exact candidate evidence.");
    }
  }

  private async checkAndReview(run: ManagedRun, thread: ThreadRecord): Promise<void> {
    this.update(run, "checking");
    const { diff } = await this.engine.git.commitCandidate(thread.worktreePath, `Implement ${run.request.issue.issueKey}`, thread.baseCommit);
    if (diff.dirty || diff.headCommit === thread.baseCommit) {
      this.finish(run, "held", "Implementation left no clean candidate commit.");
      return;
    }
    const { check } = (await this.engine.runCheck(`${run.turnId}:check`, thread.id)).result;
    if (!check.passed || check.headCommit !== diff.headCommit || check.worktreeFingerprint !== diff.fingerprint) {
      this.finish(run, "held", "The check failed or its evidence no longer matches the candidate.");
      return;
    }

    const reviewer = run.request.profile.reviewer;
    const adapter = reviewer && this.engine.getProviderAdapter(reviewer.providerId);
    if (!reviewer || !adapter) throw new EngineError("AUTO_REVIEWER_UNAVAILABLE", 409, "The configured reviewer is unavailable.");
    this.update(run, "reviewing");
    const checkout = await this.engine.git.createDetachedCheckout(thread.worktreePath, this.engine.worktreesDir, diff.headCommit, `review-${run.turnId}`);
    try {
      const handle = adapter.startTurn({
        threadId: thread.id, turnId: `${run.turnId}:reviewer`, worktreePath: checkout.path,
        model: reviewer.model, resumeSessionId: null,
        prompt: [
          `NEOKOD_REVIEW ${diff.headCommit}`,
          `Review the exact Git candidate ${diff.headCommit} against base ${thread.baseCommit}. Do not edit any files.`,
          `Return only JSON with keys commit, verdict ("approve" or "request_changes"), summary, and findings (string array).`,
          JSON.stringify(run.request.issue),
          JSON.stringify({ passed: check.passed, stdout: check.stdout, stderr: check.stderr }),
          diff.unifiedDiff,
        ].join("\n"),
        callbacks: { onSessionReady() {}, onTurnStarted() {}, onAssistantDelta() {}, onPlanUpdate() {}, onToolCall() {} },
      });
      this.reviewer = { threadId: thread.id, handle };
      const remaining = Math.max(1, (run.startedAt ?? Date.now()) + run.request.timeoutMs - Date.now());
      const timer = setTimeout(() => void handle.interrupt().catch(() => undefined), remaining);
      const result = await handle.result.finally(() => {
        clearTimeout(timer);
        this.reviewer = undefined;
      });
      if (result.status === "outcome_unknown") {
        this.update(run, "unknown", result.reason ?? "Reviewer outcome could not be confirmed.");
        return;
      }
      if (result.status !== "completed") {
        this.finish(run, "held", result.reason ?? `Review ${result.status}.`);
        return;
      }
      const evidence = parseReview(result.assistantText, diff.headCommit);
      await this.engine.recordReview(`${run.turnId}:review`, {
        threadId: thread.id, turnId: run.turnId, candidateCommit: diff.headCommit,
        reviewerProviderId: reviewer.providerId, reviewerModel: reviewer.model,
        verdict: evidence.verdict, summary: evidence.summary, findings: evidence.findings,
      });
      if (evidence.verdict !== "approve") {
        this.finish(run, "held", evidence.summary);
        return;
      }
    } finally {
      await checkout.cleanup();
    }
    if (!run.request.publishDraftPr) {
      const gate = await this.engine.evaluatePublicationGate(thread.id);
      this.finish(run, gate.eligible ? "completed" : "held", gate.eligible ? null : gate.reasons.join(" "));
      return;
    }
    this.update(run, "publishing");
  }

  private publisherFor(thread: ThreadRecord, attemptId: string) {
    const store = new SqlitePublicationStore(this.engine.store.db);
    const saved = store.get(attemptId);
    const target = this.publications.find((entry) => entry.projectId === thread.projectId
      && (!saved || (entry.azureProject === undefined) === (saved.intent.azureProject === undefined)));
    if (!target) return null;
    const options = { token: target.token, repositoryPath: thread.worktreePath };
    const port = target.azureProject === undefined ? new GitHubPublicationPort(options) : new AzureDevOpsPublicationPort(options);
    const publisher = new DraftPublisher(store, port);
    return { target, store, publisher };
  }

  private async publish(run: ManagedRun, thread: ThreadRecord): Promise<void> {
    const configured = this.publisherFor(thread, run.turnId);
    if (!configured) {
      const reason = "Publication configuration is unavailable. Restore it to reconcile this attempt.";
      if (run.stage !== "publication_unknown" || run.reason !== reason) this.update(run, "publication_unknown", reason);
      this.retryAt = Date.now() + 30_000;
      return;
    }
    const { target, store, publisher } = configured;
    const saved = store.get(run.turnId);
    if (saved && saved.phase !== "prepared") {
      this.recordPublicationResult(run, await publisher.reconcile(run.turnId));
      return;
    }
    const gate = await this.engine.evaluatePublicationGate(thread.id);
    const candidateCommit = saved?.intent.candidateCommit ?? gate.candidateCommit;
    const { issue, profile } = run.request;
    const result = await publisher.publish({
      runId: thread.id, attemptId: run.turnId, owner: saved?.intent.owner ?? target.owner, repo: saved?.intent.repo ?? target.repo,
      ...(target.azureProject === undefined ? {} : { azureProject: saved?.intent.azureProject ?? target.azureProject }),
      baseBranch: profile.targetBranch, candidateCommit, title: `${issue.issueKey}: ${issue.title}`,
      body: `Neokod thread ${thread.id}. Reviewed commit: ${candidateCommit}.`,
    }, async () => {
      const current = await this.engine.evaluatePublicationGate(thread.id);
      if (!current.eligible || current.candidateCommit !== candidateCommit) return "The current candidate is missing exact check and review evidence.";
      const fresh = await this.tracker.getIssue(issue.issueId).catch((error: unknown) => {
        if (error instanceof JiraReadError && error.transient) throw new PublicationEvidenceUnavailable("Jira issue refresh is temporarily unavailable.", { cause: error });
        throw error;
      });
      return fresh?.revision === issue.revision && !fresh.blockedReason
        ? null : "The Jira issue changed after preview. Publication is held.";
    });
    this.recordPublicationResult(run, result);
  }

  private recordPublicationResult(run: ManagedRun, result: Awaited<ReturnType<DraftPublisher["publish"]>>): void {
    if (result.status === "published") this.finish(run, "completed", null, result.pullRequest.url);
    else if (result.status === "outcome_unknown") {
      if (run.stage !== "publication_unknown" || run.reason !== result.reason) this.update(run, "publication_unknown", result.reason);
      this.retryAt = Date.now() + 30_000;
    }
    else this.finish(run, "held", result.reason);
  }
}
