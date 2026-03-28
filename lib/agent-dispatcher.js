const EventEmitter = require('events');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const AGENTS = {
  coordinator: {
    name: '统筹虾',
    emoji: '🦐',
    role: '负责拆解任务和分发方案',
    systemPrompt: '你是投标统筹专家"统筹虾"，负责拆解招标文件、提取关键要求、分配任务给技术虾/商务虾/审核虾。',
    sessionKey: process.env.OPENCLAW_SESSION_COORDINATOR || 'agent:main:main'
  },
  technical: {
    name: '技术虾',
    emoji: '🔧',
    role: '负责技术标与技术响应',
    systemPrompt: '你是投标技术专家"技术虾"，负责技术方案编写、技术响应要点分析、评标打分表制作。',
    sessionKey: process.env.OPENCLAW_SESSION_TECHNICAL || 'agent:main:main'
  },
  commercial: {
    name: '商务虾',
    emoji: '💼',
    role: '负责商务条款、资质与报价',
    systemPrompt: '你是投标商务专家"商务虾"，负责商务条款响应、资质材料清单、报价策略与商务风险分析。',
    sessionKey: process.env.OPENCLAW_SESSION_COMMERCIAL || 'agent:main:main'
  },
  reviewer: {
    name: '审核虾',
    emoji: '🔍',
    role: '负责一致性与风险审核',
    systemPrompt: '你是投标审核专家"审核虾"，负责技术与商务一致性审查、遗漏检查、废标风险识别。',
    sessionKey: process.env.OPENCLAW_SESSION_REVIEWER || 'agent:main:main'
  }
};

const STATES = {
  QUEUED: 'queued',
  COORDINATING: 'coordinating',
  PROCESSING: 'processing',
  REVIEWING: 'reviewing',
  COMPLETED: 'completed',
  ERROR: 'error'
};

class AgentDispatcher extends EventEmitter {
  constructor(openclawClient) {
    super();
    this.client = openclawClient;
    this.tasks = new Map();
    this.cliAgentId = process.env.OPENCLAW_CLI_AGENT_ID || 'main';
    this.dispatchTransport = process.env.OPENCLAW_DISPATCH_TRANSPORT || 'auto'; // auto | ws | cli
    this.wsTurnTimeoutMs = Number(process.env.OPENCLAW_WS_TURN_TIMEOUT_MS || 12000);
  }

  validateConfig() {
    if (!this.client) {
      return { ok: false, missing: Object.keys(AGENTS) };
    }
    const missing = Object.keys(AGENTS).filter((key) => {
      if (AGENTS[key].sessionKey) return false;
      const info = this.client.roles.get(key);
      return !info || !info.ready;
    });
    return {
      ok: missing.length === 0,
      missing
    };
  }

  getTask(taskId) {
    return this.tasks.get(taskId);
  }

  async startTask(taskId, markdown, options = {}) {
    const sourceName = options.sourceName || 'input.md';
    const objective = options.objective || '按招标文件内容分工生成技术、商务与审核建议';

    const task = {
      id: taskId,
      sourceName,
      objective,
      state: STATES.QUEUED,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      error: null,
      agentStatus: {
        coordinator: { status: 'idle', output: '' },
        technical: { status: 'idle', output: '' },
        commercial: { status: 'idle', output: '' },
        reviewer: { status: 'idle', output: '' }
      },
      results: {
        plan: '',
        technical: '',
        commercial: '',
        reviewer: ''
      }
    };
    this.tasks.set(taskId, task);

    try {
      task.state = STATES.COORDINATING;
      this._emitProgress(task);
      await this._runCoordinator(task, markdown);

      task.state = STATES.PROCESSING;
      this._emitProgress(task);
      await Promise.all([this._runTechnical(task, markdown), this._runCommercial(task, markdown)]);

      task.state = STATES.REVIEWING;
      this._emitProgress(task);
      await this._runReviewer(task);

      task.state = STATES.COMPLETED;
      this._emitProgress(task);
    } catch (error) {
      task.state = STATES.ERROR;
      task.error = error.message;
      this._emitProgress(task);
    }
  }

  async _runCoordinator(task, markdown) {
    const agentKey = 'coordinator';
    task.agentStatus[agentKey].status = 'working';
    this._emitProgress(task);

    const prompt = `你是投标统筹专家。请基于以下内容输出任务拆解计划：

目标：${task.objective}
文件：${task.sourceName}

请输出：
1. 关键要求清单（技术/商务/价格/时间节点）
2. 任务分配建议（技术虾/商务虾/审核虾）
3. 交付优先级与风险点

请用 Markdown 输出。

---

${markdown.substring(0, 80000)}`;

    const response = await this._sendToAgent(agentKey, prompt, (delta) => {
      task.agentStatus[agentKey].output += delta;
      this._emitStream(task, agentKey, delta);
    });

    task.results.plan = response || task.agentStatus[agentKey].output;
    task.agentStatus[agentKey].status = 'done';
    this._emitProgress(task);
  }

  async _runTechnical(task, markdown) {
    const agentKey = 'technical';
    task.agentStatus[agentKey].status = 'working';
    this._emitProgress(task);

    const prompt = `你是投标技术专家。根据以下统筹计划和原文，输出：
1. 技术响应要点清单
2. 技术方案结构草案
3. 评标打分表（Markdown 表格）
4. 技术风险及补强建议

---
统筹计划：
${task.results.plan.substring(0, 30000)}

---
原文：
${markdown.substring(0, 60000)}`;

    const response = await this._sendToAgent(agentKey, prompt, (delta) => {
      task.agentStatus[agentKey].output += delta;
      this._emitStream(task, agentKey, delta);
    });

    task.results.technical = response || task.agentStatus[agentKey].output;
    task.agentStatus[agentKey].status = 'done';
    this._emitProgress(task);
  }

  async _runCommercial(task, markdown) {
    const agentKey = 'commercial';
    task.agentStatus[agentKey].status = 'working';
    this._emitProgress(task);

    const prompt = `你是投标商务专家。根据以下统筹计划和原文，输出：
1. 商务条款逐条响应清单
2. 资质/业绩/团队材料清单
3. 报价与商务风险提示
4. 商务文件目录建议

---
统筹计划：
${task.results.plan.substring(0, 30000)}

---
原文：
${markdown.substring(0, 60000)}`;

    const response = await this._sendToAgent(agentKey, prompt, (delta) => {
      task.agentStatus[agentKey].output += delta;
      this._emitStream(task, agentKey, delta);
    });

    task.results.commercial = response || task.agentStatus[agentKey].output;
    task.agentStatus[agentKey].status = 'done';
    this._emitProgress(task);
  }

  async _runReviewer(task) {
    const agentKey = 'reviewer';
    task.agentStatus[agentKey].status = 'working';
    this._emitProgress(task);

    const prompt = `你是投标审核专家。请对以下内容做一致性与风险审查：
1. 技术与商务是否存在冲突
2. 是否遗漏关键条款响应
3. 可能导致扣分/废标的高风险项
4. 最终提交前检查清单

---
技术输出：
${task.results.technical.substring(0, 30000)}

---
商务输出：
${task.results.commercial.substring(0, 30000)}`;

    const response = await this._sendToAgent(agentKey, prompt, (delta) => {
      task.agentStatus[agentKey].output += delta;
      this._emitStream(task, agentKey, delta);
    });

    task.results.reviewer = response || task.agentStatus[agentKey].output;
    task.agentStatus[agentKey].status = 'done';
    this._emitProgress(task);
  }

  _emitProgress(task) {
    task.updatedAt = Date.now();
    this.emit('progress', {
      taskId: task.id,
      type: 'state',
      state: task.state,
      agentStatus: Object.fromEntries(
        Object.entries(task.agentStatus).map(([key, value]) => [key, { status: value.status }])
      ),
      error: task.error
    });
  }

  _emitStream(task, agentKey, delta) {
    task.updatedAt = Date.now();
    this.emit('progress', {
      taskId: task.id,
      type: 'stream',
      agent: agentKey,
      agentName: AGENTS[agentKey].name,
      delta
    });
  }

  async _sendToAgent(agentKey, prompt, onStream) {
    const agent = AGENTS[agentKey];

    // Primary path: run-mode via WebSocket when a role has been ensured.
    if (this.dispatchTransport !== 'cli' && this.client) {
      try {
        let wsText = '';
        const roleInfo = this.client.roles.get(agentKey);
        if (roleInfo?.ready) {
          wsText = await withTimeout(
            this.client.runRole(agentKey, prompt, onStream),
            this.wsTurnTimeoutMs
          );
        } else if (agent?.sessionKey) {
          wsText = await withTimeout(
            this.client.sendMessage(agent.sessionKey, prompt, onStream),
            this.wsTurnTimeoutMs
          );
        } else {
          throw new Error(`Agent "${agentKey}" 既没有可用 role，也没有 sessionKey。`);
        }

        if (wsText && wsText !== '(Agent 响应超时)') return wsText;
      } catch (error) {
        if (this.dispatchTransport === 'ws') throw error;
      }
    }

    if (this.dispatchTransport === 'ws') {
      throw new Error('WebSocket 分发失败，且已禁用 CLI 兜底。');
    }

    const cliText = await this._sendViaCli(prompt);
    if (onStream && cliText) onStream(cliText);
    return cliText;
  }

  async _sendViaCli(prompt) {
    const { stdout, stderr } = await execFileAsync(
      'openclaw',
      ['agent', '--json', '--agent', this.cliAgentId, '--message', prompt],
      { maxBuffer: 50 * 1024 * 1024 }
    );

    const merged = [stdout, stderr].filter(Boolean).join('\n');
    const parsed = parseJsonFromMixedOutput(merged);
    const payloads = parsed?.result?.payloads;
    if (Array.isArray(payloads) && payloads.length > 0) {
      const text = payloads
        .map((item) => (typeof item?.text === 'string' ? item.text : ''))
        .filter(Boolean)
        .join('\n\n')
        .trim();
      if (text) return text;
    }

    if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
      return parsed.summary.trim();
    }
    throw new Error('CLI agent 返回为空');
  }
}

function parseJsonFromMixedOutput(text) {
  const lines = String(text || '').split('\n');
  const startIndex = lines.findIndex((line) => line.trim().startsWith('{'));
  if (startIndex < 0) {
    throw new Error(`无法解析 openclaw CLI 输出: ${text || '(empty)'}`);
  }

  const jsonText = lines.slice(startIndex).join('\n').trim();
  return JSON.parse(jsonText);
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`WebSocket turn timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

module.exports = {
  AGENTS,
  STATES,
  AgentDispatcher
};
