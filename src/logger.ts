import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LOG_DIR, ensureProjectDirs } from "./paths.js";
import { nowFileStamp, sanitizeFilePart, timestamp } from "./utils.js";

export type LogLevel = "INFO" | "WARN" | "ERROR";

export class Logger {
  readonly logFilePath: string;

  constructor(private readonly scope: string) {
    ensureProjectDirs();
    this.logFilePath = join(
      LOG_DIR,
      `${nowFileStamp()}-${sanitizeFilePart(scope.toLowerCase())}.log`
    );
  }

  async init(): Promise<void> {
    await writeFile(this.logFilePath, "", "utf8");
  }

  async info(message: string, meta?: unknown): Promise<void> {
    await this.write("INFO", message, meta);
  }

  async warn(message: string, meta?: unknown): Promise<void> {
    await this.write("WARN", message, meta);
  }

  async error(message: string, meta?: unknown): Promise<void> {
    await this.write("ERROR", message, meta);
  }

  private async write(level: LogLevel, message: string, meta?: unknown): Promise<void> {
    const entry = {
      time: timestamp(),
      level,
      scope: this.scope,
      message,
      meta
    };
    const line = JSON.stringify(entry);
    const consoleLine =
      meta === undefined
        ? `[${entry.time}] ${level} ${this.scope}: ${message}`
        : `[${entry.time}] ${level} ${this.scope}: ${message} ${JSON.stringify(meta)}`;

    if (level === "ERROR") {
      console.error(consoleLine);
    } else if (level === "WARN") {
      console.warn(consoleLine);
    } else {
      console.log(consoleLine);
    }

    await appendFile(this.logFilePath, `${line}\n`, "utf8");
  }
}

export async function createLogger(scope: string): Promise<Logger> {
  const logger = new Logger(scope);
  await logger.init();
  return logger;
}

