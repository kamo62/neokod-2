import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const distDir = resolve(rootDir, "dist");
const webOutDir = resolve(distDir, "web");
const assetsOutDir = resolve(webOutDir, "assets");
const serverOutDir = resolve(distDir, "server");
const peersOutDir = resolve(distDir, "peers");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(assetsOutDir, { recursive: true });
mkdirSync(serverOutDir, { recursive: true });
mkdirSync(peersOutDir, { recursive: true });

// 1. Build browser workspace bundle
const webBuild = await Bun.build({
  entrypoints: [resolve(rootDir, "src/web/app.ts")],
  outdir: assetsOutDir,
  target: "browser",
  format: "esm",
  minify: false,
  sourcemap: "linked",
});
if (!webBuild.success) {
  console.error("Web build failed:", webBuild.logs);
  process.exit(1);
}

copyFileSync(resolve(rootDir, "src/web/index.html"), resolve(webOutDir, "index.html"));
copyFileSync(resolve(rootDir, "src/web/styles.css"), resolve(assetsOutDir, "styles.css"));
copyFileSync(resolve(rootDir, "src/auto/ui/styles.css"), resolve(assetsOutDir, "auto-mode.css"));

// 2. Build server entrypoint
const serverBuild = await Bun.build({
  entrypoints: [resolve(rootDir, "src/server/main.ts")],
  outdir: serverOutDir,
  target: "bun",
  format: "esm",
  sourcemap: "linked",
});
if (!serverBuild.success) {
  console.error("Server build failed:", serverBuild.logs);
  process.exit(1);
}

// 3. Build scripted ACP peer entrypoint so `dist/server/main.js` can spawn `dist/peers/scripted-acp-peer.js`
const peerBuild = await Bun.build({
  entrypoints: [resolve(rootDir, "src/peers/scripted-acp-peer.ts")],
  outdir: peersOutDir,
  target: "bun",
  format: "esm",
  sourcemap: "linked",
});
if (!peerBuild.success) {
  console.error("Peer build failed:", peerBuild.logs);
  process.exit(1);
}

console.log("Build completed cleanly:", {
  web: webOutDir,
  server: resolve(serverOutDir, "main.js"),
  peer: resolve(peersOutDir, "scripted-acp-peer.js"),
});
