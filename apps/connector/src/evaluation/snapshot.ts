import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

export interface SnapshotManifest { digest: string; files: string[]; bytes: number; directory: string }
interface Limits { files: number; bytes: number; fileBytes: number; skip?: readonly string[] }
const skillLimits: Limits = { files: 300, bytes: 20 * 1024 * 1024, fileBytes: 5 * 1024 * 1024 };
const fixtureLimits: Limits = { files: 3000, bytes: 100 * 1024 * 1024, fileBytes: 20 * 1024 * 1024, skip: [".git", "node_modules"] };

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function copyBounded(source: string, destination: string, limits: Limits): Promise<SnapshotManifest> {
  if (!path.isAbsolute(source) || !path.isAbsolute(destination)) throw new Error("快照路径必须是绝对路径。");
  const sourceRoot = await realpath(source);
  const sourceStat = await lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error("快照来源必须是普通目录。");
  if (inside(sourceRoot, destination) || inside(destination, sourceRoot)) throw new Error("快照目录不可与来源重叠。");
  const hash = createHash("sha256");
  const files: string[] = [];
  let bytes = 0;
  async function visit(relative: string): Promise<void> {
    const current = path.join(source, relative);
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (limits.skip?.includes(entry.name) && relative === "") continue;
      const childRelative = path.join(relative, entry.name);
      const sourcePath = path.join(source, childRelative);
      const metadata = await lstat(sourcePath);
      if (metadata.isSymbolicLink() || !inside(sourceRoot, await realpath(sourcePath))) throw new Error(`快照包含目录链接或越界路径：${childRelative}`);
      if (metadata.isDirectory()) { await visit(childRelative); continue; }
      if (!metadata.isFile()) throw new Error(`快照包含不支持的文件类型：${childRelative}`);
      if (metadata.size > limits.fileBytes || files.length + 1 > limits.files || bytes + metadata.size > limits.bytes) throw new Error("快照超过文件数量或体积限制。");
      const data = await readFile(sourcePath);
      const after = await lstat(sourcePath);
      if (!after.isFile() || after.isSymbolicLink() || after.dev !== metadata.dev || after.ino !== metadata.ino || after.mtimeMs !== metadata.mtimeMs || after.size !== metadata.size) {
        throw new Error(`快照来源在复制期间变化：${childRelative}`);
      }
      bytes += data.byteLength;
      if (bytes > limits.bytes) throw new Error("快照超过体积限制。");
      const normalized = childRelative.split(path.sep).join("/");
      hash.update(normalized).update("\0").update(data).update("\0");
      files.push(normalized);
      const targetPath = path.join(destination, childRelative);
      await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeFile(targetPath, data, { flag: "wx", mode: 0o600 });
    }
  }
  await mkdir(destination, { recursive: true, mode: 0o700 });
  await visit("");
  return { digest: hash.digest("hex"), files, bytes, directory: destination };
}

export async function snapshotSkill(source: string, destination: string): Promise<SnapshotManifest> {
  const manifest = await copyBounded(source, destination, skillLimits);
  if (!manifest.files.includes("SKILL.md")) throw new Error("所选目录不包含 SKILL.md。");
  return manifest;
}

export function snapshotFixture(source: string, destination: string): Promise<SnapshotManifest> {
  return copyBounded(source, destination, fixtureLimits);
}
