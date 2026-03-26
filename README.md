# 羽毛球场半自动预约助手

这个项目是一个仅在本机运行的命令行工具，目标站点是华中农业大学 `zhcg.hzau.edu.cn`。  
它会复用 Playwright 的持久化浏览器会话，先帮你完成登录后到预约页、轮询目标时段、点选预约并提交到待支付状态，付款仍由你本人完成。

## 环境
- macOS
- Node.js 22+
- Chromium 浏览器依赖：首次安装后运行 `npm run playwright:install`

## 安装
```bash
npm install
npm run playwright:install
```

## 配置
默认配置文件是 `badminton.config.json`。你可以直接改它，或者复制 `badminton.config.example.json`。

关键字段：
- `bookingWindow`：预约开放规则，默认是 `16:00:00` 开放 `1` 天后的日期
- `targetCount`：单次任务最多成功预约几个时段，最大 2
- `schedules`：定时任务列表，格式是 `HH:MM:SS`
- `targets`：优先级列表，按配置顺序尝试；每一项里用 `date`、`startTime`、`endTime` 设置你要抢的时间段
- `courtPreferences`：按顺序表示场地偏好。系统会优先尝试数组前面的场号，只有前面的都不可用时才会退到后面的场号。填 `["ANY"]` 表示任意场地
- `handoff.email`：预约成功后是否发送邮件通知。默认收件人可以直接写成你的邮箱，例如 `752560818@qq.com`
- 当 `targets` 有多项时，工具会为不同目标开多个页面并行监测；成功数达到 `targetCount` 后会立刻停掉其余 worker。如果后端已经返回 `over limit` 或“超过...限定”这类限制，也会尽快停掉剩余请求。

如果你在 `2026-03-21` 去抢 `2026-03-24`，工具会直接提示该目标要到 `2026-03-23 16:00:00` 才开放，而不会白白轮询整整一轮。

例如你想抢两个时间段、并且每个时间段都同时盯多个指定场号，可以这样配置：
```json
"targetCount": 2,
"targets": [
  {
    "date": "2026-03-22",
    "startTime": "14:00",
    "endTime": "15:00",
    "courtPreferences": ["10号"]
  },
  {
    "date": "2026-03-22",
    "startTime": "14:00",
    "endTime": "15:00",
    "courtPreferences": ["11号"]
  },
  {
    "date": "2026-03-22",
    "startTime": "15:00",
    "endTime": "16:00",
    "courtPreferences": ["10号"]
  },
  {
    "date": "2026-03-22",
    "startTime": "15:00",
    "endTime": "16:00",
    "courtPreferences": ["11号"]
  }
]
```

## 用法
首次登录并保存会话：
```bash
npm run login
```

立即执行一次预约：
```bash
npm run reserve -- --config badminton.config.json
```

长时间盯场捡漏：
```bash
npm run watch -- --config badminton.config.json --date 2026-03-25 --times 20:00-21:00,21:00-22:00 --courts 02,03,04,05,06,07,10,11,12,13,14,15,01,08,09,16,17,18,19,20 --parallel 4 --watch-seconds 43200
```

这个模式和 `reserve` 的区别是：
- `reserve`：按预约开放时间逻辑运行，适合 `16:00` 开始抢明天
- `watch`：忽略开放等待逻辑，直接盯已开放日期的场地，有人退场就立刻尝试提交
- `--watch-seconds`：这次盯场最多持续多久，默认 `43200` 秒，也就是 12 小时

启动本地可视化入口：
```bash
npm run ui -- --config badminton.config.json
```

默认会自动打开 `http://127.0.0.1:3210`。你可以在页面里直接填写日期、时间段、场号顺序，并查看实时日志。

按命令行直接指定日期和时间段，不改配置文件：
```bash
npm run reserve -- --config badminton.config.json --date 2026-03-24 --times 14:00-15:00,15:00-16:00
```

这种方式会把配置文件里的 `targets` 当成模板：
- `--date` 会覆盖本次运行的目标日期
- `--times` 会筛出对应时间段的模板目标
- 默认场号并行策略仍然沿用配置文件里的 `courtPreferences`

如果你想直接在命令里写场号优先级，也可以加 `--courts`。系统会严格按你传入的顺序生成并行目标，不额外做三段式判断：
```bash
npm run reserve -- --config badminton.config.json --date 2026-03-24 --times 14:00-15:00,15:00-16:00 --courts 02,03,04,05,06,07,10,11,12,13,14,15,01,08,09,16,17,18,19,20
```

这种方式下：
- `02` 和 `2号` 都可以写，系统会统一按场号处理
- 每个时间段都会按你传入的场号顺序展开成并行目标
- 也可以额外加 `--parallel 6` 这样的参数，限制同时打开的 worker 数量

启动常驻定时任务：
```bash
npm run schedule -- --config badminton.config.json
```

运行自检：
```bash
npm run doctor -- --config badminton.config.json
```

## 数据目录
运行后会生成：
- `data/browser-profile`：浏览器持久化会话
- `data/logs`：每次运行日志
- `data/state`：最近一次登录、doctor、预约结果摘要

## 当前实现说明
- 只支持校内用户流程
- 不自动支付
- 会优先尝试探测站点 `/site/...` 接口来加速轮询，但真正提交仍通过浏览器页面点击完成
- 页面按钮和时段文本做了若干容错匹配；如果学校站点改版，优先调整 [src/site/service.ts](/Users/wangzhe/NutCloud/WorkSpace/BadmintonOrder/src/site/service.ts)
- 如果你开启了 `handoff.email.enabled`，还需要在运行前设置 SMTP 环境变量：
  - `SMTP_HOST`
  - `SMTP_PORT`
  - `SMTP_SECURE`
  - `SMTP_USER`
  - `SMTP_PASS`
  - `SMTP_FROM`

QQ 邮箱常见写法示例：
```bash
export SMTP_HOST=smtp.qq.com
export SMTP_PORT=465
export SMTP_SECURE=true
export SMTP_USER=你的QQ邮箱
export SMTP_PASS=你的QQ邮箱SMTP授权码
export SMTP_FROM=你的QQ邮箱
```

## 测试![1774342724662](image/README/1774342724662.png)![1774342728858](image/README/1774342728858.png)
```bash
npm test
```
