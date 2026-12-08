import { div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { theme, settings } from "herdr";
import { tokenize } from "./highlight.js";
import { syntaxColors } from "./model.js";
import { bodySegments } from "./pr-model.js";

// A long fence shows its first lines colored; Copy still copies all of it.
const MAX_LINES = 300;
const https = url => /^https:\/\//i.test(url || "");

// A PR description or GitHub comment: Markdown, with the code fences the diff
// tokenizer knows drawn in the diff's colors. Colored rows are not selectable,
// so each such fence has a Copy button.
export function prBody(host, id, markdown, size = 12) {
  const segments = bodySegments(markdown);
  const text = (segment, i) => TextView.markdown(`${id}-${i}`, segment.text).selectable(true).w_full().text_size(size).text_color(theme().foreground)
    .on_link_click((url, cx) => { if (https(url)) cx.open_url(url); });
  if (segments.length <= 1 && !segments[0]?.code) return text(segments[0] ?? { text: markdown }, 0);
  return v_flex().id(id).w_full().min_w(0).gap(8)
    .children(segments.map((segment, i) => segment.code === undefined ? text(segment, i) : codeBlock(host, `${id}-${i}`, segment, size)));
}

function codeBlock(host, id, segment, size) {
  const t = theme(), colors = syntaxColors(t), lines = segment.code.split("\n");
  let state = null;
  const rows = lines.slice(0, MAX_LINES).map(line => { const result = tokenize(line, segment.lang, state); state = result.state; return result.spans; });
  return v_flex().id(id).w_full().min_w(0).rounded(6).bg(t.surface).border_1().border_color(t.border)
    .child(h_flex().pl(10).pr(4).pt(4).gap(6).items_center()
      .child(div().flex_1().min_w(0).text_size(11).text_color(t.muted).child(segment.label))
      .child(host.button(`${id}-copy`, "Copy", cx => cx.write_to_clipboard(segment.code), { small: true, ghost: true, tooltip: "Copy this code" })))
    .child(v_flex().px(10).pb(8).min_w(0).font_family(settings().font_family).text_size(size - 1).text_color(t.foreground)
      .children(rows.map(spans => spans.length > 1 || spans[0]?.cls
        // Colored pieces wrap between pieces, like diff rows.
        ? h_flex().min_w(0).flex_wrap().children(spans.map(span => span.cls ? div().text_color(colors[span.cls] ?? t.foreground).child(span.text) : div().child(span.text)))
        : div().min_w(0).child(spans[0]?.text || " "))))
    .when(lines.length > MAX_LINES, el => el.child(div().px(10).pb(8).text_size(11).text_color(t.muted)
      .child(`First ${MAX_LINES} of ${lines.length} lines shown. Copy copies all of them.`)));
}
