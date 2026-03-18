const form = document.getElementById('convertForm');
const fileInput = document.getElementById('fileInput');
const submitBtn = document.getElementById('submitBtn');
const statusEl = document.getElementById('status');
const resultEl = document.getElementById('result');
const downloadBtn = document.getElementById('downloadBtn');

let latestMarkdown = '';
let latestSourceName = 'result';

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
  setStatus('正在上传并解析，MinerU 处理中，请耐心等待...');
  resultEl.value = '';
  downloadBtn.disabled = true;

  try {
    const response = await fetch('/api/convert', {
      method: 'POST',
      body: formData
    });

    const payload = await response.json();

    if (!response.ok) {
      const message = payload?.message || '转换失败。';
      const detail = payload?.detail ? `\n详情: ${JSON.stringify(payload.detail)}` : '';
      throw new Error(message + detail);
    }

    latestMarkdown = payload.markdown || '';
    latestSourceName = payload.fileName || file.name || 'result';

    resultEl.value = latestMarkdown;
    downloadBtn.disabled = !latestMarkdown;
    setStatus('转换完成，可以直接复制内容或下载 .md 文件。');
  } catch (error) {
    setStatus(`转换失败: ${error.message}`, true);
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

function setBusy(isBusy) {
  submitBtn.disabled = isBusy;
  fileInput.disabled = isBusy;
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.style.color = isError ? '#b31d2c' : '#1d3f68';
}
