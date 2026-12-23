import { View, div } from "gpui-kit";
import {
  checking,
  focused,
  hc,
  nextCommand,
  notify,
  openOverlay,
  panes,
  run,
  setShared,
  settings,
  spaces,
} from "herdr";

const POPUPS = {
  "popup-shell": {
    key: "popup-shell",
    title: "Shell",
    width: 0.72,
    height: 0.65,
    argv: ["sh", "-c", 'exec "${SHELL:-sh}"'],
  },
  "popup-lazygit": {
    key: "popup-lazygit",
    title: "Lazygit",
    width: 0.9,
    height: 0.88,
    argv: ["lazygit"],
  },
  "popup-gdu": {
    key: "popup-gdu",
    title: "Disk usage (gdu)",
    width: 0.84,
    height: 0.82,
    argv: ["mise", "exec", "gdu", "--", "gdu"],
  },
};

export default class PaneActions extends View {
  init(_props, cx) {
    this.tabFocus = new Map();
    this.pendingSwap = null;
    this.lastActiveSpace = null;
    this.lastSpacesByMachine = new Map();
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        await this.handleCommand(command, cx);
      }
    });
  }

  trackFocus() {
    const f = focused();
    if (!f?.tab || !f?.pane) return;
    const entry = this.tabFocus.get(f.tab) ?? { current: null, previous: null };
    if (entry.current !== f.pane) {
      entry.previous = entry.current;
      entry.current = f.pane;
      this.tabFocus.set(f.tab, entry);
    }
  }

  trackSpaces() {
    if (checking()) return;
    const list = spaces();
    const ids = new Set(list.map((s) => s.id));
    let active = list.find((s) => s.active) ?? null;

    if (this.lastActiveSpace && !ids.has(this.lastActiveSpace.id)) {
      const { id: closedId, machine } = this.lastActiveSpace;
      const sameMachine = list.filter((s) => (s.machine ?? "") === machine);
      if (sameMachine.length > 0) {
        const prevOrder = this.lastSpacesByMachine.get(machine) ?? [];
        const closedIdx = prevOrder.indexOf(closedId);
        const targetIdx =
          closedIdx >= 0
            ? Math.min(Math.max(0, closedIdx - 1), sameMachine.length - 1)
            : sameMachine.length - 1;
        const target = sameMachine[targetIdx];
        if (target && active?.id !== target.id) {
          run("space.select", { id: target.id });
          active = target;
        }
      }
    }

    const byMachine = new Map();
    for (const s of list) {
      const key = s.machine ?? "";
      let group = byMachine.get(key);
      if (!group) {
        group = [];
        byMachine.set(key, group);
      }
      group.push(s.id);
    }
    this.lastSpacesByMachine = byMachine;
    this.lastActiveSpace = active
      ? { id: active.id, machine: active.machine ?? "" }
      : null;
  }

  completePendingSwap() {
    const pending = this.pendingSwap;
    if (!pending) return;
    const created = panes().find(
      (p) => p.tab === pending.tab && !pending.existing.has(p.pane),
    );
    if (!created) return;
    this.pendingSwap = null;
    run("pane.swap", { pane: created.pane, target: pending.origin });
  }

  machineGroups() {
    const list = spaces();
    const groups = [];
    const byMachine = new Map();
    for (const s of list) {
      const key = s.machine ?? "";
      let group = byMachine.get(key);
      if (!group) {
        group = { key, spaces: [] };
        byMachine.set(key, group);
        groups.push(group);
      }
      group.spaces.push(s);
    }
    return { list, groups };
  }

  async handleCommand(command, cx) {
    switch (command) {
      case "toggle-fullscreen": {
        globalThis.window.toggle_fullscreen();
        break;
      }
      case "focus-last-tab": {
        const active = spaces().find((s) => s.active);
        const visibleTabs = (active?.tabs ?? []).filter((t) => !t.settled);
        const last = visibleTabs[visibleTabs.length - 1];
        if (last) run("tab.select", { id: last.id });
        break;
      }
      case "focus-last-space": {
        const { list, groups } = this.machineGroups();
        const active = list.find((s) => s.active);
        const currentKey = active ? (active.machine ?? "") : null;
        const group =
          groups.find((g) => g.key === currentKey) ?? groups[groups.length - 1];
        const last = group?.spaces[group.spaces.length - 1];
        if (last) run("space.select", { id: last.id });
        break;
      }
      case "next-machine":
      case "prev-machine": {
        const { list, groups } = this.machineGroups();
        if (groups.length < 2) break;
        const active = list.find((s) => s.active);
        const currentKey = active ? (active.machine ?? "") : null;
        const currentIdx = groups.findIndex((g) => g.key === currentKey);
        const step = command === "next-machine" ? 1 : -1;
        const targetIdx =
          currentIdx < 0
            ? step > 0
              ? 0
              : groups.length - 1
            : (currentIdx + step + groups.length) % groups.length;
        run("space.select", { id: groups[targetIdx].spaces[0].id });
        break;
      }
      case "focus-last-machine": {
        const { groups } = this.machineGroups();
        const last = groups[groups.length - 1]?.spaces[0];
        if (last) run("space.select", { id: last.id });
        break;
      }
      case "close-pane": {
        const f = focused();
        if (f?.terminal && !f?.pane) {
          run("terminal.kill", { terminal: f.terminal });
          break;
        }
        const active = spaces().find((s) => s.active);
        const visibleTabs = (active?.tabs ?? []).filter((t) => !t.settled);
        const tabId = f?.tab ?? visibleTabs.find((t) => t.active)?.id;
        const tabPanes = tabId ? panes().filter((p) => p.tab === tabId) : [];
        const paneId =
          f?.pane ?? tabPanes.find((p) => p.focused)?.pane ?? tabPanes[0]?.pane;
        if (active && visibleTabs.length <= 1 && tabPanes.length <= 1) {
          run("space.close", { id: active.id, confirmed: true });
        } else if (paneId) {
          run("pane.close", { pane: paneId });
        } else {
          run("pane.close", {});
        }
        break;
      }
      case "move-pane-to-tab": {
        this.openPaneMover("tab");
        break;
      }
      case "move-pane-to-space": {
        this.openPaneMover("space");
        break;
      }
      case "equalize-panes": {
        await this.equalizePanes(cx);
        break;
      }
      case "last-pane": {
        this.trackFocus();
        const f = focused();
        const active = spaces().find((s) => s.active);
        const tabId =
          f?.tab ??
          (active?.tabs ?? []).find((t) => !t.settled && t.active)?.id;
        if (!tabId) break;
        const tabPanes = panes().filter((p) => p.tab === tabId);
        if (tabPanes.length < 2) break;
        const entry = this.tabFocus.get(tabId);
        const currentPane =
          f?.pane ?? tabPanes.find((p) => p.focused)?.pane ?? entry?.current;
        let target = entry?.previous;
        if (
          !target ||
          target === currentPane ||
          !tabPanes.some((p) => p.pane === target)
        ) {
          target = tabPanes.find((p) => p.pane !== currentPane)?.pane ?? null;
        }
        if (target) run("pane.focus", { pane: target });
        break;
      }
      case "split-before-down":
      case "split-before-right": {
        const f = focused();
        if (!f?.pane || !f?.tab) break;
        const direction = command === "split-before-down" ? "down" : "right";
        const existing = new Set(
          panes()
            .filter((p) => p.tab === f.tab)
            .map((p) => p.pane),
        );
        this.pendingSwap = { tab: f.tab, origin: f.pane, existing };
        run("pane.split", { direction, pane: f.pane });
        this.completePendingSwap();
        cx.timer.after(1200, () => {
          if (this.pendingSwap?.origin === f.pane) this.pendingSwap = null;
        });
        break;
      }
      default: {
        const machineMatch = /^select-machine-(\d+)$/.exec(command);
        if (machineMatch) {
          const idx = Number(machineMatch[1]) - 1;
          const { groups } = this.machineGroups();
          const target = groups[idx]?.spaces[0];
          if (target) run("space.select", { id: target.id });
          break;
        }
        const spec = POPUPS[command];
        if (spec) await this.openPopup(spec);
        break;
      }
    }
  }

  openPaneMover(mode) {
    const f = focused();
    const allPanes = panes();
    const activeSpace = spaces().find((s) => s.active);
    const activeTab = activeSpace?.tabs.find((t) => t.active);
    const pane =
      (f?.pane ? allPanes.find((p) => p.pane === f.pane) : null) ??
      allPanes.find((p) => p.focused) ??
      (activeTab ? allPanes.find((p) => p.tab === activeTab.id) : null);
    const space =
      spaces().find((s) => s.tabs.some((t) => t.id === pane?.tab)) ??
      activeSpace;
    const terminal = pane?.terminal ?? f?.terminal ?? null;
    const tabId = pane?.tab ?? activeTab?.id ?? null;

    if (!terminal || !space || !tabId) {
      notify({
        title: "Cannot move pane",
        body: "Only terminal panes can be moved.",
        level: "info",
      });
      return;
    }

    if (mode === "tab") {
      const otherTabs = space.tabs.filter((t) => t.id !== tabId);
      const tabPaneCount = allPanes.filter((p) => p.tab === tabId).length;
      if (otherTabs.length === 0 && tabPaneCount <= 1) {
        notify({
          title: "No target tab",
          body: "Open another tab or split this tab first.",
          level: "info",
        });
        return;
      }
    } else {
      const machine = space.machine ?? "";
      const otherSpaces = spaces().filter(
        (s) => (s.machine ?? "") === machine && s.id !== space.id,
      );
      const spacePaneCount = allPanes.filter((p) =>
        space.tabs.some((t) => t.id === p.tab),
      ).length;
      if (otherSpaces.length === 0 && spacePaneCount <= 1) {
        notify({
          title: "No target space",
          body: "No other space on this machine.",
          level: "info",
        });
        return;
      }
    }

    setShared("pane-mover.request", {
      mode,
      terminal,
      pane: pane?.pane ?? f?.pane ?? null,
      spaceId: space.id,
      tabId,
      machine: space.machine ?? null,
    });
    run("mod.open", { name: "pane-mover" });
  }

  async equalizePanes(cx) {
    const f = focused();
    const active = spaces().find((s) => s.active);
    const tabId =
      f?.tab ?? (active?.tabs ?? []).find((t) => !t.settled && t.active)?.id;
    if (!tabId) return;

    const cfg = settings();
    const zoom = cfg.zoom || 1;
    const fontSize = (cfg.font_size || 14) * zoom;
    const cellW = fontSize * 0.6 * (cfg.terminal_cell_width || 1);
    const cellH = fontSize * 1.2 * (cfg.terminal_line_height || 1);

    const measure = async () => {
      const tabPanes = panes().filter((p) => p.tab === tabId && p.terminal);
      if (tabPanes.length < 2) return [];
      const results = await Promise.all(
        tabPanes.map(async (p) => {
          try {
            const res = await hc(["get", p.terminal, "--json"]);
            if (res.code !== 0) return null;
            const info = JSON.parse(res.stdout);
            if (!info.cols || !info.rows) return null;
            return { pane: p.pane, cols: info.cols, rows: info.rows };
          } catch {
            return null;
          }
        }),
      );
      return results.filter(Boolean);
    };

    for (let pass = 0; pass < 2; pass++) {
      const items = await measure();
      if (items.length < 2) return;
      let moved = false;

      // Horizontal groups (panes sharing the same height)
      const byRows = new Map();
      for (const item of items) {
        if (!byRows.has(item.rows)) byRows.set(item.rows, []);
        byRows.get(item.rows).push(item);
      }
      let resizedHorizontal = false;
      for (const group of byRows.values()) {
        if (group.length < 2) continue;
        const avg = group.reduce((sum, p) => sum + p.cols, 0) / group.length;
        let cum = 0;
        for (let i = 0; i < group.length - 1; i++) {
          cum += group[i].cols;
          const diff = (i + 1) * avg - cum;
          if (Math.abs(diff) >= 2) {
            run("pane.resize", {
              pane: group[i].pane,
              direction: diff > 0 ? "right" : "left",
              px: Math.max(1, Math.round(Math.abs(diff) * cellW)),
            });
            moved = true;
            resizedHorizontal = true;
          }
        }
      }

      // Vertical groups (panes sharing the same width)
      const byCols = new Map();
      for (const item of items) {
        if (!byCols.has(item.cols)) byCols.set(item.cols, []);
        byCols.get(item.cols).push(item);
      }
      for (const group of byCols.values()) {
        if (group.length < 2) continue;
        const avg = group.reduce((sum, p) => sum + p.rows, 0) / group.length;
        let cum = 0;
        for (let i = 0; i < group.length - 1; i++) {
          cum += group[i].rows;
          const diff = (i + 1) * avg - cum;
          if (Math.abs(diff) >= 1) {
            run("pane.resize", {
              pane: group[i].pane,
              direction: diff > 0 ? "down" : "up",
              px: Math.max(1, Math.round(Math.abs(diff) * cellH)),
            });
            moved = true;
          }
        }
      }

      // Mixed layout fallback (e.g. 1 full-height pane beside 2 stacked panes)
      if (!resizedHorizontal && byRows.size > 1) {
        const maxRows = Math.max(...items.map((p) => p.rows));
        const full = items.filter((p) => p.rows === maxRows);
        const others = items.filter((p) => p.rows < maxRows);
        if (full.length === 1 && others.length >= 2) {
          const otherCols = Math.max(...others.map((p) => p.cols));
          const diff = (full[0].cols + otherCols) / 2 - full[0].cols;
          if (Math.abs(diff) >= 2) {
            run("pane.resize", {
              pane: full[0].pane,
              direction: diff > 0 ? "right" : "left",
              px: Math.max(1, Math.round(Math.abs(diff) * cellW)),
            });
            moved = true;
          }
        }
      }

      if (!moved) break;
      await cx.sleep(60);
    }
  }

  async openPopup(spec) {
    const f = focused();
    const activeSpace = spaces().find((s) => s.active);
    const cwd = f?.cwd || activeSpace?.folder || null;
    const machine = activeSpace?.machine || null;

    const args = ["run", "--bg", "--rm", "--json"];
    if (machine) args.push("--on", machine);
    if (cwd) args.push("--cwd", cwd);
    args.push("--", ...spec.argv);

    let result;
    try {
      result = await hc(args);
    } catch (error) {
      notify({
        title: `Failed to open ${spec.title}`,
        body: String(error),
        level: "error",
      });
      return;
    }

    if (result.code !== 0) {
      notify({
        title: `Failed to open ${spec.title}`,
        body: (result.stderr || result.stdout || "hc run failed").trim(),
        level: "error",
      });
      return;
    }

    let address = null;
    try {
      const parsed = JSON.parse(result.stdout);
      address = parsed.address ?? parsed.terminal ?? parsed.id ?? null;
    } catch {
      address = result.stdout.trim() || null;
    }

    if (!address) {
      notify({
        title: `Failed to open ${spec.title}`,
        body: "Could not determine terminal address from hc run",
        level: "error",
      });
      return;
    }

    openOverlay({
      kind: "window",
      key: spec.key,
      width: spec.width,
      height: spec.height,
      layout: {
        type: "column",
        resizable: false,
        children: [
          {
            id: `${spec.key}-bar`,
            type: "block",
            size: { px: 30 },
            content: {
              mod: "popup-titlebar",
              props: { title: spec.title, terminal: address },
            },
          },
          {
            id: `${spec.key}-term`,
            type: "block",
            content: { terminal: address },
          },
        ],
      },
    });
  }

  render() {
    this.trackFocus();
    this.trackSpaces();
    this.completePendingSwap();
    return div();
  }
}
