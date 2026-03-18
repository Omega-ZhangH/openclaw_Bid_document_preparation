# OCR to Markdown Web

一个本地网站：上传 PDF，调用 Scnet OCR 接口，再把结果整理成 Markdown 并下载。

## 1. 安装依赖

```bash
npm install
```

## 2. 配置 API Key（可选）

服务端已经内置你提供的 API Key，可直接运行。
如果你想改为自己的密钥，创建 `.env`：

```bash
cp .env.example .env
# 编辑 .env，把 SCNET_API_KEY 改成你的值
```

## 3. 启动

```bash
npm start
```

浏览器打开：

- http://localhost:3000

## 4. 使用流程

1. 上传 PDF
2. 选择识别类型（默认 `GENERAL`）
3. 点击“开始转换”
4. 页面显示 Markdown，可直接复制或下载 `.md`

## 接口对接说明

后端接口：

- `POST /api/convert`
- 表单字段：`file`（PDF 文件）、`ocrType`（可选）

服务端会调用：

- `POST https://api.scnet.cn/api/llm/v1/ocr/recognize`
- Header: `Authorization: Bearer <SCNET_API_KEY>`
- Body: `multipart/form-data` (`file`, `ocrType`)

## 注意

- Markdown 是根据 OCR 返回结构自动整理，复杂版式可能需要人工微调。
- 如果 OCR 接口返回异常，页面会直接显示错误信息。
