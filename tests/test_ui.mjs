// Run: node --experimental-vm-modules --test tests/test_ui.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const review = () => ({ root: "/checkout", reviewId: "review-a", revision: 3, snapshotId: "snapshot-b", branch: "feature", files: [], threads: [] });

async function modules(overrides = {}) {
  const stored = overrides.storage ?? new Map();
  const localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) };
  const context = vm.createContext({ console, localStorage });
  const cache = new Map();
  class State {
    constructor(options) { this.text = options?.value ?? ""; this.handlers = {}; }
    value() { return this.text; }
    set_value(text) { this.text = text; }
    on(event, handler) { this.handlers[event] = handler; }
    set_auto_grow() {}
    focus() {}
  }
  const values = {
    "gpui-kit": { View: class {}, div() {}, svg() {}, PathBuilder: {} },
    "gpui-base": { h_flex() {}, v_flex() {}, v_resizable() {}, resizable_panel() {}, Button: {}, Checkbox: {}, InputState: { new: options => new State(options) }, Input: {}, TextareaState: { new: options => new State(options) }, Textarea: {}, TextView: {}, v_virtual_list() {}, Scrollbar: {}, VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) } },
    herdr: { props: () => ({}), spaces: () => [], panes: () => [], focused: () => null, agents: () => [], hc: async () => { throw new Error("Unexpected hc call"); }, run() {}, notify() {}, appHome: () => "/app", home: () => "/home", theme: () => ({}), settings: () => ({}), openOverlay() {}, closeOverlay() {}, layout: () => null, shared: () => undefined, setShared() {}, nextCommand: () => new Promise(() => {}), watchFolder: async () => { throw new Error("No folder watch in tests"); }, exec: async () => { throw new Error("Unexpected helper invocation"); }, ...overrides },
  };
  async function create(name) {
    if (cache.has(name)) return cache.get(name);
    const module = values[name]
      ? new vm.SyntheticModule(Object.keys(values[name]), function () { for (const [key, value] of Object.entries(values[name])) this.setExport(key, value); }, { context, identifier: name })
      : new vm.SourceTextModule(await readFile(name, "utf8"), { context, identifier: name });
    cache.set(name, module);
    return module;
  }
  // Node links a module's imports itself; linking them here too races when two modules share one.
  const linker = (specifier, parent) => create(specifier.startsWith(".") ? path.resolve(path.dirname(parent.identifier), specifier) : specifier);
  async function load(name) {
    const module = await create(name);
    if (module.status === "unlinked") await module.link(linker);
    return module;
  }
  const main = await load(path.join(root, "mods/Codewalker/main.js"));
  await main.evaluate();
  const cx = { tasks: [], notify() {}, focus_handle: () => ({ focus() {} }), timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) }, spawn(action) { const task = Promise.resolve().then(() => action(this)); this.tasks.push(task); return { cancel() {} }; } };
  const view = new main.namespace.default();
  view.init({}, cx);
  cx.tasks = []; // The lifecycle command loop intentionally remains pending.
  view.folder = "/checkout";
  view.root = "/checkout";
  view.reviewId = "review-a";
  view.revision = 1;
  view.snapshotId = "snapshot-a";
  view.file = "a.txt";
  view.draftsLoaded = true;
  view.client = { saveDraft: async () => ({ reviewId: "review-a", revision: 2 }), deleteDraft: async () => ({}), submit: async () => ({ thread: { id: "thread-a" } }), review: async () => review(), drafts: async () => [], file: async () => ({ rows: [] }), helperPath: () => "/app/mods/Codewalker/backend.py", ...overrides.client };
  view.intent = { id: "draft-a", path: "a.txt", anchor: { side: "new", startLine: 1, endLine: 1 }, snapshotId: "snapshot-a", context: view.context() };
  view.composer.set_value("Human question");
  async function drain() {
    while (cx.tasks.length) { const tasks = cx.tasks.splice(0); await Promise.all(tasks); }
  }
  return { view, cx, drain, load };
}

test("confirmed post survives a draft-cleanup conflict without leaving a retry active", async () => {
  let posts = 0;
  const { view, cx, drain } = await modules({ client: {
    submit: async () => { posts++; return { thread: { id: "thread-a" } }; },
    deleteDraft: async () => { const error = new Error("agent changed revision"); error.code = "revision_conflict"; throw error; },
  } });
  view.submit(cx);
  await drain();
  assert.equal(posts, 1);
  assert.equal(view.intent, null);
  assert.equal(view.postAttempt, null);
  assert.equal(view.composer.value(), "");
  assert.match(view.error ?? view.draftStatus, /saved/i);
  view.submit(cx);
  await drain();
  assert.equal(posts, 1, "ordinary Post after accepted message cannot duplicate it");
});

test("newer editor text is kept if a queued native edit arrives during a post", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules({ client: { submit: () => gate.promise } });
  view.submit(cx);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  view.composer.set_value("Newer unsent text");
  gate.resolve({ thread: { id: "thread-a" } });
  await drain();
  assert.equal(view.composer.value(), "Newer unsent text");
  assert.equal(view.intent.threadId, "thread-a");
  assert.notEqual(view.intent.id, "draft-a");
});

test("navigation waits for durable draft and cannot discard text typed during the save", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules({ client: { saveDraft: () => gate.promise } });
  let navigated = false;
  view.withSavedDraft(cx, () => { navigated = true; });
  view.composer.set_value("Newer text while saving");
  gate.resolve({ reviewId: "review-a", revision: 2 });
  await drain();
  assert.equal(navigated, false);
  assert.equal(view.composer.value(), "Newer text while saving");
  assert.match(view.error, /draft changed/i);
});

test("background refresh never replaces the active draft or its original review identity", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules({ client: { review: () => gate.promise } });
  const intent = view.intent;
  view.refresh(cx, true);
  view.composer.set_value("Typing while Git refreshes");
  gate.resolve({ ...review(), reviewId: "review-branch-b" });
  await drain();
  assert.equal(view.composer.value(), "Typing while Git refreshes");
  assert.equal(view.intent, intent);
  assert.equal(view.intent.context.reviewId, "review-a");
  assert.equal(view.reviewId, "review-branch-b");
});

// Machines that share one checkout path and review ID. `machines[name]` is
// { helper, capabilities?, revision, hello? }; "" is this computer.
// `hello`: "missing" (no file), "old" (a helper without hello) or "down" (cannot start).
function fakeMachines(machines) {
  const calls = [];
  const reply = (data, code = 0) => ({ code, stdout: JSON.stringify(data), stderr: "" });
  const execute = async (command, args, options) => {
    const name = options?.on ?? "", machine = machines[name];
    calls.push({ command, args, on: options?.on ?? null });
    if (!machine || machine.hello === "down") throw new Error(`machine ${name} is not connected`);
    if (args[1] === "hello") {
      if (machine.hello === "missing" || (name && !machine.helper.endsWith(args[0]))) return { code: 2, stdout: "", stderr: `python3: can't open file '/home/${args[0]}': [Errno 2] No such file or directory` };
      if (machine.hello === "old") return reply({ ok: false, protocolVersion: 1, error: { code: "invalid_request", message: "argument command: invalid choice: 'hello'" } }, 1);
      return reply({ ok: true, protocolVersion: 1, data: { helper: machine.helper, helperVersion: 2, capabilities: machine.capabilities ?? [], git: "/usr/bin/git", storePath: `/home/${name}/reviews.sqlite3` } });
    }
    assert.equal(args[0], machine.helper, `only ${name || "this computer"}'s own helper may run there`);
    if (args.includes("--data")) {
      const payload = JSON.parse(args.filter((_arg, index) => args[index - 1] === "--data").join(""));
      (machine.writes ??= []).push(payload);
      return reply({ ok: true, protocolVersion: 1, data: { reviewId: "review-a", revision: ++machine.revision } });
    }
    return reply({ ok: true, protocolVersion: 1, data: { context: { repoRoot: "/checkout", reviewId: "review-a", revision: machine.revision, branch: "main", storePath: `/home/${name}/reviews.sqlite3` },
      scope: "uncommitted", snapshotId: `snap-${name}`, files: [], file: null, threads: [], drafts: [] } });
  };
  return { calls, execute };
}

async function remoteClient(machines, options = {}) {
  const { load } = await modules();
  const { ReviewClient } = (await load(path.join(root, "mods/Codewalker/client.js"))).namespace;
  const fake = fakeMachines(machines);
  return { ...fake, client: new ReviewClient({ helper: "/app/mods/Codewalker/backend.py", execute: fake.execute, ...options }) };
}

test("a remote checkout is read by that machine's own helper and store, never this computer's", async () => {
  const { client, calls } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 4 } }, { store: "/local/override.sqlite3" });
  const context = { root: "/checkout", on: "vps", source: "uncommitted" };
  const first = await client.review(context);
  await client.review(context);
  assert.equal(first.machine, "vps");
  assert.equal(first.storePath, "/home/vps/reviews.sqlite3");
  assert.ok(calls.every(call => call.on === "vps" && call.command === "python3"), "every process starts on the checkout's machine");
  assert.deepEqual(calls.map(call => call.args[1] === "hello" ? `hello ${call.args[0]}` : call.args.slice(0, 4).join(" ")), [
    "hello .local/share/herdr-codewalker/backend.py",
    "/home/vps/.local/share/herdr-codewalker/backend.py --repo /checkout review",
    "/home/vps/.local/share/herdr-codewalker/backend.py --repo /checkout review",
  ], "one probe, then the path the remote helper reported");
  assert.ok(!calls.some(call => call.args.includes("/app/mods/Codewalker/backend.py") || call.args.includes("--store")), "no local helper or store path crosses over");
  assert.equal(client.helperPath(context), "/home/vps/.local/share/herdr-codewalker/backend.py");
  assert.equal(client.helperPath({ root: "/checkout", on: "other" }), null, "an unprobed machine has no helper path to send");
});

test("a missing helper, an outdated helper and an unreachable machine are told apart; none falls back to this computer", async () => {
  const machines = { missing: { hello: "missing", helper: "" }, old: { hello: "old", helper: "/home/old/.config/herdr-app/mods/Codewalker/backend.py" }, down: { hello: "down" } };
  const { client, calls } = await remoteClient(machines);
  const code = async on => (await client.review({ root: "/checkout", on }).then(() => null, error => error));
  const missing = await code("missing");
  assert.equal(missing.code, "remote_helper_missing");
  assert.equal(missing.details.install, "hc file write --on 'missing' .local/share/herdr-codewalker/backend.py < '/app/mods/Codewalker/backend.py'");
  assert.match(missing.message, /does not copy code/);
  assert.equal((await code("old")).code, "remote_helper_outdated");
  assert.equal((await code("down")).code, "remote_unavailable");
  assert.equal((await code("never-added")).code, "remote_unavailable");
  assert.ok(calls.length && calls.every(call => call.on && call.args[1] === "hello"), "only probes ran, each on its own machine");
  // Installing the helper needs no restart: a failed probe is asked again.
  Object.assign(machines.missing, { hello: null, helper: "/home/missing/.local/share/herdr-codewalker/backend.py", revision: 0 });
  assert.equal((await client.review({ root: "/checkout", on: "missing" })).machine, "missing");
});

test("the same path and branch on two machines keep separate revisions, commands and saved posts", async () => {
  const machines = { "": { helper: "/app/mods/Codewalker/backend.py", revision: 2 }, vps: { helper: "/home/vps/backend.py", revision: 40 } };
  machines.vps.helper = "/home/vps/.local/share/herdr-codewalker/backend.py";
  const { client } = await remoteClient(machines);
  const local = { root: "/checkout", on: null, source: "uncommitted" }, remote = { ...local, on: "vps" };
  for (const context of [local, remote]) Object.assign(context, { reviewId: (await client.review(context)).reviewId });
  assert.equal(local.reviewId, remote.reviewId, "the fixture models the real collision: one review ID on both machines");
  const intent = { id: "draft-a", path: "a.txt", snapshotId: "snap", anchor: { side: "new", startLine: 1, endLine: 1 } };
  await client.saveDraft(local, intent, "local text");
  assert.equal(machines[""].writes[0].expectedRevision, 2, "the remote review's newer revision is not borrowed");
  assert.equal(machines.vps.writes, undefined);
  await client.setFileViewed(remote, "a.txt", "diff-a", true, "same-command-id");
  await client.setFileViewed(local, "a.txt", "diff-a", true, "same-command-id");
  assert.equal(machines.vps.writes[0].expectedRevision, 40);
  assert.equal(machines[""].writes[1].expectedRevision, 3, "one command ID on two machines is two commands");
  // A post saved for the remote checkout cannot be replayed into the local store.
  const receipt = { commandId: "post-a", context: remote, operation: "create", payload: { commandId: "post-a", reviewId: remote.reviewId, body: "Remote question" } };
  await assert.rejects(client.submit(local, { ...intent, pendingPost: receipt }, "Remote question", "post-a"), error => error.code === "review_conflict");
  assert.equal(machines[""].writes.length, 2);
  await client.submit(remote, { ...intent, pendingPost: receipt }, "Remote question", "post-a");
  assert.deepEqual(machines.vps.writes.at(-1), receipt.payload, "the exact saved envelope goes to its own machine");
});

test("large mutation JSON is split only for a helper that says it joins --data parts", async () => {
  const body = "α😀".repeat(20_000);
  const send = async machine => {
    const { client, calls } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 1, ...machine } });
    const context = { root: "/checkout", on: "vps", source: "uncommitted", reviewId: "review-a", revision: 1 };
    await client.saveDraft(context, { id: "draft-a", path: "a.txt" }, body);
    await client.saveDraft(context, { id: "draft-b", path: "a.txt" }, "short");
    return calls.filter(call => call.args.includes("--data")).map(call => call.args.filter((_arg, index) => call.args[index - 1] === "--data"));
  };
  const [large, small] = await send({ capabilities: ["data-parts"] });
  assert.ok(large.length > 1 && large.every(part => part.length <= 30_000 && part.isWellFormed()), "bounded entries, no split surrogate pair");
  assert.equal(JSON.parse(large.join("")).body, body);
  assert.equal(small.length, 1, "an ordinary payload keeps the single --data entry");
  const [whole] = await send({ capabilities: [] });
  assert.equal(whole.length, 1, "a helper without the capability gets one entry, as before");
  assert.equal(JSON.parse(whole[0]).body, body);
});

test("the view keeps machines apart: late answers, a typed folder, and a pane beside a remote terminal", async () => {
  const state = { active: "a", cwd: "/projects/x" }, reads = [], calls = [];
  let current = {};
  const { view, cx, drain, load } = await modules({
    props: () => current,
    spaces: () => [{ id: "space-a", active: state.active === "a", folder: "/projects/x", machine: null }, { id: "space-b", active: state.active === "b", folder: "/projects/x", machine: "vps" }],
    panes: () => [{ pane: state.active === "b" ? "vps/p1" : "p1", tab: "t1", focused: true, cwd: state.cwd }],
    focused: () => ({ pane: state.active === "b" ? "vps/p1" : "p1", terminal: "t1", cwd: state.cwd }),
    run: (name, args) => calls.push([name, args]),
    client: { review: async context => { reads.push(`${context.on ?? "local"} ${context.root}`); return { ...review(), root: context.root, machine: context.on ?? null }; } } });
  view.intent = null;
  view.root = "/projects/x";
  view.on = null;
  // The same path in a remote space is another checkout: the review is read again, there.
  state.active = "b";
  view.follow(cx);
  await drain();
  assert.equal(view.on, "vps");
  assert.equal(reads.at(-1), "vps /projects/x");
  // A write to this computer's review that answers late has the same review ID. It must not count here.
  view.revision = 3;
  view.wrote({ reviewId: view.reviewId, revision: 50, machine: null });
  assert.equal(view.revision, 3);
  view.wrote({ reviewId: view.reviewId, revision: 4, machine: "vps" });
  assert.equal(view.revision, 4);
  // A typed path stays on the machine in view; it is never silently read on this computer.
  view.rootInput.set_value("/srv/other");
  view.changeRoot(cx);
  await drain();
  assert.equal(reads.at(-1), "vps /srv/other");
  // The key beside a remote terminal pins that machine in the new pane's stored props.
  const main = await load(path.join(root, "mods/Codewalker/main.js"));
  const open = async (props, active) => { state.active = active; current = props; const next = new main.namespace.default(); next.init({}, cx); if (!props.launch) cx.tasks.pop(); await drain(); return next; };
  await open({ launch: true, overlay: "o1" }, "b");
  assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(["pane.split", { direction: "right", pane: "vps/p1", mod: "Codewalker", props: { framed: true, folder: "/projects/x", on: "vps" } }]));
  assert.equal((await open({ framed: true, folder: "/projects/x", on: "vps" }, "a")).on, "vps", "the stored machine wins over the active space");
  assert.equal((await open({ framed: true, folder: "/projects/x" }, "b")).on, null, "a pinned folder without a machine is this computer, whatever space is active");
});

test("Send reaches only an agent on the checkout's machine and names that machine's helper", async () => {
  const calls = { hc: [], deliver: [] };
  const { view, cx, drain } = await modules({
    agents: () => [agent("t7", { focused: true }), agent("vps/t7"), agent("vps/t9", { space: "space-b" })],
    panes: () => [{ pane: "p-t7", cwd: "/checkout" }, { pane: "p-vps/t7", cwd: "/checkout" }],
    focused: () => ({ space: "space-a", tab: "tab-a", pane: null, terminal: null, cwd: null }),
    exec: async (command, args) => { assert.equal(command, "hc"); calls.hc.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
    client: { helperPath: context => context.on === "vps" ? "/home/vps/.local/share/herdr-codewalker/backend.py" : null,
      deliver: async (context, _ids, state, target) => { calls.deliver.push([context.on, state, target]); return { reviewId: "review-a", revision: 9, machine: context.on }; } } });
  view.intent = null;
  view.on = "vps";
  view.files = [{ path: "a.txt" }];
  view.threads = [unsentThread()];
  assert.deepEqual(view.candidates().map(a => a.address), ["vps/t7"], "the focused local agent at the same path is not offered");
  view.sendTarget = "t7";
  assert.equal(view.target().address, "vps/t7");
  view.send(cx, "vps/t7");
  await drain();
  assert.deepEqual(calls.deliver, [["vps", "uncertain", "vps/t7"], ["vps", "sent", "vps/t7"]]);
  assert.equal(calls.hc[0][2], "vps/t7");
  assert.match(calls.hc[0][3], /python3 '\/home\/vps\/\.local\/share\/herdr-codewalker\/backend\.py' skill --repo '\/checkout'/);
  // Before that machine's helper has answered there is no path to give an agent: nothing is sent.
  view.on = "other";
  view.threads = [unsentThread()];
  view.send(cx, "vps/t7");
  await drain();
  assert.equal(calls.hc.length, 1);
});

test("a restored draft and its saved post stay on the machine whose store returned them", async () => {
  const posts = [];
  const { view, cx, drain } = await modules({ client: { submit: async (context, intent, _body, commandId) => { posts.push([context.on, intent.pendingPost.context.on, commandId]); return { thread: { id: "t1" }, machine: context.on }; } } });
  view.intent = null;
  view.composer.set_value("");
  view.on = "vps";
  // Saved by a Herdr on that machine itself, which calls it "this computer".
  const saved = { root: "/checkout", on: null, reviewId: "review-a" };
  view.restoreDraft({ id: "draft-r", path: "a.txt", body: "Question", intent: { id: "draft-r", path: "a.txt", context: saved,
    pendingPost: { commandId: "post-r", context: saved, operation: "create", payload: { commandId: "post-r", reviewId: "review-a", body: "Question" } } } }, cx);
  await drain();
  assert.equal(view.intent.context.on, "vps");
  view.submit(cx);
  await drain();
  assert.deepEqual(posts, [["vps", "vps", "post-r"]], "the same command is retried in the store it came from, not on this computer");
});

test("without a remote folder watch, an agent's turn on that machine refreshes Review", async () => {
  let list = [agent("vps/t7", { status: "working" }), agent("t1", { status: "working" })];
  const { view, cx, drain } = await modules({ agents: () => list });
  const refreshes = () => Boolean(view.soonTimer);
  view.on = "vps";
  view.watchAgents(cx);
  list = [list[0], agent("t1", { status: "idle" })];
  view.watchAgents(cx);
  await drain();
  assert.equal(refreshes(), false, "an agent on this computer says nothing about the remote store");
  list = [agent("vps/t7", { status: "done" }), list[1]];
  view.watchAgents(cx);
  await drain();
  assert.equal(refreshes(), true);
});

test("manual checkout preserves a trailing space instead of selecting a neighboring root", async () => {
  let selected;
  const { view, cx, drain } = await modules({ client: { review: async context => { selected = context.root; return { ...review(), root: context.root }; } } });
  view.intent = null;
  view.rootInput.set_value("/checkout ");
  view.changeRoot(cx);
  await drain();
  assert.equal(selected, "/checkout ");
  assert.equal(view.folder, "/checkout ");
  assert.equal(view.root, "/checkout ");
});

// Two spaces; the first has a misleading name. `active` picks the shown one,
// `cwd` the focused terminal's folder (null: focus is in a mod).
function twoSpaces(state) {
  return {
    spaces: () => [
      { id: "space-a", active: state.active === "a", name: "herdr-codewalker", folder: "/projects/other", machine: null },
      { id: "space-b", active: state.active === "b", name: "b", folder: "/projects/b", machine: null },
    ],
    panes: () => [{ pane: "p1", cwd: state.cwd }],
    focused: () => state.cwd ? { pane: "p1", terminal: "t1", cwd: state.cwd } : { pane: null, terminal: null, cwd: null },
  };
}

test("docked Review follows the focused terminal's folder, else the space's, and saves the draft first", async () => {
  const state = { active: "a", cwd: null }, saved = [];
  const { view, cx, drain } = await modules({ ...twoSpaces(state), client: {
    saveDraft: async (_context, intent, body) => { saved.push({ id: intent.id, body }); return { reviewId: "review-a", revision: 2 }; },
    review: async context => ({ ...review(), root: context.root }) } });
  assert.equal(view.spaceId, "space-a");
  state.active = "b";
  view.follow(cx);
  await drain();
  assert.deepEqual(saved, [{ id: "draft-a", body: "Human question" }]);
  assert.equal(view.folder, "/projects/b", "the space's folder, never its name");
  assert.equal(view.intent, null);
  state.cwd = "/projects/herdr";
  view.follow(cx);
  await drain();
  assert.equal(view.folder, "/projects/herdr", "the focused terminal's folder wins");
  // Focus moving into Review (no folder) or a subfolder of the shown checkout keeps it.
  view.root = "/projects/herdr";
  view.intent = { id: "draft-b", path: "a.txt", anchor: { side: "new", startLine: 1, endLine: 1 } };
  state.cwd = null;
  view.follow(cx);
  state.cwd = "/projects/herdr/docs";
  view.follow(cx);
  await drain();
  assert.equal(view.intent?.id, "draft-b");
  assert.equal(view.folder, "/projects/herdr");
});

test("render follows focus after it returns, so the pull request lookup starts", async () => {
  // Like Herdr: spawn runs its body at once, and notify throws during render.
  const state = { active: "a", cwd: null }, execs = [], timers = [];
  let rendering = false;
  const { view, cx, drain } = await modules({ ...twoSpaces(state), exec: async (program, args, where) => {
    execs.push(`${where.cwd} ${program} ${args.at(-2)} ${args.at(-1)}`);
    return args.includes("rev-parse") ? { code: 0, stdout: `${where.cwd}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "" };
  } });
  const host = { ...cx,
    notify() { if (rendering) throw new Error("notify during render"); },
    spawn(action) { cx.tasks.push(Promise.resolve(action(host))); return { cancel() {} }; },
    timer: { every: () => ({ cancel() {} }), after: (ms, action) => { if (ms === 0) timers.push(() => action(host)); return { cancel() {} }; } } };
  view.intent = null;
  view.source = "pr";
  state.active = "b";
  rendering = true;
  view.scheduleFollow(host);
  view.scheduleFollow(host);
  rendering = false;
  assert.equal(timers.length, 1, "one follow per focus change, not one per render");
  assert.equal(view.folder, "/checkout", "nothing changes during render");
  timers.shift()();
  await drain();
  assert.equal(view.folder, "/projects/b");
  assert.deepEqual(execs.slice(0, 2), ["/projects/b git rev-parse --show-toplevel", "/projects/b git --short HEAD"]);
  assert.equal(view.pullRequests.loading, false);
  assert.equal(view.pullRequests.previous.branch, null);
  assert.equal(view.error, null);
});

test("Change folder holds until focus moves to another folder", async () => {
  const state = { active: "a", cwd: "/projects/herdr" };
  const { view, cx, drain } = await modules({ ...twoSpaces(state), client: { review: async context => ({ ...review(), root: context.root }) } });
  view.intent = null;
  view.rootInput.set_value("/elsewhere");
  view.changeRoot(cx);
  await drain();
  view.follow(cx);
  await drain();
  assert.equal(view.folder, "/elsewhere");
  state.cwd = "/projects/other";
  view.follow(cx);
  await drain();
  assert.equal(view.folder, "/projects/other");
});

test("a failed draft save keeps the review and its text, and does not retry on every render", async () => {
  const state = { active: "a", cwd: null };
  let saves = 0;
  const { view, cx, drain } = await modules({ ...twoSpaces(state), client: { saveDraft: async () => { saves++; throw new Error("disk full"); } } });
  await settle(); // The opening read lands first.
  state.active = "b";
  view.follow(cx);
  await drain();
  view.follow(cx);
  await drain();
  assert.equal(saves, 1);
  assert.equal(view.spaceId, "space-a");
  assert.equal(view.composer.value(), "Human question");
  assert.match(view.error, /disk full/);
});

test("a window opened for one space keeps it", async () => {
  const state = { active: "a" };
  const { view, cx, drain } = await modules({ ...twoSpaces(state), props: () => ({ space: "space-a", folder: "/projects/other", overlay: "o1" }) });
  state.active = "b";
  view.follow(cx);
  await drain();
  assert.equal(view.spaceId, "space-a");
  assert.ok(view.intent);
});

test("Reply in thread travels with the draft and the post, and stays on for the next comment", async () => {
  const saved = [], posted = [];
  const { view, cx, drain } = await modules({ client: {
    saveDraft: async (_context, intent) => { saved.push(intent.replyRequested); return { reviewId: "review-a", revision: 2 }; },
    submit: async (_context, intent) => { posted.push(intent.replyRequested); return { reviewId: "review-a", revision: 3, thread: { id: "thread-a" } }; } } });
  view.setAskReply(true, cx);
  await drain();
  assert.deepEqual(saved, [true]);
  view.submit(cx);
  await drain();
  assert.deepEqual(posted, [true]);
  view.begin({ side: "new", startLine: 2, endLine: 2 }, cx);
  assert.equal(view.intent.replyRequested, true);
});

test("the post envelope names a reply request only when asked, so older saved posts replay unchanged", async () => {
  const { load } = await modules();
  const clientModule = await load(path.join(root, "mods/Codewalker/client.js"));
  const payloads = [];
  const execute = async (_python, argv) => {
    const command = argv[argv.indexOf("--json") - 1], data = argv.includes("--data") ? JSON.parse(argv[argv.indexOf("--data") + 1]) : null;
    if (command === "create") payloads.push(data);
    return { code: 0, stdout: JSON.stringify({ ok: true, protocolVersion: 1, data: { reviewId: "review-a", revision: data.expectedRevision } }) };
  };
  const client = new clientModule.namespace.ReviewClient({ helper: "/helper.py", execute });
  const context = { root: "/checkout", source: "uncommitted", reviewId: "review-a", revision: 1 };
  const intent = { id: "d1", path: "a.txt", anchor: { side: "new", startLine: 1, endLine: 1 }, snapshotId: "s" };
  await client.submit(context, { ...intent, replyRequested: true }, "Why?", "c1");
  await client.submit(context, { ...intent, id: "d2" }, "Why?", "c2");
  assert.equal(payloads[0].replyRequested, true);
  assert.equal("replyRequested" in payloads[1], false);
});

test("a read that began before a concurrent draft save cannot roll discussions back", async () => {
  const gates = [];
  const { view, cx, drain } = await modules({ client: {
    review: () => { const gate = deferred(); gates.push(gate); return gate.promise; },
    saveDraft: async () => ({ reviewId: "review-a", revision: 5 }),
  } });
  view.refresh(cx, true);
  view.persistDraft(cx);
  await settle();
  assert.equal(view.revision, 5);
  gates[0].resolve({ ...review(), reviewId: "review-a", revision: 3, threads: [{ id: "before-post", path: "a.txt" }] });
  await settle();
  assert.equal(gates.length, 2, "the stale read is retried once");
  await settle();
  assert.notDeepEqual(view.threads.map(thread => thread.id), ["before-post"]);
  gates[1].resolve({ ...review(), reviewId: "review-a", revision: 5, threads: [{ id: "after-post", path: "a.txt" }] });
  await drain();
  assert.deepEqual(view.threads.map(thread => thread.id), ["after-post"]);
  assert.equal(view.revision, 5);
});

test("the tab-bar button adds Review to the side panels the tab bar remembers, once", async () => {
  let current = {}, panels = ["files", "changes"];
  const writes = [];
  const { load } = await modules({ props: () => current, shared: key => key === "workspace.panels" ? panels : undefined, setShared: (key, value) => { writes.push([key, value]); panels = value; } });
  const main = await load(path.join(root, "mods/Codewalker/main.js"));
  current = { toolbar: true };
  for (let i = 0; i < 2; i++) new main.namespace.default().init({}, { spawn() { throw new Error("The button starts no work"); } });
  assert.equal(JSON.stringify(writes), JSON.stringify([["workspace.panels", ["files", "changes", "review"]]]));
});

test("the key toggles the docked side panel when the layout has one, else a pane", async () => {
  let current = {}, tree = null;
  const calls = [];
  const { load } = await modules({ props: () => current, layout: () => tree, run: (name, args) => calls.push(`${name} ${JSON.stringify(args)}`),
    panes: () => [{ pane: "p1", tab: "t1", focused: true, cwd: "/checkout" }] });
  const main = await load(path.join(root, "mods/Codewalker/main.js"));
  const press = async () => {
    calls.length = 0;
    current = { launch: true, overlay: "o1" };
    const tasks = [];
    new main.namespace.default().init({}, { spawn: action => tasks.push(action()) });
    await Promise.all(tasks);
    return [...calls];
  };
  const docked = (hidden, active) => ({ id: "root", children: [{ id: "panel", hidden, children: [{ id: "panel-body", active, children: [{ id: "files" }, { id: "review" }] }] }] });
  tree = docked(true, "files");
  assert.deepEqual(await press(), ['layout.select {"stack":"panel-body","child":"review"}', 'layout.show {"id":"panel"}']);
  tree = docked(false, "files");
  assert.deepEqual(await press(), ['layout.select {"stack":"panel-body","child":"review"}', 'layout.show {"id":"panel"}'], "another panel switches to Review");
  tree = docked(false, "review");
  assert.deepEqual(await press(), ['layout.hide {"id":"panel"}']);
  tree = { id: "root", children: [{ id: "panel", children: [{ id: "panel-body", children: [{ id: "files" }] }] }] };
  assert.deepEqual(await press(), ['pane.split {"direction":"right","pane":"p1","mod":"Codewalker","props":{"framed":true,"folder":"/checkout"}}']);
});

test("switching files keeps the shown diff until the next arrives, newest click wins, revisits are instant", async () => {
  const gates = [], calls = [];
  const detail = path => ({ path, rows: [{ kind: "+", oldLine: null, newLine: 1, text: path }], note: null });
  const { view, cx, drain } = await modules({ client: { review: (_context, path) => { calls.push(path); const gate = deferred(); gates.push(gate); return gate.promise; } } });
  view.intent = null;
  view.composer.set_value("");
  view.snapshotId = view.rowsSnapshot = "snapshot-b";
  view.show("a.txt", detail("a.txt"));
  view.pickFile("b.txt", cx);
  view.pickFile("c.txt", cx);
  assert.equal(view.pendingFile, "c.txt");
  assert.deepEqual(view.rows, detail("a.txt").rows, "no blank diff while loading");
  view.selectAnchor({ side: "new", startLine: 1, endLine: 1 }, false, cx);
  assert.equal(view.intent, null, "dimmed rows from the previous file cannot be anchored");
  await settle();
  gates[0].resolve({ ...review(), detail: detail("b.txt") });
  await settle();
  assert.equal(view.file, "a.txt", "a superseded response does not flash its file");
  await settle();
  gates[1].resolve({ ...review(), detail: detail("c.txt") });
  await drain();
  assert.deepEqual(calls, ["b.txt", "c.txt"]);
  assert.equal(view.file, "c.txt");
  assert.equal(view.pendingFile, null);
  view.pickFile("b.txt", cx);
  assert.equal(view.file, "b.txt", "a file from this snapshot reopens without a helper read");
  assert.equal(calls.length, 2);
});

test("helper reads are not queued behind an in-flight draft save", async () => {
  const { load } = await modules();
  const clientModule = await load(path.join(root, "mods/Codewalker/client.js"));
  const save = deferred();
  const response = data => ({ code: 0, stderr: "", stdout: JSON.stringify({ ok: true, protocolVersion: 1, data }) });
  const client = new clientModule.namespace.ReviewClient({ helper: "/helper.py", execute: async (_command, args) => args.includes("draft-save") ? save.promise
    : response({ context: { repoRoot: "/checkout", reviewId: "review-a", revision: 1 }, snapshotId: "snapshot-a", files: [], threads: [], drafts: [], file: null }) });
  const context = { root: "/checkout", source: "uncommitted", reviewId: "review-a", revision: 1 };
  const saving = client.saveDraft(context, { id: "draft-a", path: "a.txt" }, "typing");
  assert.equal((await client.review(context)).snapshotId, "snapshot-a");
  save.resolve(response({ reviewId: "review-a", revision: 2 }));
  await saving;
});

test("a checkout or scope switch drops the old identity's in-flight read", async () => {
  const gates = [], sources = [];
  const { view, cx, drain } = await modules({ client: { review: (context, path) => {
    sources.push(context.source);
    if (gates.length === 2) return Promise.resolve({ ...review(), files: [{ path: "branch.txt" }], detail: { path, rows: [], note: null } });
    const gate = deferred(); gates.push(gate); return gate.promise;
  } } });
  view.refresh(cx, true);
  view.baseInput.set_value("main");
  view.applySource("branch", cx);
  await settle();
  assert.deepEqual(sources, ["uncommitted", "branch"]);
  gates[0].resolve({ ...review(), files: [{ path: "uncommitted.txt" }] });
  await settle();
  assert.equal(view.files.length, 0, "the old scope's files never appear");
  gates[1].resolve({ ...review(), reviewId: "review-a", files: [{ path: "branch.txt" }] });
  await drain();
  assert.deepEqual(view.files.map(file => file.path), ["branch.txt"]);
  assert.equal(view.source, "branch");
});

test("a worktree change invalidates cached diffs and new anchors use the shown rows' snapshot", async () => {
  const gates = [], calls = [];
  const detail = (path, text) => ({ path, rows: [{ kind: "+", oldLine: null, newLine: 1, text }], note: null });
  const { view, cx, drain } = await modules({ client: { review: (_context, path) => { calls.push(path); const gate = deferred(); gates.push(gate); return gate.promise; } } });
  view.intent = null;
  view.composer.set_value("");
  view.snapshotId = "snapshot-b";
  view.show("a.txt", detail("a.txt", "before edit"));
  view.remember(detail("a.txt", "before edit"));
  view.pickFile("b.txt", cx);
  await settle();
  gates[0].resolve({ ...review(), snapshotId: "snapshot-edited", detail: detail("b.txt", "b") });
  await settle();
  view.pickFile("a.txt", cx);
  assert.equal(view.pendingFile, "a.txt", "a diff cached for the old snapshot is not reused");
  await settle();
  gates[1].resolve({ ...review(), snapshotId: "snapshot-edited", detail: detail("a.txt", "after edit") });
  await drain();
  assert.deepEqual(calls, ["b.txt", "a.txt"]);
  assert.equal(view.rows[0].text, "after edit");
  view.selectAnchor({ side: "new", startLine: 1, endLine: 1 }, false, cx);
  await drain();
  assert.equal(view.intent.snapshotId, "snapshot-edited");
});

function hunks(view) {
  view.intent = null;
  view.composer.set_value("");
  view.rowsSnapshot = view.snapshotId;
  view.rows = [
    { kind: "@", text: "@@ -1,3 +1,3 @@", hunkId: "h1" },
    { kind: " ", oldLine: 1, newLine: 1, text: "a", hunkId: "h1" },
    { kind: "-", oldLine: 2, newLine: null, text: "b", hunkId: "h1" },
    { kind: "+", oldLine: null, newLine: 2, text: "B", hunkId: "h1" },
    { kind: " ", oldLine: 3, newLine: 3, text: "c", hunkId: "h1" },
    { kind: "@", text: "@@ -10,1 +10,1 @@", hunkId: "h2" },
    { kind: " ", oldLine: 10, newLine: 10, text: "z", hunkId: "h2" },
  ];
}

test("dragging across line numbers opens one comment on that side, clamped to its hunk", async () => {
  const { view, cx, drain } = await modules();
  hunks(view);
  view.pressLine(1, "new", { modifiers: {} }, cx);
  view.hoverLine(3, true, cx);
  view.hoverLine(6, true, cx); // Past the hunk: the range stops at its last new line.
  assert.equal(view.drag.end, 4);
  view.release(cx);
  await drain();
  assert.equal(view.drag, null);
  assert.equal(JSON.stringify(view.intent.anchor), JSON.stringify({ side: "new", startLine: 1, endLine: 3 }));
  assert.equal(view.intent.snapshotId, view.snapshotId);

  // A deleted row has no new line: pressing its "+" anchors the old side instead.
  hunks(view);
  view.pressLine(2, "new", { modifiers: {} }, cx);
  view.release(cx);
  await drain();
  assert.equal(JSON.stringify(view.intent.anchor), JSON.stringify({ side: "old", startLine: 2, endLine: 2 }));
});

test("a drag that outlives its rows opens nothing", async () => {
  const { view, cx, drain } = await modules();
  hunks(view);
  view.pressLine(1, "new", { modifiers: {} }, cx);
  view.rowsSnapshot = "snapshot-c"; // A refresh replaced the rows mid-drag.
  view.release(cx);
  await drain();
  assert.equal(view.intent, null);
  hunks(view);
  view.pendingFile = "b.txt";
  view.pressLine(1, "new", { modifiers: {} }, cx);
  assert.equal(view.drag, null, "dimmed rows of a loading switch are inert");
});

test("Discard deletes the draft; closing keeps it", async () => {
  const deleted = [], saved = [];
  const { view, cx, drain } = await modules({ client: {
    deleteDraft: async (_context, id) => { deleted.push(id); return { reviewId: "review-a", revision: 3 }; },
    saveDraft: async (_context, intent, body) => { saved.push([intent.id, body]); return { reviewId: "review-a", revision: 2 }; },
  } });
  view.closeComposer(cx);
  await drain();
  assert.equal(view.intent, null);
  assert.equal(JSON.stringify(saved), JSON.stringify([["draft-a", "Human question"]]));
  assert.equal(deleted.length, 0);

  view.intent = { id: "draft-b", path: "a.txt", anchor: { side: "new", startLine: 1, endLine: 1 }, snapshotId: "snapshot-a", context: view.context() };
  view.composer.set_value("Never mind");
  view.discard(cx);
  await drain();
  assert.equal(view.intent, null);
  assert.equal(view.composer.value(), "");
  assert.equal(JSON.stringify(deleted), JSON.stringify(["draft-b"]));
});

// Two hunks in c.txt; the thread sits on new line 41 in the second.
const twoHunks = () => [
  { kind: "@", text: "@@ -1 +1 @@", hunkId: "h1" }, { kind: "+", oldLine: null, newLine: 1, text: "a", hunkId: "h1" },
  { kind: "@", text: "@@ -40,2 +40,2 @@", hunkId: "h2" }, { kind: " ", oldLine: 40, newLine: 40, text: "b", hunkId: "h2" }, { kind: "+", oldLine: null, newLine: 41, text: "c", hunkId: "h2" },
];
const thread = (id, path, line, extra = {}) => ({ id, path, status: "open", anchor: { side: "new", startLine: line, endLine: line }, messages: [], ...extra });

test("active discussions hide resolved and absent files, keep outdated anchors, and All restores history in diff order", async () => {
  const { load } = await modules();
  const model = await load(path.join(root, "mods/Codewalker/model.js"));
  const files = [{ path: "b.txt" }, { path: "a.txt" }];
  const threads = [thread("t1", "gone.txt", 3, { awaitingReply: true }), thread("t2", "a.txt", 9, { awaitingReply: true }), thread("t3", "b.txt", 5, { status: "resolved" }), thread("t4", "a.txt", 2), thread("t5", "b.txt", 7, { outdated: true })];
  // The module runs in its own realm; compare plain JSON.
  const ids = filter => JSON.stringify(model.namespace.discussionGroups(threads, files, filter).map(group => [group.path, group.threads.map(item => item.id)]));
  assert.equal(ids(), JSON.stringify([["b.txt", ["t5"]], ["a.txt", ["t4", "t2"]]]));
  assert.equal(ids("active"), ids());
  assert.equal(ids("all"), JSON.stringify([["b.txt", ["t3", "t5"]], ["a.txt", ["t4", "t2"]], ["gone.txt", ["t1"]]]));
  assert.equal(ids("awaiting"), JSON.stringify([["a.txt", ["t2"]]]));
});

test("diff rows get syntax colors once, only as far as shown, with each side's open comment kept apart", async () => {
  const { load } = await modules();
  const { colorRows } = (await load(path.join(root, "mods/Codewalker/model.js"))).namespace;
  const rows = [
    { kind: "-", text: "/* old comment" }, { kind: "+", text: "const a = 1;" }, { kind: "-", text: "still old */ x" },
    { kind: " ", text: "call(\"s\")" }, { kind: "@", text: "@@ -9 +9 @@" }, { kind: "+", text: "*/ not a comment" },
  ];
  const classes = row => JSON.stringify(row.spans.filter(span => span.cls).map(span => [span.text, span.cls]));
  colorRows(rows, "src/a.ts", 2);
  assert.equal(rows[2].spans, undefined, "Rows past the shown page wait");
  colorRows(rows, "src/a.ts");
  assert.ok(rows.every(row => row.kind === "@" || row.spans.map(span => span.text).join("") === row.text), "The pieces are the row's exact text");
  assert.equal(classes(rows[1]), JSON.stringify([["const", "keyword"], ["1", "number"]]), "An added row is not inside the removed side's comment");
  assert.equal(rows[2].spans[0].cls, "comment", "The removed side continues its own comment");
  assert.equal(classes(rows[3]), JSON.stringify([["call", "function"], ["\"s\"", "string"]]));
  assert.notEqual(rows[5].spans[0].cls, "comment", "A hunk starts with no open comment");
  const plain = [{ kind: "+", text: "just text" }];
  colorRows(plain, "notes.unknown");
  assert.equal(plain[0].spans, undefined, "A file of no known language stays plain");
  const long = [{ kind: "+", text: `x = "${"a".repeat(700)}" + y` }];
  colorRows(long, "a.py");
  assert.equal(long[0].spans.map(span => span.text).join(""), long[0].text, "A string that ends past the 600-character limit is not repeated");
});

test("Show in diff opens the thread's file, saves the draft, and starts the diff at its hunk", async () => {
  const saved = [];
  const { view, cx, drain } = await modules({ client: { saveDraft: async (_context, intent) => { saved.push(intent.id); return { reviewId: "review-a", revision: 2 }; } } });
  view.rowsSnapshot = view.snapshotId;
  view.remember({ path: "c.txt", rows: twoHunks(), note: null });
  view.threads = [thread("t1", "c.txt", 41)];
  view.mode = "discussions";
  view.showThread(view.threads[0], cx);
  await drain();
  view.settleJump();
  assert.deepEqual(saved, ["draft-a"]);
  assert.equal(view.mode, "files");
  assert.equal(view.file, "c.txt");
  assert.equal(view.from, 2, "the second hunk's header");
  assert.equal(view.focusThread, "t1");
  assert.equal(view.intent, null);
});

test("Show in diff in the same file keeps an open draft; Reply from the list opens a reply there", async () => {
  const { view, cx, drain } = await modules();
  view.file = "a.txt";
  view.rows = twoHunks();
  view.threads = [thread("t1", "a.txt", 41), thread("t2", "c.txt", 1)];
  view.showThread(view.threads[0], cx);
  view.settleJump();
  assert.equal(view.intent?.id, "draft-a");
  assert.equal(view.from, 2);
  view.showThread(view.threads[1], cx, true);
  await drain();
  assert.equal(view.intent.threadId, "t2");
  assert.equal(view.intent.path, "c.txt");
});

test("only your own messages edit; a save keeps its command until a conflict, and keeps the text on failure", async () => {
  const calls = [];
  let fail = null;
  const { view, cx, drain } = await modules({ client: { editMessage: async (_context, id, body, commandId) => {
    calls.push({ id, body, commandId });
    if (fail) { const error = new Error(fail); error.code = fail; throw error; }
    return { reviewId: "review-a", revision: 4 };
  } } });
  const mine = { id: "m1", actor: { kind: "human", id: "local", name: "You" }, body: "Why?" };
  view.startEdit({ id: "m2", actor: { kind: "agent", id: "pi", name: "Pi" }, body: "Because." }, cx);
  assert.equal(view.editing, null);
  view.startEdit(mine, cx);
  view.saveEdit(cx);
  assert.equal(calls.length, 0, "unchanged text saves nothing");
  assert.equal(view.editing, null);
  view.startEdit(mine, cx);
  view.editor.set_value("Why upper case?");
  fail = "helper_error";
  view.saveEdit(cx);
  await drain();
  fail = "revision_conflict";
  view.saveEdit(cx);
  await drain();
  assert.equal(calls[0].commandId, calls[1].commandId, "an uncertain save retries the same command");
  assert.equal(view.editor.value(), "Why upper case?");
  assert.match(view.error, /not saved/);
  fail = null;
  view.saveEdit(cx);
  await drain();
  assert.notEqual(calls[2].commandId, calls[1].commandId, "a conflict needs a fresh command");
  assert.deepEqual([calls[2].id, calls[2].body], ["m1", "Why upper case?"]);
  assert.equal(view.editing, null);
});

test("Delete asks first; deleting the comment removes its thread and keeps a reply being written as a draft", async () => {
  const deleted = [];
  const { view, cx, drain } = await modules({ client: { deleteMessage: async (_context, id) => {
    deleted.push(id);
    return { reviewId: "review-a", revision: 5, deleted: { messageId: id, threadId: "t1", thread: id === "m1" } };
  } } });
  const you = { kind: "human", id: "local", name: "You" };
  view.threads = [{ ...thread("t1", "a.txt", 1), messages: [{ id: "m1", actor: you, body: "Why?" }, { id: "m2", actor: { kind: "agent", id: "pi", name: "Pi" }, body: "Because." }] }];
  view.intent = { ...view.intent, threadId: "t1" };
  view.deleteMessage(view.threads[0].messages[1], cx);
  assert.equal(view.confirmDelete, null, "another author's message cannot be deleted");
  view.deleteMessage(view.threads[0].messages[0], cx);
  await drain();
  assert.deepEqual(deleted, [], "the first press only asks");
  assert.equal(view.confirmDelete, "m1");
  view.deleteMessage(view.threads[0].messages[0], cx);
  await drain();
  assert.deepEqual(deleted, ["m1"]);
  assert.equal(view.threads.length, 0);
  assert.equal(view.intent, null, "the reply composer closes; its text was saved as a draft");
  assert.equal(view.confirmDelete, null);
});

// Send to agent. One open thread with your unsent comment.
const you = { kind: "human", id: "local", name: "You" };
const unsentThread = (extra = {}) => ({ id: "t1", path: "a.txt", status: "open", awaitingReply: true, anchor: { side: "new", startLine: 2, endLine: 2, snippet: "TWO" }, messages: [{ id: "m1", actor: you, body: "Why upper case?" }], ...extra });
const agent = (address, extra = {}) => ({ address, pane: `p-${address}`, space: "space-a", tab: "tab-a", tab_name: "1", status: "idle", program: { name: "Agent" }, seq: 1, focused: false, ...extra });
// hcResult: what `hc send` answers (an Error: exec rejects; a function: awaited per call).
async function sendSetup({ hcResult, agentsList = [agent("t7")], deliverFail, cwdOf = () => "/checkout" } = {}) {
  const calls = { deliver: [], hc: [], run: [], notify: [], notices: [], options: [] };
  const harness = await modules({
    agents: () => agentsList,
    panes: () => agentsList.map(a => ({ pane: a.pane, cwd: cwdOf(a.address) })),
    focused: () => ({ space: "space-a", tab: "tab-a", pane: null, terminal: null, cwd: null }),
    exec: async (command, args, options) => {
      assert.equal(command, "hc", "Send runs hc through exec, the only call with a time limit");
      calls.hc.push(args); calls.options.push(options);
      const answer = typeof hcResult === "function" ? await hcResult() : hcResult;
      if (answer instanceof Error) throw answer;
      return answer ?? { code: 0, stdout: JSON.stringify({ started: true, status: "idle", turn: 4 }), stderr: "" };
    },
    run: (command, args) => calls.run.push([command, args]),
    notify: note => calls.notify.push(note),
    openOverlay: spec => calls.notices.push(spec),
    client: { deliver: async (_context, ids, state, target) => { calls.deliver.push([state, ids.join(","), target]); if (deliverFail) throw new Error(deliverFail); return { reviewId: "review-a", revision: 9 }; } },
  });
  harness.view.intent = null;
  harness.view.files = [{ path: "a.txt" }];
  harness.view.threads = [unsentThread()];
  return { ...harness, calls };
}

test("Send offers only exact checkout matches, puts the focused agent first, and does not guess among matches", async () => {
  const folders = { t1: "/checkout", t2: "/checkout", t3: "/checkout/src", t4: "/other", t5: "/checkout", t6: null };
  const { view, cx, drain, calls } = await sendSetup({ cwdOf: address => folders[address], agentsList: [
    agent("t1", { seq: 5 }), agent("t2", { focused: true, tab: "tab-b" }), agent("t3"), agent("t4"), agent("t5", { space: "space-b" }), agent("t6"),
  ] });
  assert.equal(view.candidates().map(a => a.address).join(), "t2,t1");
  assert.equal(view.target(), null, "focus orders the list but does not choose for the reviewer");
  view.sendTarget = "t1";
  assert.equal(view.target().address, "t1", "an eligible explicit pick wins over focus");
  folders.t1 = "/other";
  assert.equal(view.target().address, "t2", "only a matching agent can be selected");
  view.send(cx, "t1");
  await drain();
  assert.equal(calls.deliver.length + calls.hc.length, 0, "a stale click does not send to the remaining agent");
  folders.t2 = "/other";
  assert.equal(view.target(), null, "there is no fallback to another folder");
});

test("a send records uncertain, runs plain hc send, then records sent and focuses the agent", async () => {
  const { view, cx, drain, calls } = await sendSetup();
  view.threads.push(unsentThread({ id: "gone", path: "gone.txt", messages: [{ id: "gone-message", actor: you, body: "Historical question" }] }));
  view.openSend(cx);
  view.send(cx, "t7");
  await drain();
  assert.deepEqual(calls.deliver.map(call => call[0]), ["uncertain", "sent"]);
  assert.deepEqual(calls.deliver[0].slice(1), ["m1", "t7"]);
  const [args] = calls.hc;
  // Plain send: herdr-core still refuses a blocked agent and waits for a draft; never --force.
  assert.equal(JSON.stringify(args.slice(0, 3)), JSON.stringify(["send", "--json", "t7"]));
  assert.equal(args.length, 4);
  // hc send waits while a person types there (60 s or more): hc()'s fixed 30 s would cut it off.
  assert.equal(calls.options[0].timeout, 600000);
  assert.match(args[3], /thread t1 · reply in thread required/);
  assert.match(args[3], /Why upper case\?/);
  assert.ok(!args.includes("--force") && !args.includes("--if"));
  assert.equal(JSON.stringify(calls.run), JSON.stringify([["pane.focus", { terminal: "t7" }]]));
  assert.equal(view.mode, "files");
  assert.equal(view.sendNotice, null);
  assert.equal(calls.notify[0].title, "Delivered to agent");
  assert.match(calls.notify[0].body, /1 discussion to Agent \(t7\)/);
});

test("a refused send clears the record; an unclear one keeps it uncertain; a busy agent gets nothing", async () => {
  const refused = await sendSetup({ hcResult: { code: 10, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "t7 is working" } }) } });
  refused.view.send(refused.cx, "t7");
  await refused.drain();
  assert.deepEqual(refused.calls.deliver.map(call => call[0]), ["uncertain", "none"]);
  assert.equal(refused.view.sendNotice.state, "refused");
  assert.match(refused.view.sendNotice.error, /^Not sent to Agent \(t7\): t7 is working\. Nothing was typed\./);
  const unclear = await sendSetup({ hcResult: { code: 1, stdout: "", stderr: "" } });
  unclear.view.send(unclear.cx, "t7");
  await unclear.drain();
  assert.deepEqual(unclear.calls.deliver.map(call => call[0]), ["uncertain"]);
  assert.equal(unclear.view.sendNotice.state, "unconfirmed");
  assert.match(unclear.view.sendNotice.error, /^No confirmation from Agent \(t7\): hc exited 1\. It may have arrived\./);
  const busy = await sendSetup({ agentsList: [agent("t7", { status: "working" })] });
  busy.view.send(busy.cx, "t7");
  await busy.drain();
  assert.equal(busy.calls.deliver.length + busy.calls.hc.length, 0);
  const noRecord = await sendSetup({ deliverFail: "disk full" });
  noRecord.view.send(noRecord.cx, "t7");
  await noRecord.drain();
  assert.equal(noRecord.calls.hc.length, 0, "nothing is typed unless the uncertain record is durable");
});

test("only a send hc refused before typing clears the record; a lost answer stays unconfirmed and is not sent again", async () => {
  const failure = (code, kind, message, hint) => ({ code, stdout: "", stderr: JSON.stringify({ error: { kind, message, hint } }) });
  const cases = [
    [new Error("hc took longer than 600 s and was stopped"), "unconfirmed", /^No confirmation from Agent \(t7\): no answer after 10 minutes\. It may have arrived\. Check that chat before you send again\.$/],
    [failure(5, "unavailable", "studio didn't answer within 95 s", "it may still have been typed; check with hc read before retrying"), "unconfirmed", /studio didn't answer within 95 s\. It may have arrived/],
    [failure(5, "unavailable", "t7 is still starting: its output has not settled", "nothing was typed; check hc read t7, then retry"), "refused", /^Not sent to Agent \(t7\): t7 is still starting.*Nothing was typed\.$/],
    // A cancel prints no kind, and a signal can end hc with 130 too: not proof.
    [{ code: 130, stdout: "", stderr: "" }, "unconfirmed", /hc exited 130\. It may have arrived/],
    // A refusal code alone, without the kind herdr-core prints for it, is not proof either.
    [{ code: 10, stdout: "", stderr: "Killed" }, "unconfirmed", /hc exited 10\. It may have arrived/],
    [new Error("cannot run hc: No such file or directory (os error 2)"), "refused", /cannot run hc/],
  ];
  for (const [hcResult, state, text] of cases) {
    const { view, cx, drain, calls } = await sendSetup({ hcResult });
    view.openSend(cx);
    view.send(cx, "t7");
    await drain();
    assert.deepEqual(calls.deliver.map(call => call[0]), state === "refused" ? ["uncertain", "none"] : ["uncertain"], text.source);
    assert.equal(view.sendNotice.state, state);
    assert.match(view.sendNotice.error, text);
    assert.equal(calls.hc.length, 1, "never retried on its own");
    assert.equal(calls.notify.length + calls.run.length, 0, "no success toast or focus");
    assert.equal(view.mode, "send");
  }
});

test("an idle or done agent gets a plain send; hc's refusal of a blocked one types nothing and clears the record", async () => {
  // The app's "idle" includes a seen finished turn (core word "done"), and --if has no idle-or-done.
  for (const status of ["idle", "done"]) {
    const { view, cx, drain, calls } = await sendSetup({ agentsList: [agent("studio/t16d", { status })] });
    view.on = "studio";
    view.client.helperPath = () => "/home/studio/backend.py";
    view.send(cx, "studio/t16d");
    await drain();
    assert.equal(JSON.stringify(calls.hc[0].slice(0, 3)), JSON.stringify(["send", "--json", "studio/t16d"]), status);
    assert.ok(!calls.hc[0].includes("--if") && !calls.hc[0].includes("--force"));
    assert.deepEqual(calls.deliver.map(call => call[0] + " " + call[2]), ["uncertain studio/t16d", "sent studio/t16d"]);
  }
  // It turned blocked after the click: herdr-core refuses at typing time.
  const blocked = { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "t16d is blocked (permission)", hint: "typing would answer its dialog; read its screen first (hc read t16d), or --force" } }) };
  const { view, cx, drain, calls } = await sendSetup({ agentsList: [agent("studio/t16d", { status: "done" })], hcResult: blocked });
  view.on = "studio";
  view.client.helperPath = () => "/home/studio/backend.py";
  view.send(cx, "studio/t16d");
  await drain();
  assert.deepEqual(calls.deliver.map(call => call[0]), ["uncertain", "none"]);
  assert.equal(view.sendNotice.error, "Not sent to Agent (studio/t16d): t16d is blocked (permission). Nothing was typed.");
});

test("a send shows Sending while hc waits, and an answer after the checkout changed only notifies", async () => {
  const answers = [deferred(), deferred()];
  let call = 0;
  const { view, cx, drain, calls } = await sendSetup({ hcResult: () => answers[call++].promise });
  view.sendNote.set_value("Fix first");
  view.openSend(cx);
  view.send(cx, "t7");
  await settle();
  assert.equal(view.sending, true);
  assert.deepEqual({ ...view.sendNotice }, { state: "sending", target: "t7", name: "Agent" });
  view.openSend(cx);
  assert.equal(view.sendNotice?.state, "sending", "reopening Send keeps showing the send in progress");
  view.send(cx, "t7");
  assert.equal(calls.hc.length, 1, "no second send while one waits");
  view.resetContext();
  answers[0].resolve({ code: 0, stdout: "{}", stderr: "" });
  await drain();
  assert.deepEqual(calls.deliver.map(call => call[0]), ["uncertain", "sent"], "the outcome is recorded in the checkout it was sent from");
  assert.equal(calls.notify[0].title, "Delivered to agent");
  assert.equal(calls.run.length, 0, "no focus jump after the person moved on");
  assert.equal(view.mode, "send");
  assert.equal(view.sendNote.value(), "Fix first");
  assert.equal(view.sendNotice, null);
  assert.equal(view.sending, false);
  Object.assign(view, { root: "/checkout", reviewId: "review-a", files: [{ path: "a.txt" }], threads: [unsentThread()] }); // The next checkout loaded.
  view.send(cx, "t7");
  await settle();
  assert.equal(calls.hc.length, 2);
  view.resetContext();
  answers[1].reject(new Error("hc took longer than 600 s and was stopped"));
  await drain();
  assert.equal(calls.notices[0].kind, "window", "the notice does not take keyboard focus");
  assert.equal(calls.notices[0].props.errorNotice.title, "Confirmation missing");
  assert.equal(calls.notices[0].height, undefined, "a short error window uses its content height");
  assert.equal(calls.notices[0].props.errorNotice.diagnostic, "hc took longer than 600 s and was stopped");
  assert.match(calls.notices[0].props.errorNotice.message, /^No confirmation from Agent \(t7\)/);
  assert.equal(view.sendNotice, null, "the other checkout's view shows no stale notice");
});

test("only new comments in open threads are sent, also where the code changed; an unclear send goes again only on request", async () => {
  const { load } = await modules();
  const model = (await load(path.join(root, "mods/Codewalker/model.js"))).namespace;
  const sent = { id: "m0", actor: you, body: "Old", delivery: { state: "sent", target: "t1" } }, unsure = { id: "m2", actor: you, body: "Maybe", delivery: { state: "uncertain", target: "studio/t16d" } };
  const threads = [unsentThread(), unsentThread({ id: "t2", status: "resolved" }), unsentThread({ id: "t3", outdated: true }),
    unsentThread({ id: "t4", messages: [sent] }), unsentThread({ id: "t5", awaitingReply: false, messages: [unsure] })];
  assert.equal(JSON.stringify(model.sendable(threads).map(item => item.thread.id)), JSON.stringify(["t1", "t3"]));
  assert.equal(JSON.stringify(model.sendable(threads, { again: true }).map(item => item.thread.id)), JSON.stringify(["t1", "t3", "t5"]));
  assert.equal(model.uncertainCount(threads), 1);
  assert.equal(model.unconfirmedTargets(threads), "studio/t16d", "the banner names where the unconfirmed send went");
  const text = model.sendText({ items: model.sendable([threads[4]], { again: true }), root: "/my checkout", branch: "main", helper: "/app/it's/backend.py", note: " Fix first " });
  assert.ok(!text.includes("reply in thread required"), "no reply instruction unless asked");
  assert.match(text, /\nFix first\n/);
  assert.match(model.sendText({ items: model.sendable([threads[2]]), root: "/r", helper: "/h" }), /· thread t3 · code changed since/);
  assert.ok(!text.includes(" skill --repo ") && !text.includes("---"), "no reply instructions unless a discussion asks for a reply in its thread");
  const asked = model.sendText({ items: model.sendable([threads[0]]), root: "/my checkout", helper: "/app/it's/backend.py" });
  assert.match(asked, /\n---\nBefore you act, read how to answer in these threads: python3 '\/app\/it'\\''s\/backend\.py' skill --repo '\/my checkout'$/);
  assert.equal(model.utf8Bytes("aé€😀"), 1 + 2 + 3 + 4);
  // Line breaks typed in a comment stay breaks in Markdown; fenced code is untouched.
  assert.equal(model.markdownBody("a\nb\n\n- x\n- y\n```\ncode\nmore\n```\nend"), "a  \nb\n\n- x  \n- y\n```\ncode\nmore\n```\nend");
});

test("viewed marks target the displayed fingerprint, not a pending or newer file", async () => {
  const gate = deferred(), calls = [];
  const { view, cx, drain } = await modules({ client: {
    setFileViewed: (...args) => { calls.push(args); return gate.promise; },
  } });
  view.files = [{ path: "a.txt", diffFingerprint: "diff-a", viewed: false }, { path: "b.txt", diffFingerprint: "diff-b", viewed: false }];
  view.rowsFingerprint = "old-diff-a";
  view.setViewed(true, cx);
  view.rowsFingerprint = "diff-a";
  view.pendingFile = "b.txt";
  view.setViewed(true, cx);
  await settle();
  assert.equal(calls.length, 0, "stale or dimmed rows cannot mark a newer diff viewed");
  view.pendingFile = null;
  view.setViewed(true, cx);
  view.setViewed(true, cx);
  await settle();
  assert.equal(calls.length, 1, "a pending write prevents duplicate activation");
  assert.deepEqual(calls[0].slice(1), ["a.txt", "diff-a", true]);
  assert.equal(view.files[0].viewed, false, "not marked before the save succeeds");
  view.show("b.txt", { rows: [], diffFingerprint: "diff-b" });
  view.refresh = () => {};
  gate.resolve({ reviewId: "review-a", revision: 2 });
  await drain();
  assert.equal(view.files[0].viewed, true);
  assert.equal(view.files[1].viewed, false, "finishing a save after navigation does not mark the selected file");
  assert.equal(view.composer.value(), "Human question", "marking never navigates or clears a draft");
});

test("failed or superseded viewed writes cannot overwrite the current checklist", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules({ client: { setFileViewed: () => gate.promise } });
  view.files = [{ path: "a.txt", diffFingerprint: "diff-a", viewed: false }];
  view.rowsFingerprint = "diff-a";
  view.setViewed(true, cx);
  gate.reject(new Error("response lost"));
  await drain();
  assert.equal(view.files[0].viewed, false);
  assert.match(view.error, /Refresh to check/);
  assert.equal(view.viewing, null);

  const newer = deferred();
  view.client.setFileViewed = () => newer.promise;
  view.setViewed(true, cx);
  await settle();
  view.revision = 4; // Another reader has already applied a later unview.
  view.refresh = () => {};
  newer.resolve({ reviewId: "review-a", revision: 2 });
  await drain();
  assert.equal(view.files[0].viewed, false);

  const elsewhere = deferred();
  view.client.setFileViewed = () => elsewhere.promise;
  view.setViewed(true, cx);
  await settle();
  view.resetContext();
  view.files = [{ path: "a.txt", diffFingerprint: "diff-a", viewed: false }];
  elsewhere.resolve({ reviewId: "review-a", revision: 5 });
  await drain();
  assert.equal(view.files[0].viewed, false, "an old checkout's save cannot update a new checkout");
});

test("hide viewed is reversible, preserves selection and reveals changed files on refresh", async () => {
  const { view, cx } = await modules();
  view.hideViewed = true;
  view.files = [{ path: "a.txt", diffFingerprint: "diff-a", viewed: true }, { path: "b.txt", viewed: false }];
  assert.equal(view.visibleFiles().map(file => file.path).join(), "b.txt");
  assert.equal(view.file, "a.txt", "hiding a selected file does not force navigation");
  view.hideViewed = false;
  assert.equal(view.visibleFiles().length, 2);
  view.hideViewed = true;
  view.apply({ ...review(), files: [{ path: "a.txt", diffFingerprint: "diff-new", viewed: false }],
    detail: { path: "a.txt", diffFingerprint: "diff-new", rows: [] } }, {}, cx);
  assert.equal(view.visibleFiles()[0].path, "a.txt");
  assert.equal(view.rowsFingerprint, "diff-new");
  assert.equal(view.composer.value(), "Human question");
});

test("other mods can open a pinned commit review with props, and refresh keeps the resolved SHA", async () => {
  const reads = [];
  const { view, cx, drain } = await modules({
    props: () => ({ framed: true, folder: "/caller/checkout", scope: "commit", commit: "HEAD~1" }),
    client: { review: async context => { reads.push({ ...context }); return { ...review(), root: context.root, commitOid: "commit-a", parentCount: 1 }; } },
  });
  await settle(); // init's opening read starts before the test harness takes over.
  await drain();
  assert.equal(reads[0].root, "/caller/checkout");
  assert.equal(reads[0].source, "commit");
  assert.equal(reads[0].commitRef, "HEAD~1");
  assert.equal(view.fixed, true);
  assert.equal(view.commitOid, "commit-a");
  view.refresh(cx);
  await drain();
  assert.equal(reads.at(-1).commitRef, "commit-a", "a moving ref cannot silently change the commit on refresh");
  view.intent = null;
  view.commitInput.set_value("HEAD");
  view.applySource("commit", cx);
  await drain();
  assert.equal(reads.at(-1).commitRef, "HEAD", "Show explicitly resolves the input again");
  view.rootInput.set_value("/another/checkout");
  view.changeRoot(cx);
  await drain();
  assert.equal(reads.at(-1).commitRef, "HEAD", "a different checkout resolves its own commit, not the old checkout's SHA");
});

test("switching to a commit waits for the draft save and keeps the source on failure", async () => {
  const gate = deferred(), reads = [];
  const { view, cx, drain } = await modules({ client: {
    saveDraft: () => gate.promise,
    review: async context => { reads.push(context); return { ...review(), commitOid: "commit-a" }; },
  } });
  view.commitInput.set_value("HEAD~2");
  view.applySource("commit", cx);
  await settle();
  assert.equal(view.source, "uncommitted");
  gate.reject(new Error("save failed"));
  await drain();
  assert.equal(view.source, "uncommitted");
  assert.equal(reads.length, 0);
  assert.equal(view.composer.value(), "Human question");
  view.client.saveDraft = async () => ({});
  view.applySource("commit", cx);
  await drain();
  assert.equal(view.source, "commit");
  assert.equal(reads[0].commitRef, "HEAD~2");
});

test("the client carries a commit through reads, viewed writes and durable comment receipts", async () => {
  const { load } = await modules();
  const { ReviewClient } = (await load(path.join(root, "mods/Codewalker/client.js"))).namespace;
  const calls = [], writes = [];
  let revision = 1;
  const client = new ReviewClient({ helper: "/helper.py", execute: async (_command, args) => {
    calls.push(args);
    let data;
    if (args.includes("review")) data = { context: { repoRoot: "/checkout", reviewId: "review-a", revision },
      scope: "commit", commitOid: "commit-a", snapshotId: "snap-a", files: [{ path: "historical.txt", status: "modified", viewed: false, diffFingerprint: "diff-a" }],
      file: { path: "historical.txt", diffFingerprint: "diff-a", hunks: [] }, threads: [], drafts: [] };
    else { const payload = JSON.parse(args[args.indexOf("--data") + 1]); writes.push(payload); data = { reviewId: "review-a", revision: ++revision }; }
    return { code: 0, stdout: JSON.stringify({ ok: true, protocolVersion: 1, data }) };
  } });
  const context = { root: "/checkout", reviewId: "review-a", revision, source: "commit", commitRef: "commit-a", baseRef: "unrelated-branch-base" };
  // A previous comparison lacked this file. It must not trigger a retained-file fallback here.
  client.latest = { context: { reviewId: "review-a" }, scope: "uncommitted", files: [] };
  const result = await client.review(context, "historical.txt");
  assert.equal(calls[0].includes("--file"), true);
  assert.equal(calls[0][calls[0].indexOf("--commit") + 1], "commit-a");
  assert.equal(calls[0].includes("--base"), false);
  assert.equal(result.detail.diffFingerprint, "diff-a");
  assert.equal(result.commitOid, "commit-a");
  await client.setFileViewed(context, "historical.txt", "diff-a", true);
  await client.submit(context, { id: "draft-a", path: "historical.txt", snapshotId: "snap-a", anchor: { side: "new", startLine: 1, endLine: 1 } }, "Historical question", "post-a");
  assert.equal(writes[0].commit, "commit-a");
  assert.equal(writes[1].target.pendingPost.payload.commit, "commit-a", "the persisted receipt survives a moving ref or restart");
  assert.equal(writes[2].commit, "commit-a");
  assert.equal(writes[2].base, undefined);

  const model = (await load(path.join(root, "mods/Codewalker/model.js"))).namespace;
  const historical = unsentThread({ anchor: { side: "new", startLine: 1, endLine: 1, commitOid: "commit-a" } });
  const sent = model.sendText({ items: model.sendable([historical]), root: "/checkout", helper: "/helper.py" });
  assert.match(sent, /Historical commit commit-a; inspect the current code/);
});

test("returning to a mode restores its selected diff immediately and refreshes without blanking it", async () => {
  const reads = [], gate = deferred();
  const detail = (path, text) => ({ path, diffFingerprint: text, rows: [{ kind: "+", newLine: 1, text }] });
  const { view, cx, drain } = await modules({ client: { review: async context => {
    reads.push(context);
    if (context.source === "uncommitted") return gate.promise;
    return { ...review(), snapshotId: "branch-snapshot", baseRef: "main", files: [{ path: "branch.txt" }], detail: detail("branch.txt", "branch") };
  } } });
  view.intent = null;
  view.composer.set_value("");
  view.apply({ ...review(), files: [{ path: "a.txt", diffFingerprint: "original", viewed: true }], detail: detail("a.txt", "original") }, {}, cx);
  view.page = 2;
  view.baseInput.set_value("main");
  view.applySource("branch", cx);
  await drain();
  view.applySource("uncommitted", cx);
  assert.equal(view.file, "a.txt");
  assert.equal(view.rows[0]?.text, "original", "the diff is available in the switch callback, before any helper response");
  assert.equal(view.rowsSnapshot, "snapshot-b");
  assert.equal(view.rowsFingerprint, "original");
  assert.equal(view.files[0].viewed, true);
  assert.equal(view.page, 2);
  assert.equal(view.loading, false);
  await settle();
  assert.equal(reads.at(-1).source, "uncommitted");
  gate.resolve({ ...review(), snapshotId: "edited", files: [{ path: "a.txt", diffFingerprint: "edited", viewed: false }], detail: detail("a.txt", "edited") });
  await drain();
  assert.equal(view.rows[0].text, "edited");
  assert.equal(view.rowsSnapshot, "edited");
  assert.equal(view.files[0].viewed, false);
});

test("commit mode restores the pinned SHA, while Show re-resolves without clearing its old diff", async () => {
  const reads = [];
  let nextOid = "commit-a";
  const { view, cx, drain } = await modules({ client: { review: async context => {
    reads.push(context);
    const oid = context.commitRef === "HEAD" ? nextOid : context.commitRef;
    return { ...review(), snapshotId: context.source === "commit" ? oid : "working", commitOid: oid, parentCount: 1,
      files: [{ path: "a.txt" }], detail: { path: "a.txt", rows: [{ kind: "+", newLine: 1, text: oid ?? "working" }] } };
  } } });
  view.intent = null;
  view.commitInput.set_value("HEAD");
  view.applySource("commit", cx);
  await drain();
  view.applySource("uncommitted", cx);
  await drain();
  nextOid = "commit-b";
  view.applySource("commit", cx, { resolveCommit: false });
  assert.equal(view.commitOid, "commit-a");
  assert.equal(view.rows[0].text, "commit-a");
  assert.equal(view.loading, false);
  await drain();
  assert.equal(reads.at(-1).commitRef, "commit-a", "mode switching is navigation, not an implicit Show");
  view.applySource("commit", cx);
  assert.equal(view.rows[0].text, "commit-a", "Show retains the identified old commit until its replacement is ready");
  await drain();
  assert.equal(reads.at(-1).commitRef, "HEAD");
  assert.equal(view.commitOid, "commit-b");
  assert.equal(view.rows[0].text, "commit-b");
});

test("cached mode failures keep the diff readable but cannot send stale comments or change viewed marks", async () => {
  let fail = false, writes = 0;
  const { view, cx, drain } = await modules({ client: {
    review: async () => {
      if (fail) throw new Error("checkout unavailable");
      return { ...review(), files: [{ path: "a.txt", diffFingerprint: "fp" }],
        detail: { path: "a.txt", diffFingerprint: "fp", rows: [{ kind: "+", newLine: 1, text: "code" }] }, threads: [unsentThread()] };
    },
    deliver: async () => { writes++; }, setFileViewed: async () => { writes++; }, setStatus: async () => { writes++; },
  } });
  view.intent = null;
  view.refresh(cx);
  await drain();
  view.baseInput.set_value("main");
  view.applySource("branch", cx);
  await drain();
  fail = true;
  view.applySource("uncommitted", cx);
  view.target = () => ({ address: "t1", status: "idle" });
  view.send(cx, "t1");
  view.setViewed(true, cx);
  view.setStatus(view.threads[0], cx);
  view.begin({ side: "new", startLine: 1, endLine: 1 }, cx);
  await drain();
  assert.equal(writes, 0);
  assert.equal(view.intent, null);
  assert.equal(view.canAnchor(), false);
  assert.equal(view.rows[0].text, "code");
  assert.match(view.error, /last loaded comparison.*checkout unavailable/);
  fail = false;
  view.refresh(cx);
  await drain();
  assert.equal(view.canAnchor(), true);
  assert.equal(view.error, null);
});

test("late responses cannot overwrite a restored mode, and another ref or checkout never borrows its cache", async () => {
  const pending = [], reads = [];
  const { view, cx, drain } = await modules({ client: { review: context => {
    reads.push(context);
    const gate = deferred(); pending.push(gate); return gate.promise;
  } } });
  const result = (text, extra = {}) => ({ ...review(), ...extra, files: [{ path: "a.txt" }], detail: { path: "a.txt", rows: [{ kind: "+", text }] } });
  view.intent = null;
  view.apply(result("working"), {}, cx);
  view.baseInput.set_value("main");
  view.applySource("branch", cx);
  await settle();
  pending[0].resolve(result("main"));
  await drain();
  view.applySource("uncommitted", cx);
  await settle();
  view.applySource("branch", cx);
  assert.equal(view.rows[0].text, "main");
  await settle();
  pending[1].resolve(result("late working"));
  await settle();
  assert.equal(view.rows[0].text, "main");
  pending[2].resolve(result("updated main"));
  await drain();
  assert.equal(view.rows[0].text, "updated main");
  view.baseInput.set_value("release");
  view.applySource("branch", cx);
  assert.equal(view.rows.length, 0, "main's rows must not be labelled as release");
  await settle();
  pending[3].resolve(result("release", { baseRef: "release" }));
  await drain();
  view.rootInput.set_value("/other");
  view.changeRoot(cx);
  assert.equal(view.rows.length, 0, "another checkout never uses cached local content");
  await settle();
  pending[4].resolve(result("other", { root: "/other", reviewId: "other-review" }));
  await drain();
  view.applySource("uncommitted", cx);
  assert.equal(view.rows.length, 0, "changing checkout also drops inactive modes");
  await settle();
  assert.equal(reads.at(-1).root, "/other");
  pending[5].resolve(result("other working", { root: "/other", reviewId: "other-review" }));
  await drain();
});

test("returning to an empty comparison keeps the loaded empty state during refresh", async () => {
  const gate = deferred();
  let hold = false;
  const { view, cx, drain } = await modules({ client: { review: () => hold ? gate.promise : Promise.resolve(review()) } });
  view.intent = null;
  view.file = null;
  view.apply(review(), {}, cx);
  view.baseInput.set_value("main");
  view.applySource("branch", cx);
  await drain();
  hold = true;
  view.applySource("uncommitted", cx);
  assert.equal(view.root, "/checkout");
  assert.equal(view.file, null);
  assert.equal(view.files.length, 0);
  assert.equal(view.loading, false);
  gate.resolve(review());
  await drain();
});

function dockHost({ max } = {}) {
  const body = { id: "panel-body", type: "stack", active: "review", children: [{ id: "review", type: "block", content: { mod: "Codewalker" } }] };
  const panel = { id: "panel", type: "column", size: { px: 368 }, ...(max ? { max } : {}), children: [body] };
  const main = { id: "main", type: "block", content: { tab: "active" } };
  const root = { id: "work-body", type: "row", children: [main, panel] };
  const state = new Map([["layout", "personal"]]), commands = [];
  return { root, panel, main, state, commands, overrides: {
    layout: () => root, shared: key => state.get(key), setShared: (key, value) => state.set(key, value),
    run: (name, args) => {
      commands.push([name, args]);
      const node = args.id === "main" ? main : panel;
      if (name === "layout.hide") node.hidden = true;
      else if (name === "layout.show") node.hidden = false;
      else if (name === "layout.resize") node.size = args.px !== undefined ? { px: args.px } : { weight: args.weight };
      else assert.fail(`Unexpected command: ${name}`);
    },
  } };
}

test("docked expand and restore leave the current diff, cache, and unsaved draft intact", async () => {
  const host = dockHost();
  let writes = 0, commandRead = false;
  const command = deferred();
  const { view, cx, drain } = await modules({ ...host.overrides,
    nextCommand: () => { if (commandRead) return new Promise(() => {}); commandRead = true; return command.promise; },
    client: { saveDraft: async () => { writes++; } },
  });
  view.rows = [{ kind: "+", newLine: 1, text: "kept diff" }];
  view.page = 2;
  view.rememberComparison();
  const intent = view.intent, composer = view.composer, rows = view.rows, comparisons = view.comparisons;
  command.resolve("expand"); await settle();
  assert.equal(host.main.hidden, true);
  assert.equal(host.panel.size.weight, 1);
  assert.equal(view.expansionState().expanded, true);
  view.toggleExpansion(cx);
  view.reconcileExpansion(cx); await drain();
  assert.equal(host.main.hidden, false);
  assert.equal(host.panel.size.px, 368);
  assert.equal(view.expansionState().expanded, false);
  assert.equal(view.intent, intent);
  assert.equal(view.composer, composer);
  assert.equal(view.composer.value(), "Human question");
  assert.equal(view.rows, rows);
  assert.equal(view.page, 2);
  assert.equal(view.comparisons, comparisons);
  assert.equal(writes, 0, "resizing must not submit, save, or navigate a review");
});

test("pane and overlay reviews never operate on the layout's dock", async () => {
  for (const properties of [{ framed: true }, { overlay: "review-window" }]) {
    const host = dockHost();
    const { view, cx } = await modules({ ...host.overrides, props: () => properties });
    assert.equal(view.expansionState(), null);
    view.toggleExpansion(cx);
    assert.equal(host.commands.length, 0);
  }
});

test("closing an expanded dock restores the workspace through the view lifecycle", async () => {
  const host = dockHost();
  const { view, cx, drain } = await modules(host.overrides);
  view.toggleExpansion(cx);
  host.panel.hidden = true; // A key or the layout's toolbar closed the panel.
  view.reconcileExpansion(cx); await drain();
  view.reconcileExpansion(cx); await drain();
  assert.equal(host.main.hidden, false);
  assert.equal(host.panel.hidden, true, "restoring width must not reopen a closed panel");
  assert.equal(host.panel.size.px, 368);
  assert.equal(Object.keys(host.state.get("workspace.expanded.v1")).length, 0);
});

test("resolving hides a conversation immediately; reopening or returning files restores it without deleting messages", async () => {
  let saved = thread("t1", "a.txt", 1, { messages: [{ id: "m1", body: "Keep the rationale" }] });
  const { view, cx, drain } = await modules({ client: {
    setStatus: async (_context, _id, status) => ({ reviewId: "review-a", revision: 2, thread: saved = { ...saved, status } }),
    review: async () => ({ ...review(), files: [{ path: "a.txt" }], threads: [saved] }),
  } });
  view.intent = null;
  view.files = [{ path: "a.txt" }];
  view.threads = [saved];
  view.focusThread = saved.id;
  view.setStatus(saved, cx);
  await drain();
  assert.equal(view.visibleThreads().length, 0);
  assert.equal(view.focusThread, null);
  assert.equal(view.threads[0].messages[0].body, "Keep the rationale");
  view.filter = "all";
  assert.equal(view.visibleThreads()[0].id, saved.id);
  view.setStatus(view.threads[0], cx);
  await drain();
  view.filter = "active";
  assert.equal(view.visibleThreads().length, 1);
  view.apply({ ...review(), files: [], threads: [saved] }, {}, cx);
  assert.equal(view.file, null, "a removed diff is not kept open just for its history");
  assert.equal(view.visibleThreads().length, 0);
  view.apply({ ...review(), files: [{ path: "a.txt" }], threads: [saved] }, {}, cx);
  assert.equal(view.visibleThreads().length, 1);
});

test("a reply draft survives when its file leaves the diff, but its history stays hidden by default", async () => {
  const { view, cx } = await modules();
  const saved = thread("t1", "a.txt", 1);
  view.threads = [saved];
  view.intent = { ...view.intent, threadId: saved.id };
  view.apply({ ...review(), files: [], threads: [saved], detail: { path: "a.txt", rows: [], note: "Not in this diff" } }, { path: "a.txt" }, cx);
  assert.equal(view.file, "a.txt");
  assert.equal(view.visibleThreads().length, 0);
  assert.equal(view.intent.threadId, "t1");
  assert.equal(view.composer.value(), "Human question");
});

test("Clear history requires confirmation of an unchanged review and retries an uncertain result without clearing newer discussions", async () => {
  const calls = [];
  const newer = thread("new", "a.txt", 1);
  const { view, cx, drain } = await modules({ client: {
    clearHistory: async (context, commandId) => {
      calls.push({ ...context, commandId });
      if (calls.length === 1) throw new Error("answer lost");
      return { reviewId: "review-a", revision: 2, cleared: { threads: 1 } };
    },
    review: async () => ({ ...review(), revision: 4, files: [{ path: "a.txt" }], threads: [newer] }),
  } });
  view.clearHistory(cx);
  assert.equal(view.clearAttempt, null, "an open composer must be closed first");
  assert.equal(view.composer.value(), "Human question");
  view.intent = null;
  view.clearHistory(cx);
  assert.equal(calls.length, 0, "the first press only asks");
  view.revision++;
  view.clearHistory(cx);
  assert.equal(view.clearAttempt, null, "a changed review needs fresh confirmation");
  assert.equal(calls.length, 0);
  view.revision = 1;
  view.clearHistory(cx);
  view.clearHistory(cx);
  await drain();
  assert.equal(view.clearAttempt.uncertain, true);
  assert.match(view.error, /answer lost/, "clear-history error stays visible after its quiet refresh");
  assert.equal(view.revision, 4);
  view.clearHistory(cx);
  await drain();
  assert.equal(calls[0].commandId, calls[1].commandId);
  assert.equal(calls[1].revision, 1, "the confirmation's revision stays pinned");
  assert.equal(view.clearAttempt, null);
  assert.equal(view.threads[0].id, "new", "an older replay does not erase newer discussions from the view");
});

test("clearing pins the confirmed revision and refuses remote helpers without the capability", async () => {
  const { client } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", capabilities: ["history-clear"], revision: 7 } });
  const context = { on: "vps", root: "/checkout", reviewId: "review-a", revision: 3 };
  await client.review(context);
  const requests = [];
  const call = client.call.bind(client);
  client.call = (context, command, args) => { if (command === "history-clear") requests.push(JSON.parse(args[1])); return call(context, command, args); };
  await client.clearHistory(context, "clear-once");
  assert.equal(requests[0].expectedRevision, 3, "do not silently adopt a newer background read's revision");
  assert.equal(requests[0].confirmed, true);
  const old = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 7 } });
  await assert.rejects(old.client.clearHistory(context, "no-clear"), error => error.code === "remote_helper_outdated");
  assert.equal(old.calls.some(call => call.args.includes("history-clear")), false);
});

// Current-branch PR contracts: no repository-wide list or checkout operation.
const prFixture = (overrides = {}) => ({ number: 7, title: "Make retries safe", url: "https://github.com/example/taskboard/pull/7", state: "OPEN",
  author: { login: "reviewer" }, headRefName: "feature", baseRefName: "main", headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40),
  body: "Use a stable job ID.", reviewDecision: "APPROVED", statusCheckRollup: [{ name: "Tests", conclusion: "SUCCESS" }], ...overrides });

test("PR discovery uses gh's current branch, stays on its machine, and caches missing PRs without hiding auth failures", async () => {
  const { load } = await modules();
  const { PullRequestClient } = (await load(path.join(root, "mods/Codewalker/pr-client.js"))).namespace;
  let branch = "feature", answer = prFixture(), ghError = null, head = "a".repeat(40);
  const calls = [];
  const execute = async (program, args, where) => {
    calls.push({ program, args: Array.from(args), ...where });
    if (program === "git" && args.includes("symbolic-ref")) return { code: branch ? 0 : 1, stdout: branch || "", stderr: "" };
    if (program === "git" && args.includes("--verify")) return { code: 0, stdout: `${head}\n`, stderr: "" };
    if (program === "git") return { code: 0, stdout: "origin\n", stderr: "" };
    return ghError ? { code: 1, stderr: ghError } : { code: 0, stdout: JSON.stringify(answer) };
  };
  const client = new PullRequestClient(execute, { cwd: "/checkout", on: "vps" });
  const first = await client.current(null);
  assert.equal(first.pr.number, 7);
  assert.equal(first.pr.checks.label, "1 passed");
  assert.equal(calls.some(call => call.args.includes("--verify")), false, "an open PR's head is not compared with HEAD");
  assert.equal((await client.current(first)).pr.number, 7);
  assert.equal(calls.filter(c => c.program === "gh").length, 1, "watch/timer refresh does not poll GitHub");
  assert.ok(calls.every(c => c.cwd === "/checkout" && c.on === "vps"));
  assert.ok(calls.filter(c => c.program === "gh").every(c => c.args[0] === "pr" && c.args[1] === "view" && c.args[2] === "--json"), "no PR number, list, checkout or fetch");
  branch = "no-pr"; ghError = 'no pull requests found for branch "no-pr"';
  const absent = await client.current(first);
  assert.equal(absent.pr, null);
  const before = calls.length;
  await client.current(absent);
  assert.ok(calls.slice(before).some(call => call.args.includes("symbolic-ref")), "negative cache still verifies the current branch");
  assert.ok(calls.slice(before).every(call => call.program === "git"), "cached lookup stays local to the checkout and does not use gh");
  ghError = "HTTP 401: Bad credentials";
  await assert.rejects(client.current(absent, true), error => error.problem.kind === "auth");
  branch = null;
  assert.equal((await client.current(null, true)).pr, null, "detached HEAD has no current PR");
  assert.equal(calls.at(-1).program, "git");
  branch = "feature"; ghError = null; answer = prFixture({ state: "MERGED" });
  const merged = await client.current(null, true);
  assert.equal(merged.pr.number, 7, "a merged PR stays reviewable");
  assert.equal(merged.pr.headMoved, false);
  assert.ok(calls.at(-1).args.includes("--verify") && calls.at(-1).on === "vps", "HEAD is read on the checkout's machine");
  head = "c".repeat(40);
  const moved = await client.current(merged);
  assert.equal(moved.pr.headMoved, true, "a commit after the merge is noticed without asking GitHub");
  assert.equal(calls.at(-1).program, "git");
  assert.equal(await client.current(moved), moved, "an unchanged HEAD keeps the cached result");
  answer = prFixture({ state: "CLOSED" });
  assert.equal((await client.current(null, true)).pr.headMoved, true);
});

test("a branch switch during PR metadata loading cannot return the old branch's PR", async () => {
  const { load } = await modules();
  const { PullRequestClient } = (await load(path.join(root, "mods/Codewalker/pr-client.js"))).namespace;
  let branch = "feature";
  const client = new PullRequestClient(async (program, args) => {
    if (program === "git") return { code: 0, stdout: args.includes("symbolic-ref") ? branch : "origin" };
    branch = "other";
    return { code: 0, stdout: JSON.stringify(prFixture()) };
  }, { cwd: "/checkout" });
  await assert.rejects(client.current(null), /branch changed/);
});

test("PR scope saves drafts before entry, pins endpoints, and keeps the comparison when the PR merges", async () => {
  const pr = prFixture();
  let head = pr.headRefOid;
  const { view, cx, drain } = await modules({ exec: async (program, args) => ({ code: 0, stdout: program === "gh" ? JSON.stringify(pr)
    : args.includes("symbolic-ref") ? "feature\n" : args.includes("remote") ? "origin\n" : args.includes("--verify") ? `${head}\n` : "/checkout\n" }) });
  view.pullRequests.reset({ cwd: view.folder, on: view.on });
  let saves = 0;
  view.client.saveDraft = async () => { saves++; return { reviewId: view.reviewId, revision: 2 }; };
  const reads = [];
  view.client.review = async context => { reads.push({ ...context }); return { ...review(), files: [{ path: "a.txt" }], detail: null }; };
  view.applySource("pr", cx);
  await drain();
  assert.equal(saves, 1);
  assert.equal(view.source, "pr");
  assert.equal(reads[0].baseRef, pr.baseRefOid);
  assert.equal(reads[0].commitRef, pr.headRefOid);
  assert.equal(reads[0].prBranch, "feature");
  assert.equal(view.pullRequest.number, 7);
  assert.equal(view.intent, null);
  assert.equal(view.files.length, 1);
  const openReads = reads.length;
  view.prTab = "changes";
  pr.state = "MERGED";
  view.refresh(cx);
  await drain();
  assert.equal(view.pullRequests.loading, false);
  assert.equal(view.pullRequest.state, "MERGED");
  assert.equal(view.pullRequest.headMoved, false);
  assert.equal(view.prTab, "changes", "the same PR keeps its tab when it merges");
  assert.equal(view.files.length, 1);
  assert.equal(view.error, null);
  assert.equal(reads.at(-1).commitRef, pr.headRefOid, "the merged PR's head stays the comparison's end");
  assert.ok(reads.length > openReads);
  head = "c".repeat(40);
  view.refresh(cx, true);
  await drain();
  assert.equal(view.pullRequest.headMoved, true);
  assert.equal(reads.at(-1).commitRef, pr.headRefOid, "a moved branch does not move the PR comparison");
});

test("a stalled PR lookup stops loading and a retry is not overwritten by its late answer", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules();
  view.intent = null;
  view.pullRequests.client.current = (_previous, _refresh, stage) => { stage("Waiting for GitHub CLI (gh pr view)"); return gate.promise; };
  let expire;
  cx.timer.after = (_ms, action) => { expire = () => action(cx); return { cancel() {} }; };
  view.applySource("pr", cx);
  await settle();
  assert.equal(view.pullRequests.loading, true);
  expire?.();
  assert.equal(view.pullRequests.loading, false);
  assert.match(view.error.summary, /timed out.*Waiting for GitHub CLI.*Refresh/);
  view.pullRequests.client.current = async () => ({ branch: "feature", pr: null });
  view.refresh(cx);
  await settle();
  gate.resolve({ branch: "feature", pr: prFixture() });
  await drain();
  assert.equal(view.pullRequests.loading, false);
  assert.equal(view.pullRequests.previous.branch, "feature");
  assert.equal(view.pullRequest, null);
  assert.equal(view.error, null);
});

test("late PR answers cannot change another mode, and failed draft saves keep the original review", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules();
  view.intent = null;
  view.pullRequests.client.current = () => gate.promise;
  view.applySource("pr", cx);
  await settle();
  view.applySource("uncommitted", cx);
  gate.resolve({ branch: "feature", pr: prFixture() });
  await drain();
  assert.equal(view.source, "uncommitted");
  assert.equal(view.pullRequest, null);
  view.intent = { id: "unsaved", context: view.context() };
  view.composer.set_value("Keep this text");
  view.client.saveDraft = async () => { throw new Error("disk full"); };
  view.applySource("pr", cx);
  await drain();
  assert.equal(view.source, "uncommitted");
  assert.equal(view.composer.value(), "Keep this text");
  assert.match(view.error, /disk full/);
});

test("PR reads and durable comment/viewed writes carry both endpoints; old remote helpers refuse PR comparisons", async () => {
  const { client, calls } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 0, capabilities: ["pr-comparison"] } });
  const context = { root: "/checkout", on: "vps", source: "pr", reviewId: "review-a", baseRef: "b".repeat(40), commitRef: "a".repeat(40) };
  await client.review(context);
  const read = calls.find(call => call.args.includes("review"));
  assert.equal(read.args[read.args.indexOf("--base") + 1], context.baseRef);
  assert.equal(read.args[read.args.indexOf("--commit") + 1], context.commitRef);
  await client.setFileViewed(context, "a.txt", "diff-1", true, "view-pr");
  const intent = { id: "pr-draft", path: "a.txt", snapshotId: "snap", anchor: { side: "new", startLine: 1, endLine: 1 } };
  await client.submit(context, intent, "Please check this.", "post-pr");
  const mutations = calls.filter(call => call.args.includes("--data")).map(call => JSON.parse(call.args[call.args.indexOf("--data") + 1]));
  for (const payload of mutations.filter(m => m.scope)) {
    assert.equal(payload.scope, "pr");
    assert.equal(payload.base, context.baseRef);
    assert.equal(payload.commit, context.commitRef);
  }
  const old = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 0 } });
  await assert.rejects(old.client.review(context), error => error.code === "remote_helper_outdated");
  assert.ok(old.calls.length > 0 && old.calls.every(call => call.args[1] === "hello"), "old helper only receives hello, not an unsupported comparison");
});

test("PR tabs save a draft before Description and keep file selection, page and editor state on return", async () => {
  const gate = deferred();
  const { view, cx, drain } = await modules();
  view.source = "pr";
  view.prTab = "changes";
  view.page = 2;
  const rows = view.rows, intent = view.intent, file = view.file;
  view.client.saveDraft = () => gate.promise;
  view.setPRTab("description", cx);
  await settle();
  assert.equal(view.prTab, "changes", "navigation waits for the durable draft");
  gate.resolve({ reviewId: view.reviewId, revision: 2 });
  await drain();
  assert.equal(view.prTab, "description");
  assert.equal(view.intent, intent);
  assert.equal(view.composer.value(), "Human question");
  view.setPRTab("changes", cx);
  assert.equal(view.prTab, "changes");
  assert.equal(view.mode, "files");
  assert.equal(view.file, file);
  assert.equal(view.rows, rows);
  assert.equal(view.page, 2);
  assert.equal(view.intent, intent);
  view.client.saveDraft = async () => { throw new Error("disk full"); };
  view.setPRTab("description", cx);
  await drain();
  assert.equal(view.prTab, "changes", "failed saves do not hide the unsaved composer");
  assert.match(view.error, /disk full/);
});

test("PR Comments waits for the draft, reads on demand, and ignores results from the previous PR", async () => {
  const save = deferred(), late = deferred();
  const { view, cx, drain } = await modules();
  const intent = view.intent;
  let draftSaves = 0;
  view.client.saveDraft = () => { draftSaves++; return draftSaves === 1 ? save.promise : Promise.resolve({ reviewId: view.reviewId, revision: 3 }); };
  const pr = prFixture(), data = { top: [{ body: "GitHub note" }], inline: [] };
  const calls = [];
  view.pullRequests.client.current = async () => ({ branch: "feature", pr });
  view.pullRequests.client.comments = async url => { calls.push(url); return calls.length === 1 ? data : late.promise; };
  view.source = "pr";
  view.intent = null;
  view.refresh(cx);
  await drain();
  assert.equal(view.prTab, "description");
  assert.equal(calls.length, 0, "metadata does not wait for or fetch comments");

  view.setPRTab("changes", cx);
  view.intent = intent;
  view.composer.set_value("Keep this local draft");
  view.setPRTab("comments", cx);
  await settle();
  assert.equal(view.prTab, "changes");
  assert.equal(calls.length, 0);
  save.resolve({ reviewId: view.reviewId, revision: 2 });
  await drain();
  assert.equal(view.prTab, "comments");
  assert.equal(view.pullRequests.comments.data, data);
  view.setPRTab("changes", cx);
  assert.equal(view.intent, intent);
  assert.equal(view.composer.value(), "Keep this local draft");

  view.intent = null;
  view.setPRTab("comments", cx);
  view.refresh(cx, true);
  await drain();
  assert.deepEqual(calls, [pr.url], "tab revisits and background refresh do not poll GitHub comments");
  view.refresh(cx);
  await settle();
  assert.deepEqual(calls, [pr.url, pr.url], "explicit refresh reloads Comments");
  const another = prFixture({ number: 8, url: "https://github.com/example/taskboard/pull/8" });
  view.applyCurrentPullRequest({ branch: "feature", pr: another }, cx);
  late.resolve(data);
  await drain();
  assert.equal(view.prTab, "description");
  assert.equal(view.pullRequests.comments.data, null);
});

test("PR Description is the default for a new PR, not a forced destination on head refresh or discussion navigation", async () => {
  const { view, cx, drain } = await modules();
  view.source = "pr";
  view.intent = null;
  const pr = { ...prFixture(), checks: { kind: "passed", label: "1 passed" }, checksList: [] };
  view.applyCurrentPullRequest({ branch: "feature", pr }, cx);
  await drain();
  assert.equal(view.prTab, "description");
  view.setPRTab("changes", cx);
  view.applyCurrentPullRequest({ branch: "feature", pr: { ...pr, headRefOid: "c".repeat(40) } }, cx);
  await drain();
  assert.equal(view.prTab, "changes", "head updates do not move the reviewer away from Changes");
  view.setPRTab("description", cx);
  view.showThread({ id: "thread", path: view.file, anchor: {side: "new", startLine: 1, endLine: 1} }, cx);
  assert.equal(view.prTab, "changes", "Show in diff always reveals the diff, even from Description");
  view.applyCurrentPullRequest({ branch: "another", pr: { ...pr, number: 8, url: "https://github.com/example/taskboard/pull/8" } }, cx);
  await drain();
  assert.equal(view.prTab, "description");
});

test("History selections save the draft before changing comparison, and return to the last pinned commit", async () => {
  const saved = deferred(), contexts = [], oid = "a".repeat(40);
  const { view, cx, drain } = await modules({ client: {
    saveDraft: () => saved.promise,
    review: async context => { contexts.push({ ...context }); return { ...review(), commitOid: context.source === "commit" ? context.commitRef : null, parentCount: 1 }; },
  } });
  view.source = "commit"; view.commitRef = "HEAD"; view.intent.context = view.context();
  view.history.data = { commits: [{ hash: oid }] };
  assert.equal(view.history.onKey(view, { key: "down" }, cx), false, "Arrow keys in an open composer must not navigate history");
  view.history.picking = true;
  view.history.activate(view, "branch", { ref: "refs/heads/main" }, cx);
  assert.equal(view.source, "commit");
  assert.equal(view.history.picking, true);
  assert.equal(view.baseInput.value(), "");
  saved.resolve({ reviewId: "review-a", revision: 2 });
  await drain();
  assert.equal(view.source, "branch");
  assert.equal(view.base, "refs/heads/main");
  assert.equal(view.baseInput.value(), "refs/heads/main");
  assert.equal(view.history.picking, false);
  assert.equal(contexts.at(-1).baseRef, "refs/heads/main");
  view.history.data = { commits: [{ hash: oid }], branches: [{ ref: "refs/heads/main", name: "main" }, { ref: "refs/heads/topic", name: "topic" }] };
  view.history.picking = true;
  view.history.search.set_value("topic");
  assert.equal(view.history.onKey(view, { key: "enter" }, cx), true);
  await drain();
  assert.equal(view.base, "refs/heads/topic", "Enter selects the filtered branch, not a commit from the tree");
  view.history.activate(view, "commit", { hash: oid }, cx);
  await drain();
  assert.equal(view.commitOid, oid);
  assert.equal(view.commitInput.value(), oid);
  // Unsubmitted input must not move the saved History comparison on re-entry.
  view.commitInput.set_value("HEAD~9");
  view.applySource("uncommitted", cx);
  await drain();
  view.applyHistory(cx);
  await drain();
  assert.equal(view.source, "commit");
  assert.equal(view.commitOid, oid);
  assert.equal(contexts.at(-1).commitRef, oid);
  view.baseInput.set_value("main~1");
  view.applySource("branch", cx);
  await drain();
  assert.equal(view.base, "main~1", "manual refs use the same branch comparison as picker selections");
  view.baseInput.set_value("unsubmitted-ref");
  view.applySource("uncommitted", cx);
  await drain();
  view.applyHistory(cx);
  await drain();
  assert.equal(view.base, "main~1");
});

test("a failed draft save leaves the History picker, manual refs, and current comparison unchanged", async () => {
  const { view, cx, drain } = await modules({ client: { saveDraft: async () => { throw new Error("disk full"); } } });
  view.source = "branch"; view.base = "main"; view.intent.context = view.context();
  view.history.picking = true;
  view.history.activate(view, "commit", { hash: "b".repeat(40) }, cx);
  await drain();
  assert.equal(view.source, "branch");
  assert.equal(view.commitInput.value(), "HEAD");
  assert.equal(view.file, "a.txt");
  assert.equal(view.composer.value(), "Human question");
  assert.equal(view.history.picking, true);
  assert.match(view.error, /disk full/);
});

test("late History snapshots cannot replace another mode or another machine's checkout", async () => {
  const first = deferred(), second = deferred();
  const { view, cx, drain } = await modules();
  view.intent = null; view.composer.set_value(""); view.source = "branch"; view.base = "main";
  view.history.client = { snapshot: () => first.promise };
  view.history.refresh(view, cx);
  await settle();
  view.applySource("uncommitted", cx);
  first.resolve({ commits: [], branches: [], root: "/old-checkout" });
  await drain();
  assert.equal(view.history.data, null);
  view.source = "commit";
  view.history.client = { snapshot: () => second.promise };
  view.history.refresh(view, cx);
  await settle();
  view.on = "other-machine"; view.resetContext();
  second.resolve({ commits: [], branches: [], root: "/old-checkout" });
  await drain();
  assert.equal(view.history.data, null);
  assert.equal(view.history.loading, false);
  assert.equal(view.history.client.where.on, "other-machine");
});

test("History reads a real merge graph and local/remote branches without changing Git or worktree state", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codewalker-history-"));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git("init", "-b", "main"); git("config", "user.name", "Example"); git("config", "user.email", "example@example.test");
    await writeFile(path.join(directory, "base.txt"), "base\n"); git("add", "."); git("commit", "-m", "Root");
    git("switch", "-c", "topic"); await writeFile(path.join(directory, "topic.txt"), "topic\n"); git("add", "."); git("commit", "-m", "Topic");
    git("switch", "main"); await writeFile(path.join(directory, "main.txt"), "main\n"); git("add", "."); git("commit", "-m", "Main");
    git("merge", "--no-ff", "topic", "-m", "Merge topic");
    git("update-ref", "refs/remotes/origin/topic", "topic"); git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic");
    await writeFile(path.join(directory, "base.txt"), "unsaved edit\n");
    const head = git("rev-parse", "HEAD"), refs = git("show-ref"), index = await readFile(path.join(directory, ".git/index"));
    const { load } = await modules();
    const module = await load(path.join(root, "mods/Codewalker/history-client.js")); await module.evaluate();
    const execute = async (program, args, options) => {
      assert.equal(program, "git"); assert.equal(options.on, "build"); assert.equal(options.cwd, "/checkout");
      const result = spawnSync(program, args, { cwd: directory, encoding: "utf8" });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const client = new module.namespace.HistoryClient(execute, { cwd: "/checkout", on: "build" });
    const data = await client.snapshot();
    assert.equal(data.branch, "main"); assert.equal(data.head, head); assert.equal(data.commits.length, 4);
    assert.equal(data.commits[0].parents.length, 2);
    assert.equal(data.defaultBase, "refs/remotes/origin/topic", "Use the remote HEAD, not a hard-coded main branch");
    assert.equal(data.defaultBaseKind, "remote");
    assert.deepEqual(Array.from(data.branches, b => b.name).sort(), ["main", "origin/topic", "topic"]);
    const lanes = await load(path.join(root, "mods/Codewalker/lanes.js")); await lanes.evaluate();
    const graph = lanes.namespace.layoutLanes(data.commits);
    assert.ok(graph.width >= 2, "merge parents occupy distinct lanes, not a fake straight rail");
    assert.equal(graph.rows.length, data.commits.length);
    assert.equal(git("show-ref"), refs); assert.equal(git("rev-parse", "HEAD"), head);
    assert.deepEqual(await readFile(path.join(directory, ".git/index")), index);
    assert.equal(await readFile(path.join(directory, "base.txt"), "utf8"), "unsaved edit\n");
    git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    const fallback = await client.snapshot();
    assert.equal(fallback.defaultBase, "refs/heads/main"); assert.equal(fallback.defaultBaseKind, "fallback");
    git("branch", "-m", "main", "trunk");
    assert.equal((await client.snapshot()).defaultBase, null, "Do not invent a default when none is known locally");
    git("switch", "--detach"); assert.equal((await client.snapshot()).branch, null);
    // The status double-read rejects a mixed snapshot if another process moves HEAD.
    let reads = 0;
    client.execute = async (...args) => { if (args[1].includes("status") && ++reads === 2) git("reset", "--soft", "HEAD~1"); return execute(...args); };
    await assert.rejects(client.snapshot(), /checkout changed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Branch vs default leaves commit review only after saving the draft, and asks for a base when unknown", async () => {
  let fail = true;
  const contexts = [];
  const { view, cx, drain } = await modules({ client: {
    saveDraft: async () => { if (fail) throw new Error("disk full"); return { reviewId: "review-a", revision: 2 }; },
    review: async context => { contexts.push({ ...context }); return review(); },
  } });
  view.source = "commit"; view.commitOid = view.commitRef = "a".repeat(40);
  view.base = "refs/heads/custom";
  view.baseInput.set_value("unsubmitted-base");
  view.intent.context = view.context();
  view.history.data = { defaultBase: "refs/remotes/origin/main", defaultBaseKind: "remote" };
  view.history.compareBranch(view, cx);
  await drain();
  assert.equal(view.source, "commit");
  assert.equal(view.base, "refs/heads/custom");
  assert.equal(view.composer.value(), "Human question");
  assert.match(view.error, /disk full/);
  fail = false;
  view.history.compareBranch(view, cx);
  await drain();
  assert.equal(view.source, "branch");
  assert.equal(view.base, "refs/remotes/origin/main");
  assert.equal(contexts.at(-1).baseRef, "refs/remotes/origin/main");
  assert.equal(view.baseInput.value(), "refs/remotes/origin/main");
  view.source = "commit"; view.commitOid = "a".repeat(40);
  view.history.data = { defaultBase: null };
  view.history.compareBranch(view, cx);
  assert.equal(view.history.entry, "base");
  assert.equal(view.source, "commit", "An unknown default must not silently substitute HEAD or another base");
  assert.equal(view.base, "refs/remotes/origin/main");
});

test("History ref editors are exclusive, cancel without navigating, and close only after a successful comparison change", async () => {
  let fail = true, submits = 0;
  const { view, cx, drain } = await modules({ client: {
    saveDraft: async () => { if (fail) throw new Error("disk full"); return { reviewId: "review-a", revision: 2 }; },
  } });
  view.source = "branch"; view.base = "main";
  view.baseInput.set_value("main"); view.commitInput.set_value("HEAD~1");
  view.intent.context = view.context();
  view.history.openEntry("base", view, cx);
  assert.equal(view.history.entry, "base");
  view.history.openEntry("commit", view, cx);
  assert.equal(view.history.entry, "commit");
  assert.equal(view.baseInput.value(), "main");
  assert.equal(view.commitInput.value(), "HEAD~1");
  assert.equal(view.source, "branch", "Opening an editor does not change the active comparison");
  cx.stop_propagation = () => submits++;
  view.commitInput.handlers.submit({}, cx);
  await drain();
  assert.equal(view.history.entry, "commit", "A failed draft save keeps the editor and old comparison");
  assert.equal(view.source, "branch");
  assert.equal(view.composer.value(), "Human question");
  fail = false;
  view.commitInput.handlers.submit({}, cx);
  await drain();
  assert.equal(view.source, "commit");
  assert.equal(view.commitRef, "HEAD~1");
  assert.equal(view.history.entry, null);
  assert.equal(submits, 2, "Submitting a ref consumes Enter instead of also selecting a tree row");
  view.history.openEntry("commit", view, cx);
  view.history.openBranches(view, cx);
  assert.equal(view.history.entry, null, "Native branch search replaces the manual editor");
  assert.equal(view.history.picking, true);
  view.history.dismiss();
  assert.equal(view.history.picking, false);
  assert.equal(view.source, "commit", "Closing a picker does not change the displayed diff");
});

// Walkthroughs: an agent's ordered steps, each step a reply thread.
const agentActor = { kind: "agent", id: "pi", name: "Pi" }, reviewer = { kind: "human", id: "local", name: "You" };
function walkthroughFixture({ ids = ["s1", "s2", "s3"], replies = {} } = {}) {
  const steps = ids.map((id, position) => ({ id, position, title: `Step ${id}`, validity: "current",
    view: position ? { kind: "diff", path: "a.txt", side: "new", startLine: 1, endLine: 1, hunks: [{ rows: [{ kind: "add", oldLine: null, newLine: 1, text: "new" }] }] } : null,
    thread: { id: `thread-${id}`, path: position ? "a.txt" : null, status: "open", awaitingReply: false, outdated: false,
      anchor: { walkthroughId: "w1", stepId: id, validity: "current" },
      walkthrough: { id: "w1", title: "Tour", stepId: id, position, stepTitle: `Step ${id}`, stepCount: ids.length },
      messages: [{ id: `body-${id}`, actor: agentActor, body: `Body ${id}` }, ...(replies[id] ?? [])] } }));
  return { id: "w1", title: "Tour", summary: "", status: "open", author: agentActor, steps };
}
const walkthroughRead = (fixture, extra = {}) => ({ machine: null, root: "/checkout", reviewId: "review-a", revision: 5, branch: "feature", storePath: null, walkthrough: fixture, drafts: [], ...extra });

test("a walkthrough pane reads its steps, and their threads drive Send", async () => {
  const fixture = walkthroughFixture({ replies: { s2: [{ id: "mine", actor: reviewer, body: "Why?", delivery: null }] } });
  const { view, cx, drain } = await modules({ client: { walkthrough: async (_context, id) => { assert.equal(id, "w1"); return walkthroughRead(fixture); } } });
  view.intent = null; view.composer.set_value("");
  view.walkthroughId = "w1";
  view.refresh(cx);
  await drain();
  assert.equal(view.walkthrough.title, "Tour");
  assert.deepEqual(view.threads.map(thread => thread.id), ["thread-s1", "thread-s2", "thread-s3"]);
  assert.equal(view.revision, 5);
  const { load } = await modules();
  const { sendable, sendText } = (await load(path.join(root, "mods/Codewalker/model.js"))).namespace;
  const items = sendable(view.visibleThreads());
  assert.deepEqual(items.map(item => item.thread.id), ["thread-s2"], "only the step with an unsent reply");
  const text = sendText({ items, root: "/checkout", branch: "feature", helper: "/app/backend.py" });
  assert.match(text, /### Walkthrough "Tour", step 2 of 3: Step s2 · thread thread-s2/);
  assert.match(text, /walkthrough --walkthrough w1/);
  assert.doesNotMatch(text, /Body s2/, "the agent's own step text is not pasted back");
  assert.match(text, /Reviewer \(new\): Why\?/);
  const two = sendText({ items: [...items, { thread: view.threads[2], messageIds: [] }], root: "/checkout", helper: "/app/backend.py" });
  assert.equal(two.split("walkthrough --walkthrough w1").length - 1, 1, "the read command is given once per walkthrough, not per step");
  assert.ok(two.indexOf("walkthrough --walkthrough w1") > two.lastIndexOf("### Walkthrough"), "after the steps, next to the skill line");
});

test("a refresh keeps the shown step when the agent inserts steps before it", async () => {
  let fixture = walkthroughFixture();
  const { view, cx, drain } = await modules({ client: { walkthrough: async () => walkthroughRead(fixture, { revision: fixture.steps.length + 4 }) } });
  view.intent = null; view.composer.set_value("");
  view.walkthroughId = "w1";
  view.refresh(cx); await drain();
  view.goStep(2, cx); await drain();
  assert.equal(view.step, 2);
  fixture = walkthroughFixture({ ids: ["s0", "s1", "s2", "s3"] });
  view.refresh(cx, true); await drain();
  assert.equal(view.walkthrough.steps[view.step].id, "s3");
  view.goStep(99, cx);
  assert.equal(view.step, 3, "no step past the end");
});

test("moving to another step saves the reply as a draft; Continue draft restores it there", async () => {
  const saved = [];
  let drafts = [];
  const { view, cx, drain } = await modules({ client: {
    walkthrough: async () => walkthroughRead(walkthroughFixture(), { drafts }),
    saveDraft: async (context, intent, body) => { saved.push({ intent, body }); drafts = [{ id: intent.id, body, path: "a.txt", intent: { ...intent, walkthroughId: "w1" } }]; return { reviewId: "review-a", revision: 6 }; },
  } });
  view.intent = null; view.composer.set_value("");
  view.walkthroughId = "w1";
  view.refresh(cx); await drain();
  view.goStep(1, cx); await drain();
  const thread = view.stepThread(view.walkthrough.steps[1]);
  view.beginStepReply(thread, cx); await drain();
  assert.equal(view.intent.threadId, "thread-s2");
  assert.equal(view.intent.walkthroughId, "w1", "the draft names its walkthrough, so Review does not list it");
  view.composer.set_value("Half a question");
  view.goStep(2, cx); await drain();
  assert.equal(saved.at(-1).body, "Half a question");
  assert.equal(view.intent, null);
  assert.equal(view.step, 2);
  assert.equal(view.drafts.length, 1, "the next read brings the saved draft back");
  view.goStep(1, cx); await drain();
  view.beginStepReply(thread, cx); await drain();
  assert.equal(view.composer.value(), "Half a question");
  assert.equal(view.intent.threadId, "thread-s2");
});

test("arrow keys never move steps while a reply is open", async () => {
  const { view, cx, drain } = await modules({ client: { walkthrough: async () => walkthroughRead(walkthroughFixture()) } });
  view.intent = null; view.composer.set_value("");
  view.walkthroughId = "w1";
  view.refresh(cx); await drain();
  view.editing = { id: "mine", body: "Old", commandId: "c" };
  view.editor.set_value("Changed");
  view.goStep(1, cx); await drain();
  assert.equal(view.step, 0, "an unsaved edit blocks the move");
  assert.match(view.error, /Save or cancel/);
});

test("Back returns to Review's comparison and its walkthrough list; Review hides walkthrough reply drafts", async () => {
  const reads = [];
  const { view, cx, drain } = await modules({ client: {
    walkthrough: async () => { reads.push("walkthrough"); return walkthroughRead(walkthroughFixture()); },
    review: async () => { reads.push("review"); return { ...review(), walkthroughs: [{ id: "w1", title: "Tour", status: "open", stepCount: 3, replies: 0, awaitingReply: 0 }],
      drafts: [{ id: "d-review", path: "a.txt", intent: { id: "d-review", path: "a.txt" } }, { id: "d-step", path: "Saved discussion", intent: { id: "d-step", threadId: "thread-s2", walkthroughId: "w1" } }] }; },
  } });
  view.intent = null; view.composer.set_value("");
  view.draftsLoaded = false;
  view.refresh(cx); await drain();
  assert.equal(view.walkthroughs.length, 1);
  assert.deepEqual(view.drafts.map(draft => draft.id), ["d-review"]);
  view.openWalkthrough("w1", cx); await drain();
  assert.equal(view.walkthroughId, "w1");
  assert.equal(view.walkthrough.title, "Tour");
  view.closeWalkthrough(cx); await drain();
  assert.equal(view.walkthroughId, null);
  assert.equal(view.mode, "walkthroughs");
  assert.deepEqual(reads, ["review", "walkthrough", "review"]);
  assert.equal(view.walkthroughs[0].id, "w1");
});

test("deleting a walkthrough asks first, deletes its reply drafts, then returns to Review", async () => {
  const deleted = [], draftsGone = [];
  const { view, cx, drain } = await modules({ client: {
    walkthrough: async () => walkthroughRead(walkthroughFixture(), { drafts: [{ id: "d-step", body: "x", path: "a.txt", intent: { id: "d-step", threadId: "thread-s2", walkthroughId: "w1" } }] }),
    deleteWalkthrough: async (_context, id) => { deleted.push(id); return { reviewId: "review-a", revision: 9 }; },
    deleteDraft: async (_context, id) => { draftsGone.push(id); return { reviewId: "review-a", revision: 10 }; },
  } });
  view.intent = null; view.composer.set_value("");
  view.draftsLoaded = false;
  view.walkthroughId = "w1";
  view.refresh(cx); await drain();
  view.deleteWalkthrough(cx); await drain();
  assert.deepEqual(deleted, [], "the first click only asks");
  assert.equal(view.walkthroughConfirm, "w1");
  view.deleteWalkthrough(cx); await drain();
  assert.deepEqual(deleted, ["w1"]);
  assert.deepEqual(draftsGone, ["d-step"]);
  assert.equal(view.walkthroughId, null);
});

test("walkthrough rows keep gaps between hunks, and labels name the version", async () => {
  const { load } = await modules();
  const { excerptRows, viewLabel, stepIndex } = (await load(path.join(root, "mods/Codewalker/walkthrough-model.js"))).namespace;
  const rows = excerptRows({ kind: "diff", hunks: [{ rows: [{ kind: "delete", oldLine: 4, newLine: null, text: "a" }, { kind: "add", oldLine: null, newLine: 4, text: "A" }] },
    { rows: [{ kind: "context", oldLine: 39, newLine: 40, text: "b" }] }] });
  assert.deepEqual(Array.from(rows, row => row.kind), ["-", "+", "@", " "]);
  assert.equal(rows[2].text, "⋯ line 40");
  assert.deepEqual({ ...viewLabel({ kind: "diff", path: "a", side: "old", startLine: 2, endLine: 3 }) }, { path: "a", detail: "Removed lines 2–3" });
  assert.deepEqual({ ...viewLabel({ kind: "diff", path: "a", startLine: null }) }, { path: "a", detail: "Whole diff" });
  assert.deepEqual({ ...viewLabel({ kind: "source", path: "a", rev: "base", startLine: 1, endLine: 1 }) }, { path: "a", detail: "Old version · line 1" });
  assert.equal(viewLabel(null), null);
  assert.equal(stepIndex({ steps: [{ id: "a" }, { id: "b" }] }, "gone", 5), 1);
});

test("a remote helper without walkthroughs is refused before it runs", async () => {
  const { client, calls } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", revision: 2 } });
  await assert.rejects(client.walkthrough({ on: "vps", root: "/checkout" }, "w1"), error => error.code === "remote_helper_outdated");
  assert.equal(calls.some(call => call.args.includes("walkthrough")), false);
});

// Diagnostics may contain several lines, shell metacharacters and indentation.
// Rendering (or a refresh before the click) must not change what gets copied.
test("Copy error writes the rendered message verbatim only when clicked", async () => {
  const { view } = await modules();
  const text = "  first line\n" + "λ".repeat(2000) + "\n$(echo untouched)\n";
  const writes = [];
  view.button = (id, label, click) => ({ id, label, click });
  view.error = text;
  const button = view.copyErrorButton("review-error", view.error);
  view.error = "newer error";
  assert.deepEqual(writes, []);
  assert.equal(button.label, "Copy error");
  button.click({ write_to_clipboard: value => writes.push(value) });
  assert.deepEqual(writes, [text]);
  assert.equal(view.error, "newer error");
});

test("history, PR and malformed helper responses keep long multiline diagnostics", async () => {
  const message = "  authentication required\n" + "detail\n".repeat(350) + "last line\n";
  const execute = async () => ({ code: 1, stdout: "", stderr: message });
  const { view, cx, drain, load } = await modules();
  view.source = "branch";
  view.history.client.execute = execute;
  view.history.refresh(view, cx);
  await drain();
  assert.ok(view.history.error.endsWith(message));
  view.source = "pr";
  view.pullRequests.client.execute = async (program, args) => program === "git"
    ? { code: 0, stdout: args.includes("remote") ? "origin\n" : "topic\n" } : execute();
  view.pullRequests.refresh(view, cx);
  await drain();
  assert.match(view.error.summary, /Sign in to GitHub CLI/);
  assert.ok(!view.error.summary.includes(message), "recognized failures keep concise guidance");
  view.button = (_id, _label, click) => click;
  let copied;
  view.copyErrorButton("review-error", view.error.summary, view.error.diagnostic)({ write_to_clipboard: value => { copied = value; } });
  assert.equal(copied, `${view.error.summary}\n\n${message}`);
  const { ReviewClient } = (await load(path.join(root, "mods/Codewalker/client.js"))).namespace;
  const client = new ReviewClient({ helper: "/helper", execute });
  await assert.rejects(client.invoke({ root: "/checkout" }, "review", []), err => err.message.endsWith(message));
  await assert.rejects(client.helperFor({ on: "machine" }), err => err.message.includes(message));
});


test("a folder outside a worktree is empty, recovers on refresh, and does not mask missing folders", async () => {
  const { view, cx, drain } = await modules();
  const fail = (code, message, details) => Object.assign(new Error(message), { code, details });
  let error = fail("not_repository", "folder is not inside a Git worktree", { reason: "not_worktree" });
  view.client.review = async () => { if (error) throw error; return review(); };
  view.refresh(cx);
  await drain();
  assert.equal(view.outsideWorktree, true);
  assert.equal(view.error, null);
  error = null;
  view.refresh(cx, true);
  await drain();
  assert.equal(view.outsideWorktree, false);
  assert.equal(view.snapshotId, "snapshot-b");
  error = fail("not_repository", "repository folder does not exist");
  view.refresh(cx);
  await drain();
  assert.equal(view.outsideWorktree, false);
  assert.equal(view.error, error.message);
});

test("PR discovery and walkthrough reads use the same no-worktree state", async () => {
  const { view, cx, drain } = await modules();
  view.source = "pr";
  view.pullRequests.client.current = async () => { throw Object.assign(new Error("not a repository"), { code: "not_worktree" }); };
  view.refresh(cx);
  await drain();
  assert.equal(view.outsideWorktree, true);
  assert.equal(view.error, null);
  view.pullRequests.client.current = async () => ({ branch: null, pr: null });
  view.refresh(cx);
  await drain();
  assert.equal(view.outsideWorktree, false);
  view.walkthroughId = "tour";
  view.client.walkthrough = async () => { throw Object.assign(new Error("folder is not inside a Git worktree"), { code: "not_repository", details: { reason: "not_worktree" } }); };
  view.refresh(cx);
  await drain();
  assert.equal(view.outsideWorktree, true);
  assert.equal(view.error, null);
});

test("discard all and per-file require confirmation, check freshness, and protect open drafts", async () => {
  const calls = [];
  let refreshed = 0;
  const fileA = { path: "a.txt", status: "M", rawStatus: "modified", diffFingerprint: "fp-a" };
  const fileB = { path: "b.txt", status: "A", rawStatus: "untracked", diffFingerprint: "fp-b" };
  const { view, cx, drain } = await modules({ client: {
    discardChanges: async (context, options) => { calls.push({ context, options }); return { reviewId: "review-a", discarded: { all: Boolean(options.all), paths: options.all ? ["a.txt", "b.txt"] : [options.path] } }; },
    review: async () => { refreshed++; return { ...review(), files: [], threads: [] }; },
  } });
  view.files = [fileA, fileB];
  view.rowsFingerprint = "fp-a";
  view.rowsSnapshot = "snapshot-a";

  // Open non-empty composer blocks discard and preserves text.
  view.requestDiscard(null, cx);
  assert.equal(view.discardAttempt, null);
  assert.equal(view.composer.value(), "Human question");
  assert.match(view.error, /Close the composer/i);

  // Empty composer closes cleanly and opens per-file confirmation.
  view.composer.set_value("");
  view.requestDiscard(fileA, cx);
  assert.equal(view.intent, null);
  assert.equal(view.discardAttempt.all, false);
  assert.equal(view.discardAttempt.path, "a.txt");
  assert.equal(calls.length, 0, "first click only asks");

  // A changed file fingerprint invalidates the pending confirmation.
  view.files = [{ ...fileA, diffFingerprint: "fp-a-new" }, fileB];
  view.confirmDiscard(cx);
  assert.equal(view.discardAttempt, null);
  assert.equal(calls.length, 0);
  assert.match(view.error, /file changed/i);

  // Fresh per-file discard runs and clears the discarded file.
  view.rowsFingerprint = "fp-a-new";
  view.requestDiscard(view.files[0], cx);
  view.confirmDiscard(cx);
  await drain();
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0].options }, { path: "a.txt", snapshotId: "snapshot-a", diffFingerprint: "fp-a-new" });
  assert.equal(view.discardAttempt, null);
  assert.equal(refreshed, 1);

  // Wholesale discard checks snapshotId freshness and clears all files.
  view.files = [fileA, fileB];
  view.snapshotId = "snapshot-c";
  view.requestDiscard(null, cx);
  assert.equal(view.discardAttempt.all, true);
  assert.equal(view.discardAttempt.untracked, 1);
  view.snapshotId = "snapshot-d";
  view.confirmDiscard(cx);
  assert.equal(view.discardAttempt, null);
  assert.equal(calls.length, 1, "stale snapshot blocks wholesale discard");
  view.requestDiscard(null, cx);
  view.confirmDiscard(cx);
  await drain();
  assert.equal(calls.length, 2);
  assert.deepEqual({ ...calls[1].options }, { all: true, snapshotId: "snapshot-d" });
  assert.equal(view.files.length, 0);

  // Non-uncommitted scopes cannot discard.
  view.files = [fileA];
  view.file = "a.txt";
  view.rowsFingerprint = "fp-a";
  for (const scope of ["branch", "commit", "pr"]) {
    view.source = scope;
    assert.equal(view.canDiscardAll(), false);
    assert.equal(view.canDiscardFile(fileA), false);
  }
});

test("discardChanges requires the discard-changes capability on remote helpers", async () => {
  const { client, calls } = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", capabilities: ["discard-changes"], revision: 2 } });
  const context = { on: "vps", root: "/checkout", reviewId: "review-a", revision: 2 };
  await client.discardChanges(context, { all: true, snapshotId: "snap-1" });
  const call = calls.find(entry => entry.args.includes("discard"));
  assert.ok(call && call.on === "vps");
  const payload = JSON.parse(call.args[call.args.indexOf("--data") + 1]);
  assert.equal(payload.confirmed, true);
  assert.equal(payload.all, true);
  assert.equal(payload.snapshotId, "snap-1");
  const old = await remoteClient({ vps: { helper: "/home/vps/.local/share/herdr-codewalker/backend.py", capabilities: [], revision: 2 } });
  await assert.rejects(old.client.discardChanges(context, { all: true, snapshotId: "snap-1" }), error => error.code === "remote_helper_outdated");
  assert.equal(old.calls.some(entry => entry.args.includes("discard")), false);
});

test("remote capability checks fall back to a newer installed mod helper and pick up manual updates without restart", async () => {
  const { load } = await modules();
  const { ReviewClient } = (await load(path.join(root, "mods/Codewalker/client.js"))).namespace;
  const helpers = {
    ".local/share/herdr-codewalker/backend.py": { path: "/home/circle/.local/share/herdr-codewalker/backend.py", capabilities: ["data-parts", "history-clear", "pr-comparison", "walkthroughs"] },
    ".config/herdr-app/mods/Codewalker/backend.py": { path: "/home/circle/.config/herdr-app/mods/Codewalker/backend.py", capabilities: ["data-parts", "history-clear", "pr-comparison", "walkthroughs", "discard-changes"] },
  };
  const calls = [];
  const reply = data => ({ code: 0, stdout: JSON.stringify({ ok: true, protocolVersion: 1, data }), stderr: "" });
  const execute = async (_cmd, args, options) => {
    calls.push({ args, on: options?.on ?? null });
    if (args[1] === "hello") {
      const entry = helpers[args[0]];
      if (!entry) return { code: 2, stdout: "", stderr: `python3: can't open file '/home/circle/${args[0]}': [Errno 2] No such file or directory` };
      return reply({ helper: entry.path, helperVersion: 3, capabilities: entry.capabilities, git: "/usr/bin/git", storePath: "/home/circle/reviews.sqlite3" });
    }
    if (args.includes("review")) {
      return reply({ context: { repoRoot: "/checkout", reviewId: "review-a", revision: 0, branch: "develop", storePath: "/home/circle/reviews.sqlite3" },
        scope: "uncommitted", snapshotId: "snap-1", files: [], file: null, threads: [], drafts: [] });
    }
    return reply({ reviewId: "review-a", discarded: { all: true, paths: ["a.txt"] } });
  };
  const client = new ReviewClient({ helper: "/app/mods/Codewalker/backend.py", execute });
  const context = { on: "circle", root: "/checkout", source: "uncommitted", reviewId: "review-a", revision: 0 };

  // Initial review caches the first installed helper (.local/share).
  await client.review(context);
  assert.equal(client.helperPath(context), "/home/circle/.local/share/herdr-codewalker/backend.py");

  // Discard re-probes, finds the mod helper with discard-changes, switches to it, and runs there.
  await client.discardChanges(context, { all: true, snapshotId: "snap-1" });
  const discardCall = calls.find(entry => entry.args.includes("discard"));
  assert.equal(discardCall.args[0], "/home/circle/.config/herdr-app/mods/Codewalker/backend.py");
  assert.equal(client.helperPath(context), "/home/circle/.config/herdr-app/mods/Codewalker/backend.py");

  // When no helper has the capability yet, updating it manually works on the next try without restart.
  const onlyOld = { ".local/share/herdr-codewalker/backend.py": { path: "/home/vps/.local/share/herdr-codewalker/backend.py", capabilities: [] } };
  const client2 = new ReviewClient({ helper: "/app/mods/Codewalker/backend.py", execute: async (_cmd, args) => {
    if (args[1] === "hello") {
      const entry = onlyOld[args[0]];
      if (!entry) return { code: 2, stdout: "", stderr: "No such file" };
      return reply({ helper: entry.path, helperVersion: 3, capabilities: entry.capabilities, git: "/usr/bin/git", storePath: "/home/vps/reviews.sqlite3" });
    }
    return reply({ reviewId: "review-a", discarded: { all: true, paths: ["a.txt"] } });
  } });
  const vps = { on: "vps", root: "/checkout", source: "uncommitted", reviewId: "review-a", revision: 0 };
  await assert.rejects(client2.discardChanges(vps, { all: true, snapshotId: "snap-1" }), error => error.code === "remote_helper_outdated");
  onlyOld[".local/share/herdr-codewalker/backend.py"].capabilities = ["discard-changes"];
  const result = await client2.discardChanges(vps, { all: true, snapshotId: "snap-1" });
  assert.equal(result.discarded.all, true);
});

test("failed discard keeps its error visible across quiet refreshes until dismissed or refreshed explicitly", async () => {
  let failRead = false;
  const fileA = { path: "a.txt", status: "M", rawStatus: "modified", diffFingerprint: "fp-a" };
  const { view, cx, drain } = await modules({ client: {
    discardChanges: async () => {
      const error = new Error("The helper on circle cannot discard changes.");
      error.code = "remote_helper_outdated";
      throw error;
    },
    review: async () => {
      if (failRead) throw new Error("transient read failure");
      return { ...review(), files: [fileA], detail: { path: "a.txt", diffFingerprint: "fp-a", rows: [{ kind: "+", text: "x" }], note: null } };
    },
  } });
  view.intent = null;
  view.files = [fileA];
  view.file = "a.txt";
  view.rowsFingerprint = "fp-a";
  view.rowsSnapshot = "snapshot-a";

  view.requestDiscard(fileA, cx);
  view.confirmDiscard(cx);
  await drain();
  assert.match(view.error, /Could not discard changes: The helper on circle cannot discard changes\./);

  // Periodic background quiet refresh does not wipe the discard error.
  view.refresh(cx, true);
  await drain();
  assert.match(view.error, /Could not discard changes:/);

  // Explicit Refresh clears the action error.
  view.refresh(cx);
  await drain();
  assert.equal(view.error, null);

  // Read errors still clear automatically once a quiet refresh succeeds.
  failRead = true;
  view.refresh(cx, true);
  await drain();
  assert.match(view.error, /transient read failure/);
  failRead = false;
  view.refresh(cx, true);
  await drain();
  assert.equal(view.error, null);
});
