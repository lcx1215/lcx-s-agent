/**
 * LCX Console — branding constants + the HTML document served by
 * lcx-console-server.ts.
 *
 * The markup lives in `lcx-console-ui.html` on purpose: keeping a full HTML/CSS/JS
 * document inside a TypeScript template literal meant escaping every backtick,
 * `${` and `\n` — one missed escape silently broke the file. A real .html asset
 * needs no escaping and can be edited by any tool.
 *
 * `{{BRAND}}` / `{{BRAND_EN}}` are the only substitutions.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BRAND = "LCX 控制台";
export const BRAND_EN = "LCX Console";

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#7b5bff"/>
  </linearGradient></defs>
  <rect x="8" y="8" width="112" height="112" rx="26" fill="url(#g)"/>
  <path d="M30 44l16 16-16 16" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M56 80h30" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round"/>
  <path d="M84 28a34 34 0 0 1 34 34v14a34 34 0 0 1-34 34H72l-14 12v-12a34 34 0 0 1-12-26V62a34 34 0 0 1 34-34z" fill="#0f1115" opacity="0.22"/>
</svg>`;

const HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "lcx-console-ui.html");

function renderBrand(template: string): string {
  return template.replaceAll("{{BRAND_EN}}", BRAND_EN).replaceAll("{{BRAND}}", BRAND);
}

export const HTML = renderBrand(fs.readFileSync(HTML_PATH, "utf8"));

/** Re-read the document from disk (tests / hot reload without restarting). */
export function loadHtml(): string {
  return renderBrand(fs.readFileSync(HTML_PATH, "utf8"));
}
