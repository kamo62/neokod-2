import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ScriptedAcpAdapter } from "../adapters/acp-adapter.ts";
import { CodexAppServerAdapter } from "../adapters/codex-adapter.ts";
import { LocalGitManager } from "../adapters/git-manager.ts";
import { NeokodEngine } from "../engine/engine.ts";
import type { ProviderAdapter } from "../engine/ports.ts";
import { createHttpServer } from "./http.ts";
import { createScmRoutes } from "./scm-http.ts";
import { configureAutoHost } from "./auto-host.ts";

export async function startHostFromEnv(): Promise<void> {
  const autoEnv = { ...process.env };
  delete process.env.NEOKOD_JIRA_API_TOKEN;
  delete process.env.NEOKOD_GITHUB_TOKEN;
  delete process.env.NEOKOD_AZURE_DEVOPS_PAT;
  const dataDir = resolve(
    process.env.NEOKOD_DATA_DIR || join(process.cwd(), ".neokod-data"),
  );
  const port = Number.parseInt(process.env.NEOKOD_PORT || "4173", 10);
  const holdDispatch = process.env.NEOKOD_HOLD_DISPATCH === "1";
  const skipCodexProbe = process.env.NEOKOD_DISABLE_CODEX === "1";

  const envRoots = (process.env.NEOKOD_ALLOWED_REPO_ROOTS || "")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);

  // Default allowlist permits the host's dataDir and the operator's home directory
  const allowedRepoRoots =
    envRoots.length > 0 ? [dataDir, ...envRoots] : [dataDir, homedir()];

  const providers: ProviderAdapter[] = [];
  if (!skipCodexProbe) {
    providers.push(new CodexAppServerAdapter());
  }
  providers.push(
    new ScriptedAcpAdapter({
      peerStateDir: join(dataDir, "acp-sessions"),
      peerLogPath: process.env.NEOKOD_PEER_LOG_PATH || join(dataDir, "acp-peer.log.jsonl"),
      peerScriptPath: process.env.NEOKOD_PEER_SCRIPT_PATH || undefined,
    }),
  );

  const engine = new NeokodEngine({
    dataDir,
    allowedRepoRoots,
    git: new LocalGitManager(),
    providers,
    holdDispatch,
    hostVersion: "v0.1.0-local",
  });

  await engine.init();
  const auto = configureAutoHost(engine, autoEnv);
  const scm = createScmRoutes(engine, autoEnv);

  const host = createHttpServer({
    engine,
    port,
    webDistDir: process.env.NEOKOD_WEB_DIST_DIR || undefined,
    extraRoutes: async (request, url) => await scm(request, url) ?? await auto.routes(request, url),
  });
  auto.start();

  console.log(
    JSON.stringify({
      event: "host.ready",
      url: host.url,
      port: host.port,
      dataDir: engine.dataDir,
      providers: engine.getProviderStatuses().map((p) => ({
        id: p.id,
        kind: p.kind,
        available: p.available,
        authenticated: p.authenticated,
      })),
    }),
  );

  const shutdown = async () => {
    await host.stop();
    await auto.shutdown();
    await engine.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

if (import.meta.main) {
  await startHostFromEnv();
}
