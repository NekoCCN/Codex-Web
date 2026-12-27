import type { PeerPalette } from "../peer-theme.ts";
import { byId, el, notice, object } from "./dom.ts";
import { tr } from "./locale.ts";

const storage = "codex-web-pi-palette";
const isHex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/u.test(value);
export function verifiedPalette(value: unknown): PeerPalette | undefined {
  const { accent, wash, base } = object(value);
  if (isHex(accent) && isHex(wash) && isHex(base)) return { accent, wash, base };
}

const rgb = (color: string) => [1, 3, 5].map(start => Number.parseInt(color.slice(start, start + 2), 16));
const hex = (values: number[]) => "#" + values.map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
const range = (values: number[], low: number, high: number) => hex(values.map(v => low + v * (high - low) / 255));
const blend = (a: number[], b: number[]) => a.map((v, i) => (v + b[i]) / 2);
function luminance(color: number[]) {
  const [r, g, b] = color.map(n => n <= 10.31475 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4);
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

// Keep the native hue, adjusting lightness for dark and light workbench surfaces.
function readableAccent(channels: number[], dark: boolean) {
  const target = dark ? 0.53 : 0.085;
  const lighten = luminance(channels) < target;
  const mix = (ratio: number) => channels.map(v => v + ((lighten ? 255 : 0) - v) * ratio);
  let low = 0, high = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) / 2;
    if ((luminance(mix(mid)) < target) === lighten) low = mid;
    else high = mid;
  }
  return hex(mix(high));
}

export function paletteColors(palette: PeerPalette, dark: boolean) {
  const accent = rgb(palette.accent);
  const shade = blend(accent, rgb(palette.wash));
  const base = blend(shade, rgb(palette.base));
  return {
    "--palette-page": dark ? range(base, 15, 29) : range(base, 237, 249),
    "--palette-surface": dark ? range(base, 26, 40) : range(base, 250, 255),
    "--palette-wash": dark ? range(shade, 55, 132) : range(shade, 144, 215),
    "--accent": readableAccent(accent, dark),
  };
}

export function palettePreview(palette: PeerPalette) {
  const preview = el("div", "pi-palette-preview");
  for (const dark of [false, true]) {
    const colors = paletteColors(palette, dark);
    const card = el("div", "stack stack--tight");
    card.style.backgroundColor = colors["--palette-page"];
    card.style.color = colors["--accent"];
    const sample = el("div", "row row--between");
    sample.style.backgroundColor = colors["--palette-surface"];
    const swatch = el("span");
    swatch.style.backgroundColor = colors["--palette-wash"];
    sample.append(swatch, el("code", "small", colors["--accent"]));
    card.append(el("strong", "", dark ? tr("深色", "Dark") : tr("浅色", "Light")), sample);
    preview.append(card);
  }
  return preview;
}

export function createPiPalette() {
  const select = byId("palette", HTMLSelectElement);
  const reset = byId("pi-palette-reset", HTMLButtonElement);
  const warning = byId("pi-palette-feedback", HTMLElement);
  const root = document.documentElement;
  function read() {
    try {
      const raw = localStorage.getItem(storage);
      if (raw && raw.length <= 128) return verifiedPalette(JSON.parse(raw));
    } catch { /* Storage is optional and untrusted. */ }
  }
  let active = read();
  function render() {
    root.dataset.palette = active ? "pi" : select.value;
    reset.hidden = !active;
    if (active) {
      const colors = paletteColors(active, root.dataset.theme === "dark");
      for (const [key, value] of Object.entries(colors)) root.style.setProperty(key, value);
      root.style.setProperty("--accent-bg", colors["--accent"]);
    } else {
      for (const key of ["--palette-page", "--palette-surface", "--palette-wash", "--accent", "--accent-bg"]) {
        root.style.removeProperty(key);
      }
    }
  }
  function apply(value?: PeerPalette) {
    active = verifiedPalette(value);
    render();
    notice(warning);
    try {
      if (active) localStorage.setItem(storage, JSON.stringify(active));
      else localStorage.removeItem(storage);
      return true;
    } catch {
      notice(warning, tr("浏览器无法保存，配色更改仅在本页生效。", "Storage unavailable. Palette changes apply to this page only."));
      return false;
    }
  }
  reset.addEventListener("click", () => { apply(); select.focus(); });
  select.addEventListener("change", () => { if (active) apply(); });
  window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== storage) return;
    active = read();
    render();
  });
  return { apply, render };
}
