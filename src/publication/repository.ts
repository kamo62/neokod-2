export interface ScmRepository {
  owner: string;
  repo: string;
  azureProject?: string;
}

export function parseScmRemote(remote: string): ScmRepository | null {
  const scp = /^(?:git@)?(github\.com|ssh\.dev\.azure\.com):(.+)$/i.exec(remote);
  let hostname: string;
  let pathname: string;
  try {
    if (scp) {
      hostname = scp[1]!.toLowerCase();
      pathname = scp[2]!;
    } else {
      const url = new URL(remote);
      if (!["https:", "ssh:"].includes(url.protocol) || url.port) return null;
      hostname = url.hostname.toLowerCase();
      pathname = url.pathname.replace(/^\//, "");
    }
    const parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
    if (parts.some((part) => !part || /^\.+$/.test(part) || /[\\/\x00-\x1f?#]/.test(part))) return null;
    if (hostname === "github.com" && parts.length === 2) {
      const repo = parts[1]!.replace(/\.git$/i, "");
      return /^[a-z\d][a-z\d-]*$/i.test(parts[0]!) && /^[\w.-]+$/.test(repo) && !/^\.+$/.test(repo)
        ? { owner: parts[0]!, repo } : null;
    }
    if (hostname === "dev.azure.com" && parts.length === 4 && parts[2] === "_git") {
      return { owner: parts[0]!, azureProject: parts[1]!, repo: parts[3]! };
    }
    if (hostname === "ssh.dev.azure.com" && parts.length === 4 && parts[0] === "v3") {
      return { owner: parts[1]!, azureProject: parts[2]!, repo: parts[3]! };
    }
    if (/^[a-z\d][a-z\d-]*\.visualstudio\.com$/i.test(hostname) && parts.at(-2) === "_git") {
      const project = parts.at(-3);
      if (project && (parts.length === 3 || (parts.length === 4 && parts[0] === "DefaultCollection"))) {
        return { owner: hostname.split(".")[0]!, azureProject: project, repo: parts.at(-1)! };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function scmRepositoryUrl(repository: ScmRepository): string {
  const owner = encodeURIComponent(repository.owner);
  const repo = encodeURIComponent(repository.repo);
  return repository.azureProject === undefined ? `https://github.com/${owner}/${repo}`
    : `https://dev.azure.com/${owner}/${encodeURIComponent(repository.azureProject)}/_git/${repo}`;
}
