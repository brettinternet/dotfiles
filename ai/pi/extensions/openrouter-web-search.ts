import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const RESPONSES_URL = "https://openrouter.ai/api/v1/responses";


function selectModel(ctx: ExtensionContext) {
  if (ctx.model?.provider === "openrouter") return ctx.model;

  const model = ctx.modelRegistry
    .getAll()
    .find((candidate) => candidate.provider === "openrouter");
  if (!model) throw new Error("No OpenRouter model is configured in Pi");
  return model;
}

function requestHeaders(
  apiKey: string,
  providerHeaders: Record<string, string | null> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  for (const [name, value] of Object.entries(providerHeaders ?? {})) {
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function collectResponse(value: unknown): { texts: string[]; urls: string[] } {
  const texts: string[] = [];
  const urls: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;

    const record = node as Record<string, unknown>;
    if (
      (record.type === "output_text" || record.type === "text") &&
      typeof record.text === "string" &&
      record.text.trim()
    ) {
      texts.push(record.text.trim());
    }
    if (typeof record.url === "string" && /^https?:\/\//u.test(record.url)) {
      urls.push(record.url);
    }
    Object.values(record).forEach(visit);
  };
  const root =
    value && typeof value === "object" && "output" in value
      ? (value as { output?: unknown }).output ?? value
      : value;
  visit(root);
  return { texts, urls };
}

async function runSearch(
  query: string,
  modelId: string,
  headers: Record<string, string>,
  maxResults: number,
  signal: AbortSignal | undefined,
): Promise<{ query: string; answer: string; urls: string[] }> {
  const response = await fetch(RESPONSES_URL, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: modelId,
      input: query,
      instructions:
        "Search the web before answering. Give a concise answer grounded in the results and include source citations.",
      tools: [
        {
          type: "openrouter:web_search",
          parameters: {
            engine: "perplexity",
            max_results: maxResults,
            max_total_results: maxResults,
          },
        },
      ],
      tool_choice: "required",
      max_output_tokens: 4000,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 500);
    throw new Error(
      `OpenRouter web search failed (${response.status}): ${detail || response.statusText}`,
    );
  }

  const payload: unknown = await response.json();
  const { texts, urls } = collectResponse(payload);
  if (texts.length === 0) {
    throw new Error(`OpenRouter web search returned no answer text for query: ${query}`);
  }

  return {
    query,
    answer: texts.join("\n\n"),
    urls: [...new Set(urls)],
  };
}

export default function openRouterWebSearch(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web through OpenRouter using its Perplexity search engine. Accepts a single query or a queries array for parallel searches. Returns grounded answers and source URLs.",
    promptSnippet:
      "Use for current information and web research. Cite the returned source URLs.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Single web search query" })),
      queries: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          maxItems: 8,
          description: "Multiple search queries to run in parallel",
        }),
      ),
      maxResults: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 20,
          description: "Maximum search results per query (default: 5)",
        }),
      ),
      workflow: Type.Optional(
        Type.String({
          description: "Accepted for compatibility with researcher prompts; ignored.",
        }),
      ),
    }),
    async execute(_callId, params, signal, _onUpdate, ctx) {
      const queries = [
        ...(params.query?.trim() ? [params.query.trim()] : []),
        ...(params.queries?.map((q) => q.trim()).filter(Boolean) ?? []),
      ];
      if (queries.length === 0) {
        throw new Error("OpenRouter web search requires a non-empty `query` or `queries` array");
      }

      const model = selectModel(ctx);
      const maxResults = params.maxResults ?? 5;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok || !auth.apiKey) {
        throw new Error(
          `OpenRouter authentication failed: ${auth.ok ? "API key unavailable" : auth.error}`,
        );
      }

      const headers = requestHeaders(auth.apiKey, auth.headers);
      const settled = await Promise.allSettled(
        queries.map((query) => runSearch(query, model.id, headers, maxResults, signal)),
      );
      const successes: Array<{ query: string; answer: string; urls: string[] }> = [];
      const failures: Array<{ query: string; error: string }> = [];
      for (let index = 0; index < settled.length; index += 1) {
        const outcome = settled[index];
        if (outcome.status === "fulfilled") {
          successes.push(outcome.value);
        } else {
          const message =
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          failures.push({ query: queries[index], error: message });
        }
      }
      if (successes.length === 0) {
        throw new Error(failures.map((item) => item.error).join("; "));
      }

      const allUrls = [...new Set(successes.flatMap((result) => result.urls))];
      const sections =
        queries.length === 1
          ? [successes[0].answer]
          : [
              ...successes.map((result) => `## ${result.query}\n\n${result.answer}`),
              ...failures.map((item) => `## ${item.query}\n\nSearch failed: ${item.error}`),
            ];
      const body = sections.join("\n\n---\n\n");
      const sources = allUrls.length > 0
        ? `\n\nSources:\n${allUrls.map((url) => `- ${url}`).join("\n")}`
        : "";
      return {
        content: [{ type: "text", text: body + sources }],
        details: {
          model: model.id,
          engine: "perplexity",
          queries,
          sources: allUrls,
          ...(failures.length > 0 ? { failures } : {}),
        },
      };
    },
  });
}
