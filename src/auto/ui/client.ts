import type { CheckPresetId, ProviderId } from "../../shared/types.ts";
import type { AutoBatchReceipt, AutoPolicy, AutoPolicyInput, AutoPreview, AutoQueueItem } from "../types.ts";

export type { AutoPolicy, AutoPolicyInput, AutoPreview, AutoPreviewItem, AutoQueueState } from "../types.ts";

export interface AutoConfig {
  available?: boolean;
  reason?: string;
  trackerLabel?: string;
  projects: { id: string; name: string; defaultBranch: string; checkPresetId: CheckPresetId; draftPr?: boolean }[];
  providers: {
    id: ProviderId;
    label: string;
    available: boolean;
    defaultModel: string;
    models: { id: string; label: string }[];
  }[];
  checkPresets: { id: CheckPresetId; label: string }[];
  limits?: { maxConcurrency?: number };
  filters?: { id: string; name: string }[];
}

export interface AutoQueueItemView extends AutoQueueItem {
  draftPrUrl?: string | null;
  canRetry?: boolean;
  canStop?: boolean;
}

export interface AutoModeClient {
  config(signal: AbortSignal): Promise<AutoConfig>;
  policies(signal: AbortSignal): Promise<AutoPolicy[]>;
  queue(signal: AbortSignal): Promise<AutoQueueItemView[]>;
  preview(policy: AutoPolicyInput, issueKeys: string[] | undefined, signal: AbortSignal): Promise<AutoPreview>;
  create(policy: AutoPolicyInput, signal: AbortSignal): Promise<AutoPolicy>;
  batch(policyId: string, issueKeys: string[], commandId: string, signal: AbortSignal): Promise<AutoBatchReceipt>;
  setPaused(policyId: string, paused: boolean, signal: AbortSignal): Promise<void>;
  retry(id: string, signal: AbortSignal): Promise<void>;
  stop(id: string, signal: AbortSignal): Promise<void>;
}

export function createAutoModeClient(basePath = "/api/auto"): AutoModeClient {
  async function request<T>(path: string, signal: AbortSignal, data?: unknown): Promise<T> {
    const response = await fetch(`${basePath}${path}`, {
      signal,
      ...(data === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    });
    if (response.status === 204) return undefined as T;
    const content: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = content && typeof content === "object" && "error" in content ? content.error : null;
      const message = error && typeof error === "object" && "message" in error ? error.message : error;
      throw new Error(typeof message === "string" ? message : `Auto Mode request failed (HTTP ${response.status}).`);
    }
    return content as T;
  }

  return {
    config: (signal) => request("/config", signal),
    async policies(signal) {
      const data = await request<AutoPolicy[] | { policies: AutoPolicy[] }>("/policies", signal);
      return Array.isArray(data) ? data : data.policies;
    },
    async queue(signal) {
      const data = await request<AutoQueueItemView[] | { queue: AutoQueueItemView[] }>("/queue", signal);
      return Array.isArray(data) ? data : data.queue;
    },
    preview: (policy, issueKeys, signal) => request("/preview", signal, { policy, issueKeys }),
    create: (policy, signal) => request("/policies", signal, policy),
    batch: (policyId, issueKeys, commandId, signal) => request("/batch", signal, { policyId, issueKeys, commandId }),
    setPaused: (policyId, paused, signal) =>
      request(`/policies/${encodeURIComponent(policyId)}/${paused ? "pause" : "enable"}`, signal, {}),
    retry: (id, signal) => request(`/queue/${encodeURIComponent(id)}/retry`, signal, { commandId: crypto.randomUUID() }),
    stop: (id, signal) => request(`/runs/${encodeURIComponent(id)}/stop`, signal, { commandId: crypto.randomUUID() }),
  };
}
