/* Authorized formal install check. No real document text is sent to the model. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise; await Zotero.uiReadyPromise;
  if (Zotero.Prefs.get('extensions.zotero-terminology.installValidation', true) !== true) return;
  const root = Zotero.Prefs.get('extensions.zotero-terminology.installControl', true);
  const report = { schemaVersion: 1, checks: {}, plugins: [] };
  const win = Zotero.getMainWindow(); let dialog;
  try {
    for (let i = 0; i < 100 && !Zotero.Terminology; i++) await Zotero.Promise.delay(100);
    const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    const expected = { 'zotero-terminology@local': '1.0.0', 'zotero-ai-sidebar@local': '0.8.18.3',
      'zotero-local-ocr@local': '1.0.1', 'pdf2zh@guaguastandup.com': '4.1.8',
      'zotero-ai-sidebar-dark-mode@local': '1.0.3', 'zoteropdftranslate@euclpts.com': '2.4.8' };
    for (const [id, version] of Object.entries(expected)) {
      const addon = await AddonManager.getAddonByID(id);
      report.plugins.push({ id, version: addon?.version, active: addon?.isActive, expectedVersion: version });
      if (addon && ['zotero-ai-sidebar@local','pdf2zh@guaguastandup.com'].includes(id)) addon.applyBackgroundUpdates = AddonManager.AUTOUPDATE_DISABLE;
    }
    report.checks.sixPluginsActive = report.plugins.every(p => p.active && p.version === p.expectedVersion);
    const before = await IOUtils.readJSON(PathUtils.join(root, 'formal-before', 'preservation.json'));
    report.checks.existingSettingsPreserved = Object.entries(before.settings).every(([key, value]) => Zotero.Prefs.get(key, true) === value);
    const current = await Zotero.DB.queryAsync('SELECT libraryID, key FROM items');
    const keys = new Set(current.map(i => i.libraryID + ':' + i.key));
    report.checks.originalLibraryItemsPreserved = before.originalKeys.every(([library, key]) => keys.has(library + ':' + key));
    report.counts = {};
    for (const table of ['items','itemAttachments','itemAnnotations','itemNotes']) report.counts[table] = await Zotero.DB.valueQueryAsync('SELECT COUNT(*) FROM ' + table);
    report.checks.countsNotReduced = Object.entries(before.counts).every(([key, value]) => report.counts[key] >= value);
    dialog = Zotero.Terminology.open();
    for (let i = 0; i < 100 && !dialog.document?.getElementById('tab-share'); i++) await Zotero.Promise.delay(50);
    report.checks.formalWindowRendered = !!dialog.document?.getElementById('tab-share');
    report.checks.formalLibraryHasNoFixtureTerms = !Zotero.Terminology.snapshot().entries.some(e => e.domain === 'Controlled semiconductor');
    dialog.close(); dialog = null;
    let text = '', failed = false;
    const stop = new win.AbortController(), timer = win.setTimeout(() => stop.abort(), 90000);
    try {
      for await (const event of Zotero.AISidebarTextClient.stream('请只回复：术语功能已就绪。', '这是不包含文献内容的连接检查。', stop.signal, true)) {
        if (event.type === 'text_delta') text += event.text;
        if (event.type === 'error') failed = true;
      }
    } finally { win.clearTimeout(timer); }
    report.checks.originalSelectedModelResponded = !!text.trim() && !failed;
    const extractionStop = new win.AbortController(), extractionTimer = win.setTimeout(() => extractionStop.abort(), 120000);
    try {
      const terms = await Zotero.Terminology.extract('The threshold voltage of a MOSFET depends on body bias.', 'Controlled uncommitted extraction', extractionStop.signal);
      report.checks.selectedModelExtractsTerms = terms.some(e => e.source.toLowerCase().includes('threshold voltage'));
      report.checks.extractionDidNotAutoCommit = !Zotero.Terminology.snapshot().entries.some(e => e.domain === 'Controlled uncommitted extraction');
    } finally { win.clearTimeout(extractionTimer); }
    report.completed = Object.values(report.checks).every(Boolean);
  } catch (e) { report.completed = false; report.failure = { name: e.name, category: 'formal-terminology-installation-check-failed' }; }
  finally {
    if (dialog && !dialog.closed) dialog.close();
    await IOUtils.writeJSON(PathUtils.join(root, 'formal-install-report.json'), report);
    for (const name of ['installValidation','installControl']) if (Services.prefs.prefHasUserValue('extensions.zotero-terminology.' + name)) Services.prefs.clearUserPref('extensions.zotero-terminology.' + name);
    win.setTimeout(() => Zotero.AISidebarChatGPT.finishMaintenance().catch(() => {}), 250);
  }
}
