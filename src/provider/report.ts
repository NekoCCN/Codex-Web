import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebError } from "../protocol.ts";
import { downloadWorkspaceFile } from "../workspace-download.ts";

// The native runtime gets a fresh path outside the project. No caller-supplied directory or extra log files.
export async function reportZip(save: (path: string) => Promise<boolean>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "web-report-"));
  const name = "feedback.zip";
  try {
    if (!await save(join(root, name))) throw new Error();
    const response = await downloadWorkspaceFile(root, name, new Headers());
    if (Number(response.headers.get("Content-Length")) > 12 * 1024 * 1024) {
      await response.body?.cancel();
      throw new WebError(413, "report_too_large", "报告超过 12 MiB，请减少附带内容。");
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length < 22 || data.readUInt32LE() !== 0x04034b50) throw new Error();
    return { archive: data.toString("base64") };
  } catch (error) {
    if (error instanceof WebError && error.status === 413) throw error;
    throw new WebError(409, "report_unavailable", "本机未能生成可核验的诊断包。");
  } finally { await rm(root, { recursive: true, force: true }).catch(() => {}); }
}
