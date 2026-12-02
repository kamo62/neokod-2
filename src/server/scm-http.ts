import type { NeokodEngine } from "../engine/engine.ts";
import { EngineError } from "../engine/store.ts";
import { SqlitePublicationStore } from "../publication/publisher.ts";
import { parseScmRemote, scmRepositoryUrl } from "../publication/repository.ts";

interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  headCommit: string | null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function summaries(data: unknown, webUrl: string, azure: boolean): PullRequestSummary[] {
  const rows = azure ? object(data).value : data;
  if (!Array.isArray(rows)) throw new EngineError("SCM_RESPONSE_INVALID", 502, "The SCM provider returned an invalid PR list.");
  return rows.flatMap((entry: unknown) => {
    const row = object(entry);
    const number = azure ? row.pullRequestId : row.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || typeof row.title !== "string") return [];
    const source = azure ? row.sourceRefName : object(row.head).ref;
    const target = azure ? row.targetRefName : object(row.base).ref;
    const headCommit = azure ? object(row.lastMergeSourceCommit).commitId : object(row.head).sha;
    return [{
      number, title: row.title,
      url: `${webUrl}/${azure ? "pullrequest" : "pull"}/${number}`,
      draft: azure ? row.isDraft === true : row.draft === true,
      sourceBranch: typeof source === "string" ? source.replace(/^refs\/heads\//, "") : "",
      targetBranch: typeof target === "string" ? target.replace(/^refs\/heads\//, "") : "",
      headCommit: typeof headCommit === "string" && /^[\da-f]{40,64}$/i.test(headCommit) ? headCommit.toLowerCase() : null,
    }];
  });
}

export function createScmRoutes(engine: NeokodEngine, env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch) {
  // Capture host credentials once, after they have been removed from the process environment.
  const githubToken = env.NEOKOD_GITHUB_TOKEN;
  const azureToken = env.NEOKOD_AZURE_DEVOPS_PAT;
  const publications = new SqlitePublicationStore(engine.store.db);
  return async (request: Request, url: URL): Promise<Response | null> => {
    const route = /^\/api\/projects\/([^/]+)\/scm$/.exec(url.pathname);
    if (!route || request.method !== "GET") return null;
    const project = engine.store.getProject(route[1]!);
    if (!project) throw new EngineError("PROJECT_NOT_FOUND", 404, "Project could not be found.");

    const child = Bun.spawn(["git", "config", "--local", "--get", "remote.origin.url"], {
      cwd: project.repoPath, stdout: "pipe", stderr: "ignore",
    });
    const [code, remote] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const repository = code === 0 ? parseScmRemote(remote.trim()) : null;
    const json = (value: unknown) => Response.json(value, { headers: { "Cache-Control": "no-store" } });
    if (!repository) return json({ repository: null, pullRequests: [], reason: "No supported GitHub or Azure DevOps origin was found." });
    const repositoryUrl = scmRepositoryUrl(repository);
    const azure = repository.azureProject !== undefined;
    const token = (azure ? azureToken : githubToken)?.trim();
    if (!token && azure) return json({ repository, repositoryUrl, pullRequests: [], reason: "Configure a host Azure DevOps PAT to list pull requests." });
    const { owner, repo, azureProject } = repository;
    const apiUrl = azure
      ? `https://dev.azure.com/${encodeURIComponent(owner)}/${encodeURIComponent(azureProject!)}/_apis/git/repositories/${encodeURIComponent(repo)}/pullrequests?searchCriteria.status=active&%24top=30&api-version=7.1`
      : `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=30`;
    const auth = token ? (azure ? `Basic ${Buffer.from(`:${token}`).toString("base64")}` : `Bearer ${token}`) : undefined;
    let response: Response;
    try {
      response = await fetcher(apiUrl, {
        headers: { Accept: "application/json", ...(auth ? { Authorization: auth } : {}) },
        redirect: "error", signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new EngineError("SCM_UNAVAILABLE", 502, "The SCM provider could not be reached.");
    }
    if (!response.ok) throw new EngineError("SCM_UNAVAILABLE", 502, `The SCM provider returned HTTP ${response.status}. Check the repository and host credentials.`);
    const data: unknown = await response.json().catch(() => null);
    const pullRequests = summaries(data, repositoryUrl, azure).map((pr) => {
      const recorded = publications.findPublishedThread(pr.url);
      if (!recorded || engine.store.getThread(recorded.threadId)?.projectId !== project.id) return pr;
      return { ...pr, threadId: recorded.threadId, reviewedHeadMatches: pr.headCommit === null ? null : pr.headCommit === recorded.headCommit };
    });
    return json({ repository, repositoryUrl, pullRequests });
  };
}
