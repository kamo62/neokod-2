import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedAcpAdapter } from "../src/adapters/acp-adapter.ts";
import { LocalGitManager } from "../src/adapters/git-manager.ts";
import { NeokodEngine } from "../src/engine/engine.ts";
import { SqlitePublicationStore } from "../src/publication/publisher.ts";
import { createHttpServer } from "../src/server/http.ts";
import { createScmRoutes } from "../src/server/scm-http.ts";
import type { JournalEvent, WsServerMessage } from "../src/shared/types.ts";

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

test("the project SCM route detects GitHub and Azure origins and returns safe PR summaries", async () => {
  const dataDir = makeTempDir("neokod-scm-");
  const engine = new NeokodEngine({ dataDir, git: new LocalGitManager(), providers: [] });
  await engine.init();
  const [project] = engine.getSnapshot().projects;
  const reviewedHead = "a".repeat(40);
  const changedHead = "b".repeat(40);
  const createdAt = new Date().toISOString();
  engine.store.insertThread({
    id: "linked-thread", projectId: project!.id, title: "Managed change", sourceKind: "issue", issueRef: null,
    providerId: "scripted-acp", providerKind: "scripted_fixture", model: "scripted-deterministic-v1",
    providerSessionId: null, sessionContinuable: false, baseCommit: reviewedHead, worktreePath: project!.repoPath,
    worktreeBranch: "change/github", status: "completed", activeTurnId: null, statusReason: null, createdAt, updatedAt: createdAt,
  });
  const publications = new SqlitePublicationStore(engine.store.db);
  publications.prepare({
    runId: "linked-thread", attemptId: "linked-attempt", owner: "demo", repo: "repo", baseBranch: "main",
    candidateCommit: reviewedHead, title: "Managed change", body: "", headBranch: "change/github", marker: "fixture",
  });
  publications.complete("linked-attempt", { number: 7, url: "https://github.com/demo/repo/pull/7", headCommit: reviewedHead, draft: true, state: "open" });
  const seen: Array<[string, string | null]> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push([url, new Headers(init.headers).get("authorization")]);
    return new URL(url).hostname === "api.github.com"
      ? Response.json([{ number: 7, title: "GitHub change", draft: true, html_url: "https://example.test/ignore", head: { ref: "change/github", sha: changedHead }, base: { ref: "main" } }])
      : Response.json({ value: [{ pullRequestId: 8, title: "Azure change", isDraft: false, sourceRefName: "refs/heads/change/azure", targetRefName: "refs/heads/main" }] });
  }) as typeof fetch;
  const host = createHttpServer({ engine, port: 0, extraRoutes: createScmRoutes(engine, { NEOKOD_AZURE_DEVOPS_PAT: "fixture" }, fetcher) });
  const route = `${host.url}/api/projects/${project!.id}/scm`;
  const setOrigin = (origin: string) => {
    const result = Bun.spawnSync(["git", "config", "--local", "remote.origin.url", origin], { cwd: project!.repoPath });
    expect(result.exitCode).toBe(0);
  };
  try {
    expect(await (await fetch(route)).json()).toMatchObject({ repository: null, pullRequests: [] });
    setOrigin("https://fixture-credential@github.com/demo/repo.git");
    const github = await fetch(route);
    expect(github.status).toBe(200);
    const githubBody = await github.text();
    expect(githubBody).not.toContain("fixture-credential");
    expect(JSON.parse(githubBody)).toMatchObject({
      repositoryUrl: "https://github.com/demo/repo",
      pullRequests: [{ number: 7, draft: true, sourceBranch: "change/github", targetBranch: "main", url: "https://github.com/demo/repo/pull/7", threadId: "linked-thread", headCommit: changedHead, reviewedHeadMatches: false }],
    });
    setOrigin("git@ssh.dev.azure.com:v3/demo/Dev%20Project/repo");
    const azure = await fetch(route);
    expect(azure.status).toBe(200);
    expect(await azure.json()).toMatchObject({
      repositoryUrl: "https://dev.azure.com/demo/Dev%20Project/_git/repo",
      pullRequests: [{ number: 8, draft: false, sourceBranch: "change/azure", targetBranch: "main", url: "https://dev.azure.com/demo/Dev%20Project/_git/repo/pullrequest/8" }],
    });
    setOrigin("https://github.com.example.test/demo/repo");
    expect(await (await fetch(route)).json()).toMatchObject({ repository: null, pullRequests: [] });
    expect(seen).toEqual([
      ["https://api.github.com/repos/demo/repo/pulls?state=open&per_page=30", null],
      ["https://dev.azure.com/demo/Dev%20Project/_apis/git/repositories/repo/pullrequests?searchCriteria.status=active&%24top=30&api-version=7.1",
        `Basic ${Buffer.from(":fixture").toString("base64")}`],
    ]);
  } finally {
    await host.stop();
    await engine.shutdown();
  }
});

function openWsClient(wsUrl: string): {
  ws: WebSocket;
  events: JournalEvent[];
  connectedPromise: Promise<{ latestSeq: number; replayedCount: number }>;
  close: () => Promise<void>;
} {
  const ws = new WebSocket(wsUrl);
  const events: JournalEvent[] = [];
  let resolveConnected!: (info: { latestSeq: number; replayedCount: number }) => void;
  const connectedPromise = new Promise<{ latestSeq: number; replayedCount: number }>(
    (resolve) => {
      resolveConnected = resolve;
    },
  );

  ws.addEventListener("message", (msg) => {
    const parsed = JSON.parse(String(msg.data)) as WsServerMessage;
    if (parsed.type === "event") {
      events.push(parsed.event);
    } else if (parsed.type === "connected") {
      resolveConnected({
        latestSeq: parsed.latestSeq,
        replayedCount: parsed.replayedCount,
      });
    }
  });

  return {
    ws,
    events,
    connectedPromise,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      }),
  };
}

describe("Same-origin loopback HTTP/WS host and cursor catch-up", () => {
  test("two WS clients stay synchronized across disconnect and cursor reconnect without duplicates", async () => {
    const dataDir = makeTempDir("neokod-ws-");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [
        new ScriptedAcpAdapter({
          peerStateDir: join(dataDir, "acp-sessions"),
          peerDelayMs: 250,
        }),
      ],
    });
    await engine.init();
    const host = createHttpServer({ engine, port: 0 });

    try {
      const wsBase = host.url.replace("http://", "ws://");
      const snap = engine.getSnapshot();
      const startSeq = snap.latestSeq;

      const clientA = openWsClient(`${wsBase}/ws?after=${startSeq}`);
      const clientB = openWsClient(`${wsBase}/ws?after=${startSeq}`);
      await Promise.all([clientA.connectedPromise, clientB.connectedPromise]);

      // Create a thread and let some events stream
      const createRes = await fetch(`${host.url}/api/threads`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: host.url,
        },
        body: JSON.stringify({
          commandId: "cmd-ws-1",
          projectId: snap.projects[0]!.id,
          providerId: "scripted-acp",
          prompt: "Verify two-client WebSocket cursor catch-up",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        result: { thread: { id: string }; turn: { id: string } };
      };

      // Wait for Client B to receive at least 2 events, then disconnect Client B mid-run
      const waitMid = Date.now() + 5000;
      while (Date.now() < waitMid && clientB.events.length < 2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const bCursorBeforeDrop = clientB.events[clientB.events.length - 1]!.seq;
      await clientB.close();

      // Let the turn finish while Client B is disconnected
      await engine.waitForTurn(created.result.turn.id);

      // Reconnect Client B from its persisted cursor
      const clientBReconnected = openWsClient(
        `${wsBase}/ws?after=${bCursorBeforeDrop}`,
      );
      const info = await clientBReconnected.connectedPromise;
      expect(info.replayedCount).toBeGreaterThan(0);

      // Wait briefly for Client A to finish receiving final frame
      await new Promise((r) => setTimeout(r, 50));

      const combinedB = [...clientB.events, ...clientBReconnected.events];
      const seqsA = clientA.events.map((e) => e.seq);
      const seqsB = combinedB.map((e) => e.seq);

      expect(seqsB).toEqual(seqsA);
      // Strictly monotonically increasing, zero duplicates
      for (let i = 1; i < seqsB.length; i++) {
        expect(seqsB[i]!).toBeGreaterThan(seqsB[i - 1]!);
      }
      expect(combinedB.some((e) => e.type === "turn.completed")).toBe(true);

      await Promise.all([clientA.close(), clientBReconnected.close()]);
    } finally {
      await host.stop();
      await engine.shutdown();
    }
  });

  test("denies cross-origin HTTP mutations, non-JSON mutations and cross-origin WS upgrades", async () => {
    const dataDir = makeTempDir("neokod-sec-");
    const engine = new NeokodEngine({
      dataDir,
      git: new LocalGitManager(),
      providers: [
        new ScriptedAcpAdapter({ peerStateDir: join(dataDir, "acp-sessions") }),
      ],
    });
    await engine.init();
    const host = createHttpServer({ engine, port: 0 });

    try {
      const projectId = engine.getSnapshot().projects[0]!.id;

      // Cross-origin POST -> 403
      const badOrigin = await fetch(`${host.url}/api/threads`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://attacker.example",
        },
        body: JSON.stringify({
          commandId: "cmd-csrf-1",
          projectId,
          providerId: "scripted-acp",
          prompt: "Should be denied",
        }),
      });
      expect(badOrigin.status).toBe(403);

      // Cross-site Sec-Fetch-Site -> 403
      const badFetchSite = await fetch(`${host.url}/api/threads`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({
          commandId: "cmd-csrf-2",
          projectId,
          providerId: "scripted-acp",
          prompt: "Should be denied",
        }),
      });
      expect(badFetchSite.status).toBe(403);

      // Non-JSON Content-Type -> 415
      const badContentType = await fetch(`${host.url}/api/threads`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Origin: host.url,
        },
        body: "plain text csrf",
      });
      expect(badContentType.status).toBe(415);

      // Cross-origin WS upgrade attempt -> 403
      const badWs = await fetch(`${host.url}/ws?after=0`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          Origin: "https://attacker.example",
        },
      });
      expect(badWs.status).toBe(403);
    } finally {
      await host.stop();
      await engine.shutdown();
    }
  });
});
