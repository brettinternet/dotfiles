import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  notify,
  props,
  spaces,
  theme,
} from "herdr";

const MAX_RESULTS = 200;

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

export default class FilePathPicker extends View {
  init(_props, cx) {
    const f = focused();
    const activeSpace = spaces().find((s) => s.active);
    this.targetTerminal = f?.terminal ?? null;
    this.cwd = f?.cwd || activeSpace?.folder || null;
    this.machine = activeSpace?.machine || null;
    this.files = [];
    this.loading = true;
    this.error = null;
    this.query = "";
    this.selected = 0;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Insert file path…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value().trim();
      this.selected = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const list = this.filtered();
      if (list[this.selected]) this.insertFile(list[this.selected], cx);
    });
    this.input.focus();

    if (checking()) {
      this.loading = false;
      return;
    }

    if (!this.targetTerminal || !this.cwd) {
      this.loading = false;
      this.error = "No focused terminal with a working directory.";
      return;
    }

    cx.spawn(async (cx) => {
      try {
        const result = await exec(
          "fd",
          ["--hidden", "--type", "f", "--exclude", ".git"],
          { cwd: this.cwd, on: this.machine },
        );
        this.files = (result.stdout || "")
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
      } catch (err) {
        this.error = String(err);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  filtered() {
    if (!this.query) return this.files.slice(0, MAX_RESULTS);
    return this.files
      .map((file) => ({ file, score: fuzzyScore(this.query, file) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RESULTS)
      .map((entry) => entry.file);
  }

  insertFile(filePath, cx) {
    const terminal = this.targetTerminal;
    closeOverlay(props().overlay);
    if (!terminal) return;
    cx.spawn(async () => {
      const res = await hc(["send", terminal, filePath]).catch((err) => ({
        code: 1,
        stderr: String(err),
      }));
      if (res.code !== 0) {
        notify({
          title: "Failed to insert file path",
          body: (res.stderr || "hc send failed").trim(),
          level: "error",
        });
      }
    });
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
      .id("file-path-picker")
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
              .child("Insert file path"),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(`${this.files.length} files`),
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
          .id("file-path-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .gap(2)
          .when(this.loading, (el) =>
            el.child(div().p(8).text_color(t.muted).child("Listing files…")),
          )
          .when(Boolean(this.error), (el) =>
            el.child(div().p(8).text_color(t.blocked).child(this.error)),
          )
          .when(!this.loading && !this.error && list.length === 0, (el) =>
            el.child(div().p(8).text_color(t.muted).child("No matching files.")),
          )
          .when(!this.loading && !this.error && list.length > 0, (el) =>
            el.children(
              list.map((file, idx) => {
                const active = idx === this.selected;
                return h_flex()
                  .id(`file-path-${idx}`)
                  .h(28)
                  .px(10)
                  .rounded(6)
                  .items_center()
                  .cursor_pointer()
                  .bg(active ? t.selected : "#00000000")
                  .hover((s) => s.bg(active ? t.selected : t.hover))
                  .on_click((_e, cx) => this.insertFile(file, cx))
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_color(active ? t.foreground : t.muted)
                      .child(file),
                  );
              }),
            ),
          ),
      );
  }
}
