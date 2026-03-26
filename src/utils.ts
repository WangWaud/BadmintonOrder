import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { STATE_DIR, ensureProjectDirs } from "./paths.js";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function timestamp(): string {
  return new Date().toISOString();
}

export function compactJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export async function writeStateFile(name: string, value: unknown): Promise<string> {
  ensureProjectDirs();
  const filePath = join(STATE_DIR, name);
  await writeFile(filePath, `${compactJson(value)}\n`, "utf8");
  return filePath;
}

export function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-");
}

export function nowFileStamp(): string {
  return timestamp().replace(/[:.]/g, "-");
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function toDateTextCandidates(date: string): string[] {
  const [year, month, day] = date.split("-").map(Number);
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return dedupe([
    `${mm}-${dd}`,
    `${mm}.${dd}`,
    `${mm}/${dd}`,
    `${month}/${day}`,
    `${month}-${day}`,
    `${month}.${day}`,
    `${month}月${day}日`,
    `${mm}月${dd}日`,
    `${year}-${mm}-${dd}`
  ]);
}

export function toTimeRangeCandidates(startTime: string, endTime: string): string[] {
  return dedupe([
    `${startTime}-${endTime}`,
    `${startTime} - ${endTime}`,
    `${startTime}~${endTime}`,
    `${startTime} ~ ${endTime}`,
    `${startTime}至${endTime}`,
    `${startTime} 到 ${endTime}`
  ]);
}

export function asError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(typeof error === "string" ? error : compactJson(error));
}

export function formatLocalDateTime(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}
