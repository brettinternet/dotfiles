import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme } from "herdr";

function cleanTitle(raw) {
  return (raw ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();
}

export default class MinimalPane extends View {
  render() {
    const paneId = props()?.pane;
    const all = panes();
    const p = all.find((item) => item.pane === paneId);
    if (!p) return div();

    const t = theme();
    const rawTitle =
      p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title)
        ? cleanTitle(p.title)
        : "";
    const label =
      p.name ||
      rawTitle ||
      p.program?.name ||
      "terminal";
    const status = p.status;

    return h_flex()
      .id(`min-pane-${paneId}`)
      .size_full()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.background)
      .border_b_1()
      .border_color(t.border)
      .text_size(11.5)
      .on_click(() => run("pane.focus", { pane: paneId }))
      .when(status === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(11)
            .flex_none()
            .text_color(t.working)
            .spin(900),
        ),
      )
      .when(status === "blocked" || status === "done", (el) =>
        el.child(
          div()
            .size(6)
            .rounded_full()
            .flex_none()
            .bg(t[status]),
        ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_color(p.focused ? t.foreground : t.dim)
          .child(label),
      )
      .when(Boolean(p.branch), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(t.dim)
            .child(p.branch),
        ),
      )
      .when(Boolean(p.zoomed), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(t.raised)
            .text_size(10.5)
            .text_color(t.accent)
            .child("zoom"),
        ),
      );
  }
}
