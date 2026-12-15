import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../scripts/operator/lcx-console-app.ts";

// Regression guard for the bug that made the first hand-built bundle
// undouble-clickable: Info.plist must declare CFBundleExecutable and the binary
// must exist. Now native WKWebView (not a Chrome --app shell), so no browser
// process should be spawned when the owner opens the app.
describe.skipIf(process.platform !== "darwin")("LCX Console app bundle", () => {
  const built: string[] = [];

  afterEach(() => {
    for (const dir of built.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function buildToTemp(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-app-test-"));
    built.push(dir);
    // register=false: never touch the machine's LaunchServices database.
    return buildApp(dir, false, false);
  }

  it("declares CFBundleExecutable so LaunchServices can find the entrypoint", () => {
    const appPath = buildToTemp();
    const plist = fs.readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8");
    expect(plist).toContain("<key>CFBundleExecutable</key><string>LCXConsole</string>");
    expect(plist).toContain("<key>CFBundlePackageType</key><string>APPL</string>");
    // The declared executable must actually exist next to the plist.
    expect(fs.existsSync(path.join(appPath, "Contents", "MacOS", "LCXConsole"))).toBe(true);
  });

  it("ships a native Mach-O executable, not a Chrome --app shell", () => {
    const appPath = buildToTemp();
    const exe = path.join(appPath, "Contents", "MacOS", "LCXConsole");
    expect(fs.statSync(exe).mode & 0o111).toBeGreaterThan(0);
    // WKWebView binary: no bash shebang, no Chrome dependency baked in.
    const head = fs.readFileSync(exe).subarray(0, 8).toString("hex");
    expect(head).toMatch(/^cffaedfe|^feedfacf/); // Mach-O 64-bit / universal magic
    expect(fs.existsSync(path.join(appPath, "Contents", "MacOS", "launch"))).toBe(false);
  });

  it("ships the declared icon file", () => {
    const appPath = buildToTemp();
    const icns = path.join(appPath, "Contents", "Resources", "LCXConsole.icns");
    expect(fs.existsSync(icns)).toBe(true);
    expect(fs.statSync(icns).size).toBeGreaterThan(1000);
  });
});
