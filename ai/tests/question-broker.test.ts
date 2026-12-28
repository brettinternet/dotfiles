import { describe, expect, test } from "bun:test";
import questionBrokerExtension, {
  mapBrokerAnswersToAskResult,
  type AskOpenEvent,
  type AskQuestion,
  type AskResult,
} from "../pi/extensions/question-broker.ts";

function makeFakePi() {
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
  const lifecycleHandlers = new Map<string, Array<() => void>>();
  return {
    pi: {
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const list = eventHandlers.get(name) ?? [];
          list.push(fn);
          eventHandlers.set(name, list);
        },
        emit(name: string, payload: unknown) {
          for (const fn of eventHandlers.get(name) ?? []) {
            fn(payload);
          }
        },
      },
      on(name: string, fn: () => void) {
        const list = lifecycleHandlers.get(name) ?? [];
        list.push(fn);
        lifecycleHandlers.set(name, list);
      },
    },
    emitEvent(name: string, payload: unknown) {
      for (const fn of eventHandlers.get(name) ?? []) {
        fn(payload);
      }
    },
    emitLifecycle(name: string) {
      for (const fn of lifecycleHandlers.get(name) ?? []) {
        fn();
      }
    },
  };
}

const SAMPLE_QUESTIONS: AskQuestion[] = [
  {
    header: "Deploy target",
    question: "Which environment should we deploy?",
    options: [
      { label: "Staging", description: "Deploy to staging first" },
      { label: "Prod", description: "Deploy straight to production" },
    ],
  },
];

describe("question-broker Pi extension", () => {
  test("maps broker answers including custom text back to AskResult", () => {
    const mapped = mapBrokerAnswersToAskResult(SAMPLE_QUESTIONS, [
      { header: "Deploy target", selected: ["Staging"], text: "after smoke tests" },
    ]);
    expect(mapped).toEqual({
      cancelled: false,
      answers: [
        {
          question: "Which environment should we deploy?",
          header: "Deploy target",
          selected: ["Staging"],
          custom: "after smoke tests",
        },
      ],
    });
  });

  test("maps agent PiBrokerQuestionAnswer wire format (selectedOptions + customText)", () => {
    const mapped = mapBrokerAnswersToAskResult(SAMPLE_QUESTIONS, [
      {
        header: "Deploy target",
        question: "Which environment should we deploy?",
        selectedOptions: ["Prod"],
        customText: null,
        rawText: "Prod",
      },
    ]);
    expect(mapped).toEqual({
      cancelled: false,
      answers: [
        {
          question: "Which environment should we deploy?",
          header: "Deploy target",
          selected: ["Prod"],
        },
      ],
    });

    const withCustom = mapBrokerAnswersToAskResult(SAMPLE_QUESTIONS, [
      {
        header: "Deploy target",
        selectedOptions: ["Staging"],
        customText: "canary first",
        rawText: "Staging, canary first",
      },
    ]);
    expect(withCustom.answers[0]).toEqual({
      question: "Which environment should we deploy?",
      header: "Deploy target",
      selected: ["Staging"],
      custom: "canary first",
    });

    const autopilot = mapBrokerAnswersToAskResult(
      SAMPLE_QUESTIONS,
      [{ header: "Deploy target", selectedOptions: ["Staging"] }],
      true,
    );
    expect(autopilot.autopilot).toBe(true);
  });

  test("resolves local TUI when remote Unharness answer wins the race", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ method, url, auth: headers?.Authorization ?? null });

      if (method === "POST") {
        return new Response(JSON.stringify({ request_id: "piq_1", status: "pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          status: "answered",
          answers: [{ header: "Deploy target", selected: ["Prod"] }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const fake = makeFakePi();
    questionBrokerExtension(fake.pi as never, {
      env: {
        AGENT_BROKER_CONFIG: "/nonexistent/agent-broker.json",
        AGENT_INBOX_URL: "https://broker.example.com",
        AGENT_INBOX_TOKEN: "tok-123",
        HERDR_MACHINE: "work-a",
        HC_TERMINAL_ID: "t3",
      },
      fetchFn: fakeFetch,
    });

    let resolved: AskResult | undefined;
    const ac = new AbortController();
    const openEvent: AskOpenEvent = {
      toolCallId: "tc-1",
      questions: SAMPLE_QUESTIONS,
      signal: ac.signal,
      resolveRemote: (value) => {
        resolved = value;
        return true;
      },
    };
    fake.emitEvent("ask-user-question:open", openEvent);
    await Bun.sleep(25);

    expect(resolved).toEqual({
      cancelled: false,
      answers: [
        {
          question: "Which environment should we deploy?",
          header: "Deploy target",
          selected: ["Prod"],
        },
      ],
    });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://broker.example.com/v1/broker/questions");
    expect(calls[0]?.auth).toBe("Bearer tok-123");
    expect(calls[1]?.method).toBe("GET");
    // Remote close should NOT send a DELETE cancellation.
    fake.emitEvent("ask-user-question:close", { toolCallId: "tc-1", resolvedBy: "remote" });
    await Bun.sleep(10);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  test("cancels remote broker request when local desk TUI answers first", async () => {
    const deletes: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST") {
        return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
      }
      if (method === "DELETE") {
        deletes.push(url);
        return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
      }
      // Simulate parked long-poll until aborted.
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const fake = makeFakePi();
    questionBrokerExtension(fake.pi as never, {
      env: {
        AGENT_BROKER_CONFIG: "/nonexistent/agent-broker.json",
        AGENT_INBOX_URL: "https://broker.example.com",
        AGENT_INBOX_TOKEN: "tok-123",
      },
      fetchFn: fakeFetch,
    });

    fake.emitEvent("ask-user-question:open", {
      toolCallId: "tc-2",
      questions: SAMPLE_QUESTIONS,
      signal: new AbortController().signal,
      resolveRemote: () => true,
    } satisfies AskOpenEvent);

    await Bun.sleep(15);
    fake.emitEvent("ask-user-question:close", { toolCallId: "tc-2", resolvedBy: "local" });
    await Bun.sleep(15);

    expect(deletes.length).toBe(1);
    expect(deletes[0]).toContain("reason=answered_at_desk");
  });

  test("sends the approval context only when enabled, since older brokers reject unknown keys", async () => {
    const approval = {
      kind: "command",
      command: "bun test",
      cwd: "/Users/example/dev/app",
      rule_id: "dcg:analysis_incomplete",
      allow_option: "Allow once",
      deny_option: "Deny",
    } as const;
    const post = async (flag: string | undefined, questions: AskQuestion[]) => {
      let body: Record<string, unknown> = {};
      const fake = makeFakePi();
      questionBrokerExtension(fake.pi as never, {
        env: {
          AGENT_BROKER_CONFIG: "/nonexistent/agent-broker.json",
          AGENT_INBOX_URL: "https://broker.example.com",
          AGENT_INBOX_TOKEN: "tok-123",
          AGENT_BROKER_APPROVAL_CONTEXT: flag,
        },
        fetchFn: (async (_input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === "POST") body = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
        }) as typeof fetch,
      });
      fake.emitEvent("ask-user-question:open", {
        toolCallId: "tc-approval",
        questions,
        approval,
        signal: new AbortController().signal,
        resolveRemote: () => true,
      } satisfies AskOpenEvent);
      await Bun.sleep(15);
      return body;
    };

    expect((await post("1", SAMPLE_QUESTIONS)).approval).toEqual(approval);
    expect("approval" in (await post(undefined, SAMPLE_QUESTIONS))).toBe(false);
    // The context names one question's options, so it never rides on a multi-question request.
    expect("approval" in (await post("1", [...SAMPLE_QUESTIONS, ...SAMPLE_QUESTIONS]))).toBe(false);
  });

  test("defers to live supervisor parent agent in herdr-core, but escalates when parent is a plain shell or dead", async () => {
    const fetchCalls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      fetchCalls.push(String(input));
      return new Response(JSON.stringify({ status: "cancelled" }), { status: 200 });
    }) as typeof fetch;

    const terminals: Record<string, Record<string, unknown>> = {
      t4k: { address: "t4k", state: "live", parent: "t21", status: { state: "blocked" } },
      t21: { address: "t21", state: "live", parent: null, status: { state: "done", app: "pi" } },
      t1m: { address: "t1m", state: "live", parent: null, status: null },
      t5x: { address: "t5x", state: "live", parent: "t1m", status: { state: "blocked" } },
    };
    const fakeRpc = async (_sock: string, _method: string, params: Record<string, unknown>) =>
      terminals[String(params.terminal)];

    // Child of live Pi supervisor (`t21` in status=done) must NOT submit to remote broker.
    const supervised = makeFakePi();
    questionBrokerExtension(supervised.pi as never, {
      env: {
        AGENT_BROKER_CONFIG: "/nonexistent/agent-broker.json",
        AGENT_INBOX_URL: "https://broker.example.com",
        AGENT_INBOX_TOKEN: "tok-123",
        HC_TERMINAL_ID: "t4k",
        HC_TERMINAL_SOCKET: "/dev/null",
      },
      fetchFn: fakeFetch,
      rpcFn: fakeRpc,
    });
    supervised.emitEvent("ask-user-question:open", {
      toolCallId: "tc-child",
      questions: SAMPLE_QUESTIONS,
      signal: new AbortController().signal,
      resolveRemote: () => true,
    } satisfies AskOpenEvent);
    await Bun.sleep(20);
    expect(fetchCalls.length).toBe(0);

    // Agent launched from a plain zsh shell (`t1m` has status=null) MUST still escalate.
    const fromShell = makeFakePi();
    questionBrokerExtension(fromShell.pi as never, {
      env: {
        AGENT_BROKER_CONFIG: "/nonexistent/agent-broker.json",
        AGENT_INBOX_URL: "https://broker.example.com",
        AGENT_INBOX_TOKEN: "tok-123",
        HC_TERMINAL_ID: "t5x",
        HC_TERMINAL_SOCKET: "/dev/null",
      },
      fetchFn: fakeFetch,
      rpcFn: fakeRpc,
    });
    fromShell.emitEvent("ask-user-question:open", {
      toolCallId: "tc-shell",
      questions: SAMPLE_QUESTIONS,
      signal: new AbortController().signal,
      resolveRemote: () => true,
    } satisfies AskOpenEvent);
    await Bun.sleep(20);
    expect(fetchCalls.length).toBeGreaterThan(0);
  });
});
