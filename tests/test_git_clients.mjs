import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HistoryClient } from "../mods/Codewalker/history-client.js";
import { PullRequestClient } from "../mods/Codewalker/pr-client.js";
import { githubMarkdown, bodySegments, fenceLanguage } from "../mods/Codewalker/pr-model.js";

function readers(execute, cwd) {
  const where = { cwd, on: "build" };
  return [() => new HistoryClient(execute, where).snapshot(), () => new PullRequestClient(execute, where).current(null)];
}

const run = (extra = {}) => async (cmd, args, where) => {
  assert.equal(where.on, "build");
  const r = spawnSync(cmd, args, { cwd: where.cwd, env: { ...process.env, ...extra }, encoding: "utf8" });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

test("both Git readers tag ordinary folders and bare repos, but not discovery failures", async t => {
  const base = await mkdtemp(path.join(tmpdir(), "codewalker-discovery-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const bare = path.join(base, "bare"), damaged = path.join(base, "damaged");
  assert.equal(spawnSync("git", ["init", "--bare", bare]).status, 0);
  await mkdir(path.join(damaged, ".git"), { recursive: true });
  for (const cwd of [base, bare]) {
    for (const read of readers(run(), cwd)) await assert.rejects(read, { code: "not_worktree" });
  }
  for (const [cwd, env, diagnostic] of [[path.join(base, "missing"), {}, /ENOENT/], [damaged, {}, /not a git repository/i],
    [base, { PATH: base }, /ENOENT/], [base, { GIT_DIR: bare }, /work tree/i],
    [bare, { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: path.join(base, "empty"), GIT_CONFIG_NOSYSTEM: "1" }, /dubious ownership/i]]) {
    for (const read of readers(run({ ...env, LC_ALL: "C" }), cwd)) {
      await assert.rejects(read, e => e.code !== "not_worktree" && diagnostic.test(e.message));
    }
  }
  if (process.getuid?.() > 0) {
    const locked = path.join(base, "inaccessible");
    await mkdir(locked);
    await chmod(locked, 0);
    try {
      for (const read of readers(run(), locked)) await assert.rejects(read, e => e.code !== "not_worktree");
    } finally { await chmod(locked, 0o700); }
  }
});

test("a checkout without a remote completes PR discovery without calling GitHub", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "codewalker-no-remote-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", "-b", "main", cwd]).status, 0);
  const git = run();
  const execute = async (command, args, where) => {
    assert.equal(command, "git", "no GitHub command should run without a remote");
    return git(command, args, where);
  };
  const client = new PullRequestClient(execute, { cwd, on: "build" });
  assert.deepEqual(await client.current(null), { branch: "main", pr: null, reason: "no-remote" });
});

test("PR comments read all three GitHub collections on the checkout machine, newest first, and keep inline replies in their thread", async () => {
  const at = hour => `2026-01-02T${hour}:00:00Z`;
  const api = {
    "issues/42/comments": [{ id: 8, author: "sam", body: "Thanks!", createdAt: at("13") }],
    "pulls/42/reviews": [{ id: 8, author: "lee", body: "One question below.", state: "COMMENTED", createdAt: at("11") },
      { id: 9, body: "", state: "APPROVED", createdAt: at("10") }, { id: 10, body: "Unsent", state: "PENDING" }],
    "pulls/42/comments": [{ id: 2, in_reply_to_id: 1, body: "Done.", createdAt: at("15") },
      { id: 1, path: "src/queue.js", original_start_line: 20, original_line: 24, body: "Check the ID.", createdAt: at("11") },
      { id: 3, in_reply_to_id: 99, path: "src/config.js", subject_type: "file", body: "Reply to a deleted comment.", createdAt: at("14") },
      { id: 4, path: "src/worker.js", line: 7, body: "Rename this.", createdAt: at("12") }],
  };
  const remaining = new Set(Object.keys(api));
  const client = new PullRequestClient(async (program, args, where) => {
    assert.equal(program, "gh");
    assert.deepEqual(where, { cwd: "/checkout", on: "build" });
    assert.equal(args[0], "api");
    assert.equal(args[args.indexOf("--hostname") + 1], "github.example.com");
    assert.equal(args[args.indexOf("--method") + 1], "GET");
    assert.ok(args.includes("--paginate"));
    const endpoint = /^repos\/upstream\/queue\/(.+)\?/.exec(args[1])?.[1];
    assert.ok(remaining.delete(endpoint), `Expected a single read from ${endpoint}`);
    return { code: 0, stdout: api[endpoint].map(row => JSON.stringify(row)).join("\n") };
  }, { cwd: "/checkout", on: "build" });
  const invalid = client.comments("https://github.example.com/upstream/../pull/42");
  await assert.rejects(invalid, /valid pull request address/);
  const { top, inline, items } = await client.comments("https://github.example.com/upstream/queue/pull/42");
  assert.equal(remaining.size, 0);
  assert.deepEqual(top.map(message => [message.id, message.body]), [["comment-8", "Thanks!"], ["review-8", "One question below."]]);
  // queue.js started first but has the latest reply, so it leads; worker.js has the oldest activity.
  assert.deepEqual(inline.map(thread => [thread.path, thread.start, thread.line, thread.note]), [
    ["src/queue.js", 20, 24, "Outdated line"], ["src/config.js", null, null, "File comment"], ["src/worker.js", null, 7, null],
  ]);
  assert.deepEqual(inline.map(thread => thread.messages.map(message => message.body)), [["Check the ID.", "Done."], ["Reply to a deleted comment."], ["Rename this."]]);
  // Mixed timeline interleaves inline threads (by latest reply) and conversation comments newest first.
  assert.deepEqual(items.map(entry => entry.kind === "inline" ? entry.thread.path : entry.message.id), [
    "src/queue.js", "src/config.js", "comment-8", "src/worker.js", "review-8",
  ]);
});

test("an error after successful discovery cannot select the non-worktree state", async () => {
  const message = "fatal: not a git repository (or any of the parent directories): .git\n";
  const execute = async (_cmd, args) => args.includes("--show-toplevel")
    ? { code: 0, stdout: "/checkout\n" } : { code: 128, stderr: message };
  for (const read of readers(execute, "/checkout")) {
    await assert.rejects(read, e => e.message === message && e.code !== "not_worktree");
  }
});

test("GitHub HTML becomes Markdown TextView renders, but never inside code", () => {
  const body = [
    "<!-- bot state `x` -->See <a href=\"https://x.io/a\">the <b>docs</b></a>, <a href=\"javascript:alert(1)\">bad</a> and <a name=\"top\"></a>`<a href=\"https://y\">kept</a>`.",
    "<details><summary>More *info*</summary>",
    "",
    "Body",
    "</details>",
    "<p align=\"center\"><a href=\"https://i/full.png\"><img src=\"https://i/x.png\" alt=\"Shot\"></a></p>",
    "```html",
    "<a href=\"https://z\">fenced</a>",
    "```",
  ].join("\n");
  assert.equal(githubMarkdown(body), [
    "See [the docs](<https://x.io/a>), bad and `<a href=\"https://y\">kept</a>`.",
    "",
    "**More \\*info\\***",
    "",
    "Body",
    "",
    "[Shot](<https://i/full.png>)",
    "",
    "```html",
    "<a href=\"https://z\">fenced</a>",
    "```",
  ].join("\n"));
  assert.equal(githubMarkdown("<code>a.b</code>, <B>bold</B>, <em>it</em>, <b>with <i>nested</i></b>"), "`a.b`, **bold**, _it_, <b>with _nested_</b>");
});

test("only top-level fences in a language the diff colors leave the Markdown", () => {
  assert.equal(fenceLanguage("Swift"), "swift");
  assert.equal(fenceLanguage("typescript title=a.ts"), "js");
  assert.equal(fenceLanguage("dockerfile"), "sh");
  for (const info of ["", "diff", "suggestion", "markdown", "text"]) assert.equal(fenceLanguage(info), null, info);
  const body = "Intro\n```swift\nlet x = 1\n\nlet y = 2\n```\n- item\n  ```js\n  a\n  ```\n```suggestion\nfoo\n```\n~~~python title\nprint(1)\n~~~~\nend\n````ts\nunclosed\n```";
  assert.deepEqual(bodySegments(body), [
    { text: "Intro" },
    { code: "let x = 1\n\nlet y = 2", lang: "swift", label: "swift" },
    { text: "- item\n  ```js\n  a\n  ```\n```suggestion\nfoo\n```" },
    { code: "print(1)", lang: "python", label: "python" },
    { text: "end" },
    { code: "unclosed\n```", lang: "js", label: "ts" },
  ]);
  assert.deepEqual(bodySegments("No code"), [{ text: "No code" }]);
});
