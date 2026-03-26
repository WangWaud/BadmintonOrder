import type { AppConfig, BookingWindowConfig, ReservationTarget } from "./config.js";
import { getTargetKey, orderTargetsForExecution } from "./config.js";
import type { Logger } from "./logger.js";
import { notifyUser } from "./notifications.js";
import { formatLocalDateTime, writeStateFile } from "./utils.js";
import { BadmintonSiteService } from "./site/service.js";

export interface ReservationRunSummary {
  startedAt: string;
  finishedAt: string;
  aborted: boolean;
  successCount: number;
  targetCount: number;
  completedTargets: string[];
  attempts: Array<{
    target: ReservationTarget;
    availableReason: string;
    availableDetail?: string;
    bookingReason: string;
    bookingDetail?: string;
    success: boolean;
  }>;
}

interface TargetGroup {
  key: string;
  date: string;
  startTime: string;
  endTime: string;
  targets: ReservationTarget[];
}

type AttemptRecord = ReservationRunSummary["attempts"][number];

interface GroupExecutionResult {
  attempts: AttemptRecord[];
  aborted: boolean;
  success: boolean;
  successTarget?: ReservationTarget;
  successReason?: string;
  stopDueToLimit: boolean;
}

export async function runReservationTask(options: {
  config: AppConfig;
  logger: Logger;
  site: BadmintonSiteService;
  extraSites?: BadmintonSiteService[];
  signal?: AbortSignal;
  ignoreBookingWindow?: boolean;
}): Promise<ReservationRunSummary> {
  const { config, logger, site, extraSites = [], signal, ignoreBookingWindow = false } = options;
  const allSites = [site, ...extraSites];
  if (shouldRunParallelTargetRace(config, allSites)) {
    return runParallelTargetRace({
      config,
      logger,
      sites: allSites,
      signal,
      ignoreBookingWindow
    });
  }

  return runSequentialReservationTask({
    config,
    logger,
    site,
    signal,
    ignoreBookingWindow
  });
}

async function runSequentialReservationTask(options: {
  config: AppConfig;
  logger: Logger;
  site: BadmintonSiteService;
  signal?: AbortSignal;
  ignoreBookingWindow?: boolean;
}): Promise<ReservationRunSummary> {
  const { config, logger, site, signal, ignoreBookingWindow = false } = options;
  const startedAt = new Date().toISOString();
  const attempts: ReservationRunSummary["attempts"] = [];
  const completedTargetKeys = new Set<string>();
  let successCount = 0;
  let aborted = false;

  for (const group of groupTargetsForExecution(config.targets)) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    if (successCount >= config.targetCount) {
      break;
    }

    await logger.info("Starting target group attempt", {
      group: describeGroup(group)
    });
    await site.waitForApiWarmup();

    const execution = await executeTargetGroup({
      site,
      group,
      logger,
      signal,
      bookingWindow: ignoreBookingWindow ? undefined : config.bookingWindow
    });
    attempts.push(...execution.attempts);

    if (execution.aborted) {
      aborted = true;
      break;
    }

    if (execution.success && execution.successTarget) {
      successCount += 1;
      completedTargetKeys.add(getTargetKey(execution.successTarget));
      await logger.info("Target reserved and handed off before payment", {
        target: execution.successTarget,
        successCount
      });

      await notifyUser(
        logger,
        buildSuccessNotificationTitle(execution.successTarget),
        buildSuccessNotificationMessage(execution.successTarget, execution.successReason),
        config.handoff
      );

      if (config.handoff.bringBrowserToFront) {
        await site.bringToFront();
      }
    } else if (execution.stopDueToLimit) {
      await logger.warn("Stopping further attempts because backend reported reservation limit", {
        group: describeGroup(group)
      });
      break;
    }
  }

  const summary: ReservationRunSummary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    aborted,
    successCount,
    targetCount: config.targetCount,
    completedTargets: [...completedTargetKeys],
    attempts
  };
  await writeStateFile("latest-run.json", summary);
  return summary;
}

async function runParallelTargetRace(options: {
  config: AppConfig;
  logger: Logger;
  sites: BadmintonSiteService[];
  signal?: AbortSignal;
  ignoreBookingWindow?: boolean;
}): Promise<ReservationRunSummary> {
  const { config, logger, sites, signal, ignoreBookingWindow = false } = options;
  const startedAt = new Date().toISOString();
  const attempts: ReservationRunSummary["attempts"] = [];
  const completedTargetKeys = new Set<string>();
  const combinedAbortController = new AbortController();
  if (signal) {
    if (signal.aborted) {
      combinedAbortController.abort();
    } else {
      signal.addEventListener("abort", () => combinedAbortController.abort(), { once: true });
    }
  }

  const orderedGroups = groupTargetsForExecution(config.targets);
  await logger.info("Starting parallel target race", {
    targets: config.targets.length,
    groups: orderedGroups.length,
    workers: sites.length
  });

  let successCount = 0;
  let aborted = false;
  let stopDueToLimit = false;

  for (let offset = 0; offset < orderedGroups.length; offset += sites.length) {
    if (combinedAbortController.signal.aborted || successCount >= config.targetCount || stopDueToLimit) {
      break;
    }

    const activeGroups = orderedGroups.slice(offset, offset + sites.length);
    const results = await Promise.all(
      activeGroups.map(async (group, index) => {
        const site = sites[index]!;
        await logger.info("Starting parallel target attempt", {
          group: describeGroup(group),
          worker: index + 1,
          batch: Math.floor(offset / sites.length) + 1
        });
        await site.waitForApiWarmup();

        const execution = await executeTargetGroup({
          site,
          group,
          logger,
          signal: combinedAbortController.signal,
          bookingWindow: ignoreBookingWindow ? undefined : config.bookingWindow
        });

        if (execution.success && execution.successTarget) {
          successCount += 1;
          completedTargetKeys.add(getTargetKey(execution.successTarget));
          await logger.info("Parallel target reserved", {
            target: execution.successTarget,
            worker: index + 1,
            successCount,
            targetCount: config.targetCount
          });
          await notifyUser(
            logger,
            buildSuccessNotificationTitle(execution.successTarget),
            buildSuccessNotificationMessage(execution.successTarget, execution.successReason),
            config.handoff
          );
          if (config.handoff.bringBrowserToFront) {
            await site.bringToFront();
          }
          if (successCount >= config.targetCount && !combinedAbortController.signal.aborted) {
            combinedAbortController.abort();
          }
        } else if (execution.stopDueToLimit && !combinedAbortController.signal.aborted) {
          stopDueToLimit = true;
          combinedAbortController.abort();
          await logger.warn("Parallel workers stopped because backend reported reservation limit", {
            group: describeGroup(group),
            worker: index + 1,
            attempts: execution.attempts.length
          });
        }

        return execution.attempts;
      })
    );

    attempts.push(...results.flat());
  }
  aborted = Boolean(signal?.aborted) && !stopDueToLimit;

  const summary: ReservationRunSummary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    aborted,
    successCount,
    targetCount: config.targetCount,
    completedTargets: [...completedTargetKeys],
    attempts
  };
  await writeStateFile("latest-run.json", summary);
  return summary;
}

async function executeTargetGroup(options: {
  site: BadmintonSiteService;
  group: TargetGroup;
  logger: Logger;
  signal?: AbortSignal;
  bookingWindow?: BookingWindowConfig;
}): Promise<GroupExecutionResult> {
  const { site, group, logger, signal, bookingWindow } = options;
  const attempts: AttemptRecord[] = [];
  const leadTarget = group.targets[0]!;

  const releaseState = await waitForGroupReleaseWindow(group, logger, signal, bookingWindow);
  if (releaseState.aborted) {
    return {
      attempts,
      aborted: true,
      success: false,
      stopDueToLimit: false
    };
  }

  const deadline = Date.now() + leadTarget.maxPollSeconds * 1_000;
  const conflictedTargetKeys = new Set<string>();
  const conflictTrail: string[] = [];
  let lastAvailabilityReason = "poll_timeout";
  let lastAvailabilityDetail: string | undefined;
  const lastBatchProbeStates = new Map<string, string>();
  const batchHeartbeatState = { value: 0 };
  let lastWatchRefreshAt = Date.now();

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return {
        attempts,
        aborted: true,
        success: false,
        stopDueToLimit: false
      };
    }

    if (conflictedTargetKeys.size >= group.targets.length) {
      conflictedTargetKeys.clear();
      await logger.info("All candidate courts conflicted once, restarting group sweep", {
        group: describeGroup(group),
        conflicts: conflictTrail
      });
    }

    let sawAvailableCandidate = false;
    const candidateBatches = buildCourtPriorityBatches(group.targets, conflictedTargetKeys);

    for (const batch of candidateBatches) {
      if (batch.targets.length === 0) {
        continue;
      }

      const batchProbes = await probeTargetBatch(site, batch.targets, signal, deadline);
      await maybeLogBatchProbeSummary({
        logger,
        group,
        batchLabel: batch.label,
        probes: batchProbes,
        deadline,
        lastBatchProbeStates,
        heartbeatState: batchHeartbeatState
      });
      const availableCandidates = batchProbes.filter((probe) => probe.available);
      if (availableCandidates.length === 0) {
        if (batchProbes[0]) {
          lastAvailabilityReason = batchProbes[0].reason;
          lastAvailabilityDetail = batchProbes[0].detail;
        }
        continue;
      }

      sawAvailableCandidate = true;
      await logger.info("Found available courts in priority batch", {
        group: describeGroup(group),
        batch: batch.label,
        courts: availableCandidates.map((candidate) => formatCourtLabel(candidate.target))
      });

      for (const availability of availableCandidates) {
        if (signal?.aborted) {
          return {
            attempts,
            aborted: true,
            success: false,
            stopDueToLimit: false
          };
        }

        const booking = await site.attemptReservationWithContext(
          availability.target,
          availability.matchedSlot
        );
        const bookingDetail = appendConflictTrail(booking.detail, conflictTrail);
        attempts.push({
          target: availability.target,
          availableReason: availability.reason,
          availableDetail: availability.detail,
          bookingReason: booking.reason,
          bookingDetail,
          success: booking.success
        });

        if (booking.success) {
          return {
            attempts,
            aborted: false,
            success: true,
            successTarget: availability.target,
            successReason: booking.reason,
            stopDueToLimit: false
          };
        }

        if (booking.reason === "booking_conflict") {
          const targetKey = getTargetKey(availability.target);
          if (!conflictedTargetKeys.has(targetKey)) {
            conflictedTargetKeys.add(targetKey);
            conflictTrail.push(formatCourtLabel(availability.target));
          }

          await logger.warn("Booking conflict detected, trying next court in same time slot", {
            target: availability.target,
            group: describeGroup(group),
            batch: batch.label,
            conflicts: conflictTrail,
            remainingSeconds: Math.max(0, Math.ceil((deadline - Date.now()) / 1_000))
          });
          continue;
        }

        if (isOverLimitBookingDetail(booking.detail)) {
          return {
            attempts,
            aborted: false,
            success: false,
            stopDueToLimit: true
          };
        }

        return {
          attempts,
          aborted: false,
          success: false,
          stopDueToLimit: false
        };
      }
    }

    if (!sawAvailableCandidate) {
      if (!bookingWindow && Date.now() - lastWatchRefreshAt >= 60_000) {
        await logger.info("Refreshing reservation surface during watch polling", {
          group: describeGroup(group),
          remainingSeconds: Math.max(0, Math.ceil((deadline - Date.now()) / 1_000))
        });
        await site.refreshReservationSurfaceForWatch();
        lastWatchRefreshAt = Date.now();
      }
      await new Promise((resolve) => setTimeout(resolve, leadTarget.pollIntervalMs));
      continue;
    }
  }

  attempts.push({
    target: leadTarget,
    availableReason: lastAvailabilityReason,
    availableDetail: appendConflictTrail(lastAvailabilityDetail, conflictTrail),
    bookingReason: "not_attempted",
    success: false
  });
  return {
    attempts,
    aborted: false,
    success: false,
    stopDueToLimit: false
  };
}

async function waitForGroupReleaseWindow(
  group: TargetGroup,
  logger: Logger,
  signal?: AbortSignal,
  bookingWindow?: BookingWindowConfig
): Promise<{ aborted: boolean }> {
  const leadTarget = group.targets[0]!;
  const releaseInfo = bookingWindow ? getTargetReleaseInfo(leadTarget, bookingWindow) : undefined;
  if (releaseInfo?.state !== "not_open_yet") {
    return { aborted: false };
  }

  await logger.info("Waiting for target release window", {
    group: describeGroup(group),
    opensAt: releaseInfo.releaseAtText,
    waitSeconds: Math.ceil(releaseInfo.msUntilRelease / 1_000)
  });

  while (Date.now() < releaseInfo.releaseAt.getTime()) {
    if (signal?.aborted) {
      return { aborted: true };
    }

    const remainingMs = releaseInfo.releaseAt.getTime() - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, Math.max(remainingMs, 0))));
  }

  await logger.info("Target release window reached, starting polling budget", {
    group: describeGroup(group),
    maxPollSeconds: leadTarget.maxPollSeconds
  });
  return { aborted: false };
}

async function pollTargetGroup(
  site: BadmintonSiteService,
  group: TargetGroup,
  logger: Logger,
  signal?: AbortSignal,
  deadline?: number,
  excludedTargetKeys: ReadonlySet<string> = new Set()
): Promise<{
  available: boolean;
  reason: string;
  detail?: string;
  target: ReservationTarget;
  matchedSlot?: Record<string, unknown>;
}> {
  const leadTarget = group.targets[0]!;
  let attempts = 0;
  let lastReason: string | undefined;
  let lastDetail: string | undefined;
  const groupDeadline = deadline ?? Date.now() + leadTarget.maxPollSeconds * 1_000;

  while (Date.now() < groupDeadline) {
    if (signal?.aborted) {
      return {
        available: false,
        reason: "aborted",
        target: leadTarget
      };
    }

    attempts += 1;
    for (const target of group.targets) {
      if (excludedTargetKeys.has(getTargetKey(target))) {
        continue;
      }

      const result = await site.probeTarget(target);
      const isApiFallback = result.reason === "no_api_template";
      if (attempts === 1 && isApiFallback) {
        await logger.info("Availability API template not detected, falling back to DOM polling", {
          target,
          result
        });
      } else if (
        result.available ||
        attempts === 1 ||
        result.reason !== lastReason ||
        lastDetail !== undefined ||
        attempts % 30 === 0
      ) {
        await logger.info("Polling result", {
          target,
          attempts,
          result
        });
      }

      lastReason = result.reason;
      lastDetail = undefined;

      if (result.available) {
        return {
          available: true,
          reason: result.reason,
          detail: undefined,
          target,
          matchedSlot: result.matchedSlot
        };
      }
    }

    if (excludedTargetKeys.size >= group.targets.length) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, leadTarget.pollIntervalMs));
  }

  return {
    available: false,
    reason: "poll_timeout",
    detail: lastDetail,
    target: leadTarget
  };
}

async function probeTargetBatch(
  site: BadmintonSiteService,
  targets: ReservationTarget[],
  signal?: AbortSignal,
  deadline?: number
): Promise<
  Array<{
    available: boolean;
    reason: string;
    detail?: string;
    target: ReservationTarget;
    matchedSlot?: Record<string, unknown>;
  }>
> {
  const leadTarget = targets[0]!;
  const groupDeadline = deadline ?? Date.now() + leadTarget.maxPollSeconds * 1_000;
  if (signal?.aborted) {
    return targets.map((target) => ({
      available: false,
      reason: "aborted",
      target
    }));
  }

  if ("probeTargetsBatch" in site && typeof site.probeTargetsBatch === "function") {
    const results = await site.probeTargetsBatch(targets);
    return results.map(({ target, result }) => ({
      available: result.available,
      reason: result.reason,
      detail: undefined,
      target,
      matchedSlot: result.matchedSlot
    }));
  }

  const results: Array<{
    available: boolean;
    reason: string;
    detail?: string;
    target: ReservationTarget;
    matchedSlot?: Record<string, unknown>;
  }> = [];
  for (const target of targets) {
    if (Date.now() >= groupDeadline || signal?.aborted) {
      break;
    }
    const result = await site.probeTarget(target);
    results.push({
      available: result.available,
      reason: result.reason,
      target,
      matchedSlot: result.matchedSlot
    });
  }
  return results;
}

async function maybeLogBatchProbeSummary(options: {
  logger: Logger;
  group: TargetGroup;
  batchLabel: string;
  probes: Array<{
    available: boolean;
    reason: string;
    target: ReservationTarget;
  }>;
  deadline: number;
  lastBatchProbeStates: Map<string, string>;
  heartbeatState: { value: number };
}): Promise<void> {
  const { logger, group, batchLabel, probes, deadline, lastBatchProbeStates, heartbeatState } = options;
  if (probes.length === 0) {
    return;
  }

  const changed: string[] = [];
  const reasonCounts = new Map<string, number>();
  const availableCourts: string[] = [];

  for (const probe of probes) {
    const key = getTargetKey(probe.target);
    const state = `${probe.reason}|${probe.available ? "1" : "0"}`;
    if (lastBatchProbeStates.get(key) !== state) {
      changed.push(`${formatCourtLabel(probe.target)}:${probe.reason}`);
      lastBatchProbeStates.set(key, state);
    }

    reasonCounts.set(probe.reason, (reasonCounts.get(probe.reason) ?? 0) + 1);
    if (probe.available) {
      availableCourts.push(formatCourtLabel(probe.target));
    }
  }

  const now = Date.now();
  const shouldHeartbeat = now - heartbeatState.value >= 5 * 60 * 1_000;
  if (changed.length === 0 && !shouldHeartbeat) {
    return;
  }

  heartbeatState.value = now;
  await logger.info(changed.length > 0 ? "Batch state update" : "Watch heartbeat", {
    group: describeGroup(group),
    batch: batchLabel,
    changedCount: changed.length,
    changedCourts: changed.slice(0, 10),
    availableCourts,
    states: Object.fromEntries([...reasonCounts.entries()].sort(([left], [right]) => left.localeCompare(right))),
    remainingSeconds: Math.max(0, Math.ceil((deadline - now) / 1_000))
  });
}

function getTargetReleaseInfo(
  target: ReservationTarget,
  bookingWindow: BookingWindowConfig
): {
  state: "open" | "not_open_yet";
  releaseAt: Date;
  releaseAtText: string;
  msUntilRelease: number;
} {
  const [year, month, day] = target.date.split("-").map(Number);
  const [hours, minutes, seconds] = bookingWindow.opensAt.split(":").map(Number);
  const releaseAt = new Date(
    year,
    month - 1,
    day - bookingWindow.daysAhead,
    hours,
    minutes,
    seconds
  );
  const msUntilRelease = releaseAt.getTime() - Date.now();

  return {
    state: msUntilRelease > 0 ? "not_open_yet" : "open",
    releaseAt,
    releaseAtText: formatLocalDateTime(releaseAt),
    msUntilRelease
  };
}

function shouldRunParallelTargetRace(config: AppConfig, sites: BadmintonSiteService[]): boolean {
  return groupTargetsForExecution(config.targets).length > 1 && sites.length > 1;
}

function isOverLimitBookingDetail(detail?: string): boolean {
  if (!detail) {
    return false;
  }

  return /over limit|超过.*限定|预约2次|预约次数|上限/i.test(detail);
}

function groupTargetsForExecution(targets: ReservationTarget[]): TargetGroup[] {
  const groups = new Map<string, TargetGroup>();
  for (const target of orderTargetsForExecution(targets)) {
    const key = `${target.date}|${target.startTime}|${target.endTime}`;
    const existing = groups.get(key);
    if (existing) {
      existing.targets.push(target);
      continue;
    }

    groups.set(key, {
      key,
      date: target.date,
      startTime: target.startTime,
      endTime: target.endTime,
      targets: [target]
    });
  }

  return [...groups.values()];
}

function describeGroup(group: TargetGroup): string {
  return `${group.date} ${group.startTime}-${group.endTime} (${group.targets.length} courts)`;
}

function buildCourtPriorityBatches(
  targets: ReservationTarget[],
  excludedTargetKeys: ReadonlySet<string>
): Array<{ label: string; targets: ReservationTarget[] }> {
  const primaryNumbers = new Set([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15]);
  const secondaryNumbers = new Set([1, 8, 9, 16]);
  const tertiaryNumbers = new Set([17, 18, 19, 20]);

  const availableTargets = targets.filter((target) => !excludedTargetKeys.has(getTargetKey(target)));
  return [
    {
      label: "primary",
      targets: availableTargets.filter((target) => primaryNumbers.has(extractCourtNumber(target) ?? -1))
    },
    {
      label: "secondary",
      targets: availableTargets.filter((target) => secondaryNumbers.has(extractCourtNumber(target) ?? -1))
    },
    {
      label: "tertiary",
      targets: availableTargets.filter((target) => tertiaryNumbers.has(extractCourtNumber(target) ?? -1))
    }
  ];
}

function formatCourtLabel(target: ReservationTarget): string {
  return target.courtPreferences[0] ?? getTargetKey(target);
}

function appendConflictTrail(detail: string | undefined, conflictTrail: string[]): string | undefined {
  if (conflictTrail.length === 0) {
    return detail;
  }

  const conflictDetail = `conflicted courts: ${conflictTrail.join(", ")}`;
  return detail ? `${detail}; ${conflictDetail}` : conflictDetail;
}

function extractCourtNumber(target: ReservationTarget): number | undefined {
  const courtText = target.courtPreferences[0] ?? "";
  const match = courtText.match(/0?(\d{1,2})号?/);
  return match ? Number(match[1]) : undefined;
}

function buildSuccessNotificationTitle(target: ReservationTarget): string {
  return `抢场成功：${target.courtPreferences[0] ?? "场地待定"} ${target.startTime}-${target.endTime}`;
}

function buildSuccessNotificationMessage(
  target: ReservationTarget,
  successReason?: string
): string {
  const court = target.courtPreferences[0] ?? "场地待定";
  const status =
    successReason === "submitted_via_api"
      ? "接口已提交"
      : successReason === "submitted_order_created"
        ? "订单已创建，待你支付"
        : "已到待支付页面";

  return `${target.date} ${target.startTime}-${target.endTime} ${court}\n${status}`;
}
