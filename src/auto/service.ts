import type { IssueSnapshot } from "../engine/ports.ts";
import { EngineError, type JournalStore } from "../engine/store.ts";
import { hashCanonicalPayload } from "../shared/canonical.ts";
import type { JournalEvent } from "../shared/types.ts";
import { JiraReadError } from "./jira.ts";
import { commandId as readCommandId, evaluateIssue, invalid, normalizeIssueKeys, normalizePolicy, type NormalizedPolicy } from "./policy.ts";
import { AutoStore, type QueueRecord } from "./store.ts";
import type {
  AutoAdmissionPort, AutoBatchInput, AutoBatchReceipt, AutoFilter, AutoIssueTracker, AutoPolicy,
  AutoPolicyInput, AutoPreview, AutoPreviewItem, AutoQueueItem, AutoRunRequest, AutoRunView, AutoSnapshot,
} from "./types.ts";

export interface AutoServiceOptions {
  store: JournalStore;
  tracker: AutoIssueTracker;
  admission: AutoAdmissionPort;
  validatePolicy?: (policy: NormalizedPolicy) => void;
  onEvent?: (event: JournalEvent) => void;
  now?: () => number;
  pollIntervalMs?: number;
}

interface Candidate {
  issue: IssueSnapshot | null;
  preview: AutoPreviewItem;
}

function publicItem(record: QueueRecord): AutoQueueItem {
  const { issue, filterRank, manual, request, retryOfThreadId, refreshRevision, ...item } = record;
  return item;
}

function identity(issue: IssueSnapshot | null, issueKey: string): string {
  return issue === null ? issueKey : JSON.stringify([issue.issueId, issue.revision]);
}

function missingIssue(issueKey: string): Candidate {
  return {
    issue: null,
    preview: { issueKey, issueId: null, title: null, projectId: null, state: "skipped", reason: "Jira issue could not be found." },
  };
}

export class AutoService {
  private readonly storage: AutoStore;
  private readonly trackerId: string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inProgress: Promise<AutoSnapshot> | undefined;
  private pollRequested = false;
  private closing = false;

  constructor(private readonly options: AutoServiceOptions) {
    this.storage = new AutoStore(options.store);
    this.trackerId = options.tracker.trackerId;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
  }

  start(): void {
    if (this.timer) return;
    this.closing = false;
    this.timer = setInterval(() => this.kick(), Math.min(this.pollIntervalMs, 1_000));
    this.timer.unref();
    this.kick();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.pollRequested = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inProgress?.catch(() => undefined);
  }

  list(): AutoSnapshot {
    const policies = this.storage.policies(this.trackerId);
    const byId = new Map(policies.map((policy) => [policy.id, policy]));
    const queue = this.storage.queue(this.trackerId).map((item): AutoQueueItem => {
      const run = item.threadId ? this.options.admission.getRun(item.threadId) : null;
      const policy = byId.get(item.policyId);
      return {
        ...publicItem(item),
        canRetry: Boolean(policy && this.canRetry(item, policy, run)),
        canStop: Boolean(this.options.admission.stop && run && (run.state === "queued" || run.state === "running")),
        draftPrUrl: run?.draftPrUrl ?? null,
      };
    });
    return { policies, queue };
  }

  async preview(input: AutoPolicyInput, issueKeys?: string[]): Promise<AutoPreview> {
    const policy = this.validate(input);
    const { filter, candidates } = await this.inspectWithBackoff(policy, issueKeys === undefined ? undefined : normalizeIssueKeys(issueKeys));
    const queue = this.storage.queue(this.trackerId);
    const activePolicies = new Map(this.storage.policies(this.trackerId).filter((entry) => !entry.paused).map((entry) => [entry.id, entry]));
    const items = candidates.map(({ issue, preview }) => {
      if (issue === null || preview.state !== "matched") return preview;
      const conflict = this.mappingConflict(preview.projectId, issue, queue, activePolicies);
      if (conflict) return { ...preview, state: "needs_attention" as const, reason: conflict };
      const existing = this.options.admission.findIssueRun?.(this.trackerId, issue.issueId, issue.revision);
      return existing ? { ...preview, state: "skipped" as const, reason: `Issue is already linked to thread ${existing.threadId}.` } : preview;
    });
    return { filter, matchedCount: candidates.filter(({ issue }) => issue !== null).length, items };
  }

  async createPolicy(input: AutoPolicyInput): Promise<AutoPolicy> {
    const config = this.validate(input);
    const { filter } = config.filterId === null ? { filter: null } : await this.inspectWithBackoff(config);
    const policy: AutoPolicy = {
      ...config,
      id: `auto-${crypto.randomUUID()}`,
      revision: hashCanonicalPayload(config),
      filter,
      paused: filter !== null,
      createdAt: this.timestamp(),
      nextPollAt: null,
      lastError: null,
    };
    this.savePolicy(policy);
    return policy;
  }

  setPaused(policyId: string, paused: boolean): AutoPolicy {
    if (typeof paused !== "boolean") invalid("Paused must be a boolean.");
    const policy = this.getPolicy(policyId);
    if (policy.paused === paused) return policy;
    const updated = { ...policy, paused, nextPollAt: null, lastError: paused ? policy.lastError : null };
    this.savePolicy(updated);
    if (!paused) this.kick();
    return updated;
  }

  async queueBatch(input: AutoBatchInput): Promise<AutoBatchReceipt> {
    const commandId = readCommandId(input?.commandId);
    const issueKeys = normalizeIssueKeys(input?.issueKeys);
    const policyId = input?.policyId;
    const hash = hashCanonicalPayload({ type: "auto.batch", trackerId: this.trackerId, policyId, issueKeys });
    const replay = this.options.store.lookupCommand<AutoBatchReceipt>(commandId, hash);
    if (replay) return replay.result;
    const policy = this.getPolicy(policyId);
    const { candidates } = await this.inspectWithBackoff(policy, issueKeys);
    const events: JournalEvent[] = [];
    const result = this.options.store.runInTransaction(() => {
      const replay = this.options.store.lookupCommand<AutoBatchReceipt>(commandId, hash);
      if (replay) return replay.result;
      const existing = this.recordsByIdentity(policyId);
      const items = candidates.map((candidate) => {
        const key = identity(candidate.issue, candidate.preview.issueKey);
        const current = existing.get(key);
        const item = current ? { ...current, manual: true } : this.createItem(policyId, candidate, true, null);
        const saved = this.writeItem(item, current, events);
        existing.set(key, saved);
        return publicItem(saved);
      });
      return this.options.store.insertCommandReceipt(commandId, "auto.batch", hash, { commandId, items }, this.timestamp()).result;
    });
    this.emit(events);
    this.kick();
    return result;
  }

  async retry(itemId: string, rawCommandId: string): Promise<AutoQueueItem> {
    const commandId = readCommandId(rawCommandId);
    const hash = hashCanonicalPayload({ type: "auto.retry", trackerId: this.trackerId, itemId });
    const replay = this.options.store.lookupCommand<AutoQueueItem>(commandId, hash);
    if (replay) return replay.result;
    const item = this.storage.item(itemId, this.trackerId);
    if (!item) throw new EngineError("AUTO_ITEM_NOT_FOUND", 404, "Queue item could not be found.");
    const policy = this.getPolicy(item.policyId);
    const run = item.threadId ? this.options.admission.getRun(item.threadId) : null;
    if (!this.canRetry(item, policy, run)) {
      throw new EngineError("AUTO_NOT_RETRYABLE", 409, "This queue item cannot be retried within its policy and current run state.");
    }
    const updated: QueueRecord = {
      ...item, state: "queued", reason: null, manual: true, request: null, refreshRevision: true,
      retryOfThreadId: item.threadId ?? item.retryOfThreadId, threadId: null, updatedAt: this.timestamp(),
    };
    const events: JournalEvent[] = [];
    const result = this.options.store.runInTransaction(() => {
      const saved = this.writeItem(updated, item, events);
      return this.options.store.insertCommandReceipt(commandId, "auto.retry", hash, publicItem(saved), this.timestamp()).result;
    });
    this.emit(events);
    this.kick();
    return result;
  }

  async stopRun(threadId: string, commandId: string): Promise<unknown> {
    if (!this.options.admission.stop) throw new EngineError("AUTO_STOP_UNAVAILABLE", 409, "Run stopping is unavailable.");
    const result = await this.options.admission.stop(threadId, readCommandId(commandId));
    this.kick();
    return result;
  }

  poll(force = true): Promise<AutoSnapshot> {
    if (this.inProgress) return this.inProgress;
    const polling = this.runPoll(force).finally(() => {
      this.inProgress = undefined;
      if (this.pollRequested) {
        this.pollRequested = false;
        this.kick();
      }
    });
    this.inProgress = polling;
    return polling;
  }

  private kick(): void {
    if (this.closing) return;
    if (this.inProgress) {
      this.pollRequested = true;
      return;
    }
    void this.poll(false).catch((error: unknown) => console.error("Auto Mode poll failed.", error));
  }

  private async runPoll(force: boolean): Promise<AutoSnapshot> {
    if (this.options.admission.recoverAdmission) {
      for (const item of this.storage.queue(this.trackerId)) {
        if (item.threadId || !item.request || this.options.admission.getAdmission?.(item.request.commandId)) continue;
        const run = await this.options.admission.recoverAdmission(item.request);
        if (run) this.saveItem({ ...item, threadId: run.threadId, state: run.state, reason: run.reason }, item);
      }
    }
    this.refreshRuns();
    const backoff = this.storage.backoff(this.trackerId);
    if ((backoff?.retryAt ?? 0) > this.now()) return this.list();

    try {
      for (const policy of this.storage.policies(this.trackerId)) {
        if (!policy.filterId && !policy.paused && backoff && policy.lastError) {
          this.savePolicy({ ...policy, nextPollAt: null, lastError: null });
        }
        if (!policy.filterId || policy.paused || (!force && policy.nextPollAt && Date.parse(policy.nextPollAt) > this.now())) continue;
        try {
          const matches = await this.options.tracker.listFilterIssues(policy.filterId);
          const latest = this.getPolicy(policy.id);
          if (!latest.paused) this.discover(latest, matches);
        } catch (error) {
          if (!(error instanceof JiraReadError) || error.transient) throw error;
          this.savePolicy({ ...this.getPolicy(policy.id), nextPollAt: this.timestamp(this.now() + this.pollIntervalMs), lastError: error.message });
        }
      }
      await this.admitQueued();
      this.storage.clearBackoff(this.trackerId);
    } catch (error) {
      if (!(error instanceof JiraReadError) || !error.transient) throw error;
      this.recordBackoff(error);
    }
    return this.list();
  }

  private async inspect(policy: NormalizedPolicy, issueKeys?: string[]): Promise<{ filter: AutoFilter | null; candidates: Candidate[] }> {
    const tracker = this.options.tracker;
    if (issueKeys !== undefined) {
      const candidates: Candidate[] = [];
      const seen = new Set<string>();
      for (const key of issueKeys) {
        const issue = await tracker.findIssue(key);
        if (issue === null) candidates.push(missingIssue(key));
        else if (!seen.has(issue.issueId)) {
          seen.add(issue.issueId);
          candidates.push({ issue, preview: evaluateIssue(policy, issue) });
        }
      }
      return { filter: null, candidates };
    }
    if (policy.filterId === null) invalid("Choose Jira issue keys or a saved filter.");
    const filter = await tracker.getFilter(policy.filterId);
    if (filter === null) throw new EngineError("AUTO_FILTER_NOT_FOUND", 404, "Saved Jira filter could not be found.");
    const issues = await tracker.listFilterIssues(filter.id);
    return { filter, candidates: issues.map((issue) => ({ issue, preview: evaluateIssue(policy, issue) })) };
  }

  private async inspectWithBackoff(policy: NormalizedPolicy, issueKeys?: string[]) {
    const remaining = (this.storage.backoff(this.trackerId)?.retryAt ?? 0) - this.now();
    if (remaining > 0) throw new JiraReadError(429, "Jira requests are temporarily paused. Try again after the current backoff.", remaining);
    try {
      return await this.inspect(policy, issueKeys);
    } catch (error) {
      if (error instanceof JiraReadError && error.transient) this.recordBackoff(error);
      throw error;
    }
  }

  private discover(policy: AutoPolicy, matches: IssueSnapshot[]): void {
    const events: JournalEvent[] = [];
    this.options.store.runInTransaction(() => {
      const existing = this.recordsByIdentity(policy.id);
      const ranks = new Map(matches.map((issue, rank) => [identity(issue, issue.issueKey), rank]));
      for (const [key, item] of existing) {
        const rank = ranks.get(key) ?? null;
        if (rank === item.filterRank) continue;
        const changes = rank === null && !item.manual && !item.threadId && !item.request && item.state === "queued"
          ? { state: "skipped" as const, reason: "Issue no longer appears in the saved filter." } : {};
        this.writeItem({ ...item, ...changes, filterRank: rank }, item, events);
      }
      const unresolved = new Set([...existing.values()].filter((item) => item.issueId &&
        (item.state === "needs_attention" || item.state === "running" || (item.threadId && item.state === "queued")))
        .map((item) => item.issueId));
      for (const [rank, issue] of matches.entries()) {
        const key = identity(issue, issue.issueKey);
        const existingItem = existing.get(key);
        const preview = evaluateIssue(policy, issue);
        if (!existingItem && !unresolved.has(issue.issueId)) {
          const item = this.createItem(policy.id, { issue, preview }, false, rank);
          this.writeItem(item, undefined, events);
          existing.set(key, item);
        } else if (existingItem?.filterRank === null && existingItem.state === "skipped" && !existingItem.threadId && !existingItem.request) {
          this.writeItem({ ...existingItem, ...preview, state: preview.state === "matched" ? "queued" : preview.state, filterRank: rank }, existingItem, events);
        }
      }
      const updated = { ...policy, nextPollAt: this.timestamp(this.now() + this.pollIntervalMs), lastError: null };
      this.writePolicy(updated, events);
    });
    this.emit(events);
  }

  private refreshRuns(): void {
    const events: JournalEvent[] = [];
    this.options.store.runInTransaction(() => {
      for (const item of this.storage.queue(this.trackerId)) {
        if (!item.threadId && item.request) {
          const run = this.options.admission.getAdmission?.(item.request.commandId);
          if (run) {
            this.writeItem({ ...item, threadId: run.threadId, state: run.state, reason: run.reason }, item, events);
          }
        }
        if (!item.threadId) continue;
        const run = this.options.admission.getRun(item.threadId);
        if (run) this.writeItem({ ...item, state: run.state, reason: run.reason }, item, events);
        else this.writeItem({ ...item, state: "needs_attention", reason: "The linked run could not be found." }, item, events);
      }
    });
    this.emit(events);
  }

  private async admitQueued(): Promise<void> {
    const records = this.storage.queue(this.trackerId);
    const activePolicies = new Map(this.storage.policies(this.trackerId).filter((policy) => !policy.paused).map((policy) => [policy.id, policy]));
    for (const policy of activePolicies.values()) {
      if (policy.lastError) continue;
      const rows = records.filter((item) => item.policyId === policy.id);
      const activeThreads = new Set(rows.filter((item) => item.threadId && (this.options.admission.getRun(item.threadId)?.holdsSlot ?? true)).map((item) => item.threadId));
      const queue = rows.filter((item) => item.state === "queued" && !item.threadId && item.issue && (item.manual || item.filterRank !== null))
        .sort((left, right) => (left.filterRank ?? -1) - (right.filterRank ?? -1));
      for (const candidate of queue) {
        if (activeThreads.size >= policy.concurrency || !this.canAdmit(policy.id)) break;
        const item = this.storage.item(candidate.id, this.trackerId);
        if (!item?.issue || item.state !== "queued" || item.threadId) continue;
        const run = await this.admitItem(policy, item, records, activePolicies);
        if (run?.holdsSlot) activeThreads.add(run.threadId);
      }
    }
  }

  private async admitItem(policy: AutoPolicy, item: QueueRecord, records: QueueRecord[], activePolicies: Map<string, AutoPolicy>): Promise<AutoRunView | null> {
    let request = item.request;
    if (!request) {
      if (!item.issue) return null;
      let issue: IssueSnapshot | null;
      try {
        issue = await this.options.tracker.getIssue(item.issue.issueId);
      } catch (error) {
        if (!(error instanceof JiraReadError) || error.transient) throw error;
        this.saveItem({ ...item, state: "needs_attention", reason: error.message }, item);
        return null;
      }
      if (!this.canAdmit(policy.id)) return null;
      const latest = this.storage.item(item.id, this.trackerId);
      if (!latest?.issue || latest.state !== "queued" || latest.threadId) return null;
      item = latest;
      if (!issue || issue.trackerId !== this.trackerId || issue.issueId !== latest.issue.issueId) {
        this.saveItem({ ...item, state: "needs_attention", reason: "Jira issue could not be refreshed by its stable ID." }, item);
        return null;
      }
      if (issue.revision !== latest.issue.revision && !item.refreshRevision) {
        this.saveItem({ ...item, state: "needs_attention", reason: "Jira changed since discovery. Review the current ticket and retry." }, item);
        return null;
      }
      const preview = evaluateIssue(policy, issue);
      const conflict = this.mappingConflict(preview.projectId, issue, records, activePolicies, policy.id);
      if (conflict || preview.state !== "matched") {
        this.saveItem({ ...item, ...preview, state: conflict ? "needs_attention" : preview.state, reason: conflict ?? preview.reason }, item);
        return null;
      }
      const completed = item.retryOfThreadId ? null
        : this.options.admission.findIssueRun?.(this.trackerId, issue.issueId, issue.revision);
      if (completed?.state === "completed") {
        this.saveItem({ ...item, state: completed.state, reason: completed.reason, threadId: completed.threadId }, item);
        return completed;
      }
      const projectId = preview.projectId ?? policy.projectId;
      request = {
        commandId: `${item.id}:${item.attempts + 1}`,
        issue,
        profile: { projectId, targetBranch: policy.targetBranch, implementer: policy.implementer, reviewer: policy.reviewer, checkPresetId: policy.checkPresetId },
        policyId: policy.id,
        policyRevision: policy.revision,
        timeoutMs: policy.timeoutMs,
        retryLimit: policy.retryLimit,
        publishDraftPr: policy.publishDraftPr,
        ...(item.retryOfThreadId ? { retryOfThreadId: item.retryOfThreadId } : {}),
      };
      const pending: QueueRecord = { ...item, issue, issueKey: issue.issueKey, title: issue.title, projectId, request, refreshRevision: false, attempts: item.attempts + 1 };
      this.saveItem(pending, item);
      item = pending;
    }

    try {
      const run = await this.options.admission.admit(request);
      this.saveItem({ ...item, state: run.state, reason: run.reason, threadId: run.threadId }, item);
      return run;
    } catch (error) {
      if (error instanceof JiraReadError && error.transient) throw error;
      if (!(error instanceof EngineError) || error.httpStatus >= 500) throw error;
      this.saveItem({ ...item, state: "needs_attention", reason: error.message }, item);
      return null;
    }
  }

  private canAdmit(policyId: string): boolean {
    return !this.closing && !this.getPolicy(policyId).paused && !this.storage.policies(this.trackerId)
      .some((policy) => !policy.paused && policy.filterId && !policy.nextPollAt);
  }

  private canRetry(item: QueueRecord, policy: AutoPolicy, run: AutoRunView | null): boolean {
    return item.state === "needs_attention" && item.attempts <= policy.retryLimit && (!item.threadId || run?.retryable === true);
  }

  private mappingConflict(projectId: string | null, issue: IssueSnapshot, records: QueueRecord[], activePolicies: Map<string, AutoPolicy>, policyId?: string): string | null {
    const mappings = new Set(projectId ? [projectId] : []);
    for (const item of records) {
      if (item.issueId !== issue.issueId || item.policyId === policyId || (!item.manual && item.filterRank === null)) continue;
      const policy = activePolicies.get(item.policyId);
      if (!policy || this.storage.policy(policy.id, this.trackerId)?.paused) continue;
      const preview = evaluateIssue(policy, issue);
      if (preview.state !== "skipped" && preview.projectId) mappings.add(preview.projectId);
    }
    return mappings.size > 1 ? `Conflicting policy repository mappings (${[...mappings].sort().join(", ")}).` : null;
  }

  private recordBackoff(error: JiraReadError): void {
    const failures = 1 + (this.storage.backoff(this.trackerId)?.failures ?? 0);
    const delay = Math.max(error.retryAfterMs ?? 0, Math.min(15 * 60_000, this.pollIntervalMs * 2 ** Math.min(failures - 1, 10)));
    const retryAt = Math.min(8.64e15, this.now() + delay);
    const events: JournalEvent[] = [];
    this.options.store.runInTransaction(() => {
      this.storage.saveBackoff(this.trackerId, { failures, retryAt });
      for (const policy of this.storage.policies(this.trackerId)) {
        if (!policy.paused) this.writePolicy({ ...policy, nextPollAt: this.timestamp(retryAt), lastError: error.message }, events);
      }
    });
    this.emit(events);
  }

  private createItem(policyId: string, candidate: Candidate, manual: boolean, filterRank: number | null): QueueRecord {
    return {
      ...candidate.preview,
      id: `aq-${crypto.randomUUID()}`, policyId, state: candidate.preview.state === "matched" ? "queued" : candidate.preview.state,
      threadId: null, attempts: 0, updatedAt: this.timestamp(), issue: candidate.issue, manual, filterRank,
      request: null, retryOfThreadId: null,
    };
  }

  private recordsByIdentity(policyId: string): Map<string, QueueRecord> {
    return new Map(this.storage.queue(this.trackerId).filter((item) => item.policyId === policyId)
      .map((item) => [identity(item.issue, item.issueKey), item]));
  }

  private getPolicy(id: string): AutoPolicy {
    if (typeof id !== "string" || !id.trim()) invalid("Policy ID is required.");
    const policy = this.storage.policy(id, this.trackerId);
    if (!policy) throw new EngineError("AUTO_POLICY_NOT_FOUND", 404, "Auto Mode policy could not be found.");
    return policy;
  }

  private validate(input: AutoPolicyInput): NormalizedPolicy {
    const policy = normalizePolicy(input);
    this.options.validatePolicy?.(policy);
    return policy;
  }

  private writePolicy(policy: AutoPolicy, events: JournalEvent[]): void {
    this.storage.savePolicy(policy, this.trackerId);
    events.push(this.options.store.appendEvent("auto.event", null, null, { kind: "policy", policyId: policy.id }, this.timestamp()));
  }

  private savePolicy(policy: AutoPolicy): void {
    const events: JournalEvent[] = [];
    this.options.store.runInTransaction(() => this.writePolicy(policy, events));
    this.emit(events);
  }

  private writeItem(item: QueueRecord, previous: QueueRecord | undefined, events: JournalEvent[]): QueueRecord {
    if (previous && hashCanonicalPayload(item) === hashCanonicalPayload(previous)) return previous;
    const updated = { ...item, updatedAt: this.timestamp() };
    this.storage.saveItem(updated);
    events.push(this.options.store.appendEvent("auto.event", item.threadId, null, { kind: "queue", itemId: item.id }, updated.updatedAt));
    return updated;
  }

  private saveItem(item: QueueRecord, previous: QueueRecord): void {
    const events: JournalEvent[] = [];
    this.options.store.runInTransaction(() => this.writeItem(item, previous, events));
    this.emit(events);
  }

  private emit(events: JournalEvent[]): void {
    for (const event of events) this.options.onEvent?.(event);
  }

  private timestamp(now = this.now()): string {
    return new Date(now).toISOString();
  }
}
