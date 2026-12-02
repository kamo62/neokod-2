import type { IssueSnapshot } from "../engine/ports.ts";
import { EngineError } from "../engine/store.ts";
import type { CheckPresetId, ProviderId } from "../shared/types.ts";
import type { AutoPolicy, AutoPolicyInput, AutoPreviewItem } from "./types.ts";

export type NormalizedPolicy = Omit<AutoPolicy, "id" | "revision" | "paused" | "filter" | "createdAt" | "nextPollAt" | "lastError">;

export function invalid(message: string): never {
  throw new EngineError("INVALID_AUTO_INPUT", 400, message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function required(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${label} is required.`);
  return value.trim();
}

function integer(value: unknown, label: string, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) invalid(`${label} must be an integer of at least ${min}.`);
  return value;
}

function list(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) invalid(`At least one ${label} is required.`);
  return [...new Set(value.map((item) => required(item, label)))];
}

function profile(input: unknown, label: string): AutoPolicyInput["implementer"] {
  const value = record(input, label);
  return {
    providerId: required(value.providerId, `${label} provider`) as ProviderId,
    model: required(value.model, `${label} model`),
  };
}

export function normalizePolicy(input: unknown): NormalizedPolicy {
  const value = record(input, "Policy");
  const mappings = value.issueProjectMappings === undefined ? {} : record(value.issueProjectMappings, "Issue mappings");
  if (value.publishDraftPr !== undefined && typeof value.publishDraftPr !== "boolean") invalid("Publish draft PR must be a boolean.");
  return {
    name: required(value.name, "Policy name"),
    filterId: value.filterId == null ? null : required(value.filterId, "Filter ID"),
    projectId: required(value.projectId, "Repository"),
    targetBranch: required(value.targetBranch, "Target branch"),
    allowedProjectKeys: list(value.allowedProjectKeys, "allowed Jira project").map((key) => key.toUpperCase()),
    allowedStatuses: list(value.allowedStatuses, "allowed Jira status"),
    issueProjectMappings: Object.fromEntries(Object.entries(mappings).map(([issue, project]) => [
      required(issue, "Issue mapping key").toUpperCase(), required(project, "Mapped repository"),
    ])),
    implementer: profile(value.implementer, "Implementer"),
    reviewer: profile(value.reviewer, "Reviewer"),
    checkPresetId: required(value.checkPresetId, "Check preset") as CheckPresetId,
    concurrency: integer(value.concurrency, "Concurrency", 1, 1),
    timeoutMs: integer(value.timeoutMs, "Run time limit", 30 * 60_000, 1),
    retryLimit: integer(value.retryLimit, "Retry limit", 1, 0),
    publishDraftPr: value.publishDraftPr === true,
  };
}

export function normalizeIssueKeys(input: unknown): string[] {
  return list(input, "Jira issue key").map((key) => key.toUpperCase()).filter((key, index, keys) => {
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) invalid(`Invalid Jira issue key ${key}.`);
    return keys.indexOf(key) === index;
  });
}

export function commandId(value: unknown): string {
  const id = required(value, "Command ID");
  if (id.length > 128) invalid("Command ID must have at most 128 characters.");
  return id;
}

export function evaluateIssue(policy: NormalizedPolicy, issue: IssueSnapshot): AutoPreviewItem {
  const mappings = policy.issueProjectMappings ?? {};
  const explicitMapping = Object.hasOwn(mappings, issue.issueId.toUpperCase()) ? mappings[issue.issueId.toUpperCase()]
    : Object.hasOwn(mappings, issue.issueKey.toUpperCase()) ? mappings[issue.issueKey.toUpperCase()] : undefined;
  const projectId = explicitMapping ?? policy.projectId;
  const item = { issueKey: issue.issueKey, issueId: issue.issueId, title: issue.title, projectId };
  const projectKey = issue.issueKey.slice(0, issue.issueKey.lastIndexOf("-")).toUpperCase();
  if (!policy.allowedProjectKeys.includes(projectKey)) {
    return { ...item, state: "skipped", reason: `Jira project ${projectKey} is outside this policy.` };
  }
  if (!policy.allowedStatuses.some((status) => status.toLowerCase() === issue.status.toLowerCase())) {
    return { ...item, state: "skipped", reason: `Jira status ${issue.status} is outside this policy.` };
  }
  const repositoryMappings = new Set([projectId, ...(issue.conflictingProjectIds ?? [])]);
  if (issue.mappedProjectId) repositoryMappings.add(issue.mappedProjectId);
  if (repositoryMappings.size > 1) {
    return { ...item, state: "needs_attention", reason: `Conflicting repository mappings (${[...repositoryMappings].sort().join(", ")}).` };
  }
  if (issue.blockedReason) return { ...item, state: "needs_attention", reason: issue.blockedReason };
  return { ...item, state: "matched", reason: null };
}
