import type { AutoFilter, AutoIssueTracker } from "../auto/types.ts";
import type { IssueSnapshot } from "../engine/ports.ts";
import { hashCanonicalPayload } from "../shared/canonical.ts";

const FILTER: AutoFilter = { id: "1", name: "Fixture tickets ready for an agent" };

export class FixtureIssueTracker implements AutoIssueTracker {
  readonly trackerId = "fixture:neokod";
  private readonly issues: IssueSnapshot[];

  constructor(projectId: string) {
    this.issues = Array.from({ length: 10 }, (_, index) => {
      const issueId = String(index + 1);
      const issue = {
        trackerId: this.trackerId,
        issueId,
        issueKey: `DEMO-${issueId}`,
        title: `Update the fixture for ticket ${issueId}`,
        description: `Make a small, isolated fixture change for DEMO-${issueId}.`,
        acceptanceCriteria: ["Keep the baseline check passing."],
        status: index < 4 ? "Ready" : "Backlog",
        mappedProjectId: projectId,
        blockedReason: index === 3 ? "This fixture ticket intentionally requires operator input." : null,
      };
      return { ...issue, revision: hashCanonicalPayload(issue) };
    });
  }

  async listIssues(): Promise<IssueSnapshot[]> {
    return structuredClone(this.issues);
  }

  async getIssue(issueId: string): Promise<IssueSnapshot | null> {
    return structuredClone(this.issues.find((issue) => issue.issueId === issueId) ?? null);
  }

  async findIssue(issueKey: string): Promise<IssueSnapshot | null> {
    return structuredClone(this.issues.find((issue) => issue.issueKey === issueKey.toUpperCase()) ?? null);
  }

  async getFilter(id: string): Promise<AutoFilter | null> {
    return id === FILTER.id ? { ...FILTER } : null;
  }

  async listFilters(): Promise<AutoFilter[]> {
    return [{ ...FILTER }];
  }

  async listFilterIssues(id: string): Promise<IssueSnapshot[]> {
    return id === FILTER.id ? structuredClone(this.issues.filter((issue) => issue.status === "Ready")) : [];
  }
}
