import { loadConfig } from "../src/config.ts";
import { launchBrowserSession } from "../src/browser.ts";
import { createLogger } from "../src/logger.ts";
import { BadmintonSiteService } from "../src/site/service.ts";

const configPath = process.argv[2] ?? "badminton.config.json";
const date = process.argv[3] ?? "2026-03-25";

const { config } = await loadConfig(configPath);
const logger = await createLogger("occupancy-scan");
const session = await launchBrowserSession({ logger, headless: false });

try {
  const site = new BadmintonSiteService(session.page, config, logger);
  await site.ensureReservationPageReady();
  await site.selectTarget({
    date,
    startTime: "19:00",
    endTime: "20:00",
    courtPreferences: ["1号"],
    maxPollSeconds: 1,
    pollIntervalMs: 1
  });
  await session.page.waitForTimeout(1_200);

  const summary = await session.page.evaluate(
    new Function(`
      const normalize = (value) => (value ?? "").replace(/\\s+/g, " ").trim();
      const parseCourt = (rowText) => {
        const match = normalize(rowText).match(/羽毛球\\s*0?(\\d{1,2})|羽毛球0?(\\d{1,2})/);
        return match ? String(Number(match[1] ?? match[2])) + "号" : normalize(rowText).slice(0, 20);
      };
      const targetTimes = new Set(["19:00~20:00", "20:00~21:00", "19:00-20:00", "20:00-21:00"]);
      return [...document.querySelectorAll(".sites-item")]
        .map((row) => {
          const court = parseCourt(row.innerText ?? row.textContent ?? "");
          const slots = [...row.querySelectorAll(".time")]
            .map((slot) => {
              const text = normalize(slot.innerText ?? slot.textContent ?? "");
              const className = slot.getAttribute("class") ?? "";
              if (!targetTimes.has(text)) {
                return null;
              }
              const disabled =
                /(disabled|forbid|full|closed)/i.test(className) ||
                /(已约满|不可约|不可选)/.test(text);
              return {
                time: text.replace("-", "~"),
                status: disabled ? "occupied_or_unavailable" : "available",
                className
              };
            })
            .filter(Boolean);
          return { court, slots };
        })
        .filter((row) => row.slots.length > 0);
    `) as () => unknown
  );

  console.log(JSON.stringify(summary, null, 2));
} finally {
  await session.close();
}
