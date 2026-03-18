const express = require('express');
const multer = require('multer');
const axios = require('axios');
const AdmZip = require('adm-zip');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

const MINERU_API_BASE = 'https://mineru.net/api/v4';
const MINERU_TOKEN =
  process.env.MINERU_TOKEN ||
  'eyJ0eXBlIjoiSldUIiwiYWxnIjoiSFM1MTIifQ.eyJqdGkiOiI3OTcwMDA4NCIsInJvbCI6IlJPTEVfUkVHSVNURVIiLCJpc3MiOiJPcGVuWExhYiIsImlhdCI6MTc3Mzg0NzkzOSwiY2xpZW50SWQiOiJsa3pkeDU3bnZ5MjJqa3BxOXgydyIsInBob25lIjoiMTg1MDA2MzYzODUiLCJvcGVuSWQiOm51bGwsInV1aWQiOiJiYWU3MDFmOS1iY2QzLTRmZDctYjBiZi1mNWFkZTliYmVhMGYiLCJlbWFpbCI6IiIsImV4cCI6MTc4MTYyMzkzOX0.hOV0FbImCe__E3Saz9HCWYe1XzGeAGH2a9uuLXmG-aE5M4nT3F0fiyg9hd2xkvup4NdSH-40RkJpDNLocAzHDA';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }
});

function mineruHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${MINERU_TOKEN}`
  };
}

// 延时工具
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, message: 'ocr-to-md service running (MinerU)' });
});

app.post('/api/convert', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: '请上传文件。' });
    }
    if (!MINERU_TOKEN) {
      return res.status(500).json({ message: '未配置 MinerU Token。' });
    }

    const fileName = req.file.originalname || 'upload.pdf';

    // 1. 申请上传链接
    const batchRes = await axios.post(
      `${MINERU_API_BASE}/file-urls/batch`,
      {
        files: [{ name: fileName, is_ocr: true }],
        model_version: 'vlm',
        enable_table: true,
        enable_formula: true
      },
      { headers: mineruHeaders(), timeout: 30000 }
    );

    if (batchRes.data.code !== 0) {
      return res.status(400).json({
        message: `MinerU 申请上传链接失败：${batchRes.data.msg}`,
        detail: batchRes.data
      });
    }

    const batchId = batchRes.data.data.batch_id;
    const uploadUrl = batchRes.data.data.file_urls[0];

    // 2. PUT 上传文件
    // 用原生 fetch 上传，避免 axios 自动添加 Content-Type 导致签名不匹配
    const uploadRes = await fetch(uploadUrl, {
      method: 'PUT',
      body: req.file.buffer
    });
    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      return res.status(400).json({ message: '文件上传到 OSS 失败', detail: errText });
    }

    // 3. 轮询任务结果
    const pollUrl = `${MINERU_API_BASE}/extract-results/batch/${batchId}`;
    const maxWait = 300000; // 5 分钟
    const interval = 3000;
    const start = Date.now();
    let result = null;

    while (Date.now() - start < maxWait) {
      await sleep(interval);
      const pollRes = await axios.get(pollUrl, {
        headers: mineruHeaders(),
        timeout: 30000
      });

      if (pollRes.data.code !== 0) continue;

      const extractResult = pollRes.data.data?.extract_result?.[0];
      if (!extractResult) continue;

      if (extractResult.state === 'done') {
        result = extractResult;
        break;
      }
      if (extractResult.state === 'failed') {
        return res.status(400).json({
          message: `MinerU 解析失败：${extractResult.err_msg || '未知错误'}`
        });
      }
      // pending / running / converting → 继续轮询
    }

    if (!result) {
      return res.status(504).json({ message: '解析超时，请稍后重试。' });
    }

    // 4. 下载 zip 并提取 full.md
    const zipRes = await axios.get(result.full_zip_url, {
      responseType: 'arraybuffer',
      timeout: 60000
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

    return res.json({ fileName, markdown });
  } catch (error) {
    const status = error.response?.status || 500;
    const detail = error.response?.data || error.message;
    return res.status(status).json({
      message: '调用 MinerU 接口失败，请检查 Token 或网络连接。',
      detail
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server started: http://localhost:${PORT}`);
});
