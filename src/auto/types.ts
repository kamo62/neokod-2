import type { IssueSnapshot, IssueTrackerPort } from "../engine/ports.ts";
import type { RunProfileConfig } from "../shared/types.ts";

export interface AutoFilter {
  id: string;
  name: string;
}

export interface AutoIssueTracker extends IssueTrackerPort {
  getFilter(filterId: string): Promise<AutoFilter | null>;
  listFilterIssues(filterId: string): Promise<IssueSnapshot[]>;
  findIssue(issueKey: string): Promise<IssueSnapshot | null>;
}

export interface AutoPolicyInput extends RunProfileConfig {
  name: string;
  filterId?: string | null;
  allowedProjectKeys: string[];
  allowedStatuses: string[];
  issueProjectMappings?: Record<string, string>;
  reviewer: NonNullable<RunProfileConfig["reviewer"]>;
  concurrency?: number;
  timeoutMs?: number;
  retryLimit?: number;
  publishDraftPr?: boolean;
}

export interface AutoPolicy extends AutoPolicyInput {
  id: string;
  revision: string;
  paused: boolean;
  filterId: string | null;
  filter: AutoFilter | null;
  concurrency: number;
  timeoutMs: number;
  retryLimit: number;
  publishDraftPr: boolean;
  createdAt: string;
  nextPollAt: string | null;
  lastError: string | null;
}

export interface AutoPreviewItem {
  issueKey: string;
  issueId: string | null;
  title: string | null;
  state: "matched" | "skipped" | "needs_attention";
  reason: string | null;
  projectId: string | null;
}

export interface AutoPreview {
  filter: AutoFilter | null;
  matchedCount: number;
  items: AutoPreviewItem[];
}

export type AutoQueueState = AutoPreviewItem["state"] | "queued" | "running" | "completed";

export interface AutoQueueItem extends Omit<AutoPreviewItem, "state"> {
  id: string;
  policyId: string;
  state: AutoQueueState;
  threadId: string | null;
  attempts: number;
  updatedAt: string;
  canRetry?: boolean;
  canStop?: boolean;
  draftPrUrl?: string | null;
}

export interface AutoSnapshot {
  policies: AutoPolicy[];
  queue: AutoQueueItem[];
}

export interface AutoBatchInput {
  commandId: string;
  policyId: string;
  issueKeys: string[];
}

export interface AutoBatchReceipt {
  commandId: string;
  items: AutoQueueItem[];
}

export interface AutoRunRequest {
  commandId: string;
  issue: IssueSnapshot;
  profile: RunProfileConfig;
  policyId: string;
  policyRevision: string;
  timeoutMs: number;
  retryLimit: number;
  publishDraftPr: boolean;
  retryOfThreadId?: string;
}

export interface AutoRunView {
  threadId: string;
  state: "queued" | "running" | "needs_attention" | "completed";
  reason: string | null;
  holdsSlot: boolean;
  retryable: boolean;
  draftPrUrl?: string | null;
}

export interface AutoAdmissionPort {
  admit(request: AutoRunRequest): Promise<AutoRunView>;
  getRun(threadId: string): AutoRunView | null;
  getAdmission?(commandId: string): AutoRunView | null;
  recoverAdmission?(request: AutoRunRequest): Promise<AutoRunView | null>;
  findIssueRun?(trackerId: string, issueId: string, revision: string): AutoRunView | null;
  stop?(threadId: string, commandId: string): Promise<unknown>;
}
