// Real filesystem + stub Zotero API: exercise import placement, safety and recovery.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zotero-ocr-'));
const store = new Map();
let nextID = 20, imports = 0;
const files = new Map();
const io = {
  readJSON: async p => JSON.parse(await fs.promises.readFile(p, 'utf8')),
  writeJSON: async (p, value) => { await fs.promises.mkdir(path.dirname(p), { recursive: true }); await fs.promises.writeFile(p, JSON.stringify(value)); },
  exists: async p => fs.existsSync(p),
  writeUTF8: async (p, value) => fs.promises.writeFile(p, value),
};
function item(id, key, parentID = 1) {
  const result = { id, key, parentID, libraryID: 1, deleted: false, attachmentContentType: 'application/pdf',
    isAttachment: () => true, isRegularItem: () => false, getFilePathAsync: async () => files.get(id), getField: () => '扫描教材',
    getCollections: () => [42], addRelatedItem(source) { this.related = source.id; }, saveTx: async () => {} };
  store.set(id, result);
  return result;
}
const parent = { id: 1, key: 'PARENT', deleted: false, getAttachments: () => [...store.values()].filter(i => i.parentID === 1).map(i => i.id) };
store.set(1, parent);
const source = item(2, 'SOURCE');
const sourcePath = path.join(root, 'source.pdf'); fs.writeFileSync(sourcePath, 'original'); files.set(2, sourcePath);
const Zotero = {
  Items: { get: id => store.get(id), getByLibraryAndKey: (lib, key) => [...store.values()].find(i => i.key === key && (i.libraryID || 1) === lib),
    getAll: async () => [...store.values()].filter(i => i.isAttachment) },
  Libraries: { get: () => ({ editable: true, filesEditable: true }) },
  Attachments: { importFromFile: async options => {
    imports++;
    const result = item(nextID++, 'RESULT' + nextID, options.parentItemID || null);
    result.attachmentFilename = options.fileBaseName + '.pdf';
    result.options = options;
    files.set(result.id, options.file);
    return result;
  } },
  logError: e => { throw e; },
};
const sandbox = vm.createContext({ Zotero, IOUtils: io, PathUtils: { join: path.join }, console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/plugins/zotero-local-ocr@local/controller.js'), 'utf8'), sandbox);
const controller = new sandbox.LocalOCRController();
async function job(id, overrides = {}, sourceItem = source) {
  const dir = path.join(root, id); fs.mkdirSync(dir);
  const output = path.join(dir, 'result.pdf'); fs.writeFileSync(output, 'verified-result');
  const value = { dir, source: sourceItem, request: { libraryID: 1, sourceKey: sourceItem.key, parentKey: sourceItem.parentID ? 'PARENT' : null } };
  const state = { status: 'ready', resultKey: 'same-input-and-pages', report: { ready: true, verification: { passed: true }, output, requestedPages: '1', partial: true, ...overrides } };
  controller.jobs.set(id, value);
  await io.writeJSON(path.join(dir, 'state.json'), state);
  return { value, state };
}
(async () => {
  try {
    const a = await job('first');
    await controller.importResult('first', a.value, a.state);
    const imported = store.get(a.value.imported);
    assert.equal(imports, 1);
    assert.equal(imported.options.parentItemID, parent.id);
    assert.equal(imported.related, source.id);
    assert.equal(imported.options.title, 'OCR文字层（PDF页 1）：扫描教材');
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), 'original');
    // Finished polling and a reader restart must not create another attachment.
    await controller.importResult('first', a.value, a.state);
    a.value.imported = null;
    await controller.importResult('first', a.value, a.state);
    assert.equal(imports, 1);
    const b = await job('repeat');
    await controller.importResult('repeat', b.value, b.state);
    assert.equal(imports, 1);
    assert.equal(b.value.imported, imported.id);
    // Failed verification, a changed parent and an unexpected output cannot be imported.
    const failed = await job('bad', { verification: { passed: false } });
    await assert.rejects(() => controller.importResult('bad', failed.value, failed.state), /校验/);
    const moved = await job('moved');
    source.parentID = 99;
    await assert.rejects(() => controller.importResult('moved', moved.value, moved.state), /归属/);
    source.parentID = 1;
    const unexpected = await job('unexpected', { output: sourcePath });
    await assert.rejects(() => controller.importResult('unexpected', unexpected.value, unexpected.state), /校验/);
    // Standalone PDFs remain standalone in the same collection (cannot have attachment children).
    const standalone = item(3, 'STANDALONE', null);
    files.set(3, sourcePath);
    const c = await job('standalone', {}, standalone);
    await controller.importResult('standalone', c.value, c.state);
    assert.equal(store.get(c.value.imported).options.parentItemID, undefined);
    assert.deepEqual(store.get(c.value.imported).options.collections, [42]);
    assert.equal(imports, 2);
    // Dialog markup is XML-well-formed; menu appears for PDFs and is removed on unload.
    const plugin = path.join(__dirname, '../../src/plugins/zotero-local-ocr@local');
    const meta = JSON.parse(fs.readFileSync(path.join(plugin, 'manifest.json'), 'utf8'));
    assert.ok(meta.applications.zotero.update_url, 'Zotero requires an update_url even for a local plugin');
    const dialog = new JSDOM(fs.readFileSync(path.join(plugin, 'content/dialog.xhtml'), 'utf8'), { contentType: 'application/xhtml+xml' });
    assert.equal(dialog.window.document.querySelectorAll('input[name=scope]').length, 3);
    // In chrome XHTML defer can be ignored: evaluate before the body exists.
    const ui = new JSDOM('<html xmlns="http://www.w3.org/1999/xhtml"><head></head></html>',
      { contentType: 'application/xhtml+xml', runScripts: 'outside-only' });
    let started;
    ui.window.arguments = [{ attachments: [source], currentPage: 16,
      controller: { snapshot: async () => [], begin: async (id, pages) => { started = { id, pages }; } } }];
    ui.window.eval(fs.readFileSync(path.join(plugin, 'content/dialog.js'), 'utf8'));
    ui.window.document.documentElement.append(ui.window.document.importNode(dialog.window.document.querySelector('body'), true));
    ui.window.document.dispatchEvent(new ui.window.Event('DOMContentLoaded', { bubbles: true }));
    assert.equal(ui.window.document.getElementById('attachment').options.length, 1);
    assert.match(ui.window.document.getElementById('current-page').textContent, /16/);
    ui.window.document.getElementById('start').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.id, source.id);
    assert.equal(started.pages, '16');
    ui.window.close();
    const dom = new JSDOM('<menupopup id="zotero-itemmenu"></menupopup><menupopup id="menu_ToolsPopup"></menupopup>');
    dom.window.document.createXULElement = name => dom.window.document.createElement(name);
    dom.window.ZoteroPane = { getSelectedItems: () => [source] };
    controller.attach(dom.window);
    dom.window.document.getElementById('zotero-itemmenu').dispatchEvent(new dom.window.Event('popupshowing'));
    assert.equal(dom.window.document.getElementById('local-ocr-item').hidden, false);
    assert.match(dom.window.document.getElementById('local-ocr-tools').getAttribute('label'), /OCR/);
    controller.detach(dom.window);
    assert.equal(dom.window.document.getElementById('local-ocr-item'), null);
    console.log('OCR: same-parent import, result deduplication, restart recovery, verification gate, parent changes, standalone attachments and menus passed.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
