import { Marked } from "marked";

export function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const markdown = new Marked({
  renderer: {
    html({ text }) {
      return esc(text);
    },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!/^https?:\/\//i.test(href)) return label;
      try {
        const url = new URL(href);
        return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      } catch {
        return label;
      }
    },
    image({ text }) {
      return esc(text);
    },
  },
});

export function renderMarkdown(text: string): string {
  return markdown.parse(text, { async: false });
}
