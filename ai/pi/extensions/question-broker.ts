/**
 * Remote Pi `ask_user_question` broker bridge.
 *
 * Races the local Pi `ask_user_question` TUI dialog against the personal
 * agent's `/v1/broker/questions` endpoint (or federated `herdr-core` docs) so
 * questions can be answered from either the desk TUI or Unharness on mobile:
 * whichever resolves first cleanly dismisses the other.
 *
 * A trusted in-process caller (the command guard) may attach a structured
 * `approval` context to a single-question prompt so the agent can evaluate it
 * against host rules. It is sent only when `approval_context` is enabled
 * (`AGENT_BROKER_APPROVAL_CONTEXT=1`), because a broker that predates the
 * field rejects unknown request keys.
 *
 * When unconfigured on a machine (no `AGENT_INBOX_URL`/`AGENT_BROKER_URL` +
 * token, no `~/.config/agent-broker/config.json`, or `AGENT_BROKER_ENABLED=0`),
 * this extension is a zero-cost no-op.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_EXPIRES_SECONDS = 900;
const MIN_EXPIRES_SECONDS = 30;
const MAX_EXPIRES_SECONDS = 3600;
const POLL_WAIT_MS = 25_000;
const DOC_POLL_MS = 500;
const DEFAULT_CONFIG_PATH = join(homedir(), ".config", "agent-broker", "config.json");

export interface AskOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  options: AskOption[];
  multiSelect?: boolean;
  allowText?: boolean;
}

export interface AskAnswer {
  question: string;
  header: string;
  selected: string[];
  custom?: string;
}

export interface AskResult {
  cancelled: boolean;
  answers: AskAnswer[];
  autopilot?: boolean;
}

/** Structured context for a command approval; never taken from model-authored questions. */
export interface ApprovalContext {
  kind: "command";
  command: string;
  cwd: string;
  rule_id?: string;
  allow_option: string;
  deny_option: string;
}

const MAX_APPROVAL_COMMAND_CHARS = 4000;

export interface AskOpenEvent {
  toolCallId: string;
  questions: AskQuestion[];
  approval?: ApprovalContext;
  signal: AbortSignal;
  resolveRemote: (result: AskResult) => boolean;
}

export interface AskCloseEvent {
  toolCallId: string;
  resolvedBy: "local" | "remote";
}

export interface BrokerConfig {
  enabled: boolean;
  transport: "auto" | "http" | "herdr-doc";
  baseUrl: string;
  token: string;
  machine: string;
  paneId?: string;
  agent: string;
  expiresInSeconds: number;
  deskDwellSeconds?: number;
  approvalContext: boolean;
}

interface BrokerAnswerPayload {
  header?: string;
  question?: string;
  selectedOptions?: string[];
  selected?: string[];
  customText?: string | null;
  text?: string | null;
  rawText?: string | null;
}

interface BrokerStatusPayload {
  status?: string;
  answers?: BrokerAnswerPayload[];
  autopilot?: boolean;
  resolved_by?: string;
}

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(lowered)) return true;
    if (["0", "false", "no", "off"].includes(lowered)) return false;
  }
  return fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  for (const suffix of ["/v1/broker/questions", "/v1/broker/approvals/claude", "/v1/inbox"]) {
    if (trimmed.endsWith(suffix)) {
      return trimmed.slice(0, -suffix.length);
    }
  }
  return trimmed;
}

function readConfigFile(env: Record<string, string | undefined>): Record<string, unknown> {
  const rawPath = (env.AGENT_BROKER_CONFIG ?? "").trim();
  const path = rawPath
    ? rawPath.startsWith("~/")
      ? join(homedir(), rawPath.slice(2))
      : rawPath
    : DEFAULT_CONFIG_PATH;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function resolveBrokerConfig(
  env: Record<string, string | undefined> = process.env,
): BrokerConfig {
  const fileCfg = readConfigFile(env);
  const enabled = parseBool(env.AGENT_BROKER_ENABLED ?? fileCfg.enabled, true);
  const rawTransport = String(env.AGENT_BROKER_TRANSPORT ?? fileCfg.transport ?? "auto")
    .trim()
    .toLowerCase();
  const transport: BrokerConfig["transport"] =
    rawTransport === "http" || rawTransport === "herdr-doc" ? rawTransport : "auto";

  const rawUrl = String(
    env.AGENT_BROKER_URL ?? env.AGENT_INBOX_URL ?? fileCfg.url ?? "",
  ).trim();
  const token = String(
    env.AGENT_INBOX_TOKEN ?? env.AGENT_BROKER_TOKEN ?? fileCfg.token ?? "",
  ).trim();
  const machine = String(
    env.HERDR_MACHINE ?? fileCfg.machine ?? hostname().split(".")[0] ?? "local",
  ).trim();
  const paneId = (env.HC_TERMINAL_ID ?? env.HERDR_PANE_ID ?? "").trim() || undefined;
  const agent = (env.HERDR_AGENT ?? "pi").trim() || "pi";
  const expiresInSeconds = clampInt(
    env.AGENT_BROKER_EXPIRES_SECONDS ?? fileCfg.expires_in_seconds,
    DEFAULT_EXPIRES_SECONDS,
    MIN_EXPIRES_SECONDS,
    MAX_EXPIRES_SECONDS,
  );
  const rawDwell = env.AGENT_BROKER_DESK_DWELL_SECONDS ?? fileCfg.desk_dwell_seconds;
  const deskDwellSeconds =
    rawDwell !== undefined && String(rawDwell).trim() !== ""
      ? clampInt(rawDwell, 0, 0, 300)
      : undefined;

  return {
    enabled,
    transport,
    baseUrl: normalizeBaseUrl(rawUrl),
    token,
    machine,
    paneId,
    agent,
    expiresInSeconds,
    deskDwellSeconds,
    approvalContext: parseBool(
      env.AGENT_BROKER_APPROVAL_CONTEXT ?? fileCfg.approval_context,
      false,
    ),
  };
}

export function mapBrokerAnswersToAskResult(
  questions: AskQuestion[],
  brokerAnswers: BrokerAnswerPayload[],
  autopilot?: boolean,
): AskResult {
  const answers: AskAnswer[] = questions.map((question, index) => {
    const matched =
      brokerAnswers.find(
        (candidate) =>
          (candidate.header && candidate.header === question.header) ||
          (candidate.question && candidate.question === question.question),
      ) ?? brokerAnswers[index];
    const rawSelected = Array.isArray(matched?.selectedOptions)
      ? matched.selectedOptions
      : Array.isArray(matched?.selected)
        ? matched.selected
        : [];
    const selected = rawSelected.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    const rawCustom = matched?.customText ?? matched?.text;
    const custom =
      typeof rawCustom === "string" && rawCustom.trim().length > 0
        ? rawCustom.trim()
        : undefined;
    return {
      question: question.question,
      header: question.header,
      selected,
      ...(custom ? { custom } : {}),
    };
  });
  return { cancelled: false, answers, ...(autopilot ? { autopilot: true } : {}) };
}

function resolveHerdrCoreSocket(env: Record<string, string | undefined>): string | undefined {
  const explicit = (env.HC_TERMINAL_SOCKET ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;

  const session = (env.HC_SESSION ?? "default").trim() || "default";
  const runtimeDir = (env.XDG_RUNTIME_DIR ?? "").trim();
  if (runtimeDir) {
    const candidate = join(runtimeDir, "herdr-core", `${session}.sock`);
    if (existsSync(candidate)) return candidate;
  }

  const stateHome = (env.XDG_STATE_HOME ?? "").trim() || join(homedir(), ".local", "state");
  const candidate = join(stateHome, "herdr-core", session, `${session}.sock`);
  if (existsSync(candidate)) return candidate;
  return undefined;
}

function herdrRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = `pqb:${randomBytes(6).toString("hex")}`;
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    const conn = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      fn();
    };
    conn.setTimeout(timeoutMs);
    conn.on("connect", () => conn.write(frame));
    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      finish(() => {
        try {
          const resp = JSON.parse(line) as { result?: unknown; error?: unknown };
          if (resp.error !== undefined && resp.error !== null) {
            reject(new Error(String(resp.error)));
          } else {
            resolve(resp.result);
          }
        } catch (err) {
          reject(err);
        }
      });
    });
    conn.on("timeout", () => finish(() => reject(new Error("herdr-core RPC timeout"))));
    conn.on("error", (err) => finish(() => reject(err)));
    conn.on("end", () => finish(() => reject(new Error("herdr-core closed connection"))));
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildBrokerPayload(
  requestId: string,
  questions: AskQuestion[],
  cfg: BrokerConfig,
  approval?: ApprovalContext,
): Record<string, unknown> {
  const sendApproval =
    cfg.approvalContext &&
    approval !== undefined &&
    questions.length === 1 &&
    approval.command.length <= MAX_APPROVAL_COMMAND_CHARS;
  return {
    ...(sendApproval ? { approval } : {}),
    request_id: requestId,
    questions: questions.map((item) => ({
      header: item.header.trim().slice(0, 48),
      question: item.question.trim().slice(0, 1200),
      options: item.options.map((option) => {
        const description = option.description?.trim().slice(0, 400);
        return {
          label: option.label.trim().slice(0, 120),
          ...(description ? { description } : {}),
        };
      }),
      multiSelect: Boolean(item.multiSelect),
      allowText: item.allowText ?? true,
    })),
    machine: cfg.machine,
    agent: cfg.agent,
    ...(cfg.paneId ? { pane_id: cfg.paneId } : {}),
    expires_in_seconds: cfg.expiresInSeconds,
    ...(cfg.deskDwellSeconds !== undefined ? { desk_dwell_seconds: cfg.deskDwellSeconds } : {}),
  };
}

interface ActiveBrokerSession {
  cancel: (reason: string) => void;
}

export function startHttpQuestionBroker(
  event: AskOpenEvent,
  cfg: BrokerConfig,
  fetchFn: typeof fetch = fetch,
): ActiveBrokerSession {
  const requestId = `piq_${randomBytes(8).toString("hex")}`;
  const controller = new AbortController();
  const signal = AbortSignal.any([event.signal, controller.signal]);
  let posted = false;
  let cancelled = false;
  let finished = false;

  const headers = {
    Authorization: `Bearer ${cfg.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const baseEndpoint = `${cfg.baseUrl}/v1/broker/questions`;
  const itemEndpoint = `${baseEndpoint}/${encodeURIComponent(requestId)}`;

  const sendCancel = (reason: string) => {
    if (!posted || finished) return;
    finished = true;
    void fetchFn(`${itemEndpoint}?reason=${encodeURIComponent(reason)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  };

  void (async () => {
    try {
      const postRes = await fetchFn(baseEndpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(buildBrokerPayload(requestId, event.questions, cfg, event.approval)),
        signal,
      });
      if (!postRes.ok) return;
      posted = true;
      if (cancelled || signal.aborted) {
        sendCancel("answered_at_desk");
        return;
      }

      const deadline = Date.now() + cfg.expiresInSeconds * 1000;
      while (!signal.aborted && Date.now() < deadline) {
        const pollRes = await fetchFn(`${itemEndpoint}?wait_ms=${POLL_WAIT_MS}`, {
          method: "GET",
          headers,
          signal,
        });
        if (!pollRes.ok) return;
        const body = (await pollRes.json()) as BrokerStatusPayload;
        if (body.status === "answered" && Array.isArray(body.answers)) {
          finished = true;
          const autopilot = body.autopilot === true || body.resolved_by === "autopilot";
          event.resolveRemote(mapBrokerAnswersToAskResult(event.questions, body.answers, autopilot));
          return;
        }
        if (body.status === "cancelled" || body.status === "expired") {
          finished = true;
          return;
        }
      }
    } catch {
      // Never disturb the local TUI on broker/network errors or aborts.
    }
  })();

  return {
    cancel: (reason: string) => {
      if (cancelled) return;
      cancelled = true;
      controller.abort();
      sendCancel(reason);
    },
  };
}

function startHerdrDocQuestionBroker(
  event: AskOpenEvent,
  cfg: BrokerConfig,
  env: Record<string, string | undefined>,
): ActiveBrokerSession | undefined {
  const socketPath = resolveHerdrCoreSocket(env);
  if (!socketPath) return undefined;

  const requestId = `piq_${randomBytes(8).toString("hex")}`;
  const reqKey = `agent.broker.question.req.${requestId}`;
  const respKey = `agent.broker.question.${requestId}`;
  const controller = new AbortController();
  const signal = AbortSignal.any([event.signal, controller.signal]);
  let posted = false;
  let cancelled = false;
  let finished = false;

  const sendCancel = (reason: string) => {
    if (!posted || finished) return;
    finished = true;
    void herdrRpc(socketPath, "doc.set", {
      name: reqKey,
      value: { action: "cancel", reason },
      version: 1,
    }).catch(() => {});
  };

  void (async () => {
    try {
      await herdrRpc(socketPath, "doc.set", {
        name: reqKey,
        value: buildBrokerPayload(requestId, event.questions, cfg, event.approval),
        version: 0,
      });
      posted = true;
      if (cancelled || signal.aborted) {
        sendCancel("answered_at_desk");
        return;
      }
      const deadline = Date.now() + cfg.expiresInSeconds * 1000;
      while (!signal.aborted && Date.now() < deadline) {
        try {
          const doc = (await herdrRpc(socketPath, "doc.get", { name: respKey })) as
            | { value?: BrokerStatusPayload }
            | undefined;
          const body = doc?.value;
          if (body?.status === "answered" && Array.isArray(body.answers)) {
            finished = true;
            const autopilot = body.autopilot === true || body.resolved_by === "autopilot";
            event.resolveRemote(mapBrokerAnswersToAskResult(event.questions, body.answers, autopilot));
            return;
          }
          if (body?.status === "cancelled" || body?.status === "expired") {
            finished = true;
            return;
          }
        } catch {
          // Ignore transient poll errors while the local TUI remains open.
        }
        await sleep(DOC_POLL_MS, signal);
      }
    } catch {
      // Never disturb the local TUI on socket errors.
    }
  })();

  return {
    cancel: (reason: string) => {
      if (cancelled) return;
      cancelled = true;
      controller.abort();
      sendCancel(reason);
    },
  };
}

const LIVE_SUPERVISOR_STATES = new Set(["working", "idle", "done", "blocked"]);

interface HerdrTerminalSummary {
  state?: string;
  parent?: string | null;
  status?: { state?: string } | null;
}

export async function hasLiveSupervisorParent(
  paneId: string | undefined,
  env: Record<string, string | undefined>,
  rpcFn: typeof herdrRpc = herdrRpc,
): Promise<boolean> {
  if (!paneId || parseBool(env.AGENT_BROKER_IGNORE_PARENT, false)) return false;
  const socketPath = resolveHerdrCoreSocket(env);
  if (!socketPath) return false;
  try {
    const self = (await rpcFn(socketPath, "terminal.get", { terminal: paneId }, 1_000)) as
      | HerdrTerminalSummary
      | undefined;
    const parentAddr = typeof self?.parent === "string" ? self.parent.trim() : "";
    if (!parentAddr) return false;
    const parent = (await rpcFn(socketPath, "terminal.get", { terminal: parentAddr }, 1_000)) as
      | HerdrTerminalSummary
      | undefined;
    if (!parent || parent.state !== "live") return false;
    const parentState = parent.status?.state;
    return typeof parentState === "string" && LIVE_SUPERVISOR_STATES.has(parentState);
  } catch {
    return false;
  }
}

export default function questionBrokerExtension(
  pi: ExtensionAPI,
  options?: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    rpcFn?: typeof herdrRpc;
  },
): void {
  const active = new Map<string, ActiveBrokerSession>();
  const env = options?.env ?? process.env;
  const fetchFn = options?.fetchFn ?? fetch;
  const rpcFn = options?.rpcFn ?? herdrRpc;

  pi.events.on("ask-user-question:open", (raw: unknown) => {
    const event = raw as AskOpenEvent | undefined;
    if (!event?.toolCallId || !Array.isArray(event.questions) || typeof event.resolveRemote !== "function") {
      return;
    }
    const cfg = resolveBrokerConfig(env);
    if (!cfg.enabled) return;

    let cancelledBeforeStart = false;
    const placeholder: ActiveBrokerSession = {
      cancel: () => {
        cancelledBeforeStart = true;
      },
    };
    active.set(event.toolCallId, placeholder);

    void (async () => {
      if (await hasLiveSupervisorParent(cfg.paneId, env, rpcFn)) {
        if (active.get(event.toolCallId) === placeholder) {
          active.delete(event.toolCallId);
        }
        return;
      }
      if (cancelledBeforeStart || event.signal.aborted) {
        if (active.get(event.toolCallId) === placeholder) {
          active.delete(event.toolCallId);
        }
        return;
      }

      let session: ActiveBrokerSession | undefined;
      if ((cfg.transport === "auto" || cfg.transport === "http") && cfg.baseUrl && cfg.token) {
        session = startHttpQuestionBroker(event, cfg, fetchFn);
      } else if (cfg.transport === "herdr-doc") {
        session = startHerdrDocQuestionBroker(event, cfg, env);
      }
      if (session) {
        active.set(event.toolCallId, session);
      } else if (active.get(event.toolCallId) === placeholder) {
        active.delete(event.toolCallId);
      }
    })();
  });

  pi.events.on("ask-user-question:close", (raw: unknown) => {
    const event = raw as AskCloseEvent | undefined;
    if (!event?.toolCallId) return;
    const session = active.get(event.toolCallId);
    if (!session) return;
    active.delete(event.toolCallId);
    if (event.resolvedBy !== "remote") {
      session.cancel("answered_at_desk");
    }
  });

  pi.on("session_shutdown", () => {
    for (const [id, session] of active.entries()) {
      active.delete(id);
      session.cancel("session_shutdown");
    }
  });
}
