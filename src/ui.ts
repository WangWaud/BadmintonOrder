import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import process from "node:process";

import { loadConfig, resolveConfigPath } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { STATE_DIR } from "./paths.js";

interface UiJobState {
  id: number;
  kind: "login" | "reserve" | "watch";
  status: "idle" | "running" | "completed" | "failed";
  command: string[];
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  summary?: string;
  logs: string[];
}

interface UiDefaults {
  configPath: string;
  times: string;
  courts: string;
  parallel: string;
  watchSeconds: string;
}

export async function startUiServer(options: {
  configPath?: string;
  port?: number;
}): Promise<void> {
  const logger = await createLogger("ui");
  const port = options.port ?? 3210;
  const resolvedConfigPath = resolveConfigPath(options.configPath);
  const defaults = await loadUiDefaults(resolvedConfigPath);
  let activeProcess: ChildProcessWithoutNullStreams | undefined;
  let nextJobId = 1;
  const state: UiJobState = {
    id: 0,
    kind: "reserve",
    status: "idle",
    command: [],
    logs: []
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);

      if (request.method === "GET" && url.pathname === "/") {
        return html(response, renderUiHtml(defaults));
      }

      if (request.method === "GET" && url.pathname === "/api/status") {
        return json(response, 200, {
          defaults,
          job: state
        });
      }

      if (request.method === "POST" && url.pathname === "/api/login") {
        const body = await readJsonBody(request);
        if (state.status === "running") {
          return json(response, 409, { error: "已有任务在运行，请先等待或停止当前任务" });
        }

        const args = ["run", "login", "--", "--config", resolvedConfigPath];
        if (body.fresh === true) {
          args.push("--fresh");
        }
        activeProcess = launchUiJob({
          logger,
          state,
          defaults,
          nextJobId: nextJobId++,
          kind: "login",
          args
        });
        return json(response, 202, { ok: true });
      }

      if (request.method === "POST" && url.pathname === "/api/reserve") {
        const body = await readJsonBody(request);
        if (state.status === "running") {
          return json(response, 409, { error: "已有任务在运行，请先等待或停止当前任务" });
        }

        const args = [
          "run",
          "reserve",
          "--",
          "--config",
          resolvedConfigPath,
          "--date",
          String(body.date ?? ""),
          "--times",
          String(body.times ?? "")
        ];
        if (String(body.courts ?? "").trim()) {
          args.push("--courts", String(body.courts).trim());
        }
        if (String(body.parallel ?? "").trim()) {
          args.push("--parallel", String(body.parallel).trim());
        }

        activeProcess = launchUiJob({
          logger,
          state,
          defaults,
          nextJobId: nextJobId++,
          kind: "reserve",
          args
        });
        return json(response, 202, { ok: true });
      }

      if (request.method === "POST" && url.pathname === "/api/watch") {
        const body = await readJsonBody(request);
        if (state.status === "running") {
          return json(response, 409, { error: "已有任务在运行，请先等待或停止当前任务" });
        }

        const args = [
          "run",
          "watch",
          "--",
          "--config",
          resolvedConfigPath,
          "--date",
          String(body.date ?? ""),
          "--times",
          String(body.times ?? ""),
          "--watch-seconds",
          String(body.watchSeconds ?? defaults.watchSeconds)
        ];
        if (String(body.courts ?? "").trim()) {
          args.push("--courts", String(body.courts).trim());
        }
        if (String(body.parallel ?? "").trim()) {
          args.push("--parallel", String(body.parallel).trim());
        }

        activeProcess = launchUiJob({
          logger,
          state,
          defaults,
          nextJobId: nextJobId++,
          kind: "watch",
          args
        });
        return json(response, 202, { ok: true });
      }

      if (request.method === "POST" && url.pathname === "/api/stop") {
        if (!activeProcess || state.status !== "running") {
          return json(response, 200, { ok: true, stopped: false });
        }

        activeProcess.kill("SIGINT");
        pushUiLog(state, "Stopping active task...");
        return json(response, 200, { ok: true, stopped: true });
      }

      return json(response, 404, { error: "Not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await logger.error("UI request failed", { error: message });
      return json(response, 500, { error: message });
    }
  });

  server.listen(port, "127.0.0.1", async () => {
    const url = `http://127.0.0.1:${port}`;
    await logger.info("UI server is running", { url, configPath: resolvedConfigPath });
    maybeOpenBrowser(url);
  });

  const shutdown = async () => {
    if (activeProcess && state.status === "running") {
      activeProcess.kill("SIGINT");
    }
    server.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function loadUiDefaults(configPath: string): Promise<UiDefaults> {
  const { config } = await loadConfig(configPath);
  const times = [...new Set(config.targets.map((target) => `${target.startTime}-${target.endTime}`))].join(",");

  return {
    configPath,
    times,
    courts: "02,03,04,05,06,07,10,11,12,13,14,15,01,08,09,16,17,18,19,20",
    parallel: String(Math.min(config.targets.length, 8)),
    watchSeconds: "86400"
  };
}

function launchUiJob(options: {
  logger: Logger;
  state: UiJobState;
  defaults: UiDefaults;
  nextJobId: number;
  kind: "login" | "reserve" | "watch";
  args: string[];
}): ChildProcessWithoutNullStreams {
  const { logger, state, defaults, nextJobId, kind, args } = options;
  state.id = nextJobId;
  state.kind = kind;
  state.status = "running";
  state.command = ["npm", ...args];
  state.startedAt = new Date().toISOString();
  state.finishedAt = undefined;
  state.exitCode = undefined;
  state.summary =
    kind === "login" ? "等待登录流程完成" : kind === "watch" ? "等待捡漏盯场任务开始" : "等待预约任务开始";
  state.logs = [
    `Starting ${kind} task`,
    `Command: npm ${args.join(" ")}`
  ];

  const child = spawn("npm", args, {
    cwd: process.cwd(),
    env: process.env
  });

  bindProcessLogs(child.stdout, state);
  bindProcessLogs(child.stderr, state);

  child.on("close", async (code) => {
    state.status = code === 0 ? "completed" : "failed";
    state.exitCode = code;
    state.finishedAt = new Date().toISOString();
    state.summary = await summarizeFinishedJob(kind, code);
    pushUiLog(state, `Task finished with exit code ${code ?? "unknown"}`);
    await logger.info("UI task finished", {
      id: state.id,
      kind,
      exitCode: code,
      configPath: defaults.configPath
    });
  });

  child.on("error", (error) => {
    state.status = "failed";
    state.finishedAt = new Date().toISOString();
    state.summary = `任务启动失败：${error.message}`;
    pushUiLog(state, `Task failed to start: ${error.message}`);
  });

  return child;
}

function bindProcessLogs(stream: NodeJS.ReadableStream, state: UiJobState): void {
  let pending = "";
  stream.on("data", (chunk) => {
    pending += String(chunk);
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trimEnd();
      if (trimmed) {
        pushUiLog(state, trimmed);
      }
    }
  });
  stream.on("end", () => {
    const trimmed = pending.trim();
    if (trimmed) {
      pushUiLog(state, trimmed);
    }
  });
}

function pushUiLog(state: UiJobState, line: string): void {
  state.logs.push(line);
  if (state.logs.length > 400) {
    state.logs.splice(0, state.logs.length - 400);
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function html(response: ServerResponse, document: string): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(document);
}

function maybeOpenBrowser(url: string): void {
  if (process.platform === "darwin") {
    spawn("open", [url], {
      detached: true,
      stdio: "ignore"
    }).unref();
  }
}

function renderUiHtml(defaults: UiDefaults): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>羽毛球预约入口</title>
    <style>
      :root {
        --bg: #f3efe3;
        --paper: #fffdf7;
        --ink: #193229;
        --muted: #5b6e65;
        --line: #d9cfb9;
        --accent: #0d7a43;
        --accent-strong: #095f34;
        --warn: #8f4a16;
        --shadow: 0 24px 60px rgba(32, 36, 28, 0.12);
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: "Avenir Next", "PingFang SC", "Noto Serif SC", serif;
        color: var(--ink);
        background:
          radial-gradient(circle at top left, rgba(13, 122, 67, 0.16), transparent 32%),
          linear-gradient(135deg, #f7f2e7 0%, #efe5cf 100%);
      }
      .shell {
        max-width: 1100px;
        margin: 32px auto;
        padding: 0 20px 32px;
      }
      .hero {
        background: var(--paper);
        border: 1px solid rgba(25, 50, 41, 0.08);
        border-radius: 28px;
        box-shadow: var(--shadow);
        padding: 28px;
        display: grid;
        gap: 20px;
      }
      .title {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        align-items: start;
      }
      h1 {
        margin: 0;
        font-size: clamp(28px, 4vw, 42px);
        line-height: 1.05;
      }
      .hint, .status-text {
        color: var(--muted);
        font-size: 14px;
        line-height: 1.6;
      }
      .status-pill {
        border-radius: 999px;
        padding: 10px 14px;
        background: rgba(13, 122, 67, 0.1);
        color: var(--accent-strong);
        font-size: 13px;
        white-space: nowrap;
      }
      .grid {
        display: grid;
        grid-template-columns: minmax(360px, 420px) minmax(0, 1fr);
        gap: 20px;
        align-items: start;
      }
      .panel {
        background: rgba(255, 255, 255, 0.72);
        border: 1px solid var(--line);
        border-radius: 22px;
        padding: 20px;
        min-width: 0;
      }
      .panel h2 {
        margin: 0 0 14px;
        font-size: 18px;
      }
      .form-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 14px;
      }
      .field {
        display: grid;
        gap: 8px;
      }
      .field.full {
        grid-column: 1 / -1;
      }
      label {
        font-size: 13px;
        color: var(--muted);
      }
      input, textarea {
        width: 100%;
        min-width: 0;
        border: 1px solid var(--line);
        border-radius: 14px;
        background: #fff;
        padding: 12px 14px;
        font: inherit;
        color: var(--ink);
      }
      textarea {
        min-height: 110px;
        resize: vertical;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        margin-top: 18px;
      }
      .mode-switch {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
      .mode-option {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        border: 1px solid var(--line);
        border-radius: 999px;
        padding: 10px 14px;
        background: #fff;
        color: var(--ink);
      }
      .mode-option input {
        width: auto;
        margin: 0;
      }
      button {
        border: 0;
        border-radius: 999px;
        padding: 12px 18px;
        font: inherit;
        cursor: pointer;
        transition: transform 160ms ease, background 160ms ease, opacity 160ms ease;
      }
      button:hover { transform: translateY(-1px); }
      .primary {
        background: var(--accent);
        color: #fff;
      }
      .secondary {
        background: #ece6d8;
        color: var(--ink);
      }
      .ghost {
        background: transparent;
        color: var(--accent-strong);
        border: 1px solid rgba(13, 122, 67, 0.25);
      }
      .danger {
        background: #efe0d4;
        color: var(--warn);
      }
      .logbox {
        background: #112019;
        color: #eef8f0;
        border-radius: 18px;
        padding: 16px;
        min-height: 420px;
        max-height: 560px;
        overflow: auto;
        font: 13px/1.55 "SFMono-Regular", "Menlo", "Consolas", monospace;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 12px;
        flex-wrap: wrap;
      }
      .micro {
        font-size: 12px;
        color: var(--muted);
      }
      @media (max-width: 900px) {
        .grid, .form-grid { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <div class="shell">
      <section class="hero">
        <div class="title">
          <div>
            <div class="micro">本地可视化入口</div>
            <h1>羽毛球场预约面板</h1>
            <div class="hint">直接填写日期、时间段和场号优先级，然后在这里启动登录或预约。日志会实时显示在右侧。</div>
          </div>
          <div class="status-pill" id="job-status">空闲</div>
        </div>
        <div class="grid">
          <section class="panel">
            <h2>预约参数</h2>
            <div class="form-grid">
              <div class="field">
                <label for="configPath">配置文件</label>
                <input id="configPath" value="${escapeHtml(defaults.configPath)}" />
              </div>
              <div class="field">
                <label for="date">目标日期</label>
                <input id="date" type="date" />
              </div>
              <div class="field full">
                <label for="times">时间段</label>
                <input id="times" value="${escapeHtml(defaults.times)}" />
                <div class="micro">多个时间段用英文逗号分隔，例如 14:00-15:00,15:00-16:00</div>
              </div>
              <div class="field full">
                <label for="courts">场号优先级</label>
                <textarea id="courts">${escapeHtml(defaults.courts)}</textarea>
                <div class="micro">直接按优先顺序填写，支持 02,03,04 这样的写法</div>
              </div>
              <div class="field">
                <label for="parallel">并行数量</label>
                <input id="parallel" type="number" min="1" value="${escapeHtml(defaults.parallel)}" />
              </div>
            </div>
            <div class="actions">
              <button class="ghost" id="tomorrow-btn">一键明天</button>
              <button class="ghost" id="prefill-courts-btn">填入默认偏好</button>
              <button class="secondary" id="login-btn">登录当前账号</button>
              <button class="secondary" id="fresh-login-btn">切换账号重新登录</button>
              <div class="field full">
                <label>运行模式</label>
                <div class="mode-switch">
                  <label class="mode-option"><input type="radio" name="runMode" value="reserve" checked /> 到点抢</label>
                  <label class="mode-option"><input type="radio" name="runMode" value="watch" /> 捡漏盯场</label>
                </div>
                <div class="micro">到点抢会遵守 16:00 开放规则；捡漏盯场会长时间监控已开放日期，直到有人退场。</div>
              </div>
              <div class="field" id="watch-seconds-field" style="display:none;">
                <label for="watchSeconds">盯场时长（秒）</label>
                <input id="watchSeconds" type="number" min="1" value="${escapeHtml(defaults.watchSeconds)}" />
                <div class="micro">默认 86400 秒，也就是 24 小时；你也可以手动提前停止。</div>
              </div>
              <button class="primary" id="reserve-btn">开始执行</button>
              <button class="danger" id="stop-btn">停止当前任务</button>
            </div>
            <div class="status-text" id="status-text">等待操作。运行 UI 的终端窗口需要保持打开。</div>
          </section>
          <section class="panel">
            <div class="row">
              <h2>实时日志</h2>
              <div class="micro" id="job-meta">尚未启动任务</div>
            </div>
            <div class="logbox" id="logbox">等待日志...</div>
          </section>
        </div>
      </section>
    </div>
    <script>
      const state = {
        polling: null
      };

      const dateInput = document.getElementById("date");
      const timesInput = document.getElementById("times");
      const courtsInput = document.getElementById("courts");
      const parallelInput = document.getElementById("parallel");
      const watchSecondsInput = document.getElementById("watchSeconds");
      const watchSecondsField = document.getElementById("watch-seconds-field");
      const statusText = document.getElementById("status-text");
      const statusPill = document.getElementById("job-status");
      const jobMeta = document.getElementById("job-meta");
      const logbox = document.getElementById("logbox");
      const defaultCourts = ${JSON.stringify(defaults.courts)};
      const modeInputs = [...document.querySelectorAll('input[name="runMode"]')];

      applyTomorrow();

      async function post(path, payload) {
        try {
          const response = await fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload)
          });
          const result = await response.json();
          if (!response.ok) {
            throw new Error(result.error || "请求失败");
          }
          return result;
        } catch (error) {
          if (error instanceof TypeError) {
            throw new Error("无法连接到本地 UI 服务。请确认 npm run ui 仍在运行，并刷新页面后重试。");
          }
          throw error;
        }
      }

      async function refresh() {
        let result;
        try {
          const response = await fetch("/api/status", { cache: "no-store" });
          result = await response.json();
        } catch {
          statusPill.textContent = "已断开";
          statusText.textContent = "无法连接到本地 UI 服务。请确认 npm run ui 的终端窗口仍在运行。";
          jobMeta.textContent = "服务不可达";
          return;
        }
        const job = result.job;
        statusPill.textContent = job.status === "running" ? "运行中" : job.status === "completed" ? "已完成" : job.status === "failed" ? "失败" : "空闲";
        statusText.textContent = job.status === "running"
          ? "任务进行中，右侧日志会持续刷新"
          : job.status === "failed"
            ? (job.summary || "上一次任务失败，请查看日志")
              : job.status === "completed"
                ? (job.summary || "上一次任务已结束")
                : "等待操作。运行 UI 的终端窗口需要保持打开。";
        jobMeta.textContent = job.startedAt
          ? \`\${job.kind} | started: \${job.startedAt} | exit: \${job.exitCode ?? "-"}\`
          : "尚未启动任务";
        logbox.textContent = job.logs.length ? job.logs.join("\\n") : "等待日志...";
        logbox.scrollTop = logbox.scrollHeight;
      }

      function applyTomorrow() {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        dateInput.value = tomorrow.toISOString().slice(0, 10);
      }

      document.getElementById("login-btn").addEventListener("click", async () => {
        try {
          await post("/api/login", { fresh: false });
          await refresh();
        } catch (error) {
          alert(error.message);
        }
      });

      document.getElementById("fresh-login-btn").addEventListener("click", async () => {
        try {
          await post("/api/login", { fresh: true });
          await refresh();
        } catch (error) {
          alert(error.message);
        }
      });

      document.getElementById("reserve-btn").addEventListener("click", async () => {
        try {
          const mode = modeInputs.find((input) => input.checked)?.value || "reserve";
          const path = mode === "watch" ? "/api/watch" : "/api/reserve";
          await post(path, {
            date: dateInput.value,
            times: timesInput.value,
            courts: courtsInput.value,
            parallel: parallelInput.value,
            watchSeconds: watchSecondsInput.value
          });
          await refresh();
        } catch (error) {
          alert(error.message);
        }
      });

      function syncModeUi() {
        const mode = modeInputs.find((input) => input.checked)?.value || "reserve";
        watchSecondsField.style.display = mode === "watch" ? "grid" : "none";
      }

      modeInputs.forEach((input) => input.addEventListener("change", syncModeUi));
      syncModeUi();

      document.getElementById("tomorrow-btn").addEventListener("click", () => {
        applyTomorrow();
      });

      document.getElementById("prefill-courts-btn").addEventListener("click", () => {
        courtsInput.value = defaultCourts;
      });

      document.getElementById("stop-btn").addEventListener("click", async () => {
        try {
          await post("/api/stop", {});
          await refresh();
        } catch (error) {
          alert(error.message);
        }
      });

      refresh();
      state.polling = setInterval(refresh, 1500);
    </script>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function summarizeFinishedJob(kind: UiJobState["kind"], code: number | null): Promise<string> {
  if (code !== 0) {
    return `任务异常结束，退出码 ${code ?? "unknown"}`;
  }

  if (kind === "login") {
    return "登录流程已完成，可以继续执行预约";
  }

  try {
    const raw = await readFile(join(STATE_DIR, "latest-run.json"), "utf8");
    const summary = JSON.parse(raw) as {
      successCount?: number;
      targetCount?: number;
      attempts?: Array<{ availableReason?: string; bookingReason?: string }>;
      aborted?: boolean;
    };

    if (summary.aborted) {
      return "任务已手动停止";
    }

    if ((summary.successCount ?? 0) > 0) {
      return kind === "watch"
        ? `本次盯场已命中 ${summary.successCount} 个目标，并已交接到待支付前的最后一步`
        : `本次任务已命中 ${summary.successCount} 个目标，并已交接到待支付前的最后一步`;
    }

    const attempts = summary.attempts ?? [];
    if (attempts.length > 0 && attempts.every((item) => item.availableReason === "poll_timeout")) {
      return kind === "watch"
        ? "本次盯场正常结束：已轮询完整窗口，但没有等到可捡漏的场地"
        : "本次任务正常结束：已轮询完整窗口，但没有发现可预约场地";
    }

    const clickedButNotSubmitted = attempts.find(
      (item) => item.bookingReason === "reserve_submission_not_observed"
    );
    if (clickedButNotSubmitted) {
      return "本次任务点到了预约按钮，但页面没有进入真实提交流程";
    }

    return "本次任务已结束，请查看右侧日志确认细节";
  } catch {
    return "本次任务已结束，请查看右侧日志确认细节";
  }
}
