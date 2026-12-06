const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const source = fs.readFileSync(path.join(__dirname,
  "../../src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js"), "utf8");
function bundleFunction(name) {
  const start = source.search(new RegExp("\n  (?:async )?function " + name + "\\("));
  assert.notEqual(start, -1, name);
  const end = source.indexOf("\n  }\n", start);
  assert.notEqual(end, -1, name);
  return source.slice(start, end + 4);
}

(async () => {
  const dom = new JSDOM("<main></main>");
  const doc = dom.window.document;
  const mount = doc.querySelector("main");
  const parent = { id: 1, key: "PARENT", getAttachments: () => [2, 3, 4], getField: () => "Fixture" };
  const attachment = (id, key, file) => ({
    id, key, libraryID: 1, parentID: 1, isAttachment: () => true,
    isPDFAttachment: () => true, getFilePathAsync: async () => file
  });
  const items = new Map([[1, parent], [2, attachment(2, "AAA", "a.pdf")],
    [3, attachment(3, "BBB", "b.pdf")], [4, attachment(4, "CCC", "c.pdf")]]);
  const tabs = { A: { itemID: 2 }, B: { itemID: 3 }, C: { itemID: 4 } };
  const win = { Zotero_Tabs: { selectedID: "B" }, document: doc };
  const sidebar = { mount };
  const files = new Map([
    ["a.pdf", { size: 10, mtime: 1 }], ["b.pdf", { size: 26, mtime: 2 }],
    ["c.pdf", { size: 40, mtime: 3 }]
  ]);
  const caches = new Map([["PARENT", { ...files.get("a.pdf"), markdown: "first PDF" }]]);
  const stored = new Map([["pdf:PARENT", { arxivId: "pdf:PARENT", translation: "existing first translation" }]]);
  const parsed = [];
  let view;
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  const context = vm.createContext({
    Zotero: { Items: { get: id => items.get(id) }, Reader: { getByTabID: id => tabs[id] } },
    PDF_TRANSLATION_PREFIX: "pdf:", uiText: (_zh, en) => en, errorMessage: error => error.message,
    el: (_doc, tag, name, value) => {
      const node = doc.createElement(tag);
      node.className = name;
      if (value) node.textContent = value;
      return node;
    },
    safeGetItem: id => items.get(id), resolveArxivIdForItemID: () => null,
    findSidebarStateByDocument: () => sidebar,
    hostWindowForSidebar: () => win, openAddonPreferences: () => {},
    readPdfStat: async file => files.get(file),
    readPdfBytes: async file => file,
    loadMineruCache: async (key, size, mtime) => {
      const cache = caches.get(key);
      return cache?.size === size && cache.mtime === mtime ? cache : null;
    },
    loadMineruSettings: () => ({ token: "fixture" }), zoteroPrefs: () => ({}),
    parsePdfWithMineru: async ({ bytes }) => {
      parsed.push(bytes);
      return { markdown: "parsed " + bytes, contentList: null };
    },
    saveMineruCache: async (key, stat, result) => caches.set(key, { ...stat, ...result }),
    clearPaperFigureCache: () => {},
    buildMineruTranslationDocument: (arxivId, markdown) => ({
      arxivId, markdown, sourceHash: markdown, blocks: []
    }),
    loadFullTranslationState: async id => stored.get(id),
    createFullTranslationState: doc => ({ arxivId: doc.arxivId, blocks: {} }),
    reconcileFullTranslationState: state => ({ ...state, blocks: {} }),
    fullTranslationSessions: new WeakMap(), fullTranslationRequests: new WeakMap(),
    fullTranslationHosts: new WeakMap([[sidebar, { root: doc.createElement("section") }]]),
    fullTranslationNoteVisibility: new WeakMap(), fullTranslationModelSettingsOpen: new WeakMap(),
    windowSidebars: new WeakMap([[win, sidebar]]),
    states2: new WeakMap([[mount, { itemID: 1 }]]), pdfSourcePreviews: new WeakMap(),
    noteColumnIsVisible: () => true, setNoteColumnVisible: () => {},
    saveVisibleNoteBeforeSwitch: async () => {},
    ensureFullTranslationHost: () => true,
    renderFullTranslationNotice: () => { view = null; },
    renderFullTranslationPanel: state => { view = context.fullTranslationSessions.get(state); },
    loadFullTranslationAssets: async () => {},
    safeSelectedItemID: () => parent.id,
    renderMount: () => mount.replaceChildren(context.renderContextCard(doc, win, 1)),
    updateToggleButton: () => {}, syncFullTranslationHostLayout: () => {}
  });
  const functions = [
    "getActiveReader", "getActiveReaderForItem", "activeReaderConversationItemID",
    "readerAttachmentID", "readerConversationItemID", "itemIDToParentID", "conversationItemID",
    "getItem", "isPdf", "mineruPdfAttachments", "mineruAttachmentKey", "resolveItemPdfForMineru",
    "pdfTranslationDocumentId", "loadMineruCacheForPdf", "loadMineruFullTranslationSession",
    "mineruParseState", "watchMineruParse", "ensureMineruParse", "runParse", "publish",
    "renderPdfParseControls", "renderContextCard", "showFullTranslation",
    "isFullTranslationReaderCurrent", "isCurrentFullTranslation", "resetTurnFullTextMode", "renderWindowSidebar"
  ];
  vm.runInContext("const listeners = new Set(), states = new Map(), inflight = new Map();\n" +
    functions.map(bundleFunction).join("\n"), context);

  const button = () => [...mount.querySelectorAll(".pdf-parse-controls button")]
    .find(el => !el.hidden && el.textContent === "Translate full text");
  context.renderWindowSidebar(win);
  await nextTurn();
  assert.match(mount.textContent, /PDF not parsed/);
  assert.deepEqual(parsed, [], "opening an uncached attachment checks the cache locally");
  button().click();
  await nextTurn();
  assert.deepEqual(parsed, ["b.pdf"], "the button parses the selected child, even when the parent cache belongs to A");
  assert.equal(view.pdfPath, "b.pdf");
  assert.equal(view.document.markdown, "parsed b.pdf");
  assert.equal(view.mineruCacheKey, "attachment-1-BBB");
  const staleButton = button();

  win.Zotero_Tabs.selectedID = "A";
  staleButton.click();
  assert.equal(view.pdfPath, "b.pdf", "detached controls cannot initiate a translation for a different reader");
  context.renderWindowSidebar(win);
  await nextTurn();
  assert.equal(view.pdfPath, "a.pdf", "switching PDFs under a single parent replaces the source preview");
  assert.equal(view.document.markdown, "first PDF");
  assert.equal(view.mineruCacheKey, "PARENT", "legacy figures use the matching parse folder");
  assert.equal(view.state.translation, "existing first translation");
  assert.equal(view.state.arxivId, "pdf:attachment-1-AAA", "future progress is saved under the selected attachment");

  win.Zotero_Tabs.selectedID = "B";
  context.renderWindowSidebar(win);
  await nextTurn();
  assert.equal(view.document.markdown, "parsed b.pdf");
  assert.deepEqual(parsed, ["b.pdf"], "already parsed attachments do not upload again");

  let release;
  const interrupted = new Promise(resolve => { release = resolve; });
  items.get(4).getFilePathAsync = async () => { await interrupted; return "c.pdf"; };
  win.Zotero_Tabs.selectedID = "C";
  context.renderWindowSidebar(win);
  await nextTurn();
  win.Zotero_Tabs.selectedID = "A";
  context.renderWindowSidebar(win);
  await nextTurn();
  release();
  await nextTurn();
  assert.equal(view.pdfPath, "a.pdf", "a slow previous reader cannot overwrite the current translation view");
  assert.deepEqual(parsed, ["b.pdf"], "switching tabs does not parse an uncached sibling");

  files.set("c.pdf", files.get("a.pdf"));
  const pdf = await context.resolveItemPdfForMineru(4);
  assert.equal(await context.loadMineruCacheForPdf(pdf, files.get("c.pdf")), null,
    "an ambiguous parent cache cannot be reassigned to a second PDF");
  dom.window.close();
  console.log("Full translation: attachment-specific click, parse, legacy state, source PDF and rapid tab switching passed.");
})().catch(error => { console.error(error); process.exitCode = 1; });
