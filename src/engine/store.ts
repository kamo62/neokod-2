import { Database } from "bun:sqlite";
import { applySchema } from "./schema.ts";
import type {
  CheckPresetId,
  CheckRecord,
  CommandReceipt,
  IssueClaimRecord,
  IssueRef,
  JournalEvent,
  JournalEventType,
  PlanStep,
  ProjectRecord,
  ProviderId,
  ProviderKind,
  ReviewRecord,
  ReviewVerdictKind,
  RunProfileConfig,
  ThreadRecord,
  ThreadSourceKind,
  ThreadStatus,
  ToolCallItem,
  TurnRecord,
  TurnStatus,
} from "../shared/types.ts";

export class EngineError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

export class CommandConflictError extends EngineError {
  constructor(commandId: string) {
    super(
      "COMMAND_CONFLICT",
      409,
      `Command "${commandId}" was already recorded with a different payload.`,
      { commandId },
    );
    this.name = "CommandConflictError";
  }
}

interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  check_preset_id: string;
  check_command_label: string;
  is_fixture: number;
  created_at: string;
}

interface ThreadRow {
  id: string;
  project_id: string;
  title: string;
  source_kind: string;
  issue_ref_json: string | null;
  provider_id: string;
  provider_kind: string;
  model: string;
  provider_session_id: string | null;
  session_continuable: number;
  base_commit: string;
  worktree_path: string;
  worktree_branch: string;
  status: string;
  active_turn_id: string | null;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface TurnRow {
  id: string;
  thread_id: string;
  turn_number: number;
  prompt: string;
  provider_id: string;
  model: string;
  provider_session_id: string | null;
  provider_turn_id: string | null;
  resumed_session: number;
  status: string;
  status_reason: string | null;
  assistant_text: string;
  plan_steps_json: string;
  tool_calls_json: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

interface CheckRow {
  id: string;
  thread_id: string;
  turn_id: string | null;
  command_id: string;
  command_label: string;
  base_commit: string;
  head_commit: string;
  worktree_fingerprint: string;
  passed: number;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  created_at: string;
}

interface ReviewRow {
  id: string;
  thread_id: string;
  turn_id: string | null;
  candidate_commit: string;
  worktree_fingerprint: string;
  reviewer_provider_id: string;
  reviewer_model: string;
  verdict: string;
  summary: string;
  findings_json: string;
  created_at: string;
}

interface IssueClaimRow {
  tracker_id: string;
  issue_id: string;
  issue_key: string;
  issue_revision: string;
  thread_id: string;
  policy_id: string | null;
  policy_revision: string | null;
  profile_json: string;
  status: string;
  created_at: string;
  released_at: string | null;
}

interface EventRow {
  seq: number;
  type: string;
  thread_id: string | null;
  turn_id: string | null;
  payload_json: string;
  created_at: string;
}

interface CommandRow {
  command_id: string;
  command_type: string;
  payload_hash: string;
  receipt_json: string;
  created_at: string;
}

function mapProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    repoPath: row.repo_path,
    defaultBranch: row.default_branch,
    checkPresetId: row.check_preset_id as CheckPresetId,
    checkCommandLabel: row.check_command_label,
    isFixture: row.is_fixture === 1,
    createdAt: row.created_at,
  };
}

function mapThread(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    sourceKind: (row.source_kind || "manual") as ThreadSourceKind,
    issueRef: row.issue_ref_json
      ? (JSON.parse(row.issue_ref_json) as IssueRef)
      : null,
    providerId: row.provider_id as ProviderId,
    providerKind: row.provider_kind as ProviderKind,
    model: row.model,
    providerSessionId: row.provider_session_id,
    sessionContinuable: row.session_continuable === 1,
    baseCommit: row.base_commit,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    status: row.status as ThreadStatus,
    activeTurnId: row.active_turn_id,
    statusReason: row.status_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTurn(row: TurnRow): TurnRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnNumber: row.turn_number,
    prompt: row.prompt,
    providerId: row.provider_id as ProviderId,
    model: row.model,
    providerSessionId: row.provider_session_id,
    providerTurnId: row.provider_turn_id,
    resumedSession: row.resumed_session === 1,
    status: row.status as TurnStatus,
    statusReason: row.status_reason,
    assistantText: row.assistant_text,
    planSteps: JSON.parse(row.plan_steps_json) as PlanStep[],
    toolCalls: JSON.parse(row.tool_calls_json) as ToolCallItem[],
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
  };
}

function mapCheck(row: CheckRow): CheckRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    commandId: row.command_id,
    commandLabel: row.command_label,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    worktreeFingerprint: row.worktree_fingerprint,
    passed: row.passed === 1,
    exitCode: row.exit_code,
    stdout: row.stdout,
    stderr: row.stderr,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

function mapReview(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    candidateCommit: row.candidate_commit,
    worktreeFingerprint: row.worktree_fingerprint,
    reviewerProviderId: row.reviewer_provider_id as ProviderId,
    reviewerModel: row.reviewer_model,
    verdict: row.verdict as ReviewVerdictKind,
    summary: row.summary,
    findings: JSON.parse(row.findings_json) as string[],
    createdAt: row.created_at,
  };
}

function mapClaim(row: IssueClaimRow): IssueClaimRecord {
  return {
    trackerId: row.tracker_id,
    issueId: row.issue_id,
    issueKey: row.issue_key,
    issueRevision: row.issue_revision,
    threadId: row.thread_id,
    policyId: row.policy_id,
    policyRevision: row.policy_revision,
    profile: JSON.parse(row.profile_json) as RunProfileConfig,
    status: row.status as "active" | "released",
    createdAt: row.created_at,
    releasedAt: row.released_at,
  };
}

function mapEvent(row: EventRow): JournalEvent {
  return {
    seq: row.seq,
    type: row.type as JournalEventType,
    threadId: row.thread_id,
    turnId: row.turn_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export class JournalStore {
  public readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    applySchema(this.db);
  }

  close(): void {
    this.db.close(false);
  }

  runInTransaction<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return tx();
  }

  lookupCommand<T = Record<string, unknown>>(
    commandId: string,
    payloadHash: string,
  ): CommandReceipt<T> | null {
    const row = this.db
      .query<CommandRow, [string]>(
        `SELECT command_id, command_type, payload_hash, receipt_json, created_at
         FROM commands WHERE command_id = ?`,
      )
      .get(commandId);
    if (!row) {
      return null;
    }
    if (row.payload_hash !== payloadHash) {
      throw new CommandConflictError(commandId);
    }
    const stored = JSON.parse(row.receipt_json) as CommandReceipt<T>;
    return {
      ...stored,
      replayed: true,
    };
  }

  hasCommand(commandId: string, commandType: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM commands WHERE command_id = ? AND command_type = ?").get(commandId, commandType));
  }

  insertCommandReceipt<T>(
    commandId: string,
    commandType: string,
    payloadHash: string,
    result: T,
    createdAt: string,
  ): CommandReceipt<T> {
    const receipt: CommandReceipt<T> = {
      commandId,
      commandType,
      replayed: false,
      result,
      createdAt,
    };
    this.db
      .query(
        `INSERT INTO commands (command_id, command_type, payload_hash, receipt_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        commandId,
        commandType,
        payloadHash,
        JSON.stringify(receipt),
        createdAt,
      );
    return receipt;
  }

  appendEvent(
    type: JournalEventType,
    threadId: string | null,
    turnId: string | null,
    payload: Record<string, unknown>,
    createdAt: string,
  ): JournalEvent {
    const info = this.db
      .query(
        `INSERT INTO events (type, thread_id, turn_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(type, threadId, turnId, JSON.stringify(payload), createdAt);
    const seq = Number(info.lastInsertRowid);
    return {
      seq,
      type,
      threadId,
      turnId,
      payload,
      createdAt,
    };
  }

  getLatestSeq(): number {
    const row = this.db
      .query<{ seq: number | null }, []>(`SELECT MAX(seq) AS seq FROM events`)
      .get();
    return row?.seq ?? 0;
  }

  getEventsAfter(afterSeq: number, limit = 1000): JournalEvent[] {
    const rows = this.db
      .query<EventRow, [number, number]>(
        `SELECT seq, type, thread_id, turn_id, payload_json, created_at
         FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(afterSeq, limit);
    return rows.map(mapEvent);
  }

  getThreadEvents(threadId: string, limit = 500): JournalEvent[] {
    const rows = this.db
      .query<EventRow, [string, number]>(
        `SELECT seq, type, thread_id, turn_id, payload_json, created_at
         FROM events WHERE thread_id = ? ORDER BY seq DESC LIMIT ?`,
      )
      .all(threadId, limit);
    return rows.reverse().map(mapEvent);
  }

  getLatestManagedStage(threadId: string, turnId: string | undefined): JournalEvent | null {
    if (!turnId) return null;
    const row = this.db.query<EventRow, [string, string]>(
      `SELECT seq, type, thread_id, turn_id, payload_json, created_at FROM events
       WHERE thread_id = ? AND turn_id = ? AND type = 'auto.event' AND json_extract(payload_json, '$.kind') = 'stage'
       ORDER BY seq DESC LIMIT 1`,
    ).get(threadId, turnId);
    return row ? mapEvent(row) : null;
  }

  listManagedThreadsNeedingAttention(): string[] {
    return this.db.query<{ thread_id: string }, []>(`
      SELECT t.id AS thread_id FROM threads t
      WHERE t.source_kind = 'issue' AND (
        SELECT json_extract(e.payload_json, '$.stage') FROM events e
        WHERE e.thread_id = t.id AND e.type = 'auto.event'
          AND json_extract(e.payload_json, '$.kind') = 'stage'
          AND e.turn_id = (SELECT id FROM turns WHERE thread_id = t.id ORDER BY turn_number DESC LIMIT 1)
        ORDER BY e.seq DESC LIMIT 1
      ) IN ('unknown', 'publication_unknown', 'held')
    `).all().map((row) => row.thread_id);
  }

  // Projects

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .query<ProjectRow, []>(
        `SELECT * FROM projects ORDER BY is_fixture DESC, created_at ASC`,
      )
      .all();
    return rows.map(mapProject);
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db
      .query<ProjectRow, [string]>(`SELECT * FROM projects WHERE id = ?`)
      .get(id);
    return row ? mapProject(row) : null;
  }

  getProjectByPath(repoPath: string): ProjectRecord | null {
    const row = this.db
      .query<ProjectRow, [string]>(
        `SELECT * FROM projects WHERE repo_path = ?`,
      )
      .get(repoPath);
    return row ? mapProject(row) : null;
  }

  insertProject(project: ProjectRecord): void {
    this.db
      .query(
        `INSERT INTO projects (
          id, name, repo_path, default_branch, check_preset_id,
          check_command_label, is_fixture, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.repoPath,
        project.defaultBranch,
        project.checkPresetId,
        project.checkCommandLabel,
        project.isFixture ? 1 : 0,
        project.createdAt,
      );
  }

  // Threads

  listThreads(): ThreadRecord[] {
    const rows = this.db
      .query<ThreadRow, []>(
        `SELECT * FROM threads ORDER BY updated_at DESC, created_at DESC`,
      )
      .all();
    return rows.map(mapThread);
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.db
      .query<ThreadRow, [string]>(`SELECT * FROM threads WHERE id = ?`)
      .get(id);
    return row ? mapThread(row) : null;
  }

  insertThread(thread: ThreadRecord): void {
    this.db
      .query(
        `INSERT INTO threads (
          id, project_id, title, source_kind, issue_ref_json, provider_id, provider_kind, model,
          provider_session_id, session_continuable, base_commit, worktree_path,
          worktree_branch, status, active_turn_id, status_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.id,
        thread.projectId,
        thread.title,
        thread.sourceKind,
        thread.issueRef ? JSON.stringify(thread.issueRef) : null,
        thread.providerId,
        thread.providerKind,
        thread.model,
        thread.providerSessionId,
        thread.sessionContinuable ? 1 : 0,
        thread.baseCommit,
        thread.worktreePath,
        thread.worktreeBranch,
        thread.status,
        thread.activeTurnId,
        thread.statusReason,
        thread.createdAt,
        thread.updatedAt,
      );
  }

  updateThread(
    id: string,
    patch: Partial<{
      providerSessionId: string | null;
      sessionContinuable: boolean;
      status: ThreadStatus;
      activeTurnId: string | null;
      statusReason: string | null;
      model: string;
      updatedAt: string;
    }>,
  ): ThreadRecord {
    const existing = this.getThread(id);
    if (!existing) {
      throw new EngineError("THREAD_NOT_FOUND", 404, `Thread "${id}" not found.`);
    }
    const next: ThreadRecord = {
      ...existing,
      providerSessionId:
        patch.providerSessionId !== undefined
          ? patch.providerSessionId
          : existing.providerSessionId,
      sessionContinuable:
        patch.sessionContinuable !== undefined
          ? patch.sessionContinuable
          : existing.sessionContinuable,
      status: patch.status ?? existing.status,
      activeTurnId:
        patch.activeTurnId !== undefined
          ? patch.activeTurnId
          : existing.activeTurnId,
      statusReason:
        patch.statusReason !== undefined
          ? patch.statusReason
          : existing.statusReason,
      model: patch.model ?? existing.model,
      updatedAt: patch.updatedAt ?? existing.updatedAt,
    };
    this.db
      .query(
        `UPDATE threads SET
          provider_session_id = ?,
          session_continuable = ?,
          status = ?,
          active_turn_id = ?,
          status_reason = ?,
          model = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.providerSessionId,
        next.sessionContinuable ? 1 : 0,
        next.status,
        next.activeTurnId,
        next.statusReason,
        next.model,
        next.updatedAt,
        id,
      );
    return next;
  }

  // Turns

  listTurnsForThread(threadId: string): TurnRecord[] {
    const rows = this.db
      .query<TurnRow, [string]>(
        `SELECT * FROM turns WHERE thread_id = ? ORDER BY turn_number ASC`,
      )
      .all(threadId);
    return rows.map(mapTurn);
  }

  getTurn(id: string): TurnRecord | null {
    const row = this.db
      .query<TurnRow, [string]>(`SELECT * FROM turns WHERE id = ?`)
      .get(id);
    return row ? mapTurn(row) : null;
  }

  getNextTurnNumber(threadId: string): number {
    const row = this.db
      .query<{ max_num: number | null }, [string]>(
        `SELECT MAX(turn_number) AS max_num FROM turns WHERE thread_id = ?`,
      )
      .get(threadId);
    return (row?.max_num ?? 0) + 1;
  }

  listTurnsByStatuses(statuses: TurnStatus[]): TurnRecord[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.db
      .query<TurnRow, string[]>(
        `SELECT * FROM turns WHERE status IN (${placeholders}) ORDER BY created_at ASC`,
      )
      .all(...statuses);
    return rows.map(mapTurn);
  }

  insertTurn(turn: TurnRecord): void {
    this.db
      .query(
        `INSERT INTO turns (
          id, thread_id, turn_number, prompt, provider_id, model,
          provider_session_id, provider_turn_id, resumed_session, status,
          status_reason, assistant_text, plan_steps_json, tool_calls_json,
          started_at, completed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turn.id,
        turn.threadId,
        turn.turnNumber,
        turn.prompt,
        turn.providerId,
        turn.model,
        turn.providerSessionId,
        turn.providerTurnId,
        turn.resumedSession ? 1 : 0,
        turn.status,
        turn.statusReason,
        turn.assistantText,
        JSON.stringify(turn.planSteps),
        JSON.stringify(turn.toolCalls),
        turn.startedAt,
        turn.completedAt,
        turn.createdAt,
      );
  }

  updateTurn(
    id: string,
    patch: Partial<{
      providerSessionId: string | null;
      providerTurnId: string | null;
      resumedSession: boolean;
      status: TurnStatus;
      statusReason: string | null;
      assistantText: string;
      planSteps: PlanStep[];
      toolCalls: ToolCallItem[];
      startedAt: string | null;
      completedAt: string | null;
    }>,
  ): TurnRecord {
    const existing = this.getTurn(id);
    if (!existing) {
      throw new EngineError("TURN_NOT_FOUND", 404, `Turn "${id}" not found.`);
    }
    const next: TurnRecord = {
      ...existing,
      providerSessionId:
        patch.providerSessionId !== undefined
          ? patch.providerSessionId
          : existing.providerSessionId,
      providerTurnId:
        patch.providerTurnId !== undefined
          ? patch.providerTurnId
          : existing.providerTurnId,
      resumedSession:
        patch.resumedSession !== undefined
          ? patch.resumedSession
          : existing.resumedSession,
      status: patch.status ?? existing.status,
      statusReason:
        patch.statusReason !== undefined
          ? patch.statusReason
          : existing.statusReason,
      assistantText:
        patch.assistantText !== undefined
          ? patch.assistantText
          : existing.assistantText,
      planSteps: patch.planSteps ?? existing.planSteps,
      toolCalls: patch.toolCalls ?? existing.toolCalls,
      startedAt:
        patch.startedAt !== undefined ? patch.startedAt : existing.startedAt,
      completedAt:
        patch.completedAt !== undefined
          ? patch.completedAt
          : existing.completedAt,
    };
    this.db
      .query(
        `UPDATE turns SET
          provider_session_id = ?,
          provider_turn_id = ?,
          resumed_session = ?,
          status = ?,
          status_reason = ?,
          assistant_text = ?,
          plan_steps_json = ?,
          tool_calls_json = ?,
          started_at = ?,
          completed_at = ?
         WHERE id = ?`,
      )
      .run(
        next.providerSessionId,
        next.providerTurnId,
        next.resumedSession ? 1 : 0,
        next.status,
        next.statusReason,
        next.assistantText,
        JSON.stringify(next.planSteps),
        JSON.stringify(next.toolCalls),
        next.startedAt,
        next.completedAt,
        id,
      );
    return next;
  }

  // Checks

  insertCheck(check: CheckRecord): void {
    this.db
      .query(
        `INSERT INTO checks (
          id, thread_id, turn_id, command_id, command_label, base_commit,
          head_commit, worktree_fingerprint, passed, exit_code, stdout,
          stderr, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        check.id,
        check.threadId,
        check.turnId,
        check.commandId,
        check.commandLabel,
        check.baseCommit,
        check.headCommit,
        check.worktreeFingerprint,
        check.passed ? 1 : 0,
        check.exitCode,
        check.stdout,
        check.stderr,
        check.durationMs,
        check.createdAt,
      );
  }

  listChecksForThread(threadId: string): CheckRecord[] {
    const rows = this.db
      .query<CheckRow, [string]>(
        `SELECT * FROM checks WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(threadId);
    return rows.map(mapCheck);
  }

  // Reviews

  insertReview(review: ReviewRecord): void {
    this.db
      .query(
        `INSERT INTO reviews (
          id, thread_id, turn_id, candidate_commit, worktree_fingerprint,
          reviewer_provider_id, reviewer_model, verdict, summary, findings_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        review.id,
        review.threadId,
        review.turnId,
        review.candidateCommit,
        review.worktreeFingerprint,
        review.reviewerProviderId,
        review.reviewerModel,
        review.verdict,
        review.summary,
        JSON.stringify(review.findings),
        review.createdAt,
      );
  }

  listReviewsForThread(threadId: string): ReviewRecord[] {
    const rows = this.db
      .query<ReviewRow, [string]>(
        `SELECT * FROM reviews WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(threadId);
    return rows.map(mapReview);
  }

  // Issue claims (shared admission boundary for manual issue starts & Auto Mode)

  getIssueClaim(trackerId: string, issueId: string): IssueClaimRecord | null {
    const row = this.db
      .query<IssueClaimRow, [string, string]>(
        `SELECT * FROM issue_claims WHERE tracker_id = ? AND issue_id = ?`,
      )
      .get(trackerId, issueId);
    return row ? mapClaim(row) : null;
  }

  getActiveClaimForThread(threadId: string): IssueClaimRecord | null {
    const row = this.db
      .query<IssueClaimRow, [string]>(
        `SELECT * FROM issue_claims WHERE thread_id = ? AND status = 'active'`,
      )
      .get(threadId);
    return row ? mapClaim(row) : null;
  }

  upsertIssueClaim(claim: IssueClaimRecord): void {
    this.db
      .query(
        `INSERT INTO issue_claims (
          tracker_id, issue_id, issue_key, issue_revision, thread_id,
          policy_id, policy_revision, profile_json, status, created_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tracker_id, issue_id) DO UPDATE SET
          issue_key = excluded.issue_key,
          issue_revision = excluded.issue_revision,
          thread_id = excluded.thread_id,
          policy_id = excluded.policy_id,
          policy_revision = excluded.policy_revision,
          profile_json = excluded.profile_json,
          status = excluded.status,
          created_at = excluded.created_at,
          released_at = excluded.released_at`,
      )
      .run(
        claim.trackerId,
        claim.issueId,
        claim.issueKey,
        claim.issueRevision,
        claim.threadId,
        claim.policyId,
        claim.policyRevision,
        JSON.stringify(claim.profile),
        claim.status,
        claim.createdAt,
        claim.releasedAt,
      );
  }

  releaseClaimForThread(threadId: string, releasedAt: string): IssueClaimRecord | null {
    const active = this.getActiveClaimForThread(threadId);
    if (!active) return null;
    this.db
      .query(
        `UPDATE issue_claims SET status = 'released', released_at = ?
         WHERE tracker_id = ? AND issue_id = ? AND thread_id = ? AND status = 'active'`,
      )
      .run(releasedAt, active.trackerId, active.issueId, threadId);
    return { ...active, status: "released", releasedAt };
  }

  findThreadsForIssue(
    trackerId: string,
    issueId: string,
    revision?: string,
  ): ThreadRecord[] {
    const rows = this.db
      .query<ThreadRow, []>(
        `SELECT * FROM threads WHERE issue_ref_json IS NOT NULL ORDER BY updated_at DESC, created_at DESC`,
      )
      .all();
    return rows
      .map(mapThread)
      .filter((t) => {
        if (!t.issueRef) return false;
        if (t.issueRef.trackerId !== trackerId || t.issueRef.issueId !== issueId) {
          return false;
        }
        if (revision !== undefined && t.issueRef.issueRevision !== revision) {
          return false;
        }
        return true;
      });
  }
}
