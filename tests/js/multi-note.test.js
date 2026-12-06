const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local/content/scripts/multi-note-manager.js'), 'utf8');

(async () => {
  const dom = new JSDOM('<main id="chat"><button class="zai-write-note"></button></main><section id="notes"></section>');
  const doc = dom.window.document, items = new Map(), prefs = new Map();
  let nextID = 10, saveFailure = false, conversionGate, conversionStarted;
  class Item {
    constructor(type) { this.type = type; this.id = nextID++; this.key = 'key-' + this.id; this.libraryID = 1; this.html = ''; }
    isNote() { return this.type === 'note'; }
    setNote(html) { this.html = html; }
    getNote() { return this.html; }
    getNoteTitle() { const node = doc.createElement('div'); node.innerHTML = this.html; return node.textContent.trim(); }
    async saveTx() { if (saveFailure) throw Error('disk-unavailable'); items.set(this.id, this); }
  }
  const a = new Item('document'), b = new Item('document'); await a.saveTx(); await b.saveTx();
  const Z = { Item, Items: { get: id => items.get(id) }, Libraries: { get: () => ({ editable: true }) },
    Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) } };
  const sidebar = { mount: doc.getElementById('chat'), noteMount: doc.getElementById('notes'), itemID: a.id, visible: true };
  let manager, editorText = '', saved = [], fallback;
  const env = { Zotero: Z, text: zh => zh, sidebar: d => d === doc ? sidebar : null,
    parent: item => item.isNote() ? items.get(item.parentID) : item,
    children: owner => [...items.values()].filter(item => item.parentID === owner.id),
    ensureParent: async item => item, itemID: panel => panel.itemID,
    title: item => item.getNoteTitle() || `空白笔记 #${item.id}`, isRoute: item => item.route,
    visible: panel => panel.visible,
    save: async panel => { if (saveFailure) throw Error('disk-unavailable'); if (panel.noteItemID) { const item = items.get(panel.noteItemID); item.html = editorText; saved.push(item.id); } },
    show: async (d, note) => {
      sidebar.noteItemID = note.id; sidebar.visible = true; sidebar.overviewActive = false; editorText = note.html;
      sidebar.noteMount.replaceChildren(); const head = doc.createElement('header'); manager.decorate(head, sidebar); sidebar.noteMount.append(head);
    },
    hide: panel => { panel.visible = false; panel.noteItemID = undefined; panel.noteMount.replaceChildren(); },
    fallback: async () => { if (!fallback) { fallback = new Item('note'); fallback.parentID = a.id; fallback.setNote('<h1>AI 笔记</h1>'); await fallback.saveTx(); } return { note: fallback, created: false }; },
    html: async (d, id, content, selection, options) => { if (conversionStarted) conversionStarted(); if (conversionGate) await conversionGate; return `<p data-parent="${options.parentNoteID}">${content}</p>`; },
    insert: async (note, html) => { note.html += html; return false; }, refreshNote: () => { editorText = items.get(sidebar.noteItemID).html; } };
  const ctx = vm.createContext({ Promise }); vm.runInContext(source, ctx); manager = ctx.createMultiNoteManager(env);
  const old = new Item('note'); old.parentID = a.id; old.html = '<p>原有笔记 &lt;script&gt;</p>'; await old.saveTx();
  await manager.open(doc, old);
  const n1 = await manager.create(doc); assert.equal(n1.parentID, a.id); assert.ok(!n1.getNoteTitle(), 'new note is actually blank');
  editorText = '<h1>器件原理</h1><p>手工内容甲 $V_t$</p>';
  const n2 = await manager.create(doc); assert.ok(n1.html.includes('手工内容甲'), 'new flushes current edits first');
  editorText = '<h1>公式推导</h1><p>手工内容乙</p>';
  await manager.select(doc, n1.id); assert.ok(n2.html.includes('手工内容乙'));
  const r1 = await manager.write(doc, a.id, 'AI甲'); assert.equal(r1.noteID, n1.id); assert.ok(n1.html.includes('手工内容甲') && n1.html.includes('AI甲'));
  await manager.select(doc, n2.id); const r2 = await manager.write(doc, a.id, 'AI乙'); assert.equal(r2.noteID, n2.id); assert.ok(!n1.html.includes('AI乙') && !n2.html.includes('AI甲'));
  assert.equal(doc.querySelector('.zai-write-note').dataset.targetNoteID, String(n2.id));
  assert.ok(doc.querySelector('.zai-write-note').textContent.includes('公式推导'));
  assert.equal(doc.querySelectorAll('.zai-multi-note-select option').length, 3, 'all pre-existing and new notes are listed');
  assert.ok(!doc.querySelector('.zai-multi-note-select script'), 'titles use textContent');
  saveFailure = true;
  await assert.rejects(manager.select(doc, n1.id), /disk-unavailable/);
  assert.equal(sidebar.noteItemID, n2.id, 'failed save keeps current editor');
  await assert.rejects(manager.close(sidebar), /disk-unavailable/); assert.ok(sidebar.visible);
  saveFailure = false;
  await manager.close(sidebar); assert.ok(!sidebar.visible);
  assert.equal(manager.remembered(a.id).id, n2.id, 'last normal note is persisted independently of dedicated AI note');
  const restored = ctx.createMultiNoteManager(env); assert.equal(restored.remembered(a.id).id, n2.id);
  const fallbackResult = await manager.write(doc, a.id, '默认AI笔记'); assert.equal(fallbackResult.noteID, fallback.id, 'closed panel uses legacy fallback');
  assert.ok(!n2.html.includes('默认AI笔记'));
  await manager.open(doc, n1);
  const foreign = new Item('note'); foreign.parentID = b.id; await foreign.saveTx();
  await assert.rejects(manager.select(doc, foreign.id)); assert.equal(sidebar.noteItemID, n1.id);
  let begin; const started = new Promise(resolve => { begin = resolve; });
  conversionStarted = begin; let release; conversionGate = new Promise(resolve => { release = resolve; });
  const pendingWrite = manager.write(doc, a.id, '定向写入'); await started;
  const pendingSwitch = manager.select(doc, n2.id); release(); await Promise.all([pendingWrite, pendingSwitch]);
  assert.ok(n1.html.includes('定向写入') && !n2.html.includes('定向写入'), 'click target is pinned while conversion awaits');
  conversionGate = conversionStarted = null;
  assert.equal(old.html, '<p>原有笔记 &lt;script&gt;</p>', 'existing note bytes are preserved');
  let finishSave; const disk = new Promise(resolve => { finishSave = resolve; }); let done = false;
  const instance = { async _save() { await disk; done = true; } };
  const official = { getCurrentInstance: () => instance, saveSync: () => { instance._save(); } };
  manager.observeEditor(official);
  const flushing = manager.flushEditor(official); await Promise.resolve(); assert.equal(done, false);
  finishSave(); await flushing; assert.ok(done, 'flush awaits official saveSync asynchronous DB transaction');
  const failInstance = { async _save() { throw Error('transaction-failed'); } };
  await assert.rejects(manager.flushEditor({ getCurrentInstance: () => failInstance, saveSync: () => { failInstance._save(); } }), /transaction-failed/);
  const bundle = fs.readFileSync(path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js'), 'utf8');
  assert.ok(bundle.includes('return getMultiNotes().write(doc, itemID, content, pdfSelection);'));
  assert.ok(bundle.includes('await getMultiNotes().flushEditor(zoteroEditor);'));
  assert.ok(bundle.includes('installZoteroNotePdfJumpLinks(sidebar, editor);'), 'native PDF citation integration remains');
  console.log('Multi-note management: preservation, switch/save barriers, explicit AI targets, fallback, restart pointers and native async saves passed.');
  dom.window.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
