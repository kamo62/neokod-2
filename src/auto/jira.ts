import type { IssueSnapshot } from "../engine/ports.ts";
import { EngineError } from "../engine/store.ts";
import { hashCanonicalPayload } from "../shared/canonical.ts";
import type { AutoFilter, AutoIssueTracker } from "./types.ts";

type JiraFetch = (input: URL, init: RequestInit) => Promise<Response>;

interface JiraCloudOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  browseJql?: string;
  projectMappings?: Readonly<Record<string, string>>;
  fetch?: JiraFetch;
}

const ISSUE_FIELDS = "summary,description,project,status";

export class JiraReadError extends EngineError {
  constructor(
    status: number,
    message: string,
    public readonly retryAfterMs: number | null = null,
  ) {
    super("JIRA_READ_FAILED", status, message);
  }

  get transient(): boolean {
    return this.httpStatus === 429 || this.httpStatus >= 500;
  }
}

function retryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds * 1_000) ? seconds * 1_000 : null;
  }
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? Math.max(0, instant - Date.now()) : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function requiredString(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value;
  throw new JiraReadError(502, "Jira returned incomplete data.");
}

function descriptionText(value: unknown): string {
  if (typeof value === "string") return value;
  const node = record(value);
  if (node.type === "text" && typeof node.text === "string") return node.text;
  if (node.type === "hardBreak") return "\n";
  if (!Array.isArray(node.content)) return "";
  const separator = node.type === "paragraph" || node.type === "heading" ? "" : "\n";
  return node.content.map(descriptionText).join(separator);
}

function orderedJql(jql: string): string {
  const unquotedFields = jql.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, '""');
  const orderBy = /\border\s+by\b/iu.exec(unquotedFields);
  if (orderBy === null) return `${jql} ORDER BY id ASC`;
  const sort = unquotedFields.slice(orderBy.index + orderBy[0].length);
  if (/(?:^|,)\s*(?:id|key|issuekey)\s*(?:asc|desc)?\s*(?:,|$)/iu.test(sort)) return jql;
  return `${jql}, id ASC`;
}

export class JiraCloudTracker implements AutoIssueTracker {
  public readonly trackerId: string;
  readonly #origin: string;
  readonly #authorization: string;
  readonly #fetch: JiraFetch;
  readonly #browseJql: string;
  readonly #projectMappings: Readonly<Record<string, string>>;
  #failureCount = 0;
  #backoffUntil = 0;

  constructor(options: JiraCloudOptions) {
    const site = new URL(options.baseUrl);
    if (site.protocol !== "https:" || site.username || site.password || site.pathname !== "/" || site.search || site.hash) {
      throw new Error("Jira base URL must be an HTTPS site origin.");
    }
    if (!options.email.trim() || !options.apiToken.trim()) {
      throw new Error("Jira email and API token are required.");
    }
    this.#origin = site.origin;
    this.trackerId = `jira:${site.origin}`;
    this.#authorization = `Basic ${Buffer.from(`${options.email.trim()}:${options.apiToken.trim()}`).toString("base64")}`;
    this.#fetch = options.fetch ?? fetch;
    this.#browseJql = options.browseJql?.trim() || "updated >= -30d ORDER BY updated DESC";
    this.#projectMappings = { ...options.projectMappings };
  }

  async listIssues(): Promise<IssueSnapshot[]> {
    return this.search(this.#browseJql);
  }

  async getIssue(issueId: string): Promise<IssueSnapshot | null> {
    if (!/^\d+$/.test(issueId)) return null;
    return this.readIssue(issueId);
  }

  async findIssue(issueKey: string): Promise<IssueSnapshot | null> {
    if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(issueKey)) return null;
    return this.readIssue(issueKey.toUpperCase());
  }

  async getFilter(filterId: string): Promise<AutoFilter | null> {
    const filter = await this.readFilter(filterId);
    return filter && { id: filter.id, name: filter.name };
  }

  async listFilterIssues(filterId: string): Promise<IssueSnapshot[]> {
    const filter = await this.readFilter(filterId);
    if (filter === null) throw new JiraReadError(404, "The saved Jira filter could not be found.");
    return this.search(filter.jql);
  }

  async listFilters(): Promise<AutoFilter[]> {
    const filters: AutoFilter[] = [];
    for (let startAt = 0;;) {
      const page = record(await this.get("filter/search", { startAt: String(startAt), maxResults: "50", orderBy: "name" }));
      if (!Array.isArray(page.values)) throw new JiraReadError(502, "Jira returned an invalid filter page.");
      for (const value of page.values) {
        const filter = record(value);
        filters.push({ id: requiredString(filter.id), name: requiredString(filter.name) });
      }
      if (page.isLast === true || page.values.length === 0) return filters;
      startAt += page.values.length;
    }
  }

  private async readFilter(filterId: string): Promise<(AutoFilter & { jql: string }) | null> {
    if (!/^\d+$/.test(filterId)) return null;
    const result = await this.get(`filter/${filterId}`, { expand: "jql" }, true);
    if (result === null) return null;
    const filter = record(result);
    return { id: requiredString(filter.id), name: requiredString(filter.name), jql: requiredString(filter.jql).trim() };
  }

  private async readIssue(identifier: string): Promise<IssueSnapshot | null> {
    const value = await this.get(`issue/${encodeURIComponent(identifier)}`, { fields: ISSUE_FIELDS }, true);
    return value === null ? null : this.snapshot(value);
  }

  private async search(jql: string): Promise<IssueSnapshot[]> {
    const issues = new Map<string, IssueSnapshot>();
    const tokens = new Set<string>();
    const params = { jql: orderedJql(jql), fields: ISSUE_FIELDS, maxResults: "100" };
    let nextPageToken: string | undefined;
    do {
      const page = record(await this.get("search/jql", nextPageToken ? { ...params, nextPageToken } : params));
      if (!Array.isArray(page.issues)) throw new JiraReadError(502, "Jira returned an invalid issue search page.");
      for (const value of page.issues) {
        const issue = this.snapshot(value);
        if (!issues.has(issue.issueId)) issues.set(issue.issueId, issue);
      }
      if (page.isLast === true || (page.isLast === undefined && !page.nextPageToken)) break;
      nextPageToken = requiredString(page.nextPageToken);
      if (tokens.has(nextPageToken)) throw new JiraReadError(502, "Jira repeated an issue search page.");
      tokens.add(nextPageToken);
    } while (nextPageToken);
    return [...issues.values()];
  }

  private snapshot(value: unknown): IssueSnapshot {
    const issue = record(value);
    const fields = record(issue.fields);
    const issueId = requiredString(issue.id);
    const issueKey = requiredString(issue.key);
    const title = requiredString(fields.summary);
    const projectKey = requiredString(record(fields.project).key);
    const status = requiredString(record(fields.status).name);
    const description = descriptionText(fields.description).trim();
    const mappedProjectId = Object.hasOwn(this.#projectMappings, projectKey)
      ? this.#projectMappings[projectKey] ?? null
      : null;
    return {
      trackerId: this.trackerId,
      issueId,
      issueKey,
      title,
      description,
      acceptanceCriteria: [],
      status,
      revision: hashCanonicalPayload({ issueKey, title, description, projectKey, status, mappedProjectId }),
      mappedProjectId,
    };
  }

  private async get(path: string, query: Record<string, string>, notFound = false): Promise<unknown> {
    const remaining = this.#backoffUntil - Date.now();
    if (remaining > 0) throw new JiraReadError(429, "Jira requests are temporarily paused. Try again after the current backoff.", remaining);
    const url = new URL(`/rest/api/3/${path}`, this.#origin);
    url.search = new URLSearchParams(query).toString();
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json", Authorization: this.#authorization },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw this.trackFailure(new JiraReadError(503, "Jira could not be reached."));
    }
    if (notFound && response.status === 404) return null;
    if (!response.ok) {
      throw this.trackFailure(new JiraReadError(response.status, `Jira returned HTTP ${response.status}.`, retryAfterMs(response.headers.get("Retry-After"))));
    }
    try {
      const data = await response.json();
      if (this.#backoffUntil <= Date.now()) this.#failureCount = 0;
      return data;
    } catch {
      throw this.trackFailure(new JiraReadError(502, "Jira returned an invalid JSON response."));
    }
  }

  private trackFailure(error: JiraReadError): JiraReadError {
    if (error.transient) {
      this.#failureCount++;
      const delay = Math.max(error.retryAfterMs ?? 0, 1_000 * 2 ** Math.min(this.#failureCount - 1, 6));
      this.#backoffUntil = Math.max(this.#backoffUntil, Date.now() + delay);
    }
    return error;
  }
}
