/* Explicit isolated synthetic acceptance. No formal library or input history is read. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise; await Zotero.uiReadyPromise;
  const mode = Zotero.Prefs.get('extensions.zotero-terminology.acceptanceMode', true);
  const root = Zotero.Prefs.get('extensions.zotero-terminology.acceptanceControl', true);
  if (!['live', 'persistence', 'integration'].includes(mode) || !Zotero.Profile.dir.replaceAll('\\', '/').includes('/terminology-integration/trial/')) return;
  const report = { schemaVersion: 1, mode, syntheticOnly: true, checks: {} };
  const reportPath = PathUtils.join(root, 'native-' + mode + '.json');
  const save = () => IOUtils.writeJSON(reportPath, report, { tmpPath: reportPath + '.tmp' });
  const win = Zotero.getMainWindow(); let dialog, parent, reader;
  const wait = async (condition, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await condition()) return; await Zotero.Promise.delay(100); }
    throw new Error('acceptance-condition-timeout');
  };
  try {
    await wait(() => Zotero.Terminology && Zotero.AISidebarTextClient);
    const service = Zotero.Terminology;
    if (mode === 'persistence') {
      report.checks.reviewedTermsRestored = service.snapshot().entries.some(e => e.target.includes('统一术语'));
      report.completed = Object.values(report.checks).every(Boolean);
      return;
    }
    parent = new Zotero.Item('journalArticle'); parent.setField('title', 'Controlled terminology fixture'); await parent.saveTx();
    const attachment = await Zotero.Attachments.importFromFile({ file: PathUtils.join(root, 'fixture.pdf'), parentItemID: parent.id });
    reader = await Zotero.Reader.open(attachment.id);
    dialog = service.open({ attachmentID: attachment.id });
    await wait(() => dialog.document?.getElementById('extract'));
    const $ = id => dialog.document.getElementById(id);
    report.checks.controlsRendered = !!$('tab-share') && !!$('commit');
    report.phase = 'reading'; await save();
    if (mode === 'live') {
    $('read').click(); await wait(() => $('material').value.includes('threshold voltage'));
    report.checks.nativePDFRead = true;
    report.phase = 'extracting'; await save();
    $('candidate-domain').value = 'Controlled semiconductor';
    $('extract').click();
    await wait(() => $('extract').disabled, 3000);
    await wait(() => !$('extract').disabled, 180000);
    report.checks.realAIExtraction = dialog.document.querySelectorAll('#candidates details').length > 0;
    report.checks.reviewBeforeWrite = service.snapshot().entries.length === 0;
    if (!report.checks.realAIExtraction) throw new Error('model-extraction-produced-no-review');
    $('commit').click(); await wait(() => service.snapshot().entries.length > 0);
    report.checks.reviewedTermsSaved = true;
    const term = service.snapshot().entries.find(e => e.source.toLowerCase() === 'threshold voltage');
    if (term) await service.update(term.id, { ...term, target: '阈值电压（统一术语）' });
    else await service.commit([{ source: 'threshold voltage', target: '阈值电压（统一术语）', domain: 'Controlled semiconductor' }]);
    await service.commit([{ source: 'controlled body bias', target: '体偏置', domain: 'Controlled semiconductor', pinyin: "ti'pian'zhi" }]);
    let answer = '', error = false;
    const stop = new win.AbortController(), timer = win.setTimeout(() => stop.abort(), 90000);
    try {
      for await (const event of Zotero.AISidebarTextClient.stream('将下面一句译成中文，严格使用用户术语库的首选译名，包括译名中的括号内容：The threshold voltage changes.', '只输出中文译文。', stop.signal, true)) {
        if (event.type === 'text_delta') answer += event.text;
        if (event.type === 'error') error = true;
      }
    } finally { win.clearTimeout(timer); }
    report.checks.realTranslationUsesReviewedTerm = !error && answer.includes('统一术语');
    const controlledIME = PathUtils.join(root, 'synthetic-shui');
    await IOUtils.makeDirectory(controlledIME, { ignoreExisting: true });
    await IOUtils.writeUTF8(PathUtils.join(controlledIME, '.metasequoiaime-data'), 'synthetic-only');
    await IOUtils.writeUTF8(PathUtils.join(controlledIME, 'custom_translations.txt'), 'threshold voltage\t原有用户释义\nother\t其他\n');
    await service.settings({ enabled: true, domain: '', shuiDir: controlledIME });
    const share = await service.exportShui(), sync = await service.syncShuiTranslations();
    const preserved = await IOUtils.readUTF8(PathUtils.join(controlledIME, 'custom_translations.txt'));
    report.checks.shuiFormatsExported = (await IOUtils.readUTF8(PathUtils.join(share.path, '水杉-全拼词库.txt'))).includes("体偏置\tti'pian'zhi\t10000");
    report.checks.shuiUserOverridesPreserved = sync.conflicts > 0 && preserved.includes('threshold voltage\t原有用户释义') && preserved.includes('other\t其他');
    report.checks.realIMEUntouched = !controlledIME.includes('AppData');
    } else report.checks.reviewedTermsRestored = service.snapshot().entries.some(e => e.target.includes('统一术语'));
    for (const theme of ['light', 'dark']) {
      dialog.document.documentElement.style.colorScheme = theme;
      $('tab-library').click(); await Zotero.Promise.delay(200);
      report.phase = theme; await save();
      await wait(() => IOUtils.exists(PathUtils.join(root, 'captured-' + theme)), 90000);
    }
    dialog.close(); dialog = null; report.stage = 'prepare-translation'; await save();
    const pending = service.prepareTranslation(attachment.id, { engine: 'pdf2zh_next', serverUrl: 'http://127.0.0.1:8890' });
    await wait(() => service.dialogs.size > 0);
    dialog = [...service.dialogs].find(w => !w.closed); report.stage = 'wait-translation-controls'; await save();
    await wait(() => dialog.document?.getElementById('continue'));
    report.stage = 'submit-reviewed-snapshot'; await save();
    dialog.document.getElementById('continue').click();
    const snapshot = await Promise.race([pending, Zotero.Promise.delay(15000).then(() => { throw new Error('translation-review-timeout'); })]);
    dialog = null;
    report.checks.pdf2zhReviewedSnapshot = Array.isArray(snapshot) && snapshot.some(e => e.target.includes('统一术语'));
    await IOUtils.writeJSON(PathUtils.join(root, 'translation-snapshot.json'), snapshot);
    report.completed = Object.values(report.checks).every(Boolean);
  } catch (e) { report.completed = false; report.failure = { name: e.name, category: 'native-terminology-acceptance-failed', code: /^[a-z-]{1,70}$/.test(e.message) ? e.message : 'unclassified-native-error' }; }
  finally {
    if (dialog && !dialog.closed) dialog.close();
    if (reader?.tabID) { try { await win.Zotero_Tabs.close(reader.tabID); } catch (_) {} }
    if (parent && parent.getField('title') === 'Controlled terminology fixture') await Zotero.Items.erase([parent.id]);
    report.checks.syntheticCleanup = !parent || !Zotero.Items.get(parent.id);
    report.finishedAt = Date.now();
    await save();
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
}
