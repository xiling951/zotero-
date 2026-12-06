"""Counted hooks for the locally maintained sidebar 0.8.18.3 baseline.

Keeps the original editor, rich-text conversion, annotation links and route views.
No runtime configuration or user note is read by this patcher.
"""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'src/plugins/zotero-ai-sidebar@local'


def main():
    target = PLUGIN / 'content/scripts/zotero-ai-sidebar.js'
    raw = target.read_bytes().decode('utf-8')
    newline = '\r\n' if '\r\n' in raw else '\n'
    source = raw.replace('\r\n', '\n')
    marker = '// Local multi-note management bridge.'
    if marker in source:
        print('Multi-note hooks already applied.')
        return

    def replace(old, new):
        nonlocal source
        if source.count(old) != 1:
            raise ValueError('Missing or ambiguous multi-note hook: ' + old[:100])
        source = source.replace(old, new)

    def function(name, body):
        nonlocal source
        pattern = rf'^  (?:async )?function {re.escape(name)}\([^\n]*\) {{\n.*?^  }}'
        source, count = re.subn(pattern, lambda _: body, source, flags=re.M | re.S)
        if count != 1:
            raise ValueError('Missing or ambiguous function: ' + name)

    replace('  // src/modules/note-dedicated.ts', '''  // Local multi-note management bridge.
  var localMultiNotes;
  function getMultiNotes() {
    if (!localMultiNotes) {
      localMultiNotes = createMultiNoteManager({
        Zotero, text: uiText, sidebar: findSidebarStateByDocument,
        itemID: sidebar => states2.get(sidebar.mount)?.itemID ?? null,
        parent: parentItemForDedicatedLookup, children: childNotesForItem,
        ensureParent: parentItemForDedicatedNotes, title: noteTitle,
        isRoute: isReadingRouteNote, visible: isNoteColumnVisible,
        save: saveVisibleNoteBeforeSwitch, show: showNoteWindow,
        fallback: resolveTargetNote, html: assistantContentToNoteHTML,
        insert: insertHTMLIntoNote, refreshNote: refreshVisibleNoteWindow,
        hide: sidebar => {
          sidebar.overviewActive = false;
          sidebar.noteItemID = void 0;
          sidebar.noteEditorCleanup?.();
          sidebar.noteEditorCleanup = void 0;
          sidebar.noteMount.replaceChildren();
          setNoteColumnVisible(sidebar, false);
          updateOpenNoteButton(sidebar);
        }
      });
      Zotero.AISidebarNotes = localMultiNotes;
    }
    return localMultiNotes;
  }
  async function resolveOpenPanelNote(itemID) {
    const current = itemID == null ? null : getZoteroItem(itemID);
    if (isZoteroNote(current) && !current.deleted) return { note: current, created: false };
    const note = getMultiNotes().remembered(itemID);
    return note ? { note, created: false } : resolveTargetNote(itemID);
  }

  // src/modules/note-dedicated.ts''')
    replace('const { note, created } = await resolveTargetNote(itemID);', 'const { note, created } = await resolveOpenPanelNote(itemID);')
    replace('''    sidebar.noteItemID = note.id;
    setNoteColumnVisible(sidebar, true);''', '''    await saveVisibleNoteBeforeSwitch(sidebar);
    sidebar.noteItemID = note.id;
    setNoteColumnVisible(sidebar, true);''')
    replace('''      renderNoteWindow(sidebar, note);
      updateOpenNoteButton(sidebar);''', '''      renderNoteWindow(sidebar, note);
      getMultiNotes().remember(note);
      getMultiNotes().refresh(sidebar);
      updateOpenNoteButton(sidebar);''')
    replace('''    return { head, status, save, close: close2 };''', '''    getMultiNotes().decorate(head, sidebar);
    return { head, status, save, close: close2 };''')
    replace('''const note = kind === "normal" ? (await resolveTargetNote(itemID)).note : await findReadingRouteNote(itemID);''', '''const note = kind === "normal" ? (await resolveOpenPanelNote(itemID)).note : await findReadingRouteNote(itemID);''')
    replace('''      zoteroEditor.saveSync?.();
      return;''', '''      await getMultiNotes().flushEditor(zoteroEditor);
      return;''')
    replace('''        editor.mode = "edit";
        installZoteroNoteEditorKeySave''', '''        getMultiNotes().observeEditor(editor);
        editor.mode = "edit";
        installZoteroNoteEditorKeySave''')
    replace('''      editor.item = note;
    }, 0);''', '''      if (editor.isConnected) editor.item = note;
    }, 0);''')
    replace('''      closeZoteroNoteWindow(sidebar, editor, closeButton);''', '''      void closeZoteroNoteWindow(sidebar, editor, closeButton);''')
    function('closeZoteroNoteWindow', '''  async function closeZoteroNoteWindow(sidebar, editor, closeButton) {
    try { await getMultiNotes().close(sidebar); }
    catch (error) { getMultiNotes().reportError(sidebar, error); }
  }''')
    function('closeNoteWindow', '''  async function closeNoteWindow(sidebar, note, editor, status, saveButton, closeButton) {
    try { await getMultiNotes().close(sidebar); }
    catch (error) { getMultiNotes().reportError(sidebar, error); }
  }''')
    function('closeCurrentNoteWindow', '''  function closeCurrentNoteWindow(mount) {
    const sidebar = findSidebarStateByMount(mount);
    if (sidebar) void getMultiNotes().close(sidebar).catch(error => getMultiNotes().reportError(sidebar, error));
  }''')
    function('closeSidebarNoteColumn', '''  function closeSidebarNoteColumn(sidebar) {
    void getMultiNotes().close(sidebar).catch(error => getMultiNotes().reportError(sidebar, error));
  }''')
    function('switchNoteForItem', '''  function switchNoteForItem(sidebar, itemID) {
    void getMultiNotes().run(sidebar, async () => {
      if (states2.get(sidebar.mount)?.itemID !== itemID) return;
      const note = findExistingNoteForItem(itemID);
      if (note) await showNoteWindow(sidebar.noteMount.ownerDocument, note);
      else renderEmptyNoteView(sidebar, "normal");
      getMultiNotes().refresh(sidebar);
      updateOpenNoteButton(sidebar);
    }).catch(error => getMultiNotes().reportError(sidebar, error));
  }''')
    function('findExistingNoteForItem', '''  function findExistingNoteForItem(itemID) {
    if (itemID == null) return null;
    const item = getZoteroItem(itemID);
    if (!item || item.deleted) return null;
    if (isZoteroNote(item)) return item;
    const remembered = getMultiNotes().remembered(itemID);
    if (remembered) return remembered;
    const parent = parentItemForDedicatedLookup(item);
    return parent ? childNotesForItem(parent).find(note => !note.deleted && isAiNote(note)) ?? null : null;
  }''')
    function('appendAssistantContentToItemNote', '''  async function appendAssistantContentToItemNote(doc, itemID, content, pdfSelection = null) {
    if (itemID == null) throw new Error(uiText("未选择 Zotero 条目", "No Zotero item is selected"));
    return getMultiNotes().write(doc, itemID, content, pdfSelection);
  }''')
    replace('''      saveNote.disabled = state.itemID == null''', '''      saveNote.classList.add("zai-write-note");
      const target = getMultiNotes().selected(doc, state.itemID);
      const targetName = target ? noteTitle(target) : uiText("AI 笔记", "AI note");
      saveNote.textContent = uiText("写入笔记：", "Write to note: ") + targetName;
      saveNote.title = uiText("追加到：", "Append to: ") + targetName;
      saveNote.dataset.targetNoteID = target ? String(target.id) : "";
      saveNote.disabled = state.itemID == null''')
    replace('''    button2.textContent = uiText("\\u5199\\u5165\\u4E2D...", "Writing\\u2026");''', '''    button2.dataset.writing = "true";
    button2.textContent = uiText("\\u5199\\u5165\\u4E2D...", "Writing\\u2026");''')
    replace('''      button2.title = uiText(`\\u76EE\\u6807\\u7B14\\u8BB0 #${result.noteID}`, `Target note #${result.noteID}`);''', '''      button2.title = uiText("已写入：", "Written to: ") + result.noteTitle;
      button2.textContent = uiText("已写入：", "Written to: ") + result.noteTitle;''')
    # Scope the reset to the write action rather than similarly shaped button handlers.
    old = '''        button2.textContent = originalText;
        button2.title = originalTitle;
        button2.disabled = false;
      }, 1400);
    }
  }
  async function appendAssistantContentToItemNote'''
    new = '''        button2.textContent = originalText;
        button2.title = originalTitle;
        button2.disabled = false;
        delete button2.dataset.writing;
        const sidebar = findSidebarStateByDocument(doc);
        if (sidebar) getMultiNotes().updateTargets(sidebar);
      }, 1400);
    }
  }
  async function appendAssistantContentToItemNote'''
    replace(old, new)
    replace('''      const { note } = await resolveTargetNote(itemID);
      const current = note.getNote?.() || "";''', '''      const note = getMultiNotes().selected(doc, itemID) || (await resolveTargetNote(itemID)).note;
      const current = note.getNote?.() || "";''')
    replace('`Note item ID: ${result.noteID}`,', '`Note item ID: ${result.noteID}`,\n              `Target note: ${result.noteTitle || result.noteID}`,')
    replace('''  async function showOverviewWindow(sidebar) {
    const doc = sidebar.noteMount.ownerDocument;''', '''  async function showOverviewWindow(sidebar) {
    try { await saveVisibleNoteBeforeSwitch(sidebar); }
    catch (error) { getMultiNotes().reportError(sidebar, error); return; }
    const doc = sidebar.noteMount.ownerDocument;''')
    replace('''      debugZai("route-view:open-failed", { error: errorMessage(err2) });
    }
    renderEmptyNoteView(sidebar);''', '''      debugZai("route-view:open-failed", { error: errorMessage(err2) });
      getMultiNotes().reportError(sidebar, err2);
      return;
    }
    renderEmptyNoteView(sidebar);''')
    # Flush before view teardown and await native editor transactions on app shutdown.
    replace('''  async function onMainWindowUnload(win) {
    unregisterSidebarForWindow(win);''', '''  async function onMainWindowUnload(win) {
    const sidebar = windowSidebars.get(win);
    if (sidebar) await saveVisibleNoteBeforeSwitch(sidebar);
    unregisterSidebarForWindow(win);''')
    replace('''  async function onShutdown(isAppShutdown = false) {
    await flushQuickPromptSettings()''', '''  async function onShutdown(isAppShutdown = false) {
    if (localMultiNotes) await localMultiNotes.flushAll();
    if (!isAppShutdown) localMultiNotes?.dispose();
    await flushQuickPromptSettings()''')
    replace('''    state.noteSplitter.remove();
    state.noteEditorCleanup?.();''', '''    state.noteSplitter.remove();
    localMultiNotes?.release(state);
    state.noteEditorCleanup?.();''')
    target.write_bytes(source.replace('\n', newline).encode('utf-8'))
    bootstrap = PLUGIN / 'bootstrap.js'
    raw = bootstrap.read_bytes().decode('utf-8'); newline = '\r\n' if '\r\n' in raw else '\n'
    source = raw.replace('\r\n', '\n')
    old = "  Services.scriptloader.loadSubScript(rootURI + 'content/scripts/local-web-search.js', ctx);"
    if source.count(old) != 1: raise ValueError('Bootstrap hook changed')
    source = source.replace(old, "  Services.scriptloader.loadSubScript(rootURI + 'content/scripts/multi-note-manager.js', ctx);\n" + old)
    source = source.replace('  delete Zotero.AISidebarTextClient;', '  delete Zotero.AISidebarTextClient;\n  delete Zotero.AISidebarNotes;')
    bootstrap.write_bytes(source.replace('\n', newline).encode('utf-8'))
    print('Multi-note hooks applied.')


if __name__ == '__main__':
    main()
