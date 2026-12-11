# Codewalker

Native code review for Herdr: uncommitted, branch, single-commit and current-PR diffs, old/new line discussions, and durable human–agent replies in one SQLite store on the checkout's machine. **Review** opens as a pane beside your agent, with a key or a CLI command, or in the side panel of a layout you own. No webview, external review TUI, file browser, staging or committing. Comments reach an agent only when you choose **Send**.

![Codewalker: native diff review with an inline human–agent discussion](preview.png)

> **No layout included.** This package provides the mod only. Configure your own Herdr layout to choose where it appears and how it opens ([example](#review-in-the-side-panel-your-own-layout)). The preview shows the mod, not a bundled layout.

## Requirements and boundaries

- Installed Herdr desktop with the native mod APIs; verified against `herdr-app 0.1.12` on macOS.
- Python 3.10+ standard library and Git. No npm runtime, database server, network service, API key, or downloaded helper.
- Checkouts on this computer and on other Herdr machines (`hc machine ls`). A remote checkout is read by a helper that is already installed on that machine; see [Review a checkout on another machine](#review-a-checkout-on-another-machine). Review never reads the same path on this computer instead, and never copies code to another machine.
- Pull request review uses the current branch’s GitHub PR: its open PR, else its latest merged or closed one, marked **Merged** or **Closed**. The Pull request tab shows **No pull request** when there is none; detached HEAD asks you to check out a branch. A checkout without a remote shows **No Git remote** without calling GitHub. GitHub lookups require `gh`, signed in on the checkout’s machine. There is no repository-wide PR list.
- Branch review compares the selected local base's **merge-base → working tree**, including committed and uncommitted changes. No automatic fetch.
- PR review compares **merge-base(PR base, PR head) → PR head**, from local Git objects. It excludes working-tree and staged edits. Refresh reads the latest PR metadata and pins its new endpoints. No automatic fetch or checkout; missing history shows an error and a **Copy fetch command** action. Run that command yourself on the checkout’s machine, then refresh.
- Commit review compares **first parent → selected commit**, or empty tree → root commit. Both sides come from Git objects; the index and working tree are excluded. Merge commits use their first parent, not a combined diff.
- Review shows the folder of the pane it opened beside (or `--repo`); never the space's display name. The folder button’s tooltip shows the resolved checkout and branch. Confirm that root before commenting.

## Install

Codewalker follows Herdr's folder-based mod format. **`mods/Codewalker/` is self-contained**: JavaScript, icons, and the Python helper are all included. No build, package manager, or custom installer is required.

1. Download or clone this repository. Read [RECIPE.md](RECIPE.md) and the [data/access notes](#data-and-access) before running trusted mod code.
2. Copy `mods/Codewalker/` to `${HERDR_APP_HOME:-~/.config/herdr-app}/mods/Codewalker/`. Keep `RECIPE.md` and `preview.png` outside the app home. Do not merge into an occupied folder or overwrite a shipped/local mod.
3. Check the installed mod:

   ```sh
   herdr-app check "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/Codewalker"
   ```

Herdr loads the files on save; no restart is needed. Installation adds no layouts, settings, keybindings, or agents. A custom `HERDR_APP_HOME` must be the home of the Herdr instance you intend to update.

### Optional checked installer

For collision detection and later updates, this repository also provides a helper. **This is a project convenience, not a Herdr package manager.**

```sh
python3 scripts/install.py                 # read-only plan
python3 scripts/install.py --apply --check # install/update only owned files
```

It accepts `--home /absolute/app-home` or `HERDR_APP_HOME`, defaults to `~/.config/herdr-app`, and records installed hashes in `codewalker-install.json`. It refuses unknown/local edits and symlinked destinations/ancestors. Settings, keys, other mods, layouts, layout state, and review data stay untouched. Replacement is atomic per file, not a multi-file transaction. Do not delete the receipt to bypass a collision.

A folder installed by copying has no receipt: the helper deliberately refuses to take it over. To update it manually, compare the new version with the installed folder, back up your copy, and replace it only after accounting for local changes. To remove Codewalker, remove its mod folder and any key/layout references you added; its review database is kept separately.

Earlier project installers also installed `mods/codewalker-tabs` and a `codewalker` layout. The helper removes those only when their owned hashes match; switch away from that legacy layout first.

### Prepare a separate package

```sh
python3 scripts/install.py --prepare integration --check
```

This writes a self-contained mod and an ownership receipt under `integration/`, without touching the live app. `--check` executes the mod in Herdr's hidden initial-render checker; it does not test paint, scrolling, focus, or interaction. Use canonical scratch paths on macOS, for example `/private/tmp/codewalker-check`, rather than symlinked `/tmp`.

### Open Review

Add a key to your `keys.json` yourself; the installer doesn't edit it:

```json
"cmd-r": "mod.open:Codewalker"
```

The key opens Review as a pane right of the focused pane, for that pane's folder. Press it again in the same tab to close it. In a terminal, `python3 ~/.config/herdr-app/mods/Codewalker/backend.py open` does the same for that terminal (`--repo` for another checkout). The command palette can't list mod commands, so it has no Review entry.

### Open a specific comparison from another mod

Use Herdr's `pane.split` with an explicit target pane and Codewalker's public props. This opens a new review; it does not toggle or replace an existing review or its draft.

```js
import { run } from "herdr";

run("pane.split", {
  direction: "right",
  pane: targetPaneId,
  mod: "Codewalker",
  props: {
    framed: true,
    folder: "/absolute/local/checkout",
    scope: "commit",
    commit: "abc1234", // full/short SHA, tag, or ref such as HEAD~1
  },
});
```

`scope` defaults to `"uncommitted"`. `"branch"` accepts `base`; `"commit"` requires `commit`. `"pr"` discovers only the checkout’s current-branch PR; do not pass base/commit props for it. These props also work in a layout block. Use an explicit `folder` to pin the checkout. A pinned folder is on this computer unless `on` names its machine (`on: "vps"`); the active space never decides. Bare `mod.open Codewalker` remains the existing key toggle and cannot take comparison arguments.

From a local Herdr terminal:

```sh
python3 ~/.config/herdr-app/mods/Codewalker/backend.py open \
  --repo /absolute/local/checkout --scope commit --commit HEAD~1
```

`open` validates and resolves the commit before opening a pane, passes its full SHA, and returns the **new** pane ID, folder, scope and `commitOid`. To get data without opening UI, use `review --scope commit --commit <ref> --json`. See [`okf/protocol.md`](okf/protocol.md).

### Review in the side panel (your own layout)

This example puts a **Review** button beside the tab bar and opens Codewalker in the right-hand panel. It uses the same toolbar-and-panel wiring as our own setup, but does not include a full layout.

Edit only a layout you own, under `${HERDR_APP_HOME:-$HOME/.config/herdr-app}/layouts/`. Never edit Herdr's shipped `main.json`. If you need a personal copy, the following command creates **and switches to** `my-layout`; choose an unused name:

```sh
herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
```

The snippets below are fragments to merge into that copy, not replacement layout files.

1. In `work.children`, replace the standalone `tabs` block with this `tab-bar` row. If you already have a tab-bar row, append only the `review-button` block to its `children`; keep your existing tabs and other buttons:

   ```json
   { "id": "tab-bar", "type": "row", "size": { "px": 42 }, "resizable": false, "children": [
     { "id": "tabs", "type": "block", "size": { "weight": 1 }, "window_drag": true, "content": { "mod": "tabs" } },
     { "id": "review-button", "type": "block", "size": { "px": 88 }, "window_drag": true, "content": { "mod": "Codewalker", "props": { "toolbar": true } } }
   ] }
   ```

2. In the existing `panel` column, append this child to the `panel-body` stack's `children`. Keep Files, Changes, Git, or any other existing children:

   ```json
   { "id": "review", "type": "block", "content": { "mod": "Codewalker" } }
   ```

Add `"props": { "bare": true }` to the Review block's `content` to let the layout draw the panel background and frame. Add `"bare": true` to the toolbar button's props to omit its bottom line.

Keep the IDs **`panel`**, **`panel-body`**, and **`review`** exactly as shown: Codewalker uses them to find, select, and show the panel. Each ID must occur only once. The `panel` column and `panel-body` stack already exist in a copy of `main`; these fragments alone do not create them in an unrelated layout.

Save your personal layout, then click **Review** to show or hide the panel. The button adds `"review"` to the shared `workspace.panels` list, so the shipped tabs mod remembers it per space. The `mod.open:Codewalker` key now toggles this panel instead of a pane. Review follows the focused terminal's checkout and machine. No pinned folder or personal path is needed.

### Expand and restore the panel

Use the expand icon in Review's top toolbar to give the docked panel more room. Use the restore icon to return to its previous width. The same review stays mounted, so the selected diff and drafts remain in place.

Expansion respects your layout's `max` width. With a cap, it widens the panel up to that cap; without one, it hides the panel's visible siblings and fills their row. To allow full workspace width, remove `max` from the `panel` node in **your own** layout. Codewalker never edits layout files to remove limits. The top tab bar and app sidebar remain available.

For a keyboard binding, use the `Codewalker.expand` action in your own `keys.json`; no binding is installed. `herdr-app do Codewalker.expand` invokes the same toggle on a visible docked Review. Pane and overlay copies ignore it.

Git and Codewalker share the expanded-panel state, so either can restore the same panel. Closing the panel restores the workspace. Expansion uses Herdr's saved layout clicks and shared state; no review data is moved or copied.

## Review flow

1. Open Review (see above). It shows the checkout of the pane it opened beside. Drag the pane edge to widen it: below 760 px the changed files sit above the diff, wider they sit side by side. In every stacked comparison (Uncommitted, History and PR Changes), drag the divider between the file list and diff up or down to adjust their heights. Native sizing survives refreshes and mode switches while the review stays open. To review another checkout, choose the folder button beside the scope controls, enter its absolute path and choose **Open**. The path is read on the machine in view (the focused terminal's, else the active space's); the folder button's tooltip and the footer name a remote machine. There is no folder/file browser.
2. Choose **Uncommitted**, **History**, or **Pull request** (the current branch only). History combines branch and single-commit review: choose a branch in the searchable selector, or a commit in the lane tree. **Edit base** opens a base-ref editor in branch review; **Go to commit** opens a commit-SHA-or-ref editor. Only one field is shown at a time. Nothing is checked out. PR mode uses the same changed files, Viewed marks, inline comments, drafts and Send flow. PR review opens on **Description**, a full-height scroll view with the PR text, review status and CI checks. The second tab, **Changes**, shows the normal file list and diff. **Comments** shows top-level GitHub conversation and review comments, plus inline threads with file and line labels where available, newest first; replies in a thread stay in order. In descriptions and comments, GitHub HTML links and `<details>` summaries render, images show as links, and code fences in a known language get syntax colors and a **Copy** button. Comments load on first open; use **Refresh** while on that tab to reload them. Switching tabs keeps the selected file, page and draft; a draft is saved before leaving Changes. The **#number** button opens the PR on GitHub in a browser. A merged or closed PR shows a **Merged** or **Closed** badge and stays reviewable; if the branch has commits after it, a note says that Changes shows the PR, not the checkout. A branch without a PR shows **No pull request**, with a reminder to refresh after opening one. Returning to a loaded mode shows its last diff immediately and refreshes in the background. Commit mode displays the resolved short SHA and stays pinned to it on refresh and mode switches. **Show** resolves the input again. Scope tooltips explain the comparisons.
3. Select a changed path. Hover a line and press its **+**, or press an **old or new line number**. Drag across line numbers to select a range on one side; a range stays inside the hunk where it started. Shift-click extends an open comment's range.
4. Write a multiline message and choose **Comment** / **Reply** (⌘/Ctrl+Enter). Choose **Edit** on your own message to change it in place (⌘/Ctrl+Enter saves, Esc cancels); it shows as edited and the store keeps the earlier text. **Delete** asks first; deleting your comment removes its whole thread, replies included, while deleting a reply removes only that reply. Check **Reply in thread** when the agent must answer in the thread and not only in its chat; the thread shows **Awaiting reply** until someone answers. Messages show Human/Agent attribution. Resolve/Reopen preserves all replies. Resolved discussions disappear from the active review; **Show history** or **Discussions → All** brings them back.
5. The 💬 button beside the scope controls (between Refresh and the folder button; the open count is in its tooltip and, when wide, its label) shows **Discussions**: threads grouped by file, their code, the first comment and replies indented below. **Active** (the default) shows unresolved discussions on changed files; **All** includes resolved and out-of-diff history; **Awaiting reply** filters active discussions. Changed anchors remain visible while their file is still in the diff. **Show in diff** opens the file and starts the diff at the thread's hunk with its card marked; **Reply** does that and opens a reply. Esc or the button returns to the files.
6. **Send n** (after the folder button, icon-only in narrow panels, when you have new comments) pastes your new comments into an agent: each visible open discussion (active by default, including history only after choosing All) (marked when its code changed since), with its code, messages and thread ID. When a discussion asks for a reply in its thread, the `backend.py skill` command that tells the agent how to reply there comes last. The picker lists only agents in the active space, on the checkout’s machine, whose working folder is the checkout root. The focused agent appears first. Codewalker selects a sole match; if several match, choose one. Add an optional note, then choose **Send**. Send is enabled only while the agent shows Ready (idle or done). It runs a plain `hc send`, never `--force`: when it types, herdr-core still refuses an agent that is blocked on a prompt or dialog, so a permission prompt is never answered for you. The Ready check happens when you click, not when hc types. If the agent starts working in between, it gets the text while it works; what it does with it then depends on the agent. While someone types in that terminal, hc holds the send (`draft_wait`, 60 s after their last key by default); the footer shows **Sending to … (address)** meanwhile, for up to 10 minutes. Each comment is sent once: it is recorded as unconfirmed before typing and as delivered after hc confirms. A refusal shows **Not sent** and nothing was typed. If hc does not confirm, Review shows **Delivery unconfirmed** with the address: the text may have arrived, so check that chat, then choose **It arrived** or **It is not there · Send again**. Review never sends again by itself. Focus moves to the agent after a delivery if Send is still open.
7. CLI/agent replies and code edits appear on their own: Review watches the checkout and the discussion store (15-second fallback), or choose Refresh. A remote checkout has no folder watch: Review rereads every 15 seconds, after its own writes, and when an agent on that machine starts or finishes a turn. Refresh does not replace editor text. Files no longer in the diff and resolved conversations are hidden by default, not deleted. **Show history** opens **All**, including **Discussions on unchanged files**; **Hide history** returns to the active review. Stale anchors keep their original context rather than silently moving. Open reply drafts and message edits remain visible even if their discussion becomes historical.

### History

History reuses the branch selector and commit tree from `herdr-git-mod`, with read-only comparison actions:

- The heading names the current branch **vs** its base. Click the base name to choose a local or remote branch and compare **merge-base(selected branch, HEAD) → working tree**, including uncommitted changes. Branches in other worktrees can also be compared; selecting one does not switch or create a branch.
- Commit review shows the selected SHA and one subtitle with its first parent and the exclusion of uncommitted changes. Choose a commit to compare **first parent → commit**, or empty tree → root commit. The selected SHA stays pinned on refresh. The tree shows local branches, remote refs and tags as last fetched; branch selection does not hide the other lanes.
- In commit review, **Branch vs origin/main** (using your default branch name) returns to the current branch against the locally recorded remote default. No network lookup or checkout is run. If that default is unavailable, an existing local `main` or `master` is offered as an explicit fallback; if neither exists, **Back to branch** opens the base editor instead of silently choosing HEAD.
- In branch review, **Edit base** opens one base-ref field with **Compare**; its branch icon opens the searchable branch list. **Go to commit** opens one commit field with **Show**, including refs such as `HEAD~1`. These are independent actions, never a two-field form. Opening or closing an editor does not change the comparison. **Compare** or **Show** applies it; failed draft saves keep the editor open. Escape or the close icon hides it without applying. Unsubmitted text does not replace the last comparison when you leave and return.
- Drag the divider below the tree to change its height. **Hide tree / Show tree** gives the review more space. In narrow panels, the file-list/diff divider remains independently resizable.
- The tree starts with 150 commits. **Load older commits** adds 150, up to 1,500; use manual input for older commits. Arrow keys move through the tree; Enter selects a branch from the picker. Editing a comment never navigates the tree.
- Returning to History restores its last branch or pinned commit. Drafts are saved before selection changes; a failed save keeps the current comparison. A history-read error leaves manual entry and the diff available. Every Git read runs on the checkout’s machine; no fetch or checkout is performed.

### Clear discussion history

In **Discussions → All**, choose **Clear history**, then **Delete discussions** to confirm. This removes all discussions for the current checkout and branch, across all comparison scopes, including agent-authored threads. It keeps drafts, viewed marks, other reviews, and mutation retry receipts. It is not secure erasure of database contents. Close the composer and finish editing first. A changed review needs fresh confirmation; an uncertain outcome offers **Retry clear**, which replays the original command without deleting newer discussions. A remote helper must advertise the `history-clear` capability; Review never updates that helper itself.

### Viewed files

Check **Viewed** in the diff header when you finish a file. The file list shows a checkmark and **n of m viewed**; **Hide viewed** filters those rows, and **Show all** brings them back. Hiding the current file keeps its diff and draft open. Opening a file never marks it automatically.

Marks survive restarts in the local SQLite store, separately for each checkout/branch, scope and base ref (or full commit SHA in Commit mode, or the pinned base/head pair in PR mode). They match that file's old/new content, paths, status and modes—not the whole review snapshot. Changes to that file make it unviewed again; unrelated commits, files and discussions do not. Returning to the exact marked version restores its mark. Files without reliable content fingerprints (such as oversized worktree files or symlinks) cannot be marked. This is a local checklist, not a GitHub viewed-state sync.

Drafts autosave after 300 ms and before navigation/posting. A save conflict keeps your text and shows an error; refresh and reconcile before retrying. Esc or the composer's close button removes the composer and keeps its saved text; **Discard** deletes the draft. Saved drafts can be restored from the navigator.

Posts use durable idempotency receipts. If a helper response is lost, **Retry saved post** replays the original command, not a new message. The exact envelope is saved with the draft before dispatch, so restoring after a mod/app restart can recover the same attempt. A known accepted post is not retried because draft cleanup failed; cleanup is reported separately. This is deduplicated local mutation, not a claim of exactly-once external delivery.

Long text diffs are paged at 240 rendered rows to keep actual inline editors/buttons within native event-lifetime rules. Binary, oversized and unsupported changes display metadata instead of fake line anchors. This first version is unified diff only; split view, syntax-highlight infrastructure, file editing and GitHub comment/review writes are out of scope. PR metadata is read-only; Codewalker comments stay local and are not posted to GitHub.

## Review a checkout on another machine

Review follows the focused terminal into a remote space (`hc machine ls`). Git, the helper and the review store all run **on that machine**, through Herdr's `exec(..., { on })`. Comments, drafts, viewed marks and send records for a remote checkout are in that machine's own store, where agents on that machine use them with the same CLI. Nothing for a remote checkout is read from or written to this computer, also when the same path exists here.

Requirements on the other machine: Python 3.10+ and Git on the PATH that Herdr uses there, and the helper file. Review looks for the helper in that user's home, in this order:

1. `~/.local/share/herdr-codewalker/backend.py`
2. `~/.config/herdr-app/mods/Codewalker/backend.py` (that machine's own Codewalker mod, if it is current)

**Review never copies or updates the helper itself.** Install or update it yourself, from this computer:

```sh
hc file write --on <machine> .local/share/herdr-codewalker/backend.py \
  < "${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/Codewalker/backend.py"
```

This writes one Python file on that machine; it is trusted code that runs there as your user each time Review reads that checkout. Remove the file to remove it. Review reads the result of `python3 <helper> hello --json` before use and needs `helperVersion` 2 or newer.

What Review shows when it cannot work, with no fallback to this computer:

| Situation | Message |
| --- | --- |
| No helper file on the machine | Not installed, with the install command above |
| Only a helper from another Codewalker version | Named with its path, with the same install command (the old file is left as it is) |
| The machine is not connected, or has no `python3` | Cannot run python3 on the machine |
| No Git, or Python older than 3.10 | Named as such |

Limits: no remote folder watch (see Review flow, step 7). `backend.py open` works only on the computer that runs the Herdr window; from another mod, use `pane.split` with `props.on`. A draft's saved post is retried only on the machine whose store holds it. Each helper call is one new process on the other machine; a slow or broken connection shows an error and keeps the last diff, drafts and unsent text.

## Agents use the same store and CLI

The [OKF knowledge bundle](okf/index.md) indexes project documentation, verification notes, and proposals.

See [`okf/agent-workflow.md`](okf/agent-workflow.md) for copyable agent commands and [`okf/protocol.md`](okf/protocol.md) for the exact JSON contract, optimistic revision checks, actor attribution, limits, and recovery rules. Native behavior and the pending manual checklist are in [`okf/ux.md`](okf/ux.md).

```sh
python3 /absolute/herdr-codewalker/mods/Codewalker/backend.py \
  --repo /absolute/checkout review --scope uncommitted --json

python3 /absolute/herdr-codewalker/mods/Codewalker/backend.py \
  --repo /absolute/checkout list --json
```

The installed copy exposes the identical CLI at `~/.config/herdr-app/mods/Codewalker/backend.py`. For a checkout on another machine, an agent there uses that machine's helper and store; **Send** gives it the correct path. Mutations require `reviewId`, `expectedRevision`, a stable `commandId`, and actor metadata. Agents must call this API rather than edit SQLite or scrape a terminal. No agent is launched or authorized by the mod, and it contacts one only when you choose **Send**.

## Data and access

The helper reads Git metadata and bounded changed-file content on the checkout's machine. It writes only review/draft state on that same machine; source and index remain read-only. On macOS the default store is `~/Library/Application Support/herdr-codewalker/reviews.sqlite3`; other platforms use user-data paths documented in the protocol. Snippets and messages are not encrypted or synchronized. Back up the database using normal SQLite-safe procedures.

Herdr mods are trusted code with the user's process permissions. This package runs `python3` and Git on this computer and, for a remote checkout, on that checkout's machine through herdr-core's existing connection (`exec` with `on`); PR mode also runs `gh pr view` for metadata and read-only `gh api` requests for comments through your existing GitHub CLI session on that machine. The mod opens no connection of its own, does not call a model, and does not update itself or copy code to other machines. **Send** pastes text into the agent terminal you choose, through `hc send` (never `--force`).

## Verification

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
node --experimental-vm-modules --test tests/*.mjs
python3 scripts/check-ui.py  # synthetic populated inline/retained/composer states
python3 scripts/install.py --prepare integration --check
```

The UI tests exercise async draft/navigation/post state, and remote routing with a simulated process bridge (per-machine helper discovery, no local fallback, same-path isolation); independent acceptance tests exercise actual CLI/SQLite/Git and lost-response/restart deduplication. Native initial/eager render checks pass for the review mod. Do not treat a hidden `check` as visual or interaction verification.

## Distribution assets

[RECIPE.md](RECIPE.md) describes the shipped behavior and rebuild requirements. [Preview documentation](okf/preview.md) records the synthetic native screenshot, composition, and reproduction commands. The preview uses demo data, not a private checkout or agent transcript.

Publication requires a public GitHub repository containing this package and the `herdr-mod` topic. Herdr's guide says eligible packages appear in the [community gallery](https://herdr.dev/mods/) within the hour; indexing is not guaranteed. Verify the live catalog after publication.

## License

Codewalker is [MIT licensed](LICENSE), copyright © 2026 Reda Lemeden. The self-contained mod folder includes a copy of the license.

Third-party assets retain their own terms: [Lucide/Feather icons](mods/Codewalker/icons/LICENSE) use ISC/MIT; the [syntax tokenizer](mods/Codewalker/highlight.js) from herdr-reviewer and the [History lane layout](mods/Codewalker/lanes.js) use MIT ([LICENSE-reviewer](mods/Codewalker/LICENSE-reviewer), [LICENSE-lanes](mods/Codewalker/LICENSE-lanes)); the Inter font used only for preview artwork uses [SIL OFL 1.1](okf/preview-assets/INTER-LICENSE.txt).
