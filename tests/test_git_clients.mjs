import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HistoryClient } from "../mods/Codewalker/history-client.js";
import { PullRequestClient } from "../mods/Codewalker/pr-client.js";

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

test("an error after successful discovery cannot select the non-worktree state", async () => {
  const message = "fatal: not a git repository (or any of the parent directories): .git\n";
  const execute = async (_cmd, args) => args.includes("--show-toplevel")
    ? { code: 0, stdout: "/checkout\n" } : { code: 128, stderr: message };
  for (const read of readers(execute, "/checkout")) {
    await assert.rejects(read, e => e.message === message && e.code !== "not_worktree");
  }
});
