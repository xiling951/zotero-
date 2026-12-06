/**
 * Most of this code is from Zotero team's official Make It Red example[1]
 * or the Zotero 7 documentation[2].
 * [1] https://github.com/zotero/make-it-red
 * [2] https://www.zotero.org/support/dev/zotero_7_for_developers
 */

var chromeHandle;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "zotero-ai-sidebar", rootURI + "content/"],
  ]);

  /**
   * Global variables for plugin code.
   * The `_globalThis` is the global root variable of the plugin sandbox environment
   * and all child variables assigned to it is globally accessible.
   * See `src/index.ts` for details.
   */
  const window = Zotero.getMainWindow();
  const ctx = {
    Components,
    ChromeUtils,
    rootURI,
    window,
    document: window?.document,
    navigator: window?.navigator,
    console: window?.console,
    fetch: window?.fetch?.bind(window),
    FormData: window?.FormData,
    Headers: window?.Headers,
    Request: window?.Request,
    Response: window?.Response,
    Blob: window?.Blob,
    File: window?.File,
    ReadableStream: window?.ReadableStream,
    TransformStream: window?.TransformStream,
    URL: window?.URL,
    URLSearchParams: window?.URLSearchParams,
    TextEncoder: window?.TextEncoder,
    TextDecoder: window?.TextDecoder,
    crypto: window?.crypto,
    atob: window?.atob?.bind(window),
    btoa: window?.btoa?.bind(window),
    AbortController: window?.AbortController,
    setTimeout: window?.setTimeout?.bind(window),
    clearTimeout: window?.clearTimeout?.bind(window),
    requestAnimationFrame: window?.requestAnimationFrame?.bind(window),
    cancelAnimationFrame: window?.cancelAnimationFrame?.bind(window),
  };
  ctx._globalThis = ctx;

  Services.scriptloader.loadSubScript(rootURI + 'content/scripts/multi-note-manager.js', ctx);
  Services.scriptloader.loadSubScript(rootURI + 'content/scripts/local-web-search.js', ctx);
  const readSetting = (name, fallback) => {
    try {
      const value = Zotero.Prefs.get('extensions.zotero-ai-sidebar.' + name, true);
      return typeof value === 'string' ? JSON.parse(value) : value || fallback;
    } catch (_) { return fallback; }
  };
  ctx.localWebSearch = ctx.createLocalWebSearch({
    fetch: ctx.fetch, AbortController: ctx.AbortController,
    setTimeout: ctx.setTimeout, clearTimeout: ctx.clearTimeout,
    getPresets: () => readSetting('presets', []),
    getSelectedID: () => Zotero.Prefs.get('extensions.zotero-ai-sidebar.selectedPresetID', true),
    getSettings: () => readSetting('toolSettings', { webSearchMode: 'disabled' }),
  });
  Zotero.AISidebarWebSearch = ctx.localWebSearch;

  // Local modules are inert at startup: no browser, listener or network request.
  for (const name of ['chatgpt-auth', 'chatgpt-provider', 'chatgpt-write-guard', 'chatgpt-runtime']) {
    Services.scriptloader.loadSubScript(rootURI + 'content/scripts/' + name + '.js', ctx);
  }
  ctx.chatGPT = ctx.createZoteroChatGPT({ Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils, ctx, rootURI });
  Zotero.AISidebarChatGPT = ctx.chatGPT;

  for (const name of ['antigravity-provider', 'antigravity-runtime']) {
    Services.scriptloader.loadSubScript(rootURI + 'content/scripts/' + name + '.js', ctx);
  }
  ctx.antigravity = ctx.createZoteroAntigravity({ Zotero, Services, ctx, rootURI });
  Zotero.AISidebarAntigravity = ctx.antigravity;

  Services.scriptloader.loadSubScript(rootURI + 'content/scripts/weekly-ops-runtime.js', ctx);
  ctx.weeklyOps = ctx.createZoteroWeeklyOps({ Zotero, Services, IOUtils, PathUtils, ctx, rootURI });
  Zotero.AISidebarWeeklyOps = ctx.weeklyOps;

  Services.scriptloader.loadSubScript(
    `${rootURI}/content/scripts/zotero-ai-sidebar.js`,
    ctx,
  );
  await Zotero.ZoteroAISidebar.hooks.onStartup();
}

async function onMainWindowLoad({ window }, reason) {
  await Zotero.ZoteroAISidebar?.hooks.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.ZoteroAISidebar?.hooks.onMainWindowUnload(window);
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  Zotero.AISidebarWeeklyOps?.shutdown?.();
  await Zotero.AISidebarChatGPT?.close();
  await Zotero.AISidebarAntigravity?.close();
  delete Zotero.AISidebarWeeklyOps;
  delete Zotero.AISidebarAntigravity;
  delete Zotero.AISidebarChatGPT;
  delete Zotero.AISidebarWebSearch;
  delete Zotero.AISidebarTextClient;
  delete Zotero.AISidebarNotes;
  if (reason === APP_SHUTDOWN) {
    await Zotero.ZoteroAISidebar?.hooks.onShutdown(true);
    return;
  }

  await Zotero.ZoteroAISidebar?.hooks.onShutdown();

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(data, reason) {}
