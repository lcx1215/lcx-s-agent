import { describe, expect, it, vi } from "vitest";
import type { LocalLabelResult } from "./finance-news-annotation.js";
import { createResidentLocalClassifier } from "./local-specialist-client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const residentOk = (label: string | null) =>
  jsonResponse({
    details: {
      status: "completed_requires_review",
      result: label ? { label } : undefined,
    },
  });

describe("createResidentLocalClassifier", () => {
  it("uses the resident worker when it responds", async () => {
    const classify = vi.fn(async () => residentOk("finance"));
    const client = await createResidentLocalClassifier({
      fetchImpl: classify as unknown as typeof fetch,
    });
    expect(client.source).toBe("resident");
    const out = await client.classify("Fed holds rates steady");
    expect(out.label).toBe("finance");
    expect(out.status).toBe("completed_requires_review");
    // The probe plus one real call: two requests to the endpoint.
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("falls back to a local worker when the resident endpoint is unreachable", async () => {
    const resident = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const localClassify: LocalLabelResult = {
      label: "technology",
      status: "completed_requires_review",
    };
    const factory = vi.fn(async () => ({
      classify: async () => localClassify,
      stop: async () => undefined,
    }));
    const client = await createResidentLocalClassifier({
      fetchImpl: resident as unknown as typeof fetch,
      localClassifierFactory: factory,
    });
    expect(client.source).toBe("local");
    expect(await client.classify("Nvidia earnings")).toEqual(localClassify);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("reports source none and never throws when unreachable and fallback is off", async () => {
    const resident = vi.fn(async () => jsonResponse({ error: "boom" }, 500));
    const factory = vi.fn(async () => ({
      classify: async () => ({ label: "other", status: "completed_requires_review" }),
      stop: async () => undefined,
    }));
    const client = await createResidentLocalClassifier({
      fetchImpl: resident as unknown as typeof fetch,
      localFallback: false,
      localClassifierFactory: factory,
    });
    expect(client.source).toBe("none");
    const out = await client.classify("anything");
    expect(out.label).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });
});
