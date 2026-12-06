/* Final in-process smoke checks, then cleanup owned by the permanent AI add-on. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise;
  if (Zotero.Prefs.get('extensions.zotero-ai-sidebar.finalAcceptance', true) !== true) return;
  const win = Zotero.getMainWindow();
  const service = Zotero.AISidebarChatGPT;
  const report = { schemaVersion: 1, checks: {} };
  try {
    const presets = JSON.parse(Zotero.Prefs.get('extensions.zotero-ai-sidebar.presets', true) || '[]');
    const preset = presets.find(p => p.extras?.authMode === 'chatgpt_oauth' && service.available(p));
    let text = '', failed = false;
    for await (const chunk of service.provider().stream([{ role: 'user', content: '请只回复：连接正常。' }], '中文阅读助手连接测试。', preset, new win.AbortController().signal)) {
      if (chunk.type === 'text_delta') text += chunk.text;
      if (chunk.type === 'error') failed = true;
    }
    report.checks.finalPackageInference = !!text && !failed;
    const originalAccess = service.auth.access;
    let release;
    service.auth.access = () => new Promise(resolve => { release = resolve; });
    const stop = new win.AbortController();
    const started = Date.now();
    const timer = win.setTimeout(() => stop.abort(), 50);
    try {
      let stopped = false;
      for await (const chunk of service.provider().stream([{ role: 'user', content: 'No request should be sent.' }], '', preset, stop.signal)) if (chunk.type === 'error') stopped = true;
      report.checks.stopDuringRefreshWait = stopped && Date.now() - started < 3000;
    } finally { win.clearTimeout(timer); release?.('synthetic-not-used-for-inference'); service.auth.access = originalAccess; }
    const translated = await Zotero.PDFTranslate.api.translate('The threshold voltage depends on substrate doping and body bias.',
      { pluginID: 'zotero-ai-sidebar@local', langfrom: 'en-US', langto: 'zh-CN' });
    report.checks.independentSelectionTranslator = translated.status === 'success' && /[\u4e00-\u9fff]/.test(translated.result);
    const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    report.plugins = [];
    for (const id of ['zotero-ai-sidebar@local','zotero-ai-sidebar-dark-mode@local','zotero-local-ocr@local','pdf2zh@guaguastandup.com','zoteropdftranslate@euclpts.com']) {
      const addon = await AddonManager.getAddonByID(id); report.plugins.push({ id, active: addon?.isActive, version: addon?.version });
    }
    report.checks.originalFivePluginsActive = report.plugins.length === 5 && report.plugins.every(p => p.active);
    report.completed = Object.values(report.checks).every(Boolean);
  } catch (_) { report.completed = false; report.failure = 'final-smoke-check-failed'; }
  await IOUtils.writeJSON(PathUtils.join(Zotero.Profile.dir, 'chatgpt-final-smoke.json'), report);
  // Let this add-on's startup resolve before the permanent add-on uninstalls it.
  win.setTimeout(() => { service.finishMaintenance().catch(() => {}); }, 250);
}
