import { existsSync, writeFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import type { NeokodEngine } from "../engine/engine.ts";
import { EngineError } from "../engine/store.ts";
import type {
  CheckPresetId,
  JournalEvent,
  ProviderId,
  WsServerMessage,
} from "../shared/types.ts";

export interface HttpServerOptions {
  engine: NeokodEngine;
  port?: number;
  webDistDir?: string;
  extraRoutes?: (
    req: Request,
    url: URL,
  ) => Promise<Response | null> | Response | null;
}

interface WsClientData {
  afterSeq: number;
  lastSentSeq: number;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function errorResponse(err: unknown): Response {
  if (err instanceof EngineError) {
    return jsonResponse(
      {
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
        },
      },
      err.httpStatus,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse(
    {
      error: {
        code: "INTERNAL_ERROR",
        message,
      },
    },
    500,
  );
}

function isAllowedLoopbackOrigin(origin: string, port: number): boolean {
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}`
  );
}

function checkSameOrigin(req: Request, port: number, isMutation: boolean): Response | null {
  const origin = req.headers.get("origin");
  if (origin && !isAllowedLoopbackOrigin(origin, port)) {
    return jsonResponse(
      {
        error: {
          code: "CROSS_ORIGIN_DENIED",
          message: `Cross-origin request from "${origin}" is not allowed on loopback host.`,
        },
      },
      403,
    );
  }

  if (isMutation) {
    const fetchSite = req.headers.get("sec-fetch-site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      return jsonResponse(
        {
          error: {
            code: "CROSS_ORIGIN_DENIED",
            message: `Cross-site mutation denied (Sec-Fetch-Site: ${fetchSite}).`,
          },
        },
        403,
      );
    }

    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return jsonResponse(
        {
          error: {
            code: "INVALID_CONTENT_TYPE",
            message: "Mutating requests must use Content-Type: application/json.",
          },
        },
        415,
      );
    }
  }

  return null;
}

async function parseJsonBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new EngineError("INVALID_JSON", 400, "Request body must be valid JSON.");
  }
}

export interface RunningHttpHost {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

function resolveDefaultWebDistDir(): string {
  const candidates = [
    resolve(import.meta.dir, "../web"),
    resolve(import.meta.dir, "../../dist/web"),
    resolve(process.cwd(), "dist/web"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.html"))) return candidate;
  }
  return resolve(process.cwd(), "dist/web");
}

export function createHttpServer(options: HttpServerOptions): RunningHttpHost {
  const { engine } = options;
  const webDistDir = resolve(options.webDistDir ?? resolveDefaultWebDistDir());
  const sockets = new Set<ServerWebSocket<WsClientData>>();

  const sendWs = (ws: ServerWebSocket<WsClientData>, msg: WsServerMessage): void => {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket closed
    }
  };

  const unsubscribe = engine.subscribe((event: JournalEvent) => {
    for (const ws of sockets) {
      if (event.seq > ws.data.lastSentSeq) {
        ws.data.lastSentSeq = event.seq;
        sendWs(ws, { type: "event", event });
      }
    }
  });

  const server = Bun.serve<WsClientData>({
    hostname: "127.0.0.1",
    port: options.port ?? 4173,
    async fetch(req, srv) {
      const port = srv.port ?? options.port ?? 4173;
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        return jsonResponse({ error: { code: "HOST_DENIED", message: "Use the configured loopback host address." } }, 403);
      }
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      const pathname = url.pathname;

      // WebSocket upgrade with cursor catch-up
      if (pathname === "/ws") {
        const originErr = checkSameOrigin(req, port, false);
        if (originErr) return originErr;
        const afterParam = url.searchParams.get("after");
        const parsedAfter = afterParam ? Number.parseInt(afterParam, 10) : 0;
        const afterSeq = Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
        const upgraded = srv.upgrade(req, {
          data: { afterSeq, lastSentSeq: afterSeq },
        });
        if (upgraded) {
          return undefined;
        }
        return jsonResponse(
          { error: { code: "WS_UPGRADE_FAILED", message: "WebSocket upgrade failed." } },
          400,
        );
      }

      const isMutation =
        method === "POST" ||
        method === "PUT" ||
        method === "PATCH" ||
        method === "DELETE";

      if (pathname.startsWith("/api/")) {
        const guardErr = checkSameOrigin(req, port, isMutation);
        if (guardErr) return guardErr;

        try {
          if (method === "GET" && pathname === "/api/health") {
            return jsonResponse({
              ok: true,
              hostVersion: engine.hostVersion,
              latestSeq: engine.store.getLatestSeq(),
            });
          }

          if (method === "GET" && pathname === "/api/snapshot") {
            return jsonResponse(engine.getSnapshot());
          }

          if (method === "GET" && pathname === "/api/events") {
            const afterParam = url.searchParams.get("after");
            const afterSeq = afterParam ? Math.max(0, Number.parseInt(afterParam, 10) || 0) : 0;
            const events = engine.getEventsAfter(afterSeq);
            return jsonResponse({
              afterSeq,
              latestSeq: engine.store.getLatestSeq(),
              events,
            });
          }

          if (method === "POST" && pathname === "/api/providers/refresh") {
            const providers = await engine.refreshProviders();
            return jsonResponse({ providers });
          }

          if (method === "POST" && pathname === "/api/projects") {
            const body = await parseJsonBody<{
              commandId?: string;
              repoPath?: string;
              name?: string;
              checkPresetId?: CheckPresetId;
            }>(req);
            const receipt = await engine.registerProject(body.commandId ?? "", {
              repoPath: body.repoPath ?? "",
              name: body.name,
              checkPresetId: body.checkPresetId,
            });
            return jsonResponse(receipt, receipt.replayed ? 200 : 201);
          }

          if (method === "POST" && pathname === "/api/threads") {
            const body = await parseJsonBody<{
              commandId?: string;
              projectId?: string;
              providerId?: ProviderId;
              model?: string;
              prompt?: string;
              title?: string;
            }>(req);
            const receipt = await engine.createThread(body.commandId ?? "", {
              projectId: body.projectId ?? "",
              providerId: body.providerId ?? "scripted-acp",
              model: body.model,
              prompt: body.prompt ?? "",
              title: body.title,
            });

            // Test-only kill-before-ack hook: hold AFTER commit and BEFORE HTTP response
            const holdFile = process.env.NEOKOD_TEST_HOLD_BEFORE_ACK_FILE;
            if (holdFile && !receipt.replayed) {
              writeFileSync(
                holdFile,
                JSON.stringify({
                  pid: process.pid,
                  commandId: receipt.commandId,
                  threadId: receipt.result.thread.id,
                  turnId: receipt.result.turn.id,
                }),
              );
              await new Promise(() => {});
            }

            return jsonResponse(receipt, receipt.replayed ? 200 : 201);
          }

          const threadDetailMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
          if (method === "GET" && threadDetailMatch) {
            const threadId = decodeURIComponent(threadDetailMatch[1]!);
            const detail = await engine.getThreadDetail(threadId);
            return jsonResponse(detail);
          }

          const turnsMatch = pathname.match(/^\/api\/threads\/([^/]+)\/turns$/);
          if (method === "POST" && turnsMatch) {
            const threadId = decodeURIComponent(turnsMatch[1]!);
            const body = await parseJsonBody<{
              commandId?: string;
              prompt?: string;
              model?: string;
            }>(req);
            const receipt = await engine.sendFollowUp(body.commandId ?? "", {
              threadId,
              prompt: body.prompt ?? "",
              model: body.model,
            });
            return jsonResponse(receipt, receipt.replayed ? 200 : 201);
          }

          const stopMatch = pathname.match(/^\/api\/threads\/([^/]+)\/stop$/);
          if (method === "POST" && stopMatch) {
            const threadId = decodeURIComponent(stopMatch[1]!);
            const body = await parseJsonBody<{ commandId?: string }>(req);
            const receipt = await engine.stopTurn(body.commandId ?? "", threadId);
            return jsonResponse(receipt, 200);
          }

          const resolveMatch = pathname.match(/^\/api\/threads\/([^/]+)\/resolve$/);
          if (method === "POST" && resolveMatch) {
            const threadId = decodeURIComponent(resolveMatch[1]!);
            const body = await parseJsonBody<{ commandId?: string }>(req);
            const receipt = await engine.resolveUnknownOutcome(
              body.commandId ?? "",
              threadId,
            );
            return jsonResponse(receipt, 200);
          }

          const checksMatch = pathname.match(/^\/api\/threads\/([^/]+)\/checks$/);
          if (method === "POST" && checksMatch) {
            const threadId = decodeURIComponent(checksMatch[1]!);
            const body = await parseJsonBody<{ commandId?: string }>(req);
            const receipt = await engine.runCheck(body.commandId ?? "", threadId);
            return jsonResponse(receipt, receipt.replayed ? 200 : 201);
          }

          if (options.extraRoutes) {
            const extRes = await options.extraRoutes(req, url);
            if (extRes) return extRes;
          }

          return jsonResponse(
            { error: { code: "NOT_FOUND", message: `Unknown API route: ${method} ${pathname}` } },
            404,
          );
        } catch (err) {
          return errorResponse(err);
        }
      }

      // Static browser workspace files
      if (method === "GET" || method === "HEAD") {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
        let candidate = resolve(join(webDistDir, safeRel));
        if (!candidate.startsWith(webDistDir) || !existsSync(candidate)) {
          candidate = resolve(join(webDistDir, "index.html"));
        }
        if (existsSync(candidate)) {
          const ext = extname(candidate).toLowerCase();
          return new Response(Bun.file(candidate), {
            headers: {
              "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
              "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=60",
              ...SECURITY_HEADERS,
            },
          });
        }
        return new Response(
          "Web assets not built yet. Run `bun run build` first.",
          { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
        );
      }

      return jsonResponse(
        { error: { code: "METHOD_NOT_ALLOWED", message: `Method ${method} not allowed.` } },
        405,
      );
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const missed = engine.getEventsAfter(ws.data.afterSeq, 2001);
        const head = engine.store.getLatestSeq();
        if (missed.length > 2000 || ws.data.afterSeq > head) {
          ws.data.lastSentSeq = head;
          sendWs(ws, { type: "reset_required", latestSeq: head, reason: "Refresh the workspace snapshot to catch up." });
          return;
        }
        for (const ev of missed) {
          if (ev.seq > ws.data.lastSentSeq) {
            ws.data.lastSentSeq = ev.seq;
            sendWs(ws, { type: "event", event: ev });
          }
        }
        const latestSeq = ws.data.lastSentSeq;
        ws.data.lastSentSeq = latestSeq;
        sendWs(ws, {
          type: "connected",
          latestSeq,
          replayedCount: missed.length,
        });
      },
      message() {
        // Commands go over HTTP POST with durable commandId; WS is server->client event stream
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  const boundPort = server.port ?? options.port ?? 4173;
  const boundUrl = `http://127.0.0.1:${boundPort}`;

  return {
    url: boundUrl,
    port: boundPort,
    stop: async () => {
      unsubscribe();
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      server.stop(true);
    },
  };
}
