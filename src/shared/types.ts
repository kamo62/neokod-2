export type ProviderId = "codex" | "scripted-acp";

export type ProviderKind = "live" | "scripted_fixture";

export type AuthState =
  | "authenticated"
  | "unauthenticated"
  | "not_required"
  | "unknown";

export interface ProviderModel {
  id: string;
  label: string;
  description?: string;
}

export interface ProviderCapability {
  key: string;
  label: string;
  available: boolean;
  detail?: string;
}

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  kind: ProviderKind;
  available: boolean;
  authenticated: AuthState;
  accountSummary?: string;
  binaryPath?: string;
  version?: string;
  protocolVersion?: string;
  models: ProviderModel[];
  defaultModel: string;
  capabilities: ProviderCapability[];
  error?: string;
  checkedAt: string;
}

export type CheckPresetId = "bun-test" | "npm-test" | "git-status" | "none";

export interface CheckPreset {
  id: CheckPresetId;
  label: string;
  command: string[];
  description: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  checkPresetId: CheckPresetId;
  checkCommandLabel: string;
  isFixture: boolean;
  createdAt: string;
}

export type ThreadStatus =
  | "idle"
  | "queued"
  | "launching"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "cancelled"
  | "outcome_unknown";

export type TurnStatus =
  | "queued"
  | "launching"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "cancelled"
  | "outcome_unknown";

export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed" | string;
}

export interface ToolCallItem {
  id: string;
  title: string;
  kind: string;
  status: string;
  detail?: string;
}

export type ThreadSourceKind = "manual" | "issue";

export interface IssueRef {
  trackerId: string;
  issueId: string;
  issueKey: string;
  issueRevision: string;
}

export interface RunProfileConfig {
  projectId: string;
  targetBranch: string;
  implementer: {
    providerId: ProviderId;
    model: string;
  };
  reviewer?: {
    providerId: ProviderId;
    model: string;
  };
  checkPresetId: CheckPresetId;
}

export type ReviewVerdictKind = "approve" | "request_changes";

export interface ReviewRecord {
  id: string;
  threadId: string;
  turnId: string | null;
  candidateCommit: string;
  worktreeFingerprint: string;
  reviewerProviderId: ProviderId;
  reviewerModel: string;
  verdict: ReviewVerdictKind;
  summary: string;
  findings: string[];
  createdAt: string;
}

export interface ThreadRecord {
  id: string;
  projectId: string;
  title: string;
  sourceKind: ThreadSourceKind;
  issueRef: IssueRef | null;
  providerId: ProviderId;
  providerKind: ProviderKind;
  model: string;
  providerSessionId: string | null;
  sessionContinuable: boolean;
  baseCommit: string;
  worktreePath: string;
  worktreeBranch: string;
  status: ThreadStatus;
  activeTurnId: string | null;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TurnRecord {
  id: string;
  threadId: string;
  turnNumber: number;
  prompt: string;
  providerId: ProviderId;
  model: string;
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
  createdAt: string;
}

export interface DiffFileEntry {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
  patchRange?: [start: number, end: number];
}

export interface WorktreeDiffSnapshot {
  baseCommit: string;
  headCommit: string;
  dirty: boolean;
  files: DiffFileEntry[];
  unifiedDiff: string;
  fingerprint: string;
  capturedAt: string;
}

export interface CheckRecord {
  id: string;
  threadId: string;
  turnId: string | null;
  commandId: string;
  commandLabel: string;
  baseCommit: string;
  headCommit: string;
  worktreeFingerprint: string;
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  createdAt: string;
}

export interface CheckRecordView extends CheckRecord {
  stale: boolean;
}

export type JournalEventType =
  | "project.registered"
  | "thread.created"
  | "turn.queued"
  | "turn.launching"
  | "turn.running"
  | "turn.session_ready"
  | "turn.delta"
  | "turn.plan"
  | "turn.tool"
  | "turn.stopping"
  | "turn.completed"
  | "turn.failed"
  | "turn.cancelled"
  | "turn.outcome_unknown"
  | "turn.resolved"
  | "turn.late_event"
  | "check.completed"
  | "review.recorded"
  | "claim.acquired"
  | "claim.released"
  | "providers.probed"
  | "auto.event";

export interface IssueClaimRecord {
  trackerId: string;
  issueId: string;
  issueKey: string;
  issueRevision: string;
  threadId: string;
  policyId: string | null;
  policyRevision: string | null;
  profile: RunProfileConfig;
  status: "active" | "released";
  createdAt: string;
  releasedAt: string | null;
}

export interface PublicationGateResult {
  eligible: boolean;
  threadId: string;
  baseCommit: string;
  candidateCommit: string;
  worktreeFingerprint: string;
  dirty: boolean;
  reasons: string[];
  latestCheck: CheckRecord | null;
  latestReview: ReviewRecord | null;
}

export interface JournalEvent {
  seq: number;
  type: JournalEventType;
  threadId: string | null;
  turnId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface CommandReceipt<T = Record<string, unknown>> {
  commandId: string;
  commandType: string;
  replayed: boolean;
  result: T;
  createdAt: string;
}

export interface ThreadDetail {
  thread: ThreadRecord;
  project: ProjectRecord;
  turns: TurnRecord[];
  diff: WorktreeDiffSnapshot;
  checks: CheckRecordView[];
  reviews: (ReviewRecord & { stale: boolean })[];
  managedStage: JournalEvent | null;
  events: JournalEvent[];
  latestSeq: number;
}

export interface HostSnapshot {
  hostVersion: string;
  dataDir: string;
  allowedRepoRoots: string[];
  checkPresets: CheckPreset[];
  projects: ProjectRecord[];
  providers: ProviderStatus[];
  threads: ThreadRecord[];
  managedAttentionThreadIds?: string[];
  latestSeq: number;
}

export type WsServerMessage =
  | { type: "connected"; latestSeq: number; replayedCount: number }
  | { type: "event"; event: JournalEvent }
  | { type: "reset_required"; latestSeq: number; reason: string }
  | { type: "error"; message: string };
