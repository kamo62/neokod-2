import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedAcpAdapter } from "../src/adapters/acp-adapter.ts";
import { LocalGitManager } from "../src/adapters/git-manager.ts";
import { NeokodEngine } from "../src/engine/engine.ts";
import { CommandConflictError, EngineError } from "../src/engine/store.ts";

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

describe("Manual Threads engine (deterministic ACP fixture)", () => {
  test("creates thread in isolated worktree, continues follow-up on same ACP session, inspects diff and check evidence", async () => {
    const dataDir = makeTempDir("neokod-engine-");
    const peerLogPath = join(dataDir, "peer.log.jsonl");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [
        new ScriptedAcpAdapter({
          peerStateDir: join(dataDir, "acp-sessions"),
          peerLogPath,
        }),
      ],
    });

    await engine.init();
    try {
      const snap = engine.getSnapshot();
      expect(snap.projects.length).toBe(1);
      expect(snap.projects[0]!.isFixture).toBe(true);

      // Honest scripted fixture capabilities
      const acpStatus = snap.providers.find((p) => p.id === "scripted-acp")!;
      expect(acpStatus.kind).toBe("scripted_fixture");
      expect(acpStatus.available).toBe(true);
      expect(acpStatus.capabilities.find((c) => c.key === "session_continuation")?.available).toBe(true);
      expect(acpStatus.capabilities.find((c) => c.key === "image_input")?.available).toBe(false);
      expect(acpStatus.capabilities.find((c) => c.key === "audio_input")?.available).toBe(false);

      // Turn 1: create thread
      const createReceipt = await engine.createThread("cmd-thr-1", {
        projectId: snap.projects[0]!.id,
        providerId: "scripted-acp",
        prompt: "Document initial setup in thread notes",
      });
      expect(createReceipt.replayed).toBe(false);
      const { thread, turn: turn1 } = createReceipt.result;

      // Wait for turn 1 completion
      const completedTurn1 = await engine.waitForTurn(turn1.id);
      expect(completedTurn1.status).toBe("completed");
      expect(completedTurn1.providerSessionId).toBeTruthy();
      expect(completedTurn1.resumedSession).toBe(false);
      expect(completedTurn1.assistantText).toContain("Turn 1");
      expect(completedTurn1.planSteps.length).toBeGreaterThan(0);
      expect(completedTurn1.toolCalls.length).toBeGreaterThan(0);

      // Replay before refresh: same commandId + same payload returns original receipt without creating a second thread
      const replayReceipt = await engine.createThread("cmd-thr-1", {
        projectId: snap.projects[0]!.id,
        providerId: "scripted-acp",
        prompt: "Document initial setup in thread notes",
      });
      expect(replayReceipt.replayed).toBe(true);
      expect(replayReceipt.result.thread.id).toBe(thread.id);
      expect(engine.store.listThreads().length).toBe(1);

      // Conflict: same commandId + changed payload
      await expect(
        engine.createThread("cmd-thr-1", {
          projectId: snap.projects[0]!.id,
          providerId: "scripted-acp",
          prompt: "Different prompt payload",
        }),
      ).rejects.toBeInstanceOf(CommandConflictError);

      // Main fixture checkout remains completely clean (isolated worktree)
      expect(existsSync(join(engine.fixtureRepoPath, "THREAD_NOTES.md"))).toBe(false);
      expect(existsSync(join(thread.worktreePath, "THREAD_NOTES.md"))).toBe(true);

      // Turn 2: follow-up on the SAME provider session
      const followReceipt = await engine.sendFollowUp("cmd-turn-2", {
        threadId: thread.id,
        prompt: "Add second milestone note on same session",
      });
      const completedTurn2 = await engine.waitForTurn(followReceipt.result.turn.id);
      expect(completedTurn2.status).toBe("completed");
      expect(completedTurn2.resumedSession).toBe(true);
      expect(completedTurn2.providerSessionId).toBe(completedTurn1.providerSessionId);
      expect(completedTurn2.assistantText).toContain("Turn 2");
      expect(completedTurn2.assistantText).toContain("Continued existing ACP session");

      // Inspect worktree diff & run passing named check
      const check1 = await engine.runCheck("cmd-chk-1", thread.id);
      expect(check1.result.check.passed).toBe(true);
      expect(check1.result.check.exitCode).toBe(0);

      const detailAfterPass = await engine.getThreadDetail(thread.id);
      expect(detailAfterPass.turns.length).toBe(2);
      expect(detailAfterPass.diff.files.some((f) => f.path === "THREAD_NOTES.md")).toBe(true);
      expect(detailAfterPass.diff.unifiedDiff).toContain("Turn 1");
      expect(detailAfterPass.diff.unifiedDiff).toContain("Turn 2");
      expect(detailAfterPass.checks[0]!.stale).toBe(false);

      // Turn 3: trigger failing check -> prior check becomes stale, new check fails
      const failTurn = await engine.sendFollowUp("cmd-turn-3", {
        threadId: thread.id,
        prompt: "Trigger [fail-check] regression",
      });
      await engine.waitForTurn(failTurn.result.turn.id);

      const detailBeforeRecheck = await engine.getThreadDetail(thread.id);
      expect(detailBeforeRecheck.checks[0]!.stale).toBe(true);

      const check2 = await engine.runCheck("cmd-chk-2", thread.id);
      expect(check2.result.check.passed).toBe(false);
      expect(check2.result.check.exitCode).not.toBe(0);

      // Late event from older turn #1 cannot mutate current thread/turn
      const late = engine.recordTurnProgress(thread.id, turn1.id, {
        kind: "delta",
        delta: "LATE STALE CHUNK",
      });
      expect(late.applied).toBe(false);
      expect(late.event.type).toBe("turn.late_event");
      expect(engine.store.getTurn(turn1.id)!.assistantText).not.toContain("LATE STALE CHUNK");
    } finally {
      await engine.shutdown();
    }
  });

  test("registers an additional host-allowed local Git repo and rejects paths outside allowlist", async () => {
    const dataDir = makeTempDir("neokod-proj-");
    const allowedParent = makeTempDir("neokod-allowed-");
    const outsideParent = makeTempDir("neokod-outside-");
    const git = new LocalGitManager();

    const secondRepo = join(allowedParent, "custom-repo");
    const outsideRepo = join(outsideParent, "forbidden-repo");
    await git.bootstrapFixtureRepo(secondRepo);
    await git.bootstrapFixtureRepo(outsideRepo);

    const engine = new NeokodEngine({
      dataDir,
      allowedRepoRoots: [allowedParent],
      git,
      providers: [
        new ScriptedAcpAdapter({ peerStateDir: join(dataDir, "acp-sessions") }),
      ],
    });
    await engine.init();

    try {
      const reg = await engine.registerProject("cmd-reg-1", {
        repoPath: secondRepo,
        name: "Custom Local Repo",
        checkPresetId: "bun-test",
      });
      expect(reg.result.project.name).toBe("Custom Local Repo");
      expect(reg.result.project.isFixture).toBe(false);
      expect(engine.getSnapshot().projects.length).toBe(2);

      // Reject repo outside host allowlist
      await expect(
        engine.registerProject("cmd-reg-forbidden", {
          repoPath: outsideRepo,
        }),
      ).rejects.toMatchObject({ code: "REPO_OUTSIDE_ALLOWLIST", httpStatus: 403 });

      // Reject non-git directory inside allowlist
      const nonGit = join(allowedParent, "plain-folder");
      mkdirSync(nonGit, { recursive: true });
      writeFileSync(join(nonGit, "hello.txt"), "hi");
      await expect(
        engine.registerProject("cmd-reg-nongit", {
          repoPath: nonGit,
        }),
      ).rejects.toBeInstanceOf(EngineError);
    } finally {
      await engine.shutdown();
    }
  });

  test("stops an active scripted ACP turn with confirmed cancelled status", async () => {
    const dataDir = makeTempDir("neokod-stop-");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [
        new ScriptedAcpAdapter({
          peerStateDir: join(dataDir, "acp-sessions"),
        }),
      ],
    });
    await engine.init();

    try {
      const projectId = engine.getSnapshot().projects[0]!.id;
      const created = await engine.createThread("cmd-slow-1", {
        projectId,
        providerId: "scripted-acp",
        prompt: "Run a [slow] task so we can test confirmed stop",
      });
      const { thread, turn } = created.result;

      // Wait briefly for the turn to reach `running`
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (engine.store.getTurn(turn.id)?.status === "running") break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(engine.store.getTurn(turn.id)?.status).toBe("running");

      const stopped = await engine.stopTurn("cmd-stop-1", thread.id);
      expect(stopped.result.thread.status).toBe("cancelled");
      expect(stopped.result.thread.activeTurnId).toBeNull();
      expect(stopped.result.turn?.status).toBe("cancelled");

      // Thread can now accept a follow-up turn cleanly
      const follow = await engine.sendFollowUp("cmd-after-stop", {
        threadId: thread.id,
        prompt: "Continue after cancellation",
      });
      const completed = await engine.waitForTurn(follow.result.turn.id);
      expect(completed.status).toBe("completed");
    } finally {
      await engine.shutdown();
    }
  });

  test("shared issue admission enforces active claims, competing receipts, prelaunch revalidation and commit-pinned publication gate", async () => {
    const dataDir = makeTempDir("neokod-shared-primitives-");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [
        new ScriptedAcpAdapter({ peerStateDir: join(dataDir, "acp-sessions") }),
      ],
    });
    await engine.init();

    try {
      const projectId = engine.getSnapshot().projects[0]!.id;
      const issue = {
        trackerId: "jira-fixture",
        issueId: "10001",
        issueKey: "NEOK-101",
        title: "Add banner helper",
        description: "Add deterministic notes and commit",
        acceptanceCriteria: ["Tests pass"],
        status: "Ready",
        revision: "rev-1",
        mappedProjectId: projectId,
      };
      const profile = {
        projectId,
        targetBranch: "main",
        implementer: { providerId: "scripted-acp" as const, model: "scripted-deterministic-v1" },
        reviewer: { providerId: "scripted-acp" as const, model: "scripted-deterministic-v1" },
        checkPresetId: "bun-test" as const,
      };

      // Admit with deferred dispatch so claim stays active while we test competing receipt & prelaunch revalidation
      const admitted = await engine.admitIssueRun({
        commandId: "cmd-issue-1",
        issue,
        profile,
        policyId: "pol-1",
        policyRevision: "pol-rev-1",
        prompt: "Implement NEOK-101",
        deferDispatch: true,
      });
      expect(admitted.result.competing).toBe(false);
      expect(admitted.result.claim.status).toBe("active");

      // Competing valid request for same issue returns competing receipt pointing to same active thread
      const competing = await engine.admitIssueRun({
        commandId: "cmd-issue-competing",
        issue,
        profile,
        policyId: "pol-1",
        policyRevision: "pol-rev-1",
        prompt: "Implement NEOK-101",
        deferDispatch: true,
      });
      expect(competing.result.competing).toBe(true);
      expect(competing.result.thread.id).toBe(admitted.result.thread.id);

      // Lookup active run by (trackerId, issueId)
      const activeFound = engine.findIssueRun("jira-fixture", "10001", "rev-1");
      expect(activeFound?.active).toBe(true);
      expect(activeFound?.thread.id).toBe(admitted.result.thread.id);

      // Prelaunch revalidation with stale revision holds run & releases claim without launching worker
      const reval = engine.revalidateQueuedIssueRun(
        admitted.result.thread.id,
        admitted.result.turn!.id,
        { ...issue, revision: "rev-2" },
      );
      expect(reval.valid).toBe(false);
      expect(reval.reason).toContain("changed materially");
      expect(engine.store.getIssueClaim("jira-fixture", "10001")?.status).toBe("released");

      // Admit rev-2 cleanly, run to completion, commit cleanly, check, review, and test publication gate
      const admitted2 = await engine.admitIssueRun({
        commandId: "cmd-issue-2",
        issue: { ...issue, revision: "rev-2" },
        profile,
        policyId: "pol-1",
        policyRevision: "pol-rev-1",
        prompt: "Implement NEOK-101 rev-2",
      });
      const turn2 = await engine.waitForTurn(admitted2.result.turn!.id);
      expect(turn2.status).toBe("completed");
      // Claim remains active through check/review/publication until bridge calls settleIssueRun
      expect(engine.store.getIssueClaim("jira-fixture", "10001")?.status).toBe("active");

      // Manual follow-up cannot hijack a thread with an active managed issue claim
      await expect(
        engine.sendFollowUp("cmd-hijack-followup", {
          threadId: admitted2.result.thread.id,
          prompt: "Manual prompt should be blocked while managed claim is active",
        }),
      ).rejects.toMatchObject({ code: "ACTIVE_ISSUE_CLAIM", httpStatus: 409 });

      // Before commit/check/review, publication gate must be false
      const gateBefore = await engine.evaluatePublicationGate(admitted2.result.thread.id);
      expect(gateBefore.eligible).toBe(false);

      // Produce a clean candidate commit via GitPort.commitCandidate
      const committed = await engine.git.commitCandidate(
        admitted2.result.thread.worktreePath,
        "feat: candidate commit for NEOK-101",
        admitted2.result.thread.baseCommit,
      );
      const candidateCommit = committed.candidateCommit;
      expect(candidateCommit).not.toBe(admitted2.result.thread.baseCommit);
      expect(committed.diff.dirty).toBe(false);

      // Verify GitPort.createDetachedCheckout creates an immutable checkout at candidateCommit and cleans up
      const detached = await engine.git.createDetachedCheckout(
        engine.fixtureRepoPath,
        join(dataDir, "review-checkouts"),
        candidateCommit,
        "review-101",
      );
      expect(existsSync(join(detached.path, "THREAD_NOTES.md"))).toBe(true);
      await detached.cleanup();
      expect(existsSync(detached.path)).toBe(false);

      // Run check & record matching review
      const chk = await engine.runCheck("cmd-pub-chk-1", admitted2.result.thread.id);
      expect(chk.result.check.passed).toBe(true);
      await engine.recordReview("cmd-pub-rev-1", {
        threadId: admitted2.result.thread.id,
        turnId: turn2.id,
        candidateCommit,
        reviewerProviderId: "scripted-acp",
        reviewerModel: "scripted-deterministic-v1",
        verdict: "approve",
        summary: "Looks clean and tests pass.",
      });

      const gateEligible = await engine.evaluatePublicationGate(admitted2.result.thread.id);
      expect(gateEligible.eligible).toBe(true);
      expect(gateEligible.candidateCommit).toBe(candidateCommit);

      // Explicit settleIssueRun releases the active claim with durable receipt & journal event
      const settled = engine.settleIssueRun(
        "cmd-settle-1",
        admitted2.result.thread.id,
        "ready_for_review",
      );
      expect(settled.result.releasedClaim?.status).toBe("released");
      expect(engine.store.getIssueClaim("jira-fixture", "10001")?.status).toBe("released");

      // Same-issue completed lookup now finds the settled completed rev-2 thread
      const completedFound = engine.findIssueRun("jira-fixture", "10001", "rev-2");
      expect(completedFound?.active).toBe(false);
      expect(completedFound?.thread.id).toBe(admitted2.result.thread.id);

      // Mutate candidate commit after review -> old check & review must no longer satisfy gate
      const wt = admitted2.result.thread.worktreePath;
      writeFileSync(join(wt, "EXTRA.txt"), "post-review change\n");
      await engine.git.commitCandidate(
        wt,
        "chore: post-review mutation",
        admitted2.result.thread.baseCommit,
      );
      const gateInvalidated = await engine.evaluatePublicationGate(admitted2.result.thread.id);
      expect(gateInvalidated.eligible).toBe(false);
    } finally {
      await engine.shutdown();
    }
  });
});
