import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyReservationCliOverrides, configSchema, loadConfig } from "../src/config.js";

const validConfig = {
  baseUrl: "https://zhcg.hzau.edu.cn/index.html#/home",
  reserveUrl:
    "https://zhcg.hzau.edu.cn/index.html#/reserveList?uuid=492f6b87ffda42879b152d31e9581c78",
  venuePath: ["东体育馆", "羽毛球馆"],
  userType: "inside",
  bookingWindow: {
    opensAt: "16:00:00",
    daysAhead: 1
  },
  targetCount: 2,
  schedules: [{ name: "daily-open", at: "06:59:50", timezone: "Asia/Shanghai" }],
  targets: [
    {
      date: "2026-03-24",
      startTime: "19:00",
      endTime: "20:00",
      courtPreferences: ["ANY"],
      maxPollSeconds: 120,
      pollIntervalMs: 300
    }
  ],
  handoff: {
    stopAt: "payment",
    bringBrowserToFront: true,
    desktopNotification: true,
    sound: true,
    email: {
      enabled: false,
      recipient: "752560818@qq.com"
    }
  }
} as const;

test("loadConfig parses a valid config file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "badminton-config-"));
  const filePath = join(dir, "badminton.config.json");
  await writeFile(filePath, JSON.stringify(validConfig, null, 2), "utf8");

  const loaded = await loadConfig(filePath);
  assert.equal(loaded.config.targetCount, 2);
  assert.equal(loaded.config.targets[0]?.startTime, "19:00");
});

test("config schema rejects invalid target counts", () => {
  const parsed = configSchema.safeParse({
    ...validConfig,
    targetCount: 3
  });

  assert.equal(parsed.success, false);
});

test("loadConfig surfaces missing file errors", async () => {
  await assert.rejects(() => loadConfig("/definitely/missing/badminton.config.json"));
});

test("CLI overrides can replace target date and filter time ranges", () => {
  const templateConfig = {
    ...validConfig,
    venuePath: [...validConfig.venuePath] as [string, string],
    schedules: [...validConfig.schedules],
    targetCount: 2,
    targets: [
      {
        date: "2026-03-24",
        startTime: "14:00",
        endTime: "15:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      },
      {
        date: "2026-03-24",
        startTime: "14:00",
        endTime: "15:00",
        courtPreferences: ["11号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      },
      {
        date: "2026-03-24",
        startTime: "15:00",
        endTime: "16:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      }
    ]
  };
  const overridden = applyReservationCliOverrides(templateConfig, {
    date: "2026-03-22",
    times: ["14:00-15:00", "15:00-16:00"]
  });

  assert.equal(overridden.targets.length, 3);
  assert.equal(overridden.targets[0]?.date, "2026-03-22");
  assert.equal(overridden.targetCount, 2);
});

test("CLI overrides reduce targetCount when only one time range remains", () => {
  const templateConfig = {
    ...validConfig,
    venuePath: [...validConfig.venuePath] as [string, string],
    schedules: [...validConfig.schedules],
    targetCount: 2,
    targets: [
      {
        date: "2026-03-24",
        startTime: "14:00",
        endTime: "15:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      },
      {
        date: "2026-03-24",
        startTime: "15:00",
        endTime: "16:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      }
    ]
  };

  const overridden = applyReservationCliOverrides(templateConfig, {
    date: "2026-03-22",
    times: ["15:00-16:00"]
  });

  assert.equal(overridden.targets.length, 1);
  assert.equal(overridden.targetCount, 1);
});

test("CLI overrides can synthesize time ranges that are not predeclared in config", () => {
  const overridden = applyReservationCliOverrides(
    {
      ...validConfig,
      venuePath: [...validConfig.venuePath] as [string, string],
      schedules: [...validConfig.schedules],
      targets: [
        {
          date: "2026-03-24",
          startTime: "14:00",
          endTime: "15:00",
          courtPreferences: ["10号"],
          maxPollSeconds: 120,
          pollIntervalMs: 300
        }
      ]
    },
    {
      times: ["18:00-19:00"]
    }
  );

  assert.equal(overridden.targets.length, 1);
  assert.equal(overridden.targets[0]?.startTime, "18:00");
  assert.equal(overridden.targets[0]?.endTime, "19:00");
  assert.deepEqual(overridden.targets[0]?.courtPreferences, ["10号"]);
});

test("CLI overrides can replace court order directly from the command line", () => {
  const templateConfig = {
    ...validConfig,
    venuePath: [...validConfig.venuePath] as [string, string],
    schedules: [...validConfig.schedules],
    targetCount: 2,
    targets: [
      {
        date: "2026-03-24",
        startTime: "14:00",
        endTime: "15:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      },
      {
        date: "2026-03-24",
        startTime: "14:00",
        endTime: "15:00",
        courtPreferences: ["11号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      },
      {
        date: "2026-03-24",
        startTime: "15:00",
        endTime: "16:00",
        courtPreferences: ["10号"],
        maxPollSeconds: 120,
        pollIntervalMs: 300
      }
    ]
  };

  const overridden = applyReservationCliOverrides(templateConfig, {
    date: "2026-03-22",
    times: ["14:00-15:00", "15:00-16:00"],
    courts: ["02,03,10,11"]
  });

  assert.equal(overridden.targets.length, 8);
  assert.deepEqual(
    overridden.targets.slice(0, 4).map((target) => target.courtPreferences),
    [["2号"], ["3号"], ["10号"], ["11号"]]
  );
  assert.deepEqual(
    overridden.targets.slice(4).map((target) => target.courtPreferences),
    [["2号"], ["3号"], ["10号"], ["11号"]]
  );
  assert.equal(overridden.targets[0]?.date, "2026-03-22");
  assert.equal(overridden.targetCount, 2);
});

test("CLI overrides reject invalid court numbers", () => {
  assert.throws(() =>
    applyReservationCliOverrides(
      {
        ...validConfig,
        venuePath: [...validConfig.venuePath] as [string, string],
        schedules: [...validConfig.schedules],
        targets: validConfig.targets.map((target) => ({
          ...target,
          courtPreferences: [...target.courtPreferences]
        }))
      },
      {
        courts: ["A1"]
      }
    )
  );
});
