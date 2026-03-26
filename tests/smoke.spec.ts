import { expect, test } from "@playwright/test";

import type { AppConfig } from "../src/config.js";
import { BadmintonSiteService } from "../src/site/service.js";
import { createLogger } from "../src/logger.js";

const reserveUrl = "https://mock.local/index.html#/reserveList?uuid=test";
const targetDate = getTomorrowDateText();

const config: AppConfig = {
  baseUrl: "https://mock.local/index.html#/home",
  reserveUrl,
  venuePath: ["东体育馆", "羽毛球馆"],
  userType: "inside",
  bookingWindow: {
    opensAt: "00:00:00",
    daysAhead: 1
  },
  targetCount: 2,
  schedules: [{ name: "daily-open", at: "06:59:50", timezone: "Asia/Shanghai" }],
  targets: [
    {
      date: targetDate,
      startTime: "19:00",
      endTime: "20:00",
      courtPreferences: ["ANY"],
      maxPollSeconds: 10,
      pollIntervalMs: 200
    }
  ],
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

test("smoke flow can submit reservation through captured API template", async ({ page }) => {
  let capturedSubmissionBody: Record<string, unknown> | undefined;
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("https://mock.local/site/api/reserve/addMultiReserve")) {
      const body = route.request().postDataJSON();
      capturedSubmissionBody = body as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          success: true,
          code: 200,
          message: "ok"
        })
      });
      return;
    }

    if (url.startsWith("https://mock.local/")) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildMockReserveHtml()
      });
      return;
    }

    await route.continue();
  });

  const logger = await createLogger("smoke-test");
  const service = new BadmintonSiteService(page, config, logger);

  await service.ensureReservationPageReady();
  await page.evaluate(async () => {
    window.localStorage.setItem("token", "seed-token");
    window.localStorage.setItem("sysNo", "sys-001");
    window.localStorage.setItem("appNo", "app-001");
    await fetch("https://mock.local/site/api/reserve/addMultiReserve", {
      method: "POST",
      headers: {
        token: "seed-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        reserveDate: "2026-03-20",
        startTime: "08:00",
        endTime: "09:00",
        roomId: "seed-room",
        sysNo: "sys-001",
        appNo: "app-001"
      })
    });
  });

  const result = await service.attemptReservationWithContext(config.targets[0]!, {
    roomId: "room-19",
    timeId: "slot-1900"
  });

  expect(result.success).toBeTruthy();
  expect(result.reason).toBe("submitted_via_api");
  expect(capturedSubmissionBody).toMatchObject({
    reserveDate: targetDate,
    startTime: "19:00",
    endTime: "20:00",
    roomId: "room-19",
    sysNo: "sys-001",
    appNo: "app-001"
  });
  await expect(page.getByText("待支付")).toBeHidden();
});

function buildMockReserveHtml(): string {
  return `
  <!DOCTYPE html>
  <html lang="zh-CN">
    <head>
      <meta charset="UTF-8" />
    </head>
    <body>
      <div id="app">
        <div class="notice">
          <div>场景须知</div>
          <button id="scene-confirm">确定</button>
        </div>
        <div class="dates">
          <div class="date-item">${targetDate.slice(5).replace("-", ".")}</div>
        </div>
        <div class="slots">
          <div class="sites-item">
            <div class="time slot-btn">19:00-20:00</div>
          </div>
        </div>
        <button id="cart">购物车</button>
        <button id="reserve" style="display:none;">预约</button>
        <div id="dialog" style="display:none;">
          <div>预约须知</div>
          <button id="dialog-confirm">确认</button>
        </div>
        <div id="payment" style="display:none;">
          <span>待支付</span>
          <button>立即支付</button>
        </div>
      </div>
      <script>
        window.localStorage.setItem("token", "seed-token");
        window.localStorage.setItem("sysNo", "sys-001");
        window.localStorage.setItem("appNo", "app-001");
        document.getElementById("scene-confirm").addEventListener("click", () => {
          document.querySelector(".notice").style.display = "none";
        });
        document.querySelector(".slot-btn").addEventListener("click", () => {
          document.getElementById("reserve").style.display = "block";
        });
        document.getElementById("reserve").addEventListener("click", () => {
          document.getElementById("dialog").style.display = "block";
        });
        document.getElementById("dialog-confirm").addEventListener("click", () => {
          document.getElementById("dialog").style.display = "none";
          document.getElementById("payment").style.display = "block";
        });
      </script>
    </body>
  </html>
  `;
}

function getTomorrowDateText(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
