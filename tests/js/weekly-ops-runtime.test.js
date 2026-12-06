const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const repoRoot = path.join(__dirname, '../..');
const pluginDir = path.join(repoRoot, 'src/plugins/zotero-ai-sidebar@local');
const runtimeSrc = fs.readFileSync(path.join(pluginDir, 'content/scripts/weekly-ops-runtime.js'), 'utf8');
const bootstrapSrc = fs.readFileSync(path.join(pluginDir, 'bootstrap.js'), 'utf8');
const bundleSrc = fs.readFileSync(path.join(pluginDir, 'content/scripts/zotero-ai-sidebar.js'), 'utf8');
const sidebarCss = fs.readFileSync(path.join(pluginDir, 'content/sidebar.css'), 'utf8');
const manifestJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));

function createFsBackedIO(tmpDir) {
  const writeJsonCalls = [];
  const appendCalls = [];
  const PathUtils = {
    join: (...parts) => path.join(...parts),
    parent: (p) => path.dirname(p),
  };
  const IOUtils = {
    async makeDirectory(dir) {
      fs.mkdirSync(dir, { recursive: true });
    },
    async readUTF8(filePath) {
      if (!fs.existsSync(filePath)) {
        const err = new Error('File does not exist: ' + filePath);
        err.name = 'NotFoundError';
        throw err;
      }
      return fs.readFileSync(filePath, 'utf8');
    },
    async readJSON(filePath) {
      return JSON.parse(await IOUtils.readUTF8(filePath));
    },
    async writeUTF8(filePath, content, opts = {}) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (opts.mode === 'appendOrCreate') {
        appendCalls.push({ filePath, content });
        fs.appendFileSync(filePath, content, 'utf8');
        return;
      }
      if (opts.tmpPath) {
        fs.writeFileSync(opts.tmpPath, content, 'utf8');
        fs.renameSync(opts.tmpPath, filePath);
        return;
      }
      fs.writeFileSync(filePath, content, 'utf8');
    },
    async writeJSON(filePath, data, opts = {}) {
      writeJsonCalls.push({ filePath, opts });
      const text = JSON.stringify(data, null, 2) + '\n';
      await IOUtils.writeUTF8(filePath, text, opts);
    },
  };
  return { PathUtils, IOUtils, writeJsonCalls, appendCalls, tmpDir };
}

function createMockZotero(profileDir) {
  let nextColId = 100;
  let nextItemId = 500;
  const collections = new Map();
  const items = new Map();
  const itemsById = new Map();
  const prefs = new Map();
  const saveOrder = [];
  const eraseOrder = [];
  const endpoints = {};

  class MockCollection {
    constructor(init = {}) {
      this.id = init.id ?? null;
      this.key = init.key ?? '';
      this.libraryID = init.libraryID ?? 1;
      this.name = init.name ?? '';
      this.parentID = init.parentID ?? false;
      this.deleted = !!init.deleted;
      this.failSave = false;
    }
    async saveTx() {
      if (this.failSave || (typeof Zotero._failCollectionSavePredicate === 'function' && Zotero._failCollectionSavePredicate(this))) {
        throw new Error('Simulated collection saveTx failure');
      }
      if (this.id == null) {
        this.id = nextColId++;
        this.key = 'COL' + this.id;
      }
      collections.set(this.id, this);
      saveOrder.push({ kind: 'collection:save', id: this.id, key: this.key, name: this.name });
    }
    getChildItems() {
      const result = [];
      for (const item of items.values()) {
        if (!item.deleted && item._collections.has(this.id)) result.push(item.id);
      }
      return result;
    }
    getChildCollections() {
      const result = [];
      for (const col of collections.values()) {
        if (!col.deleted && col.id !== this.id && (col.parentID || null) === this.id) result.push(col.id);
      }
      return result;
    }
    async eraseTx() {
      collections.delete(this.id);
      eraseOrder.push({ kind: 'collection:erase', id: this.id, key: this.key, name: this.name });
    }
  }

  class MockItem {
    constructor(init = {}) {
      if (typeof init === 'string') {
        init = { itemType: init };
      }
      const {
        id = null,
        key = '',
        title = '',
        itemType = 'journalArticle',
        isAttachment = false,
        isNote = false,
        parentID = false,
        collections: initCols = [],
        tags = [],
        deleted = false,
        attachmentLinkMode = 0,
        attachmentContentType = 'application/pdf',
      } = init;
      this.id = id;
      this.key = key;
      this.itemType = itemType;
      this.libraryID = 1;
      this._fields = { title };
      this._creators = [];
      this._isAttachment = isAttachment;
      this._isNote = isNote;
      this.parentID = parentID;
      this._collections = new Set(initCols);
      this._tags = new Set(tags);
      this.deleted = !!deleted;
      this.attachmentLinkMode = attachmentLinkMode;
      this.attachmentContentType = attachmentContentType;
      this.failNextSave = false;
      this.saveDelayMs = 0;
      this.renameFileCalled = false;
      this.erased = false;
    }
    isAttachment() { return this._isAttachment; }
    isNote() { return this._isNote; }
    getField(field) { return this._fields[field] ?? ''; }
    setField(field, value) { this._fields[field] = value; }
    getCreators() { return [...this._creators]; }
    setCreators(creators) { this._creators = [...creators]; }
    renameAttachmentFile() { this.renameFileCalled = true; throw new Error('Must never touch disk file'); }
    getCollections() { return Array.from(this._collections); }
    inCollection(colID) { return this._collections.has(colID); }
    addToCollection(colID) { this._collections.add(colID); }
    removeFromCollection(colID) { this._collections.delete(colID); }
    getTags() { return Array.from(this._tags).map(tag => ({ tag, type: 0 })); }
    hasTag(tag) { return this._tags.has(tag); }
    addTag(tag) { this._tags.add(tag); }
    removeTag(tag) { this._tags.delete(tag); }
    getAttachments(includeTrashed = false) {
      const result = [];
      for (const it of items.values()) {
        if (!it._isAttachment) continue;
        if (!includeTrashed && it.deleted) continue;
        if ((it.parentID || null) === this.id) result.push(it.id);
      }
      return result;
    }
    getNotes(includeTrashed = false) {
      const result = [];
      for (const it of items.values()) {
        if (!it._isNote) continue;
        if (!includeTrashed && it.deleted) continue;
        if ((it.parentID || null) === this.id) result.push(it.id);
      }
      return result;
    }
    async saveTx() {
      if (this.saveDelayMs > 0) {
        await new Promise(r => setTimeout(r, this.saveDelayMs));
      }
      if (this.failNextSave) {
        this.failNextSave = false;
        throw new Error('Simulated item saveTx failure');
      }
      if (this.id == null) {
        this.id = nextItemId++;
        this.key = this.key || ('NEW' + this.id);
      }
      items.set(this.key, this);
      itemsById.set(this.id, this);
      saveOrder.push({ kind: 'item:save', key: this.key, title: this._fields.title, parentID: this.parentID, deleted: this.deleted, tags: Array.from(this._tags), collections: Array.from(this._collections) });
    }
    async eraseTx() {
      this.erased = true;
      items.delete(this.key);
      itemsById.delete(this.id);
      eraseOrder.push({ kind: 'item:erase', id: this.id, key: this.key, title: this._fields.title });
    }
  }

  const Zotero = {
    Profile: { dir: profileDir },
    Libraries: { userLibraryID: 1 },
    Attachments: { LINK_MODE_EMBEDDED_IMAGE: 4 },
    _failCollectionSavePredicate: null,
    Prefs: {
      get: (k) => (prefs.has(k) ? prefs.get(k) : null),
      set: (k, v) => prefs.set(k, v),
    },
    Server: { Endpoints: endpoints },
    Collection: MockCollection,
    Item: MockItem,
    Collections: {
      get: (id) => collections.get(id) || null,
      // Match real Zotero 10 omni.ja signature: recursive defaults to false (top-level only)
      getByLibrary: (libId, recursive = false, includeTrashed = false) =>
        Array.from(collections.values()).filter(c => {
          if (c.libraryID !== libId) return false;
          if (!includeTrashed && c.deleted) return false;
          if (!recursive && c.parentID) return false;
          return true;
        }),
      getByParent: (parentID, includeTrashed = false) =>
        Array.from(collections.values()).filter(c => {
          if (!includeTrashed && c.deleted) return false;
          return (c.parentID || null) === (parentID || null);
        }),
      getByLibraryAndKey: (libId, key) =>
        Array.from(collections.values()).find(c => c.libraryID === libId && c.key === key) || null,
    },
    Items: {
      get: (id) => itemsById.get(id) || null,
      getAsync: async (id) => itemsById.get(id) || null,
      getByLibraryAndKeyAsync: async (libId, key) => {
        const it = items.get(key);
        return it && it.libraryID === libId ? it : null;
      },
      getByLibraryAndKey: (libId, key) => {
        const it = items.get(key);
        return it && it.libraryID === libId ? it : null;
      },
    },
    debug: () => {},
  };

  function addItem(opts) {
    const it = new MockItem(opts);
    items.set(it.key, it);
    if (it.id != null) itemsById.set(it.id, it);
    return it;
  }

  function addExistingCollection(name, parentID = false, deleted = false) {
    const col = new MockCollection({ id: nextColId++, key: 'COL' + nextColId, name, parentID, libraryID: 1, deleted });
    collections.set(col.id, col);
    return col;
  }

  return { Zotero, collections, items, prefs, saveOrder, eraseOrder, endpoints, addItem, addExistingCollection };
}

function createRuntime(env) {
  const sandbox = vm.createContext({
    Map, WeakMap, Set, Array, Object, String, Number, Boolean, Error, Date, JSON, Promise,
    console,
  });
  vm.runInContext(runtimeSrc, sandbox);
  return sandbox.createZoteroWeeklyOps(env);
}

function createMockWindow() {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<menupopup id="menu_ToolsPopup"></menupopup>' +
      '<div id="zai-column"><div class="zai-app">' +
        '<div class="preset-switcher"></div>' +
        '<div class="ctx-card"></div>' +
        '<div class="messages"></div>' +
        '<div class="composer"></div>' +
      '</div></div>' +
    '</body></html>'
  );
  const win = dom.window;
  win.document.createXULElement = (tag) => win.document.createElement(tag);
  return win;
}

async function testPathResolutionAndEndpointAndBanner() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-1-'));
  try {
    const profileDir = path.join(baseDir, 'runtime', 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(profileDir);
    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
      rootURI: 'chrome://zotero-ai-sidebar/',
    });

    // Default path derived from Zotero.Profile.dir
    const expectedDefaultDir = path.join(baseDir, 'runtime', 'weekly-automation');
    assert.equal(runtime.getWeeklyAutomationDir(), expectedDefaultDir);

    // Pref override
    const customDir = path.join(baseDir, 'custom-weekly');
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', customDir);
    assert.equal(runtime.getWeeklyAutomationDir(), customDir);

    // Startup with no pending file: zero pending, zero banner DOM, endpoint registered securely
    await runtime.startup();
    assert.equal(runtime.getPendingCount(), 0);
    const EndpointCtor = mock.endpoints['/zai/weekly-ops/notify'];
    assert.ok(EndpointCtor, 'notify endpoint must be registered');
    assert.equal(EndpointCtor.prototype.allowRequestsFromUnsafeWebContent, false, 'must NOT allow unsafe web content');
    assert.deepEqual(Array.from(EndpointCtor.prototype.supportedMethods), ['POST']);

    const win = createMockWindow();
    runtime.attachWindow(win);
    assert.ok(win.document.getElementById('zai-weekly-ops-tools-menuitem'), 'Tools menu entry attached');
    assert.equal(runtime.renderBanner(win.document, win), null, 'zero DOM when pendingCount === 0');
    assert.equal(win.document.querySelector('.zai-weekly-banner'), null, 'no banner in DOM when empty');

    // Write pending-zotero-ops.json and trigger POST /zai/weekly-ops/notify
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDir, 'pending-zotero-ops.json'),
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-notify-test',
        generatedAt: '2026-12-06T21:00:00+08:00',
        mode: 'incremental',
        healthSummary: { totalItems: 13, unclassifiedItems: 2 },
        ops: [
          { opId: 'op-001', type: 'create_collection', path: ['01-课程教材'], reason: '新建一级目录', checkedByDefault: true },
        ],
      }),
      'utf8'
    );

    const ep = new EndpointCtor();
    const [status, contentType, body] = await ep.init({ method: 'POST', data: {} });
    assert.equal(status, 200);
    assert.match(contentType, /application\/json/);
    const parsed = JSON.parse(body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.batchId, '2026-W49-notify-test');
    assert.equal(parsed.pendingCount, 1);

    // Banner inserted between .ctx-card and .messages
    const app = win.document.querySelector('.zai-app');
    const children = Array.from(app.children).map(el => el.className);
    assert.deepEqual(children, ['preset-switcher', 'ctx-card', 'zai-weekly-banner', 'messages', 'composer']);
    assert.match(win.document.querySelector('.zai-weekly-banner-text').textContent, /每周整理：1 项待确认/);

    // Clicking "稍后" dismisses banner for current session without deleting disk ops
    win.document.querySelector('.zai-weekly-banner-later').click();
    assert.equal(win.document.querySelector('.zai-weekly-banner'), null);
    assert.equal(runtime.getPendingCount(), 1);

    // New notify resets dismissed state and shows banner again
    await ep.init({ method: 'POST', data: {} });
    assert.ok(win.document.querySelector('.zai-weekly-banner'));

    // Header menu item closes parent details and opens modal
    const details = win.document.createElement('details');
    details.setAttribute('open', '');
    const menuBtn = runtime.createHeaderMenuItem(win.document, win);
    details.append(menuBtn);
    win.document.body.append(details);
    menuBtn.click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(details.hasAttribute('open'), false, 'clicking menu item closes details popover');
    assert.ok(win.document.getElementById('zai-weekly-ops-modal'), 'modal opened from header menu');

    // Detach and shutdown clean up endpoint, tools menu, modal, and banner
    runtime.shutdown();
    assert.equal(mock.endpoints['/zai/weekly-ops/notify'], undefined, 'endpoint removed on shutdown');
    assert.equal(win.document.getElementById('zai-weekly-ops-tools-menuitem'), null, 'Tools menu cleaned up');
    assert.equal(win.document.getElementById('zai-weekly-ops-modal'), null, 'modal closed on shutdown');
    assert.equal(win.document.querySelector('.zai-weekly-banner'), null, 'banner cleaned up on shutdown');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testApplyAllFourOpsIdempotencyAndReverseRollback() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-2-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    // Pre-existing collection, item, tag, attachment
    const existingCol = mock.addExistingCollection('01-课程教材', false);
    const item1 = mock.addItem({ id: 1, key: 'ITEM0001', title: '数字集成电路', collections: [existingCol.id], tags: ['已有标签'] });
    const att1 = mock.addItem({ id: 2, key: 'ATT00001', title: 'openai-crop-compare', isAttachment: true });

    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-batch-A',
        generatedAt: '2026-12-06T21:01:00+08:00',
        mode: 'bootstrap',
        healthSummary: { totalItems: 1, unclassifiedItems: 0 },
        ops: [
          { opId: 'op-001', type: 'create_collection', path: ['01-课程教材'], reason: '已存在一级分类（应跳过）', checkedByDefault: true },
          { opId: 'op-002', type: 'create_collection', path: ['01-课程教材', '数字集成电路'], reason: '新建二级分类', checkedByDefault: true },
          { opId: 'op-003', type: 'assign_collection', itemKey: 'ITEM0001', itemTitle: '数字集成电路', collectionPath: ['01-课程教材'], reason: '已归入一级（应跳过）', checkedByDefault: true },
          { opId: 'op-004', type: 'assign_collection', itemKey: 'ITEM0001', itemTitle: '数字集成电路', collectionPath: ['01-课程教材', '数字集成电路'], reason: '归入二级分类', checkedByDefault: true },
          { opId: 'op-005', type: 'add_tag', itemKey: 'ITEM0001', itemTitle: '数字集成电路', tag: '已有标签', reason: '已存在标签（应跳过）', checkedByDefault: true },
          { opId: 'op-006', type: 'add_tag', itemKey: 'ITEM0001', itemTitle: '数字集成电路', tag: '状态/已译', reason: '新增状态标签', checkedByDefault: true },
          { opId: 'op-007', type: 'rename_attachment_title', attachmentKey: 'ATT00001', itemKey: 'ITEM0001', itemTitle: '数字集成电路', oldTitle: 'openai-crop-compare', newTitle: '中英对照：数字集成电路', reason: '规范附件显示名', checkedByDefault: true },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    const applyRes = await runtime.applyOps(null);
    assert.equal(applyRes.appliedCount, 4, '4 new ops applied');
    assert.equal(applyRes.skippedCount, 3, '3 already-satisfied ops idempotently skipped');
    assert.equal(applyRes.failedCount, 0);
    assert.equal(applyRes.remainingCount, 0);

    // Verify atomic tmpPath used when updating pending-zotero-ops.json
    assert.equal(io.writeJsonCalls.length, 1);
    assert.ok(io.writeJsonCalls[0].opts.tmpPath.endsWith('.tmp'), 'must use tmpPath for atomic writeJSON');

    // Verify Zotero state after apply
    const childCol = Array.from(mock.collections.values()).find(c => c.name === '数字集成电路' && c.parentID === existingCol.id);
    assert.ok(childCol, 'child collection created');
    assert.equal(item1.inCollection(existingCol.id), true, 'pre-existing collection membership preserved');
    assert.equal(item1.inCollection(childCol.id), true, 'new collection membership added');
    assert.equal(item1.hasTag('已有标签'), true);
    assert.equal(item1.hasTag('状态/已译'), true);
    assert.equal(att1.getField('title'), '中英对照：数字集成电路');
    assert.equal(att1.renameFileCalled, false, 'disk PDF filename must never be touched');

    // Verify per-op immediate JSONL append (7 lines)
    assert.equal(io.appendCalls.length, 7, 'each op must append immediately to JSONL');
    const logLines = fs.readFileSync(path.join(weeklyDir, 'applied-zotero-ops-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(logLines.length, 7);
    assert.equal(logLines[0].skipped, true);
    assert.equal(logLines[1].reverted, false);
    assert.equal(logLines[6].before.title, 'openai-crop-compare');
    assert.equal(logLines[6].after.title, '中英对照：数字集成电路');

    // Full reverse-order rollback
    const revertRes = await runtime.revertBatch('2026-W49-batch-A');
    assert.equal(revertRes.revertedCount, 4, '4 applied ops reverted');
    assert.equal(revertRes.skippedCount, 3, '3 originally-skipped ops not destructively reverted');
    assert.equal(revertRes.failedCount, 0);
    assert.deepEqual(
      Array.from(revertRes.results, r => r.opId),
      ['op-007', 'op-006', 'op-005', 'op-004', 'op-003', 'op-002', 'op-001'],
      'rollback must execute in exact reverse order'
    );

    // Verify Zotero state fully restored AND pre-existing state untouched
    assert.equal(att1.getField('title'), 'openai-crop-compare', 'attachment title restored');
    assert.equal(item1.hasTag('状态/已译'), false, 'added tag removed');
    assert.equal(item1.hasTag('已有标签'), true, 'pre-existing tag NOT removed');
    assert.equal(item1.inCollection(childCol.id), false, 'added collection membership removed');
    assert.equal(item1.inCollection(existingCol.id), true, 'pre-existing collection membership NOT removed');
    assert.equal(mock.collections.has(childCol.id), false, 'newly created empty child collection erased');
    assert.equal(mock.collections.has(existingCol.id), true, 'pre-existing parent collection NOT erased');

    // Second rollback is idempotent no-op
    const secondRevert = await runtime.revertBatch('2026-W49-batch-A');
    assert.equal(secondRevert.total, 0);
    assert.equal(secondRevert.revertedCount, 0);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testIllegalOpRejectionPartialFailureAndNonEmptyProtection() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-3-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    const item1 = mock.addItem({ id: 10, key: 'ITEM0010', title: 'MEMS 传感器' });
    const item2 = mock.addItem({ id: 11, key: 'ITEM0011', title: '纳米材料' });

    // 1. Illegal operation type rejected immediately
    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-illegal',
        generatedAt: '2026-12-06T21:05:00+08:00',
        ops: [
          { opId: 'bad-1', type: 'delete_item', itemKey: 'ITEM0010', reason: '非法删除' },
          { opId: 'bad-2', type: 'split_attachment', itemKey: 'ITEM0010', reason: '非法拆分' },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    const badRes = await runtime.applyOps(['bad-1', 'bad-2'], { stopOnError: false });
    assert.equal(badRes.appliedCount, 0);
    assert.equal(badRes.failedCount, 2);
    assert.equal(mock.saveOrder.length, 0, 'no Zotero write allowed for illegal ops');
    assert.equal(badRes.remainingCount, 2, 'failed ops stay in pending file');

    // 2. Mid-batch failure: op-1 succeeds and logs, op-2 fails saveTx, op-3 not executed; partial batch rolls back cleanly
    item2.failNextSave = true;
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-partial',
        generatedAt: '2026-12-06T21:06:00+08:00',
        ops: [
          { opId: 'p-1', type: 'add_tag', itemKey: 'ITEM0010', tag: 'MEMS', reason: '正常标签' },
          { opId: 'p-2', type: 'add_tag', itemKey: 'ITEM0011', tag: '纳米材料', reason: '模拟保存失败' },
          { opId: 'p-3', type: 'add_tag', itemKey: 'ITEM0010', tag: '不应执行', reason: '中断后不执行' },
        ],
      }),
      'utf8'
    );

    const partialRes = await runtime.applyOps(['p-1', 'p-2', 'p-3']);
    assert.equal(partialRes.appliedCount, 1);
    assert.equal(partialRes.failedCount, 1);
    assert.equal(partialRes.remainingCount, 2, 'p-2 and p-3 remain pending');
    assert.equal(item1.hasTag('MEMS'), true);
    assert.equal(item1.hasTag('不应执行'), false);

    // Rollback partial batch restores p-1
    const partialRevert = await runtime.revertBatch('2026-W49-partial');
    assert.equal(partialRevert.revertedCount, 1);
    assert.equal(item1.hasTag('MEMS'), false, 'partial batch op p-1 reverted cleanly');

    // 3. Non-empty collection protection on rollback
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-nonempty',
        generatedAt: '2026-12-06T21:07:00+08:00',
        ops: [
          { opId: 'c-1', type: 'create_collection', path: ['02-科研论文'], reason: '新建论文根目录' },
        ],
      }),
      'utf8'
    );

    const colApply = await runtime.applyOps(['c-1']);
    assert.equal(colApply.appliedCount, 1);
    const createdCol = Array.from(mock.collections.values()).find(c => c.name === '02-科研论文');
    assert.ok(createdCol);

    // User manually puts an item into the new collection before rolling back
    item1.addToCollection(createdCol.id);
    const protectedRevert = await runtime.revertBatch('2026-W49-nonempty');
    assert.equal(protectedRevert.revertedCount, 0);
    assert.equal(protectedRevert.skippedCount, 1);
    assert.equal(mock.collections.has(createdCol.id), true, 'non-empty collection MUST NOT be erased');
    assert.match(protectedRevert.results[0].reason, /非空/);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testModalUiFlow() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-4-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    const item1 = mock.addItem({ id: 20, key: 'ITEM0020', title: '封装技术讲义' });
    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-modal',
        generatedAt: '2026-12-06T21:10:00+08:00',
        healthSummary: {
          totalItems: 13,
          unclassifiedItems: 5,
          missingOcrCandidates: 1,
          missingTranslationCandidates: 3,
          pendingTranslatedCacheFiles: 2,
        },
        ops: [
          { opId: 'm-1', type: 'add_tag', itemKey: 'ITEM0020', itemTitle: '封装技术讲义', tag: '封装', reason: '课程标签', checkedByDefault: true },
          { opId: 'm-2', type: 'add_tag', itemKey: 'ITEM0020', itemTitle: '封装技术讲义', tag: '未勾选标签', reason: '默认不勾选', checkedByDefault: false },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });
    const win = createMockWindow();
    runtime.attachWindow(win);
    await runtime.startup();

    await runtime.openModal(win);
    const modal = win.document.getElementById('zai-weekly-ops-modal');
    assert.ok(modal, 'modal rendered');
    assert.equal(
      modal.querySelectorAll('.zai-weekly-health-grid, .zai-weekly-health-item, .zai-weekly-health-label, .zai-weekly-health-value, [class*="zai-weekly-health-"]').length,
      0,
      'health summary cards are not rendered in modal'
    );
    const cbs = Array.from(modal.querySelectorAll('.zai-weekly-op-checkbox'));
    assert.equal(cbs.length, 2);
    assert.equal(cbs[0].checked, true);
    assert.equal(cbs[1].checked, false);

    // Apply checked (m-1)
    const applyBtn = modal.querySelector('.zai-weekly-btn-primary');
    assert.match(applyBtn.textContent, /应用勾选 \(1\)/);
    applyBtn.click();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(item1.hasTag('封装'), true);
    assert.equal(item1.hasTag('未勾选标签'), false);

    // Clear remaining unchecked op via "清空队列"
    const clearBtn = Array.from(modal.querySelectorAll('.zai-weekly-btn')).find(b => b.textContent === '清空队列');
    clearBtn.click();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(runtime.getPendingCount(), 0);
    assert.equal(win.document.querySelector('.zai-weekly-banner'), null, 'banner disappears once queue empty');

    // Switch to Tab 2 ("已应用与撤销") and revert batch
    const historyTab = Array.from(modal.querySelectorAll('.zai-weekly-tab')).find(b => b.textContent.includes('已应用与撤销'));
    historyTab.click();
    const revertBtn = modal.querySelector('.zai-weekly-batch-card .zai-weekly-btn-danger');
    assert.ok(revertBtn && !revertBtn.disabled);
    revertBtn.click();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(item1.hasTag('封装'), false, 'modal revert restored tag');
    assert.equal(modal.querySelector('.zai-weekly-batch-card .zai-weekly-btn-danger').disabled, true, 'revert button disabled after batch reverted');

    runtime.shutdown();
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

function testIntegrationAndCssInvariants() {
  assert.equal(manifestJson.version, '0.8.18.14', 'manifest version bumped to 0.8.18.14');
  assert.ok(bootstrapSrc.includes("content/scripts/weekly-ops-runtime.js"), 'bootstrap loads weekly-ops-runtime.js');
  assert.ok(bootstrapSrc.includes('Zotero.AISidebarWeeklyOps'), 'bootstrap exposes Zotero.AISidebarWeeklyOps');
  assert.ok(bundleSrc.includes('weeklyOps?.startup'), 'zotero-ai-sidebar wires startup');
  assert.ok(bundleSrc.includes('weeklyOps?.shutdown'), 'zotero-ai-sidebar wires shutdown');
  assert.ok(bundleSrc.includes('weeklyOps?.attachWindow'), 'zotero-ai-sidebar wires attachWindow');
  assert.ok(bundleSrc.includes('weeklyOps?.detachWindow'), 'zotero-ai-sidebar wires detachWindow');
  assert.ok(bundleSrc.includes('weeklyOps?.renderBanner'), 'zotero-ai-sidebar wires renderBanner');
  assert.ok(bundleSrc.includes('weeklyOps?.createHeaderMenuItem'), 'zotero-ai-sidebar wires createHeaderMenuItem');
  assert.ok(sidebarCss.includes('.zai-weekly-banner'), 'sidebar.css includes banner styles');
  assert.ok(sidebarCss.includes('.zai-weekly-modal'), 'sidebar.css includes modal styles');
  assert.equal(sidebarCss.includes('.zai-weekly-health-'), false, 'sidebar.css removes unused weekly health card styles');
  assert.match(sidebarCss, /\.header-actions-menu\s+\.zai-weekly-menu-btn\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/s, 'weekly menu btn must span 2 columns');
  assert.equal(/color-mix\s*\(/i.test(sidebarCss), false, 'sidebar.css must NEVER use color-mix()');
}

async function testTwoLevelCollectionsWithRecursiveLookupAndRollback() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-5-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    // Also plant a trashed collection with the same name to ensure col.deleted is ignored
    mock.addExistingCollection('01-课程教材', false, true);
    const item = mock.addItem({ id: 30, key: 'ITEM0030', title: 'CMOS 模拟集成电路设计' });

    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-twolevel',
        generatedAt: '2026-12-06T21:15:00+08:00',
        ops: [
          { opId: 't-1', type: 'create_collection', path: ['01-课程教材', '模拟集成电路'], reason: '一次性新建两级分类', checkedByDefault: true },
          { opId: 't-2', type: 'assign_collection', itemKey: 'ITEM0030', itemTitle: 'CMOS 模拟集成电路设计', collectionPath: ['01-课程教材', '模拟集成电路'], reason: '归入二级分类', checkedByDefault: true },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    // Verify mock getByLibrary(1) without recursive=true only returns top-level (real Zotero 10 behavior)
    const applyRes = await runtime.applyOps(null);
    assert.equal(applyRes.appliedCount, 2, 'both 2-level create_collection and assign_collection must succeed');
    assert.equal(applyRes.failedCount, 0);
    assert.equal(mock.Zotero.Collections.getByLibrary(1).length, 1, 'non-recursive getByLibrary only sees level-1');
    assert.equal(mock.Zotero.Collections.getByLibrary(1, true).length, 2, 'recursive getByLibrary sees both levels');

    const childCol = mock.Zotero.Collections.getByLibrary(1, true).find(c => c.name === '模拟集成电路');
    assert.ok(childCol && childCol.parentID, 'child collection exists under parent');
    assert.equal(item.inCollection(childCol.id), true, 'item assigned to child collection');

    // Reverse rollback: unassign item, then erase child collection first, then erase parent collection
    const revertRes = await runtime.revertBatch('2026-W49-twolevel');
    assert.equal(revertRes.revertedCount, 2);
    assert.equal(revertRes.failedCount, 0);
    assert.equal(item.inCollection(childCol.id), false, 'item removed from child collection');
    assert.equal(mock.Zotero.Collections.getByLibrary(1, true).length, 0, 'both level-2 and level-1 erased');
    assert.deepEqual(
      mock.eraseOrder.map(e => e.name),
      ['模拟集成电路', '01-课程教材'],
      'child collection MUST be erased before parent collection'
    );

    // Partial create_collection failure: level-1 succeeds, level-2 throws -> level-1 logged and revertible!
    mock.eraseOrder.length = 0;
    mock.Zotero._failCollectionSavePredicate = (col) => col.name === '故障子分类';
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-parent-orphan',
        generatedAt: '2026-12-06T21:16:00+08:00',
        ops: [
          { opId: 'o-1', type: 'create_collection', path: ['03-工具手册', '故障子分类'], reason: '模拟二级失败' },
        ],
      }),
      'utf8'
    );

    const failRes = await runtime.applyOps(null);
    mock.Zotero._failCollectionSavePredicate = null;
    assert.equal(failRes.failedCount, 1);
    assert.equal(failRes.partialLoggedCount, 1, 'created level-1 parent must be logged on level-2 failure');
    assert.equal(mock.Zotero.Collections.getByLibrary(1, true).length, 1, 'level-1 parent exists before rollback');

    const orphanRevert = await runtime.revertBatch('2026-W49-parent-orphan');
    assert.equal(orphanRevert.revertedCount, 1);
    assert.equal(mock.Zotero.Collections.getByLibrary(1, true).length, 0, 'orphan level-1 parent cleanly rolled back');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testDeletedTrashedAndEmbeddedImageGuards() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-6-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    mock.addExistingCollection('01-课程教材', false);
    const trashedItem = mock.addItem({ id: 40, key: 'DELITEM1', title: '已删除条目', deleted: true });
    const trashedAtt = mock.addItem({ id: 41, key: 'DELATT01', title: 'ocr-12345678', isAttachment: true, deleted: true });
    const embeddedImg = mock.addItem({ id: 42, key: 'IMGATT01', title: 'image.png', isAttachment: true, attachmentLinkMode: 4, attachmentContentType: 'image/png' });
    const plainImg = mock.addItem({ id: 43, key: 'IMGATT02', title: 'fig1.jpg', isAttachment: true, attachmentLinkMode: 0, attachmentContentType: 'image/jpeg' });
    const goodPdf = mock.addItem({ id: 44, key: 'PDFATT01', title: 'openai-compare', isAttachment: true, attachmentLinkMode: 0, attachmentContentType: 'application/pdf' });

    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-guards',
        generatedAt: '2026-12-06T21:18:00+08:00',
        ops: [
          { opId: 'g-1', type: 'assign_collection', itemKey: 'DELITEM1', collectionPath: ['01-课程教材'], reason: '回收站条目' },
          { opId: 'g-2', type: 'add_tag', itemKey: 'DELITEM1', tag: '状态/已译', reason: '回收站条目' },
          { opId: 'g-3', type: 'rename_attachment_title', attachmentKey: 'DELATT01', newTitle: 'OCR文字版：已删除', reason: '回收站附件' },
          { opId: 'g-4', type: 'rename_attachment_title', attachmentKey: 'MISSING99', newTitle: 'OCR文字版：不存在', reason: '不存在附件' },
          { opId: 'g-5', type: 'rename_attachment_title', attachmentKey: 'IMGATT01', newTitle: '不应改名1', reason: '内嵌图片附件' },
          { opId: 'g-6', type: 'rename_attachment_title', attachmentKey: 'IMGATT02', newTitle: '不应改名2', reason: '图像类型附件' },
          { opId: 'g-7', type: 'rename_attachment_title', attachmentKey: 'PDFATT01', newTitle: '中英对照：有效PDF', reason: '正常PDF附件' },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    const res = await runtime.applyOps(null);
    assert.equal(res.failedCount, 0, 'deleted/trashed/image items must skip safely without failing batch');
    assert.equal(res.skippedCount, 6, '6 unsafe/deleted ops safely skipped');
    assert.equal(res.appliedCount, 1, 'valid PDF rename still succeeds');
    assert.equal(trashedItem.getCollections().length, 0);
    assert.equal(trashedItem.getTags().length, 0);
    assert.equal(trashedAtt.getField('title'), 'ocr-12345678');
    assert.equal(embeddedImg.getField('title'), 'image.png');
    assert.equal(plainImg.getField('title'), 'fig1.jpg');
    assert.equal(goodPdf.getField('title'), '中英对照：有效PDF');

    // If user deletes goodPdf after apply, revert must skip safely without throwing
    goodPdf.deleted = true;
    const revRes = await runtime.revertBatch('2026-W49-guards');
    assert.equal(revRes.failedCount, 0, 'reverting trashed attachment must not throw');
    const pdfRev = revRes.results.find(r => r.opId === 'g-7');
    assert.equal(pdfRev.skipped, true);
    assert.equal(goodPdf.getField('title'), '中英对照：有效PDF');

    // All-skipped batch must be labeled "已跳过" (not "已回滚") in history tab
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-allskip',
        generatedAt: '2026-12-06T21:19:00+08:00',
        ops: [
          { opId: 's-1', type: 'rename_attachment_title', attachmentKey: 'IMGATT01', newTitle: '跳过', reason: '内嵌图片' },
        ],
      }),
      'utf8'
    );
    await runtime.applyOps(null);
    const batches = await runtime.listBatches();
    const skipBatch = batches.find(b => b.batchId === '2026-W49-allskip');
    assert.equal(skipBatch.allSkipped, true);
    assert.equal(skipBatch.allReverted, false);

    const win = createMockWindow();
    await runtime.openModal(win, { tab: 'history' });
    const cards = Array.from(win.document.querySelectorAll('.zai-weekly-batch-card'));
    const skipCard = cards.find(c => c.querySelector('.zai-weekly-batch-id').textContent === '2026-W49-allskip');
    assert.equal(skipCard.querySelector('.zai-weekly-badge').textContent, '已跳过');
    assert.equal(skipCard.querySelector('.zai-weekly-btn-danger').disabled, true);
    runtime.shutdown();
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testConcurrencyMutexModalRaceBusyAndScrollPreservation() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-7-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    const slowItem = mock.addItem({ id: 50, key: 'SLOW0001', title: '慢保存条目' });
    slowItem.saveDelayMs = 40;

    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W49-mutex',
        generatedAt: '2026-12-06T21:20:00+08:00',
        ops: [
          { opId: 'x-1', type: 'add_tag', itemKey: 'SLOW0001', itemTitle: '慢保存条目', tag: '标签1', reason: '测试1', checkedByDefault: true },
          { opId: 'x-2', type: 'add_tag', itemKey: 'SLOW0001', itemTitle: '慢保存条目', tag: '标签2', reason: '测试2', checkedByDefault: true },
        ],
      }),
      'utf8'
    );

    // Delayed readJSON to test openModal async race & window close guard
    let readDelayMs = 20;
    const origReadJSON = io.IOUtils.readJSON;
    io.IOUtils.readJSON = async (p) => {
      if (readDelayMs > 0) await new Promise(r => setTimeout(r, readDelayMs));
      return origReadJSON(p);
    };

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    // 1. Double concurrent openModal(win) leaves only 1 modal and 1 keydown listener
    const win = createMockWindow();
    let keydownAdds = 0;
    let keydownRemoves = 0;
    const origAdd = win.addEventListener.bind(win);
    const origRem = win.removeEventListener.bind(win);
    win.addEventListener = (t, fn, cap) => { if (t === 'keydown') keydownAdds++; return origAdd(t, fn, cap); };
    win.removeEventListener = (t, fn, cap) => { if (t === 'keydown') keydownRemoves++; return origRem(t, fn, cap); };

    const [m1, m2] = await Promise.all([runtime.openModal(win), runtime.openModal(win)]);
    assert.equal(m1, null, 'stale superseded openModal returns null');
    assert.ok(m2, 'latest openModal wins');
    assert.equal(win.document.querySelectorAll('#zai-weekly-ops-modal').length, 1);
    assert.equal(keydownAdds - keydownRemoves, 1, 'only 1 active keydown listener');

    // 2. ScrollTop preservation on checkbox toggle
    const bodyEl = win.document.querySelector('.zai-weekly-modal-body');
    bodyEl.scrollTop = 120;
    const firstCb = win.document.querySelector('.zai-weekly-op-checkbox');
    firstCb.checked = false;
    firstCb.dispatchEvent(new win.Event('change'));
    assert.equal(win.document.querySelector('.zai-weekly-modal-body').scrollTop, 120, 'scrollTop preserved across redraw');

    // Re-check and verify busy disables tabs during execution
    const cbAgain = win.document.querySelector('.zai-weekly-op-checkbox');
    cbAgain.checked = true;
    cbAgain.dispatchEvent(new win.Event('change'));

    readDelayMs = 0;
    const applyBtn = win.document.querySelector('.zai-weekly-btn-primary');
    applyBtn.click();
    // Immediately after click (while slowItem.saveTx is in-flight), tabs must be disabled
    const tabsWhileBusy = Array.from(win.document.querySelectorAll('.zai-weekly-tab'));
    assert.equal(tabsWhileBusy.every(t => t.disabled), true, 'both tabs disabled while busy');

    // Concurrent programmatic mutation must be rejected by mutex
    await assert.rejects(() => runtime.clearPendingOps(), /正在执行/);

    // Wait for slow apply to finish
    await new Promise(r => setTimeout(r, 120));
    assert.equal(slowItem.hasTag('标签1'), true);
    assert.equal(slowItem.hasTag('标签2'), true);

    // Verify history tab closeFooterBtn is disabled while reverting
    const histTab = Array.from(win.document.querySelectorAll('.zai-weekly-tab')).find(t => t.textContent.includes('已应用与撤销'));
    histTab.click();
    const revBtn = win.document.querySelector('.zai-weekly-batch-card .zai-weekly-btn-danger');
    revBtn.click();
    const closeFooterBtn = Array.from(win.document.querySelectorAll('.zai-weekly-modal-footer .zai-weekly-btn')).find(b => b.textContent === '关闭');
    assert.equal(closeFooterBtn.disabled, true, 'history closeFooterBtn disabled while busy');
    await new Promise(r => setTimeout(r, 120));

    // 3. Closed window during async openModal mounts 0 modals and 0 listeners
    runtime.closeModal(win);
    assert.equal(keydownAdds - keydownRemoves, 0);
    readDelayMs = 25;
    const closedWin = createMockWindow();
    let closedAdds = 0;
    const origClosedAdd = closedWin.addEventListener.bind(closedWin);
    closedWin.addEventListener = (t, fn, cap) => { if (t === 'keydown') closedAdds++; return origClosedAdd(t, fn, cap); };
    const pClosed = runtime.openModal(closedWin);
    closedWin.closed = true;
    const closedResult = await pClosed;
    assert.equal(closedResult, null);
    assert.equal(closedWin.document.getElementById('zai-weekly-ops-modal'), null);
    assert.equal(closedAdds, 0, 'closed window gets zero listeners');

    runtime.shutdown();
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function testThreeLevelCollectionsSplitAndTrashLifecycle() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-weekly-8-'));
  try {
    const weeklyDir = path.join(baseDir, 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    const io = createFsBackedIO(baseDir);
    const mock = createMockZotero(path.join(baseDir, 'profile'));
    mock.prefs.set('extensions.zotero-ai-sidebar.weeklyAutomationDir', weeklyDir);

    const srcItem = mock.addItem({ id: 60, key: 'SRCITEM1', title: '论文阅读' });
    const attOrig = mock.addItem({ id: 61, key: 'ATTORIG1', title: 'NVM综述', isAttachment: true, parentID: 60 });
    const attBi = mock.addItem({ id: 62, key: 'ATTBI001', title: 'NVM综述.compare.pdf', isAttachment: true, parentID: 60 });
    const attDup = mock.addItem({ id: 63, key: 'ATTDUP01', title: '2209.13677v4', isAttachment: true, parentID: 60 });
    const attImg = mock.addItem({ id: 64, key: 'ATTIMG01', title: 'image.png', isAttachment: true, parentID: 60, attachmentLinkMode: 4, attachmentContentType: 'image/png' });
    const noteChild = mock.addItem({ id: 65, key: 'NOTE0065', title: 'NVM 阅读笔记', isNote: true, parentID: 60 });
    const otherItem = mock.addItem({ id: 66, key: 'ITEM0066', title: '课程示例A' });

    const pendingPath = path.join(weeklyDir, 'pending-zotero-ops.json');
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W50-split-trash',
        generatedAt: '2026-12-06T22:00:00+08:00',
        ops: [
          { opId: 's-1', type: 'create_collection', path: ['02-调研', '01-课题调研A', '05-综述'], reason: '新建三级综述目录', checkedByDefault: true },
          { opId: 's-2', type: 'create_collection', path: ['01-学习', '01-课程示例A', '01-教材'], reason: '新建三级教材目录', checkedByDefault: true },
          {
            opId: 's-3',
            type: 'split_attachment_to_item',
            sourceItemKey: 'SRCITEM1',
            sourceItemTitle: '论文阅读',
            newItemType: 'journalArticle',
            newItemTitle: 'NVM Survey',
            newItemDate: '2025',
            newItemPublication: 'IEEE',
            newItemExtra: 'Code: 020105',
            newItemCreators: [{ firstName: 'Alice', lastName: 'Wang', creatorType: 'author' }],
            collectionPath: ['02-调研', '01-课题调研A', '05-综述'],
            attachments: [
              { attachmentKey: 'ATTORIG1', oldTitle: 'NVM综述', newTitle: '2025-NVM Survey-（原文）' },
              { attachmentKey: 'ATTBI001', oldTitle: 'NVM综述.compare.pdf', newTitle: '2025-NVM Survey-（中英对照）' },
            ],
            noteKeys: ['NOTE0065'],
            reason: '拆出综述并配对中英对照与笔记',
            checkedByDefault: true,
          },
          { opId: 's-4', type: 'assign_collection', itemKey: 'ITEM0066', itemTitle: '课程示例A', collectionPath: ['01-学习', '01-课程示例A', '01-教材'], reason: '三级归类', checkedByDefault: true },
          { opId: 's-5', type: 'trash_duplicate_attachment', attachmentKey: 'ATTDUP01', itemKey: 'SRCITEM1', itemTitle: '论文阅读', oldTitle: '2209.13677v4', duplicateOfItemKey: 'ZZLI294S', duplicateOfTitle: '独立条目', reason: '重复附件移入回收站', checkedByDefault: true },
        ],
      }),
      'utf8'
    );

    const runtime = createRuntime({
      Zotero: mock.Zotero,
      Services: {},
      IOUtils: io.IOUtils,
      PathUtils: io.PathUtils,
      ctx: {},
    });

    // Verify modal renders split and trash groups cleanly
    const win = createMockWindow();
    await runtime.openModal(win);
    const groupTitles = Array.from(win.document.querySelectorAll('.zai-weekly-group-title')).map(el => el.textContent);
    assert.deepEqual(groupTitles, ['新建分类', '拆分附件为独立条目', '条目归类', '重复附件移入回收站']);
    runtime.closeModal(win);

    const res = await runtime.applyOps(null);
    assert.equal(res.appliedCount, 5);
    assert.equal(res.failedCount, 0);

    // Verify 3-level collection hierarchy
    const colSurvey = mock.Zotero.Collections.getByLibrary(1, true).find(c => c.name === '05-综述');
    const colBook = mock.Zotero.Collections.getByLibrary(1, true).find(c => c.name === '01-教材');
    assert.ok(colSurvey && colSurvey.parentID);
    assert.ok(colBook && colBook.parentID);
    assert.equal(otherItem.inCollection(colBook.id), true);

    // Verify split item created, attachments + note migrated & renamed
    const splitRec = res.results.find(r => r.opId === 's-3').record;
    const newItem = mock.items.get(splitRec.after.newItemKey);
    assert.ok(newItem, 'new parent item created');
    assert.equal(newItem.getField('title'), 'NVM Survey');
    assert.equal(newItem.getField('date'), '2025');
    assert.equal(newItem.getField('extra'), 'Code: 020105');
    assert.equal(newItem.inCollection(colSurvey.id), true);
    assert.equal(attOrig.parentID, newItem.id);
    assert.equal(attBi.parentID, newItem.id);
    assert.equal(noteChild.parentID, newItem.id);
    assert.equal(attOrig.getField('title'), '2025-NVM Survey-（原文）');
    assert.equal(attBi.getField('title'), '2025-NVM Survey-（中英对照）');
    assert.equal(attOrig.renameFileCalled, false);

    // Verify duplicate attachment moved to Trash (not erased)
    assert.equal(attDup.deleted, true);
    assert.equal(attDup.erased, false);
    assert.ok(mock.items.has('ATTDUP01'));

    // Reject embedded image in trash_duplicate_attachment & reject 4-level path
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W50-reject-guards',
        generatedAt: '2026-12-06T22:01:00+08:00',
        ops: [
          { opId: 'r-1', type: 'trash_duplicate_attachment', attachmentKey: 'ATTIMG01', reason: '非法删除内嵌图' },
          { opId: 'r-2', type: 'create_collection', path: ['01-学习', '01-课程示例A', '01-教材', '04-越级'], reason: '四级越界' },
        ],
      }),
      'utf8'
    );
    const guardRes = await runtime.applyOps(null, { stopOnError: false });
    assert.equal(guardRes.failedCount, 2);
    assert.equal(attImg.deleted, false, 'embedded image must never be trashed');

    // Full reverse-order rollback of 2026-W50-split-trash
    mock.eraseOrder.length = 0;
    const rev = await runtime.revertBatch('2026-W50-split-trash');
    assert.equal(rev.revertedCount, 5);
    assert.equal(rev.failedCount, 0);
    assert.equal(attDup.deleted, false, 'trashed duplicate attachment restored');
    assert.equal(attOrig.parentID, srcItem.id, 'attachment 1 restored to source item');
    assert.equal(attBi.parentID, srcItem.id, 'attachment 2 restored to source item');
    assert.equal(noteChild.parentID, srcItem.id, 'note restored to source item');
    assert.equal(attOrig.getField('title'), 'NVM综述', 'attachment 1 title restored');
    assert.equal(attBi.getField('title'), 'NVM综述.compare.pdf', 'attachment 2 title restored');
    assert.equal(mock.items.has(newItem.key), false, 'empty split parent item erased');
    assert.equal(mock.Zotero.Collections.getByLibrary(1, true).length, 0, 'all 3-level collections erased cleanly');

    // Mid-split failure: 1st attachment migrates, 2nd fails saveTx -> partialLogRecord allows full rollback
    attBi.failNextSave = true;
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        batchId: '2026-W50-partial-split',
        generatedAt: '2026-12-06T22:02:00+08:00',
        ops: [
          {
            opId: 'ps-1',
            type: 'split_attachment_to_item',
            sourceItemKey: 'SRCITEM1',
            newItemType: 'journalArticle',
            newItemTitle: 'Partial Fail Split',
            attachments: [
              { attachmentKey: 'ATTORIG1', newTitle: '2025-Partial-（原文）' },
              { attachmentKey: 'ATTBI001', newTitle: '2025-Partial-（中英对照）' },
            ],
            reason: '模拟中途失败',
          },
        ],
      }),
      'utf8'
    );
    const partialRes = await runtime.applyOps(null);
    assert.equal(partialRes.failedCount, 1);
    assert.equal(partialRes.partialLoggedCount, 1, 'partial split state must be logged');
    assert.notEqual(attOrig.parentID, srcItem.id, 'first attachment had moved before second failed');
    const partialNewId = attOrig.parentID;
    assert.equal(attBi.parentID, srcItem.id, 'second attachment stayed on source');

    const partialRev = await runtime.revertBatch('2026-W50-partial-split');
    assert.equal(partialRev.revertedCount, 1);
    assert.equal(partialRev.failedCount, 0);
    assert.equal(attOrig.parentID, srcItem.id, 'first attachment restored after partial failure rollback');
    assert.equal(attOrig.getField('title'), 'NVM综述');
    assert.equal(mock.Zotero.Items.get(partialNewId), null, 'empty partial split item erased');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

(async () => {
  testIntegrationAndCssInvariants();
  await testPathResolutionAndEndpointAndBanner();
  await testApplyAllFourOpsIdempotencyAndReverseRollback();
  await testIllegalOpRejectionPartialFailureAndNonEmptyProtection();
  await testModalUiFlow();
  await testTwoLevelCollectionsWithRecursiveLookupAndRollback();
  await testDeletedTrashedAndEmbeddedImageGuards();
  await testConcurrencyMutexModalRaceBusyAndScrollPreservation();
  await testThreeLevelCollectionsSplitAndTrashLifecycle();
  console.log('Weekly ops runtime: path, endpoint, banner, 6-op apply (incl. 3-level collections, split_attachment_to_item, trash_duplicate_attachment), deleted/image guards, idempotency, illegal guard, mutex/race/busy, partial & full rollback, non-empty protection, and modal UI passed.');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
