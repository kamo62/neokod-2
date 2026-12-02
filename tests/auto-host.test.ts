import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedAcpAdapter } from "../src/adapters/acp-adapter.ts";
import { LocalGitManager } from "../src/adapters/git-manager.ts";
import type { AutoBatchReceipt, AutoPolicy, AutoQueueItem } from "../src/auto/types.ts";
import { NeokodEngine } from "../src/engine/engine.ts";
import { configureAutoHost } from "../src/server/auto-host.ts";
import { createHttpServer } from "../src/server/http.ts";

test("Auto Mode HTTP batch runs the same Git, check and review pipeline and links exact evidence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "neokod-auto-host-"));
  const engine = new NeokodEngine({
    dataDir,
    git: new LocalGitManager(),
    providers: [new ScriptedAcpAdapter({ peerStateDir: join(dataDir, "peer"), peerDelayMs: 150 })],
  });
  await engine.init();
  const auto = configureAutoHost(engine, { NEOKOD_AUTO_FIXTURE: "1" });
  const host = createHttpServer({ engine, port: 0, extraRoutes: auto.routes });
  auto.start();

  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${host.url}/api/auto/${path}`, body === undefined ? {} : {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: host.url },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(data));
    return data as T;
  };
  try {
    const provider = engine.getProviderStatuses()[0]!;
    const role = { providerId: provider.id, model: provider.defaultModel };
    const policy = await request<AutoPolicy>("policies", {
      name: "Two selected tickets", projectId: "proj-fixture",
      targetBranch: engine.getSnapshot().projects[0]!.defaultBranch,
      checkPresetId: "bun-test", allowedProjectKeys: ["DEMO"],
      allowedStatuses: ["Ready"], implementer: role, reviewer: role,
    });
    const batch = { commandId: "auto-test-batch", policyId: policy.id, issueKeys: ["DEMO-1", "DEMO-2"] };
    const receipt = await request<AutoBatchReceipt>("batch", batch);
    expect(await request<AutoBatchReceipt>("batch", batch)).toEqual(receipt);
    let queue: AutoQueueItem[] = [];
    let sawQueued = false;
    for (let tick = 0; tick < 100; tick++) {
      queue = await request<AutoQueueItem[]>("queue");
      sawQueued ||= queue.some((item) => item.state === "queued");
      expect(queue.filter((item) => item.state === "running").length).toBeLessThanOrEqual(1);
      if (queue.every((item) => item.state === "completed")) break;
      if (queue.some((item) => item.state === "needs_attention")) throw new Error(JSON.stringify(queue));
      await Bun.sleep(100);
    }
    expect(sawQueued).toBe(true);
    expect(queue.map((item) => item.state)).toEqual(["completed", "completed"]);
    expect(engine.getSnapshot().threads).toHaveLength(2);
    for (const item of queue) {
      const gate = await engine.evaluatePublicationGate(item.threadId!);
      expect(gate.eligible).toBe(true);
      expect(gate.latestCheck?.headCommit).toBe(gate.candidateCommit);
      expect(gate.latestReview?.candidateCommit).toBe(gate.candidateCommit);
      const detail = await engine.getThreadDetail(item.threadId!);
      expect(detail.reviews[0]).toMatchObject({ candidateCommit: gate.candidateCommit, stale: false });
      expect(detail.events.some((event) => event.type === "auto.event" && event.payload.stage === "completed")).toBe(true);
      const turnId = detail.turns[0]!.id;
      engine.store.runInTransaction(() => {
        for (let index = 0; index < 501; index++) {
          engine.store.appendEvent("turn.late_event", item.threadId, turnId, { index }, new Date().toISOString());
        }
      });
      const reloaded = await engine.getThreadDetail(item.threadId!);
      expect(reloaded.events.some((event) => event.type === "auto.event")).toBe(false);
      expect(reloaded.managedStage?.payload.stage).toBe("completed");
    }
  } finally {
    await host.stop();
    await auto.shutdown();
    await engine.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 20_000);
