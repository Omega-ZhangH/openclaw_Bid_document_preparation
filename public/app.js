const form = document.getElementById('convertForm');
const fileInput = document.getElementById('fileInput');
const submitBtn = document.getElementById('submitBtn');
const statusEl = document.getElementById('status');
const resultEl = document.getElementById('result');
const downloadBtn = document.getElementById('downloadBtn');
const dispatchObjectiveEl = document.getElementById('dispatchObjective');
const dispatchBtn = document.getElementById('dispatchBtn');
const dispatchStatusEl = document.getElementById('dispatchStatus');
const agentStatusEls = {
  coordinator: document.getElementById('agentStatusCoordinator'),
  technical: document.getElementById('agentStatusTechnical'),
  commercial: document.getElementById('agentStatusCommercial'),
  reviewer: document.getElementById('agentStatusReviewer')
};
const agentOutputEls = {
  coordinator: document.getElementById('agentOutputCoordinator'),
  technical: document.getElementById('agentOutputTechnical'),
  commercial: document.getElementById('agentOutputCommercial'),
  reviewer: document.getElementById('agentOutputReviewer')
};
const agentPanelEls = {
  coordinator: document.querySelector('.agent-panel[data-agent="coordinator"]'),
  technical: document.querySelector('.agent-panel[data-agent="technical"]'),
  commercial: document.querySelector('.agent-panel[data-agent="commercial"]'),
  reviewer: document.querySelector('.agent-panel[data-agent="reviewer"]')
};

let latestMarkdown = '';
let latestSourceName = 'result';
let dispatchRunning = false;
const POLL_INTERVAL_MS = 2000;
const MAX_POLL_MS = 10 * 60 * 1000;
const DISPATCH_POLL_MS = 3000;
const MAX_DISPATCH_WAIT_MS = 20 * 60 * 1000;

const STAGE_TEXT = {
  queued: '任务已创建，等待处理...',
  request_upload_url: '正在向 MinerU 申请上传地址...',
  upload_to_oss: '正在上传文件到 MinerU OSS...',
  poll_extract_result: 'MinerU 正在解析内容，请稍候...',
  download_zip: '正在下载并整理 Markdown...',
  done: '转换完成，可以直接复制内容或下载 .md 文件。'
};

const DISPATCH_STAGE_TEXT = {
  queued: 'OpenClaw 任务已创建，等待调度...',
  coordinating: '统筹虾正在拆解任务...',
  processing: '技术虾/商务虾正在并行执行...',
  reviewing: '审核虾正在复核一致性...',
  completed: 'Agent 协同已完成。'
};

const AGENT_STATUS_TEXT = {
  idle: '等待中',
  working: '执行中',
  done: '已完成'
};

// Status class helpers
const STATUS_CLASSES = ['status-idle', 'status-working', 'status-done', 'status-error'];
const PANEL_CLASSES = ['is-working', 'is-done', 'is-error'];

function setStatusClass(el, cls) {
  STATUS_CLASSES.forEach(c => el.classList.remove(c));
  if (cls) el.classList.add(cls);
}

function setPanelClass(el, cls) {
  PANEL_CLASSES.forEach(c => el.classList.remove(c));
  if (cls) el.classList.add(cls);
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.style.color = '';
  if (isError) {
    setStatusClass(statusEl, 'status-error');
  } else if (text === STAGE_TEXT.done) {
    setStatusClass(statusEl, 'status-done');
  } else if (text) {
    setStatusClass(statusEl, 'status-working');
  } else {
    setStatusClass(statusEl, 'status-idle');
  }
}

function setDispatchStatus(text, isError = false) {
  dispatchStatusEl.textContent = text;
  dispatchStatusEl.style.color = '';
  if (isError) {
    setStatusClass(dispatchStatusEl, 'status-error');
  } else if (text === DISPATCH_STAGE_TEXT.completed) {
    setStatusClass(dispatchStatusEl, 'status-done');
  } else if (dispatchRunning) {
    setStatusClass(dispatchStatusEl, 'status-working');
  } else {
    setStatusClass(dispatchStatusEl, 'status-idle');
  }
}

function setBtnLoading(btn, loading) {
  if (loading) {
    btn.classList.add('is-loading');
    const icon = btn.querySelector('.btn-icon');
    if (icon) icon._origSrc = icon.src;
    if (icon) icon.src = '/assets/icons/loading.svg';
  } else {
    btn.classList.remove('is-loading');
    const icon = btn.querySelector('.btn-icon');
    if (icon && icon._origSrc) icon.src = icon._origSrc;
  }
}

function updateDispatchButton() {
  const convertBusy = submitBtn.disabled;
  dispatchBtn.disabled = convertBusy || dispatchRunning || !latestMarkdown;
}

function resetAgentPanels() {
  for (const key of Object.keys(agentStatusEls)) {
    agentStatusEls[key].textContent = AGENT_STATUS_TEXT.idle;
    agentStatusEls[key].setAttribute('data-status', 'idle');
    agentOutputEls[key].textContent = '';
    if (agentPanelEls[key]) setPanelClass(agentPanelEls[key], null);
  }
}

function updateAgentPanels(agentStatus) {
  if (!agentStatus) return;
  for (const key of Object.keys(agentStatusEls)) {
    const item = agentStatus[key];
    if (!item) continue;
    const statusText = AGENT_STATUS_TEXT[item.status] || item.status || '未知';
    agentStatusEls[key].textContent = statusText;
    agentStatusEls[key].setAttribute('data-status', item.status || 'idle');
    if (typeof item.output === 'string') {
      agentOutputEls[key].textContent = item.output;
    }
    // Update panel visual state
    if (agentPanelEls[key]) {
      if (item.status === 'working') {
        setPanelClass(agentPanelEls[key], 'is-working');
      } else if (item.status === 'done') {
        setPanelClass(agentPanelEls[key], 'is-done');
      } else if (item.status === 'error') {
        setPanelClass(agentPanelEls[key], 'is-error');
      } else {
        setPanelClass(agentPanelEls[key], null);
      }
    }
  }
}

function setBusy(isBusy) {
  submitBtn.disabled = isBusy;
  fileInput.disabled = isBusy;
  setBtnLoading(submitBtn, isBusy);
  updateDispatchButton();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();

  if (!fileInput.files || !fileInput.files[0]) {
    setStatus('请先选择文件。', true);
    return;
  }

  const file = fileInput.files[0];
  const formData = new FormData();
  formData.append('file', file);

  setBusy(true);
  setStatus('正在创建转换任务...');
  latestMarkdown = '';
  latestSourceName = 'result';
  updateDispatchButton();
  resetAgentPanels();
  setDispatchStatus('等待可分发的 Markdown 内容...');
  resultEl.value = '';
  downloadBtn.disabled = true;

  try {
    const createRes = await fetch('/api/convert', {
      method: 'POST',
      body: formData
    });
    const createPayload = await toJsonSafe(createRes);

    if (!createRes.ok) {
      const message = createPayload?.message || '创建任务失败。';
      const detail = createPayload?.detail ? `\n详情: ${stringifyDetail(createPayload.detail)}` : '';
      throw new Error(message + detail);
    }

    const jobId = createPayload?.jobId;
    const statusUrl = createPayload?.statusUrl || `/api/convert/${jobId}`;
    if (!jobId) {
      throw new Error('服务端未返回任务 ID。');
    }

    setStatus('任务已提交，开始处理...');
    const finalPayload = await pollJobResult(statusUrl);
    latestMarkdown = finalPayload.markdown || '';
    latestSourceName = finalPayload.fileName || file.name || 'result';

    resultEl.value = latestMarkdown;
    downloadBtn.disabled = !latestMarkdown;
    setStatus(STAGE_TEXT.done);
    setDispatchStatus('可以开始分配给 Agent。');
    updateDispatchButton();
  } catch (error) {
    const networkHint = await getNetworkHint();
    const hintText = networkHint ? `\n${networkHint}` : '';
    setStatus(`转换失败: ${error.message}${hintText}`, true);
  } finally {
    setBusy(false);
  }
});

downloadBtn.addEventListener('click', () => {
  if (!latestMarkdown) return;

  const mdName = (latestSourceName || 'result').replace(/\.[^.]+$/, '.md');
  const blob = new Blob([latestMarkdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = mdName;
  a.click();

  URL.revokeObjectURL(url);
});

dispatchBtn.addEventListener('click', async () => {
  if (!latestMarkdown) {
    setDispatchStatus('请先完成一次 Markdown 转换。', true);
    return;
  }

  dispatchRunning = true;
  updateDispatchButton();
  setBtnLoading(dispatchBtn, true);
  resetAgentPanels();
  setDispatchStatus('正在连接 OpenClaw 并创建任务...');

  try {
    const response = await fetch('/api/openclaw/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        markdown: latestMarkdown,
        sourceName: latestSourceName,
        objective: dispatchObjectiveEl.value.trim()
      })
    });
    const payload = await toJsonSafe(response);
    if (!response.ok) {
      const message = payload?.message || '创建 OpenClaw 任务失败。';
      const detail = payload?.detail ? `\n详情: ${stringifyDetail(payload.detail)}` : '';
      throw new Error(message + detail);
    }

    const taskId = payload?.taskId;
    if (!taskId) throw new Error('服务端未返回 OpenClaw 任务 ID。');

    setDispatchStatus('任务已创建，开始分发...');
    await pollDispatchTask(taskId);
    setDispatchStatus('OpenClaw 分发完成。');
  } catch (error) {
    setDispatchStatus(`分发失败: ${error.message}`, true);
  } finally {
    dispatchRunning = false;
    setBtnLoading(dispatchBtn, false);
    updateDispatchButton();
  }
});

async function pollDispatchTask(taskId) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < MAX_DISPATCH_WAIT_MS) {
    const response = await fetch(`/api/openclaw/tasks/${taskId}?includeOutput=1`);
    const payload = await toJsonSafe(response);

    if (!response.ok) {
      const message = payload?.message || '查询 OpenClaw 任务失败。';
      const detail = payload?.detail ? `\n详情: ${stringifyDetail(payload.detail)}` : '';
      throw new Error(message + detail);
    }

    updateAgentPanels(payload.agentStatus);
    const stageText = DISPATCH_STAGE_TEXT[payload.state] || `处理中（${payload.state || 'unknown'}）...`;
    setDispatchStatus(stageText);

    if (payload.state === 'completed') return payload;
    if (payload.state === 'error') {
      throw new Error(payload.error || 'Agent 任务失败');
    }

    await sleep(DISPATCH_POLL_MS);
  }

  throw new Error(`等待 OpenClaw 任务超时（>${MAX_DISPATCH_WAIT_MS / 1000}s）`);
}

async function pollJobResult(statusUrl) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < MAX_POLL_MS) {
    const res = await fetch(statusUrl, { method: 'GET' });
    const payload = await toJsonSafe(res);

    if (!res.ok) {
      const message = payload?.message || payload?.error?.message || '任务执行失败。';
      const detail = payload?.error?.detail
        ? `\n详情: ${stringifyDetail(payload.error.detail)}`
        : '';
      throw new Error(message + detail);
    }

    const stage = payload?.stage || payload?.status;
    if (payload?.status === 'done') return payload;

    const stageText = STAGE_TEXT[stage] || `处理中（${stage || 'unknown'}）...`;
    setStatus(stageText);
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`等待结果超时（>${MAX_POLL_MS / 1000}s）`);
}

async function getNetworkHint() {
  try {
    const response = await fetch('/api/diagnostics/network', { method: 'GET' });
    const payload = await toJsonSafe(response);
    const ossProbe = payload?.diagnostics?.ossProbe;
    if (ossProbe && !ossProbe.ok) {
      return `网络诊断：OSS 域名连通性异常（${ossProbe.error || 'unknown'}）。`;
    }
  } catch (_error) {
    // 忽略诊断失败，避免覆盖主错误信息
  }
  return '';
}

async function toJsonSafe(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { message: text };
  }
}

function stringifyDetail(detail) {
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail);
  } catch (_error) {
    return String(detail);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

resetAgentPanels();
updateDispatchButton();
setDispatchStatus('等待可分发的 Markdown 内容...');
