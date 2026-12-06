/* Native UI acceptance in an isolated library containing only synthetic documents. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise; await Zotero.uiReadyPromise;
  const prefix = 'extensions.zotero-ai-sidebar.';
  const mode = Zotero.Prefs.get(prefix + 'multiNoteAcceptanceMode', true);
  const control = Zotero.Prefs.get(prefix + 'multiNoteAcceptanceControl', true);
  if (!['live','restart','regression'].includes(mode) || !Zotero.Profile.dir.replaceAll('\\', '/').includes('/multi-note-integration/trial/')) return;
  const report = { schemaVersion: 1, mode, syntheticOnly: true, checks: {} };
  const path = PathUtils.join(control, 'native-' + mode + '.json');
  const save = () => IOUtils.writeJSON(path, report, { tmpPath: path + '.tmp' });
  const win = Zotero.getMainWindow(), doc = win.document;
  const $ = selector => doc.querySelector(selector);
  const wait = async (condition, ms = 25000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (await condition()) return; await Zotero.Promise.delay(100); }
    throw new Error('acceptance-condition-timeout');
  };
  let state;
  async function editorReady() {
    await wait(() => $('.zai-zotero-note-editor')?.getCurrentInstance?.()?._iframeWindow?.wrappedJSObject?.getDataSync);
    const editor = $('.zai-zotero-note-editor');
    await editor.getCurrentInstance()._initPromise;
    return editor;
  }
  async function select(id) {
    const chooser = $('.zai-multi-note-select'); await wait(() => !chooser.disabled);
    chooser.value = String(id); chooser.dispatchEvent(new win.Event('change', { bubbles: true }));
    await wait(() => Number($('.zai-multi-note-select')?.value) === id && !$('.zai-multi-note-select')?.disabled);
    await editorReady();
  }
  async function askAndWrite(marker, id, prompt) {
    const input = $('#zai-column .input-row textarea');
    input.value = prompt; input.dispatchEvent(new win.Event('input', { bubbles: true }));
    await wait(() => !$('#zai-column .send-btn')?.disabled);
    $('#zai-column .send-btn').click();
    await wait(() => [...doc.querySelectorAll('#zai-column .zai-write-note')].some(button => !button.disabled && button.closest('.message')?.textContent?.includes(marker)) || [...doc.querySelectorAll('#zai-column .zai-write-note')].some(button => !button.disabled && button.parentElement?.parentElement?.parentElement?.textContent?.includes(marker)), 150000);
    const candidates = [...doc.querySelectorAll('#zai-column .zai-write-note')];
    const button = candidates[candidates.length - 1];
    if (Number(button.dataset.targetNoteID) !== id) throw new Error('write-target-does-not-match-open-note');
    button.click();
    await wait(() => Zotero.Items.get(id).getNote().includes(marker));
    await editorReady();
    return Zotero.Items.get(id).getNote();
  }
  try {
    report.phase = 'startup'; await save();
    if (mode === 'live') {
      const parent = new Zotero.Item('journalArticle'); parent.setField('title', 'Multi-note controlled reading fixture'); await parent.saveTx();
      const original = new Zotero.Item('note'); original.libraryID = parent.libraryID; original.parentID = parent.id;
      original.setNote('<div data-schema-version="9"><h1>Existing controlled note</h1><p>KEEP_ORIGINAL_CONTENT</p></div>'); await original.saveTx();
      const attachment = await Zotero.Attachments.importFromFile({ file: PathUtils.join(control, 'fixture.pdf'), parentItemID: parent.id });
      state = { parentID: parent.id, attachmentID: attachment.id, originalID: original.id, originalHTML: original.getNote() };
    } else state = await IOUtils.readJSON(PathUtils.join(control, 'fixture-state.json'));
    await Zotero.Reader.open(state.attachmentID);
    await wait(() => $('#zai-column .open-note-button'));
    $('#zai-column .open-note-button').click();
    await wait(() => $('.zai-multi-note-new') && Zotero.AISidebarNotes);
    await editorReady();
    const api = Zotero.AISidebarNotes;
    if (mode === 'regression') {
      const column = $('#zai-column');
      if (column.collapsed || column.getAttribute('collapsed') === 'true') $('#zai-toggle-button, #zai-floating-toggle').click();
      await select(state.noteB);
      let edit = await editorReady();
      edit.getCurrentInstance()._postMessage({ action: 'insertHTML', pos: null, html: '<p>CLOSE_SAVE_BARRIER</p>' });
      await Zotero.Promise.delay(250);
      $('#zai-column .open-note-button').click();
      await wait(() => !$('.zai-multi-note-select'));
      report.checks.closeFlushesEdits = Zotero.Items.get(state.noteB).getNote().includes('CLOSE_SAVE_BARRIER');
      $('#zai-column .open-note-button').click();
      await wait(() => Number($('.zai-multi-note-select')?.value) === state.noteB); await editorReady();
      report.checks.reopenLastNote = true;
      await select(state.noteA);
      edit = await editorReady();
      await wait(() => edit.getCurrentInstance()._iframeWindow.document.querySelector('a[href*="#zaiQuote="]'));
      const links = edit.getCurrentInstance()._iframeWindow.document.querySelectorAll('a[href*="#zaiQuote="]');
      report.checks.pdfReferenceLinksRetained = links.length > 0 && [...links].every(link => link.getAttribute('href').includes('#zaiQuote='));
      if (links.length) {
        const frame = edit.getCurrentInstance()._iframeWindow;
        links[0].dispatchEvent(new frame.MouseEvent('click', { bubbles: true, cancelable: true }));
        await Zotero.Promise.delay(500);
        report.checks.pdfReferenceClickKeepsReader = Zotero.Reader.getByTabID(win.Zotero_Tabs.selectedID)?.itemID === state.attachmentID;
      }
      let route = Zotero.Items.get(Zotero.Items.get(state.parentID).getNotes()).find(note => note.getNote().includes('CONTROLLED_ROUTE'));
      if (!route) {
        route = new Zotero.Item('note'); route.libraryID = Zotero.Items.get(state.parentID).libraryID; route.parentID = state.parentID;
        route.setNote('<div data-schema-version="9"><h1><span data-zai-dedicated-note="readingRoute" data-zai-dedicated-marker="zotero-ai-sidebar:dedicated-note:reading-route"></span>AI 阅读路线</h1><p>CONTROLLED_ROUTE</p></div>'); await route.saveTx();
      }
      const tab = label => [...doc.querySelectorAll('.zai-note-seg button')].find(b => b.textContent === label);
      tab('路线').click(); await wait(() => Number($('.zai-multi-note-select')?.value) === route.id); await editorReady();
      report.checks.routeTabRetained = true;
      tab('笔记').click(); await wait(() => Number($('.zai-multi-note-select')?.value) === state.noteA); await editorReady();
      edit = await editorReady(); edit.getCurrentInstance()._postMessage({ action: 'insertHTML', pos: null, html: '<p>OVERVIEW_SAVE_BARRIER</p>' });
      await Zotero.Promise.delay(250); tab('总览').click();
      await wait(() => $('.zai-overview-window-body'));
      report.checks.overviewTabFlushesEdits = Zotero.Items.get(state.noteA).getNote().includes('OVERVIEW_SAVE_BARRIER');
      tab('笔记').click(); await wait(() => Number($('.zai-multi-note-select')?.value) === state.noteA); await editorReady();
      report.checks.notesTabRestoresChosenNote = true;
      report.checks.inlineMathRetained = Zotero.Items.get(state.noteA).getNote().includes('$V_t$');
      await select(state.noteB);
      for (const theme of ['light','dark']) {
        Zotero.AISidebarDarkMode.setMode(theme); await Zotero.Promise.delay(350);
        report.phase = theme; await save();
        await wait(() => IOUtils.exists(PathUtils.join(control, 'regression-captured-' + theme)), 90000);
      }
      report.checks.originalNoteUnchanged = Zotero.Items.get(state.originalID).getNote() === state.originalHTML;
      report.checks.aiContentsStillSeparate = Zotero.Items.get(state.noteA).getNote().includes('NATIVE_AI_A') && !Zotero.Items.get(state.noteA).getNote().includes('NATIVE_AI_B') && Zotero.Items.get(state.noteB).getNote().includes('NATIVE_AI_B') && !Zotero.Items.get(state.noteB).getNote().includes('NATIVE_AI_A');
      report.completed = Object.values(report.checks).every(Boolean); return;
    }
    if (mode === 'restart') {
      report.checks.selectedNoteRestored = Number($('.zai-multi-note-select').value) === state.noteB;
      report.checks.bothNotesSameParent = [state.noteA,state.noteB].every(id => Zotero.Items.get(id)?.parentID === state.parentID);
      report.checks.originalNoteUnchanged = Zotero.Items.get(state.originalID).getNote() === state.originalHTML;
      report.checks.noteAContentRestored = Zotero.Items.get(state.noteA).getNote().includes('MANUAL_NOTE_A') && Zotero.Items.get(state.noteA).getNote().includes('NATIVE_AI_A');
      report.checks.noteBContentRestored = Zotero.Items.get(state.noteB).getNote().includes('MANUAL_NOTE_B') && Zotero.Items.get(state.noteB).getNote().includes('NATIVE_AI_B');
      await select(state.noteA); await select(state.noteB);
      report.checks.switchAfterRestart = Number($('.zai-multi-note-select').value) === state.noteB;
      report.completed = Object.values(report.checks).every(Boolean); return;
    }
    const before = Number($('.zai-multi-note-select').value);
    $('.zai-multi-note-new').click();
    await wait(() => Number($('.zai-multi-note-select')?.value) && Number($('.zai-multi-note-select').value) !== before && !$('.zai-multi-note-select').disabled);
    state.noteA = Number($('.zai-multi-note-select').value);
    report.checks.firstNewNoteBlank = !Zotero.Items.get(state.noteA).getNoteTitle();
    let editor = await editorReady();
    editor.getCurrentInstance()._postMessage({ action: 'insertHTML', pos: null, html: '<h1>器件原理笔记</h1><p>MANUAL_NOTE_A</p><p><span class="math">$V_t$</span></p>' });
    await Zotero.Promise.delay(250);
    $('.zai-multi-note-new').click();
    await wait(() => Number($('.zai-multi-note-select')?.value) && Number($('.zai-multi-note-select').value) !== state.noteA && !$('.zai-multi-note-select').disabled);
    state.noteB = Number($('.zai-multi-note-select').value);
    report.checks.secondNewNoteBlank = !Zotero.Items.get(state.noteB).getNoteTitle();
    report.checks.createFlushesPriorEdits = Zotero.Items.get(state.noteA).getNote().includes('MANUAL_NOTE_A');
    editor = await editorReady();
    editor.getCurrentInstance()._postMessage({ action: 'insertHTML', pos: null, html: '<h1>公式推导笔记</h1><p>MANUAL_NOTE_B</p>' });
    await Zotero.Promise.delay(250); await select(state.noteA);
    report.checks.switchFlushesPriorEdits = Zotero.Items.get(state.noteB).getNote().includes('MANUAL_NOTE_B');
    report.checks.allChildNotesListed = [...$('.zai-multi-note-select').options].some(o => Number(o.value) === state.originalID);
    report.phase = 'ai-note-a'; await save();
    await askAndWrite('NATIVE_AI_A', state.noteA, '这是合成测试文献。用中文一句话解释MOSFET阈值电压，开头严格保留标记 NATIVE_AI_A。只回答，不调用任何写入或联网工具。');
    await select(state.noteB);
    report.phase = 'ai-note-b'; await save();
    await askAndWrite('NATIVE_AI_B', state.noteB, '这是合成测试文献。用中文一句话解释栅氧化层厚度的影响，开头严格保留标记 NATIVE_AI_B。只回答，不调用任何写入或联网工具。');
    report.checks.separateAIWriteTargets = Zotero.Items.get(state.noteA).getNote().includes('NATIVE_AI_A') && !Zotero.Items.get(state.noteA).getNote().includes('NATIVE_AI_B') && Zotero.Items.get(state.noteB).getNote().includes('NATIVE_AI_B') && !Zotero.Items.get(state.noteB).getNote().includes('NATIVE_AI_A');
    report.checks.targetNameDisplayed = $('.zai-multi-note-target').textContent.includes('公式推导笔记') && [...doc.querySelectorAll('.zai-write-note')].every(b => b.textContent.includes('公式推导笔记') || b.dataset.writing === 'true');
    report.checks.originalNoteUnchanged = Zotero.Items.get(state.originalID).getNote() === state.originalHTML;
    report.checks.bothNotesSameParent = [state.noteA,state.noteB].every(id => Zotero.Items.get(id).parentID === state.parentID);
    report.themes = [];
    for (const theme of ['light','dark']) {
      Zotero.AISidebarDarkMode.setMode(theme); await Zotero.Promise.delay(350);
      const chooser = $('.zai-multi-note-select'), style = win.getComputedStyle(chooser), bounds = chooser.getBoundingClientRect();
      report.themes.push({ theme, width: bounds.width, height: bounds.height, foreground: style.color, background: style.backgroundColor });
      report.phase = theme; await save();
      await wait(() => IOUtils.exists(PathUtils.join(control, 'captured-' + theme)), 90000);
    }
    report.checks.themeControlsVisible = report.themes.every(t => t.width > 60 && t.height >= 25);
    await api.flushAll();
    await IOUtils.writeJSON(PathUtils.join(control, 'fixture-state.json'), state);
    report.completed = Object.values(report.checks).every(Boolean);
  } catch (error) {
    report.completed = false; report.failure = { name: error.name, message: String(error.message).slice(0,250) };
    report.errors = Zotero.getErrors?.(true)?.slice(-8).map(error => String(error).slice(0,500));
  } finally {
    if (Zotero.AISidebarNotes) { try { await Zotero.AISidebarNotes.flushAll(); } catch (_) {} }
    report.finishedAt = Date.now(); await save();
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
}
