import { describe, expect, it } from "vitest";
import {
  runFinanceToolPreloop,
  type FinanceToolDefinition,
} from "./configured-finance-model-adapter.js";

const tools: FinanceToolDefinition[] = [
  {
    type: "function",
    function: { name: "get_quote", description: "quote", parameters: { type: "object" } },
  },
];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type PreloopParams = Parameters<typeof runFinanceToolPreloop>[0];

function baseParams(overrides: Partial<PreloopParams> = {}): PreloopParams {
  return {
    endpoint: "https://api.deepseek.com/chat/completions",
    apiKey: "test-key",
    modelId: "deepseek-v4-pro",
    promptText: "Answer.",
    tools,
    executeTool: async () => ({ ok: true }),
    maxRounds: 4,
    signal: new AbortController().signal,
    assertActive: () => {},
    readBody: (response: Response) => response.text(),
    ...overrides,
  };
}

describe("runFinanceToolPreloop", () => {
  it("leaves the prompt unchanged when the model calls no tools", async () => {
    const result = await runFinanceToolPreloop(
      baseParams({
        fetchImpl: (async () =>
          jsonResponse({ choices: [{ message: { content: "{}" } }] })) as unknown as typeof fetch,
      }),
    );
    expect(result.toolCalls).toBe(0);
    expect(result.promptText).toBe("Answer.");
  });

  it("executes a tool call and appends its result as evidence", async () => {
    let call = 0;
    const result = await runFinanceToolPreloop(
      baseParams({
        executeTool: async ({ name }) => ({ source: name, price: 1 }),
        fetchImpl: (async () => {
          call += 1;
          if (call === 1) {
            return jsonResponse({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "c1",
                        type: "function",
                        function: { name: "get_quote", arguments: '{"i":"AAPL"}' },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return jsonResponse({ choices: [{ message: { content: "{}" } }] });
        }) as unknown as typeof fetch,
      }),
    );
    expect(result.toolCalls).toBe(1);
    expect(result.providerCalls).toBe(2);
    expect(result.promptText).toContain("tool_evidence");
    expect(result.promptText).toContain("get_quote");
  });

  it("degrades gracefully when a tool throws", async () => {
    let call = 0;
    const result = await runFinanceToolPreloop(
      baseParams({
        executeTool: async () => {
          throw new Error("boom");
        },
        fetchImpl: (async () => {
          call += 1;
          if (call === 1) {
            return jsonResponse({
              choices: [
                {
                  message: {
                    tool_calls: [{ id: "c1", function: { name: "get_quote", arguments: "{}" } }],
                  },
                },
              ],
            });
          }
          return jsonResponse({ choices: [{ message: { content: "{}" } }] });
        }) as unknown as typeof fetch,
      }),
    );
    expect(result.toolCalls).toBe(1);
    expect(result.promptText).toContain("boom");
  });

  it("stops on a non-OK response and returns no evidence", async () => {
    const result = await runFinanceToolPreloop(
      baseParams({
        fetchImpl: (async () => jsonResponse({ error: "x" }, 429)) as unknown as typeof fetch,
      }),
    );
    expect(result.toolCalls).toBe(0);
    expect(result.promptText).toBe("Answer.");
    expect(result.providerCalls).toBe(1);
  });

  it("bounds the number of rounds", async () => {
    let call = 0;
    const result = await runFinanceToolPreloop(
      baseParams({
        maxRounds: 2,
        fetchImpl: (async () => {
          call += 1;
          return jsonResponse({
            choices: [
              {
                message: {
                  tool_calls: [
                    { id: `c${call}`, function: { name: "get_quote", arguments: "{}" } },
                  ],
                },
              },
            ],
          });
        }) as unknown as typeof fetch,
      }),
    );
    expect(result.providerCalls).toBe(2);
    expect(result.toolCalls).toBe(2);
  });
});
