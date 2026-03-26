import { mkdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

export const ROOT_DIR = resolve(process.cwd());
export const DATA_DIR = join(ROOT_DIR, "data");
export const PROFILE_DIR = join(DATA_DIR, "browser-profile");
export const LOG_DIR = join(DATA_DIR, "logs");
export const STATE_DIR = join(DATA_DIR, "state");
export const DEFAULT_CONFIG_PATH = join(ROOT_DIR, "badminton.config.json");

export function ensureProjectDirs(): void {
  for (const dir of [DATA_DIR, PROFILE_DIR, LOG_DIR, STATE_DIR]) {
    mkdirSync(dir, { recursive: true });
  }
}

export async function resetBrowserProfile(): Promise<void> {
  await rm(PROFILE_DIR, { recursive: true, force: true });
  await mkdir(PROFILE_DIR, { recursive: true });
}
