import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** True if `bin` (or `bin.exe`) is found on PATH. */
export function onPath(bin: string): boolean {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.some((d) => existsSync(join(d, bin)) || existsSync(join(d, `${bin}.exe`)));
}
