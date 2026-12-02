import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type {
  CandidateCommitResult,
  CheckExecutionOutput,
  CreatedWorktree,
  DetachedCheckout,
  GitPort,
  ValidatedLocalRepo,
} from "../engine/ports.ts";
import { EngineError } from "../engine/store.ts";
import { sha256Hex } from "../shared/canonical.ts";
import type {
  CheckPreset,
  CheckPresetId,
  DiffFileEntry,
  WorktreeDiffSnapshot,
} from "../shared/types.ts";

const CHECK_PRESETS: Record<CheckPresetId, CheckPreset> = {
  "bun-test": {
    id: "bun-test",
    label: "bun test",
    command: ["bun", "test"],
    description: "Run repository unit tests with Bun",
  },
  "npm-test": {
    id: "npm-test",
    label: "npm test",
    command: ["npm", "test"],
    description: "Run repository test script with npm",
  },
  "git-status": {
    id: "git-status",
    label: "git diff --check",
    command: ["git", "diff", "--check"],
    description: "Verify whitespace and conflict markers with Git",
  },
  none: {
    id: "none",
    label: "No check configured",
    command: [],
    description: "Skip automated repository checks",
  },
};

interface CmdResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

async function execCommand(
  argv: string[],
  cwd: string,
  timeoutMs = 30_000,
): Promise<CmdResult> {
  const started = Date.now();
  const proc = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore if already exited
    }
  }, timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  return {
    exitCode: timedOut ? 124 : exitCode,
    stdout,
    stderr: timedOut ? `${stderr}\nCommand timed out after ${timeoutMs}ms.` : stderr,
    durationMs: Date.now() - started,
  };
}

async function git(args: string[], cwd: string): Promise<CmdResult> {
  return execCommand(["git", ...args], cwd);
}

function isWithinAllowedRoots(targetRealPath: string, allowedRoots: string[]): boolean {
  for (const rawRoot of allowedRoots) {
    if (!existsSync(rawRoot)) continue;
    const rootReal = realpathSync(rawRoot);
    if (
      targetRealPath === rootReal ||
      targetRealPath.startsWith(rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export class LocalGitManager implements GitPort {
  getCheckPresets(): CheckPreset[] {
    return Object.values(CHECK_PRESETS);
  }

  getCheckPreset(id: CheckPresetId): CheckPreset {
    const preset = CHECK_PRESETS[id];
    if (!preset) {
      throw new EngineError("INVALID_CHECK_PRESET", 400, `Unknown check preset "${id}".`);
    }
    return preset;
  }

  async bootstrapFixtureRepo(repoPath: string): Promise<ValidatedLocalRepo> {
    const absPath = resolve(repoPath);
    mkdirSync(absPath, { recursive: true });

    const alreadyGit = existsSync(join(absPath, ".git"));
    if (!alreadyGit) {
      const initRes = await git(["init", "-b", "main"], absPath);
      if (initRes.exitCode !== 0) {
        // Fallback for older git versions without -b
        const fallback = await git(["init"], absPath);
        if (fallback.exitCode !== 0) {
          throw new EngineError("GIT_INIT_FAILED", 500, `Failed to init fixture repo: ${fallback.stderr}`);
        }
        await git(["symbolic-ref", "HEAD", "refs/heads/main"], absPath);
      }

      await git(["config", "user.name", "Neokod Fixture"], absPath);
      await git(["config", "user.email", "fixture@neokod.local"], absPath);

      mkdirSync(join(absPath, "src"), { recursive: true });
      mkdirSync(join(absPath, "tests"), { recursive: true });

      writeFileSync(
        join(absPath, "package.json"),
        JSON.stringify(
          {
            name: "neokod-fixture-app",
            version: "0.1.0",
            private: true,
            type: "module",
            scripts: {
              test: "bun test",
            },
          },
          null,
          2,
        ) + "\n",
      );

      writeFileSync(
        join(absPath, "README.md"),
        [
          "# Neokod Fixture App",
          "",
          "Sample local Git repository provisioned by Neokod v2 for testing prompt-driven Threads in isolated Git worktrees.",
          "",
          "Run checks with `bun test`.",
          "",
        ].join("\n"),
      );

      writeFileSync(
        join(absPath, "src", "greeter.ts"),
        [
          "export function greet(name: string): string {",
          '  const clean = name.trim() || "world";',
          "  return `Hello, ${clean}!`;",
          "}",
          "",
          "export function formatBanner(title: string): string {",
          "  return `[Neokod Fixture] ${title.trim()}`;",
          "}",
          "",
        ].join("\n"),
      );

      writeFileSync(
        join(absPath, "tests", "greeter.test.ts"),
        [
          'import { describe, expect, test } from "bun:test";',
          'import { formatBanner, greet } from "../src/greeter.ts";',
          "",
          'describe("greeter", () => {',
          '  test("greets a named person", () => {',
          '    expect(greet("Neokod")).toBe("Hello, Neokod!");',
          "  });",
          "",
          '  test("falls back to world for blank names", () => {',
          '    expect(greet("   ")).toBe("Hello, world!");',
          "  });",
          "",
          '  test("formats a banner", () => {',
          '    expect(formatBanner("Ready")).toBe("[Neokod Fixture] Ready");',
          "  });",
          "});",
          "",
        ].join("\n"),
      );

      await git(["add", "."], absPath);
      const commitRes = await git(
        ["commit", "-m", "chore: initial fixture baseline"],
        absPath,
      );
      if (commitRes.exitCode !== 0) {
        throw new EngineError(
          "GIT_COMMIT_FAILED",
          500,
          `Failed to commit fixture baseline: ${commitRes.stderr}`,
        );
      }
    }

    const headRes = await git(["rev-parse", "HEAD"], absPath);
    const branchRes = await git(["symbolic-ref", "--short", "HEAD"], absPath);
    return {
      repoPath: realpathSync(absPath),
      defaultBranch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : "main",
      headCommit: headRes.stdout.trim(),
    };
  }

  async validateLocalRepo(
    repoPath: string,
    allowedRoots: string[],
  ): Promise<ValidatedLocalRepo> {
    const trimmed = repoPath.trim();
    if (!trimmed || !trimmed.startsWith("/")) {
      throw new EngineError(
        "INVALID_REPO_PATH",
        400,
        "Repository path must be an absolute local filesystem path.",
      );
    }
    if (!existsSync(trimmed)) {
      throw new EngineError(
        "REPO_NOT_FOUND",
        400,
        `Local path does not exist: ${trimmed}`,
      );
    }

    const real = realpathSync(trimmed);
    if (!isWithinAllowedRoots(real, allowedRoots)) {
      throw new EngineError(
        "REPO_OUTSIDE_ALLOWLIST",
        403,
        "Repository path is outside the host-configured allowed roots.",
        { allowedRoots },
      );
    }

    const inside = await git(["rev-parse", "--is-inside-work-tree"], real);
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
      throw new EngineError(
        "NOT_A_GIT_REPO",
        400,
        `Path is not a Git repository: ${real}`,
      );
    }

    const topLevel = await git(["rev-parse", "--show-toplevel"], real);
    const canonicalRepo = topLevel.exitCode === 0 ? realpathSync(topLevel.stdout.trim()) : real;
    if (!isWithinAllowedRoots(canonicalRepo, allowedRoots)) {
      throw new EngineError(
        "REPO_OUTSIDE_ALLOWLIST",
        403,
        "Git repository root is outside the host-configured allowed roots.",
      );
    }

    const head = await git(["rev-parse", "HEAD"], canonicalRepo);
    if (head.exitCode !== 0 || !head.stdout.trim()) {
      throw new EngineError(
        "REPO_NO_COMMITS",
        400,
        "Git repository must have at least one commit before creating a thread worktree.",
      );
    }

    const branch = await git(["symbolic-ref", "--short", "HEAD"], canonicalRepo);
    return {
      repoPath: canonicalRepo,
      defaultBranch: branch.exitCode === 0 && branch.stdout.trim() ? branch.stdout.trim() : "HEAD",
      headCommit: head.stdout.trim(),
    };
  }

  async createWorktree(
    repoPath: string,
    worktreesRoot: string,
    threadId: string,
    targetBranch?: string,
  ): Promise<CreatedWorktree> {
    mkdirSync(worktreesRoot, { recursive: true });

    const baseRef = targetBranch ? `refs/heads/${targetBranch}` : "HEAD";
    const headRes = await git(["rev-parse", "--verify", `${baseRef}^{commit}`], repoPath);
    if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
      throw new EngineError(
        "GIT_HEAD_FAILED",
        500,
        `Unable to resolve HEAD commit for ${repoPath}: ${headRes.stderr}`,
      );
    }
    const baseCommit = headRes.stdout.trim();
    const safeId = threadId.replace(/[^a-zA-Z0-9_-]/g, "");
    const worktreePath = join(realpathSync(worktreesRoot), safeId);
    const worktreeBranch = `neokod/${safeId}`;

    const addRes = await git(
      ["worktree", "add", "-b", worktreeBranch, worktreePath, baseCommit],
      repoPath,
    );
    if (addRes.exitCode !== 0) {
      throw new EngineError(
        "GIT_WORKTREE_FAILED",
        500,
        `Failed to create Git worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
      );
    }

    return {
      baseCommit,
      worktreePath: realpathSync(worktreePath),
      worktreeBranch,
    };
  }

  async commitCandidate(
    worktreePath: string,
    message: string,
    baseCommit: string,
  ): Promise<CandidateCommitResult> {
    const statusRes = await git(["status", "--porcelain=v1"], worktreePath);
    if (statusRes.exitCode !== 0) {
      throw new EngineError(
        "GIT_STATUS_FAILED",
        500,
        `Failed to inspect worktree status: ${statusRes.stderr}`,
      );
    }

    if (statusRes.stdout.trim().length > 0) {
      const addRes = await git(["add", "-A"], worktreePath);
      if (addRes.exitCode !== 0) {
        throw new EngineError(
          "GIT_ADD_FAILED",
          500,
          `Failed to stage candidate changes: ${addRes.stderr}`,
        );
      }

      const nameRes = await git(["config", "--get", "user.name"], worktreePath);
      const emailRes = await git(["config", "--get", "user.email"], worktreePath);
      const commitArgs = [
        ...(nameRes.exitCode !== 0 ? ["-c", "user.name=Neokod Agent"] : []),
        ...(emailRes.exitCode !== 0 ? ["-c", "user.email=agent@neokod.local"] : []),
        "commit",
        "-m",
        message.trim() || "chore: neokod candidate commit",
      ];
      const commitRes = await git(commitArgs, worktreePath);
      if (commitRes.exitCode !== 0) {
        throw new EngineError(
          "GIT_COMMIT_FAILED",
          500,
          `Failed to create candidate commit: ${commitRes.stderr || commitRes.stdout}`,
        );
      }
    }

    const headRes = await git(["rev-parse", "HEAD"], worktreePath);
    if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
      throw new EngineError(
        "GIT_HEAD_FAILED",
        500,
        `Unable to resolve candidate HEAD commit: ${headRes.stderr}`,
      );
    }
    const candidateCommit = headRes.stdout.trim();
    const diff = await this.inspectWorktreeDiff(worktreePath, baseCommit);

    return {
      baseCommit,
      candidateCommit,
      diff,
    };
  }

  async createDetachedCheckout(
    repoPath: string,
    checkoutsRoot: string,
    commitSha: string,
    label: string,
  ): Promise<DetachedCheckout> {
    mkdirSync(checkoutsRoot, { recursive: true });
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "review";
    const uniqueName = `${safeLabel}-${crypto.randomUUID().slice(0, 8)}`;
    const checkoutPath = join(realpathSync(checkoutsRoot), uniqueName);

    const addRes = await git(
      ["worktree", "add", "--detach", checkoutPath, commitSha],
      repoPath,
    );
    if (addRes.exitCode !== 0) {
      throw new EngineError(
        "GIT_DETACHED_CHECKOUT_FAILED",
        500,
        `Failed to create detached checkout for ${commitSha}: ${addRes.stderr || addRes.stdout}`,
      );
    }

    const realCheckout = realpathSync(checkoutPath);
    return {
      path: realCheckout,
      commitSha,
      cleanup: async () => {
        await git(["worktree", "remove", "--force", realCheckout], repoPath);
        if (existsSync(realCheckout)) {
          rmSync(realCheckout, { recursive: true, force: true });
        }
      },
    };
  }

  async inspectWorktreeDiff(
    worktreePath: string,
    baseCommit: string,
  ): Promise<WorktreeDiffSnapshot> {
    const capturedAt = new Date().toISOString();
    if (!existsSync(worktreePath)) {
      return {
        baseCommit,
        headCommit: baseCommit,
        dirty: false,
        files: [],
        unifiedDiff: "",
        fingerprint: sha256Hex(`${baseCommit}\nmissing`),
        capturedAt,
      };
    }

    const [headRes, statusRes, nameStatusRes, numstatRes, diffRes, untrackedRes] =
      await Promise.all([
        git(["rev-parse", "HEAD"], worktreePath),
        git(["status", "--porcelain=v1"], worktreePath),
        git(["diff", "--no-ext-diff", "--name-status", "-z", baseCommit], worktreePath),
        git(["diff", "--no-ext-diff", "--numstat", "-z", baseCommit], worktreePath),
        git(["diff", "--no-ext-diff", baseCommit], worktreePath),
        git(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath),
      ]);

    const headCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : baseCommit;
    const dirty = statusRes.stdout.trim().length > 0;

    const statusByPath = new Map<string, DiffFileEntry["status"]>();
    const nameStatus = nameStatusRes.stdout.split("\0");
    for (let i = 0; i < nameStatus.length; i++) {
      const code = nameStatus[i]!;
      if (!code) continue;
      if (/^[RC]/.test(code)) i++; // Skip the original path in rename and copy records.
      const filePath = nameStatus[++i];
      if (!filePath) continue;
      if (code.startsWith("A")) statusByPath.set(filePath, "added");
      else if (code.startsWith("D")) statusByPath.set(filePath, "deleted");
      else if (code.startsWith("R")) statusByPath.set(filePath, "renamed");
      else statusByPath.set(filePath, "modified");
    }

    const files: DiffFileEntry[] = [];
    const numstat = numstatRes.stdout.split("\0");
    const patch = diffRes.stdout.trimEnd();
    const patchStarts = [...patch.matchAll(/^diff --git /gm)].map(({ index }) => index);
    for (let i = 0; i < numstat.length; i++) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(numstat[i]!);
      if (!match) continue;
      const filePath = match[3] || numstat[i += 2]!; // An empty path introduces two rename paths.
      files.push({
        path: filePath,
        status: statusByPath.get(filePath) ?? "modified",
        additions: Number(match[1]) || 0,
        deletions: Number(match[2]) || 0,
      });
    }
    // Git emits the tracked patch and numstat in the same order for this comparison.
    if (patchStarts.length === files.length) {
      files.forEach((file, index) => {
        file.patchRange = [patchStarts[index]!, patchStarts[index + 1] ?? patch.length];
      });
    }

    const diffSections = patch ? [patch] : [];
    let offset = patch.length;

    // Include untracked files cleanly without modifying the git index
    for (const relPath of untrackedRes.stdout.split("\0")) {
      if (!relPath) continue;
      const absFile = join(worktreePath, relPath);
      if (!existsSync(absFile)) continue;
      try {
        const content = readFileSync(absFile, "utf8");
        const lines = content.length === 0 ? [] : content.replace(/\n$/, "").split("\n");
        const header = [
          `diff --git a/${relPath} b/${relPath}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
        ].join("\n");
        if (diffSections.length) offset += 2;
        files.push({
          path: relPath,
          status: "untracked",
          additions: lines.length,
          deletions: 0,
          patchRange: [offset, offset + header.length],
        });
        offset += header.length;
        diffSections.push(header);
      } catch {
        // Binary or unreadable file: record metadata only
        files.push({
          path: relPath,
          status: "untracked",
          additions: 0,
          deletions: 0,
        });
      }
    }

    const unifiedDiff = diffSections.join("\n\n");
    const fingerprint = sha256Hex(`${headCommit}\n${unifiedDiff}`);

    return {
      baseCommit,
      headCommit,
      dirty,
      files,
      unifiedDiff,
      fingerprint,
      capturedAt,
    };
  }

  async runNamedCheck(
    worktreePath: string,
    preset: CheckPreset,
    baseCommit: string,
  ): Promise<CheckExecutionOutput> {
    const diffBefore = await this.inspectWorktreeDiff(worktreePath, baseCommit);

    if (preset.command.length === 0) {
      return {
        commandLabel: preset.label,
        baseCommit,
        headCommit: diffBefore.headCommit,
        worktreeFingerprint: diffBefore.fingerprint,
        passed: true,
        exitCode: 0,
        stdout: "No automated check configured for this project.",
        stderr: "",
        durationMs: 0,
      };
    }

    const command = preset.id === "git-status" ? [...preset.command, baseCommit, "--"] : preset.command;
    const result = await execCommand(command, worktreePath, 30_000);
    const diffAfter = await this.inspectWorktreeDiff(worktreePath, baseCommit);
    const changed = diffBefore.fingerprint !== diffAfter.fingerprint;
    return {
      commandLabel: preset.label,
      baseCommit,
      headCommit: diffBefore.headCommit,
      worktreeFingerprint: diffBefore.fingerprint,
      passed: result.exitCode === 0 && !changed,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: changed ? `${result.stderr}\nThe worktree changed during the check. Run it again against the current candidate.` : result.stderr,
      durationMs: result.durationMs,
    };
  }
}
