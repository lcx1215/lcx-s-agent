/**
 * Builds the LCX Console macOS app bundle from one source of truth.
 *
 * Why this exists: the first hand-built bundle shipped without
 * `CFBundleExecutable`, so double-click failed with "its executable is
 * missing". Three copies (Desktop / ~Applications / state) were patched by
 * hand and could drift. This script regenerates the bundle deterministically
 * and refreshes LaunchServices, so a rebuild never repeats that class of bug.
 *
 * ONE app is built: "LCX 驾驶舱" -> DeepSeek Harness front-end, LCX back-end.
 * Two variants used to ship (dsh + dashboard) with different bundle ids; that
 * produced duplicate Dock icons and 17 stale LaunchServices registrations.
 * Both variants now share one bundle; keep the type only for call compat.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-console-app.ts
 *   node --import tsx scripts/operator/lcx-console-app.ts --target ~/Applications
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const ICON_SRC = path.join(REPO, "ops", "desktop", "lcx-console", "icon.svg");
// A checked-in icns keeps rebuilds independent of Quick Look: qlmanage fails
// under restricted sandboxes ("sandbox initialization failed"), and the icon
// only changes when icon.svg does. Regenerate with --rebuild-icon when needed.
const ICNS_SRC = path.join(REPO, "ops", "desktop", "lcx-console", "LCXConsole.icns");
const ICNS_NAME = "LCXConsole.icns";

/** Kept for call-site compatibility; one app now covers both former variants. */
export type AppVariant = "dsh" | "dashboard";

const APP_BUNDLE_ID = "ai.lcx.console.dashboard";
const APP_DISPLAY_NAME = "LCX 驾驶舱";

function infoPlist(_variant: AppVariant): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleIdentifier</key><string>${APP_BUNDLE_ID}</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>LCXConsole</string>
  <key>CFBundleIconFile</key><string>${ICNS_NAME}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

function buildIcon(tmp: string, rebuild: boolean): string {
  // Prefer the checked-in icns; it is already validated and avoids Quick Look.
  if (!rebuild && fs.existsSync(ICNS_SRC)) {
    return ICNS_SRC;
  }
  if (!fs.existsSync(ICON_SRC)) {
    throw new Error(`icon source missing: ${ICON_SRC}`);
  }
  // qlmanage renders SVG -> PNG; sips/iconutil assemble the .icns.
  execFileSync("qlmanage", ["-t", "-s", "1024", "-o", tmp, ICON_SRC], { stdio: "ignore" });
  const png = path.join(tmp, `${path.basename(ICON_SRC)}.png`);
  if (!fs.existsSync(png)) {
    throw new Error(`qlmanage did not produce ${png}`);
  }
  const iconset = path.join(tmp, "LCXConsole.iconset");
  fs.mkdirSync(iconset, { recursive: true });
  const sizes: Array<[number, string]> = [
    [16, "icon_16x16.png"],
    [32, "icon_32x32.png"],
    [128, "icon_128x128.png"],
    [256, "icon_256x256.png"],
    [512, "icon_512x512.png"],
  ];
  for (const [size, name] of sizes) {
    execFileSync(
      "sips",
      ["-z", String(size), String(size), png, "--out", path.join(iconset, name)],
      {
        stdio: "ignore",
      },
    );
  }
  // Retina @2x variants reuse the next size up.
  fs.copyFileSync(path.join(iconset, "icon_32x32.png"), path.join(iconset, "icon_16x16@2x.png"));
  fs.copyFileSync(
    path.join(iconset, "icon_256x256.png"),
    path.join(iconset, "icon_128x128@2x.png"),
  );
  fs.copyFileSync(
    path.join(iconset, "icon_512x512.png"),
    path.join(iconset, "icon_256x256@2x.png"),
  );
  fs.copyFileSync(
    path.join(iconset, "icon_512x512.png"),
    path.join(iconset, "icon_512x512@2x.png"),
  );
  const icns = path.join(tmp, ICNS_NAME);
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", icns], { stdio: "ignore" });
  if (!fs.existsSync(icns)) {
    throw new Error("iconutil did not produce an icns");
  }
  return icns;
}

function lsregister(appPath: string): void {
  const tool =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  if (!fs.existsSync(tool)) {
    return;
  }
  // Without this, LaunchServices keeps a cached (broken) bundle record and
  // still reports "executable is missing" after the plist is fixed.
  execFileSync(tool, ["-f", appPath], { stdio: "ignore" });
}

export function buildApp(
  targetDir: string,
  rebuildIcon = false,
  register = true,
  variant: AppVariant = "dsh",
): string {
  const appPath = path.join(targetDir, `${APP_DISPLAY_NAME}.app`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-console-icon-"));
  try {
    const icns = buildIcon(tmp, rebuildIcon);
    if (fs.existsSync(appPath)) {
      // Replace atomically enough for local use; never touch user data dirs.
      fs.rmSync(appPath, { recursive: true, force: true });
    }
    const macos = path.join(appPath, "Contents", "MacOS");
    const resources = path.join(appPath, "Contents", "Resources");
    fs.mkdirSync(macos, { recursive: true });
    fs.mkdirSync(resources, { recursive: true });

    fs.writeFileSync(path.join(appPath, "Contents", "Info.plist"), infoPlist(variant));
    fs.copyFileSync(icns, path.join(resources, ICNS_NAME));

    // Native WKWebView app. No Chrome --app shell: that spawned a browser
    // process and made every app open look like "a web page popped up".
    const swiftSource = path.join(REPO, "ops", "desktop", "lcx-console", "LCXConsole.swift");
    const swiftBinary = path.join(REPO, "ops", "desktop", "lcx-console", "LCXConsoleNative");
    execFileSync("/usr/bin/swiftc", ["-O", "-o", swiftBinary, swiftSource], {
      stdio: "pipe",
    });
    const appBinary = path.join(macos, "LCXConsole");
    fs.copyFileSync(swiftBinary, appBinary);
    fs.chmodSync(appBinary, 0o755);

    if (register) {
      lsregister(appPath);
    }
    return appPath;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const index = args.indexOf("--target");
  const target =
    index === -1 ? path.join(os.homedir(), "Desktop") : path.resolve(args[index + 1] ?? "");
  const rebuildIcon = args.includes("--rebuild-icon");
  // Formerly built two variant bundles (dsh + dashboard), which duplicated Dock icons.
  // Both flags still work but now resolve to the single unified app.
  const variant: AppVariant = args.includes("--only-dsh") ? "dsh" : "dashboard";
  const appPath = buildApp(target, rebuildIcon, true, variant);
  process.stdout.write(`LCX 驾驶舱 built: ${appPath}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = path.resolve(new URL(import.meta.url).pathname);
if (invokedPath !== null && invokedPath === modulePath) {
  main();
}
