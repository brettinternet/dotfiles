import { execFile } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CLEAN_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export const SNAPSHOT_GIT_RULES = new Set<string>([
  "core.git:checkout-discard",
  "core.git:checkout-ref-discard",
  "core.git:restore-worktree",
  "core.git:restore-worktree-explicit",
  "core.git:reset-hard",
  "core.git:reset-merge",
  "core.git:stash-drop",
  "core.git:stash-clear",
  "core.git:branch-force-delete",
  "core.git:branch-force-move",
  "core.git:clean-force",
]);

export type SnapshotKind = "tracked" | "stash" | "branch" | "clean";

export interface SnapshotRecord {
  readonly ref: string;
  readonly commit: string;
  readonly kind: SnapshotKind;
  readonly restoreHint: string;
}

export interface ParsedGitClause {
  readonly cwd: string;
  readonly subcommand: string;
  readonly arguments: string;
}

export type SnapshotPlan =
  | { readonly kind: "tracked"; readonly cwd: string }
  | { readonly kind: "stash"; readonly cwd: string; readonly mode: "drop" | "clear"; readonly target?: string }
  | { readonly kind: "branch"; readonly cwd: string; readonly branches: readonly string[] }
  | { readonly kind: "clean"; readonly cwd: string };

export type SnapshotResult =
  | { readonly kind: "ok"; readonly refs: readonly SnapshotRecord[] }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "not_applicable" };

const PROTECTED_BRANCHES = new Set<string>(["main", "master", "trunk"]);
const DYNAMIC_TOKEN = /[$`*?[\]<>|;&\n]/;

function gitExec(
  cwd: string,
  args: readonly string[],
  extraEnv?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15_000,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      },
      (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === "number"
          ? ((error as { code: number }).code)
          : error
            ? 1
            : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function tokenizeSimpleArgs(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") escaping = true;
      else if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null || escaping) return null;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function sanitizeSnapshotSession(sessionId: string | undefined): string {
  const raw = (sessionId ?? "").trim();
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  return cleaned || "session";
}

function classifyBranchArgs(rawArgs: string): readonly string[] | null {
  if (DYNAMIC_TOKEN.test(rawArgs)) return null;
  const tokens = tokenizeSimpleArgs(rawArgs);
  if (!tokens) return null;

  let hasForceDelete = false;
  let hasForceMove = false;
  let seenDoubleDash = false;
  const positionals: string[] = [];

  for (const token of tokens) {
    if (!seenDoubleDash && token === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && token.startsWith("-")) {
      if (token === "-r" || token === "--remotes" || token === "-a" || token === "--all") {
        return null;
      }
      if (token === "-D") {
        hasForceDelete = true;
        continue;
      }
      if (token === "-f" || token === "--force") {
        hasForceMove = true;
        continue;
      }
      if (token === "-d" || token === "--delete") {
        hasForceDelete = true;
        continue;
      }
      if (token === "-q" || token === "--quiet") continue;
      if (/^-[dDfq]+$/.test(token)) {
        if (token.includes("D") || (token.includes("d") && token.includes("f"))) {
          hasForceDelete = true;
        } else if (token.includes("f")) {
          hasForceMove = true;
        }
        continue;
      }
      return null;
    }
    positionals.push(token);
  }

  if (positionals.length === 0) return null;
  if (hasForceDelete) {
    return positionals;
  }
  if (hasForceMove) {
    // `git branch -f <branch> [<start-point>]`: only the first positional is the overwritten branch.
    return [positionals[0]!];
  }
  return null;
}

function classifyCleanArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleArgs(rawArgs);
  if (!tokens) return false;
  let hasForce = false;
  for (const token of tokens) {
    if (token === "--") break;
    if (token === "--force") {
      hasForce = true;
      continue;
    }
    if (token === "--dry-run") return false;
    if (token.startsWith("-") && !token.startsWith("--")) {
      // Ignored files (-x / -X) are never covered by snapshots (Decision E).
      if (token.includes("x") || token.includes("X")) return false;
      if (token.includes("n")) return false;
      if (token.includes("f")) hasForce = true;
    }
  }
  return hasForce;
}

function classifyStashArgs(rawArgs: string): { mode: "drop" | "clear"; target?: string } | null {
  if (DYNAMIC_TOKEN.test(rawArgs)) return null;
  const tokens = tokenizeSimpleArgs(rawArgs);
  if (!tokens || tokens.length === 0) return null;
  const action = tokens[0];
  if (action === "clear") return { mode: "clear" };
  if (action === "drop") {
    const target = tokens.slice(1).find((t) => !t.startsWith("-"));
    return { mode: "drop", ...(target ? { target } : {}) };
  }
  return null;
}

export function classifySnapshotGitClause(git: ParsedGitClause): SnapshotPlan | null {
  switch (git.subcommand) {
    case "checkout":
    case "restore":
    case "reset":
      return { kind: "tracked", cwd: git.cwd };
    case "stash": {
      const stash = classifyStashArgs(git.arguments);
      return stash ? { kind: "stash", cwd: git.cwd, ...stash } : null;
    }
    case "branch": {
      const branches = classifyBranchArgs(git.arguments);
      return branches ? { kind: "branch", cwd: git.cwd, branches } : null;
    }
    case "clean":
      return classifyCleanArgs(git.arguments) ? { kind: "clean", cwd: git.cwd } : null;
    default:
      return null;
  }
}

async function resolveGitRepo(cwd: string): Promise<{ root: string; gitDir: string } | null> {
  if (!existsSync(cwd)) return null;
  const top = await gitExec(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout.trim()) return null;
  const root = top.stdout.trim();
  const dir = await gitExec(root, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"]);
  if (dir.code !== 0 || !dir.stdout.trim()) return null;
  return { root, gitDir: dir.stdout.trim() };
}

async function nextSnapshotSeq(root: string, session: string): Promise<number> {
  const prefix = `refs/agent-snapshots/${session}`;
  const res = await gitExec(root, ["for-each-ref", "--format=%(refname:strip=3)", prefix]);
  let max = 0;
  if (res.code === 0) {
    for (const line of res.stdout.split("\n")) {
      const n = Number.parseInt(line.trim(), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return max + 1;
}

async function defaultBranchName(root: string): Promise<string | null> {
  const res = await gitExec(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (res.code !== 0 || !res.stdout.trim()) return null;
  return res.stdout.trim().replace(/^origin\//, "");
}

async function writeTreeSnapshotCommit(
  repo: { root: string; gitDir: string },
  mode: "tracked" | "clean",
  session: string,
  seq: number,
  label: string,
): Promise<SnapshotRecord | null> {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-git-snap-"));
  const tempIndex = join(tempRoot, "index");
  try {
    const realIndex = join(repo.gitDir, "index");
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tempIndex);
    }
    const env: Record<string, string> = {
      GIT_INDEX_FILE: tempIndex,
      GIT_AUTHOR_NAME: "pi-snapshot",
      GIT_AUTHOR_EMAIL: "pi-snapshot@local",
      GIT_COMMITTER_NAME: "pi-snapshot",
      GIT_COMMITTER_EMAIL: "pi-snapshot@local",
    };

    const addFlag = mode === "clean" ? "-A" : "-u";
    const addRes = await gitExec(repo.root, ["add", addFlag], env);
    if (addRes.code !== 0) return null;

    const treeRes = await gitExec(repo.root, ["write-tree"], env);
    if (treeRes.code !== 0 || !treeRes.stdout.trim()) return null;
    const treeSha = treeRes.stdout.trim();

    const headRes = await gitExec(repo.root, ["rev-parse", "--verify", "-q", "HEAD"]);
    const parentArgs = headRes.code === 0 && headRes.stdout.trim() ? ["-p", headRes.stdout.trim()] : [];

    const commitRes = await gitExec(
      repo.root,
      ["commit-tree", treeSha, ...parentArgs, "-m", `agent-snapshot: ${label}`],
      env,
    );
    if (commitRes.code !== 0 || !commitRes.stdout.trim()) return null;
    const commitSha = commitRes.stdout.trim();

    const ref = `refs/agent-snapshots/${session}/${seq}`;
    const updateRes = await gitExec(repo.root, ["update-ref", ref, commitSha]);
    if (updateRes.code !== 0) return null;

    return {
      ref,
      commit: commitSha,
      kind: mode,
      restoreHint: `git restore --source=${ref} -- <path>`,
    };
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp index.
    }
  }
}

async function measureUntrackedNonIgnored(
  root: string,
): Promise<{ totalBytes: number; topFiles: readonly { path: string; bytes: number }[] } | null> {
  const res = await gitExec(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (res.code !== 0) return null;
  const entries = res.stdout.split("\0").filter((p) => p.length > 0);
  let totalBytes = 0;
  const sized: { path: string; bytes: number }[] = [];
  for (const relPath of entries) {
    try {
      const stat = lstatSync(join(root, relPath));
      const bytes = stat.size;
      totalBytes += bytes;
      sized.push({ path: relPath, bytes });
    } catch {
      // File may have vanished between ls-files and lstat.
    }
  }
  sized.sort((a, b) => b.bytes - a.bytes);
  return { totalBytes, topFiles: sized.slice(0, 5) };
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function createGitSnapshotsForPlans(
  plans: readonly SnapshotPlan[],
  options: {
    readonly sessionId?: string;
    readonly maxCleanBytes?: number;
    readonly protectedBranches?: ReadonlySet<string>;
  } = {},
): Promise<SnapshotResult> {
  if (plans.length === 0) return { kind: "not_applicable" };
  const session = sanitizeSnapshotSession(options.sessionId);
  const maxCleanBytes = options.maxCleanBytes ?? DEFAULT_CLEAN_MAX_BYTES;
  const refs: SnapshotRecord[] = [];
  const nextSeqByRepo = new Map<string, number>();

  const allocateSeq = async (root: string): Promise<number> => {
    const existing = nextSeqByRepo.get(root);
    if (existing !== undefined) {
      nextSeqByRepo.set(root, existing + 1);
      return existing;
    }
    const seq = await nextSnapshotSeq(root, session);
    nextSeqByRepo.set(root, seq + 1);
    return seq;
  };

  for (const plan of plans) {
    const repo = await resolveGitRepo(plan.cwd);
    if (!repo) return { kind: "not_applicable" };

    if (plan.kind === "tracked") {
      const seq = await allocateSeq(repo.root);
      const record = await writeTreeSnapshotCommit(repo, "tracked", session, seq, "tracked discard");
      if (!record) return { kind: "not_applicable" };
      refs.push(record);
      continue;
    }

    if (plan.kind === "clean") {
      const measured = await measureUntrackedNonIgnored(repo.root);
      if (!measured) return { kind: "not_applicable" };
      if (measured.totalBytes > maxCleanBytes) {
        const examples = measured.topFiles
          .map((item) => `${item.path} (${formatMegabytes(item.bytes)})`)
          .join(", ");
        const guidance = examples
          ? ` Remove specific paths with \`trash\` instead (largest: ${examples}).`
          : " Remove specific paths with `trash` instead.";
        return {
          kind: "blocked",
          reason:
            `Blocked git clean: untracked files total ${formatMegabytes(measured.totalBytes)}, ` +
            `exceeding the ${formatMegabytes(maxCleanBytes)} snapshot cap.${guidance}`,
        };
      }
      const seq = await allocateSeq(repo.root);
      const record = await writeTreeSnapshotCommit(repo, "clean", session, seq, "untracked clean");
      if (!record) return { kind: "not_applicable" };
      refs.push(record);
      continue;
    }

    if (plan.kind === "stash") {
      const targets: string[] = [];
      if (plan.mode === "clear") {
        const listRes = await gitExec(repo.root, ["rev-list", "-g", "refs/stash"]);
        if (listRes.code === 0) {
          for (const sha of listRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
            targets.push(sha);
          }
        }
      } else {
        const refExpr = plan.target ?? "stash@{0}";
        const rev = await gitExec(repo.root, ["rev-parse", "--verify", "-q", refExpr]);
        if (rev.code === 0 && rev.stdout.trim()) {
          targets.push(rev.stdout.trim());
        }
      }
      for (const sha of targets) {
        const seq = await allocateSeq(repo.root);
        const ref = `refs/agent-snapshots/${session}/${seq}`;
        const upd = await gitExec(repo.root, ["update-ref", ref, sha]);
        if (upd.code !== 0) return { kind: "not_applicable" };
        refs.push({
          ref,
          commit: sha,
          kind: "stash",
          restoreHint: `git stash apply ${ref}`,
        });
      }
      continue;
    }

    if (plan.kind === "branch") {
      const repoDefault = await defaultBranchName(repo.root);
      for (const branch of plan.branches) {
        if (
          PROTECTED_BRANCHES.has(branch) ||
          (repoDefault && branch === repoDefault) ||
          options.protectedBranches?.has(branch)
        ) {
          return { kind: "not_applicable" };
        }
      }
      for (const branch of plan.branches) {
        const rev = await gitExec(repo.root, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
        if (rev.code !== 0 || !rev.stdout.trim()) return { kind: "not_applicable" };
        const sha = rev.stdout.trim();
        const seq = await allocateSeq(repo.root);
        const ref = `refs/agent-snapshots/${session}/${seq}`;
        const upd = await gitExec(repo.root, ["update-ref", ref, sha]);
        if (upd.code !== 0) return { kind: "not_applicable" };
        refs.push({
          ref,
          commit: sha,
          kind: "branch",
          restoreHint: `git branch ${branch} ${ref}`,
        });
      }
    }
  }

  return { kind: "ok", refs };
}

export async function pruneOldSnapshots(
  cwd: string,
  maxAgeMs = DEFAULT_SNAPSHOT_MAX_AGE_MS,
  nowMs = Date.now(),
): Promise<number> {
  const repo = await resolveGitRepo(cwd);
  if (!repo) return 0;
  const res = await gitExec(repo.root, [
    "for-each-ref",
    "--format=%(refname)%09%(committerdate:unix)",
    "refs/agent-snapshots",
  ]);
  if (res.code !== 0 || !res.stdout.trim()) return 0;
  const cutoffSec = Math.floor((nowMs - maxAgeMs) / 1000);
  let pruned = 0;
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [ref, tsStr] = line.split("\t");
    if (!ref || !tsStr) continue;
    const ts = Number.parseInt(tsStr, 10);
    if (!Number.isFinite(ts) || ts >= cutoffSec) continue;
    const del = await gitExec(repo.root, ["update-ref", "-d", ref]);
    if (del.code === 0) pruned += 1;
  }
  return pruned;
}

export function formatSnapshotNote(refs: readonly SnapshotRecord[]): string {
  if (refs.length === 0) return "";
  return refs.map((r) => `[snapshot: ${r.ref} — recover with: ${r.restoreHint}]`).join("\n");
}
