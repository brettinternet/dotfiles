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
});
