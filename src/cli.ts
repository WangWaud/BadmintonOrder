import process from "node:process";

import { Command } from "commander";
import cron from "node-cron";

import { attachPageAutomation, launchBrowserSession, chromiumReady } from "./browser.js";
import { applyReservationCliOverrides, loadConfig, resolveConfigPath } from "./config.js";
import { createLogger } from "./logger.js";
import { ensureProjectDirs, resetBrowserProfile } from "./paths.js";
import { runReservationTask } from "./runner.js";
import { BadmintonSiteService } from "./site/service.js";
import { startUiServer } from "./ui.js";
import { asError, writeStateFile } from "./utils.js";

const program = new Command();

program.name("badminton-order").description("Semi-automated HZAU badminton reservation assistant");

program
  .command("login")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .option("--fresh", "Clear the saved browser session before logging in")
  .action(async (options) => {
    const logger = await createLogger("login");
    try {
      ensureProjectDirs();
      const { config, path } = await loadConfig(options.config);
      await logger.info("Loaded config", { path });
      if (options.fresh) {
        await resetBrowserProfile();
        await logger.info("Cleared saved browser profile for account switch");
      }

      const browser = await launchBrowserSession({ logger, headless: false });
      try {
        const site = new BadmintonSiteService(browser.page, config, logger);
        await site.ensureManualLoginFlowStarted();
        await logger.info("Waiting for manual CAS login completion", {
          timeoutSeconds: 180
        });
        const ok = await site.waitForManualLoginCompletion(180_000);
        if (!ok) {
          throw new Error("Timed out waiting for manual login to complete");
        }
        await logger.info("Login session captured successfully");
        await writeStateFile("latest-login.json", {
          ok: true,
          configPath: path,
          capturedAt: new Date().toISOString()
        });
      } finally {
        await browser.close();
      }
    } catch (error) {
      const formatted = asError(error);
      await logger.error("Login command failed", { error: formatted.message });
      process.exitCode = 1;
    }
  });

program
  .command("reserve")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .option("--date <yyyy-mm-dd>", "Override target date for this run")
  .option(
    "--times <ranges>",
    "Override target time ranges for this run, e.g. 14:00-15:00,15:00-16:00"
  )
  .option(
    "--courts <numbers>",
    "Override court priority order for this run, e.g. 02,03,04,05,06,07,10,11"
  )
  .option("--parallel <count>", "Limit concurrent browser workers for this run")
  .action(async (options) => {
    await executeReservationCommand("reserve", options, {
      ignoreBookingWindow: false
    });
  });

program
  .command("watch")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .option("--date <yyyy-mm-dd>", "Override target date for this run")
  .option(
    "--times <ranges>",
    "Override target time ranges for this run, e.g. 19:00-20:00,20:00-21:00"
  )
  .option(
    "--courts <numbers>",
    "Override court priority order for this run, e.g. 02,03,04,05,06,07,10,11"
  )
  .option("--parallel <count>", "Limit concurrent watcher workers for this run")
  .option(
    "--watch-seconds <seconds>",
    "Override max watch duration in seconds for all targets in this run",
    "86400"
  )
  .action(async (options) => {
    await executeReservationCommand("watch", options, {
      ignoreBookingWindow: true,
      watchSeconds: Number(options.watchSeconds)
    });
  });

program
  .command("schedule")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .action(async (options) => {
    const logger = await createLogger("schedule");
    try {
      ensureProjectDirs();
      const { config, path } = await loadConfig(options.config);
      await logger.info("Loaded config", { path });

      const jobs = config.schedules.map((entry) => {
        const expression = cronExpression(entry.at);
        awaitableLog(logger, "Registering schedule", {
          name: entry.name,
          expression,
          timezone: entry.timezone
        });
        return cron.schedule(
          expression,
          async () => {
            const runLogger = await createLogger(`scheduled-${entry.name}`);
            try {
              const browser = await launchBrowserSession({ logger: runLogger, headless: false });
              try {
                const site = new BadmintonSiteService(browser.page, config, runLogger);
                const extraSites = await createExtraSites(
                  browser.context,
                  config,
                  runLogger,
                  config.targets.length
                );
                if (await site.isLikelyLoggedOut()) {
                  await site.ensureManualLoginFlowStarted();
                  const restored = await site.waitForManualLoginCompletion(180_000);
                  if (!restored) {
                    throw new Error("Timed out while waiting for manual re-login during scheduled run");
                  }
                } else {
                  await site.ensureReservationPageReady();
                }

                for (const extraSite of extraSites) {
                  await extraSite.ensureReservationPageReady();
                }

                const summary = await runReservationTask({
                  config,
                  logger: runLogger,
                  site,
                  extraSites
                });
                await runLogger.info("Scheduled reservation run finished", summary);
              } finally {
                await browser.close();
              }
            } catch (error) {
              const formatted = asError(error);
              await runLogger.error("Scheduled run failed", { error: formatted.message });
            }
          },
          {
            timezone: entry.timezone
          }
        );
      });

      const shutdown = async () => {
        await logger.info("Stopping schedules");
        for (const job of jobs) {
          job.stop();
        }
        process.exit(0);
      };

      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      await logger.info("Scheduler is running", { schedules: config.schedules.length });
    } catch (error) {
      const formatted = asError(error);
      await logger.error("Schedule command failed", { error: formatted.message });
      process.exitCode = 1;
    }
  });

program
  .command("ui")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .option("-p, --port <port>", "Port for the local web UI", "3210")
  .action(async (options) => {
    try {
      await startUiServer({
        configPath: options.config,
        port: Number(options.port)
      });
    } catch (error) {
      const logger = await createLogger("ui");
      const formatted = asError(error);
      await logger.error("UI command failed", { error: formatted.message });
      process.exitCode = 1;
    }
  });

program
  .command("doctor")
  .option("-c, --config <path>", "Path to config file", "badminton.config.json")
  .action(async (options) => {
    const logger = await createLogger("doctor");
    try {
      ensureProjectDirs();
      const resolvedPath = resolveConfigPath(options.config);
      const chromiumInfo = await chromiumReady();
      let configLoaded = false;
      let sessionStatus = "unknown";

      try {
        const { config } = await loadConfig(options.config);
        configLoaded = true;

        const browser = await launchBrowserSession({ logger, headless: true });
        try {
          const site = new BadmintonSiteService(browser.page, config, logger);
          await site.ensureReservationPageReady().catch(() => undefined);
          sessionStatus = (await site.isLikelyLoggedOut()) ? "logged_out" : "session_present";
        } finally {
          await browser.close();
        }
      } catch (error) {
        await logger.warn("Doctor could not fully verify config or session", {
          error: asError(error).message
        });
      }

      const report = {
        configPath: resolvedPath,
        configLoaded,
        platform: process.platform,
        chromium: chromiumInfo,
        sessionStatus
      };

      await logger.info("Doctor report", report);
      await writeStateFile("doctor-report.json", report);

      if (!configLoaded || !chromiumInfo.exists) {
        process.exitCode = 1;
      }
    } catch (error) {
      const formatted = asError(error);
      await logger.error("Doctor command failed", { error: formatted.message });
      process.exitCode = 1;
    }
  });

void program.parseAsync(process.argv);

async function executeReservationCommand(
  scope: "reserve" | "watch",
  options: {
    config: string;
    date?: string;
    times?: string;
    courts?: string;
    parallel?: string;
  },
  behavior: {
    ignoreBookingWindow: boolean;
    watchSeconds?: number;
  }
): Promise<void> {
  const logger = await createLogger(scope);
  const abortController = new AbortController();
  let interrupted = false;
  const onInterrupt = async () => {
    if (abortController.signal.aborted) {
      return;
    }
    interrupted = true;
    abortController.abort();
    await logger.warn("Interrupt received, stopping after current polling cycle");
  };

  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  try {
    ensureProjectDirs();
    const { config: baseConfig, path } = await loadConfig(options.config);
    let config = applyReservationCliOverrides(baseConfig, {
      date: options.date,
      times: options.times ? [options.times] : undefined,
      courts: options.courts ? [options.courts] : undefined
    });
    if (behavior.watchSeconds !== undefined) {
      if (!Number.isFinite(behavior.watchSeconds) || behavior.watchSeconds <= 0) {
        throw new Error(`Invalid --watch-seconds value: ${behavior.watchSeconds}`);
      }
      config = {
        ...config,
        targets: config.targets.map((target) => ({
          ...target,
          maxPollSeconds: Math.trunc(behavior.watchSeconds!)
        }))
      };
    }

    const parallelWorkers = parseParallelCount(options.parallel, config.targets.length);
    await logger.info("Loaded config", { path });
    if (options.date || options.times || options.courts || options.parallel || behavior.watchSeconds) {
      await logger.info("Applied reservation CLI overrides", {
        date: options.date,
        times: options.times,
        courts: options.courts,
        parallel: parallelWorkers,
        watchSeconds: behavior.watchSeconds,
        targetCount: config.targetCount,
        targets: config.targets.map((target) => ({
          date: target.date,
          startTime: target.startTime,
          endTime: target.endTime,
          courtPreferences: target.courtPreferences,
          maxPollSeconds: target.maxPollSeconds
        }))
      });
    }

    const browser = await launchBrowserSession({ logger, headless: false });
    try {
      const site = new BadmintonSiteService(browser.page, config, logger);
      const extraSites = await createExtraSites(browser.context, config, logger, parallelWorkers);
      if (await site.isLikelyLoggedOut()) {
        await site.ensureManualLoginFlowStarted();
        const restored = await site.waitForManualLoginCompletion(180_000);
        if (!restored) {
          throw new Error("Session expired and manual re-login did not complete within 180 seconds");
        }
      } else {
        await site.ensureReservationPageReady();
      }

      for (const extraSite of extraSites) {
        await extraSite.ensureReservationPageReady();
      }

      const summary = await runReservationTask({
        config,
        logger,
        site,
        extraSites,
        signal: abortController.signal,
        ignoreBookingWindow: behavior.ignoreBookingWindow
      });
      await logger.info(
        scope === "watch" ? "Watch run finished" : "Reservation run finished",
        summary
      );
      if (interrupted) {
        process.exitCode = 130;
      }
    } finally {
      await browser.close();
    }
  } catch (error) {
    const formatted = asError(error);
    await logger.error(`${scope === "watch" ? "Watch" : "Reserve"} command failed`, {
      error: formatted.message
    });
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onInterrupt);
  }
}

function cronExpression(at: string): string {
  const [hour, minute, second] = at.split(":");
  return `${Number(second)} ${Number(minute)} ${Number(hour)} * * *`;
}

function awaitableLog(logger: Awaited<ReturnType<typeof createLogger>>, message: string, meta: unknown): void {
  void logger.info(message, meta);
}

function parseParallelCount(value: string | undefined, maxTargets: number): number {
  const maxWorkers = Math.max(maxTargets, 1);
  if (value === undefined) {
    return maxWorkers;
  }

  const count = Number.parseInt(value, 10);
  if (!Number.isFinite(count) || count < 1) {
    throw new Error(`Invalid --parallel value: ${value}`);
  }

  return Math.min(count, maxWorkers);
}

async function createExtraSites(
  context: Awaited<ReturnType<typeof launchBrowserSession>>["context"],
  config: Awaited<ReturnType<typeof loadConfig>>["config"],
  logger: Awaited<ReturnType<typeof createLogger>>,
  parallelWorkers: number
): Promise<BadmintonSiteService[]> {
  if (config.targets.length <= 1 || parallelWorkers <= 1) {
    return [];
  }

  const extraSites: BadmintonSiteService[] = [];
  const workerCount = Math.min(getTargetGroupCount(config.targets), parallelWorkers);
  for (let index = 1; index < workerCount; index += 1) {
    const page = await context.newPage();
    attachPageAutomation(page, logger);
    extraSites.push(new BadmintonSiteService(page, config, logger));
  }

  if (extraSites.length > 0) {
    await logger.info("Created parallel reservation workers", {
      workers: extraSites.length + 1
    });
  }

  return extraSites;
}

function getTargetGroupCount(targets: Awaited<ReturnType<typeof loadConfig>>["config"]["targets"]): number {
  return new Set(targets.map((target) => `${target.date}|${target.startTime}|${target.endTime}`)).size;
}
