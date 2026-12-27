import { expect, test } from "bun:test";
import { link, symlink } from "node:fs/promises";
import { join } from "node:path";
import { peerPalette } from "../../src/peer-theme.ts";
import { paletteColors, verifiedPalette } from "../../src/web/pi-palette.ts";
import { array, record } from "../../src/protocol.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";
import { file, install, theme } from "./peer-fixture.ts";

test("Pi palettes resolve role variables, xterm indices and perceptual colors to plain sRGB", () => {
  for (const [input, expected] of [
    ["#0Af", "#00aaff"], ["#Aa12Ff", "#aa12ff"], [1, "#800000"], [15, "#ffffff"], [16, "#000000"],
    [39, "#00afff"], [231, "#ffffff"], [232, "#080808"], [255, "#eeeeee"],
    ["oklch(50% 0 90)", "#636363"], ["okhsl(180deg 90% 100%)", "#ffffff"],
  ] as const) expect(peerPalette(theme(input))).toEqual({ accent: expected, wash: "#00afff", base: "#334455" });
  const pi = theme("okhsl(295 50% 67%)");
  expect(peerPalette(pi)?.accent).toMatch(/^#[0-9a-f]{6}$/u);
  expect(peerPalette({ ...pi, colors: { ...pi.colors, accent: "", mdLink: "#f00" } })?.accent).toBe("#ff0000");
});

test("unsafe, incomplete, oversized or cyclic Pi themes have no Web palette", () => {
  const source = theme();
  for (const invalid of [
    ...["", "missing", "constructor", "__proto__", "alias", "#rgba", "#00000000", "#123;url(x)", "var(--accent)",
      "okhsl(30 110% 80%)", "oklch(1 0 0 / 60%)", "oklch(0.5 0.1 NaN)", "url(https://invalid.test/)",
      -1, 256, 0.5].map(theme),
    null, [], { ...source, name: "system" }, { ...source, name: "a/b" }, { ...source, css: "background:url(x)" },
    { ...source, colors: { accent: "#123" } }, { ...source, colors: { ...source.colors, unknown: "#123" } },
    { ...source, appearance: "bogus" }, { ...source, export: { cardBg: false } },
    { ...source, vars: { ...source.vars, a: "b", b: "a" } },
    { ...source, vars: { ...source.vars, ...Object.fromEntries(Array.from({ length: 257 }, (_, i) => [i, ""])) } },
  ]) expect(peerPalette(invalid)).toBeUndefined();
  const normal = peerPalette(source)!;
  expect(verifiedPalette({ ...normal, wash: "#123456;color:red" })).toBeUndefined();
  expect(verifiedPalette({ ...normal, accent: "url(https://invalid.test)" })).toBeUndefined();
  expect(verifiedPalette({ ...normal, arbitrary: "url(x)" })).toEqual(normal);
});

test("dark and light mapped foregrounds remain legible for extreme colors", () => {
  const rgb = (value: string) => [1, 3, 5].map(k => Number.parseInt(value.slice(k, k+2), 16));
  const lum = (color: number[]) => color.map(n => n/255).reduce((sum, v, i) =>
    sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4), 0);
  const colors = ["#000000", "#ffffff", "#ffff00", "#00ffff", "#00ff00", "#0000ff", "#808080", "#ff00ff"];
  for (const dark of [false, true]) for (const accent of colors) for (const wash of colors) {
    const tokens = paletteColors({ accent, wash, base: wash }, dark);
    const surface = rgb(tokens["--palette-surface"]);
    const tint = rgb(tokens["--palette-wash"]);
    const backgrounds = [surface, rgb(tokens["--palette-page"]), surface.map((value, i) => value*0.71 + tint[i]*0.29)];
    const foregrounds = [tokens["--accent"], ...(dark ? ["#eef3fb", "#b2bed1"] : ["#172436", "#4a5a70"])].map(rgb);
    expect(Math.min(...backgrounds.flatMap(bg => foregrounds.map(fg => {
      const a = lum(bg) + 0.05, b = lum(fg) + 0.05;
      return Math.max(a,b) / Math.min(a,b);
    })))).toBeGreaterThanOrEqual(4.5);
  }
});

test.skipIf(!Bun.which("codex"))("Pi theme bridge filters packages and only previews validated colors without starting sessions", async () => {
  const f = await loopback();
  try {
    const { root, base } = await install(f.root);
    const name = join(root, "themes", "sky.json");
    const outside = join(f.root, "outside.json");
    await file(name, JSON.stringify(theme()));
    await file(outside, JSON.stringify(theme("#f00")));
    await symlink(outside, join(root, "themes", "symlink.json"));
    await link(outside, join(root, "themes", "hard-link.json"));
    await file(join(root, "themes", "big.json"), " ".repeat(96 * 1024) + JSON.stringify(theme()));
    await file(join(root, "themes", "corrupt.json"), "{SECRET_PARTIAL");
    await file(join(base, "package.json"), JSON.stringify({ name: "@example/studio", pi: { themes: ["./data/*.json"] } }));
    await file(join(base, "data", "dawn.json"), JSON.stringify(theme("okhsl(260 33% 55%)")));
    await file(join(base, "data", "hidden.json"), JSON.stringify(theme("#fff")));
    await file(join(root, "settings.json"), JSON.stringify({ packages: [
      { source: "npm:@example/studio", themes: ["data/*", "!data/hidden.json"] },
    ] }));
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const list = { action: "list", kind: "theme", sessionId };
      const page = await app.api("plugin-bridge", list);
      const rows = array(page.items).map(record);
      expect(rows.map(row => row.name).sort()).toEqual(["corrupt.json", "dawn.json", "sky.json"]);
      expect(page.incomplete).toBe(true);
      expect(rows.find(row => row.name === "dawn.json")?.preview).toBe(true);
      expect(rows.find(row => row.name === "corrupt.json")?.preview).toBe(false);
      expect(rows.some(row => row.alias)).toBe(false);
      expect((await app.api("plugin-bridge", { ...list, search: "SKY" })).total).toBe(1);
      const id = rows.find(row => row.name === "sky.json")!.id;
      const preview = { action: "preview", sessionId, id };
      const data = await app.api("plugin-bridge", preview);
      expect(record(data.item).palette).toEqual({ accent: "#00aaff", wash: "#00afff", base: "#334455" });
      expect(JSON.stringify([page, data])).not.toMatch(/NEVER_FETCH|SECRET_PARTIAL|Private display name|123abc|hidden.json|outside|primary|\\u0000/u);
      expect(JSON.stringify([page, data])).not.toContain(f.root);
      await app.api("plugin-bridge", { ...preview, path: outside }, 400);
      await app.api("plugin-bridge", { ...preview, reference: "colors" }, 409);
      await app.api("plugin-bridge", { action: "start", ids: [id], confirmed: true, sessionId }, 409);
      await file(name, JSON.stringify(theme("#f80")));
      await app.api("plugin-bridge", preview, 409);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
