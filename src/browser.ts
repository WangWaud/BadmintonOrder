import { chromium, type BrowserContext, type Page } from "playwright";

import { PROFILE_DIR, ensureProjectDirs } from "./paths.js";
import type { Logger } from "./logger.js";

export interface BrowserSession {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

export function attachPageAutomation(page: Page, logger: Logger): void {
  page.on("dialog", async (dialog) => {
    await logger.warn("Dismissing unexpected browser dialog", {
      type: dialog.type(),
      message: dialog.message()
    });
    await dialog.dismiss().catch(() => undefined);
  });
}

export async function launchBrowserSession(options: {
  logger: Logger;
  headless?: boolean;
}): Promise<BrowserSession> {
  ensureProjectDirs();
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: options.headless ?? false,
    channel: "chromium",
    viewport: null,
    args: ["--start-maximized"]
  });
  const page = context.pages()[0] ?? (await context.newPage());
  attachPageAutomation(page, options.logger);

  await options.logger.info("Browser session launched", {
    profileDir: PROFILE_DIR,
    headless: options.headless ?? false
  });

  return {
    context,
    page,
    close: async () => {
      await context.close();
    }
  };
}

export async function chromiumReady(): Promise<{ executablePath: string; exists: boolean }> {
  const executablePath = chromium.executablePath();
  return {
    executablePath,
    exists: Boolean(executablePath)
  };
}
