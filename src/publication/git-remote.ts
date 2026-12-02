import { PublicationPortError } from "./publisher.ts";

export class PublicationGitRemote {
  constructor(private readonly repositoryPath: string) {}

  async ensure(remote: string, ref: string, candidate: string): Promise<void> {
    const existing = await this.readBranch(remote, ref);
    if (existing === candidate) return;
    if (existing !== null) throw new PublicationPortError("The publication branch already points to a different commit.");

    const object = await this.git(["cat-file", "-t", candidate]);
    if (object.code !== 0 || object.stdout.trim() !== "commit") {
      throw new PublicationPortError("The reviewed candidate commit is unavailable in the local repository.");
    }

    // A missing-ref lease prevents replacing a branch if an actor creates it after inspection.
    await this.git([
      "push", "--no-verify", `--force-with-lease=${ref}:`, "--", remote, `${candidate}:${ref}`,
    ]);
    if (await this.readBranch(remote, ref) !== candidate) {
      throw new PublicationPortError("Could not confirm the exact candidate on the remote branch. Verify Git credentials and branch access.");
    }
  }

  async readBranch(remote: string, ref: string): Promise<string | null> {
    const result = await this.git(["ls-remote", "--exit-code", "--refs", "--", remote, ref]);
    if (result.code === 2) return null;
    const [commit, name] = result.stdout.trim().split("\t");
    if (result.code !== 0 || name !== ref || !commit || !/^[a-f\d]{40}$/.test(commit)) {
      throw new PublicationPortError("Could not verify the remote publication branch. Verify Git credentials and repository access.");
    }
    return commit;
  }

  private async git(args: string[]): Promise<{ code: number; stdout: string }> {
    const proc = Bun.spawn(["git", ...args], {
      cwd: this.repositoryPath,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => { proc.kill("SIGKILL"); }, 30_000);
    try {
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { code, stdout };
    } finally {
      clearTimeout(timer);
    }
  }
}
