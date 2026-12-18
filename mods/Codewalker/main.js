import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, v_resizable, resizable_panel, Button, Checkbox, InputState, Input, TextareaState, Textarea, TextView } from "gpui-base";
import { props, spaces, panes, focused, agents, exec, run, notify, appHome, theme, settings, openOverlay, closeOverlay, nextCommand, watchFolder, layout, shared, setShared } from "herdr";
import { ReviewClient, HUMAN, machineOf } from "./client.js";
import { PullRequests } from "./pull-requests.js";
import { History } from "./history.js";
import { dockExpand, RESTORE_TIMEOUT } from "./dock-expand.js";
import { walkthroughBody, walkthroughList } from "./walkthrough.js";
import { stepIndex } from "./walkthrough-model.js";
import { PAGE_ROWS, newId, anchorLabel, rowAnchor, lineOf, splitPath, tint, actorLabel, threadLine, threadIsOutdated, timestamp, readableError, pageRows, activeThreads, discussionGroups, sendable, uncertainCount, unconfirmedTargets, sendText, utf8Bytes, markdownBody, quote, colorRows, syntaxColors } from "./model.js";

const stop = (_event, cx) => cx.stop_propagation();
// Recently viewed diffs for the current snapshot only; bounded by files and rows.
const CACHE_FILES = 24, CACHE_ROWS = 60_000;
// One last comparison per scope, only for this checkout. Never cache an editor,
// pending mutation or draft receipt. Cached discussions stay read-only until refreshed.
const COMPARISON_FIELDS = ["root", "reviewId", "snapshotId", "revision", "branch", "headOid", "resolvedBase",
  "commitOid", "commitParents", "files", "threads", "note", "file", "rows", "fileNote",
  "rowsSnapshot", "rowsFingerprint", "page", "from", "walkthroughs"];
// Git's object/log writes never change a review; everything else may.
const GIT_NOISE = /\/\.git\/(?:objects|logs)\//;
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ICON = Object.fromEntries(["git-branch", "plus", "message", "refresh", "folder", "x", "check", "pencil", "reply", "trash", "send", "maximize-2", "minimize-2", "arrow-left", "book-open"].map(name => [name, `mods/Codewalker/icons/${name}.svg`]));
const REVIEW_DOCK = { panel: "panel", stack: "panel-body", child: "review" };
const panelExpander = dockExpand({ layout, run, shared, setShared });
// Icons are Lucide (ISC), written by scripts/lucide_icons.py; see icons/LICENSE.
// Diff columns: old and new line numbers, the hover comment button, the +/− sign.
const MARK_W = 22, SIGN_W = 16;
// Docked beside the agent, Review stacks files above the diff. Wider, they sit side by side.
const SPLIT_W = 760, COMPACT_W = 560;

// Merged and closed PRs stay reviewable; the badge keeps them from reading as open.
function prStateBadge(state) {
  const t = theme(), merged = state === "MERGED", color = merged ? t.ansi5 : t.ansi1;
  return h_flex().id("pr-state").flex_none().h(22).px(7).rounded(5).border_1().border_color(tint(color, 0x66)).bg(tint(color, 0x1a))
    .items_center().text_size(11).text_color(color).child(merged ? "Merged" : "Closed");
}

// Ids and addresses on another machine carry its name ("vps/t7"); ones here do not.
const idMachine = id => typeof id === "string" && id.includes("/") ? id.split("/")[0] : null;

// Like Changes: the focused terminal's folder, else the active space's. Focus
// in a mod (Review itself) has no folder; then only a space switch moves it.
function location(shownSpace) {
  const space = spaces().find(s => s.active), f = focused();
  if (!space) return null;
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const cwd = pane?.cwd || f?.cwd || null;
  const on = f?.pane === null && cwd ? idMachine(f.terminal) : space.machine ?? null;
  const folder = cwd ?? (space.id !== shownSpace ? space.folder : null);
  return folder ? { space: space.id, folder, on, key: JSON.stringify([folder, on]) } : null;
}
// hc send refusals that herdr-core (0.1.21) raises before typing, as exit code
// and the error kind it prints; both must match. The core also marks a refusal
// with the hint "nothing was typed" (e.g. unavailable: still starting).
// Anything else, including exit 130 (a cancel prints no kind) and a send
// without an answer, may have been typed: confirmation is missing.
const REFUSED = new Map([[3, "not_found"], [4, "machine_unknown"], [6, "invalid_params"], [7, "needs_target"], [9, "blocked"], [10, "status_mismatch"], [11, "finished"]]);
// hc send holds while a person types in that terminal (draft_wait, 60 s by
// default, counted from their last key, so it has no fixed end) and a remote
// send waits while the line is alive. hc() stops after 30 s; give the app's
// maximum. Stopping hc cancels a send that was not typed yet, but one already
// typed stays: a timeout is never proof either way.
const SEND_TIMEOUT_MS = 600000;
const SEND_WARN_BYTES = 8192;
const RECOVER_POST = "An earlier post may have succeeded. Post again to recover its exact saved command.";
const READY = new Set(["idle", "done"]);
const within = (folder, root) => folder === root || folder.startsWith(root.endsWith("/") ? root : `${root}/`);

// Review as a pane right of the focused pane, with that pane's folder; if this
// tab already has one, close it instead.
function toggleReviewPane() {
  const all = panes(), here = all.find(p => p.focused);
  if (!here) return;
  const open = all.find(p => p.mod === "Codewalker" && p.tab === here.tab);
  if (open) return run("pane.close", { pane: open.pane });
  run("pane.split", { direction: "right", pane: here.pane, mod: "Codewalker", props: { framed: true, ...(here.cwd ? { folder: here.cwd, ...(idMachine(here.pane) ? { on: idMachine(here.pane) } : {}) } : {}) } });
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The side panel ("panel" / "panel-body") when this layout docks Review in it.
function reviewPanel() {
  const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
  if (!panel || !body?.children?.some(c => c.id === "review")) return null;
  return { on: !panel.hidden && body.active === "review" };
}

// Host toasts cannot contain mod buttons. These errors can outlive the view
// that raised them; show a non-focusing notice without changing checkouts.
function showErrorNotice(title, message, diagnostic) {
  openOverlay({ mod: "Codewalker", kind: "window", width: 400, props: { errorNotice: { title, message, diagnostic } } });
}

function toggleReviewPanel(on) {
  if (on && panelExpander.state(REVIEW_DOCK).expanded) {
    const error = panelExpander.restore();
    if (error) { showErrorNotice("Could not restore panel", error); return; }
  }
  if (on) run("layout.hide", { id: "panel" });
  else { run("layout.select", { stack: "panel-body", child: "review" }); run("layout.show", { id: "panel" }); }
}

// The key: the side panel when the layout docks Review, else a pane.
function toggleReview() {
  const docked = reviewPanel();
  if (docked) toggleReviewPanel(docked.on);
  else toggleReviewPane();
}

// A Review button for a layout's tab bar: a block beside the shipped tabs mod,
// the same control as its Files and Changes buttons.
function reviewButton() {
  const t = theme(), on = Boolean(reviewPanel()?.on);
  return h_flex().size_full().pr(10).justify_end().items_center().bg(t.chrome)
    .when(props()?.bare !== true, el => el.border_b(1).border_color(t.border))
    .child(h_flex().id("panel-review").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12)
      .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
      .on_click(() => toggleReviewPanel(on))
      .child(svg("mods/Codewalker/review.svg").size(14)).child("Review"));
}

export default class Codewalker extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.errorNotice) { this.errorNotice = p.errorNotice; return; }
    // props {toolbar: true}: only the tab-bar button. The shipped tab bar
    // remembers the side panel per space for the panels in "workspace.panels".
    if (p.toolbar) {
      this.toolbar = true;
      const panels = shared("workspace.panels") ?? ["files", "changes"];
      if (!panels.includes("review")) setShared("workspace.panels", [...panels, "review"]);
      return;
    }
    // mod.open Codewalker (a key): only a launcher. It toggles Review (the side
    // panel when the layout docks it, else a pane), then closes itself.
    if (p.launch) {
      this.launcher = true;
      cx.spawn(async () => { toggleReview(); closeOverlay(p.overlay); });
      return;
    }
    // A window opened for one space keeps it. The docked panel follows focus.
    this.fixed = Boolean(p.space || p.folder);
    // Opened as a pane (pane.split with props {framed: true}): Herdr draws the
    // frame and a header with the name, so Review draws neither.
    this.framed = p.framed === true;
    const space = spaces().find(s => s.id === p.space) ?? spaces().find(s => s.active);
    const here = this.fixed ? null : location(null);
    this.spaceId = here?.space ?? space?.id ?? null;
    this.followed = here?.key ?? null;
    this.folder = p.folder ?? here?.folder ?? space?.folder ?? "";
    // A pinned folder is on this computer unless `on` names its machine: the
    // active space at start must never choose where a stored path is read.
    this.on = (p.on !== undefined ? p.on : p.folder ? null : here ? here.on : space?.machine) || null;
    this.askReply = false;
    // Public pane/layout props: folder, scope, base (branch), commit (commit).
    this.source = p.scope ?? "uncommitted";
    this.base = typeof p.base === "string" ? p.base : "";
    this.commitRef = typeof p.commit === "string" ? p.commit : "";
    this.commitOid = null;
    // props.walkthrough: this view shows that walkthrough; Back returns to Review.
    this.walkthroughId = typeof p.walkthrough === "string" && p.walkthrough ? p.walkthrough : null;
    this.walkthrough = null;
    this.walkthroughs = [];
    this.walkthroughConfirm = null;
    this.step = 0;
    this.prBase = this.prHead = this.prBranch = null;
    this.pullRequest = null;
    this.prTab = "description";
    this.pullRequests = new PullRequests(exec, { cwd: this.folder, on: this.on });
    this.history = new History(exec, { cwd: this.folder, on: this.on });
    this.historySource = this.source === "commit" ? "commit" : "branch";
    this.file = null;
    this.pendingFile = null;
    this.rowsSnapshot = null;
    this.rowsFingerprint = null;
    this.viewing = null;
    this.cache = new Map();
    this.comparisons = new Map();
    this.cachedComparison = false;
    this.reading = false;
    this.queued = null;
    this.watched = new Set();
    this.expanded = new Set();
    this.hoverRow = null;
    this.drag = null;
    this.page = 0;
    // History is opt-in across the file list, inline cards, and Discussions.
    this.mode = "files";
    this.filter = "active";
    this.clearAttempt = null;
    this.discardAttempt = null;
    this.discarding = false;
    this.headOid = undefined;
    this.hideViewed = false;
    // Show in diff: the row the diff starts at, the thread to place, the card to mark.
    this.from = null;
    this.jumpTo = null;
    this.focusThread = null;
    this.files = [];
    this.threads = [];
    this.rows = [];
    // Until the first size report: a docked panel is narrow, a window wide.
    this.width = this.fixed || p.overlay ? 1100 : 400;
    this.height = 800;
    this.cols = { num: 46, inset: 46 * 2 + MARK_W, edge: 16 };
    this.loading = false;
    this.saving = false;
    this.draftStatus = "";
    this.error = null;
    this.readError = null;
    this.contextVersion = 0;
    this.handle = cx.focus_handle();
    this.client = new ReviewClient({ helper: p.helper ?? `${appHome()}/mods/Codewalker/backend.py` });
    this.rootInput = InputState.new({ placeholder: "Absolute path of a Git checkout", value: this.folder });
    this.baseInput = InputState.new({ placeholder: "Base ref, e.g. main", value: this.base });
    this.commitInput = InputState.new({ placeholder: "Commit SHA or ref, e.g. HEAD~1", value: this.commitRef || "HEAD" });
    this.commitInput.on("change", (_event, cx) => cx.notify());
    this.composer = TextareaState.new({ placeholder: "Leave a comment", rows: 3 });
    this.composer.set_auto_grow(3, 7);
    this.composer.on("change", (_event, cx) => {
      this.draftStatus = "Saving draft…";
      this.draftTimer?.cancel();
      this.draftTimer = cx.timer.after(300, cx => this.persistDraft(cx));
      cx.notify();
    });
    this.composer.on("submit", (event, cx) => { if (event.secondary && !event.shift) this.submit(cx); });
    // Send to agent: the chosen terminal, an optional note, and the last outcome.
    this.sendTarget = null;
    this.sendAgain = false;
    this.sending = false;
    this.sendNotice = null;
    this.sendNote = InputState.new({ placeholder: "Optional note for the agent" });
    this.sendNote.on("change", (_event, cx) => cx.notify());
    // One message edit at a time, in place of the message body.
    this.editing = null;
    this.confirmDelete = null;
    this.editor = TextareaState.new({ rows: 3 });
    this.editor.set_auto_grow(2, 8);
    this.editor.on("change", (_event, cx) => cx.notify());
    this.editor.on("submit", (event, cx) => { if (event.secondary && !event.shift) this.saveEdit(cx); });
    this.rootInput.on("submit", (_event, cx) => this.changeRoot(cx));
    this.baseInput.on("submit", (_event, cx) => { cx.stop_propagation(); this.applySource("branch", cx); });
    this.baseInput.on("change", (_event, cx) => cx.notify());
    this.commitInput.on("submit", (_event, cx) => { cx.stop_propagation(); this.applySource("commit", cx); });
    this.refresh(cx);
    // Folder watches drive refresh (see watch); this slow timer only covers missed events.
    cx.timer.every(15000, cx => { if (!this.reading) this.refresh(cx, true); });
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.handle.focus();
        if (command === "refresh") this.refresh(cx);
        if (command === "expand") this.toggleExpansion(cx);
        cx.notify();
      }
    });
  }

  // One control family: 26px (22px small), like Herdr's toolbar. Ghost buttons sit inside cards.
  button(id, label, action, o = {}) {
    const t = theme(), enabled = o.enabled !== false, size = o.small ? 22 : 26;
    const fg = !enabled ? t.dim : o.danger ? t.ansi1 : o.primary ? t.solid_foreground : o.selected ? t.foreground : t.muted;
    const bg = o.danger ? tint(t.ansi1, 0x1a) : o.primary ? (enabled ? t.solid : t.raised) : o.selected ? t.selected : "#00000000";
    const body = h_flex().gap(5).items_center().justify_center().text_color(fg)
      .when(Boolean(o.icon), el => el.child(svg(o.icon).size(o.small ? 12 : 13).flex_none().text_color(fg)))
      .when(Boolean(label), el => el.child(label));
    return Button.new(id).h(size).flex_none().rounded(6).text_size(o.small ? 11 : 12).text_color(fg).bg(bg)
      .when(Boolean(label), el => el.px(o.small ? 7 : 10)).when(!label, el => el.w(size))
      // A labelled button always shows its edge; only icon-only ghosts are bare.
      .when(!o.primary && (!o.ghost || Boolean(label)), el => el.border_1().border_color(o.danger ? tint(t.ansi1, 0x66) : t.border))
      .when(enabled, el => el.cursor_pointer().hover(s => o.danger ? s.bg(tint(t.ansi1, 0x33)) : s.bg(o.primary ? t.solid : t.hover).text_color(o.primary ? t.solid_foreground : t.foreground)))
      .when(Boolean(o.tooltip), el => el.tooltip(o.tooltip))
      .disabled(!enabled).accessibility_label(o.label ?? o.tooltip ?? label)
      .on_mouse_down("left", stop)
      .on_click((_event, cx) => { if (enabled) action(cx); }).child(body);
  }

  // Capture the rendered message, not mutable view state or clipped label text.
  copyErrorButton(id, summary, diagnostic) {
    const message = diagnostic ? `${summary}\n\n${diagnostic}` : summary;
    return this.button(`copy-${id}`, "Copy error", cx => cx.write_to_clipboard(message), { small: true });
  }

  errorRow(id, message, diagnostic) {
    return h_flex().flex_none().gap(8).items_center()
      .child(div().id(`${id}-text`).flex_1().min_w(0).max_h(96).overflow_y_scrollbar().text_color(theme().blocked).child(message))
      .child(this.copyErrorButton(id, message, diagnostic));
  }

  // Scope and PR tabs use one segmented-control style.
  segments(id, items, selected, action, o = {}) {
    const t = theme();
    return h_flex().id(`${id}-segments`).min_w(0).min_h(26).flex_wrap().p(2).gap(2).items_center().rounded(7).bg(t.background).border_1().border_color(t.border)
      .children(items.map(([value, label]) => {
        const on = value === selected;
        return Button.new(`${id}-${value}`).h(20).px(o.compact ? 7 : 10).rounded(5).text_size(12)
          .bg(on ? t.selected : "#00000000").text_color(on ? t.foreground : t.muted)
          .cursor_pointer().hover(s => s.bg(on ? t.selected : t.hover).text_color(t.foreground)).disabled(Boolean(o.disabled))
          .accessibility_label(o.label ? o.label(value, label) : label)
          .when(Boolean(o.tooltip), el => el.tooltip(o.tooltip(value, label)))
          .on_mouse_down("left", stop).on_click((_event, cx) => action(value, cx)).child(label);
      }));
  }

  expansionState() {
    if (this.toolbar || this.framed || props()?.overlay || !reviewPanel()?.on) return null;
    return panelExpander.state(REVIEW_DOCK);
  }

  watchExpansion(cx) {
    this.expansionTimer?.cancel();
    this.expansionTimer = cx.timer.after(RESTORE_TIMEOUT + 250, cx => {
      this.expansionTimer = null;
      panelExpander.reconcile();
      const error = panelExpander.state(REVIEW_DOCK).error;
      if (error) this.error = error;
      cx.notify();
    });
  }

  reconcileExpansion(cx) {
    if (this.expansionChecking || !panelExpander.needsReconcile()) return;
    this.expansionChecking = true;
    cx.spawn(async cx => {
      try {
        const outcome = panelExpander.reconcile();
        if (outcome === "restored") { this.expansionTimer?.cancel(); this.expansionTimer = null; }
        else if (outcome === "timeout") this.error = panelExpander.state(REVIEW_DOCK).error;
        else if (outcome) this.watchExpansion(cx);
      } finally { this.expansionChecking = false; }
      // Shared state and layout changes already redraw us. In particular, do
      // not notify for "waiting": commands may not have reached Herdr yet.
    });
  }

  toggleExpansion(cx) {
    const state = this.expansionState();
    if (!state?.supported || state.restoring || state.reason === "at-max") return;
    const error = state.expanded ? panelExpander.restore() : panelExpander.expand(REVIEW_DOCK, "Codewalker");
    if (error) this.error = error;
    this.watchExpansion(cx);
    cx.notify();
  }

  async close() {
    this.expansionTimer?.cancel();
    this.draftTimer?.cancel();
    if (this.intent && this.composer.value().trim()) {
      try { await this.client.saveDraft(this.intent.context ?? this.context(), this.intent, this.composer.value()); }
      catch (error) { console.log(`Codewalker draft was not saved on close: ${readableError(error)}`); }
    }
  }

  context() {
    return { root: this.outsideWorktree ? this.folder : this.root ?? this.folder, on: this.on, source: this.source, ...(this.source === "pr" ? { prBranch: this.prBranch } : {}), baseRef: this.source === "pr" ? this.prBase : this.base || undefined, commitRef: this.source === "pr" ? this.prHead : this.commitOid ?? this.commitRef, reviewId: this.reviewId, snapshotId: this.snapshotId, revision: this.revision };
  }

  setReadError(error) {
    this.error = this.readError = error;
  }

  clearReadError() {
    if (this.readError !== null && this.error === this.readError) this.error = null;
    this.readError = null;
  }

  clearError() {
    this.error = this.readError = null;
  }

  // Remote helpers from before the structured reason used this exact message.
  classifyReadFailure(error) {
    this.outsideWorktree = error.code === "not_worktree" || (error.code === "not_repository" &&
      (error.details?.reason === "not_worktree" || (!error.details?.reason && error.message === "folder is not inside a Git worktree")));
    if (this.outsideWorktree) this.clearError();
    return this.outsideWorktree;
  }

  isHistory() { return this.source === "branch" || this.source === "commit"; }

  refresh(cx, quiet = false) {
    if (this.walkthroughId) { this.readWalkthrough(cx, { quiet }); return; }
    if (this.isHistory()) this.history.refresh(this, cx, quiet);
    if (this.source === "pr") {
      if (this.folder) this.pullRequests.refresh(this, cx, quiet);
      return;
    }
    this.read(cx, { quiet });
  }

  applyCurrentPullRequest(result, cx, current = () => true, refreshComments = false) {
    if (this.source !== "pr" || !current() || this.saving || this.leaving || this.sending || this.viewing || this.discarding || this.editing?.saving) return;
    this.outsideWorktree = false;
    const { branch, pr } = result;
    const samePR = pr?.url === this.pullRequest?.url;
    const updatePR = cx => {
      this.pullRequest = pr;
      this.pullRequests.previous = result;
      const { client, comments } = this.pullRequests;
      comments.select(pr?.url ?? null);
      if (this.mode === "files" && this.prTab === "comments") comments.load(client, pr, cx, refreshComments);
    };
    if (samePR && branch === this.prBranch && (pr?.headRefOid ?? null) === this.prHead && (pr?.baseRefOid ?? null) === this.prBase) {
      if (refreshComments) this.clearError();
      else this.clearReadError();
      updatePR(cx);
      this.read(cx);
      return;
    }
    this.withSavedDraft(cx, cx => {
      if (!current() || this.source !== "pr") return;
      this.rememberComparison();
      if (branch !== this.prBranch || !samePR) this.prTab = "description";
      this.prBranch = branch;
      this.prBase = pr?.baseRefOid ?? null;
      this.prHead = pr?.headRefOid ?? null;
      this.resetContext({ keepComparisons: true });
      updatePR(cx);
      const restored = this.restoreComparison();
      this.read(cx, { quiet: restored });
      cx.notify();
    });
  }

  // One helper read returns the file list, discussions, drafts and one file's
  // hunks. At most one read runs; a newer request replaces the queued one.
  read(cx, { path, quiet = true, retry = false, resolveCommit = false } = {}) {
    if (this.walkthroughId) { this.readWalkthrough(cx, { quiet, retry }); return; }
    if (!this.folder || (this.source === "pr" && !this.prHead)) return;
    const want = { path: path === undefined ? this.pendingFile ?? this.file : path, quiet, retry, resolveCommit };
    if (!quiet) { this.loading = true; this.clearError(); }
    if (this.reading) {
      this.queued = { ...want, quiet: quiet && (this.queued?.quiet ?? true) };
      return;
    }
    this.reading = true;
    const version = this.contextVersion, context = this.context();
    if (resolveCommit && this.source === "commit") context.commitRef = this.commitRef;
    cx.spawn(async cx => {
      let next = null;
      try {
        const review = await this.client.review(context, want.path);
        if (version !== this.contextVersion) return;
        // A read that began before our own write must not roll discussions back. Retry once.
        if (!this.apply(review, want, cx)) next = { ...want, quiet: true, retry: true };
      } catch (error) {
        if (version === this.contextVersion && !this.classifyReadFailure(error)) this.setReadError(`${this.cachedComparison ? "Showing the last loaded comparison. Refresh before making changes. " : ""}${readableError(error)}`);
      }
      finally {
        if (version === this.contextVersion) {
          this.reading = false;
          next = this.queued ?? next;
          this.queued = null;
          if (next) this.read(cx, next);
          else this.loading = false;
        }
        cx.notify();
      }
    });
    if (!quiet) cx.notify();
  }

  apply(review, want, cx) {
    const same = review.reviewId === this.reviewId;
    if (same && !want.retry && Number.isInteger(this.revision) && review.revision < this.revision) return false;
    if (!same || review.snapshotId !== this.snapshotId) this.cache.clear();
    this.outsideWorktree = false;
    this.comparisons.delete(this.source);
    this.cachedComparison = false;
    this.root = review.root;
    this.reviewId = review.reviewId;
    this.snapshotId = review.snapshotId;
    this.revision = review.revision;
    this.branch = review.branch;
    this.headOid = review.headOid ?? null;
    this.resolvedBase = review.baseOid;
    if (this.source === "commit") {
      this.commitOid = review.commitOid;
      this.commitParents = review.parentCount;
    }
    if (this.source === "branch") this.base = review.baseRef ?? this.base;
    if (this.source === "branch" && !this.baseInput.value()) this.baseInput.set_value(this.base);
    this.files = review.files;
    this.threads = review.threads;
    this.walkthroughs = review.walkthroughs ?? [];
    this.note = review.note;
    this.clearReadError();
    if (!this.intent && !this.draftsLoaded && review.drafts) {
      // A walkthrough reply draft is restored in its walkthrough, not here.
      this.drafts = review.drafts.filter(draft => !draft.intent?.walkthroughId);
      this.draftsLoaded = true;
    }
    if (review.detail) this.remember(review.detail);
    this.watch(cx, review.root, review.storePath);
    const selected = this.pendingFile ?? this.file;
    const protectedPath = this.intent?.path === selected || this.threads.some(thread => thread.path === selected
      && (thread.id === this.focusThread || thread.messages.some(message => message.id === this.editing?.id)));
    const keepSelected = Boolean(this.pendingFile) || this.filter === "all" || protectedPath || this.files.some(file => file.path === selected);
    const wanted = (keepSelected ? selected : null) ?? this.files[0]?.path
      ?? (review.detail?.rows.length ? review.detail.path : null) ?? (this.filter === "all" ? this.threads[0]?.path : null) ?? null;
    if (!wanted) {
      this.file = this.pendingFile = this.rowsSnapshot = this.rowsFingerprint = null;
      this.rows = [];
      this.fileNote = null;
      return true;
    }
    const detail = review.detail?.path === wanted ? review.detail : want.path === wanted ? { path: wanted, rows: [], note: null } : this.cached(wanted);
    if (detail) { this.show(wanted, detail); return true; }
    // Still waiting for the selected file: keep showing the previous one, fresh if this read covered it.
    if (review.detail && review.detail.path === this.file) this.show(this.file, review.detail);
    this.pendingFile = wanted;
    this.queued ??= { path: wanted, quiet: true };
    return true;
  }

  show(path, detail) {
    if (this.file !== path) { this.page = 0; this.from = null; this.hoverRow = null; this.drag = null; }
    this.file = path;
    this.pendingFile = null;
    this.rows = detail.rows;
    this.fileNote = detail.note;
    // Anchors use the snapshot of the rows the person saw, so a changed diff is rejected.
    this.rowsSnapshot = this.snapshotId;
    this.rowsFingerprint = detail.diffFingerprint ?? null;
  }

  remember(detail) {
    const key = `${this.snapshotId}\u0000${detail.path}`;
    this.cache.delete(key);
    this.cache.set(key, detail);
    let rows = 0;
    for (const entry of this.cache.values()) rows += entry.rows.length;
    for (const [old, entry] of this.cache) {
      if (this.cache.size <= CACHE_FILES && rows <= CACHE_ROWS) break;
      if (old === key) continue;
      this.cache.delete(old);
      rows -= entry.rows.length;
    }
  }

  cached(path) {
    return this.cache.get(`${this.snapshotId}\u0000${path}`) ?? null;
  }

  // Like Herdr's Changes sidebar: refresh when the checkout changes, and when
  // the discussion store changes so agent replies appear without polling.
  // Another machine has no folder watch: see watchAgents and the 15-second timer.
  watch(cx, root, storePath) {
    if (this.on) return;
    const store = storePath ? storePath.slice(0, storePath.lastIndexOf("/")) : null;
    const watched = this.watched, version = this.contextVersion;
    for (const folder of [root, store]) {
      if (!folder || watched.has(folder)) continue;
      watched.add(folder);
      cx.spawn(async cx => {
        try {
          while (version === this.contextVersion) {
            const paths = await watchFolder(folder);
            if (version !== this.contextVersion) break;
            if (folder === root && paths.every(path => GIT_NOISE.test(path))) continue;
            // Our own draft saves need no reread; a post or resolve rereads explicitly.
            if (folder === store && Date.now() - (this.client.lastWrite ?? 0) < 1500) continue;
            this.soon(cx);
          }
        } catch { /* The fallback timer still refreshes. */ }
        finally { watched.delete(folder); }
      });
    }
  }

  // Stands in for the store watch on another machine: when an agent there
  // starts or finishes a turn, it may have replied or edited code.
  watchAgents(cx) {
    if (!this.on || !this.reviewId) return;
    const seen = agents().filter(agent => idMachine(agent.address) === this.on).map(agent => `${agent.address}:${agent.status}`).join(" ");
    if (this.agentsSeen !== undefined && this.agentsSeen !== seen) cx.spawn(async cx => this.soon(cx));
    this.agentsSeen = seen;
  }

  soon(cx) {
    if (this.soonTimer) return;
    this.soonTimer = cx.timer.after(500, cx => { this.soonTimer = null; this.refresh(cx, true); });
  }

  // A late answer from another machine must not move this review's revision:
  // the same path and branch there has the same review ID.
  wrote(result) {
    if ((result?.machine ?? null) === this.on && result?.reviewId === this.reviewId && Number.isInteger(result.revision)) this.revision = Math.max(this.revision ?? 0, result.revision);
  }

  // Mark only the diff actually displayed, never the newer list's fingerprint
  // while a file read is pending. No optimistic mark: a failed save stays unseen.
  setViewed(viewed, cx) {
    const file = this.files.find(file => file.path === this.file);
    if (this.cachedComparison || !file || !this.rowsFingerprint || file.diffFingerprint !== this.rowsFingerprint
        || this.pendingFile || this.viewing || this.saving || this.leaving || this.discarding || this.postAttempt) return;
    const context = this.context(), version = this.contextVersion;
    const attempt = { path: file.path, fingerprint: this.rowsFingerprint, viewed };
    this.viewing = attempt;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await this.client.setFileViewed(context, attempt.path, attempt.fingerprint, viewed);
        if (version !== this.contextVersion || context.reviewId !== this.reviewId) return;
        // Another writer's newer read may already have undone this mark.
        if (result.revision >= this.revision) {
          this.files = this.files.map(file => file.path === attempt.path && file.diffFingerprint === attempt.fingerprint
            ? { ...file, viewed } : file);
        }
        this.wrote(result);
        this.refresh(cx, true);
      } catch (error) {
        if (version === this.contextVersion) this.error = `Could not save viewed state. Refresh to check it before retrying. ${readableError(error)}`;
      } finally {
        if (this.viewing === attempt) this.viewing = null;
        cx.notify();
      }
    });
  }

  visibleFiles() {
    return this.hideViewed ? this.files.filter(file => !file.viewed) : this.files;
  }

  visibleThreads() {
    if (this.walkthroughId) return this.threads;
    return this.filter === "all" ? this.threads : activeThreads(this.threads, this.files);
  }

  setDiscussionFilter(filter, cx) {
    this.filter = filter;
    if (filter !== "all") {
      this.focusThread = null;
      if (this.file && !this.files.some(file => file.path === this.file)) this.refresh(cx, true);
    }
    cx.notify();
  }

  viewedBox(file) {
    const t = theme(), checked = file.viewed === true;
    const enabled = !this.cachedComparison && Boolean(this.rowsFingerprint) && file.diffFingerprint === this.rowsFingerprint
      && !this.pendingFile && !this.viewing && !this.saving && !this.leaving && !this.discarding && !this.postAttempt;
    const hint = !file.diffFingerprint ? "This change has no reliable content fingerprint"
      : "Mark this version of the file as viewed; new changes clear the mark";
    return div().id("viewed-tip").flex_none().tooltip(hint).child(Checkbox.new("file-viewed").checked(checked).disabled(!enabled)
      .accessibility_label(`Viewed ${file.path}`)
      .when(enabled, el => el.cursor_pointer())
      .on_mouse_down("left", stop).on_change((value, cx) => this.setViewed(value, cx))
      .child(h_flex().gap(6).items_center().text_size(11).text_color(enabled ? t.foreground : t.dim)
        .child(div().size(14).flex_none().flex().items_center().justify_center().rounded(4).border_1()
          .border_color(checked ? t.accent : t.border).bg(checked ? t.accent : t.background)
          .when(checked, el => el.child(svg(ICON.check).size(11).text_color(t.accent_foreground))))
        .child(this.viewing?.path === file.path ? "Saving…" : "Viewed")));
  }

  // The docked panel shows the focused terminal's checkout, like Changes. A
  // folder inside the shown checkout is the same review. A draft is saved
  // before switching; a failed save keeps this review and its text.
  // Called from render. Following focus can save a draft and reread, which
  // notifies, and render may not notify. cx.spawn runs its body at once, still
  // inside render, so a timer runs follow after render returns.
  scheduleFollow(cx) {
    if (this.fixed || this.followQueued) return;
    const here = location(this.spaceId);
    if (!here || here.key === this.followed || here.key === this.following) return;
    this.followQueued = true;
    cx.timer.after(0, cx => { this.followQueued = false; this.follow(cx); });
  }

  follow(cx) {
    if (this.fixed) return;
    const here = location(this.spaceId);
    if (!here || here.key === this.followed) { this.following = null; return; }
    if (!this.outsideWorktree && this.root && here.on === this.on && within(here.folder, this.root)) { this.followed = here.key; this.spaceId = here.space; return; }
    if (this.following === here.key) return;
    this.following = here.key;
    this.withSavedDraft(cx, cx => {
      this.following = null;
      this.walkthroughId = null;
      this.followed = here.key;
      this.spaceId = here.space;
      this.folder = here.folder;
      this.on = here.on;
      this.editRoot = false;
      this.rootInput.set_value(this.folder);
      this.resetContext();
      this.refresh(cx);
    });
  }

  changeRoot(cx) {
    const folder = this.rootInput.value();
    if (!folder.trim()) return;
    if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(folder)) { this.error = "Use an absolute checkout path so review targeting does not depend on a shell's folder."; cx.notify(); return; }
    // A typed path is on the machine in view: the focused terminal's, else the active space's.
    // It never moves a review to this computer by itself.
    const on = this.fixed ? this.on : (location(null) ?? { on: this.on }).on;
    if (folder === this.folder && on === this.on) { this.editRoot = false; cx.notify(); return; }
    this.withSavedDraft(cx, cx => {
      // Holds until focus moves to another folder.
      this.walkthroughId = null;
      this.folder = folder;
      this.followed = location(this.spaceId)?.key ?? this.followed;
      this.on = on;
      this.editRoot = false;
      this.resetContext();
      this.refresh(cx);
    });
  }

  comparisonKey() {
    return JSON.stringify([this.folder, this.on, this.source, this.source === "pr" ? [this.prBranch, this.prBase, this.prHead] : this.source === "branch" ? this.base : this.source === "commit" ? this.commitRef : null]);
  }

  rememberComparison() {
    if (!this.reviewId || !this.snapshotId || this.cachedComparison) return;
    this.comparisons.set(this.source, {
      key: this.comparisonKey(),
      state: Object.fromEntries(COMPARISON_FIELDS.map(field => [field, this[field]])),
      cache: new Map(this.cache), expanded: new Set(this.expanded),
    });
  }

  restoreComparison() {
    const saved = this.comparisons.get(this.source);
    if (!saved || saved.key !== this.comparisonKey()) return false;
    Object.assign(this, saved.state);
    this.cache = new Map(saved.cache);
    this.expanded = new Set(saved.expanded);
    this.cachedComparison = true;
    return true;
  }

  applyHistory(cx) {
    this.applySource(this.historySource, cx, {
      resolveCommit: false,
      value: this.historySource === "commit" ? this.commitRef || "HEAD" : this.base || this.branch || "HEAD",
    });
  }

  selectHistory(source, value, cx) {
    this.applySource(source, cx, { value });
  }

  applySource(source, cx, { resolveCommit = true, value } = {}) {
    if (this.saving || this.leaving || this.sending || this.viewing || this.discarding || this.editing?.saving) return;
    const base = source === "branch" ? value ?? this.baseInput.value().trim() : this.base;
    const commit = source === "commit" ? value ?? this.commitInput.value().trim() : this.commitRef;
    if (source === "commit" && !commit) { this.error = "Enter a commit SHA or ref."; cx.notify(); return; }
    if (source === "branch" && !base) { this.error = "Enter a base ref before opening a branch comparison."; cx.notify(); return; }
    if (source === this.source && (source === "commit" ? !resolveCommit && this.commitRef === commit : source !== "branch" || this.base === base)) {
      this.history.dismiss();
      this.mode = "files";
      cx.notify();
      return;
    }
    this.withSavedDraft(cx, cx => {
      if (source !== "pr") this.pullRequests.cancel();
      this.rememberComparison();
      this.mode = "files";
      this.source = source;
      if (this.isHistory()) this.historySource = source;
      else this.history.cancel();
      this.history.dismiss();
      if (source === "branch") this.baseInput.set_value(base);
      if (source === "commit") this.commitInput.set_value(commit);
      this.base = base;
      this.commitRef = commit;
      this.resetContext({ keepComparisons: true });
      const restored = this.restoreComparison();
      if (source === "pr") this.refresh(cx);
      else this.read(cx, { quiet: restored, resolveCommit });
      if (this.isHistory()) this.history.refresh(this, cx, true);
      cx.notify();
    });
  }

  resetContext({ keepComparisons = false } = {}) {
    this.contextVersion++;
    this.outsideWorktree = false;
    if (!keepComparisons) {
      this.comparisons.clear();
      this.prBase = this.prHead = this.prBranch = this.pullRequest = null;
      this.prTab = "description";
      this.pullRequests.reset({ cwd: this.folder, on: this.on });
      this.history.reset({ cwd: this.folder, on: this.on });
    }
    this.cachedComparison = false;
    this.commitOid = null;
    this.commitParents = null;
    this.loading = false;
    this.reading = false;
    this.queued = null;
    this.soonTimer?.cancel();
    this.soonTimer = null;
    this.watched = new Set();
    this.agentsSeen = undefined;
    this.cache.clear();
    this.pendingFile = null;
    this.rowsSnapshot = null;
    this.rowsFingerprint = null;
    this.viewing = null;
    this.root = null;
    this.reviewId = null;
    this.snapshotId = null;
    this.revision = null;
    this.file = null;
    this.files = [];
    this.rows = [];
    this.threads = [];
    this.walkthrough = null;
    this.walkthroughs = [];
    this.walkthroughConfirm = null;
    this.note = this.fileNote = this.branch = this.resolvedBase = null;
    this.headOid = undefined;
    this.page = 0;
    this.from = null;
    this.jumpTo = null;
    this.focusThread = null;
    this.editing = null;
    this.confirmDelete = null;
    this.clearAttempt = null;
    this.discardAttempt = null;
    this.discarding = false;
    this.filter = "active";
    this.editor.set_value("");
    this.hoverRow = null;
    this.drag = null;
    this.expanded = new Set();
    this.intent = null;
    this.composer.set_value("");
    this.drafts = [];
    this.draftsLoaded = false;
    this.draftStatus = "";
    this.clearError();
  }

  withSavedDraft(cx, action) {
    if (!this.intent || !this.composer.value().trim()) { action(cx); return; }
    if (this.postAttempt) { this.error = "A post has an uncertain result. Retry that post before changing checkout, source, or draft."; cx.notify(); return; }
    const context = this.intent.context ?? this.context(), intent = this.intent, body = this.composer.value();
    this.leaving = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        this.wrote(await this.client.saveDraft(context, intent, body));
        if (this.intent?.id === intent.id && this.composer.value() === body) action(cx);
        else this.error = "The draft changed while saving. Your newer text is still here; try again.";
      }
      catch (error) { this.error = `Cannot leave this draft yet: ${readableError(error)}`; }
      finally { this.leaving = false; cx.notify(); }
    });
  }

  pickFile(path, cx) {
    this.withSavedDraft(cx, cx => {
      this.focusThread = null;
      this.discardAttempt = null;
      this.intent = null;
      this.composer.set_value("");
      this.open(path, cx);
      cx.notify();
    });
  }

  // A recently viewed file shows at once; otherwise the previous diff stays,
  // dimmed, until the new one arrives. No blank flash between files.
  open(path, cx) {
    if (this.walkthroughId) return;
    if (this.source === "pr") this.prTab = "changes";
    const hit = this.cached(path);
    if (hit) this.show(path, hit);
    else if (path !== this.file || this.rowsSnapshot !== this.snapshotId) {
      this.pendingFile = path;
      this.read(cx, { path });
    } else this.pendingFile = null;
  }

  begin(anchor, cx, thread = null) {
    if (this.cachedComparison) return;
    this.withSavedDraft(cx, cx => {
      this.intent = { id: newId(), path: thread?.path ?? this.file, anchor, threadId: thread?.id ?? null, snapshotId: this.rowsSnapshot ?? this.snapshotId, context: this.context(), replyRequested: this.askReply };
      this.composer.set_value("");
      this.composer.focus();
      this.draftStatus = "";
      this.mutationId = null;
      cx.notify();
    });
  }

  // Show in diff: the thread's file, starting at its hunk, its card marked.
  // A reply opens the composer there too. The same file keeps an open draft.
  showThread(thread, cx, reply = false) {
    const go = cx => {
      this.mode = "files";
      if (this.source === "pr") this.prTab = "changes";
      this.focusThread = thread.id;
      this.jumpTo = { id: thread.id, path: thread.path };
      if (thread.path !== (this.pendingFile ?? this.file)) this.open(thread.path, cx);
      if (reply) this.begin(thread.anchor, cx, thread);
      cx.notify();
    };
    if (reply || thread.path === (this.pendingFile ?? this.file)) go(cx);
    else this.withSavedDraft(cx, cx => { this.intent = null; this.composer.set_value(""); go(cx); });
  }

  // Once the thread's rows are shown, start the diff at its hunk. A thread
  // whose code changed has no row; it is listed first instead.
  settleJump() {
    const jump = this.jumpTo;
    if (!jump || this.pendingFile || this.file !== jump.path) return;
    this.jumpTo = null;
    this.from = null;
    const thread = this.threads.find(item => item.id === jump.id);
    if (!thread || threadIsOutdated(thread)) return;
    const { side, line } = threadLine(thread);
    let at = this.rows.findIndex(row => lineOf(row, side) === line);
    if (at < 0) return;
    while (at > 0 && this.rows[at].kind !== "@") at--;
    this.from = at;
  }

  canAnchor() {
    return !(this.cachedComparison || this.saving || this.leaving || this.discarding || this.postAttempt || this.pendingFile);
  }

  selectAnchor(anchor, extend, cx) {
    if (!this.canAnchor()) return;
    const open = this.intent && !this.intent.threadId && this.intent.path === this.file ? this.intent.anchor : null;
    if (!extend && open && open.side === anchor.side && open.startLine === anchor.startLine && open.endLine === anchor.endLine) { this.composer.focus(); return; }
    if (extend && this.intent && !this.intent.threadId && this.intent.path === this.file && this.intent.anchor.side === anchor.side) {
      const startLine = Math.min(this.intent.anchor.startLine, anchor.startLine), endLine = Math.max(this.intent.anchor.endLine, anchor.endLine);
      const available = new Set(this.rows.map(row => anchor.side === "old" ? row.oldLine : row.newLine));
      for (let line = startLine; line <= endLine; line++) {
        if (!available.has(line)) { this.error = "A range cannot span hidden or missing diff lines. Choose lines within the same visible context."; cx.notify(); return; }
      }
      this.intent.anchor = { side: anchor.side, startLine, endLine };
      this.persistDraft(cx);
      cx.notify();
      return;
    }
    this.begin(anchor, cx);
  }

  // Press a line number (or the hover "+"), drag across lines, release: one
  // range on one side, kept inside the hunk where it started.
  pressLine(index, side, event, cx) {
    const row = this.rows[index];
    if (!this.canAnchor() || !row) return;
    if (!lineOf(row, side)) side = side === "old" ? "new" : "old";
    if (!lineOf(row, side)) return;
    if (event.modifiers?.shift) { this.selectAnchor(rowAnchor(row, side), true, cx); return; }
    this.drag = { side, start: index, end: index, file: this.file, snapshot: this.rowsSnapshot };
    cx.notify();
  }

  hoverLine(index, hovered, cx) {
    if (!hovered) {
      if (this.hoverRow === index) { this.hoverRow = null; cx.notify(); }
      return;
    }
    let changed = this.hoverRow !== index;
    this.hoverRow = index;
    if (this.drag) {
      const end = this.reach(index);
      if (end !== this.drag.end) { this.drag = { ...this.drag, end }; changed = true; }
    }
    if (changed) cx.notify();
  }

  reach(target) {
    const { side, start } = this.drag, hunk = this.rows[start]?.hunkId, step = target >= start ? 1 : -1;
    let end = start;
    for (let i = start + step; step > 0 ? i <= target : i >= target; i += step) {
      const row = this.rows[i];
      if (!row || row.kind === "@" || row.hunkId !== hunk) break;
      if (lineOf(row, side)) end = i;
    }
    return end;
  }

  release(cx) {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    const a = lineOf(this.rows[drag.start], drag.side), b = lineOf(this.rows[drag.end], drag.side);
    if (a && b && drag.file === this.file && drag.snapshot === this.rowsSnapshot) this.selectAnchor({ side: drag.side, startLine: Math.min(a, b), endLine: Math.max(a, b) }, false, cx);
    cx.notify();
  }

  // Esc and the close button keep the draft; Discard deletes it.
  closeComposer(cx) {
    this.withSavedDraft(cx, cx => { this.intent = null; this.composer.set_value(""); this.draftsLoaded = false; this.handle.focus(); this.refresh(cx, true); cx.notify(); });
  }

  discard(cx) {
    const intent = this.intent;
    if (!intent || this.saving || this.leaving || this.postAttempt) return;
    this.draftTimer?.cancel();
    this.intent = null;
    this.composer.set_value("");
    this.draftStatus = "";
    this.handle.focus();
    cx.spawn(async cx => {
      try { this.wrote(await this.client.deleteDraft(intent.context ?? this.context(), intent.id)); }
      catch (error) { if (error.code !== "not_found") this.error = `The draft closed but was not deleted: ${readableError(error)}`; }
      this.draftsLoaded = false;
      this.refresh(cx, true);
      cx.notify();
    });
    cx.notify();
  }

  // Off: the agent can answer in chat. On: it must also answer in this thread.
  setAskReply(checked, cx) {
    if (!this.intent || this.saving || this.leaving || this.postAttempt) return;
    this.askReply = checked;
    this.intent = { ...this.intent, replyRequested: checked };
    if (this.composer.value().trim()) this.persistDraft(cx);
    cx.notify();
  }

  persistDraft(cx) {
    if (!this.intent || !this.reviewId) return;
    const context = this.intent.context ?? this.context(), intent = { ...this.intent }, body = this.composer.value();
    cx.spawn(async cx => {
      try {
        const saved = await this.client.saveDraft(context, intent, body);
        this.wrote(saved);
        if (this.intent?.id === intent.id && this.composer.value() === body) this.draftStatus = body.trim() ? (this.on ? `Draft saved on ${this.on}` : "Draft saved locally") : "";
      } catch (error) { if (this.intent?.id === intent.id) this.draftStatus = `Draft not saved: ${readableError(error)}`; }
      cx.notify();
    });
  }

  restoreDraft(draft, cx) {
    if (this.cachedComparison) return;
    this.withSavedDraft(cx, cx => {
      // A draft belongs to the machine whose store returned it, whatever name an
      // earlier viewer had for that machine. Its writes and saved post go there only.
      const here = context => context ? { ...context, on: this.on } : context;
      const saved = draft.intent ?? { id: draft.id, path: draft.path, anchor: draft.anchor, threadId: draft.threadId };
      this.intent = { ...saved, context: here(saved.context), ...(saved.pendingPost ? { pendingPost: { ...saved.pendingPost, context: here(saved.pendingPost.context) } } : {}) };
      const receipt = this.intent.pendingPost;
      this.postAttempt = receipt ? { context: receipt.context, intent: this.intent, body: receipt.payload.body, commandId: receipt.commandId } : null;
      this.composer.set_value(draft.body);
      this.open(draft.path, cx);
      this.draftStatus = receipt ? RECOVER_POST : "Restored local draft";
      this.composer.focus();
      cx.notify();
    });
  }

  submit(cx) {
    if (!this.intent || !this.composer.value().trim() || this.saving || this.leaving || !this.reviewId) return;
    const attempt = this.postAttempt ?? { context: this.intent.context ?? this.context(), intent: { ...this.intent }, body: this.composer.value(), commandId: newId() };
    const { context, intent, body, commandId } = attempt;
    this.saving = true;
    this.error = null;
    this.postNotice = null;
    this.draftTimer?.cancel();
    cx.spawn(async cx => {
      try {
        // Before the first post, make its body durable. Never regenerate an uncertain post's envelope.
        if (!this.postAttempt) await this.client.saveDraft(context, intent, body);
        this.postAttempt = attempt;
        const saved = await this.client.submit(context, intent, body, commandId);
        this.postAttempt = null;
        this.wrote(saved);
        if (this.intent?.id === intent.id && this.composer.value() === body) {
          this.intent = null;
          this.composer.set_value("");
          this.draftStatus = "Discussion saved";
          try { await this.client.deleteDraft(context, intent.id); }
          catch (error) { this.postNotice = `Discussion saved. Its saved retry draft remains because cleanup failed: ${readableError(error)}`; }
        } else if (this.intent?.id === intent.id) {
          // Native input should be disabled while posting; still defend programmatic/queued changes.
          this.intent = { ...intent, id: newId(), threadId: saved.thread.id, context: this.context() };
          this.draftStatus = "Posted the earlier text. Your newer text is kept as a reply draft.";
          await this.client.saveDraft(this.intent.context, this.intent, this.composer.value());
        }
        this.draftsLoaded = false;
        this.refresh(cx, true);
      } catch (error) {
        this.error = readableError(error);
        if (["revision_conflict", "snapshot_conflict", "review_conflict", "invalid_request", "not_found"].includes(error.code)) this.postAttempt = null;
        else if (this.postAttempt) this.error += " The post may have succeeded. Post again to retry the same command, without duplication.";
      } finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  mine(message) {
    return message.actor?.kind === HUMAN.kind && message.actor?.id === HUMAN.id;
  }

  startEdit(message, cx) {
    if (this.cachedComparison || !this.mine(message) || this.editing?.id === message.id) return;
    if (this.editing && this.editor.value() !== this.editing.body) { this.error = "Save or cancel the open edit first."; cx.notify(); return; }
    this.editing = { id: message.id, body: message.body, commandId: newId() };
    this.editor.set_value(message.body);
    this.editor.focus();
    cx.notify();
  }

  cancelEdit(cx) {
    if (!this.editing || this.editing.saving) return;
    this.editing = null;
    this.editor.set_value("");
    this.handle.focus();
    cx.notify();
  }

  // The same command retries an uncertain save; a conflict needs a fresh one.
  saveEdit(cx) {
    const edit = this.editing, body = this.editor.value();
    if (!edit || edit.saving || !body.trim()) return;
    if (body === edit.body) { this.cancelEdit(cx); return; }
    edit.saving = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        this.wrote(await this.client.editMessage(this.context(), edit.id, body, edit.commandId));
        if (this.editing === edit) { this.editing = null; this.editor.set_value(""); this.handle.focus(); }
        this.refresh(cx, true);
      } catch (error) {
        this.error = `The edit was not saved; your text is kept. ${readableError(error)}`;
        if (["revision_conflict", "idempotency_conflict"].includes(error.code)) edit.commandId = newId();
      } finally { edit.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  // Two steps: Delete asks, the red Delete removes. The first comment takes
  // its thread (and every reply) with it.
  deleteMessage(message, cx) {
    if (this.cachedComparison || !this.mine(message) || this.saving) return;
    if (this.confirmDelete !== message.id) { this.confirmDelete = message.id; cx.notify(); return; }
    this.saving = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        const result = await this.client.deleteMessage(this.context(), message.id, newId());
        this.wrote(result);
        this.confirmDelete = null;
        if (this.editing?.id === message.id) { this.editing = null; this.editor.set_value(""); }
        const gone = result?.deleted?.thread ? result.deleted.threadId : null;
        if (gone) {
          this.threads = this.threads.filter(thread => thread.id !== gone);
          if (this.focusThread === gone) this.focusThread = null;
          // A reply being written to it stays a saved draft.
          if (this.intent?.threadId === gone) this.closeComposer(cx);
        }
        this.refresh(cx, true);
      } catch (error) { this.error = `Not deleted: ${readableError(error)}`; }
      finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  candidates() {
    if (!this.root) return [];
    const f = focused(), space = f?.space ?? spaces().find(s => s.active)?.id;
    // Exact checkout root, not a path prefix: a subfolder can be another repo.
    const atRoot = new Set(panes().filter(pane => pane.cwd === this.root).map(pane => pane.pane));
    const hasFocus = agent => f?.terminal ? agent.address === f.terminal : Boolean(agent.focused);
    return agents().filter(agent => agent.space === space && idMachine(agent.address) === this.on && atRoot.has(agent.pane))
      .sort((a, b) => (hasFocus(b) - hasFocus(a)) || ((b.tab === f?.tab) - (a.tab === f?.tab)) || (b.seq - a.seq));
  }

  // Focus affects order, not selection. Keep the explicit choice while eligible.
  target(list = this.candidates()) {
    return list.find(agent => agent.address === this.sendTarget) ?? (list.length === 1 ? list[0] : null);
  }

  openSend(cx) {
    if (this.mode !== "send") this.backMode = this.mode;
    this.mode = "send";
    this.sendAgain = false;
    if (!this.sending) this.sendNotice = null;
    cx.notify();
  }

  // "uncertain" is recorded before typing, "sent" after; a refusal clears it.
  // A lost answer stays uncertain until the person checks the agent's chat.
  // The send can wait minutes: its outcome changes this view only while the
  // same checkout is shown; otherwise a notification tells it.
  send(cx, shownTarget) {
    const target = this.target(), items = sendable(this.visibleThreads(), { again: this.sendAgain });
    const context = this.context(), helper = this.client.helperPath(context);
    // Recheck eligibility at the click; never send to a fallback the button did not show.
    if (this.cachedComparison || !target || target.address !== shownTarget || !READY.has(target.status) || !items.length || this.sending || !this.reviewId || !helper) return;
    const ids = items.flatMap(item => item.messageIds), note = this.sendNote.value(), version = this.contextVersion;
    const text = sendText({ items, root: this.root, branch: this.branch, helper, note });
    const name = target.program?.name ?? target.title ?? "the agent", who = `${name} (${target.address})`;
    const count = `${items.length} ${items.length === 1 ? "discussion" : "discussions"}`;
    // Plain hc send (accepted by the user): when it types, herdr-core still refuses a
    // blocked agent (a prompt or dialog; never --force) and waits for a person's draft.
    // --if idle is not used: the app's "idle" also covers a seen finished turn, whose
    // core word is "done", and --if has no idle-or-done. Review's Ready check (idle or
    // done) is made before the click and is not atomic: the agent can start working
    // before hc types, and then gets the text while working.
    const args = ["send", "--json", target.address, text];
    const here = () => version === this.contextVersion;
    const finish = (state, message, diagnostic) => {
      if (here()) this.sendNotice = { state, error: message, diagnostic };
      else showErrorNotice(state === "refused" ? "Not sent" : "Confirmation missing", message, diagnostic);
    };
    this.sending = true;
    this.sendNotice = { state: "sending", target: target.address, name };
    cx.spawn(async cx => {
      try {
        try { this.wrote(await this.client.deliver(context, ids, "uncertain", target.address, newId())); }
        catch (error) { finish("refused", `Not sent to ${who}: the review store could not record it (${readableError(error)}). Nothing was typed.`); return; }
        let result;
        try { result = await exec("hc", args, { timeout: SEND_TIMEOUT_MS }); }
        catch (error) {
          const message = error?.message ?? String(error);
          if (/^cannot run /.test(message)) { // hc did not start: nothing can have been typed.
            try { this.wrote(await this.client.deliver(context, ids, "none", target.address, newId())); } catch { /* Stays uncertain: the person can check. */ }
            finish("refused", `Not sent to ${who}: ${message}. Nothing was typed.`);
            return;
          }
          const cause = /took longer than/.test(message) ? `no answer after ${SEND_TIMEOUT_MS / 60000} minutes` : readableError(error);
          finish("unconfirmed", `No confirmation from ${who}: ${cause}. It may have arrived. Check that chat before you send again.`, cause !== message ? message : null);
          return;
        }
        if (result.code !== 0) {
          const diagnostic = result.stderr || result.stdout;
          const failure = (() => { try { return JSON.parse(diagnostic).error ?? null; } catch { return null; } })();
          const reason = failure?.message ?? `hc exited ${result.code}`;
          if (!(failure?.kind && REFUSED.get(result.code) === failure.kind) && !/^nothing was typed/.test(failure?.hint ?? "")) {
            finish("unconfirmed", `No confirmation from ${who}: ${reason}. It may have arrived. Check that chat before you send again.`, diagnostic);
            return;
          }
          try { this.wrote(await this.client.deliver(context, ids, "none", target.address, newId())); } catch { /* Stays uncertain: the person can check. */ }
          finish("refused", `Not sent to ${who}: ${reason}. Nothing was typed.`, diagnostic);
          return;
        }
        try { this.wrote(await this.client.deliver(context, ids, "sent", target.address, newId())); }
        catch (error) { finish("unconfirmed", `Delivered to ${who}, but not recorded (${readableError(error)}). It shows as unconfirmed; choose It arrived.`); return; }
        notify({ title: "Delivered to agent", body: `${count} to ${who}` });
        if (!here()) return;
        this.sendNotice = null;
        if (this.sendNote.value() === note) this.sendNote.set_value("");
        this.sendAgain = false;
        if (this.mode === "send") {
          this.mode = this.backMode ?? "files";
          run("pane.focus", { terminal: target.address });
        }
      } finally {
        this.sending = false;
        if (this.sendNotice?.state === "sending") this.sendNotice = null;
        this.refresh(cx, true);
        cx.notify();
      }
    });
    cx.notify();
  }

  // After checking the agent's chat: the unclear send did arrive.
  markArrived(cx) {
    const ids = this.threads.flatMap(thread => thread.messages.filter(message => this.mine(message) && message.delivery?.state === "uncertain").map(message => message.id));
    if (this.cachedComparison || !ids.length || this.sending) return;
    this.sending = true;
    cx.spawn(async cx => {
      try { this.wrote(await this.client.deliver(this.context(), ids, "sent", this.threads.flatMap(t => t.messages).find(m => ids.includes(m.id))?.delivery?.target ?? "", newId())); this.sendNotice = null; }
      catch (error) { this.sendNotice = { error: readableError(error) }; }
      finally { this.sending = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  setStatus(thread, cx) {
    if (this.cachedComparison || this.saving || this.discarding || this.clearAttempt) return;
    const context = this.context(), version = this.contextVersion;
    const status = thread.status === "resolved" ? "open" : "resolved";
    this.saving = true;
    cx.spawn(async cx => {
      try {
        const result = await this.client.setStatus(context, thread.id, status, newId());
        if (version !== this.contextVersion || context.reviewId !== this.reviewId) return;
        if (result.revision >= this.revision) {
          this.threads = this.threads.map(item => item.id === thread.id ? { ...item, ...result.thread, status } : item);
          if (status === "resolved" && this.focusThread === thread.id) this.focusThread = null;
        }
        this.wrote(result);
        this.refresh(cx, true);
      } catch (error) { if (version === this.contextVersion) this.error = readableError(error); }
      finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  // Clearing is deliberate, review-wide, and never runs as part of resolving.
  // A lost answer retries this exact command; a conflict needs fresh confirmation.
  clearHistory(cx) {
    if (this.cachedComparison || this.saving || this.sending || this.leaving || this.viewing || this.discarding || this.postAttempt || !this.reviewId) return;
    if (this.intent || this.editing) { this.error = "Close the composer or finish editing before clearing history. Saved drafts are kept."; cx.notify(); return; }
    if (!this.clearAttempt) {
      this.clearAttempt = { context: this.context(), commandId: newId(), revision: this.revision };
      cx.notify();
      return;
    }
    const attempt = this.clearAttempt, version = this.contextVersion;
    if (!attempt.uncertain && attempt.revision !== this.revision) {
      this.clearAttempt = null;
      this.error = "The review changed. Check its discussions, then choose Clear history again.";
      cx.notify();
      return;
    }
    this.saving = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        const result = await this.client.clearHistory(attempt.context, attempt.commandId);
        if (version !== this.contextVersion || this.clearAttempt !== attempt) return;
        if (result.revision >= this.revision) this.threads = [];
        this.wrote(result);
        this.clearAttempt = null;
        this.focusThread = this.confirmDelete = null;
        this.expanded.clear();
        this.comparisons.clear();
        // Always reload: a replay may predate newly posted discussions.
        this.refresh(cx, true);
      } catch (error) {
        if (version !== this.contextVersion) return;
        const rejected = ["revision_conflict", "review_conflict", "idempotency_conflict", "invalid_request", "remote_helper_outdated"].includes(error.code);
        if (rejected) this.clearAttempt = null;
        else attempt.uncertain = true;
        this.error = `${readableError(error)}${rejected ? " Check the review before confirming again." : " Clearing may have succeeded. Retry the same clear request to check its outcome."}`;
        this.refresh(cx, true);
      } finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  canDiscardAll() {
    return this.source === "uncommitted" && !this.cachedComparison && this.files.length > 0
      && !this.discarding && !this.saving && !this.sending && !this.leaving && !this.viewing && !this.postAttempt
      && Boolean(this.reviewId) && Boolean(this.snapshotId);
  }

  canDiscardFile(file) {
    return this.source === "uncommitted" && !this.cachedComparison && Boolean(file)
      && !this.pendingFile && this.file === file.path
      && (file.diffFingerprint ? file.diffFingerprint === this.rowsFingerprint : !this.rowsSnapshot || this.rowsSnapshot === this.snapshotId)
      && !this.discarding && !this.saving && !this.sending && !this.leaving && !this.viewing && !this.postAttempt
      && Boolean(this.reviewId) && Boolean(this.snapshotId);
  }

  // Two steps: Discard asks inline, the red button reverts the working tree and index.
  requestDiscard(file, cx) {
    const all = !file;
    if (all ? !this.canDiscardAll() : !this.canDiscardFile(file)) return;
    if (this.editing || (this.intent && this.composer.value().trim())) {
      this.error = "Close the composer or finish editing before discarding changes. Saved drafts are kept.";
      cx.notify();
      return;
    }
    if (this.intent) { this.intent = null; this.composer.set_value(""); this.draftStatus = ""; }
    this.error = null;
    this.discardAttempt = all
      ? { all: true, context: this.context(), snapshotId: this.snapshotId, count: this.files.length,
        untracked: this.files.filter(item => item.rawStatus === "untracked").length, unborn: this.headOid === null }
      : { all: false, context: this.context(), path: file.path, oldPath: file.oldPath ?? null,
        rawStatus: file.rawStatus ?? null, status: file.status, snapshotId: this.snapshotId,
        diffFingerprint: file.diffFingerprint ?? null, unborn: this.headOid === null };
    cx.notify();
  }

  confirmDiscard(cx) {
    const attempt = this.discardAttempt;
    if (!attempt || this.discarding || this.saving || this.sending || this.leaving || this.viewing || this.postAttempt || this.cachedComparison || this.source !== "uncommitted") return;
    if (this.editing || (this.intent && this.composer.value().trim())) {
      this.error = "Close the composer or finish editing before discarding changes. Saved drafts are kept.";
      cx.notify();
      return;
    }
    if (attempt.all) {
      if (this.snapshotId !== attempt.snapshotId) {
        this.discardAttempt = null;
        this.error = "The working tree changed. Review the updated changes, then choose Discard all again.";
        cx.notify();
        return;
      }
    } else {
      const current = this.files.find(item => item.path === attempt.path);
      if (!current || (attempt.diffFingerprint ? current.diffFingerprint !== attempt.diffFingerprint : this.snapshotId !== attempt.snapshotId)) {
        this.discardAttempt = null;
        this.error = "This file changed. Review it, then choose Discard again.";
        cx.notify();
        return;
      }
    }
    const version = this.contextVersion;
    this.discarding = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        await this.client.discardChanges(attempt.context, attempt.all
          ? { all: true, snapshotId: attempt.snapshotId }
          : { path: attempt.path, snapshotId: attempt.snapshotId, diffFingerprint: attempt.diffFingerprint });
        if (version !== this.contextVersion || this.discardAttempt !== attempt) return;
        this.discardAttempt = null;
        this.cache.clear();
        this.comparisons.delete("uncommitted");
        this.comparisons.delete("branch");
        if (attempt.all) {
          this.files = [];
          this.file = this.pendingFile = this.fileNote = this.rowsSnapshot = this.rowsFingerprint = this.snapshotId = null;
          this.rows = [];
        } else {
          this.files = this.files.filter(item => item.path !== attempt.path);
          if (this.file === attempt.path) {
            this.file = this.pendingFile = this.fileNote = this.rowsSnapshot = this.rowsFingerprint = null;
            this.rows = [];
          }
        }
        this.refresh(cx, true);
      } catch (error) {
        if (version !== this.contextVersion) return;
        this.discardAttempt = null;
        this.error = `Could not discard changes: ${readableError(error)}`;
        this.refresh(cx, true);
      } finally {
        this.discarding = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  discardConfirmView(attempt) {
    const t = theme(), all = attempt.all;
    const { name } = all ? { name: "" } : splitPath(attempt.path);
    const isDeleted = attempt.rawStatus === "deleted" || (!attempt.rawStatus && attempt.status === "D");
    const isRenamed = (attempt.rawStatus === "renamed" || (!attempt.rawStatus && attempt.status === "R")) && Boolean(attempt.oldPath);
    const isNew = ["untracked", "added", "copied"].includes(attempt.rawStatus) || (!attempt.rawStatus && attempt.status === "A");
    const detail = all
      ? (attempt.unborn
        ? `Discard all ${attempt.count} uncommitted ${attempt.count === 1 ? "file" : "files"}? Every staged and untracked file will be permanently deleted.`
        : attempt.untracked > 0
          ? `Discard all ${attempt.count} uncommitted ${attempt.count === 1 ? "change" : "changes"}, including ${attempt.untracked} untracked ${attempt.untracked === 1 ? "file" : "files"}? Staged, unstaged, and untracked changes cannot be recovered.`
          : `Discard all ${attempt.count} uncommitted ${attempt.count === 1 ? "change" : "changes"}? Staged and unstaged edits will be reset to HEAD and cannot be recovered.`)
      : isDeleted ? `Restore deleted ${name} from HEAD?`
      : isRenamed ? `Discard rename of ${attempt.oldPath} → ${attempt.path}? ${attempt.oldPath} will be restored from HEAD and ${attempt.path} deleted.`
      : isNew ? `Delete ${name}? This new file is not in HEAD and cannot be recovered.`
      : `Discard uncommitted changes in ${name}? Staged and unstaged edits will be reset to HEAD and cannot be recovered.`;
    const confirmLabel = this.discarding ? "Discarding…" : all ? "Discard all"
      : isDeleted ? "Restore file" : isNew ? "Delete file" : "Discard file";
    return v_flex().id(all ? "discard-all-confirm" : "discard-file-confirm").flex_none().px(14).py(10).gap(8).border_b(1).border_color(t.border).bg(tint(t.ansi1, 0x0d))
      .child(div().text_size(12).text_color(t.muted).child(detail))
      .child(h_flex().gap(8).items_center()
        .child(this.button(all ? "cancel-discard-all" : "cancel-discard-file", "Cancel", cx => { this.discardAttempt = null; cx.notify(); }, { small: true, enabled: !this.discarding }))
        .child(this.button(all ? "confirm-discard-all" : "confirm-discard-file", confirmLabel, cx => this.confirmDiscard(cx), { small: true, danger: true, icon: ICON.trash, enabled: !this.discarding })));
  }

  // Walkthroughs ----------------------------------------------------------

  // Like read: at most one in flight, the newest request queued. Step threads
  // replace this view's threads, so Send, resolve, edit and delete work unchanged.
  readWalkthrough(cx, { quiet = true, retry = false } = {}) {
    if (!this.folder || !this.walkthroughId) return;
    if (!quiet) { this.loading = true; this.clearError(); }
    if (this.reading) { this.queued = { quiet: quiet && (this.queued?.quiet ?? true) }; return; }
    this.reading = true;
    const version = this.contextVersion, context = this.context(), id = this.walkthroughId;
    cx.spawn(async cx => {
      let next = null;
      try {
        const result = await this.client.walkthrough(context, id);
        if (version !== this.contextVersion || id !== this.walkthroughId) return;
        if (!this.applyWalkthrough(result, retry, cx)) next = { quiet: true, retry: true };
      } catch (error) {
        if (version === this.contextVersion && !this.classifyReadFailure(error)) this.setReadError(error.code === "not_found" ? { summary: "This walkthrough is not in this checkout and branch. It may have been deleted. Go back to Review.", diagnostic: error.message } : readableError(error));
      } finally {
        if (version === this.contextVersion) {
          this.reading = false;
          next = this.queued ?? next;
          this.queued = null;
          if (next) this.readWalkthrough(cx, next);
          else this.loading = false;
        }
        cx.notify();
      }
    });
    if (!quiet) cx.notify();
  }

  applyWalkthrough(result, retry, cx) {
    const same = result.reviewId === this.reviewId;
    if (same && !retry && Number.isInteger(this.revision) && result.revision < this.revision) return false;
    this.outsideWorktree = false;
    const shown = this.walkthrough?.steps[this.step]?.id;
    this.root = result.root;
    this.reviewId = result.reviewId;
    this.revision = result.revision;
    this.branch = result.branch;
    this.walkthrough = result.walkthrough;
    this.step = stepIndex(result.walkthrough, shown, this.step);
    this.threads = result.walkthrough.steps.map(step => step.thread);
    this.clearReadError();
    if (!this.intent && !this.draftsLoaded) { this.drafts = result.drafts; this.draftsLoaded = true; }
    this.watch(cx, result.root, result.storePath);
    return true;
  }

  // A resolve or reply updates this.threads before the next read.
  stepThread(step) {
    return this.threads.find(thread => thread.id === step.thread.id) ?? step.thread;
  }

  // A reply being written is saved as a draft first; Continue draft brings it back.
  goStep(index, cx) {
    const count = this.walkthrough?.steps.length ?? 0;
    if (index < 0 || index >= count || index === this.step) return;
    if (this.editing) {
      if (this.editor.value() !== this.editing.body) { this.error = "Save or cancel the open edit first."; cx.notify(); return; }
      this.cancelEdit(cx);
    }
    this.withSavedDraft(cx, cx => {
      if (this.intent) { this.intent = null; this.composer.set_value(""); this.draftsLoaded = false; this.refresh(cx, true); }
      this.step = index;
      this.confirmDelete = null;
      cx.notify();
    });
  }

  beginStepReply(thread, cx) {
    if (this.saving || this.leaving || !this.walkthroughId) return;
    const draft = (this.drafts ?? []).find(item => item.intent?.threadId === thread.id);
    if (draft) { this.restoreDraft(draft, cx); return; }
    this.withSavedDraft(cx, cx => {
      this.intent = { id: newId(), path: thread.path, anchor: thread.anchor, threadId: thread.id, walkthroughId: this.walkthroughId, snapshotId: null, context: this.context(), replyRequested: this.askReply };
      this.composer.set_value("");
      this.composer.focus();
      this.draftStatus = "";
      this.mutationId = null;
      cx.notify();
    });
  }

  // In place, from Review's list. Review's comparison comes back on Back.
  openWalkthrough(id, cx) {
    if (this.saving || this.leaving || this.sending || this.viewing || this.discarding || this.editing?.saving) return;
    this.withSavedDraft(cx, cx => {
      this.rememberComparison();
      this.resetContext({ keepComparisons: true });
      this.walkthroughId = id;
      this.step = 0;
      this.mode = "files";
      this.readWalkthrough(cx, { quiet: false });
      cx.notify();
    });
  }

  closeWalkthrough(cx) {
    if (this.saving || this.leaving || this.sending || this.editing?.saving) return;
    this.withSavedDraft(cx, cx => {
      this.walkthroughId = null;
      this.resetContext({ keepComparisons: true });
      this.step = 0;
      const restored = this.restoreComparison();
      this.mode = "walkthroughs";
      if (this.source === "pr") this.refresh(cx);
      else this.read(cx, { quiet: restored });
      if (this.isHistory()) this.history.refresh(this, cx, true);
      cx.notify();
    });
  }

  setWalkthroughStatus(status, cx) {
    if (!this.walkthrough || this.saving) return;
    const context = this.context(), version = this.contextVersion;
    this.saving = true;
    cx.spawn(async cx => {
      try {
        const result = await this.client.setWalkthroughStatus(context, this.walkthroughId, status, newId());
        if (version !== this.contextVersion) return;
        if (result.revision >= this.revision) this.walkthrough = { ...this.walkthrough, status };
        this.wrote(result);
        this.refresh(cx, true);
      } catch (error) { if (version === this.contextVersion) this.error = readableError(error); }
      finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  // Two steps, like a message: Delete asks, the red Delete removes it for good.
  deleteWalkthrough(cx) {
    if (!this.walkthrough || this.saving || this.postAttempt) return;
    if (this.walkthroughConfirm !== this.walkthroughId) { this.walkthroughConfirm = this.walkthroughId; cx.notify(); return; }
    const context = this.context(), version = this.contextVersion, id = this.walkthroughId;
    this.saving = true;
    this.error = null;
    cx.spawn(async cx => {
      try {
        this.wrote(await this.client.deleteWalkthrough(context, id, newId()));
        if (version !== this.contextVersion) return;
        this.walkthroughConfirm = null;
        // Its reply drafts have nothing left to answer. A failed cleanup leaves only a hidden draft.
        const drafts = new Set([...(this.drafts ?? []).filter(draft => draft.intent?.walkthroughId === id).map(draft => draft.id), ...(this.intent?.walkthroughId === id ? [this.intent.id] : [])]);
        if (this.intent?.walkthroughId === id) { this.intent = null; this.composer.set_value(""); }
        for (const draftId of drafts) { try { this.wrote(await this.client.deleteDraft(context, draftId)); } catch { /* Hidden: no walkthrough shows it. */ } }
        this.saving = false;
        this.closeWalkthrough(cx);
      } catch (error) { if (version === this.contextVersion) this.error = `Not deleted: ${readableError(error)}`; }
      finally { this.saving = false; cx.notify(); }
    });
    cx.notify();
  }

  cardHeader(t, children) {
    return h_flex().min_h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border).children(children);
  }

  // A header that wraps instead of clipping: labels wrap inside the first
  // group, and the actions take their own line when the labels would get
  // less than 140px. Short headers stay on one line.
  wrapHeader(info, actions) {
    return h_flex().flex_wrap().gap_x(8).gap_y(4).items_center()
      .child(h_flex().flex_grow(1).flex_basis(140).min_w(0).flex_wrap().gap_x(8).gap_y(4).items_center().children(info))
      .child(h_flex().flex_none().ml_auto().gap(8).items_center().children(actions));
  }

  threadCard(thread, cx, orphan = false) {
    const t = theme(), outdated = threadIsOutdated(thread), resolved = thread.status === "resolved";
    // Resolved discussions fold to one line until opened; history is never removed.
    const open = !resolved || this.expanded.has(thread.id), count = thread.messages.length;
    const toggle = cx => { if (this.expanded.has(thread.id)) this.expanded.delete(thread.id); else this.expanded.add(thread.id); cx.notify(); };
    // The divider belongs to the open body; a folded card has none under its header.
    return v_flex().id(`thread-${thread.id}`).ml(orphan ? 12 : this.cols.inset).mr(this.cols.edge).my(6).rounded(8).border_1().border_color(this.focusThread === thread.id ? t.accent : t.border).bg(t.surface).text_size(12).overflow_hidden()
      .child(this.wrapHeader([
        h_flex().min_w(0).gap(8).items_center()
          .child(svg(ICON.message).size(13).flex_none().text_color(resolved ? t.dim : t.muted))
          .child(div().min_w(0).truncate().font_semibold().text_color(resolved ? t.muted : t.foreground).child(anchorLabel(thread.anchor))),
        resolved ? this.tag("Resolved", t.muted, t.raised) : this.tag("Open", t.accent),
        ...(thread.awaitingReply ? [this.tag("Awaiting reply", t.working)] : []),
        ...(outdated ? [this.tag("Code changed since", t.ansi1)] : orphan ? [div().min_w(0).truncate().text_size(11).text_color(t.blocked).child("Outside this page")] : []),
        ...(open ? [] : [div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${count} ${count === 1 ? "message" : "messages"}`)]),
      ], [
        ...(resolved ? [this.button(`toggle-${thread.id}`, open ? "Hide" : "Show", toggle, { small: true, ghost: true })] : []),
        this.button(`status-${thread.id}`, resolved ? "Reopen" : "Resolve", cx => this.setStatus(thread, cx), { small: true, icon: resolved ? null : ICON.check, enabled: !this.cachedComparison && !this.saving }),
      ]).id(`thread-header-${thread.id}`).min_h(34).px(12).py(6).when(open, el => el.border_b(1).border_color(t.border)))
      .when(open && outdated && Boolean(thread.anchor?.snippet), el => el.child(div().px(12).py(8).border_b(1).border_color(t.border).bg(t.background).font_family(settings().font_family).text_size(11).text_color(t.muted)
        .child(Array.isArray(thread.anchor.snippet) ? thread.anchor.snippet.join("\n") : thread.anchor.snippet)))
      .when(open, el => el.child(v_flex().px(12).py(10).gap(12).children(thread.messages.map((message, index) => this.messageView(message, "message", index === 0))))
        .when(!resolved || this.commentActions(thread, "message").length > 0, el => el.child(h_flex().px(12).pb(10).gap(6).items_center()
          .when(!resolved, el => el.child(this.button(`reply-${thread.id}`, "Reply", cx => this.begin(thread.anchor, cx, thread), { small: true, ghost: true, icon: ICON.reply, enabled: !this.cachedComparison && !this.saving })))
          .children(this.commentActions(thread, "message")))));
  }

  // Edit and Delete for the thread's first comment sit with Reply; later
  // replies carry their own.
  commentActions(thread, prefix) {
    const first = thread.messages[0];
    if (this.cachedComparison || !first || !this.mine(first) || this.editing?.id === first.id || this.confirmDelete === first.id || this.saving || this.postAttempt) return [];
    return [
      this.button(`${prefix}-edit-${first.id}`, "Edit", cx => this.startEdit(first, cx), { small: true, ghost: true, icon: ICON.pencil, label: "Edit your comment" }),
      this.button(`${prefix}-delete-${first.id}`, "Delete", cx => this.deleteMessage(first, cx), { small: true, ghost: true, icon: ICON.trash, label: "Delete this comment and its thread" }),
    ];
  }

  messageView(message, prefix = "message", first = false) {
    const t = theme(), actor = actorLabel(message), edit = this.editing?.id === message.id ? this.editing : null;
    const canEdit = !this.cachedComparison && this.mine(message) && !edit && !this.saving && !this.postAttempt, confirming = this.confirmDelete === message.id;
    return v_flex().id(`${prefix}-${message.id}`).gap(3).text_size(12)
      .child(h_flex().gap(6).items_center()
        .child(div().font_semibold().text_color(t.foreground).child(actor.name))
        .when(actor.kind === "Agent", el => el.child(div().px(5).rounded(4).text_size(10).bg(tint(t.accent, 0x26)).text_color(t.accent).child("Agent")))
        .child(div().text_size(10).text_color(t.dim).child(timestamp(message.createdAt)))
        .when(Boolean(message.editedAt), el => el.child(div().text_size(10).text_color(t.dim).child("· edited")))
        .when(message.replyRequested === true, el => el.child(div().min_w(0).truncate().text_size(10).text_color(t.dim).child("· asked for a reply in thread")))
        .child(div().flex_1())
        .when(canEdit && !confirming && !first, el => el
          .child(this.button(`${prefix}-edit-${message.id}`, "Edit", cx => this.startEdit(message, cx), { small: true, ghost: true, icon: ICON.pencil, label: "Edit your message" }))
          .child(this.button(`${prefix}-delete-${message.id}`, "Delete", cx => this.deleteMessage(message, cx), { small: true, ghost: true, icon: ICON.trash, label: first ? "Delete this comment and its thread" : "Delete this reply" }))))
      // Markdown, selectable so text can be copied. Links open only on http(s).
      .when(!edit, el => el.child(TextView.markdown(`${prefix}-body-${message.id}`, markdownBody(message.body)).selectable(true).w_full().text_size(12).text_color(t.foreground)
        .on_link_click((url, cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); })))
      .when(confirming && !edit, el => el.child(h_flex().gap(8).pt(4).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.ansi1).child(first ? "Delete this comment and thread?" : "Delete this reply?"))
        .child(this.button(`${prefix}-keep-${message.id}`, "Keep", cx => { this.confirmDelete = null; cx.notify(); }, { small: true, ghost: true, enabled: !this.saving }))
        .child(this.button(`${prefix}-confirm-delete-${message.id}`, this.saving ? "Deleting…" : first ? "Delete thread" : "Delete", cx => this.deleteMessage(message, cx), { small: true, danger: true, icon: ICON.trash, enabled: !this.saving }))))
      .when(Boolean(edit), el => el
        .child(div().mt(2).px(10).py(8).rounded(6).bg(t.background).border_1().border_color(t.accent).cursor_text().on_mouse_down("left", stop)
          .child(Textarea.new(this.editor).w_full().text_size(12).text_color(t.foreground).disabled(edit.saving)))
        .child(h_flex().gap(8).pt(4).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.width >= COMPACT_W ? "⌘/Ctrl+Enter saves · Esc cancels" : ""))
          .child(this.button(`${prefix}-cancel-edit`, "Cancel", cx => this.cancelEdit(cx), { small: true, ghost: true, enabled: !edit.saving }))
          .child(this.button(`${prefix}-save-edit`, edit.saving ? "Saving…" : "Save", cx => this.saveEdit(cx), { small: true, primary: true, enabled: !edit.saving && Boolean(this.editor.value().trim()) }))));
  }

  pill(text, color) {
    return div().flex_none().px(6).py(1).rounded(4).text_size(10).bg(tint(color, 0x26)).text_color(color).child(text);
  }

  // A pill for a wrapping header: it truncates rather than overflow.
  tag(text, color, bg = tint(color, 0x26)) {
    return div().min_w(0).truncate().px(6).py(1).rounded(4).text_size(10).bg(bg).text_color(color).child(text);
  }

  // Every discussion, by file: the first comment, replies indented under it.
  discussionsView(cx) {
    const t = theme(), compact = this.width < COMPACT_W;
    const count = filter => discussionGroups(this.threads, this.files, filter).reduce((sum, group) => sum + group.threads.length, 0);
    const groups = discussionGroups(this.threads, this.files, this.filter);
    const filters = [["active", "Active"], ["all", "All"], ["awaiting", compact ? "Awaiting" : "Awaiting reply"]];
    const items = [];
    for (const group of groups) {
      const { name, dir } = splitPath(group.path), status = group.file?.status;
      const statusColor = status === "A" ? t.ansi2 : status === "D" ? t.ansi1 : status ? t.ansi3 : t.dim;
      items.push(Button.new(`group-${group.path}`).w_full().h(32).flex_none().px(14).cursor_pointer().bg(t.raised).border_y(1).border_color(t.border)
        .hover(s => s.bg(t.hover)).accessibility_label(`Show ${group.path} in the diff`).tooltip("Show this file's diff")
        .on_mouse_down("left", stop).on_click((_event, cx) => { this.mode = "files"; this.pickFile(group.path, cx); })
        .child(h_flex().w_full().gap(7).items_center()
          .child(div().w(12).flex_none().text_size(11).font_family(settings().font_family).text_color(statusColor).child(status ?? "•"))
          .child(div().flex_none().font_semibold().text_size(12).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(group.file ? dir : `${dir ? `${dir} · ` : ""}not in this diff`))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(String(group.threads.length)))));
      for (const thread of group.threads) items.push(this.discussionItem(thread));
    }
    return v_flex().flex_1().min_h(0).min_w(0)
      .child(h_flex().min_h(40).flex_wrap().flex_none().px(14).py(7).gap(8).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_none().h(26).p(2).gap(2).items_center().rounded(7).bg(t.background).border_1().border_color(t.border)
          .children(filters.map(([filter, label]) => {
            const on = this.filter === filter;
            return Button.new(`filter-${filter}`).h(20).px(8).rounded(5).text_size(12).bg(on ? t.selected : "#00000000").text_color(on ? t.foreground : t.muted)
              .cursor_pointer().hover(s => s.bg(on ? t.selected : t.hover).text_color(t.foreground)).accessibility_label(`Show ${label.toLowerCase()} discussions`)
              .on_mouse_down("left", stop).on_click((_event, cx) => this.setDiscussionFilter(filter, cx))
              .child(h_flex().gap(5).items_center().child(label).child(div().text_size(11).text_color(t.dim).child(String(count(filter)))));
          })))
        .child(div().flex_1())
        .when(this.filter === "all" && this.threads.length > 0 && !this.clearAttempt, el => el.child(this.button("clear-history", "Clear history", cx => this.clearHistory(cx),
          { small: true, icon: ICON.trash, enabled: !this.cachedComparison && !this.saving && !this.sending && !this.postAttempt && !this.intent && !this.editing }))))
      .when(Boolean(this.clearAttempt), el => el.child(v_flex().flex_none().px(14).py(10).gap(8).border_b(1).border_color(t.border)
        .child(this.clearAttempt?.uncertain
          ? this.errorRow("clear-error", "Clearing may have succeeded. Retry to recover the original result, not to delete newer discussions.").text_size(12)
          : div().text_size(12).text_color(t.muted).child("Delete every discussion in this checkout and branch, across all comparison scopes? This cannot be undone. Drafts and viewed marks are kept."))
        .child(h_flex().gap(8).items_center()
          .child(this.button("cancel-clear-history", "Cancel", cx => { this.clearAttempt = null; cx.notify(); }, { small: true, enabled: !this.saving }))
          .child(this.button("confirm-clear-history", this.saving ? "Clearing…" : this.clearAttempt?.uncertain ? "Retry clear" : "Delete discussions", cx => this.clearHistory(cx),
            { small: true, danger: true, icon: ICON.trash, enabled: !this.saving })))))
      .child(v_flex().id("review-discussions").flex_1().min_h(0).overflow_y_scrollbar().pb(16).children(items)
        .when(!items.length, el => el.child(this.threads.length
          ? this.emptyState(this.filter === "awaiting" ? "No discussions awaiting a reply" : "No active discussions", "Choose All to see resolved discussions and files no longer in this diff.")
          : this.emptyState("No discussions yet", "Drag across line numbers in a diff to start one."))));
  }

  sendView() {
    const t = theme(), list = this.candidates(), target = this.target(list), unclear = uncertainCount(this.threads);
    const items = sendable(this.visibleThreads(), { again: this.sendAgain });
    const helper = this.client.helperPath(this.context());
    const text = items.length && helper ? sendText({ items, root: this.root, branch: this.branch, helper, note: this.sendNote.value() }) : "";
    const bytes = utf8Bytes(text), ready = Boolean(target) && Boolean(helper) && READY.has(target.status);
    const status = agent => READY.has(agent.status) ? ["Ready", t.idle] : agent.status === "working" ? ["Working", t.working] : agent.status === "blocked" ? ["Needs you", t.blocked] : [agent.status, t.dim];
    const why = !items.length ? (unclear ? "Nothing new. Check the unconfirmed send above." : "Nothing new to send. Comments you write are sent once.")
      : !helper ? "The review helper on that machine has not answered yet. Refresh, then come back."
      : !target ? (list.length ? "Choose an agent." : `Start an agent at the checkout root${this.on ? ` on ${this.on}` : ""}.`)
      : !ready ? `${target.program?.name ?? "The agent"} is ${status(target)[0].toLowerCase()}. Send when it is ready; prompts are never answered for you.` : "";
    const section = text => div().px(14).pt(14).pb(6).text_size(11).font_semibold().text_color(t.dim).child(text);
    return v_flex().flex_1().min_h(0).min_w(0)
      .child(h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg(ICON.send).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12).child(items.length ? `Send ${items.length} ${items.length === 1 ? "discussion" : "discussions"} to an agent` : "Send to agent"))
        .child(this.button("close-send", "", cx => { this.mode = this.backMode ?? "files"; cx.notify(); }, { small: true, ghost: true, icon: ICON.x, tooltip: "Back" })))
      .child(v_flex().id("review-send").flex_1().min_h(0).overflow_y_scrollbar().pb(16)
        .when(unclear > 0, el => el.child(v_flex().mx(14).mt(12).p(10).gap(8).rounded(8).border_1().border_color(tint(t.blocked, 0x66)).bg(tint(t.blocked, 0x14))
          .child(this.errorRow("delivery-error", `Delivery unconfirmed for ${unclear} ${unclear === 1 ? "discussion" : "discussions"} to ${unconfirmedTargets(this.threads) || "an agent"}. It may have arrived. Check that agent's chat, then choose.`).text_size(12))
          .child(h_flex().gap(6)
            .child(this.button("mark-arrived", "It arrived", cx => this.markArrived(cx), { small: true, icon: ICON.check, enabled: !this.cachedComparison && !this.sending }))
            .child(this.button("send-again", this.sendAgain ? "Included below" : "It is not there · Send again", cx => { this.sendAgain = !this.sendAgain; cx.notify(); }, { small: true, selected: this.sendAgain, enabled: !this.sending })))))
        .child(section("Agent"))
        .child(v_flex().px(8).gap(1)
          .children(list.map(agent => {
            const [label, color] = status(agent), on = target?.address === agent.address;
            return Button.new(`agent-${agent.address}`).w_full().min_h(32).flex_none().px(8).rounded(6).cursor_pointer()
              .bg(on ? t.selected : "#00000000").hover(s => s.bg(on ? t.selected : t.hover)).accessibility_label(`Send to ${agent.program?.name ?? agent.address}`)
              .on_mouse_down("left", stop).on_click((_event, cx) => { this.sendTarget = agent.address; cx.notify(); })
              .child(h_flex().w_full().gap(8).items_center().text_size(12)
                .child(div().size(14).flex_none().flex().items_center().justify_center().rounded_full().border_1().border_color(on ? t.accent : t.border)
                  .when(on, el => el.child(div().size(6).rounded_full().bg(t.accent))))
                .child(div().flex_none().font_semibold().text_color(t.foreground).child(agent.program?.name ?? agent.app ?? "Agent"))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(agent.tab_name ?? ""))
                .child(this.pill(label, color)));
          }))
          .when(!list.length, el => el.child(div().px(8).py(6).text_size(12).text_color(t.muted).child("No agent at this checkout root in this space."))))
        .child(section("Note"))
        .child(div().mx(14).h(28).px(8).rounded(6).bg(t.background).border_1().border_color(t.input).cursor_text().on_mouse_down("left", stop)
          .child(Input.new(this.sendNote).h_full().text_size(12).text_color(t.foreground)))
        .when(bytes > SEND_WARN_BYTES, el => el.child(div().px(14).pt(8).text_size(11).text_color(t.blocked).child(`Long message (${(bytes / 1024).toFixed(1)} KB): agents read it all at once. Consider resolving or sending fewer discussions.`))))
      .child(h_flex().flex_none().px(14).py(10).gap(8).items_center().border_t(1).border_color(t.border)
        .child(this.sendNotice?.error ? this.errorRow("send-error", this.sendNotice.error, this.sendNotice.diagnostic).flex_1().min_w(0).text_size(11)
          : div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(this.sendNotice?.state === "sending"
            ? `Sending to ${this.sendNotice.name} (${this.sendNotice.target}). If someone is typing in that terminal, it waits until they stop.`
            : why || "Pastes and submits when the agent is ready. It never answers a prompt, and it waits while someone types there."))
        .child(this.button("send-to-agent", this.sending ? "Sending…" : "Send", cx => this.send(cx, target?.address), { small: true, primary: true, icon: ICON.send, enabled: !this.cachedComparison && !this.sending && ready && items.length > 0 })));
  }

  // Toolbar Send: shown while there is something new (or unclear) to send, and in the Send view.
  sendButton() {
    const count = sendable(this.visibleThreads()).length, on = this.mode === "send";
    return this.button("open-send", this.width < COMPACT_W ? "" : count ? `Send ${count}` : "Unconfirmed", cx => { if (on) { this.mode = this.backMode ?? "files"; cx.notify(); } else this.openSend(cx); },
      { primary: count > 0 && !on, selected: on, icon: ICON.send, label: "Send to agent", tooltip: on ? "Back" : count ? `Send ${count} new ${count === 1 ? "discussion" : "discussions"} to an agent` : "A send has no confirmation; check the agent" });
  }

  discussionItem(thread) {
    const t = theme(), resolved = thread.status === "resolved", outdated = threadIsOutdated(thread);
    const open = !resolved || this.expanded.has(thread.id), [first, ...replies] = thread.messages;
    const lines = String(thread.anchor?.snippet ?? "").split("\n"), last = thread.messages.at(-1);
    const toggle = cx => { if (this.expanded.has(thread.id)) this.expanded.delete(thread.id); else this.expanded.add(thread.id); cx.notify(); };
    return v_flex().id(`discussion-${thread.id}`).px(14).py(10).gap(8).border_b(1).border_color(t.border).text_size(12)
      .child(this.wrapHeader([
        div().min_w(0).truncate().font_semibold().text_color(resolved ? t.muted : t.foreground).child(anchorLabel(thread.anchor)),
        resolved ? this.tag("Resolved", t.muted, t.raised) : this.tag("Open", t.accent),
        ...(thread.awaitingReply === true ? [this.tag("Awaiting reply", t.working)] : []),
        ...(outdated ? [this.tag("Code changed since", t.ansi1)] : []),
        div().min_w(0).truncate().text_size(10).text_color(t.dim).child(open ? (last ? timestamp(last.createdAt) : "") : `${thread.messages.length} ${thread.messages.length === 1 ? "message" : "messages"}`),
      ], [
        this.button(`list-status-${thread.id}`, resolved ? "Reopen" : "Resolve", cx => this.setStatus(thread, cx), { small: true, icon: resolved ? null : ICON.check, enabled: !this.cachedComparison && !this.saving }),
      ]))
      .when(open && Boolean(lines[0]), el => el.child(v_flex().px(8).py(6).rounded(6).bg(t.surface).border_1().border_color(t.border)
        .font_family(settings().font_family).text_size(11).text_color(t.muted)
        .children(lines.slice(0, 3).map(line => div().truncate().child(line || " ")))
        .when(lines.length > 3, el => el.child(div().text_color(t.dim).child(`… ${lines.length - 3} more ${lines.length - 3 === 1 ? "line" : "lines"}`)))))
      .when(open && Boolean(first), el => el.child(this.messageView(first, "list", true)))
      .when(open && replies.length > 0, el => el.child(v_flex().ml(2).pl(12).gap(10).border_l(2).border_color(t.border)
        .children(replies.map(message => this.messageView(message, "list")))))
      .child(h_flex().gap(6).items_center()
        .child(this.button(`show-${thread.id}`, "Show in diff", cx => this.showThread(thread, cx), { small: true, ghost: true }))
        .when(!resolved, el => el.child(this.button(`list-reply-${thread.id}`, "Reply", cx => this.showThread(thread, cx, true), { small: true, ghost: true, icon: ICON.reply, enabled: !this.cachedComparison && !this.saving })))
        .when(open, el => el.children(this.commentActions(thread, "list")))
        .when(resolved, el => el.child(this.button(`list-toggle-${thread.id}`, open ? "Hide" : "Show", toggle, { small: true, ghost: true }))));
  }

  composerView(inline = true) {
    const t = theme(), intent = this.intent, text = Boolean(this.composer.value().trim());
    const busy = this.saving || this.leaving, failed = this.draftStatus.startsWith("Draft not saved") || this.draftStatus === RECOVER_POST;
    return v_flex().id("discussion-composer").ml(inline ? this.cols.inset : 12).mr(this.cols.edge).my(6).rounded(8).border_1().border_color(t.accent).bg(t.surface).overflow_hidden()
      .child(this.cardHeader(t, [
        div().flex_1().min_w(0).truncate().font_semibold().text_size(12).child(intent.walkthroughId ? `Reply · step ${this.step + 1}` : intent.threadId ? `Reply · ${anchorLabel(intent.anchor)}` : `Comment on ${anchorLabel(intent.anchor).replace(/^[A-Z]/, c => c.toLowerCase())}`),
        ...(!intent.walkthroughId && intent.path !== this.file ? [div().flex_none().text_size(11).text_color(t.dim).child(splitPath(intent.path ?? "").name)] : []),
        this.button("close-draft", "", cx => this.closeComposer(cx), { small: true, ghost: true, icon: ICON.x, tooltip: "Close · the draft is kept", enabled: !busy }),
      ]))
      .when(!intent.threadId && intent.snapshotId !== this.snapshotId, el => el.child(this.errorRow("draft-anchor-error", "The code changed since this draft began. Choose the lines again before posting; the text is kept.").px(12).pt(8).text_size(11)))
      .child(div().mx(12).mt(10).h(96).px(10).py(8).rounded(6).bg(t.background).border_1().border_color(t.input).cursor_text().on_mouse_down("left", stop)
        .child(Textarea.new(this.composer).size_full().text_size(12).text_color(t.foreground).disabled(busy || Boolean(this.postAttempt))))
      .when(failed, el => el.child(this.errorRow("draft-error", this.draftStatus).px(12).pt(8).text_size(11)))
      .child(h_flex().px(12).py(10).gap(8).items_center()
        .child(this.askReplyBox(busy))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(failed ? "" : this.draftStatus || (this.width >= COMPACT_W ? "⌘/Ctrl+Enter posts · Esc keeps the draft" : "")))
        .when(text && !this.postAttempt, el => el.child(this.button("discard-draft", "Discard", cx => this.discard(cx), { small: true, ghost: true, enabled: !busy })))
        .child(this.button("post-discussion", this.saving ? "Posting…" : this.postAttempt ? "Retry post" : intent.threadId ? "Reply" : "Comment", cx => this.submit(cx), { small: true, primary: true, enabled: !busy && text })));
  }

  askReplyBox(busy) {
    const t = theme(), checked = this.intent?.replyRequested === true, enabled = !busy && !this.postAttempt;
    // Tooltips need a plain element; a Checkbox does not take one.
    return div().id("ask-reply-tip").flex_none().tooltip("The agent must answer in this thread, not only in its chat").child(Checkbox.new("ask-reply").checked(checked).disabled(!enabled)
      .accessibility_label("Ask the agent to reply in this thread")
      .when(enabled, el => el.cursor_pointer())
      .on_mouse_down("left", stop).on_change((value, cx) => this.setAskReply(value, cx))
      .child(h_flex().gap(6).items_center().text_size(11).text_color(checked ? t.foreground : t.muted)
        .child(div().size(14).flex_none().flex().items_center().justify_center().rounded(4).border_1()
          .border_color(checked ? t.accent : t.border).bg(checked ? t.accent : t.background)
          .when(checked, el => el.child(svg(ICON.check).size(11).text_color(t.accent_foreground))))
        .child("Reply in thread")));
  }

  // The range being dragged, else the open draft's lines in this file.
  marking() {
    if (this.drag) {
      const lo = Math.min(this.drag.start, this.drag.end), hi = Math.max(this.drag.start, this.drag.end), side = this.drag.side;
      return (row, index) => index >= lo && index <= hi && Boolean(lineOf(row, side));
    }
    const intent = this.intent;
    if (!intent?.anchor || intent.path !== this.file) return () => false;
    const { side, startLine, endLine } = intent.anchor;
    return row => { const line = lineOf(row, side); return Boolean(line) && line >= startLine && line <= endLine; };
  }

  // `corner`: round the bottom of the last row in a bordered card, which does not clip.
  diffRow(row, index, marked, live, corner = 0) {
    const t = theme(), look = settings(), mono = look.font_family, fontSize = look.font_size ?? 12, colors = syntaxColors(t);
    // Follow Herdr's live code size; leave room for the 16px hover button and larger fonts.
    const rowH = Math.max(18, Math.ceil(fontSize * 1.5)), minus = row.kind === "-", plus = row.kind === "+";
    if (row.kind === "@") return h_flex().id(`hunk-${index}`).h(Math.max(26, rowH)).px(12).items_center().bg(t.raised).when(corner > 0, el => el.rounded_b(corner))
      .font_family(mono).text_size(fontSize).text_color(t.dim).child(div().truncate().child(row.text));
    const tone = plus ? t.ansi2 : minus ? t.ansi1 : null, hovered = live && !this.drag && this.hoverRow === index;
    const number = (side, line) => div().id(`line-${index}-${side}`).w(this.cols.num).h(rowH).flex_none().flex().items_center().justify_end().pr(this.cols.num > 40 ? 8 : 5)
      .text_size(fontSize).text_color(marked ? t.foreground : t.dim)
      .when(live, el => el.cursor_pointer().hover(s => s.text_color(t.foreground)))
      .on_mouse_down("left", (event, cx) => { cx.stop_propagation(); if (live) this.pressLine(index, side, event, cx); })
      .child(line ? String(line) : "");
    const comment = div().id(`comment-${index}`).w(MARK_W).h(rowH).flex_none().flex().items_center().justify_center()
      .on_mouse_down("left", (event, cx) => { cx.stop_propagation(); if (live) this.pressLine(index, lineOf(row, "new") ? "new" : "old", event, cx); })
      .when(hovered, el => el.cursor_pointer().child(div().size(16).rounded(4).flex().items_center().justify_center().bg(t.accent)
        .child(svg(ICON.plus).size(11).text_color(t.accent_foreground))));
    return h_flex().id(`row-${index}`).min_h(rowH).items_stretch().font_family(mono).text_size(fontSize).line_height(`${rowH}px`)
      .bg(marked ? tint(t.accent, 0x24) : tone ? tint(tone, 0x14) : t.background).when(corner > 0, el => el.rounded_b(corner))
      .when(live && !marked, el => el.hover(s => s.bg(tone ? tint(tone, 0x26) : t.hover)))
      .when(live, el => el.on_hover((inside, cx) => this.hoverLine(index, inside, cx)))
      .child(h_flex().flex_none().items_start().bg(marked ? tint(t.accent, 0x48) : tone ? tint(tone, 0x26) : "#00000000").when(corner > 0, el => el.rounded_bl(corner))
        .child(number("old", row.oldLine)).child(number("new", row.newLine)))
      .child(comment)
      .child(div().w(SIGN_W).flex_none().text_color(tone ?? t.dim).child(plus ? "+" : minus ? "−" : ""))
      .child(row.spans?.length > 1 || row.spans?.[0]?.cls
        // Colored pieces wrap between pieces; a piece wider than the row wraps inside itself.
        ? h_flex().flex_1().min_w(0).flex_wrap().pr(this.cols.edge).text_color(t.foreground)
          .children(row.spans.map(span => span.cls ? div().text_color(colors[span.cls] ?? t.foreground).child(span.text) : div().child(span.text)))
        : div().flex_1().min_w(0).pr(this.cols.edge).text_color(t.foreground).child(row.text || " "));
  }

  // Path rows share one shape: status, name, folder, then discussion and line counts.
  pathRow(id, path, o, action) {
    const t = theme(), { name, dir } = splitPath(path);
    const statusColor = o.status === "A" ? t.ansi2 : o.status === "D" ? t.ansi1 : o.status ? t.ansi3 : t.dim;
    return Button.new(id).w_full().h(28).flex_none().px(8).rounded(6).cursor_pointer()
      .bg(o.selected ? t.selected : "#00000000").text_color(o.selected ? t.foreground : t.muted)
      .hover(s => s.bg(o.selected ? t.selected : t.hover).text_color(t.foreground))
      .accessibility_label(o.label ?? `Review ${path}${o.viewed ? ", viewed" : ""}`).on_mouse_down("left", stop).on_click((_event, cx) => action(cx))
      .child(h_flex().w_full().gap(7).items_center()
        .child(div().w(12).flex_none().text_size(11).font_family(settings().font_family).text_color(statusColor).child(o.status ?? "•"))
        .child(div().min_w(0).truncate().text_size(12).child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(o.detail ?? dir))
        .when(o.viewed, el => el.child(svg(ICON.check).size(12).flex_none().text_color(t.muted)))
        .when(o.threads > 0, el => el.child(h_flex().flex_none().gap(3).items_center().text_size(11).text_color(o.open ? t.accent : t.dim)
          .child(svg(ICON.message).size(11).text_color(o.open ? t.accent : t.dim)).child(String(o.threads))))
        .when(o.additions > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${o.additions}`)))
        .when(o.deletions > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${o.deletions}`))));
  }

  sectionLabel(text) {
    const t = theme();
    return div().px(8).pt(16).pb(4).text_size(11).font_semibold().text_color(t.dim).child(text);
  }

  emptyState(title, body, spinning = false) {
    const t = theme();
    return v_flex().px(14).py(12).gap(6)
      .child(h_flex().gap(8).items_center()
        .when(spinning, el => el.child(div().w(12).text_size(12).text_color(t.muted).frames(SPIN, 90).child(SPIN[0])))
        .child(div().font_semibold().text_size(13).child(title)))
      .when(Boolean(body), el => el.child(div().text_size(12).text_color(t.muted).child(body)));
  }

  setPRTab(tab, cx) {
    if (!["description", "changes", "comments"].includes(tab) || this.saving || this.leaving || this.editing?.saving) return;
    if (this.prTab === tab && this.mode === "files") return;
    const select = cx => {
      this.prTab = tab;
      this.mode = "files";
      if (tab === "comments") this.pullRequests.comments.load(this.pullRequests.client, this.pullRequest, cx);
      cx.notify();
    };
    if (tab !== "changes") this.withSavedDraft(cx, select);
    else select(cx);
  }

  prEmptyView() {
    const previous = this.pullRequests.previous;
    const content = this.error ? div()
      : !this.folder ? this.emptyState("Open a checkout", "Enter the absolute path of a Git checkout above.")
      : !previous && this.pullRequests.loading ? this.emptyState("Loading pull request…", "Checking the current branch.", true)
      : !previous ? this.emptyState("Pull request not checked", "Use Refresh to check the current branch.")
      : previous.reason === "no-remote" ? this.emptyState("No Git remote", "Add a GitHub remote, then use Refresh.")
      : this.emptyState("No pull request", previous.branch === null
        ? "Check out a branch to review its pull request."
        : "This branch has no pull request. Refresh after you open one.");
    return v_flex().id("pr-empty").flex_1().min_h(0).child(content);
  }

  // A walkthrough's toolbar: back to Review, its title, refresh and Send.
  walkthroughControls(compact, expansion, expandLabel) {
    const t = theme(), busy = this.saving || this.leaving || this.sending || Boolean(this.editing?.saving);
    return h_flex().id("walkthrough-controls").min_h(40).flex_none().px(compact ? 10 : 14).py(7).gap(compact ? 4 : 6).items_center().border_b(1).border_color(t.border)
      .child(this.button("walkthrough-back", compact ? "" : "Review", cx => this.closeWalkthrough(cx), { icon: ICON["arrow-left"], label: "Back to Review", tooltip: "Back to Review · the walkthrough is kept", enabled: !busy }))
      .child(h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(svg(ICON["book-open"]).size(13).flex_none().text_color(t.muted))
        .child(div().min_w(0).truncate().font_semibold().text_size(12).child(this.walkthrough?.title ?? "Walkthrough")))
      .child(this.button("refresh", "", cx => this.refresh(cx), { icon: ICON.refresh, tooltip: this.loading ? "Refreshing…" : "Refresh", enabled: !this.loading && !this.saving }))
      .when(!this.outsideWorktree && (this.mode === "send" || sendable(this.visibleThreads()).length > 0 || uncertainCount(this.threads) > 0), el => el.child(this.sendButton()))
      .when(Boolean(props()?.overlay), el => el.child(this.button("close-review", "", cx => this.withSavedDraft(cx, cx => closeOverlay(props().overlay)), { icon: ICON.x, tooltip: "Close · drafts are kept", enabled: !this.saving })))
      .when(Boolean(expansion?.supported), el => el.child(this.button("expand-review", "", cx => this.toggleExpansion(cx), {
        icon: ICON[expansion.expanded ? "minimize-2" : "maximize-2"], tooltip: expandLabel, selected: expansion.expanded,
        enabled: !expansion.restoring && expansion.reason !== "at-max",
      })));
  }

  render(cx) {
    if (this.errorNotice) return v_flex().w_full().flex_none().p(12).gap(6).text_size(12).bg(theme().surface).text_color(theme().foreground)
      .child(div().font_semibold().child(this.errorNotice.title))
      .child(this.errorRow("notice-error", this.errorNotice.message, this.errorNotice.diagnostic)
        .child(this.button("dismiss-notice", "Dismiss", () => closeOverlay(props().overlay), { small: true })));
    if (this.launcher) return div();
    if (this.toolbar || (!this.framed && !props()?.overlay)) this.reconcileExpansion(cx);
    if (this.toolbar) return reviewButton();
    this.scheduleFollow(cx);
    this.watchAgents(cx);
    this.settleJump();
    const t = theme(), width = this.width, wide = width >= SPLIT_W, compact = width < COMPACT_W;
    const expansion = this.expansionState();
    const expandLabel = expansion?.restoring ? "Restoring panel…" : expansion?.expanded ? "Restore panel width"
      : expansion?.reason === "at-max" ? `Already at the layout's maximum width (${expansion.max}px)`
      : expansion?.mode === "max" ? `Widen to the layout's maximum (${expansion.max}px)` : "Expand to fill the workspace";
    const sideW = width >= 1000 ? 280 : 240, diffW = wide ? width - sideW : width, num = compact ? 34 : 46;
    this.cols = { num, inset: compact ? 12 : num * 2 + MARK_W, edge: compact ? 10 : 16 };
    const shownThreads = this.visibleThreads();
    const currentThreads = this.threads.filter(thread => thread.path === this.file && (shownThreads.includes(thread)
      || thread.id === this.focusThread || thread.id === this.intent?.threadId || thread.messages.some(message => message.id === this.editing?.id)));
    const visible = pageRows(this.rows, this.page, PAGE_ROWS, this.from), rendered = new Set(), live = this.canAnchor(), marked = this.marking();
    colorRows(this.rows, this.file, visible.start + visible.rows.length);
    const content = [];
    for (let i = 0; i < visible.rows.length; i++) {
      const row = visible.rows[i], index = visible.start + i;
      content.push(this.diffRow(row, index, row.kind !== "@" && marked(row, index), live && !this.pendingFile));
      for (const thread of currentThreads) {
        const anchor = threadLine(thread);
        if (!threadIsOutdated(thread) && anchor.line && anchor.line === lineOf(row, anchor.side)) {
          content.push(this.threadCard(thread, cx));
          rendered.add(thread.id);
          if (this.intent?.threadId === thread.id) content.push(this.composerView());
        }
      }
      if (this.intent && !this.intent.threadId && this.intent.path === this.file && this.intent.anchor.endLine === lineOf(row, this.intent.anchor.side)) content.push(this.composerView());
    }
    const other = currentThreads.filter(thread => !rendered.has(thread.id)), outside = [];
    if (other.length) outside.push(div().px(12).pt(18).pb(4).text_size(11).font_semibold().text_color(t.dim).child("Discussions outside the shown lines"));
    for (const thread of other) {
      outside.push(this.threadCard(thread, cx, true));
      if (this.intent?.threadId === thread.id) outside.push(this.composerView(false));
    }
    // A placed thread without a diff row comes first, where Show in diff lands.
    if (other.some(thread => thread.id === this.focusThread)) content.unshift(...outside);
    else content.push(...outside);
    const intentVisible = this.intent && (this.intent.threadId ? currentThreads.some(thread => thread.id === this.intent.threadId) : this.intent.path === this.file && visible.rows.some(row => lineOf(row, this.intent.anchor.side) === this.intent.anchor.endLine));
    if (this.intent && !intentVisible) content.push(this.composerView(false));

    const selected = this.pendingFile ?? this.file;
    const changed = new Set(this.files.map(file => file.path));
    const threadsAt = path => shownThreads.filter(thread => thread.path === path);
    const openAt = path => threadsAt(path).some(thread => thread.status !== "resolved");
    // A walkthrough shows no file list, and a step with no view has no path.
    const retainedPaths = this.walkthroughId ? [] : [...new Set(shownThreads.map(thread => thread.path).filter(path => path && !changed.has(path)))];
    const hiddenCount = this.threads.length - shownThreads.length;
    // Side by side, a 240px list has no room for line counts; stacked, it spans the panel.
    const counts = !wide || width >= 1000;
    const shownFiles = this.visibleFiles(), viewedCount = this.files.filter(file => file.viewed).length;
    const pathItems = shownFiles.map(file => this.pathRow(`file-${file.path}`, file.path, { status: file.status, viewed: file.viewed, selected: selected === file.path, threads: threadsAt(file.path).length, open: openAt(file.path), additions: counts ? file.additions : 0, deletions: counts ? file.deletions : 0 }, cx => this.pickFile(file.path, cx)));
    const totals = this.files.reduce((sum, file) => ({ add: sum.add + (file.additions ?? 0), del: sum.del + (file.deletions ?? 0) }), { add: 0, del: 0 });
    const current = this.files.find(file => file.path === selected);
    const openCount = shownThreads.filter(thread => thread.status !== "resolved").length, draftCount = this.drafts?.length ?? 0;
    const awaiting = shownThreads.filter(thread => thread.awaitingReply).length;
    const walking = Boolean(this.walkthroughId), openWalkthroughs = this.walkthroughs.filter(item => item.status !== "archived").length;

    const root = this.outsideWorktree ? this.folder : this.root ?? this.folder;
    const { name: fileName, dir: fileDir } = splitPath(selected ?? "");
    // Initial stacked split: content-sized files, capped at about a third of the height.
    // Native panel state keeps the user's dragged sizes across refreshes and scopes.
    const historyControl = hiddenCount > 0 || (this.filter === "all" && this.threads.length > 0);
    const listRows = Math.max(1, shownFiles.length + retainedPaths.length + draftCount) + (retainedPaths.length ? 1.25 : 0) + (draftCount ? 1.25 : 0) + (historyControl ? 1 : 0);
    const listH = Math.round(Math.min(2 * (78 + listRows * 29), this.isHistory() && this.history.tree ? 280 : Math.max(240, this.height * 0.34)));

    const navW = wide ? sideW : width;
    const navigator = v_flex().flex_none().min_h(0).border_color(t.border)
      .when(wide, el => el.w(sideW).border_r(1))
      .when(!wide, el => el.h_full().w_full())
      .child(h_flex().h(36).flex_none().px(14).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_size(12).child("Changed files"))
        .child(div().text_size(11).text_color(t.dim).child(String(this.files.length)))
        .child(div().flex_1())
        .when(totals.add > 0, el => el.child(div().text_size(11).text_color(t.ansi2).child(`+${totals.add}`)))
        .when(totals.del > 0, el => el.child(div().text_size(11).text_color(t.ansi1).child(`−${totals.del}`)))
        .when(this.source === "uncommitted" && this.files.length > 0 && !this.discardAttempt?.all, el => el.child(
          this.button("discard-all", navW >= 360 ? "Discard all" : "", cx => this.requestDiscard(null, cx),
            { small: true, icon: ICON.trash, label: "Discard all uncommitted changes", tooltip: "Discard all uncommitted changes", enabled: this.canDiscardAll() }))))
      .when(Boolean(this.discardAttempt?.all), el => el.child(this.discardConfirmView(this.discardAttempt)))
      .when(this.files.length > 0, el => el.child(h_flex().h(30).flex_none().px(14).gap(6).items_center()
        .child(div().flex_1().text_size(11).text_color(t.muted).child(`${viewedCount} of ${this.files.length} viewed`))
        .child(this.button("hide-viewed", this.hideViewed ? "Show all" : "Hide viewed", cx => { this.hideViewed = !this.hideViewed; cx.notify(); },
          { small: true, selected: this.hideViewed, label: this.hideViewed ? "Show all changed files" : "Hide viewed files" }))))
      .when(historyControl, el => el.child(h_flex().min_h(30).flex_none().px(14).py(4).gap(6).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(this.filter === "all" ? "History shown" : `${hiddenCount} hidden ${hiddenCount === 1 ? "discussion" : "discussions"}`))
        .child(this.button(this.filter === "all" ? "hide-history" : "show-history", this.filter === "all" ? "Hide history" : "Show history", cx => {
          const filter = this.filter === "all" ? "active" : "all";
          if (filter === "all") this.mode = "discussions";
          this.setDiscussionFilter(filter, cx);
        }, { small: true }))))
      .child(v_flex().id("review-changed-paths").flex_1().min_h(0).overflow_y_scrollbar().px(6).py(6).gap(1)
        .children(pathItems)
        .when(this.files.length > 0 && !shownFiles.length, el => el.child(div().px(8).py(6).text_size(12).text_color(t.muted).child("All files viewed.")))
        .when(!this.files.length, el => el.child(div().px(8).py(6).text_size(12).text_color(t.muted)
          .child(this.reading && !this.root ? "Reading changes…" : this.root ? "No changes in this comparison." : "Open a checkout to see its changes.")))
        .when(retainedPaths.length > 0, el => el.child(this.sectionLabel("Discussions on unchanged files")))
        .children(retainedPaths.map(path => this.pathRow(`retained-${path}`, path, { selected: selected === path, threads: threadsAt(path).length, open: openAt(path) }, cx => this.pickFile(path, cx))))
        .when(draftCount > 0, el => el.child(this.sectionLabel("Saved drafts")))
        .children((this.drafts ?? []).map(draft => this.pathRow(`draft-${draft.id}`, draft.path, { detail: draft.intent?.anchor ? anchorLabel(draft.intent.anchor) : "", label: `Restore draft for ${draft.path}`, selected: this.intent?.id === draft.id }, cx => this.restoreDraft(draft, cx)))));

    const diff = v_flex().flex_1().min_h(0).min_w(0).when(!wide, el => el.h_full().w_full())
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.pendingFile), el => el.child(div().w(12).flex_none().text_size(12).text_color(t.muted).frames(SPIN, 90).child(SPIN[0])))
        .child(div().min_w(0).truncate().font_semibold().text_size(12).child(fileName || "No file selected"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(fileDir))
        .when(current?.additions > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${current.additions}`)))
        .when(current?.deletions > 0, el => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${current.deletions}`)))
        .when(Boolean(current), el => el.child(this.viewedBox(current)))
        .when(this.source === "uncommitted" && Boolean(current) && !(this.discardAttempt && !this.discardAttempt.all && this.discardAttempt.path === current.path), el => el.child(
          this.button("discard-file", diffW >= 460 ? "Discard" : "", cx => this.requestDiscard(current, cx),
            { small: true, icon: ICON.trash, label: `Discard changes in ${current.path}`, tooltip: `Discard uncommitted changes in ${current.path}`, enabled: this.canDiscardFile(current) })))
        .when(diffW >= 760 && !this.intent && !this.pendingFile && this.rows.length > 0, el => el.child(div().flex_none().pl(8).text_size(11).text_color(t.dim).child("Drag across line numbers to comment"))))
      .when(Boolean(this.discardAttempt && !this.discardAttempt.all && this.discardAttempt.path === selected), el => el.child(this.discardConfirmView(this.discardAttempt)))
      .when(Boolean(this.fileNote), el => el.child(div().flex_none().px(14).py(8).text_size(12).text_color(t.muted).border_b(1).border_color(t.border).child(this.fileNote)))
      // While another file loads, the previous diff stays in place, dimmed and inert.
      .child(v_flex().id(`review-diff-${this.file ?? "empty"}-${visible.start}`).flex_1().min_h(0).overflow_y_scrollbar().pb(16).children(content)
        .when(Boolean(this.pendingFile) && content.length > 0, el => el.opacity(0.45))
        .when(!content.length, el => el.child(
          this.pendingFile ? this.emptyState("Loading diff…", "", true)
          : this.reading && !this.root ? this.emptyState("Reading changes…", "", true)
          : this.file ? this.emptyState("No line changes to show", this.fileNote ? "" : "Binary, mode-only and unchanged files have no lines to comment on.")
          : this.root && !this.files.length ? this.emptyState("Nothing to review", this.source === "commit" ? "This commit has no changes against its first parent." : this.source === "pr" ? "The PR head has no changes against its merge base." : this.source === "branch" ? `The working tree matches ${this.base}.` : "The working tree matches HEAD.")
          : this.root ? this.emptyState("Select a file", wide ? "Choose a changed file on the left." : "Choose a changed file above.")
          : this.emptyState("Open a checkout", "Enter the absolute path of a local Git checkout above."))))
      .when(visible.pages > 1 || visible.start > 0, el => el.child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_t(1).border_color(t.border)
        .child(this.button("previous-page", "Previous", cx => { this.page = Math.max(0, Math.ceil(visible.start / PAGE_ROWS) - 1); this.from = null; cx.notify(); }, { small: true, enabled: visible.start > 0 }))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(`Rows ${visible.start + 1}–${visible.start + visible.rows.length} of ${this.rows.length}`))
        .child(this.button("next-page", "Next", cx => { this.page = Math.floor(visible.start / PAGE_ROWS) + 1; this.from = null; cx.notify(); }, { small: true, enabled: visible.start + visible.rows.length < this.rows.length }))));

    const comparison = wide ? h_flex().items_stretch().flex_1().min_h(0).min_w(0).child(navigator).child(diff)
      : v_resizable("review-stacked").flex_1().min_h(0).min_w(0).w_full()
        .child(resizable_panel().size(listH).size_range(96).child(navigator))
        .child(resizable_panel().size_range(120).child(diff));
    const reviewBody = this.isHistory() && this.history.tree ? v_resizable("review-history-layout").flex_1().min_h(0).min_w(0).w_full()
      .child(resizable_panel().size(Math.round(Math.min(220, Math.max(144, this.height * 0.26)))).size_range(96).child(this.history.view(this)))
      .child(resizable_panel().size_range(216).child(comparison)) : comparison;

    const panelProps = props();
    return v_flex().id("codewalker").size_full().min_w(0).min_h(0).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .when(panelProps?.bare !== true, el => el.bg(t.background))
      .when(panelProps?.bare !== true && !panelProps?.overlay && !this.framed, el => el.rounded(10).overflow_hidden().border_1().border_color(t.border))
      .on_size_change((size, cx) => {
        if (this.width === size.width && this.height === size.height) return;
        this.width = size.width; this.height = size.height; cx.notify();
      })
      .on_mouse_down("left", stop)
      .on_mouse_up("left", (_event, cx) => this.release(cx))
      .on_key_down((event, cx) => {
        if (!this.outsideWorktree && this.history.onKey(this, event, cx)) { cx.stop_propagation(); return; }
        if (walking && this.walkthrough && this.mode !== "send" && !this.intent && !this.editing && !this.drag && ["left", "right"].includes(event.key)) {
          this.goStep(this.step + (event.key === "right" ? 1 : -1), cx);
          cx.stop_propagation();
          return;
        }
        if (event.key !== "escape") return;
        if (this.drag) { this.drag = null; cx.notify(); cx.stop_propagation(); }
        else if (this.history.picking || this.history.entry) { this.history.dismiss(); this.handle.focus(); cx.notify(); cx.stop_propagation(); }
        else if (this.clearAttempt && !this.saving) { this.clearAttempt = null; cx.notify(); cx.stop_propagation(); }
        else if (this.discardAttempt && !this.discarding) { this.discardAttempt = null; cx.notify(); cx.stop_propagation(); }
        else if (this.walkthroughConfirm && !this.saving) { this.walkthroughConfirm = null; cx.notify(); cx.stop_propagation(); }
        else if (this.confirmDelete) { this.confirmDelete = null; cx.notify(); cx.stop_propagation(); }
        else if (this.editing) { this.cancelEdit(cx); cx.stop_propagation(); }
        else if (this.intent) { this.closeComposer(cx); cx.stop_propagation(); }
        else if (this.mode === "send") { this.mode = this.backMode ?? "files"; cx.notify(); cx.stop_propagation(); }
        else if (this.mode === "discussions" || this.mode === "walkthroughs") { this.mode = "files"; cx.notify(); cx.stop_propagation(); }
      })
      // One compact toolbar; comparison details live in tooltips, not a title row.
      .when(walking, el => el.child(this.walkthroughControls(compact, expansion, expandLabel)))
      .when(!walking, el => el.child(h_flex().id("review-controls").min_h(40).flex_none().px(compact ? 10 : 14).py(7).gap(compact ? 4 : 6).flex_wrap().items_center().border_b(1).border_color(t.border)
        .child(this.segments("scope", [["uncommitted", "Uncommitted"], ["history", "History"], ["pr", "Pull request"]], this.isHistory() ? "history" : this.source, (source, cx) => {
          if (source === "history") this.applyHistory(cx);
          else this.applySource(source, cx);
        }, { compact, disabled: this.outsideWorktree || this.saving || this.leaving || this.discarding, label: (_source, label) => `Compare ${label.toLowerCase()} changes`,
          tooltip: source => source === "history" ? "Choose a branch or commit · no checkout; manual refs are also available"
            : source === "pr" ? "Merge base → selected PR head · no working-tree changes"
            : "HEAD → working tree · staged, unstaged and untracked files" }))
        .child(div().flex_1())
        .child(this.button("refresh", "", cx => this.refresh(cx), { icon: ICON.refresh, tooltip: this.loading || this.pullRequests.loading ? "Refreshing…" : this.source === "pr" ? "Refresh the current branch’s PR and compare its latest head" : "Refresh", enabled: !this.loading && !this.pullRequests.loading && !this.history.loading && !this.saving && !this.discarding }))
        .child(this.button("toggle-discussions", !compact && openCount ? String(openCount) : "", cx => { this.mode = this.mode === "discussions" ? "files" : "discussions"; cx.notify(); },
          { icon: ICON.message, enabled: !this.outsideWorktree, selected: this.mode === "discussions", label: "Discussions", tooltip: this.mode === "discussions" ? "Back to changed files" : `${this.filter === "all" ? "All" : "Active"} discussions · ${openCount} open` }))
        .when(!this.outsideWorktree && (this.walkthroughs.length > 0 || this.mode === "walkthroughs"), el => el.child(this.button("toggle-walkthroughs", !compact && openWalkthroughs ? String(openWalkthroughs) : "", cx => { this.mode = this.mode === "walkthroughs" ? "files" : "walkthroughs"; cx.notify(); },
          { icon: ICON["book-open"], selected: this.mode === "walkthroughs", label: "Walkthroughs", tooltip: this.mode === "walkthroughs" ? "Back to changed files" : `Walkthroughs by agents · ${openWalkthroughs} open` })))
        .child(this.button("choose-checkout", "", cx => { this.editRoot = !this.editRoot; if (this.editRoot) this.rootInput.focus(); cx.notify(); }, { icon: ICON.folder, tooltip: `${this.on ? `${this.on}: ` : ""}${root || "No checkout"}${this.branch ? ` (${this.branch})` : ""} · Change folder`, selected: this.editRoot, enabled: !this.saving && !this.discarding, label: "Change folder" }))
        .when(!this.outsideWorktree && (this.mode === "send" || sendable(this.visibleThreads()).length > 0 || uncertainCount(this.threads) > 0), el => el.child(this.sendButton()))
        .when(Boolean(props()?.overlay), el => el.child(this.button("close-review", "", cx => this.withSavedDraft(cx, cx => closeOverlay(props().overlay)), { icon: ICON.x, tooltip: "Close Review · drafts are kept", enabled: !this.saving && !this.discarding })))
        .when(Boolean(expansion?.supported), el => el.child(this.button("expand-review", "", cx => this.toggleExpansion(cx), {
          icon: ICON[expansion.expanded ? "minimize-2" : "maximize-2"], tooltip: expandLabel, selected: expansion.expanded,
          enabled: !expansion.restoring && expansion.reason !== "at-max",
        })))))
      .when(!this.outsideWorktree && !walking && this.isHistory(), el => el.child(this.history.controls(this)))
      .when(!this.outsideWorktree && !walking && this.source === "pr" && Boolean(this.pullRequest), el => el.child(h_flex().id("pr-tabs").min_h(40).flex_none().px(compact ? 10 : 14).py(7).gap(compact ? 4 : 6).flex_wrap().items_center().border_b(1).border_color(t.border)
        .child(this.segments("pr-tab", [["description", "Description"], ["changes", "Changes"], ["comments", "Comments"]], this.mode === "files" ? this.prTab : "changes", (tab, cx) => this.setPRTab(tab, cx), {
          compact, disabled: this.saving || this.leaving || this.editing?.saving === true,
          label: (_tab, label) => `Show pull request ${label.toLowerCase()}`,
        }))
        .child(div().flex_1().min_w(0))
        .when(this.pullRequest.state === "MERGED" || this.pullRequest.state === "CLOSED", el => el.child(prStateBadge(this.pullRequest.state)))
        .child(this.button("pr-github", `#${this.pullRequest.number}`, cx => cx.open_url(this.pullRequest.url), { small: true, tooltip: `Open pull request #${this.pullRequest.number} on GitHub` }))
        .when(Boolean(this.error), el => el.child(this.button("pr-fetch-command", "Copy fetch command", cx => {
          const url = this.pullRequest.url.split("/pull/")[0];
          cx.write_to_clipboard(`git -C ${quote(this.folder)} fetch --no-tags -- ${quote(url)} ${quote(this.prBase)} ${quote(this.prHead)}`);
        }, { small: true, tooltip: "Copy a command to fetch the pinned PR commits on the checkout's machine. Codewalker does not run it." })))))
      .when(!this.outsideWorktree && !walking && this.source === "pr" && this.pullRequest?.headMoved === true, el => el.child(div().id("pr-head-moved").flex_none().px(compact ? 10 : 14).py(6).border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(`This branch changed after the pull request was ${this.pullRequest.state === "MERGED" ? "merged" : "closed"}. Changes shows the pull request, not the checkout.`)))
      // Folder entry: on request, or until a checkout loads.
      .when(!walking && (this.editRoot || this.outsideWorktree || !this.folder || (this.source !== "pr" && !this.root && !this.reading)), el => el.child(h_flex().flex_none().px(14).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).h(26).px(8).rounded(6).bg(t.background).border_1().border_color(t.input).cursor_text().on_mouse_down("left", stop)
          .child(Input.new(this.rootInput).h_full().text_size(12).text_color(t.foreground)))
        .when(this.editRoot && Boolean(this.root), el => el.child(this.button("cancel-root", "Cancel", cx => { this.editRoot = false; cx.notify(); }, { ghost: true })))
        .child(this.button("pin-root", "Open", cx => this.changeRoot(cx), { primary: true, enabled: !this.saving && Boolean(this.rootInput.value().trim()) }))))
      .when(Boolean(this.error), el => el.child(this.errorRow("review-error", this.error.summary ?? this.error, this.error.diagnostic).id("review-error").px(14).py(7).text_size(12).bg(tint(t.blocked, 0x1a)).border_b(1).border_color(t.border)
        .child(this.button("dismiss-error", "", cx => { this.clearError(); cx.notify(); }, { small: true, ghost: true, icon: ICON.x, tooltip: "Dismiss" }))))
      .when(Boolean(this.postNotice), el => el.child(this.errorRow("post-error", this.postNotice).px(14).py(7).text_size(11).border_b(1).border_color(t.border)))
      .when(!this.outsideWorktree && Boolean(this.note), el => el.child(div().flex_none().px(14).py(6).text_size(11).text_color(t.muted).border_b(1).border_color(t.border).child(this.note)))
      // Side by side: h_flex centers by default, so stretch both columns or their scroll regions
      // collapse. Stacked: a native divider resizes files and diff without remounting editors.
      .child(this.outsideWorktree ? this.emptyState("No Git worktree", walking ? "Go back to Review to choose a checkout." : "Open a folder in a Git checkout to review its changes.").flex_1()
        : walking ? (this.mode === "send" ? this.sendView() : walkthroughBody(this, { wide, compact }, cx))
        : this.source === "pr" && !this.pullRequest ? this.prEmptyView() : this.mode === "send" ? this.sendView() : this.mode === "discussions" ? this.discussionsView(cx) : this.mode === "walkthroughs" ? walkthroughList(this)
        : this.source === "pr" && this.prTab === "description" ? this.pullRequests.description(this, this.pullRequest)
        : this.source === "pr" && this.prTab === "comments" ? this.pullRequests.comments.view(this, this.pullRequests.client, this.pullRequest)
        : reviewBody)
      .child(h_flex().h(26).flex_none().px(14).gap(8).items_center().border_t(1).border_color(t.border).text_size(11)
        .child(div().size(6).flex_none().rounded_full().bg(this.error || !this.outsideWorktree && this.history.error && this.isHistory() ? t.blocked : this.reading || this.pullRequests.loading || this.history.loading ? t.working : t.idle))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(this.outsideWorktree ? "" : walking ? (!this.walkthrough ? (this.on ? `${this.on} · Walkthrough` : "Walkthrough")
            : [...(this.on ? [this.on] : []), `Step ${this.step + 1} of ${this.walkthrough.steps.length}`, `${openCount} open`, ...(awaiting ? [`${awaiting} awaiting reply`] : [])].join(" · "))
          : this.source === "pr" && !this.pullRequest ? "" : !this.reviewId ? (this.on ? `${this.on} · Not connected` : "Not connected")
          : [...(this.on ? [this.on] : []), `${this.files.length} ${this.files.length === 1 ? "file" : "files"}`, `${openCount} open`, ...(awaiting ? [`${awaiting} awaiting reply`] : []), ...(draftCount ? [`${draftCount} ${draftCount === 1 ? "draft" : "drafts"}`] : [])].join(" · "))));
  }
}
