import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import {
  agents,
  openOverlay,
  run,
  setAgentOrder,
  spaces,
  theme,
} from "herdr";

const URGENCY = { blocked: 4, done: 3, working: 2, idle: 1 };

function cleanTitle(raw) {
  return (raw ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();
}

function statusMark(status, t) {
  if (status === "working") {
    return svg("mods/workspace-chrome/spinner.svg")
      .size(11)
      .flex_none()
      .text_color(t.working)
      .spin(900);
  }
  if (status === "blocked" || status === "done") {
    return div().size(6).rounded_full().flex_none().bg(t[status]);
  }
  if (status === "idle") {
    return div()
      .size(6)
      .rounded_full()
      .flex_none()
      .border_1()
      .border_color(t.dim);
  }
  return div().size(6).flex_none();
}

export default class MinimalSide extends View {
  init() {
    this.spacesScroll = ScrollHandle.new();
    this.agentsScroll = ScrollHandle.new();
  }

  renderSpaces(t) {
    const list = spaces();
    const groups = new Map();
    for (const s of list) {
      const key = s.machine ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    const multiMachine = groups.size > 1 || (groups.size === 1 && !groups.has(""));
    const rows = [];

    for (const [machine, groupSpaces] of groups.entries()) {
      if (multiMachine) {
        rows.push(
          div()
            .px(8)
            .pt(6)
            .pb(2)
            .text_size(10.5)
            .font_medium()
            .text_color(t.dim)
            .child(machine || "local"),
        );
      }

      for (const s of groupSpaces) {
        rows.push(
          h_flex()
            .id(`min-space-${s.id}`)
            .h(28)
            .px(8)
            .gap(7)
            .rounded(5)
            .items_center()
            .cursor_pointer()
            .bg(s.active ? t.selected : "#00000000")
            .hover((el) => el.bg(s.active ? t.selected : t.hover))
            .on_click(() => run("space.select", { id: s.id }))
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              openOverlay({
                mod: "menu",
                kind: "popup",
                width: 200,
                props: { tab: "space", target: { id: s.id } },
              });
            })
            .child(statusMark(s.status, t))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .text_color(s.active ? t.foreground : t.muted)
                .when(s.active, (el) => el.font_medium())
                .child(s.name),
            )
            .when(Boolean(s.branch), (el) =>
              el.child(
                div()
                  .flex_none()
                  .max_w(72)
                  .truncate()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(s.branch),
              ),
            ),
        );
      }
    }

    return v_flex()
      .id("min-spaces")
      .flex_1()
      .min_h(0)
      .px(6)
      .py(4)
      .gap(1)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.spacesScroll)
      .children(rows);
  }

  renderAgents(t) {
    const list = [...agents()].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const diff = (URGENCY[b.status] ?? 0) - (URGENCY[a.status] ?? 0);
      if (diff !== 0) return diff;
      return (b.seq ?? 0) - (a.seq ?? 0);
    });
    setAgentOrder(list.map((a) => a.address));
    if (list.length === 0) return null;

    return v_flex()
      .id("min-agents")
      .flex_none()
      .max_h(260)
      .border_t_1()
      .border_color(t.border)
      .px(6)
      .py(6)
      .gap(2)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.agentsScroll)
      .children(
        list.map((a) => {
          const title = cleanTitle(a.title);
          const subtitle =
            title && title !== a.program?.name
              ? `${a.program?.name ?? a.app ?? "agent"} · ${title}`
              : a.program?.name ?? a.app ?? "agent";

          return v_flex()
            .id(`min-agent-${a.address}`)
            .px(8)
            .py(5)
            .gap(2)
            .rounded(5)
            .cursor_pointer()
            .bg(a.focused ? t.selected : "#00000000")
            .hover((el) => el.bg(a.focused ? t.selected : t.hover))
            .on_click(() => run("agent.focus", { terminal: a.address }))
            .child(
              h_flex()
                .items_center()
                .gap(6)
                .child(statusMark(a.status, t))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12)
                    .text_color(a.focused ? t.foreground : t.muted)
                    .when(a.focused, (el) => el.font_medium())
                    .child(a.space_name),
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(a.tab_name),
                ),
            )
            .child(
              div()
                .pl(13)
                .truncate()
                .text_size(11)
                .text_color(t.dim)
                .child(subtitle),
            );
        }),
      );
  }

  render() {
    const t = theme();
    const agentSection = this.renderAgents(t);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .child(this.renderSpaces(t))
      .when(Boolean(agentSection), (el) => el.child(agentSection));
  }
}
