import { resolveLanguage, t } from './i18n.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { extractNextStepSuggestions } from './suggestions.js';

const PROVIDER_META = {
  claude: { name: 'Claude', cli: 'Claude Code', short: 'C', shortcut: '⌘1' },
  gemini: { name: 'Gemini', cli: 'Antigravity CLI', short: 'G', shortcut: '⌘2' },
  codex: { name: 'Codex', cli: 'Codex', short: 'X', shortcut: '⌘3' },
  custom: { name: '自定义 AI', short: 'A', shortcut: '⌘4' },
};

const CUSTOM_MODEL_PRESETS = {
  ollama: { label: 'Ollama · Llama 3.3', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.3' },
  lmstudio: { label: 'LM Studio (本地)', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model' },
  deepseek: { label: 'DeepSeek Chat', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  grok: { label: 'xAI Grok 3', baseUrl: 'https://api.x.ai/v1', model: 'grok-3' },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  kimi: { label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  openai: { label: 'OpenAI GPT-4.1', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  other: { label: '', baseUrl: '', model: '' },
};

const MACHINE_META = {
  studio: { name: 'Studio', fullName: 'Mac Studio', short: 'S', shortcut: '⌘1' },
  mini: { name: 'Mini', fullName: 'Mac Mini', short: 'M', shortcut: '⌘2' },
  macbook: { name: 'MacBook', fullName: 'MacBook Pro（本机）', short: '本', shortcut: '⌘3' },
};

const app = {
  localMachine: 'studio',
  availableMachines: ['studio', 'mini'],
  models: { claude: [], gemini: [], codex: [], custom: [] },
  cliModelLists: new Map(),
  state: null,
  quotas: {},
  catalog: { studio: [], mini: [], macbook: [], accAssignments: [] },
  running: {}, // tabId -> { runId, pendingApprovals }
  externalRunning: new Set(), // 外部/后台正在活跃写入的 tabId
  queues: new Map(), // tabId -> QueueItem[]
  unreadDone: new Set(), // 完成任务待用户查看的 tabId（显示绿点）
  focusedColumn: null, // 当前用户正在交互的栏（provider 或 machine）
  transcripts: new Map(), // tabId -> Message[]
  approvals: new Map(), // tabId -> Approval[]
  drafts: new Map(), // tabId -> string
  pendingUploads: new Map(), // tabId -> Upload[]
  pendingReply: new Map(), // tabId -> { messageId, role, excerpt }
  mobileColumn: 'claude',
  eventSource: null,
  dragTabId: null,
  dragProvider: null,
  dragColumnKey: null,
  newTabMachine: 'studio',
  newTabMode: 'project',
  authMachine: 'studio',
  authStatus: {},
  authPollTimer: null,
  activeAuthFlowId: null,
  laterItems: [],
  laterFilter: 'pending',
  suggestionCache: new Map(), // tabId -> { key, items }
  scrollPositions: new Map(), // tabId -> { scrollTop, atBottom }
  imeComposingColumns: new Set(), // 正在使用中文/IME 拼字组合的栏位，禁止销毁重建 textarea
  pendingComposerRender: new Set(), // 拼字期间延后的 renderComposer 请求
  streamRenderTimers: new Map(), // tabId -> { timer, msg } 流式 Markdown 节流队列
  networkState: 'online', // 'online' | 'weak' | 'offline' | 'local-offline'
  networkLatencyMs: null,
  topApprovalTabId: null, // 顶栏红审批按钮下方展开的快捷放行浮窗对应的 tabId
  topApprovalAnchorBtn: null,
  submittingApprovals: new Set(), // 正在提交审批决定的 approvalId，防止重绘后重复点击
};

const els = {
  hostBadge: document.getElementById('host-badge'),
  hostSwitcherPopover: document.getElementById('host-switcher-popover'),
  versionBadge: document.getElementById('version-badge'),
  updatePill: document.getElementById('update-pill'),
  viewModeSeg: document.getElementById('view-mode-seg'),
  hiddenRestoreBar: document.getElementById('hidden-restore-bar'),
  approvalBanner: document.getElementById('approval-banner'),
  approvalTopPopover: document.getElementById('approval-top-popover'),
  machineStatusBar: document.getElementById('machine-status-bar'),
  networkStatusPill: document.getElementById('network-status-pill'),
  columnsContainer: document.getElementById('columns-container'),
  mobileSwitcher: document.getElementById('mobile-switcher'),
  btnAuth: document.getElementById('btn-auth'),
  btnStats: document.getElementById('btn-stats'),
  modalStats: document.getElementById('modal-stats'),
  statsDatetime: document.getElementById('stats-datetime'),
  statsRangeSeg: document.getElementById('stats-range-seg'),
  statsBody: document.getElementById('stats-body'),
  btnExportStatsImg: document.getElementById('btn-export-stats-img'),
  btnCloseStats: document.getElementById('btn-close-stats'),
  btnLater: document.getElementById('btn-later'),
  laterCountBadge: document.getElementById('later-count-badge'),
  laterDrawer: document.getElementById('later-drawer'),
  laterDrawerBadge: document.getElementById('later-drawer-badge'),
  laterFilterSeg: document.getElementById('later-filter-seg'),
  btnCloseLater: document.getElementById('btn-close-later'),
  formLaterAdd: document.getElementById('form-later-add'),
  laterAddInput: document.getElementById('later-add-input'),
  laterPrefixPreset: document.getElementById('later-prefix-preset'),
  laterPrefixCustom: document.getElementById('later-prefix-custom'),
  laterList: document.getElementById('later-list'),
  btnSettings: document.getElementById('btn-settings'),
  modalSettings: document.getElementById('modal-settings'),
  formSettings: document.getElementById('form-settings'),
  settingsCliList: document.getElementById('settings-cli-list'),
  settingsLanguage: document.getElementById('settings-language'),
  settingsTimezone: document.getElementById('settings-timezone'),
  settingsProjectRoots: document.getElementById('settings-project-roots'),
  settingsAccessToken: document.getElementById('settings-access-token'),
  settingsClearAccessToken: document.getElementById('settings-clear-access-token'),
  settingsAccessTokenClearWrap: document.getElementById('settings-access-token-clear-wrap'),
  settingsAcc: document.getElementById('settings-acc'),
  modalUnlock: document.getElementById('modal-unlock'),
  formUnlock: document.getElementById('form-unlock'),
  unlockTokenInput: document.getElementById('unlock-token-input'),
  unlockError: document.getElementById('unlock-error'),
  settingsCustomList: document.getElementById('settings-custom-list'),
  customPreset: document.getElementById('custom-preset'),
  customLabel: document.getElementById('custom-label'),
  customBaseUrl: document.getElementById('custom-baseurl'),
  customModel: document.getElementById('custom-model'),
  customApiKey: document.getElementById('custom-apikey'),
  btnAddCustomModel: document.getElementById('btn-add-custom-model'),
  btnOpenCustomCol: document.getElementById('btn-open-custom-col'),
  settingsMachinesList: document.getElementById('settings-machines-list'),
  machineNameInput: document.getElementById('machine-name'),
  machineSshHostInput: document.getElementById('machine-ssh-host'),
  btnTestNewMachine: document.getElementById('btn-test-new-machine'),
  btnAddMachine: document.getElementById('btn-add-machine'),
  settingsTabs: document.getElementById('settings-tabs'),
  columnPickerPopover: document.getElementById('column-picker-popover'),
  btnResetLayout: document.getElementById('btn-reset-layout'),
  btnRefreshQuotas: document.getElementById('btn-refresh-quotas'),
  btnTheme: document.getElementById('btn-theme'),
  modalNewTab: document.getElementById('modal-new-tab'),
  modalAuth: document.getElementById('modal-auth'),
  authMachineSeg: document.getElementById('auth-machine-seg'),
  btnAuthRefresh: document.getElementById('btn-auth-refresh'),
  authCards: document.getElementById('auth-cards'),
  authFlowBox: document.getElementById('auth-flow-box'),
  formNewTab: document.getElementById('form-new-tab'),
  newTabProvider: document.getElementById('new-tab-provider'),
  newTabProviderRow: document.getElementById('new-tab-provider-row'),
  newTabProviderSeg: document.getElementById('new-tab-provider-seg'),
  newTabModeSeg: document.getElementById('new-tab-mode-seg'),
  newTabChatHint: document.getElementById('new-tab-chat-hint'),
  newTabMachineRow: document.getElementById('new-tab-machine-row'),
  newTabMachineSeg: document.getElementById('new-tab-machine-seg'),
  newTabProjectRow: document.getElementById('new-tab-project-row'),
  newTabProjectSelect: document.getElementById('new-tab-project-select'),
  newTabPathPreview: document.getElementById('new-tab-path-preview'),
  newTabSessionRow: document.getElementById('new-tab-session-row'),
  btnEditCustomPath: document.getElementById('btn-edit-custom-path'),
  newTabAdvanced: document.getElementById('new-tab-advanced'),
  btnToggleQuickProject: document.getElementById('btn-toggle-quick-project'),
  quickProjectBox: document.getElementById('quick-project-box'),
  quickProjectTitle: document.getElementById('quick-project-title'),
  quickProjectName: document.getElementById('quick-project-name'),
  quickProjectPreview: document.getElementById('quick-project-preview'),
  btnCancelQuickProject: document.getElementById('btn-cancel-quick-project'),
  btnCreateQuickProject: document.getElementById('btn-create-quick-project'),
  newTabPath: document.getElementById('new-tab-path'),
  newTabTitle: document.getElementById('new-tab-title'),
  newTabModel: document.getElementById('new-tab-model'),
  newTabSessionSelect: document.getElementById('new-tab-session-select'),
  newTabSession: document.getElementById('new-tab-session'),
  closedPopover: document.getElementById('closed-popover'),
  appearancePopover: document.getElementById('appearance-popover'),
  themeSeg: document.getElementById('theme-seg'),
  fontsizeSeg: document.getElementById('fontsize-seg'),
  fontfamilySeg: document.getElementById('fontfamily-seg'),
  forwardMenu: document.getElementById('forward-menu'),
  tabContextMenu: document.getElementById('tab-context-menu'),
  modalTabProps: document.getElementById('modal-tab-props'),
  formTabProps: document.getElementById('form-tab-props'),
  tabPropsTitle: document.getElementById('tab-props-title'),
  tabPropsModel: document.getElementById('tab-props-model'),
  tabPropsGrid: document.getElementById('tab-props-grid'),
  tabPropsPath: document.getElementById('tab-props-path'),
  btnCopyPropsPath: document.getElementById('btn-copy-props-path'),
  tabPropsSession: document.getElementById('tab-props-session'),
  btnCopyPropsSession: document.getElementById('btn-copy-props-session'),
  lightbox: document.getElementById('image-lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxCaption: document.getElementById('lightbox-caption'),
  lightboxStage: document.getElementById('lightbox-stage'),
  lightboxCopy: document.getElementById('lightbox-copy'),
  lightboxSave: document.getElementById('lightbox-save'),
  lightboxZoomIn: document.getElementById('lightbox-zoom-in'),
  lightboxZoomOut: document.getElementById('lightbox-zoom-out'),
  lightboxZoomReset: document.getElementById('lightbox-zoom-reset'),
  lightboxClose: document.getElementById('lightbox-close'),
  modalFilePreview: document.getElementById('modal-file-preview'),
  filePreviewMachine: document.getElementById('file-preview-machine'),
  filePreviewTitle: document.getElementById('file-preview-title'),
  filePreviewPath: document.getElementById('file-preview-path'),
  filePreviewBody: document.getElementById('file-preview-body'),
  btnFilePreviewCopy: document.getElementById('btn-file-preview-copy'),
  btnFilePreviewDownload: document.getElementById('btn-file-preview-download'),
  btnFilePreviewClose: document.getElementById('btn-file-preview-close'),
  toastRoot: document.getElementById('toast-root'),
};

function showUnlockModal(message = '') {
  if (!els.modalUnlock) return;
  if (els.unlockError) {
    els.unlockError.textContent = message || '';
    els.unlockError.classList.toggle('hidden', !message);
  }
  els.modalUnlock.classList.remove('hidden');
  setTimeout(() => els.unlockTokenInput?.focus(), 30);
}

if (els.formUnlock) {
  els.formUnlock.onsubmit = async (e) => {
    e.preventDefault();
    const token = (els.unlockTokenInput?.value || '').trim();
    if (!token) return;
    try {
      const res = await fetch('/api/auth/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showUnlockModal(data.error || '访问口令不正确');
        return;
      }
      if (els.unlockTokenInput) els.unlockTokenInput.value = '';
      els.modalUnlock?.classList.add('hidden');
      if (!app.state) {
        await init();
      } else {
        connectSse();
      }
      showToast('已解锁工作台');
    } catch (err) {
      showUnlockModal(err.message || '解锁失败，请重试');
    }
  };
}

const DRAFTS_STORAGE_KEY = 'trio.drafts.v1';

function loadSavedDrafts() {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_STORAGE_KEY) || '{}');
    if (raw && typeof raw === 'object') {
      for (const [tid, txt] of Object.entries(raw)) {
        if (typeof txt === 'string' && txt) app.drafts.set(tid, txt);
      }
    }
  } catch {}
}

function persistDrafts() {
  try {
    const obj = {};
    for (const [tid, txt] of app.drafts.entries()) {
      if (txt) obj[tid] = String(txt).slice(0, 20_000);
    }
    localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(obj));
  } catch {}
}

function isLocalBrowserHost() {
  const h = window.location?.hostname || '';
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function renderNetworkStatusPill() {
  const pill = els.networkStatusPill;
  if (!pill) return;
  const st = app.networkState || 'online';
  if (st === 'online') {
    pill.classList.add('hidden');
    pill.innerHTML = '';
    return;
  }
  const isEn = getActiveLang() === 'en';
  pill.className = `network-status-pill is-${st}`;
  if (st === 'offline') {
    pill.title = isEn
      ? 'Cannot reach the TrioFlex server. Your drafts and loaded history stay safe locally; auto-reconnecting when network returns.'
      : '当前无法连接到 TrioFlex 服务（请检查网络或 Tailscale）。草稿与已加载历史已保留，网络恢复后会自动重连。';
    pill.innerHTML = `<span>🔴 ${isEn ? 'Offline · Server unreachable' : '已离线 · 连不上服务'}</span><button type="button" class="net-retry-btn" data-net-retry>${isEn ? 'Retry' : '重试'}</button>`;
  } else if (st === 'weak') {
    const msText = app.networkLatencyMs ? ` (${app.networkLatencyMs}ms)` : '';
    pill.title = isEn
      ? 'Slow or unstable connection to server. Drafts are saved locally.'
      : '当前网络较慢或正在重连，草稿已自动保存在本地。';
    pill.innerHTML = `<span>🟡 ${isEn ? `Weak network${msText}` : `弱网 / 重连中${msText}`}</span><button type="button" class="net-retry-btn" data-net-retry>${isEn ? 'Retry' : '重试'}</button>`;
  } else if (st === 'local-offline') {
    pill.title = isEn
      ? 'Local server is running with no internet. Cloud AIs are paused, while local Ollama models and history remain usable.'
      : '本机服务在线但无外网：云端 AI 暂停，本地 Ollama 模型与历史记录仍可正常使用。';
    pill.innerHTML = `<span>✈️ ${isEn ? 'Local Offline · Ollama & history ready' : '本机离线 · 本地模型与历史可用'}</span>`;
  }
  const retryBtn = pill.querySelector('[data-net-retry]');
  if (retryBtn) {
    retryBtn.onclick = () => {
      probeServerHealth({ manual: true });
      if (!app.eventSource || app.eventSource.readyState === EventSource.CLOSED) {
        connectSse();
      }
    };
  }
}

function setNetworkState(nextState, { latencyMs = null, announceRecovery = true } = {}) {
  const prev = app.networkState;
  app.networkState = nextState;
  app.networkLatencyMs = latencyMs;
  renderNetworkStatusPill();
  if (announceRecovery && prev === 'offline' && (nextState === 'online' || nextState === 'local-offline')) {
    const isEn = getActiveLang() === 'en';
    showToast(isEn ? 'Back online — reconnected to TrioFlex' : '网络已恢复，已重新连接到服务');
    loadActiveTabTranscripts();
  }
}

let healthProbeInFlight = false;
async function probeServerHealth({ manual = false } = {}) {
  if (healthProbeInFlight) return;
  healthProbeInFlight = true;
  const started = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await fetch('/api/health', { cache: 'no-store', signal: ac.signal });
    const ms = Math.round(performance.now() - started);
    if (!res.ok) {
      setNetworkState('offline');
      return;
    }
    if (navigator.onLine === false && isLocalBrowserHost()) {
      setNetworkState('local-offline', { latencyMs: ms });
    } else if (ms > 1800) {
      setNetworkState('weak', { latencyMs: ms });
    } else {
      setNetworkState('online', { latencyMs: ms });
      if (manual) {
        showToast(getActiveLang() === 'en' ? `Connection healthy (${ms}ms)` : `连接正常（延迟 ${ms}ms）`);
      }
    }
  } catch {
    setNetworkState('offline');
    if (manual) {
      showToast(
        getActiveLang() === 'en'
          ? 'Still offline — check Wi-Fi or Tailscale'
          : '仍未连通服务，请检查网络或 Tailscale',
      );
    }
  } finally {
    clearTimeout(timer);
    healthProbeInFlight = false;
  }
}

async function api(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
  } catch {
    setNetworkState('offline', { announceRecovery: false });
    const isEn = getActiveLang() === 'en';
    throw new Error(
      isEn
        ? 'Cannot reach TrioFlex server — check your network or Tailscale connection'
        : '无法连接到 TrioFlex 服务，请检查网络或 Tailscale 连接',
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data?.authRequired) {
      showUnlockModal();
      const err = new Error(data.error || '需要输入访问口令');
      err.authRequired = true;
      throw err;
    }
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function showToast(text) {
  const div = document.createElement('div');
  div.className = 'toast';
  div.textContent = text;
  els.toastRoot.appendChild(div);
  setTimeout(() => div.remove(), 2600);
}

async function copyText(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  // 兼容 http://mini:3456 非 HTTPS 环境及 WKWebView
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function isMachineView() {
  return app.state?.viewMode === 'machine';
}

function getCustomDisplayName() {
  const customModels = app.models?.custom || [];
  const fallback = getActiveLang() === 'en' ? 'Custom AI' : '自定义 AI';
  if (!customModels.length) return fallback;
  const activeId = app.state?.activeTabs?.custom;
  const activeTab = (app.state?.tabs?.custom || []).find((t) => t.id === activeId);
  if (activeTab?.model) {
    const matched = customModels.find((m) => m.id === activeTab.model);
    if (matched?.label) return matched.label;
  }
  return customModels[0]?.label || fallback;
}

function getColMeta(colKey) {
  if (isMachineView()) {
    const m = MACHINE_META[colKey] || { name: colKey, fullName: colKey, shortcut: '' };
    return { name: m.name, fullName: m.fullName, shortcut: m.shortcut, themeClass: `machine-${colKey}` };
  }
  if (colKey === 'custom') {
    const name = getCustomDisplayName();
    const short = (name.trim()[0] || 'A').toUpperCase();
    return { name, fullName: name, short, shortcut: '⌘4', themeClass: 'provider-custom' };
  }
  const p = PROVIDER_META[colKey] || { name: colKey, shortcut: '' };
  return { name: p.name, fullName: p.name, shortcut: p.shortcut, themeClass: `provider-${colKey}` };
}

function getColumnOrder() {
  if (isMachineView()) {
    const raw = app.state?.machineColumnOrder || ['studio', 'mini', 'macbook'];
    const allowed = new Set(app.availableMachines || ['studio', 'mini']);
    // 如果历史数据中已有其他机器的 Tab，也一并展示以免藏起来
    for (const p of ['claude', 'gemini', 'codex']) {
      for (const t of app.state?.tabs?.[p] || []) {
        if (t?.machine) allowed.add(t.machine);
      }
    }
    const filtered = raw.filter((m) => allowed.has(m));
    for (const m of allowed) {
      if (!filtered.includes(m)) filtered.push(m);
    }
    return filtered.length ? filtered : ['studio', 'mini'];
  }
  return app.state?.columnOrder || ['claude', 'gemini', 'codex'];
}

function getColumnWidths() {
  if (isMachineView()) {
    const order = getColumnOrder();
    const saved = app.state?.machineWidths;
    if (Array.isArray(saved) && saved.length === order.length) return saved;
    const eq = Number((100 / order.length).toFixed(2));
    return order.map(() => eq);
  }
  return app.state?.widths || [33.33, 33.34, 33.33];
}

function getHiddenColumns() {
  if (isMachineView()) {
    return app.state?.machineHiddenColumns || [];
  }
  return app.state?.hiddenColumns || [];
}

function getMaximizedColumn() {
  if (isMachineView()) {
    return app.state?.machineMaximizedColumn || null;
  }
  return app.state?.maximizedColumn || null;
}

function getVisibleColumns() {
  const order = getColumnOrder();
  const maxCol = getMaximizedColumn();
  if (maxCol && order.includes(maxCol)) {
    return [maxCol];
  }
  const hidden = new Set(getHiddenColumns());
  return order.filter((k) => !hidden.has(k));
}

function getColumnKeyForTab(tab) {
  if (!tab) return null;
  return isMachineView() ? tab.machine : tab.provider;
}

function getTabsForColumn(colKey) {
  if (!app.state) return [];
  if (!isMachineView()) {
    return app.state.tabs?.[colKey] || [];
  }
  const providerOrder = app.state.columnOrder || ['claude', 'gemini', 'codex'];
  const list = [];
  for (const p of providerOrder) {
    for (const t of app.state.tabs?.[p] || []) {
      if (t.machine === colKey) list.push(t);
    }
  }
  const savedOrder = app.state.machineTabOrder?.[colKey];
  if (!Array.isArray(savedOrder) || !savedOrder.length) {
    return list;
  }
  const map = new Map(list.map((t) => [t.id, t]));
  const ordered = [];
  for (const id of savedOrder) {
    if (map.has(id)) {
      ordered.push(map.get(id));
      map.delete(id);
    }
  }
  for (const rest of map.values()) {
    ordered.push(rest);
  }
  return ordered;
}

function loadLocalActiveMap(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLocalActiveMap(storageKey, map) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map || {}));
  } catch {}
}

function getActiveTabId(colKey) {
  if (!app.state) return null;
  const tabs = getTabsForColumn(colKey);
  if (!tabs.length) return null;
  const storageKey = isMachineView() ? 'trio.localActiveMachineTabs' : 'trio.localActiveTabs';
  const localMap = loadLocalActiveMap(storageKey);
  const localSaved = localMap?.[colKey];
  if (localSaved && tabs.some((t) => t.id === localSaved)) return localSaved;
  const serverSaved = isMachineView()
    ? app.state.activeMachineTabs?.[colKey]
    : app.state.activeTabs?.[colKey];
  if (serverSaved && tabs.some((t) => t.id === serverSaved)) return serverSaved;
  return tabs[0]?.id || null;
}

function getActiveTab(colKey) {
  const id = getActiveTabId(colKey);
  if (!id) return null;
  return getTabsForColumn(colKey).find((t) => t.id === id) || null;
}

function setActiveTabForColumn(colKey, tabId) {
  // 当前选中 Tab 仅保存在本设备浏览器本地，避免手机和电脑互相抢屏幕
  const storageKey = isMachineView() ? 'trio.localActiveMachineTabs' : 'trio.localActiveTabs';
  const localMap = loadLocalActiveMap(storageKey);
  localMap[colKey] = tabId;
  saveLocalActiveMap(storageKey, localMap);
}

function clearUnreadDone(tabId) {
  if (!tabId || !app.unreadDone.has(tabId)) return;
  app.unreadDone.delete(tabId);
  const found = findTabLocal(tabId);
  if (found) renderColumnHeaderAndTabs(getColumnKeyForTab(found.tab));
  updateLaterBadge();
}

function applyTheme(theme) {
  const val = theme || 'auto';
  document.documentElement.dataset.theme = val;
  els.themeSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeVal === val);
  });
}

function applyFontSize(size) {
  const valid = ['sm', 'md', 'lg', 'xl'].includes(size) ? size : 'md';
  document.documentElement.dataset.fontSize = valid;
  try {
    localStorage.setItem('trio.fontSize', valid);
  } catch {}
  els.fontsizeSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.fontVal === valid);
  });
}

function getSavedLocalFontSize() {
  try {
    const v = localStorage.getItem('trio.fontSize');
    if (['sm', 'md', 'lg', 'xl'].includes(v)) return v;
  } catch {}
  return null;
}

function applyFontFamily(family) {
  const valid = ['sans', 'serif', 'mono'].includes(family) ? family : 'sans';
  document.documentElement.dataset.fontFamily = valid;
  try {
    localStorage.setItem('trio.fontFamily', valid);
  } catch {}
  els.fontfamilySeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.fontfamilyVal === valid);
  });
}

function getSavedLocalFontFamily() {
  try {
    const v = localStorage.getItem('trio.fontFamily');
    if (['sans', 'serif', 'mono'].includes(v)) return v;
  } catch {}
  return null;
}

function syncMachineCatalogFromServer(machines = []) {
  if (!Array.isArray(machines) || !machines.length) return;
  app.machines = machines;
  for (const m of machines) {
    if (!m?.id) continue;
    MACHINE_META[m.id] = {
      name: m.name || m.id,
      fullName: m.fullName || m.name || m.id,
      short: m.short || m.id[0].toUpperCase(),
      shortcut: MACHINE_META[m.id]?.shortcut || '',
    };
  }
}

function isRemoteVersionNewer(remote, current) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^[vV]/, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const r = parse(remote);
  const c = parse(current);
  const len = Math.max(r.length, c.length);
  for (let i = 0; i < len; i++) {
    const rv = r[i] || 0;
    const cv = c[i] || 0;
    if (rv !== cv) return rv > cv;
  }
  return false;
}

async function checkWebUpdateNotice(currentVersion) {
  if (!els.updatePill || !currentVersion) return;
  const cacheKey = 'trio.updateCheck.v1';
  const ttlMs = 6 * 60 * 60 * 1000;
  let manifest = null;
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
    if (cached && cached.ts && Date.now() - cached.ts < ttlMs && cached.data) {
      manifest = cached.data;
    }
  } catch {}
  if (!manifest) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch('https://trioflex.dev/update.json', {
        cache: 'no-cache',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return;
      manifest = await res.json();
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data: manifest }));
      } catch {}
    } catch {
      return;
    }
  }
  const notifyVer = manifest?.notifyVersion;
  if (!notifyVer || !isRemoteVersionNewer(notifyVer, currentVersion)) return;
  const targetUrl = String(manifest.releaseUrl || manifest.downloadUrl || 'https://github.com/gaoshaoxing/trioflex/releases/latest');
  if (!/^https:\/\//i.test(targetUrl)) return;
  const isEn = getActiveLang() === 'en';
  const notes = isEn ? (manifest.notesEn || manifest.notesZh || '') : (manifest.notesZh || manifest.notesEn || '');
  els.updatePill.href = targetUrl;
  els.updatePill.textContent = isEn ? `Update v${notifyVer} ↗` : `新版 v${notifyVer} ↗`;
  els.updatePill.title = notes || (isEn ? `TrioFlex v${notifyVer} is available` : `发现新版本 TrioFlex v${notifyVer}`);
  els.updatePill.classList.remove('hidden');
}

function syncMachineSegments() {
  const machines =
    Array.isArray(app.machines) && app.machines.length
      ? app.machines
      : (app.availableMachines || ['studio', 'mini']).map((id) => ({
          id,
          name: MACHINE_META[id]?.name || id,
          isLocal: id === app.localMachine,
        }));

  const labelFor = (m) => (m.isLocal ? `${m.name}（本机）` : m.name);

  const rebuildSeg = (seg, onPick, activeId) => {
    if (!seg) return;
    // 机器数量 ≥ 5 时自动切为下拉选择框，避免横向按钮挤爆弹窗
    if (machines.length >= 5) {
      seg.innerHTML = `<select class="machine-select-fallback">${machines
        .map(
          (m) =>
            `<option value="${escapeHtml(m.id)}"${m.id === activeId ? ' selected' : ''}>${escapeHtml(labelFor(m))}</option>`,
        )
        .join('')}</select>`;
      const sel = seg.querySelector('select');
      if (sel) sel.onchange = (e) => onPick(e.target.value);
      return;
    }
    seg.innerHTML = machines
      .map(
        (m) =>
          `<button type="button" data-machine="${escapeHtml(m.id)}" class="seg-btn${m.id === activeId ? ' active' : ''}">${escapeHtml(labelFor(m))}</button>`,
      )
      .join('');
    seg.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.onclick = () => onPick(btn.dataset.machine);
    });
  };

  rebuildSeg(
    els.newTabMachineSeg,
    (m) => {
      app.newTabMachine = m;
      renderNewTabMachineSeg();
      populateNewTabModels(els.newTabProvider.value);
      if (app.newTabMode === 'project') {
        populateNewTabProjects(els.newTabProvider.value, app.newTabMachine);
        updateQuickProjectPreview();
        loadNewTabSessionOptions();
      }
    },
    app.newTabMachine,
  );

  rebuildSeg(
    els.authMachineSeg,
    (m) => {
      app.authMachine = m;
      renderAuthMachineSeg();
      refreshAuthStatus(m);
    },
    app.authMachine,
  );
}

function getActiveLang() {
  if (app.config?.language) {
    return resolveLanguage(app.config.language);
  }
  return 'en';
}

function tr(key, vars = null) {
  return t(getActiveLang(), key, vars);
}

function applyI18n() {
  const lang = getActiveLang();
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(lang, key);
  });
  if (els.hostBadge && app.localMachine) {
    els.hostBadge.textContent =
      app.localMachine === 'macbook'
        ? tr('host.localMacbook')
        : tr('host.remote', { machine: app.localMachine });
  }
  if (els.btnResetLayout) {
    const n = getColumnOrder().length;
    els.btnResetLayout.textContent = n === 2 ? tr('nav.twoPanels') : tr('nav.threePanels');
  }
  if (els.laterAddInput) {
    els.laterAddInput.placeholder =
      lang === 'en'
        ? 'Jot down a follow-up or review reminder… (⌘Enter to save)'
        : '随手记一条待办或复查提醒…（⌘Enter 保存）';
  }
  if (els.laterPrefixCustom) {
    els.laterPrefixCustom.placeholder =
      lang === 'en' ? 'Enter a custom lead-in prompt…' : '输入你想加在前面的自定义引导语…';
  }
  if (!els.laterDrawer?.classList.contains('hidden')) {
    renderLaterDrawer();
  }
  renderNetworkStatusPill();
}

function normalizeServerUrlInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  return s.replace(/\/+$/, '');
}

function switchServerTarget({ key, url }) {
  const nativeHandler = window.webkit?.messageHandlers?.trioflexSwitchServer;
  if (nativeHandler) {
    if (key === 'custom') {
      nativeHandler.postMessage({ action: 'custom' });
    } else {
      nativeHandler.postMessage({ url });
    }
    return;
  }

  // 兼容尚未重新编译的旧版 TrioFlex.app（通过其内置 trio-action:// 协议更新地址与窗口标题）
  const isNativeWebView = Boolean(window.webkit?.messageHandlers) || /TrioFlex/i.test(navigator.userAgent);
  if (isNativeWebView) {
    if (key === 'studio') {
      window.location.href = 'trio-action://switch-studio';
      return;
    }
    if (key === 'mini') {
      window.location.href = 'trio-action://switch-mini';
      return;
    }
    if (key === 'custom') {
      window.location.href = 'trio-action://custom';
      return;
    }
    if (url) {
      window.location.href = url;
      return;
    }
  }

  if (key === 'custom') {
    const current = window.location.origin || 'http://127.0.0.1:3456';
    const raw = window.prompt('输入 TrioFlex 服务器地址（例如 http://studio:3456 或 http://127.0.0.1:3456）：', current);
    if (!raw) return;
    const norm = normalizeServerUrlInput(raw);
    if (norm) window.location.href = norm;
    return;
  }

  if (url) {
    window.location.href = url;
  }
}

function toggleHostSwitcherPopover(anchorEl) {
  const pop = els.hostSwitcherPopover;
  if (!pop || !anchorEl) return;
  const isHidden = pop.classList.contains('hidden');
  if (!isHidden) {
    pop.classList.add('hidden');
    return;
  }

  els.appearancePopover?.classList.add('hidden');
  els.closedPopover?.classList.add('hidden');
  els.forwardMenu?.classList.add('hidden');
  els.tabContextMenu?.classList.add('hidden');

  const curHost = (window.location.hostname || '').toLowerCase();
  const port = window.location.port || '3456';
  const isLocalHost = curHost === '127.0.0.1' || curHost === 'localhost' || curHost === '::1';
  const targets = [
    {
      key: 'local',
      label: '本机 (MacBook)',
      sub: `127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}`,
      dotClass: 'machine-macbook',
      active: isLocalHost || app.localMachine === 'macbook',
    },
    {
      key: 'studio',
      label: 'Mac Studio',
      sub: `studio:${port}`,
      url: `http://studio:${port}`,
      dotClass: 'machine-studio',
      active: !isLocalHost && (curHost === 'studio' || app.localMachine === 'studio'),
    },
    {
      key: 'mini',
      label: 'Mac mini',
      sub: `mini:${port}`,
      url: `http://mini:${port}`,
      dotClass: 'machine-mini',
      active: !isLocalHost && (curHost === 'mini' || app.localMachine === 'mini'),
    },
  ];

  pop.innerHTML = `
    <div class="popover-title">切换连接的 TrioFlex 服务</div>
    ${targets
      .map(
        (t) => `<button type="button" class="popover-item ${t.dotClass}" data-switch-host="${t.key}" data-switch-url="${escapeHtml(t.url)}">
        <span class="host-switcher-item-main">
          <span class="provider-badge"></span>
          <span><strong>${escapeHtml(t.label)}</strong> <span class="host-switcher-sub">${escapeHtml(t.sub)}</span></span>
        </span>
        ${t.active ? '<span class="host-switcher-check">✓</span>' : ''}
      </button>`,
      )
      .join('')}
    <div class="popover-divider"></div>
    <button type="button" class="popover-item" data-switch-host="custom">
      <span>自定义服务器地址…</span>
      <span style="font-size:11px;color:var(--text-muted)">⌘,</span>
    </button>
  `;

  pop.querySelectorAll('[data-switch-host]').forEach((btn) => {
    btn.onclick = () => {
      pop.classList.add('hidden');
      switchServerTarget({
        key: btn.dataset.switchHost,
        url: btn.dataset.switchUrl || '',
      });
    };
  });

  const rect = anchorEl.getBoundingClientRect();
  pop.classList.remove('hidden');
  const popW = 245;
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - popW - 8, rect.left))}px`;
  pop.style.top = `${rect.bottom + 6}px`;
}

async function init() {
  loadSavedDrafts();
  const boot = await api('/api/bootstrap');
  app.localMachine = boot.localMachine;
  app.availableMachines = boot.availableMachines || (boot.localMachine === 'macbook' ? ['studio', 'mini', 'macbook'] : ['studio', 'mini']);
  syncMachineCatalogFromServer(boot.machines);
  app.models = boot.models;
  app.state = boot.state;
  app.laterItems = Array.isArray(boot.laterItems) ? boot.laterItems : [];
  app.running = boot.running || {};
  app.externalRunning = new Set(boot.externalRunning || []);
  app.version = boot.version || null;
  app.config = boot.config || null;
  app.cliStatus = boot.cliStatus || null;
  els.hostBadge.textContent =
    boot.localMachine === 'macbook' ? '服务在本机 (MacBook)' : `服务在 ${boot.localMachine}`;
  if (els.versionBadge && boot.version?.label) {
    els.versionBadge.textContent = boot.version.label;
    const tipLines = [
      `版本：${boot.version.label}${boot.version.branch ? `（分支 ${boot.version.branch}）` : ''}`,
      boot.version.committedAt ? `提交时间：${boot.version.committedAt}（卡尔加里）` : '',
      boot.version.startedAt ? `服务启动：${boot.version.startedAt}（卡尔加里）` : '',
      '点击复制版本信息',
    ].filter(Boolean);
    els.versionBadge.title = tipLines.join('\n');
    els.versionBadge.classList.remove('hidden');
    els.versionBadge.onclick = async () => {
      const ok = await copyText(
        `${boot.version.label}${boot.version.committedAt ? ` (${boot.version.committedAt})` : ''}`,
      );
      showToast(ok ? `已复制版本：${boot.version.label}` : '复制失败');
    };
  }
  if (boot.version?.app) {
    checkWebUpdateNotice(boot.version.app);
  }
  syncMachineSegments();
  applyTheme(app.state.theme);
  applyFontSize(getSavedLocalFontSize() || app.state.fontSize || 'md');
  applyFontFamily(getSavedLocalFontFamily() || 'sans');
  applyI18n();

  // 首次零配置启动：如果本机只装了 1~2 家 CLI 且尚无任何项目 Tab，默认只展开已装好的 AI 栏，降低新用户门槛（随时可点顶栏「＋ 窗口」添加其他栏）
  const totalExistingTabs = ['claude', 'gemini', 'codex', 'custom'].reduce(
    (acc, p) => acc + ((app.state?.tabs?.[p] || []).length),
    0,
  );
  let onboardingApplied = false;
  try {
    onboardingApplied = Boolean(localStorage.getItem('trio.onboardingApplied'));
  } catch {}
  if (
    totalExistingTabs === 0 &&
    !app.config?.exists &&
    (app.state?.hiddenColumns || []).length === 0 &&
    !onboardingApplied &&
    app.cliStatus
  ) {
    const baseProviders = ['claude', 'gemini', 'codex'];
    const installed = baseProviders.filter((p) => app.cliStatus[p]?.installed);
    if (installed.length >= 1 && installed.length < baseProviders.length) {
      const toHide = baseProviders.filter((p) => !installed.includes(p));
      try {
        localStorage.setItem('trio.onboardingApplied', '1');
      } catch {}
      await patchLayout({ hiddenColumns: toHide });
    }
  }

  renderAll();
  updateLaterBadge();
  await loadActiveTabTranscripts();
  connectSse();

  // 后台异步加载项目目录与额度，不阻塞首屏
  refreshCatalog(false);
  refreshQuotas(false);
  if (!app._eventsBound) {
    app._eventsBound = true;
    bindGlobalEvents();
  }
}

async function refreshCatalog(force = false) {
  try {
    app.catalog = await api(`/api/projects${force ? '?refresh=1' : ''}`);
  } catch (err) {
    console.warn('加载项目列表失败:', err);
  }
}

async function refreshQuotas(force = false) {
  try {
    app.quotas = await api(`/api/quotas${force ? '?refresh=1' : ''}`);
    updateQuotaBadges();
    if (force) showToast('已刷新额度与项目列表');
  } catch (err) {
    console.warn('加载额度失败:', err);
  }
}

function updateQuotaBadges() {
  for (const p of ['claude', 'gemini', 'codex', 'custom']) {
    const el = document.querySelector(`[data-quota="${p}"]`);
    if (!el) continue;
    if (p === 'custom') {
      const cnt = (app.models?.custom || []).length;
      el.textContent = cnt > 0 ? `${cnt} 个模型` : '未配置模型';
      el.title = 'OpenAI 兼容 / Ollama 自定义 AI（在右上角「设置」管理）';
      continue;
    }
    const q = app.quotas?.[p];
    el.textContent = q?.summary || '加载中…';
    el.title = q?.detail || '';
  }
}

async function loadActiveTabTranscripts() {
  const ids = [...new Set(getColumnOrder().map((colKey) => getActiveTabId(colKey)).filter(Boolean))];
  await Promise.all(ids.map((id) => fetchTabMessages(id)));
}

async function fetchTabMessages(tabId) {
  if (!tabId) return;
  try {
    const data = await api(`/api/tabs/${tabId}/messages`);
    const msgs = data.messages || [];
    if (data.activeRun) {
      app.queues.set(tabId, data.activeRun.queue || []);
      if (data.activeRun.running !== false && data.activeRun.runId) {
        app.running[tabId] = {
          runId: data.activeRun.runId,
          pendingApprovals: (data.activeRun.approvals || []).length,
          startedAt: data.activeRun.startedAt || new Date().toISOString(),
          lastActivityAt: data.activeRun.lastActivityAt || data.activeRun.startedAt || new Date().toISOString(),
        };
        app.approvals.set(tabId, data.activeRun.approvals || []);
        const idx = msgs.findIndex((m) => m.id === data.activeRun.assistantMessageId);
        if (idx >= 0) {
          msgs[idx] = {
            ...msgs[idx],
            text: data.activeRun.text || msgs[idx].text || '',
            tools: data.activeRun.tools || msgs[idx].tools || [],
            status: 'running',
          };
        }
      } else {
        delete app.running[tabId];
        app.approvals.delete(tabId);
      }
    } else {
      delete app.running[tabId];
      app.approvals.delete(tabId);
      app.queues.delete(tabId);
    }
    app.transcripts.set(tabId, msgs);
    const colKey = getColumnKeyForTab(data.tab);
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderColumnChat(colKey, true);
      renderApprovalBar(colKey);
      renderComposer(colKey);
    }
    renderApprovalBanner();
  } catch (err) {
    console.warn('加载对话记录失败:', err);
  }
}

let sseConnectedOnce = false;
let lastHiddenAt = 0;

function connectSse() {
  if (app.eventSource) app.eventSource.close();
  const es = new EventSource('/api/events');
  app.eventSource = es;

  es.addEventListener('hello', (e) => {
    setNetworkState(navigator.onLine === false && isLocalBrowserHost() ? 'local-offline' : 'online');
    const data = JSON.parse(e.data);
    app.running = data.running || {};
    app.externalRunning = new Set(data.externalRunning || []);
    renderTabDots();
    if (sseConnectedOnce) {
      // 服务重启或 SSE 断线重连后，立即同步最新状态与所有激活 Tab 的消息/运行态，避免界面卡死在旧状态
      api('/api/bootstrap')
        .then((boot) => {
          app.state = boot.state;
          app.running = boot.running || {};
          app.externalRunning = new Set(boot.externalRunning || []);
          renderTabDots();
          return loadActiveTabTranscripts();
        })
        .catch(() => loadActiveTabTranscripts());
    }
    sseConnectedOnce = true;
  });

  es.addEventListener('external_activity', (e) => {
    const { tabId, active, completed, messages } = JSON.parse(e.data);
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (active) {
      app.externalRunning.add(tabId);
      app.unreadDone.delete(tabId);
    } else {
      app.externalRunning.delete(tabId);
      if (Array.isArray(messages) && messages.length > 0) {
        app.transcripts.set(tabId, messages);
        if (colKey && getActiveTabId(colKey) === tabId) {
          renderColumnChat(colKey, true);
        }
      }
      if (completed) {
        const isActivelyViewing =
          !document.hidden &&
          document.hasFocus() &&
          colKey &&
          app.focusedColumn === colKey &&
          getActiveTabId(colKey) === tabId &&
          getVisibleColumns().includes(colKey);
        if (!isActivelyViewing) {
          app.unreadDone.add(tabId);
        }
      }
    }
    renderTabDots();
  });

  es.addEventListener('state_changed', (e) => {
    const { state } = JSON.parse(e.data);
    app.state = state;
    applyTheme(state.theme);
    renderAll();
    loadActiveTabTranscripts();
  });

  es.addEventListener('tab_updated', (e) => {
    const { tab } = JSON.parse(e.data);
    const list = app.state.tabs[tab.provider];
    const idx = list.findIndex((t) => t.id === tab.id);
    if (idx >= 0) list[idx] = tab;
    const colKey = getColumnKeyForTab(tab);
    renderColumnHeaderAndTabs(colKey);
    if (getActiveTabId(colKey) === tab.id) {
      renderColumnMeta(colKey);
      updateProcessedMarkerDom(colKey, getTabBookmarkIds(tab));
    }
  });

  es.addEventListener('run_started', (e) => {
    const { tabId, runId, userMessage, assistantMessage } = JSON.parse(e.data);
    app.unreadDone.delete(tabId);
    const nowIso = new Date().toISOString();
    app.running[tabId] = { runId, pendingApprovals: 0, startedAt: nowIso, lastActivityAt: nowIso };
    const msgs = app.transcripts.get(tabId) || [];
    if (!msgs.some((m) => m.id === userMessage.id)) msgs.push(userMessage);
    if (!msgs.some((m) => m.id === assistantMessage.id)) msgs.push(assistantMessage);
    app.transcripts.set(tabId, msgs);
    renderTabDots();
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderColumnChat(colKey, 'force');
    }
  });

  es.addEventListener('text_delta', (e) => {
    const { tabId, messageId, delta, lastActivityAt } = JSON.parse(e.data);
    if (app.running[tabId]) {
      app.running[tabId].lastActivityAt = lastActivityAt || new Date().toISOString();
    }
    const msgs = app.transcripts.get(tabId);
    if (!msgs) return;
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg) return;
    msg.text = (msg.text || '') + delta;
    updateStreamingMessageDom(tabId, msg);
  });

  es.addEventListener('tool_update', (e) => {
    const { tabId, messageId, tools, lastActivityAt } = JSON.parse(e.data);
    if (app.running[tabId]) {
      app.running[tabId].lastActivityAt = lastActivityAt || new Date().toISOString();
    }
    const msgs = app.transcripts.get(tabId);
    if (!msgs) return;
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg) return;
    msg.tools = tools;
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderColumnChat(colKey, true);
    }
  });

  es.addEventListener('approval_request', (e) => {
    const { tabId, approval } = JSON.parse(e.data);
    const list = app.approvals.get(tabId) || [];
    if (!list.some((a) => a.approvalId === approval.approvalId)) {
      list.push(approval);
    }
    app.approvals.set(tabId, list);
    if (app.running[tabId]) app.running[tabId].pendingApprovals = list.length;
    renderTabDots();
    renderApprovalBanner();
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderApprovalBar(colKey);
    }
  });

  es.addEventListener('approval_resolved', (e) => {
    const { tabId, approvalId } = JSON.parse(e.data);
    app.submittingApprovals.delete(approvalId);
    const list = (app.approvals.get(tabId) || []).filter((a) => a.approvalId !== approvalId);
    app.approvals.set(tabId, list);
    if (app.running[tabId]) app.running[tabId].pendingApprovals = list.length;
    renderTabDots();
    renderApprovalBanner();
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderApprovalBar(colKey);
    }
  });

  es.addEventListener('queue_updated', (e) => {
    const { tabId, queue } = JSON.parse(e.data);
    if (queue && queue.length) app.queues.set(tabId, queue);
    else app.queues.delete(tabId);
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderComposer(colKey);
    }
  });

  es.addEventListener('user_steered', (e) => {
    const { tabId, message } = JSON.parse(e.data);
    const msgs = app.transcripts.get(tabId) || [];
    if (!msgs.some((m) => m.id === message.id)) msgs.push(message);
    app.transcripts.set(tabId, msgs);
    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderColumnChat(colKey, 'force');
    }
  });

  es.addEventListener('quota_updated', (e) => {
    const { provider, quota } = JSON.parse(e.data);
    if (!provider || !quota) return;
    app.quotas = { ...(app.quotas || {}), [provider]: quota };
    updateQuotaBadges();
  });

  es.addEventListener('config_changed', (e) => {
    const { config, models, availableMachines, machines } = JSON.parse(e.data);
    if (config) app.config = config;
    if (models) app.models = models;
    if (availableMachines) app.availableMachines = availableMachines;
    if (machines) {
      syncMachineCatalogFromServer(machines);
      syncMachineSegments();
    }
    applyI18n();
    renderAll();
    updateQuotaBadges();
  });

  es.addEventListener('later_updated', (e) => {
    const { items } = JSON.parse(e.data);
    if (Array.isArray(items)) {
      app.laterItems = items;
      updateLaterBadge();
      if (!els.laterDrawer?.classList.contains('hidden')) {
        renderLaterDrawer();
      }
    }
  });

  es.addEventListener('run_done', (e) => {
    const { tabId, message, hasMoreQueued } = JSON.parse(e.data);
    const pendingStream = app.streamRenderTimers.get(tabId);
    if (pendingStream) {
      clearTimeout(pendingStream.timer);
      app.streamRenderTimers.delete(tabId);
    }
    delete app.running[tabId];
    app.approvals.delete(tabId);
    const msgs = app.transcripts.get(tabId) || [];
    const idx = msgs.findIndex((m) => m.id === message.id);
    if (idx >= 0) msgs[idx] = message;
    else msgs.push(message);
    app.transcripts.set(tabId, msgs);

    const found = findTabLocal(tabId);
    const colKey = found ? getColumnKeyForTab(found.tab) : null;

    // 只有整个队列都跑完、且用户此刻没聚焦看这个 Tab 时，才亮绿点提醒来看一眼
    const isActivelyViewing =
      !document.hidden &&
      document.hasFocus() &&
      colKey &&
      app.focusedColumn === colKey &&
      getActiveTabId(colKey) === tabId &&
      getVisibleColumns().includes(colKey);
    if (!hasMoreQueued && !isActivelyViewing) {
      app.unreadDone.add(tabId);
    }

    renderTabDots();
    updateLaterBadge();
    if (colKey && getActiveTabId(colKey) === tabId) {
      renderColumnChat(colKey, true);
      renderApprovalBar(colKey);
      renderComposer(colKey);
    }
  });

  es.onerror = () => {
    setNetworkState(navigator.onLine === false && !isLocalBrowserHost() ? 'offline' : 'weak', {
      announceRecovery: false,
    });
    probeServerHealth();
    // 若浏览器彻底关闭了 EventSource，主动重建连接；否则等待原生重连并在 hello 事件里自动同步
    if (es.readyState === EventSource.CLOSED) {
      setTimeout(() => {
        if (app.eventSource === es && es.readyState === EventSource.CLOSED) {
          connectSse();
        }
      }, 2000);
    }
  };
}

window.addEventListener('online', () => {
  probeServerHealth();
  if (!app.eventSource || app.eventSource.readyState === EventSource.CLOSED) {
    connectSse();
  }
});

window.addEventListener('offline', () => {
  if (isLocalBrowserHost()) {
    probeServerHealth();
  } else {
    setNetworkState('offline', { announceRecovery: false });
  }
});

setInterval(() => {
  if (!document.hidden && app.state) {
    probeServerHealth();
  }
}, 20_000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    lastHiddenAt = Date.now();
    return;
  }
  const hiddenMs = lastHiddenAt ? Date.now() - lastHiddenAt : 0;
  if (!app.eventSource || app.eventSource.readyState === EventSource.CLOSED) {
    connectSse();
  }
  if (hiddenMs > 8000 || Object.keys(app.running || {}).length > 0) {
    loadActiveTabTranscripts();
  }
});

function findTabLocal(tabId) {
  for (const p of ['claude', 'gemini', 'codex', 'custom']) {
    const t = (app.state?.tabs?.[p] || []).find((x) => x.id === tabId);
    if (t) return { provider: p, tab: t };
  }
  return null;
}

function renderViewModeToggle() {
  const mode = isMachineView() ? 'machine' : 'provider';
  els.viewModeSeg?.querySelectorAll('.view-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.viewMode === mode);
  });
  if (els.btnResetLayout) {
    els.btnResetLayout.textContent = tr('nav.resetLayout');
    els.btnResetLayout.title = '恢复默认均分布局并退出最大化 (⌘0)';
  }
}

function renderAll() {
  const order = getColumnOrder();
  if (!order.includes(app.mobileColumn)) {
    app.mobileColumn = order[0];
  }
  renderViewModeToggle();
  renderHiddenRestoreBar();
  renderApprovalBanner();
  renderMachineStatusBar();
  renderColumns();
  updateQuotaBadges();
  updateMobileSwitcher();
}

function renderApprovalBanner() {
  if (!els.approvalBanner || !app.state) return;
  const pendingItems = [];
  for (const p of app.state.columnOrder || ['claude', 'gemini', 'codex']) {
    for (const tab of app.state.tabs?.[p] || []) {
      const count = Math.max(
        (app.approvals.get(tab.id) || []).length,
        app.running[tab.id]?.pendingApprovals || 0,
      );
      if (count > 0) {
        pendingItems.push({ provider: p, tab, count });
      }
    }
  }

  if (!pendingItems.length) {
    els.approvalBanner.classList.add('hidden');
    els.approvalBanner.innerHTML = '';
    closeTopApprovalPopover();
    updateLaterBadge();
    return;
  }

  els.approvalBanner.classList.remove('hidden');
  els.approvalBanner.innerHTML = '';

  const isEnBanner = getActiveLang() === 'en';
  let activeAnchorBtn = null;
  for (const { provider, tab, count } of pendingItems) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'approval-banner-btn';
    btn.dataset.approvalTabId = tab.id;
    if (app.topApprovalTabId === tab.id) {
      btn.classList.add('active');
      activeAnchorBtn = btn;
    }
    btn.title = isEnBanner
      ? 'Click to open quick approval panel right below and jump to tab'
      : '点击在顶栏下方直接展开快捷放行，并同步定位到对应窗口';
    btn.textContent = isEnBanner
      ? `⚠ ${PROVIDER_META[provider].name} · ${tab.title} needs approval${count > 1 ? ` (${count})` : ''} →`
      : `⚠ ${PROVIDER_META[provider].name} · ${tab.title} 需要授权${count > 1 ? ` (${count})` : ''} →`;
    btn.onclick = (e) => {
      e.stopPropagation();
      if (app.topApprovalTabId === tab.id) {
        closeTopApprovalPopover();
        return;
      }
      openTopApprovalPopover(provider, tab.id, btn);
      jumpToApprovalTab(provider, tab.id);
    };
    els.approvalBanner.appendChild(btn);
  }
  if (app.topApprovalTabId) {
    if (activeAnchorBtn) {
      app.topApprovalAnchorBtn = activeAnchorBtn;
      renderTopApprovalPopover();
    } else {
      closeTopApprovalPopover();
    }
  }
  updateLaterBadge();
}

function closeTopApprovalPopover() {
  app.topApprovalTabId = null;
  app.topApprovalAnchorBtn = null;
  if (els.approvalTopPopover) {
    els.approvalTopPopover.classList.add('hidden');
    els.approvalTopPopover.innerHTML = '';
  }
  els.approvalBanner?.querySelectorAll('.approval-banner-btn.active').forEach((b) => {
    b.classList.remove('active');
  });
}

function positionTopApprovalPopover(anchorBtn) {
  const pop = els.approvalTopPopover;
  if (!pop || pop.classList.contains('hidden')) return;
  const headerRect = document.querySelector('.topbar')?.getBoundingClientRect();
  const rect = anchorBtn?.getBoundingClientRect?.();
  const topPx = Math.max(40, Math.round((rect?.bottom || headerRect?.bottom || 38) + 6));
  const popWidth = Math.min(460, Math.max(280, window.innerWidth - 24));
  let leftPx = rect ? Math.round(rect.left) : 16;
  if (leftPx + popWidth > window.innerWidth - 12) {
    leftPx = Math.max(12, window.innerWidth - popWidth - 12);
  }
  if (leftPx < 12) leftPx = 12;
  pop.style.top = `${topPx}px`;
  pop.style.left = `${leftPx}px`;
}

function openTopApprovalPopover(provider, tabId, anchorBtn) {
  app.topApprovalTabId = tabId;
  app.topApprovalAnchorBtn = anchorBtn || els.approvalBanner?.querySelector(`[data-approval-tab-id="${tabId}"]`) || null;
  els.approvalBanner?.querySelectorAll('.approval-banner-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.approvalTabId === tabId);
  });
  renderTopApprovalPopover();
}

function formatApprovalDisplay(a, isEn) {
  let title = a?.title || (isEn ? 'Permission Required' : '需要你确认权限');
  let reason = a?.reason || '';
  if (isEn) {
    const claudeMatch = /^Claude 请求使用\s+(.+)$/.exec(title);
    if (claudeMatch) {
      title = `Claude requests ${claudeMatch[1]}`;
    } else if (title === 'Codex 请求修改文件权限') {
      title = 'Codex requests file edit permission';
    } else if (title === 'Codex 请求执行命令权限') {
      title = 'Codex requests command permission';
    } else if (title === '需要你确认权限') {
      title = 'Permission Required';
    }
    if (reason === '需要你的批准才能继续执行') {
      reason = 'Requires your approval to continue';
    }
  }
  return { title, reason };
}

function renderTopApprovalPopover() {
  const pop = els.approvalTopPopover;
  if (!pop || !app.topApprovalTabId) return;
  const tabId = app.topApprovalTabId;
  const found = findTabLocal(tabId);
  const tab = found?.tab;
  const provider = found?.provider;
  const list = app.approvals.get(tabId) || [];
  const isEnAppr = getActiveLang() === 'en';

  if (!tab) {
    closeTopApprovalPopover();
    return;
  }

  pop.classList.remove('hidden');
  const providerName = PROVIDER_META[provider]?.name || provider || 'AI';
  const tabLabel = `${providerName} · ${tab.title}`;

  if (!list.length) {
    // 若详情刚在拉取中，先显示加载占位；若确实已无待审批则自动收起
    if (!(app.running[tabId]?.pendingApprovals > 0)) {
      closeTopApprovalPopover();
      return;
    }
    pop.innerHTML = `<div class="approval-top-card">
      <div class="approval-top-actions-row">
        <span class="approval-top-tab-tag">${escapeHtml(tabLabel)}</span>
        <button type="button" class="approval-top-close" data-close-top-approval aria-label="${isEnAppr ? 'Close' : '关闭'}">✕</button>
      </div>
      <div style="font-size:12px;color:var(--text-secondary)">${isEnAppr ? 'Loading permission details…' : '正在加载授权详情…'}</div>
    </div>`;
    pop.querySelector('[data-close-top-approval]')?.addEventListener('click', closeTopApprovalPopover);
    positionTopApprovalPopover(app.topApprovalAnchorBtn);
    return;
  }

  pop.innerHTML = list
    .map((a, idx) => {
      const { title, reason } = formatApprovalDisplay(a, isEnAppr);
      const dis = app.submittingApprovals.has(a.approvalId) ? ' disabled' : '';
      return `<div class="approval-top-card" data-approval-id="${a.approvalId}">
      <div class="approval-top-actions-row">
        <div class="approval-actions">
          <button type="button" class="btn-primary" data-dec="accept"${dis}>${isEnAppr ? 'Approve once' : '同意一次'}</button>
          <button type="button" class="btn-secondary" data-dec="acceptForSession"${dis}>${isEnAppr ? 'Allow session' : '本会话放行'}</button>
          <button type="button" class="btn-danger" data-dec="decline"${dis}>${isEnAppr ? 'Deny' : '拒绝'}</button>
        </div>
        ${idx === 0 ? `<button type="button" class="approval-top-close" data-close-top-approval title="${isEnAppr ? 'Close (Esc)' : '关闭 (Esc)'}" aria-label="${isEnAppr ? 'Close' : '关闭'}">✕</button>` : ''}
      </div>
      <div class="approval-top-meta">
        <span class="approval-top-tab-tag">${escapeHtml(tabLabel)}</span>
        ${list.length > 1 ? `<span>${idx + 1} / ${list.length}</span>` : ''}
      </div>
      <div class="approval-title">⚠ ${escapeHtml(title)}</div>
      ${a.command ? `<div class="approval-cmd">${escapeHtml(a.command)}</div>` : ''}
      ${reason ? `<div style="font-size:12px;color:var(--text-secondary)">${escapeHtml(reason)}</div>` : ''}
    </div>`;
    })
    .join('');

  pop.querySelector('[data-close-top-approval]')?.addEventListener('click', closeTopApprovalPopover);
  pop.querySelectorAll('.approval-top-card').forEach((card) => {
    const approvalId = card.dataset.approvalId;
    card.querySelectorAll('[data-dec]').forEach((btn) => {
      btn.onclick = async () => {
        if (app.submittingApprovals.has(approvalId)) return;
        app.submittingApprovals.add(approvalId);
        card.querySelectorAll('[data-dec]').forEach((b) => { b.disabled = true; });
        try {
          await api(`/api/tabs/${tabId}/approval`, {
            method: 'POST',
            body: JSON.stringify({ approvalId, decision: btn.dataset.dec }),
          });
        } catch (err) {
          app.submittingApprovals.delete(approvalId);
          card.querySelectorAll('[data-dec]').forEach((b) => { b.disabled = false; });
          showToast(err.message);
        }
      };
    });
  });

  positionTopApprovalPopover(app.topApprovalAnchorBtn);
}

// 点击浮窗外部或按 Escape 时关闭顶栏快捷放行浮窗（捕获阶段监听，避免被 stopPropagation 吞掉）
document.addEventListener('click', (e) => {
  if (!app.topApprovalTabId) return;
  if (els.approvalTopPopover?.contains(e.target)) return;
  if (els.approvalBanner?.contains(e.target)) return;
  closeTopApprovalPopover();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && app.topApprovalTabId) {
    closeTopApprovalPopover();
  }
});
window.addEventListener('resize', () => {
  if (app.topApprovalTabId) {
    positionTopApprovalPopover(app.topApprovalAnchorBtn);
  }
});

async function jumpToApprovalTab(provider, tabId) {
  const found = findTabLocal(tabId);
  const colKey = found ? getColumnKeyForTab(found.tab) : provider;
  // 1. 确保目标栏可见（若被隐藏则添加回来；若其他栏最大化则退出最大化）
  const hidden = getHiddenColumns();
  const maxCol = getMaximizedColumn();
  const layoutPatch = {};
  if (isMachineView()) {
    if (hidden.includes(colKey)) {
      layoutPatch.machineHiddenColumns = hidden.filter((k) => k !== colKey);
    }
    if (maxCol && maxCol !== colKey) {
      layoutPatch.machineMaximizedColumn = null;
    }
  } else {
    if (hidden.includes(colKey)) {
      layoutPatch.hiddenColumns = hidden.filter((k) => k !== colKey);
    }
    if (maxCol && maxCol !== colKey) {
      layoutPatch.maximizedColumn = null;
    }
  }
  if (Object.keys(layoutPatch).length) {
    await patchLayout(layoutPatch);
  }

  app.mobileColumn = colKey;
  app.focusedColumn = colKey;
  updateMobileSwitcher();

  // 2. 切到目标项目 Tab 并拉取最新待审批内容
  if (getActiveTabId(colKey) !== tabId) {
    setActiveTabForColumn(colKey, tabId);
    renderColumnHeaderAndTabs(colKey);
    renderColumnMeta(colKey);
    renderComposer(colKey);
  }
  await fetchTabMessages(tabId);
  renderApprovalBar(colKey);
  if (app.topApprovalTabId === tabId) {
    renderTopApprovalPopover();
  }

  // 3. 高亮闪烁审批条吸引视线
  const bar = els.columnsContainer.querySelector(`[data-approval-root="${colKey}"] .approval-bar`);
  if (bar) {
    bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    bar.classList.add('flash-focus');
    setTimeout(() => bar.classList.remove('flash-focus'), 1200);
  }
}

function getAllCandidateColumns(machineMode) {
  if (machineMode) {
    return [...new Set([...getColumnOrder(), ...(app.availableMachines || [])])];
  }
  return [...new Set([...getColumnOrder(), 'claude', 'gemini', 'codex', 'custom'])];
}

function positionPopoverAtButton(pop, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  pop.classList.remove('hidden');
  const pw = pop.offsetWidth || 210;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - pw - 8));
  const top = Math.min(rect.bottom + 6, window.innerHeight - 240);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function openColumnPickerPopover({ anchorEl, mode = 'add', replaceColKey = null }) {
  const pop = els.columnPickerPopover;
  if (!pop) return;
  const machineMode = isMachineView();
  const order = getColumnOrder();
  const hidden = getHiddenColumns();
  const visible = getVisibleColumns();
  const candidates = getAllCandidateColumns(machineMode).filter((k) => !visible.includes(k));

  const title = mode === 'replace' ? `把「${getColMeta(replaceColKey).name}」原地换成：` : '添加窗口到当前视图';
  const itemsHtml = candidates.length
    ? candidates
        .map((k) => {
          const meta = getColMeta(k);
          return `<button type="button" class="popover-item" data-pick-col="${escapeHtml(k)}"><span class="add-col-pill ${meta.themeClass}" style="border:none;padding:0;background:transparent"><span class="provider-badge"></span><span>${escapeHtml(meta.name)}</span></span></button>`;
        })
        .join('')
    : '<div class="muted small" style="padding:8px 10px">所有可用栏都已在屏幕上显示</div>';

  const footerBtn = machineMode
    ? '<button type="button" class="popover-item" data-open-settings-tab="machines"><span>＋ 管理 / 添加远程机器…</span></button>'
    : '<button type="button" class="popover-item" data-open-settings-tab="models"><span>＋ 管理 / 添加自定义 AI…</span></button>';

  pop.innerHTML = `
    <div class="popover-title">${escapeHtml(title)}</div>
    ${itemsHtml}
    <div class="popover-divider"></div>
    ${footerBtn}
  `;

  pop.querySelectorAll('[data-pick-col]').forEach((btn) => {
    btn.onclick = async () => {
      const targetKey = btn.dataset.pickCol;
      pop.classList.add('hidden');
      if (!machineMode && targetKey === 'custom' && (app.models?.custom || []).length === 0) {
        openSettingsModal('models');
        showToast('请先添加一个自定义模型');
        return;
      }
      if (mode === 'replace' && replaceColKey) {
        // 原地把 replaceColKey 换成 targetKey：位置不变，旧列隐藏
        const baseOrder = order.includes(targetKey) ? [...order] : [...order, targetKey];
        const idxOld = baseOrder.indexOf(replaceColKey);
        const idxNew = baseOrder.indexOf(targetKey);
        if (idxOld >= 0 && idxNew >= 0) {
          [baseOrder[idxOld], baseOrder[idxNew]] = [baseOrder[idxNew], baseOrder[idxOld]];
        }
        const nextHidden = [...new Set([...hidden.filter((x) => x !== targetKey), replaceColKey])];
        await patchLayout(
          machineMode
            ? { machineColumnOrder: baseOrder, machineHiddenColumns: nextHidden, machineMaximizedColumn: null }
            : { columnOrder: baseOrder, hiddenColumns: nextHidden, maximizedColumn: null },
        );
        return;
      }
      // 追加模式
      if (!machineMode && targetKey === 'custom') {
        await openCustomAiColumn();
        return;
      }
      const nextOrder = order.includes(targetKey) ? order : [...order, targetKey];
      const nextHidden = hidden.filter((x) => x !== targetKey);
      await patchLayout(
        machineMode
          ? { machineColumnOrder: nextOrder, machineHiddenColumns: nextHidden }
          : { columnOrder: nextOrder, hiddenColumns: nextHidden },
      );
    };
  });

  const manageBtn = pop.querySelector('[data-open-settings-tab]');
  if (manageBtn) {
    manageBtn.onclick = () => {
      pop.classList.add('hidden');
      openSettingsModal(manageBtn.dataset.openSettingsTab);
    };
  }

  positionPopoverAtButton(pop, anchorEl);
}

function renderHiddenRestoreBar() {
  const order = getColumnOrder();
  const hidden = getHiddenColumns();
  const maxCol = getMaximizedColumn();
  const machineMode = isMachineView();
  els.hiddenRestoreBar.innerHTML = '';

  if (maxCol && order.includes(maxCol)) {
    const maxMeta = getColMeta(maxCol);
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    btn.textContent = `退出 ${maxMeta.name} 最大化 (⌘0)`;
    btn.onclick = () =>
      patchLayout(machineMode ? { machineMaximizedColumn: null } : { maximizedColumn: null });
    els.hiddenRestoreBar.appendChild(btn);

    const othersBtn = document.createElement('button');
    othersBtn.className = 'add-col-pill';
    othersBtn.textContent = `＋ 添加其他窗口 ▾`;
    othersBtn.onclick = (e) => {
      e.stopPropagation();
      openColumnPickerPopover({ anchorEl: othersBtn, mode: 'add' });
    };
    els.hiddenRestoreBar.appendChild(othersBtn);
    return;
  }

  const visible = getVisibleColumns();
  const nonVisible = getAllCandidateColumns(machineMode).filter((k) => !visible.includes(k));
  if (!nonVisible.length) return;

  // 仅 1 个待添加列时直接展示一颗顺手按钮；≥ 2 个时统一收进「＋ 窗口 (N) ▾」下拉菜单，接 10 个 AI / 10 台机器顶栏也不爆
  if (nonVisible.length === 1) {
    const k = nonVisible[0];
    const meta = getColMeta(k);
    const btn = document.createElement('button');
    btn.className = `add-col-pill ${meta.themeClass}`;
    btn.title = `添加 ${meta.name} 窗口`;
    btn.innerHTML = `<span class="provider-badge"></span><span>＋ ${escapeHtml(meta.name)}</span>`;
    btn.onclick = () => {
      if (!machineMode && k === 'custom') {
        if ((app.models?.custom || []).length === 0) {
          openSettingsModal('models');
          showToast('请先添加一个自定义模型');
          return;
        }
        openCustomAiColumn();
        return;
      }
      const nextOrder = order.includes(k) ? order : [...order, k];
      const nextHidden = hidden.filter((x) => x !== k);
      patchLayout(
        machineMode
          ? { machineColumnOrder: nextOrder, machineHiddenColumns: nextHidden }
          : { columnOrder: nextOrder, hiddenColumns: nextHidden },
      );
    };
    els.hiddenRestoreBar.appendChild(btn);
    return;
  }

  const pickerBtn = document.createElement('button');
  pickerBtn.type = 'button';
  pickerBtn.className = 'add-col-pill';
  pickerBtn.title = '选择要添加到屏幕上的 AI 或远程机器窗口';
  pickerBtn.textContent = `＋ 窗口 (${nonVisible.length}) ▾`;
  pickerBtn.onclick = (e) => {
    e.stopPropagation();
    openColumnPickerPopover({ anchorEl: pickerBtn, mode: 'add' });
  };
  els.hiddenRestoreBar.appendChild(pickerBtn);
}

function renderColumns() {
  const visible = getVisibleColumns();
  const order = getColumnOrder();
  const widths = getColumnWidths();
  const defaultW = isMachineView() ? 50 : 33.33;
  const visibleSum = visible.reduce((acc, k) => acc + (widths[order.indexOf(k)] || defaultW), 0);
  const maxCol = getMaximizedColumn();
  const machineMode = isMachineView();

  els.columnsContainer.innerHTML = '';

  visible.forEach((colKey, vIdx) => {
    const meta = getColMeta(colKey);
    const col = document.createElement('section');
    col.className = `ai-column ${meta.themeClass}${maxCol === colKey ? ' maximized' : ''}${
      app.mobileColumn === colKey ? ' mobile-active' : ''
    }${app.focusedColumn === colKey ? ' is-focused' : ''}`;
    col.dataset.colKey = colKey;
    const pct = ((widths[order.indexOf(colKey)] || defaultW) / visibleSum) * 100;
    col.style.flex = `0 0 ${pct}%`;

    const isMax = maxCol === colKey;
    const canHide = visible.length > 1 && !isMax;

    const headerBadgeHtml = machineMode
      ? `<span class="quota-pill" data-machine-summary="${colKey}">…</span>`
      : `<span class="quota-pill" data-quota="${colKey}">…</span>`;

    col.innerHTML = `
      <div class="col-header" draggable="true" title="按住栏头左右拖动可调换窗口顺序">
        <div class="col-header-left">
          <span class="provider-badge"></span>
          <button type="button" class="col-title-btn" data-act="switch-col" title="点击原地切换这一栏显示的 AI 或机器">
            <span class="col-title">${escapeHtml(meta.name)}</span>
            <span class="col-title-caret">▾</span>
          </button>
          ${headerBadgeHtml}
          <span class="col-status-pill hidden" data-col-status="${colKey}"></span>
        </div>
        <div class="col-actions">
          <button type="button" class="icon-btn" data-act="maximize" title="${isMax ? '恢复多栏 (⌘0)' : `最大化 (${meta.shortcut})`}">${isMax ? '❐' : '□'}</button>
          ${canHide ? `<button type="button" class="icon-btn" data-act="hide" title="收起该窗口（可随时在顶栏点 ＋ 添加回来）">✕</button>` : ''}
        </div>
      </div>
      <div class="tab-strip">
        <button type="button" class="tab-nav-btn hidden" data-tab-prev="${colKey}" title="向左翻看更多 Tab">‹</button>
        <div class="tab-scroll" data-tab-scroll="${colKey}"></div>
        <button type="button" class="tab-nav-btn hidden" data-tab-next="${colKey}" title="向右翻看更多 Tab">›</button>
        <div class="tab-strip-actions">
          <button type="button" class="icon-btn" data-act="new-tab" title="新增项目 Tab">＋</button>
        </div>
      </div>
      <div class="tab-meta-bar hidden" data-meta-bar="${colKey}"></div>
      <div class="chat-stage">
        <div class="chat-scroll" data-chat="${colKey}"></div>
        <div class="chat-anchor-rail hidden" data-anchor-rail="${colKey}" aria-label="书签锚点快捷导航"></div>
      </div>
      <div data-approval-root="${colKey}"></div>
      <div class="composer" data-composer="${colKey}"></div>
      <div class="drop-overlay hidden" data-drop-overlay="${colKey}">
        <div class="drop-overlay-box">松开鼠标，添加图片到 ${meta.name}</div>
      </div>
    `;

    attachColumnFileDrop(col, colKey);
    attachColumnReorderDrag(col, colKey);

    const tabScrollEl = col.querySelector(`[data-tab-scroll="${colKey}"]`);
    const prevBtn = col.querySelector(`[data-tab-prev="${colKey}"]`);
    const nextBtn = col.querySelector(`[data-tab-next="${colKey}"]`);
    if (tabScrollEl) {
      const updateNav = () => updateTabScrollNav(colKey);
      // 鼠标在 Tab 条上滚动滚轮时，自动把竖向滚动转为横向翻页
      tabScrollEl.addEventListener(
        'wheel',
        (e) => {
          if (tabScrollEl.scrollWidth <= tabScrollEl.clientWidth + 1) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            tabScrollEl.scrollLeft += e.deltaY;
          }
        },
        { passive: false },
      );
      tabScrollEl.addEventListener('scroll', updateNav, { passive: true });
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(updateNav).observe(tabScrollEl);
      }
      if (prevBtn) {
        prevBtn.onclick = () => tabScrollEl.scrollBy({ left: -180, behavior: 'smooth' });
      }
      if (nextBtn) {
        nextBtn.onclick = () => tabScrollEl.scrollBy({ left: 180, behavior: 'smooth' });
      }
    }

    const chatEl = col.querySelector(`[data-chat="${colKey}"]`);
    if (chatEl) {
      chatEl.addEventListener(
        'scroll',
        () => {
          const activeTab = getActiveTab(colKey);
          if (!activeTab) return;
          const dist = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
          app.scrollPositions.set(activeTab.id, {
            scrollTop: chatEl.scrollTop,
            atBottom: dist < 80,
          });
        },
        { passive: true },
      );
    }

    // 用户点击或交互该栏时，标记当前聚焦栏并消除该栏激活 Tab 的蓝点
    const markFocused = () => {
      if (app.focusedColumn !== colKey) {
        app.focusedColumn = colKey;
        els.columnsContainer.querySelectorAll('.ai-column').forEach((el) => {
          el.classList.toggle('is-focused', el.dataset.colKey === colKey);
        });
      }
      const activeId = getActiveTabId(colKey);
      if (activeId) clearUnreadDone(activeId);
    };
    col.addEventListener('mousedown', markFocused);
    col.addEventListener('focusin', markFocused);

    const switchColBtn = col.querySelector('[data-act="switch-col"]');
    if (switchColBtn) {
      switchColBtn.onclick = (e) => {
        e.stopPropagation();
        openColumnPickerPopover({ anchorEl: switchColBtn, mode: 'replace', replaceColKey: colKey });
      };
    }

    col.querySelector('[data-act="maximize"]').onclick = () => {
      patchLayout(
        machineMode
          ? { machineMaximizedColumn: isMax ? null : colKey }
          : { maximizedColumn: isMax ? null : colKey },
      );
    };
    const hideBtn = col.querySelector('[data-act="hide"]');
    if (hideBtn) {
      hideBtn.onclick = () => {
        const nextHidden = [...getHiddenColumns(), colKey];
        patchLayout(machineMode ? { machineHiddenColumns: nextHidden } : { hiddenColumns: nextHidden });
      };
    }
    col.querySelector('[data-act="new-tab"]').onclick = () => openNewTabModal(colKey);

    els.columnsContainer.appendChild(col);

    // 竖向可拖分隔线
    if (vIdx < visible.length - 1 && !maxCol) {
      const resizer = document.createElement('div');
      resizer.className = 'col-resizer';
      resizer.title = '左右拖动调整栏宽';
      attachResizer(resizer, colKey, visible[vIdx + 1]);
      els.columnsContainer.appendChild(resizer);
    }

    renderColumnHeaderAndTabs(colKey);
    renderColumnMeta(colKey);
    renderColumnChat(colKey, true);
    renderApprovalBar(colKey);
    renderComposer(colKey);
  });
}

function attachResizer(resizer, leftKey, rightKey) {
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    resizer.classList.add('dragging');
    const leftEl = els.columnsContainer.querySelector(`.ai-column[data-col-key="${leftKey}"]`);
    const rightEl = els.columnsContainer.querySelector(`.ai-column[data-col-key="${rightKey}"]`);
    const totalW = els.columnsContainer.getBoundingClientRect().width;
    const startX = e.clientX;
    const startLeftW = leftEl.getBoundingClientRect().width;
    const startRightW = rightEl.getBoundingClientRect().width;
    const minPx = 280;

    const onMove = (mv) => {
      let dx = mv.clientX - startX;
      if (startLeftW + dx < minPx) dx = minPx - startLeftW;
      if (startRightW - dx < minPx) dx = startRightW - minPx;
      const newLeftPct = ((startLeftW + dx) / totalW) * 100;
      const newRightPct = ((startRightW - dx) / totalW) * 100;
      leftEl.style.flex = `0 0 ${newLeftPct}%`;
      rightEl.style.flex = `0 0 ${newRightPct}%`;
    };

    const onUp = () => {
      resizer.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      const order = getColumnOrder();
      const widths = [...getColumnWidths()];
      const curTotal = els.columnsContainer.getBoundingClientRect().width || 1;
      for (const k of order) {
        const el = els.columnsContainer.querySelector(`.ai-column[data-col-key="${k}"]`);
        if (el) {
          widths[order.indexOf(k)] = Number(((el.getBoundingClientRect().width / curTotal) * 100).toFixed(2));
        }
      }
      patchLayout(isMachineView() ? { machineWidths: widths } : { widths });
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function updateMachineSummaryBadge(machine) {
  const el = els.columnsContainer.querySelector(`[data-machine-summary="${machine}"]`);
  if (!el) return;
  const tabs = getTabsForColumn(machine);
  el.textContent = getActiveLang() === 'en' ? `${tabs.length} ${tabs.length === 1 ? 'tab' : 'tabs'}` : `${tabs.length} 个项目`;
}

function updateColumnStatusPill(colKey) {
  const pill = els.columnsContainer.querySelector(`[data-col-status="${colKey}"]`);
  if (!pill) return;
  const tabs = getTabsForColumn(colKey);
  pill.classList.remove('is-busy', 'is-idle', 'is-approval', 'hidden');
  if (!tabs.length) {
    pill.classList.add('hidden');
    return;
  }
  const runningCount = tabs.filter((t) => Boolean(app.running[t.id]) || app.externalRunning.has(t.id)).length;
  const approvalCount = tabs.reduce(
    (sum, t) => sum + ((app.approvals.get(t.id) || []).length || app.running[t.id]?.pendingApprovals || 0),
    0,
  );
  const isEn = getActiveLang() === 'en';
  if (approvalCount > 0) {
    pill.classList.add('is-approval');
    pill.textContent = isEn ? '⚠ Approval' : '⚠ 待审批';
    pill.title = isEn ? `${approvalCount} permission(s) waiting` : `有 ${approvalCount} 条权限待确认`;
  } else if (runningCount > 0) {
    pill.classList.add('is-busy');
    pill.innerHTML = `<span class="ms-dot"></span>${isEn ? (runningCount > 1 ? `Busy (${runningCount})` : 'Busy') : (runningCount > 1 ? `忙碌中 (${runningCount})` : '忙碌中')}`;
    pill.title = isEn ? `${runningCount} active run(s)` : `${runningCount} 个对话正在后台干活，暂时不用理它`;
  } else {
    pill.classList.add('is-idle');
    pill.textContent = isEn ? '✦ Idle' : '✦ 空闲';
    pill.title = isEn ? `All ${tabs.length} tab(s) ready` : `本栏全部 ${tabs.length} 个对话已结束，可以继续派活`;
  }
}

function renderColumnHeaderAndTabs(colKey) {
  const scroll = els.columnsContainer.querySelector(`[data-tab-scroll="${colKey}"]`);
  if (!scroll) return;
  const machineMode = isMachineView();
  if (machineMode) updateMachineSummaryBadge(colKey);
  updateColumnStatusPill(colKey);
  const tabs = getTabsForColumn(colKey);
  const activeId = getActiveTabId(colKey);
  scroll.innerHTML = '';

  for (const tab of tabs) {
    const runInfo = app.running[tab.id];
    const hasApproval = (runInfo?.pendingApprovals || 0) > 0;
    const isRunning = Boolean(runInfo) || app.externalRunning.has(tab.id);
    const hasUnreadDone = !hasApproval && !isRunning && app.unreadDone.has(tab.id);

    const statusClass = hasApproval
      ? ' status-approval'
      : isRunning
        ? ' status-running'
        : hasUnreadDone
          ? ' status-done'
          : '';
    const statusTip = hasApproval
      ? '［待授权操作］'
      : isRunning
        ? '［正在后台干活］'
        : hasUnreadDone
          ? '［任务已完成，点此查看］'
          : '';

    const btn = document.createElement('div');
    btn.className = `proj-tab${tab.id === activeId ? ' active' : ''}${statusClass}`;
    btn.dataset.tabId = tab.id;
    btn.draggable = true;
    const isChat = tab.mode === 'chat';
    const pathTip = isChat ? '纯聊天模式' : tab.projectPath;
    const chatChip = isChat ? '<span class="tab-mode-chat">Chat</span>' : '';
    btn.title = machineMode
      ? `${statusTip}${tab.title}（${PROVIDER_META[tab.provider].name} · ${pathTip}）\n右键菜单 · 双击改名 · 拖动排序`
      : `${statusTip}${tab.title}（${tab.machine} · ${pathTip}）\n右键菜单 · 双击改名 · 拖动排序`;
    btn.innerHTML = machineMode
      ? `<span class="tab-provider ${tab.provider}" title="${PROVIDER_META[tab.provider].name}">${PROVIDER_META[tab.provider].short}</span>
         ${chatChip}
         <span class="tab-label">${escapeHtml(tab.title)}</span>`
      : `<span class="tab-machine ${tab.machine}">${MACHINE_META[tab.machine]?.short || tab.machine[0].toUpperCase()}</span>
         ${chatChip}
         <span class="tab-label">${escapeHtml(tab.title)}</span>`;

    btn.onclick = async () => {
      app.focusedColumn = colKey;
      clearUnreadDone(tab.id);
      if (getActiveTabId(colKey) === tab.id) return;
      setActiveTabForColumn(colKey, tab.id);
      renderColumnHeaderAndTabs(colKey);
      renderColumnMeta(colKey);
      renderComposer(colKey);
      renderApprovalBar(colKey);
      await fetchTabMessages(tab.id);
    };

    btn.ondblclick = () => renameTabInteractive(tab, colKey);

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openTabContextMenu(tab, colKey, e.clientX, e.clientY);
    });

    // 拖拽排序（按模型 / 按机器模式均支持同栏内拖动排序）
    btn.addEventListener('dragstart', () => {
      app.dragTabId = tab.id;
      app.dragProvider = colKey;
    });
    btn.addEventListener('dragend', () => {
      app.dragTabId = null;
      app.dragProvider = null;
      scroll.querySelectorAll('.proj-tab.drag-over').forEach((el) => el.classList.remove('drag-over'));
    });
    btn.addEventListener('dragover', (e) => {
      if (app.dragProvider === colKey && app.dragTabId && app.dragTabId !== tab.id) {
        e.preventDefault();
        btn.classList.add('drag-over');
      }
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('drag-over'));
    btn.addEventListener('drop', async (e) => {
      e.preventDefault();
      btn.classList.remove('drag-over');
      if (app.dragProvider !== colKey || !app.dragTabId || app.dragTabId === tab.id) return;
      const draggedId = app.dragTabId;
      app.dragTabId = null;
      app.dragProvider = null;
      const ids = tabs.map((t) => t.id).filter((id) => id !== draggedId);
      const targetIdx = ids.indexOf(tab.id);
      ids.splice(targetIdx, 0, draggedId);
      const payload = machineMode ? { machine: colKey, orderedIds: ids } : { provider: colKey, orderedIds: ids };
      const res = await api('/api/tabs/reorder', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      app.state = res.state;
      renderColumnHeaderAndTabs(colKey);
    });

    scroll.appendChild(btn);
  }

  requestAnimationFrame(() => {
    const activeBtn = scroll.querySelector('.proj-tab.active');
    if (activeBtn) {
      try {
        activeBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      } catch {}
    }
    updateTabScrollNav(colKey);
  });
}

function updateTabScrollNav(colKey) {
  const scroll = els.columnsContainer.querySelector(`[data-tab-scroll="${colKey}"]`);
  const prevBtn = els.columnsContainer.querySelector(`[data-tab-prev="${colKey}"]`);
  const nextBtn = els.columnsContainer.querySelector(`[data-tab-next="${colKey}"]`);
  if (!scroll || !prevBtn || !nextBtn) return;
  const overflow = scroll.scrollWidth > scroll.clientWidth + 2;
  prevBtn.classList.toggle('hidden', !overflow);
  nextBtn.classList.toggle('hidden', !overflow);
  if (overflow) {
    prevBtn.disabled = scroll.scrollLeft <= 1;
    nextBtn.disabled = scroll.scrollLeft + scroll.clientWidth >= scroll.scrollWidth - 2;
  }
}

function renderTabDots() {
  for (const k of getColumnOrder()) {
    renderColumnHeaderAndTabs(k);
    renderComposerState(k);
  }
  renderApprovalBanner();
  renderMachineStatusBar();
}

function renderMachineStatusBar() {
  const bar = els.machineStatusBar;
  if (!bar || !app.state) return;

  let totalTabs = 0;
  let totalRunning = 0;
  const busyMachines = new Set();
  const idleMachines = new Set();
  const allMachines = new Set();

  for (const p of ['claude', 'gemini', 'codex', 'custom']) {
    for (const tab of app.state.tabs?.[p] || []) {
      totalTabs++;
      const m = tab.machine || app.localMachine || 'studio';
      allMachines.add(m);
      if (app.running[tab.id] || app.externalRunning.has(tab.id)) {
        totalRunning++;
        busyMachines.add(m);
      }
    }
  }
  for (const m of allMachines) {
    if (!busyMachines.has(m)) idleMachines.add(m);
  }

  if (!totalTabs) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const isEn = getActiveLang() === 'en';
  const fmtNames = (set) => [...set].map((m) => MACHINE_META[m]?.name || m).join(' / ');
  if (totalRunning > 0) {
    const idleHint = idleMachines.size ? ` · ${isEn ? 'Idle' : '空闲'}：${fmtNames(idleMachines)}` : '';
    bar.innerHTML = `<span class="machine-status-pill is-busy" title="${isEn ? 'Running' : '运行中'}: ${escapeHtml(fmtNames(busyMachines))}${escapeHtml(idleHint)}"><span class="ms-dot"></span>${isEn ? `Busy · ${totalRunning} running` : `忙碌中 · ${totalRunning} 个对话干活中`}</span>`;
  } else {
    bar.innerHTML = `<span class="machine-status-pill is-idle" title="${isEn ? `All ${totalTabs} tabs idle and ready` : `全部 ${totalTabs} 个对话都已结束，可以继续派活`}">${isEn ? '✦ All Idle · Ready' : '✦ 全部空闲 · 可继续派活'}</span>`;
  }
  bar.classList.remove('hidden');
}

function attachColumnReorderDrag(col, colKey) {
  const header = col.querySelector('.col-header');
  if (!header) return;

  header.addEventListener('dragstart', (e) => {
    if (e.target.closest('button')) {
      e.preventDefault();
      return;
    }
    app.dragColumnKey = colKey;
    app.dragTabId = null;
    app.dragProvider = null;
    col.classList.add('col-dragging');
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('text/trio-column', colKey);
    } catch {}
  });

  header.addEventListener('dragend', () => {
    app.dragColumnKey = null;
    els.columnsContainer.querySelectorAll('.ai-column').forEach((c) => {
      c.classList.remove('col-dragging', 'col-drag-over');
    });
  });

  col.addEventListener('dragover', (e) => {
    if (!app.dragColumnKey || app.dragColumnKey === colKey) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    col.classList.add('col-drag-over');
  });

  col.addEventListener('dragleave', (e) => {
    if (!app.dragColumnKey) return;
    if (!col.contains(e.relatedTarget)) {
      col.classList.remove('col-drag-over');
    }
  });

  col.addEventListener('drop', async (e) => {
    if (!app.dragColumnKey || app.dragColumnKey === colKey) return;
    e.preventDefault();
    col.classList.remove('col-drag-over');
    const fromKey = app.dragColumnKey;
    app.dragColumnKey = null;

    const order = [...getColumnOrder()];
    const widths = [...getColumnWidths()];
    const fromIdx = order.indexOf(fromKey);
    const toIdx = order.indexOf(colKey);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;

    const [movedKey] = order.splice(fromIdx, 1);
    const [movedWidth] = widths.splice(fromIdx, 1);
    order.splice(toIdx, 0, movedKey);
    widths.splice(toIdx, 0, movedWidth);

    await patchLayout(
      isMachineView()
        ? { machineColumnOrder: order, machineWidths: widths }
        : { columnOrder: order, widths },
    );
  });
}

function renderColumnMeta(colKey) {
  const bar = els.columnsContainer.querySelector(`[data-meta-bar="${colKey}"]`);
  if (!bar) return;
  const tab = getActiveTab(colKey);
  if (!tab) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const isEn = getActiveLang() === 'en';
  const sessionShort = tab.sessionId ? tab.sessionId.slice(0, 8) : (isEn ? 'New' : '未建会话');
  const leftBadge = isMachineView()
    ? `<span class="tab-provider ${tab.provider}">${PROVIDER_META[tab.provider].name}</span>`
    : `<span class="tab-machine ${tab.machine}">${escapeHtml(MACHINE_META[tab.machine]?.name || tab.machine)}</span>`;

  const isChat = tab.mode === 'chat';
  const leftMetaHtml = isChat
    ? `<span class="tab-mode-chat">${isEn ? 'Pure Chat' : '纯聊天模式'}</span><span class="tab-path-text">${isEn ? 'No folder bound · Read-only' : '无项目目录 · 仅对话不改文件'}</span>`
    : `<span class="tab-path-text">${escapeHtml(tab.projectPath.replace(/^\/Users\/[^/]+/, '~'))}</span>`;

  bar.innerHTML = `
    <div class="tab-meta-left" title="${escapeHtml(isChat ? '纯聊天模式（未绑定项目目录）' : tab.projectPath)}">
      ${leftBadge}
      ${leftMetaHtml}
    </div>
    <div class="tab-meta-right">
      <select class="mini-select" data-model-select="${colKey}" title="${isEn ? 'Switch model' : '切换模型'}"></select>
      ${
        (tab.sessions || []).length > 1
          ? `<select class="mini-select" data-session-select="${colKey}" title="切换该项目的历史会话">
              <option value="">新会话</option>
              ${tab.sessions
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}"${s.id === tab.sessionId ? ' selected' : ''}>${escapeHtml(s.label)}</option>`,
                )
                .join('')}
            </select>`
          : `<span class="pill" title="当前会话 ID：${escapeHtml(tab.sessionId || '发第一条消息后自动生成')}">${escapeHtml(sessionShort)}</span>`
      }
      ${
        tab.sessionId
          ? `<button type="button" class="tiny-btn" data-sync-hist="${colKey}" title="从本机/远端 CLI 载入此会话的完整历史记录">载入历史</button>`
          : ''
      }
      <button type="button" class="tiny-btn" data-new-sess="${colKey}" title="${isEn ? 'Clear context and start a fresh session' : '清空上下文，开始全新会话'}">${isEn ? 'New Session' : '新会话'}</button>
      <button type="button" class="close-tab-box-btn" data-close-active-tab="${colKey}" title="关闭当前项目 Tab（可从上方 ↺ 找回）">✕</button>
    </div>
  `;

  const modelSelect = bar.querySelector(`[data-model-select="${colKey}"]`);
  populateModelSelect(modelSelect, tab.provider, tab.machine, tab.model, { compact: true });
  modelSelect.onchange = async (e) => {
    const model = e.target.value;
    try {
      const res = await api(`/api/tabs/${tab.id}`, { method: 'PATCH', body: JSON.stringify({ model }) });
      tab.model = res.tab.model;
      if (tab.provider === 'custom') {
        const titleEl = els.columnsContainer.querySelector(`.ai-column[data-col-key="custom"] .col-title`);
        if (titleEl) titleEl.textContent = getCustomDisplayName();
      }
    } catch (err) {
      showToast(err.message);
    }
  };

  const sessSel = bar.querySelector(`[data-session-select="${colKey}"]`);
  if (sessSel) {
    sessSel.onchange = async (e) => {
      const sid = e.target.value || null;
      await api(`/api/tabs/${tab.id}`, { method: 'PATCH', body: JSON.stringify({ sessionId: sid }) });
      tab.sessionId = sid;
      if (sid) {
        try {
          const synced = await api(`/api/tabs/${tab.id}/sync-history`, {
            method: 'POST',
            body: JSON.stringify({ sessionId: sid }),
          });
          app.transcripts.set(tab.id, synced.messages || []);
          renderColumnChat(colKey, true);
          showToast(`已切换会话并载入 ${synced.importedCount || 0} 条历史消息`);
        } catch {
          showToast(`已切换至会话 ${sid.slice(0, 8)}`);
        }
      } else {
        showToast('下一条消息将创建新会话');
      }
    };
  }

  const syncBtn = bar.querySelector(`[data-sync-hist="${colKey}"]`);
  if (syncBtn) {
    syncBtn.onclick = async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = '载入中…';
      try {
        const res = await api(`/api/tabs/${tab.id}/sync-history`, { method: 'POST', body: JSON.stringify({}) });
        app.transcripts.set(tab.id, res.messages || []);
        renderColumnChat(colKey, true);
        showToast(res.importedCount ? `已载入 ${res.importedCount} 条历史消息` : '未找到可载入的历史记录');
      } catch (err) {
        showToast(`载入失败：${err.message}`);
      } finally {
        syncBtn.disabled = false;
        syncBtn.textContent = '载入历史';
      }
    };
  }

  bar.querySelector(`[data-new-sess="${colKey}"]`).onclick = async () => {
    try {
      const res = await api(`/api/tabs/${tab.id}/new-session`, { method: 'POST' });
      tab.sessionId = null;
      app.transcripts.set(tab.id, res.messages);
      renderColumnMeta(colKey);
      renderColumnChat(colKey, true);
      showToast('已开启新会话');
    } catch (err) {
      showToast(err.message);
    }
  };

  bar.querySelector(`[data-close-active-tab="${colKey}"]`).onclick = async () => {
    const runningHint = app.running[tab.id] ? '\n注意：该 Tab 当前有任务正在运行，关闭会停止当前生成。' : '';
    const confirmed = window.confirm(`确定要关闭「${tab.title}」吗？${runningHint}\n（关闭后仍可点上方 ↺ 随时找回）`);
    if (!confirmed) return;
    try {
      const res = await api(`/api/tabs/${tab.id}`, { method: 'DELETE' });
      app.state = res.state;
      renderColumnHeaderAndTabs(colKey);
      renderColumnMeta(colKey);
      renderColumnChat(colKey, true);
      renderApprovalBar(colKey);
      renderComposer(colKey);
      showToast(`已关闭「${tab.title}」，点 ↺ 可随时找回`);
    } catch (err) {
      showToast(err.message);
    }
  };
}

function friendlyToolName(name) {
  const map = {
    shell: '执行命令',
    run_command: '执行命令',
    Bash: '执行命令',
    read_file: '读取文件',
    Read: '读取文件',
    edit_file: '修改文件',
    Edit: '修改文件',
    write_file: '写入文件',
    Write: '写入文件',
    Grep: '搜索代码',
    Glob: '查找文件',
  };
  return map[name] || name || '工具操作';
}

function formatRunElapsed(startedAtIso) {
  if (!startedAtIso) return '';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(startedAtIso).getTime()) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return getActiveLang() === 'en' ? `${m}m ${s}s` : `${m}分${s}秒`;
}

function getSilenceSeconds(startedAtIso, lastActivityAtIso) {
  const ref = lastActivityAtIso || startedAtIso;
  if (!ref) return 0;
  return Math.max(0, Math.floor((Date.now() - new Date(ref).getTime()) / 1000));
}

function formatDurationSec(sec) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return getActiveLang() === 'en' ? `${m}m ${s}s` : `${m}分${s}秒`;
}

function extractToolCommandText(tool) {
  if (!tool?.input) return '';
  if (typeof tool.input === 'string') return tool.input.trim();
  if (typeof tool.input === 'object') {
    const raw =
      tool.input.CommandLine ||
      tool.input.command ||
      tool.input.cmd ||
      tool.input.Path ||
      tool.input.file_path ||
      tool.input.path ||
      '';
    return String(raw || '').trim();
  }
  return '';
}

function summarizeCommandShort(cmd, maxLen = 46) {
  const oneLine = String(cmd || '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

function evaluateLiveRunStatus(tools = [], startedAt = null, lastActivityAt = null, pendingApprovals = 0) {
  const isEn = getActiveLang() === 'en';
  const elapsed = formatRunElapsed(startedAt);
  const silentSec = getSilenceSeconds(startedAt, lastActivityAt);
  const active = [...(tools || [])].reverse().find((t) => t.status === 'running');

  // 1. 等待用户审批
  if (pendingApprovals > 0) {
    return {
      level: 'silent',
      lead: isEn ? 'Waiting for approval' : '等待你审批',
      stage: isEn
        ? `${pendingApprovals} permission request(s) waiting below (${elapsed || '0s'})`
        : `有 ${pendingApprovals} 条权限待确认，请点下方按钮（已耗时 ${elapsed || '-'}）`,
    };
  }

  // 2. 正在执行某个工具/命令
  if (active) {
    const cmdText = extractToolCommandText(active);
    const shortCmd = summarizeCommandShort(cmdText);
    const isReleaseWait = /\bclaude-release\b/.test(cmdText);
    const isLongBuildOrTest =
      /\b(xcodebuild|swift\s+(?:build|test)|pnpm\s+(?:build|test|install)|npm\s+(?:run\s+build|test|install)|taox-test|playwright|vitest|jest|pytest|cargo\s+(?:build|test)|docker\s+build|next\s+build)\b/i.test(
        cmdText,
      );

    if (isReleaseWait) {
      const stalled = silentSec >= 25 * 60;
      return {
        level: stalled ? 'stalled' : 'active',
        lead: isEn ? (stalled ? 'Release wait timed out' : 'Waiting for release review') : (stalled ? '等待超时' : '正在等复查上线'),
        stage: isEn
          ? stalled
            ? `claude-release waited ${formatDurationSec(silentSec)}, may have timed out (Stop to check)`
            : `Running "${shortCmd}" (${formatDurationSec(silentSec)} elapsed · normal long task)`
          : stalled
            ? `claude-release 已等待 ${formatDurationSec(silentSec)}，可能超时（可点停止检查状态）`
            : `正在执行「${shortCmd}」（已等 ${formatDurationSec(silentSec)} · 正常慢任务，非卡死）`,
      };
    }

    if (isLongBuildOrTest) {
      const stalled = silentSec >= 10 * 60;
      const warn = silentSec >= 5 * 60;
      return {
        level: stalled ? 'stalled' : warn ? 'silent' : 'active',
        lead: isEn ? (stalled ? 'Build/test timed out' : 'Building / testing') : (stalled ? '构建/测试超时' : '正在构建/测试'),
        stage: isEn
          ? stalled
            ? `"${shortCmd}" silent for ${formatDurationSec(silentSec)}, possibly stalled (click Stop)`
            : `Running "${shortCmd}" (${formatDurationSec(silentSec)} elapsed · normal build/test)`
          : stalled
            ? `「${shortCmd}」已静默 ${formatDurationSec(silentSec)}，疑似卡住（可点停止）`
            : `正在执行「${shortCmd}」（已运行 ${formatDurationSec(silentSec)} · 正常耗时操作）`,
      };
    }

    // 普通工具或普通命令
    if (silentSec >= 300) {
      return {
        level: 'stalled',
        lead: isEn ? 'Possibly stalled' : '疑似卡住',
        stage: isEn
          ? `${active.name}${shortCmd ? ` (${shortCmd})` : ''} silent for ${formatDurationSec(silentSec)} (total ${elapsed || '-'}, Stop or Continue)`
          : `${friendlyToolName(active.name)}${shortCmd ? `「${shortCmd}」` : ''}已静默 ${formatDurationSec(silentSec)}（总耗时 ${elapsed || '-'}，可点停止或继续）`,
      };
    }
    if (silentSec >= 90) {
      return {
        level: 'silent',
        lead: isEn ? 'Running slow command' : '命令耗时较长',
        stage: isEn
          ? `Running ${active.name}${shortCmd ? ` (${shortCmd})` : ''} (silent ${formatDurationSec(silentSec)} · process alive)`
          : `正在${friendlyToolName(active.name)}${shortCmd ? `「${shortCmd}」` : ''}（已静默 ${formatDurationSec(silentSec)} · 进程存活）`,
      };
    }
    return {
      level: 'active',
      lead: isEn ? 'Working…' : '正在处理中…',
      stage: isEn
        ? `Running ${active.name}${shortCmd ? ` (${shortCmd})` : ''} · step ${tools.length}${elapsed ? ` · ${elapsed}` : ''}`
        : `正在${friendlyToolName(active.name)}${shortCmd ? `「${shortCmd}」` : ''}（第 ${tools.length} 步${elapsed ? ` · 已运行 ${elapsed}` : ''}）`,
    };
  }

  // 3. 没有运行中的工具：模型正在思考或等待 API 吐字
  if (silentSec >= 180) {
    return {
      level: 'stalled',
      lead: isEn ? 'Possibly stalled' : '疑似卡住',
      stage: isEn
        ? `Model silent for ${formatDurationSec(silentSec)} (total ${elapsed || '-'}, Stop or Continue)`
        : `模型已静默 ${formatDurationSec(silentSec)} 无输出（总耗时 ${elapsed || '-'}，可点停止或继续）`,
    };
  }
  if (silentSec >= 45) {
    return {
      level: 'silent',
      lead: isEn ? 'Waiting for model…' : '等待模型响应…',
      stage: isEn
        ? `Silent for ${formatDurationSec(silentSec)} (thinking deeply · total ${elapsed || '-'})`
        : `已静默 ${formatDurationSec(silentSec)}（进程存活，正在深度思考 · 总耗时 ${elapsed || '-'}）`,
    };
  }
  const timeSuffix = elapsed ? (isEn ? `${elapsed} elapsed` : `已运行 ${elapsed}`) : '';
  if (!tools.length) {
    return {
      level: 'active',
      lead: isEn ? 'Working…' : '正在处理中…',
      stage: isEn
        ? timeSuffix ? `Analyzing request and preparing (${timeSuffix})` : 'Analyzing request and preparing…'
        : timeSuffix ? `正在理解需求并准备执行（${timeSuffix}）` : '正在理解需求并准备执行',
    };
  }
  const last = tools[tools.length - 1];
  return {
    level: 'active',
    lead: isEn ? 'Working…' : '正在处理中…',
    stage: isEn
      ? `Finished ${last.name}, continuing (${tools.length} steps${timeSuffix ? ` · ${timeSuffix}` : ''})`
      : `已完成${friendlyToolName(last.name)}，继续推进（共 ${tools.length} 步${timeSuffix ? ` · ${timeSuffix}` : ''}）`,
  };
}

function renderLiveWorkingHtml(tabId, tools = []) {
  const info = app.running[tabId] || {};
  const startedAt = info.startedAt || null;
  const lastActivityAt = info.lastActivityAt || startedAt;
  const pendingApprovals = (app.approvals.get(tabId) || []).length || info.pendingApprovals || 0;
  const st = evaluateLiveRunStatus(tools, startedAt, lastActivityAt, pendingApprovals);
  const cls = st.level === 'stalled' ? ' is-stalled' : st.level === 'silent' ? ' is-silent' : '';
  return `<span class="live-working-line${cls}" data-live-tab="${escapeHtml(tabId)}"><span class="live-working-dot"></span><span data-live-lead="${escapeHtml(tabId)}">${escapeHtml(st.lead)}</span><span class="live-working-stage" data-live-stage="${escapeHtml(tabId)}">${escapeHtml(st.stage)}</span></span>`;
}

function renderToolsHtml(tools = [], isRunning = false) {
  if (!tools.length) return '';
  const totalDur = tools.reduce((acc, t) => acc + (typeof t.durationSec === 'number' ? t.durationSec : 0), 0);
  const runningTool = [...tools].reverse().find((t) => t.status === 'running');
  const isEn = getActiveLang() === 'en';
  const summaryText =
    isRunning && runningTool
      ? (isEn ? `Running ${runningTool.name}… (${tools.length} steps)` : `正在${friendlyToolName(runningTool.name)}…（已执行 ${tools.length} 步）`)
      : isRunning
        ? (isEn ? `Working… (${tools.length} steps)` : `正在处理中…（已执行 ${tools.length} 步）`)
        : (isEn
            ? `Steps: ${tools.length} tool call${tools.length > 1 ? 's' : ''}${totalDur > 0 ? ` · ${totalDur.toFixed(1)}s` : ''}`
            : `查看过程：共 ${tools.length} 步操作${totalDur > 0 ? ` · ${totalDur.toFixed(1)}s` : ''}`);

  const itemsHtml = tools
    .map((t) => {
      const icon = t.status === 'running' ? '◌' : t.status === 'error' ? '✕' : '✓';
      const dur = typeof t.durationSec === 'number' ? `${t.durationSec.toFixed(2)}s` : '';
      const inputStr = t.input ? (typeof t.input === 'string' ? t.input : JSON.stringify(t.input, null, 2)) : '';
      const detail = [inputStr && `参数：\n${inputStr}`, t.output && `输出：\n${t.output}`].filter(Boolean).join('\n\n');
      return `<details class="tool-step-item">
        <summary>
          <span class="tool-status ${escapeHtml(t.status || 'done')}">${icon}</span>
          <span class="tool-name">${escapeHtml(friendlyToolName(t.name))}</span>
          <span class="tool-raw-name">${escapeHtml(t.name || '')}</span>
          <span class="tool-dur">${escapeHtml(dur)}</span>
        </summary>
        ${detail ? `<div class="tool-detail">${escapeHtml(detail)}</div>` : ''}
      </details>`;
    })
    .join('');

  return `<details class="tools-group${isRunning ? ' running' : ''}">
    <summary class="tools-group-summary">
      <span class="tools-group-dot ${isRunning ? 'running' : 'done'}">${isRunning ? '◌' : '✓'}</span>
      <span>${escapeHtml(summaryText)}</span>
      <span class="tools-group-chevron">▸</span>
    </summary>
    <div class="tools-group-body">${itemsHtml}</div>
  </details>`;
}

function getResumeMethodLabel(provider) {
  if (provider === 'claude') return 'claude --resume';
  if (provider === 'gemini') return 'agy --conversation';
  if (provider === 'codex') return 'codex thread/resume';
  return '原会话续接';
}

function getTabBookmarkIds(tab) {
  if (!tab) return [];
  if (Array.isArray(tab.processedMessageIds)) {
    return tab.processedMessageIds.filter(Boolean);
  }
  return tab.processedMessageId ? [tab.processedMessageId] : [];
}

function jumpToMessageInColumn(colKey, msgId) {
  const container = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
  if (!container || !msgId) return;
  const targetEl = container.querySelector(`.msg-item[data-msg-id="${CSS.escape(msgId)}"]`);
  if (!targetEl) {
    showToast('未在当前记录中找到该锚点消息');
    return;
  }
  targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  targetEl.classList.remove('reply-jump-flash');
  void targetEl.offsetWidth;
  targetEl.classList.add('reply-jump-flash');
  setTimeout(() => targetEl.classList.remove('reply-jump-flash'), 1500);
}

function renderChatAnchorRail(colKey) {
  const rail = els.columnsContainer.querySelector(`[data-anchor-rail="${colKey}"]`);
  const container = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
  if (!rail) return;
  const tab = getActiveTab(colKey);
  if (!tab) {
    rail.classList.add('hidden');
    rail.innerHTML = '';
    return;
  }
  const bookmarkSet = new Set(getTabBookmarkIds(tab));
  if (!bookmarkSet.size) {
    rail.classList.add('hidden');
    rail.innerHTML = '';
    return;
  }
  const msgs = app.transcripts.get(tab.id) || [];
  const anchored = msgs.filter((m) => bookmarkSet.has(m.id));
  if (!anchored.length) {
    rail.classList.add('hidden');
    rail.innerHTML = '';
    return;
  }

  const stepPrevHtml =
    anchored.length >= 2
      ? `<button type="button" class="anchor-step-btn" data-anchor-step="prev" title="跳到上一个锚点">↑</button>`
      : '';
  const stepNextHtml =
    anchored.length >= 2
      ? `<button type="button" class="anchor-step-btn" data-anchor-step="next" title="跳到下一个锚点">↓</button>`
      : '';
  const dotsHtml = anchored
    .map((m, idx) => {
      const snippet = (m.text || '').replace(/\s+/g, ' ').trim().slice(0, 48) || '已标记消息';
      return `<button type="button" class="anchor-dot" data-anchor-msg="${escapeHtml(m.id)}" title="⚑ 锚点 ${idx + 1}/${anchored.length}：${escapeHtml(snippet)}"></button>`;
    })
    .join('');

  rail.innerHTML = `${stepPrevHtml}<div class="anchor-dots-list">${dotsHtml}</div>${stepNextHtml}`;
  rail.classList.remove('hidden');

  rail.querySelectorAll('[data-anchor-msg]').forEach((btn) => {
    btn.onclick = () => jumpToMessageInColumn(colKey, btn.dataset.anchorMsg);
  });

  const stepToAnchor = (dir) => {
    if (!container || !anchored.length) return;
    const viewMid = container.scrollTop + container.clientHeight * 0.45;
    const positions = anchored
      .map((m) => {
        const el = container.querySelector(`.msg-item[data-msg-id="${CSS.escape(m.id)}"]`);
        return el ? { id: m.id, top: el.offsetTop } : null;
      })
      .filter(Boolean);
    if (!positions.length) return;
    if (dir === 'prev') {
      const above = positions.filter((p) => p.top < viewMid - 40);
      const target = above.length ? above[above.length - 1] : positions[positions.length - 1];
      jumpToMessageInColumn(colKey, target.id);
    } else {
      const below = positions.filter((p) => p.top > viewMid + 40);
      const target = below.length ? below[0] : positions[0];
      jumpToMessageInColumn(colKey, target.id);
    }
  };

  const prevBtn = rail.querySelector('[data-anchor-step="prev"]');
  const nextBtn = rail.querySelector('[data-anchor-step="next"]');
  if (prevBtn) prevBtn.onclick = () => stepToAnchor('prev');
  if (nextBtn) nextBtn.onclick = () => stepToAnchor('next');
}

function isImageAttachmentObj(att) {
  if (!att) return false;
  if (typeof att.isImage === 'boolean') return att.isImage;
  if (typeof att.mimeType === 'string' && att.mimeType.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|heic|svg)$/i.test(att.originalName || att.filename || att.previewUrl || '');
}

function renderColumnChat(colKey, scrollToBottom = false) {
  const container = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
  if (!container) return;
  const tab = getActiveTab(colKey);

  // 在重建 DOM 前记录用户当前滚动位置，防止在往上翻看历史时被后台刷新强行拉回底部
  let savedScroll = null;
  if (tab) {
    if (container.dataset.renderedTabId === tab.id && container.scrollHeight > 0) {
      const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
      savedScroll = { scrollTop: container.scrollTop, atBottom: dist < 80 };
      app.scrollPositions.set(tab.id, savedScroll);
    } else {
      savedScroll = app.scrollPositions.get(tab.id) || null;
    }
  }

  if (!tab) {
    const meta = getColMeta(colKey);
    const cliInfo = !isMachineView() && app.cliStatus?.[colKey] ? app.cliStatus[colKey] : null;
    const cliBadgeHtml = cliInfo
      ? cliInfo.installed
        ? `<div class="empty-cli-badge">✓ 已检测到本机 ${escapeHtml(meta.name)} CLI，可立即开干</div>`
        : `<div class="empty-cli-badge is-missing">未检测到本机 ${escapeHtml(meta.name)} CLI · 可在「设置」查看安装方式</div>`
      : '';
    container.innerHTML = `
      <div class="empty-state">
        ${cliBadgeHtml}
        <h3>${escapeHtml(meta.name)} 准备就绪</h3>
        <p>选一个项目目录直接开始干活，或先开个纯聊天窗口随手问问题。</p>
        <div class="empty-state-actions">
          <button type="button" class="btn-primary" data-empty-new="${colKey}">＋ 打开项目开始</button>
          <button type="button" class="btn-secondary" data-empty-chat="${colKey}">💬 快速纯聊天</button>
        </div>
      </div>
    `;
    container.querySelector(`[data-empty-new="${colKey}"]`).onclick = () => openNewTabModal(colKey);
    container.querySelector(`[data-empty-chat="${colKey}"]`).onclick = async () => {
      await openNewTabModal(colKey);
      applyNewTabMode('chat');
    };
    return;
  }

  const msgs = app.transcripts.get(tab.id) || [];
  if (!msgs.length) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>${escapeHtml(tab.title)}</h3>
        <p>已绑定 <strong>${tab.machine}</strong> · <code>${escapeHtml(tab.projectPath.replace(/^\/Users\/[^/]+/, '~'))}</code><br>支持直接发问、⌘V 粘贴截图、选中回复转发给其他栏。</p>
      </div>
    `;
    return;
  }

  container.innerHTML = msgs
    .map((m) => {
      if (m.role === 'system') {
        return `<div class="msg-item system"><span class="msg-system-pill">${escapeHtml(m.text)}</span></div>`;
      }
      if (m.role === 'user') {
        const attsHtml = (m.attachments || [])
          .map((a) => {
            const label = a.originalName || a.filename || '附件';
            if (isImageAttachmentObj(a)) {
              return `<img class="msg-thumb" src="${escapeHtml(a.previewUrl)}" alt="${escapeHtml(label)}" />`;
            }
            return `<a class="msg-file-chip" href="${escapeHtml(a.previewUrl || '#')}" target="_blank" rel="noopener" title="${escapeHtml(label)}"><span>📄</span><span class="msg-file-name">${escapeHtml(label)}</span></a>`;
          })
          .join('');
        const isEnUser = getActiveLang() === 'en';
        const replyQuoteHtml = m.replyTo?.excerpt
          ? `<button type="button" class="msg-reply-quote" data-jump-msg="${escapeHtml(m.replyTo.messageId || '')}" title="${isEnUser ? 'Jump to quoted message' : '点击跳回原消息'}"><span class="msg-reply-icon">↩</span><span class="msg-reply-text">${escapeHtml(m.replyTo.excerpt.replace(/\s+/g, ' ').slice(0, 140))}</span></button>`
          : '';
        const steerTag = m.steered ? `<span class="steer-tag">${isEnUser ? '⚡ Steered' : '⚡ 中途插话'}</span>` : '';
        return `<div class="msg-item user" data-msg-id="${m.id}">
          <div class="msg-bubble">${replyQuoteHtml}${steerTag}${escapeHtml(m.text)}${attsHtml ? `<div class="msg-attachments">${attsHtml}</div>` : ''}</div>
          ${
            m.text
              ? `<div class="msg-footer user-footer">
                  <div class="msg-actions">
                    <button type="button" class="tiny-btn" data-reply-msg="${m.id}" title="${isEnUser ? 'Quote and reply' : '引用这条消息继续回复'}">${isEnUser ? '↩ Reply' : '↩ 回复'}</button>
                    <button type="button" class="tiny-btn" data-copy-msg="${m.id}">${isEnUser ? 'Copy' : '复制'}</button>
                  </div>
                </div>`
              : ''
          }
        </div>`;
      }
      const isActiveLast =
        Boolean(app.running[tab.id]) &&
        m.status === 'running' &&
        msgs[msgs.length - 1]?.id === m.id;
      const isStreaming = isActiveLast;
      const isStaleRunning = m.status === 'running' && !isActiveLast;
      const isRestartInterrupted =
        (m.status === 'interrupted' && Boolean(m.interruptedByRestart || m.interruptReason)) || isStaleRunning;
      const showRestartBanner = isRestartInterrupted && !m.resumed && !app.running[tab.id];
      const isEmptyDone = !m.text && !isStreaming && !isRestartInterrupted && !m.error;
      const toolCount = (m.tools || []).length;
      const bodyHtml = m.text
        ? renderMarkdown(m.text)
        : isStreaming
          ? renderLiveWorkingHtml(tab.id, m.tools)
          : isRestartInterrupted && m.resumed
            ? '<span style="color:var(--text-muted);font-size:12px">（该轮因服务重启中断，已一键续接）</span>'
            : isEmptyDone
              ? `<span style="color:var(--text-muted);font-size:12px">${
                  toolCount > 0
                    ? `（本轮已执行 ${toolCount} 步操作但未返回文字总结，可点下方「继续」让它接着干或汇报结果）`
                    : '（本轮已结束但未返回文字内容，可点下方「继续」催它接着干）'
                }</span>`
              : '';
      const restartBannerHtml = showRestartBanner
        ? `<div class="msg-restart-banner">
            <div class="msg-restart-info">
              <div class="msg-restart-title">⚠ 服务重启，会话中断</div>
              <div class="msg-restart-desc">${
                tab.sessionId
                  ? `已保留原会话（<code>${escapeHtml(tab.sessionId.slice(0, 8))}</code>），点「一键接着聊」将自动用 ${escapeHtml(getResumeMethodLabel(tab.provider))} 续接。`
                  : '中断前尚未生成会话 ID，点「一键接着聊」将自动重发上一条指令。'
              }</div>
            </div>
            <div class="msg-restart-actions">
              <button type="button" class="btn-primary msg-resume-btn" data-resume-tab="${escapeHtml(tab.id)}" data-resume-msg="${escapeHtml(m.id)}">一键接着聊</button>
              ${
                tab.sessionId
                  ? `<button type="button" class="tiny-btn" data-sync-interrupted="${escapeHtml(tab.id)}" title="检查本地历史，若其实已跑完可同步回来">载入历史</button>`
                  : ''
              }
            </div>
          </div>`
        : '';
      const isAuthErr = Boolean(m.error && /not logged in|\/login|unauthorized|login/i.test(m.error));
      const errHtml = m.error
        ? `<div class="msg-error">
            <div>${escapeHtml(m.error)}</div>
            ${
              isAuthErr
                ? `<div style="margin-top:6px"><button type="button" class="tiny-btn" data-open-auth-machine="${escapeHtml(tab.machine)}">去登录 / 切换账号</button></div>`
                : ''
            }
          </div>`
        : '';
      const isLastMsg = msgs[msgs.length - 1]?.id === m.id;
      const doneDurText =
        m.createdAt && m.finishedAt
          ? (() => {
              const sec = Math.max(0, Math.round((new Date(m.finishedAt) - new Date(m.createdAt)) / 1000));
              return sec > 0 ? ` · ${formatDurationSec(sec)}` : '';
            })()
          : '';
      const statusLabel = isStreaming
        ? m.text
          ? renderLiveWorkingHtml(tab.id, m.tools)
          : ''
        : isRestartInterrupted
          ? m.resumed
            ? '服务重启，会话中断（已续接）'
            : '服务重启，会话中断'
          : m.status === 'interrupted'
            ? '已中断'
            : m.status === 'error'
              ? '出错'
              : m.status === 'completed' || isLastMsg
                ? `${getActiveLang() === 'en' ? '✓ Done' : '✓ 已结束'}${doneDurText}`
                : '';
      const isEnMsg = getActiveLang() === 'en';
      const continueBtnHtml =
        isLastMsg && !isStreaming && !app.running[tab.id]
          ? `<button type="button" class="tiny-btn" data-continue-tab="${escapeHtml(tab.id)}" title="${isEnMsg ? 'Send Continue to keep going' : '快速发送「继续」，催 AI 接着干活'}">${isEnMsg ? 'Continue' : '继续'}</button>`
          : '';
      const isProcessed = getTabBookmarkIds(tab).includes(m.id);
      const processedBtnHtml = `<button type="button" class="tiny-btn processed-btn${isProcessed ? ' active' : ''}" data-processed-msg="${m.id}" aria-pressed="${isProcessed ? 'true' : 'false'}" title="${escapeHtml(isProcessed ? tr('flag.tipClear') : tr('flag.tipSet'))}">${escapeHtml(isProcessed ? tr('flag.readHere') : '⚐')}</button>`;
      const readDividerHtml = isProcessed
        ? `<div class="msg-read-divider" data-read-divider="${m.id}"><span>${escapeHtml(tr('flag.divider'))}</span></div>`
        : '';
      return `<div class="msg-item assistant${isProcessed ? ' is-processed' : ''}" data-msg-id="${m.id}" data-provider="${tab.provider}">
        ${renderToolsHtml(m.tools, isStreaming)}
        <div class="msg-bubble md-body${isStreaming && m.text ? ' streaming-cursor' : ''}" data-md-body="${m.id}">${bodyHtml}</div>
        ${restartBannerHtml}
        ${errHtml}
        <div class="msg-footer">
          <span>${isStreaming && m.text ? statusLabel : escapeHtml(statusLabel)}</span>
          ${
            m.text
              ? `<div class="msg-actions">
                  ${continueBtnHtml}
                  <button type="button" class="tiny-btn" data-reply-msg="${m.id}" title="${isEnMsg ? 'Quote and reply to this message' : '引用这条消息继续回复'}">${isEnMsg ? '↩ Reply' : '↩ 回复'}</button>
                  <button type="button" class="tiny-btn" data-later-msg="${m.id}" title="${isEnMsg ? 'Save to Inbox' : '存入待处理'}">${isEnMsg ? '+ Inbox' : '＋待处理'}</button>
                  <button type="button" class="tiny-btn" data-copy-msg="${m.id}">${isEnMsg ? 'Copy' : '复制'}</button>
                  <button type="button" class="tiny-btn" data-forward-msg="${m.id}">${isEnMsg ? 'Handoff…' : '转发到…'}</button>
                  ${processedBtnHtml}
                </div>`
              : !isStreaming
                ? `<div class="msg-actions">${continueBtnHtml}${processedBtnHtml}</div>`
                : ''
          }
        </div>
        ${readDividerHtml}
      </div>`;
    })
    .join('');

  // 若最后一条是用户消息且当前不在运行（例如外部同步覆盖或 CLI 静默退出未生成回复气泡），给出明确提醒与一键重试
  const lastMsg = msgs[msgs.length - 1];
  if (lastMsg?.role === 'user' && !app.running[tab.id] && !app.externalRunning.has(tab.id)) {
    const orphanEl = document.createElement('div');
    orphanEl.className = 'msg-orphan-banner';
    orphanEl.innerHTML = `
      <span>⚠ 上一条消息未收到回复（进程已停止或静默退出）</span>
      <button type="button" class="tiny-btn" data-retry-orphan-tab="${escapeHtml(tab.id)}">重试这条</button>
    `;
    container.appendChild(orphanEl);
  }

  container.querySelectorAll('[data-continue-tab]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/tabs/${tab.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ prompt: '继续' }),
        });
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });
  container.querySelectorAll('[data-retry-orphan-tab]').forEach((btn) => {
    btn.onclick = async () => {
      const lastUser = [...msgs].reverse().find((x) => x.role === 'user');
      const retryPrompt = (lastUser?.text || '').trim() || '继续';
      btn.disabled = true;
      try {
        await api(`/api/tabs/${tab.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ prompt: retryPrompt }),
        });
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });

  container.querySelectorAll('[data-reply-msg]').forEach((btn) => {
    btn.onclick = () => {
      const m = msgs.find((x) => x.id === btn.dataset.replyMsg);
      if (!m?.text) return;
      setPendingReplyForTab(tab, {
        messageId: m.id,
        role: m.role === 'user' ? 'user' : 'assistant',
        excerpt: m.text.trim().slice(0, 500),
      });
    };
  });
  container.querySelectorAll('[data-jump-msg]').forEach((btn) => {
    btn.onclick = () => {
      const targetId = btn.dataset.jumpMsg;
      if (!targetId) return;
      const targetEl = container.querySelector(`.msg-item[data-msg-id="${CSS.escape(targetId)}"]`);
      if (!targetEl) {
        showToast('未在当前记录中找到原消息');
        return;
      }
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetEl.classList.remove('reply-jump-flash');
      void targetEl.offsetWidth;
      targetEl.classList.add('reply-jump-flash');
      setTimeout(() => targetEl.classList.remove('reply-jump-flash'), 1500);
    };
  });
  container.querySelectorAll('[data-later-msg]').forEach((btn) => {
    btn.onclick = async () => {
      const m = msgs.find((x) => x.id === btn.dataset.laterMsg);
      if (!m?.text) return;
      await saveToLater({
        text: m.text,
        sourceTabId: tab.id,
        sourceTitle: tab.title,
        sourceProvider: tab.provider,
        sourceMachine: tab.machine,
      });
    };
  });
  // 绑定消息内复制与转发按钮
  container.querySelectorAll('[data-copy-msg]').forEach((btn) => {
    btn.onclick = async () => {
      const m = msgs.find((x) => x.id === btn.dataset.copyMsg);
      if (m?.text) {
        const ok = await copyText(m.text);
        if (ok) {
          const old = btn.textContent;
          btn.textContent = '✓ 已复制';
          setTimeout(() => (btn.textContent = old), 1300);
          showToast('已复制内容');
        } else {
          showToast('复制失败，请手动选中复制');
        }
      }
    };
  });
  container.querySelectorAll('[data-forward-msg]').forEach((btn) => {
    btn.onclick = (e) => {
      const m = msgs.find((x) => x.id === btn.dataset.forwardMsg);
      if (m?.text) {
        openForwardMenu(tab, m.text, e.clientX, e.clientY);
      }
    };
  });
  container.querySelectorAll('[data-processed-msg]').forEach((btn) => {
    btn.onclick = async () => {
      const msgId = btn.dataset.processedMsg;
      const prevIds = getTabBookmarkIds(tab);
      const exists = prevIds.includes(msgId);
      const nextIds = exists ? prevIds.filter((id) => id !== msgId) : [...prevIds, msgId];
      tab.processedMessageIds = nextIds;
      tab.processedMessageId = nextIds.length ? nextIds[nextIds.length - 1] : null;
      updateProcessedMarkerDom(colKey, nextIds);
      try {
        await api(`/api/tabs/${tab.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ processedMessageIds: nextIds }),
        });
      } catch (err) {
        tab.processedMessageIds = prevIds;
        tab.processedMessageId = prevIds.length ? prevIds[prevIds.length - 1] : null;
        updateProcessedMarkerDom(colKey, prevIds);
        showToast(err.message);
      }
    };
  });
  container.querySelectorAll('[data-copy-code]').forEach((btn) => {
    btn.onclick = async () => {
      const ok = await copyText(decodeURIComponent(btn.dataset.copyCode));
      if (ok) {
        btn.textContent = '已复制';
        setTimeout(() => (btn.textContent = '复制'), 1200);
      }
    };
  });
  container.querySelectorAll('[data-later-code]').forEach((btn) => {
    btn.onclick = async () => {
      const content = decodeURIComponent(btn.dataset.laterCode || '').trim();
      if (!content) return;
      await saveToLater({
        text: content,
        sourceTabId: tab.id,
        sourceTitle: tab.title,
        sourceProvider: tab.provider,
        sourceMachine: tab.machine,
      });
    };
  });
  container.querySelectorAll('[data-forward-code]').forEach((btn) => {
    btn.onclick = (e) => {
      const content = decodeURIComponent(btn.dataset.forwardCode || '').trim();
      if (!content) return;
      const msgEl = btn.closest('.msg-item');
      openForwardMenu(tab, content, e.clientX, e.clientY, {
        isWholeMessage: false,
        sourceMsgId: msgEl?.dataset?.msgId || null,
        sourceRole: msgEl?.classList?.contains('user') ? 'user' : 'assistant',
      });
    };
  });
  container.querySelectorAll('[data-open-auth-machine]').forEach((btn) => {
    btn.onclick = () => openAuthModal(btn.dataset.openAuthMachine);
  });
  container.querySelectorAll('[data-resume-tab]').forEach((btn) => {
    btn.onclick = async () => {
      const targetTabId = btn.dataset.resumeTab;
      const msgId = btn.dataset.resumeMsg;
      btn.disabled = true;
      btn.textContent = '正在续接…';
      try {
        const res = await api(`/api/tabs/${targetTabId}/resume`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const targetMsg = msgs.find((x) => x.id === msgId);
        if (targetMsg) targetMsg.resumed = true;
        showToast(res.resumedSessionId ? '已自动续接原会话，继续执行中' : '已自动重发上一条指令');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '一键接着聊';
        showToast(`续接失败：${err.message}`);
      }
    };
  });
  container.querySelectorAll('[data-sync-interrupted]').forEach((btn) => {
    btn.onclick = async () => {
      const targetTabId = btn.dataset.syncInterrupted;
      btn.disabled = true;
      btn.textContent = '同步中…';
      try {
        const res = await api(`/api/tabs/${targetTabId}/sync-history`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        app.transcripts.set(targetTabId, res.messages || []);
        renderColumnChat(colKey, true);
        showToast(res.importedCount ? `已同步 ${res.importedCount} 条历史记录` : '未找到更新的历史记录');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '载入历史';
        showToast(`同步失败：${err.message}`);
      }
    };
  });

  container.dataset.renderedTabId = tab.id;
  const shouldScrollBottom =
    scrollToBottom === 'force' ||
    (scrollToBottom === true && (!savedScroll || savedScroll.atBottom));

  if (shouldScrollBottom) {
    scrollChatToBottom(colKey);
    app.scrollPositions.set(tab.id, { scrollTop: container.scrollHeight, atBottom: true });
  } else if (savedScroll && typeof savedScroll.scrollTop === 'number') {
    const targetTop = savedScroll.scrollTop;
    container.scrollTop = targetTop;
    requestAnimationFrame(() => {
      const el = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
      if (el && el.dataset.renderedTabId === tab.id) {
        el.scrollTop = targetTop;
      }
    });
  }
  renderChatAnchorRail(colKey);
}

function updateProcessedMarkerDom(colKey, processedIdsOrSingle) {
  const container = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
  if (!container) return;
  const idList = Array.isArray(processedIdsOrSingle)
    ? processedIdsOrSingle.filter(Boolean)
    : processedIdsOrSingle
      ? [processedIdsOrSingle]
      : [];
  const idSet = new Set(idList);
  container.querySelectorAll('[data-read-divider]').forEach((el) => el.remove());
  container.querySelectorAll('.msg-item.assistant').forEach((item) => {
    const active = idSet.has(item.dataset.msgId);
    item.classList.toggle('is-processed', active);
    if (active) {
      const div = document.createElement('div');
      div.className = 'msg-read-divider';
      div.dataset.readDivider = item.dataset.msgId;
      div.innerHTML = `<span>${escapeHtml(tr('flag.divider'))}</span>`;
      item.appendChild(div);
    }
  });
  container.querySelectorAll('[data-processed-msg]').forEach((btn) => {
    const active = idSet.has(btn.dataset.processedMsg);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.textContent = active ? tr('flag.readHere') : '⚐';
    btn.title = active ? tr('flag.tipClear') : tr('flag.tipSet');
  });
  renderChatAnchorRail(colKey);
}

function scrollChatToBottom(colKey) {
  const scrollNow = () => {
    const el = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
    if (el) el.scrollTop = el.scrollHeight;
  };
  scrollNow();
  requestAnimationFrame(scrollNow);
}

function scrollAllVisibleChatsToBottom() {
  for (const k of getVisibleColumns()) {
    scrollChatToBottom(k);
  }
}

function flushStreamingMessageDom(tabId) {
  const entry = app.streamRenderTimers.get(tabId);
  if (!entry) return;
  app.streamRenderTimers.delete(tabId);
  const { msg } = entry;
  const found = findTabLocal(tabId);
  const colKey = found ? getColumnKeyForTab(found.tab) : null;
  if (!colKey || getActiveTabId(colKey) !== tabId) return;
  const bodyEl = els.columnsContainer.querySelector(`[data-md-body="${msg.id}"]`);
  if (!bodyEl) {
    renderColumnChat(colKey, true);
    return;
  }
  const chatEl = els.columnsContainer.querySelector(`[data-chat="${colKey}"]`);
  const nearBottom = chatEl && chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
  bodyEl.classList.add('streaming-cursor');
  bodyEl.innerHTML = renderMarkdown(msg.text);
  if (nearBottom && chatEl) {
    chatEl.scrollTop = chatEl.scrollHeight;
  }
}

function updateStreamingMessageDom(tabId, msg) {
  const existing = app.streamRenderTimers.get(tabId);
  if (existing) {
    // 只更新最新文本，等当前节流窗口到点统一渲染一次，避免每秒几十次全量 Markdown 解析卡死输入法
    existing.msg = msg;
    return;
  }
  const isTypingIme = app.imeComposingColumns.size > 0;
  const delayMs = isTypingIme ? 180 : 75;
  const entry = { msg, timer: null };
  entry.timer = setTimeout(() => {
    requestAnimationFrame(() => flushStreamingMessageDom(tabId));
  }, delayMs);
  app.streamRenderTimers.set(tabId, entry);
}

function renderApprovalBar(provider) {
  const root = els.columnsContainer.querySelector(`[data-approval-root="${provider}"]`);
  if (!root) return;
  const tab = getActiveTab(provider);
  const list = tab ? app.approvals.get(tab.id) || [] : [];
  if (!list.length) {
    root.innerHTML = '';
    return;
  }
  const isEnAppr = getActiveLang() === 'en';
  root.innerHTML = list
    .map((a) => {
      const { title, reason } = formatApprovalDisplay(a, isEnAppr);
      const dis = app.submittingApprovals.has(a.approvalId) ? ' disabled' : '';
      return `<div class="approval-bar" data-approval-id="${a.approvalId}">
      <div class="approval-title">⚠ ${escapeHtml(title)}</div>
      ${a.command ? `<div class="approval-cmd">${escapeHtml(a.command)}</div>` : ''}
      ${reason ? `<div style="font-size:12px;color:var(--text-secondary)">${escapeHtml(reason)}</div>` : ''}
      <div class="approval-actions">
        <button type="button" class="btn-primary" data-dec="accept"${dis}>${isEnAppr ? 'Approve once' : '同意一次'}</button>
        <button type="button" class="btn-secondary" data-dec="acceptForSession"${dis}>${isEnAppr ? 'Allow session' : '本会话放行'}</button>
        <button type="button" class="btn-danger" data-dec="decline"${dis}>${isEnAppr ? 'Deny' : '拒绝'}</button>
      </div>
    </div>`;
    })
    .join('');

  root.querySelectorAll('.approval-bar').forEach((bar) => {
    const approvalId = bar.dataset.approvalId;
    bar.querySelectorAll('[data-dec]').forEach((btn) => {
      btn.onclick = async () => {
        if (app.submittingApprovals.has(approvalId)) return;
        app.submittingApprovals.add(approvalId);
        bar.querySelectorAll('[data-dec]').forEach((b) => { b.disabled = true; });
        try {
          await api(`/api/tabs/${tab.id}/approval`, {
            method: 'POST',
            body: JSON.stringify({ approvalId, decision: btn.dataset.dec }),
          });
        } catch (err) {
          app.submittingApprovals.delete(approvalId);
          bar.querySelectorAll('[data-dec]').forEach((b) => { b.disabled = false; });
          showToast(err.message);
        }
      };
    });
  });
}

function setPendingReplyForTab(tab, replyObj) {
  if (!tab || !replyObj?.excerpt) return;
  app.pendingReply.set(tab.id, {
    messageId: replyObj.messageId || null,
    role: replyObj.role === 'user' ? 'user' : 'assistant',
    excerpt: String(replyObj.excerpt).trim().slice(0, 500),
  });
  const colKey = getColumnKeyForTab(tab);
  if (colKey) {
    renderComposer(colKey);
    const ta = els.columnsContainer.querySelector(`[data-input="${colKey}"]`);
    ta?.focus();
  }
}

function getTabSuggestions(tab) {
  if (!tab || app.running[tab.id]) return [];
  const msgs = app.transcripts.get(tab.id) || [];
  if (!msgs.length) return [];
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== 'assistant' || !last.text || last.status === 'running') return [];
  const key = `${last.id}:${last.text.length}`;
  const cached = app.suggestionCache.get(tab.id);
  if (cached && cached.key === key) return cached.items;
  const items = extractNextStepSuggestions(last.text, { max: 3 });
  app.suggestionCache.set(tab.id, { key, items });
  return items;
}

function renderComposer(provider) {
  const root = els.columnsContainer.querySelector(`[data-composer="${provider}"]`);
  if (!root) return;
  const tab = getActiveTab(provider);
  if (!tab) {
    root.innerHTML = '';
    return;
  }
  const prevTa = root.querySelector(`[data-input="${provider}"]`);
  // 若用户正在用中文/日文等 IME 拼字选词，绝对不销毁重建 textarea，改在选完字后立刻补刷
  if (prevTa && (prevTa.dataset.composing === '1' || app.imeComposingColumns.has(provider))) {
    app.pendingComposerRender.add(provider);
    return;
  }
  app.pendingComposerRender.delete(provider);
  const wasFocused = Boolean(prevTa && document.activeElement === prevTa);
  const selStart = wasFocused ? prevTa.selectionStart : null;
  const selEnd = wasFocused ? prevTa.selectionEnd : null;
  const draft = app.drafts.get(tab.id) || '';
  const uploads = app.pendingUploads.get(tab.id) || [];
  const queue = app.queues.get(tab.id) || [];
  const isRunning = Boolean(app.running[tab.id]);

  const isEnComp = getActiveLang() === 'en';
  const queueHtml = queue.length
    ? `<div class="queue-panel">
        <div class="queue-header">${isEnComp ? `Queued (${queue.length} · runs automatically after current turn)` : `待处理队列（${queue.length} 条 · 当前轮结束后自动依次执行）`}</div>
        ${queue
          .map(
            (q, i) => `<div class="queue-item" data-q-id="${q.id}">
            <span class="queue-idx">#${i + 1}</span>
            <span class="queue-text" title="${escapeHtml(q.prompt)}">${escapeHtml(q.prompt)}</span>
            <button type="button" class="tiny-btn" data-q-steer="${q.id}" title="${
              isEnComp
                ? (tab.provider === 'codex' ? 'Steer current turn natively' : 'Interrupt current turn and run immediately')
                : (tab.provider === 'codex' ? '直接插进当前轮转向（原生 steer）' : '停掉当前轮并立即插队执行这条')
            }">${isEnComp ? '⚡ Steer' : '⚡ 插队'}</button>
            <button type="button" class="tiny-btn" data-q-rm="${q.id}" title="${isEnComp ? 'Remove from queue' : '从队列移除'}">✕</button>
          </div>`,
          )
          .join('')}
      </div>`
    : '';

  const pendingReply = app.pendingReply.get(tab.id) || null;
  const replyBarHtml = pendingReply
    ? `<div class="composer-reply-bar">
        <span class="composer-reply-label">↩ 回复${pendingReply.role === 'user' ? '自己' : ' AI'}：</span>
        <span class="composer-reply-excerpt" title="${escapeHtml(pendingReply.excerpt)}">${escapeHtml(pendingReply.excerpt.replace(/\s+/g, ' ').slice(0, 120))}</span>
        <button type="button" class="tiny-btn" data-cancel-reply="${provider}" title="取消引用 (Esc)">✕</button>
      </div>`
    : '';

  const suggestions = isRunning ? [] : getTabSuggestions(tab);
  const primarySuggestion = suggestions[0] || '';
  const showSuggestions = !isRunning && !draft.trim() && !pendingReply && suggestions.length > 0;
  const suggestionsHtml = suggestions.length
    ? `<div class="composer-suggestions${showSuggestions ? '' : ' hidden'}" data-suggestions-bar="${provider}">
        <span class="suggestion-tab-hint" title="输入框为空时按 Tab 一键填入第一条建议">Tab</span>
        ${suggestions
          .map(
            (s, idx) =>
              `<button type="button" class="suggestion-chip" data-suggestion-idx="${idx}" title="${escapeHtml(s)}">↳ ${escapeHtml(s)}</button>`,
          )
          .join('')}
      </div>`
    : '';

  root.innerHTML = `
    ${queueHtml}
    ${replyBarHtml}
    ${suggestionsHtml}
    <div class="pending-attachments" data-pending-att="${provider}">
      ${uploads
        .map((u) => {
          const label = u.originalName || u.filename || '附件';
          if (isImageAttachmentObj(u)) {
            return `<div class="att-chip" title="${escapeHtml(label)}">
          <img src="${escapeHtml(u.previewUrl)}" alt="${escapeHtml(label)}" />
          <button type="button" class="att-remove" data-rm-att="${u.id}">✕</button>
        </div>`;
          }
          return `<div class="att-chip att-file-chip" title="${escapeHtml(label)}">
          <span class="att-file-icon">📄</span>
          <span class="att-file-name">${escapeHtml(label)}</span>
          <button type="button" class="att-remove" data-rm-att="${u.id}">✕</button>
        </div>`;
        })
        .join('')}
    </div>
    <div class="composer-box">
      <textarea
        class="composer-textarea"
        data-input="${provider}"
        rows="1"
        placeholder="${
          isRunning
            ? (getActiveLang() === 'en' ? 'AI is working… press Enter to queue next message' : 'AI 正在干活，继续打字按 Enter 可排队逐条处理…')
            : primarySuggestion
              ? escapeHtml(getActiveLang() === 'en' ? `Suggestion: ${primarySuggestion} (Tab to fill)` : `建议：${primarySuggestion}（按 Tab 填入）`)
              : (getActiveLang() === 'en'
                  ? `Message ${PROVIDER_META[tab.provider].name} (${tab.machine})… Enter to send, Shift+Enter for newline, paste or drop images`
                  : `给 ${PROVIDER_META[tab.provider].name}（${tab.machine}）发消息… Enter 发送，Shift+Enter 换行，支持拖入文件/图片 · ⌘V 贴图`)
        }"
      >${escapeHtml(draft)}</textarea>
      <div class="composer-btns">
        <input type="file" multiple class="hidden" data-file-input="${provider}" />
        <button type="button" class="icon-btn" data-pick-img="${provider}" title="${getActiveLang() === 'en' ? 'Attach images or files (up to 15MB)' : '上传图片或文件附件（PDF / 文档 / 日志 / 代码等，最大 15MB）'}">📎</button>
        ${
          isRunning
            ? `<button type="button" class="btn-primary" data-send-btn="${provider}" title="${getActiveLang() === 'en' ? 'Add to queue' : '加入待处理队列'}">${getActiveLang() === 'en' ? 'Queue' : '排队'}</button>
               <button type="button" class="btn-danger" data-stop-btn="${provider}" title="${getActiveLang() === 'en' ? 'Stop run (Esc)' : '停止当前生成 (Esc)'}">${getActiveLang() === 'en' ? 'Stop' : '停止'}</button>`
            : `<button type="button" class="btn-primary" data-send-btn="${provider}">${getActiveLang() === 'en' ? 'Send' : '发送'}</button>`
        }
      </div>
    </div>
  `;

  const ta = root.querySelector(`[data-input="${provider}"]`);
  const autoResize = () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  };
  autoResize();
  if (wasFocused) {
    ta.focus();
    if (selStart !== null && selEnd !== null) {
      try {
        ta.setSelectionRange(selStart, selEnd);
      } catch {}
    }
  }

  const suggestionsBar = root.querySelector(`[data-suggestions-bar="${provider}"]`);
  const applySuggestionText = (text) => {
    if (!text) return;
    ta.value = text;
    app.drafts.set(tab.id, text);
    autoResize();
    suggestionsBar?.classList.add('hidden');
    ta.focus();
    try {
      ta.setSelectionRange(text.length, text.length);
    } catch {}
  };

  root.querySelectorAll('[data-suggestion-idx]').forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.suggestionIdx);
      if (suggestions[idx]) applySuggestionText(suggestions[idx]);
    };
  });

  let imeComposing = false;
  let lastImeEndAt = 0;

  ta.addEventListener('input', (e) => {
    app.drafts.set(tab.id, ta.value);
    persistDrafts();
    if (!imeComposing && !e.isComposing) {
      autoResize();
    }
    if (suggestionsBar) {
      suggestionsBar.classList.toggle('hidden', Boolean(ta.value.trim()));
    }
  });

  ta.addEventListener('compositionstart', () => {
    imeComposing = true;
    ta.dataset.composing = '1';
    app.imeComposingColumns.add(provider);
  });

  ta.addEventListener('compositionend', () => {
    imeComposing = false;
    delete ta.dataset.composing;
    app.imeComposingColumns.delete(provider);
    lastImeEndAt = Date.now();
    app.drafts.set(tab.id, ta.value);
    autoResize();
    if (app.pendingComposerRender.has(provider)) {
      app.pendingComposerRender.delete(provider);
      setTimeout(() => renderComposer(provider), 40);
    }
  });

  ta.addEventListener('blur', () => {
    if (imeComposing || ta.dataset.composing === '1') {
      imeComposing = false;
      delete ta.dataset.composing;
      app.imeComposingColumns.delete(provider);
      if (app.pendingComposerRender.has(provider)) {
        app.pendingComposerRender.delete(provider);
        setTimeout(() => renderComposer(provider), 40);
      }
    }
  });

  ta.addEventListener('keydown', (e) => {
    const inIme =
      e.isComposing ||
      imeComposing ||
      e.keyCode === 229 ||
      Date.now() - lastImeEndAt < 120;
    if (e.key === 'Tab' && !e.shiftKey && !inIme && !ta.value.trim() && primarySuggestion) {
      e.preventDefault();
      applySuggestionText(primarySuggestion);
    } else if (e.key === 'Enter' && !e.shiftKey && !inIme) {
      e.preventDefault();
      sendCurrentMessage(provider);
    } else if (e.key === 'Escape' && app.running[tab.id]) {
      stopCurrentMessage(provider);
    } else if (e.key === 'Escape' && app.pendingReply.has(tab.id)) {
      app.pendingReply.delete(tab.id);
      renderComposer(provider);
    }
  });

  ta.addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])].filter((it) => it.type.startsWith('image/'));
    if (!items.length) return;
    e.preventDefault();
    for (const item of items) {
      const file = item.getAsFile();
      if (file) await uploadImageForTab(tab, file);
    }
  });

  const fileInput = root.querySelector(`[data-file-input="${provider}"]`);
  root.querySelector(`[data-pick-img="${provider}"]`).onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    for (const file of fileInput.files || []) {
      await uploadImageForTab(tab, file);
    }
    fileInput.value = '';
  };

  const cancelReplyBtn = root.querySelector(`[data-cancel-reply="${provider}"]`);
  if (cancelReplyBtn) {
    cancelReplyBtn.onclick = () => {
      app.pendingReply.delete(tab.id);
      renderComposer(provider);
    };
  }

  root.querySelectorAll('[data-rm-att]').forEach((btn) => {
    btn.onclick = () => {
      const next = (app.pendingUploads.get(tab.id) || []).filter((u) => u.id !== btn.dataset.rmAtt);
      app.pendingUploads.set(tab.id, next);
      renderComposer(provider);
    };
  });

  root.querySelectorAll('[data-q-rm]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/api/tabs/${tab.id}/queue/${btn.dataset.qRm}`, { method: 'DELETE' });
      } catch (err) {
        showToast(err.message);
      }
    };
  });

  root.querySelectorAll('[data-q-steer]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const res = await api(`/api/tabs/${tab.id}/queue/${btn.dataset.qSteer}/steer`, { method: 'POST' });
        showToast(res.mode === 'native_steer' ? '已实时插入当前回合转向' : '正在切过去立即处理这条消息');
      } catch (err) {
        showToast(err.message);
      }
    };
  });

  root.querySelector(`[data-send-btn="${provider}"]`).onclick = () => {
    sendCurrentMessage(provider);
  };

  const stopBtn = root.querySelector(`[data-stop-btn="${provider}"]`);
  if (stopBtn) {
    stopBtn.onclick = () => stopCurrentMessage(provider);
  }
}

function renderComposerState(provider) {
  renderComposer(provider);
}

async function uploadImageForTab(tab, file) {
  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const saved = await api('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({
        machine: tab.machine,
        filename: file.name || 'attachment.bin',
        mimeType: file.type || 'application/octet-stream',
        base64,
      }),
    });
    const list = app.pendingUploads.get(tab.id) || [];
    list.push(saved);
    app.pendingUploads.set(tab.id, list);
    const colKey = getColumnKeyForTab(tab);
    if (colKey) renderComposer(colKey);
    showToast(`${saved.isImage === false ? '附件' : '图片'}已传至 ${tab.machine}`);
  } catch (err) {
    showToast(`附件上传失败：${err.message}`);
  }
}

function isFileDragEvent(e) {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

function attachColumnFileDrop(col, colKey) {
  let dragDepth = 0;
  const overlay = col.querySelector(`[data-drop-overlay="${colKey}"]`);
  const box = overlay?.querySelector('.drop-overlay-box');
  const colName = getColMeta(colKey).name;

  const setVisible = (show) => {
    if (!overlay) return;
    if (show) {
      const tab = getActiveTab(colKey);
      if (box) {
        box.textContent = tab
          ? `松开鼠标，添加文件/图片到 ${PROVIDER_META[tab.provider].name} · ${tab.title}（${tab.machine}）`
          : `请先在 ${colName} 栏打开一个项目 Tab`;
      }
      overlay.classList.remove('hidden');
    } else {
      overlay.classList.add('hidden');
    }
  };

  col.addEventListener('dragenter', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    dragDepth++;
    setVisible(true);
  });

  col.addEventListener('dragover', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  col.addEventListener('dragleave', (e) => {
    if (!isFileDragEvent(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setVisible(false);
  });

  col.addEventListener('drop', async (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    setVisible(false);

    const tab = getActiveTab(colKey);
    if (!tab) {
      showToast(`请先在 ${colName} 栏新建或打开一个项目 Tab`);
      return;
    }

    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;

    for (const file of files) {
      await uploadImageForTab(tab, file);
    }
    const ta = col.querySelector(`[data-input="${colKey}"]`);
    ta?.focus();
  });
}

async function sendCurrentMessage(provider) {
  const tab = getActiveTab(provider);
  if (!tab) return;
  if (app.networkState === 'offline') {
    persistDrafts();
    const isEn = getActiveLang() === 'en';
    showToast(
      isEn
        ? 'You are offline — draft saved locally, ready to send once reconnected'
        : '当前离线，草稿已自动保存在本地，网络恢复后即可发送',
    );
    probeServerHealth();
    return;
  }
  const ta = els.columnsContainer.querySelector(`[data-input="${provider}"]`);
  const prompt = (ta?.value || '').trim();
  const attachments = app.pendingUploads.get(tab.id) || [];
  const replyTo = app.pendingReply.get(tab.id) || null;
  if (!prompt && !attachments.length) return;

  app.drafts.set(tab.id, '');
  app.pendingUploads.set(tab.id, []);
  app.pendingReply.delete(tab.id);
  if (ta) {
    ta.value = '';
    ta.style.height = 'auto';
  }
  renderComposer(provider);
  persistDrafts();

  try {
    await api(`/api/tabs/${tab.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ prompt, attachments, model: tab.model, ...(replyTo ? { replyTo } : {}) }),
    });
  } catch (err) {
    // 发送失败时保住原消息、引用和附件，且不覆盖用户期间新输入的草稿
    const currentDraft = (app.drafts.get(tab.id) || '').trim();
    if (prompt) {
      app.drafts.set(tab.id, currentDraft ? `${prompt}\n\n${currentDraft}` : prompt);
      persistDrafts();
    }
    if (replyTo && !app.pendingReply.has(tab.id)) {
      app.pendingReply.set(tab.id, replyTo);
    }
    if (attachments.length) {
      const currentAtts = app.pendingUploads.get(tab.id) || [];
      const seen = new Set(currentAtts.map((a) => a.id || a.filename));
      const merged = [...attachments.filter((a) => !seen.has(a.id || a.filename)), ...currentAtts];
      app.pendingUploads.set(tab.id, merged);
    }
    renderComposer(provider);
    showToast(`发送失败（已保留原文和附件）：${err.message}`);
  }
}

async function stopCurrentMessage(provider) {
  const tab = getActiveTab(provider);
  if (!tab) return;
  try {
    await api(`/api/tabs/${tab.id}/stop`, { method: 'POST' });
    showToast('已发送停止信号');
  } catch (err) {
    showToast(err.message);
  }
}

/* ==================== 账号管理弹窗 ==================== */
function renderSettingsCustomModels() {
  if (!els.settingsCustomList) return;
  const list = app.config?.customModels || [];
  if (!list.length) {
    els.settingsCustomList.innerHTML =
      '<div class="muted small" style="padding:4px 0">暂未添加自定义模型。可在下方选一个模板（如 Ollama 本地免费跑、或 DeepSeek / Grok / OpenRouter）快速添加。</div>';
    return;
  }
  els.settingsCustomList.innerHTML = list
    .map(
      (m) => `
      <div class="settings-cli-item" data-custom-id="${escapeHtml(m.id)}">
        <div class="settings-cli-meta" style="flex-direction:column;align-items:flex-start;gap:2px">
          <div>
            <span class="tab-provider custom">A</span>
            <strong>${escapeHtml(m.label || m.model)}</strong>
            <span class="pill" style="margin-left:4px">${escapeHtml(m.model)}</span>
            ${m.hasApiKey ? '<span class="cli-pill-ok">已填 Key</span>' : '<span class="pill">无 Key</span>'}
          </div>
          <span class="muted small">${escapeHtml(m.baseUrl)}</span>
        </div>
        <div class="settings-cli-meta">
          <button type="button" class="tiny-btn" data-test-custom="${escapeHtml(m.id)}">测试</button>
          <button type="button" class="tiny-btn" data-del-custom="${escapeHtml(m.id)}">删除</button>
        </div>
      </div>
    `,
    )
    .join('');

  els.settingsCustomList.querySelectorAll('[data-test-custom]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.testCustom;
      btn.disabled = true;
      btn.textContent = '测试中…';
      try {
        const res = await api('/api/custom-models/test', {
          method: 'POST',
          body: JSON.stringify({ id }),
        });
        showToast(`连接成功（${res.elapsedMs}ms）：${res.reply}`);
      } catch (err) {
        showToast(`连接失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '测试';
      }
    };
  });

  els.settingsCustomList.querySelectorAll('[data-del-custom]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.delCustom;
      const next = (app.config?.customModels || []).filter((x) => x.id !== id);
      try {
        const res = await api('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ customModels: next }),
        });
        app.config = res.config;
        if (res.models) app.models = res.models;
        renderSettingsCustomModels();
        renderHiddenRestoreBar();
        updateQuotaBadges();
        showToast('已删除自定义模型');
      } catch (err) {
        showToast(err.message);
      }
    };
  });
}

function renderSettingsMachines() {
  if (!els.settingsMachinesList) return;
  const list = (app.machines || []).filter((m) => m.isCustom);
  if (!list.length) {
    els.settingsMachinesList.innerHTML =
      '<div class="muted small" style="padding:4px 0">暂未添加自定义远程机器。你可以把其他 Mac 或 Linux 服务器（已配好 SSH 免密登录）加进来。</div>';
    return;
  }
  els.settingsMachinesList.innerHTML = list
    .map(
      (m) => `
      <div class="settings-cli-item" data-machine-item="${escapeHtml(m.id)}">
        <div class="settings-cli-meta" style="flex-direction:column;align-items:flex-start;gap:2px">
          <div>
            <span class="tab-machine">${escapeHtml(m.short || m.id[0].toUpperCase())}</span>
            <strong>${escapeHtml(m.name)}</strong>
            <span class="pill" style="margin-left:4px">${escapeHtml(m.sshHost || m.id)}</span>
          </div>
        </div>
        <div class="settings-cli-meta">
          <button type="button" class="tiny-btn" data-test-machine="${escapeHtml(m.sshHost || m.id)}">测试 SSH</button>
          <button type="button" class="tiny-btn" data-del-machine="${escapeHtml(m.id)}">删除</button>
        </div>
      </div>
    `,
    )
    .join('');

  els.settingsMachinesList.querySelectorAll('[data-test-machine]').forEach((btn) => {
    btn.onclick = async () => {
      const sshHost = btn.dataset.testMachine;
      btn.disabled = true;
      btn.textContent = '测试中…';
      try {
        const res = await api('/api/machines/test', {
          method: 'POST',
          body: JSON.stringify({ sshHost }),
        });
        const ready = ['claude', 'gemini', 'codex'].filter((k) => res.clis?.[k]).join(' / ') || '未检测到 AI CLI';
        showToast(`SSH 连接成功（${res.elapsedMs}ms · ${res.remoteHostname}）：${ready}`);
      } catch (err) {
        showToast(`SSH 失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '测试 SSH';
      }
    };
  });

  els.settingsMachinesList.querySelectorAll('[data-del-machine]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.delMachine;
      const next = (app.config?.machines || []).filter((x) => x.id !== id);
      try {
        const res = await api('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ machines: next }),
        });
        app.config = res.config;
        if (res.availableMachines) app.availableMachines = res.availableMachines;
        if (res.machines) {
          syncMachineCatalogFromServer(res.machines);
          syncMachineSegments();
        }
        renderSettingsMachines();
        showToast('已删除远程机器');
      } catch (err) {
        showToast(err.message);
      }
    };
  });
}

async function openCustomAiColumn() {
  const currentOrder = [...(app.state?.columnOrder || ['claude', 'gemini', 'codex'])];
  const hidden = [...(app.state?.hiddenColumns || [])].filter((k) => k !== 'custom');
  // 把「自定义 AI」放到最后（紧跟在当前已有列后面）
  const order = [...currentOrder.filter((k) => k !== 'custom'), 'custom'];
  await patchLayout({
    viewMode: 'provider',
    columnOrder: order,
    hiddenColumns: hidden,
    maximizedColumn: null,
  });
  // 如果自定义 AI 栏还没有 Tab 且已配置了模型，自动创建一个纯聊天 Tab 方便直接开聊
  if ((app.state?.tabs?.custom || []).length === 0 && (app.models?.custom || []).length > 0) {
    try {
      const firstModel = app.models.custom[0];
      const res = await api('/api/tabs', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'custom',
          machine: app.localMachine || 'macbook',
          mode: 'chat',
          projectPath: '',
          title: firstModel.label || '自定义 AI',
          model: firstModel.id,
        }),
      });
      app.state = res.state;
      app.transcripts.set(res.tab.id, []);
    } catch {}
  }
  els.modalSettings?.classList.add('hidden');
  renderAll();
  showToast(`已打开「${getCustomDisplayName()}」栏，可直接对话`);
}

function collectInboxItems() {
  const approvals = [];
  const alerts = [];
  const completed = [];
  const allTabs = [];
  for (const p of ['claude', 'gemini', 'codex', 'custom']) {
    for (const tab of app.state?.tabs?.[p] || []) {
      allTabs.push({ provider: p, tab });
    }
  }

  for (const { provider, tab } of allTabs) {
    const provName = PROVIDER_META[provider]?.name || provider;
    const machName = MACHINE_META[tab.machine]?.name || tab.machine || '';
    const msgs = app.transcripts.get(tab.id) || [];
    const lastMsg = msgs[msgs.length - 1] || null;
    const runInfo = app.running[tab.id] || null;

    // 1. 待审批权限
    const apprList = app.approvals.get(tab.id) || [];
    const apprCount = Math.max(apprList.length, runInfo?.pendingApprovals || 0);
    if (apprCount > 0) {
      if (apprList.length > 0) {
        for (const a of apprList) {
          approvals.push({
            kind: 'approval',
            tabId: tab.id,
            provider,
            provName,
            machName,
            title: tab.title,
            approvalId: a.approvalId,
            headline: a.title || '需要你确认执行权限',
            command: a.command || '',
            reason: a.reason || '',
          });
        }
      } else {
        approvals.push({
          kind: 'approval',
          tabId: tab.id,
          provider,
          provName,
          machName,
          title: tab.title,
          approvalId: null,
          headline: `有 ${apprCount} 项权限等待你确认`,
          command: '',
          reason: '',
        });
      }
      continue;
    }

    // 2. 运行疑似卡住
    if (runInfo) {
      const lastAct = runInfo.lastActivityAt || runInfo.startedAt;
      const st = evaluateLiveRunStatus(lastMsg?.tools || [], runInfo.startedAt, lastAct, 0);
      if (st.level === 'stalled') {
        alerts.push({
          kind: 'stalled',
          tabId: tab.id,
          provider,
          provName,
          machName,
          title: tab.title,
          headline: st.lead || '疑似卡住',
          excerpt: st.stage || '长时间未收到新输出，建议点进去查看或停止重试',
        });
      }
      continue;
    }

    // 3. 报错 / 刚完成待验收
    const isErrorLast = lastMsg && lastMsg.role === 'assistant' && lastMsg.status === 'error';
    if (app.unreadDone.has(tab.id)) {
      const rawText = String(lastMsg?.text || lastMsg?.error || '').replace(/[#*`>]+/g, '').trim();
      const excerpt = rawText ? rawText.slice(0, 140) + (rawText.length > 140 ? '…' : '') : '本轮对话已完成，点击查看详情';
      if (isErrorLast) {
        alerts.push({
          kind: 'error',
          tabId: tab.id,
          provider,
          provName,
          machName,
          title: tab.title,
          headline: '任务出错停止',
          excerpt,
        });
      } else {
        completed.push({
          kind: 'done',
          tabId: tab.id,
          provider,
          provName,
          machName,
          title: tab.title,
          headline: '刚跑完，等你验收',
          excerpt,
          messageId: lastMsg?.id || null,
        });
      }
    }
  }

  return { approvals, alerts, completed };
}

function updateLaterBadge() {
  const pendingLater = (app.laterItems || []).filter((x) => !x.done).length;
  const { approvals, alerts, completed } = collectInboxItems();
  const urgentCount = approvals.length + alerts.length;
  const total = urgentCount + completed.length + pendingLater;
  if (els.btnLater) {
    els.btnLater.classList.toggle('has-later', total > 0);
  }
  if (els.laterCountBadge) {
    els.laterCountBadge.textContent = String(total);
    els.laterCountBadge.classList.toggle('hidden', total === 0);
    els.laterCountBadge.classList.toggle('is-urgent', urgentCount > 0);
  }
  if (els.laterDrawerBadge) {
    els.laterDrawerBadge.textContent = String(total);
    els.laterDrawerBadge.classList.toggle('is-urgent', urgentCount > 0);
  }
  if (!els.laterDrawer?.classList.contains('hidden')) {
    renderLaterDrawer();
  }
  renderNetworkStatusPill();
}

async function saveToLater(payload) {
  try {
    const res = await api('/api/later', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    app.laterItems = res.items || app.laterItems;
    updateLaterBadge();
    if (!els.laterDrawer?.classList.contains('hidden')) {
      renderLaterDrawer();
    }
    showToast(
      getActiveLang() === 'en'
        ? 'Saved to Inbox (review or send back anytime from the top-right Inbox)'
        : '已存入待处理（可在右上角随时复查并送回对话）',
    );
  } catch (err) {
    showToast(err.message);
  }
}

const LATER_PREFIX_TEMPLATES = {
  confirm: '回到之前记录的这项待办，先别直接动手，帮我确认一下现在是否适合继续，以及下一步怎么推进：',
  review: '这是之前记录的一条建议，请先帮我复查并说说你的看法（暂不动手）：',
  execute: '现在我们来推进之前记录的这项工作：',
  none: '',
};

function formatLaterSendText(rawText) {
  const preset = els.laterPrefixPreset?.value || 'confirm';
  let prefix = '';
  if (preset === 'custom') {
    prefix = (els.laterPrefixCustom?.value || '').trim();
  } else {
    prefix = LATER_PREFIX_TEMPLATES[preset] ?? LATER_PREFIX_TEMPLATES.confirm;
  }
  const clean = String(rawText || '').trim();
  return prefix ? `${prefix}\n\n${clean}` : clean;
}

async function sendLaterItemToTab(item) {
  const found = item.sourceTabId ? findTabLocal(item.sourceTabId) : null;
  if (!found) {
    showToast('原对话 Tab 已关闭，可点「转给其他 AI」发到任意窗口');
    return;
  }
  const targetColKey = getColumnKeyForTab(found.tab);
  const hidden = getHiddenColumns();
  const maxCol = getMaximizedColumn();
  if (hidden.includes(targetColKey)) {
    await patchLayout(
      isMachineView()
        ? { machineHiddenColumns: hidden.filter((k) => k !== targetColKey) }
        : { hiddenColumns: hidden.filter((k) => k !== targetColKey) },
    );
  }
  if (maxCol && maxCol !== targetColKey) {
    await patchLayout(isMachineView() ? { machineMaximizedColumn: null } : { maximizedColumn: null });
  }
  setActiveTabForColumn(targetColKey, found.tab.id);
  renderColumnHeaderAndTabs(targetColKey);
  renderColumnMeta(targetColKey);
  renderComposer(targetColKey);
  await fetchTabMessages(found.tab.id);

  const formatted = formatLaterSendText(item.text);
  const prevDraft = app.drafts.get(found.tab.id) || '';
  const nextDraft = prevDraft ? `${prevDraft}\n\n${formatted}` : formatted;
  app.drafts.set(found.tab.id, nextDraft);
  const ta = els.columnsContainer.querySelector(`[data-input="${targetColKey}"]`);
  if (ta) {
    ta.value = nextDraft;
    ta.focus();
  }
  els.laterDrawer?.classList.add('hidden');
  showToast(`已填入「${found.tab.title}」输入框（未自动发送）`);
}

function countSplittableLaterItems(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return 0;
  const markerRe = /^\s*(?:\d+[.)、]|[-*•])\s+.+/;
  const listCount = text.split('\n').filter((line) => markerRe.test(line)).length;
  if (listCount >= 2) return listCount;
  const paraCount = text.split(/\n\s*\n+/).filter((p) => p.trim()).length;
  return paraCount >= 2 ? paraCount : 0;
}

function renderLaterDrawer() {
  if (!els.laterList) return;
  const isEn = getActiveLang() === 'en';
  const pendingLaterList = (app.laterItems || []).filter((x) => !x.done);
  const doneLaterList = (app.laterItems || []).filter((x) => x.done);
  const { approvals, alerts, completed } = collectInboxItems();
  const inboxTotal = approvals.length + alerts.length + completed.length + pendingLaterList.length;

  els.laterFilterSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    const f = btn.dataset.laterFilter;
    btn.classList.toggle('active', f === app.laterFilter);
    if (f === 'pending') btn.textContent = isEn ? `All (${inboxTotal})` : `全部 (${inboxTotal})`;
    else if (f === 'later') btn.textContent = isEn ? `Saved (${pendingLaterList.length})` : `备忘 (${pendingLaterList.length})`;
    else btn.textContent = isEn ? `Done (${doneLaterList.length})` : `已完成 (${doneLaterList.length})`;
  });

  const sections = [];

  // 仅在「全部」视图展示实时聚合的审批 / 异常 / 刚完成
  if (app.laterFilter === 'pending') {
    if (approvals.length > 0 || alerts.length > 0) {
      const cards = [
        ...approvals.map((a) => {
          const meta = [a.title, a.provName, a.machName].filter(Boolean).join(' · ');
          const quickDec = a.approvalId
            ? `<button type="button" class="tiny-btn" style="background:var(--accent-gemini,#2563eb);color:#fff;border-color:var(--accent-gemini,#2563eb)" data-inbox-approve="${escapeHtml(a.tabId)}" data-inbox-appr-id="${escapeHtml(a.approvalId)}" data-inbox-dec="accept">${isEn ? 'Approve once' : '同意一次'}</button>
               <button type="button" class="tiny-btn" data-inbox-approve="${escapeHtml(a.tabId)}" data-inbox-appr-id="${escapeHtml(a.approvalId)}" data-inbox-dec="acceptForSession">${isEn ? 'Allow session' : '本会话放行'}</button>
               <button type="button" class="tiny-btn" style="color:#ef4444" data-inbox-approve="${escapeHtml(a.tabId)}" data-inbox-appr-id="${escapeHtml(a.approvalId)}" data-inbox-dec="decline">${isEn ? 'Deny' : '拒绝'}</button>`
            : '';
          return `
            <div class="inbox-card is-approval">
              <div class="later-card-meta">
                <span><strong>⚠ ${escapeHtml(meta)}</strong></span>
                <span>${isEn ? 'Approval' : '待审批'}</span>
              </div>
              <div class="inbox-card-excerpt">${escapeHtml(a.headline)}</div>
              ${a.command ? `<div class="inbox-card-cmd">${escapeHtml(a.command)}</div>` : ''}
              ${a.reason ? `<div class="muted small">${escapeHtml(a.reason)}</div>` : ''}
              <div class="later-card-actions">
                ${quickDec}
                <button type="button" class="tiny-btn" data-inbox-jump="${escapeHtml(a.tabId)}" data-inbox-prov="${escapeHtml(a.provider)}">${isEn ? 'Open tab →' : '定位原对话 →'}</button>
              </div>
            </div>
          `;
        }),
        ...alerts.map((al) => {
          const meta = [al.title, al.provName, al.machName].filter(Boolean).join(' · ');
          return `
            <div class="inbox-card is-error">
              <div class="later-card-meta">
                <span><strong>${al.kind === 'stalled' ? '⏳' : '❌'} ${escapeHtml(meta)}</strong></span>
                <span>${escapeHtml(al.headline)}</span>
              </div>
              <div class="inbox-card-excerpt">${escapeHtml(al.excerpt)}</div>
              <div class="later-card-actions">
                <button type="button" class="tiny-btn" data-inbox-jump="${escapeHtml(al.tabId)}" data-inbox-prov="${escapeHtml(al.provider)}">${isEn ? 'Inspect →' : '去处理 →'}</button>
                ${al.kind === 'error' ? `<button type="button" class="tiny-btn" data-inbox-dismiss="${escapeHtml(al.tabId)}">${isEn ? 'Dismiss' : '已知晓'}</button>` : ''}
              </div>
            </div>
          `;
        }),
      ].join('');
      sections.push(
        `<div class="inbox-section-title"><span>${isEn ? `🔴 Needs Action & Alerts (${approvals.length + alerts.length})` : `🔴 等你拍板与异常 (${approvals.length + alerts.length})`}</span></div>${cards}`,
      );
    }

    if (completed.length > 0) {
      const doneCards = completed
        .map((c) => {
          const meta = [c.title, c.provName, c.machName].filter(Boolean).join(' · ');
          return `
            <div class="inbox-card is-done">
              <div class="later-card-meta">
                <span><strong>✓ ${escapeHtml(meta)}</strong></span>
                <span>${isEn ? 'Done' : '刚跑完'}</span>
              </div>
              <div class="inbox-card-excerpt">${escapeHtml(c.excerpt)}</div>
              <div class="later-card-actions">
                <button type="button" class="tiny-btn" data-inbox-jump="${escapeHtml(c.tabId)}" data-inbox-prov="${escapeHtml(c.provider)}">${isEn ? 'Review →' : '去查看 →'}</button>
                <button type="button" class="tiny-btn" data-inbox-dismiss="${escapeHtml(c.tabId)}">${isEn ? 'Mark read' : '已阅'}</button>
              </div>
            </div>
          `;
        })
        .join('');
      sections.push(
        `<div class="inbox-section-title"><span>${isEn ? `🟢 Ready to Review (${completed.length})` : `🟢 刚跑完待验收 (${completed.length})`}</span></div>${doneCards}`,
      );
    }
  }

  const list = app.laterFilter === 'done' ? doneLaterList : pendingLaterList;
  if (list.length > 0) {
    if (app.laterFilter === 'pending' && sections.length > 0) {
      sections.push(
        `<div class="inbox-section-title"><span>${isEn ? `📌 Saved in Inbox (${list.length})` : `📌 备忘条目 (${list.length})`}</span></div>`,
      );
    }
    sections.push(
      list
        .map((item) => {
          const provName = item.sourceProvider ? PROVIDER_META[item.sourceProvider]?.name || item.sourceProvider : '';
          const machName = item.sourceMachine ? MACHINE_META[item.sourceMachine]?.name || item.sourceMachine : '';
          const sourceLabel =
            [item.sourceTitle, provName, machName].filter(Boolean).join(' · ') || (isEn ? 'Quick Note' : '手动备忘');
          const timeStr = item.createdAt
            ? new Date(item.createdAt).toLocaleString(isEn ? 'en-US' : 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
            : '';
          const splitCount = !item.done ? countSplittableLaterItems(item.text) : 0;
          return `
            <div class="later-card${item.done ? ' is-done' : ''}" data-later-id="${escapeHtml(item.id)}">
              <div class="later-card-meta">
                <span>${escapeHtml(sourceLabel)}</span>
                <span>${escapeHtml(timeStr)}</span>
              </div>
              <div class="later-card-text">${escapeHtml(item.text)}</div>
              <div class="later-card-actions">
                ${
                  splitCount >= 2
                    ? `<button type="button" class="tiny-btn" data-later-split="${escapeHtml(item.id)}" title="${isEn ? `Split into ${splitCount} separate cards` : `按条目拆成 ${splitCount} 张独立卡片，方便逐条处理或删除`}">${isEn ? `✂ Split (${splitCount})` : `✂ 拆成 ${splitCount} 条`}</button>`
                    : ''
                }
                ${
                  item.sourceTabId && findTabLocal(item.sourceTabId)
                    ? `<button type="button" class="tiny-btn" data-later-send-orig="${escapeHtml(item.id)}">${isEn ? 'Send to tab' : '送回原对话'}</button>`
                    : ''
                }
                <button type="button" class="tiny-btn" data-later-forward="${escapeHtml(item.id)}">${isEn ? 'Handoff…' : '转给其他 AI'}</button>
                <button type="button" class="tiny-btn" data-later-toggle="${escapeHtml(item.id)}">${item.done ? (isEn ? 'Restore' : '恢复待办') : (isEn ? '✓ Done' : '✓ 完成')}</button>
                <button type="button" class="tiny-btn" data-later-del="${escapeHtml(item.id)}">${isEn ? 'Delete' : '删除'}</button>
              </div>
            </div>
          `;
        })
        .join(''),
    );
  }

  if (!sections.length) {
    els.laterList.innerHTML =
      app.laterFilter === 'done'
        ? `<div class="muted small" style="padding:18px 4px;text-align:center">${isEn ? 'No completed items yet' : '暂无已完成的条目'}</div>`
        : `<div class="muted small" style="padding:18px 4px;text-align:center">${isEn ? 'All caught up! Pending approvals, completed runs, alerts, and saved notes will appear here.' : '全部清空啦！有新审批、任务完成、报错或备忘都会自动汇总到这里。'}</div>`;
    return;
  }

  els.laterList.innerHTML = sections.join('');

  els.laterList.querySelectorAll('[data-inbox-approve]').forEach((btn) => {
    btn.onclick = async () => {
      const tabId = btn.dataset.inboxApprove;
      const approvalId = btn.dataset.inboxApprId;
      const decision = btn.dataset.inboxDec;
      btn.disabled = true;
      try {
        await api(`/api/tabs/${tabId}/approval`, {
          method: 'POST',
          body: JSON.stringify({ approvalId, decision }),
        });
        showToast(decision === 'decline' ? '已拒绝该权限请求' : '已批准执行');
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });
  els.laterList.querySelectorAll('[data-inbox-jump]').forEach((btn) => {
    btn.onclick = async () => {
      const tabId = btn.dataset.inboxJump;
      const provider = btn.dataset.inboxProv;
      els.laterDrawer?.classList.add('hidden');
      clearUnreadDone(tabId);
      await jumpToApprovalTab(provider, tabId);
    };
  });
  els.laterList.querySelectorAll('[data-inbox-dismiss]').forEach((btn) => {
    btn.onclick = () => {
      clearUnreadDone(btn.dataset.inboxDismiss);
      renderLaterDrawer();
    };
  });

  els.laterList.querySelectorAll('[data-later-split]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.laterSplit;
      btn.disabled = true;
      try {
        const res = await api(`/api/later/${id}/split`, { method: 'POST' });
        app.laterItems = res.items || app.laterItems;
        updateLaterBadge();
        renderLaterDrawer();
        showToast(`已拆成 ${(res.created || []).length} 条独立待办，不需要的可直接删掉`);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  });
  els.laterList.querySelectorAll('[data-later-send-orig]').forEach((btn) => {
    btn.onclick = () => {
      const item = app.laterItems.find((x) => x.id === btn.dataset.laterSendOrig);
      if (item) sendLaterItemToTab(item);
    };
  });
  els.laterList.querySelectorAll('[data-later-forward]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const item = app.laterItems.find((x) => x.id === btn.dataset.laterForward);
      if (!item) return;
      const rect = btn.getBoundingClientRect();
      openForwardMenu(null, formatLaterSendText(item.text), rect.left, rect.bottom + 4);
    };
  });
  els.laterList.querySelectorAll('[data-later-toggle]').forEach((btn) => {
    btn.onclick = async () => {
      const item = app.laterItems.find((x) => x.id === btn.dataset.laterToggle);
      if (!item) return;
      try {
        const res = await api(`/api/later/${item.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ done: !item.done }),
        });
        app.laterItems = res.items || app.laterItems;
        updateLaterBadge();
        renderLaterDrawer();
      } catch (err) {
        showToast(err.message);
      }
    };
  });
  els.laterList.querySelectorAll('[data-later-del]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.laterDel;
      try {
        const res = await api(`/api/later/${id}`, { method: 'DELETE' });
        app.laterItems = res.items || app.laterItems;
        updateLaterBadge();
        renderLaterDrawer();
      } catch (err) {
        showToast(err.message);
      }
    };
  });
}

async function openLaterDrawer() {
  if (!els.laterDrawer) return;
  const willOpen = els.laterDrawer.classList.contains('hidden');
  if (!willOpen) {
    els.laterDrawer.classList.add('hidden');
    return;
  }
  try {
    const res = await api('/api/later');
    if (Array.isArray(res.items)) {
      app.laterItems = res.items;
      updateLaterBadge();
    }
  } catch {}
  renderLaterDrawer();
  els.laterDrawer.classList.remove('hidden');
}

function switchSettingsTab(tabName = 'general') {
  els.settingsTabs?.querySelectorAll('.settings-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsTab === tabName);
  });
  els.formSettings?.querySelectorAll('.settings-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.settingsPane !== tabName);
  });
}

async function openSettingsModal(initialTab = 'general') {
  if (!els.modalSettings) return;
  switchSettingsTab(initialTab);
  try {
    const data = await api('/api/config');
    app.config = data.config;
    app.cliStatus = data.cliStatus;
    if (data.models) app.models = data.models;
    if (data.availableMachines) app.availableMachines = data.availableMachines;
    if (data.machines) syncMachineCatalogFromServer(data.machines);
  } catch {}
  const cfg = app.config || {};
  const cli = app.cliStatus || {};

  if (els.settingsCliList) {
    const rows = [
      { key: 'claude', name: 'Claude CLI' },
      { key: 'gemini', name: 'Gemini (agy)' },
      { key: 'codex', name: 'Codex CLI' },
    ];
    els.settingsCliList.innerHTML = rows
      .map(({ key, name }) => {
        const info = cli[key] || {};
        const ok = Boolean(info.installed);
        return `
          <div class="settings-cli-item">
            <div class="settings-cli-meta">
              <span class="tab-provider ${key}">${PROVIDER_META[key].short}</span>
              <strong>${escapeHtml(name)}</strong>
              <span class="${ok ? 'cli-pill-ok' : 'cli-pill-miss'}">${ok ? '已安装' : '未检测到'}</span>
            </div>
            <div class="settings-cli-meta">
              ${
                ok
                  ? `<code class="props-code" style="max-width:220px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(info.path || info.bin || '')}</code>`
                  : `<button type="button" class="tiny-btn" data-copy-cli-hint="${escapeHtml(info.installHint || '')}">复制安装命令</button>`
              }
            </div>
          </div>
        `;
      })
      .join('');
    els.settingsCliList.querySelectorAll('[data-copy-cli-hint]').forEach((btn) => {
      btn.onclick = async () => {
        const hint = btn.dataset.copyCliHint || '';
        const ok = await copyText(hint);
        showToast(ok ? `已复制：${hint}` : '复制失败');
      };
    });
  }

  if (els.settingsLanguage) els.settingsLanguage.value = cfg.language || 'zh-CN';
  if (els.settingsTimezone) els.settingsTimezone.value = cfg.timezone || 'auto';
  if (els.settingsProjectRoots) {
    els.settingsProjectRoots.value = (cfg.projectRoots || ['~/Projects'])
      .map((p) => String(p).replace(/^\/Users\/[^/]+/, '~'))
      .join('\n');
  }
  if (els.settingsAccessToken) {
    els.settingsAccessToken.value = '';
    els.settingsAccessToken.placeholder = cfg.hasAccessToken
      ? '已设置口令（留空保持不变，输入新值可修改）'
      : '未设置（留空表示不启用口令）';
  }
  if (els.settingsClearAccessToken) els.settingsClearAccessToken.checked = false;
  els.settingsAccessTokenClearWrap?.classList.toggle('hidden', !cfg.hasAccessToken);
  if (els.settingsAcc) els.settingsAcc.checked = Boolean(cfg.integrations?.acc);
  renderSettingsCustomModels();
  renderSettingsMachines();
  if (els.customPreset && !els.customBaseUrl?.value) {
    const p = CUSTOM_MODEL_PRESETS[els.customPreset.value] || CUSTOM_MODEL_PRESETS.ollama;
    if (els.customLabel) els.customLabel.value = p.label;
    if (els.customBaseUrl) els.customBaseUrl.value = p.baseUrl;
    if (els.customModel) els.customModel.value = p.model;
  }
  els.modalSettings.classList.remove('hidden');
}

async function openAuthModal(machine = null) {
  app.authMachine = machine || app.localMachine || 'studio';
  renderAuthMachineSeg();
  els.authFlowBox.classList.add('hidden');
  els.authFlowBox.innerHTML = '';
  els.modalAuth.classList.remove('hidden');
  await refreshAuthStatus(app.authMachine);
}

function renderAuthMachineSeg() {
  els.authMachineSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.machine === app.authMachine);
  });
}

async function refreshAuthStatus(machine = app.authMachine) {
  els.authCards.innerHTML = `<div style="padding:12px;text-align:center;color:var(--text-muted)">正在检查 ${machine} 上的三家登录状态…</div>`;
  try {
    const data = await api(`/api/auth/status?machine=${encodeURIComponent(machine)}`);
    app.authStatus[machine] = data[machine];
    renderAuthCards(machine);
  } catch (err) {
    els.authCards.innerHTML = `<div class="msg-error">检查失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderAuthCards(machine) {
  const statusObj = app.authStatus[machine];
  const providers = statusObj?.providers || {};
  els.authCards.innerHTML = ['claude', 'gemini', 'codex']
    .map((p) => {
      const info = providers[p] || { loggedIn: false, detail: '未知状态' };
      return `<div class="auth-card provider-${p}">
        <div class="auth-card-info">
          <div class="auth-card-head">
            <span class="provider-badge"></span>
            <span>${PROVIDER_META[p].name}</span>
            <span class="auth-badge ${info.loggedIn ? 'ok' : 'off'}">${info.loggedIn ? '已登录' : '未登录'}</span>
          </div>
          <div class="auth-detail">${escapeHtml(info.detail || '')}</div>
        </div>
        <div class="auth-card-actions">
          ${
            info.loggedIn
              ? `<button type="button" class="tiny-btn" data-auth-switch="${p}">切换账号</button>
                 <button type="button" class="tiny-btn" data-auth-logout="${p}">登出</button>`
              : `<button type="button" class="btn-primary" style="padding:3px 10px;font-size:12px" data-auth-login="${p}">登录</button>`
          }
        </div>
      </div>`;
    })
    .join('');

  els.authCards.querySelectorAll('[data-auth-login]').forEach((btn) => {
    btn.onclick = () => triggerAuthLogin(machine, btn.dataset.authLogin, false);
  });
  els.authCards.querySelectorAll('[data-auth-switch]').forEach((btn) => {
    btn.onclick = () => {
      const p = btn.dataset.authSwitch;
      if (window.confirm(`确定要切换 ${machine} 上 ${PROVIDER_META[p].name} 的登录账号吗？`)) {
        triggerAuthLogin(machine, p, true);
      }
    };
  });
  els.authCards.querySelectorAll('[data-auth-logout]').forEach((btn) => {
    btn.onclick = async () => {
      const p = btn.dataset.authLogout;
      if (!window.confirm(`确定要登出 ${machine} 上的 ${PROVIDER_META[p].name} 吗？`)) return;
      try {
        const res = await api('/api/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ machine, provider: p }),
        });
        if (res.manualOnly) {
          renderAuthFlowBox({
            status: 'manual',
            provider: p,
            machine,
            message: res.message,
            command: res.command,
          });
        } else {
          showToast(res.message || '已登出');
          if (res.hint) {
            renderAuthFlowBox({ status: 'info', provider: p, machine, message: res.hint });
          }
          await refreshAuthStatus(machine);
        }
      } catch (err) {
        showToast(err.message);
      }
    };
  });
}

function stopAuthPolling() {
  if (app.authPollTimer) {
    clearInterval(app.authPollTimer);
    app.authPollTimer = null;
  }
}

async function triggerAuthLogin(machine, provider, switchAccount) {
  stopAuthPolling();
  els.authFlowBox.classList.remove('hidden');
  els.authFlowBox.innerHTML = `<div>正在向 ${machine} 发起 ${PROVIDER_META[provider].name} 登录请求…</div>`;
  try {
    const flow = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ machine, provider, switchAccount }),
    });
    app.activeAuthFlowId = flow.flowId;
    renderAuthFlowBox(flow);
    if (flow.status === 'pending') {
      app.authPollTimer = setInterval(async () => {
        try {
          const latest = await api(`/api/auth/login/${flow.flowId}`);
          renderAuthFlowBox(latest);
          if (latest.status !== 'pending') {
            stopAuthPolling();
            if (latest.status === 'completed') {
              await refreshAuthStatus(machine);
              refreshQuotas(true);
            }
          }
        } catch {
          stopAuthPolling();
        }
      }, 1500);
    }
  } catch (err) {
    els.authFlowBox.innerHTML = `<div class="msg-error">发起登录失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderAuthFlowBox(flow) {
  els.authFlowBox.classList.remove('hidden');
  // 轮询刷新时保留用户正在输入或粘贴的认证码，不清空输入框
  const prevInput = els.authFlowBox.querySelector('[data-auth-code-input]');
  const prevVal = prevInput ? prevInput.value : '';
  const wasFocused = Boolean(prevInput && document.activeElement === prevInput);

  const urlHtml = flow.url
    ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <a class="btn-primary" style="text-decoration:none" href="${escapeHtml(flow.url)}" target="_blank" rel="noopener noreferrer">在浏览器打开登录页</a>
        <button type="button" class="tiny-btn" data-copy-auth-url="${escapeHtml(flow.url)}">复制链接</button>
      </div>`
    : '';
  const codeHtml = flow.deviceCode
    ? `<div>一次性验证码：<span class="auth-code-big">${escapeHtml(flow.deviceCode)} <button type="button" class="tiny-btn" data-copy-auth-code="${escapeHtml(flow.deviceCode)}">复制</button></span></div>`
    : '';
  const inputCodeHtml = flow.acceptsCode
    ? `<div style="display:flex;gap:6px;align-items:center;margin-top:2px">
        <input type="text" data-auth-code-input placeholder="网页授权后，把页面给的认证码粘贴到这里…" style="flex:1;padding:6px 8px;border:1px solid var(--border-strong);border-radius:6px;background:var(--bg-col)" />
        <button type="button" class="btn-primary" data-submit-auth-code>提交认证码</button>
      </div>`
    : '';
  const cmdHtml = flow.command
    ? `<div><div style="font-size:11.5px;color:var(--text-secondary);margin-bottom:4px">或在 MacBook 终端执行（一键复制）：</div>
        <div class="auth-cmd-box">${escapeHtml(flow.command)}</div>
        <div style="margin-top:4px"><button type="button" class="tiny-btn" data-copy-auth-cmd="${escapeHtml(flow.command)}">复制终端命令</button></div></div>`
    : '';

  els.authFlowBox.innerHTML = `
    <div style="font-weight:600">${escapeHtml(flow.message || '')}</div>
    ${codeHtml}
    ${urlHtml}
    ${inputCodeHtml}
    ${cmdHtml}
  `;

  const codeInput = els.authFlowBox.querySelector('[data-auth-code-input]');
  const submitBtn = els.authFlowBox.querySelector('[data-submit-auth-code]');
  if (codeInput) {
    if (prevVal) codeInput.value = prevVal;
    if (wasFocused) codeInput.focus();
    const doSubmit = async () => {
      const val = codeInput.value.trim();
      if (!val) {
        showToast('请先粘贴网页给的认证码');
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '提交中…';
      try {
        await api(`/api/auth/login/${flow.flowId}/code`, {
          method: 'POST',
          body: JSON.stringify({ code: val }),
        });
        codeInput.value = '';
        showToast('已提交认证码，等待登录完成…');
      } catch (err) {
        showToast(err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = '提交认证码';
      }
    };
    submitBtn.onclick = doSubmit;
    codeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSubmit();
      }
    });
  }

  els.authFlowBox.querySelectorAll('[data-copy-auth-url]').forEach((b) => {
    b.onclick = async () => {
      if (await copyText(b.dataset.copyAuthUrl)) showToast('已复制登录链接');
    };
  });
  els.authFlowBox.querySelectorAll('[data-copy-auth-code]').forEach((b) => {
    b.onclick = async () => {
      if (await copyText(b.dataset.copyAuthCode)) showToast('已复制验证码');
    };
  });
  els.authFlowBox.querySelectorAll('[data-copy-auth-cmd]').forEach((b) => {
    b.onclick = async () => {
      if (await copyText(b.dataset.copyAuthCmd)) showToast('已复制终端命令');
    };
  });
}

/* ==================== 新建项目 Tab 弹窗 ==================== */
function renderNewTabProviderSeg() {
  const cur = els.newTabProvider.value || 'claude';
  els.newTabProviderSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.provider === cur);
  });
}

function applyNewTabMode(mode) {
  app.newTabMode = mode === 'chat' ? 'chat' : 'project';
  const isChat = app.newTabMode === 'chat';
  els.newTabModeSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === app.newTabMode);
  });
  els.newTabChatHint?.classList.toggle('hidden', !isChat);
  els.newTabProjectRow?.classList.toggle('hidden', isChat);
  els.newTabSessionRow?.classList.toggle('hidden', isChat);
  els.newTabAdvanced?.classList.toggle('hidden', isChat);
  if (isChat) {
    els.quickProjectBox?.classList.add('hidden');
    els.newTabPath.required = false;
    els.newTabTitle.placeholder = '例如：纯聊天 / 英语翻译 / 随手聊';
    const currentOptName = els.newTabProjectSelect.selectedOptions[0]?.dataset?.name || '';
    if (!els.newTabTitle.value.trim() || els.newTabTitle.value.trim() === currentOptName) {
      els.newTabTitle.value = '纯聊天';
    }
  } else {
    els.newTabPath.required = true;
    if (!els.newTabPath.value.trim()) els.newTabAdvanced.open = true;
    els.newTabTitle.placeholder = '例如：trio';
    if (els.newTabTitle.value.trim() === '纯聊天') {
      const currentOptName = els.newTabProjectSelect.selectedOptions[0]?.dataset?.name || '';
      els.newTabTitle.value = currentOptName;
    }
  }
}

async function openNewTabModal(colKey) {
  const knownMachines = app.availableMachines || ['studio', 'mini', 'macbook'];
  const fromMachine = knownMachines.includes(colKey) || Boolean(MACHINE_META[colKey]);
  const provider = fromMachine ? (colKey === 'studio' ? 'claude' : 'gemini') : colKey;
  els.newTabProvider.value = provider;
  els.newTabProviderRow?.classList.toggle('hidden', !fromMachine);
  // 从某台机器栏点「＋」进来时，目标机器已经固定为该机器，隐藏重复的「目标机器」选择行
  els.newTabMachineRow?.classList.toggle('hidden', fromMachine);
  renderNewTabProviderSeg();

  document.getElementById('modal-new-tab-title').textContent = fromMachine
    ? `在 ${MACHINE_META[colKey].name} 上新建标签页`
    : `新建 ${PROVIDER_META[provider].name} 标签页`;
  // 默认机器：从机器栏打开直接锁定该机器；跑在 MacBook 本机时默认选本机；否则 Claude 优先 Studio，Gemini/Codex 优先当前机器或 mini
  app.newTabMachine = fromMachine
    ? colKey
    : app.localMachine === 'macbook'
      ? 'macbook'
      : provider === 'claude'
        ? 'studio'
        : app.localMachine || 'mini';
  renderNewTabMachineSeg();
  populateNewTabModels(provider);
  els.newTabSession.value = '';
  els.newTabAdvanced.open = false;
  els.quickProjectBox.classList.add('hidden');
  els.quickProjectName.value = '';
  updateQuickProjectPreview();
  applyNewTabMode(provider === 'custom' ? 'chat' : 'project');
  els.modalNewTab.classList.remove('hidden');
  if (!app.catalog?.mini?.length && !app.catalog?.studio?.length) {
    els.newTabProjectSelect.innerHTML = '<option value="">正在扫描 Studio / mini 项目目录…</option>';
    await refreshCatalog(false);
  }
  populateNewTabProjects(provider, app.newTabMachine);
  if (app.newTabMode === 'project') {
    loadNewTabSessionOptions();
  }
}

function updateNewTabPathPreview() {
  const raw = (els.newTabPath.value || '').trim();
  els.newTabPathPreview.textContent = raw
    ? `目录：${raw.replace(/^\/Users\/[^/]+/, '~')}`
    : '目录：未指定';
}

function getSelectedQuickProjectLayout() {
  const checked = document.querySelector('input[name="quick-project-layout"]:checked');
  return checked ? checked.value : 'standard';
}

function updateQuickProjectPreview() {
  const machine = app.newTabMachine || 'mini';
  els.quickProjectTitle.textContent = `快速新建项目（将在 ${machine} 的 ~/Projects/ 下创建）`;
  const name = (els.quickProjectName.value || '').trim() || '<项目名>';
  const layout = getSelectedQuickProjectLayout();
  els.quickProjectPreview.textContent =
    layout === 'standard' ? `将创建：~/Projects/${name}/code` : `将创建：~/Projects/${name}`;
}

async function loadNewTabSessionOptions() {
  const provider = els.newTabProvider.value;
  const machine = app.newTabMachine;
  const projectPath = els.newTabPath.value.trim();
  if (!provider || !machine) return;
  if (!projectPath) {
    els.newTabSessionSelect.innerHTML = '<option value="">（开启全新会话）</option>';
    return;
  }
  els.newTabSessionSelect.innerHTML = '<option value="">正在查找最近历史会话…</option>';
  try {
    const qs = new URLSearchParams({ provider, machine, projectPath });
    const data = await api(`/api/sessions?${qs.toString()}`);
    const list = data.sessions || [];
    els.newTabSessionSelect.innerHTML =
      '<option value="">（开启全新会话）</option>' +
      list
        .map(
          (s) =>
            `<option value="${escapeHtml(s.id)}">${escapeHtml(s.preview)}${s.updatedAt ? ` · ${escapeHtml(s.updatedAt)}` : ''}</option>`,
        )
        .join('');
  } catch {
    els.newTabSessionSelect.innerHTML = '<option value="">（开启全新会话）</option>';
  }
}

function renderNewTabMachineSeg() {
  const sel = els.newTabMachineSeg?.querySelector('select');
  if (sel) {
    sel.value = app.newTabMachine;
    return;
  }
  els.newTabMachineSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.machine === app.newTabMachine);
  });
}

function loadCliModels(provider, machine, source) {
  const cached = app.cliModelLists.get(source);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const result = { status: 'loading', models: [], expiresAt: Infinity };
  result.pending = api(`/api/models/${encodeURIComponent(provider)}?machine=${encodeURIComponent(machine)}`)
    .then(({ models }) => {
      result.models = models;
      result.status = 'ready';
    })
    .catch(() => {
      result.status = 'unavailable';
    })
    .finally(() => {
      result.expiresAt = Date.now() + 60_000;
    });
  app.cliModelLists.set(source, result);
  return result;
}

function populateModelSelect(select, provider, machine, selected, { compact = false } = {}) {
  const cli = PROVIDER_META[provider]?.cli;
  const source = `${provider}:${machine}`;
  const catalog = cli ? loadCliModels(provider, machine, source) : null;
  select.dataset.modelSource = source;
  const render = (value) => {
    const models = catalog
      ? [{ id: 'default', label: tr('models.default', { cli }) }, ...catalog.models]
      : app.models[provider] || [];
    if (catalog && value && !models.some((model) => model.id === value)) {
      models.push({ id: value, label: tr('models.saved', { model: value }) });
    }
    const status = catalog && catalog.status !== 'ready' ? tr(`models.${catalog.status}`, { cli }) : '';
    select.innerHTML = models.map(({ id, label }) => {
      const display = !catalog && compact && getActiveLang() === 'en'
        ? label.replace(/（[^）]*）/g, '').trim()
        : label;
      return `<option value="${escapeHtml(id)}"${id === value ? ' selected' : ''}>${escapeHtml(display)}</option>`;
    }).join('') + (status ? `<option disabled>${escapeHtml(status)}</option>` : '');
    select.title = catalog
      ? status || tr('models.source', { cli })
      : compact ? tr('models.switch') : '';
  };
  render(selected);
  if (catalog?.status === 'loading') {
    void catalog.pending.then(() => {
      if (select.isConnected && select.dataset.modelSource === source && app.cliModelLists.get(source) === catalog) {
        render(select.value);
      }
    });
  }
}

function populateNewTabModels(provider) {
  populateModelSelect(els.newTabModel, provider, app.newTabMachine);
}

function populateNewTabProjects(provider, machine) {
  const list = [...(app.catalog?.[machine] || [])];
  // 全部按项目名称音序 / 字母序排列
  list.sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }),
  );

  els.newTabProjectSelect.innerHTML =
    list
      .map((item) => {
        const tag = (item.assignments || []).length
          ? ` ［${item.assignments.map((x) => `${x.platform}:${x.provider}`).join(' / ')}］`
          : '';
        return `<option value="${escapeHtml(item.path)}" data-name="${escapeHtml(item.name)}">${escapeHtml(item.name)}${escapeHtml(tag)}</option>`;
      })
      .join('') + `<option value="">（手动输入自定义路径）</option>`;

  if (list.length > 0) {
    els.newTabPath.value = list[0].path;
    els.newTabTitle.value = list[0].name;
  } else {
    els.newTabPath.value = '';
    if (app.newTabMode === 'project') els.newTabAdvanced.open = true;
    els.newTabTitle.value = '';
  }
  updateNewTabPathPreview();
}

/* ==================== 顶部项目 Tab 右键菜单与属性弹窗 ==================== */
let activePropsTabId = null;

async function renameTabInteractive(tab, colKey) {
  const next = window.prompt('修改项目标签名称：', tab.title);
  if (!next || !next.trim() || next.trim() === tab.title) return;
  try {
    const res = await api(`/api/tabs/${tab.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: next.trim() }),
    });
    tab.title = res.tab.title;
    renderColumnHeaderAndTabs(colKey);
    showToast(`已改名为「${tab.title}」`);
  } catch (err) {
    showToast(err.message);
  }
}

async function closeTabInteractive(tab, colKey) {
  const runningHint = app.running[tab.id] ? '\n注意：该 Tab 当前有任务正在运行，关闭会停止当前生成。' : '';
  const confirmed = window.confirm(`确定要关闭「${tab.title}」吗？${runningHint}\n（关闭后仍可点上方 ↺ 随时找回）`);
  if (!confirmed) return;
  try {
    const res = await api(`/api/tabs/${tab.id}`, { method: 'DELETE' });
    app.state = res.state;
    renderColumnHeaderAndTabs(colKey);
    renderColumnMeta(colKey);
    renderColumnChat(colKey, true);
    renderApprovalBar(colKey);
    renderComposer(colKey);
    showToast(`已关闭「${tab.title}」，点 ↺ 可随时找回`);
  } catch (err) {
    showToast(err.message);
  }
}

async function openTabInOtherProvider(sourceTab, targetProvider) {
  const sourceMode = sourceTab.mode === 'chat' ? 'chat' : 'project';
  const existing = (app.state?.tabs?.[targetProvider] || []).find((t) =>
    sourceMode === 'chat'
      ? t.mode === 'chat' && t.machine === sourceTab.machine && t.title === sourceTab.title
      : t.mode !== 'chat' && t.machine === sourceTab.machine && t.projectPath === sourceTab.projectPath,
  );
  if (existing) {
    const targetColKey = getColumnKeyForTab(existing);
    const hidden = getHiddenColumns();
    const maxCol = getMaximizedColumn();
    if (hidden.includes(targetColKey)) {
      await patchLayout(
        isMachineView()
          ? { machineHiddenColumns: hidden.filter((k) => k !== targetColKey) }
          : { hiddenColumns: hidden.filter((k) => k !== targetColKey) },
      );
    }
    if (maxCol && maxCol !== targetColKey) {
      await patchLayout(isMachineView() ? { machineMaximizedColumn: null } : { maximizedColumn: null });
    }
    app.mobileColumn = targetColKey;
    updateMobileSwitcher();
    setActiveTabForColumn(targetColKey, existing.id);
    renderColumnHeaderAndTabs(targetColKey);
    renderColumnMeta(targetColKey);
    renderComposer(targetColKey);
    renderApprovalBar(targetColKey);
    await fetchTabMessages(existing.id);
    showToast(`已切换到 ${PROVIDER_META[targetProvider].name} 的「${existing.title}」`);
    return;
  }

  try {
    const res = await api('/api/tabs', {
      method: 'POST',
      body: JSON.stringify({
        provider: targetProvider,
        machine: sourceTab.machine,
        mode: sourceMode,
        projectPath: sourceMode === 'chat' ? '' : sourceTab.projectPath,
        title: sourceTab.title,
      }),
    });
    app.state = res.state;
    app.transcripts.set(res.tab.id, []);
    const targetColKey = getColumnKeyForTab(res.tab);
    if (targetColKey) setActiveTabForColumn(targetColKey, res.tab.id);
    const hidden = getHiddenColumns();
    if (hidden.includes(targetColKey)) {
      await patchLayout(
        isMachineView()
          ? { machineHiddenColumns: hidden.filter((k) => k !== targetColKey) }
          : { hiddenColumns: hidden.filter((k) => k !== targetColKey) },
      );
    } else {
      renderAll();
    }
    app.mobileColumn = targetColKey;
    updateMobileSwitcher();
    const ta = els.columnsContainer.querySelector(`[data-input="${targetColKey}"]`);
    ta?.focus();
    showToast(`已在 ${PROVIDER_META[targetProvider].name} 打开「${sourceTab.title}」`);
  } catch (err) {
    showToast(err.message);
  }
}

function openTabPropsModal(tab) {
  activePropsTabId = tab.id;
  els.tabPropsTitle.value = tab.title || '';

  populateModelSelect(els.tabPropsModel, tab.provider, tab.machine, tab.model);

  const createdStr = tab.createdAt
    ? new Date(tab.createdAt).toLocaleString('zh-CN', { hour12: false })
    : '未知';
  const catalogEntry = (app.catalog?.[tab.machine] || []).find((c) => c.path === tab.projectPath);
  const accText = (catalogEntry?.assignments || []).length
    ? catalogEntry.assignments.map((a) => `${a.platform}: ${a.machine}·${a.provider}`).join(' / ')
    : '未登记';

  els.tabPropsGrid.innerHTML = `
    <div class="props-kv">
      <span class="props-k">所在机器</span>
      <span class="props-v"><span class="tab-machine ${tab.machine}">${tab.machine}</span><span>${MACHINE_META[tab.machine]?.fullName || tab.machine}</span></span>
    </div>
    <div class="props-kv">
      <span class="props-k">AI 平台</span>
      <span class="props-v"><span class="tab-provider ${tab.provider}">${PROVIDER_META[tab.provider].short}</span><span>${PROVIDER_META[tab.provider].name}</span></span>
    </div>
    <div class="props-kv">
      <span class="props-k">创建时间</span>
      <span class="props-v">${escapeHtml(createdStr)}</span>
    </div>
    <div class="props-kv">
      <span class="props-k">历史会话数</span>
      <span class="props-v">${(tab.sessions || []).length} 个</span>
    </div>
    <div class="props-kv" style="grid-column: 1 / -1">
      <span class="props-k">ACC 分工</span>
      <span class="props-v">${escapeHtml(accText)}</span>
    </div>
  `;

  els.tabPropsPath.textContent = tab.mode === 'chat' ? '纯聊天模式（未绑定项目目录）' : tab.projectPath || '—';
  els.tabPropsSession.textContent = tab.sessionId || '尚未创建（发第一条消息后自动生成）';
  els.btnCopyPropsSession.disabled = !tab.sessionId;
  els.modalTabProps.classList.remove('hidden');
}

function openTabContextMenu(tab, colKey, x, y) {
  const menu = els.tabContextMenu;
  if (!menu) return;
  els.forwardMenu.classList.add('hidden');
  els.closedPopover.classList.add('hidden');
  els.appearancePopover.classList.add('hidden');

  const otherProviders = ['claude', 'gemini', 'codex'].filter((p) => p !== tab.provider);

  const isChat = tab.mode === 'chat';
  menu.innerHTML = `
    <div class="popover-title">${escapeHtml(tab.title)}</div>
    <button type="button" class="popover-item" data-tab-ctx="rename"><span>重命名</span></button>
    <button type="button" class="popover-item" data-tab-ctx="props"><span>${isChat ? '标签属性…' : '项目属性…'}</span></button>
    ${isChat ? '' : '<button type="button" class="popover-item" data-tab-ctx="copy-path"><span>复制路径</span></button>'}
    <button type="button" class="popover-item" data-tab-ctx="open-other-toggle">
      <span>用其他 AI 打开</span><span data-tab-ctx-arrow>▸</span>
    </button>
    <div class="tab-ctx-submenu hidden" data-tab-ctx-sub>
      ${otherProviders
        .map(
          (p) =>
            `<button type="button" class="popover-item" data-tab-ctx-provider="${p}"><span><span class="tab-provider ${p}" style="margin-right:6px">${PROVIDER_META[p].short}</span>用 ${PROVIDER_META[p].name} 打开</span></button>`,
        )
        .join('')}
    </div>
    <button type="button" class="popover-item" data-tab-ctx="new-session"><span>开启新会话</span></button>
    <div class="popover-divider"></div>
    <button type="button" class="popover-item danger" data-tab-ctx="close"><span>关闭此项目</span></button>
  `;

  menu.querySelector('[data-tab-ctx="rename"]').onclick = () => {
    menu.classList.add('hidden');
    renameTabInteractive(tab, colKey);
  };
  menu.querySelector('[data-tab-ctx="props"]').onclick = () => {
    menu.classList.add('hidden');
    openTabPropsModal(tab);
  };
  const copyPathBtn = menu.querySelector('[data-tab-ctx="copy-path"]');
  if (copyPathBtn) {
    copyPathBtn.onclick = async () => {
      menu.classList.add('hidden');
      const ok = await copyText(tab.projectPath);
      showToast(ok ? `已复制路径：${tab.projectPath}` : '复制失败');
    };
  }
  const subEl = menu.querySelector('[data-tab-ctx-sub]');
  const arrowEl = menu.querySelector('[data-tab-ctx-arrow]');
  menu.querySelector('[data-tab-ctx="open-other-toggle"]').onclick = (e) => {
    e.stopPropagation();
    const isHidden = subEl.classList.toggle('hidden');
    arrowEl.textContent = isHidden ? '▸' : '▾';
  };
  menu.querySelectorAll('[data-tab-ctx-provider]').forEach((btn) => {
    btn.onclick = () => {
      menu.classList.add('hidden');
      openTabInOtherProvider(tab, btn.dataset.tabCtxProvider);
    };
  });
  menu.querySelector('[data-tab-ctx="new-session"]').onclick = async () => {
    menu.classList.add('hidden');
    try {
      const res = await api(`/api/tabs/${tab.id}/new-session`, { method: 'POST' });
      tab.sessionId = null;
      app.transcripts.set(tab.id, res.messages);
      if (getActiveTabId(colKey) === tab.id) {
        renderColumnMeta(colKey);
        renderColumnChat(colKey, true);
      }
      showToast(`已为「${tab.title}」开启新会话`);
    } catch (err) {
      showToast(err.message);
    }
  };
  menu.querySelector('[data-tab-ctx="close"]').onclick = () => {
    menu.classList.add('hidden');
    closeTabInteractive(tab, colKey);
  };

  menu.classList.remove('hidden');
  const w = 220;
  const h = 270;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x))}px`;
  menu.style.top = `${Math.max(8, Math.min(window.innerHeight - h - 8, y + 6))}px`;
}

/* ==================== 已关闭 Tab 找回 ==================== */
function openClosedPopover(colKey, anchorEl) {
  const machineMode = isMachineView();
  const closed = machineMode
    ? ['claude', 'gemini', 'codex']
        .flatMap((p) => app.state.closedTabs?.[p] || [])
        .filter((t) => t.machine === colKey)
        .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')))
    : app.state.closedTabs[colKey] || [];
  const rect = anchorEl.getBoundingClientRect();
  els.closedPopover.innerHTML = `<div class="popover-title">${getColMeta(colKey).name} 已关闭的 Tab</div>`;

  if (!closed.length) {
    els.closedPopover.innerHTML += `<div style="padding:8px;font-size:12px;color:var(--text-muted)">暂无已关闭的 Tab</div>`;
  } else {
    for (const tab of closed) {
      const btn = document.createElement('button');
      btn.className = 'popover-item';
      const subLabel = machineMode ? PROVIDER_META[tab.provider].name : tab.machine;
      btn.innerHTML = `<span><strong>${escapeHtml(tab.title)}</strong> <small style="color:var(--text-muted)">(${escapeHtml(subLabel)})</small></span><span style="font-size:11px;color:var(--accent-gemini)">恢复</span>`;
      btn.onclick = async () => {
        els.closedPopover.classList.add('hidden');
        const res = await api(`/api/tabs/${tab.id}/restore`, { method: 'POST' });
        app.state = res.state;
        renderAll();
        await fetchTabMessages(tab.id);
        showToast(`已恢复「${tab.title}」`);
      };
      els.closedPopover.appendChild(btn);
    }
  }

  els.closedPopover.classList.remove('hidden');
  const popW = 240;
  els.closedPopover.style.left = `${Math.max(8, Math.min(window.innerWidth - popW - 8, rect.right - popW))}px`;
  els.closedPopover.style.top = `${rect.bottom + 4}px`;
}

/* ==================== 跨栏转发（结构化项目交接，只填不发） ==================== */
const FORWARD_HANDOFF_MODES = [
  { id: 'review', labelZh: '🔍 请复查', labelEn: '🔍 Review' },
  { id: 'fix', labelZh: '🔧 按意见改', labelEn: '🔧 Apply Fixes' },
  { id: 'continue', labelZh: '➡ 接着做', labelEn: '➡ Continue' },
  { id: 'raw', labelZh: '📋 仅原文', labelEn: '📋 Raw' },
];

function buildForwardHandoffText(mode, { fromTab, fromProvider, text }) {
  const clean = String(text || '').trim();
  const fromName = PROVIDER_META[fromProvider]?.name || fromProvider || 'AI';
  if (mode === 'raw' || !fromTab || typeof fromTab !== 'object') {
    return `[来自 ${fromName} 的内容]\n${clean}`;
  }
  const projName = fromTab.title || '当前项目';
  const projPath = fromTab.projectPath ? fromTab.projectPath.replace(/^\/Users\/[^/]+/, '~') : '';
  const projLine = projPath && fromTab.mode !== 'chat' ? `${projName}（${projPath}）` : projName;

  if (mode === 'review') {
    return `【项目交接 · 请复查】\n- 项目：${projLine}\n- 来源：${fromName} 本轮产出\n- 请你做：请结合项目代码复查以下结论与改动，只报真实存在的问题，没有问题就直说。\n\n---\n${clean}`;
  }
  if (mode === 'fix') {
    return `【项目交接 · 按意见修改】\n- 项目：${projLine}\n- 来源：${fromName} 审核反馈\n- 请你做：请逐条核实以下问题并直接修复，改完跑一遍测试告诉我结果。\n\n---\n${clean}`;
  }
  if (mode === 'continue') {
    const msgs = app.transcripts.get(fromTab.id) || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && m.text);
    const taskBrief = lastUser
      ? String(lastUser.text).replace(/\s+/g, ' ').trim().slice(0, 120)
      : '';
    const taskLine = taskBrief ? `\n- 原任务摘要：${taskBrief}` : '';
    return `【项目交接 · 接力继续】\n- 项目：${projLine}${taskLine}\n- 来源：${fromName} 阶段性进展\n- 请你做：请基于以下进展继续往下推进。\n\n---\n${clean}`;
  }
  return `[来自 ${fromName} 的内容]\n${clean}`;
}

function openForwardMenu(fromTab, text, x, y, { isWholeMessage = false, sourceMsgId = null, sourceRole = 'assistant' } = {}) {
  const fromProvider = typeof fromTab === 'string' ? fromTab : fromTab?.provider || 'claude';
  const fromTabId = typeof fromTab === 'string' ? null : fromTab?.id || null;
  const srcTabObj = typeof fromTab === 'object' && fromTab?.id ? fromTab : null;
  const targets = [];
  for (const p of app.state.columnOrder || ['claude', 'gemini', 'codex']) {
    for (const tab of app.state.tabs[p] || []) {
      if (fromTabId ? tab.id === fromTabId : p === fromProvider) continue;
      const sameProj = Boolean(
        srcTabObj &&
          ((srcTabObj.projectPath && tab.projectPath && srcTabObj.projectPath === tab.projectPath) ||
            (srcTabObj.title && tab.title && srcTabObj.title === tab.title)),
      );
      targets.push({ provider: p, tab, sameProj });
    }
  }
  // 同项目标签页置顶，其余严格按项目名称音序/字母序排列（同名项目再按 AI 名称排序）
  targets.sort((a, b) => {
    if (a.sameProj !== b.sameProj) return Number(b.sameProj) - Number(a.sameProj);
    const byTitle = String(a.tab.title || '').localeCompare(String(b.tab.title || ''), 'zh-CN', {
      sensitivity: 'base',
      numeric: true,
    });
    if (byTitle !== 0) return byTitle;
    return String(a.provider || '').localeCompare(String(b.provider || ''));
  });

  const isEn = getActiveLang() === 'en';
  els.forwardMenu.innerHTML = '';

  // 最顶部：引用回复（回到当前对话）+ 一键复制 + 存入待处理 (Inbox)
  if (typeof fromTab === 'object' && fromTab?.id) {
    const replyMenuBtn = document.createElement('button');
    replyMenuBtn.className = 'popover-item';
    replyMenuBtn.style.fontWeight = '600';
    replyMenuBtn.innerHTML = `<span>↩ ${isEn ? (isWholeMessage ? 'Quote & reply to message' : 'Quote & reply to selection') : (isWholeMessage ? '引用回复这条消息' : '引用回复选中内容')}</span>`;
    replyMenuBtn.onclick = () => {
      els.forwardMenu.classList.add('hidden');
      setPendingReplyForTab(fromTab, {
        messageId: sourceMsgId,
        role: sourceRole,
        excerpt: text.trim().slice(0, 500),
      });
    };
    els.forwardMenu.appendChild(replyMenuBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.className = 'popover-item';
  copyBtn.style.fontWeight = '600';
  copyBtn.innerHTML = `<span>📋 ${isEn ? (isWholeMessage ? 'Copy message' : 'Copy selection') : (isWholeMessage ? '复制整条消息' : '复制选中内容')}</span><span style="font-size:11px;color:var(--text-muted)">⌘C</span>`;
  copyBtn.onclick = async () => {
    els.forwardMenu.classList.add('hidden');
    const ok = await copyText(text.trim());
    showToast(
      ok
        ? isEn ? 'Copied to clipboard' : (isWholeMessage ? '已复制消息内容' : '已复制选中内容')
        : isEn ? 'Copy failed, press ⌘C' : '复制失败，请按 ⌘C 复制',
    );
  };
  els.forwardMenu.appendChild(copyBtn);

  const laterMenuBtn = document.createElement('button');
  laterMenuBtn.className = 'popover-item';
  laterMenuBtn.style.fontWeight = '600';
  laterMenuBtn.innerHTML = `<span>📌 ${isEn ? (isWholeMessage ? 'Save message to Inbox' : 'Save to Inbox') : (isWholeMessage ? '整条存入待处理' : '存入待处理')}</span>`;
  laterMenuBtn.onclick = async () => {
    els.forwardMenu.classList.add('hidden');
    const srcTab = typeof fromTab === 'object' ? fromTab : null;
    await saveToLater({
      text: text.trim(),
      sourceTabId: srcTab?.id || null,
      sourceTitle: srcTab?.title || '',
      sourceProvider: srcTab?.provider || fromProvider,
      sourceMachine: srcTab?.machine || null,
    });
  };
  els.forwardMenu.appendChild(laterMenuBtn);

  const divider = document.createElement('div');
  divider.style.cssText = 'height:1px;background:var(--border);margin:4px 4px;';
  els.forwardMenu.appendChild(divider);

  const titleEl = document.createElement('div');
  titleEl.className = 'popover-title';
  titleEl.textContent = isEn
    ? srcTabObj ? 'Project Handoff / Forward (fills input only)' : 'Forward to input (fills without sending)'
    : srcTabObj ? '项目交接 / 转发到输入框（只填不发）' : '转发选中内容到输入框（只填不发）';
  els.forwardMenu.appendChild(titleEl);

  let activeMode = 'raw';
  if (srcTabObj) {
    try {
      activeMode = localStorage.getItem('trio.forwardMode') || 'review';
    } catch {
      activeMode = 'review';
    }
    if (!FORWARD_HANDOFF_MODES.some((m) => m.id === activeMode)) activeMode = 'review';
    const modeBar = document.createElement('div');
    modeBar.className = 'forward-mode-bar';
    for (const m of FORWARD_HANDOFF_MODES) {
      const mb = document.createElement('button');
      mb.type = 'button';
      mb.className = `forward-mode-btn${m.id === activeMode ? ' active' : ''}`;
      mb.textContent = isEn ? m.labelEn : m.labelZh;
      mb.onclick = (ev) => {
        ev.stopPropagation();
        activeMode = m.id;
        try {
          localStorage.setItem('trio.forwardMode', activeMode);
        } catch {}
        modeBar.querySelectorAll('.forward-mode-btn').forEach((b, idx) => {
          b.classList.toggle('active', FORWARD_HANDOFF_MODES[idx].id === activeMode);
        });
      };
      modeBar.appendChild(mb);
    }
    els.forwardMenu.appendChild(modeBar);
  }

  if (!targets.length) {
    const emptyEl = document.createElement('div');
    emptyEl.style.cssText = 'padding:8px;font-size:12px;color:var(--text-muted)';
    emptyEl.textContent = isEn ? 'No other open tabs yet' : '还没有其他打开的项目 Tab';
    els.forwardMenu.appendChild(emptyEl);
  } else {
    for (const { provider, tab, sameProj } of targets) {
      const btn = document.createElement('button');
      btn.className = 'popover-item';
      const sameTag = sameProj ? `<span class="same-proj-tag">${isEn ? 'Same project' : '同项目'}</span>` : '';
      btn.innerHTML = `<span><strong>${escapeHtml(tab.title)}</strong> · ${PROVIDER_META[provider].name}${sameTag}</span><span class="tab-machine ${tab.machine}">${tab.machine}</span>`;
      btn.onclick = async () => {
        els.forwardMenu.classList.add('hidden');
        const targetColKey = getColumnKeyForTab(tab);
        const hidden = getHiddenColumns();
        const maxCol = getMaximizedColumn();
        // 确保目标栏可见、切到目标 Tab、填入草稿（只填不发）
        if (hidden.includes(targetColKey)) {
          await patchLayout(
            isMachineView()
              ? { machineHiddenColumns: hidden.filter((k) => k !== targetColKey) }
              : { hiddenColumns: hidden.filter((k) => k !== targetColKey) },
          );
        }
        if (maxCol && maxCol !== targetColKey) {
          await patchLayout(isMachineView() ? { machineMaximizedColumn: null } : { maximizedColumn: null });
        }
        app.mobileColumn = targetColKey;
        updateMobileSwitcher();

        if (getActiveTabId(targetColKey) !== tab.id) {
          setActiveTabForColumn(targetColKey, tab.id);
          renderColumnHeaderAndTabs(targetColKey);
          renderColumnMeta(targetColKey);
          await fetchTabMessages(tab.id);
        }

        const existing = app.drafts.get(tab.id) || '';
        const formatted = buildForwardHandoffText(activeMode, {
          fromTab: srcTabObj,
          fromProvider,
          text,
        });
        const nextDraft = existing ? `${existing}\n\n${formatted}` : formatted;
        app.drafts.set(tab.id, nextDraft);
        renderComposer(targetColKey);
        const ta = els.columnsContainer.querySelector(`[data-input="${targetColKey}"]`);
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
        const modeObj = FORWARD_HANDOFF_MODES.find((m) => m.id === activeMode);
        const modeLabel = modeObj ? (isEn ? modeObj.labelEn : modeObj.labelZh) : (isEn ? 'Forward' : '转发');
        showToast(
          isEn
            ? `Filled ${PROVIDER_META[provider].name} · ${tab.title} (${modeLabel}, not sent)`
            : `已按「${modeLabel}」填入 ${PROVIDER_META[provider].name} · ${tab.title}（未发送）`,
        );
      };
      els.forwardMenu.appendChild(btn);
    }
  }

  els.forwardMenu.style.maxHeight = 'min(420px, 75vh)';
  els.forwardMenu.style.overflowY = 'auto';
  els.forwardMenu.classList.remove('hidden');
  els.forwardMenu.scrollTop = 0;
  const w = els.forwardMenu.offsetWidth || 260;
  const h = els.forwardMenu.offsetHeight || 260;
  els.forwardMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x))}px`;
  els.forwardMenu.style.top = `${Math.max(8, Math.min(window.innerHeight - h - 8, y + 8))}px`;
}

async function patchLayout(patch) {
  const res = await api('/api/layout', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  app.state = res.state;
  applyTheme(app.state.theme);
  renderAll();
}

function updateMobileSwitcher() {
  const order = getColumnOrder();
  if (!order.includes(app.mobileColumn)) {
    app.mobileColumn = order[0];
  }
  els.mobileSwitcher.innerHTML = order
    .map(
      (k) =>
        `<button type="button" data-col-key="${k}" class="mobile-tab${k === app.mobileColumn ? ' active' : ''}">${escapeHtml(getColMeta(k).name)}</button>`,
    )
    .join('');
  els.mobileSwitcher.querySelectorAll('.mobile-tab').forEach((btn) => {
    btn.onclick = () => {
      app.mobileColumn = btn.dataset.colKey;
      updateMobileSwitcher();
      scrollChatToBottom(app.mobileColumn);
    };
  });
  els.columnsContainer.querySelectorAll('.ai-column').forEach((col) => {
    col.classList.toggle('mobile-active', col.dataset.colKey === app.mobileColumn);
  });
}

let lightboxScale = 1;

function openLightbox(src, caption = '') {
  if (!src || !els.lightbox) return;
  lightboxScale = 1;
  els.lightboxImg.src = src;
  els.lightboxImg.alt = caption || '图片预览';
  els.lightboxCaption.textContent = caption || '图片预览';
  applyLightboxScale();
  els.lightbox.classList.remove('hidden');
}

function closeLightbox() {
  if (!els.lightbox) return;
  els.lightbox.classList.add('hidden');
  els.lightboxImg.src = '';
}

function applyLightboxScale() {
  els.lightboxImg.style.transform = `scale(${lightboxScale})`;
  els.lightboxZoomReset.textContent = `${Math.round(lightboxScale * 100)}%`;
}

function formatByteSize(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseLineRangeSpec(linesSpec) {
  if (!linesSpec) return null;
  const m = String(linesSpec).match(/^(\d+)(?:-(\d+))?$/);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function formatStatsDuration(sec, { compact = false } = {}) {
  const isEn = getActiveLang() === 'en';
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return compact || isEn ? `${s}s` : `${s}秒`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (compact || isEn) {
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${m}m`;
  }
  if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`;
  return `${m}分钟`;
}

function maskProjectName(name) {
  const isEn = getActiveLang() === 'en';
  const raw = String(name || '').trim();
  if (!raw || raw === '纯聊天') return isEn ? 'Pure Chat' : '纯聊天';
  if (raw === '未分类') return isEn ? 'Other' : '未分类';
  const chars = Array.from(raw);
  if (chars.length <= 2) return `${chars.join('')}**`;
  return `${chars.slice(0, 2).join('')}**`;
}

function getLocalizedStatsBadge(badge, summary, isEn) {
  if (!isEn) {
    return {
      icon: badge?.icon || '⚡',
      title: badge?.title || '高效推进',
      subtitle: badge?.subtitle || '',
    };
  }
  const turns = summary?.turns || 0;
  const aiSec = summary?.aiTotalSec || 0;
  const boost = summary?.concurrencyBoost || 1;
  if (turns === 0) {
    return { icon: '🌱', title: 'Ready to Launch', subtitle: 'Send a prompt to start tracking your AI fleet output.' };
  }
  if (turns >= 60 || aiSec >= 6 * 3600) {
    return {
      icon: '👑',
      title: 'Full-Throttle Fleet',
      subtitle: boost >= 1.3 ? `${boost.toFixed(1)}x parallel speedup — your AI fleet is firing on all cylinders.` : 'Massive sustained output across your projects.',
    };
  }
  if (turns >= 25 || aiSec >= 2 * 3600) {
    return {
      icon: '🚀',
      title: 'Multi-AI Sprint',
      subtitle: boost >= 1.3 ? `${boost.toFixed(1)}x parallel efficiency across active panels.` : 'Steady, high-velocity shipping cadence.',
    };
  }
  if (turns >= 8 || aiSec >= 25 * 60) {
    return { icon: '⚡', title: 'Steady Flow', subtitle: 'Great momentum — multiple tasks moving forward smoothly.' };
  }
  return { icon: '🔥', title: 'Warmed Up', subtitle: 'Off to a solid start — ready to delegate more tasks.' };
}

async function openStatsModal(range = 'today') {
  if (!els.modalStats || !els.statsBody) return;
  const isEn = getActiveLang() === 'en';
  app.statsRange = range;
  if (!app.statsChartMetric) app.statsChartMetric = 'duration';
  els.statsRangeSeg?.querySelectorAll('[data-stats-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.statsRange === range);
  });
  els.modalStats.classList.remove('hidden');
  els.statsBody.innerHTML = `<div class="file-preview-state">${isEn ? 'Aggregating your AI workstation stats…' : '正在汇总你的 AI 战绩…'}</div>`;
  try {
    const data = await api(`/api/stats?range=${encodeURIComponent(range)}`);
    app.lastStatsData = data;
    renderStatsModal(data);
  } catch (err) {
    els.statsBody.innerHTML = `<div class="file-preview-state is-error">${isEn ? 'Failed to load stats: ' : '加载战绩失败：'}${escapeHtml(err.message)}</div>`;
  }
}

function renderStatsModal(data) {
  if (!els.statsBody || !data) return;
  const isEn = getActiveLang() === 'en';
  const {
    range,
    generatedAtLocal,
    summary,
    badge,
    streakDays,
    daily = [],
    hourly = [],
    byMachine = [],
    byProvider = [],
    topProjects = [],
  } = data;

  if (els.statsDatetime) {
    els.statsDatetime.textContent = generatedAtLocal || '';
  }

  const locBadge = getLocalizedStatsBadge(badge, summary, isEn);
  const metric = app.statsChartMetric || 'duration';
  const isHourlyMode = range === 'today';
  const chartTitle = isHourlyMode
    ? isEn ? 'Hourly Activity Today (0:00 – 23:00)' : '今日每小时火力趋势（0:00 – 23:00）'
    : isEn ? 'Daily Activity Trend' : '每日火力趋势';
  const series = isHourlyMode
    ? hourly.map((h) => ({
        label: isEn ? `${h.hour}h` : `${h.hour}时`,
        shortLabel: h.hour % 3 === 0 ? `${h.hour}h` : '',
        isHighlight: h.turns > 0 && h.turns === Math.max(...hourly.map((x) => x.turns)),
        turns: h.turns,
        aiDurationSec: h.durationSec,
        tip: isEn
          ? `${String(h.hour).padStart(2, '0')}:00–${String(h.hour + 1).padStart(2, '0')}:00 · ${h.turns} turns · AI Time ${formatStatsDuration(h.durationSec)}`
          : `${String(h.hour).padStart(2, '0')}:00–${String(h.hour + 1).padStart(2, '0')}:00 · ${h.turns} 轮对话 · AI 工时 ${formatStatsDuration(h.durationSec)}`,
      }))
    : daily.map((d, idx) => ({
        label: d.isToday ? (isEn ? 'Today' : '今天') : d.label,
        shortLabel: daily.length <= 14 || idx % 3 === 0 || d.isToday ? (d.isToday ? (isEn ? 'Today' : '今天') : d.label) : '',
        isHighlight: d.isToday,
        turns: d.turns,
        aiDurationSec: d.aiDurationSec,
        tip: isEn
          ? `${d.day}: ${d.turns} turns · AI Time ${formatStatsDuration(d.aiDurationSec)} · Machine Busy ${formatStatsDuration(d.wallBusySec)}`
          : `${d.day}：${d.turns} 轮对话 · AI 工时 ${formatStatsDuration(d.aiDurationSec)} · 机器忙时 ${formatStatsDuration(d.wallBusySec)}`,
      }));

  const boostText =
    summary.concurrencyBoost >= 1.15
      ? `<span class="stats-boost-pill">${isEn ? `⚡ Parallel ${summary.concurrencyBoost.toFixed(1)}x` : `⚡ 并行加速 ${summary.concurrencyBoost.toFixed(1)}x`}</span>`
      : '';
  const leverageText =
    summary.leverageRatio >= 1.2
      ? `<span class="stats-leverage-pill">${isEn ? `📈 Leverage ${summary.leverageRatio.toFixed(1)}x` : `📈 产出放大 ${summary.leverageRatio.toFixed(1)}x`}</span>`
      : '';
  const streakText =
    streakDays > 0
      ? `<span class="stats-streak-pill">${isEn ? `🔥 ${streakDays}-Day Streak` : `🔥 连续开工 ${streakDays} 天`}</span>`
      : '';

  // 柱状图（SVG）
  const vals = series.map((d) => (metric === 'turns' ? d.turns : d.aiDurationSec));
  const maxVal = Math.max(1, ...vals);
  const chartW = 720;
  const chartH = 152;
  const padTop = 22;
  const padBottom = 26;
  const plotH = chartH - padTop - padBottom;
  const step = chartW / Math.max(1, series.length);
  const barW = Math.min(26, Math.max(8, step * 0.58));
  const barsSvg = series
    .map((d, idx) => {
      const v = metric === 'turns' ? d.turns : d.aiDurationSec;
      const h = v > 0 ? Math.max(4, Math.round((v / maxVal) * plotH)) : 2;
      const x = Math.round(idx * step + (step - barW) / 2);
      const y = padTop + plotH - h;
      const valLabel =
        v <= 0
          ? ''
          : metric === 'turns'
            ? `${v}`
            : v >= 3600
              ? `${(v / 3600).toFixed(1)}h`
              : `${Math.max(1, Math.round(v / 60))}m`;
      return `<g class="stats-bar-group${d.isHighlight ? ' is-today' : ''}">
        <title>${escapeHtml(d.tip)}</title>
        <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="4" class="stats-bar-rect${v === 0 ? ' is-empty' : ''}" />
        ${valLabel ? `<text x="${x + barW / 2}" y="${y - 5}" text-anchor="middle" class="stats-bar-val">${escapeHtml(valLabel)}</text>` : ''}
        ${d.shortLabel ? `<text x="${x + barW / 2}" y="${chartH - 7}" text-anchor="middle" class="stats-bar-lbl">${escapeHtml(d.shortLabel)}</text>` : ''}
      </g>`;
    })
    .join('');

  const renderRankBars = (list, labelFn, colorFn, maxItems = 5) => {
    const trimmed = (list || []).slice(0, maxItems);
    if (!trimmed.length) return `<div class="muted small">${isEn ? 'No data yet' : '暂无数据'}</div>`;
    const topMax = Math.max(1, ...trimmed.map((x) => x.durationSec || x.turns));
    return trimmed
      .map((item) => {
        const pct = Math.max(6, Math.round(((item.durationSec || item.turns) / topMax) * 100));
        return `<div class="stats-rank-row">
          <div class="stats-rank-head">
            <span class="stats-rank-name">${escapeHtml(labelFn(item.key))}</span>
            <span class="stats-rank-meta">${escapeHtml(formatStatsDuration(item.durationSec, { compact: true }))} · ${item.turns}${isEn ? ' turns' : '轮'}</span>
          </div>
          <div class="stats-rank-track"><div class="stats-rank-fill" style="width:${pct}%;background:${colorFn(item.key)}"></div></div>
        </div>`;
      })
      .join('');
  };

  const machineColor = (k) => (k === 'studio' ? '#3b82f6' : k === 'mini' ? '#10b981' : '#8b5cf6');
  const providerColor = (k) =>
    k === 'claude' ? '#d97706' : k === 'gemini' ? '#3b82f6' : k === 'codex' ? '#10b981' : '#a855f7';

  const kpiVals = [
    formatStatsDuration(summary.userActiveSec || 0, { compact: true }),
    isEn ? `${summary.turns} turns` : `${summary.turns} 轮`,
    formatStatsDuration(summary.aiTotalSec, { compact: true }),
    formatStatsDuration(summary.wallBusySec, { compact: true }),
  ];
  const anyLongKpi = kpiVals.some((v) => v.length >= 7);
  const kpiLongCls = anyLongKpi ? ' is-long' : '';

  els.statsBody.innerHTML = `
    <div class="stats-hero">
      <div class="stats-hero-left">
        <div class="stats-hero-icon">${escapeHtml(locBadge.icon)}</div>
        <div>
          <div class="stats-hero-title">${escapeHtml(locBadge.title)} ${leverageText} ${boostText} ${streakText}</div>
          <div class="stats-hero-sub">${escapeHtml(locBadge.subtitle)}</div>
        </div>
      </div>
    </div>

    <div class="stats-kpi-grid">
      <div class="stats-kpi-card">
        <div class="stats-kpi-label">${isEn ? 'Your Active Time' : '你的预估投入'}</div>
        <div class="stats-kpi-value is-user${kpiLongCls}">${escapeHtml(kpiVals[0])}</div>
        <div class="stats-kpi-hint">${isEn ? `${summary.activeSessions || 0} active sessions` : `${summary.activeSessions || 0} 个活跃会话`}</div>
      </div>
      <div class="stats-kpi-card">
        <div class="stats-kpi-label">${isEn ? 'Turns & Actions' : '对话与操作'}</div>
        <div class="stats-kpi-value${kpiLongCls}">${escapeHtml(kpiVals[1])}</div>
        <div class="stats-kpi-hint">${isEn ? `${summary.totalTools} AI tool calls` : `${summary.totalTools} 步 AI 操作`}</div>
      </div>
      <div class="stats-kpi-card">
        <div class="stats-kpi-label">${isEn ? 'Total AI Hours' : 'AI 累计工时'}</div>
        <div class="stats-kpi-value is-accent${kpiLongCls}">${escapeHtml(kpiVals[2])}</div>
        <div class="stats-kpi-hint">${isEn ? 'Summed across parallel runs' : '并行叠加总算力'}</div>
      </div>
      <div class="stats-kpi-card">
        <div class="stats-kpi-label">${isEn ? 'Machine Busy Time' : '机器忙时'}</div>
        <div class="stats-kpi-value${kpiLongCls}">${escapeHtml(kpiVals[3])}</div>
        <div class="stats-kpi-hint">${isEn ? 'Merged wall-clock time' : '合并重叠时长'}</div>
      </div>
    </div>

    <div class="stats-section">
      <div class="stats-section-head">
        <h4>${escapeHtml(chartTitle)}</h4>
        <div class="stats-pill-seg">
          <button type="button" class="stats-seg-btn${metric === 'duration' ? ' active' : ''}" data-stats-metric="duration">${isEn ? 'By AI Time' : '按 AI 工时'}</button>
          <button type="button" class="stats-seg-btn${metric === 'turns' ? ' active' : ''}" data-stats-metric="turns">${isEn ? 'By Turns' : '按对话轮数'}</button>
        </div>
      </div>
      <div class="stats-chart-wrap">
        <svg viewBox="0 0 ${chartW} ${chartH}" class="stats-svg" preserveAspectRatio="none">${barsSvg}</svg>
      </div>
    </div>

    <div class="stats-cols-3">
      <div class="stats-section">
        <h4>${isEn ? 'Machine Busy Time' : '机器忙时分布'}</h4>
        ${renderRankBars(byMachine, (k) => MACHINE_META[k]?.name || k, machineColor)}
      </div>
      <div class="stats-section">
        <h4>${isEn ? 'AI Providers' : 'AI 平台战力'}</h4>
        ${renderRankBars(byProvider, (k) => PROVIDER_META[k]?.name || k, providerColor)}
      </div>
      <div class="stats-section">
        <h4>${isEn ? 'Top Projects' : '热门项目投入'}</h4>
        ${renderRankBars(topProjects, (k) => maskProjectName(k), () => '#6366f1')}
      </div>
    </div>
  `;

  els.statsBody.querySelectorAll('[data-stats-metric]').forEach((btn) => {
    btn.onclick = () => {
      app.statsChartMetric = btn.dataset.statsMetric;
      renderStatsModal(data);
    };
  });
}

function exportStatsShareImage(data) {
  const isEn = getActiveLang() === 'en';
  if (!data) {
    showToast(isEn ? 'No stats data to export yet' : '暂无可导出的战绩数据');
    return;
  }
  const locBadge = getLocalizedStatsBadge(data.badge, data.summary, isEn);
  const isDark =
    document.documentElement.dataset.theme === 'dark' ||
    (document.documentElement.dataset.theme === 'auto' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  const W = 920;
  const H = 760;
  const dpr = 2;
  const canvas = document.createElement('canvas');
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const bg = isDark ? '#0f1117' : '#f8fafc';
  const cardBg = isDark ? '#181c26' : '#ffffff';
  const border = isDark ? '#2a3040' : '#e2e8f0';
  const textPrimary = isDark ? '#f1f5f9' : '#0f172a';
  const textMuted = isDark ? '#94a3b8' : '#64748b';
  const accentBlue = '#3b82f6';
  const accentGreen = '#10b981';
  const accentPurple = '#8b5cf6';
  const fontSans = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

  const roundRect = (x, y, w, h, r) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };

  // 背景
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 顶栏品牌 + 日期时间
  const rangeLabelMap = isEn
    ? { today: 'Today Report', '7d': '7-Day Report', '30d': '30-Day Report', all: 'All-Time Report' }
    : { today: '今日战报', '7d': '近 7 天战报', '30d': '近 30 天战报', all: '历史总战报' };
  ctx.fillStyle = textPrimary;
  ctx.font = `800 22px ${fontSans}`;
  ctx.fillText(`⚡ TrioFlex · ${rangeLabelMap[data.range] || (isEn ? 'AI Report' : 'AI 战报')}`, 32, 46);
  ctx.fillStyle = textMuted;
  ctx.font = `500 13px ${fontSans}`;
  ctx.textAlign = 'right';
  ctx.fillText(`${data.generatedAtLocal || ''}`, W - 32, 44);
  ctx.textAlign = 'left';

  // 英雄横幅
  roundRect(32, 66, W - 64, 76, 12);
  const grad = ctx.createLinearGradient(32, 66, W - 32, 142);
  grad.addColorStop(0, isDark ? 'rgba(59,130,246,0.22)' : 'rgba(59,130,246,0.12)');
  grad.addColorStop(1, isDark ? 'rgba(168,85,247,0.22)' : 'rgba(168,85,247,0.12)');
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.strokeStyle = 'rgba(99,102,241,0.4)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `28px ${fontSans}`;
  ctx.fillText(locBadge.icon, 50, 114);
  ctx.fillStyle = textPrimary;
  ctx.font = `800 18px ${fontSans}`;
  const pills = [];
  if (data.summary.leverageRatio >= 1.2) pills.push(isEn ? `Leverage ${data.summary.leverageRatio.toFixed(1)}x` : `产出放大 ${data.summary.leverageRatio.toFixed(1)}x`);
  if (data.summary.concurrencyBoost >= 1.15) pills.push(isEn ? `Parallel ${data.summary.concurrencyBoost.toFixed(1)}x` : `并行加速 ${data.summary.concurrencyBoost.toFixed(1)}x`);
  if (data.streakDays > 0) pills.push(isEn ? `${data.streakDays}d Streak` : `连续 ${data.streakDays} 天`);
  ctx.fillText(`${locBadge.title}${pills.length ? `  ·  ${pills.join(' · ')}` : ''}`, 94, 98);
  ctx.fillStyle = textMuted;
  ctx.font = `500 13px ${fontSans}`;
  ctx.fillText(locBadge.subtitle || '', 94, 124);

  // 4 张 KPI 卡
  const kpis = [
    {
      label: isEn ? 'Your Active Time' : '你的预估投入',
      val: formatStatsDuration(data.summary.userActiveSec || 0, { compact: true }),
      hint: isEn ? `${data.summary.activeSessions || 0} active sessions` : `${data.summary.activeSessions || 0} 个活跃会话`,
      color: accentPurple,
    },
    {
      label: isEn ? 'Turns & Actions' : '对话与操作',
      val: isEn ? `${data.summary.turns} turns` : `${data.summary.turns} 轮`,
      hint: isEn ? `${data.summary.totalTools} AI tool calls` : `${data.summary.totalTools} 步 AI 操作`,
      color: textPrimary,
    },
    {
      label: isEn ? 'Total AI Hours' : 'AI 累计工时',
      val: formatStatsDuration(data.summary.aiTotalSec, { compact: true }),
      hint: isEn ? 'Summed across parallel runs' : '并行叠加总算力',
      color: accentBlue,
    },
    {
      label: isEn ? 'Machine Busy Time' : '机器忙时',
      val: formatStatsDuration(data.summary.wallBusySec, { compact: true }),
      hint: isEn ? 'Merged wall-clock time' : '合并重叠时长',
      color: accentGreen,
    },
  ];
  const kpiGap = 14;
  const kpiW = (W - 64 - kpiGap * 3) / 4;
  kpis.forEach((k, i) => {
    const x = 32 + i * (kpiW + kpiGap);
    const y = 158;
    roundRect(x, y, kpiW, 92, 10);
    ctx.fillStyle = cardBg;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.stroke();
    ctx.fillStyle = textMuted;
    ctx.font = `500 12px ${fontSans}`;
    ctx.fillText(k.label, x + 14, y + 24);
    ctx.fillStyle = k.color;
    let valFont = 22;
    ctx.font = `800 ${valFont}px ${fontSans}`;
    while (valFont > 14 && ctx.measureText(k.val).width > kpiW - 28) {
      valFont -= 1;
      ctx.font = `800 ${valFont}px ${fontSans}`;
    }
    ctx.fillText(k.val, x + 14, y + 56);
    ctx.fillStyle = textMuted;
    ctx.font = `400 11px ${fontSans}`;
    ctx.fillText(k.hint, x + 14, y + 77);
  });

  // 趋势柱状图
  const chartBoxX = 32;
  const chartBoxY = 266;
  const chartBoxW = W - 64;
  const chartBoxH = 196;
  roundRect(chartBoxX, chartBoxY, chartBoxW, chartBoxH, 10);
  ctx.fillStyle = cardBg;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.stroke();

  const isHourlyMode = data.range === 'today';
  const metric = app.statsChartMetric || 'duration';
  const metricLabel = isEn
    ? metric === 'turns' ? 'Metric: By Turns' : 'Metric: By AI Time'
    : metric === 'turns' ? '指标：按对话轮数' : '指标：按 AI 工时';
  ctx.fillStyle = textPrimary;
  ctx.font = `700 14px ${fontSans}`;
  ctx.fillText(
    isHourlyMode
      ? isEn ? 'Hourly Activity Today (0:00 – 23:00)' : '今日每小时火力趋势（0:00 – 23:00）'
      : isEn ? 'Daily Activity Trend' : '每日火力趋势',
    chartBoxX + 16,
    chartBoxY + 26,
  );
  ctx.fillStyle = textMuted;
  ctx.font = `600 12px ${fontSans}`;
  ctx.textAlign = 'right';
  ctx.fillText(metricLabel, chartBoxX + chartBoxW - 16, chartBoxY + 25);
  ctx.textAlign = 'left';

  const series = isHourlyMode
    ? (data.hourly || []).map((h) => ({
        lbl: h.hour % 3 === 0 ? `${h.hour}h` : '',
        v: metric === 'turns' ? h.turns : h.durationSec,
        hl: h.turns > 0 && h.turns === Math.max(...(data.hourly || []).map((x) => x.turns)),
      }))
    : (data.daily || []).map((d, idx) => ({
        lbl: (data.daily || []).length <= 14 || idx % 3 === 0 || d.isToday ? (d.isToday ? (isEn ? 'Today' : '今天') : d.label) : '',
        v: metric === 'turns' ? d.turns : d.aiDurationSec,
        hl: d.isToday,
      }));
  const maxV = Math.max(1, ...series.map((s) => s.v));
  const innerX = chartBoxX + 18;
  const innerW = chartBoxW - 36;
  const baseY = chartBoxY + chartBoxH - 28;
  const maxBarH = 110;
  const stepX = innerW / Math.max(1, series.length);
  const bw = Math.min(26, Math.max(8, stepX * 0.56));
  series.forEach((s, idx) => {
    const bh = s.v > 0 ? Math.max(4, Math.round((s.v / maxV) * maxBarH)) : 2;
    const bx = innerX + idx * stepX + (stepX - bw) / 2;
    const by = baseY - bh;
    roundRect(bx, by, bw, bh, 4);
    ctx.fillStyle = s.v === 0 ? border : s.hl ? accentGreen : accentBlue;
    ctx.fill();
    if (s.v > 0) {
      const vl =
        metric === 'turns'
          ? `${s.v}`
          : s.v >= 3600
            ? `${(s.v / 3600).toFixed(1)}h`
            : `${Math.max(1, Math.round(s.v / 60))}m`;
      ctx.fillStyle = textMuted;
      ctx.font = `500 10px ${fontSans}`;
      ctx.textAlign = 'center';
      ctx.fillText(vl, bx + bw / 2, by - 5);
    }
    if (s.lbl) {
      ctx.fillStyle = textMuted;
      ctx.font = `500 10px ${fontSans}`;
      ctx.textAlign = 'center';
      ctx.fillText(s.lbl, bx + bw / 2, baseY + 15);
    }
  });
  ctx.textAlign = 'left';

  // 三列排行
  const cols = [
    {
      title: isEn ? 'Machine Busy Time' : '机器忙时分布',
      list: (data.byMachine || []).slice(0, 5),
      lbl: (k) => MACHINE_META[k]?.name || k,
      col: (k) => (k === 'studio' ? accentBlue : k === 'mini' ? accentGreen : accentPurple),
    },
    {
      title: isEn ? 'AI Providers' : 'AI 平台战力',
      list: (data.byProvider || []).slice(0, 5),
      lbl: (k) => PROVIDER_META[k]?.name || k,
      col: (k) => (k === 'claude' ? '#d97706' : k === 'gemini' ? accentBlue : k === 'codex' ? accentGreen : accentPurple),
    },
    {
      title: isEn ? 'Top Projects' : '热门项目投入',
      list: (data.topProjects || []).slice(0, 5),
      lbl: (k) => maskProjectName(k),
      col: () => '#6366f1',
    },
  ];
  const colW = (W - 64 - 24) / 3;
  const colY = 478;
  const colH = 232;
  cols.forEach((c, ci) => {
    const cx = 32 + ci * (colW + 12);
    roundRect(cx, colY, colW, colH, 10);
    ctx.fillStyle = cardBg;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.stroke();
    ctx.fillStyle = textPrimary;
    ctx.font = `700 14px ${fontSans}`;
    ctx.fillText(c.title, cx + 14, colY + 26);

    const topMax = Math.max(1, ...c.list.map((x) => x.durationSec || x.turns));
    c.list.forEach((item, ri) => {
      const ry = colY + 46 + ri * 36;
      const name = c.lbl(item.key);
      const meta = `${formatStatsDuration(item.durationSec, { compact: true })} · ${item.turns}${isEn ? 't' : '轮'}`;
      ctx.fillStyle = textPrimary;
      ctx.font = `600 12px ${fontSans}`;
      ctx.fillText(name.length > 14 ? `${name.slice(0, 13)}…` : name, cx + 14, ry + 11);
      ctx.fillStyle = textMuted;
      ctx.font = `400 11px ${fontSans}`;
      ctx.textAlign = 'right';
      ctx.fillText(meta, cx + colW - 14, ry + 11);
      ctx.textAlign = 'left';

      const trackW = colW - 28;
      roundRect(cx + 14, ry + 18, trackW, 6, 3);
      ctx.fillStyle = isDark ? '#262b38' : '#e2e8f0';
      ctx.fill();
      const fillW = Math.max(10, Math.round(((item.durationSec || item.turns) / topMax) * trackW));
      roundRect(cx + 14, ry + 18, fillW, 6, 3);
      ctx.fillStyle = c.col(item.key);
      ctx.fill();
    });
  });

  // 底部品牌水印
  ctx.fillStyle = textMuted;
  ctx.font = `500 12px ${fontSans}`;
  ctx.fillText('TrioFlex — Any AI, Side by Side.', 32, H - 18);
  ctx.textAlign = 'right';
  ctx.fillText('Up to three panels. Any AI in each.', W - 32, H - 18);
  ctx.textAlign = 'left';

  // 绝不使用 <a href="data:..."> 导航，避免 macOS 桌面壳 WKWebView 跳走导致 SSE 断开！
  const dataUrl = canvas.toDataURL('image/png');
  // 1. 尝试直接复制高清 PNG 到系统剪贴板（微信/Slack 可直接 ⌘V 粘贴）
  canvas.toBlob(async (blob) => {
    let copied = false;
    if (blob && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copied = true;
      } catch {}
    }
    // 2. 在内置灯箱中直接预览生成的战绩图（右键可另存为，永不断开连接）
    openLightbox(
      dataUrl,
      isEn
        ? copied
          ? 'Share card copied to clipboard (⌘V to paste, or click Save)'
          : 'Share card ready (click Copy or Save)'
        : copied
          ? '战绩图已复制到剪贴板（可直接 ⌘V 粘贴分享，或点右上角保存）'
          : '战绩图已生成（可点右上角复制或保存到下载文件夹）',
    );
    showToast(copied ? '✅ 战绩图已复制到剪贴板，可直接 ⌘V 粘贴' : '战绩图已生成，右键图片即可复制或保存');
  }, 'image/png');
}

function closeFilePreview() {
  els.modalFilePreview?.classList.add('hidden');
}

async function openFilePreview(machine, filePath, { lines = '', label = '', kindHint = '' } = {}) {
  const targetMachine = machine || app.localMachine || 'studio';
  const cleanPath = String(filePath || '').trim();
  if (!cleanPath) return;

  const rawUrl = `/api/files/raw?machine=${encodeURIComponent(targetMachine)}&path=${encodeURIComponent(cleanPath)}`;
  const downloadUrl = `${rawUrl}&download=1`;
  const machineLabel = MACHINE_META[targetMachine]?.name || targetMachine;

  // 图片直接走高清缩放灯箱，零额外等待
  if (kindHint === 'image' || /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(cleanPath)) {
    openLightbox(rawUrl, `${label || cleanPath.split('/').pop()}（${machineLabel}）`);
    return;
  }

  if (!els.modalFilePreview) return;
  els.filePreviewMachine.textContent = machineLabel;
  els.filePreviewMachine.className = `tab-machine ${targetMachine}`;
  els.filePreviewTitle.textContent = label || cleanPath.split('/').filter(Boolean).pop() || '文件预览';
  els.filePreviewPath.textContent = lines ? `${cleanPath}#L${lines}` : cleanPath;
  els.btnFilePreviewCopy.onclick = async () => {
    const ok = await copyText(lines ? `${cleanPath}#L${lines}` : cleanPath);
    showToast(ok ? '已复制完整路径' : '复制失败');
  };
  els.btnFilePreviewDownload.classList.add('hidden');
  els.filePreviewBody.innerHTML = `<div class="file-preview-state">正在从 ${escapeHtml(machineLabel)} 读取…</div>`;
  els.modalFilePreview.classList.remove('hidden');

  try {
    const info = await api(
      `/api/files/inspect?machine=${encodeURIComponent(targetMachine)}&path=${encodeURIComponent(cleanPath)}`,
    );
    if (info.kind === 'image') {
      closeFilePreview();
      openLightbox(rawUrl, `${info.name || label}（${machineLabel}）`);
      return;
    }

    els.filePreviewTitle.textContent = info.name || label || cleanPath;
    if (info.kind !== 'dir') {
      els.btnFilePreviewDownload.href = downloadUrl;
      els.btnFilePreviewDownload.classList.remove('hidden');
    }

    if (info.kind === 'dir') {
      const parentHtml =
        info.parentPath && info.parentPath !== info.path
          ? `<button type="button" class="file-dir-row is-parent" data-preview-path="${escapeHtml(info.parentPath)}" data-preview-kind="dir">
              <span class="file-dir-icon">↩</span>
              <span class="file-dir-name">..（返回上一级）</span>
              <span class="file-dir-size"></span>
            </button>`
          : '';
      const rowsHtml = (info.entries || [])
        .map((ent) => {
          const icon = ent.isDir ? '📁' : ent.kind === 'image' ? '🖼' : ent.kind === 'pdf' ? '📕' : '📄';
          return `<button type="button" class="file-dir-row" data-preview-path="${escapeHtml(ent.path)}" data-preview-kind="${escapeHtml(ent.kind)}" data-preview-label="${escapeHtml(ent.name)}">
            <span class="file-dir-icon">${icon}</span>
            <span class="file-dir-name">${escapeHtml(ent.name)}${ent.isDir ? '/' : ''}</span>
            <span class="file-dir-size">${ent.isDir ? '' : escapeHtml(formatByteSize(ent.size))}</span>
          </button>`;
        })
        .join('');
      const truncNote = info.truncated
        ? `<div class="file-preview-note">目录共 ${info.total} 项，仅显示前 300 项。</div>`
        : '';
      els.filePreviewBody.innerHTML = `${truncNote}<div class="file-dir-list">${parentHtml}${rowsHtml || '<div class="file-preview-state">目录为空</div>'}</div>`;
      els.filePreviewBody.querySelectorAll('[data-preview-path]').forEach((btn) => {
        btn.onclick = () =>
          openFilePreview(targetMachine, btn.dataset.previewPath, {
            label: btn.dataset.previewLabel || '',
            kindHint: btn.dataset.previewKind || '',
          });
      });
      return;
    }

    if (info.kind === 'pdf') {
      els.filePreviewBody.innerHTML = `<iframe class="file-preview-pdf" src="${escapeHtml(rawUrl)}" title="${escapeHtml(info.name || 'PDF 预览')}"></iframe>`;
      return;
    }

    if (info.kind === 'text') {
      const range = parseLineRangeSpec(lines);
      const rawLines = String(info.content || '').split('\n');
      const codeHtml = rawLines
        .map((ln, idx) => {
          const num = idx + 1;
          const hl = range && num >= range.start && num <= range.end;
          return `<div class="file-code-line${hl ? ' is-hl' : ''}"${hl && num === range.start ? ' data-hl-first="1"' : ''}><span class="file-code-num">${num}</span><span class="file-code-text">${escapeHtml(ln) || ' '}</span></div>`;
        })
        .join('');
      const truncNote = info.truncated
        ? `<div class="file-preview-note">文件较大（${formatByteSize(info.size)}），仅预览前 512 KB，可点右上角「下载」查看完整文件。</div>`
        : '';
      els.filePreviewBody.innerHTML = `${truncNote}<div class="file-code-view">${codeHtml}</div>`;
      const firstHl = els.filePreviewBody.querySelector('[data-hl-first="1"]');
      if (firstHl) {
        requestAnimationFrame(() => firstHl.scrollIntoView({ block: 'center' }));
      }
      return;
    }

    els.filePreviewBody.innerHTML = `<div class="file-preview-state">
      <div>该文件为二进制格式（${escapeHtml(formatByteSize(info.size))}），暂不支持直接文本预览。</div>
      <a class="btn-primary" style="margin-top:10px;display:inline-block;text-decoration:none" href="${escapeHtml(downloadUrl)}" download>下载到本地查看</a>
    </div>`;
  } catch (err) {
    els.filePreviewBody.innerHTML = `<div class="file-preview-state is-error">无法预览：${escapeHtml(err.message)}</div>`;
  }
}

function bindGlobalEvents() {
  // 顶部控制
  els.btnAuth.onclick = () => openAuthModal();
  if (els.btnStats) {
    els.btnStats.onclick = () => openStatsModal(app.statsRange || 'today');
  }
  if (els.btnCloseStats) {
    els.btnCloseStats.onclick = () => els.modalStats?.classList.add('hidden');
  }
  if (els.modalStats) {
    els.modalStats.addEventListener('click', (e) => {
      if (e.target === els.modalStats) els.modalStats.classList.add('hidden');
    });
  }
  if (els.btnExportStatsImg) {
    els.btnExportStatsImg.onclick = () => exportStatsShareImage(app.lastStatsData);
  }
  els.statsRangeSeg?.querySelectorAll('[data-stats-range]').forEach((btn) => {
    btn.onclick = () => openStatsModal(btn.dataset.statsRange);
  });
  if (els.btnFilePreviewClose) {
    els.btnFilePreviewClose.onclick = () => closeFilePreview();
  }
  if (els.modalFilePreview) {
    els.modalFilePreview.addEventListener('click', (e) => {
      if (e.target === els.modalFilePreview) closeFilePreview();
    });
  }
  // 聊天正文中的本地文件/图片/目录芯片点击 -> 跨机器内置预览
  els.columnsContainer.addEventListener('click', (e) => {
    const chip = e.target.closest?.('.md-file-chip');
    if (!chip) return;
    e.preventDefault();
    const col = chip.closest('.ai-column');
    const colKey = col?.dataset?.colKey;
    const tab = colKey ? getActiveTab(colKey) : null;
    const machine = tab?.machine || app.localMachine || 'studio';
    const filePath = chip.dataset.filePath || '';
    const lines = chip.dataset.fileLines || '';
    const kindHint = chip.dataset.fileKind || '';
    const label = chip.querySelector('.md-file-label')?.textContent || '';
    openFilePreview(machine, filePath, { lines, label, kindHint });
  });
  if (els.btnLater) {
    els.btnLater.onclick = (e) => {
      e.stopPropagation();
      openLaterDrawer();
    };
  }
  if (els.btnCloseLater) {
    els.btnCloseLater.onclick = () => els.laterDrawer?.classList.add('hidden');
  }
  if (els.laterPrefixPreset) {
    try {
      const savedPreset = localStorage.getItem('trio.laterPrefixPreset');
      const savedCustom = localStorage.getItem('trio.laterPrefixCustom');
      if (savedPreset && els.laterPrefixPreset.querySelector(`option[value="${savedPreset}"]`)) {
        els.laterPrefixPreset.value = savedPreset;
      }
      if (savedCustom && els.laterPrefixCustom) {
        els.laterPrefixCustom.value = savedCustom;
      }
      els.laterPrefixCustom?.classList.toggle('hidden', els.laterPrefixPreset.value !== 'custom');
    } catch {}
    els.laterPrefixPreset.onchange = () => {
      const v = els.laterPrefixPreset.value;
      els.laterPrefixCustom?.classList.toggle('hidden', v !== 'custom');
      try {
        localStorage.setItem('trio.laterPrefixPreset', v);
      } catch {}
      if (v === 'custom') els.laterPrefixCustom?.focus();
    };
  }
  if (els.laterPrefixCustom) {
    els.laterPrefixCustom.addEventListener('input', () => {
      try {
        localStorage.setItem('trio.laterPrefixCustom', els.laterPrefixCustom.value);
      } catch {}
    });
  }
  // 点击 Later 侧边栏外部空白处时自动收起（排除顶栏 Later 按钮和转发菜单）
  document.addEventListener('mousedown', (e) => {
    if (!els.laterDrawer || els.laterDrawer.classList.contains('hidden')) return;
    if (
      els.laterDrawer.contains(e.target) ||
      els.btnLater?.contains(e.target) ||
      els.forwardMenu?.contains(e.target)
    ) {
      return;
    }
    els.laterDrawer.classList.add('hidden');
  });
  els.laterFilterSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      app.laterFilter = btn.dataset.laterFilter || 'pending';
      renderLaterDrawer();
    };
  });
  if (els.formLaterAdd) {
    els.formLaterAdd.onsubmit = async (e) => {
      e.preventDefault();
      const text = (els.laterAddInput?.value || '').trim();
      if (!text) return;
      await saveToLater({ text });
      if (els.laterAddInput) els.laterAddInput.value = '';
    };
  }
  if (els.laterAddInput) {
    els.laterAddInput.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        els.formLaterAdd?.requestSubmit();
      }
    });
  }
  if (els.btnSettings) {
    els.btnSettings.onclick = () => openSettingsModal('general');
  }
  els.settingsTabs?.querySelectorAll('.settings-tab-btn').forEach((btn) => {
    btn.onclick = () => switchSettingsTab(btn.dataset.settingsTab);
  });
  document.addEventListener('click', (e) => {
    if (
      els.columnPickerPopover &&
      !els.columnPickerPopover.classList.contains('hidden') &&
      !els.columnPickerPopover.contains(e.target)
    ) {
      els.columnPickerPopover.classList.add('hidden');
    }
  });
  if (els.customPreset) {
    els.customPreset.onchange = () => {
      const p = CUSTOM_MODEL_PRESETS[els.customPreset.value] || CUSTOM_MODEL_PRESETS.other;
      if (els.customLabel) els.customLabel.value = p.label;
      if (els.customBaseUrl) els.customBaseUrl.value = p.baseUrl;
      if (els.customModel) els.customModel.value = p.model;
      if (els.customApiKey) els.customApiKey.value = '';
    };
  }
  if (els.btnAddCustomModel) {
    els.btnAddCustomModel.onclick = async () => {
      const label = (els.customLabel?.value || '').trim();
      const baseUrl = (els.customBaseUrl?.value || '').trim();
      const model = (els.customModel?.value || '').trim();
      const apiKey = (els.customApiKey?.value || '').trim();
      if (!baseUrl || !model) {
        showToast('请填写接口地址（Base URL）和模型 ID');
        return;
      }
      const next = [
        ...(app.config?.customModels || []),
        {
          id: `${label || model}-${Date.now().toString(36).slice(-4)}`,
          label: label || model,
          baseUrl,
          model,
          ...(apiKey ? { apiKey } : {}),
        },
      ];
      try {
        const res = await api('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ customModels: next }),
        });
        app.config = res.config;
        if (res.models) app.models = res.models;
        if (els.customApiKey) els.customApiKey.value = '';
        renderSettingsCustomModels();
        renderHiddenRestoreBar();
        updateQuotaBadges();
        showToast(`已添加模型「${label || model}」`);
      } catch (err) {
        showToast(err.message);
      }
    };
  }
  if (els.btnOpenCustomCol) {
    els.btnOpenCustomCol.onclick = () => openCustomAiColumn();
  }
  if (els.btnTestNewMachine) {
    els.btnTestNewMachine.onclick = async () => {
      const sshHost = (els.machineSshHostInput?.value || '').trim();
      if (!sshHost) {
        showToast('请先填写 SSH 主机名或 user@ip');
        els.machineSshHostInput?.focus();
        return;
      }
      els.btnTestNewMachine.disabled = true;
      els.btnTestNewMachine.textContent = '测试中…';
      try {
        const res = await api('/api/machines/test', {
          method: 'POST',
          body: JSON.stringify({ sshHost }),
        });
        const ready = ['claude', 'gemini', 'codex'].filter((k) => res.clis?.[k]).join(' / ') || '未检测到 AI CLI';
        showToast(`SSH 连接成功（${res.elapsedMs}ms · ${res.remoteHostname}）：${ready}`);
      } catch (err) {
        showToast(`SSH 失败：${err.message}`);
      } finally {
        els.btnTestNewMachine.disabled = false;
        els.btnTestNewMachine.textContent = '测试 SSH';
      }
    };
  }
  if (els.btnAddMachine) {
    els.btnAddMachine.onclick = async () => {
      const name = (els.machineNameInput?.value || '').trim();
      const sshHost = (els.machineSshHostInput?.value || '').trim();
      if (!sshHost) {
        showToast('请填写 SSH 主机名或 user@ip');
        els.machineSshHostInput?.focus();
        return;
      }
      const slugBase = (name || sshHost)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24);
      const id = slugBase && /^[a-z0-9]/.test(slugBase) ? slugBase : `ssh-${Date.now().toString(36).slice(-4)}`;
      const existing = Array.isArray(app.config?.machines) ? app.config.machines : [];
      const next = [
        ...existing.filter((m) => m.id !== id),
        {
          id,
          name: name || sshHost,
          short: (name || sshHost)[0].toUpperCase(),
          type: 'ssh',
          sshHost,
        },
      ];
      try {
        const res = await api('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ machines: next }),
        });
        app.config = res.config;
        if (res.availableMachines) app.availableMachines = res.availableMachines;
        if (res.machines) {
          syncMachineCatalogFromServer(res.machines);
          syncMachineSegments();
        }
        if (els.machineNameInput) els.machineNameInput.value = '';
        if (els.machineSshHostInput) els.machineSshHostInput.value = '';
        renderSettingsMachines();
        refreshCatalog(true);
        showToast(`已添加远程机器「${name || sshHost}」，新建标签页即可选择`);
      } catch (err) {
        showToast(err.message);
      }
    };
  }
  if (els.formSettings) {
    els.formSettings.onsubmit = async (e) => {
      e.preventDefault();
      const roots = (els.settingsProjectRoots?.value || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const patch = {
          language: els.settingsLanguage?.value || 'zh-CN',
          timezone: els.settingsTimezone?.value || 'auto',
          projectRoots: roots.length > 0 ? roots : ['~/Projects'],
          integrations: { acc: Boolean(els.settingsAcc?.checked) },
        };
        const newToken = (els.settingsAccessToken?.value || '').trim();
        if (els.settingsClearAccessToken?.checked) {
          patch.accessToken = '';
        } else if (newToken) {
          patch.accessToken = newToken;
        }
        const res = await api('/api/config', {
          method: 'PATCH',
          body: JSON.stringify(patch),
        });
        app.config = res.config;
        app.cliStatus = res.cliStatus;
        applyI18n();
        renderAll();
        els.modalSettings?.classList.add('hidden');
        showToast(tr('settings.savedToast'));
        refreshCatalog(true);
        refreshQuotas(true);
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  els.authMachineSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      stopAuthPolling();
      app.authMachine = btn.dataset.machine;
      renderAuthMachineSeg();
      els.authFlowBox.classList.add('hidden');
      refreshAuthStatus(app.authMachine);
    };
  });

  els.btnAuthRefresh.onclick = () => refreshAuthStatus(app.authMachine);

  els.viewModeSeg?.querySelectorAll('.view-mode-btn').forEach((btn) => {
    btn.onclick = async () => {
      const next = btn.dataset.viewMode;
      if (!next || next === (app.state?.viewMode || 'provider')) return;
      await patchLayout({ viewMode: next });
      await loadActiveTabTranscripts();
    };
  });

  els.btnResetLayout.onclick = () => {
    if (isMachineView()) {
      const n = getColumnOrder().length;
      const widths = n === 3 ? [33.33, 33.34, 33.33] : [50, 50];
      return patchLayout({ machineMaximizedColumn: null, machineHiddenColumns: [], machineWidths: widths });
    }
    return patchLayout({ maximizedColumn: null, hiddenColumns: [], widths: [33.33, 33.34, 33.33] });
  };

  els.btnRefreshQuotas.onclick = () => {
    app.cliModelLists.clear();
    for (const colKey of getColumnOrder()) {
      if (PROVIDER_META[getActiveTab(colKey)?.provider]?.cli) renderColumnMeta(colKey);
    }
    refreshCatalog(true);
    refreshQuotas(true);
  };

  els.btnTheme.onclick = (e) => {
    e.stopPropagation();
    const isHidden = els.appearancePopover.classList.contains('hidden');
    if (!isHidden) {
      els.appearancePopover.classList.add('hidden');
      return;
    }
    const rect = els.btnTheme.getBoundingClientRect();
    els.appearancePopover.classList.remove('hidden');
    const popW = 260;
    els.appearancePopover.style.left = `${Math.max(8, Math.min(window.innerWidth - popW - 8, rect.right - popW))}px`;
    els.appearancePopover.style.top = `${rect.bottom + 6}px`;
  };

  els.themeSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.themeVal;
      applyTheme(next);
      patchLayout({ theme: next });
    };
  });

  els.fontfamilySeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      applyFontFamily(btn.dataset.fontfamilyVal);
    };
  });

  els.fontsizeSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.fontVal;
      applyFontSize(next);
      patchLayout({ fontSize: next });
    };
  });

  // 快捷键 ⌘1 / ⌘2 / ⌘3 / ⌘0（也支持 Ctrl）
  window.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const order = getColumnOrder();
    const maxCol = getMaximizedColumn();
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      const target = order[Number(e.key) - 1];
      if (!target) return;
      e.preventDefault();
      patchLayout(
        isMachineView()
          ? { machineMaximizedColumn: maxCol === target ? null : target }
          : { maximizedColumn: maxCol === target ? null : target },
      );
    } else if (e.key === '0') {
      e.preventDefault();
      patchLayout(
        isMachineView()
          ? { machineMaximizedColumn: null, machineHiddenColumns: [] }
          : { maximizedColumn: null, hiddenColumns: [] },
      );
    }
  });

  // 弹窗关闭
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.closeModal;
      document.getElementById(id).classList.add('hidden');
      if (id === 'modal-auth') stopAuthPolling();
    };
  });

  els.newTabProviderSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      const nextProvider = btn.dataset.provider;
      if (!nextProvider) return;
      els.newTabProvider.value = nextProvider;
      renderNewTabProviderSeg();
      populateNewTabModels(nextProvider);
      populateNewTabProjects(nextProvider, app.newTabMachine);
      loadNewTabSessionOptions();
    };
  });

  els.newTabModeSeg?.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      applyNewTabMode(btn.dataset.mode);
    };
  });

  els.newTabMachineSeg.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = () => {
      app.newTabMachine = btn.dataset.machine;
      renderNewTabMachineSeg();
      populateNewTabModels(els.newTabProvider.value);
      if (app.newTabMode === 'project') {
        populateNewTabProjects(els.newTabProvider.value, app.newTabMachine);
        updateQuickProjectPreview();
        loadNewTabSessionOptions();
      }
    };
  });

  els.newTabProjectSelect.onchange = () => {
    const opt = els.newTabProjectSelect.selectedOptions[0];
    if (opt && opt.value) {
      els.newTabPath.value = opt.value;
      els.newTabTitle.value = opt.dataset.name || '';
      updateNewTabPathPreview();
      loadNewTabSessionOptions();
    } else {
      els.newTabAdvanced.open = true;
      els.newTabPath.focus();
    }
  };

  els.btnEditCustomPath.onclick = () => {
    els.newTabAdvanced.open = true;
    els.newTabPath.focus();
  };

  els.newTabPath.addEventListener('input', () => {
    updateNewTabPathPreview();
  });

  els.btnToggleQuickProject.onclick = () => {
    els.quickProjectBox.classList.toggle('hidden');
    if (!els.quickProjectBox.classList.contains('hidden')) {
      updateQuickProjectPreview();
      els.quickProjectName.focus();
    }
  };

  els.btnCancelQuickProject.onclick = () => {
    els.quickProjectBox.classList.add('hidden');
  };

  els.quickProjectName.addEventListener('input', updateQuickProjectPreview);
  document.querySelectorAll('input[name="quick-project-layout"]').forEach((r) => {
    r.addEventListener('change', updateQuickProjectPreview);
  });

  els.btnCreateQuickProject.onclick = async () => {
    const name = els.quickProjectName.value.trim();
    if (!name) {
      showToast('请先输入项目文件夹名');
      els.quickProjectName.focus();
      return;
    }
    const layout = getSelectedQuickProjectLayout();
    els.btnCreateQuickProject.disabled = true;
    els.btnCreateQuickProject.textContent = '创建中…';
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          machine: app.newTabMachine,
          name,
          layout,
          initGit: true,
        }),
      });
      if (res.catalog) {
        app.catalog = res.catalog;
      }
      populateNewTabProjects(els.newTabProvider.value, app.newTabMachine);
      if (res.project?.path) {
        els.newTabProjectSelect.value = res.project.path;
        els.newTabPath.value = res.project.path;
        els.newTabTitle.value = res.project.name;
        updateNewTabPathPreview();
        loadNewTabSessionOptions();
      }
      els.quickProjectName.value = '';
      els.quickProjectBox.classList.add('hidden');
      showToast(`已在 ${app.newTabMachine} 创建项目 ${res.project.name}`);
    } catch (err) {
      showToast(err.message);
    } finally {
      els.btnCreateQuickProject.disabled = false;
      els.btnCreateQuickProject.textContent = '创建目录并使用';
    }
  };

  els.newTabSessionSelect.onchange = () => {
    els.newTabSession.value = els.newTabSessionSelect.value || '';
  };

  els.formNewTab.onsubmit = async (e) => {
    e.preventDefault();
    const provider = els.newTabProvider.value;
    const isChat = app.newTabMode === 'chat';
    const sessionId = isChat ? null : els.newTabSession.value.trim() || null;
    try {
      const res = await api('/api/tabs', {
        method: 'POST',
        body: JSON.stringify({
          provider,
          machine: app.newTabMachine,
          mode: app.newTabMode,
          projectPath: isChat ? '' : els.newTabPath.value.trim(),
          createDirectory: !isChat && !sessionId,
          title: els.newTabTitle.value.trim() || (isChat ? '纯聊天' : ''),
          model: els.newTabModel.value || null,
          sessionId,
        }),
      });
      app.state = res.state;
      app.transcripts.set(res.tab.id, []);
      const targetColKey = getColumnKeyForTab(res.tab);
      if (targetColKey) setActiveTabForColumn(targetColKey, res.tab.id);
      els.modalNewTab.classList.add('hidden');
      renderAll();
      if (res.importedCount > 0) {
        await fetchTabMessages(res.tab.id);
        renderColumnChat(targetColKey, true);
        showToast(`已载入 ${res.importedCount} 条历史消息`);
      }
      const ta = els.columnsContainer.querySelector(`[data-input="${targetColKey}"]`);
      ta?.focus();
    } catch (err) {
      showToast(err.message);
    }
  };

  // 在 macOS WebKit 右键按下瞬间先快照选区，避免 contextmenu 触发前选区被清掉
  let rightClickSelectionCache = { text: '', at: 0 };
  document.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 2) {
        const cur = window.getSelection()?.toString().trim() || '';
        rightClickSelectionCache = { text: cur, at: Date.now() };
      }
    },
    true,
  );

  // 右键消息气泡：有划选文字则操作选中内容，未划选则直接操作整条消息（复制 / 存入 Later / 跨栏转发）
  document.addEventListener('contextmenu', (e) => {
    const colEl = e.target.closest('.ai-column');
    const msgEl = e.target.closest('.msg-item');
    if (!colEl || !msgEl) return;
    const liveSel = window.getSelection()?.toString().trim() || '';
    const cachedSel = Date.now() - rightClickSelectionCache.at < 500 ? rightClickSelectionCache.text : '';
    const sel = liveSel || cachedSel;
    const activeTab = getActiveTab(colEl.dataset.colKey);
    const msgId = msgEl.dataset.msgId || null;
    const msgRole = msgEl.classList.contains('user') ? 'user' : 'assistant';
    if (sel) {
      e.preventDefault();
      openForwardMenu(activeTab || colEl.dataset.colKey, sel, e.clientX, e.clientY, {
        isWholeMessage: false,
        sourceMsgId: msgId,
        sourceRole: msgRole,
      });
      return;
    }
    const msgs = activeTab ? app.transcripts.get(activeTab.id) || [] : [];
    const foundMsg = msgId ? msgs.find((m) => m.id === msgId) : null;
    const wholeText = (foundMsg?.text || msgEl.querySelector('.msg-bubble')?.innerText || '').trim();
    if (!wholeText) return;
    e.preventDefault();
    openForwardMenu(activeTab || colEl.dataset.colKey, wholeText, e.clientX, e.clientY, {
      isWholeMessage: true,
      sourceMsgId: msgId,
      sourceRole: msgRole,
    });
  });

  // 点击任意对话框图片或待发缩略图打开大图灯箱
  document.addEventListener('click', (e) => {
    const img = e.target.closest('.msg-thumb, .md-inline-img, .att-chip img');
    if (!img) return;
    e.preventDefault();
    openLightbox(img.src, img.alt || '');
  });

  els.lightboxClose.onclick = () => closeLightbox();
  if (els.lightboxCopy) {
    els.lightboxCopy.onclick = async () => {
      const src = els.lightboxImg?.src;
      if (!src) return;
      try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
          await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
          showToast('✅ 图片已复制到剪贴板，可直接 ⌘V 粘贴');
        } else {
          showToast('当前窗口不支持剪贴板写图，请点旁边「💾 保存」');
        }
      } catch (err) {
        showToast(`复制失败，请点旁边「💾 保存」：${err.message}`);
      }
    };
  }
  if (els.lightboxSave) {
    els.lightboxSave.onclick = async () => {
      const src = els.lightboxImg?.src;
      if (!src) return;
      els.lightboxSave.disabled = true;
      try {
        let base64 = src;
        if (!src.startsWith('data:image/')) {
          const resp = await fetch(src);
          const blob = await resp.blob();
          base64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        }
        const defaultName =
          app.lastStatsData?.todayKey && String(els.lightboxCaption?.textContent || '').includes('战绩图')
            ? `trioflex-stats-${app.lastStatsData.todayKey}.png`
            : `trioflex-image-${Date.now()}.png`;
        const res = await api('/api/exports/image', {
          method: 'POST',
          body: JSON.stringify({ filename: defaultName, base64 }),
        });
        showToast(`✅ 已保存到「下载」文件夹：${res.filename}`);
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      } finally {
        els.lightboxSave.disabled = false;
      }
    };
  }
  els.lightboxZoomIn.onclick = () => {
    lightboxScale = Math.min(4, Number((lightboxScale + 0.25).toFixed(2)));
    applyLightboxScale();
  };
  els.lightboxZoomOut.onclick = () => {
    lightboxScale = Math.max(0.5, Number((lightboxScale - 0.25).toFixed(2)));
    applyLightboxScale();
  };
  els.lightboxZoomReset.onclick = () => {
    lightboxScale = 1;
    applyLightboxScale();
  };
  els.lightboxStage.addEventListener('click', (e) => {
    if (e.target === els.lightboxStage) closeLightbox();
  });
  els.lightboxStage.addEventListener(
    'wheel',
    (e) => {
      if (els.lightbox.classList.contains('hidden')) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      lightboxScale = Math.max(0.5, Math.min(4, Number((lightboxScale + delta).toFixed(2))));
      applyLightboxScale();
    },
    { passive: false },
  );
  els.btnCopyPropsPath.onclick = async () => {
    const ok = await copyText(els.tabPropsPath.textContent || '');
    showToast(ok ? '已复制项目路径' : '复制失败');
  };

  els.btnCopyPropsSession.onclick = async () => {
    const found = activePropsTabId ? findTabLocal(activePropsTabId) : null;
    if (!found?.tab?.sessionId) return;
    const ok = await copyText(found.tab.sessionId);
    showToast(ok ? '已复制会话 ID' : '复制失败');
  };

  els.formTabProps.onsubmit = async (e) => {
    e.preventDefault();
    const found = activePropsTabId ? findTabLocal(activePropsTabId) : null;
    if (!found) {
      els.modalTabProps.classList.add('hidden');
      return;
    }
    const { tab } = found;
    const title = els.tabPropsTitle.value.trim();
    const model = els.tabPropsModel.value;
    if (!title) return;
    try {
      const res = await api(`/api/tabs/${tab.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title, model }),
      });
      tab.title = res.tab.title;
      tab.model = res.tab.model;
      const colKey = getColumnKeyForTab(tab);
      renderColumnHeaderAndTabs(colKey);
      if (getActiveTabId(colKey) === tab.id) {
        renderColumnMeta(colKey);
      }
      els.modalTabProps.classList.add('hidden');
      showToast('已保存项目属性');
    } catch (err) {
      showToast(err.message);
    }
  };

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!els.lightbox.classList.contains('hidden')) closeLightbox();
      if (els.modalFilePreview && !els.modalFilePreview.classList.contains('hidden')) closeFilePreview();
      if (els.modalStats && !els.modalStats.classList.contains('hidden')) els.modalStats.classList.add('hidden');
      if (!els.tabContextMenu.classList.contains('hidden')) els.tabContextMenu.classList.add('hidden');
      if (!els.modalTabProps.classList.contains('hidden')) els.modalTabProps.classList.add('hidden');
    }
  });

  // 每秒刷新正在运行中的阶段提示计时（智能区分正常慢任务、待审批与真正疑似卡住）
  setInterval(() => {
    const stageEls = document.querySelectorAll('[data-live-stage]');
    if (!stageEls.length) return;
    stageEls.forEach((el) => {
      const tid = el.dataset.liveStage;
      const runInfo = app.running[tid];
      if (!runInfo) return;
      const msgs = app.transcripts.get(tid) || [];
      const last = msgs[msgs.length - 1];
      const lastAct = runInfo.lastActivityAt || runInfo.startedAt;
      const pendingApprovals = (app.approvals.get(tid) || []).length || runInfo.pendingApprovals || 0;
      const st = evaluateLiveRunStatus(last?.tools || [], runInfo.startedAt, lastAct, pendingApprovals);
      el.textContent = st.stage;
      const wrap = el.closest('.live-working-line');
      if (wrap) {
        const leadEl = wrap.querySelector(`[data-live-lead="${CSS.escape(tid)}"]`);
        if (leadEl) leadEl.textContent = st.lead;
        wrap.classList.toggle('is-silent', st.level === 'silent');
        wrap.classList.toggle('is-stalled', st.level === 'stalled');
      }
    });
  }, 1000);

  // 切换回窗口时，仅对原本停在底部的栏位自动补滚到底，绝不打扰正在往上翻看历史记录的栏位
  const scrollBottomIfPinned = () => {
    for (const k of getVisibleColumns()) {
      const tab = getActiveTab(k);
      if (!tab) continue;
      const saved = app.scrollPositions.get(tab.id);
      if (!saved || saved.atBottom) {
        scrollChatToBottom(k);
      }
    }
  };
  window.addEventListener('focus', scrollBottomIfPinned);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scrollBottomIfPinned();
  });

  // 防止把文件拖到空白区域时浏览器直接跳转离开工作台
  window.addEventListener('dragover', (e) => {
    if (isFileDragEvent(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (isFileDragEvent(e)) e.preventDefault();
  });

  if (els.hostBadge) {
    els.hostBadge.onclick = (e) => {
      e.stopPropagation();
      toggleHostSwitcherPopover(els.hostBadge);
    };
  }

  // 点击空白处收起浮层
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#closed-popover') && !e.target.closest('[data-act="closed-tabs"]')) {
      els.closedPopover.classList.add('hidden');
    }
    if (!e.target.closest('#appearance-popover') && !e.target.closest('#btn-theme')) {
      els.appearancePopover.classList.add('hidden');
    }
    if (!e.target.closest('#forward-menu') && !e.target.closest('[data-forward-msg]')) {
      els.forwardMenu.classList.add('hidden');
    }
    if (!e.target.closest('#tab-context-menu')) {
      els.tabContextMenu.classList.add('hidden');
    }
    if (!e.target.closest('#host-switcher-popover') && !e.target.closest('#host-badge')) {
      els.hostSwitcherPopover?.classList.add('hidden');
    }
  });
}

init().catch((err) => {
  if (err?.authRequired) {
    els.hostBadge.textContent = '等待口令解锁';
    return;
  }
  console.error(err);
  els.hostBadge.textContent = '初始化失败';
  showToast(`启动失败：${err.message}`);
});
