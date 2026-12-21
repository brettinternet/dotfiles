import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  home,
  panes,
  props,
  run,
  spaces,
  theme,
} from "herdr";

function tilde(path, userHome) {
  const cleanHome = userHome.replace(/\/+$/, "");
  return path.startsWith(cleanHome + "/")
    ? `~${path.slice(cleanHome.length)}`
    : path;
}

function basename(path) {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function fuzzyScore(query, target) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct - (t.length - q.length) * 0.01;
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      score += 10 + streak * 4;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

export default class DevDirPicker extends View {
  init(_props, cx) {
    this.userHome = home();
    this.items = [];
    this.loading = true;
    this.error = null;
    this.query = "";
    this.selected = 0;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Open development directory…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value().trim();
      this.selected = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", () => {
      const list = this.filtered();
      if (list[this.selected]) this.openItem(list[this.selected]);
    });
    this.input.focus();

    if (checking()) {
      this.loading = false;
      return;
    }

    cx.spawn(async (cx) => {
      try {
        const result = await exec("sh", [
          "-c",
          '{ [ ! -d "$HOME/.dotfiles" ] || printf "%s\\n" "$HOME/.dotfiles"; [ ! -d "$HOME/dev" ] || fd --hidden --type d --max-depth 4 "^\\.git$" "$HOME/dev" --exec dirname; } | sort -u',
        ]);
        const dirs = (result.stdout || "")
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        this.items = dirs.map((path) => ({
          path,
          display: tilde(path, this.userHome),
          label: basename(path),
        }));
      } catch (err) {
        this.error = String(err);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  filtered() {
    if (!this.query) return this.items;
    return this.items
      .map((item) => ({ item, score: fuzzyScore(this.query, item.display) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item);
  }

  findExistingSpace(path) {
    const clean = path.replace(/\/+$/, "");
    const allPanes = panes();
    const tabToSpace = new Map();
    for (const s of spaces()) {
      if (s.machine) continue;
      if ((s.folder || "").replace(/\/+$/, "") === clean) return s;
      for (const tab of s.tabs ?? []) tabToSpace.set(tab.id, s);
    }
    for (const p of allPanes) {
      if ((p.cwd || "").replace(/\/+$/, "") === clean) {
        const space = tabToSpace.get(p.tab);
        if (space) return space;
      }
    }
    return null;
  }

  openItem(item) {
    closeOverlay(props().overlay);
    const existing = this.findExistingSpace(item.path);
    if (existing) {
      run("space.select", { id: existing.id });
    } else {
      run("space.new", { folder: item.path, name: item.label });
    }
  }

  move(delta, cx) {
    const list = this.filtered();
    if (!list.length) return;
    this.selected = (this.selected + delta + list.length) % list.length;
    this.scroll.scroll_to_item(this.selected);
    cx.notify();
  }

  render() {
    const t = theme();
    const list = this.filtered();
    if (this.selected >= list.length) this.selected = Math.max(0, list.length - 1);

    return v_flex()
      .id("dev-dir-picker")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") return closeOverlay(props().overlay);
        if (e.key === "down" || (e.modifiers?.control && e.key === "n")) {
          this.move(1, cx);
        } else if (e.key === "up" || (e.modifiers?.control && e.key === "p")) {
          this.move(-1, cx);
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(12)
      .bg(t.popover)
      .text_size(12.5)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(14)
              .font_semibold()
              .text_color(t.foreground)
              .child("Open development directory"),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(`${list.length} repos`),
          ),
      )
      .child(
        Input.new(this.input)
          .h(34)
          .flex_none()
          .px(10)
          .rounded(7)
          .border_1()
          .border_color(t.accent)
          .bg(t.background)
          .text_size(12.5)
          .text_color(t.foreground),
      )
      .child(
        v_flex()
          .id("dev-dir-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .gap(2)
          .when(this.loading, (el) =>
            el.child(div().p(8).text_color(t.muted).child("Scanning ~/dev…")),
          )
          .when(Boolean(this.error), (el) =>
            el.child(div().p(8).text_color(t.blocked).child(this.error)),
          )
          .when(!this.loading && !this.error && list.length === 0, (el) =>
            el.child(
              div().p(8).text_color(t.muted).child("No matching repositories."),
            ),
          )
          .when(!this.loading && !this.error && list.length > 0, (el) =>
            el.children(
              list.map((item, idx) => {
                const active = idx === this.selected;
                const open = Boolean(this.findExistingSpace(item.path));
                return h_flex()
                  .id(`dev-dir-${idx}`)
                  .h(30)
                  .px(10)
                  .rounded(6)
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .cursor_pointer()
                  .bg(active ? t.selected : "#00000000")
                  .hover((s) => s.bg(active ? t.selected : t.hover))
                  .on_click(() => this.openItem(item))
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_color(active ? t.foreground : t.muted)
                      .child(item.display),
                  )
                  .when(open, (row) =>
                    row.child(
                      div()
                        .flex_none()
                        .px(6)
                        .py(1)
                        .rounded(4)
                        .bg(t.raised)
                        .text_size(10.5)
                        .text_color(t.accent)
                        .child("open"),
                    ),
                  );
              }),
            ),
          ),
      );
  }
}
