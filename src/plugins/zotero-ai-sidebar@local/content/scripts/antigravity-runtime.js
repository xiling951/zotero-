/* AGPL-3.0-or-later. Zotero Antigravity local companion preset runtime and Preferences UI. */
var createZoteroAntigravity = function (env) {
  const { Zotero, ctx } = env;
  const PREFIX = 'extensions.zotero-ai-sidebar.';
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8895';
  const DEFAULT_MODEL = 'gemini-3.8-flash-low';
  const DEFAULT_MODELS = [
    'gemini-3.8-flash-low',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-high',
    'gemini-4-argon-low',
    'gemini-4-carbon-low',
    'gemini-4-neon-low'
  ];
  const DEFAULT_MODEL_NAMES = {
    'gemini-3.8-flash-low': 'Gemini 3.8 Flash (Low)',
    'gemini-3.8-flash-medium': 'Gemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
    'gemini-4-argon-low': 'Gemini 4 Argon (Low)',
    'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
    'gemini-4-neon-low': 'Gemini 4 Neon (Low)'
  };

  const transport = ctx.createAntigravityProvider(ctx);
  const catalogRefreshes = new Map();
  const checkedCatalogs = new Set();

  function readPref(name, fallback) {
    if (!Zotero?.Prefs?.get) return fallback;
    try {
      const value = Zotero.Prefs.get(PREFIX + name, true);
      return value ? JSON.parse(value) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writePref(name, value) {
    if (!Zotero?.Prefs?.set) return;
    Zotero.Prefs.set(PREFIX + name, JSON.stringify(value), true);
  }

  function isPreset(preset) {
    return preset?.extras?.authMode === 'antigravity_local';
  }

  function resolveBridgeUrl(preset) {
    return String(preset?.extras?.bridgeUrl || preset?.baseUrl || DEFAULT_BRIDGE_URL).trim() || DEFAULT_BRIDGE_URL;
  }

  function available(preset) {
    if (!isPreset(preset)) return false;
    const model = String(preset.model || '').trim();
    const url = resolveBridgeUrl(preset);
    if (!model || !url) return false;
    try {
      transport.normalizeBridgeUrl(url);
      return true;
    } catch (_) {
      return false;
    }
  }

  function createPreset(overrides = {}) {
    const existing = Array.isArray(overrides.existingPresets) ? overrides.existingPresets : [];
    const existingIds = new Set(existing.map(p => p?.id).filter(Boolean));
    let id = overrides.id || 'antigravity-local';
    if (!overrides.id && existingIds.has(id)) {
      let n = 2;
      while (existingIds.has('antigravity-local-' + n)) n++;
      id = 'antigravity-local-' + n;
    }
    const bridgeUrl = String(overrides.bridgeUrl || overrides.baseUrl || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, '') || DEFAULT_BRIDGE_URL;
    const models = Array.isArray(overrides.models) && overrides.models.length ? [...overrides.models] : [...DEFAULT_MODELS];
    const model = String(overrides.model || DEFAULT_MODEL).trim() || models[0];
    if (!models.includes(model)) models.unshift(model);
    return {
      id,
      provider: 'openai',
      label: overrides.label || 'Antigravity 伴读（本地）',
      apiKey: '',
      baseUrl: bridgeUrl,
      model,
      models,
      maxTokens: 32768,
      extras: {
        ...(overrides.extras || {}),
        authMode: 'antigravity_local',
        bridgeUrl,
        modelNames: { ...DEFAULT_MODEL_NAMES, ...(overrides.modelNames || {}) },
        testStatus: overrides.extras?.testStatus || 'untested'
      }
    };
  }

  async function checkBridgeHealth(bridgeUrl, signal) {
    return transport.checkHealth(bridgeUrl || DEFAULT_BRIDGE_URL, signal);
  }

  async function fetchCatalog(bridgeUrl, signal, forceRefresh = false) {
    const key = transport.normalizeBridgeUrl(bridgeUrl || DEFAULT_BRIDGE_URL);
    if (!forceRefresh && catalogRefreshes.has(key)) {
      return catalogRefreshes.get(key);
    }
    const task = transport.models(key, signal, forceRefresh).finally(() => {
      if (catalogRefreshes.get(key) === task) catalogRefreshes.delete(key);
    });
    catalogRefreshes.set(key, task);
    return task;
  }

  function applyCatalogToPreset(current, catalogResult) {
    const entries = catalogResult?.models || [];
    if (!entries.length) return current;
    const models = entries.map(item => item.slug);
    const modelNames = Object.fromEntries(entries.map(item => [item.slug, item.displayName]));
    const preferred = models.includes(current.model)
      ? current.model
      : (models.includes(catalogResult.defaultModel) ? catalogResult.defaultModel : models[0]);
    return {
      ...current,
      model: preferred,
      models,
      extras: {
        ...current.extras,
        authMode: 'antigravity_local',
        bridgeUrl: resolveBridgeUrl(current),
        modelNames: { ...(current.extras?.modelNames || {}), ...modelNames }
      }
    };
  }

  async function refreshModelCatalog(presetOrId, options = {}) {
    const automatic = !!options.automatic;
    const force = !!options.force;
    const signal = options.signal;

    let current = null;
    let persistToPrefs = false;
    if (typeof presetOrId === 'string') {
      const presets = readPref('presets', []);
      current = presets.find(p => p?.id === presetOrId && isPreset(p)) || null;
      persistToPrefs = !!current;
    } else if (presetOrId && isPreset(presetOrId)) {
      current = presetOrId;
    }
    if (!current) return null;

    const bridgeUrl = resolveBridgeUrl(current);
    const cacheKey = current.id + '@' + bridgeUrl;
    if (automatic && !force && checkedCatalogs.has(cacheKey)) {
      return null;
    }
    checkedCatalogs.add(cacheKey);

    const catalogResult = await fetchCatalog(bridgeUrl, signal, force);
    const next = applyCatalogToPreset(current, catalogResult);
    if (persistToPrefs && JSON.stringify(next) !== JSON.stringify(current)) {
      const presets = readPref('presets', []);
      writePref('presets', presets.map(p => p?.id === next.id ? next : p));
    }
    return next;
  }

  async function testConnectivity(preset, signal) {
    const bridgeUrl = resolveBridgeUrl(preset);
    const health = await checkBridgeHealth(bridgeUrl, signal);
    if (!health.agyAvailable) {
      throw new Error('本地桥接已启动，但未检测到官方 agy.exe，请先安装并登录 Antigravity CLI。');
    }
    const refreshed = await refreshModelCatalog(preset, { force: true, signal });
    const updated = {
      ...(refreshed || preset),
      baseUrl: bridgeUrl,
      extras: {
        ...((refreshed || preset).extras || {}),
        authMode: 'antigravity_local',
        bridgeUrl,
        testStatus: 'ok'
      }
    };
    const count = updated.models?.length || 0;
    return {
      preset: updated,
      health,
      message: 'Antigravity 桥接正常（可用模型 ' + count + ' 个，当前：' + updated.model + '）'
    };
  }

  function readPresetCard(card, prior) {
    const labelEl = card.querySelector('[data-field="label"]');
    const urlEl = card.querySelector('[data-field="bridgeUrl"]');
    const modelEl = card.querySelector('[data-field="model"]');
    const label = (labelEl?.value || '').trim() || prior?.label || 'Antigravity 伴读（本地）';
    const bridgeUrl = (urlEl?.value || '').trim().replace(/\/+$/, '') || prior?.extras?.bridgeUrl || DEFAULT_BRIDGE_URL;
    const model = (modelEl?.value || '').trim() || prior?.model || DEFAULT_MODEL;
    let models = [];
    if (card.dataset.agModels) {
      try {
        const parsed = JSON.parse(card.dataset.agModels);
        if (Array.isArray(parsed)) models = parsed.filter(Boolean);
      } catch (_) {}
    }
    if (!models.length) {
      models = Array.isArray(prior?.models) && prior.models.length ? [...prior.models] : [...DEFAULT_MODELS];
    }
    if (!models.includes(model)) models.unshift(model);

    let modelNames = { ...DEFAULT_MODEL_NAMES, ...(prior?.extras?.modelNames || {}) };
    if (card.dataset.agModelNames) {
      try {
        const parsed = JSON.parse(card.dataset.agModelNames);
        if (parsed && typeof parsed === 'object') modelNames = { ...modelNames, ...parsed };
      } catch (_) {}
    }
    return {
      id: card.dataset.id || prior?.id || 'antigravity-local',
      provider: 'openai',
      label,
      apiKey: '',
      baseUrl: bridgeUrl,
      model,
      models,
      maxTokens: prior?.maxTokens || 32768,
      extras: {
        ...(prior?.extras || {}),
        authMode: 'antigravity_local',
        bridgeUrl,
        modelNames,
        testStatus: card.dataset.agTestStatus || prior?.extras?.testStatus || 'untested'
      }
    };
  }

  function renderPresetRow(doc, preset, hooks = {}) {
    const make = tag => doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
    const card = make('div');
    card.className = 'zai-preset-row zai-pref-card';
    card.dataset.id = preset.id;
    card.dataset.antigravity = 'true';
    card.dataset.agModels = JSON.stringify(preset.models || DEFAULT_MODELS);
    card.dataset.agModelNames = JSON.stringify(preset.extras?.modelNames || DEFAULT_MODEL_NAMES);
    card.dataset.agTestStatus = preset.extras?.testStatus || 'untested';

    const header = make('div');
    header.className = 'zai-pref-actions';
    header.style.justifyContent = 'space-between';
    header.style.marginBottom = '8px';

    const title = make('strong');
    title.textContent = preset.label || 'Antigravity 伴读（本地）';

    const actions = make('span');
    actions.className = 'zai-pref-actions';

    const testBtn = make('button');
    testBtn.type = 'button';
    testBtn.textContent = '测试连接';

    const refreshBtn = make('button');
    refreshBtn.type = 'button';
    refreshBtn.textContent = '刷新模型';

    const deleteBtn = make('button');
    deleteBtn.type = 'button';
    deleteBtn.textContent = '删除';

    actions.append(testBtn, refreshBtn, deleteBtn);
    header.append(title, actions);

    const grid = make('div');
    grid.className = 'zai-pref-grid';

    const labelLbl = make('label');
    labelLbl.textContent = '名称';
    const labelInput = make('input');
    labelInput.type = 'text';
    labelInput.dataset.field = 'label';
    labelInput.value = preset.label || 'Antigravity 伴读（本地）';
    labelInput.addEventListener('input', () => {
      title.textContent = labelInput.value.trim() || 'Antigravity 伴读（本地）';
    });

    const urlLbl = make('label');
    urlLbl.textContent = '桥接地址';
    const urlInput = make('input');
    urlInput.type = 'text';
    urlInput.dataset.field = 'bridgeUrl';
    urlInput.value = resolveBridgeUrl(preset);
    urlInput.placeholder = DEFAULT_BRIDGE_URL;

    const modelLbl = make('label');
    modelLbl.textContent = '默认模型';
    const modelSelect = make('select');
    modelSelect.dataset.field = 'model';

    function populateModels(modelsList, namesMap, selectedModel) {
      modelSelect.replaceChildren();
      const list = Array.isArray(modelsList) && modelsList.length ? modelsList : DEFAULT_MODELS;
      for (const slug of list) {
        const opt = make('option');
        opt.value = slug;
        opt.textContent = (namesMap && namesMap[slug]) ? (namesMap[slug] + ' [' + slug + ']') : slug;
        if (slug === selectedModel) opt.selected = true;
        modelSelect.append(opt);
      }
      if (selectedModel && list.includes(selectedModel)) {
        modelSelect.value = selectedModel;
      }
    }
    populateModels(preset.models || DEFAULT_MODELS, preset.extras?.modelNames || DEFAULT_MODEL_NAMES, preset.model || DEFAULT_MODEL);

    grid.append(labelLbl, labelInput, urlLbl, urlInput, modelLbl, modelSelect);

    const statusLine = make('p');
    statusLine.className = 'zai-pref-status';
    statusLine.textContent = preset.extras?.testStatus === 'ok'
      ? '状态：上次连接测试通过'
      : '状态：未测试（点击“测试连接”检测本地桥接与 agy 可用性）';

    const hint = make('p');
    hint.className = 'zai-pref-help';
    hint.textContent = '无需 API Key。通过本机轻量桥接调用官方 Antigravity CLI（agy acp，纯默认隔离模式），首轮按需启动，空闲 10 分钟自动回收进程内存；仅用于论文伴读与手动写入当前笔记。';

    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      testBtn.textContent = '测试中...';
      statusLine.textContent = '正在检查本地桥接与模型目录...';
      try {
        const draft = readPresetCard(card, preset);
        const result = await testConnectivity(draft);
        card.dataset.agModels = JSON.stringify(result.preset.models || DEFAULT_MODELS);
        card.dataset.agModelNames = JSON.stringify(result.preset.extras?.modelNames || DEFAULT_MODEL_NAMES);
        card.dataset.agTestStatus = 'ok';
        populateModels(result.preset.models, result.preset.extras?.modelNames, result.preset.model);
        statusLine.textContent = result.message;
        hooks.onTestSaved?.(result.preset);
      } catch (err) {
        card.dataset.agTestStatus = 'failed';
        statusLine.textContent = '连接失败：' + (err?.message || String(err));
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = '测试连接';
      }
    });

    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = '刷新中...';
      statusLine.textContent = '正在从本地桥接拉取模型列表...';
      try {
        const draft = readPresetCard(card, preset);
        const refreshed = await refreshModelCatalog(draft, { force: true });
        if (refreshed) {
          card.dataset.agModels = JSON.stringify(refreshed.models || DEFAULT_MODELS);
          card.dataset.agModelNames = JSON.stringify(refreshed.extras?.modelNames || DEFAULT_MODEL_NAMES);
          populateModels(refreshed.models, refreshed.extras?.modelNames, refreshed.model);
          statusLine.textContent = '已刷新模型列表（共 ' + refreshed.models.length + ' 个，请点击顶部“保存更改”生效）。';
          hooks.onDirty?.();
        }
      } catch (err) {
        statusLine.textContent = '刷新失败：' + (err?.message || String(err));
      } finally {
        refreshBtn.disabled = false;
        refreshBtn.textContent = '刷新模型';
      }
    });

    deleteBtn.addEventListener('click', () => {
      hooks.onDelete?.(preset.id);
    });

    card.append(header, grid, statusLine, hint);
    return card;
  }

  return {
    DEFAULT_BRIDGE_URL,
    DEFAULT_MODEL,
    DEFAULT_MODELS,
    DEFAULT_MODEL_NAMES,
    isPreset,
    available,
    createPreset,
    checkBridgeHealth,
    refreshModelCatalog,
    testConnectivity,
    readPresetCard,
    renderPresetRow,
    provider() {
      return new transport.Provider();
    },
    resetSessions(preset, sessionKey, signal) {
      return transport.resetSessions(resolveBridgeUrl(preset), sessionKey, signal);
    },
    close() {
      transport.close();
    }
  };
};
