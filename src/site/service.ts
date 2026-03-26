import type { Locator, Page } from "playwright";

import type { AppConfig, ReservationTarget } from "../config.js";
import type { Logger } from "../logger.js";
import { ApiTracker, type DirectReserveResult } from "./api-tracker.js";
import { normalizeWhitespace, sleep, toDateTextCandidates, toTimeRangeCandidates } from "../utils.js";

export interface BookingAttemptResult {
  success: boolean;
  reason: string;
  detail?: string;
}

interface ReserveSubmissionResult {
  observed: boolean;
  ok: boolean;
  status?: number;
  payload?: unknown;
  message?: string;
}

type DateSelectionStatus = "selected" | "active" | "disabled" | "not_found";
interface SlotCandidate {
  locator: Locator;
  description: {
    text: string;
    className: string;
    siteText: string;
  };
  preferenceIndex: number;
}

export interface TargetProbeResult {
  available: boolean;
  reason: string;
  dateStatus?: DateSelectionStatus;
  matchedSlot?: Record<string, unknown>;
}

export interface BatchTargetProbeResult {
  target: ReservationTarget;
  result: TargetProbeResult;
}

export class BadmintonSiteService {
  readonly apiTracker: ApiTracker;
  private reservationContextPrimed = false;
  private readonly dateSelectionNoticeCache = new Map<string, { status: DateSelectionStatus; at: number }>();

  constructor(
    private readonly page: Page,
    private readonly config: AppConfig,
    private readonly logger: Logger
  ) {
    this.apiTracker = new ApiTracker(page, logger);
    this.apiTracker.attach();
  }

  async openBase(): Promise<void> {
    await this.page.goto(this.config.baseUrl, {
      waitUntil: "domcontentloaded"
    });
  }

  async ensureManualLoginFlowStarted(): Promise<void> {
    await this.openBase();
    await this.maybeClickByText(["校内用户", "校内"]);
    await this.maybeClickByText(["统一身份认证登录", "登录"]);
  }

  async ensureReservationPageReady(): Promise<void> {
    if (await this.isReservationSurfaceVisible()) {
      await this.acceptSceneNoticeIfPresent();
      await this.page.waitForLoadState("networkidle").catch(() => undefined);
      await this.apiTracker.discoverContextFromPage();
      this.reservationContextPrimed = true;
      return;
    }

    const navigatedViaHome = await this.navigateToReservationViaVenuePath();
    if (!navigatedViaHome) {
      await this.page.goto(this.config.reserveUrl, {
        waitUntil: "domcontentloaded"
      });
    }

    await this.acceptSceneNoticeIfPresent();
    await this.page.waitForLoadState("networkidle").catch(() => undefined);
    await this.apiTracker.discoverContextFromPage();
    this.reservationContextPrimed = await this.isReservationSurfaceVisible();
    await this.logReservationContext("Reservation context primed");
  }

  async waitForManualLoginCompletion(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isLikelyLoggedOut()) {
        await sleep(1_500);
        continue;
      }

      try {
        await this.ensureReservationPageReady();
        if (await this.isReservationSurfaceVisible()) {
          return true;
        }
      } catch {
        // Retry until timeout.
      }

      await sleep(1_500);
    }

    return false;
  }

  async isLikelyLoggedOut(): Promise<boolean> {
    const url = this.page.url();
    if (url.includes("cas/login")) {
      return true;
    }

    return this.page
      .getByText(/统一身份认证登录|登录 - 智慧狮山|校内用户/)
      .first()
      .isVisible()
      .catch(() => false);
  }

  async isReservationSurfaceVisible(): Promise<boolean> {
    if (this.isReservationUrl(this.page.url())) {
      const reservePageChecks = [
        this.page.locator(".date-item").first().isVisible().catch(() => false),
        this.page.locator(".sites-item").first().isVisible().catch(() => false),
        this.page.getByText(/购物车/).first().isVisible().catch(() => false),
        this.page.getByText(/^预约$/).first().isVisible().catch(() => false)
      ];
      const results = await Promise.all(reservePageChecks);
      if (results.some(Boolean)) {
        return true;
      }
    }

    const checks = [
      this.page.locator(".date-item").first().isVisible().catch(() => false),
      this.page.locator(".sites-item").first().isVisible().catch(() => false),
      this.page.getByText(/购物车/).first().isVisible().catch(() => false),
      this.page.getByText(/^预约$/).first().isVisible().catch(() => false)
    ];
    const results = await Promise.all(checks);
    return results.some(Boolean);
  }

  async selectTarget(target: ReservationTarget): Promise<DateSelectionStatus> {
    await this.ensureReservationPageReady();
    return this.selectDate(target.date);
  }

  async waitForApiWarmup(): Promise<void> {
    await sleep(1_000);
    await this.apiTracker.discoverContextFromPage();
  }

  async probeTarget(target: ReservationTarget): Promise<TargetProbeResult> {
    const dateStatus = await this.selectTarget(target);
    if (dateStatus === "disabled" || dateStatus === "not_found") {
      return {
        available: false,
        reason: `date_${dateStatus}`,
        dateStatus
      };
    }

    const apiResult = await this.apiTracker.probeAvailability(target);
    if (apiResult.available) {
      return {
        available: true,
        reason: apiResult.reason,
        dateStatus,
        matchedSlot: apiResult.matchedSlot
      };
    }

    const domAvailable = await this.hasVisibleTargetSlot(target);
    return {
      available: domAvailable,
      reason: domAvailable ? "visible_in_dom" : apiResult.reason,
      dateStatus
    };
  }

  async probeTargetsBatch(targets: ReservationTarget[]): Promise<BatchTargetProbeResult[]> {
    if (targets.length === 0) {
      return [];
    }

    const dateStatus = await this.selectDate(targets[0]!.date);
    if (dateStatus === "disabled" || dateStatus === "not_found") {
      return targets.map((target) => ({
        target,
        result: {
          available: false,
          reason: `date_${dateStatus}`,
          dateStatus
        }
      }));
    }

    const batchSnapshot = await this.page.evaluate(
      new Function(`
        const normalize = (value) => (value ?? "").replace(/\\s+/g, " ").trim();
        const rows = [...document.querySelectorAll(".sites-item")].map((row) => {
          const rowText = normalize(row.innerText ?? row.textContent ?? "");
          const match = rowText.match(/(?:羽毛球|乒乓球|网球|场地)\\s*0?(\\d{1,2})/);
          const courtNumber = match ? Number(match[1]) : null;
          const slots = [...row.querySelectorAll(".time")].map((slot) => ({
            text: normalize(slot.innerText ?? slot.textContent ?? ""),
            className: slot.getAttribute("class") ?? ""
          }));
          return { courtNumber, slots };
        });
        return rows;
      `) as () => Array<{
        courtNumber: number | null;
        slots: Array<{ text: string; className: string }>;
      }>
    );

    return targets.map((target) => {
      const courtNumber = extractCourtNumber(target.courtPreferences[0] ?? "");
      const timeCandidates = new Set(toTimeRangeCandidates(target.startTime, target.endTime));
      const row = batchSnapshot.find((entry) => entry.courtNumber === courtNumber);
      const matchedSlot = row?.slots.find((slot) => timeCandidates.has(slot.text));
      const disabled = matchedSlot
        ? /(disabled|forbid|full|closed)/i.test(matchedSlot.className) ||
          /(已约满|不可约|不可选)/.test(matchedSlot.text)
        : false;

      return {
        target,
        result: {
          available: Boolean(matchedSlot) && !disabled,
          reason: matchedSlot ? (disabled ? "visible_but_disabled" : "visible_in_dom") : "api_checked_no_match",
          dateStatus
        }
      };
    });
  }

  async attemptReservation(target: ReservationTarget): Promise<BookingAttemptResult> {
    return this.attemptReservationWithContext(target);
  }

  async attemptReservationWithContext(
    target: ReservationTarget,
    matchedSlot?: Record<string, unknown>
  ): Promise<BookingAttemptResult> {
    const dateStatus = await this.selectTarget(target);
    if (dateStatus === "disabled" || dateStatus === "not_found") {
      return {
        success: false,
        reason: `date_${dateStatus}`
      };
    }

    const directSubmission = await this.tryDirectReservation(target, matchedSlot);
    if (directSubmission.observed) {
      if (!directSubmission.ok) {
        await this.logger.warn("Reservation API rejected direct submission", {
          status: directSubmission.status,
          message: directSubmission.message,
          payload: directSubmission.payload
        });
        return {
          success: false,
          reason: isRecoverableConflictMessage(directSubmission.message)
            ? "booking_conflict"
            : "reserve_api_rejected",
          detail: directSubmission.message
        };
      }

      const reachedPayment = await this.waitForPaymentSurface(5_000);
      return {
        success: true,
        reason: reachedPayment ? "reached_payment_surface" : "submitted_via_api",
        detail: directSubmission.message
      };
    }

    const selected = await this.clickTargetSlot(target);
    if (!selected) {
      return {
        success: false,
        reason: "target_slot_not_clickable"
      };
    }

    const reserveReady = await this.waitForReserveActionReady(5_000);
    if (!reserveReady) {
      await this.logger.warn("Reserve action did not become ready after selecting slot", {
        target
      });
      return {
        success: false,
        reason: "reserve_action_not_ready"
      };
    }

    await this.openCartIfPresent();
    const reserveSubmissionPromise = this.waitForReserveSubmission(15_000);
    const clickedReserve = await this.clickPrimaryReserveButton();
    if (!clickedReserve) {
      return {
        success: false,
        reason: "reserve_button_not_found"
      };
    }

    await this.acceptReservationNoticeIfPresent();
    const reserveSubmission = await reserveSubmissionPromise;
    if (reserveSubmission.observed && !reserveSubmission.ok) {
      await this.logger.warn("Reservation API rejected submission", {
        status: reserveSubmission.status,
        message: reserveSubmission.message,
        payload: reserveSubmission.payload
      });
      return {
        success: false,
        reason: isRecoverableConflictMessage(reserveSubmission.message)
          ? "booking_conflict"
          : "reserve_api_rejected",
        detail: reserveSubmission.message
      };
    }

    if (reserveSubmission.observed && reserveSubmission.ok) {
      await this.logger.info("Reservation API accepted submission", {
        status: reserveSubmission.status,
        message: reserveSubmission.message,
        payload: reserveSubmission.payload
      });
    }

    const reachedPayment = await this.resolvePaymentHandoff(20_000);
    if (reserveSubmission.observed && reserveSubmission.ok && !reachedPayment) {
      await this.logger.warn("Reservation submission succeeded but payment surface was not detected", {
        target,
        status: reserveSubmission.status,
        message: reserveSubmission.message
      });
      return {
        success: true,
        reason: "submitted_order_created",
        detail: reserveSubmission.message
      };
    }

    return {
      success: reachedPayment,
      reason: reachedPayment
        ? "reached_payment_surface"
        : reserveSubmission.observed
          ? "payment_surface_timeout"
          : "reserve_submission_not_observed"
    };
  }

  async bringToFront(): Promise<void> {
    await this.page.bringToFront().catch(() => undefined);
  }

  async refreshReservationSurfaceForWatch(): Promise<boolean> {
    const refreshed = await this.refreshReservationSurface();
    if (refreshed) {
      await this.logReservationContext("Reservation context refreshed for watch polling");
    }
    return refreshed;
  }

  getReservationContextSummary(): ReturnType<ApiTracker["getReservationContext"]> {
    return this.apiTracker.getReservationContext();
  }

  private async acceptSceneNoticeIfPresent(): Promise<void> {
    await this.maybeClickByText(["确定", "我知道了"], {
      beforeClick: async () => {
        const noticeVisible = await this.page
          .getByText(/场景须知|须知/)
          .first()
          .isVisible()
          .catch(() => false);
        return noticeVisible;
      }
    });
  }

  private async tryDirectReservation(
    target: ReservationTarget,
    matchedSlot?: Record<string, unknown>
  ): Promise<DirectReserveResult> {
    const result = await this.apiTracker.submitReservation(target, matchedSlot);
    if (result.observed) {
      await this.logger.info("Attempted direct reservation submission", {
        target,
        reason: result.reason,
        status: result.status,
        message: result.message
      });
    }
    return result;
  }

  private async acceptReservationNoticeIfPresent(): Promise<void> {
    const deadline = Date.now() + 5_000;
    const clickedSignatures = new Set<string>();
    while (Date.now() < deadline) {
      const noticeVisible = await this.hasVisibleReservationDialog();
      const visiblePrimaryButtons = this.page.locator(
        ".el-dialog__wrapper .el-button--primary, .el-message-box__wrapper .el-button--primary"
      );
      const primaryCount = await visiblePrimaryButtons.count().catch(() => 0);
      for (let index = 0; index < primaryCount; index += 1) {
        const button = visiblePrimaryButtons.nth(index);
        if (!(await button.isVisible().catch(() => false))) {
          continue;
        }

        const text = normalizeWhitespace((await button.textContent().catch(() => "")) ?? "");
        const dialogClass = await button
          .evaluate((element) => element.closest(".el-dialog__wrapper, .el-message-box__wrapper")?.className ?? "")
          .catch(() => "");
        const signature = `${dialogClass}|${text}`;
        if (clickedSignatures.has(signature)) {
          continue;
        }

        clickedSignatures.add(signature);
        await button.click({ force: true }).catch(() => undefined);
        await this.logger.info("Reservation dialog confirmed via visible primary button", {
          text,
          dialogClass,
          noticeVisible
        });
        await sleep(700);
        continue;
      }

      const candidates = ["确认", "确定", "我知道了", "提交", "提交预约"];
      for (const text of candidates) {
        const buttons = this.page.getByRole("button", { name: new RegExp(`^${text}$`) });
        const count = await buttons.count().catch(() => 0);
        for (let index = count - 1; index >= 0; index -= 1) {
          const button = buttons.nth(index);
          if (!(await button.isVisible().catch(() => false))) {
            continue;
          }

          const dialogClass = await button
            .evaluate((element) => element.closest(".el-dialog__wrapper, .el-message-box__wrapper")?.className ?? "")
            .catch(() => "");
          const signature = `${dialogClass}|${text}`;
          if (clickedSignatures.has(signature)) {
            continue;
          }

          clickedSignatures.add(signature);
          await button.click({ force: true }).catch(() => undefined);
          await this.logger.info("Reservation notice confirmed", {
            text,
            noticeVisible,
            index,
            dialogClass
          });
          await sleep(700);
          continue;
        }
      }

      if (!noticeVisible) {
        await sleep(250);
        continue;
      }

      await sleep(250);
    }

    const noticeVisible = await this.hasVisibleReservationDialog();

    if (noticeVisible) {
      await this.logger.warn("Reservation notice was visible but no confirm button was matched");
    } else {
      await this.logger.info("No reservation notice detected after clicking reserve");
    }
  }

  private async waitForPaymentSurface(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const url = this.page.url();
      if (/(pay|payment|orderDetail|orderManagement|payManagement|paymentManagement)/i.test(url)) {
        return true;
      }

      const primarySignals = await Promise.all([
        this.page.getByText(/^待支付$/).first().isVisible().catch(() => false),
        this.page.getByText(/^订单编号/).first().isVisible().catch(() => false),
        this.page.getByText(/^取消支付$/).first().isVisible().catch(() => false),
        this.page.getByRole("button", { name: /^立即支付$/ }).first().isVisible().catch(() => false),
        this.page.getByRole("button", { name: /^去支付$/ }).first().isVisible().catch(() => false)
      ]);
      if (primarySignals.some(Boolean)) {
        return true;
      }

      const orderListSignals = await Promise.all([
        this.page.getByText(/^普通订单$/).first().isVisible().catch(() => false),
        this.page.getByText(/^欠费订单$/).first().isVisible().catch(() => false),
        this.page.getByText(/^在线支付$/).first().isVisible().catch(() => false),
        this.page.getByText(/^详情$/).first().isVisible().catch(() => false)
      ]);
      if (orderListSignals[0] && (orderListSignals[2] || orderListSignals[3])) {
        return true;
      }
      if (orderListSignals[1] && orderListSignals[3]) {
        return true;
      }

      await sleep(500);
    }

    return false;
  }

  private async resolvePaymentHandoff(timeoutMs: number): Promise<boolean> {
    if (await this.waitForPaymentSurface(Math.min(timeoutMs, 8_000))) {
      return true;
    }

    const clicked = await this.tryAdvanceToPaymentSurface();
    if (clicked && (await this.waitForPaymentSurface(Math.max(timeoutMs - 8_000, 5_000)))) {
      return true;
    }

    const routed = await this.tryGotoPaymentRouteCandidates();
    if (routed && (await this.waitForPaymentSurface(6_000))) {
      return true;
    }

    return this.waitForPaymentSurface(2_000);
  }

  private async clickPrimaryReserveButton(): Promise<boolean> {
    const reserveButton = this.page.locator(".btn:visible").filter({ hasText: /^预约$/ }).first();
    if (
      (await reserveButton.isVisible().catch(() => false)) &&
      !(await this.isDisabledActionButton(reserveButton))
    ) {
      await reserveButton.click();
      await this.logger.info("Clicked reserve action button", {
        selector: ".btn",
        text: "预约"
      });
      await sleep(300);
      return true;
    }

    const texts = ["预约", "提交预约", "确认预约"];
    for (const text of texts) {
      const button = this.page.getByRole("button", { name: new RegExp(text) }).first();
      if (
        (await button.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(button))
      ) {
        await button.click();
        await this.logger.info("Clicked reserve button", { text });
        await sleep(300);
        return true;
      }
    }

    for (const text of texts) {
      const button = this.page.getByText(new RegExp(text)).first();
      if (
        (await button.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(button))
      ) {
        await button.click();
        await this.logger.info("Clicked reserve text node", { text });
        await sleep(300);
        return true;
      }
    }

    return false;
  }

  private async tryAdvanceToPaymentSurface(): Promise<boolean> {
    const texts = ["立即支付", "去支付", "在线支付", "详情", "订单管理", "支付管理", "普通订单", "欠费订单"];
    for (const text of texts) {
      const roleButton = this.page.getByRole("button", { name: new RegExp(`^${text}$`) }).first();
      if (
        (await roleButton.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(roleButton))
      ) {
        await roleButton.click().catch(() => undefined);
        await this.logger.info("Clicked post-submit action button", { text });
        await sleep(600);
        return true;
      }

      const rawText = this.page.getByText(new RegExp(`^${text}$`)).first();
      if (
        (await rawText.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(rawText))
      ) {
        await rawText.click().catch(() => undefined);
        await this.logger.info("Clicked post-submit text node", { text });
        await sleep(600);
        return true;
      }
    }

    return false;
  }

  private async tryGotoPaymentRouteCandidates(): Promise<boolean> {
    const candidates = [
      "#/orderManagement",
      "#/payManagement",
      "#/paymentManagement",
      "#/orderList",
      "#/myOrder"
    ];
    const currentUrl = this.page.url();
    const current = new URL(currentUrl);
    const originPath = `${current.origin}${current.pathname}`;

    for (const hash of candidates) {
      const nextUrl = `${originPath}${hash}`;
      if (currentUrl === nextUrl) {
        continue;
      }

      try {
        await this.page.goto(nextUrl, {
          waitUntil: "domcontentloaded",
          timeout: 10_000
        });
        await this.page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
        await this.logger.info("Navigated to payment route candidate", { url: nextUrl });
        return true;
      } catch (error) {
        await this.logger.warn("Failed to navigate to payment route candidate", {
          url: nextUrl,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return false;
  }

  private async openCartIfPresent(): Promise<void> {
    const cart = this.page.getByText(/购物车/).first();
    if (
      (await cart.isVisible().catch(() => false)) &&
      !(await this.isDisabledActionButton(cart))
    ) {
      await cart.click().catch(() => undefined);
      await this.logger.info("Cart opened");
    }
  }

  private async waitForReserveSubmission(timeoutMs: number): Promise<ReserveSubmissionResult> {
    try {
      const response = await this.page.waitForResponse(
        (candidate) => candidate.url().includes("/site/api/reserve/addMultiReserve"),
        {
          timeout: timeoutMs
        }
      );
      const payload = await response.json().catch(async () => {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          message: normalizeWhitespace(text)
        };
      });
      const message = getReserveResponseMessage(payload);
      return {
        observed: true,
        ok: isSuccessfulReserveResponse(payload),
        status: response.status(),
        payload,
        message
      };
    } catch {
      return {
        observed: false,
        ok: false
      };
    }
  }

  private async hasVisibleTargetSlot(target: ReservationTarget): Promise<boolean> {
    const dateStatus = await this.selectDate(target.date);
    if (dateStatus === "disabled" || dateStatus === "not_found") {
      return false;
    }

    const candidates = await this.findSlotCandidates(target);
    for (const candidate of candidates) {
      if (
        !(await this.isDisabledSlot(
          candidate.locator,
          candidate.description.text,
          candidate.description.className
        ))
      ) {
        return true;
      }
    }

    return false;
  }

  private async clickTargetSlot(target: ReservationTarget): Promise<boolean> {
    const candidates = await this.findSlotCandidates(target);
    for (const candidate of candidates) {
      if (
        await this.isDisabledSlot(
          candidate.locator,
          candidate.description.text,
          candidate.description.className
        )
      ) {
        await this.logger.info("Skipping disabled slot candidate", {
          target,
          candidate: candidate.description
        });
        continue;
      }

      await candidate.locator.scrollIntoViewIfNeeded().catch(() => undefined);
      try {
        await candidate.locator.click({
          timeout: 2_000
        });
        await sleep(500);
        await this.logger.info("Clicked target slot candidate", {
          target,
          candidate: candidate.description,
          preferenceIndex: candidate.preferenceIndex
        });
        return true;
      } catch (error) {
        await this.logger.warn("Failed to click slot candidate", {
          target,
          candidate: candidate.description,
          preferenceIndex: candidate.preferenceIndex,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return false;
  }

  private async waitForReserveActionReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const reserveButton = this.page.locator(".btn:visible").filter({ hasText: /^预约$/ }).first();
      if (
        (await reserveButton.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(reserveButton))
      ) {
        return true;
      }

      const cart = this.page.getByText(/购物车/).first();
      if (
        (await cart.isVisible().catch(() => false)) &&
        !(await this.isDisabledActionButton(cart))
      ) {
        return true;
      }

      await sleep(250);
    }

    return false;
  }

  private async findSlotCandidates(target: ReservationTarget): Promise<SlotCandidate[]> {
    const candidates: SlotCandidate[] = [];
    const timeCandidates = toTimeRangeCandidates(target.startTime, target.endTime);
    const courtPreferences = target.courtPreferences.filter((item) => item !== "ANY");

    for (const timeText of timeCandidates) {
      const textLocator = this.page.getByText(timeText, { exact: false });
      const count = await textLocator.count();
      for (let index = 0; index < count; index += 1) {
        const locator = textLocator.nth(index);
        const visible = await locator.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }

        const className = (await locator.getAttribute("class").catch(() => "")) ?? "";
        if (!/(^|\s)time(\s|$)/.test(className)) {
          continue;
        }

        const description = await this.describeSlotCandidate(locator);
        const preferenceIndex = getCourtPreferenceIndex(courtPreferences, description.siteText);
        if (courtPreferences.length > 0 && preferenceIndex === Number.POSITIVE_INFINITY) {
          continue;
        }

        candidates.push({
          locator,
          description,
          preferenceIndex
        });
      }
    }

    return candidates.sort((left, right) => left.preferenceIndex - right.preferenceIndex);
  }

  private async isDisabledSlot(locator: Locator, text: string, className?: string): Promise<boolean> {
    if (/(已约满|不可约|不可选|disabled|full)/i.test(text)) {
      return true;
    }

    const effectiveClass =
      className ?? ((await locator.getAttribute("class").catch(() => "")) ?? "");
    return /(disabled|forbid|full|closed)/i.test(effectiveClass);
  }

  private async isDisabledActionButton(locator: Locator): Promise<boolean> {
    const [className, disabledAttr, ariaDisabled] = await Promise.all([
      locator.getAttribute("class").catch(() => ""),
      locator.getAttribute("disabled").catch(() => ""),
      locator.getAttribute("aria-disabled").catch(() => "")
    ]);

    return (
      /(disabled|forbid|closed)/i.test(className ?? "") ||
      disabledAttr !== null ||
      ariaDisabled === "true"
    );
  }

  private async selectDate(date: string): Promise<DateSelectionStatus> {
    const candidates = toDateTextCandidates(date);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const candidate of candidates) {
        const locator = this.page.locator(".date-item", { hasText: candidate }).first();
        if (await locator.isVisible().catch(() => false)) {
          const className = (await locator.getAttribute("class").catch(() => "")) ?? "";
          if (/disabled/.test(className)) {
            this.dateSelectionNoticeCache.set(date, {
              status: "disabled",
              at: Date.now()
            });
            return "disabled";
          }
          if (/active/.test(className)) {
            this.dateSelectionNoticeCache.set(date, {
              status: "active",
              at: Date.now()
            });
            return "active";
          }

          await locator.click();
          this.dateSelectionNoticeCache.set(date, {
            status: "selected",
            at: Date.now()
          });
          await this.logger.info("Date selected", { date, candidate });
          await sleep(500);
          return "selected";
        }
      }

      if (attempt === 0) {
        await this.logger.warn("Target date not visible, refreshing reservation surface before retry", {
          date,
          url: this.page.url()
        });
        const refreshed = await this.refreshReservationSurface();
        if (!refreshed) {
          break;
        }
      }
    }

    const previousNotice = this.dateSelectionNoticeCache.get(date);
    const now = Date.now();
    if (
      !previousNotice ||
      previousNotice.status !== "not_found" ||
      now - previousNotice.at >= 5 * 60 * 1_000
    ) {
      this.dateSelectionNoticeCache.set(date, {
        status: "not_found",
        at: now
      });
      await this.logger.warn("Target date not explicitly found on page, staying on current visible date", {
        date
      });
    }
    return "not_found";
  }

  private async refreshReservationSurface(): Promise<boolean> {
    try {
      await this.page.goto(this.config.reserveUrl, {
        waitUntil: "domcontentloaded"
      });
      await this.acceptSceneNoticeIfPresent();
      await this.page.waitForLoadState("networkidle").catch(() => undefined);
      await this.apiTracker.discoverContextFromPage();
      return true;
    } catch {
      try {
        const navigated = await this.navigateToReservationViaVenuePath();
        if (!navigated) {
          return false;
        }
        await this.acceptSceneNoticeIfPresent();
        await this.page.waitForLoadState("networkidle").catch(() => undefined);
        await this.apiTracker.discoverContextFromPage();
        return true;
      } catch {
        return false;
      }
    }
  }

  private async navigateToReservationViaVenuePath(): Promise<boolean> {
    if (this.isReservationUrl(this.page.url())) {
      return false;
    }

    await this.page.goto(this.config.baseUrl, {
      waitUntil: "domcontentloaded"
    });
    await this.page.waitForLoadState("networkidle").catch(() => undefined);

    for (const venueName of this.config.venuePath) {
      const clicked = await this.maybeClickByText([venueName]);
      if (!clicked) {
        return false;
      }
      await sleep(700);
    }

    await this.acceptSceneNoticeIfPresent();
    await this.page.waitForLoadState("networkidle").catch(() => undefined);
    return true;
  }

  private isReservationUrl(url: string): boolean {
    return /#\/reserveList(?:\?|$)/.test(url) || url.includes("/reserveList?");
  }

  private async logReservationContext(message: string): Promise<void> {
    const context = this.apiTracker.getReservationContext();
    await this.logger.info(message, {
      tokenPresent: Boolean(context.token),
      reserveTemplateCaptured: context.reserveTemplateCaptured,
      availabilityProbeReady: context.availabilityProbeReady,
      contextKeys: Object.keys(context.fields).sort()
    });
  }

  private async hasVisibleReservationDialog(): Promise<boolean> {
    const candidates = [
      /预约须知|确认预约|预约确认|确认信息/,
      /选择成员|预约成员|成员/
    ];

    for (const pattern of candidates) {
      if (
        await this.page
          .getByText(pattern)
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        return true;
      }
    }

    return false;
  }

  private async describeSlotCandidate(locator: Locator): Promise<{
    text: string;
    className: string;
    siteText: string;
  }> {
    const [text, className, siteText] = await Promise.all([
      locator.textContent().catch(() => ""),
      locator.getAttribute("class").catch(() => ""),
      locator
        .evaluate((element) => {
          const parent = element.closest(".sites-item");
          return parent?.textContent ?? "";
        })
        .catch(() => "")
    ]);

    return {
      text: normalizeWhitespace(text ?? ""),
      className: className ?? "",
      siteText: normalizeWhitespace(siteText).slice(0, 200)
    };
  }

  private async maybeClickByText(
    texts: string[],
    options?: { beforeClick?: () => Promise<boolean> }
  ): Promise<boolean> {
    if (options?.beforeClick) {
      const shouldContinue = await options.beforeClick();
      if (!shouldContinue) {
        return false;
      }
    }

    for (const text of texts) {
      const roleButton = this.page.getByRole("button", { name: new RegExp(text) }).first();
      if (await roleButton.isVisible().catch(() => false)) {
        await roleButton.click().catch(() => undefined);
        await this.logger.info("Clicked button by text", { text });
        return true;
      }

      const rawText = this.page.getByText(new RegExp(text)).first();
      if (await rawText.isVisible().catch(() => false)) {
        await rawText.click().catch(() => undefined);
        await this.logger.info("Clicked text node", { text });
        return true;
      }
    }

    return false;
  }
}

function getCourtPreferenceIndex(preferences: string[], siteText: string): number {
  if (preferences.length === 0) {
    return 0;
  }

  const normalizedSiteText = normalizeWhitespace(siteText);
  const siteCourtNumber = extractCourtNumber(normalizedSiteText);

  for (let index = 0; index < preferences.length; index += 1) {
    const preference = preferences[index]!;
    const preferenceNumber = extractCourtNumber(preference);
    if (preferenceNumber !== undefined && siteCourtNumber === preferenceNumber) {
      return index;
    }

    if (normalizedSiteText.includes(normalizeWhitespace(preference))) {
      return index;
    }
  }

  return Number.POSITIVE_INFINITY;
}

function extractCourtNumber(value: string): number | undefined {
  const compactValue = normalizeWhitespace(value);
  const courtPrefixMatch = compactValue.match(
    /(?:羽毛球|乒乓球|网球|场地)\s*(\d{2})(?=\d{2}:\d{2})/
  );
  if (courtPrefixMatch) {
    return Number(courtPrefixMatch[1]);
  }

  const patterns = [/(?:^|\s)0?(\d{1,2})号/, /(?:^|\s)0?(\d{1,2})(?:\s|$)/];

  for (const pattern of patterns) {
    const match = compactValue.match(pattern);
    if (match) {
      return Number(match[1]);
    }
  }

  return undefined;
}

function isSuccessfulReserveResponse(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const record = payload as Record<string, unknown>;
  if (record.success === true) {
    return true;
  }

  return record.code === 200 || record.code === 0;
}

function getReserveResponseMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  const message = record.message ?? record.msg ?? record.errorMessage;
  return typeof message === "string" ? normalizeWhitespace(message) : undefined;
}

function isRecoverableConflictMessage(message?: string): boolean {
  if (!message) {
    return false;
  }

  return /部分用户预约冲突|部分设备预约冲突|预约冲突|冲突|当前预约人数过多|请重试/i.test(
    message
  );
}
