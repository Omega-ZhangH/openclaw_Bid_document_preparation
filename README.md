# OCR + OpenClaw Agent 联调系统

一个本地网站：先把招标文件转换成 Markdown，再把任务分发给 OpenClaw 多 Agent（统筹/技术/商务/审核）。

## 1. 安装依赖

```bash
npm install
```

## 2. 配置环境变量

创建 `.env`：

```bash
cp .env.example .env
```

至少配置：

```env
PORT=3000
MINERU_TOKEN=你的_mineru_token
OPENCLAW_TOKEN=你的_openclaw_token
OPENCLAW_WS_URL=ws://127.0.0.1:18789
OPENCLAW_WS_ORIGIN=           # 可选，云端跨域时可显式设置为 https://your-openclaw-domain
```

可选调优参数：

```env
OPENCLAW_DISPATCH_TRANSPORT=auto   # auto|ws|cli
OPENCLAW_WS_TURN_TIMEOUT_MS=12000
OPENCLAW_CLI_AGENT_ID=main
```

> 无需手动配置 Agent 会话 key。服务启动后会自动在 OpenClaw 上注册/确认四个角色（统筹虾、技术虾、商务虾、审核虾）。

## 3. 启动

```bash
npm start
```

浏览器打开：

- http://localhost:3000

## 4. 页面流程

1. 上传文件并等待 Markdown 转换完成
2. 点击"分配给 Agent"
3. 页面轮询并展示四个 Agent 状态与输出

## 5. API 说明

1. OCR 转换
- `POST /api/convert`（返回 `jobId`）
- `GET /api/convert/:jobId`

2. OpenClaw 联调
- `GET /api/openclaw/health`（支持 `?deep=1` 深度检查，含角色就绪状态）
- `GET /api/openclaw/agents`（返回每个角色的 `ready` 状态和 `remoteId`）
- `POST /api/openclaw/tasks`（body 可传 `markdown` 或 `convertJobId`）
- `POST /api/openclaw/tasks/from-convert/:jobId`
- `GET /api/openclaw/tasks/:taskId`
- `GET /api/openclaw/tasks/:taskId/agent/:agentKey`

3. 诊断
- `GET /api/health`
- `GET /api/diagnostics/network`

## 6. 常见排查

1. OpenClaw 创建任务失败（`openclaw_config`）
- 检查 `OPENCLAW_TOKEN` 与 `OPENCLAW_WS_URL`。

2. OpenClaw deep health 报 `origin not allowed`
- 优先把 `OPENCLAW_WS_URL` 设为网关域名（如 `wss://...`），系统会自动推导 Origin。
- 若仍被拦截，显式设置 `OPENCLAW_WS_ORIGIN=https://你的网关域名`，并在网关 `gateway.controlUi.allowedOrigins` 放行该 Origin。

3. 角色自动注册失败
- 访问 `GET /api/openclaw/health?deep=1`，查看 `rolesEnsured`、`rolesReadyCount`、`lastEnsureError` 字段。
- 确认 OpenClaw 服务已启动且 token 有效。

4. Agent 状态长期停在 `queued` 或 `coordinating`
- 检查 OpenClaw 本地服务是否已启动，`GET /api/openclaw/health?deep=1`。

5. 报错 `missing scope: operator.write`
- 当前版本已内置自动降级：WebSocket 权限不足或超时时，会自动改走 `openclaw agent` CLI。
- 若要强制走 CLI，可设置 `OPENCLAW_DISPATCH_TRANSPORT=cli`。

6. run-mode 流式输出异常
- 查看服务日志中是否有 `runId` 关联错误。
- 确认 OpenClaw 版本支持 `chat.run` 的 run-mode 执行。

7. OCR 报 `upload_to_oss` 超时
- 本机到 `mineru.oss-cn-shanghai.aliyuncs.com` 网络不通，优先检查代理/VPN/防火墙。
