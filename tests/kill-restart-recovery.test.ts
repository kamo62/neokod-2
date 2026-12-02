import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tempDirs: string[] = [];
const childProcs: Array<ReturnType<typeof Bun.spawn>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (childProcs.length > 0) {
    const p = childProcs.pop()!;
    try {
      p.kill("SIGKILL");
    } catch {
      // ignore
    }
    await p.exited.catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function spawnHostProcess(env: Record<string, string>): Promise<{
  proc: ReturnType<typeof Bun.spawn>;
  url: string;
}> {
  const serverEntry = resolve(import.meta.dir, "../src/server/main.ts");
  const proc = Bun.spawn([process.execPath, "run", serverEntry], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      NEOKOD_PORT: "0",
      NEOKOD_DISABLE_CODEX: "1",
      ...env,
    },
  });
  childProcs.push(proc);

  const stdout = proc.stdout;
  if (!stdout || typeof stdout === "number") {
    throw new Error("Host stdout pipe unavailable");
  }
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const readyUrl = await new Promise<string>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`Timed out waiting for host.ready. Output so far: ${buf}`));
    }, 10_000);

    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            clearTimeout(timer);
            rejectReady(new Error("Host process exited before host.ready"));
            return;
          }
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as { event?: string; url?: string };
              if (parsed.event === "host.ready" && parsed.url) {
                clearTimeout(timer);
                resolveReady(parsed.url);
                return;
              }
            } catch {
              // ignore non-json log line
            }
          }
        }
      } catch (err) {
        clearTimeout(timer);
        rejectReady(err);
      }
    })();
  });

  return { proc, url: readyUrl };
}

function readPeerLog(logPath: string): Array<Record<string, unknown>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitForFile(path: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

describe("Real host SIGKILL and restart recovery", () => {
  test("kill after commit and before HTTP ack, restart, replay returns same receipt with exactly one peer launch", async () => {
    const dataDir = makeTempDir("neokod-kill-ack-");
    const holdFile = join(dataDir, "committed-before-ack.json");
    const peerLogPath = join(dataDir, "peer-launches.jsonl");

    // 1. Start host with dispatch held & kill-before-ack marker active
    const host1 = await spawnHostProcess({
      NEOKOD_DATA_DIR: dataDir,
      NEOKOD_HOLD_DISPATCH: "1",
      NEOKOD_TEST_HOLD_BEFORE_ACK_FILE: holdFile,
      NEOKOD_PEER_LOG_PATH: peerLogPath,
    });

    const snap1 = (await fetch(`${host1.url}/api/snapshot`).then((r) => r.json())) as {
      projects: Array<{ id: string }>;
    };
    const projectId = snap1.projects[0]!.id;

    // Fire POST /api/threads — it commits SQLite admission, writes holdFile, then stalls before HTTP ack
    const pendingReq = fetch(`${host1.url}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-durable-kill-1",
        projectId,
        providerId: "scripted-acp",
        prompt: "Verify durable replay across SIGKILL",
      }),
    }).catch(() => null);

    await waitForFile(holdFile);
    const committed = JSON.parse(readFileSync(holdFile, "utf8")) as {
      threadId: string;
      turnId: string;
    };

    // Real SIGKILL before acknowledgement
    host1.proc.kill("SIGKILL");
    await host1.proc.exited;
    await pendingReq;

    // Peer must not have launched before kill (dispatch was held)
    const preRestartPrompts = readPeerLog(peerLogPath).filter(
      (e) => e.event === "prompt_start",
    );
    expect(preRestartPrompts.length).toBe(0);

    // 2. Restart real host on same SQLite database (dispatch enabled)
    const host2 = await spawnHostProcess({
      NEOKOD_DATA_DIR: dataDir,
      NEOKOD_PEER_LOG_PATH: peerLogPath,
    });

    // Replay the exact same commandId + payload -> must return stored receipt & same thread/turn IDs
    const replayRes = await fetch(`${host2.url}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-durable-kill-1",
        projectId,
        providerId: "scripted-acp",
        prompt: "Verify durable replay across SIGKILL",
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      replayed: boolean;
      result: { thread: { id: string }; turn: { id: string } };
    };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.result.thread.id).toBe(committed.threadId);
    expect(replayBody.result.turn.id).toBe(committed.turnId);

    // Wait for the recovered queued turn to complete
    const deadline = Date.now() + 8000;
    let finalStatus = "";
    while (Date.now() < deadline) {
      const detail = (await fetch(`${host2.url}/api/threads/${committed.threadId}`).then(
        (r) => r.json(),
      )) as { thread: { status: string } };
      finalStatus = detail.thread.status;
      if (finalStatus === "completed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(finalStatus).toBe("completed");

    // Independent peer launch log proves exactly ONE prompt execution
    const postRestartPrompts = readPeerLog(peerLogPath).filter(
      (e) => e.event === "prompt_start",
    );
    expect(postRestartPrompts.length).toBe(1);

    // Replay with changed payload must return 409 conflict
    const conflictRes = await fetch(`${host2.url}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-durable-kill-1",
        projectId,
        providerId: "scripted-acp",
        prompt: "Mutated payload should conflict",
      }),
    });
    expect(conflictRes.status).toBe(409);

    host2.proc.kill("SIGTERM");
    await host2.proc.exited;
  });

  test("kill after observed peer launch with withheld ack fails closed to Outcome unknown and retains lock", async () => {
    const dataDir = makeTempDir("neokod-kill-unknown-");
    const peerLogPath = join(dataDir, "peer-launches.jsonl");

    // 1. Start host with peer configured to withhold ACP session_new ack after logging launch
    const host1 = await spawnHostProcess({
      NEOKOD_DATA_DIR: dataDir,
      NEOKOD_PEER_LOG_PATH: peerLogPath,
      NEOKOD_PEER_WITHHOLD_ACK: "1",
    });

    const snap1 = (await fetch(`${host1.url}/api/snapshot`).then((r) => r.json())) as {
      projects: Array<{ id: string }>;
    };
    const projectId = snap1.projects[0]!.id;

    const createRes = await fetch(`${host1.url}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-uncertain-launch-1",
        projectId,
        providerId: "scripted-acp",
        prompt: "Launch peer with withheld acknowledgement",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      result: { thread: { id: string }; turn: { id: string } };
    };

    // Wait until the independent peer log confirms the subprocess launched & withheld ack
    const deadline = Date.now() + 8000;
    let observedWithheld = false;
    while (Date.now() < deadline) {
      const entries = readPeerLog(peerLogPath);
      if (entries.some((e) => e.event === "launch_observed_ack_withheld")) {
        observedWithheld = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(observedWithheld).toBe(true);

    const launchesBeforeKill = readPeerLog(peerLogPath).filter(
      (e) => e.event === "session_new",
    ).length;
    expect(launchesBeforeKill).toBe(1);

    // Real SIGKILL while launch outcome is uncertain
    host1.proc.kill("SIGKILL");
    await host1.proc.exited;

    // 2. Restart real host cleanly (withhold off) -> MUST fail closed to outcome_unknown, launch NO replacement
    const host2 = await spawnHostProcess({
      NEOKOD_DATA_DIR: dataDir,
      NEOKOD_PEER_LOG_PATH: peerLogPath,
    });

    const detail = (await fetch(
      `${host2.url}/api/threads/${created.result.thread.id}`,
    ).then((r) => r.json())) as {
      thread: { status: string; activeTurnId: string | null };
      turns: Array<{ status: string }>;
    };
    expect(detail.thread.status).toBe("outcome_unknown");
    expect(detail.thread.activeTurnId).toBe(created.result.turn.id);
    expect(detail.turns[0]!.status).toBe("outcome_unknown");

    // Confirm no replacement peer session was launched automatically on restart
    const launchesAfterRestart = readPeerLog(peerLogPath).filter(
      (e) => e.event === "session_new",
    ).length;
    expect(launchesAfterRestart).toBe(1);

    // Follow-up while locked in outcome_unknown must be denied with 409
    const blockedFollow = await fetch(
      `${host2.url}/api/threads/${created.result.thread.id}/turns`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandId: "cmd-blocked-followup",
          prompt: "Should not run while Outcome unknown lock is held",
        }),
      },
    );
    expect(blockedFollow.status).toBe(409);

    // Operator explicitly acknowledges Outcome unknown -> lock released, follow-up can proceed
    const resolveRes = await fetch(
      `${host2.url}/api/threads/${created.result.thread.id}/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: "cmd-resolve-1" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    const followAfterResolve = await fetch(
      `${host2.url}/api/threads/${created.result.thread.id}/turns`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandId: "cmd-followup-after-resolve",
          prompt: "Proceed safely after operator acknowledgement",
        }),
      },
    );
    expect(followAfterResolve.status).toBe(201);

    host2.proc.kill("SIGTERM");
    await host2.proc.exited;
  });
});
