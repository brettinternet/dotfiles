import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultAccessFile,
  localBashIntegrityDecision,
  localDestructiveTargetDecision,
  readAccessRoots,
  registerDirectoryAccess,
  updateAccessRoots,
} from "../pi/extensions/dcg-guard";

type API = Parameters<typeof registerDirectoryAccess>[0];
type Context = Parameters<ReturnType<typeof registerDirectoryAccess>>[1];

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dcg-access-")));
  const cwd = join(base, "project");
  const outside = join(base, "other project");
  const third = join(base, "third");
  for (const path of [cwd, outside, third]) mkdirSync(path);
  const file = join(base, "access.json");
  const telemetryFile = join(base, "telemetry", "prompts.jsonl");
  const entries: ReturnType<Context["sessionManager"]["getEntries"]> = [];
  const notifications: string[] = [];
  const choices: Array<string | undefined> = [];
  const prompts: string[] = [];
  const offeredOptions: string[][] = [];
  let handler: (args: string, ctx: Context) => Promise<void>;
  let complete: NonNullable<Parameters<API["registerCommand"]>[1]["getArgumentCompletions"]>;
  let start: (_event: unknown, ctx: Context) => Promise<unknown>;
  const api: API = {
    events: { emit() {} },
    on(event, callback) {
      if (event === "session_start") start = callback;
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    registerCommand(_name, command) {
      handler = command.handler;
      complete = command.getArgumentCompletions!;
    },
  };
  let sessionId = "session-one";
  const ctx: Context = {
    cwd,
    hasUI: true,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
    ui: {
      confirm: async () => true,
      select: async (title, options) => {
        prompts.push(title);
        offeredOptions.push(options);
        return choices.shift();
      },
      notify: (message) => {
        notifications.push(message);
      },
    },
  };
  let check = registerDirectoryAccess(api, file, telemetryFile);
  void start(undefined, ctx);
  return {
    base,
    cwd,
    outside,
    third,
    file,
    telemetryFile,
    ctx,
    choices,
    prompts,
    offeredOptions,
    entries,
    notifications,
    check: (command: string) => check({ command }, ctx),
    command: (args: string) => handler(args, ctx),
    complete: (prefix: string) => complete(prefix)?.map((item) => item.value) ?? [],
    reload: () => {
      check = registerDirectoryAccess(api, file, telemetryFile);
      void start(undefined, ctx);
    },
    switchSession: () => {
      sessionId = "session-two";
    },
    dispose() {
      for (const path of [file, `${file}.pending`, telemetryFile]) if (existsSync(path)) unlinkSync(path);
      if (existsSync(join(base, "telemetry"))) rmdirSync(join(base, "telemetry"));
      for (const path of [cwd, outside, third, base]) rmdirSync(path);
    },
  };
}

describe("directory access", () => {
  test("completes actions, flags, and directory operands that round-trip through the handler", async () => {
    const f = fixture();
    const odd = join(f.cwd, 'quotes " and $dollar');
    const regularFile = join(f.cwd, "not-a-directory");
    mkdirSync(odd);
    writeFileSync(regularFile, "");
    try {
      expect(f.complete("al")).toEqual(["allow"]);
      expect(f.complete("allow --p")).toEqual(["allow --permanent"]);
      expect(f.complete("list ")).toEqual([]);
      expect(f.complete("allow --permanent --p")).toEqual([]);
      expect(f.complete("allow not-a")).toEqual([]);
      expect(f.complete("allow ../oth")).toEqual(['allow "../other project/"']);
      expect(f.complete('allow "../other pro')).toEqual(['allow "../other project/"']);
      expect(f.complete(`allow --permanent '${f.base}/oth`)).toEqual([`allow --permanent "${f.outside}/"`]);
      const [completion] = f.complete("allow quotes");
      expect(completion).toBeDefined();
      await f.command(completion);
      expect(f.notifications.at(-1)).toBe(`Allowed session access: ${odd}`);
      expect(f.complete("allow /nonexistent-dcg-completion/child")).toEqual([]);
      expect(f.complete("allow ../third extra")).toEqual([]);
      expect(existsSync(f.file)).toBe(false);
    } finally {
      unlinkSync(regularFile);
      rmdirSync(odd);
      f.dispose();
    }
  });

  test("revoke completion reads current grants in the selected scope, even after deletion", async () => {
    const f = fixture();
    try {
      await f.command(`allow "${f.outside}"`);
      await f.command(`allow --permanent "${f.third}"`);
      expect(f.complete("revoke ")).toContain(`revoke "${f.outside}"`);
      expect(f.complete("revoke ")).not.toContain(`revoke ${f.third}`);
      expect(f.complete("revoke --permanent ")).toEqual([`revoke --permanent ${f.third}`]);
      rmdirSync(f.outside);
      const [completion] = f.complete(`revoke "${f.base}/oth`);
      expect(completion).toBe(`revoke "${f.outside}"`);
      await f.command(completion);
      expect(f.complete(`revoke ${f.base}/oth`)).toEqual([]);
      f.reload();
      expect(f.complete("revoke --permanent ")).toEqual([`revoke --permanent ${f.third}`]);
      expect(f.entries).toHaveLength(2); // Completion itself never mutates grants.
    } finally {
      if (!existsSync(f.outside)) mkdirSync(f.outside);
      f.dispose();
    }
  });

  test("session commands take effect immediately, survive reload, and do not transfer to another session", async () => {
    const f = fixture();
    try {
      const command = `cd "${f.outside}" && rg needle .`;
      f.ctx.hasUI = false;
      expect((await f.check(command)).deny).toBe(true);
      f.ctx.hasUI = true;
      await f.command(`allow "${f.outside}"`);
      expect((await f.check(command)).deny).toBe(false);
      expect(existsSync(f.file)).toBe(false);
      f.reload();
      expect((await f.check(command)).deny).toBe(false);
      await f.command("list");
      expect(f.notifications.at(-1)).toContain(`Session: ${f.outside}`);
      f.switchSession();
      f.ctx.hasUI = false;
      expect((await f.check(command)).deny).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test("revocation survives reload and new grants do not erase other session roots", async () => {
    const f = fixture();
    try {
      await f.command(`allow "${f.outside}"`);
      await f.command(`allow "${f.third}"`);
      await f.command(`revoke "${f.outside}"`);
      f.reload();
      f.ctx.hasUI = false;
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(true);
      expect((await f.check(`cd "${f.third}" && ls`)).deny).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test.each(["", "--permanent "])("revocation removes a replaced directory grant (%s)", async (scope) => {
    const f = fixture();
    try {
      await f.command(`allow ${scope}"${f.outside}"`);
      rmdirSync(f.outside);
      symlinkSync(f.third, f.outside);
      f.ctx.hasUI = false;
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(true);
      f.ctx.hasUI = true;
      await f.command(`revoke ${scope}"${f.outside}"`);
      unlinkSync(f.outside);
      mkdirSync(f.outside);
      f.reload();
      f.ctx.hasUI = false;
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(true);
    } finally {
      if (statSync(f.outside).isDirectory() && realpathSync(f.outside) !== f.outside) {
        unlinkSync(f.outside);
        mkdirSync(f.outside);
      }
      f.dispose();
    }
  });

  test("once approval is limited to one call and rechecks all paths", async () => {
    const f = fixture();
    try {
      f.choices.push("Allow once", "Deny");
      expect((await f.check(`cd "${f.outside}" && cd "${f.third}" && ls`)).deny).toBe(true);
      expect(f.prompts).toHaveLength(2);
      expect(f.entries).toHaveLength(0);
      f.choices.push("Allow once");
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(false);
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(true);
      expect(f.prompts).toHaveLength(4);
    } finally {
      f.dispose();
    }
  });

  test("session approval persists; malformed and dynamic commands never become promptable", async () => {
    const f = fixture();
    try {
      f.choices.push("Allow for this session");
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(false);
      f.reload();
      expect((await f.check(`cd "${f.outside}" && rg needle .`)).deny).toBe(false);
      expect((await f.check(`cd "${f.outside}/*" && ls`)).deny).toBe(true);
      expect((await f.check(`cd "${f.outside}"`)).deny).toBe(true);
      expect(f.prompts).toHaveLength(1);
      const destructive = `cd "${f.outside}" && rm important`;
      expect((await f.check(destructive)).deny).toBe(false);
      expect(localDestructiveTargetDecision(destructive).deny).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test("interactive prompt snaps to Git repo root, supports Allow permanently, and omits permanent allow for sensitive paths", async () => {
    const f = fixture();
    const repoGit = join(f.outside, ".git");
    const subA = join(f.outside, "src");
    const subB = join(f.outside, "docs");
    mkdirSync(repoGit);
    mkdirSync(subA);
    mkdirSync(subB);
    try {
      f.choices.push("Allow permanently");
      expect((await f.check(`cd "${subA}" && ls`)).deny).toBe(false);
      expect(f.prompts[0]).toContain(`Allow directory access to ${f.outside}?`);
      expect(f.offeredOptions[0]).toContain("Allow permanently");
      expect(readAccessRoots(f.file)).toEqual([f.outside]);
      // Sibling subdirectory inside the same repo needs no second prompt.
      expect((await f.check(`cd "${subB}" && ls`)).deny).toBe(false);
      expect(f.prompts).toHaveLength(1);

      // Sensitive directory omits "Allow permanently".
      f.choices.push("Deny");
      expect((await f.check("rg needle /etc/hosts")).deny).toBe(true);
      expect(f.offeredOptions[1]).not.toContain("Allow permanently");

      // Prompt telemetry records snapped root without leaking the command, plus cancelled prompts.
      f.choices.push(undefined);
      expect((await f.check(`cd "${f.third}" && echo TOP_SECRET_TOKEN`)).deny).toBe(true);
      const rawTelemetry = readFileSync(f.telemetryFile, "utf8");
      expect(rawTelemetry).not.toContain("TOP_SECRET_TOKEN");
      const records = rawTelemetry.trim().split("\n").map((line) => JSON.parse(line));
      expect(records).toHaveLength(3);
      expect(records[0]).toMatchObject({
        session_id: "session-one",
        source: "directory-access",
        target: f.outside,
        answer: "Allow permanently",
        channel: "tui",
      });
      expect(records[2]).toMatchObject({
        source: "directory-access",
        target: f.third,
        answer: null,
        channel: "cancelled",
      });
    } finally {
      rmdirSync(subA);
      rmdirSync(subB);
      rmdirSync(repoGit);
      f.dispose();
    }
  });

  test("permanent grants and revocations are picked up by existing and new sessions", async () => {
    const f = fixture();
    try {
      await f.command(`allow --permanent "${f.outside}"`);
      expect(statSync(f.file).mode & 0o777).toBe(0o600);
      f.switchSession();
      f.ctx.hasUI = false;
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(false);
      updateAccessRoots(f.file, f.third, true);
      expect((await f.check(`cd "${f.third}" && ls`)).deny).toBe(false);
      f.ctx.hasUI = true;
      await f.command(`revoke --permanent "${f.outside}"`);
      f.ctx.hasUI = false;
      expect((await f.check(`cd "${f.outside}" && ls`)).deny).toBe(true);
      expect(readAccessRoots(f.file)).toEqual([f.third]);
    } finally {
      f.dispose();
    }
  });

  test("cancelled or headless commands do not grant access, and missing targets do not prompt", async () => {
    const f = fixture();
    try {
      f.ctx.ui.confirm = async () => false;
      await f.command(`allow "${f.outside}"`);
      f.ctx.hasUI = false;
      await f.command(`allow --permanent "${f.outside}"`);
      f.ctx.hasUI = true;
      expect((await f.check(`cd "${f.outside}/missing" && ls`)).deny).toBe(true);
      expect(f.prompts).toHaveLength(0);
      expect(f.entries).toHaveLength(0);
      expect(existsSync(f.file)).toBe(false);
    } finally {
      f.dispose();
    }
  });

  test("canonical boundaries reject siblings and symlink escapes, including missing descendants", async () => {
    const f = fixture();
    const link = join(f.outside, "escape");
    const sub = join(f.outside, "sub");
    mkdirSync(sub);
    symlinkSync(f.third, link);
    try {
      const decide = (path: string) => localBashIntegrityDecision({ command: `cd "${path}" && ls` }, f.cwd, [f.outside]);
      expect(decide(sub).deny).toBe(false);
      expect(decide(`${f.outside}-sibling`).deny).toBe(true);
      expect(decide(link).deny).toBe(true);
      expect(decide(join(link, "missing")).deny).toBe(true);
    } finally {
      unlinkSync(link);
      rmdirSync(sub);
      f.dispose();
    }
  });

  test("persistent storage fails closed for invalid data, symlinks, and concurrent writers", async () => {
    const f = fixture();
    const linked = join(f.base, "linked.json");
    try {
      writeFileSync(f.file, "not json");
      expect(() => updateAccessRoots(f.file, f.outside, true)).toThrow();
      expect(readFileSync(f.file, "utf8")).toBe("not json");
      expect(existsSync(`${f.file}.pending`)).toBe(false);
      await expect(f.check("git status")).rejects.toThrow();
      writeFileSync(f.file, JSON.stringify({ version: 1, roots: ["relative"] }));
      expect(() => readAccessRoots(f.file)).toThrow();
      writeFileSync(f.file, JSON.stringify({ version: 1, roots: [] }));
      symlinkSync(f.file, linked);
      expect(() => readAccessRoots(linked)).toThrow();
      expect(() => updateAccessRoots(linked, f.outside, true)).toThrow();
      writeFileSync(`${f.file}.pending`, "owned by another writer");
      expect(() => updateAccessRoots(f.file, f.outside, true)).toThrow();
      expect(readFileSync(`${f.file}.pending`, "utf8")).toBe("owned by another writer");
      expect(readAccessRoots(f.file)).toEqual([]);
    } finally {
      if (existsSync(linked)) unlinkSync(linked);
      f.dispose();
    }
  });

  test("defaultAccessFile honors PI_CODING_AGENT_DIR when set", () => {
    const prev = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = "/tmp/isolated-pi-agent";
      expect(defaultAccessFile()).toBe("/tmp/isolated-pi-agent/access.json");
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});
