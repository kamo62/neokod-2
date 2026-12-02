import { PublicationGitRemote } from "./git-remote.ts";
import {
  PublicationPortError,
  type ObservedPullRequest,
  type PublicationIntent,
  type PublicationPort,
} from "./publisher.ts";

interface GitHubPublicationOptions {
  // The caller retrieves this from host-owned configuration and keeps it out of stored intents.
  token: string;
  repositoryPath: string;
  fetch?: typeof globalThis.fetch;
}

interface GitHubPullRequest {
  number?: number;
  draft?: boolean;
  state?: string;
  body?: string | null;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string };
}

export class GitHubPublicationPort implements PublicationPort {
  private readonly fetch: typeof globalThis.fetch;

  private readonly gitRemote: PublicationGitRemote;

  constructor(private readonly options: GitHubPublicationOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.gitRemote = new PublicationGitRemote(options.repositoryPath);
  }

  ensureBranch(intent: PublicationIntent): Promise<void> {
    return this.gitRemote.ensure(this.remote(intent), `refs/heads/${intent.headBranch}`, intent.candidateCommit);
  }

  async findPullRequests(intent: PublicationIntent): Promise<ObservedPullRequest[]> {
    const query = new URLSearchParams({
      state: "all",
      head: `${intent.owner}:${intent.headBranch}`,
      per_page: "2",
    });
    const data = await this.request(`${this.apiPath(intent)}?${query}`);
    if (!Array.isArray(data)) throw new PublicationPortError("GitHub returned an unexpected pull request list.");
    return data.map((item) => this.parsePullRequest(intent, item));
  }

  async createDraft(intent: PublicationIntent): Promise<ObservedPullRequest> {
    if (await this.gitRemote.readBranch(this.remote(intent), `refs/heads/${intent.headBranch}`) !== intent.candidateCommit) {
      throw new PublicationPortError("The publication branch changed before GitHub PR creation.");
    }
    const data = await this.request(this.apiPath(intent), {
      title: intent.title,
      head: intent.headBranch,
      base: intent.baseBranch,
      body: `${intent.body}\n\n${intent.marker}`,
      draft: true,
    });
    return this.parsePullRequest(intent, data);
  }

  private remote(intent: PublicationIntent): string {
    return `https://github.com/${intent.owner}/${intent.repo}.git`;
  }

  private apiPath(intent: PublicationIntent): string {
    return `/repos/${encodeURIComponent(intent.owner)}/${encodeURIComponent(intent.repo)}/pulls`;
  }

  private async request(path: string, body?: Record<string, unknown>): Promise<unknown> {
    if (!this.options.token.trim()) throw new PublicationPortError("A host GitHub API credential is required to publish a draft PR.");
    const response = await this.fetch(`https://api.github.com${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.options.token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new PublicationPortError(`GitHub returned HTTP ${response.status} for the PR request.`);
    return response.json();
  }

  private parsePullRequest(intent: PublicationIntent, data: unknown): ObservedPullRequest {
    const row = data as GitHubPullRequest | null;
    if (!row || typeof row.number !== "number" || !Number.isSafeInteger(row.number) || row.number < 1
      || typeof row.draft !== "boolean" || (row.state !== "open" && row.state !== "closed")
      || typeof row.head?.ref !== "string" || typeof row.head?.sha !== "string" || typeof row.base?.ref !== "string"
      || (row.body != null && typeof row.body !== "string")
      || (row.head.repo != null && typeof row.head.repo.full_name !== "string")) {
      throw new PublicationPortError("GitHub returned incomplete pull request identity.");
    }
    return {
      number: row.number,
      url: `https://github.com/${intent.owner}/${intent.repo}/pull/${row.number}`,
      headCommit: row.head.sha,
      headBranch: row.head.ref,
      headRepository: row.head.repo?.full_name ?? null,
      baseBranch: row.base.ref,
      body: row.body ?? null,
      draft: row.draft,
      state: row.state,
    };
  }

}
