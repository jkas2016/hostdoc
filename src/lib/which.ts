import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** True if `bin` (or `bin.exe`) is found on PATH. */
export function onPath(bin: string): boolean {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.some((d) => existsSync(join(d, bin)) || existsSync(join(d, `${bin}.exe`)));
}

/** Absolute path of `bin` (or `bin.exe`) if found on PATH, else null. */
export function whichPath(bin: string): string | null {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, bin);
    if (existsSync(p)) return p;
    const pExe = join(d, `${bin}.exe`);
    if (existsSync(pExe)) return pExe;
  }
  return null;
}
