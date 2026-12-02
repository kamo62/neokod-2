import { expect, test } from "bun:test";
import { JiraCloudTracker } from "../../src/auto/jira.ts";

function issue(id: string, summary = `Synthetic ticket ${id}`) {
  return {
    id,
    key: `WORK-${id}`,
    fields: {
      summary, project: { key: "WORK" }, status: { name: "Ready" },
      description: {
        type: "doc", version: 1, content: [
          { type: "paragraph", content: [{ type: "text", text: "Implement a small change." }] },
          { type: "paragraph", content: [{ type: "text", text: "Validate the result." }] },
        ],
      },
    },
  };
}

test("Jira reads a saved filter through every enhanced search page and refreshes stable issue IDs", async () => {
  const seen: Array<{ url: URL; method?: string; redirect?: RequestRedirect; authorization: string | null }> = [];
  const tracker = new JiraCloudTracker({
    baseUrl: "https://fixture.atlassian.net", email: "fixture@example.invalid", apiToken: "mock-credential",
    projectMappings: { WORK: "repo-1" },
    fetch: async (input, request) => {
      const url = new URL(String(input));
      seen.push({ url, method: request?.method, redirect: request?.redirect, authorization: new Headers(request?.headers).get("authorization") });
      if (url.pathname === "/rest/api/3/filter/10000") {
        return Response.json({ id: "10000", name: "Ready work", jql: 'project = WORK AND text ~ "order by" ORDER BY priority DESC' });
      }
      if (url.pathname === "/rest/api/3/search/jql") {
        if (url.searchParams.get("nextPageToken") === "second") return Response.json({ isLast: true, issues: [issue("12"), issue("11")] });
        return Response.json({ isLast: false, nextPageToken: "second", issues: [issue("12")] });
      }
      if (url.pathname === "/rest/api/3/issue/12") return Response.json(issue("12", "Updated scope"));
      return new Response(null, { status: 404 });
    },
  });

  expect(await tracker.getFilter("10000")).toEqual({ id: "10000", name: "Ready work" });
  const search = await tracker.listFilterIssues("10000");
  expect(search.map((entry) => entry.issueId)).toEqual(["12", "11"]);
  expect(search[0]).toMatchObject({
    trackerId: "jira:https://fixture.atlassian.net", mappedProjectId: "repo-1",
    description: "Implement a small change.\nValidate the result.",
  });
  expect(seen.filter(({ url }) => url.pathname.endsWith("/search/jql")).map(({ url }) => url.searchParams.get("jql"))).toEqual([
    'project = WORK AND text ~ "order by" ORDER BY priority DESC, id ASC',
    'project = WORK AND text ~ "order by" ORDER BY priority DESC, id ASC',
  ]);
  const fresh = await tracker.getIssue("12");
  expect(fresh?.title).toBe("Updated scope");
  expect(fresh?.revision).not.toBe(search[0]?.revision);
  expect(await tracker.findIssue("WORK-11")).toBeNull();
  expect(seen.every(({ method, redirect, authorization }) => method === "GET" && redirect === "error" && authorization?.startsWith("Basic "))).toBe(true);
});

test("the Jira adapter reports rate-limit timing without including upstream body content", async () => {
  let requests = 0;
  const tracker = new JiraCloudTracker({
    baseUrl: "https://fixture.atlassian.net", email: "fixture@example.invalid", apiToken: "mock-credential",
    fetch: async () => {
      requests++;
      return new Response("opaque upstream detail", { status: 429, headers: { "Retry-After": "8" } });
    },
  });
  const result = await tracker.getIssue("12").catch((error: unknown) => error);
  expect(result).toMatchObject({ message: "Jira returned HTTP 429.", httpStatus: 429, retryAfterMs: 8_000, transient: true });
  await expect(tracker.listFilters()).rejects.toThrow("backoff");
  expect(requests).toBe(1);
});
