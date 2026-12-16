// Read-only GitHub models adapted from herdr-git-mod (MIT, Reda Lemeden).
import { languageOf } from "./highlight.js";

export const PR_FIELDS = "number,title,url,author,headRefName,headRefOid,baseRefName,baseRefOid,isDraft,isCrossRepository,reviewDecision,updatedAt,statusCheckRollup";
export function checksSummary(checks = []) {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0, unknown: 0 };
  for (const c of checks || []) {
    const state = String(c.conclusion || c.state || c.status || "").toUpperCase();
    if (state === "SUCCESS") counts.passed++;
    else if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(state)) counts.failed++;
    else if (["NEUTRAL", "SKIPPED"].includes(state)) counts.skipped++;
    else if (["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(state)) counts.pending++;
    else counts.unknown++;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const kind = !total ? "none" : counts.failed ? "failed" : counts.pending ? "pending" : counts.unknown ? "unknown" : counts.passed ? "passed" : "skipped";
  const label = kind === "none" ? "No checks" : kind === "failed" ? `${counts.failed} failed` : kind === "pending" ? `${counts.pending} running` : kind === "unknown" ? "Checks unknown" : kind === "skipped" ? "Checks skipped" : `${counts.passed} passed`;
  return { ...counts, total, kind, label };
}

export function slimPR(pr) {
  const { statusCheckRollup, ...rest } = pr;
  return { ...rest, checks: checksSummary(statusCheckRollup) };
}
export function reviewLabel(pr) {
  return pr.isDraft ? "Draft" : ({ APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", REVIEW_REQUIRED: "Review required" }[pr.reviewDecision] || "Not reviewed");
}

export function prProblem(message, remotes, machine) {
  const text = String(message || ""), where = machine ? `on ${machine}` : "on this computer";
  if (!remotes?.length || /no git remotes found/i.test(text)) return { kind: "no-remote", title: "This checkout has no remote", detail: "Pull requests come from GitHub. Add a GitHub remote, then refresh.", command: "git remote add origin <GitHub URL>", copy: "git remote add origin " };
  if (/none of the git remotes|known GitHub host/i.test(text)) return { kind: "not-github", title: "No GitHub remote", detail: `Remotes: ${remotes.join(", ")}. None points to GitHub, so there are no pull requests to show.` };
  if (/set-default|determine base repo|multiple remotes/i.test(text)) return { kind: "no-default", title: "Choose the repository for pull requests", detail: "This checkout has more than one GitHub remote. Set a default, then retry.", command: "gh repo set-default", retry: true };
  if (/gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(text)) return { kind: "auth", title: "Sign in to GitHub CLI", detail: `GitHub CLI has no session ${where}. Sign in, then retry.`, command: "gh auth login", retry: true };
  if (/^gh could not finish:.*(not found|ENOENT|no such file|cannot find)/i.test(text)) return { kind: "no-gh", title: "GitHub CLI is not installed", detail: `Pull requests are read with gh. Install it ${where}, sign in with gh auth login, then retry.`, retry: true };
  return { kind: "other", title: "Couldn’t load pull requests", detail: "GitHub CLI returned this error:", raw: text || "No details.", retry: true };
}


// Validate GitHub-provided PR addresses before opening or building fetch commands.
export function prLocation(url) {
  const m = /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#]|$)/.exec(String(url || ""));
  return m && ![m[2], m[3]].some(part => part === "." || part === "..") && Number.isSafeInteger(Number(m[4]))
    ? { host: m[1].toLowerCase(), owner: m[2], name: m[3], number: Number(m[4]) } : null;
}
const attr = (tag, name) => (new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag) || []).slice(1).find(v => v !== undefined) || "";
const linkText = alt => (String(alt).replace(/\s+/g, " ").trim() || "image").replace(/[[\]\\]/g, "\\$&");
const linkTo = (alt, url) => /^https?:\/\//i.test(url) ? `[${linkText(alt)}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>)` : linkText(alt);
const reviewStates = { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", COMMENTED: "Review", DISMISSED: "Dismissed review" };
const byDate = (a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
const newestFirst = (a, b) => byDate(b, a);
const lineNumber = line => Number.isInteger(line) && line > 0 ? line : null;

function comment(item, kind, review) {
  const body = githubMarkdown(item.body);
  return { id: `${kind}-${item.id}`, author: item.author || "ghost", url: item.url, createdAt: item.createdAt,
    body: body.slice(0, 12000), shortened: body.length > 12000 || item.body?.length > 12000, review };
}

export function prCommentTimeline(data) {
  if (data?.items) return data.items;
  const inline = (data?.inline ?? []).map(thread => ({ kind: "inline", thread, createdAt: thread.messages.at(-1)?.createdAt ?? "" }));
  const top = (data?.top ?? []).map(message => ({ kind: "comment", message, createdAt: message.createdAt ?? "" }));
  return [...inline, ...top].sort(newestFirst);
}

export function normalizePRComments(conversation, reviews, inline) {
  const top = [...conversation.map(item => comment(item, "comment")),
    ...reviews.filter(item => item.body?.trim() && item.createdAt && item.state !== "PENDING")
      .map(item => comment(item, "review", reviewStates[item.state] || "Review"))].sort(newestFirst);
  const threads = new Map(), roots = new Map(inline.filter(item => item.in_reply_to_id == null).map(item => [item.id, item]));
  for (const item of [...inline].sort(byDate)) {
    const id = item.in_reply_to_id ?? item.id, root = roots.get(id);
    if (!threads.has(id)) {
      const anchor = root ?? item, line = lineNumber(anchor.line), original = lineNumber(anchor.original_line);
      threads.set(id, { id, path: anchor.path || "Unknown file", line: line ?? original,
        start: line ? lineNumber(anchor.start_line) : lineNumber(anchor.original_start_line),
        note: anchor.subject_type === "file" ? "File comment" : !line && original ? "Outdated line" : anchor.side === "LEFT" && line ? "Old line" : null,
        messages: [] });
    }
    const message = comment(item, "inline");
    if (item === root) threads.get(id).messages.unshift(message);
    else threads.get(id).messages.push(message);
  }
  // Newest first across conversation comments and inline threads (by their
  // latest message). A thread's own messages stay oldest first.
  const inlineThreads = [...threads.values()].sort((a, b) => newestFirst(a.messages.at(-1), b.messages.at(-1)));
  return { top, inline: inlineThreads, items: prCommentTimeline({ top, inline: inlineThreads }) };
}

// Inline code is kept as written; HTML is converted only in the text around it.
function outsideInlineCode(text, convert) {
  let out = "", at = 0;
  for (const m of text.matchAll(/(`+)(?!`).*?[^`]\1(?!`)/g)) { out += convert(text.slice(at, m.index)) + m[0]; at = m.index + m[0].length; }
  return out + convert(text.slice(at));
}

const anchorText = html => html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

// GitHub's HTML in Markdown, as Markdown that TextView renders. Images become
// links (TextView draws no images). Links become Markdown links. A details
// block shows its summary in bold and its body; it does not fold. Paragraph
// and div wrappers go, so the Markdown inside them renders. HTML comments go.
// Simple code, bold and italic tags become Markdown.
// Code fences and inline code are kept as written.
export function githubMarkdown(markdown) {
  return String(markdown || "").split(/(^ {0,3}(?:```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}(?:```|~~~)[ \t]*$|(?![\s\S])))/m).map((part, i) => i % 2 ? part : outsideInlineCode(part
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ""), text => text
    .replace(/<a\s[^>]*>\s*(<img\b[^>]*>)\s*<\/a>/gi, (link, img) => linkTo(attr(img, "alt"), attr(link, "href") || attr(img, "src")))
    .replace(/<img\b[^>]*>/gi, img => linkTo(attr(img, "alt"), attr(img, "src")))
    .replace(/\[!\[([^\]]*)\]\(\s*<?[^)\s>]*>?(?:\s+"[^"]*")?\s*\)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g, (_m, alt, href) => linkTo(alt, href))
    .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g, (_m, alt, src) => linkTo(alt, src))
    .replace(/<a\s[^>]*>([\s\S]*?)<\/a>/gi, (link, inner) => {
      const href = attr(link, "href"), label = anchorText(inner);
      return /^https?:\/\//i.test(href) ? linkTo(label || href, href) : label;
    })
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_m, inner) => anchorText(inner) ? `\n\n**${anchorText(inner).replace(/\*/g, "\\*")}**\n\n` : "\n\n")
    .replace(/<\/?(?:details|p|div)\b[^>]*>/gi, "\n\n")
    // Simple inline tags, when they hold one line of plain text.
    .replace(/<code>([^<`\n]+)<\/code>/gi, "`$1`")
    .replace(/<(b|strong)>([^<*\n]+)<\/\1>/gi, "**$2**")
    .replace(/<(i|em)>([^<_\n]+)<\/\1>/gi, "_$2_")
    .replace(/\n{3,}/g, "\n\n"))).join("");
}


// Fence info words GitHub accepts, as the file extensions the diff colors use.
const FENCE_ALIAS = { javascript: "js", typescript: "ts", python: "py", rust: "rs", ruby: "rb", kotlin: "kt", shell: "sh", golang: "go",
  "objective-c": "m", objc: "m", objectivec: "m", csharp: "cs", "c#": "cs", "c++": "cpp", markdown: null, md: null, diff: null };
export function fenceLanguage(info) {
  const tag = String(info || "").trim().split(/\s+/)[0].toLowerCase();
  if (!tag || FENCE_ALIAS[tag] === null) return null;
  return languageOf(tag === "dockerfile" || tag === "makefile" ? tag : `x.${FENCE_ALIAS[tag] ?? tag}`);
}

// Splits a body into Markdown and the top-level code fences the diff colors
// can color. Other fences, and fences inside lists or quotes, stay Markdown.
export function bodySegments(markdown) {
  const lines = String(markdown || "").split("\n"), segments = [];
  let text = [];
  const flush = () => { if (text.join("").trim()) segments.push({ text: text.join("\n") }); text = []; };
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open || (open[1][0] === "`" && open[2].includes("`"))) { text.push(lines[i]); continue; }
    const closing = new RegExp(`^ {0,3}${open[1][0] === "`" ? "`" : "~"}{${open[1].length},}[ \\t]*$`);
    let end = i + 1;
    while (end < lines.length && !closing.test(lines[end])) end++;
    const lang = fenceLanguage(open[2]);
    if (!lang) { text.push(...lines.slice(i, end + 1)); i = end; continue; }
    flush();
    segments.push({ code: lines.slice(i + 1, end).join("\n"), lang, label: open[2].trim().split(/\s+/)[0] });
    i = end;
  }
  flush();
  return segments;
}
