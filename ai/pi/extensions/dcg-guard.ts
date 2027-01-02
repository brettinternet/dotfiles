// dotfiles-dcg-shell-guard
import { spawn } from "node:child_process";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifySnapshotGitClause,
  createGitSnapshotsForPlans,
  formatSnapshotNote,
  pruneOldSnapshots,
  SNAPSHOT_GIT_RULES,
  type SnapshotPlan,
  type SnapshotRecord,
} from "./git-snapshots.ts";
type ApprovalContext = {
  hasUI: boolean;
  ui: { confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean> };
};

type ToolCallContext = ApprovalContext & {
  cwd: string;
  sessionManager: {
    getSessionId(): string;
    getEntries(): Array<{ type: string; customType?: string; data?: unknown }>;
  };
  ui: ApprovalContext["ui"] & {
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    notify(message: string, type?: "info" | "error"): void;
  };
};

type ApprovalEvents = {
  emit(event: string, value: unknown): void;
};

export type PromptChannel = "tui" | "remote" | "autopilot" | "cancelled";

export type PromptTelemetryRecord = {
  ts: string;
  session_id: string;
  profile: string;
  cwd: string;
  source: string;
  target: string;
  options: string[];
  answer: string | null;
  latency_ms: number;
  channel: PromptChannel;
};

export function defaultTelemetryFile(): string {
  const override = process.env.PI_DCG_TELEMETRY_FILE?.trim();
  return override || join(homedir(), ".local/state/pi-dcg/prompts.jsonl");
}

function currentSandboxProfile(): string {
  const raw = process.env.PI_SANDBOX_PROFILE?.trim();
  return raw || "unsandboxed";
}

export function appendPromptTelemetry(
  record: PromptTelemetryRecord,
  file = defaultTelemetryFile(),
): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) return;
    const fd = openSync(file, "a", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Telemetry is best-effort and must never break or block the command guard.
  }
}

export function safeCommandTarget(command: string): string {
  const firstClause = splitShellSequence(command, true)?.[0] ?? command.split(/[\n;|&]/, 1)[0] ?? "";
  const unwrapped = unwrapShellClause(firstClause);
  const parsed = shellWords(unwrapped, true, true);
  const words = parsed && parsed.length > 0 ? commandWords(parsed) : unwrapped.trim().split(/\s+/);
  const rawExe = words[0];
  if (!rawExe || ASSIGNMENT.test(rawExe)) return "";
  const exe = basename(rawExe);
  if (!/^[A-Za-z0-9._-]+$/.test(exe)) return "";
  if (exe === "git" || exe === "gh") {
    const valuedFlags = exe === "git"
      ? ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]
      : ["-R", "--repo"];
    const sub = skipOptions(words, valuedFlags)[0];
    if (sub && /^[a-z][a-z0-9-]*$/.test(sub)) return `${exe} ${sub}`;
  }
  return exe;
}

type PromptRaceResult<T> = {
  value: T;
  channel: PromptChannel;
  latencyMs: number;
};

async function raceRemotePrompt<T>(
  events: ApprovalEvents | undefined,
  header: string,
  question: string,
  options: Array<{ label: string; description: string }>,
  runLocal: (signal: AbortSignal) => Promise<T>,
  mapRemote: (selected: string[]) => T | undefined,
  approval?: Record<string, string>,
): Promise<PromptRaceResult<T>> {
  const startedAt = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  if (!events) {
    const value = await runLocal(new AbortController().signal);
    return { value, channel: value === undefined ? "cancelled" : "tui", latencyMs: elapsed() };
  }
  const toolCallId = `dcg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const localAbort = new AbortController();
  const brokerAbort = new AbortController();
  let remoteWinner: { value: T; autopilot: boolean } | undefined;

  events.emit("ask-user-question:open", {
    toolCallId,
    questions: [{ header, question, options, multiSelect: false, allowText: false }],
    ...(approval ? { approval } : {}),
    signal: brokerAbort.signal,
    resolveRemote: (result: {
      cancelled?: boolean;
      autopilot?: boolean;
      resolvedBy?: string;
      answers?: Array<{ selected?: string[] }>;
    }) => {
      if (remoteWinner || brokerAbort.signal.aborted || result?.cancelled) return false;
      const selected = result?.answers?.[0]?.selected ?? [];
      const mapped = mapRemote(selected);
      if (mapped === undefined) return false;
      remoteWinner = {
        value: mapped,
        autopilot: Boolean(result?.autopilot || result?.resolvedBy === "autopilot"),
      };
      localAbort.abort();
      return true;
    },
  });

  try {
    if (remoteWinner) {
      return {
        value: remoteWinner.value,
        channel: remoteWinner.autopilot ? "autopilot" : "remote",
        latencyMs: elapsed(),
      };
    }
    const localValue = await runLocal(localAbort.signal);
    if (remoteWinner) {
      return {
        value: remoteWinner.value,
        channel: remoteWinner.autopilot ? "autopilot" : "remote",
        latencyMs: elapsed(),
      };
    }
    return {
      value: localValue,
      channel: localValue === undefined ? "cancelled" : "tui",
      latencyMs: elapsed(),
    };
  } finally {
    brokerAbort.abort();
    events.emit("ask-user-question:close", {
      toolCallId,
      resolvedBy: remoteWinner ? "remote" : "local",
    });
  }
}

type ExtensionAPI = {
  events: ApprovalEvents;
  appendEntry(customType: string, data: unknown): void;
  registerCommand(
    name: string,
    command: {
      description: string;
      getArgumentCompletions?(prefix: string): Array<{ value: string; label: string }> | null;
      handler(args: string, ctx: ToolCallContext): Promise<void>;
    },
  ): void;
  on(event: "session_start", handler: (_event: unknown, ctx: ToolCallContext) => Promise<void>): void;
  on(
    event: "tool_call",
    handler: (
      event: { toolCallId?: string; toolName: string; input?: Record<string, unknown> },
      ctx: ToolCallContext,
    ) => Promise<{ block: true; reason: string } | undefined>,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: {
        toolCallId?: string;
        toolName: string;
        content: Array<{ type: string; text?: string }>;
      },
      ctx: ToolCallContext,
    ) => Promise<{ content?: Array<{ type: string; text?: string }> } | undefined>,
  ): void;
};

const DEFAULT_MISE_DCG = join(
  homedir(),
  ".local/share/mise/installs/github-dicklesworthstone-destructive-command-guard/latest/dcg",
);
function dcgBin(): string {
  return process.env.DCG_BIN ?? (existsSync(DEFAULT_MISE_DCG) ? DEFAULT_MISE_DCG : "dcg");
}
const REPO_SANDBOXED_DCG_CONFIG = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../dcg/sandboxed.toml",
);
export function dcgConfigPathForProfile(profile: string, home = homedir()): string | undefined {
  if (profile !== "worker" && profile !== "dev") return undefined;
  const userPath = join(home, ".config/dcg/sandboxed.toml");
  if (existsSync(userPath)) return userPath;
  if (existsSync(REPO_SANDBOXED_DCG_CONFIG)) return REPO_SANDBOXED_DCG_CONFIG;
  return undefined;
}
const UNAVAILABLE = { deny: true, reason: "Blocked because the dcg safety guard is unavailable." };
const ALLOW = { deny: false, reason: "" };

type Decision = {
  deny: boolean;
  reason: string;
  ruleId?: string;
  source?: string;
  explanation?: string;
  severity?: string;
  accessPath?: string;
  snapshotRefs?: readonly SnapshotRecord[];
};

const GIT_COMMAND =
  /^\s*(?:(?:then|do|else)\s+)?(?:rtk\s+)?git((?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))*)\s+([a-z-]+)(?:\s+([^;&|\n]*))?\s*$/;
const GIT_DIRECTORY_OPTION = /(?:^|\s)-C\s+("[^"]*"|'[^']*'|\S+)/g;
const DELETE_OPTION = /(?:^|\s)(?:-d|-D|--delete)(?:\s|$)/;
const FORCE_BRANCH_UPDATE = /^(?:-f|--force)\s+(\S+)(?:\s+\S+)?$/;
const EXEMPTED_GIT_RULES = new Set([
  "core.git:branch-force-delete",
  "core.git:restore-worktree",
  "core.git:checkout-discard",
  "core.git:checkout-ref-discard",
  "core.git:reset-hard",
]);
const WORKTREE_LIFECYCLE_COMMAND = /\b(?:wt\s+remove|git\s+worktree\s+remove|worklease\s+release)\b/;
const HEREDOC = /<<-?\s*(?:'[^'\n]+'|"[^"\n]+"|[A-Za-z_][A-Za-z0-9_]*)/;
const BRANCH_OWNERSHIP_GUIDANCE =
  "Ownership could not be verified. For a Worktrunk-managed checkout, verify it with the session creation receipt and `wt list --format=json`, then run `wt remove <branch> --foreground --format=json` from a surviving checkout.";
const HEREDOC_GUIDANCE =
  "Ownership exemptions are not evaluated for commands containing heredocs. Run Git cleanup separately. For fixture or documentation data, use the `edit` or `write` tool and run validation separately.";

export type GitOwnership = {
  managedRoots: Map<string, string>;
  repoRoots: Map<string, string>;
  managedBranches: Set<string>;
  protectedBranches: Set<string>;
};

type CommandSequence = { clauses: Array<{ command: string; cwd: string }>; valid: boolean };
type Quote = "single" | "double" | "ansi";
type GitCommand = { subcommand: string; arguments: string; cwd: string };
type GitCheckout = { branch?: string; gitDir: string; repoKey: string; root: string };

function findSubstitutionEnd(command: string, start: number, kind: "paren" | "backtick"): number {
  let depth = 1;
  let quote: Quote | undefined;
  let escaped = false;
  for (let index = start; index < command.length; index += 1) {
    const ch = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "single") {
      escaped = true;
      continue;
    }
    if (kind === "backtick") {
      if (ch === "`") return index;
      continue;
    }
    if (quote) {
      if ((quote === "double" && ch === '"') || ((quote === "single" || quote === "ansi") && ch === "'")) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"') quote = "double";
    else if (ch === "'") quote = index > 0 && command[index - 1] === "$" ? "ansi" : "single";
    else if (ch === "(") depth += 1;
    else if (ch === ")" && (depth -= 1) === 0) return index;
  }
  return -1;
}

function splitShellSequence(
  command: string,
  allowPipes = false,
  substitutions?: string[],
): string[] | undefined {
  const clauses: string[] = [];
  let start = 0;
  let quote: Quote | undefined;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "single") {
      escaped = true;
      continue;
    }
    if (quote) {
      if ((quote === "double" && ch === '"') || ((quote === "single" || quote === "ansi") && ch === "'")) {
        quote = undefined;
        continue;
      }
      if (quote === "single") continue;
    } else if (ch === '"') {
      quote = "double";
      continue;
    } else if (ch === "'") {
      quote = index > 0 && command[index - 1] === "$" ? "ansi" : "single";
      continue;
    }

    if (ch === "`" || (ch === "$" && command[index + 1] === "(")) {
      if (!substitutions) return undefined;
      const isBacktick = ch === "`";
      const innerStart = isBacktick ? index + 1 : index + 2;
      const end = findSubstitutionEnd(command, innerStart, isBacktick ? "backtick" : "paren");
      if (end === -1) return undefined;
      if (isBacktick || command[innerStart] !== "(") substitutions.push(command.slice(innerStart, end));
      index = end;
      continue;
    }
    if (quote) continue;
    if (ch === "|" && !allowPipes && !substitutions) return undefined;

    const separatorLength =
      ch === "&"
        ? command[index + 1] === "&"
          ? 2
          : command[index + 1] === ">"
            ? 0
            : allowPipes
              ? 1
              : 0
        : ch === "|"
          ? command[index + 1] === "|"
            ? 2
            : allowPipes
              ? command[index + 1] === "&"
                ? 2
                : 1
              : 0
          : ch === ";" || ch === "\n"
            ? 1
            : 0;
    if (!separatorLength) continue;

    clauses.push(command.slice(start, index).trim());
    index += separatorLength - 1;
    start = index + 1;
  }

  if (quote || escaped) return undefined;
  clauses.push(command.slice(start).trim());
  return clauses.filter(Boolean);
}

function unquote(value: string): string {
  const first = value[0];
  return (first === '"' || first === "'") && value.at(-1) === first ? value.slice(1, -1) : value;
}

function parseGitCommand(command: string, cwd: string): GitCommand | undefined {
  const match = command.match(GIT_COMMAND);
  if (!match) return undefined;

  let gitCwd = cwd;
  for (const directoryMatch of match[1].matchAll(GIT_DIRECTORY_OPTION)) {
    if (directoryMatch[1].startsWith("~") || DYNAMIC_PATH.test(directoryMatch[1])) return undefined;
    gitCwd = resolve(gitCwd, unquote(directoryMatch[1]));
  }
  return { cwd: gitCwd, subcommand: match[2], arguments: match[3] ?? "" };
}

function branchKey(repoKey: string, branch: string): string {
  return `${repoKey}\0${unquote(branch)}`;
}

function deletedBranches(arguments_: string): string[] | undefined {
  if (VARIABLE_REFERENCE.test(arguments_)) return undefined;
  const words = shellWords(arguments_);
  if (!words) return undefined;

  let optionsEnded = false;
  const branches: string[] = [];
  for (const word of words) {
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
    } else if (!optionsEnded && ["-d", "-D", "--delete", "-q", "--quiet"].includes(word)) {
      continue;
    } else if (!optionsEnded && word.startsWith("-")) {
      return undefined;
    } else {
      branches.push(word);
    }
  }
  return branches.length > 0 ? branches : undefined;
}

function targetsManagedBranch(git: GitCommand, repoKey: string, ownership: GitOwnership): boolean {
  const forcedBranch = git.arguments.match(FORCE_BRANCH_UPDATE)?.[1];
  if (forcedBranch && !VARIABLE_REFERENCE.test(git.arguments)) {
    const key = branchKey(repoKey, forcedBranch);
    return ownership.managedBranches.has(key) && !ownership.protectedBranches.has(key);
  }

  const branches = DELETE_OPTION.test(git.arguments) ? deletedBranches(git.arguments) : undefined;
  return Boolean(
    branches?.every((branch) => {
      const key = branchKey(repoKey, branch);
      return ownership.managedBranches.has(key) && !ownership.protectedBranches.has(key);
    }),
  );
}

async function isOwnedCleanup(
  command: string,
  cwd: string,
  ownership: GitOwnership,
  resolveCheckout: (path: string) => Promise<{ branch?: string; repoKey: string; root: string } | undefined>,
): Promise<boolean> {
  const git = parseGitCommand(command, cwd);
  if (!git || !["branch", "restore", "checkout", "reset"].includes(git.subcommand)) return false;
  const checkout = await resolveCheckout(git.cwd);
  if (!checkout) return false;
  if (git.subcommand === "branch") return targetsManagedBranch(git, checkout.repoKey, ownership);
  if (ownership.managedRoots.get(checkout.root) !== checkout.repoKey) return false;
  if (checkout.branch && ownership.protectedBranches.has(branchKey(checkout.repoKey, checkout.branch))) return false;

  if (git.subcommand === "restore") return true;
  if (git.subcommand === "checkout") {
    if (VARIABLE_REFERENCE.test(git.arguments)) return false;
    return /^(?:(?:[^-\s]\S*)\s+)?--\s+\S/.test(git.arguments);
  }
  return git.subcommand === "reset" && /^--hard(?:\s+\S+)?$/.test(git.arguments);
}

function parseCommandSequence(command: string, cwd: string): CommandSequence {
  if (HEREDOC.test(command)) return { clauses: [], valid: false };
  const commands = splitShellSequence(command, true);
  if (!commands) return { clauses: [], valid: false };

  const clauses: Array<{ command: string; cwd: string }> = [];
  let effectiveCwd = cwd;
  for (const clause of commands) {
    const words = shellWords(clause);
    const executable = words ? commandWords(words)[0] : undefined;
    if (
      ["pushd", "popd", "source", ".", "eval"].includes(executable ?? "") ||
      (words?.includes("cd") && executable !== "cd") ||
      /(?:^|\s)(?:function\s+|[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{|[{}()])(?:\s|$)/.test(clause)
    ) {
      return { clauses: [], valid: false };
    }

    const directoryChange = clause.match(/^cd\s+("[^"]*"|'[^']*'|\S+)$/);
    clauses.push({ command: clause, cwd: effectiveCwd });
    if (
      executable === "cd" &&
      (!directoryChange || directoryChange[1].startsWith("~") || DYNAMIC_PATH.test(directoryChange[1]))
    ) {
      return { clauses: [], valid: false };
    }
    if (directoryChange) effectiveCwd = resolve(effectiveCwd, unquote(directoryChange[1]));
  }
  return { clauses, valid: true };
}

const VARIABLE_REFERENCE = /(^|[^\\])\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]+\}|[0-9@*#?!$(-])/;
const RM_COMMAND =
  /(?:^|[|&(]\s*)(?:(?:command|builtin|sudo)\s+)*(?:\/[^\s]+\/)?rm\b|\bfind\b[^\n]*-exec\s+(?:\/[^\s]+\/)?rm\b|\bxargs\b[^\n]*(?:\/[^\s]+\/)?rm\b/;
const DELETE_COMMAND =
  /(?:^|[|&(]\s*)(?:(?:command|builtin|sudo)\s+)*(?:\/[^\s]+\/)?(?:rm|trash)\b|\bfind\b[^\n]*(?:-delete|-exec\s+(?:\/[^\s]+\/)?(?:rm|trash)\b)|\bxargs\b[^\n]*(?:\/[^\s]+\/)?(?:rm|trash)\b/;
const SHELL_CONTROL_PREFIX = /^(?:if|elif|then|else|do|while|until|!|time)\s+/;
const SHELL_CONTROL_CLOSERS = new Set(["fi", "done", "esac", "else", "then", "do", "{", "}", "(", ")"]);
const INLINE_SHELL_RUNNERS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh"]);
const PATH_SCOPED_SEARCH_COMMANDS = new Set(["grep", "rg"]);
type SearchOptionSpec = { values: Set<string>; patterns: Set<string>; files: Set<string> };
const SEARCH_OPTION_SPECS: Record<string, SearchOptionSpec> = {
  rg: {
    values: new Set([
      "-A",
      "-B",
      "-C",
      "-E",
      "-e",
      "-f",
      "-g",
      "-j",
      "-M",
      "-m",
      "-r",
      "-t",
      "-T",
      "--after-context",
      "--before-context",
      "--context",
      "--encoding",
      "--file",
      "--glob",
      "--iglob",
      "--max-columns",
      "--max-count",
      "--max-depth",
      "--path-separator",
      "--pre",
      "--pre-glob",
      "--regexp",
      "--replace",
      "--sort",
      "--sortr",
      "--threads",
      "--type",
      "--type-add",
      "--type-clear",
    ]),
    patterns: new Set(["-e", "-f", "--file", "--regexp"]),
    files: new Set(["-f", "--file"]),
  },
  grep: {
    values: new Set([
      "-A",
      "-B",
      "-C",
      "-D",
      "-d",
      "-e",
      "-f",
      "-m",
      "--after-context",
      "--before-context",
      "--binary-files",
      "--color",
      "--context",
      "--devices",
      "--directories",
      "--exclude",
      "--exclude-dir",
      "--exclude-from",
      "--file",
      "--include",
      "--label",
      "--max-count",
      "--regexp",
    ]),
    patterns: new Set(["-e", "-f", "--file", "--regexp"]),
    files: new Set(["-f", "--exclude-from", "--file"]),
  },
};
const BASH_ARGUMENT_KEYS = new Set(["command", "timeout"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DYNAMIC_PATH = /(^|[^\\])\$|[*?\[{]/;

function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

function shellWords(
  command: string,
  ignoreNullRedirections = false,
  allowSubstitutions = false,
): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let wordStart = 0;
  let quote: Quote | undefined;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) {
      word += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "single") {
      escaped = true;
      continue;
    }
    if (quote) {
      const closesDouble = quote === "double" && character === '"';
      const closesSingle = (quote === "single" || quote === "ansi") && character === "'";
      if (closesDouble || closesSingle) quote = undefined;
      else if (
        !allowSubstitutions &&
        quote !== "single" &&
        (character === "`" || (character === "$" && command[index + 1] === "("))
      ) {
        return undefined;
      } else {
        word += character;
      }
      continue;
    }
    if (character === '"') {
      quote = "double";
      continue;
    }
    if (character === "'") {
      quote = index > 0 && command[index - 1] === "$" ? "ansi" : "single";
      continue;
    }
    if (ignoreNullRedirections && /[<>]/.test(character) && !/[<>]/.test(command[index - 1] ?? "")) {
      const redirection = command.slice(index).match(/^(?:>>|>\||<>|>|<)[ \t]*(?:\/dev\/null|"\/dev\/null"|'\/dev\/null')(?=$|[\s;&|<>])/);
      if (redirection) {
        // Only unquoted digits immediately before the operator are an FD.
        if (word && !/^\d+$/.test(command.slice(wordStart, index))) words.push(word);
        word = "";
        index += redirection[0].length - 1;
        wordStart = index + 1;
        continue;
      }
    }
    if (/\s/.test(character)) {
      if (word) words.push(word);
      word = "";
      wordStart = index + 1;
      continue;
    }
    if (character === "`" || (character === "$" && command[index + 1] === "(")) {
      if (!allowSubstitutions) return undefined;
      const isBacktick = character === "`";
      const end = findSubstitutionEnd(command, isBacktick ? index + 1 : index + 2, isBacktick ? "backtick" : "paren");
      if (end === -1) return undefined;
      word += command.slice(index, end + 1);
      index = end;
      continue;
    }
    word += character;
  }

  if (quote || escaped) return undefined;
  if (word) words.push(word);
  return words;
}

function scanOutsideSingleQuotes(
  text: string,
  visit: (ch: string, next: string | undefined, quote: Quote | undefined) => boolean | void,
): void {
  let quote: Quote | undefined;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "single") {
      escaped = true;
      continue;
    }
    if (quote) {
      if ((quote === "double" && ch === '"') || ((quote === "single" || quote === "ansi") && ch === "'")) {
        quote = undefined;
      } else if (quote === "double" && visit(ch, text[index + 1], quote) === true) {
        return;
      }
      continue;
    }
    if (ch === '"') quote = "double";
    else if (ch === "'") quote = index > 0 && text[index - 1] === "$" ? "ansi" : "single";
    else if (visit(ch, text[index + 1], undefined) === true) return;
  }
}

function countUnquoted(text: string, open: string, close: string): number {
  let balance = 0;
  scanOutsideSingleQuotes(text, (ch, _next, quote) => {
    if (quote) return;
    if (ch === open) balance += 1;
    else if (ch === close) balance -= 1;
  });
  return balance;
}

function unwrapShellClause(raw: string): string {
  let clause = raw.trim();
  for (;;) {
    const prev = clause;
    // Strip function declarations like `fn() { body` or `function fn { body`
    clause = clause.replace(/^(?:function\s+)?[A-Za-z_][A-Za-z0-9_]*\s*(?:\(\s*\))?\s*\{\s*/, "");
    // Strip leading/trailing group/subshell delimiters
    if (clause.startsWith("(") || clause.startsWith("{")) clause = clause.slice(1).trimStart();
    if (clause.endsWith(")") && countUnquoted(clause, "(", ")") < 0) clause = clause.slice(0, -1).trimEnd();
    if (clause.endsWith("}") && countUnquoted(clause, "{", "}") < 0) clause = clause.slice(0, -1).trimEnd();
    // Strip leading shell control keywords
    clause = clause.replace(SHELL_CONTROL_PREFIX, "");
    if (clause === prev) break;
  }
  return clause;
}

function inlineShellScript(executable: string, words: string[]): string | undefined {
  if (executable === "eval") return words.slice(1).join(" ");
  if (!INLINE_SHELL_RUNNERS.has(executable)) return undefined;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--") break;
    if (/^-[^-]*c$/.test(word)) return words[index + 1];
    if (!word.startsWith("-")) break;
  }
  return undefined;
}

function commandWords(words: string[]): string[] {
  let index = 0;
  while (ASSIGNMENT.test(words[index] ?? "")) index += 1;
  if (words[index] === "command" || words[index] === "builtin") index += 1;
  if (words[index] === "env") {
    index += 1;
    while ((words[index] ?? "").startsWith("-") || ASSIGNMENT.test(words[index] ?? "")) index += 1;
  }
  return words.slice(index);
}

function searchPathOperands(executable: string, words: string[]): string[] {
  const spec = SEARCH_OPTION_SPECS[executable];
  const positional: string[] = [];
  const optionFiles: string[] = [];
  let patternFromOption = false;
  let filesMode = false;
  let optionsEnded = false;

  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-")) {
      const equals = word.indexOf("=");
      const option = equals === -1 ? word : word.slice(0, equals);
      const isShort = !word.startsWith("--");
      const shortOption = isShort && word.length > 2 ? word.slice(0, 2) : option;
      const matchedOption = spec.values.has(option)
        ? option
        : isShort && spec.values.has(shortOption)
          ? shortOption
          : undefined;
      if (!matchedOption) {
        if (option === "--files") filesMode = true;
        continue;
      }
      if (spec.patterns.has(matchedOption)) patternFromOption = true;
      let value = equals === -1 ? undefined : word.slice(equals + 1);
      if (value === undefined && isShort && shortOption === matchedOption && word.length > 2) value = word.slice(2);
      if (value === undefined) value = words[++index];
      if (value !== undefined && spec.files.has(matchedOption)) optionFiles.push(value);
      continue;
    }
    positional.push(word);
  }

  const pathOperands = patternFromOption || filesMode ? positional : positional.slice(1);
  return [...optionFiles, ...pathOperands];
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
}

function isWithinRoot(path: string, root: string): boolean {
  const child = canonicalPath(path);
  const parent = canonicalPath(root);
  const relation = relative(parent, child);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function sensitiveRoots(home = homedir()): string[] {
  const roots = [
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, ".aws"),
    join(home, ".config", "sops"),
    join(home, ".kube"),
    join(home, ".netrc"),
    "/etc",
  ];
  return [...new Set(roots.map((root) => canonicalPath(root)))];
}

const SENSITIVE_PATH_HINT =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc)(?:\/|$)|(?:^|\/)\.config\/sops(?:\/|$)|^\/(?:private\/)?etc(?:\/|$)/;

export function isSensitivePath(path: string, home = homedir()): boolean {
  const expanded = expandHome(path, home);
  if (SENSITIVE_PATH_HINT.test(expanded)) return true;
  const staticPrefix = expanded.replace(/[*?\[{].*$/, "");
  if (!staticPrefix || /(^|[^\\])\$/.test(staticPrefix)) return false;
  const target = resolve(staticPrefix);
  return sensitiveRoots(home).some((root) => isWithinRoot(target, root));
}

export function grantRootForPath(target: string, home = homedir()): string {
  const canonicalTarget = canonicalPath(target);
  const dir = existsSync(canonicalTarget) && statSync(canonicalTarget).isDirectory()
    ? canonicalTarget
    : dirname(canonicalTarget);
  if (isSensitivePath(dir, home)) return dir;

  const canonicalHome = canonicalPath(home);
  let cursor = dir;
  for (;;) {
    if (cursor === canonicalHome || cursor === dirname(cursor)) return dir;
    if (existsSync(join(cursor, ".git"))) return cursor;
    cursor = dirname(cursor);
  }
}

function inspectBashCommand(
  command: string,
  cwd: string,
  permitted: (path: string) => boolean,
  home: string,
  depth = 0,
): Decision {
  if (depth > 4) {
    return { deny: true, reason: "Blocked overly nested shell command." };
  }
  const substitutions: string[] = [];
  const clauses = splitShellSequence(command, true, substitutions);
  if (!clauses) {
    return { deny: true, reason: "Blocked Bash command containing malformed shell syntax." };
  }

  for (const substitution of substitutions) {
    const nested = inspectBashCommand(substitution, cwd, permitted, home, depth + 1);
    if (nested.deny) return nested;
  }

  let effectiveCwd = cwd;
  for (const rawClause of clauses) {
    const clause = unwrapShellClause(rawClause);
    if (!clause || SHELL_CONTROL_CLOSERS.has(clause)) continue;

    const parsedWords = shellWords(clause, true, true);
    if (!parsedWords || parsedWords.length === 0) continue;
    const words = commandWords(parsedWords);
    const first = words[0];
    if (!first) continue;

    if (first.includes("$(") || first.includes("`")) {
      return { deny: true, reason: "Blocked dynamic command substitution in command position." };
    }

    const executable = first.split("/").at(-1);
    if (!executable || SHELL_CONTROL_CLOSERS.has(executable)) continue;

    const inlineScript = inlineShellScript(executable, words);
    if (inlineScript) {
      const nested = inspectBashCommand(inlineScript, effectiveCwd, permitted, home, depth + 1);
      if (nested.deny) return nested;
      continue;
    }

    if (executable === "cd") {
      if (depth === 0 && clauses.length === 1) {
        return { deny: true, reason: "Blocked command-only `cd`; Bash calls do not preserve directory changes." };
      }
      const operands = words.slice(1).filter((word) => word !== "--");
      if (operands.length !== 1) {
        return { deny: true, reason: "Blocked `cd` with a missing or ambiguous target." };
      }
      const expanded = expandHome(operands[0], home);
      if (DYNAMIC_PATH.test(expanded)) {
        return { deny: true, reason: `Blocked dynamic cd path: ${operands[0]}.` };
      }
      const target = resolve(effectiveCwd, expanded);
      if (!permitted(target)) {
        return { deny: true, reason: `Blocked \`cd\` outside the session root: ${operands[0]}.`, accessPath: target };
      }
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return { deny: true, reason: `Blocked \`cd\` to a nonexistent directory: ${operands[0]}.` };
      }
      effectiveCwd = target;
      continue;
    }

    if (!PATH_SCOPED_SEARCH_COMMANDS.has(executable)) continue;
    for (const word of searchPathOperands(executable, words)) {
      const expanded = expandHome(word, home);
      if (DYNAMIC_PATH.test(expanded)) {
        if (isSensitivePath(expanded, home)) {
          return { deny: true, reason: `Blocked dynamic ${executable} path targeting sensitive directory: ${word}.` };
        }
        continue;
      }
      const target = resolve(effectiveCwd, expanded);
      if (!isSensitivePath(target, home)) continue;
      if (!permitted(target)) {
        return { deny: true, reason: `Blocked ${executable} path targeting sensitive directory: ${word}.`, accessPath: target };
      }
    }
  }

  return ALLOW;
}

export function localBashIntegrityDecision(
  input: unknown,
  cwd: string,
  allowedRoots: readonly string[] = [],
  home = homedir(),
): Decision {
  const permitted = (path: string) =>
    isWithinRoot(path, cwd) || allowedRoots.some(
      (root) => isAbsolute(root) && canonicalPath(root) === root && isWithinRoot(path, root),
    );
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { deny: true, reason: "Blocked malformed Bash arguments." };
  }

  const arguments_ = input as Record<string, unknown>;
  const unknownKeys = Object.keys(arguments_).filter((key) => !BASH_ARGUMENT_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return { deny: true, reason: `Blocked unknown Bash argument keys: ${unknownKeys.join(", ")}.` };
  }
  if (typeof arguments_.command !== "string" || !arguments_.command.trim()) {
    return { deny: true, reason: "Blocked Bash call without a non-empty command." };
  }

  return inspectBashCommand(arguments_.command, cwd, permitted, home);
}

function skipOptions(words: string[], valuedFlags: readonly string[]): string[] {
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word === "--") return words.slice(index + 1);
    if (valuedFlags.includes(word)) index += 2;
    else if (word.startsWith("-")) index += 1;
    else break;
  }
  return words.slice(index);
}

function findDeletionAction(words: string[]): "rm" | "trash" | "delete" | undefined {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === "-delete") return "delete";
    if (word === "-exec" || word === "-execdir") {
      const target = words[index + 1]?.split("/").at(-1);
      if (target === "rm") return "rm";
      if (target === "trash") return "trash";
    }
  }
  return undefined;
}

function hasUnquotedVariableReference(command: string): boolean {
  let found = false;
  scanOutsideSingleQuotes(command, (ch, next) => {
    if (ch === "$" && /[A-Za-z_{0-9@*#?!$(-]/.test(next ?? "")) {
      found = true;
      return true;
    }
  });
  return found;
}

function checkProtectedDeletionTargets(words: string[], home: string): Decision {
  const protectedPaths = new Set([
    "/",
    home,
    join(home, ".dotfiles"),
    join(home, ".config"),
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, ".local"),
    join(home, ".pi"),
    join(home, ".claude"),
    join(home, ".codex"),
  ]);
  for (const word of words.slice(1)) {
    if (word === "--" || word.startsWith("-")) continue;
    const expanded = expandHome(word, home).replace(/\/+$/, "") || "/";
    if (protectedPaths.has(expanded)) {
      return { deny: true, reason: "Blocked deletion of a protected root path." };
    }
  }
  return ALLOW;
}

export function localDestructiveTargetDecision(command: string, home = homedir(), depth = 0): Decision {
  if (depth > 4) {
    return { deny: true, reason: "Blocked overly nested shell command." };
  }
  const substitutions: string[] = [];
  const statements = splitShellSequence(command, false, substitutions);
  if (!statements) {
    // Fall back to raw check on malformed/unclosed quotes so syntax errors cannot bypass rm/delete policy.
    for (const part of command.split(/&&|\|\||[;\n]/)) {
      const clause = part.trimStart();
      if (RM_COMMAND.test(clause)) {
        return { deny: true, reason: "Blocked `rm` by local policy. Use `trash` instead." };
      }
      if (DELETE_COMMAND.test(clause) && VARIABLE_REFERENCE.test(clause)) {
        return {
          deny: true,
          reason: "Blocked variable-derived deletion target. Use a verified literal target, or leave the path in place and report it.",
        };
      }
    }
    return ALLOW;
  }

  for (const substitution of substitutions) {
    const nested = localDestructiveTargetDecision(substitution, home, depth + 1);
    if (nested.deny) return nested;
  }

  for (const statement of statements) {
    const pipeline = splitShellSequence(statement, true, []);
    if (!pipeline) continue;
    for (const rawClause of pipeline) {
      const clause = unwrapShellClause(rawClause);
      if (!clause || SHELL_CONTROL_CLOSERS.has(clause)) continue;
      const parsedWords = shellWords(clause, true, true);
      if (!parsedWords || parsedWords.length === 0) continue;
      const rawWords = commandWords(parsedWords);
      const words = rawWords[0] === "sudo" ? skipOptions(rawWords, ["-u", "-g", "-h", "-p", "-r", "-t", "-C", "-T"]) : rawWords;
      const executable = words[0]?.split("/").at(-1);
      if (!executable) continue;

      const inlineScript = inlineShellScript(executable, words);
      if (inlineScript) {
        const nested = localDestructiveTargetDecision(inlineScript, home, depth + 1);
        if (nested.deny) return nested;
        continue;
      }

      if (executable === "rm") {
        return { deny: true, reason: "Blocked `rm` by local policy. Use `trash` instead." };
      }
      if (executable === "find") {
        const action = findDeletionAction(words);
        if (action === "rm") return { deny: true, reason: "Blocked `rm` by local policy. Use `trash` instead." };
        if (action) {
          if (hasUnquotedVariableReference(clause)) {
            return {
              deny: true,
              reason: "Blocked variable-derived deletion target. Use a verified literal target, or leave the path in place and report it.",
            };
          }
          const rootCheck = checkProtectedDeletionTargets(words, home);
          if (rootCheck.deny) return rootCheck;
        }
        continue;
      }
      if (executable === "xargs") {
        const target = skipOptions(words, ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-R", "-J", "-a"])[0]?.split("/").at(-1);
        if (target === "rm") return { deny: true, reason: "Blocked `rm` by local policy. Use `trash` instead." };
        if (target === "trash" && hasUnquotedVariableReference(statement)) {
          return {
            deny: true,
            reason: "Blocked variable-derived deletion target. Use a verified literal target, or leave the path in place and report it.",
          };
        }
        continue;
      }
      if (executable === "trash") {
        if (hasUnquotedVariableReference(clause)) {
          return {
            deny: true,
            reason: "Blocked variable-derived deletion target. Use a verified literal target, or leave the path in place and report it.",
          };
        }
        const rootCheck = checkProtectedDeletionTargets(words, home);
        if (rootCheck.deny) return rootCheck;
      }
    }
  }

  return ALLOW;
}

function commandOutput(command: string, arguments_: string[], cwd?: string): Promise<string | undefined> {
  return new Promise((resolveOutput) => {
    let child;
    try {
      child = spawn(command, arguments_, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    } catch {
      resolveOutput(undefined);
      return;
    }

    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", () => resolveOutput(undefined));
    child.on("close", (code) => resolveOutput(code === 0 ? stdout.trim() : undefined));
  });
}

async function gitCheckout(path: string): Promise<GitCheckout | undefined> {
  const root = await commandOutput("git", ["-C", path, "rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  const [repoKey, gitDir, branch] = await Promise.all([
    commandOutput("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"]),
    commandOutput("git", ["-C", root, "rev-parse", "--path-format=absolute", "--absolute-git-dir"]),
    commandOutput("git", ["-C", root, "symbolic-ref", "--quiet", "--short", "HEAD"]),
  ]);
  if (!repoKey || !gitDir) return undefined;
  return {
    branch,
    gitDir: canonicalPath(gitDir),
    repoKey: canonicalPath(repoKey),
    root: canonicalPath(root),
  };
}

async function protectRepositoryBranches(
  ownership: GitOwnership,
  repoRoot: string,
  repoKey: string,
): Promise<void> {
  for (const branch of ["main", "master", "trunk"]) {
    ownership.protectedBranches.add(branchKey(repoKey, branch));
  }
  const [currentBranch, remoteHead] = await Promise.all([
    commandOutput("git", ["-C", repoRoot, "branch", "--show-current"]),
    commandOutput("git", ["-C", repoRoot, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]),
  ]);
  if (currentBranch) ownership.protectedBranches.add(branchKey(repoKey, currentBranch));
  if (remoteHead) ownership.protectedBranches.add(branchKey(repoKey, remoteHead.replace(/^origin\//, "")));
}

export function isLinkedGitCheckout(checkout: { gitDir: string; repoKey: string }): boolean {
  return checkout.gitDir !== checkout.repoKey;
}

export function resetGitOwnership(ownership: GitOwnership): void {
  ownership.managedRoots.clear();
  ownership.repoRoots.clear();
  ownership.managedBranches.clear();
  ownership.protectedBranches.clear();
}

// Receipts prove Worktrunk agent creation. A session running directly inside a
// receipted non-primary worktree (e.g. a supervised worker or resumed session)
// may run local cleanup there; sibling checkouts still require matching session_id.
export async function verifyCheckoutOwnership(
  checkout: GitCheckout,
  sessionId: string,
  sessionRoot: string | undefined,
  run: typeof commandOutput = commandOutput,
): Promise<boolean> {
  if (!isLinkedGitCheckout(checkout)) return false;
  const receiptPath = join(checkout.gitDir, "agent-creation.json");
  let receipt;
  try {
    if (!lstatSync(receiptPath).isFile()) return false;
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    // Plain Git fallback applies only inside this session's linked checkout.
    // Invalid receipts must never fall back to implicit ownership.
    return (error as NodeJS.ErrnoException).code === "ENOENT" && checkout.root === sessionRoot;
  }
  const hasReceiptSession = typeof receipt?.session_id === "string" && receipt.session_id.length > 0;
  const matchesCaller = (Boolean(sessionId) && receipt.session_id === sessionId) || checkout.root === sessionRoot;
  if (
    receipt?.version !== 1 || !hasReceiptSession || !matchesCaller ||
    receipt.checkout_path !== checkout.root || receipt.branch !== (checkout.branch ?? null) ||
    typeof receipt.creation_commit !== "string" || !/^[a-f0-9]{40,64}$/.test(receipt.creation_commit)
  ) return false;

  try {
    const output = await run("wt", ["list", "--format=json"], checkout.root);
    const listing = JSON.parse(output ?? "");
    return listing.schema === 2 && Array.isArray(listing.items) &&
      listing.repo?.default_branch !== checkout.branch &&
      listing.items.some((item: {
        branch?: string;
        worktree?: { path?: string; main?: boolean; branch_mismatch?: boolean; duplicate_branch?: boolean };
      }) => item.worktree?.path === checkout.root && item.worktree.main === false &&
        item.worktree.branch_mismatch === false && item.worktree.duplicate_branch === false &&
        (item.branch ?? null) === (checkout.branch ?? null));
  } catch {
    return false;
  }
}

async function refreshGitOwnership(ownership: GitOwnership, cwd: string, sessionId: string): Promise<void> {
  resetGitOwnership(ownership);

  const sessionCheckout = await gitCheckout(cwd);
  if (sessionCheckout) {
    const linked = isLinkedGitCheckout(sessionCheckout);
    const worktreeList = linked
      ? await commandOutput("git", ["-C", sessionCheckout.root, "worktree", "list", "--porcelain"])
      : undefined;
    const listedPrimaryRoot = worktreeList?.match(/^worktree (.+)$/m)?.[1];
    const primaryRoot = canonicalPath(listedPrimaryRoot ?? sessionCheckout.root);
    ownership.repoRoots.set(primaryRoot, sessionCheckout.repoKey);
    ownership.repoRoots.set(sessionCheckout.root, sessionCheckout.repoKey);
    await protectRepositoryBranches(ownership, primaryRoot, sessionCheckout.repoKey);
    if (linked && await verifyCheckoutOwnership(sessionCheckout, sessionId, sessionCheckout.root)) {
      ownership.managedRoots.set(sessionCheckout.root, sessionCheckout.repoKey);
      if (sessionCheckout.branch) {
        ownership.managedBranches.add(branchKey(sessionCheckout.repoKey, sessionCheckout.branch));
      }
    }
  }

  if (sessionCheckout) {
    try {
      const listing = JSON.parse(await commandOutput("wt", ["list", "--format=json"], sessionCheckout.root) ?? "");
      if (listing.schema === 2 && Array.isArray(listing.items)) {
        if (typeof listing.repo?.default_branch === "string") {
          ownership.protectedBranches.add(branchKey(sessionCheckout.repoKey, listing.repo.default_branch));
        }
        for (const item of listing.items) {
          if (typeof item.worktree?.path !== "string" || item.worktree.main !== false) continue;
          const checkout = await gitCheckout(item.worktree.path);
          if (!checkout || checkout.repoKey !== sessionCheckout.repoKey ||
            !await verifyCheckoutOwnership(checkout, sessionId, sessionCheckout.root)) continue;
          ownership.repoRoots.set(checkout.root, checkout.repoKey);
          ownership.managedRoots.set(checkout.root, checkout.repoKey);
          if (checkout.branch) ownership.managedBranches.add(branchKey(checkout.repoKey, checkout.branch));
        }
      }
    } catch {
      // Missing or malformed Worktrunk evidence cannot grant sibling ownership.
    }
  }
}

function dcgDecision(command: string, configPath?: string): Promise<Decision> {
  const { promise, resolve } = Promise.withResolvers<Decision>();
  let settled = false;
  const settle = (decision: Decision) => {
    if (settled) return;
    settled = true;
    resolve(decision);
  };

  let child;
  try {
    child = spawn(dcgBin(), ["--robot", "test", "--dialect", "posix", "--stdin"], {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 30_000,
      killSignal: "SIGKILL",
      ...(configPath ? { env: { ...process.env, DCG_CONFIG: configPath } } : {}),
    });
  } catch {
    settle(UNAVAILABLE);
    return promise;
  }

  child.stdin?.on("error", () => {});
  child.stdin?.end(command);

  let stdout = "";
  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.on("error", () => settle(UNAVAILABLE));
  child.on("close", (code) => {
    if (code === 0) {
      settle(ALLOW);
      return;
    }
    if (code !== 1) {
      settle(UNAVAILABLE);
      return;
    }

    let reason = "Blocked by dcg (destructive command).";
    try {
      const parsed: unknown = JSON.parse(stdout);
      if (parsed && typeof parsed === "object") {
        const result = parsed as Record<string, unknown>;
        if (typeof result.reason === "string") reason = result.reason;
        const ruleId = typeof result.rule_id === "string" ? result.rule_id : undefined;
        const source = typeof result.source === "string" ? result.source : undefined;
        const explanation = typeof result.explanation === "string" ? result.explanation : undefined;
        const severity = typeof result.severity === "string" ? result.severity : undefined;
        if (ruleId) reason += ` [${ruleId}]`;
        else if (source === "analysis_incomplete") reason += " [dcg:analysis_incomplete]";
        settle({ deny: true, reason, ruleId, source, explanation, severity });
        return;
      }
    } catch {
      // The exit code remains authoritative when diagnostic JSON is unavailable.
    }
    settle({ deny: true, reason });
  });
  return promise;
}

const EXTERNAL_BOUNDARY_COMMAND =
  /\b(?:ssh|scp|rsync|sftp|docker|podman|kubectl|helm|terraform|tofu|pulumi|aws|gcloud|az|fly|flyctl|vercel|sudo|diskutil|dd|mkfs|fdisk|launchctl|systemctl)\b|\bgit\s+(?:-[^\s]+\s+)*push\b|\bgh\s+(?:pr\s+merge|release|repo\s+delete|api\b[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--method\s+(?:POST|PUT|PATCH|DELETE)|-f\b|-F\b|--raw-field\b|--input\b))|\bcurl\b[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|-d\b|--data(?:-[a-z]+)?\b|-F\b|--form\b|-T\b|--upload-file\b)/;
const DESTRUCTIVE_FALLBACK_KEYWORD =
  /\b(?:git\s+(?:-[^\s]+\s+)*(?:reset\s+--hard|clean\b|branch\s+[^\n]*-[dD]|checkout\b[^\n]*--|restore\b|stash\s+(?:drop|clear)|filter-branch)|shred|truncate|unlink|rmtree|rmSync|unlinkSync|rmdirSync)\b/;

export function requiresIncompleteAnalysisApproval(command: string): boolean {
  return EXTERNAL_BOUNDARY_COMMAND.test(command) || DESTRUCTIVE_FALLBACK_KEYWORD.test(command);
}

function isPromptableDecision(decision: Decision): boolean {
  if (decision.severity === "critical") return false;
  if (decision.ruleId?.startsWith("core.git:")) return true;
  if (decision.source === "analysis_incomplete") return true;
  if (decision.ruleId?.startsWith("heredoc.")) return true;
  return false;
}

export async function applyUserApproval(
  decision: Decision,
  command: string,
  ctx: ApprovalContext & { cwd?: string; sessionManager?: { getSessionId(): string } },
  events?: ApprovalEvents,
  recheck: (command: string) => Promise<Decision> = dcgDecision,
  ownership?: GitOwnership,
  resolveCheckout: (
    path: string,
  ) => Promise<{ branch?: string; repoKey: string; root: string } | undefined> = gitCheckout,
  telemetryFile?: string,
  snapshotOptions?: { maxCleanBytes?: number },
): Promise<Decision> {
  if (!decision.deny || (!decision.ruleId && decision.source !== "analysis_incomplete")) return decision;

  const profile = currentSandboxProfile();
  if (decision.source === "analysis_incomplete") {
    // Decision F: skip incomplete-analysis prompting in worker (Ring 0 contains it);
    // keep requiresIncompleteAnalysisApproval in dev/ops until Phase 4.
    if (profile === "worker" || !requiresIncompleteAnalysisApproval(command)) {
      return ALLOW;
    }
  }

  const originalRuleId = decision.ruleId;

  // Decision E: snapshot recoverable destructive Git commands under refs/agent-snapshots/
  // and allow without prompting, after verifying every non-snapshot clause passes dcg.
  if (originalRuleId && SNAPSHOT_GIT_RULES.has(originalRuleId) && ctx.cwd && !HEREDOC.test(command)) {
    const sequence = parseCommandSequence(command, ctx.cwd);
    if (sequence.valid) {
      const plans: SnapshotPlan[] = [];
      const remainder: string[] = [];
      for (const clause of sequence.clauses) {
        const git = parseGitCommand(clause.command, clause.cwd);
        const plan = git ? classifySnapshotGitClause(git) : null;
        if (plan) plans.push(plan);
        else remainder.push(clause.command);
      }
      if (plans.length > 0 && plans.every((p) => existsSync(p.cwd))) {
        const remainderDecisions = await Promise.all(remainder.map((clauseCmd) => recheck(clauseCmd)));
        const deniedRemainder = remainderDecisions.find((d) => d.deny);
        if (deniedRemainder) {
          decision = deniedRemainder;
        } else {
          const protectedBranchNames = new Set<string>();
          if (ownership) {
            for (const key of ownership.protectedBranches) {
              const sep = key.indexOf("\0");
              if (sep >= 0) protectedBranchNames.add(key.slice(sep + 1));
            }
          }
          const snap = await createGitSnapshotsForPlans(plans, {
            sessionId: ctx.sessionManager?.getSessionId(),
            maxCleanBytes: snapshotOptions?.maxCleanBytes,
            protectedBranches: protectedBranchNames,
          });
          if (snap.kind === "blocked") {
            return { deny: true, reason: snap.reason };
          }
          if (snap.kind === "ok") {
            return { deny: false, reason: "", snapshotRefs: snap.refs };
          }
        }
      }
    }
  }

  let ownershipVerified = false;
  let unsupportedSyntax = false;
  if (originalRuleId && EXEMPTED_GIT_RULES.has(originalRuleId) && ctx.cwd && ownership) {
    const sequence = parseCommandSequence(command, ctx.cwd);
    unsupportedSyntax = !sequence.valid || sequence.clauses.some((clause) => {
      const git = parseGitCommand(clause.command, clause.cwd);
      return git?.subcommand === "branch" && DELETE_OPTION.test(git.arguments) && !deletedBranches(git.arguments);
    });
    if (sequence.valid) {
      const ownershipChecks = await Promise.all(
        sequence.clauses.map((clause) => isOwnedCleanup(clause.command, clause.cwd, ownership, resolveCheckout)),
      );
      ownershipVerified = ownershipChecks.some(Boolean);
      if (ownershipVerified) {
        const remainder = sequence.clauses.filter((_clause, index) => !ownershipChecks[index]);
        const remainderDecisions = await Promise.all(remainder.map((clause) => recheck(clause.command)));
        const deniedRemainder = remainderDecisions.find((remainderDecision) => remainderDecision.deny);
        if (!deniedRemainder) return ALLOW;
        decision = deniedRemainder;
      }
    }
  }

  if (originalRuleId === "core.git:branch-force-delete" && !ownershipVerified) {
    const guidance = unsupportedSyntax
      ? "Ownership exemption could not be evaluated: unsupported shell syntax or branch options. Run cleanup as a separate, literal command; unknown options require approval."
      : BRANCH_OWNERSHIP_GUIDANCE;
    decision = { ...decision, reason: `${decision.reason}\n\n${guidance}` };
  }
  if (originalRuleId && EXEMPTED_GIT_RULES.has(originalRuleId) && HEREDOC.test(command) && !ownershipVerified) {
    decision = { ...decision, reason: `${decision.reason}\n\n${HEREDOC_GUIDANCE}` };
  }

  // Workers run unattended inside Ring 0: never hang on interactive dcg prompts.
  if (profile === "worker") return decision;

  if (!isPromptableDecision(decision) || !ctx.hasUI) return decision;

  const isGit = Boolean(decision.ruleId?.startsWith("core.git:"));
  const options = ["Deny", "Allow once"];
  const source = decision.ruleId
    ? `dcg:${decision.ruleId}`
    : decision.source
      ? `dcg:${decision.source}`
      : "dcg:unknown";
  events?.emit("herdr:blocked", {
    active: true,
    label: isGit ? "Destructive Git approval required" : "Shell command approval required",
    scope: "root",
  });
  try {
    const detail = decision.explanation && !decision.reason.includes(decision.explanation)
      ? `${decision.reason}\n\n${decision.explanation.slice(0, 600)}`
      : decision.reason;
    const title = isGit ? "Allow destructive Git operation?" : "Allow unverified shell command?";
    const message = `${detail}\n\nCommand:\n${command}`;
    const race = await raceRemotePrompt(
      events,
      isGit ? "Git approval" : "Shell approval",
      `${title}\n${message}`,
      options.map((label) => ({ label, description: "" })),
      (signal) => ctx.ui.confirm(title, message, { signal }),
      (selected) => {
        if (selected.length !== 1) return undefined;
        if (selected[0] === "Allow once") return true;
        if (selected[0] === "Deny") return false;
        return undefined;
      },
      // Structured context lets the agent match this prompt against host rules instead of prose.
      ctx.cwd
        ? {
            kind: "command",
            command,
            cwd: ctx.cwd,
            ...(decision.ruleId ? { rule_id: decision.ruleId } : {}),
            allow_option: "Allow once",
            deny_option: "Deny",
          }
        : undefined,
    );
    if (telemetryFile) {
      appendPromptTelemetry(
        {
          ts: new Date().toISOString(),
          session_id: ctx.sessionManager?.getSessionId() ?? "",
          profile: currentSandboxProfile(),
          cwd: ctx.cwd ?? "",
          source,
          target: safeCommandTarget(command),
          options,
          answer: race.channel === "cancelled" ? null : race.value ? "Allow once" : "Deny",
          latency_ms: race.latencyMs,
          channel: race.channel,
        },
        telemetryFile,
      );
    }
    return race.value ? ALLOW : { deny: true, reason: "Blocked by user." };
  } finally {
    events?.emit("herdr:blocked", { active: false, scope: "root" });
  }
}

const ACCESS_ENTRY = "dcg-directory-access";
const ACCESS_USAGE = "/access list | allow [--permanent] <directory> | revoke [--permanent] <directory>";

export function defaultAccessFile(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return join(agentDir || join(homedir(), ".pi/agent"), "access.json");
}

function accessRoots(data: unknown): string[] {
  if (
    !data ||
    typeof data !== "object" ||
    !("roots" in data) ||
    !Array.isArray(data.roots) ||
    !data.roots.every((root: unknown) => typeof root === "string" && isAbsolute(root))
  ) {
    throw new Error("Invalid directory access data; expected absolute roots.");
  }
  return [...new Set(data.roots as string[])];
}

export function readAccessRoots(file: string): string[] {
  try {
    if (!lstatSync(file).isFile()) throw new Error(`Access file must be a regular, non-symlink file: ${file}`);
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.version !== 1) throw new Error(`Unsupported access file version: ${file}`);
    return accessRoots(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function updateAccessRoots(file: string, root: string, allow: boolean): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Exclusive creation serializes writers across Pi sessions; rename makes reads atomic.
  const pending = `${file}.pending`;
  const fd = openSync(pending, "wx", 0o600);
  let renamed = false;
  try {
    const roots = new Set(readAccessRoots(file));
    if (allow) roots.add(root);
    else roots.delete(root);
    writeFileSync(fd, `${JSON.stringify({ version: 1, roots: [...roots] }, null, 2)}\n`);
    renameSync(pending, file);
    renamed = true;
  } finally {
    closeSync(fd);
    if (!renamed) unlinkSync(pending);
  }
}

function sessionAccessRoots(ctx: ToolCallContext): string[] {
  // Permissions are session-wide, not conversation-branch state: /tree must not undo revocations.
  const entry = ctx.sessionManager.getEntries().findLast((entry) => {
    const data = entry.data as { sessionId?: string } | undefined;
    return entry.type === "custom" && entry.customType === ACCESS_ENTRY && data?.sessionId === ctx.sessionManager.getSessionId();
  });
  return entry ? accessRoots(entry.data) : [];
}

function saveSessionAccess(pi: ExtensionAPI, ctx: ToolCallContext, root: string, allow: boolean): void {
  const roots = new Set(sessionAccessRoots(ctx));
  if (allow) roots.add(root);
  else roots.delete(root);
  pi.appendEntry(ACCESS_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), roots: [...roots] });
}

function completeAccessArguments(prefix: string, ctx: ToolCallContext | undefined, file: string) {
  const args = prefix.trimStart();
  if (!/\s/.test(args)) {
    return ["list", "allow", "revoke"].filter((action) => action.startsWith(args)).map((action) => ({ value: action, label: action }));
  }
  const match = /^(allow|revoke)\s+(--permanent\s+)?(.*)$/s.exec(args);
  if (!match) return null;
  const [, action, flag = "", pathPrefix] = match;
  const lead = `${action} ${flag ? "--permanent " : ""}`;
  const items = !flag && "--permanent".startsWith(pathPrefix) ? [{ value: `${action} --permanent`, label: "--permanent" }] : [];
  if (!ctx) return items;

  // Complete an unfinished quoted operand using the same parser as the command handler.
  const words = shellWords(pathPrefix) ?? shellWords(`${pathPrefix}"`) ?? shellWords(`${pathPrefix}'`);
  if (!words || words.length > 1) return items;
  const path = words[0] ?? "";
  const quote = (value: string) => (/[\s'"\\$`]/.test(value) ? `"${value.replace(/[\\"$`]/g, "\\$&")}"` : value);
  try {
    if (action === "revoke") {
      const roots = flag ? readAccessRoots(file) : sessionAccessRoots(ctx);
      for (const root of roots.sort()) {
        if (root.startsWith(path)) items.push({ value: lead + quote(root), label: root });
      }
    } else {
      const slash = path.lastIndexOf("/");
      const parent = path === "~" ? "~/" : path.slice(0, slash + 1);
      const partial = path === "~" ? "" : path.slice(slash + 1);
      const directory =
        path === "~" ? homedir() : resolve(ctx.cwd, parent.startsWith("~/") ? join(homedir(), parent.slice(2)) : parent || ".");
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.name.startsWith(partial) || (entry.name.startsWith(".") && !partial.startsWith("."))) continue;
        try {
          if (!entry.isDirectory() && !(entry.isSymbolicLink() && statSync(join(directory, entry.name)).isDirectory())) continue;
        } catch {
          continue;
        }
        const candidate = `${parent}${entry.name}/`;
        // Keep the cursor after closing quotes: Pi replaces the full argument prefix,
        // but only removes a trailing quote when that prefix itself starts with a quote.
        items.push({ value: lead + quote(candidate), label: quote(candidate) });
      }
    }
  } catch {
    // Missing/unreadable directories or invalid grant data must not break the editor.
  }
  return items.length ? items : null;
}

export function registerDirectoryAccess(pi: ExtensionAPI, file = defaultAccessFile(), telemetryFile?: string) {
  let completionContext: ToolCallContext | undefined;
  pi.on("session_start", async (_event, ctx) => { completionContext = ctx; });
  pi.registerCommand("access", {
    description: ACCESS_USAGE,
    getArgumentCompletions: (prefix) => completeAccessArguments(prefix, completionContext, file),
    handler: async (args, ctx) => {
      try {
        const words = shellWords(args.trim());
        if (!words) throw new Error(ACCESS_USAGE);
        const [action = "list", ...operands] = words;
        const permanent = operands[0] === "--permanent";
        if (permanent) operands.shift();
        if (action === "list" && operands.length === 0 && !permanent) {
          ctx.ui.notify(
            [
              `Session root: ${ctx.cwd}`,
              ...sessionAccessRoots(ctx).map((root) => `Session: ${root}`),
              ...readAccessRoots(file).map((root) => `Permanent: ${root}`),
              `Permanent storage: ${file}`,
            ].join("\n"),
            "info",
          );
          return;
        }
        if (!["allow", "revoke"].includes(action) || operands.length !== 1) throw new Error(ACCESS_USAGE);
        if (!ctx.hasUI) throw new Error("Directory access changes require an interactive approval UI.");
        const operand = operands[0];
        const expanded = operand === "~" ? homedir() : operand.startsWith("~/") ? join(homedir(), operand.slice(2)) : operand;
        const absolute = resolve(ctx.cwd, expanded);
        const allow = action === "allow";
        const stored = permanent ? readAccessRoots(file) : sessionAccessRoots(ctx);
        // A replaced symlink must not prevent revoking the original stored grant.
        const root = !allow && stored.includes(absolute) ? absolute : canonicalPath(absolute);
        if (allow && (!existsSync(root) || !statSync(root).isDirectory())) throw new Error(`Not a directory: ${root}`);
        if (
          allow &&
          !(await ctx.ui.confirm(
            "Allow directory access?",
            `${root}\nScope: ${permanent ? "permanent (all sessions)" : "this session"}.\nOnly path restrictions are relaxed; destructive-command checks remain enabled.`,
          ))
        )
          return;
        if (permanent) updateAccessRoots(file, root, allow);
        else saveSessionAccess(pi, ctx, root, allow);
        ctx.ui.notify(`${allow ? "Allowed" : "Revoked"} ${permanent ? "permanent" : "session"} access: ${root}`, "info");
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });

  return async (input: unknown, ctx: ToolCallContext): Promise<Decision> => {
    const once: string[] = [];
    for (;;) {
      const decision = localBashIntegrityDecision(input, ctx.cwd, [...readAccessRoots(file), ...sessionAccessRoots(ctx), ...once]);
      if (!decision.deny) return decision;
      // Decision H: under Ring 0 (worker and dev), kernel read allowlists enforce
      // outside-root reads without prompting; session /access grants serve as write roots.
      const profile = currentSandboxProfile();
      if (decision.accessPath && (profile === "worker" || profile === "dev")) return ALLOW;
      if (!decision.accessPath || !ctx.hasUI) return decision;
      // Never offer a broad ancestor grant for a nonexistent path.
      if (!existsSync(decision.accessPath)) return decision;
      const target = canonicalPath(decision.accessPath);
      const sensitive = isSensitivePath(target);
      const root = grantRootForPath(target);
      pi.events.emit("herdr:blocked", { active: true, label: "Directory access approval required", scope: "root" });
      let race: PromptRaceResult<string | undefined>;
      const choices = sensitive
        ? ["Deny", "Allow once", "Allow for this session"]
        : ["Deny", "Allow once", "Allow for this session", "Allow permanently"];
      try {
        const promptTitle = `Allow directory access to ${root}?\nCommand: ${String((input as { command: string }).command)}\nDestructive-command checks remain enabled.`;
        race = await raceRemotePrompt(
          pi.events,
          "Directory access",
          promptTitle,
          choices.map((label) => ({ label, description: "" })),
          (signal) => ctx.ui.select(promptTitle, choices, { signal }),
          (selected) => (selected.length === 1 && choices.includes(selected[0]!) ? selected[0] : undefined),
        );
      } finally {
        pi.events.emit("herdr:blocked", { active: false, scope: "root" });
      }
      if (telemetryFile) {
        appendPromptTelemetry(
          {
            ts: new Date().toISOString(),
            session_id: ctx.sessionManager.getSessionId(),
            profile: currentSandboxProfile(),
            cwd: ctx.cwd,
            source: "directory-access",
            target: root,
            options: choices,
            answer: race.value ?? null,
            latency_ms: race.latencyMs,
            channel: race.channel,
          },
          telemetryFile,
        );
      }
      const choice = race.value;
      if (choice === "Allow permanently" && !sensitive) updateAccessRoots(file, root, true);
      else if (choice === "Allow for this session") saveSessionAccess(pi, ctx, root, true);
      else if (choice === "Allow once") once.push(root);
      else return { deny: true, reason: "Directory access denied by user." };
      // Recheck the entire command: one approval must not hide another outside path.
    }
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function guardedShellCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
): { command: string; integrityInput: Record<string, unknown> | undefined } | null {
  if (toolName === "bash") {
    return { command: String(input?.command ?? ""), integrityInput: input };
  }
  if (toolName === "herdr_job") {
    if (input?.action !== "start") return null;
    const command = typeof input.command === "string" ? input.command : "";
    const jobCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
    const checkedCommand = jobCwd ? `cd ${shellSingleQuote(jobCwd)} && ${command}` : command;
    return { command, integrityInput: { command: checkedCommand } };
  }
  return null;
}

export default function dcgGuard(pi: ExtensionAPI): void {
  const telemetryFile = defaultTelemetryFile();
  const directoryAccess = registerDirectoryAccess(pi, defaultAccessFile(), telemetryFile);
  const ownership: GitOwnership = {
    managedRoots: new Map(),
    repoRoots: new Map(),
    managedBranches: new Set(),
    protectedBranches: new Set(),
  };
  const pendingSnapshots = new Map<string, readonly SnapshotRecord[]>();
  const prunedCwds = new Set<string>();

  pi.on("session_start", async () => {
    // Discover ownership only when a tool call needs it; never carry grants across sessions.
    resetGitOwnership(ownership);
    pendingSnapshots.clear();
    prunedCwds.clear();
  });

  pi.on("tool_call", async (event, ctx) => {
    const guarded = guardedShellCall(event.toolName, event.input);
    if (!guarded) return;
    let decision: Decision;
    try {
      decision = await directoryAccess(guarded.integrityInput, ctx);
    } catch (error) {
      return { block: true, reason: `Blocked because directory access state is invalid: ${String(error)}` };
    }
    if (decision.deny) return { block: true, reason: decision.reason };

    const command = guarded.command;
    const refreshedOwnership = WORKTREE_LIFECYCLE_COMMAND.test(command);
    if (refreshedOwnership) await refreshGitOwnership(ownership, ctx.cwd, ctx.sessionManager.getSessionId());
    decision = localDestructiveTargetDecision(command);
    if (decision.deny) return { block: true, reason: decision.reason };

    const dcgConfig = dcgConfigPathForProfile(currentSandboxProfile());
    const runDcg = (cmd: string) => dcgDecision(cmd, dcgConfig);
    try {
      decision = await runDcg(command);
    } catch {
      decision = UNAVAILABLE;
    }
    if (
      !refreshedOwnership &&
      decision.ruleId &&
      (EXEMPTED_GIT_RULES.has(decision.ruleId) || SNAPSHOT_GIT_RULES.has(decision.ruleId))
    ) {
      await refreshGitOwnership(ownership, ctx.cwd, ctx.sessionManager.getSessionId());
    }
    decision = await applyUserApproval(
      decision,
      command,
      ctx,
      pi.events,
      runDcg,
      ownership,
      gitCheckout,
      telemetryFile,
    );
    if (decision.deny) return { block: true, reason: decision.reason };
    if (decision.snapshotRefs && decision.snapshotRefs.length > 0) {
      if (event.toolCallId) {
        if (pendingSnapshots.size > 64) {
          const oldest = pendingSnapshots.keys().next().value;
          if (oldest !== undefined) pendingSnapshots.delete(oldest);
        }
        pendingSnapshots.set(event.toolCallId, decision.snapshotRefs);
      }
      if (!prunedCwds.has(ctx.cwd)) {
        prunedCwds.add(ctx.cwd);
        void pruneOldSnapshots(ctx.cwd).catch(() => {});
      }
    }
  });

  pi.on("tool_result", async (event) => {
    if (!event.toolCallId) return;
    const refs = pendingSnapshots.get(event.toolCallId);
    if (!refs || refs.length === 0) return;
    pendingSnapshots.delete(event.toolCallId);
    const note = formatSnapshotNote(refs);
    if (!note) return;
    return {
      content: [...event.content, { type: "text", text: `\n${note}` }],
    };
  });
}
