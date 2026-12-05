import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { FileBundle } from "./files.js";

/** Write an export to a folder, e.g. for a user download. */
export async function writeBundle(dir: string, files: FileBundle): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text, "utf8");
  }
}

/** Read an export folder back into a bundle. */
export async function readBundle(dir: string): Promise<FileBundle> {
  const files: FileBundle = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files[relative(dir, full).split("\\").join("/")] = await readFile(full, "utf8");
  }
  return files;
}
