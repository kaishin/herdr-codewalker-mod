import { div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { theme } from "herdr";
import { PullRequestClient } from "./pr-client.js";
import { PullRequestComments } from "./pr-comments.js";
import { reviewLabel } from "./pr-model.js";

const LOOKUP_TIMEOUT_MS = 30_000;
const http = url => /^https:\/\//i.test(url || "");
const secondary = text => div().text_size(12).text_color(theme().muted).child(text);
const tone = kind => kind === "failed" ? theme().ansi1 : kind === "passed" ? theme().ansi2 : theme().muted;

export class PullRequests {
  constructor(execute, where) {
    this.execute = execute;
    this.comments = new PullRequestComments();
    this.reset(where);
  }

  reset(where) {
    this.cancel();
    this.client = new PullRequestClient(this.execute, where);
    this.previous = null;
  }

  cancel() {
    this.cancelLookup();
    this.comments.select(null);
  }

  cancelLookup() {
    this.token?.deadline?.cancel();
    this.token = null;
    this.loading = false;
  }

  refresh(host, cx, quiet = false) {
    if (quiet && this.loading) return;
    this.cancelLookup();
    const token = this.token = { stage: "Starting the lookup" }, client = this.client;
    this.loading = true;
    // Bound the entire lookup, even if a command on the checkout's machine does not settle.
    token.deadline = cx.timer.after(LOOKUP_TIMEOUT_MS, cx => {
      if (this.token !== token) return;
      this.token = null;
      this.loading = false;
      host.error = { summary: `Pull request lookup timed out. ${token.stage}. Use Refresh to try again.`,
        diagnostic: client.where.on ? `Checkout machine: ${client.where.on}` : "Checkout machine: this computer" };
      cx.notify();
    });
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await client.current(this.previous, !quiet, stage => { token.stage = stage; });
        if (this.token !== token || host.source !== "pr") return;
        host.applyCurrentPullRequest(result, cx, () => this.token === token, !quiet);
      } catch (error) {
        if (this.token === token) {
          if (host.classifyReadFailure(error)) { this.previous = null; return; }
          const p = error.problem;
          const summary = p ? [p.title, p.detail, p.command, p.raw].filter(Boolean).join(" · ") : error.message;
          host.error = p?.kind && !p.raw ? { summary, diagnostic: error.message } : summary;
        }
      } finally {
        if (this.token === token) {
          token.deadline.cancel();
          token.deadline = null;
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  description(host, pr) {
    const t = theme();
    return v_flex().id(`pr-description-${pr.url}`).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(14).py(12).gap(14)
      .child(div().text_size(13).font_semibold().child(pr.title))
      .child(secondary(`${pr.author?.login || "ghost"} · ${pr.headRefName} → ${pr.baseRefName} · ${pr.state?.toLowerCase() || "open"}`))
      .child(div().text_size(12).text_color(tone(pr.checks?.kind)).child(`${reviewLabel(pr)} · ${pr.checks?.label || "No checks"}`))
      .when(pr.state === "OPEN" && pr.mergeable === "CONFLICTING", el => el.child(div().text_size(12).text_color(t.ansi1).child("This pull request has merge conflicts.")))
      .child(TextView.markdown(`pr-body-${pr.number}`, pr.body || "No description provided.").selectable(true).w_full().text_size(12).text_color(t.foreground)
        .on_link_click((url, cx) => { if (http(url)) cx.open_url(url); }))
      .when(pr.bodyTruncated, el => el.child(secondary("Description shortened. Open GitHub for the full text.")))
      .when(Boolean(pr.checksList?.length), el => el.child(v_flex().gap(6)
        .child(div().text_size(12).font_semibold().child("Checks"))
        .children(pr.checksList.slice(0, 80).map((check, i) => h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12).child(`${check.name} · ${check.state.toLowerCase()}`))
          .when(http(check.url), el => el.child(host.button(`pr-check-${i}`, "Open", cx => cx.open_url(check.url), { small: true })))))
        .when(pr.checksList.length > 80, el => el.child(secondary("First 80 checks shown. Open GitHub for all checks.")))));
  }

}
