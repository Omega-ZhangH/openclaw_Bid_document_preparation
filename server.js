const express = require('express');
const multer = require('multer');
const axios = require('axios');
const AdmZip = require('adm-zip');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsPromises = require('fs/promises');
const dns = require('dns').promises;
const crypto = require('crypto');
const dotenv = require('dotenv');
const { OpenClawClient } = require('./lib/openclaw-client');
const { AgentDispatcher, AGENTS } = require('./lib/agent-dispatcher');

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MINERU_API_BASE = process.env.MINERU_API_BASE || 'https://mineru.net/api/v4';
const MINERU_TOKEN = process.env.MINERU_TOKEN || '';
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 200 * 1024 * 1024);
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS || 30000);
const UPLOAD_TIMEOUT_MS = Number(process.env.UPLOAD_TIMEOUT_MS || 15000);
const UPLOAD_RETRY_COUNT = Number(process.env.UPLOAD_RETRY_COUNT || 2);
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 3000);
const MAX_WAIT_MS = Number(process.env.MAX_WAIT_MS || 300000);
const JOB_TTL_MS = Number(process.env.JOB_TTL_MS || 1800000);
const AGENT_TASK_TTL_MS = Number(process.env.AGENT_TASK_TTL_MS || 1800000);
const OSS_PROBE_URL =
  process.env.OSS_PROBE_URL || 'https://mineru.oss-cn-shanghai.aliyuncs.com/';
const OPENCLAW_WS_URL = process.env.OPENCLAW_WS_URL || 'ws://127.0.0.1:18789';
const OPENCLAW_TOKEN = process.env.OPENCLAW_TOKEN || '';
const OPENCLAW_WS_ORIGIN = process.env.OPENCLAW_WS_ORIGIN || '';

const SUPPORTED_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg'
]);

const jobs = new Map();
let openclawClient = null;
let agentDispatcher = null;

class AppError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.status = options.status || 500;
    this.phase = options.phase || 'unknown';
    this.detail = options.detail || null;
    this.retryable = Boolean(options.retryable);
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      cb(null, `mineru-${Date.now()}-${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nowIso() {
  return new Date().toISOString();
}

function logInfo(message, context = {}) {
  console.log(`[${nowIso()}] INFO ${message}`, context);
}

function logError(message, context = {}) {
  console.error(`[${nowIso()}] ERROR ${message}`, context);
}

function mineruHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${MINERU_TOKEN}`
  };
}

function isRetryableError(error) {
  const causeCode = error?.cause?.code || error?.code || '';
  const retryableCodes = new Set([
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'EAI_AGAIN'
  ]);
  if (retryableCodes.has(causeCode)) return true;
  return error instanceof AppError && error.retryable;
}

function serializeError(error) {
  const detailFromAxios = error?.response?.data;
  const statusFromAxios = error?.response?.status;
  return {
    message: error?.message || '未知错误',
    phase: error?.phase || 'unknown',
    status: error?.status || statusFromAxios || 500,
    detail:
      error?.detail ||
      detailFromAxios ||
      error?.cause?.code ||
      error?.code ||
      null
  };
}

function buildAgentTaskResponse(task, includeOutput = false) {
  return {
    taskId: task.id,
    state: task.state,
    sourceName: task.sourceName,
    objective: task.objective,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    error: task.error,
    agentStatus: Object.fromEntries(
      Object.entries(task.agentStatus).map(([key, value]) => [
        key,
        includeOutput
          ? { status: value.status, output: value.output }
          : { status: value.status, outputLength: (value.output || '').length }
      ])
    )
  };
}

async function ensureOpenClawReady() {
  if (!OPENCLAW_TOKEN) {
    throw new AppError('未配置 OPENCLAW_TOKEN。请先在 .env 中设置。', {
      status: 500,
      phase: 'openclaw_config'
    });
  }

  if (!openclawClient || !agentDispatcher) {
    const scopesEnv = (process.env.OPENCLAW_SCOPES || '').trim();
    openclawClient = new OpenClawClient(OPENCLAW_WS_URL, OPENCLAW_TOKEN, {
      wsOrigin: OPENCLAW_WS_ORIGIN || undefined,
      scopes: scopesEnv ? scopesEnv.split(',').map(s => s.trim()) : undefined
    });
    agentDispatcher = new AgentDispatcher(openclawClient);
    agentDispatcher.on('progress', (event) => {
      if (event.type === 'stream') return;
      logInfo('agent task progress', {
        taskId: event.taskId,
        state: event.state,
        type: event.type
      });
    });
  }

  if (!openclawClient.connected || !openclawClient.authenticated) {
    await openclawClient.connect();
  }

  const config = agentDispatcher.validateConfig();
  if (!openclawClient.rolesEnsured) {
    try {
      logInfo('auto-ensuring OpenClaw roles...');
      await openclawClient.ensureRoles(AGENTS);
      logInfo('OpenClaw roles ensured', { count: openclawClient.rolesReadyCount });
    } catch (error) {
      logError('OpenClaw role ensure failed, falling back to session mode when possible', {
        error: serializeError(error)
      });
    }
  }

  const finalConfig = agentDispatcher.validateConfig();
  if (!finalConfig.ok) {
    throw new AppError(`OpenClaw 分发配置未就绪: ${finalConfig.missing.join(', ')}`, {
      status: 500,
      phase: 'openclaw_dispatch_config'
    });
  }
  return agentDispatcher;
}

async function runWithRetry(task, options = {}) {
  const retries = options.retries || 0;
  const delayMs = options.delayMs || 0;
  let attempt = 0;
  while (attempt <= retries) {
    try {
      return await task(attempt + 1);
    } catch (error) {
      const exhausted = attempt >= retries;
      if (exhausted || !isRetryableError(error)) throw error;
      if (delayMs > 0) await sleep(delayMs);
      attempt += 1;
    }
  }
}

function createJob(fileName) {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const job = {
    id,
    fileName,
    status: 'queued',
    stage: 'queued',
    markdown: '',
    error: null,
    createdAt,
    updatedAt: createdAt,
    finishedAt: null,
    durationMs: null
  };
  jobs.set(id, job);
  return job;
}

function patchJob(jobId, updates) {
  const job = jobs.get(jobId);
  if (!job) return null;
  Object.assign(job, updates, { updatedAt: Date.now() });
  return job;
}

function getFileExt(fileName) {
  return path.extname(fileName || '').toLowerCase();
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fsPromises.unlink(filePath);
  } catch (_error) {
    // tmp 文件清理失败不影响主流程
  }
}

async function putFileToUploadUrl(uploadUrl, filePath) {
  const stream = fs.createReadStream(filePath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  try {
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      body: stream,
      duplex: 'half',
      signal: controller.signal
    });
    if (!response.ok) {
      const bodyText = await response.text();
      throw new AppError('文件上传到 MinerU OSS 失败。', {
        status: 502,
        phase: 'upload_to_oss',
        detail: bodyText.slice(0, 2000),
        retryable: response.status >= 500
      });
    }
  } catch (error) {
    const causeCode = error?.cause?.code || error?.code || '';
    if (error.name === 'AbortError') {
      throw new AppError(`上传连接超时（>${UPLOAD_TIMEOUT_MS}ms）。`, {
        status: 504,
        phase: 'upload_to_oss',
        detail: 'OSS upload timeout',
        retryable: true
      });
    }
    if (error instanceof AppError) throw error;

    throw new AppError('无法连接 MinerU OSS 上传地址。', {
      status: 502,
      phase: 'upload_to_oss',
      detail: causeCode || error.message,
      retryable: true
    });
  } finally {
    if (!stream.destroyed) stream.destroy();
    clearTimeout(timer);
  }
}

async function convertToMarkdown(fileName, filePath, jobId) {
  patchJob(jobId, { stage: 'request_upload_url' });

  const batchRes = await axios.post(
    `${MINERU_API_BASE}/file-urls/batch`,
    {
      files: [{ name: fileName, is_ocr: true }],
      model_version: 'vlm',
      enable_table: true,
      enable_formula: true
    },
    { headers: mineruHeaders(), timeout: HTTP_TIMEOUT_MS }
  );

  if (batchRes.data.code !== 0) {
    throw new AppError(`MinerU 申请上传链接失败：${batchRes.data.msg || '未知错误'}`, {
      status: 400,
      phase: 'request_upload_url',
      detail: batchRes.data
    });
  }

  const batchId = batchRes.data.data.batch_id;
  const uploadUrl = batchRes.data.data.file_urls?.[0];
  if (!uploadUrl) {
    throw new AppError('MinerU 未返回上传地址。', {
      status: 502,
      phase: 'request_upload_url'
    });
  }

  patchJob(jobId, { stage: 'upload_to_oss' });
  await runWithRetry(
    async (attempt) => {
      logInfo('upload attempt', { jobId, attempt });
      await putFileToUploadUrl(uploadUrl, filePath);
    },
    { retries: UPLOAD_RETRY_COUNT, delayMs: 1200 }
  );

  patchJob(jobId, { stage: 'poll_extract_result' });
  const pollUrl = `${MINERU_API_BASE}/extract-results/batch/${batchId}`;
  const pollStart = Date.now();
  let result = null;

  while (Date.now() - pollStart < MAX_WAIT_MS) {
    await sleep(POLL_INTERVAL_MS);
    const pollRes = await axios.get(pollUrl, {
      headers: mineruHeaders(),
      timeout: HTTP_TIMEOUT_MS
    });

    if (pollRes.data.code !== 0) continue;
    const extractResult = pollRes.data.data?.extract_result?.[0];
    if (!extractResult) continue;

    if (extractResult.state === 'done') {
      result = extractResult;
      break;
    }
    if (extractResult.state === 'failed') {
      throw new AppError(`MinerU 解析失败：${extractResult.err_msg || '未知错误'}`, {
        status: 400,
        phase: 'poll_extract_result'
      });
    }
  }

  if (!result) {
    throw new AppError(`MinerU 解析超时（>${MAX_WAIT_MS}ms）。`, {
      status: 504,
      phase: 'poll_extract_result',
      retryable: true
    });
  }

  patchJob(jobId, { stage: 'download_zip' });
  const zipRes = await axios.get(result.full_zip_url, {
    responseType: 'arraybuffer',
    timeout: HTTP_TIMEOUT_MS * 2
  });
  const zip = new AdmZip(Buffer.from(zipRes.data));
  const entries = zip.getEntries();

  let markdown = '';
  for (const entry of entries) {
    if (entry.entryName.endsWith('full.md')) {
      markdown = entry.getData().toString('utf8');
      break;
    }
  }

  if (!markdown) {
    markdown = `# ${fileName}\n\n未在解析结果中找到 Markdown 内容。`;
  }
  return markdown;
}

async function runConvertJob(jobId, fileName, filePath) {
  const startedAt = Date.now();
  patchJob(jobId, { status: 'running', stage: 'request_upload_url' });
  try {
    const markdown = await convertToMarkdown(fileName, filePath, jobId);
    patchJob(jobId, {
      status: 'done',
      stage: 'done',
      markdown,
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    logError('convert job failed', {
      jobId,
      fileName,
      error: serializeError(error)
    });
    patchJob(jobId, {
      status: 'failed',
      stage: 'failed',
      error: serializeError(error),
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt
    });
  } finally {
    await safeUnlink(filePath);
  }
}

async function probeUrl(url, timeoutMs = 5000) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: 'HEAD', signal: controller.signal });
    return {
      url,
      ok: true,
      status: response.status,
      latencyMs: Date.now() - startedAt
    };
  } catch (error) {
    return {
      url,
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error?.cause?.code || error?.message || 'probe failed'
    };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveHost(hostname) {
  try {
    const records = await dns.lookup(hostname, { all: true });
    return {
      hostname,
      ok: true,
      addresses: Array.from(new Set(records.map((item) => item.address)))
    };
  } catch (error) {
    return {
      hostname,
      ok: false,
      error: error?.code || error?.message || 'dns lookup failed'
    };
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [jobId, job] of jobs.entries()) {
    if (!job.finishedAt) continue;
    if (now - job.finishedAt > JOB_TTL_MS) jobs.delete(jobId);
  }

  if (agentDispatcher) {
    for (const [taskId, task] of agentDispatcher.tasks.entries()) {
      const finished = task.state === 'completed' || task.state === 'error';
      if (!finished) continue;
      if (now - task.updatedAt > AGENT_TASK_TTL_MS) {
        agentDispatcher.tasks.delete(taskId);
      }
    }
  }
}, 60 * 1000).unref();

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    message: 'ocr-to-md service running (MinerU async mode)',
    tokenConfigured: Boolean(MINERU_TOKEN),
    queueSize: jobs.size,
    openclaw: {
      wsUrl: OPENCLAW_WS_URL,
      wsOrigin: OPENCLAW_WS_ORIGIN || null,
      tokenConfigured: Boolean(OPENCLAW_TOKEN),
      connected: Boolean(openclawClient?.connected),
      authenticated: Boolean(openclawClient?.authenticated),
      taskCount: agentDispatcher ? agentDispatcher.tasks.size : 0
    }
  });
});

app.get('/api/diagnostics/network', async (_req, res) => {
  const [dnsMineru, dnsOss, mineruApiProbe, ossProbe] = await Promise.all([
    resolveHost('mineru.net'),
    resolveHost('mineru.oss-cn-shanghai.aliyuncs.com'),
    probeUrl(`${MINERU_API_BASE}/file-urls/batch`, 5000),
    probeUrl(OSS_PROBE_URL, 5000)
  ]);

  res.json({
    ok: true,
    checkedAt: nowIso(),
    diagnostics: {
      dnsMineru,
      dnsOss,
      mineruApiProbe,
      ossProbe
    }
  });
});

app.get('/api/openclaw/health', async (req, res) => {
  const deepCheck = req.query.deep === '1';
  const baseInfo = {
    ok: true,
    wsUrl: OPENCLAW_WS_URL,
    wsOrigin: OPENCLAW_WS_ORIGIN || null,
    tokenConfigured: Boolean(OPENCLAW_TOKEN),
    connected: Boolean(openclawClient?.connected),
    authenticated: Boolean(openclawClient?.authenticated),
    rolesEnsured: Boolean(openclawClient?.rolesEnsured),
    rolesReadyCount: openclawClient?.rolesReadyCount || 0,
    lastEnsureError: openclawClient?.lastEnsureError || null,
    taskCount: agentDispatcher ? agentDispatcher.tasks.size : 0
  };

  if (deepCheck) {
    try {
      await ensureOpenClawReady();
      const health = await openclawClient.health();
      return res.json({
        ...baseInfo,
        connected: Boolean(openclawClient?.connected),
        authenticated: Boolean(openclawClient?.authenticated),
        rolesEnsured: Boolean(openclawClient?.rolesEnsured),
        rolesReadyCount: openclawClient?.rolesReadyCount || 0,
        lastEnsureError: openclawClient?.lastEnsureError || null,
        deepCheck: true,
        health
      });
    } catch (error) {
      const serialized = serializeError(error);
      return res.status(502).json({
        ...baseInfo,
        ok: false,
        deepCheck: true,
        message: 'OpenClaw deep health 检查失败',
        detail: serialized
      });
    }
  }
  return res.json(baseInfo);
});

app.get('/api/openclaw/agents', (_req, res) => {
  const roleStatus = openclawClient ? openclawClient.getRoleStatus() : {};
  const agents = Object.entries(AGENTS).map(([key, agent]) => ({
    key,
    name: agent.name,
    emoji: agent.emoji,
    role: agent.role,
    configured: true,
    ready: Boolean(roleStatus[key]?.ready),
    remoteId: roleStatus[key]?.remoteId || null
  }));
  res.json({ ok: true, agents });
});

async function createOpenClawTask(payload) {
  const objective = String(payload?.objective || '').trim();
  let sourceName = String(payload?.sourceName || '').trim();
  let markdown = typeof payload?.markdown === 'string' ? payload.markdown : '';
  const convertJobId = String(payload?.convertJobId || '').trim();

  if (!markdown && convertJobId) {
    const convertJob = jobs.get(convertJobId);
    if (!convertJob) {
      throw new AppError('对应的转换任务不存在或已过期。', { status: 404 });
    }
    if (convertJob.status !== 'done') {
      throw new AppError('转换任务尚未完成，无法分配给 agent。', {
        status: 409,
        detail: { status: convertJob.status, stage: convertJob.stage }
      });
    }
    markdown = convertJob.markdown || '';
    if (!sourceName) sourceName = convertJob.fileName || `convert-${convertJob.id}.md`;
  }

  if (!markdown || !markdown.trim()) {
    throw new AppError('请提供 markdown 内容，或传入已完成的 convertJobId。', { status: 400 });
  }

  const dispatcher = await ensureOpenClawReady();
  const taskId = crypto.randomUUID();

  dispatcher
    .startTask(taskId, markdown, {
      sourceName: sourceName || 'manual-input.md',
      objective: objective || undefined
    })
    .catch((error) => {
      logError('openclaw task execution error', { taskId, error: serializeError(error) });
    });

  return {
    taskId,
    status: 'queued',
    statusUrl: `/api/openclaw/tasks/${taskId}`
  };
}

app.post('/api/openclaw/tasks', async (req, res) => {
  try {
    const data = await createOpenClawTask(req.body || {});
    return res.status(202).json(data);
  } catch (error) {
    const serialized = serializeError(error);
    return res.status(serialized.status || 500).json({
      message: '创建 OpenClaw 任务失败。',
      detail: serialized
    });
  }
});

app.post('/api/openclaw/tasks/from-convert/:jobId', async (req, res) => {
  try {
    const data = await createOpenClawTask({
      ...(req.body || {}),
      convertJobId: req.params.jobId
    });
    return res.status(202).json(data);
  } catch (error) {
    const serialized = serializeError(error);
    return res.status(serialized.status || 500).json({
      message: '从转换结果创建 OpenClaw 任务失败。',
      detail: serialized
    });
  }
});

app.get('/api/openclaw/tasks/:taskId', (req, res) => {
  if (!agentDispatcher) {
    return res.status(404).json({ message: 'OpenClaw 调度器尚未初始化。' });
  }
  const task = agentDispatcher.getTask(req.params.taskId);
  if (!task) {
    return res.status(404).json({ message: 'OpenClaw 任务不存在或已过期。' });
  }
  const includeOutput = req.query.includeOutput === '1';
  return res.json(buildAgentTaskResponse(task, includeOutput));
});

app.get('/api/openclaw/tasks/:taskId/agent/:agentKey', (req, res) => {
  if (!agentDispatcher) {
    return res.status(404).json({ message: 'OpenClaw 调度器尚未初始化。' });
  }
  const task = agentDispatcher.getTask(req.params.taskId);
  if (!task) {
    return res.status(404).json({ message: 'OpenClaw 任务不存在或已过期。' });
  }
  const agentStatus = task.agentStatus[req.params.agentKey];
  if (!agentStatus) {
    return res.status(404).json({ message: 'Agent 不存在。' });
  }
  return res.json({
    taskId: task.id,
    agentKey: req.params.agentKey,
    status: agentStatus.status,
    output: agentStatus.output || ''
  });
});

app.post('/api/convert', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: '请上传文件。' });
    }
    if (!MINERU_TOKEN) {
      await safeUnlink(req.file.path);
      return res.status(500).json({
        message: '未配置 MINERU_TOKEN。请先在 .env 中设置后重启服务。'
      });
    }

    const fileName = req.file.originalname || 'upload.pdf';
    const fileExt = getFileExt(fileName);
    if (!SUPPORTED_EXTENSIONS.has(fileExt)) {
      await safeUnlink(req.file.path);
      return res.status(400).json({
        message: `不支持的文件类型：${fileExt || 'unknown'}`,
        detail: `支持格式：${Array.from(SUPPORTED_EXTENSIONS).join(', ')}`
      });
    }

    const job = createJob(fileName);
    runConvertJob(job.id, fileName, req.file.path).catch((error) => {
      logError('unexpected unhandled job error', {
        jobId: job.id,
        error: serializeError(error)
      });
    });

    return res.status(202).json({
      jobId: job.id,
      status: 'queued',
      statusUrl: `/api/convert/${job.id}`
    });
  } catch (error) {
    await safeUnlink(req.file?.path);
    const serialized = serializeError(error);
    return res.status(serialized.status || 500).json({
      message: '创建转换任务失败。',
      detail: serialized
    });
  }
});

app.get('/api/convert/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ message: '任务不存在或已过期。' });
  }

  if (job.status === 'done') {
    return res.json({
      jobId: job.id,
      status: job.status,
      stage: job.stage,
      fileName: job.fileName,
      markdown: job.markdown,
      durationMs: job.durationMs
    });
  }

  if (job.status === 'failed') {
    return res.status(job.error?.status || 500).json({
      jobId: job.id,
      status: job.status,
      stage: job.stage,
      message: job.error?.message || '转换失败',
      error: job.error
    });
  }

  return res.json({
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    fileName: job.fileName
  });
});

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      message: `文件过大，当前上限 ${(MAX_UPLOAD_BYTES / 1024 / 1024).toFixed(0)}MB。`
    });
  }
  logError('unhandled express error', serializeError(error));
  return res.status(500).json({ message: '服务器内部错误。' });
});

app.listen(PORT, () => {
  logInfo('server started', { port: PORT });
});
