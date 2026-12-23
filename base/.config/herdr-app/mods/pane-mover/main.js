import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  checking,
  closeOverlay,
  focused,
  hc,
  home,
  notify,
  panes,
  props,
  run,
  setShared,
  settings,
  shared,
  spaces,
  theme,
} from "herdr";

const MARK = {
  ansi6: "#22a99a",
  ansi3: "#e3814f",
  ansi4: "#5b8def",
  ansi5: "#8b7cf6",
  ansi2: "#3fae6a",
  ansi1: "#d9649a",
};

const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];

const EMOJI =
  /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u{200D}])/u;

function spaceColor(t, s) {
  if (s.name === "~") return t.dim;
  const saved = shared("space.colors") ?? {};
  const c = saved[s.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : MARK[c] ?? t[c];
}

function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

function cleanTitle(raw) {
  return (raw ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();
}

function shortenPath(path, homeDir) {
  if (!path) return "";
  if (homeDir && path === homeDir) return "~";
  if (homeDir && path.startsWith(homeDir + "/")) {
    return "~/" + path.slice(homeDir.length + 1);
  }
  return path;
}

function localId(id, machine) {
  if (!id || !machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function tabLabel(tab, tabPanes) {
  const lead =
    tabPanes.find((p) => p.focused) ??
    tabPanes.find((p) => p.program?.agent) ??
    tabPanes[0];
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? String(tab.index);
  if (!lead) return base;
  const live = cleanTitle(lead.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(
    (lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""),
  );
  const telling =
    live &&
    live !== lead.terminal &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== (lead.program?.key ?? "").toLowerCase();
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

function uniquePrograms(tabPanes) {
  const seen = new Set();
  const out = [];
  for (const p of tabPanes) {
    const name = p.program?.name ?? p.mod;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function newSpaceId() {
  return `sp${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
}

export default class PaneMover extends View {
  init(initialProps, cx) {
    const req = shared("pane-mover.request");
    if (req && !checking()) setShared("pane-mover.request", null);
    const p = { ...(initialProps ?? props() ?? {}), ...(req ?? {}) };
    this.mode = p.mode === "space" ? "space" : "tab";
    this.source = this.resolveSource(p);
    this.filter = "";
    this.at = 0;
    this.scroll = 0;
    this.moving = false;
    this.listHeight = 320;
    this.handle = cx.focus_handle();
    this.input = InputState.new({
      placeholder:
        this.mode === "space" ? "Move pane to space…" : "Move pane to tab…",
    });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value().trim();
      this.at = 0;
      this.scroll = 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const list = this.rows();
      const target = list[this.at];
      if (target) this.select(target, cx);
    });
    this.input.focus();
    if (!checking()) {
      cx.timer.after(150, () => this.input.focus());
    }
  }

  resolveSource(p) {
    if (p.terminal && p.spaceId && p.tabId) {
      return {
        terminal: p.terminal,
        pane: p.pane ?? null,
        spaceId: p.spaceId,
        tabId: p.tabId,
        machine: p.machine ?? null,
      };
    }
    const f = focused();
    const allPanes = panes();
    const activeSpace = spaces().find((s) => s.active);
    const activeTab = activeSpace?.tabs.find((t) => t.active);
    const pane =
      (f?.pane ? allPanes.find((x) => x.pane === f.pane) : null) ??
      allPanes.find((x) => x.focused) ??
      (activeTab ? allPanes.find((x) => x.tab === activeTab.id) : null);
    const space =
      spaces().find((s) => s.tabs.some((t) => t.id === pane?.tab)) ??
      activeSpace;
    return {
      terminal: pane?.terminal ?? f?.terminal ?? null,
      pane: pane?.pane ?? f?.pane ?? null,
      spaceId: space?.id ?? null,
      tabId: pane?.tab ?? activeTab?.id ?? null,
      machine: space?.machine ?? null,
    };
  }

  close() {
    this.input?.release();
  }

  dismiss(restoreFocus = false) {
    closeOverlay(props().overlay);
    if (restoreFocus && this.source?.pane) {
      run("pane.focus", { pane: this.source.pane });
    }
  }

  rows() {
    const f = this.filter.toLowerCase();
    const tokens = f ? f.split(/\s+/).filter(Boolean) : [];
    const matches = (hay) =>
      !tokens.length || tokens.every((tok) => hay.toLowerCase().includes(tok));
    const allPanes = panes();
    const homeDir = home();
    const src = this.source;

    if (this.mode === "tab") {
      const space = spaces().find((s) => s.id === src.spaceId);
      if (!space) return [];
      const currentTabPanes = allPanes.filter((p) => p.tab === src.tabId);
      const out = [];

      for (const tab of space.tabs) {
        if (tab.id === src.tabId) continue;
        const tabPanes = allPanes.filter((p) => p.tab === tab.id);
        const primary = tabLabel(tab, tabPanes);
        const programs = uniquePrograms(tabPanes);
        const hay = [
          String(tab.index),
          tab.name,
          primary,
          ...programs,
          ...tabPanes.map((p) => `${p.title ?? ""} ${p.branch ?? ""}`),
        ].join(" ");
        if (!matches(hay)) continue;
        out.push({
          kind: "tab",
          id: tab.id,
          spaceId: space.id,
          tabId: tab.id,
          index: tab.index,
          primary,
          programs,
          paneCount: tab.panes,
          status: tab.status,
          settled: tab.settled,
        });
      }

      if (currentTabPanes.length > 1 && matches("new tab break out split")) {
        out.push({
          kind: "new-tab",
          id: "__new_tab__",
          spaceId: space.id,
          tabId: null,
          label: "New tab",
        });
      }
      return out;
    }

    // mode === "space"
    const srcMachine = src.machine ?? "";
    const out = [];
    let currentSpacePanes = 0;

    for (const s of spaces()) {
      if ((s.machine ?? "") !== srcMachine) continue;
      if (s.id === src.spaceId) {
        currentSpacePanes = allPanes.filter((p) =>
          s.tabs.some((t) => t.id === p.tab),
        ).length;
        continue;
      }
      const folder = shortenPath(s.folder, s.machine ? "" : homeDir);
      const hay = [s.name, s.branch ?? "", folder, s.machine ?? ""].join(" ");
      if (!matches(hay)) continue;
      out.push({
        kind: "space",
        id: s.id,
        space: s,
        spaceId: s.id,
        tabId: null,
        folder,
      });
    }

    if (currentSpacePanes > 1 && matches("new space")) {
      out.push({
        kind: "new-space",
        id: "__new_space__",
        spaceId: null,
        tabId: null,
        label: "New space",
      });
    }
    return out;
  }

  select(target, cx) {
    if (this.moving || !target) return;
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.executeMove(target, cx);
    });
  }

  async executeMove(target, cx) {
    const src = this.source;
    if (!src?.terminal) {
      this.dismiss(true);
      return;
    }
    this.moving = true;
    cx.notify();

    const terminal = src.terminal;
    const destSpaceId =
      target.kind === "new-space" ? newSpaceId() : target.spaceId;
    const localSpace = localId(destSpaceId, src.machine);
    const localTab = target.tabId ? localId(target.tabId, src.machine) : "";

    run("terminal.park", { terminal });

    let parked = false;
    for (let i = 0; i < 100; i++) {
      if (!panes().some((p) => p.terminal === terminal)) {
        parked = true;
        break;
      }
      await cx.sleep(30);
    }

    if (!parked) {
      this.moving = false;
      notify({
        title: "Move pane failed",
        body: `Timed out waiting to detach ${terminal}`,
        level: "error",
      });
      this.dismiss(true);
      return;
    }

    const labelArgs = [
      "label",
      terminal,
      `herdr.space=${localSpace}`,
      `herdr.tab=${localTab}`,
    ];

    let result;
    try {
      result = await hc(labelArgs);
    } catch (error) {
      result = { code: 1, stderr: String(error), stdout: "" };
    }

    if (result.code !== 0) {
      // Restore original labels so the terminal does not stay parked on error.
      if (src.spaceId) {
        await hc([
          "label",
          terminal,
          `herdr.space=${localId(src.spaceId, src.machine)}`,
          `herdr.tab=${src.tabId ? localId(src.tabId, src.machine) : ""}`,
        ]).catch(() => {});
      }
      this.moving = false;
      notify({
        title: "Move pane failed",
        body: (result.stderr || result.stdout || "hc label failed").trim(),
        level: "error",
      });
      this.dismiss(false);
      return;
    }

    for (let i = 0; i < 100; i++) {
      if (panes().some((p) => p.terminal === terminal)) break;
      await cx.sleep(30);
    }

    this.dismiss(false);
    run("pane.focus", { terminal });
  }

  glyph(t, st) {
    if (st === "working") {
      return svg("mods/workspace-chrome/spinner.svg")
        .size(12)
        .flex_none()
        .text_color(t.working)
        .spin(900);
    }
    return div()
      .w(12)
      .flex_none()
      .text_color(t[st] ?? t.dim)
      .child(st === "idle" ? "○" : st ? "●" : "·");
  }

  render() {
    const t = theme();
    const rows = this.rows();
    this.at = rows.length ? Math.min(this.at, rows.length - 1) : 0;
    const sel = rows[this.at];

    const rowHeight = 36;
    const total = rows.length * rowHeight;
    const height = Math.min(340, this.listHeight ?? 340);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));

    if (rows.length) {
      const top = this.at * rowHeight;
      if (top < this.scroll) this.scroll = top;
      if (top + rowHeight > this.scroll + height) {
        this.scroll = top + rowHeight - height;
      }
    }

    const renderRow = (r, i) => {
      const on = r === sel;
      const base = h_flex()
        .id(`pm-${r.id}`)
        .mx(4)
        .px(10)
        .h(rowHeight)
        .items_center()
        .rounded(7)
        .gap(8)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.select(r, cx));

      let el;
      if (r.kind === "new-tab" || r.kind === "new-space") {
        el = base
          .text_color(on ? t.foreground : t.muted)
          .child(div().w(14).text_color(t.accent).child("+"))
          .child(div().flex_1().child(r.label));
      } else if (r.kind === "tab") {
        const right = [
          r.programs.join(" · "),
          r.paneCount > 1 ? `${r.paneCount} panes` : "",
        ]
          .filter(Boolean)
          .join("  ·  ");
        el = base
          .child(this.glyph(t, r.status))
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.dim)
              .child(`${r.index}`),
          )
          .child(
            div()
              .flex_1()
              .truncate()
              .text_color(r.settled ? t.dim : t.foreground)
              .child(r.primary),
          )
          .when(!!right, (rowEl) =>
            rowEl.child(
              div()
                .flex_none()
                .text_size(11)
                .text_color(t.dim)
                .child(right),
            ),
          );
      } else {
        const s = r.space;
        const tabCount = `${s.tabs.length} ${s.tabs.length === 1 ? "tab" : "tabs"}`;
        el = base
          .child(
            h_flex()
              .size(18)
              .flex_none()
              .rounded(4)
              .bg(spaceColor(t, s))
              .items_center()
              .justify_center()
              .text_size(10)
              .font_bold()
              .text_color("#ffffff")
              .child(spaceAvatar(s.name)),
          )
          .child(
            div()
              .flex_none()
              .font_medium()
              .text_color(t.foreground)
              .child(s.name),
          )
          .when(!!s.branch, (rowEl) =>
            rowEl.child(
              div()
                .flex_none()
                .text_size(11)
                .text_color(t.dim)
                .child(s.branch),
            ),
          )
          .child(
            div()
              .flex_1()
              .truncate()
              .text_size(11)
              .text_color(t.dim)
              .child(r.folder && r.folder !== s.name ? r.folder : ""),
          )
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.dim)
              .child(tabCount),
          );
      }

      return fixed
        ? el
            .absolute()
            .left(0)
            .right(0)
            .top(i * rowHeight - this.scroll)
            .bottom(height - ((i + 1) * rowHeight - this.scroll))
        : el;
    };

    const title =
      this.mode === "space" ? "Move pane to space" : "Move pane to tab";

    return v_flex()
      .id("pane-mover")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          cx.stop_propagation();
          this.dismiss(true);
          return;
        }
        if (k === "down" || (k === "n" && e.modifiers.control)) {
          if (rows.length) this.at = (this.at + 1) % rows.length;
        } else if (k === "up" || (k === "p" && e.modifiers.control)) {
          if (rows.length) this.at = (this.at - 1 + rows.length) % rows.length;
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .child(
            div()
              .flex_1()
              .text_size(15)
              .font_semibold()
              .text_color(t.foreground)
              .child(this.moving ? "Moving pane…" : title),
          )
          .child(
            div()
              .id("pm-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.dismiss(true))
              .child("Esc"),
          ),
      )
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(9)
          .border_1()
          .border_color(t.accent)
          .bg(t.background)
          .child(
            svg("mods/workspace-chrome/search.svg")
              .size(15)
              .text_color(t.dim),
          )
          .child(
            Input.new(this.input)
              .flex_1()
              .h_full()
              .text_size(12.8)
              .text_color(t.foreground),
          ),
      )
      .when(rows.length === 0, (el) =>
        el.child(
          div()
            .px(10)
            .py(12)
            .text_size(12)
            .text_color(t.dim)
            .child(
              this.mode === "space"
                ? "No matching spaces"
                : "No matching tabs",
            ),
        ),
      )
      .when(rows.length > 0, (el) =>
        el.child(
          v_flex()
            .id("pm-list")
            .on_size_change((size, cx) => {
              this.listHeight = size.height / (settings().zoom || 1);
              cx.notify();
            })
            .h(Math.min(340, Math.max(rowHeight, total)))
            .min_h(0)
            .when(fixed, (list) =>
              list.overflow_hidden().on_scroll_wheel((e, cx) => {
                this.scroll = Math.max(
                  0,
                  Math.min(this.scroll - e.delta.y, maxScroll),
                );
                cx.notify();
              }),
            )
            .children(
              rows
                .map((r, i) => {
                  if (
                    fixed &&
                    ((i + 1) * rowHeight <= this.scroll ||
                      i * rowHeight >= this.scroll + height)
                  ) {
                    return null;
                  }
                  return renderRow(r, i);
                })
                .filter(Boolean),
            ),
        ),
      );
  }
}
