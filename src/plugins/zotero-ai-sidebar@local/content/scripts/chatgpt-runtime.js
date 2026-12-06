/* AGPL-3.0-or-later. Zotero-specific protected storage, loopback callback and UI. */
var createZoteroChatGPT = function (env) {
  const { Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils, ctx } = env;
  const PREFIX = 'extensions.zotero-ai-sidebar.';
  const ORIGIN = 'chrome://zotero-ai-sidebar';
  const REALM = 'ChatGPT subscription credentials';
  function read(name, fallback) {
    try { const value = Zotero.Prefs.get(PREFIX + name, true); return value ? JSON.parse(value) : fallback; } catch (_) { return fallback; }
  }
  const write = (name, value) => Zotero.Prefs.set(PREFIX + name, JSON.stringify(value), true);
  async function entries() { return Services.logins.searchLoginsAsync({ origin: ORIGIN, httpRealm: REALM }); }
  const storage = {
    async get(ref) {
      const entry = (await entries()).find(item => item.username === ref);
      return entry ? JSON.parse(entry.password) : null;
    },
    async put(ref, record) {
      const previous = (await entries()).find(item => item.username === ref);
      const login = Components.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(Components.interfaces.nsILoginInfo);
      login.init(ORIGIN, null, REALM, ref, JSON.stringify(record), '', '');
      if (previous) await Services.logins.modifyLogin(previous, login);
      else await Services.logins.addLoginAsync(login);
    }
  };
  async function listenCallback(handle) {
    const { HttpServer } = ChromeUtils.importESModule('chrome://remote/content/server/httpd.sys.mjs');
    const server = new HttpServer();
    server.registerPathHandler('/auth/callback', (request, response) => {
      const expectedHost = '127.0.0.1:' + server.identity.primaryPort;
      let accepted = false;
      if (request.method === 'GET' && request.hasHeader('Host') && request.getHeader('Host') === expectedHost) {
        try { accepted = handle(new ctx.URLSearchParams(request.queryString)); } catch (_) {}
      }
      response.setStatusLine(null, accepted ? 200 : 400, accepted ? 'OK' : 'Bad Request');
      response.setHeader('Content-Type', 'text/plain; charset=utf-8', false);
      response.setHeader('Cache-Control', 'no-store', false);
      response.setHeader('Content-Security-Policy', "default-src 'none'", false);
      response.setHeader('Referrer-Policy', 'no-referrer', false);
      response.write(accepted ? 'Authorization received. Return to Zotero to check the result.' : 'Invalid or expired authorization callback. Return to Zotero.');
    });
    server.start(-1);
    let stopping;
    return { port: server.identity.primaryPort, close() { return stopping ||= new Promise(resolve => server.stop(resolve)); } };
  }
  const auth = ctx.createChatGPTAuth({ ...ctx, storage, listenCallback,
    getAccounts: () => read('chatgptAccounts', []), setAccounts: value => write('chatgptAccounts', value),
    getHostID: () => read('chatgptHostID', ''), setHostID: value => write('chatgptHostID', value),
    openURL: url => Zotero.launchURL(url) });
  let transport;
  const catalogRefreshes = new Map();
  const checkedCatalogs = new Set();
  const service = {
    auth, isPreset: preset => preset?.extras?.authMode === 'chatgpt_oauth',
    available(preset) { return service.isPreset(preset) && !!preset.model && auth.accounts().some(a => a.accountRef === preset.extras.accountRef && a.planEnabled && a.connected !== false); },
    configureTransport(deps) {
      if (transport) return transport;
      const ledgerPath = PathUtils.join(Zotero.Profile.dir, 'chatgpt-write-ledger.json');
      const runTool = ctx.createChatGPTWriteGuard({ ...ctx, runTool: deps.runTool,
        async load() { return await IOUtils.exists(ledgerPath) ? IOUtils.readJSON(ledgerPath) : {}; },
        async save(ledger) { await IOUtils.writeJSON(ledgerPath, ledger, { tmpPath: ledgerPath + '.tmp' }); },
        async resolveScope(itemID, toolName) {
          if (!itemID) return null;
          const item = await Zotero.Items.getAsync(itemID);
          if (!item || item.deleted) return null;
          const parent = item.parentItemID ? await Zotero.Items.getAsync(item.parentItemID) : item;
          if (!parent || parent.deleted || Zotero.Libraries.get(parent.libraryID)?.editable === false) return null;
          const win = Zotero.getMainWindow();
          const reader = win.Zotero_Tabs ? Zotero.Reader.getByTabID(win.Zotero_Tabs.selectedID) : null;
          if (reader?.itemID) {
            const active = await Zotero.Items.getAsync(reader.itemID);
            if (!active || (active.parentItemID || active.id) !== parent.id) return null;
          } else {
            const selected = win.ZoteroPane?.getSelectedItems?.() || [];
            if (!selected.some(active => (active.parentItemID || active.id) === parent.id)) return null;
          }
          const documentScope = parent.libraryID + ':' + parent.key + ':' + item.key;
          if (toolName?.replace(/^zotero\./, '') === 'zotero_append_to_note') {
            const note = Zotero.AISidebarNotes?.selected(win.document, itemID);
            return documentScope + ':note:' + (note?.key || 'legacy-ai');
          }
          return documentScope;
        }
      });
      transport = ctx.createChatGPTProvider({ ...ctx, ...deps, runTool, auth, webSearch: ctx.localWebSearch,
        onProtocolEvent: event => service.onProtocolEvent?.(event) });
      return transport;
    },
    provider() { if (!transport) throw new Error('ChatGPT 阅读适配器尚未初始化。'); return new transport.Provider(); },
    models(ref, signal) { if (!transport) throw new Error('ChatGPT 阅读适配器尚未初始化。'); return transport.models(ref, signal); },
    async refreshModelCatalog(presetID, ref, automatic = false) {
      if (automatic && checkedCatalogs.has(ref)) return null;
      const activeAccount = () => auth.accounts().some(account =>
        account.accountRef === ref && account.planEnabled && account.connected !== false);
      if (!activeAccount()) throw new Error('Reconnect this ChatGPT account to refresh its models.');

      checkedCatalogs.add(ref);
      let pending = catalogRefreshes.get(ref);
      if (!pending) {
        pending = service.models(ref).finally(() => catalogRefreshes.delete(ref));
        catalogRefreshes.set(ref, pending);
      }
      const catalog = await pending;
      const presets = read('presets', []);
      const current = presets.find(preset => preset.id === presetID && service.isPreset(preset) && preset.extras.accountRef === ref);
      if (!current || !activeAccount()) return null;
      if (!catalog.length) throw new Error('This ChatGPT account returned no selectable models.');
      const models = catalog.map(model => model.slug);
      const modelNames = Object.fromEntries(catalog.map(model => [model.slug, model.displayName]));
      const next = {
        ...current,
        model: models.includes(current.model) ? current.model : models[0],
        models,
        extras: { ...current.extras, modelNames }
      };
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        write('presets', presets.map(preset => preset.id === presetID ? next : preset));
      }
      return next;
    },
    accounts: () => auth.accounts(),
    savedModels(ref) {
      if (!auth.accounts().some(account => account.accountRef === ref && account.planEnabled && account.connected !== false)) return { selected: '', models: [] };
      const preset = read('presets', []).find(item => service.isPreset(item) && item.extras?.accountRef === ref);
      return preset ? { selected: preset.model, models: (preset.models || [preset.model]).filter(Boolean).map(slug => ({ slug, displayName: preset.extras?.modelNames?.[slug] || slug })) } : { selected: '', models: [] };
    },
    signIn: ref => auth.signIn(ref), cancelSignIn: () => auth.cancelSignIn(),
    async signOut(ref) { transport?.cancel(ref); return auth.signOut(ref); },
    openSettings() {
      const win = Zotero.getMainWindow();
      return win.openDialog('chrome://zotero-ai-sidebar/content/chatgpt-settings.xhtml', 'zotero-chatgpt-settings', 'chrome,centerscreen,resizable,dialog=no,width=600,height=640');
    },
    saveModel(ref, model, catalog) {
      const account = auth.accounts().find(item => item.accountRef === ref && item.planEnabled && item.connected !== false);
      if (!account || !catalog.some(item => item.slug === model)) throw new Error('请选择当前账号可用的模型。');
      const presets = read('presets', []);
      const old = presets.find(item => service.isPreset(item) && item.extras?.accountRef === ref);
      const next = { ...old, id: old?.id || 'chatgpt-' + ref, provider: 'openai', label: account.label + '（订阅）', apiKey: '',
        baseUrl: 'https://api.openai.com/v1', model, models: catalog.map(item => item.slug), maxTokens: 32768,
        extras: { ...old?.extras, authMode: 'chatgpt_oauth', accountRef: ref, modelNames: Object.fromEntries(catalog.map(m => [m.slug, m.displayName])), agentPermissionMode: old?.extras?.agentPermissionMode || 'default', testStatus: 'untested' } };
      write('presets', [...presets.filter(item => item.id !== next.id), next]);
      Zotero.Prefs.set(PREFIX + 'selectedPresetID', next.id, true);
      service.onPresetsChanged?.();
      return next;
    },
    renderPresetRow(doc, preset) {
      const make = tag => doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
      const card = make('div'); card.className = 'zai-preset-row zai-pref-card'; card.dataset.id = preset.id;
      card.dataset.chatgpt = 'true';
      const title = make('strong'); title.textContent = preset.label;
      const detail = make('p'); detail.textContent = 'ChatGPT 订阅登录 · ' + (preset.extras?.modelNames?.[preset.model] || preset.model);
      const hint = make('p'); hint.className = 'zai-pref-help';
      hint.textContent = '订阅账号在独立连接窗口管理；无需 API Key。云端 MCP 暂不支持，通用联网可使用 DeepSeek 搜索。';
      const manage = make('button'); manage.type = 'button'; manage.textContent = '管理 ChatGPT 登录与模型'; manage.addEventListener('click', () => service.openSettings());
      card.append(title, detail, hint, manage);
      return card;
    },
    async finishMaintenance() {
      // Explicit local acceptance only. No model tool can enable or invoke this.
      if (Zotero.Prefs.get(PREFIX + 'maintenanceCleanup', true) !== true) return;
      Zotero.Prefs.set(PREFIX + 'maintenanceCleanup', false, true);
      const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const result = { schemaVersion: 1, completed: false, removedTemporaryAddons: [] };
      try {
        for (const id of ['chatgpt-profile-migration@local', 'chatgpt-formal-acceptance@local', 'chatgpt-trial-diagnostics@local']) {
          const addon = await AddonManager.getAddonByID(id);
          if (addon) { await addon.uninstall(); result.removedTemporaryAddons.push(id); }
        }
        const sidebar = await AddonManager.getAddonByID('zotero-ai-sidebar@local');
        if (sidebar && typeof AddonManager.AUTOUPDATE_DISABLE === 'number') sidebar.applyBackgroundUpdates = AddonManager.AUTOUPDATE_DISABLE;
        result.localAdapterUpdateProtected = !!sidebar && sidebar.applyBackgroundUpdates === AddonManager.AUTOUPDATE_DISABLE;
        for (const name of ['trialAutomation','allowFormalAcceptance','allowPluginRegression','visualOnly','regressionDir','acceptancePDF','migrationMode','migrationHelper','migrationTransfer','allowFormalMigration','maintenanceCleanup','finalAcceptance']) {
          if (Services.prefs.prefHasUserValue(PREFIX + name)) Services.prefs.clearUserPref(PREFIX + name);
        }
        if (Services.prefs.prefHasUserValue('extensions.startupScanScopes')) Services.prefs.clearUserPref('extensions.startupScanScopes');
        result.completed = true;
      } catch (_) { result.failure = 'temporary-addon-cleanup-failed'; }
      await IOUtils.writeJSON(PathUtils.join(Zotero.Profile.dir, 'chatgpt-maintenance-finished.json'), result);
      Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
    },
    async close() { transport?.close(); await auth.close(); }
  };
  return service;
};
