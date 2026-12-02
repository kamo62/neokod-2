import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type InitializeResponse,
} from "@agentclientprotocol/sdk";
import type {
  ProviderAdapter,
  ProviderTurnRequest,
  ProviderTurnResult,
  RunningProviderTurn,
} from "../engine/ports.ts";
import type {
  PlanStep,
  ProviderCapability,
  ProviderStatus,
} from "../shared/types.ts";

export interface ScriptedAcpAdapterOptions {
  peerScriptPath?: string;
  peerLogPath?: string;
  peerStateDir?: string;
  peerDelayMs?: number;
  withholdAck?: boolean;
}

function resolveDefaultPeerScriptPath(): string {
  const candidates = [
    resolve(import.meta.dir, "../peers/scripted-acp-peer.ts"),
    resolve(import.meta.dir, "../peers/scripted-acp-peer.js"),
    resolve(process.cwd(), "dist/peers/scripted-acp-peer.js"),
    resolve(process.cwd(), "src/peers/scripted-acp-peer.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function makeStdinWritable(proc: ReturnType<typeof Bun.spawn>): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      const stdin = proc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.write(chunk);
      }
    },
    close() {
      const stdin = proc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.end();
      }
    },
  });
}

function mapAcpCapabilities(init: InitializeResponse): ProviderCapability[] {
  const caps = init.agentCapabilities ?? {};
  const promptCaps = caps.promptCapabilities ?? {};
  const mcpCaps = caps.mcpCapabilities ?? {};
  return [
    {
      key: "streaming",
      label: "Streamed ACP session updates",
      available: true,
      detail: `ACP v${init.protocolVersion} over stdio`,
    },
    {
      key: "session_continuation",
      label: "Follow-up session continuation",
      available: Boolean(caps.loadSession),
      detail: caps.loadSession
        ? "Supports ACP session/load on persisted providerSessionId"
        : "Agent does not advertise loadSession",
    },
    {
      key: "turn_interrupt",
      label: "Confirmed turn stop",
      available: true,
      detail: "Supports ACP session/cancel with confirmed stopReason=cancelled",
    },
    {
      key: "embedded_context",
      label: "Embedded context blocks",
      available: Boolean(promptCaps.embeddedContext),
    },
    {
      key: "image_input",
      label: "Image prompt input",
      available: Boolean(promptCaps.image),
      detail: promptCaps.image ? "Supported" : "Not advertised by scripted fixture peer",
    },
    {
      key: "audio_input",
      label: "Audio prompt input",
      available: Boolean(promptCaps.audio),
      detail: promptCaps.audio ? "Supported" : "Not advertised by scripted fixture peer",
    },
    {
      key: "mcp_http",
      label: "Remote MCP over HTTP/SSE",
      available: Boolean(mcpCaps.http || mcpCaps.sse),
      detail: "Not advertised by scripted fixture peer",
    },
  ];
}

export class ScriptedAcpAdapter implements ProviderAdapter {
  public readonly id = "scripted-acp" as const;
  public readonly label = "Scripted ACP (Offline Fixture)";
  public readonly kind = "scripted_fixture" as const;
  private readonly peerScriptPath: string;
  private readonly options: ScriptedAcpAdapterOptions;

  constructor(options: ScriptedAcpAdapterOptions = {}) {
    this.options = options;
    this.peerScriptPath =
      options.peerScriptPath ?? resolveDefaultPeerScriptPath();
  }

  private buildPeerEnv(): Record<string, string | undefined> {
    return {
      ...process.env,
      NEOKOD_PEER_LOG_PATH:
        this.options.peerLogPath ?? process.env.NEOKOD_PEER_LOG_PATH ?? "",
      NEOKOD_PEER_STATE_DIR:
        this.options.peerStateDir ?? process.env.NEOKOD_PEER_STATE_DIR ?? "",
      NEOKOD_PEER_DELAY_MS:
        this.options.peerDelayMs !== undefined
          ? String(this.options.peerDelayMs)
          : process.env.NEOKOD_PEER_DELAY_MS ?? "0",
      NEOKOD_PEER_WITHHOLD_ACK:
        this.options.withholdAck !== undefined
          ? this.options.withholdAck
            ? "1"
            : "0"
          : process.env.NEOKOD_PEER_WITHHOLD_ACK ?? "0",
    };
  }

  private spawnPeer(cwd?: string): ReturnType<typeof Bun.spawn> {
    return Bun.spawn([process.execPath, "run", this.peerScriptPath], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.buildPeerEnv(),
    });
  }

  async probe(): Promise<ProviderStatus> {
    const checkedAt = new Date().toISOString();
    const proc = this.spawnPeer();
    try {
      const stdout = proc.stdout;
      if (!stdout || typeof stdout === "number") {
        throw new Error("ACP peer stdout pipe unavailable.");
      }
      const stream = ndJsonStream(makeStdinWritable(proc), stdout);
      const acpClient = client({ name: "neokod-v2-probe" });
      const init = await acpClient.connectWith(stream, async (ctx) => {
        return ctx.request(AGENT_METHODS.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "neokod-v2", version: "0.1.0" },
        });
      });

      return {
        id: this.id,
        label: this.label,
        kind: this.kind,
        available: true,
        authenticated: "not_required",
        accountSummary: "Offline deterministic fixture (no LLM call)",
        binaryPath: this.peerScriptPath,
        version: init.agentInfo?.version ?? "0.1.0",
        protocolVersion: `ACP v${init.protocolVersion}`,
        models: [
          {
            id: "scripted-deterministic-v1",
            label: "scripted-deterministic-v1 (Offline Fixture)",
            description: "Deterministic local ACP peer for offline tests and demos",
          },
        ],
        defaultModel: "scripted-deterministic-v1",
        capabilities: mapAcpCapabilities(init),
        checkedAt,
      };
    } catch (err) {
      return {
        id: this.id,
        label: this.label,
        kind: this.kind,
        available: false,
        authenticated: "not_required",
        binaryPath: this.peerScriptPath,
        models: [],
        defaultModel: "scripted-deterministic-v1",
        capabilities: [],
        error: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    } finally {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await proc.exited.catch(() => {});
    }
  }

  startTurn(request: ProviderTurnRequest): RunningProviderTurn {
    const proc = this.spawnPeer(request.worktreePath);
    let activeSessionId: string | null = request.resumeSessionId;
    let resumedSession = false;
    let assistantText = "";
    let interruptRequested = false;
    let settled = false;
    let sendCancelFn: (() => Promise<void>) | null = null;

    let resolveTurn!: (result: ProviderTurnResult) => void;
    const resultPromise = new Promise<ProviderTurnResult>((resolve) => {
      resolveTurn = resolve;
    });

    const cleanupProc = async (): Promise<void> => {
      try {
        const stdin = proc.stdin;
        if (stdin && typeof stdin !== "number") {
          stdin.end();
        }
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([
        proc.exited,
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const finish = (outcome: ProviderTurnResult): void => {
      if (settled) return;
      settled = true;
      void cleanupProc().finally(() => {
        resolveTurn(outcome);
      });
    };

    void (async () => {
      try {
        const stdout = proc.stdout;
        if (!stdout || typeof stdout === "number") {
          throw new Error("ACP peer stdout pipe unavailable.");
        }
        const stream = ndJsonStream(makeStdinWritable(proc), stdout);

        const acpClient = client({ name: "neokod-v2-client" }).onNotification(
          CLIENT_METHODS.session_update,
          ({ params }) => {
            if (settled) return;
            const update = params.update;
            if (update.sessionUpdate === "agent_message_chunk") {
              if (update.content.type === "text" && update.content.text) {
                assistantText += update.content.text;
                request.callbacks.onAssistantDelta(update.content.text);
              }
            } else if (update.sessionUpdate === "plan") {
              const steps: PlanStep[] = update.entries.map((entry) => ({
                step: entry.content,
                status: entry.status,
              }));
              request.callbacks.onPlanUpdate(steps);
            } else if (update.sessionUpdate === "tool_call") {
              request.callbacks.onToolCall({
                id: update.toolCallId,
                title: update.title,
                kind: update.kind ?? "tool",
                status: update.status ?? "in_progress",
              });
            } else if (update.sessionUpdate === "tool_call_update") {
              request.callbacks.onToolCall({
                id: update.toolCallId,
                title: update.title ?? update.toolCallId,
                kind: update.kind ?? "tool",
                status: update.status ?? "completed",
              });
            }
          },
        );

        await acpClient.connectWith(stream, async (ctx) => {
          const init = await ctx.request(AGENT_METHODS.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "neokod-v2", version: "0.1.0" },
          });

          const supportsLoad = Boolean(init.agentCapabilities?.loadSession);
          if (request.resumeSessionId && supportsLoad) {
            await ctx.request(AGENT_METHODS.session_load, {
              sessionId: request.resumeSessionId,
              cwd: request.worktreePath,
              mcpServers: [],
            });
            activeSessionId = request.resumeSessionId;
            resumedSession = true;
          } else {
            const created = await ctx.request(AGENT_METHODS.session_new, {
              cwd: request.worktreePath,
              mcpServers: [],
            });
            activeSessionId = created.sessionId;
            resumedSession = false;
          }

          request.callbacks.onSessionReady(activeSessionId, resumedSession);
          const providerTurnId = `acp-turn-${Date.now()}`;

          sendCancelFn = async () => {
            if (activeSessionId) {
              await ctx.notify(AGENT_METHODS.session_cancel, {
                sessionId: activeSessionId,
              });
            }
          };

          if (interruptRequested) {
            await sendCancelFn();
          }

          const prompt = ctx.request(AGENT_METHODS.session_prompt, {
            sessionId: activeSessionId,
            prompt: [{ type: "text", text: request.prompt }],
          });
          request.callbacks.onTurnStarted(providerTurnId);
          const promptRes = await prompt;

          if (promptRes.stopReason === "cancelled" || interruptRequested) {
            finish({
              status: "cancelled",
              providerSessionId: activeSessionId,
              providerTurnId,
              resumedSession,
              assistantText,
              reason: "Turn cancelled and confirmed by ACP peer.",
            });
          } else {
            finish({
              status: "completed",
              providerSessionId: activeSessionId,
              providerTurnId,
              resumedSession,
              assistantText,
            });
          }
        });
      } catch (err) {
        if (interruptRequested) {
          finish({
            status: "cancelled",
            providerSessionId: activeSessionId,
            providerTurnId: null,
            resumedSession,
            assistantText,
            reason: "Turn cancelled and ACP subprocess terminated.",
          });
        } else {
          finish({
            status: "failed",
            providerSessionId: activeSessionId,
            providerTurnId: null,
            resumedSession,
            assistantText,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();

    return {
      result: resultPromise,
      interrupt: async () => {
        interruptRequested = true;
        if (sendCancelFn) {
          await sendCancelFn().catch(() => {});
        }
        await Promise.race([
          resultPromise,
          new Promise<void>((r) => setTimeout(r, 4_000)),
        ]);
        if (!settled) {
          finish({
            status: "cancelled",
            providerSessionId: activeSessionId,
            providerTurnId: null,
            resumedSession,
            assistantText,
            reason: "ACP peer terminated after cancel timeout.",
          });
        }
      },
    };
  }
}
