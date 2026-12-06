/* Temporary controlled OCR and light/dark rendering checks; no original item changes. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise;
  if (Zotero.Prefs.get('extensions.zotero-ai-sidebar.allowPluginRegression', true) !== true) return;
  const report = { schemaVersion: 1, syntheticOnly: true, checks: {}, phases: [] };
  const root = Zotero.Prefs.get('extensions.zotero-ai-sidebar.regressionDir', true);
  const path = PathUtils.join(root, 'report.json');
  const save = () => IOUtils.writeJSON(path, report, { tmpPath: path + '.tmp' });
  const win = Zotero.getMainWindow();
  let parent, reader, settings;
  const marker = 'Controlled OCR regression ' + win.crypto.randomUUID();
  const previousTab = win.Zotero_Tabs?.selectedID;
  try {
    await Zotero.uiReadyPromise;
    const service = Zotero.AISidebarChatGPT;
    settings = service.openSettings();
    for (let i = 0; i < 100 && !settings.document?.getElementById('login'); i++) await Zotero.Promise.delay(50);
    report.checks.loginControlsLoaded = !!settings.document?.getElementById('login');
    report.checks.savedModelRestored = !!settings.document?.getElementById('models')?.value;
    function lum(color) {
      const values = color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
      if (!values || values.length !== 3) return 0;
      const v = values.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
      return v[0] * .2126 + v[1] * .7152 + v[2] * .0722;
    }
    for (const theme of ['light', 'dark']) {
      settings.document.documentElement.style.colorScheme = theme;
      await Zotero.Promise.delay(250);
      const style = settings.getComputedStyle(settings.document.body);
      const a = lum(style.color), b = lum(style.backgroundColor);
      const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      const bounds = settings.document.getElementById('login').getBoundingClientRect();
      report.phases.push({ theme, contrast, controlWidth: bounds.width, controlHeight: bounds.height, readable: contrast >= 4.5 && bounds.width > 100 && bounds.height > 20 });
      report.phase = theme; await save();
      const deadline = Date.now() + 90000;
      while (!(await IOUtils.exists(PathUtils.join(root, 'captured-' + theme))) && Date.now() < deadline) await Zotero.Promise.delay(250);
    }
    report.checks.lightAndDarkReadable = report.phases.every(p => p.readable);
    settings.close(); settings = null;
    if (Zotero.Prefs.get('extensions.zotero-ai-sidebar.visualOnly', true) === true) { report.completed = true; return; }
    parent = new Zotero.Item('journalArticle'); parent.setField('title', marker); await parent.saveTx();
    report.temporaryParent = { id: parent.id, key: parent.key }; await save();
    const source = await Zotero.Attachments.importFromFile({ file: PathUtils.join(root, 'scan.pdf'), parentItemID: parent.id, title: 'Controlled OCR source' });
    for (let i = 0; i < 100 && !Zotero.LocalOCR; i++) await Zotero.Promise.delay(50);
    if (!Zotero.LocalOCR) throw new Error('OCR plugin unavailable');
    const jobID = await Zotero.LocalOCR.begin(source.id, '1');
    const deadline = Date.now() + 180000;
    let state;
    while (Date.now() < deadline) {
      await Zotero.LocalOCR.tick();
      state = (await Zotero.LocalOCR.snapshot(source.id)).find(item => item.id === jobID);
      if (state?.importedID || ['failed', 'cancelled', 'noop', 'interrupted'].includes(state?.status)) break;
      await Zotero.Promise.delay(500);
    }
    report.checks.ocrCompleted = state?.status === 'ready' && !!state.importedID;
    if (state?.importedID) {
      const imported = await Zotero.Items.getAsync(state.importedID);
      report.checks.ocrSameParent = imported.parentItemID === parent.id && imported.id !== source.id;
      await IOUtils.copy(await imported.getFilePathAsync(), PathUtils.join(root, 'ocr-result.pdf'));
      reader = await Zotero.Reader.open(imported.id);
      report.checks.ocrReaderOpened = !!reader;
    }
    report.completed = true;
  } catch (_) { report.completed = false; report.failure = 'controlled-plugin-regression-failed'; }
  finally {
    if (settings && !settings.closed) settings.close();
    if (reader?.tabID) { try { await win.Zotero_Tabs.close(reader.tabID); } catch (_) {} }
    if (previousTab) { try { win.Zotero_Tabs.select(previousTab); } catch (_) {} }
    if (parent && parent.getField('title') === marker) await Zotero.Items.erase([parent.id]);
    report.checks.syntheticCleanup = !parent || !Zotero.Items.get(parent.id);
    report.finishedAt = Date.now(); await save();
    Zotero.Prefs.set('extensions.zotero-ai-sidebar.allowPluginRegression', false, true);
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
}
