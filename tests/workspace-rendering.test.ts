import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGitManager } from "../src/adapters/git-manager.ts";
import { renderMarkdown } from "../src/web/text.ts";

test("agent Markdown renders code and links without injecting HTML or loading images", () => {
  const html = renderMarkdown([
    "### Changes",
    "",
    "- Run the check",
    "",
    "```sh",
    "bun test",
    "```",
    "",
    '[Result](https://example.test/check?one=1&two=2) [Bad](javascript:alert%281%29)',
    "",
    '![Diagram](https://example.test/pixel.png) <img src=x onerror=alert(1)>',
  ].join("\n"));
  expect(html).toContain("<h3>Changes</h3>");
  expect(html).toContain('<pre><code class="language-sh">bun test');
  expect(html).toContain('href="https://example.test/check?one=1&amp;two=2"');
  expect(html).toContain("Diagram");
  expect(html).toContain("&lt;img");
  expect(html).not.toMatch(/<img|href="javascript:/i);
});

test("changed-file patches match Git paths with renames, tabs and Unicode", async () => {
  const repo = mkdtempSync(join(tmpdir(), "neokod-review-diff-"));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Neokod", "-c", "user.email=test@example.invalid", ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git(["init", "-b", "main"]);
    writeFileSync(join(repo, "old path.ts"), "rename only\n");
    writeFileSync(join(repo, "café.md"), "old text\n");
    git(["add", "."]);
    git(["commit", "-m", "Base"]);
    const base = git(["rev-parse", "HEAD"]);
    git(["mv", "old path.ts", "new path.ts"]);
    writeFileSync(join(repo, "café.md"), "new text\n");
    writeFileSync(join(repo, "a\tb.txt"), "untracked text\n");
    const diff = await new LocalGitManager().inspectWorktreeDiff(repo, base);
    const byPath = Object.fromEntries(diff.files.map((file) => [
      file.path,
      { file, patch: file.patchRange && diff.unifiedDiff.slice(...file.patchRange) },
    ]));
    expect(byPath["new path.ts"]).toMatchObject({ file: { status: "renamed" }, patch: expect.stringContaining("rename to new path.ts") });
    expect(byPath["café.md"]?.patch).toContain("-old text\n+new text");
    expect(byPath["a\tb.txt"]?.patch).toContain("+untracked text");
    expect(byPath["café.md"]?.patch).not.toContain("rename to");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
