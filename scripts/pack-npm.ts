import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { name, version } from "../package.json";
import manifest from "../packaging/npm/manifest.json";

const id = `${name}-${version}`;
if (Object.hasOwn(manifest, "private") || manifest.name !== `@chulise/${name}` || Object.keys(manifest.bin).length !== 1 ||
    !Object.hasOwn(manifest.bin, name) || Object.values(manifest.bin)[0] !== `bin/${name}.js`) {
  throw new Error("Expected a public npm package with a matching name and executable.");
}
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "dist", "npm");
const npm = Bun.which("npm");
if (!npm) throw new Error("npm is required to create the npm tarball.");

const staging = await mkdtemp(join(tmpdir(), `${name}-npm-`));
try {
  const release = new Bun.Archive(await Bun.file(join(root, "dist", `${id}.tar.gz`)).bytes());
  await release.extract(staging);
  const packageDir = join(staging, id);
  const bin = join(packageDir, "bin", `${name}.js`);
  await Promise.all([mkdir(join(packageDir, "bin")), mkdir(output, { recursive: true })]);
  await Promise.all([
    copyFile(join(root, `packaging/npm/${name}.js`), bin),
    ...["tui.js", "locale.js", "windows-password.js", "launcher-settings.js", "launcher-tls.js", "listen-address.js", "access-policy.js", "native-launcher.js",
      "service.js", "service-linux.js", "service-windows.js", "service-windows.wsf"]
      .map(file => copyFile(join(root, "packaging/npm", file), join(packageDir, "bin", file))),
    copyFile(join(root, "packaging/npm/README.md"), join(packageDir, "README.md")),
    Bun.write(join(packageDir, "package.json"), `${JSON.stringify({ ...manifest, version }, null, 2)}\n`),
  ]);
  await chmod(bin, 0o755);
  const pack = Bun.spawn([npm, "pack", "--offline", "--ignore-scripts", "--pack-destination", output], {
    cwd: packageDir, env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  const code = await pack.exited;
  if (code !== 0) throw new Error(`npm pack failed with exit code ${code}.`);
  const file = join(output, `${id}.tgz`);
  // Keep the existing offline installer filename when npm prefixes it with the scope.
  await rename(join(output, `chulise-${id}.tgz`), file);
  const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex");
  await Bun.write(`${file}.sha256`, `${digest}  ${id}.tgz\n`);
  console.log(`${file}\n${file}.sha256`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
