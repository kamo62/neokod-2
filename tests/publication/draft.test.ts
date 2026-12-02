import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AzureDevOpsPublicationPort,
  DraftPublisher,
  GitHubPublicationPort,
  SqlitePublicationStore,
  type DraftPublicationRequest,
  type ObservedPullRequest,
  type PublicationIntent,
  type PublicationPort,
} from "../../src/publication/index.ts";

const request: DraftPublicationRequest = {
  runId: "run-1",
  attemptId: "attempt-1",
  owner: "test-owner",
  repo: "test-repo",
  baseBranch: "main",
  candidateCommit: "a".repeat(40),
  title: "Ship candidate",
  body: "Fixes fixture ticket DEMO-12.",
};

function observation(intent: PublicationIntent): ObservedPullRequest {
  return {
    number: 7,
    url: "https://github.com/test-owner/test-repo/pull/7",
    headCommit: intent.candidateCommit,
    headBranch: intent.headBranch,
    baseBranch: intent.baseBranch,
    headRepository: `${intent.owner}/${intent.repo}`,
    body: `${intent.body}\n\n${intent.marker}`,
    draft: true,
    state: "open",
  };
}

const approved = async () => null;

test("a lost acknowledgement reconciles the exact draft after database reopen without posting again", async () => {
  const directory = mkdtempSync(join(tmpdir(), "neokod-publication-"));
  const databasePath = join(directory, "state.sqlite");
  let remoteDraft: ObservedPullRequest | undefined;
  let reportDraft = false;
  let creates = 0;
  let pushes = 0;
  const port: PublicationPort = {
    async findPullRequests() { return reportDraft && remoteDraft ? [remoteDraft] : []; },
    async ensureBranch() { pushes += 1; },
    async createDraft(intent) {
      creates += 1;
      remoteDraft = observation(intent);
      throw new Error("connection lost after POST");
    },
  };
  try {
    {
      using db = new Database(databasePath);
      const publisher = new DraftPublisher(new SqlitePublicationStore(db), port);
      expect(await publisher.publish(request, approved)).toMatchObject({ status: "outcome_unknown" });
    }
    {
      using db = new Database(databasePath);
      const publisher = new DraftPublisher(new SqlitePublicationStore(db), port);
      expect(await publisher.publish(request, approved)).toMatchObject({ status: "outcome_unknown" });
      reportDraft = true;
      const reconciled = await publisher.reconcile(request.attemptId);
      expect(reconciled).toMatchObject({
        status: "published",
        pullRequest: { number: 7, headCommit: request.candidateCommit, draft: true },
      });
      reportDraft = false;
      expect(await publisher.publish(request, async () => "Issue changed")).toEqual(reconciled);
      expect(await publisher.publish({ ...request, candidateCommit: "b".repeat(40) }, approved))
        .toMatchObject({ status: "held", reason: expect.stringContaining("different publication details") });
    }
    expect({ pushes, creates }).toEqual({ pushes: 1, creates: 1 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed check blocks push and a stale issue after push blocks draft creation", async () => {
  using db = new Database(":memory:");
  let issueChanged = false;
  let pushes = 0;
  const publisher = new DraftPublisher(new SqlitePublicationStore(db), {
    async findPullRequests() { return []; },
    async ensureBranch() { pushes += 1; issueChanged = true; },
    async createDraft() { throw new Error("a held attempt must not open a PR"); },
  });
  expect(await publisher.publish(request, async () => "Required check failed")).toEqual({
    status: "held", reason: "Required check failed",
  });
  expect(pushes).toBe(0);
  expect(await publisher.publish(request, async () => issueChanged ? "Jira issue changed" : null)).toEqual({
    status: "held", reason: "Jira issue changed",
  });
  expect(pushes).toBe(1);
});

test("operator reconciliation requires a successful GitHub lookup before releasing an unknown attempt", async () => {
  using db = new Database(":memory:");
  let lookupsFail = false;
  let creates = 0;
  const publisher = new DraftPublisher(new SqlitePublicationStore(db), {
    async findPullRequests() {
      if (lookupsFail) throw new Error("GitHub unavailable");
      return [];
    },
    async ensureBranch() {},
    async createDraft() { creates++; throw new Error("Outcome unconfirmed"); },
  });
  expect(await publisher.publish(request, approved)).toMatchObject({ status: "outcome_unknown" });
  lookupsFail = true;
  expect(await publisher.reconcileAfterOperatorReview(request.attemptId)).toMatchObject({ status: "outcome_unknown" });
  lookupsFail = false;
  expect(await publisher.reconcileAfterOperatorReview(request.attemptId)).toMatchObject({ status: "held" });
  expect(creates).toBe(1);
});

test("a PR on the attempt branch with a different commit is held", async () => {
  using db = new Database(":memory:");
  const publisher = new DraftPublisher(new SqlitePublicationStore(db), {
    async findPullRequests(intent) {
      return [{ ...observation(intent), headCommit: "b".repeat(40) }];
    },
    async ensureBranch() { throw new Error("must not overwrite the conflicting branch"); },
    async createDraft() { throw new Error("must not open a second PR"); },
  });
  expect(await publisher.publish(request, approved)).toMatchObject({
    status: "held",
    reason: expect.stringContaining("conflicting identity or candidate evidence"),
  });
});

test("concurrent publication calls share one draft creation", async () => {
  using db = new Database(":memory:");
  const posting = Promise.withResolvers<void>();
  const allowAck = Promise.withResolvers<void>();
  let creates = 0;
  const port: PublicationPort = {
    async findPullRequests() { return []; },
    async ensureBranch() {},
    async createDraft(intent) {
      creates += 1;
      posting.resolve();
      await allowAck.promise;
      return observation(intent);
    },
  };
  const publisher = new DraftPublisher(new SqlitePublicationStore(db), port);
  const first = publisher.publish(request, approved);
  await posting.promise;
  try {
    expect(await publisher.publish(request, approved)).toMatchObject({ status: "outcome_unknown" });
  } finally {
    allowAck.resolve();
  }
  expect(await first).toMatchObject({ status: "published" });
  expect(creates).toBe(1);
});

async function withPublicationRepo(remoteUrl: string, run: (repo: string, remote: string, candidateCommit: string, git: (...args: string[]) => string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "neokod-publication-git-"));
  const repo = join(directory, "repo");
  const remote = join(directory, "remote.git");
  const git = (...args: string[]) => {
    const command = Bun.spawnSync(["git", ...args], { cwd: directory });
    if (command.exitCode !== 0) throw new Error(command.stderr.toString());
    return command.stdout.toString().trim();
  };
  try {
    git("init", "--initial-branch=main", repo);
    git("init", "--bare", remote);
    git("-C", repo, "config", "user.name", "Fixture");
    git("-C", repo, "config", "user.email", "fixture@example.test");
    git("-C", repo, "config", "protocol.https.allow", "never");
    git("-C", repo, "config", `url.${pathToFileURL(remote).href}.insteadOf`, remoteUrl);
    writeFileSync(join(repo, "change.txt"), "reviewed\n");
    git("-C", repo, "add", "change.txt");
    git("-C", repo, "commit", "-m", "Reviewed candidate");
    const candidateCommit = git("-C", repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "change.txt"), "unreviewed\n");
    git("-C", repo, "commit", "-am", "Unreviewed working HEAD");
    const head = git("-C", repo, "rev-parse", "HEAD");
    expect(head).not.toBe(candidateCommit);
    await run(repo, remote, candidateCommit, git);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("GitHub adapter pushes the reviewed commit instead of HEAD and posts a draft with the attempt marker", () =>
  withPublicationRepo("https://github.com/test-owner/test-repo.git", async (repo, remote, candidateCommit, git) => {
    const methods: string[] = [];
    let branch = "";
    let stubError: unknown;
    const mockRequest = async (url: string, init: RequestInit) => {
      const requestUrl = new URL(url);
      expect(requestUrl.origin).toBe("https://api.github.com");
      expect(requestUrl.pathname).toBe("/repos/test-owner/test-repo/pulls");
      methods.push(init.method!);
      if (init.method === "GET") {
        expect(requestUrl.searchParams.get("state")).toBe("all");
        expect(requestUrl.searchParams.get("head")).toMatch(/^test-owner:neokod\/attempt-/);
        return Response.json([]);
      }
      const body = JSON.parse(String(init.body));
      branch = body.head;
      expect(body.draft).toBe(true);
      expect(body.base).toBe("main");
      expect(body.body).toContain("<!-- neokod-publication:");
      expect(git("--git-dir", remote, "rev-parse", `refs/heads/${branch}`)).toBe(candidateCommit);
      return Response.json({
        number: 7,
        state: "open",
        draft: true,
        body: body.body,
        head: { ref: branch, sha: candidateCommit, repo: { full_name: "test-owner/test-repo" } },
        base: { ref: "main" },
      }, { status: 201 });
    };
    const fetchStub = (async (url: string, init: RequestInit) => {
      try {
        return await mockRequest(url, init);
      } catch (error) {
        stubError = error;
        throw error;
      }
    }) as typeof fetch;
    using db = new Database(":memory:");
    const publisher = new DraftPublisher(new SqlitePublicationStore(db), new GitHubPublicationPort({
      repositoryPath: repo, token: "fixture-only", fetch: fetchStub,
    }));
    const result = await publisher.publish({ ...request, candidateCommit }, approved);
    if (stubError) throw stubError;
    expect(result).toMatchObject({
      status: "published",
      pullRequest: { headCommit: candidateCommit, draft: true },
    });
    expect(methods).toEqual(["GET", "POST"]);
    expect(branch).toMatch(/^neokod\/attempt-/);
  }));

test("Azure DevOps publishes the exact candidate and reconciles a lost acknowledgement using the truncated description", () =>
  withPublicationRepo("https://dev.azure.com/test-owner/Dev%20Project/_git/test-repo", async (repo, remote, candidateCommit, git) => {
    let posts = 0;
    let visible = false;
    let observed: Record<string, unknown> | undefined;
    const methods: string[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe("https://dev.azure.com");
      expect(target.pathname).toBe("/test-owner/Dev%20Project/_apis/git/repositories/test-repo/pullrequests");
      expect(target.searchParams.get("api-version")).toBe("7.1");
      expect(new Headers(init.headers).get("authorization"))
        .toBe(`Basic ${Buffer.from(":fixture-only").toString("base64")}`);
      methods.push(init.method!);
      if (init.method === "GET") {
        expect(target.searchParams.get("searchCriteria.sourceRefName")).toMatch(/^refs\/heads\/neokod\/attempt-/);
        expect(target.searchParams.get("searchCriteria.status")).toBe("all");
        return Response.json({ value: visible && observed ? [observed] : [] });
      }
      const body = JSON.parse(String(init.body));
      expect(body.isDraft).toBe(true);
      expect(body.targetRefName).toBe("refs/heads/main");
      expect(git("--git-dir", remote, "rev-parse", body.sourceRefName)).toBe(candidateCommit);
      observed = {
        ...body, description: body.description.slice(0, 400), pullRequestId: 11,
        status: "active", lastMergeSourceCommit: { commitId: candidateCommit },
      };
      posts++;
      throw new Error("Response lost after Azure DevOps created the draft");
    }) as typeof fetch;
    using db = new Database(":memory:");
    const store = new SqlitePublicationStore(db);
    const makePublisher = () => new DraftPublisher(store, new AzureDevOpsPublicationPort({
      repositoryPath: repo, token: "fixture-only", fetch: fetchStub,
    }));
    expect(await makePublisher().publish({
      ...request, azureProject: "Dev Project", candidateCommit, body: "Long description. ".repeat(75),
    }, approved)).toMatchObject({ status: "outcome_unknown" });
    visible = true;
    expect(await makePublisher().reconcile(request.attemptId)).toMatchObject({
      status: "published",
      pullRequest: {
        number: 11, draft: true, headCommit: candidateCommit,
        url: "https://dev.azure.com/test-owner/Dev%20Project/_git/test-repo/pullrequest/11",
      },
    });
    expect(methods).toEqual(["GET", "POST", "GET", "GET"]);
    expect(posts).toBe(1);
  }));
