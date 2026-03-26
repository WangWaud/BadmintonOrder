import type { Page, Request, Response } from "playwright";

import type { Logger } from "../logger.js";
import type { ReservationTarget } from "../config.js";
import { normalizeWhitespace, toTimeRangeCandidates } from "../utils.js";

interface ApiSample {
  key: string;
  url: string;
  path: string;
  method: string;
  params: Record<string, string>;
  headers: Record<string, string>;
  bodyType: "json" | "form" | "text" | "none";
  body?: Record<string, unknown> | string;
}

export interface ReservationContext {
  token?: string;
  fields: Record<string, string>;
  reserveTemplateCaptured: boolean;
  availabilityProbeReady: boolean;
}

export interface AvailabilityProbeResult {
  available: boolean;
  endpoint?: string;
  reason: string;
  matchedSlot?: Record<string, unknown>;
}

export interface DirectReserveResult {
  observed: boolean;
  ok: boolean;
  reason: string;
  status?: number;
  payload?: unknown;
  message?: string;
}

const CONTEXT_KEY_PATTERN =
  /(sysNo|appNo|uuid|venue|room|site|area|resource|stock|timeId|userId|memberId|scene|project|service)/i;

export class ApiTracker {
  private readonly samples = new Map<string, ApiSample>();
  private readonly contextFields = new Map<string, string>();
  private token: string | undefined;
  private reserveSubmissionTemplate: ApiSample | undefined;

  constructor(
    private readonly page: Page,
    private readonly logger: Logger
  ) {}

  attach(): void {
    this.page.on("request", (request) => {
      this.captureRequest(request);
    });
    this.page.on("response", (response) => {
      void this.captureResponse(response);
    });
  }

  getToken(): string | undefined {
    return this.token;
  }

  getReservationContext(): ReservationContext {
    return {
      token: this.token,
      fields: Object.fromEntries(this.contextFields.entries()),
      reserveTemplateCaptured: Boolean(this.reserveSubmissionTemplate),
      availabilityProbeReady: this.hasKnownAvailabilityContext()
    };
  }

  async discoverContextFromPage(): Promise<ReservationContext> {
    const snapshot = await this.page.evaluate(() => {
      const collected = {} as Record<string, string>;
      const searchKeys = [
        "token",
        "accessToken",
        "refreshToken",
        "sysNo",
        "appNo",
        "uuid",
        "venueUuid",
        "roomId",
        "siteId",
        "memberId",
        "userId"
      ];

      for (const storage of [window.localStorage, window.sessionStorage]) {
        for (const key of searchKeys) {
          const value = storage.getItem(key);
          if (value) {
            collected[key] = value;
          }
        }
      }

      const locationParams = new URLSearchParams(window.location.search);
      for (const [key, value] of locationParams.entries()) {
        if (value) {
          collected[key] = value;
        }
      }

      const hashQuery = window.location.hash.split("?")[1];
      if (hashQuery) {
        const hashParams = new URLSearchParams(hashQuery);
        for (const [key, value] of hashParams.entries()) {
          if (value) {
            collected[key] = value;
          }
        }
      }

      return collected;
    });

    for (const [key, value] of Object.entries(snapshot)) {
      if (!value) {
        continue;
      }
      if (/(^|_)(token|accessToken|refreshToken)$/i.test(key)) {
        this.token = value;
      }
      if (CONTEXT_KEY_PATTERN.test(key)) {
        this.contextFields.set(key, value);
      }
    }

    return this.getReservationContext();
  }

  async discoverTokenFromPage(): Promise<string | undefined> {
    const context = await this.discoverContextFromPage();
    return context.token;
  }

  async probeAvailability(target: ReservationTarget): Promise<AvailabilityProbeResult> {
    const knownEndpointResult = await this.tryKnownAvailabilityEndpoint(target);
    if (knownEndpointResult) {
      return knownEndpointResult;
    }

    const candidates = [...this.samples.values()].filter((sample) => {
      if (sample.method !== "GET") {
        return false;
      }

      return (
        sample.path.includes("/timeRange/") ||
        sample.path.includes("/room/getAvailable") ||
        sample.path.includes("/room/getDynamicPage") ||
        sample.path.includes("/reserve/") ||
        sample.path.includes("/room/")
      );
    });

    if (candidates.length === 0) {
      return {
        available: false,
        reason: "no_api_template"
      };
    }

    for (const sample of candidates) {
      const result = await this.trySample(sample, target);
      if (result.available) {
        return result;
      }
    }

    return {
      available: false,
      reason: "api_checked_no_match"
    };
  }

  async submitReservation(
    target: ReservationTarget,
    matchedSlot?: Record<string, unknown>
  ): Promise<DirectReserveResult> {
    const template = this.reserveSubmissionTemplate;
    const token = this.token ?? (await this.discoverTokenFromPage());
    if (!template || !token) {
      return {
        observed: false,
        ok: false,
        reason: template ? "missing_token" : "missing_reserve_template"
      };
    }

    const body = buildDirectReserveBody(
      template.body,
      template.bodyType,
      target,
      matchedSlot,
      Object.fromEntries(this.contextFields.entries())
    );
    if (body === undefined) {
      return {
        observed: false,
        ok: false,
        reason: "missing_reserve_payload"
      };
    }

    const payload = await this.page.evaluate(
      ({ url, method, headers, token: headerToken, bodyType, body }) => {
        const requestHeaders: Record<string, string> = {
          token: headerToken,
          "x-api-version": "2.0.0",
          "Language-Set": "CN",
          ...headers
        };
        delete requestHeaders.host;
        delete requestHeaders.Host;
        delete requestHeaders["content-length"];

        let serializedBody: string | undefined;
        if (bodyType === "json") {
          requestHeaders["content-type"] = requestHeaders["content-type"] ?? "application/json";
          serializedBody = JSON.stringify(body);
        } else if (bodyType === "form") {
          requestHeaders["content-type"] =
            requestHeaders["content-type"] ?? "application/x-www-form-urlencoded";
          serializedBody = new URLSearchParams(body as Record<string, string>).toString();
        } else if (typeof body === "string") {
          serializedBody = body;
        }

        return fetch(url, {
          method,
          headers: requestHeaders,
          body: serializedBody
        }).then(async (response) => {
          const text = await response.text();
          try {
            return {
              status: response.status,
              payload: JSON.parse(text)
            };
          } catch {
            return {
              status: response.status,
              payload: {
                success: false,
                message: text
              }
            };
          }
        });
      },
      {
        url: template.url,
        method: template.method,
        headers: sanitizeForwardHeaders(template.headers),
        token,
        bodyType: template.bodyType,
        body
      }
    );

    const message = getMessageFromPayload(payload.payload);
    const ok = isSuccessfulPayload(payload.payload);
    return {
      observed: true,
      ok,
      status: payload.status,
      payload: payload.payload,
      message,
      reason: ok ? "submitted_via_api" : "reserve_api_rejected"
    };
  }

  private captureRequest(request: Request): void {
    const url = request.url();
    if (!url.includes("/site/")) {
      return;
    }

    const parsedUrl = new URL(url);
    const headers = request.headers();
    const token = headers.token ?? headers.Token;
    if (token) {
      this.token = normalizeToken(token);
    }

    const bodyTypeAndValue = parseRequestBody(request.postData() ?? undefined);
    const sample: ApiSample = {
      key: `${request.method()} ${parsedUrl.pathname}`,
      url,
      path: parsedUrl.pathname,
      method: request.method(),
      params: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers,
      bodyType: bodyTypeAndValue.type,
      body: bodyTypeAndValue.body
    };
    this.samples.set(sample.key, sample);
    this.captureContextFields(sample.params);
    if (sample.body && typeof sample.body !== "string") {
      this.captureContextFields(sample.body as Record<string, unknown>);
    }

    if (parsedUrl.pathname.includes("/site/api/reserve/addMultiReserve")) {
      this.reserveSubmissionTemplate = sample;
    }
  }

  private async captureResponse(response: Response): Promise<void> {
    const url = response.url();
    if (!url.includes("/site/")) {
      return;
    }

    if (!this.token) {
      this.token = normalizeToken(response.request().headers().token);
    }
  }

  private captureContextFields(record: Record<string, unknown>): void {
    for (const [key, rawValue] of Object.entries(record)) {
      if (!CONTEXT_KEY_PATTERN.test(key)) {
        continue;
      }
      const value = stringifyValue(rawValue);
      if (value) {
        this.contextFields.set(key, value);
      }
    }
  }

  private async trySample(
    sample: ApiSample,
    target: ReservationTarget
  ): Promise<AvailabilityProbeResult> {
    const token = this.token ?? (await this.discoverTokenFromPage());
    if (!token) {
      return {
        available: false,
        endpoint: sample.url,
        reason: "missing_token"
      };
    }

    const requestUrl = new URL(sample.url);
    const params = this.buildParams(sample.params, target);
    for (const [key, value] of Object.entries(params)) {
      requestUrl.searchParams.set(key, value);
    }

    const payload = await this.page.evaluate(
      ({ url, token: headerToken }) =>
        fetch(url, {
          method: "GET",
          headers: {
            token: headerToken,
            "x-api-version": "2.0.0",
            "Language-Set": "CN"
          }
        }).then((response) => response.json()),
      { url: requestUrl.toString(), token }
    );

    const matchedSlot = findMatchingAvailabilityRecord(payload, target);
    return {
      available: Boolean(matchedSlot),
      endpoint: requestUrl.toString(),
      matchedSlot: matchedSlot ?? undefined,
      reason: matchedSlot ? "matched_in_api_payload" : "no_slot_match"
    };
  }

  private buildParams(
    originalParams: Record<string, string>,
    target: ReservationTarget
  ): Record<string, string> {
    const nextParams = { ...originalParams };

    for (const key of Object.keys(nextParams)) {
      const lower = key.toLowerCase();
      if (lower.includes("date")) {
        nextParams[key] = target.date;
      } else if (lower.includes("start")) {
        nextParams[key] = target.startTime;
      } else if (lower.includes("end")) {
        nextParams[key] = target.endTime;
      } else if (lower.includes("timerange") || lower.includes("time")) {
        nextParams[key] = `${target.startTime}-${target.endTime}`;
      }
    }

    if (!Object.keys(nextParams).some((key) => key.toLowerCase().includes("date"))) {
      nextParams.date = target.date;
    }
    if (!Object.keys(nextParams).some((key) => key.toLowerCase().includes("start"))) {
      nextParams.startTime = target.startTime;
    }
    if (!Object.keys(nextParams).some((key) => key.toLowerCase().includes("end"))) {
      nextParams.endTime = target.endTime;
    }

    return nextParams;
  }

  private async tryKnownAvailabilityEndpoint(
    target: ReservationTarget
  ): Promise<AvailabilityProbeResult | null> {
    const token = normalizeToken(this.token ?? (await this.discoverTokenFromPage()));
    if (!token || !this.hasKnownAvailabilityContext()) {
      return null;
    }

    const request = this.buildKnownAvailabilityRequest(target);
    if (!request) {
      return null;
    }

    const payload = await this.page.evaluate(
      async ({ url, token: headerToken, body }) => {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            token: headerToken,
            "x-api-version": "2.0.0",
            "Language-Set": "CN",
            "content-type": "application/json"
          },
          body: JSON.stringify(body)
        });

        const text = await response.text();
        try {
          return {
            status: response.status,
            payload: JSON.parse(text)
          };
        } catch {
          return {
            status: response.status,
            payload: {
              success: false,
              message: text
            }
          };
        }
      },
      {
        url: request.url,
        token,
        body: request.body
      }
    );

    const matchedSlot = findMatchingAvailabilityRecord(payload.payload, target);
    return {
      available: Boolean(matchedSlot),
      endpoint: request.url,
      matchedSlot: matchedSlot ?? undefined,
      reason: matchedSlot ? "matched_in_known_api_payload" : "known_api_no_match"
    };
  }

  private buildKnownAvailabilityRequest(target: ReservationTarget): {
    url: string;
    body: Record<string, unknown>;
  } | null {
    const sample = [...this.samples.values()].find(
      (entry) => entry.path.includes("/site/api/reserve/current/page") && entry.method === "POST"
    );
    const baseUrl = sample?.url ?? buildCurrentReservePageUrl();
    const url = new URL(baseUrl);
    url.searchParams.set("timeStamp", String(Date.now()));
    url.searchParams.set("nonce", buildNonce());
    if (!url.searchParams.has("appId")) {
      url.searchParams.set("appId", DEFAULT_APP_ID);
    }
    if (!url.searchParams.has("sign")) {
      url.searchParams.set("sign", "placeholder");
    }

    const sceneUuid = this.findContextField("sceneuuid", "scene", "uuid");
    const devKindUuid = this.findContextField("devkinduuid", "devkind");
    const classTypeUuid = this.findContextField("classtypeuuid", "classtype");
    const sceneUseType = this.findContextField("sceneusetype", "usetype");

    if (!sceneUuid || !devKindUuid || !classTypeUuid || !sceneUseType) {
      return null;
    }

    return {
      url: url.toString(),
      body: {
        sceneUuid,
        resvKind: "CURRENT_RESERVE",
        devKindUuid,
        siteType: "DEV",
        searchValue: "",
        siteKindId: "",
        classTypeEnum: "BUILDING",
        classTypeUuid,
        reserveDate: target.date,
        sceneUseType,
        pageSize: 999,
        pageNum: 1
      }
    };
  }

  private hasKnownAvailabilityContext(): boolean {
    return Boolean(
      this.findContextField("sceneuuid", "scene", "uuid") &&
        this.findContextField("devkinduuid", "devkind") &&
        this.findContextField("classtypeuuid", "classtype") &&
        this.findContextField("sceneusetype", "usetype")
    );
  }

  private findContextField(...hints: string[]): string | undefined {
    const entries = [...this.contextFields.entries()];
    for (const hint of hints) {
      const direct = entries.find(([key]) => key.toLowerCase() === hint);
      if (direct?.[1]) {
        return direct[1];
      }
    }

    for (const hint of hints) {
      const fuzzy = entries.find(([key]) => key.toLowerCase().includes(hint));
      if (fuzzy?.[1]) {
        return fuzzy[1];
      }
    }

    return undefined;
  }
}

const DEFAULT_APP_ID = "1497016617475903488";

function buildCurrentReservePageUrl(): string {
  const url = new URL("https://zhcg.hzau.edu.cn/site/api/reserve/current/page");
  url.searchParams.set("appId", DEFAULT_APP_ID);
  url.searchParams.set("timeStamp", String(Date.now()));
  url.searchParams.set("nonce", buildNonce());
  url.searchParams.set("sign", "placeholder");
  return url.toString();
}

function buildNonce(): string {
  return `codex${Math.random().toString(36).slice(2, 26)}`;
}

function parseRequestBody(postData: string | undefined): {
  type: "json" | "form" | "text" | "none";
  body?: Record<string, unknown> | string;
} {
  if (!postData) {
    return {
      type: "none"
    };
  }

  try {
    return {
      type: "json",
      body: JSON.parse(postData) as Record<string, unknown>
    };
  } catch {
    // ignore
  }

  try {
    const params = new URLSearchParams(postData);
    const entries = Object.fromEntries(params.entries());
    if (Object.keys(entries).length > 0) {
      return {
        type: "form",
        body: entries
      };
    }
  } catch {
    // ignore
  }

  return {
    type: "text",
    body: postData
  };
}

function buildDirectReserveBody(
  templateBody: ApiSample["body"],
  bodyType: ApiSample["bodyType"],
  target: ReservationTarget,
  matchedSlot: Record<string, unknown> | undefined,
  contextFields: Record<string, string>
): Record<string, unknown> | string | undefined {
  if (!templateBody) {
    return undefined;
  }

  if (typeof templateBody === "string") {
    return templateBody
      .replaceAll("{date}", target.date)
      .replaceAll("{startTime}", target.startTime)
      .replaceAll("{endTime}", target.endTime);
  }

  const merged = cloneObject(templateBody);
  rewriteReservationPayload(merged, target, matchedSlot ?? {}, contextFields);
  return bodyType === "form" ? stringifyRecordValues(merged) : merged;
}

function rewriteReservationPayload(
  value: Record<string, unknown>,
  target: ReservationTarget,
  matchedSlot: Record<string, unknown>,
  contextFields: Record<string, string>
): void {
  for (const [key, raw] of Object.entries(value)) {
    const lower = key.toLowerCase();
    const replacement =
      pickReplacementValue(lower, target, matchedSlot, contextFields) ??
      (raw && typeof raw === "object" && !Array.isArray(raw) ? undefined : raw);

    if (replacement !== undefined && !(raw && typeof raw === "object" && !Array.isArray(raw))) {
      value[key] = replacement;
      continue;
    }

    if (Array.isArray(raw)) {
      value[key] = raw.map((item) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const cloned = cloneObject(item as Record<string, unknown>);
          rewriteReservationPayload(cloned, target, matchedSlot, contextFields);
          return cloned;
        }
        return item;
      });
      continue;
    }

    if (raw && typeof raw === "object") {
      rewriteReservationPayload(raw as Record<string, unknown>, target, matchedSlot, contextFields);
    }
  }
}

function pickReplacementValue(
  key: string,
  target: ReservationTarget,
  matchedSlot: Record<string, unknown>,
  contextFields: Record<string, string>
): unknown {
  const courtNumber = extractCourtNumber(target.courtPreferences[0] ?? "");

  if (key.includes("date")) {
    return target.date;
  }
  if (key.includes("start")) {
    return target.startTime;
  }
  if (key.includes("end")) {
    return target.endTime;
  }
  if (key.includes("timerange") || key === "time" || key.endsWith("times")) {
    return `${target.startTime}-${target.endTime}`;
  }
  if (key.includes("court") || key.includes("site") || key.includes("room") || key.includes("resource")) {
    const fromSlot = findByKeyPattern(matchedSlot, key);
    if (fromSlot !== undefined) {
      return fromSlot;
    }
    if ((key.includes("num") || key.includes("number")) && courtNumber !== undefined) {
      return String(courtNumber);
    }
  }

  const contextMatch = Object.entries(contextFields).find(([contextKey]) =>
    contextKey.toLowerCase() === key || contextKey.toLowerCase().includes(key)
  );
  if (contextMatch) {
    return contextMatch[1];
  }

  const slotMatch = findByKeyPattern(matchedSlot, key);
  if (slotMatch !== undefined) {
    return slotMatch;
  }

  return undefined;
}

function findMatchingAvailabilityRecord(
  value: unknown,
  target: ReservationTarget
): Record<string, unknown> | null {
  const timeCandidates = toTimeRangeCandidates(target.startTime, target.endTime);
  const courtHints = target.courtPreferences.map((item) => normalizeWhitespace(item));

  const visit = (node: unknown): Record<string, unknown> | null => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const matched = visit(child);
        if (matched) {
          return matched;
        }
      }
      return null;
    }

    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const entries = Object.entries(record);
      const flatText = normalizeWhitespace(
        entries
          .map(([key, raw]) => `${key}:${typeof raw === "string" || typeof raw === "number" ? String(raw) : ""}`)
          .join(" ")
      );
      const hasTime = timeCandidates.some((candidate) => flatText.includes(candidate));
      const hasCourt =
        courtHints.length === 0 ||
        courtHints.includes("ANY") ||
        courtHints.some((hint) => flatText.includes(normalizeWhitespace(hint)));
      const looksAvailable =
        /(可约|可预约|available|free|空闲|0)/i.test(flatText) &&
        !/(已约满|不可约|disabled|full)/i.test(flatText);

      if (hasTime && hasCourt && looksAvailable) {
        return record;
      }

      for (const [, child] of entries) {
        const matched = visit(child);
        if (matched) {
          return matched;
        }
      }
    }

    return null;
  };

  return visit(value);
}

function findByKeyPattern(record: Record<string, unknown>, keyPattern: string): unknown {
  const direct = Object.entries(record).find(([key]) => key.toLowerCase() === keyPattern);
  if (direct) {
    return direct[1];
  }

  const fuzzy = Object.entries(record).find(([key]) => key.toLowerCase().includes(keyPattern));
  return fuzzy?.[1];
}

function stringifyValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const normalized = normalizeWhitespace(value);
    return normalized || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function normalizeToken(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  return value.replace(/^"+|"+$/g, "").trim() || undefined;
}

function sanitizeForwardHeaders(headers: Record<string, string>): Record<string, string> {
  const nextHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!value) {
      continue;
    }
    if (/^(host|content-length|cookie)$/i.test(key)) {
      continue;
    }
    nextHeaders[key] = value;
  }
  return nextHeaders;
}

function isSuccessfulPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const record = payload as Record<string, unknown>;
  if (record.success === true) {
    return true;
  }

  return record.code === 200 || record.code === 0;
}

function getMessageFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  const message = record.message ?? record.msg ?? record.errorMessage;
  return typeof message === "string" ? normalizeWhitespace(message) : undefined;
}

function cloneObject<T extends Record<string, unknown>>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stringifyRecordValues(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).map(([key, raw]) => [key, typeof raw === "string" ? raw : JSON.stringify(raw)])
  );
}

function extractCourtNumber(value: string): number | undefined {
  const match = value.match(/0?(\d{1,2})/);
  return match ? Number(match[1]) : undefined;
}
