/* Local child-note selection. Uses the original Zotero editor and note HTML pipeline. */
function createMultiNoteManager(env) {
  const { Zotero } = env;
  const pref = 'extensions.zotero-ai-sidebar.activeNoteLinks';
  const ns = 'http://www.w3.org/1999/xhtml';
  const observed = new WeakMap(), sidebars = new Set();
  let queue = Promise.resolve(), observerID;
  const text = (zh, en) => env.text(zh, en);
  const parent = itemID => {
    const item = itemID == null ? null : Zotero.Items.get(itemID);
    return item && !item.deleted ? env.parent(item) : null;
  };
  const key = item => `${item.libraryID}:${item.key || item.id}`;
  const valid = (note, owner) => !!owner && !!note?.isNote?.() && !note.deleted
    && note.libraryID === owner.libraryID && note.parentID === owner.id;
  const list = itemID => {
    const owner = parent(itemID);
    return owner ? env.children(owner).filter(note => valid(note, owner)) : [];
  };
  function links() {
    try {
      const value = JSON.parse(Zotero.Prefs.get(pref, true) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (_) { return {}; }
  }
  function remember(note) {
    if (!note || env.isRoute(note)) return;
    const owner = parent(note.parentID);
    if (!valid(note, owner)) return;
    const all = links();
    all[key(owner)] = { noteKey: note.key, noteID: note.id };
    Zotero.Prefs.set(pref, JSON.stringify(all), true);
  }
  function remembered(itemID) {
    const owner = parent(itemID), pointer = owner && links()[key(owner)];
    if (!pointer) return null;
    return list(itemID).find(note => note.key === pointer.noteKey && note.id === pointer.noteID) || null;
  }
  function selected(doc, itemID) {
    const sidebar = env.sidebar(doc), owner = parent(itemID);
    if (!sidebar || !env.visible(sidebar) || sidebar.overviewActive) return null;
    const note = sidebar.noteItemID ? Zotero.Items.get(sidebar.noteItemID) : null;
    return valid(note, owner) ? note : null;
  }
  function reportError(sidebar, error) {
    const status = sidebar?.noteMount.querySelector('.zai-note-window-status, .zai-multi-note-target');
    if (status) { status.textContent = text('保存或切换失败，当前笔记已保留', 'Save or switch failed; current note kept'); status.title = String(error.message || error); }
    const views = ['normal','readingRoute','overview'];
    sidebar?.noteMount.querySelectorAll('.zai-note-seg button').forEach((button, index) => button.classList.toggle('on', views[index] === sidebar.noteMount.dataset.noteView));
    Zotero.logError?.(error);
  }
  function observeEditor(editor) {
    const instance = editor?.getCurrentInstance?.();
    if (!instance || observed.has(instance)) return observed.get(instance);
    // saveSync() returns void in Zotero 10; track its asynchronous _save transaction.
    // Do not read/serialize the editor again or replace its normal save behaviour.
    if (typeof instance._save !== 'function') throw new Error(text('当前 Zotero 编辑器无法确认保存完成', 'Cannot confirm this editor has finished saving'));
    const state = { pending: new Set(), error: null, original: instance._save };
    instance._save = function(...args) {
      let result;
      try { result = state.original.apply(this, args); }
      catch (error) { state.error = error; throw error; }
      const pending = Promise.resolve(result);
      state.pending.add(pending);
      pending.then(() => state.pending.delete(pending), error => { state.pending.delete(pending); state.error = error; });
      return result;
    };
    observed.set(instance, state);
    return state;
  }
  async function flushEditor(editor) {
    const state = observeEditor(editor);
    if (!state) {
      if (editor?.item && !editor?.getCurrentInstance?.()) return;
      return;
    }
    editor.saveSync();
    while (state.pending.size) await Promise.all([...state.pending]);
    if (state.error) throw state.error;
  }
  async function flush(sidebar) {
    if (sidebar) await env.save(sidebar);
  }
  function updateTargets(sidebar) {
    const doc = sidebar.mount.ownerDocument, itemID = env.itemID(sidebar);
    const note = selected(doc, itemID);
    const name = note ? env.title(note) : text('AI 笔记', 'AI note');
    for (const node of sidebar.mount.querySelectorAll('.zai-write-note')) {
      if (node.dataset.writing === 'true') continue;
      node.textContent = text('写入笔记：', 'Write to note: ') + name;
      node.title = text('追加到：', 'Append to: ') + name;
      node.dataset.targetNoteID = note ? String(note.id) : '';
    }
    const target = sidebar.noteMount.querySelector('.zai-multi-note-target');
    if (target) { target.textContent = note ? `AI→#${note.id}` : text('AI→默认', 'AI→Auto'); target.title = text('AI 写入目标：', 'AI target: ') + name; }
  }
  function refresh(sidebar) {
    if (!sidebar?.noteMount?.isConnected) return;
    const chooser = sidebar.noteMount.querySelector('.zai-multi-note-select');
    if (chooser) {
      const doc = chooser.ownerDocument, notes = list(env.itemID(sidebar));
      const active = notes.some(note => note.id === sidebar.noteItemID) ? sidebar.noteItemID : null;
      const options = [];
      if (!active) {
        const blank = doc.createElementNS(ns, 'option'); blank.value = ''; blank.textContent = text('选择子笔记…', 'Choose child note…'); options.push(blank);
      }
      for (const note of notes) {
        const option = doc.createElementNS(ns, 'option'); option.value = String(note.id); option.textContent = env.title(note); options.push(option);
      }
      chooser.replaceChildren(...options); chooser.value = active ? String(active) : '';
      chooser.disabled = !notes.length || sidebar.multiNoteBusy > 0;
    }
    updateTargets(sidebar);
  }
  function busy(sidebar, delta) {
    if (!sidebar) return;
    sidebar.multiNoteBusy = Math.max(0, (sidebar.multiNoteBusy || 0) + delta);
    for (const node of sidebar.noteMount.querySelectorAll('button,select')) {
      if (delta > 0 && !node.hasAttribute('data-multi-disabled')) {
        node.setAttribute('data-multi-disabled', node.disabled ? 'true' : 'false'); node.disabled = true;
      } else if (!sidebar.multiNoteBusy && node.hasAttribute('data-multi-disabled')) {
        node.disabled = node.getAttribute('data-multi-disabled') === 'true'; node.removeAttribute('data-multi-disabled');
      }
    }
    if (!sidebar.multiNoteBusy) refresh(sidebar);
  }
  function run(sidebar, action) {
    busy(sidebar, 1);
    const result = queue.catch(() => {}).then(async () => {
      await flush(sidebar);
      return action();
    });
    queue = result.catch(() => {});
    return result.finally(() => busy(sidebar, -1));
  }
  async function open(doc, note) {
    const sidebar = env.sidebar(doc);
    if (!sidebar) throw new Error(text('无法找到笔记面板', 'Note panel unavailable'));
    if (!valid(note, parent(env.itemID(sidebar)))) throw new Error(text('笔记已删除或不属于当前文献', 'Note is deleted or belongs to another document'));
    await env.show(doc, note);
    remember(note); sidebars.add(sidebar); refresh(sidebar);
    return note;
  }
  function create(doc) {
    const sidebar = env.sidebar(doc), itemID = sidebar && env.itemID(sidebar);
    if (!sidebar || itemID == null) return Promise.reject(new Error(text('请先选择文献', 'Select a document first')));
    return run(sidebar, async () => {
      const source = Zotero.Items.get(itemID);
      if (!source || source.deleted) throw new Error(text('文献已不可用', 'Document unavailable'));
      const owner = await env.ensureParent(source);
      const library = Zotero.Libraries?.get(owner.libraryID);
      if (library && library.editable === false) throw new Error(text('当前文献库只读，无法新建笔记', 'This library is read-only'));
      const note = new Zotero.Item('note'); note.libraryID = owner.libraryID; note.parentID = owner.id;
      note.setNote('<div data-schema-version="9"><p></p></div>');
      await note.saveTx(); remember(note);
      if (parent(env.itemID(sidebar))?.id === owner.id) await open(doc, note);
      return note;
    });
  }
  function select(doc, noteID) {
    const sidebar = env.sidebar(doc), owner = sidebar && parent(env.itemID(sidebar));
    const note = Zotero.Items.get(Number(noteID));
    if (!valid(note, owner)) return Promise.reject(new Error(text('请选择当前文献的子笔记', 'Choose a child note of the current document')));
    return run(sidebar, async () => { await open(doc, note); return note; });
  }
  function close(sidebar) {
    if (!sidebar) return Promise.resolve();
    return run(sidebar, () => {
      const note = sidebar.noteItemID ? Zotero.Items.get(sidebar.noteItemID) : null; if (note) remember(note);
      env.hide(sidebar); updateTargets(sidebar);
    });
  }
  function write(doc, itemID, content, pdfSelection = null) {
    const sidebar = env.sidebar(doc), captured = selected(doc, itemID);
    return run(sidebar, async () => {
      const target = captured ? { note: captured, created: false } : await env.fallback(itemID);
      if (!valid(target.note, parent(itemID))) throw new Error(text('目标笔记已删除或归属改变，未写入', 'Target note was deleted or moved; nothing written'));
      const html = await env.html(doc, itemID, content, pdfSelection, { parentNoteID: target.note.id });
      // Conversion may await image imports: validate again before touching the note.
      if (!valid(target.note, parent(itemID))) throw new Error(text('目标笔记已改变，未写入', 'Target note changed; nothing written'));
      const usedBetterNotes = await env.insert(target.note, html);
      if (sidebar?.noteItemID === target.note.id) env.refreshNote(doc, target.note.id);
      if (sidebar) refresh(sidebar);
      return { noteID: target.note.id, noteTitle: env.title(target.note), created: target.created, usedBetterNotes };
    });
  }
  function decorate(head, sidebar) {
    sidebars.add(sidebar);
    const doc = head.ownerDocument, controls = doc.createElementNS(ns, 'div'); controls.className = 'zai-multi-note-controls';
    const createButton = doc.createElementNS(ns, 'button'); createButton.type = 'button'; createButton.className = 'zai-multi-note-new'; createButton.textContent = text('+ 新建', '+ New'); createButton.title = text('新建当前文献的子笔记', 'Create a new child note');
    createButton.disabled = env.itemID(sidebar) == null;
    const chooser = doc.createElementNS(ns, 'select'); chooser.className = 'zai-multi-note-select'; chooser.setAttribute('aria-label', text('当前文献的子笔记', 'Child notes of this document'));
    const target = doc.createElementNS(ns, 'span'); target.className = 'zai-multi-note-target'; target.setAttribute('aria-live', 'polite');
    controls.append(chooser, createButton, target); head.append(controls);
    createButton.addEventListener('click', () => { void create(doc).catch(error => reportError(sidebar, error)); });
    chooser.addEventListener('change', () => { if (chooser.value) void select(doc, chooser.value).catch(error => { reportError(sidebar, error); refresh(sidebar); }); });
    const owner = parent(env.itemID(sidebar));
    const notes = list(env.itemID(sidebar));
    for (const note of notes) { const option = doc.createElementNS(ns, 'option'); option.value = String(note.id); option.textContent = env.title(note); chooser.append(option); }
    if (!notes.some(note => note.id === sidebar.noteItemID)) { const option = doc.createElementNS(ns, 'option'); option.value = ''; option.textContent = text('选择子笔记…', 'Choose child note…'); chooser.prepend(option); }
    chooser.value = notes.some(note => note.id === sidebar.noteItemID) ? String(sidebar.noteItemID) : '';
    chooser.disabled = !notes.length; createButton.disabled ||= !owner && env.itemID(sidebar) == null;
    const active = selected(doc, env.itemID(sidebar)); if (active) remember(active);
    target.textContent = active ? `AI→#${active.id}` : text('AI→默认', 'AI→Auto'); target.title = text('AI 写入目标：', 'AI target: ') + (active ? env.title(active) : text('AI 笔记', 'AI note'));
    updateTargets(sidebar);
    if (observerID == null && Zotero.Notifier) observerID = Zotero.Notifier.registerObserver({ notify(event, type) {
      if (type === 'item') for (const panel of sidebars) refresh(panel);
    } }, ['item'], 'zai-multi-notes');
  }
  async function flushAll() {
    await queue;
    for (const sidebar of sidebars) await flush(sidebar);
  }
  function dispose() {
    if (observerID != null) Zotero.Notifier.unregisterObserver(observerID);
    observerID = null; sidebars.clear();
  }
  return { create, select, close, write, open, list, selected, remembered, remember, decorate, refresh,
    updateTargets, observeEditor, flushEditor, flushAll, reportError, run, release: sidebar => sidebars.delete(sidebar), dispose };
}
