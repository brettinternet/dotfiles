// Enriched tab, space, and remote-machine picker.
// Shows machine badges, git branches, cleaned session/terminal titles,
// all running pane programs, pane counts, live folders, and a live preview
// of the selected tab's terminal output.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  checking,
  closeOverlay,
  hc,
  home,
  panes,
  props,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminalRows,
  terminals,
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
const PREVIEW_LINES = 4;

function spaceColors() {
  const ids = new Set(spaces().map((p) => p.id));
  const current = shared("space.colors") ?? {};
  const kept = Object.fromEntries(
    Object.entries(current).filter(([id]) => ids.has(id)),
  );
  let changed = Object.keys(kept).length !== Object.keys(current).length;
  for (const p of spaces()) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) =>
      uses(c) < uses(best) ? c : best,
    );
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}

function spaceColor(t, p) {
  if (p.name === "~") return t.dim;
  const c = spaceColors()[p.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : MARK[c] ?? t[c];
}

const EMOJI =
  /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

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

function isTellingTitle(pane, cleaned) {
  if (!cleaned) return false;
  const prog = pane.program?.name ?? "";
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(
    (pane.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""),
  );
  return (
    cleaned !== pane.terminal &&
    cleaned !== prog &&
    !isPath &&
    !cleaned.includes("@") &&
    cleaned.toLowerCase() !== (pane.program?.key ?? "").toLowerCase()
  );
}

function pickLeadPane(tabPanes) {
  if (!tabPanes.length) return null;
  const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
  return (
    tabPanes.find((p) => p.focused) ??
    [...tabPanes].sort(
      (a, b) =>
        (rank[b.status] ?? 0) - (rank[a.status] ?? 0) ||
        (b.program?.agent ? 1 : 0) - (a.program?.agent ? 1 : 0),
    )[0]
  );
}

function previewLines(terminal) {
  if (!terminal) return [];
  const head = terminalRows(terminal, 0, 1);
  if (!head || head.total === 0) return [];
  const count = Math.min(24, head.total);
  const from = Math.max(0, head.total - count);
  const chunk = terminalRows(terminal, from, count);
  if (!chunk?.rows?.length) return [];
  return chunk.rows
    .map((row) => row.cells.map((c) => c.text || " ").join("").trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-PREVIEW_LINES);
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

export default class SpacePicker extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({
      placeholder: "Go to tab, space, branch, program, or machine…",
    });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value().trim();
      const pickable = this.rows().filter((r) => r.kind !== "head");
      const firstCtx = pickable.findIndex((r) => r.kind === "ctx");
      this.at = this.filter && firstCtx >= 0 ? firstCtx : 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) =>
      this.go(this.rows().filter((r) => r.kind !== "head")[this.at], cx),
    );
    this.input.focus();
    this.at = null;
    this.scroll = 0;
    this.showEarlier = false;
    this.machines = [];
    this.handle = cx.focus_handle();
    if (!checking()) {
      cx.timer.after(600, () => this.input.focus());
      cx.spawn(async (cx) => {
        try {
          const r = await hc(["machine", "ls", "--json"]);
          if (r.code === 0) {
            this.machines = (JSON.parse(r.stdout).machines ?? [])
              .filter((m) => m.state === "connected" && !m.temporary)
              .map((m) => m.name);
          }
        } catch {}
        cx.notify();
      });
    }
  }

  close() {
    closeOverlay(props().overlay);
  }

  rows() {
    const f = this.filter.toLowerCase();
    const homeDir = home();
    const allAgents = agents();
    const allPanes = panes();
    const live = terminals().filter((x) => x.state === "live");

    const panesByTab = new Map();
    for (const p of allPanes) {
      let list = panesByTab.get(p.tab);
      if (!list) {
        list = [];
        panesByTab.set(p.tab, list);
      }
      list.push(p);
    }

    const teamOf = (addrs) => {
      let n = 0;
      const walk = (a) =>
        live
          .filter((x) => x.parent === a)
          .forEach((k) => {
            n++;
            walk(k.address);
          });
      addrs.forEach(walk);
      return n;
    };

    const groups = spaces().map((w) => {
      const spacePanes = w.tabs.flatMap((t) => panesByTab.get(t.id) ?? []);
      const spaceCwd =
        spacePanes.find((p) => p.focused && p.cwd)?.cwd ??
        spacePanes.find((p) => p.cwd)?.cwd ??
        w.folder;
      const spaceFolder = shortenPath(spaceCwd, w.machine ? "" : homeDir);

      const ctxs = w.tabs
        .map((ctx) => {
          const mine = allAgents.filter((a) => a.tab === ctx.id);
          const tabPanes = panesByTab.get(ctx.id) ?? [];
          const lead = pickLeadPane(tabPanes);
          const leadTitle = lead ? cleanTitle(lead.title) : "";
          const telling = lead && isTellingTitle(lead, leadTitle);
          const progList = uniquePrograms(tabPanes);
          const primary = ctx.named
            ? ctx.name
            : telling
              ? leadTitle
              : lead?.name || progList[0] || ctx.name;

          const details = [];
          if (ctx.named && telling && leadTitle !== ctx.name) {
            details.push(leadTitle);
          }
          const branch = lead?.branch;
          if (branch && branch !== w.branch) {
            details.push(branch);
          }
          const cwd = shortenPath(lead?.cwd, w.machine ? "" : homeDir);
          if (cwd && cwd !== spaceFolder) {
            details.push(cwd);
          }
          if (ctx.panes > 1) {
            details.push(`${ctx.panes} panes`);
          }
          const otherTitles = tabPanes
            .filter((p) => p !== lead)
            .map((p) => p.name || (isTellingTitle(p, cleanTitle(p.title)) ? cleanTitle(p.title) : ""))
            .filter(Boolean);
          if (otherTitles.length) {
            details.push(otherTitles.join(" · "));
          }

          return {
            w,
            ctx,
            mine,
            tabPanes,
            lead,
            primary,
            subtitle: details.join("  ·  "),
            programs: progList,
            team: teamOf(mine.map((a) => a.address)),
          };
        })
        .filter((c) => {
          if (!f) return true;
          const hay = [
            w.name,
            w.machine ?? "",
            w.branch ?? "",
            w.folder ?? "",
            c.ctx.name,
            c.primary,
            c.subtitle,
            ...c.programs,
            ...c.tabPanes.map((p) => `${p.title ?? ""} ${p.name ?? ""} ${p.cwd ?? ""} ${p.branch ?? ""}`),
          ]
            .join(" ")
            .toLowerCase();
          return f.split(/\s+/).every((tok) => hay.includes(tok));
        });
      return { w, spaceFolder, ctxs };
    });

    const busy = groups.filter((p) => p.w.status && p.ctxs.length);
    const quiet = groups.filter((p) => !p.w.status && p.ctxs.length);
    busy.sort(
      (a, b) => (b.w.status === "blocked") - (a.w.status === "blocked"),
    );

    const out = [];
    const add = (p) => {
      out.push({ kind: "head", w: p.w, folder: p.spaceFolder });
      for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
    };
    busy.forEach(add);
    if (quiet.length) {
      if (!f) {
        out.push({ kind: "earlier", count: quiet.length });
        if (this.showEarlier) quiet.forEach(add);
      } else {
        quiet.forEach(add);
      }
    }

    const actions = [
      { kind: "new", label: "new tab", match: "new tab" },
      { kind: "space", machine: null, label: "new space", match: "new space local" },
      ...this.machines.map((m) => ({
        kind: "space",
        machine: m,
        label: `new space on ${m}`,
        match: `new space on ${m} remote machine`,
      })),
    ];
    for (const a of actions) {
      if (!f || f.split(/\s+/).every((tok) => a.match.toLowerCase().includes(tok))) {
        out.push(a);
      }
    }
    return out;
  }

  go(r, cx) {
    if (!r) return;
    if (r.kind === "earlier") {
      this.at = this.rows()
        .filter((x) => x.kind !== "head")
        .findIndex((x) => x.kind === "earlier");
      this.showEarlier = !this.showEarlier;
      this.input.focus();
      cx.notify();
      return;
    }
    this.close();
    if (r.kind === "ctx") run("tab.select", { id: r.ctx.id });
    else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space") run("space.new", { machine: r.machine ?? "" });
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
    const homeDir = home();
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind !== "head");

    if (this.at === null) {
      this.at = Math.max(
        0,
        pickable.findIndex((r) => r.kind === "ctx" && r.w.active && r.ctx.active),
      );
    }
    this.at = pickable.length ? Math.min(this.at, pickable.length - 1) : 0;
    const sel = pickable[this.at];

    const rowHeight = (r) => {
      if (r.kind === "head") return 28;
      if (r.kind === "earlier") return 34;
      if (r.kind === "new") return 36;
      if (r.kind === "space") return 32;
      return r.subtitle ? 46 : 32;
    };

    const tops = [];
    let y = 0;
    rows.forEach((r) => {
      tops.push(y);
      y += rowHeight(r);
    });
    const total = y;
    const height = Math.min(360, this.listHeight ?? 360);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));

    const si = sel ? rows.indexOf(sel) : -1;
    if (si >= 0) {
      const sh = rowHeight(sel);
      if (tops[si] < this.scroll) this.scroll = tops[si];
      if (tops[si] + sh > this.scroll + height) {
        this.scroll = tops[si] + sh - height;
      }
    }

    const place = (el, i) => {
      const rh = rowHeight(rows[i]);
      return fixed
        ? el
            .absolute()
            .left(0)
            .right(0)
            .top(tops[i] - this.scroll)
            .bottom(height - (tops[i] + rh - this.scroll))
        : el;
    };
    const visible = (i) =>
      !fixed ||
      (tops[i] + rowHeight(rows[i]) > this.scroll &&
        tops[i] < this.scroll + height);

    const row = (r) => {
      if (r.kind === "head") {
        const folder = r.folder;
        const showFolder = folder && folder !== r.w.name && folder !== "~";
        return h_flex()
          .px(10)
          .pt(9)
          .pb(3)
          .gap(7)
          .items_center()
          .text_size(11)
          .text_color(t.dim)
          .child(
            h_flex()
              .size(17)
              .flex_none()
              .rounded(4)
              .bg(spaceColor(t, r.w))
              .items_center()
              .justify_center()
              .text_size(10)
              .font_bold()
              .text_color("#ffffff")
              .child(spaceAvatar(r.w.name)),
          )
          .child(
            div()
              .font_semibold()
              .text_color(t.muted)
              .flex_none()
              .child(r.w.name),
          )
          .when(!!r.w.machine, (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.hover)
                .text_size(10)
                .text_color(t.accent)
                .child(r.w.machine),
            ),
          )
          .when(!!r.w.branch, (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(t.dim)
                .child(r.w.branch),
            ),
          )
          .when(showFolder, (el) =>
            el.child(
              div()
                .flex_1()
                .truncate()
                .text_size(10.5)
                .text_color(t.dim)
                .child(folder),
            ),
          );
      }

      if (r.kind === "earlier") {
        return h_flex()
          .id("pk-earlier")
          .mt(4)
          .px(10)
          .py(6)
          .border_t(1)
          .border_color(t.border)
          .text_size(12)
          .text_color(t.dim)
          .cursor_pointer()
          .when(r === sel, (el) => el.bg(t.hover).text_color(t.foreground))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.go(r, cx))
          .child(
            `earlier: ${r.count} quiet space${r.count > 1 ? "s" : ""} ${this.showEarlier ? "▴" : "▾"}`,
          );
      }

      const on = r === sel;
      if (r.kind === "new" || r.kind === "space") {
        return h_flex()
          .id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`)
          .mx(4)
          .when(r.kind === "new", (el) => el.mt(4))
          .px(10)
          .h(32)
          .items_center()
          .rounded(7)
          .gap(8)
          .text_color(t.muted)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.hover).text_color(t.foreground))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.go(r))
          .child(div().w(12).child("+"))
          .child(r.label);
      }

      const here = r.w.active && r.ctx.active;
      const rightText =
        r.programs.join(" · ") + (r.team ? `  +${r.team}` : "");
      const showIndex = !r.ctx.named && r.primary !== String(r.ctx.index);

      return v_flex()
        .id(`pk-${r.ctx.id}`)
        .mx(4)
        .px(10)
        .h(r.subtitle ? 46 : 32)
        .justify_center()
        .rounded(7)
        .gap(2)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.go(r))
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(this.glyph(t, r.ctx.status))
            .when(showIndex, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(`${r.ctx.index}`),
              ),
            )
            .child(
              div()
                .flex_1()
                .truncate()
                .text_color(t.foreground)
                .when(here, (d) => d.font_semibold())
                .child(r.primary),
            )
            .when(r.ctx.status === "blocked", (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(11)
                  .text_color(t.blocked)
                  .child("needs you"),
              ),
            )
            .when(r.ctx.status === "done", (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(11)
                  .text_color(t.done)
                  .child("finished"),
              ),
            )
            .when(!!rightText, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(rightText),
              ),
            ),
        )
        .when(!!r.subtitle, (el) =>
          el.child(
            div()
              .pl(20)
              .truncate()
              .text_size(11)
              .text_color(t.dim)
              .child(r.subtitle),
          ),
        );
    };

    const preview =
      sel?.kind === "ctx" ? previewLines(sel.lead?.terminal) : [];

    return v_flex()
      .id("space-picker")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if (k === "down" || (k === "n" && e.modifiers.control)) {
          if (pickable.length) this.at = (this.at + 1) % pickable.length;
        } else if (k === "up" || (k === "p" && e.modifiers.control)) {
          if (pickable.length) {
            this.at = (this.at - 1 + pickable.length) % pickable.length;
          }
        } else if (k === "d" && e.modifiers.control) {
          if (sel?.kind === "ctx") {
            this.close();
            run("tab.close", { id: sel.ctx.id });
          }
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
              .child("Go to…"),
          )
          .child(
            div()
              .id("picker-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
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
      .child(
        v_flex()
          .id("pk-list")
          .on_size_change((size, cx) => {
            this.listHeight = size.height / (settings().zoom || 1);
            cx.notify();
          })
          .h(Math.min(360, Math.max(32, total)))
          .min_h(0)
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(
                0,
                Math.min(this.scroll - e.delta.y, maxScroll),
              );
              while (
                this.at < pickable.length - 1 &&
                tops[rows.indexOf(pickable[this.at])] < this.scroll
              ) {
                this.at++;
              }
              while (
                this.at > 0 &&
                tops[rows.indexOf(pickable[this.at])] +
                  rowHeight(pickable[this.at]) >
                  this.scroll + height
              ) {
                this.at--;
              }
              cx.notify();
            }),
          )
          .children(
            rows
              .map((r, i) => (visible(i) ? place(row(r), i) : null))
              .filter(Boolean),
          ),
      )
      .when(preview.length > 0, (el) =>
        el.child(
          v_flex()
            .flex_none()
            .px(10)
            .py(8)
            .gap(2)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .bg(t.background)
            .font_family(settings().font_family || "JetBrains Mono")
            .text_size(11)
            .text_color(t.dim)
            .children(
              preview.map((line, i) =>
                div().id(`pk-prev-${i}`).truncate().child(line),
              ),
            ),
        ),
      );
  }
}
