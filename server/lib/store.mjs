import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROVIDERS = ['claude', 'gemini', 'codex', 'custom'];
export const DEFAULT_COLUMN_ORDER = ['claude', 'gemini', 'codex'];
export const MACHINES = ['studio', 'mini', 'macbook'];

function isValidMachineKey(m) {
  return typeof m === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(m);
}

export const DEFAULT_MODELS = {
  claude: [
    { id: 'sonnet', label: 'Claude Sonnet（均衡）' },
    { id: 'opus', label: 'Claude Opus（深度）' },
    { id: 'fable', label: 'Claude Fable（最新）' },
  ],
  gemini: [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon（日常）' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon High（攻坚）' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High（深度）' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen（快跑）' },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol（日常）' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra（深度）' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra（轻量）' },
  ],
  custom: [],
};

function defaultState() {
  return {
    version: 3,
    theme: 'auto', // 'auto' | 'light' | 'dark'
    fontSize: 'md', // 'sm' | 'md' | 'lg' | 'xl'
    viewMode: 'provider', // 'provider' | 'machine'
    columnOrder: ['claude', 'gemini', 'codex'],
    widths: [33.33, 33.34, 33.33],
    hiddenColumns: [],
    maximizedColumn: null,
    machineColumnOrder: ['studio', 'mini', 'macbook'],
    machineWidths: [33.33, 33.34, 33.33],
    machineHiddenColumns: [],
    machineMaximizedColumn: null,
    activeTabs: {
      claude: null,
      gemini: null,
      codex: null,
      custom: null,
    },
    activeMachineTabs: {
      studio: null,
      mini: null,
      macbook: null,
    },
    machineTabOrder: {
      studio: [],
      mini: [],
      macbook: [],
    },
    tabs: {
      claude: [],
      gemini: [],
      codex: [],
      custom: [],
    },
    closedTabs: {
      claude: [],
      gemini: [],
      codex: [],
      custom: [],
    },
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * 智能将 AI 回复文本拆成多条独立待办（支持 1./2./3. 编号列表、-/• 项目符号、或空行分段）
 */
export function splitLaterText(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const lines = text.split('\n');

  // 1. 优先识别编号列表（1. / 1) / 1、）或项目符号（- / * / •）
  const markerRe = /^\s*(?:(\d+)[.)、]|([-*•]))\s+(.*)$/;
  const listItems = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(markerRe);
    if (m) {
      if (current) listItems.push(current.trim());
      current = m[3];
    } else if (current !== null) {
      if (!line.trim()) {
        listItems.push(current.trim());
        current = null;
      } else {
        current += `\n${line.trim()}`;
      }
    }
  }
  if (current) listItems.push(current.trim());

  const cleanList = listItems.filter(Boolean);
  if (cleanList.length >= 2) {
    return cleanList;
  }

  // 2. 退回按空行拆段
  const paras = text
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length >= 2) {
    return paras;
  }
  return [];
}

export class TrioStore {
  constructor(dataDir = null, { cleanupStaleOnInit = true } = {}) {
    if (!dataDir) {
      const nextDir = path.join(os.homedir(), '.trioflex-data');
      const legacyDir = path.join(os.homedir(), '.trio-v3-data');
      if (!fs.existsSync(nextDir) && fs.existsSync(legacyDir)) {
        try {
          fs.cpSync(legacyDir, nextDir, { recursive: true });
        } catch {
          // 若拷贝失败则直接继续使用旧目录，确保不丢数据
          dataDir = legacyDir;
        }
      }
      dataDir = dataDir || nextDir;
    }
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, 'state.json');
    this.laterFile = path.join(dataDir, 'later.json');
    this.transcriptsDir = path.join(dataDir, 'transcripts');
    fs.mkdirSync(this.transcriptsDir, { recursive: true });
    this.state = this._loadState();
    this.laterItems = this._loadLaterItems();
    if (cleanupStaleOnInit) {
      this.cleanupStaleRunningMessages();
    }
  }

  cleanupStaleRunningMessages(skipMessageIds = new Set()) {
    try {
      const skip = skipMessageIds instanceof Set ? skipMessageIds : new Set(skipMessageIds || []);
      const files = fs.readdirSync(this.transcriptsDir).filter((f) => f.endsWith('.json'));
      const now = new Date().toISOString();
      for (const f of files) {
        const fp = path.join(this.transcriptsDir, f);
        const list = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (!Array.isArray(list)) continue;
        let dirty = false;
        for (const m of list) {
          if (m && m.role === 'assistant' && m.status === 'running' && !skip.has(m.id)) {
            m.status = 'interrupted';
            m.interruptedByRestart = true;
            m.interruptReason = '服务重启，会话中断';
            if (!m.finishedAt) m.finishedAt = now;
            dirty = true;
          }
        }
        if (dirty) atomicWriteJson(fp, list);
      }
    } catch {}
  }

  _loadState() {
    if (!fs.existsSync(this.stateFile)) {
      const init = defaultState();
      atomicWriteJson(this.stateFile, init);
      return init;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const base = defaultState();
      const merged = {
        ...base,
        ...raw,
        activeTabs: { ...base.activeTabs, ...(raw.activeTabs || {}) },
        activeMachineTabs: { ...base.activeMachineTabs, ...(raw.activeMachineTabs || {}) },
        machineTabOrder: { ...base.machineTabOrder, ...(raw.machineTabOrder || {}) },
        tabs: { ...base.tabs, ...(raw.tabs || {}) },
        closedTabs: { ...base.closedTabs, ...(raw.closedTabs || {}) },
      };
      if (!['provider', 'machine'].includes(merged.viewMode)) {
        merged.viewMode = 'provider';
      }
      if (!Array.isArray(merged.columnOrder) || merged.columnOrder.length < 1 || merged.columnOrder.length > PROVIDERS.length) {
        merged.columnOrder = [...DEFAULT_COLUMN_ORDER];
      } else {
        const validOrder = [...new Set(merged.columnOrder.filter((p) => PROVIDERS.includes(p)))];
        merged.columnOrder = validOrder.length > 0 ? validOrder : [...DEFAULT_COLUMN_ORDER];
      }
      if (!Array.isArray(merged.machineColumnOrder)) {
        merged.machineColumnOrder = [...MACHINES];
      } else {
        const cleaned = [...new Set(merged.machineColumnOrder.filter((m) => MACHINES.includes(m)))];
        for (const m of MACHINES) {
          if (!cleaned.includes(m)) cleaned.push(m);
        }
        merged.machineColumnOrder = cleaned;
      }
      if (
        !Array.isArray(merged.machineWidths) ||
        merged.machineWidths.length < 2 ||
        merged.machineWidths.length > MACHINES.length
      ) {
        merged.machineWidths = [33.33, 33.34, 33.33];
      }
      return merged;
    } catch {
      const init = defaultState();
      atomicWriteJson(this.stateFile, init);
      return init;
    }
  }

  _loadLaterItems() {
    try {
      if (!fs.existsSync(this.laterFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.laterFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _saveLaterItems() {
    atomicWriteJson(this.laterFile, this.laterItems);
  }

  listLaterItems() {
    return this.laterItems;
  }

  addLaterItem({ text, sourceTabId = null, sourceTitle = '', sourceProvider = null, sourceMachine = null } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('待办内容不能为空');
    const item = {
      id: `later_${crypto.randomBytes(5).toString('hex')}`,
      text: cleanText.slice(0, 8000),
      sourceTabId: sourceTabId || null,
      sourceTitle: String(sourceTitle || '').trim().slice(0, 80),
      sourceProvider: sourceProvider || null,
      sourceMachine: sourceMachine || null,
      done: false,
      createdAt: new Date().toISOString(),
    };
    this.laterItems.unshift(item);
    if (this.laterItems.length > 200) {
      this.laterItems = this.laterItems.slice(0, 200);
    }
    this._saveLaterItems();
    return item;
  }

  updateLaterItem(id, patch = {}) {
    const item = this.laterItems.find((x) => x.id === id);
    if (!item) return null;
    if (typeof patch.done === 'boolean') {
      item.done = patch.done;
      item.doneAt = patch.done ? new Date().toISOString() : null;
    }
    if (typeof patch.text === 'string' && patch.text.trim()) {
      item.text = patch.text.trim().slice(0, 8000);
    }
    this._saveLaterItems();
    return item;
  }

  deleteLaterItem(id) {
    const idx = this.laterItems.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    this.laterItems.splice(idx, 1);
    this._saveLaterItems();
    return true;
  }

  splitLaterItem(id) {
    const idx = this.laterItems.findIndex((x) => x.id === id);
    if (idx < 0) return null;
    const orig = this.laterItems[idx];
    const parts = splitLaterText(orig.text);
    if (parts.length < 2) return null;
    const now = new Date().toISOString();
    const created = parts.map((partText) => ({
      id: `later_${crypto.randomBytes(5).toString('hex')}`,
      text: partText.slice(0, 8000),
      sourceTabId: orig.sourceTabId || null,
      sourceTitle: orig.sourceTitle || '',
      sourceProvider: orig.sourceProvider || null,
      sourceMachine: orig.sourceMachine || null,
      done: false,
      createdAt: orig.createdAt || now,
    }));
    this.laterItems.splice(idx, 1, ...created);
    if (this.laterItems.length > 200) {
      this.laterItems = this.laterItems.slice(0, 200);
    }
    this._saveLaterItems();
    return created;
  }

  saveState() {
    atomicWriteJson(this.stateFile, this.state);
  }

  getState() {
    return this.state;
  }

  updateLayout(patch = {}) {
    if (patch.theme && ['auto', 'light', 'dark'].includes(patch.theme)) {
      this.state.theme = patch.theme;
    }
    if (patch.fontSize && ['sm', 'md', 'lg', 'xl'].includes(patch.fontSize)) {
      this.state.fontSize = patch.fontSize;
    }
    if (patch.viewMode && ['provider', 'machine'].includes(patch.viewMode)) {
      this.state.viewMode = patch.viewMode;
    }
    if (Array.isArray(patch.columnOrder) && patch.columnOrder.length >= 1 && patch.columnOrder.length <= PROVIDERS.length) {
      const cleaned = [...new Set(patch.columnOrder.filter((p) => PROVIDERS.includes(p)))];
      if (cleaned.length > 0) {
        this.state.columnOrder = cleaned;
        if (!Array.isArray(this.state.widths) || this.state.widths.length !== cleaned.length) {
          const even = Number((100 / cleaned.length).toFixed(2));
          this.state.widths = cleaned.map(() => even);
        }
      }
    }
    if (
      Array.isArray(patch.widths) &&
      patch.widths.length === this.state.columnOrder.length &&
      patch.widths.every((w) => Number.isFinite(w) && w >= 12)
    ) {
      const sum = patch.widths.reduce((a, b) => a + b, 0);
      this.state.widths = patch.widths.map((w) => Number(((w / sum) * 100).toFixed(2)));
    }
    if (Array.isArray(patch.hiddenColumns)) {
      const nextHidden = [...new Set(patch.hiddenColumns.filter((p) => this.state.columnOrder.includes(p)))];
      // 至少保留一栏可见
      if (nextHidden.length < this.state.columnOrder.length) {
        this.state.hiddenColumns = nextHidden;
      }
    }
    if (patch.maximizedColumn === null || PROVIDERS.includes(patch.maximizedColumn)) {
      this.state.maximizedColumn = patch.maximizedColumn;
    }
    if (
      Array.isArray(patch.machineColumnOrder) &&
      patch.machineColumnOrder.length >= 2 &&
      patch.machineColumnOrder.every((m) => MACHINES.includes(m))
    ) {
      const nextOrder = [...new Set(patch.machineColumnOrder)];
      for (const m of MACHINES) {
        if (!nextOrder.includes(m)) nextOrder.push(m);
      }
      this.state.machineColumnOrder = nextOrder;
    }
    if (
      Array.isArray(patch.machineWidths) &&
      patch.machineWidths.length >= 2 &&
      patch.machineWidths.length <= MACHINES.length &&
      patch.machineWidths.every((w) => Number.isFinite(w) && w >= 12)
    ) {
      const sum = patch.machineWidths.reduce((a, b) => a + b, 0);
      this.state.machineWidths = patch.machineWidths.map((w) => Number(((w / sum) * 100).toFixed(2)));
    }
    if (Array.isArray(patch.machineHiddenColumns)) {
      const nextHidden = [...new Set(patch.machineHiddenColumns.filter((m) => MACHINES.includes(m)))];
      // 至少保留一栏可见
      if (nextHidden.length < MACHINES.length) {
        this.state.machineHiddenColumns = nextHidden;
      }
    }
    if (patch.machineMaximizedColumn === null || MACHINES.includes(patch.machineMaximizedColumn)) {
      this.state.machineMaximizedColumn = patch.machineMaximizedColumn;
    }
    this.saveState();
    return this.state;
  }

  createTab({ provider, title, machine, projectPath = '', mode = 'project', model = null, sessionId = null }) {
    if (!PROVIDERS.includes(provider)) {
      throw new Error(`Invalid provider: ${provider}`);
    }
    if (!isValidMachineKey(machine)) {
      throw new Error(`Invalid machine: ${machine}`);
    }
    const tabMode = mode === 'chat' ? 'chat' : 'project';
    const cleanPath = tabMode === 'chat' ? '' : String(projectPath || '').trim();
    if (tabMode === 'project' && !cleanPath) {
      throw new Error('projectPath is required');
    }
    const id = `tab_${crypto.randomBytes(6).toString('hex')}`;
    const defaultModel = DEFAULT_MODELS[provider]?.[0]?.id || null;
    const now = new Date().toISOString();
    const initialSessions = sessionId
      ? [{ id: sessionId, label: `续聊 ${sessionId.slice(0, 8)}`, updatedAt: now }]
      : [];

    const fallbackTitle = tabMode === 'chat' ? '纯聊天' : path.basename(cleanPath) || '新项目';
    const tab = {
      id,
      title: String(title || fallbackTitle).trim(),
      provider,
      machine,
      mode: tabMode,
      projectPath: cleanPath,
      model: model || defaultModel,
      sessionId: sessionId || null,
      processedMessageId: null,
      sessions: initialSessions,
      createdAt: now,
      updatedAt: now,
    };

    this.state.tabs[provider].push(tab);
    this.state.activeTabs[provider] = tab.id;
    this.state.activeMachineTabs[machine] = tab.id;
    if (!Array.isArray(this.state.machineTabOrder[machine])) {
      this.state.machineTabOrder[machine] = [];
    }
    this.state.machineTabOrder[machine].push(tab.id);
    this.saveState();
    this.saveTranscript(tab.id, []);
    return tab;
  }

  findTab(tabId) {
    for (const p of PROVIDERS) {
      const idx = this.state.tabs[p].findIndex((t) => t.id === tabId);
      if (idx >= 0) {
        return { tab: this.state.tabs[p][idx], provider: p, index: idx, closed: false };
      }
      const cidx = this.state.closedTabs[p].findIndex((t) => t.id === tabId);
      if (cidx >= 0) {
        return { tab: this.state.closedTabs[p][cidx], provider: p, index: cidx, closed: true };
      }
    }
    return null;
  }

  setActiveTab(provider, tabId) {
    if (!PROVIDERS.includes(provider)) throw new Error('Invalid provider');
    const exists = this.state.tabs[provider].some((t) => t.id === tabId);
    if (!exists && tabId !== null) throw new Error('Tab not found in provider');
    this.state.activeTabs[provider] = tabId;
    this.saveState();
    return this.state;
  }

  setActiveMachineTab(machine, tabId) {
    if (!isValidMachineKey(machine)) throw new Error('Invalid machine');
    if (tabId !== null) {
      const found = this.findTab(tabId);
      if (!found || found.closed || found.tab.machine !== machine) {
        throw new Error('Tab not found in machine');
      }
    }
    this.state.activeMachineTabs[machine] = tabId;
    this.saveState();
    return this.state;
  }

  updateTab(tabId, patch = {}) {
    const found = this.findTab(tabId);
    if (!found) throw new Error('Tab not found');
    const { tab } = found;
    if (typeof patch.title === 'string' && patch.title.trim()) {
      tab.title = patch.title.trim();
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      tab.model = patch.model.trim();
    }
    if (patch.sessionId !== undefined) {
      tab.sessionId = patch.sessionId || null;
      if (tab.sessionId) {
        this._recordSession(tab, tab.sessionId);
      }
    }
    if (Array.isArray(patch.processedMessageIds)) {
      const cleanIds = [...new Set(patch.processedMessageIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-50);
      tab.processedMessageIds = cleanIds;
      tab.processedMessageId = cleanIds.length ? cleanIds[cleanIds.length - 1] : null;
    } else if (patch.processedMessageId !== undefined) {
      const single = patch.processedMessageId ? String(patch.processedMessageId) : null;
      tab.processedMessageId = single;
      tab.processedMessageIds = single ? [single] : [];
    }
    tab.updatedAt = new Date().toISOString();
    this.saveState();
    return tab;
  }

  _recordSession(tab, sessionId) {
    if (!sessionId) return;
    const now = new Date().toISOString();
    const existing = tab.sessions.find((s) => s.id === sessionId);
    if (existing) {
      existing.updatedAt = now;
    } else {
      tab.sessions.unshift({
        id: sessionId,
        label: `会话 ${sessionId.slice(0, 8)}`,
        createdAt: now,
        updatedAt: now,
      });
      if (tab.sessions.length > 30) {
        tab.sessions = tab.sessions.slice(0, 30);
      }
    }
  }

  bindSession(tabId, sessionId) {
    if (!sessionId) return null;
    const found = this.findTab(tabId);
    if (!found) return null;
    found.tab.sessionId = sessionId;
    this._recordSession(found.tab, sessionId);
    found.tab.updatedAt = new Date().toISOString();
    this.saveState();
    return found.tab;
  }

  startNewSession(tabId) {
    const found = this.findTab(tabId);
    if (!found) throw new Error('Tab not found');
    found.tab.sessionId = null;
    found.tab.updatedAt = new Date().toISOString();
    this.saveState();
    // 在对话记录里插入分隔标记
    const messages = this.getTranscript(tabId);
    messages.push({
      id: `msg_${crypto.randomBytes(5).toString('hex')}`,
      role: 'system',
      text: '已开启全新会话（下一条消息将创建新会话 ID）',
      createdAt: new Date().toISOString(),
    });
    this.saveTranscript(tabId, messages);
    return found.tab;
  }

  reorderTabs(provider, orderedIds) {
    if (!PROVIDERS.includes(provider)) throw new Error('Invalid provider');
    const current = this.state.tabs[provider];
    const map = new Map(current.map((t) => [t.id, t]));
    const next = [];
    for (const id of orderedIds) {
      if (map.has(id)) {
        next.push(map.get(id));
        map.delete(id);
      }
    }
    for (const rest of map.values()) {
      next.push(rest);
    }
    this.state.tabs[provider] = next;
    this.saveState();
    return next;
  }

  reorderMachineTabs(machine, orderedIds) {
    if (!isValidMachineKey(machine)) throw new Error('Invalid machine');
    const validIds = new Set(
      PROVIDERS.flatMap((p) => this.state.tabs[p])
        .filter((t) => t.machine === machine)
        .map((t) => t.id),
    );
    const next = [];
    for (const id of orderedIds || []) {
      if (validIds.has(id)) {
        next.push(id);
        validIds.delete(id);
      }
    }
    for (const restId of validIds) {
      next.push(restId);
    }
    this.state.machineTabOrder[machine] = next;
    this.saveState();
    return next;
  }

  closeTab(tabId) {
    const found = this.findTab(tabId);
    if (!found || found.closed) throw new Error('Open tab not found');
    const { provider, index, tab } = found;
    this.state.tabs[provider].splice(index, 1);
    tab.closedAt = new Date().toISOString();
    this.state.closedTabs[provider].unshift(tab);
    if (this.state.closedTabs[provider].length > 40) {
      this.state.closedTabs[provider] = this.state.closedTabs[provider].slice(0, 40);
    }
    if (this.state.activeTabs[provider] === tabId) {
      const remaining = this.state.tabs[provider];
      const nextIdx = Math.min(index, remaining.length - 1);
      this.state.activeTabs[provider] = nextIdx >= 0 ? remaining[nextIdx].id : null;
    }
    if (Array.isArray(this.state.machineTabOrder?.[tab.machine])) {
      this.state.machineTabOrder[tab.machine] = this.state.machineTabOrder[tab.machine].filter(
        (id) => id !== tabId,
      );
    }
    if (this.state.activeMachineTabs[tab.machine] === tabId) {
      const remainingOnMachine = PROVIDERS.flatMap((p) => this.state.tabs[p]).filter(
        (t) => t.machine === tab.machine,
      );
      this.state.activeMachineTabs[tab.machine] = remainingOnMachine[0]?.id || null;
    }
    this.saveState();
    return this.state;
  }

  restoreTab(tabId) {
    const found = this.findTab(tabId);
    if (!found || !found.closed) throw new Error('Closed tab not found');
    const { provider, index, tab } = found;
    this.state.closedTabs[provider].splice(index, 1);
    delete tab.closedAt;
    tab.updatedAt = new Date().toISOString();
    this.state.tabs[provider].push(tab);
    this.state.activeTabs[provider] = tab.id;
    this.state.activeMachineTabs[tab.machine] = tab.id;
    if (!Array.isArray(this.state.machineTabOrder[tab.machine])) {
      this.state.machineTabOrder[tab.machine] = [];
    }
    if (!this.state.machineTabOrder[tab.machine].includes(tab.id)) {
      this.state.machineTabOrder[tab.machine].push(tab.id);
    }
    this.saveState();
    return tab;
  }

  transcriptPath(tabId) {
    const safe = String(tabId).replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.transcriptsDir, `${safe}.json`);
  }

  getTranscript(tabId) {
    const p = this.transcriptPath(tabId);
    if (!fs.existsSync(p)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  saveTranscript(tabId, messages) {
    atomicWriteJson(this.transcriptPath(tabId), messages);
  }

  appendMessage(tabId, message) {
    const messages = this.getTranscript(tabId);
    const entry = {
      id: message.id || `msg_${crypto.randomBytes(5).toString('hex')}`,
      createdAt: message.createdAt || new Date().toISOString(),
      ...message,
    };
    messages.push(entry);
    this.saveTranscript(tabId, messages);
    return entry;
  }

  updateMessage(tabId, messageId, updater) {
    const messages = this.getTranscript(tabId);
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    const next = typeof updater === 'function' ? updater(messages[idx]) : { ...messages[idx], ...updater };
    messages[idx] = next;
    this.saveTranscript(tabId, messages);
    return next;
  }
}
