import type { WireObject } from "./protocol.ts";

// Pi 1.8.0 theme-tokens. A file is data only. In particular, never follow $schema.
export const requiredThemeRoles = [
  "accent", "border", "borderAccent", "borderMuted", "success", "error", "warning", "muted", "dim", "text",
  "thinkingText", "selectedBg", "userMessageBg", "userMessageText", "customMessageBg", "customMessageText",
  "customMessageLabel", "toolPendingBg", "toolSuccessBg", "toolErrorBg", "toolTitle", "toolOutput",
  "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock", "mdCodeBlockBorder", "mdQuote", "mdQuoteBorder",
  "mdHr", "mdListBullet", "toolDiffAdded", "toolDiffRemoved", "toolDiffContext", "syntaxComment", "syntaxKeyword",
  "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation",
  "thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium", "thinkingHigh", "thinkingXhigh", "bashMode",
];
const roles = new Set([...requiredThemeRoles, "scrollbarTrack", "scrollbarThumb", "searchMatchBg", "searchMatchText", "thinkingMax"]);
const basic = ["000000", "800000", "008000", "808000", "000080", "800080", "008080", "c0c0c0",
  "808080", "ff0000", "00ff00", "ffff00", "0000ff", "ff00ff", "00ffff", "ffffff"];
const hex = (rgb: number[]) => "#" + rgb.map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
function indexColor(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 255) return;
  if (index < 16) return "#" + basic[index];
  if (index >= 232) return hex(Array(3).fill(8 + (index - 232) * 10));
  return hex([36, 6, 1].map(step => [0, 95, 135, 175, 215, 255][Math.floor((index - 16) / step) % 6]));
}

// Convert Oklab to linear sRGB. Find the chroma limit at fixed hue/lightness.
// OKHSL uses an approximate fraction of that limit for the Web color swatch.
function perceptual(l: number, c: number, h: number, hsl: boolean) {
  if (![l, c, h].every(Number.isFinite) || l < 0 || l > 1 || c < 0 || (hsl && c > 1)) return;
  if (hsl) l = (l * l + 0.206 * l) / (1.206 / 1.03 * (l + 0.03));
  const rad = (h % 360) * Math.PI / 180, x = Math.cos(rad), y = Math.sin(rad);
  function linear(chroma: number) {
    const a = x * chroma, b = y * chroma;
    const p = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const q = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const r = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [4.0767416621*p - 3.3077115913*q + 0.2309699292*r, -1.2684380046*p + 2.6097574011*q - 0.3413193965*r,
      -0.0041960863*p - 0.7034186147*q + 1.707614701*r];
  }
  let low = 0, high = hsl ? 0.4 : Math.min(0.4, c);
  for (let i = 0; i < 16; i++) {
    const mid = (low + high) / 2;
    if (linear(mid).every(v => v >= 0 && v <= 1)) low = mid;
    else high = mid;
  }
  return hex(linear(hsl ? c * low : low).map(value => {
    const v = Math.max(0, Math.min(1, value));
    return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  }));
}

function literal(value: string) {
  if (/^#[\da-f]{6}$/iu.test(value)) return value.toLowerCase();
  if (/^#[\da-f]{3}$/iu.test(value)) return "#" + [...value.slice(1)].map(c => c + c).join("").toLowerCase();
  const parts = /^ok(lch|hsl)\(\s*([^\s()]+)\s+([^\s()]+)\s+([^\s()]+)\s*\)$/iu.exec(value);
  if (!parts) return;
  const number = (part: string, unit = "") => {
    const raw = unit && part.endsWith(unit) ? part.slice(0, -unit.length) : part;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw)) return NaN;
    return Number(raw) / (unit === "%" && part !== raw ? 100 : 1);
  };
  const [, mode, first, second, third] = parts;
  return mode.toLowerCase() === "hsl"
    ? perceptual(number(third, "%"), number(second, "%"), number(first.toLowerCase(), "deg"), true)
    : perceptual(number(first, "%"), number(second), number(third.toLowerCase(), "deg"), false);
}

const dictionary = (data: unknown): data is WireObject => !!data && typeof data === "object" && !Array.isArray(data);
export type PeerPalette = { accent: string; wash: string; base: string };
export function peerPalette(data: unknown): PeerPalette | undefined {
  if (!dictionary(data) || Object.keys(data).some(key => !["$schema", "name", "appearance", "colors", "vars", "export"].includes(key))) return;
  const { colors, vars = {}, export: page = {}, name, appearance, $schema } = data;
  if (typeof name !== "string" || !name.trim() || name === "system" || name.includes("/") ||
      ($schema !== undefined && typeof $schema !== "string") ||
      (appearance !== undefined && appearance !== "light" && appearance !== "dark") ||
      !dictionary(colors) || !dictionary(vars) || !dictionary(page) || Object.keys(vars).length > 256 ||
      requiredThemeRoles.some(key => !Object.hasOwn(colors, key)) || Object.keys(colors).some(key => !roles.has(key)) ||
      Object.keys(page).some(key => !["pageBg", "cardBg", "infoBg"].includes(key))) return;
  const bindings = vars;
  const cache = new Map<string, string>();
  function resolve(value: unknown, depth = 0): string | undefined {
    if (typeof value === "number") return indexColor(value);
    if (value === "") return "";
    if (typeof value !== "string" || value.length > 128 || depth > 32) return;
    if (cache.has(value)) return cache.get(value);
    const result = value.startsWith("#") || /^ok(lch|hsl)\(/iu.test(value) ? literal(value)
      : Object.hasOwn(bindings, value) ? resolve(bindings[value], depth + 1) : undefined;
    if (result !== undefined) cache.set(value, result);
    return result;
  }
  for (const group of [vars, colors, page]) {
    if (Object.values(group).some(value => resolve(value) === undefined)) return;
  }
  const accent = resolve(colors.accent) || resolve(colors.borderAccent) || resolve(colors.mdLink) || resolve(colors.text);
  if (!accent) return;
  const wash = resolve(colors.selectedBg) || resolve(colors.userMessageBg) || accent;
  const base = resolve(page.pageBg) || resolve(colors.userMessageBg) || wash;
  return { accent, wash, base };
}
