import type {
  CheckPreset,
  CheckPresetId,
  PlanStep,
  ProviderId,
  ProviderKind,
  ProviderStatus,
  ToolCallItem,
  WorktreeDiffSnapshot,
} from "../shared/types.ts";

export interface ValidatedLocalRepo {
  repoPath: string;
  defaultBranch: string;
  headCommit: string;
}

export interface CreatedWorktree {
  baseCommit: string;
  worktreePath: string;
  worktreeBranch: string;
}

export interface CandidateCommitResult {
  baseCommit: string;
  candidateCommit: string;
  diff: WorktreeDiffSnapshot;
}

export interface DetachedCheckout {
  path: string;
  commitSha: string;
  cleanup: () => Promise<void>;
}

export interface CheckExecutionOutput {
  commandLabel: string;
  baseCommit: string;
  headCommit: string;
  worktreeFingerprint: string;
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface GitPort {
  bootstrapFixtureRepo(repoPath: string): Promise<ValidatedLocalRepo>;
  validateLocalRepo(
    repoPath: string,
    allowedRoots: string[],
  ): Promise<ValidatedLocalRepo>;
  createWorktree(
    repoPath: string,
    worktreesRoot: string,
    threadId: string,
    targetBranch?: string,
  ): Promise<CreatedWorktree>;
  commitCandidate(
    worktreePath: string,
    message: string,
    baseCommit: string,
  ): Promise<CandidateCommitResult>;
  createDetachedCheckout(
    repoPath: string,
    checkoutsRoot: string,
    commitSha: string,
    label: string,
  ): Promise<DetachedCheckout>;
  inspectWorktreeDiff(
    worktreePath: string,
    baseCommit: string,
  ): Promise<WorktreeDiffSnapshot>;
  runNamedCheck(
    worktreePath: string,
    preset: CheckPreset,
    baseCommit: string,
  ): Promise<CheckExecutionOutput>;
  getCheckPresets(): CheckPreset[];
  getCheckPreset(id: CheckPresetId): CheckPreset;
}

export interface ProviderTurnCallbacks {
  onSessionReady(providerSessionId: string, resumed: boolean): void;
  onTurnStarted(providerTurnId: string): void;
  onAssistantDelta(delta: string): void;
  onPlanUpdate(steps: PlanStep[]): void;
  onToolCall(item: ToolCallItem): void;
}

export interface ProviderTurnRequest {
  threadId: string;
  turnId: string;
  worktreePath: string;
  prompt: string;
  model: string;
  resumeSessionId: string | null;
  callbacks: ProviderTurnCallbacks;
}

export interface ProviderTurnResult {
  status: "completed" | "cancelled" | "failed" | "outcome_unknown";
  providerSessionId: string | null;
  providerTurnId: string | null;
  resumedSession: boolean;
  assistantText: string;
  reason?: string;
}

export interface RunningProviderTurn {
  result: Promise<ProviderTurnResult>;
  interrupt(): Promise<void>;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly label: string;
  readonly kind: ProviderKind;
  probe(): Promise<ProviderStatus>;
  startTurn(request: ProviderTurnRequest): RunningProviderTurn;
}

/**
 * Shared issue-admission and review boundary types so Auto Mode (`src/auto/**`)
 * can compose over the same SQLite journal, worktrees, checks and providers
 * without duplicating command/event infrastructure.
 */
export interface IssueSnapshot {
  trackerId: string;
  issueId: string;
  issueKey: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  status: string;
  revision: string;
  mappedProjectId: string | null;
  conflictingProjectIds?: string[];
  blockedReason?: string | null;
}

export interface IssueTrackerPort {
  readonly trackerId: string;
  listIssues(): Promise<IssueSnapshot[]>;
  getIssue(issueId: string): Promise<IssueSnapshot | null>;
}

export interface DispatchAdmissionRequest {
  commandId: string;
  sourceKind: "manual" | "issue";
  projectId: string;
  providerId: ProviderId;
  model?: string;
  prompt: string;
  title?: string;
  issueRef?: {
    trackerId: string;
    issueId: string;
    issueKey: string;
    issueRevision: string;
  };
  deferDispatch?: boolean;
}

export interface ReviewSubmission {
  threadId: string;
  turnId: string | null;
  candidateCommit: string;
  worktreeFingerprint: string;
  verdict: "approve" | "request_changes";
  summary: string;
  findings: string[];
}
