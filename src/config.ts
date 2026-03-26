import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { z } from "zod";

import { DEFAULT_CONFIG_PATH } from "./paths.js";

const timeTextSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const clockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);

const scheduleSchema = z.object({
  name: z.string().min(1),
  at: clockSchema,
  timezone: z.string().min(1)
});

const bookingWindowSchema = z.object({
  opensAt: clockSchema,
  daysAhead: z.number().int().positive()
});

const targetSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTime: timeTextSchema,
    endTime: timeTextSchema,
    courtPreferences: z.array(z.string().min(1)).min(1),
    maxPollSeconds: z.number().int().positive(),
    pollIntervalMs: z.number().int().positive()
  })
  .superRefine((value, ctx) => {
    if (value.startTime >= value.endTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endTime"],
        message: "endTime must be later than startTime"
      });
    }
  });

const handoffSchema = z.object({
  stopAt: z.literal("payment"),
  bringBrowserToFront: z.boolean(),
  desktopNotification: z.boolean(),
  sound: z.boolean(),
  email: z
    .object({
      enabled: z.boolean(),
      recipient: z.email()
    })
    .default({
      enabled: false,
      recipient: "752560818@qq.com"
    })
});

export const configSchema = z.object({
  baseUrl: z.url(),
  reserveUrl: z.url(),
  venuePath: z.tuple([z.string().min(1), z.string().min(1)]),
  userType: z.literal("inside"),
  bookingWindow: bookingWindowSchema.default({
    opensAt: "16:00:00",
    daysAhead: 1
  }),
  targetCount: z.number().int().min(1).max(2),
  schedules: z.array(scheduleSchema),
  targets: z.array(targetSchema).min(1),
  handoff: handoffSchema
});

export type ScheduleConfig = z.infer<typeof scheduleSchema>;
export type BookingWindowConfig = z.infer<typeof bookingWindowSchema>;
export type ReservationTarget = z.infer<typeof targetSchema>;
export type AppConfig = z.infer<typeof configSchema>;
export interface ReservationCliOverrides {
  date?: string;
  times?: string[];
  courts?: string[];
}

export function resolveConfigPath(filePath?: string): string {
  return resolve(filePath ?? DEFAULT_CONFIG_PATH);
}

export async function loadConfig(filePath?: string): Promise<{ config: AppConfig; path: string }> {
  const resolvedPath = resolveConfigPath(filePath);
  const raw = await readFile(resolvedPath, "utf8");
  const json = JSON.parse(raw) as unknown;
  const config = configSchema.parse(json);
  return {
    config,
    path: resolvedPath
  };
}

export function applyReservationCliOverrides(
  config: AppConfig,
  overrides: ReservationCliOverrides
): AppConfig {
  const overrideDate = overrides.date ? parseOverrideDate(overrides.date) : undefined;
  const overrideTimes = overrides.times?.length ? parseOverrideTimes(overrides.times) : [];
  const overrideCourts = overrides.courts?.length ? parseOverrideCourts(overrides.courts) : [];
  const selectedTargets =
    overrideTimes.length === 0
      ? config.targets
      : selectTargetsForTimes(config.targets, overrideTimes);

  const targets =
    overrideCourts.length === 0
      ? selectedTargets.map((target) => ({
          ...target,
          date: overrideDate ?? target.date
        }))
      : expandTargetsWithCourtOverrides(selectedTargets, overrideCourts, overrideDate);
  const distinctTimeRanges = new Set(targets.map((target) => `${target.startTime}-${target.endTime}`));

  return {
    ...config,
    targetCount: Math.min(config.targetCount, distinctTimeRanges.size),
    targets
  };
}

export function getTargetKey(target: ReservationTarget): string {
  return `${target.date}|${target.startTime}|${target.endTime}|${target.courtPreferences.join(",")}`;
}

export function orderTargetsForExecution(targets: ReservationTarget[]): ReservationTarget[] {
  return [...targets];
}

function parseOverrideDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid --date value: ${value}`);
  }

  return value;
}

function parseOverrideTimes(values: string[]): Array<{ startTime: string; endTime: string }> {
  const ranges = values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);

  if (ranges.length === 0) {
    throw new Error("The --times option was provided but no valid time ranges were found");
  }

  return ranges.map((range) => {
    const match = range.match(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/);
    if (!match) {
      throw new Error(`Invalid time range: ${range}`);
    }

    const [startTime, endTime] = range.split("-");
    if (startTime >= endTime) {
      throw new Error(`Time range must be increasing: ${range}`);
    }

    return {
      startTime,
      endTime
    };
  });
}

function selectTargetsForTimes(
  targets: ReservationTarget[],
  overrideTimes: Array<{ startTime: string; endTime: string }>
): ReservationTarget[] {
  const matchedTargets = targets.filter((target) =>
    overrideTimes.some(
      (timeRange) =>
        target.startTime === timeRange.startTime && target.endTime === timeRange.endTime
    )
  );

  if (matchedTargets.length > 0) {
    return matchedTargets;
  }

  const template = targets[0];
  if (!template) {
    throw new Error("No target templates are available in the config");
  }

  return overrideTimes.map((timeRange) => ({
    ...template,
    startTime: timeRange.startTime,
    endTime: timeRange.endTime
  }));
}

function parseOverrideCourts(values: string[]): string[] {
  const courts = values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean)
    .map(normalizeCourtOverride);

  if (courts.length === 0) {
    throw new Error("The --courts option was provided but no valid court numbers were found");
  }

  return [...new Set(courts)];
}

function normalizeCourtOverride(value: string): string {
  const match = value.match(/^0?(\d{1,2})(?:号)?$/);
  if (!match) {
    throw new Error(`Invalid court number: ${value}`);
  }

  return `${Number(match[1])}号`;
}

function expandTargetsWithCourtOverrides(
  targets: ReservationTarget[],
  courts: string[],
  overrideDate?: string
): ReservationTarget[] {
  const groupedTemplates = new Map<string, ReservationTarget>();
  for (const target of targets) {
    const key = `${target.startTime}-${target.endTime}`;
    if (!groupedTemplates.has(key)) {
      groupedTemplates.set(key, target);
    }
  }

  return [...groupedTemplates.values()].flatMap((template) =>
    courts.map((court) => ({
      ...template,
      date: overrideDate ?? template.date,
      courtPreferences: [court]
    }))
  );
}
