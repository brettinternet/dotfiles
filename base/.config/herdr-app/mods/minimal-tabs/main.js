import { View, div, svg } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import {
  layout,
  openOverlay,
  panes,
  props,
  run,
  settings,
  spaces,
  theme,
  window,
} from "herdr";

function cleanTitle(raw) {
  return (raw ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function tabLabel(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? String(tab.index);
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test(
    (lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""),
  );
  const telling =
    live &&
    live !== lead.terminal &&
    live !== prog &&
    !path &&
    !live.includes("@") &&
    live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class MinimalTabs extends View {
  init() {
    this.scroll = ScrollHandle.new();
    this.pressed = null;
  }

  render() {
    const t = theme();
    if (props()?.spacer) {
      return div().size_full().bg(t.chrome);
    }
    const space = spaces().find((s) => s.active);
    const tabs = (space?.tabs ?? []).filter((tab) => !tab.settled);
    const allPanes = panes();
    const root = layout();
    const sidebar = findNode(root, "sidebar");
    const w = window();

    const lightsPadding =
      w?.platform === "macos" &&
      w.titlebar === "none" &&
      !w.fullscreen &&
      root?.traffic_lights
        ? Math.max(
            0,
            (root.traffic_lights[0] + 68) / (settings().zoom || 1) -
              (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0),
          )
        : 0;

    const hasMultipleTabs = tabs.length > 1;

    return h_flex()
      .id("minimal-tabs")
      .size_full()
      .min_w(0)
      .pl(Math.max(8, lightsPadding))
      .pr(8)
      .items_center()
      .bg(hasMultipleTabs ? t.chrome : t.background)
      .when(hasMultipleTabs, (el) => el.border_b_1().border_color(t.border))
      .on_mouse_up("left", () => {
        this.pressed = null;
      })
      .on_scroll_wheel((e) => {
        if (e.delta_lines?.y) {
          run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
        }
      })
      .when(tabs.length > 1, (bar) =>
        bar.child(
          h_flex()
            .id("minimal-tabs-scroll")
            .flex_1()
            .min_w(0)
            .h_full()
            .items_center()
            .gap(4)
            .overflow_x_scroll()
            .track_scroll(this.scroll)
            .children(
              tabs.map((tab, idx) => {
                const lead =
                  allPanes.find(
                    (p) => p.tab === tab.id && p.program?.agent,
                  ) ?? allPanes.find((p) => p.tab === tab.id);
                const name = tabLabel(tab, lead);

                return h_flex()
                  .id(`min-tab-${tab.id}`)
                  .h(24)
                  .px(8)
                  .gap(6)
                  .rounded(5)
                  .items_center()
                  .flex_none()
                  .cursor_pointer()
                  .text_size(12)
                  .bg(tab.active ? t.selected : "#00000000")
                  .text_color(tab.active ? t.accent : t.dim)
                  .hover((s) =>
                    s
                      .bg(tab.active ? t.selected : t.hover)
                      .text_color(tab.active ? t.accent : t.foreground),
                  )
                  .on_mouse_down("left", (e, cx) => {
                    cx.stop_propagation();
                    this.pressed = tab.id;
                    if (e.click_count === 2) {
                      run("tab.rename", { id: tab.id });
                    }
                  })
                  .on_mouse_up("left", () => {
                    const from = this.pressed;
                    this.pressed = null;
                    if (
                      from &&
                      from !== tab.id &&
                      tabs.some((item) => item.id === from)
                    ) {
                      run("tab.move", { id: from, index: idx + 1 });
                    } else {
                      run("tab.select", { id: tab.id });
                    }
                  })
                  .on_mouse_down("right", (_e, cx) => {
                    cx.stop_propagation();
                    openOverlay({
                      mod: "menu",
                      kind: "popup",
                      width: 200,
                      props: {
                        tab: "tab",
                        target: { id: tab.id, space: space.id },
                      },
                    });
                  })
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .child(`${idx + 1}`),
                  )
                  .child(
                    div()
                      .max_w(160)
                      .truncate()
                      .child(name),
                  )
                  .when(tab.status === "working", (el) =>
                    el.child(
                      svg("mods/workspace-chrome/spinner.svg")
                        .size(11)
                        .flex_none()
                        .text_color(t.working)
                        .spin(900),
                    ),
                  )
                  .when(
                    tab.status === "blocked" || tab.status === "done",
                    (el) =>
                      el.child(
                        div()
                          .size(6)
                          .rounded_full()
                          .flex_none()
                          .bg(t[tab.status]),
                      ),
                  );
              }),
            ),
        ),
      );
  }
}
