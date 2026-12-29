import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import {
  agents,
  checking,
  exec,
  openOverlay,
  panes,
  props,
  run,
  setAgentOrder,
  spaces,
  theme,
  window,
} from "herdr";

const URGENCY = { blocked: 4, done: 3, working: 2, idle: 1 };
const FOLDED_STORAGE_KEY = "machines.folded";
const GIT_READ = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];
const GIT_POLL_MS = 15000;
const GIT_CONCURRENCY = 4;

function spaceLocationMap(sp, ps) {
  const spaceByTab = new Map();
  const cwdBySpace = new Map();
  for (const s of sp) {
    for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  }
  for (const p of ps) {
    const id = spaceByTab.get(p.tab);
    if (id && p.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, p.cwd);
  }
  const locations = new Map();
  for (const s of sp) {
    const machine = s.machine ?? null;
    const cwd = cwdBySpace.get(s.id) || s.folder || "";
    const key = cwd ? JSON.stringify([machine, cwd]) : "";
    locations.set(s.id, { machine, cwd, key });
  }
  return { spaceByTab, locations };
}

function parsePorcelain(stdout) {
  let branch = null;
  let ahead = 0;
  let behind = 0;
  let tracked = 0;
  let untracked = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      branch = head === "(detached)" ? "detached" : head;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (
      line.startsWith("1 ") ||
      line.startsWith("2 ") ||
      line.startsWith("u ")
    ) {
      tracked++;
    } else if (line.startsWith("? ")) {
      untracked++;
    }
  }
  return { branch, ahead, behind, tracked, untracked };
}

function parseNumstat(stdout) {
  let add = 0;
  let del = 0;
  for (const line of stdout.split("\n")) {
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m) {
      add += Number(m[1]);
      del += Number(m[2]);
    }
  }
  return { add, del };
}

function formatElapsed(since) {
  if (since == null) return "";
  const mins = Math.floor((Date.now() - since) / 60000);
  if (mins < 1) return "";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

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

function groupStatus(groupSpaces) {
  let best = null;
  let rank = 0;
  for (const s of groupSpaces) {
    const r = URGENCY[s.status] ?? 0;
    if (r > rank && s.status !== "idle") {
      rank = r;
      best = s.status;
    }
  }
  return best;
}

export default class MinimalSide extends View {
  init(initProps, cx) {
    this.section = initProps?.section ?? "all";
    this.spacesScroll = ScrollHandle.new();
    this.agentsScroll = ScrollHandle.new();
    this.git = {};
    this.checked = {};
    this.pending = new Set();
    this.refreshing = false;
    this.busy = {};
    this.at = {};
    this.pressed = null;
    this.over = null;
    try {
      this.folded = new Set(
        JSON.parse(localStorage.getItem(FOLDED_STORAGE_KEY) ?? "[]"),
      );
    } catch {
      this.folded = new Set();
    }
    if (!checking()) {
      if (this.section !== "agents") {
        this.checkGit(cx);
        cx.timer.every(1000, (cx) => {
          if (window()?.visible !== false) this.checkGit(cx);
        });
      }
      if (this.section !== "spaces") {
        cx.timer.every(30000, (cx) => {
          if (
            window()?.visible !== false &&
            agents().some(
              (a) =>
                (a.status === "blocked" || a.status === "done") && a.since != null,
            )
          ) {
            cx.notify();
          }
        });
      }
    }
  }

  toggleMachine(machineKey, cx) {
    const wasFolded = this.folded.has(machineKey);
    if (wasFolded) {
      this.folded.delete(machineKey);
    } else {
      this.folded.add(machineKey);
    }
    if (!checking()) {
      try {
        localStorage.setItem(
          FOLDED_STORAGE_KEY,
          JSON.stringify([...this.folded]),
        );
      } catch {}
    }
    if (wasFolded) this.checkGit(cx);
    cx.notify();
  }

  checkGit(cx) {
    const now = Date.now();
    const sp = spaces();
    const ps = panes();
    const { spaceByTab, locations } = spaceLocationMap(sp, ps);
    const activeKeys = new Set();
    const visibleKeys = new Set();
    const at = {};
    for (const s of sp) {
      const { key } = locations.get(s.id);
      if (!key) continue;
      activeKeys.add(key);
      if (!this.folded.has(s.machine ?? null)) visibleKeys.add(key);
      at[s.id] = key;
    }
    for (const k of Object.keys(this.git)) {
      if (!activeKeys.has(k)) {
        delete this.git[k];
        delete this.checked[k];
      }
    }

    const due = new Set();
    for (const k of visibleKeys) {
      if (!(k in this.git)) due.add(k);
    }
    for (const [id, k] of Object.entries(at)) {
      if (this.at[id] && this.at[id] !== k && visibleKeys.has(k)) due.add(k);
    }
    this.at = at;

    const busy = {};
    for (const p of ps) {
      const spaceId = spaceByTab.get(p.tab);
      if (!p.terminal || !spaceId) continue;
      busy[p.pane] =
        p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (
        this.busy[p.pane] &&
        !busy[p.pane] &&
        at[spaceId] &&
        visibleKeys.has(at[spaceId])
      ) {
        due.add(at[spaceId]);
      }
    }
    this.busy = busy;

    if (window()?.active !== false) {
      for (const k of visibleKeys) {
        if (now - (this.checked[k] ?? 0) > GIT_POLL_MS) due.add(k);
      }
    }
    if (due.size) this.refreshGit(due, cx);
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(GIT_CONCURRENCY, batch.length) }, async () => {
            while (next < batch.length) {
              await this.fetchGit(batch[next++]);
            }
          }),
        );
        cx.notify();
      }
      this.refreshing = false;
    });
  }

  async fetchGit(key) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    try {
      const [status, topRes, commonRes] = await Promise.all([
        exec("git", [...GIT_READ, "status", "--porcelain=v2", "--branch"], {
          cwd,
          on,
        }),
        exec("git", [...GIT_READ, "rev-parse", "--path-format=absolute", "--show-toplevel"], {
          cwd,
          on,
        }),
        exec(
          "git",
          [...GIT_READ, "rev-parse", "--path-format=absolute", "--git-common-dir"],
          { cwd, on },
        ),
      ]);
      if (status.code !== 0) {
        this.git[key] = null;
        return;
      }
      const parsed = parsePorcelain(status.stdout);
      const top = topRes.code === 0 ? topRes.stdout.replace(/\n$/, "") : "";
      const common = commonRes.code === 0 ? commonRes.stdout.replace(/\n$/, "") : "";
      const repo = common ? JSON.stringify([on, common]) : null;
      const linked = Boolean(top && common && common !== `${top}/.git`);
      let add = 0;
      let del = 0;
      if (parsed.tracked > 0) {
        const diff = await exec("git", [...GIT_READ, "diff", "--numstat", "HEAD"], {
          cwd,
          on,
        });
        if (diff.code === 0) {
          ({ add, del } = parseNumstat(diff.stdout));
        }
      }
      this.git[key] = { ...parsed, add, del, repo, linked };
    } catch {
      this.git[key] ??= null;
    }
  }

  orderGroup(groupSpaces, locations) {
    const entries = groupSpaces.map((s) => {
      const loc = locations.get(s.id);
      return { s, g: loc?.key ? this.git[loc.key] : null };
    });
    const mains = new Set(
      entries
        .filter(({ g }) => g?.repo && !g.linked)
        .map(({ g }) => g.repo),
    );
    const worktrees = new Map();
    for (const entry of entries) {
      if (entry.g?.linked && mains.has(entry.g.repo)) {
        if (!worktrees.has(entry.g.repo)) worktrees.set(entry.g.repo, []);
        worktrees.get(entry.g.repo).push({ ...entry, tree: true });
      }
    }
    const out = [];
    const placed = new Set();
    for (const entry of entries) {
      if (entry.g?.linked && mains.has(entry.g.repo)) continue;
      out.push({ ...entry, tree: false });
      if (entry.g?.repo && !entry.g.linked && !placed.has(entry.g.repo)) {
        placed.add(entry.g.repo);
        for (const wt of worktrees.get(entry.g.repo) ?? []) out.push(wt);
      }
    }
    return out;
  }

  renderSpaces(t) {
    const list = spaces();
    const indexById = new Map(list.map((s, idx) => [s.id, idx]));
    const fromIndex =
      this.pressed === null ? -1 : (indexById.get(this.pressed) ?? -1);
    const { locations } = spaceLocationMap(list, panes());
    const groups = new Map();
    for (const s of list) {
      const key = s.machine ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    const multiMachine = groups.size > 1 || (groups.size === 1 && !groups.has(""));
    const rows = [];

    for (const [machine, groupSpaces] of groups.entries()) {
      const machineKey = machine || null;
      const folded = multiMachine && this.folded.has(machineKey);
      if (multiMachine) {
        const urgent = folded ? groupStatus(groupSpaces) : null;
        const hasActive = folded && groupSpaces.some((s) => s.active);
        rows.push(
          h_flex()
            .id(`min-machine-${machine || "local"}`)
            .px(6)
            .py(4)
            .mt(rows.length > 0 ? 4 : 0)
            .gap(5)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((el) => el.bg(t.hover))
            .on_click((_e, cx) => this.toggleMachine(machineKey, cx))
            .child(
              svg(
                `mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`,
              )
                .size(10)
                .flex_none()
                .text_color(t.ansi6),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(10.5)
                .font_medium()
                .text_color(hasActive ? t.accent : t.ansi6)
                .child(machine || "local"),
            )
            .when(Boolean(urgent), (el) => el.child(statusMark(urgent, t)))
            .when(folded, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(10)
                  .text_color(t.dim)
                  .child(`${groupSpaces.length}`),
              ),
            ),
        );
      }
      if (folded) continue;

      const machineIndexById = new Map(groupSpaces.map((s, idx) => [s.id, idx]));

      for (const { s, g, tree } of this.orderGroup(groupSpaces, locations)) {
        const globalIdx = indexById.get(s.id) ?? -1;
        const machineIdx = machineIndexById.get(s.id) ?? -1;
        const shortcut =
          machineIdx >= 0 && machineIdx < 9 ? `${machineIdx + 1}` : "";
        const rawBranch = s.branch || g?.branch || "";
        const branch =
          rawBranch && rawBranch.toLowerCase() === s.name.toLowerCase()
            ? ""
            : rawBranch;
        const add = g?.add ?? 0;
        const del = g?.del ?? 0;
        const untracked = g?.untracked ?? 0;
        const tracked = g?.tracked ?? 0;
        const ahead = g?.ahead ?? 0;
        const behind = g?.behind ?? 0;
        const hasDiff =
          add > 0 || del > 0 || untracked > 0 || tracked > 0 || ahead > 0 || behind > 0;
        const showMeta = Boolean(branch || hasDiff);

        rows.push(
          v_flex()
            .relative()
            .id(`min-space-${s.id}`)
            .px(8)
            .py(showMeta ? 5 : 6)
            .gap(2)
            .rounded(5)
            .cursor_pointer()
            .when(tree, (el) => el.ml(10).border_l_1().border_color(t.border))
            .bg(s.active ? t.selected : "#00000000")
            .hover((el) => el.bg(s.active ? t.selected : t.hover))
            .when(this.pressed === s.id && this.over !== s.id, (el) =>
              el.opacity(0.5),
            )
            .when(
              this.pressed !== null &&
                this.over === s.id &&
                this.pressed !== s.id &&
                fromIndex >= 0,
              (el) =>
                el.child(
                  div()
                    .absolute()
                    .left(0)
                    .right(0)
                    .h(2)
                    .bg(t.accent)
                    .when(fromIndex < globalIdx, (line) => line.bottom(0))
                    .when(fromIndex > globalIdx, (line) => line.top(0)),
                ),
            )
            .on_mouse_down("left", () => {
              this.pressed = s.id;
              this.over = s.id;
            })
            .on_mouse_move((_e, cx) => {
              if (this.pressed === null) return;
              const source = list.find((item) => item.id === this.pressed);
              const over =
                source && (source.machine ?? null) === (s.machine ?? null)
                  ? s.id
                  : null;
              if (this.over !== over) {
                this.over = over;
                cx.notify();
              }
            })
            .on_mouse_up("left", (_e, cx) => {
              const from = this.pressed;
              const over = this.over;
              this.pressed = null;
              this.over = null;
              if (from !== null && over === s.id && from !== s.id && globalIdx >= 0) {
                run("space.move", { id: from, index: globalIdx + 1 });
              } else if (from === s.id) {
                run("space.select", { id: s.id });
              }
              cx.notify();
            })
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              openOverlay({
                mod: "menu",
                kind: "popup",
                width: 200,
                props: { tab: "space", target: { id: s.id } },
              });
            })
            .child(
              h_flex()
                .items_center()
                .gap(7)
                .child(statusMark(s.status, t))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12.5)
                    .text_color(s.active ? t.accent : t.muted)
                    .when(s.active, (el) => el.font_medium())
                    .child(s.name),
                )
                .when(Boolean(shortcut), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(shortcut),
                  ),
                ),
            )
            .when(showMeta, (el) =>
              el.child(
                h_flex()
                  .pl(13)
                  .gap(6)
                  .items_center()
                  .text_size(10.5)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_color(t.dim)
                      .child(branch),
                  )
                  .when(hasDiff, (meta) =>
                    meta.child(
                      h_flex()
                        .id(`min-space-diff-${s.id}`)
                        .flex_none()
                        .gap(4)
                        .px(3)
                        .rounded(3)
                        .items_center()
                        .hover((el) => el.bg(t.hover))
                        .on_mouse_down("left", (_e, cx) => {
                          cx.stop_propagation();
                        })
                        .on_mouse_up("left", (_e, cx) => {
                          cx.stop_propagation();
                          if (!s.active) run("space.select", { id: s.id });
                          run("mod.open", { name: "changes" });
                        })
                        .when(add > 0, (d) =>
                          d.child(div().text_color(t.ansi2).child(`+${add}`)),
                        )
                        .when(del > 0, (d) =>
                          d.child(div().text_color(t.ansi1).child(`-${del}`)),
                        )
                        .when(tracked > 0 && add === 0 && del === 0, (d) =>
                          d.child(div().text_color(t.dim).child(`~${tracked}`)),
                        )
                        .when(untracked > 0, (d) =>
                          d.child(div().text_color(t.dim).child(`?${untracked}`)),
                        )
                        .when(ahead > 0, (d) =>
                          d.child(div().text_color(t.dim).child(`↑${ahead}`)),
                        )
                        .when(behind > 0, (d) =>
                          d.child(div().text_color(t.dim).child(`↓${behind}`)),
                        ),
                    ),
                  ),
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
      .py(8)
      .gap(1)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.spacesScroll)
      .on_mouse_up("left", (_e, cx) => {
        if (this.pressed !== null) {
          this.pressed = null;
          this.over = null;
          cx.notify();
        }
      })
      .children(rows);
  }

  renderAgents(t, standalone = false) {
    const list = [...agents()].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const diff = (URGENCY[b.status] ?? 0) - (URGENCY[a.status] ?? 0);
      if (diff !== 0) return diff;
      return (b.seq ?? 0) - (a.seq ?? 0);
    });
    setAgentOrder(list.map((a) => a.address));
    if (list.length === 0) return standalone ? div().size_full().bg(t.chrome) : null;

    return v_flex()
      .id("min-agents")
      .border_t_1()
      .border_color(t.border)
      .when(standalone, (el) => el.size_full().min_h(0).bg(t.chrome))
      .when(!standalone, (el) => el.flex_none().max_h(260))
      .px(6)
      .py(6)
      .gap(2)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.agentsScroll)
      .children(
        list.map((a, idx) => {
          const title = cleanTitle(a.title);
          const subtitle =
            title && title !== a.program?.name
              ? `${a.program?.name ?? a.app ?? "agent"} · ${title}`
              : a.program?.name ?? a.app ?? "agent";
          const elapsed =
            a.status === "blocked" || a.status === "done"
              ? formatElapsed(a.since)
              : "";
          const shortcut = idx < 9 ? `${idx + 1}` : "";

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
                    .text_color(a.focused ? t.accent : t.muted)
                    .when(a.focused, (el) => el.font_medium())
                    .child(a.space_name),
                )
                .when(Boolean(elapsed), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(elapsed),
                  ),
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(a.tab_name),
                )
                .when(Boolean(shortcut), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(shortcut),
                  ),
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
    const section = props()?.section ?? this.section ?? "all";
    if (section === "spaces") {
      return v_flex()
        .size_full()
        .min_h(0)
        .bg(t.chrome)
        .child(this.renderSpaces(t));
    }
    if (section === "agents") {
      return this.renderAgents(t, true);
    }
    const agentSection = this.renderAgents(t, false);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .child(this.renderSpaces(t))
      .when(Boolean(agentSection), (el) => el.child(agentSection));
  }
}
