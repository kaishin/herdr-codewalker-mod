import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";
import { timestamp } from "./model.js";
import { prBody } from "./pr-body.js";
import { prCommentTimeline } from "./pr-model.js";

const PAGE = 30;
const LOAD_TIMEOUT_MS = 30_000;
const https = url => /^https:\/\//i.test(url || "");
const secondary = text => div().text_size(11).text_color(theme().muted).child(text);

export class PullRequestComments {
  select(url) {
    if (this.url === url) return;
    this.request?.deadline.cancel();
    this.request = this.data = this.error = null;
    this.url = url;
    this.limit = PAGE;
  }

  load(client, pr, cx, refresh = false) {
    if (!pr?.url) return;
    this.select(pr.url);
    if (this.request || (!refresh && (this.data || this.error))) return;
    this.error = null;
    const request = this.request = {};
    request.deadline = cx.timer.after(LOAD_TIMEOUT_MS, cx => {
      if (this.request !== request) return;
      this.request = null;
      this.error = "GitHub did not finish loading the comments in time.";
      cx.notify();
    });
    cx.notify();
    cx.spawn(async cx => {
      try {
        const data = await client.comments(pr.url);
        if (this.request === request) this.data = data;
      } catch (error) {
        if (this.request === request) this.error = error.message || String(error);
      } finally {
        if (this.request === request) {
          this.request = null;
          request.deadline.cancel();
          cx.notify();
        }
      }
    });
  }

  message(host, message) {
    return v_flex().id(`pr-comment-${message.id}`).min_w(0).gap(5).py(7)
      .child(h_flex().min_w(0).items_center().flex_wrap().gap(6)
        .child(div().min_w(0).text_size(12).font_semibold().child(message.author))
        .when(Boolean(message.review), el => el.child(secondary(message.review)))
        .when(Boolean(message.createdAt), el => el.child(secondary(timestamp(message.createdAt))))
        .child(div().flex_1())
        .when(https(message.url), el => el.child(host.button(`pr-comment-link-${message.id}`, "GitHub", cx => cx.open_url(message.url),
          { small: true, tooltip: `Open ${message.author}’s comment on GitHub` }))))
      .child(prBody(host, `pr-comment-body-${message.id}`, message.body))
      .when(message.shortened, el => el.child(secondary("Open GitHub to read the full comment.")));
  }

  view(host, client, pr) {
    const t = theme(), data = this.data;
    const root = v_flex().id(`pr-comments-${pr.url}`).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(14).py(12).gap(16);
    if (this.error) root.child(v_flex().gap(5)
      .child(host.errorRow("pr-comments-error", "Could not load GitHub comments.", this.error).text_size(12))
      .child(h_flex().gap(8).child(host.button("retry-pr-comments", "Retry", cx => this.load(client, pr, cx, true), { small: true }))
        .when(Boolean(data), el => el.child(secondary("Showing the last loaded comments.")))));
    if (this.request || !data && !this.error) root.child(secondary(data ? "Refreshing GitHub comments…" : "Loading GitHub comments…"));
    if (!data) return root;
    const items = prCommentTimeline(data);
    if (!items.length) return root.child(div().text_size(13).font_semibold().child("No GitHub comments"));
    const total = items.reduce((count, entry) => count + (entry.kind === "inline" ? entry.thread.messages.length : 1), 0);
    const list = v_flex().gap(4).min_w(0)
      .child(h_flex().gap(6).items_center().child(div().text_size(13).font_semibold().child("Comments")).child(secondary(String(total))));
    let remaining = this.limit, hidden = 0;
    for (const entry of items) {
      if (entry.kind === "comment") {
        if (remaining > 0) {
          remaining--;
          list.child(this.message(host, entry.message).border_t(1).border_color(t.border));
        } else hidden++;
        continue;
      }
      const thread = entry.thread, messages = thread.messages.slice(0, remaining);
      remaining -= messages.length;
      hidden += thread.messages.length - messages.length;
      if (!messages.length) continue;
      const lines = thread.line ? `:${thread.start && thread.start !== thread.line ? `${thread.start}–` : ""}${thread.line}` : "";
      list.child(v_flex().id(`pr-inline-${thread.id}`).min_w(0).gap(3).border_t(1).border_color(t.border).pt(7)
        .child(h_flex().min_w(0).flex_wrap().gap(6).items_center()
          .child(div().min_w(0).text_size(11).font_semibold().child(`${thread.path}${lines}`))
          .when(Boolean(thread.note), el => el.child(secondary(thread.note))))
        .children(messages.map((message, index) => this.message(host, message).when(index > 0, el => el.pl(12)))));
    }
    if (hidden) list.child(h_flex().pt(4).child(host.button("more-pr-comments", `Show ${Math.min(PAGE, hidden)} more`, cx => {
      this.limit += PAGE;
      cx.notify();
    }, { small: true, tooltip: "Show more comments" })));
    return root.child(list);
  }
}
