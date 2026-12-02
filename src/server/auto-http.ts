import type { AutoService } from "../auto/service.ts";
import type { AutoBatchInput, AutoFilter, AutoPolicyInput } from "../auto/types.ts";
import { EngineError } from "../engine/store.ts";
import type { HostSnapshot } from "../shared/types.ts";

interface AutoHttpOptions {
  snapshot: () => HostSnapshot;
  service: AutoService | null;
  trackerLabel: string;
  listFilters?: () => Promise<AutoFilter[]>;
  publicationProjects: ReadonlySet<string>;
  resolveUnknown?: (threadId: string, commandId: string) => Promise<void>;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

async function readBody<T>(request: Request): Promise<T> {
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as T;
  } catch {
    throw new EngineError("INVALID_JSON", 400, "Expected a JSON object.");
  }
}

export function createAutoRoutes(options: AutoHttpOptions) {
  return async (request: Request, url: URL): Promise<Response | null> => {
    const prefix = "/api/auto/";
    if (!url.pathname.startsWith(prefix)) return null;
    const path = url.pathname.slice(prefix.length);
    const method = request.method;
    const { service } = options;

    if (method === "GET" && path === "config") {
      const { projects, providers, checkPresets } = options.snapshot();
      return json({
        available: service !== null,
        reason: service ? undefined : "Configure a Jira connection on the host to use Auto Mode.",
        trackerLabel: options.trackerLabel,
        filters: service ? await options.listFilters?.().catch(() => []) : [],
        projects: projects.map(({ id, name, defaultBranch, checkPresetId, isFixture }) => ({
          id, name, defaultBranch, checkPresetId, draftPr: !isFixture && options.publicationProjects.has(id),
        })),
        providers: providers.map(({ id, label, available, defaultModel, models }) => ({ id, label, available, defaultModel, models })),
        checkPresets: checkPresets.map(({ id, label }) => ({ id, label })),
        limits: { maxConcurrency: 1 },
      });
    }

    if (!service) {
      if (method === "GET" && (path === "queue" || path === "policies")) return json([]);
      throw new EngineError("AUTO_UNAVAILABLE", 503, "Configure a Jira connection on the host to use Auto Mode.");
    }

    if (method === "GET") {
      if (path === "policies") return json(service.list().policies);
      if (path === "queue") return json(service.list().queue);
    }

    if (method === "POST") {
      if (path === "preview") {
        const { policy, issueKeys } = await readBody<{ policy: AutoPolicyInput; issueKeys?: string[] }>(request);
        return json(await service.preview(policy, issueKeys));
      }
      if (path === "policies") return json(await service.createPolicy(await readBody<AutoPolicyInput>(request)), 201);
      if (path === "batch") return json(await service.queueBatch(await readBody<AutoBatchInput>(request)), 202);

      const policyAction = /^policies\/(auto-[\da-f-]+)\/(pause|enable)$/.exec(path);
      if (policyAction) return json(service.setPaused(policyAction[1]!, policyAction[2] === "pause"));

      const retry = /^queue\/([^/]+)\/retry$/.exec(path);
      const stop = /^runs\/([^/]+)\/stop$/.exec(path);
      const resolve = /^runs\/([^/]+)\/resolve$/.exec(path);
      if (resolve && options.resolveUnknown) {
        const { commandId } = await readBody<{ commandId: string }>(request);
        if (typeof commandId !== "string" || !commandId.trim()) throw new EngineError("MISSING_COMMAND_ID", 400, "A command ID is required.");
        await options.resolveUnknown(resolve[1]!, commandId);
        return json({ ok: true });
      }
      if (retry || stop) {
        const { commandId } = await readBody<{ commandId: string }>(request);
        return json(retry ? await service.retry(retry[1]!, commandId) : await service.stopRun(stop![1]!, commandId));
      }
    }

    throw new EngineError("NOT_FOUND", 404, "Unknown Auto Mode route.");
  };
}
