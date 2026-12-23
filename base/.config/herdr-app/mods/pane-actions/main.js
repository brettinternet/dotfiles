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

  async handleCommand(command, cx) {
    switch (command) {
      case "focus-last-tab": {
        const active = spaces().find((s) => s.active);
        const visibleTabs = (active?.tabs ?? []).filter((t) => !t.settled);
        const last = visibleTabs[visibleTabs.length - 1];
        if (last) run("tab.select", { id: last.id });
        break;
      }
      case "focus-last-space": {
        const list = spaces();
        const last = list[list.length - 1];
        if (last) run("space.select", { id: last.id });
        break;
      }
      case "close-pane": {
        const f = focused();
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
      case "last-pane": {
        const f = focused();
        if (!f?.tab) break;
        const entry = this.tabFocus.get(f.tab);
        const target = entry?.previous;
        if (!target || target === f.pane) break;
        if (panes().some((p) => p.pane === target && p.tab === f.tab)) {
          run("pane.focus", { pane: target });
        }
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
        const spec = POPUPS[command];
        if (spec) await this.openPopup(spec);
        break;
      }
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
    run("pane.focus", { terminal: address });
  }

  render() {
    this.trackFocus();
    this.completePendingSwap();
    return div();
  }
}
