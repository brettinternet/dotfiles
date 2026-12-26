import { View, div, svg } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import {
  checking,
  focused,
  layout,
  nextCommand,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  settings,
  spaces,
  theme,
  window,
} from "herdr";

const PREFIX_TIMEOUT_MS = 2500;
const MODIFIER_KEYS = new Set([
  "shift",
  "control",
  "alt",
  "platform",
  "meta",
  "command",
  "super",
  "fn",
  "function",
  "capslock",
]);
const UNSHIFT = {
  "!": "1",
  "@": "2",
  "#": "3",
  "$": "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  "<": ",",
  "?": "/",
  "{": "[",
  "}": "]",
  "~": "`",
};

const PREFIX_ACTIONS = {
  a: ["terminal.send_key", { keys: "ctrl-a" }],
  "-": ["pane.split", { direction: "down" }],
  s: ["pane.split", { direction: "down" }],
  v: ["pane.split", { direction: "right" }],
  "shift-s": ["pane-actions.split-before-down"],
  "shift-v": ["pane-actions.split-before-right"],
  ",": ["tab.rename"],
  ".": ["pane.rename"],
  "shift-,": ["space.rename"],
  c: ["tab.new"],
  m: ["pane-actions.move-pane-to-tab"],
  "shift-m": ["pane-actions.move-pane-to-space"],
  p: ["tab.prev"],
  n: ["tab.next"],
  "shift-x": ["pane-actions.close-pane"],
  "shift-d": ["tab.close", { confirmed: true }],
  "=": ["pane-actions.equalize-panes"],
  z: ["pane.zoom"],
  b: ["layout.toggle", { id: "sidebar" }],
  "shift-/": ["app.help"],
  1: ["tab.select", { index: 1 }],
  2: ["tab.select", { index: 2 }],
  3: ["tab.select", { index: 3 }],
  4: ["tab.select", { index: 4 }],
  5: ["tab.select", { index: 5 }],
  6: ["tab.select", { index: 6 }],
  7: ["tab.select", { index: 7 }],
  8: ["tab.select", { index: 8 }],
  9: ["tab.select", { index: 9 }],
  0: ["pane-actions.focus-last-tab"],
  "alt-p": ["agent.prev"],
  "alt-[": ["agent.prev"],
  "alt-n": ["agent.next"],
  "alt-]": ["agent.next"],
  "alt-1": ["agent.select", { index: 1 }],
  "alt-2": ["agent.select", { index: 2 }],
  "alt-3": ["agent.select", { index: 3 }],
  "alt-4": ["agent.select", { index: 4 }],
  "alt-5": ["agent.select", { index: 5 }],
  "alt-6": ["agent.select", { index: 6 }],
  "alt-7": ["agent.select", { index: 7 }],
  "alt-8": ["agent.select", { index: 8 }],
  "alt-9": ["agent.select", { index: 9 }],
  "shift-c": ["space.new"],
  "shift-p": ["space.prev"],
  "shift-[": ["space.prev"],
  "shift-n": ["space.next"],
  "shift-]": ["space.next"],
  "ctrl-p": ["pane-actions.prev-machine"],
  "ctrl-n": ["pane-actions.next-machine"],
  "ctrl-1": ["pane-actions.select-machine-1"],
  "ctrl-2": ["pane-actions.select-machine-2"],
  "ctrl-3": ["pane-actions.select-machine-3"],
  "ctrl-4": ["pane-actions.select-machine-4"],
  "ctrl-5": ["pane-actions.select-machine-5"],
  "ctrl-6": ["pane-actions.select-machine-6"],
  "ctrl-7": ["pane-actions.select-machine-7"],
  "ctrl-8": ["pane-actions.select-machine-8"],
  "ctrl-9": ["pane-actions.select-machine-9"],
  "ctrl-0": ["pane-actions.focus-last-machine"],
  "shift-1": ["space.select", { index: 1 }],
  "shift-2": ["space.select", { index: 2 }],
  "shift-3": ["space.select", { index: 3 }],
  "shift-4": ["space.select", { index: 4 }],
  "shift-5": ["space.select", { index: 5 }],
  "shift-6": ["space.select", { index: 6 }],
  "shift-7": ["space.select", { index: 7 }],
  "shift-8": ["space.select", { index: 8 }],
  "shift-9": ["space.select", { index: 9 }],
  "shift-0": ["pane-actions.focus-last-space"],
  "`": ["pane-actions.last-pane"],
  "ctrl-`": ["pane-actions.last-pane"],
  "shift-`": ["last-workspace.toggle"],
  "shift-left": ["pane.swap", { direction: "left" }],
  "shift-right": ["pane.swap", { direction: "right" }],
  "shift-up": ["pane.swap", { direction: "up" }],
  "shift-down": ["pane.swap", { direction: "down" }],
  "shift-h": ["pane.swap", { direction: "left" }],
  "shift-j": ["pane.swap", { direction: "down" }],
  "shift-k": ["pane.swap", { direction: "up" }],
  "shift-l": ["pane.swap", { direction: "right" }],
  h: ["pane.go", { direction: "left" }],
  j: ["pane.go", { direction: "down" }],
  k: ["pane.go", { direction: "up" }],
  l: ["pane.go", { direction: "right" }],
  "ctrl-h": ["seamless-navigation.navigate-left"],
  "ctrl-j": ["seamless-navigation.navigate-down"],
  "ctrl-k": ["seamless-navigation.navigate-up"],
  "ctrl-l": ["seamless-navigation.navigate-right"],
  space: ["app.palette"],
  o: ["mod.open", { name: "space-picker" }],
  "ctrl-o": ["mod.open", { name: "workspace-overview" }],
  "shift-o": ["mod.open", { name: "dev-dir-picker" }],
  f: ["mod.open", { name: "file-path-picker" }],
  w: ["mod.open", { name: "worktrunk" }],
  "shift-w": ["space.rename"],
  t: ["pane-actions.popup-shell"],
  g: ["pane-actions.popup-lazygit"],
  "shift-g": ["mod.open", { name: "changes" }],
  u: ["pane-actions.popup-gdu"],
};

function formatKeystroke(e) {
  const raw = (e.key ?? "").toLowerCase();
  if (!raw || MODIFIER_KEYS.has(raw)) return null;
  const normalized =
    raw === " "
      ? "space"
      : raw === "backquote" || raw === "grave"
        ? "`"
        : (UNSHIFT[raw] ?? raw);
  const parts = [];
  if (e.modifiers?.control) parts.push("ctrl");
  if (e.modifiers?.alt) parts.push("alt");
  if (e.modifiers?.shift || raw in UNSHIFT) parts.push("shift");
  if (e.modifiers?.platform) parts.push("cmd");
  parts.push(normalized);
  return parts.join("-");
}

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
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    this.pressed = null;
    this.over = null;
    this.handle = cx.focus_handle();
    this.prefixActive = false;
    this.prefixToken = 0;
    this.returnPane = null;
    this.returnTerminal = null;
    if (!checking()) {
      setShared("prefix.active", false);
      setShared("prefix.pane", null);
      cx.spawn(async (cx) => {
        for (;;) {
          const command = await nextCommand();
          if (command === "prefix") {
            if (this.prefixActive) {
              const target = this.returnTerminal;
              this.exitPrefix(cx, true);
              run("terminal.send_key", {
                keys: "ctrl-a",
                ...(target ? { terminal: target } : {}),
              });
            } else {
              this.enterPrefix(cx);
            }
          } else if (this.prefixActive && command in PREFIX_ACTIONS) {
            this.runPrefixAction(command, cx);
          } else if (/^ctrl-[1-9]$/.test(command)) {
            run("space.select", { index: Number(command.slice(5)) });
          }
        }
      });
    }
  }

  enterPrefix(cx) {
    const f = focused();
    this.returnPane = f?.pane ?? null;
    this.returnTerminal = f?.terminal ?? null;
    this.prefixActive = true;
    const token = ++this.prefixToken;
    setShared("prefix.active", true);
    setShared("prefix.pane", this.returnPane);
    this.handle.focus();
    cx.notify();
    cx.timer.after(PREFIX_TIMEOUT_MS, (cx) => {
      if (this.prefixActive && this.prefixToken === token) {
        this.exitPrefix(cx, this.handle.is_focused());
      }
    });
  }

  exitPrefix(cx, restoreFocus = true) {
    if (!this.prefixActive) return;
    this.prefixActive = false;
    setShared("prefix.active", false);
    setShared("prefix.pane", null);
    if (restoreFocus) {
      if (this.returnPane) run("pane.focus", { pane: this.returnPane });
      else if (this.returnTerminal)
        run("pane.focus", { terminal: this.returnTerminal });
    }
    cx.notify();
  }

  runPrefixAction(stroke, cx) {
    const action = PREFIX_ACTIONS[stroke];
    const target = this.returnTerminal;
    const restoreFocus = !action || action[0] !== "pane-actions.last-pane";
    this.exitPrefix(cx, restoreFocus);
    if (action) {
      const [cmd, args] = action;
      const merged =
        cmd === "terminal.send_key" && target
          ? { ...(args ?? {}), terminal: target }
          : (args ?? {});
      run(cmd, merged);
    }
  }

  handlePrefixKey(e, cx) {
    if (!this.prefixActive) return;
    const stroke = formatKeystroke(e);
    if (!stroke) return;
    cx.stop_propagation();
    if (stroke === "escape") {
      this.exitPrefix(cx, true);
      return;
    }
    if (stroke === "ctrl-a") {
      const target = this.returnTerminal;
      this.exitPrefix(cx, true);
      run("terminal.send_key", {
        keys: "ctrl-a",
        ...(target ? { terminal: target } : {}),
      });
      return;
    }
    this.runPrefixAction(stroke, cx);
  }

  cancelDrag(cx) {
    if (this.pressed === null && this.over === null) return;
    this.pressed = null;
    this.over = null;
    cx.notify();
  }

  finishDrag(cx) {
    const from = this.pressed;
    const over = this.over;
    if (from === null) return;
    this.pressed = null;
    this.over = null;
    const space = spaces().find((s) => s.active);
    const tabs = (space?.tabs ?? []).filter((tab) => !tab.settled);
    if (over && over !== from && tabs.some((item) => item.id === from)) {
      const targetIdx = tabs.findIndex((item) => item.id === over);
      if (targetIdx !== -1) {
        run("tab.move", { id: from, index: targetIdx + 1 });
      }
    } else if (over === from && tabs.some((item) => item.id === from)) {
      run("tab.select", { id: from });
    }
    cx.notify();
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
    const fromIndex =
      this.pressed === null
        ? -1
        : tabs.findIndex((item) => item.id === this.pressed);
    const dragging =
      this.pressed !== null && this.over !== null && this.over !== this.pressed;

    return h_flex()
      .id("minimal-tabs")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handlePrefixKey(e, cx))
      .size_full()
      .min_w(0)
      .pl(Math.max(8, lightsPadding))
      .pr(8)
      .items_center()
      .bg(hasMultipleTabs ? t.chrome : t.background)
      .when(hasMultipleTabs, (el) => el.border_b_1().border_color(t.border))
      .when(dragging, (el) => el.cursor_grabbing())
      .on_window_mouse_move((e, cx) => {
        if (this.pressed === null) return;
        if (e.pressed_button !== "left") {
          this.cancelDrag(cx);
          return;
        }
        const y = e.local_position?.y;
        const height = e.bounds?.height ?? 32;
        if (typeof y === "number" && (y < -24 || y > height + 24)) {
          if (this.over !== null) {
            this.over = null;
            cx.notify();
          }
        }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        this.finishDrag(cx);
      })
      .on_scroll_wheel((e) => {
        if (e.delta_lines?.y) {
          run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
        }
      })
      .when(!hasMultipleTabs, (bar) => bar.child(div().flex_1()))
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
                  .when(dragging, (el) => el.cursor_grabbing())
                  .when(!dragging, (el) => el.cursor_pointer())
                  .text_size(12)
                  .bg(tab.active ? t.selected : "#00000000")
                  .text_color(tab.active ? t.accent : t.dim)
                  .when(this.pressed === tab.id && this.over !== tab.id, (el) =>
                    el.opacity(0.5),
                  )
                  .when(
                    this.pressed !== null &&
                      this.over === tab.id &&
                      this.pressed !== tab.id &&
                      fromIndex >= 0,
                    (el) =>
                      el.child(
                        div()
                          .absolute()
                          .top(3)
                          .bottom(3)
                          .w(2)
                          .rounded(1)
                          .bg(t.accent)
                          .when(fromIndex < idx, (line) => line.right(0))
                          .when(fromIndex > idx, (line) => line.left(0)),
                      ),
                  )
                  .hover((s) =>
                    s
                      .bg(tab.active ? t.selected : t.hover)
                      .text_color(tab.active ? t.accent : t.foreground),
                  )
                  .on_mouse_down("left", (e, cx) => {
                    cx.stop_propagation();
                    if (e.click_count === 2) {
                      this.cancelDrag(cx);
                      run("tab.rename", { id: tab.id });
                      return;
                    }
                    this.pressed = tab.id;
                    this.over = tab.id;
                  })
                  .on_mouse_move((_e, cx) => {
                    if (this.pressed === null) return;
                    if (this.over !== tab.id) {
                      this.over = tab.id;
                      cx.notify();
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
      )
      .when(this.prefixActive, (bar) =>
        bar.child(
          h_flex()
            .flex_none()
            .px(6)
            .h(18)
            .rounded(4)
            .items_center()
            .gap(4)
            .bg(t.selected)
            .border_1()
            .border_color(t.accent)
            .text_size(10.5)
            .font_medium()
            .text_color(t.accent)
            .child(div().size(5).rounded_full().bg(t.accent))
            .child("^A"),
        ),
      );
  }
}
