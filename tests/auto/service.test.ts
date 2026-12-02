import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IssueSnapshot } from "../../src/engine/ports.ts";
import { JournalStore } from "../../src/engine/store.ts";
import { JiraReadError } from "../../src/auto/jira.ts";
import { AutoService } from "../../src/auto/service.ts";
import type { AutoAdmissionPort, AutoIssueTracker, AutoPolicyInput, AutoRunRequest, AutoRunView } from "../../src/auto/types.ts";

const trackerId = "test-jira";

function ticket(id: string, status = "Ready", revision = "1"): IssueSnapshot {
  return {
    trackerId, issueId: id, issueKey: `WORK-${id}`, revision, title: `Fixture ${id}`,
    description: "A synthetic implementation exercise.", acceptanceCriteria: [],
    status, mappedProjectId: null,
  };
}

const input: AutoPolicyInput = {
  name: "Ready work", filterId: "10000", projectId: "repo-a", targetBranch: "main",
  allowedProjectKeys: ["WORK"], allowedStatuses: ["Ready"],
  implementer: { providerId: "scripted-acp", model: "fixture" },
  reviewer: { providerId: "scripted-acp", model: "fixture" },
  checkPresetId: "git-status",
};

class SyntheticTracker implements AutoIssueTracker {
  trackerId = trackerId;
  matches = [ticket("2"), ticket("1"), ticket("3", "Blocked")];
  current = new Map(this.matches.map((issue) => [issue.issueId, issue]));
  searchError: JiraReadError | null = null;
  searchCalls = 0;
  keyCalls = 0;

  async getFilter(id: string) { return { id, name: "Ready work" }; }
  async listIssues() { return [...this.matches]; }
  async listFilterIssues() {
    this.searchCalls++;
    if (this.searchError) throw this.searchError;
    return [...this.matches];
  }
  async getIssue(id: string) { return this.current.get(id) ?? null; }
  async findIssue(key: string) {
    this.keyCalls++;
    return [...this.current.values()].find((issue) => issue.issueKey === key) ?? null;
  }
}

class SyntheticAdmission implements AutoAdmissionPort {
  readonly requests: AutoRunRequest[] = [];
  readonly runs = new Map<string, AutoRunView>();
  readonly revisions = new Map<string, string>();
  readonly receipts = new Map<string, string>();

  getRun(threadId: string) { return this.runs.get(threadId) ?? null; }
  getAdmission(commandId: string) { return this.getRun(this.receipts.get(commandId) ?? ""); }
  findIssueRun(_trackerId: string, issueId: string, revision: string) {
    const threadId = this.revisions.get(`${issueId}:${revision}`);
    return threadId ? this.getRun(threadId) : null;
  }

  async admit(request: AutoRunRequest): Promise<AutoRunView> {
    const { commandId, issue, retryOfThreadId } = request;
    const replay = this.getAdmission(commandId);
    if (replay) return replay;
    this.requests.push(request);
    const existing = retryOfThreadId ? null : this.findIssueRun(trackerId, issue.issueId, issue.revision);
    if (existing) {
      this.receipts.set(commandId, existing.threadId);
      return existing;
    }
    const threadId = `thread-${this.runs.size + 1}`;
    const run: AutoRunView = { threadId, state: "running", reason: null, holdsSlot: true, retryable: false };
    this.runs.set(threadId, run);
    this.revisions.set(`${issue.issueId}:${issue.revision}`, threadId);
    this.receipts.set(commandId, threadId);
    return run;
  }

  finish(threadId: string, changed: Partial<AutoRunView> = {}) {
    this.runs.set(threadId, { threadId, state: "completed", reason: null, holdsSlot: false, retryable: false, ...changed });
  }
}

const shutdowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of shutdowns.splice(0)) await close();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "neokod-auto-"));
  const path = join(dir, "fixture.sqlite");
  const tracker = new SyntheticTracker();
  const admission = new SyntheticAdmission();
  let store = new JournalStore(path);
  let time = Date.parse("2026-12-02T08:00:00.000Z");
  function makeService() {
    return new AutoService({ store, tracker, admission, now: () => time, pollIntervalMs: 1_000 });
  }
  let service = makeService();
  shutdowns.push(async () => {
    await service.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get service() { return service; },
    tracker, admission,
    advance(ms: number) { time += ms; },
    async reopen() {
      await service.shutdown();
      store.close();
      store = new JournalStore(path);
      service = makeService();
    },
  };
}

describe("Auto Mode queue", () => {
  test("previews without admitting, runs filter order within one slot, and preserves linked runs after restart", async () => {
    const host = setup();
    const preview = await host.service.preview(input);
    expect(preview.matchedCount).toBe(3);
    expect(preview.items.map((item) => [item.issueKey, item.state])).toEqual([
      ["WORK-2", "matched"], ["WORK-1", "matched"], ["WORK-3", "skipped"],
    ]);
    expect(host.service.list()).toEqual({ policies: [], queue: [] });

    const policy = await host.service.createPolicy(input);
    expect(policy.paused).toBe(true);
    await host.service.poll();
    expect(host.admission.requests).toHaveLength(0);
    host.service.setPaused(policy.id, false);
    await host.service.poll();
    expect(host.admission.requests.map(({ issue }) => issue.issueKey)).toEqual(["WORK-2"]);
    expect(host.service.list().queue.map(({ issueKey, state }) => [issueKey, state])).toEqual([
      ["WORK-2", "running"], ["WORK-1", "queued"], ["WORK-3", "skipped"],
    ]);

    host.service.setPaused(policy.id, true);
    host.admission.finish("thread-1");
    await host.reopen();
    await host.service.poll();
    expect(host.admission.requests).toHaveLength(1);
    expect(host.service.list().queue[0]?.state).toBe("completed");
    host.service.setPaused(policy.id, false);
    await host.service.poll();
    host.admission.finish("thread-2");
    await host.service.poll();
    expect(host.admission.requests.map(({ issue }) => issue.issueKey)).toEqual(["WORK-2", "WORK-1"]);
    expect(host.service.list().queue.map(({ threadId }) => threadId)).toEqual(["thread-1", "thread-2", null]);
  });

  test("overlapping policies preserve shared links and hold conflicting repository mappings", async () => {
    const host = setup();
    const primary = await host.service.createPolicy(input);
    const conflicting = await host.service.createPolicy({ ...input, filterId: "10001", projectId: "repo-b" });
    host.service.setPaused(primary.id, false);
    host.service.setPaused(conflicting.id, false);
    await host.service.poll();
    await host.service.poll();
    expect(host.admission.requests).toHaveLength(0);
    const held = host.service.list().queue.filter(({ issueKey }) => issueKey === "WORK-2");
    expect(held).toHaveLength(2);
    expect(held.every(({ state, reason }) => state === "needs_attention" && reason?.includes("repo-a, repo-b"))).toBe(true);

    host.service.setPaused(conflicting.id, true);
    await host.service.retry(held[0]!.id, "retry-mapping");
    await host.service.poll();
    expect(host.admission.requests).toHaveLength(1);

    const overlapping = await host.service.createPolicy({ ...input, filterId: "10002" });
    host.service.setPaused(overlapping.id, false);
    await host.service.poll();
    expect(host.service.list().queue.filter(({ issueKey, threadId }) => issueKey === "WORK-2" && threadId === "thread-1")).toHaveLength(2);
    expect(host.admission.runs.size).toBe(1);
  });

  test("a paused manual queue persists, replays without a Jira lookup, and holds a changed revision until retry", async () => {
    const host = setup();
    const policy = await host.service.createPolicy({ ...input, filterId: null });
    host.service.setPaused(policy.id, true);
    const request = { commandId: "batch-1", policyId: policy.id, issueKeys: ["work-1", "WORK-1", "WORK-404"] };
    const receipt = await host.service.queueBatch(request);
    expect(receipt.items.map(({ state }) => state)).toEqual(["queued", "skipped"]);
    await host.reopen();
    expect(await host.service.queueBatch(request)).toEqual(receipt);
    expect(host.tracker.keyCalls).toBe(2);
    await expect(host.service.queueBatch({ ...request, issueKeys: ["WORK-2"] })).rejects.toThrow("different payload");
    expect(host.admission.requests).toHaveLength(0);

    host.tracker.current.set("1", ticket("1", "Ready", "2"));
    host.service.setPaused(policy.id, false);
    await host.service.poll();
    expect(host.admission.requests).toHaveLength(0);
    const held = host.service.list().queue[0]!;
    expect(held.state).toBe("needs_attention");
    expect(held.reason).toContain("Jira changed");
    expect(held.canRetry).toBe(true);
    await host.service.retry(held.id, "retry-revision");
    await host.service.poll();
    expect(host.admission.requests.map(({ issue }) => issue.revision)).toEqual(["2"]);
  });

  test("Jira Retry-After survives restart and prevents an explicit poll or dry run from refetching", async () => {
    const host = setup();
    const policy = await host.service.createPolicy(input);
    host.tracker.searchError = new JiraReadError(429, "Rate limited.", 5_000);
    host.service.setPaused(policy.id, false);
    await host.service.poll();
    expect(host.service.list().policies[0]?.lastError).toBe("Rate limited.");
    const callsAtLimit = host.tracker.searchCalls;
    await host.reopen();
    host.tracker.searchError = null;
    await host.service.poll();
    await expect(host.service.preview(input)).rejects.toThrow("backoff");
    expect(host.tracker.searchCalls).toBe(callsAtLimit);
    host.advance(5_000);
    await host.service.poll();
    expect(host.service.list().policies[0]?.lastError).toBeNull();
    expect(host.admission.requests).toHaveLength(1);
  });
});
