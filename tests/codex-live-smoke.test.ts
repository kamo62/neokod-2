import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppServerAdapter } from "../src/adapters/codex-adapter.ts";
import { LocalGitManager } from "../src/adapters/git-manager.ts";
import { NeokodEngine } from "../src/engine/engine.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Codex App Server adapter probe & optional live benign smoke", () => {
  test("probes local Codex CLI honestly without fabricating readiness", async () => {
    const adapter = new CodexAppServerAdapter();
    const status = await adapter.probe();
    expect(status.id).toBe("codex");
    expect(status.kind).toBe("live");
    expect(status.capabilities.length).toBeGreaterThan(0);

    // Also verify missing binary reports honest unavailable status
    const missing = new CodexAppServerAdapter({ binary: "nonexistent-codex-binary-xyz" });
    const missingStatus = await missing.probe();
    expect(missingStatus.available).toBe(false);
    expect(missingStatus.error).toContain("not found");
  });

  test("runs benign prompt + same-session follow-up against live Codex App Server when enabled", async () => {
    if (process.env.NEOKOD_RUN_LIVE_CODEX_SMOKE !== "1") {
      // Deterministic CI runs skip live LLM calls unless explicitly requested
      return;
    }

    const adapter = new CodexAppServerAdapter();
    const probe = await adapter.probe();
    if (!probe.available) {
      throw new Error(`Live Codex smoke requested but provider is unavailable: ${probe.error}`);
    }

    const dataDir = makeTempDir("neokod-codex-live-");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [adapter],
    });
    await engine.init();

    try {
      const projectId = engine.getSnapshot().projects[0]!.id;
      const created = await engine.createThread("cmd-codex-live-1", {
        projectId,
        providerId: "codex",
        model: probe.defaultModel,
        prompt:
          'Create a file named CODEX_SMOKE.txt containing the single line "NEOKOD_SMOKE_OK" and reply briefly with the token NEOKOD_TURN_1.',
      });
      const t1 = await engine.waitForTurn(created.result.turn.id);
      expect(t1.status).toBe("completed");
      expect(t1.providerSessionId).toBeTruthy();
      expect(t1.assistantText.length).toBeGreaterThan(0);

      // Follow-up on the SAME persisted Codex session via thread/resume
      const follow = await engine.sendFollowUp("cmd-codex-live-2", {
        threadId: created.result.thread.id,
        prompt:
          "On this same session, confirm the file you created in the previous turn in one short sentence without editing other files.",
      });
      const t2 = await engine.waitForTurn(follow.result.turn.id);
      expect(t2.status).toBe("completed");
      expect(t2.resumedSession).toBe(true);
      expect(t2.providerSessionId).toBe(t1.providerSessionId);
      expect(t2.assistantText.toLowerCase()).toContain("codex_smoke");

      // Inspect worktree diff & run check
      const check = await engine.runCheck("cmd-codex-live-chk", created.result.thread.id);
      expect(check.result.check.passed).toBe(true);

      const detail = await engine.getThreadDetail(created.result.thread.id);
      expect(detail.diff.files.some((f) => f.path === "CODEX_SMOKE.txt")).toBe(true);
      expect(detail.diff.unifiedDiff).toContain("NEOKOD_SMOKE_OK");
    } finally {
      await engine.shutdown();
    }
  }, 120_000);
});

test.each(["missing_id", "completed_while_stopping"] as const)(
  "Codex records honest dispatch and terminal evidence (%s)",
  async (scenario) => {
    const worktreePath = makeTempDir("neokod-codex-protocol-");
    const binary = join(worktreePath, "fixture-codex");
    await Bun.write(binary, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const scenario = ${JSON.stringify(scenario)};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "thread/start") reply({ thread: { id: "provider-thread" } });
  else if (method === "turn/start") reply({ turn: scenario === "missing_id" ? {} : { id: "provider-turn" } });
  else if (method === "turn/interrupt") {
    reply({});
    const notify = (method, params) => console.log(JSON.stringify({ jsonrpc: "2.0", method,
      params: { threadId: "provider-thread", turnId: "provider-turn", ...params } }));
    notify("item/agentMessage/delta", { itemId: "commentary", delta: "Running checks." });
    notify("item/completed", { item: { id: "commentary", type: "agentMessage", text: "Running checks." } });
    notify("item/completed", { item: { id: "result", type: "agentMessage", text: "## Checks passed" } });
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed",
      params: { threadId: "provider-thread", turn: { id: "provider-turn", status: "completed" } }
    }));
  } else reply({});
}
`);
    await Bun.spawn(["chmod", "700", binary]).exited;
    const adapter = new CodexAppServerAdapter({ binary });
    const ids: string[] = [];
    const deltas: string[] = [];
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const handle = adapter.startTurn({
      threadId: "fixture", turnId: "fixture-turn", worktreePath, prompt: "fixture", model: "fixture",
      resumeSessionId: null,
      callbacks: {
        onSessionReady() {},
        onTurnStarted(id) { ids.push(id); markStarted(); },
        onAssistantDelta(delta) { deltas.push(delta); },
        onPlanUpdate() {},
        onToolCall() {},
      },
    });
    if (scenario === "completed_while_stopping") {
      await started;
      await handle.interrupt();
      expect(ids).toEqual(["provider-turn"]);
      expect(await handle.result).toMatchObject({
        status: "completed", providerTurnId: "provider-turn", assistantText: "Running checks.\n\n## Checks passed",
      });
      expect(deltas.join("")).toBe("Running checks.\n\n## Checks passed");
    } else {
      expect(await handle.result).toMatchObject({ status: "outcome_unknown", providerTurnId: null });
      expect(ids).toEqual([]);
    }
  },
);
