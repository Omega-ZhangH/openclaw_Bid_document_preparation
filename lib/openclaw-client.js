const WebSocket = require('ws');
const crypto = require('crypto');
const EventEmitter = require('events');

class OpenClawClient extends EventEmitter {
  constructor(wsUrl, token, options = {}) {
    super();
    this.wsUrl = wsUrl;
    this.token = token;
    this.wsOrigin = options.wsOrigin || deriveOriginFromWsUrl(wsUrl) || 'http://127.0.0.1:18789';
    this.ws = null;
    this.connected = false;
    this.authenticated = false;
    this.pending = new Map();
    this.reconnectTimer = null;
    this.shouldReconnect = true;
    this.lastSeq = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (this.ws && this.connected && this.authenticated) {
        resolve();
        return;
      }

      const wsOptions = this.wsOrigin ? { headers: { Origin: this.wsOrigin } } : undefined;
      this.ws = new WebSocket(this.wsUrl, wsOptions);

      this.ws.on('open', () => {
        this.connected = true;
        setTimeout(() => {
          this._sendConnect()
            .then(() => {
              this.authenticated = true;
              this.emit('connected');
              resolve();
            })
            .catch(reject);
        }, 300);
      });

      this.ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          this._handleMessage(msg);
        } catch (_error) {
          // ignore non-json payload
        }
      });

      this.ws.on('close', () => {
        this.connected = false;
        this.authenticated = false;
        this._flushPending(new Error('WebSocket closed'));
        this.emit('disconnected');
        if (this.shouldReconnect) {
          this.reconnectTimer = setTimeout(() => {
            this.connect().catch(() => {});
          }, 3000);
        }
      });

      this.ws.on('error', (error) => {
        this.emit('error', error);
        if (!this.connected) reject(error);
      });
    });
  }

  disconnect() {
    this.shouldReconnect = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this._flushPending(new Error('client disconnected'));
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
    this.authenticated = false;
  }

  _sendConnect() {
    return this._request('connect', {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: 'gateway-client',
        version: '1.0.0',
        platform: 'node',
        mode: 'backend',
        instanceId: crypto.randomUUID()
      },
      role: 'operator',
      scopes: ['operator.admin', 'operator.read', 'operator.write', 'operator.approvals', 'operator.pairing'],
      caps: ['tool-events'],
      auth: {
        token: this.token,
        deviceToken: undefined,
        password: undefined
      },
      userAgent: 'openclaw-bid-system/1.0.0 node',
      locale: 'zh-CN'
    });
  }

  _request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket not connected'));
        return;
      }

      const id = crypto.randomUUID();
      const msg = { type: 'req', id, method, params: params || {} };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, 120000);

      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(msg));
    });
  }

  _flushPending(error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  _handleMessage(msg) {
    if (msg.type === 'event') {
      if (typeof msg.seq === 'number') this.lastSeq = msg.seq;
      if (msg.event === 'connect.challenge') return;

      this.emit('event', msg);
      if (msg.event === 'chat') this.emit('chat', msg.payload);
      return;
    }

    if (msg.type !== 'res') return;

    const pending = this.pending.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(msg.id);

    if (msg.ok) {
      pending.resolve(msg.payload);
      return;
    }
    pending.reject(new Error(msg.error?.message || 'request failed'));
  }

  async sendMessage(sessionKey, message, onStream) {
    const idempotencyKey = crypto.randomUUID();
    const responsePromise = this._collectResponse(sessionKey, idempotencyKey, onStream);

    await this._request('chat.send', {
      sessionKey,
      message,
      deliver: false,
      idempotencyKey
    });

    return responsePromise;
  }

  _collectResponse(sessionKey, runId, onStream) {
    return new Promise((resolve, reject) => {
      let fullText = '';
      let lastDeltaText = '';

      const timer = setTimeout(() => {
        cleanup();
        resolve(fullText || '(Agent 响应超时)');
      }, 10 * 60 * 1000);

      const onChat = (payload) => {
        if (!payload || payload.sessionKey !== sessionKey) return;
        if (payload.runId && runId && payload.runId !== runId && payload.state !== 'final') return;

        const state = payload.state;
        if (state === 'delta') {
          const text = extractText(payload.message);
          if (text && text.length > lastDeltaText.length) {
            const newPart = text.substring(lastDeltaText.length);
            lastDeltaText = text;
            fullText = text;
            if (onStream) onStream(newPart);
          }
          return;
        }

        if (state === 'final') {
          const text = extractText(payload.message);
          if (text) fullText = text;
          cleanup();
          resolve(fullText);
          return;
        }

        if (state === 'aborted') {
          const text = extractText(payload.message);
          if (text) fullText = text;
          cleanup();
          resolve(fullText || '(Agent 已中止)');
          return;
        }

        if (state === 'error') {
          cleanup();
          reject(new Error(payload.errorMessage || 'Agent 处理失败'));
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('chat', onChat);
      };

      this.on('chat', onChat);
    });
  }

  async health() {
    return this._request('health', {});
  }
}

function extractText(message) {
  if (!message) return '';
  if (typeof message === 'string') return message;

  if (Array.isArray(message.content)) {
    return message.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text || '')
      .join('');
  }

  if (typeof message.content === 'string') return message.content;
  if (typeof message.text === 'string') return message.text;
  return '';
}

function deriveOriginFromWsUrl(wsUrl) {
  try {
    const parsed = new URL(wsUrl);
    const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    return `${protocol}//${parsed.host}`;
  } catch (_error) {
    return '';
  }
}

module.exports = { OpenClawClient };
