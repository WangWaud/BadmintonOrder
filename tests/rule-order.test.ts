import assert from "node:assert/strict";
import test from "node:test";

import { getTargetKey, orderTargetsForExecution, type ReservationTarget } from "../src/config.js";

const targets: ReservationTarget[] = [
  {
    date: "2026-03-24",
    startTime: "20:00",
    endTime: "21:00",
    courtPreferences: ["ANY"],
    maxPollSeconds: 120,
    pollIntervalMs: 300
  },
  {
    date: "2026-03-24",
    startTime: "19:00",
    endTime: "20:00",
    courtPreferences: ["1号场"],
    maxPollSeconds: 120,
    pollIntervalMs: 300
  }
];

test("priority ordering preserves config order", () => {
  const ordered = orderTargetsForExecution(targets);
  assert.deepEqual(ordered, targets);
});

test("target keys are stable and distinct", () => {
  assert.notEqual(getTargetKey(targets[0]), getTargetKey(targets[1]));
  assert.equal(getTargetKey(targets[0]), getTargetKey({ ...targets[0] }));
});

