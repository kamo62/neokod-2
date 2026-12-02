import { JiraCloudTracker } from "../auto/jira.ts";
import { AutoService } from "../auto/service.ts";
import type { NeokodEngine } from "../engine/engine.ts";
import { AutoEngine, type PublicationTarget } from "./auto-engine.ts";
import { FixtureIssueTracker } from "./auto-fixture.ts";
import { createAutoRoutes } from "./auto-http.ts";

export function configureAutoHost(engine: NeokodEngine, env: NodeJS.ProcessEnv = process.env) {
  const site = env.NEOKOD_JIRA_URL;
  const email = env.NEOKOD_JIRA_EMAIL;
  const token = env.NEOKOD_JIRA_API_TOKEN;
  if ([site, email, token].some(Boolean) && !(site && email && token)) {
    throw new Error("Set NEOKOD_JIRA_URL, NEOKOD_JIRA_EMAIL and NEOKOD_JIRA_API_TOKEN together.");
  }
  if (site && env.NEOKOD_AUTO_FIXTURE === "1") {
    throw new Error("Choose a live Jira connection or NEOKOD_AUTO_FIXTURE=1.");
  }
  const tracker = site && email && token ? new JiraCloudTracker({ baseUrl: site, email, apiToken: token })
    : env.NEOKOD_AUTO_FIXTURE === "1" ? new FixtureIssueTracker("proj-fixture") : null;

  const repository = env.NEOKOD_GITHUB_REPOSITORY?.match(/^([a-z\d][a-z\d-]*)\/([\w.-]+)$/i);
  const projectId = env.NEOKOD_GITHUB_PROJECT_ID;
  const githubToken = env.NEOKOD_GITHUB_TOKEN;
  const publication = site && repository && projectId && githubToken
    ? { owner: repository[1]!, repo: repository[2]!, projectId, token: githubToken } : undefined;
  if (!publication && [env.NEOKOD_GITHUB_REPOSITORY, projectId].some(Boolean)) {
    throw new Error("Draft publication requires live Jira and a host-configured GitHub repository, project ID and token.");
  }

  const azureRepository = env.NEOKOD_AZURE_DEVOPS_REPOSITORY?.match(/^([a-z\d][a-z\d-]*)\/([^/]+)\/([^/]+)$/i);
  const azureProjectId = env.NEOKOD_AZURE_DEVOPS_PROJECT_ID;
  const azureToken = env.NEOKOD_AZURE_DEVOPS_PAT;
  const azurePublication = site && azureRepository && azureProjectId && azureToken ? {
    owner: azureRepository[1]!, azureProject: azureRepository[2]!, repo: azureRepository[3]!, projectId: azureProjectId, token: azureToken,
  } : undefined;
  if (!azurePublication && [env.NEOKOD_AZURE_DEVOPS_REPOSITORY, azureProjectId].some(Boolean)) {
    throw new Error("Azure DevOps publication requires live Jira, an organisation/project/repository, project ID and PAT.");
  }
  const publications = [publication, azurePublication].filter((entry): entry is PublicationTarget => entry !== undefined);
  if (publication && azurePublication && publication.projectId === azurePublication.projectId) {
    throw new Error("Configure one publication destination per Neokod project.");
  }

  const admission = tracker ? new AutoEngine(engine, tracker, publications) : null;
  const service = tracker && admission ? new AutoService({
    store: engine.store,
    tracker,
    admission,
    validatePolicy: (policy) => admission.validate(policy),
    onEvent: (event) => engine.emitExternalEvent(event),
  }) : null;
  return {
    routes: createAutoRoutes({
      snapshot: () => engine.getSnapshot(),
      service,
      trackerLabel: site ? "Jira Cloud" : tracker ? "Fixture Jira" : "Jira",
      listFilters: tracker ? () => tracker.listFilters() : undefined,
      publicationProjects: new Set(publications.map((entry) => entry.projectId)),
      resolveUnknown: admission ? (threadId, commandId) => admission.resolveUnknown(threadId, commandId) : undefined,
    }),
    start() {
      admission?.start();
      service?.start();
    },
    async shutdown() {
      await service?.shutdown();
      await admission?.shutdown();
    },
  };
}
