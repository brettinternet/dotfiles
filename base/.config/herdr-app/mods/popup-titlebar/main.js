import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, props, run, theme } from "herdr";

export default class PopupTitlebar extends View {
  render() {
    const t = theme();
    const p = props() ?? {};
    const title = p.title ?? "Popup";
    const terminal = p.terminal ?? null;
    const overlay = p.overlay;

    return h_flex()
      .size_full()
      .px(12)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .child(
        div()
          .text_size(12)
          .font_semibold()
          .text_color(t.foreground)
          .truncate()
          .child(title),
      )
      .child(
        div()
          .id("popup-close")
          .px(6)
          .py(2)
          .rounded(4)
          .text_size(11)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => {
            if (terminal) run("terminal.kill", { terminal });
            if (overlay) closeOverlay(overlay);
          })
          .child("Close"),
      );
  }
}
