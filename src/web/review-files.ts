import type { DiffFileEntry, WorktreeDiffSnapshot } from "../shared/types.ts";
import { esc } from "./text.ts";

export function renderReviewPatch(diff: WorktreeDiffSnapshot, file: DiffFileEntry): string {
  const patch = file.patchRange && diff.unifiedDiff.slice(...file.patchRange);
  if (!patch) return '<p class="review-empty">No text diff available.</p>';

  const rows: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      rows.push(`<tr class="review-patch-hunk"><td colspan="4">${esc(line)}</td></tr>`);
      continue;
    }
    if (!inHunk) continue;
    const sign = line[0];
    if (sign !== " " && sign !== "+" && sign !== "-") {
      if (sign === "\\") rows.push(`<tr class="review-patch-meta"><td colspan="4">${esc(line)}</td></tr>`);
      continue;
    }
    const kind = sign === "+" ? ' class="review-line-add"' : sign === "-" ? ' class="review-line-remove"' : "";
    rows.push(
      `<tr${kind}><td class="review-line-number">${sign === "+" ? "" : oldLine++}</td><td class="review-line-number">${sign === "-" ? "" : newLine++}</td><td class="review-line-sign">${sign}</td><td class="review-line-code"><code>${esc(line.slice(1))}</code></td></tr>`,
    );
  }

  if (!rows.length) {
    const metadata = patch.split("\n").filter((line) => /^(?:old mode |new mode |rename (?:from|to) )/.test(line));
    const summary = metadata.length ? metadata.join(" • ")
      : /^(?:Binary files |GIT binary patch)/m.test(patch) ? "Binary file changed."
      : "No text diff available.";
    return `<p class="review-empty">${esc(summary)}</p>`;
  }
  return `<table class="review-patch" aria-label="Diff for ${esc(file.path)}"><tbody>${rows.join("")}</tbody></table>`;
}

interface ReviewFile {
  file: DiffFileEntry;
  panel: HTMLElement;
  toggle: HTMLButtonElement;
  patch: HTMLElement;
}

const statusMarks = { added: "A", deleted: "D", modified: "M", renamed: "R", untracked: "?" };

export function mountFileReview(root: HTMLElement): (diff: WorktreeDiffSnapshot, threadId: string) => void {
  root.classList.add("file-review");
  root.innerHTML = `
    <nav class="review-tree" aria-label="Changed files">
      <input class="review-filter" type="search" aria-label="Filter changed files" placeholder="Filter files…">
      <ul class="review-tree-list"></ul>
    </nav>
    <div class="review-files" aria-label="File diffs"></div>
  `;
  const filter = root.querySelector<HTMLInputElement>(".review-filter")!;
  const tree = root.querySelector<HTMLElement>(".review-tree-list")!;
  const stack = root.querySelector<HTMLElement>(".review-files")!;
  let currentThread = "";
  let storageKey = "";
  let entries: ReviewFile[] = [];
  let selected = -1;
  let viewed = new Set<string>();

  const select = (index: number) => {
    selected = index;
    tree.querySelector("[aria-current]")?.removeAttribute("aria-current");
    tree.querySelector(`[data-review-file="${index}"]`)?.setAttribute("aria-current", "location");
  };

  const renderTree = () => {
    const query = filter.value.trim().toLowerCase();
    const groups = new Map<string, string[]>();
    entries.forEach(({ file }, index) => {
      if (!file.path.toLowerCase().includes(query)) return;
      const slash = file.path.lastIndexOf("/");
      const folder = slash < 0 ? "" : file.path.slice(0, slash);
      const name = file.path.slice(slash + 1);
      const group = groups.get(folder) ?? [];
      group.push(`
        <li>
          <a class="review-tree-link" href="#review-file-${index}" data-review-file="${index}" data-viewed="${viewed.has(file.path)}"${index === selected ? ' aria-current="location"' : ""} title="${esc(file.path)}">
            <span class="review-tree-status" data-status="${file.status}" aria-label="${file.status}">${statusMarks[file.status]}</span>
            <span>${esc(name)}</span>
          </a>
        </li>
      `);
      groups.set(folder, group);
    });
    tree.innerHTML = groups.size ? [...groups].map(([folder, links]) => folder
      ? `<li><div class="review-folder" title="${esc(folder)}">${esc(folder)}/</div><ul>${links.join("")}</ul></li>`
      : links.join("")).join("") : `<li class="review-empty">${query ? "No matching files." : "No changed files."}</li>`;
  };

  const setExpanded = ({ toggle, patch }: ReviewFile, expanded: boolean) => {
    toggle.setAttribute("aria-expanded", String(expanded));
    patch.hidden = !expanded;
  };

  filter.addEventListener("input", renderTree);
  tree.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLElement>("[data-review-file]");
    if (!link) return;
    event.preventDefault();
    const index = Number(link.dataset.reviewFile);
    const entry = entries[index];
    if (!entry) return;
    select(index);
    setExpanded(entry, true);
    stack.scrollTop += entry.panel.getBoundingClientRect().top - stack.getBoundingClientRect().top;
  });

  stack.addEventListener("click", (event) => {
    const toggle = (event.target as Element).closest<HTMLButtonElement>(".review-file-toggle");
    if (!toggle) return;
    const index = Number(toggle.dataset.index);
    const entry = entries[index];
    if (!entry) return;
    select(index);
    setExpanded(entry, toggle.getAttribute("aria-expanded") === "false");
  });

  stack.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.matches(".review-viewed input")) return;
    const index = Number(input.dataset.index);
    const entry = entries[index];
    if (!entry) return;
    if (input.checked) viewed.add(entry.file.path);
    else viewed.delete(entry.file.path);
    entry.panel.dataset.viewed = String(input.checked);
    tree.querySelector<HTMLElement>(`[data-review-file="${index}"]`)?.setAttribute("data-viewed", String(input.checked));
    try {
      if (viewed.size) localStorage.setItem(storageKey, JSON.stringify([...viewed]));
      else localStorage.removeItem(storageKey);
    } catch {
      // Keep the in-memory marks when browser storage is unavailable.
    }
  });

  return (diff, threadId) => {
    const key = `neokod.review.viewed:${JSON.stringify([threadId, diff.fingerprint])}`;
    if (key === storageKey) return;

    const sameThread = currentThread === threadId;
    const previousPath = sameThread ? entries[selected]?.file.path : undefined;
    const collapsed = new Set(
      sameThread ? entries.filter(({ patch }) => patch.hidden).map(({ file }) => file.path) : [],
    );
    const previousScroll = sameThread ? stack.scrollTop : 0;
    currentThread = threadId;
    storageKey = key;
    if (!sameThread) filter.value = "";
    viewed = new Set();
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(saved)) viewed = new Set(saved.filter((path) => typeof path === "string"));
    } catch {
      // Browser storage can be unavailable or contain an older format.
    }

    stack.innerHTML = diff.files.length ? diff.files.map((file, index) => {
      const isViewed = viewed.has(file.path);
      const expanded = !collapsed.has(file.path);
      return `
        <section class="review-file" id="review-file-${index}" data-viewed="${isViewed}">
          <div class="review-file-header">
            <button type="button" class="review-file-toggle" data-index="${index}" aria-controls="review-patch-${index}" aria-expanded="${expanded}">
              <span class="review-file-path" title="${esc(file.path)}">${esc(file.path)}</span>
            </button>
            <span class="review-stats">
              <span class="stat-add">+${file.additions}</span>
              <span class="stat-del">−${file.deletions}</span>
            </span>
            <label class="review-viewed"><input type="checkbox" data-index="${index}" aria-label="Viewed: ${esc(file.path)}"${isViewed ? " checked" : ""}>Viewed</label>
          </div>
          <div class="review-file-patch" id="review-patch-${index}" role="region" aria-label="Patch for ${esc(file.path)}" tabindex="0"${expanded ? "" : " hidden"}>${renderReviewPatch(diff, file)}</div>
        </section>
      `;
    }).join("") : '<p class="review-empty">No changes against the base commit.</p>';
    entries = [...stack.querySelectorAll<HTMLElement>(".review-file")].map((panel, index) => ({
      file: diff.files[index]!,
      panel,
      toggle: panel.querySelector<HTMLButtonElement>(".review-file-toggle")!,
      patch: panel.querySelector<HTMLElement>(".review-file-patch")!,
    }));
    selected = Math.max(0, entries.findIndex(({ file }) => file.path === previousPath));
    filter.disabled = !entries.length;
    renderTree();
    stack.scrollTop = previousScroll;
  };
}
