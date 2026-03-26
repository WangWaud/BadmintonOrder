import assert from "node:assert/strict";
import test from "node:test";

import type { AppConfig, ReservationTarget } from "../src/config.js";
import type { Logger } from "../src/logger.js";
import { runReservationTask } from "../src/runner.js";

const baseConfig: AppConfig = {
  baseUrl: "https://zhcg.hzau.edu.cn/index.html#/home",
  reserveUrl:
    "https://zhcg.hzau.edu.cn/index.html#/reserveList?uuid=492f6b87ffda42879b152d31e9581c78",
  venuePath: ["东体育馆", "羽毛球馆"],
  userType: "inside",
  bookingWindow: {
    opensAt: "00:00:00",
    daysAhead: 1
  },
  targetCount: 1,
  schedules: [{ name: "daily-open", at: "06:59:50", timezone: "Asia/Shanghai" }],
  targets: [],
  handoff: {
    stopAt: "payment",
    bringBrowserToFront: false,
    desktopNotification: false,
    sound: false,
    email: {
      enabled: false,
      recipient: "752560818@qq.com"
    }
  }
};

test("parallel reservation groups are processed in batches limited by worker count", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "13:00", "14:00", "2号"),
    createTarget("2026-03-22", "14:00", "15:00", "2号")
  ];
  const config: AppConfig = {
    ...baseConfig,
    targets
  };

  const calls: string[] = [];
  const site1 = createFakeSite("site-1", calls, {
    "2026-03-22|12:00|13:00|2号": {
      available: false,
      reason: "poll_timeout"
    },
    "2026-03-22|14:00|15:00|2号": {
      available: true,
      reason: "matched_in_api_payload",
      matchedSlot: {
        roomId: "room-2"
      }
    }
  });
  const site2 = createFakeSite("site-2", calls, {
    "2026-03-22|13:00|14:00|2号": {
      available: false,
      reason: "poll_timeout"
    }
  });

  const summary = await runReservationTask({
    config,
    logger: createNoopLogger(),
    site: site1 as never,
    extraSites: [site2 as never]
  });

  assert.equal(summary.successCount, 1);
  assert.equal(summary.completedTargets.length, 1);
  assert.equal(summary.completedTargets[0], "2026-03-22|14:00|15:00|2号");
  assert.deepEqual(
    summary.attempts.map((attempt) => attempt.target.startTime),
    ["12:00", "13:00", "14:00"]
  );
  assert.match(calls.join(" | "), /site-1:probe:12:00/);
  assert.match(calls.join(" | "), /site-2:probe:13:00/);
  assert.match(calls.join(" | "), /site-1:probe:14:00/);
  assert.match(calls.join(" | "), /site-1:book:14:00/);
  assert.ok(!calls.includes("site-2:probe:14:00"));
});

test("conflict on first court falls through to the next preferred court in the same time slot", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "12:00", "13:00", "3号")
  ];
  const calls: string[] = [];
  const summary = await runReservationTask({
    config: {
      ...baseConfig,
      targets
    },
    logger: createNoopLogger(),
    site: createFakeSite(
      "site-1",
      calls,
      {
        "2026-03-22|12:00|13:00|2号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-2"
          }
        },
        "2026-03-22|12:00|13:00|3号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-3"
          }
        }
      },
      {
        "2026-03-22|12:00|13:00|2号": [
          {
            success: false,
            reason: "booking_conflict",
            detail: "部分用户预约冲突"
          }
        ],
        "2026-03-22|12:00|13:00|3号": [
          {
            success: true,
            reason: "submitted_order_created",
            detail: "订单已创建"
          }
        ]
      }
    ) as never
  });

  assert.equal(summary.successCount, 1);
  assert.equal(summary.completedTargets[0], "2026-03-22|12:00|13:00|3号");
  assert.deepEqual(
    summary.attempts.map((attempt) => `${attempt.target.courtPreferences[0]}:${attempt.bookingReason}`),
    ["2号:booking_conflict", "3号:submitted_order_created"]
  );
  assert.match(calls.join(" | "), /site-1:book:12:00:2号/);
  assert.match(calls.join(" | "), /site-1:book:12:00:3号/);
});

test("conflicts across all courts keep scanning until timeout and record conflict trail", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "12:00", "13:00", "3号")
  ];
  const calls: string[] = [];
  const bookedOnce = new Set<string>();
  const summary = await runReservationTask({
    config: {
      ...baseConfig,
      targets
    },
    logger: createNoopLogger(),
    site: createFakeSite(
      "site-1",
      calls,
      {
        "2026-03-22|12:00|13:00|2号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-2"
          }
        },
        "2026-03-22|12:00|13:00|3号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-3"
          }
        }
      },
      {
        "2026-03-22|12:00|13:00|2号": [
          {
            success: false,
            reason: "booking_conflict",
            detail: "部分用户预约冲突"
          }
        ],
        "2026-03-22|12:00|13:00|3号": [
          {
            success: false,
            reason: "booking_conflict",
            detail: "部分用户预约冲突"
          }
        ]
      },
      (target) => {
        const key = getTargetKey(target);
        if (bookedOnce.size >= 2 && bookedOnce.has(key)) {
          return {
            available: false,
            reason: "poll_timeout"
          };
        }
        return undefined;
      },
      (target) => {
        bookedOnce.add(getTargetKey(target));
      }
    ) as never
  });

  assert.equal(summary.successCount, 0);
  assert.equal(summary.attempts[0]?.bookingReason, "booking_conflict");
  assert.equal(summary.attempts[1]?.bookingReason, "booking_conflict");
  assert.equal(summary.attempts.at(-1)?.availableReason, "poll_timeout");
  assert.match(summary.attempts.at(-1)?.availableDetail ?? "", /conflicted courts: 2号, 3号/);
});

test("hard reservation limit failure stops the time slot without switching to later courts", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "12:00", "13:00", "3号")
  ];
  const calls: string[] = [];
  const summary = await runReservationTask({
    config: {
      ...baseConfig,
      targets
    },
    logger: createNoopLogger(),
    site: createFakeSite(
      "site-1",
      calls,
      {
        "2026-03-22|12:00|13:00|2号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-2"
          }
        },
        "2026-03-22|12:00|13:00|3号": {
          available: true,
          reason: "matched_in_api_payload",
          matchedSlot: {
            roomId: "room-3"
          }
        }
      },
      {
        "2026-03-22|12:00|13:00|2号": [
          {
            success: false,
            reason: "reserve_api_rejected",
            detail: "超过时间段内预约2次的限定"
          }
        ]
      }
    ) as never
  });

  assert.equal(summary.successCount, 0);
  assert.equal(summary.attempts.length, 1);
  assert.equal(summary.attempts[0]?.target.courtPreferences[0], "2号");
  assert.equal(summary.attempts[0]?.bookingReason, "reserve_api_rejected");
  assert.ok(!calls.includes("site-1:book:12:00:3号"));
});

test("batch probing prioritizes middle courts before secondary courts", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "12:00", "13:00", "10号"),
    createTarget("2026-03-22", "12:00", "13:00", "1号"),
    createTarget("2026-03-22", "12:00", "13:00", "8号")
  ];
  const calls: string[] = [];
  const summary = await runReservationTask({
    config: {
      ...baseConfig,
      targets
    },
    logger: createNoopLogger(),
    site: createFakeSite(
      "site-1",
      calls,
      {
        "2026-03-22|12:00|13:00|2号": { available: false, reason: "api_checked_no_match" },
        "2026-03-22|12:00|13:00|10号": { available: false, reason: "api_checked_no_match" },
        "2026-03-22|12:00|13:00|1号": { available: true, reason: "visible_in_dom" },
        "2026-03-22|12:00|13:00|8号": { available: false, reason: "api_checked_no_match" }
      }
    ) as never
  });

  assert.equal(summary.successCount, 1);
  assert.equal(summary.completedTargets[0], "2026-03-22|12:00|13:00|1号");
  assert.match(calls.join(" | "), /probe:12:00:2号/);
  assert.match(calls.join(" | "), /probe:12:00:10号/);
  assert.match(calls.join(" | "), /probe:12:00:1号/);
  assert.ok(calls.indexOf("site-1:probe:12:00:1号") > calls.indexOf("site-1:probe:12:00:10号"));
});

test("when a preferred middle court is available the runner does not drop to outer-court batches", async () => {
  const targets = [
    createTarget("2026-03-22", "12:00", "13:00", "2号"),
    createTarget("2026-03-22", "12:00", "13:00", "10号"),
    createTarget("2026-03-22", "12:00", "13:00", "1号"),
    createTarget("2026-03-22", "12:00", "13:00", "8号")
  ];
  const calls: string[] = [];
  const summary = await runReservationTask({
    config: {
      ...baseConfig,
      targets
    },
    logger: createNoopLogger(),
    site: createFakeSite(
      "site-1",
      calls,
      {
        "2026-03-22|12:00|13:00|2号": { available: true, reason: "visible_in_dom" },
        "2026-03-22|12:00|13:00|10号": { available: true, reason: "visible_in_dom" },
        "2026-03-22|12:00|13:00|1号": { available: true, reason: "visible_in_dom" },
        "2026-03-22|12:00|13:00|8号": { available: true, reason: "visible_in_dom" }
      }
    ) as never
  });

  assert.equal(summary.successCount, 1);
  assert.equal(summary.completedTargets[0], "2026-03-22|12:00|13:00|2号");
  assert.ok(!calls.includes("site-1:book:12:00:1号"));
  assert.ok(!calls.includes("site-1:book:12:00:8号"));
});

function createTarget(
  date: string,
  startTime: string,
  endTime: string,
  court: string
): ReservationTarget {
  return {
    date,
    startTime,
    endTime,
    courtPreferences: [court],
    maxPollSeconds: 1,
    pollIntervalMs: 1
  };
}

function createFakeSite(
  name: string,
  calls: string[],
  probeOutcomes: Record<
    string,
    {
      available: boolean;
      reason: string;
      matchedSlot?: Record<string, unknown>;
    }
  >,
  bookingOutcomes: Record<
    string,
    Array<{
      success: boolean;
      reason: string;
      detail?: string;
    }>
  > = {},
  probeOverride?: (target: ReservationTarget) =>
    | {
        available: boolean;
        reason: string;
        matchedSlot?: Record<string, unknown>;
      }
    | undefined,
  onBook?: (target: ReservationTarget) => void
) {
  return {
    async waitForApiWarmup(): Promise<void> {
      calls.push(`${name}:warmup`);
    },
    async probeTarget(target: ReservationTarget) {
      calls.push(`${name}:probe:${target.startTime}:${target.courtPreferences[0]}`);
      const outcome = probeOverride?.(target) ?? probeOutcomes[getTargetKey(target)] ?? {
        available: false,
        reason: "poll_timeout"
      };
      return {
        ...outcome,
        dateStatus: "active" as const
      };
    },
    async attemptReservationWithContext(target: ReservationTarget) {
      calls.push(`${name}:book:${target.startTime}:${target.courtPreferences[0]}`);
      onBook?.(target);
      const scripted = bookingOutcomes[getTargetKey(target)];
      if (scripted && scripted.length > 0) {
        return scripted.shift()!;
      }
      return {
        success: true,
        reason: "submitted_via_api",
        detail: `booked ${target.startTime}`
      };
    },
    async bringToFront(): Promise<void> {
      calls.push(`${name}:front`);
    }
  };
}

function createNoopLogger(): Logger {
  return {
    logFilePath: "",
    async info(): Promise<void> {
      // noop
    },
    async warn(): Promise<void> {
      // noop
    },
    async error(): Promise<void> {
      // noop
    }
  } as unknown as Logger;
}

function getTargetKey(target: ReservationTarget): string {
  return `${target.date}|${target.startTime}|${target.endTime}|${target.courtPreferences.join(",")}`;
}
