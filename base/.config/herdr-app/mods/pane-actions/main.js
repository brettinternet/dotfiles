import { View, div } from "gpui-kit";
import { rotateTabTree } from "./rotate.js";
import {
  appHome,
  checking,
  exec,
  focused,
  hc,
  home,
  nextCommand,
  notify,
  openOverlay,
  panes,
  readTextFile,
  run,
  setShared,
  spaces,
} from "herdr";

function localId(id, machine) {
  if (!id || !machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function qualifyId(id, machine) {
  if (!id || !machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

function edgeLeaf(node, direction) {
  if (!node) return null;
  if (node.type === "block") return node.id ?? null;
  const children = node.children ?? [];
  if (children.length === 0) return null;
  if (node.type === "row" && direction === "right") {
    return edgeLeaf(children[children.length - 1], direction);
  }
  if (node.type === "column" && direction === "down") {
    return edgeLeaf(children[children.length - 1], direction);
  }
  return edgeLeaf(children[0], direction);
}

const MAX_HISTORY = 32;

function pushHistory(map, key, value) {
  if (!key || !value) return;
  const stack = map.get(key) ?? [];
  if (stack[stack.length - 1] === value) return;
  const next = stack.filter((item) => item !== value);
  next.push(value);
  if (next.length > MAX_HISTORY) next.splice(0, next.length - MAX_HISTORY);
  map.set(key, next);
}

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
    this.paneHistoryByTab = new Map();
    this.tabHistoryBySpace = new Map();
    this.lastFocused = null;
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
    if (checking()) return;
    const allPanes = panes();
    const tabOfPane = new Map(allPanes.map((p) => [p.pane, p.tab]));
    for (const [tabId, stack] of this.paneHistoryByTab.entries()) {
      const pruned = stack.filter((id) => tabOfPane.get(id) === tabId);
      if (pruned.length === 0) {
        this.paneHistoryByTab.delete(tabId);
      } else if (pruned.length !== stack.length) {
        this.paneHistoryByTab.set(tabId, pruned);
      }
    }
    const f = focused();
    if (f?.tab && f?.pane && tabOfPane.get(f.pane) === f.tab) {
      pushHistory(this.paneHistoryByTab, f.tab, f.pane);
      this.lastFocused = { tab: f.tab, pane: f.pane };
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

    for (const spaceId of this.tabHistoryBySpace.keys()) {
      if (!ids.has(spaceId)) this.tabHistoryBySpace.delete(spaceId);
    }
    if (active) {
      const visibleTabs = (active.tabs ?? []).filter((t) => !t.settled);
      const visibleIds = new Set(visibleTabs.map((t) => t.id));
      const existing = this.tabHistoryBySpace.get(active.id);
      if (existing) {
        const pruned = existing.filter((id) => visibleIds.has(id));
        if (pruned.length === 0) this.tabHistoryBySpace.delete(active.id);
        else if (pruned.length !== existing.length) {
          this.tabHistoryBySpace.set(active.id, pruned);
        }
      }
      const activeTab = visibleTabs.find((t) => t.active);
      if (activeTab) {
        pushHistory(this.tabHistoryBySpace, active.id, activeTab.id);
      }
    }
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
      case "rotate-left":
      case "rotate-right":
      case "rotate-up":
      case "rotate-down": {
        await this.rotatePane(command.slice("rotate-".length));
        break;
      }
      case "last-pane": {
        await this.focusLastPane();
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

  async readViewTabBefore(tabId) {
    try {
      const raw = await readTextFile(`${appHome()}/view.json`);
      if (!raw) return [];
      const before = JSON.parse(raw)?.tabs?.[tabId]?.before;
      return Array.isArray(before) ? before : [];
    } catch {
      return [];
    }
  }

  async focusLastPane() {
    this.trackFocus();
    this.trackSpaces();
    const f = focused();
    const active = spaces().find((s) => s.active);
    const visibleTabs = (active?.tabs ?? []).filter((t) => !t.settled);
    const tabId =
      f?.tab ?? visibleTabs.find((t) => t.active)?.id ?? null;
    if (!tabId) return;

    const tabPanes = panes().filter((p) => p.tab === tabId);
    const paneIds = new Set(tabPanes.map((p) => p.pane));
    const stack = (this.paneHistoryByTab.get(tabId) ?? []).filter((id) =>
      paneIds.has(id),
    );
    const currentPane =
      (f?.pane && paneIds.has(f.pane) ? f.pane : null) ??
      tabPanes.find((p) => p.focused)?.pane ??
      (this.lastFocused?.tab === tabId && paneIds.has(this.lastFocused.pane)
        ? this.lastFocused.pane
        : null) ??
      stack[stack.length - 1] ??
      tabPanes[0]?.pane ??
      null;

    if (tabPanes.length < 2) {
      if (active && visibleTabs.length >= 2) {
        const visibleTabIds = new Set(visibleTabs.map((t) => t.id));
        const tabStack = (this.tabHistoryBySpace.get(active.id) ?? []).filter(
          (id) => visibleTabIds.has(id),
        );
        let targetTab = null;
        for (let i = tabStack.length - 1; i >= 0; i--) {
          if (tabStack[i] !== tabId) {
            targetTab = tabStack[i];
            break;
          }
        }
        if (!targetTab) {
          targetTab = visibleTabs.find((t) => t.id !== tabId)?.id ?? null;
        }
        if (targetTab) {
          pushHistory(this.tabHistoryBySpace, active.id, tabId);
          pushHistory(this.tabHistoryBySpace, active.id, targetTab);
          run("tab.select", { id: targetTab });
          return;
        }
      }
      if (currentPane) run("pane.focus", { pane: currentPane });
      return;
    }

    let target = null;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i] !== currentPane) {
        target = stack[i];
        break;
      }
    }

    if (!target) {
      const persisted = await this.readViewTabBefore(tabId);
      for (let i = persisted.length - 1; i >= 0; i--) {
        const candidate = persisted[i];
        if (candidate !== currentPane && paneIds.has(candidate)) {
          target = candidate;
          break;
        }
      }
    }

    if (!target) {
      target = tabPanes.find((p) => p.pane !== currentPane)?.pane ?? null;
    }

    if (target) {
      if (currentPane) pushHistory(this.paneHistoryByTab, tabId, currentPane);
      pushHistory(this.paneHistoryByTab, tabId, target);
      this.lastFocused = { tab: tabId, pane: target };
      run("pane.focus", { pane: target });
    } else if (currentPane) {
      run("pane.focus", { pane: currentPane });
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

  async hcRpc(method, params) {
    try {
      const req = JSON.stringify({ id: "pa", method, params });
      const res = await exec("sh", [
        "-c",
        'PATH="$2/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; printf "%s\\n" "$1" | hc connect',
        "_",
        req,
        home(),
      ]);
      if (res.code !== 0) return null;
      const line = res.stdout.trim().split("\n")[0];
      if (!line) return null;
      return JSON.parse(line);
    } catch {
      return null;
    }
  }

  async readTabTree(tabId, machine) {
    const params = machine
      ? { name: "herdr-app", on: machine }
      : { name: "herdr-app" };
    const doc = (await this.hcRpc("doc.get", params))?.result?.value;
    const targetId = localId(tabId, machine);
    for (const space of doc?.spaces ?? []) {
      for (const tab of space.tabs ?? []) {
        if (tab.id === targetId) return tab.root ?? null;
      }
    }
    return null;
  }

  async rotatePane(direction) {
    this.trackFocus();
    const f = focused();
    const active = spaces().find((s) => s.active);
    const visibleTabs = (active?.tabs ?? []).filter((t) => !t.settled);
    const tab =
      visibleTabs.find((t) => t.id === f?.tab) ??
      visibleTabs.find((t) => t.active) ??
      null;
    if (!tab || tab.zoomed) return;

    const tabPanes = panes().filter((p) => p.tab === tab.id);
    if (tabPanes.length < 2) return;

    const paneId =
      (f?.pane && tabPanes.some((p) => p.pane === f.pane) ? f.pane : null) ??
      tabPanes.find((p) => p.focused)?.pane ??
      (this.lastFocused?.tab === tab.id &&
      tabPanes.some((p) => p.pane === this.lastFocused.pane)
        ? this.lastFocused.pane
        : null);
    if (!paneId) return;

    const space =
      spaces().find((s) => s.tabs.some((t) => t.id === tab.id)) ?? active;
    const machine = space?.machine ?? null;
    const baseParams = machine
      ? { name: "herdr-app", on: machine }
      : { name: "herdr-app" };
    const targetTabId = localId(tab.id, machine);
    const targetPaneId = localId(paneId, machine);

    for (let attempt = 0; attempt < 3; attempt++) {
      const getRes = await this.hcRpc("doc.get", baseParams);
      const doc = getRes?.result?.value;
      const version = getRes?.result?.version;
      if (!doc || typeof version !== "number") return;

      let targetTab = null;
      for (const s of doc.spaces ?? []) {
        for (const t of s.tabs ?? []) {
          if (t.id === targetTabId) {
            targetTab = t;
            break;
          }
        }
        if (targetTab) break;
      }
      if (!targetTab?.root) return;

      const nextRoot = rotateTabTree(targetTab.root, targetPaneId, direction);
      if (!nextRoot) return;

      targetTab.root = nextRoot;
      const setRes = await this.hcRpc("doc.set", {
        ...baseParams,
        value: doc,
        version,
      });
      if (setRes?.result) {
        run("pane.focus", { pane: paneId });
        return;
      }
      if (setRes?.error?.data?.kind !== "conflict") return;
    }
  }

  async readWindowSize() {
    try {
      const raw = await readTextFile(`${appHome()}/window.json`);
      if (!raw) return null;
      const bounds = JSON.parse(raw)?.bounds;
      if (
        Array.isArray(bounds) &&
        bounds.length >= 4 &&
        bounds[2] > 0 &&
        bounds[3] > 0
      ) {
        return { width: bounds[2], height: bounds[3] };
      }
    } catch {}
    return null;
  }

  async equalizePanes(cx) {
    const f = focused();
    const active = spaces().find((s) => s.active);
    const tabId =
      f?.tab ?? (active?.tabs ?? []).find((t) => !t.settled && t.active)?.id;
    if (!tabId) return;
    if (panes().filter((p) => p.tab === tabId).length < 2) return;

    const space =
      spaces().find((s) => s.tabs.some((t) => t.id === tabId)) ?? active;
    const machine = space?.machine ?? null;

    const win = await this.readWindowSize();
    const initW = win ? Math.max(400, win.width - 240) : 1400;
    const initH = win ? Math.max(300, win.height - 60) : 850;

    const calibrated = new Map();
    const prevState = new Map();

    for (let pass = 0; pass < 5; pass++) {
      const root = await this.readTabTree(tabId, machine);
      if (!root) return;

      const moves = [];

      const visit = (node, estW, estH) => {
        if (!node) return;
        const isRow = node.type === "row";
        const isCol = node.type === "column";
        if (!isRow && !isCol) return;

        const children = node.children ?? [];
        const n = children.length;
        if (n < 2) {
          if (n === 1) visit(children[0], estW, estH);
          return;
        }

        const weights = children.map((c) => {
          const w = c.size?.weight;
          return typeof w === "number" && w > 0 ? w : 1;
        });
        const total = weights.reduce((a, b) => a + b, 0);
        if (total <= 0) return;

        const shares = weights.map((w) => w / total);
        const cum = [];
        let acc = 0;
        for (let i = 0; i < n - 1; i++) {
          acc += shares[i];
          cum.push(acc);
        }

        const nid = node.id;
        const prev = prevState.get(nid);
        if (prev && prev.cum.length === cum.length) {
          const estimates = [];
          for (const [i, signedPx] of prev.sent.entries()) {
            const delta = cum[i] - prev.cum[i];
            if (
              Math.abs(signedPx) >= 10 &&
              Math.abs(delta) >= 0.01 &&
              delta * signedPx > 0
            ) {
              const est = Math.abs(signedPx) / Math.abs(delta);
              if (est >= 100 && est <= 20000) estimates.push(est);
            }
          }
          if (estimates.length > 0) {
            calibrated.set(nid, Math.min(...estimates));
          }
        }

        const containerPx = calibrated.get(nid) ?? (isRow ? estW : estH);
        const diffs = cum.map((c, i) => (i + 1) / n - c);
        const maxErr = Math.max(...diffs.map(Math.abs));

        if (maxErr >= 0.002) {
          const negDir = isRow ? "left" : "up";
          const posDir = isRow ? "right" : "down";
          const scale = calibrated.has(nid) ? 1 : 0.7;
          const sent = new Map();

          // Shrink left/top panes left-to-right so released space flows forward.
          for (let i = 0; i < n - 1; i++) {
            if (diffs[i] < -0.001) {
              const px = Math.max(
                1,
                Math.round(Math.abs(diffs[i]) * containerPx * scale),
              );
              const pane = edgeLeaf(children[i + 1], negDir);
              if (pane) {
                moves.push({
                  pane: qualifyId(pane, machine),
                  direction: negDir,
                  px,
                });
                sent.set(i, -px);
              }
            }
          }

          // Shrink right/bottom panes right-to-left so released space flows backward.
          for (let i = n - 2; i >= 0; i--) {
            if (diffs[i] > 0.001) {
              const px = Math.max(
                1,
                Math.round(Math.abs(diffs[i]) * containerPx * scale),
              );
              const pane = edgeLeaf(children[i], posDir);
              if (pane) {
                moves.push({
                  pane: qualifyId(pane, machine),
                  direction: posDir,
                  px,
                });
                sent.set(i, px);
              }
            }
          }

          prevState.set(nid, { cum, sent });
        } else {
          prevState.delete(nid);
        }

        for (let i = 0; i < n; i++) {
          const cw = isRow ? containerPx * shares[i] : estW;
          const ch = isRow ? estH : containerPx * shares[i];
          visit(children[i], cw, ch);
        }
      };

      visit(root, initW, initH);
      if (moves.length === 0) break;

      for (const move of moves) {
        run("pane.resize", move);
        await cx.sleep(25);
      }
      await cx.sleep(40);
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
