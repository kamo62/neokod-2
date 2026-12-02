import { PublicationGitRemote } from "./git-remote.ts";
import { PublicationPortError, type ObservedPullRequest, type PublicationIntent, type PublicationPort } from "./publisher.ts";
import { scmRepositoryUrl } from "./repository.ts";

interface AzureOptions {
  token: string;
  repositoryPath: string;
  fetch?: typeof globalThis.fetch;
}

interface AzurePullRequest {
  pullRequestId?: number;
  status?: string;
  isDraft?: boolean;
  sourceRefName?: string;
  targetRefName?: string;
  description?: string;
  forkSource?: object;
  lastMergeSourceCommit?: { commitId?: string };
}

export class AzureDevOpsPublicationPort implements PublicationPort {
  private readonly git: PublicationGitRemote;
  private readonly fetch: typeof globalThis.fetch;

  constructor(private readonly options: AzureOptions) {
    this.git = new PublicationGitRemote(options.repositoryPath);
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  ensureBranch(intent: PublicationIntent): Promise<void> {
    return this.git.ensure(this.repositoryUrl(intent), `refs/heads/${intent.headBranch}`, intent.candidateCommit);
  }

  async findPullRequests(intent: PublicationIntent): Promise<ObservedPullRequest[]> {
    const result = await this.request(intent, {
      "searchCriteria.sourceRefName": `refs/heads/${intent.headBranch}`,
      "searchCriteria.status": "all",
      "$top": "2",
    });
    if (!result || typeof result !== "object" || !("value" in result) || !Array.isArray(result.value)) {
      throw new PublicationPortError("Azure DevOps returned an invalid pull request list.");
    }
    return Promise.all(result.value.map((row: AzurePullRequest) => this.observe(intent, row)));
  }

  async createDraft(intent: PublicationIntent): Promise<ObservedPullRequest> {
    const sourceRefName = `refs/heads/${intent.headBranch}`;
    if (await this.git.readBranch(this.repositoryUrl(intent), sourceRefName) !== intent.candidateCommit) {
      throw new PublicationPortError("The Azure DevOps branch changed before PR creation.");
    }
    const body = {
      sourceRefName,
      targetRefName: `refs/heads/${intent.baseBranch}`,
      title: intent.title,
      // The Azure PR list truncates the description after 400 characters.
      description: `${intent.marker}\n\n${intent.body}`,
      isDraft: true,
    };
    return this.observe(intent, await this.request(intent, {}, body) as AzurePullRequest);
  }

  private repositoryUrl(intent: PublicationIntent): string {
    if (!intent.azureProject) throw new PublicationPortError("The Azure DevOps intent is missing its project.");
    return scmRepositoryUrl(intent);
  }

  private async request(intent: PublicationIntent, query: Record<string, string>, body?: object): Promise<unknown> {
    const parts = [intent.owner, intent.azureProject ?? ""].map(encodeURIComponent);
    const params = new URLSearchParams({ ...query, "api-version": "7.1" });
    const url = `https://dev.azure.com/${parts.join("/")}/_apis/git/repositories/${encodeURIComponent(intent.repo)}/pullrequests?${params}`;
    if (!this.options.token.trim()) throw new PublicationPortError("A host Azure DevOps PAT is required.");
    const response = await this.fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(`:${this.options.token}`).toString("base64")}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new PublicationPortError(`Azure DevOps returned HTTP ${response.status}.`);
    return response.json();
  }

  private async observe(intent: PublicationIntent, row: AzurePullRequest): Promise<ObservedPullRequest> {
    if (!row || !Number.isSafeInteger(row.pullRequestId) || row.pullRequestId! < 1
      || !row.sourceRefName?.startsWith("refs/heads/") || !row.targetRefName?.startsWith("refs/heads/")
      || !["active", "completed", "abandoned"].includes(row.status ?? "")) {
      throw new PublicationPortError("Azure DevOps returned incomplete pull request identity.");
    }
    const expectedRef = `refs/heads/${intent.headBranch}`;
    const head = !row.forkSource && row.sourceRefName === expectedRef
      ? await this.git.readBranch(this.repositoryUrl(intent), expectedRef) : null;
    if (!head || (row.lastMergeSourceCommit?.commitId && row.lastMergeSourceCommit.commitId !== head)) {
      throw new PublicationPortError("Azure DevOps has not confirmed the pull request source commit.");
    }
    return {
      number: row.pullRequestId!,
      url: `${this.repositoryUrl(intent)}/pullrequest/${row.pullRequestId}`,
      draft: row.isDraft === true,
      state: row.status === "active" ? "open" : "closed",
      headCommit: head,
      headBranch: row.sourceRefName.slice("refs/heads/".length),
      baseBranch: row.targetRefName.slice("refs/heads/".length),
      headRepository: `${intent.owner}/${intent.repo}`,
      body: row.description ?? null,
    };
  }
}
