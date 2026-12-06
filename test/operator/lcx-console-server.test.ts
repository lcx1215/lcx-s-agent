import { describe, expect, it } from "vitest";
import {
  BACKEND,
  DEFAULT_PORT,
  makeSessionKey,
  readSessions,
  readSystemStatus,
  writeSessions,
} from "../../scripts/operator/lcx-console-server.ts";
import {
  BRAND,
  BRAND_EN,
  HTML,
  ICON_SVG,
  loadHtml,
} from "../../scripts/operator/lcx-console-ui.ts";

describe("LCX Console", () => {
  it("brands the UI as the LCX console", () => {
    expect(BRAND).toContain("LCX");
    expect(BRAND_EN).toBe("LCX Console");
    expect(HTML).toContain(BRAND);
    expect(HTML).toContain("<title>");
  });

  it("serves a self-contained UI with no external dependencies", () => {
    expect(HTML).not.toMatch(/<script[^>]+src=/iu);
    expect(HTML).not.toMatch(/<link[^>]+href="https?:/iu);
    expect(HTML).toContain("sessionKey");
    expect(HTML).toContain("/sessions");
  });

  it("ships the Codex-parity interaction surface", () => {
    // Command palette, markdown renderer, tool folds, copy affordances.
    expect(HTML).toContain('id="pmask"');
    expect(HTML).toContain("function md(");
    expect(HTML).toContain("codeblock");
    expect(HTML).toContain("data-copy-code");
    expect(HTML).toContain('details class="fold"');
    expect(HTML).toContain("⌘K");
    expect(HTML).toContain("data-rename");
  });

  it("exposes model and thinking pickers wired to the agent payload", () => {
    // The pickers must exist AND the request body must carry the values, or the
    // UI is decorative and the backend never sees the choice.
    expect(HTML).toContain('id="model"');
    expect(HTML).toContain('id="think"');
    expect(HTML).toContain("deepseek-v4-pro");
    expect(HTML).toContain("adaptive");
    expect(HTML).toContain("body.thinking = prefs.thinking");
    expect(HTML).toContain("body.model = prefs.model");
    expect(HTML).toContain("lcx.console.prefs.v1");
  });

  it("has no unresolved template placeholders after branding", () => {
    expect(HTML).not.toContain("{{BRAND");
    expect(HTML).toContain(BRAND);
    expect(HTML).toContain(BRAND_EN);
  });

  it("loads the document from disk so edits apply without a rebuild", () => {
    const fresh = loadHtml();
    expect(fresh.length).toBeGreaterThan(10_000);
    expect(fresh).toBe(HTML);
  });

  it("ships an inline SVG icon with the brand gradient", () => {
    expect(ICON_SVG).toContain("<svg");
    expect(ICON_SVG).toContain("#5b8cff");
    expect(HTML).toContain("/icon.svg");
  });

  it("projects a bounded, honest system status (never invents funding)", async () => {
    const status = await readSystemStatus();
    expect(status.boundary).toBe("read_only_status_projection");
    expect(typeof status.audit?.available).toBe("boolean");
    expect(typeof status.audit?.errors).toBe("number");
    // No balance receipt exists: the UI must say unknown, not "available".
    expect(status.model.available).toBe(false);
    expect(status.model.note).toContain("unknown");
  });

  it("wires a live health chip that cannot show green on audit errors", () => {
    expect(HTML).toContain('id="health"');
    expect(HTML).toContain('fetch("/api/status"');
    // The error branch must take precedence over the "normal" branch.
    expect(HTML).toContain('cls += " err"');
    expect(HTML.indexOf('cls += " err"')).toBeLessThan(HTML.indexOf('cls += " ok"'));
  });

  it("issues valid per-conversation session keys", () => {
    expect(makeSessionKey("6be4a2816fc3")).toBe("agent:main:console-6be4a2816fc3");
    // Agent ids must be path-safe: invalid characters are stripped.
    expect(makeSessionKey("!!!abc__")).toBe("agent:main:console-abc__");
    expect(makeSessionKey("x")).toMatch(/^agent:main:console-[a-z0-9_-]{1,24}$/u);
  });

  it("points the loopback proxy at the LCX serve agent endpoint", () => {
    expect(DEFAULT_PORT).toBe(8789);
    expect(BACKEND).toBe("http://127.0.0.1:8788");
  });

  it("round-trips session metadata through the state dir", async () => {
    const original = process.env.OPENCLAW_STATE_DIR;
    const dir = `/tmp/lcx-console-test-${Date.now()}`;
    process.env.OPENCLAW_STATE_DIR = dir;
    try {
      const session = {
        id: "abc123",
        title: "会话",
        sessionKey: makeSessionKey("abc123"),
        messages: [{ role: "me", text: "hi" }],
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
      };
      await writeSessions([session]);
      expect(await readSessions()).toEqual([session]);
    } finally {
      if (original === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = original;
      }
    }
  });
});
