import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { name, version } from "../package.json";
import { webAsset, webAssetPaths } from "../src/web-assets.ts";

test("release and npm packages ship the same private Native extensions", async () => {
  const nativeFiles = [
    "web-genui.mjs", "web-genui-schema.mjs", "web-genui-v2.mjs", "web-genui-v2-schema.mjs",
    "web-genui-v2-fallback.mjs", "web-send-file.mjs", "web-subagent.mjs",
  ];
  const root = await mkdtemp(join(tmpdir(), "codex-web-send-file-pack-"));
  try {
    await Promise.all(["scripts", "src", "native", "packaging", "dist", "node_modules/zod", "public/licenses"]
      .map(path => mkdir(join(root, path), { recursive: true })));
    await Promise.all([
      cp("scripts/pack-release.ts", join(root, "scripts/pack-release.ts")),
      cp("scripts/pack-npm.ts", join(root, "scripts/pack-npm.ts")),
      cp("src/web-assets.ts", join(root, "src/web-assets.ts")),
      ...nativeFiles.map(file => cp(`native/${file}`, join(root, "native", file))),
      cp("packaging/npm", join(root, "packaging/npm"), { recursive: true }),
      cp("package.json", join(root, "package.json")),
    ]);
    const licenseInputs = [
      "node_modules/zod/LICENSE",
      "node_modules/markdown-it/LICENSE",
      "node_modules/@mdit/plugin-tex/LICENSE",
      "node_modules/@mdit/plugin-tasklist/LICENSE",
      "node_modules/@mdit/plugin-footnote/LICENSE",
      "node_modules/@mdit/helper/LICENSE",
      "node_modules/katex/LICENSE",
      "node_modules/highlight.js/LICENSE",
      "node_modules/entities/LICENSE",
      "node_modules/linkify-it/LICENSE",
      "node_modules/mdurl/LICENSE",
      "node_modules/punycode.js/LICENSE-MIT.txt",
      "node_modules/uc.micro/LICENSE.txt",
    ];
    for (const path of [...webAssetPaths, "LICENSE", "dist/server.js", "public/licenses/teenyicons.txt", ...licenseInputs]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "pack fixture\n");
    }
    for (const script of ["pack-release.ts", "pack-npm.ts"]) {
      const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "scripts", script)], {
        cwd: root, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(code, `${stdout}\n${stderr}`).toBe(0);
    }
    const releaseRoot = join(root, "release");
    const npmRoot = join(root, "npm");
    const id = `${name}-${version}`;
    for (const [dir, filename, destination] of [["dist", `${id}.tar.gz`, releaseRoot], ["dist/npm", `${id}.tgz`, npmRoot]]) {
      const path = join(root, dir, filename);
      const bytes = await Bun.file(path).bytes();
      const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      expect(await readFile(`${path}.sha256`, "utf8")).toBe(`${digest}  ${filename}\n`);
      await new Bun.Archive(bytes).extract(destination);
    }
    const release = join(releaseRoot, id);
    const npm = join(npmRoot, "package");
    const manifest = await Bun.file(join(npm, "package.json")).json();
    expect(manifest).toMatchObject({ name: "@chulise/codex-web", version, bin: { [name]: `bin/${name}.js` } });
    expect(manifest.private).toBeUndefined();
    expect((await Bun.file("package.json").json()).private).toBe(true);
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.dependencies).toBeUndefined();
    const readme = await readFile(join(npm, "README.md"), "utf8");
    expect(readme).toContain(`./${id}.tgz`);
    expect(readme).toContain(`npm install -g ${manifest.name}`);
    for (const [flag, expected] of [["--version", version], ["--help", name], ["service", name]]) {
      const child = Bun.spawn(["node", join(npm, "bin", `${name}.js`), flag], {
        cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(stdout).toContain(expected);
    }
    for (const pkg of [release, npm]) {
      expect((await readdir(join(pkg, "native"))).sort()).toEqual([...nativeFiles].sort());
      for (const path of [...webAssetPaths, "dist/server.js", "LICENSE"]) {
        expect(await readFile(join(pkg, path), "utf8"), path).toBe("pack fixture\n");
      }
    }
    for (const path of ["public/link-viewer.html", "public/link-viewer.js", "public/link-streams.js", "dist/link-runtime.js"]) {
      expect(await Bun.file(join(release, path)).exists(), `release: ${path}`).toBe(true);
      expect(await Bun.file(join(npm, path)).exists(), `npm: ${path}`).toBe(true);
      expect(webAsset(`/${path.split("/").at(-1)}`)).toBeUndefined();
    }
    for (const filename of nativeFiles) {
      const path = `native/${filename}`;
      expect(await Bun.file(join(release, path)).exists(), `release: ${path}`).toBe(true);
      expect(await Bun.file(join(npm, path)).exists(), `npm: ${path}`).toBe(true);
      const nativeSource = await readFile(path);
      expect(await readFile(join(release, path))).toEqual(nativeSource);
      expect(await readFile(join(npm, path))).toEqual(nativeSource);
      expect(await Bun.file(join(release, "public", path)).exists()).toBe(false);
      expect(await Bun.file(join(npm, "public", path)).exists()).toBe(false);
      expect(webAsset(`/${path}`)).toBeUndefined();
      expect(webAsset(`/public/${path}`)).toBeUndefined();
    }
    const licenseTargets = [
      "public/licenses/zod.txt",
      "public/licenses/markdown-it.txt",
      "public/licenses/mdit-plugin-tex.txt",
      "public/licenses/mdit-plugin-tasklist.txt",
      "public/licenses/mdit-plugin-footnote.txt",
      "public/licenses/mdit-helper.txt",
      "public/licenses/katex.txt",
      "public/licenses/highlight-js.txt",
      "public/licenses/entities.txt",
      "public/licenses/linkify-it.txt",
      "public/licenses/mdurl.txt",
      "public/licenses/punycode-js.txt",
      "public/licenses/uc-micro.txt",
    ];
    for (const target of licenseTargets) {
      expect(await Bun.file(join(release, target)).exists(), target).toBe(true);
      expect(await Bun.file(join(npm, target)).exists(), target).toBe(true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
