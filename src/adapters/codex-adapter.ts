import type {
  ProviderAdapter,
  ProviderTurnRequest,
  ProviderTurnResult,
  RunningProviderTurn,
} from "../engine/ports.ts";
import type {
  AuthState,
  PlanStep,
  ProviderCapability,
  ProviderModel,
  ProviderStatus,
} from "../shared/types.ts";

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

class StdioJsonRpcClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private closed = false;
  private notificationHandler?: (method: string, params: Record<string, unknown>) => void;
  private serverRequestHandler?: (
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ) => void;
  private stderrChunks: string[] = [];

  constructor(command: string[], cwd?: string) {
    this.proc = Bun.spawn(command, {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    void this.readLoop();
    void this.readStderr();
  }

  onNotification(
    handler: (method: string, params: Record<string, unknown>) => void,
  ): void {
    this.notificationHandler = handler;
  }

  onServerRequest(
    handler: (
      id: number | string,
      method: string,
      params: Record<string, unknown>,
    ) => void,
  ): void {
    this.serverRequestHandler = handler;
  }

  getStderr(): string {
    return this.stderrChunks.join("");
  }

  get exited(): Promise<number> {
    return this.proc.exited;
  }

  private writeLine(obj: unknown): void {
    if (this.closed) return;
    const stdin = this.proc.stdin;
    if (stdin && typeof stdin !== "number") {
      stdin.write(`${JSON.stringify(obj)}\n`);
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.writeLine(
      params === undefined
        ? { jsonrpc: "2.0", method }
        : { jsonrpc: "2.0", method, params },
    );
  }

  respond(id: number | string, result: unknown): void {
    this.writeLine({ jsonrpc: "2.0", id, result });
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`RPC connection closed before ${method}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex App Server request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.writeLine({
        jsonrpc: "2.0",
        id,
        method,
        params: params ?? {},
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      const stdin = this.proc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.end();
      }
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await Promise.race([
      this.proc.exited,
      new Promise<void>((r) => setTimeout(r, 1500)),
    ]);
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    for (const [, p] of this.pending) {
      p.reject(new Error("Codex App Server connection closed."));
    }
    this.pending.clear();
  }

  private async readStderr(): Promise<void> {
    const stderr = this.proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // ignore
    }
  }

  private async readLoop(): Promise<void> {
    const stdout = this.proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line) continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(line) as JsonRpcResponse;
          } catch {
            continue;
          }

          if (msg.id !== undefined && msg.method !== undefined) {
            this.serverRequestHandler?.(msg.id, msg.method, msg.params ?? {});
          } else if (msg.id !== undefined) {
            const numericId = Number(msg.id);
            const entry = this.pending.get(numericId);
            if (entry) {
              this.pending.delete(numericId);
              if (msg.error) {
                entry.reject(
                  new Error(msg.error.message ?? `RPC error ${msg.error.code ?? "unknown"}`),
                );
              } else {
                entry.resolve(msg.result);
              }
            }
          } else if (msg.method) {
            this.notificationHandler?.(msg.method, msg.params ?? {});
          }
        }
      }
    } finally {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(
          new Error(
            `Codex App Server exited unexpectedly.${this.stderrChunks.length > 0 ? ` ${this.getStderr().trim()}` : ""}`,
          ),
        );
      }
      this.pending.clear();
    }
  }
}

export interface CodexAdapterOptions {
  binary?: string;
}

export class CodexAppServerAdapter implements ProviderAdapter {
  public readonly id = "codex" as const;
  public readonly label = "Codex App Server";
  public readonly kind = "live" as const;
  private readonly binary: string;

  constructor(options: CodexAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.NEOKOD_CODEX_BINARY ?? "codex";
  }

  private buildCapabilities(available: boolean): ProviderCapability[] {
    return [
      {
        key: "streaming",
        label: "Streamed responses & tool activity",
        available,
        detail: "Codex App Server v2 notifications over stdio",
      },
      {
        key: "session_continuation",
        label: "Follow-up session continuation",
        available,
        detail: "Uses Codex thread/resume on persisted providerSessionId",
      },
      {
        key: "turn_interrupt",
        label: "Confirmed turn stop",
        available,
        detail: "Uses Codex turn/interrupt and waits for turn/completed",
      },
      {
        key: "workspace_edit",
        label: "Workspace-scoped edits",
        available,
        detail: "sandbox: workspace-write inside isolated Git worktree",
      },
      {
        key: "interactive_approvals",
        label: "Interactive browser approval prompts",
        available: false,
        detail: "Scheduled for later milestone; currently runs with approvalPolicy=never inside the isolated worktree",
      },
    ];
  }

  async probe(): Promise<ProviderStatus> {
    const checkedAt = new Date().toISOString();
    const resolvedBinary = Bun.which(this.binary);
    if (!resolvedBinary) {
      return {
        id: this.id,
        label: this.label,
        kind: this.kind,
        available: false,
        authenticated: "unknown",
        models: [],
        defaultModel: "",
        capabilities: this.buildCapabilities(false),
        error: `Codex CLI binary "${this.binary}" was not found on PATH.`,
        checkedAt,
      };
    }

    let version: string | undefined;
    try {
      const verProc = Bun.spawn([resolvedBinary, "--version"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const verOut = await new Response(verProc.stdout).text();
      await verProc.exited;
      version = verOut.trim() || undefined;
    } catch {
      // continue to app-server probe
    }

    const rpc = new StdioJsonRpcClient([resolvedBinary, "app-server"]);
    try {
      const initResult = (await rpc.request(
        "initialize",
        {
          clientInfo: { name: "neokod-v2", version: "0.1.0" },
          capabilities: null,
        },
        10_000,
      )) as { userAgent?: string } | null;

      rpc.notify("initialized");

      const [accountRes, modelRes] = await Promise.all([
        rpc.request<{
          account?: { type?: string; planType?: string } | null;
          requiresOpenaiAuth?: boolean;
        }>("account/read", {}, 10_000),
        rpc.request<{
          data?: Array<{
            id?: string;
            model?: string;
            displayName?: string;
            description?: string;
            isDefault?: boolean;
          }>;
        }>("model/list", {}, 10_000),
      ]);

      let authenticated: AuthState = "unknown";
      let accountSummary: string | undefined;
      if (accountRes?.account) {
        authenticated = "authenticated";
        const type = accountRes.account.type ?? "account";
        const plan = accountRes.account.planType ? ` (${accountRes.account.planType})` : "";
        accountSummary = `${type}${plan}`;
      } else if (accountRes?.requiresOpenaiAuth) {
        authenticated = "unauthenticated";
      }

      const rawModels = modelRes?.data ?? [];
      const models: ProviderModel[] = rawModels
        .map((m) => {
          const id = m.id ?? m.model ?? "";
          return {
            id,
            label: m.displayName ?? id,
            description: m.description,
          };
        })
        .filter((m) => Boolean(m.id));

      const defaultFromServer = rawModels.find((m) => m.isDefault);
      const defaultModel =
        defaultFromServer?.id ??
        defaultFromServer?.model ??
        models[0]?.id ??
        "gpt-6.2-sol";

      const isReady = authenticated !== "unauthenticated" && models.length > 0;
      return {
        id: this.id,
        label: this.label,
        kind: this.kind,
        available: isReady,
        authenticated,
        accountSummary,
        binaryPath: resolvedBinary,
        version: version ?? initResult?.userAgent,
        protocolVersion: "codex-app-server-v2",
        models,
        defaultModel,
        capabilities: this.buildCapabilities(isReady),
        error:
          authenticated === "unauthenticated"
            ? "Codex CLI is installed, but no active sign-in was detected on this host."
            : undefined,
        checkedAt,
      };
    } catch (err) {
      return {
        id: this.id,
        label: this.label,
        kind: this.kind,
        available: false,
        authenticated: "unknown",
        binaryPath: resolvedBinary,
        version,
        models: [],
        defaultModel: "",
        capabilities: this.buildCapabilities(false),
        error: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    } finally {
      await rpc.close();
    }
  }

  startTurn(request: ProviderTurnRequest): RunningProviderTurn {
    const resolvedBinary = Bun.which(this.binary) ?? this.binary;
    const rpc = new StdioJsonRpcClient([resolvedBinary, "app-server"], request.worktreePath);

    let activeThreadId: string | null = request.resumeSessionId;
    let activeTurnId: string | null = null;
    let resumedSession = false;
    let assistantText = "";
    let lastMessageId: string | undefined;
    const seenMessages = new Set<string>();
    let interruptRequested = false;
    let startSent = false;
    let settled = false;
    let terminating = false;
    let pendingCompletion: Record<string, unknown> | null = null;

    let resolveTurn!: (result: ProviderTurnResult) => void;
    const resultPromise = new Promise<ProviderTurnResult>((resolve) => {
      resolveTurn = resolve;
    });

    const finish = (outcome: ProviderTurnResult): void => {
      if (settled) return;
      settled = true;
      resolveTurn(outcome);
      void rpc.close();
    };

    void rpc.exited.then(() => {
      if (terminating || settled) return;
      finish({
        status: startSent ? "outcome_unknown" : "failed",
        providerSessionId: activeThreadId,
        providerTurnId: activeTurnId,
        resumedSession,
        assistantText,
        reason: "Codex App Server exited before confirming the turn outcome.",
      });
    });

    rpc.onServerRequest((id, method) => {
      // Never deadlock if Codex sends an unexpected approval request
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval"
      ) {
        rpc.respond(id, { decision: "decline" });
      } else {
        rpc.respond(id, {});
      }
    });

    const appendMessage = (text: string, itemId: string | undefined) => {
      if (!text) return;
      const delta = itemId && lastMessageId && itemId !== lastMessageId ? `\n\n${text}` : text;
      if (itemId) {
        lastMessageId = itemId;
        seenMessages.add(itemId);
      }
      assistantText += delta;
      request.callbacks.onAssistantDelta(delta);
    };

    const onNotification = (method: string, params: Record<string, unknown>) => {
      if (settled) return;
      if (typeof params.threadId === "string" && params.threadId !== activeThreadId) return;
      if (activeTurnId && typeof params.turnId === "string" && params.turnId !== activeTurnId) return;

      if (method === "item/agentMessage/delta") {
        const delta = typeof params.delta === "string" ? params.delta : "";
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        appendMessage(delta, itemId);
        return;
      }

      if (method === "turn/plan/updated") {
        const rawPlan = Array.isArray(params.plan) ? params.plan : [];
        const steps: PlanStep[] = rawPlan.map((item: unknown) => {
          const rec = item as Record<string, unknown>;
          return {
            step: String(rec.step ?? rec.content ?? ""),
            status: String(rec.status ?? "pending"),
          };
        });
        request.callbacks.onPlanUpdate(steps);
        return;
      }

      if (method === "item/started" || method === "item/completed") {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item) return;
        const itemType = String(item.type ?? "");
        const itemId = String(item.id ?? `item-${Date.now()}`);

        if (itemType === "agentMessage" && method === "item/completed") {
          const text = typeof item.text === "string" ? item.text : "";
          if (typeof item.id === "string" ? !seenMessages.has(item.id) : !assistantText) {
            appendMessage(text, typeof item.id === "string" ? item.id : undefined);
          }
          return;
        }

        if (itemType === "commandExecution") {
          request.callbacks.onToolCall({
            id: itemId,
            title: String(item.command ?? "Shell command"),
            kind: "command",
            status: String(item.status ?? (method === "item/started" ? "in_progress" : "completed")),
            detail:
              typeof item.aggregatedOutput === "string" && item.aggregatedOutput.trim()
                ? item.aggregatedOutput.slice(0, 500)
                : undefined,
          });
          return;
        }

        if (itemType === "fileChange") {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const paths = changes
            .map((c: unknown) => String((c as Record<string, unknown>).path ?? ""))
            .filter(Boolean)
            .join(", ");
          request.callbacks.onToolCall({
            id: itemId,
            title: paths ? `Edit ${paths}` : "File change",
            kind: "file_change",
            status: String(item.status ?? (method === "item/started" ? "in_progress" : "completed")),
          });
          return;
        }
      }

      if (method === "turn/completed") {
        const turn = (params.turn ?? {}) as {
          id?: string;
          status?: string;
          error?: { message?: string } | null;
        };
        if (!activeTurnId) {
          if (startSent) pendingCompletion = params;
          return;
        }
        if (turn.id !== activeTurnId) return;
        const status = turn.status;
        if (status === "interrupted") {
          finish({
            status: "cancelled",
            providerSessionId: activeThreadId,
            providerTurnId: turn.id ?? activeTurnId,
            resumedSession,
            assistantText,
            reason: "Turn interrupted and confirmed by Codex App Server.",
          });
        } else if (status === "failed") {
          finish({
            status: "failed",
            providerSessionId: activeThreadId,
            providerTurnId: turn.id ?? activeTurnId,
            resumedSession,
            assistantText,
            reason: turn.error?.message ?? "Codex turn failed.",
          });
        } else if (status === "completed") {
          finish({
            status: "completed",
            providerSessionId: activeThreadId,
            providerTurnId: turn.id ?? activeTurnId,
            resumedSession,
            assistantText,
          });
        } else finish({ status: "outcome_unknown", providerSessionId: activeThreadId, providerTurnId: activeTurnId, resumedSession, assistantText, reason: "Codex returned an unrecognised terminal status." });
      }
    };
    rpc.onNotification(onNotification);

    void (async () => {
      try {
        await rpc.request(
          "initialize",
          {
            clientInfo: { name: "neokod-v2", version: "0.1.0" },
            capabilities: null,
          },
          15_000,
        );
        rpc.notify("initialized");

        if (request.resumeSessionId) {
          const resumed = await rpc.request<{ thread?: { id?: string } }>(
            "thread/resume",
            {
              threadId: request.resumeSessionId,
              cwd: request.worktreePath,
              model: request.model || null,
              approvalPolicy: "never",
              sandbox: "workspace-write",
              excludeTurns: true,
            },
            20_000,
          );
          activeThreadId = resumed?.thread?.id ?? request.resumeSessionId;
          resumedSession = true;
        } else {
          const started = await rpc.request<{ thread?: { id?: string } }>(
            "thread/start",
            {
              cwd: request.worktreePath,
              model: request.model || null,
              approvalPolicy: "never",
              sandbox: "workspace-write",
            },
            20_000,
          );
          if (!started?.thread?.id) {
            throw new Error("Codex App Server did not return a thread ID.");
          }
          activeThreadId = started.thread.id;
          resumedSession = false;
        }

        request.callbacks.onSessionReady(activeThreadId, resumedSession);

        if (interruptRequested) {
          finish({
            status: "cancelled",
            providerSessionId: activeThreadId,
            providerTurnId: null,
            resumedSession,
            assistantText,
            reason: "Stopped before turn dispatch.",
          });
          return;
        }

        startSent = true;
        const turnRes = await rpc.request<{ turn?: { id?: string } }>(
          "turn/start",
          {
            threadId: activeThreadId,
            cwd: request.worktreePath,
            model: request.model || null,
            approvalPolicy: "never",
            input: [
              {
                type: "text",
                text: request.prompt,
                text_elements: [],
              },
            ],
          },
          20_000,
        );

        const turnId = turnRes?.turn?.id;
        if (typeof turnId !== "string" || !turnId.trim()) throw new Error("Codex did not acknowledge the dispatched turn with an ID.");
        activeTurnId = turnId;
        request.callbacks.onTurnStarted(activeTurnId);
        if (pendingCompletion) onNotification("turn/completed", pendingCompletion);

        if (!settled && interruptRequested && activeThreadId) {
          await rpc
            .request(
              "turn/interrupt",
              { threadId: activeThreadId, turnId: activeTurnId },
              5_000,
            )
            .catch(() => {});
        }
      } catch (err) {
        if (terminating) return;
        if (interruptRequested && !startSent) {
          finish({
            status: "cancelled",
            providerSessionId: activeThreadId,
            providerTurnId: activeTurnId,
            resumedSession,
            assistantText,
            reason: "Stopped by operator.",
          });
        } else {
          finish({
            status: startSent ? "outcome_unknown" : "failed",
            providerSessionId: activeThreadId,
            providerTurnId: activeTurnId,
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
        if (activeThreadId && activeTurnId && !settled) {
          try {
            await rpc.request(
              "turn/interrupt",
              { threadId: activeThreadId, turnId: activeTurnId },
              5_000,
            );
          } catch {
            // fallback to closing below
          }
        }
        await Promise.race([
          resultPromise,
          new Promise<void>((r) => setTimeout(r, 5_000)),
        ]);
        if (!settled) {
          terminating = true;
          await rpc.close();
          const exited = await Promise.race([rpc.exited.then(() => true), Bun.sleep(1500).then(() => false)]);
          finish({
            status: exited ? "cancelled" : "outcome_unknown",
            providerSessionId: activeThreadId,
            providerTurnId: activeTurnId,
            resumedSession,
            assistantText,
            reason: exited ? "Turn interrupted and subprocess terminated." : "Codex subprocess termination could not be confirmed.",
          });
        }
      },
    };
  }
}
