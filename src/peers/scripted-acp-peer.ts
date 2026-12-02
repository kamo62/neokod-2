import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  agent,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

interface SessionState {
  sessionId: string;
  cwd: string;
  history: Array<{ prompt: string; summary: string }>;
}

const peerLogPath = process.env.NEOKOD_PEER_LOG_PATH || "";
const peerStateDir = process.env.NEOKOD_PEER_STATE_DIR || "";
const defaultDelayMs = Number.parseInt(process.env.NEOKOD_PEER_DELAY_MS || "0", 10) || 0;
const withholdAck = process.env.NEOKOD_PEER_WITHHOLD_ACK === "1";

function logEvent(event: string, data: Record<string, unknown> = {}): void {
  if (!peerLogPath) return;
  try {
    mkdirSync(dirname(peerLogPath), { recursive: true });
    appendFileSync(
      peerLogPath,
      `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data })}\n`,
    );
  } catch {
    // ignore logging failure
  }
}

function sessionFilePath(sessionId: string): string | null {
  if (!peerStateDir) return null;
  mkdirSync(peerStateDir, { recursive: true });
  return join(peerStateDir, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, "")}.json`);
}

const sessions = new Map<string, SessionState>();
const cancelledSessions = new Set<string>();

function loadPersistedSession(sessionId: string, cwd: string): SessionState {
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.cwd = cwd;
    return existing;
  }
  const path = sessionFilePath(sessionId);
  if (path && existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as SessionState;
      parsed.cwd = cwd;
      sessions.set(sessionId, parsed);
      return parsed;
    } catch {
      // recreate below
    }
  }
  const fresh: SessionState = { sessionId, cwd, history: [] };
  sessions.set(sessionId, fresh);
  return fresh;
}

function saveSession(state: SessionState): void {
  sessions.set(state.sessionId, state);
  const path = sessionFilePath(state.sessionId);
  if (path) {
    writeFileSync(path, JSON.stringify(state, null, 2));
  }
}

async function cancellableSleep(sessionId: string, ms: number): Promise<boolean> {
  if (ms <= 0) return !cancelledSessions.has(sessionId);
  const step = 40;
  let elapsed = 0;
  while (elapsed < ms) {
    if (cancelledSessions.has(sessionId)) return false;
    await new Promise((r) => setTimeout(r, Math.min(step, ms - elapsed)));
    elapsed += step;
  }
  return !cancelledSessions.has(sessionId);
}

logEvent("spawn");

const app = agent({ name: "neokod-scripted-acp-peer" })
  .onRequest(AGENT_METHODS.initialize, () => {
    logEvent("initialize");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: "neokod-scripted-acp-fixture",
        version: "0.1.0",
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          audio: false,
          embeddedContext: true,
          image: false,
        },
        mcpCapabilities: {
          http: false,
          sse: false,
        },
      },
    };
  })
  .onRequest(AGENT_METHODS.session_new, async ({ params }) => {
    const sessionId = `acp-sess-${crypto.randomUUID().slice(0, 10)}`;
    logEvent("session_new", { sessionId, cwd: params.cwd, withholdAck });

    if (withholdAck) {
      logEvent("launch_observed_ack_withheld", { sessionId, cwd: params.cwd });
      // Hold indefinitely without acknowledging so kill/restart recovery tests can SIGKILL the host
      await new Promise(() => {});
    }

    const state: SessionState = {
      sessionId,
      cwd: params.cwd,
      history: [],
    };
    saveSession(state);
    return { sessionId };
  })
  .onRequest(AGENT_METHODS.session_load, async ({ params }) => {
    logEvent("session_load", { sessionId: params.sessionId, cwd: params.cwd });
    if (withholdAck) {
      logEvent("launch_observed_ack_withheld", {
        sessionId: params.sessionId,
        cwd: params.cwd,
      });
      await new Promise(() => {});
    }
    loadPersistedSession(params.sessionId, params.cwd);
    return {};
  })
  .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
    logEvent("session_cancel", { sessionId: params.sessionId });
    cancelledSessions.add(params.sessionId);
  })
  .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
    const sessionId = params.sessionId;
    cancelledSessions.delete(sessionId);

    const state = sessions.get(sessionId);
    if (!state) {
      throw new Error(`Unknown ACP session "${sessionId}".`);
    }

    const promptText = params.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n")
      .trim();

    const turnIndex = state.history.length + 1;
    logEvent("prompt_start", { sessionId, turnIndex, promptLength: promptText.length });

    const reviewCommit = /^NEOKOD_REVIEW ([\da-f]{40})(?:\n|$)/.exec(promptText)?.[1];
    if (reviewCommit) {
      const summary = "Scripted fixture review acknowledged the exact candidate.";
      await client.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ commit: reviewCommit, verdict: "approve", summary, findings: [] }) },
        },
      });
      state.history.push({ prompt: promptText, summary });
      saveSession(state);
      logEvent("prompt_complete", { sessionId, turnIndex });
      return { stopReason: "end_turn" };
    }

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [
          {
            content: `Inspect worktree and review prompt (turn #${turnIndex})`,
            priority: "high",
            status: "completed",
          },
          {
            content: "Apply deterministic fixture edit in isolated worktree",
            priority: "high",
            status: "in_progress",
          },
          {
            content: "Report changed files and session summary",
            priority: "medium",
            status: "pending",
          },
        ],
      },
    });

    const effectiveDelay =
      promptText.includes("[slow]") ? Math.max(defaultDelayMs, 10_000) : defaultDelayMs;

    if (effectiveDelay > 0) {
      await client.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Working on turn #${turnIndex} in isolated worktree...\n`,
          },
        },
      });
      const ok = await cancellableSleep(sessionId, effectiveDelay);
      if (!ok) {
        logEvent("prompt_cancelled", { sessionId, turnIndex });
        return { stopReason: "cancelled" };
      }
    }

    const toolCallId = `tc-${turnIndex}-${Date.now()}`;
    const targetFile = promptText.includes("[fail-check]")
      ? "src/greeter.ts"
      : "THREAD_NOTES.md";

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Update ${targetFile}`,
        kind: "edit",
        status: "in_progress",
      },
    });

    if (cancelledSessions.has(sessionId)) {
      logEvent("prompt_cancelled", { sessionId, turnIndex });
      return { stopReason: "cancelled" };
    }

    let changeDescription = "";
    if (promptText.includes("[fail-check]") && existsSync(join(state.cwd, "src", "greeter.ts"))) {
      writeFileSync(
        join(state.cwd, "src", "greeter.ts"),
        [
          "export function greet(name: string): string {",
          '  return `BROKEN(${name})`;',
          "}",
          "",
          "export function formatBanner(title: string): string {",
          "  return `[Broken] ${title}`;",
          "}",
          "",
        ].join("\n"),
      );
      changeDescription = "Introduced intentional failing change in src/greeter.ts ([fail-check]).";
    } else {
      const notesPath = join(state.cwd, "THREAD_NOTES.md");
      const prev = existsSync(notesPath) ? readFileSync(notesPath, "utf8") : "# Thread Work Log\n\n";
      const entry = [
        `## Turn ${turnIndex}`,
        `- Session: ${sessionId}`,
        `- Prompt: ${promptText}`,
        state.history.length > 0
          ? `- Prior turns in session: ${state.history.length}`
          : "- Initial turn in session",
        "",
      ].join("\n");
      writeFileSync(notesPath, `${prev}${entry}`);
      changeDescription = `Recorded turn #${turnIndex} in THREAD_NOTES.md.`;
    }

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
      },
    });

    await client.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [
          {
            content: `Inspect worktree and review prompt (turn #${turnIndex})`,
            priority: "high",
            status: "completed",
          },
          {
            content: "Apply deterministic fixture edit in isolated worktree",
            priority: "high",
            status: "completed",
          },
          {
            content: "Report changed files and session summary",
            priority: "medium",
            status: "completed",
          },
        ],
      },
    });

    const priorLine =
      state.history.length > 0
        ? `Continued existing ACP session ${sessionId} (building on ${state.history.length} earlier turn${state.history.length === 1 ? "" : "s"}).`
        : `Started new ACP session ${sessionId}.`;

    const reply = [
      `[Scripted ACP Fixture · Turn ${turnIndex}] ${priorLine}`,
      changeDescription,
      `Prompt received: "${promptText}"`,
    ].join("\n");

    const midpoint = Math.max(1, Math.floor(reply.length / 2));
    for (const chunk of [reply.slice(0, midpoint), reply.slice(midpoint)]) {
      if (cancelledSessions.has(sessionId)) {
        logEvent("prompt_cancelled", { sessionId, turnIndex });
        return { stopReason: "cancelled" };
      }
      await client.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      });
    }

    state.history.push({ prompt: promptText, summary: changeDescription });
    saveSession(state);
    logEvent("prompt_complete", { sessionId, turnIndex });

    return { stopReason: "end_turn" };
  });

const stdoutWritable = new WritableStream<Uint8Array>({
  write(chunk) {
    process.stdout.write(chunk);
  },
});

const stream = ndJsonStream(stdoutWritable, Bun.stdin.stream());
const connection = app.connect(stream);
await connection.closed;
