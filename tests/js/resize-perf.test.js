const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { JSDOM } = require("jsdom");

const repoRoot = path.join(__dirname, "../..");
const sidebarDir = path.join(repoRoot, "src/plugins/zotero-ai-sidebar@local");
const darkModeDir = path.join(repoRoot, "src/plugins/zotero-ai-sidebar-dark-mode@local");
const bundle = fs.readFileSync(path.join(sidebarDir, "content/scripts/zotero-ai-sidebar.js"), "utf8");
const sidebarCss = fs.readFileSync(path.join(sidebarDir, "content/sidebar.css"), "utf8");
const startScriptPath = path.join(repoRoot, "scripts/Start-Zotero.ps1");

function extractFunction(name) {
  const start = bundle.search(new RegExp("\n  (?:async )?function " + name + "\\("));
  assert.notEqual(start, -1, `missing function ${name}`);
  const end = bundle.indexOf("\n  }\n", start);
  assert.notEqual(end, -1, `missing closing brace for ${name}`);
  return bundle.slice(start, end + 4);
}

function extractVar(name) {
  const match = bundle.match(new RegExp(`\n  var ${name} = [^\n]+;`));
  assert.ok(match, `missing var ${name}`);
  return match[0];
}

function makeControlledRaf(win) {
  let nextId = 1;
  const queue = new Map();
  win.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    queue.delete(id);
  };
  return {
    pendingCount: () => queue.size,
    flushOne() {
      const first = queue.entries().next();
      if (first.done) return false;
      const [id, cb] = first.value;
      queue.delete(id);
      cb(16);
      return true;
    },
    flushAll() {
      let ran = 0;
      while (queue.size > 0) {
        const entries = Array.from(queue.entries());
        queue.clear();
        for (const [, cb] of entries) {
          cb(16);
          ran++;
        }
      }
      return ran;
    },
  };
}

function testStylesheetDeduplication() {
  // Ensure registerSidebarForWindow uses ensureSidebarStylesheets and no duplicate noteLink
  const registerFn = extractFunction("registerSidebarForWindow");
  assert.ok(registerFn.includes("ensureSidebarStylesheets(doc)"), "registerSidebarForWindow must call ensureSidebarStylesheets(doc)");
  assert.ok(!registerFn.includes("noteLink"), "registerSidebarForWindow must not create duplicate noteLink");
  assert.ok(!registerFn.includes("noteKatexLink"), "registerSidebarForWindow must not create duplicate noteKatexLink");

  const unregisterFn = extractFunction("unregisterSidebarForWindow");
  assert.ok(unregisterFn.includes("removeSidebarStylesheets(win.document)"), "unregisterSidebarForWindow must remove stylesheets");

  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
  const doc = dom.window.document;
  const ctx = vm.createContext({
    addon: { data: { config: { addonRef: "zotero-ai-sidebar" } } },
  });
  vm.runInContext(
    [
      extractVar("XHTML_NS2"),
      extractVar("SIDEBAR_STYLESHEET_ID"),
      extractVar("KATEX_STYLESHEET_ID"),
      extractFunction("ensureSidebarStylesheets"),
      extractFunction("removeSidebarStylesheets"),
    ].join("\n"),
    ctx
  );

  // Calling ensureSidebarStylesheets repeatedly mounts only 1 copy of each stylesheet
  ctx.ensureSidebarStylesheets(doc);
  ctx.ensureSidebarStylesheets(doc);
  const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
  assert.equal(links.length, 2, "must mount exactly 2 stylesheet links (sidebar.css + katex.min.css)");
  assert.equal(links.filter((l) => l.href.endsWith("/sidebar.css")).length, 1);
  assert.equal(links.filter((l) => l.href.endsWith("/katex.min.css")).length, 1);
  assert.ok(doc.getElementById("zai-sidebar-stylesheet"));
  assert.ok(doc.getElementById("zai-katex-stylesheet"));

  ctx.removeSidebarStylesheets(doc);
  assert.equal(doc.querySelectorAll('link[rel="stylesheet"]').length, 0, "removeSidebarStylesheets must clean up both links");

  // When doc.head is null (XUL document) and dark-mode style already exists on documentElement,
  // links must be inserted BEFORE dark-mode style to preserve cascade order.
  const xulDom = new JSDOM("<!doctype html><html><body></body></html>");
  const xulDoc = xulDom.window.document;
  Object.defineProperty(xulDoc, "head", { value: null, configurable: true });
  const darkStyle = xulDoc.createElement("style");
  darkStyle.id = "zai-sidebar-dark-mode-style";
  xulDoc.documentElement.append(darkStyle);
  ctx.ensureSidebarStylesheets(xulDoc);
  const children = Array.from(xulDoc.documentElement.children);
  const cssIdx = children.indexOf(xulDoc.getElementById("zai-sidebar-stylesheet"));
  const darkIdx = children.indexOf(darkStyle);
  assert.ok(cssIdx >= 0 && cssIdx < darkIdx, "sidebar.css link must precede dark-mode style in XUL root");
}

async function testDarkModeStyleDisabledInLightMode() {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="main"></div></body></html>', {
    pretendToBeVisual: true,
  });
  const win = dom.window;
  const doc = win.document;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  doc.createXULElement = (name) => doc.createElement(name);

  const sourceStyle = doc.createElement("style");
  sourceStyle.textContent = ".zai-app .bubble{background:#ffffff;color:#333333}";
  doc.head.append(sourceStyle);
  Object.defineProperty(sourceStyle.sheet, "href", { value: "chrome://zotero-ai-sidebar/content/sidebar.css" });
  Object.defineProperty(doc, "styleSheets", { get: () => [sourceStyle.sheet] });

  const prefs = new Map([["extensions.zotero-ai-sidebar-dark-mode.theme", "system"]]);
  const fallbackTimers = [];
  win.setTimeout = (cb, delay) => fallbackTimers.push({ cb, delay });
  win.clearTimeout = () => {};

  const sandbox = {
    Zotero: {
      initializationPromise: Promise.resolve(),
      unlockPromise: Promise.resolve(),
      uiReadyPromise: Promise.resolve(),
      Prefs: { get: (k) => prefs.get(k), set: (k, v) => prefs.set(k, v) },
      getMainWindows: () => [win],
    },
    Services: {
      scriptloader: {
        loadSubScript(_url, scope) {
          vm.runInContext(
            fs.readFileSync(path.join(darkModeDir, "preferences-theme.js"), "utf8") +
              "\nthis.PreferenceThemeSupport=PreferenceThemeSupport;",
            vm.createContext(scope)
          );
        },
      },
      ww: { registerNotification() {}, unregisterNotification() {} },
      wm: { getEnumerator: () => [] },
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(darkModeDir, "bootstrap.js"), "utf8"), sandbox);

  await vm.runInContext('startup({rootURI: ""})', sandbox);
  const baseStyle = doc.getElementById("zai-sidebar-theme-base-style");
  const darkStyle = doc.getElementById("zai-sidebar-dark-mode-style");
  assert.ok(baseStyle, "theme base style element must exist");
  assert.ok(darkStyle, "dark mode style element must exist");
  assert.ok(baseStyle.textContent.includes("color-scheme:light"), "theme base style must preserve color-scheme:light");
  assert.ok(baseStyle.textContent.includes(".zai-sidebar-theme-field select"), "theme base style must style theme selector");
  assert.ok(!darkStyle.textContent.includes("color-scheme:light"), "dark style must not contain light-mode rules");
  assert.equal(doc.documentElement.getAttribute("data-zai-sidebar-theme"), "light");
  assert.equal(Boolean(baseStyle.disabled), false, "theme base style must stay enabled in light mode");
  assert.equal(Boolean(baseStyle.sheet.disabled), false, "theme base stylesheet must stay enabled in light mode");
  assert.equal(darkStyle.disabled, true, "dark mode style must be disabled in light mode");
  assert.equal(darkStyle.sheet.disabled, true, "dark mode stylesheet must be disabled in light mode");

  // Switch to dark mode -> enabled immediately
  vm.runInContext('setSidebarTheme("dark")', sandbox);
  assert.equal(doc.documentElement.getAttribute("data-zai-sidebar-theme"), "dark");
  assert.equal(Boolean(baseStyle.disabled), false, "theme base style stays enabled in dark mode");
  assert.equal(Boolean(baseStyle.sheet.disabled), false, "theme base stylesheet stays enabled in dark mode");
  assert.equal(darkStyle.disabled, false, "dark mode style must be enabled in dark mode");
  assert.equal(darkStyle.sheet.disabled, false, "dark mode stylesheet must be enabled in dark mode");

  // Switch back to light mode and run fallback timers -> stays disabled while base stays enabled
  vm.runInContext('setSidebarTheme("light")', sandbox);
  for (const t of fallbackTimers) t.cb();
  assert.equal(Boolean(baseStyle.disabled), false, "theme base style must stay enabled after fallback refresh in light mode");
  assert.equal(Boolean(baseStyle.sheet.disabled), false);
  assert.equal(darkStyle.disabled, true, "dark mode style must remain disabled after fallback refresh in light mode");
  assert.equal(darkStyle.sheet.disabled, true);

  vm.runInContext("shutdown()", sandbox);
  assert.equal(doc.getElementById("zai-sidebar-theme-base-style"), null, "shutdown must remove theme base style");
  assert.equal(doc.getElementById("zai-sidebar-dark-mode-style"), null, "shutdown must remove dark mode style");
}

function testEmbeddedGhostGuideDragAndLayoutMemory() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const win = dom.window;
  const doc = win.document;
  Object.defineProperty(win, "innerWidth", { value: 1440, configurable: true });
  const raf = makeControlledRaf(win);

  const timers = new Map();
  let nextTimerId = 1;
  win.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return id;
  };
  win.clearTimeout = (id) => timers.delete(id);

  let resizeObserverCb = null;
  win.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      resizeObserverCb = cb;
    }
    observe() {}
    disconnect() {}
  };

  let prefWrites = [];
  const prefStore = new Map();
  let toggleUpdates = 0;
  let translationSyncs = 0;
  let rectReads = 0;

  const column = doc.createElement("div");
  column.id = "zai-column";
  column.setAttribute("width", "380");
  column.style.width = "380px";
  let currentColWidth = 380;
  column.getBoundingClientRect = () => {
    rectReads++;
    return { left: 1440 - currentColWidth, top: 40, width: currentColWidth, height: 800 };
  };

  const splitter = doc.createElement("div");
  splitter.id = "zai-column-splitter";
  splitter.getBoundingClientRect = () => {
    rectReads++;
    return { left: 1056, top: 40, width: 4, height: 800 };
  };

  const noteColumn = doc.createElement("div");
  noteColumn.id = "zai-note-column";
  noteColumn.setAttribute("width", "320");
  noteColumn.style.width = "320px";
  let currentNoteWidth = 320;
  noteColumn.getBoundingClientRect = () => {
    rectReads++;
    return { left: 732, top: 40, width: currentNoteWidth, height: 800 };
  };

  const noteSplitter = doc.createElement("div");
  noteSplitter.id = "zai-note-column-splitter";
  noteSplitter.getBoundingClientRect = () => {
    rectReads++;
    return { left: 728, top: 40, width: 4, height: 800 };
  };

  doc.body.append(noteSplitter, noteColumn, splitter, column);
  const state = { column, splitter, noteColumn, noteSplitter };

  const ctx = vm.createContext({
    WeakMap,
    Map,
    Math,
    Number,
    String,
    Boolean,
    JSON,
    Date,
    dockedSidebarLayouts: new WeakMap(),
    Zotero: {
      Prefs: {
        get: (k) => prefStore.get(k),
        set: (k, v) => {
          prefStore.set(k, v);
          prefWrites.push(JSON.parse(v));
        },
      },
    },
    debugZai: () => {},
    errorMessage: (e) => String(e),
    isColumnCollapsed: (s) => s.column.getAttribute("collapsed") === "true",
    updateToggleButton: () => {
      toggleUpdates++;
    },
    syncFullTranslationHostLayout: () => {
      translationSyncs++;
    },
  });

  vm.runInContext(
    [
      extractVar("XHTML_NS2"),
      extractVar("READER_LAYOUT_PREF_KEY"),
      extractVar("LAYOUT_SAVE_DEBOUNCE_MS"),
      extractVar("DEFAULT_AI_COLUMN_WIDTH"),
      extractVar("DEFAULT_NOTE_COLUMN_WIDTH"),
      extractVar("MIN_AI_COLUMN_WIDTH"),
      extractVar("MAX_AI_COLUMN_WIDTH"),
      extractVar("MIN_NOTE_COLUMN_WIDTH"),
      extractVar("MAX_NOTE_COLUMN_WIDTH"),
      extractFunction("clampWidth"),
      extractFunction("measuredElementWidth"),
      extractFunction("isNoteColumnVisible"),
      extractFunction("setAiColumnWidth"),
      extractFunction("setColumnWidth"),
      extractFunction("loadReaderLayoutPrefs"),
      extractFunction("saveReaderLayoutPrefs"),
      extractFunction("normalizeReaderLayoutPrefs"),
      extractFunction("rememberLastNoteWidth"),
      extractFunction("rememberLastAiWidth"),
      extractFunction("installEmbeddedSplitterDrag"),
      extractFunction("installReaderLayoutMemory"),
    ].join("\n"),
    ctx
  );

  // Keep mock rect width synced when width attribute changes
  const origSetAi = ctx.setAiColumnWidth;
  ctx.setAiColumnWidth = (s, w) => {
    origSetAi(s, w);
    currentColWidth = Number(s.column.getAttribute("width"));
  };
  const origSetCol = ctx.setColumnWidth;
  ctx.setColumnWidth = (el, w) => {
    origSetCol(el, w);
    if (el === noteColumn) currentNoteWidth = Number(el.getAttribute("width"));
  };

  const dragCleanup = ctx.installEmbeddedSplitterDrag(win, state);
  ctx.installReaderLayoutMemory(win, state);

  // 1) Start drag on AI splitter
  splitter.dispatchEvent(new win.MouseEvent("mousedown", { button: 0, clientX: 1058, bubbles: true, cancelable: true }));
  assert.equal(state.embeddedDragging, true, "embeddedDragging must be true during drag");
  assert.ok(doc.documentElement.classList.contains("zai-resizing"), ":root must have .zai-resizing during drag");
  const guide = doc.querySelector(".zai-resizing-guide");
  assert.ok(guide, "ghost guide element must be mounted on mousedown");

  // 2) Fire 20 mousemove events + ResizeObserver + command events during drag
  const rectsAfterMouseDown = rectReads;
  for (let i = 1; i <= 20; i++) {
    win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 1058 - i * 5, bubbles: true }));
    if (i % 4 === 0) {
      raf.flushAll();
      resizeObserverCb?.();
      splitter.dispatchEvent(new win.Event("command"));
    }
  }
  raf.flushAll();

  assert.equal(prefWrites.length, 0, "ZERO Prefs writes allowed during embedded mousemove");
  assert.equal(column.style.width, "380px", "column width must NOT mutate during embedded mousemove");
  assert.equal(rectReads, rectsAfterMouseDown, "ZERO getBoundingClientRect calls during embedded mousemove");
  assert.equal(translationSyncs, 0, "syncFullTranslationHostLayout must be skipped during active drag");
  assert.equal(guide.style.transform, "translate3d(958px, 0, 0)", "guide transform must track clamped offset via GPU translate3d");

  // 3) Commit on mouseup
  win.dispatchEvent(new win.MouseEvent("mouseup", { clientX: 958, bubbles: true }));
  assert.equal(state.embeddedDragging, false, "embeddedDragging cleared on mouseup");
  assert.equal(doc.querySelector(".zai-resizing-guide"), null, "guide removed on mouseup");
  assert.ok(!doc.documentElement.classList.contains("zai-resizing"), ".zai-resizing removed on mouseup");
  assert.equal(column.style.width, "480px", "column width applied ONCE on mouseup (380 + 100)");
  assert.equal(prefWrites.length, 1, "Prefs written ONCE on mouseup");
  assert.equal(prefWrites[0].aiWidth, 480);
  assert.equal(toggleUpdates, 1);
  assert.equal(translationSyncs, 1);

  // 4) Escape cancels drag cleanly without mutating width or writing Prefs
  splitter.dispatchEvent(new win.MouseEvent("mousedown", { button: 0, clientX: 958, bubbles: true, cancelable: true }));
  win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 800, bubbles: true }));
  raf.flushAll();
  win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(state.embeddedDragging, false, "Escape clears embeddedDragging");
  assert.equal(doc.querySelector(".zai-resizing-guide"), null, "Escape removes ghost guide");
  assert.ok(!doc.documentElement.classList.contains("zai-resizing"), "Escape removes .zai-resizing");
  assert.equal(column.style.width, "480px", "Escape preserves original column width");
  assert.equal(prefWrites.length, 1, "Escape must NOT write Prefs");

  // 5) Note splitter ghost-guide drag works and persists noteWidth once
  noteSplitter.dispatchEvent(new win.MouseEvent("mousedown", { button: 0, clientX: 730, bubbles: true, cancelable: true }));
  win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 680, bubbles: true }));
  raf.flushAll();
  assert.equal(noteColumn.style.width, "320px", "noteColumn width untouched during mousemove");
  assert.equal(prefWrites.length, 1);
  win.dispatchEvent(new win.MouseEvent("mouseup", { clientX: 680, bubbles: true }));
  assert.equal(noteColumn.style.width, "370px", "noteColumn width updated once on mouseup");
  assert.equal(prefWrites.length, 2);
  assert.equal(prefWrites[1].noteWidth, 370);

  // 6) Non-drag splitter command uses 300ms debounce (NOT 0ms)
  timers.clear();
  splitter.dispatchEvent(new win.Event("command"));
  assert.equal(timers.size, 1, "command schedules debounced save timer");
  const [{ delay }] = Array.from(timers.values());
  assert.equal(delay, 300, "splitter command debounce must be 300ms, not 0ms");

  // 7) ResizeObserver is rAF-throttled
  const syncsBeforeRO = translationSyncs;
  resizeObserverCb();
  resizeObserverCb();
  resizeObserverCb();
  assert.equal(translationSyncs, syncsBeforeRO, "ResizeObserver must defer work until rAF");
  assert.equal(raf.pendingCount(), 1, "multiple ResizeObserver ticks coalesce into 1 rAF");
  raf.flushAll();
  assert.equal(translationSyncs, syncsBeforeRO + 1, "ResizeObserver fires once per rAF");

  dragCleanup();
  state.layoutCleanup();
}

function testDockedSplitterDragRafCoalescing() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const win = dom.window;
  const doc = win.document;
  Object.defineProperty(win, "innerWidth", { value: 1600, configurable: true });
  const raf = makeControlledRaf(win);

  let rectReads = 0;
  let cssVarWrites = 0;
  let prefWrites = [];
  const prefStore = new Map();

  const origSetProperty = doc.documentElement.style.setProperty.bind(doc.documentElement.style);
  doc.documentElement.style.setProperty = (prop, val) => {
    if (prop.startsWith("--zai-docked-")) cssVarWrites++;
    return origSetProperty(prop, val);
  };

  const column = doc.createElement("div");
  column.setAttribute("width", "420");
  column.getBoundingClientRect = () => {
    rectReads++;
    return { width: 420 };
  };
  const splitter = doc.createElement("div");
  const noteColumn = doc.createElement("div");
  noteColumn.setAttribute("width", "320");
  noteColumn.getBoundingClientRect = () => {
    rectReads++;
    return { width: 320 };
  };
  const noteSplitter = doc.createElement("div");
  doc.body.append(noteSplitter, noteColumn, splitter, column);

  const sidebar = { column, splitter, noteColumn, noteSplitter };
  const entry = {
    mainWindow: win,
    dockedColumnWidth: 420,
    dockedNoteColumnWidth: 320,
  };

  const ctx = vm.createContext({
    WeakMap,
    Math,
    Number,
    String,
    Boolean,
    JSON,
    Date,
    dockedSidebarLayouts: new WeakMap([[sidebar, entry]]),
    Zotero: {
      Prefs: {
        get: (k) => prefStore.get(k),
        set: (k, v) => {
          prefStore.set(k, v);
          prefWrites.push(JSON.parse(v));
        },
      },
    },
    debugZai: () => {},
    errorMessage: (e) => String(e),
    syncFullTranslationHostLayout: () => {},
  });

  vm.runInContext(
    [
      extractVar("DOCKED_AI_SPLITTER_WIDTH"),
      extractVar("DOCKED_NOTE_SPLITTER_WIDTH"),
      extractVar("MIN_ZOTERO_DOCKED_CONTENT_WIDTH"),
      extractVar("READER_LAYOUT_PREF_KEY"),
      extractVar("DEFAULT_AI_COLUMN_WIDTH"),
      extractVar("MIN_AI_COLUMN_WIDTH"),
      extractVar("MAX_AI_COLUMN_WIDTH"),
      extractVar("MIN_NOTE_COLUMN_WIDTH"),
      extractVar("MAX_NOTE_COLUMN_WIDTH"),
      extractFunction("clampWidth"),
      extractFunction("measuredElementWidth"),
      extractFunction("isNoteColumnVisible"),
      extractFunction("setAiColumnWidth"),
      extractFunction("setColumnWidth"),
      extractFunction("loadReaderLayoutPrefs"),
      extractFunction("saveReaderLayoutPrefs"),
      extractFunction("normalizeReaderLayoutPrefs"),
      extractFunction("computeDockedWorkspaceWidths"),
      extractFunction("applyDockedWorkspaceWidths"),
      extractFunction("fitDockedWorkspaceToWindow"),
      extractFunction("installDockedSplitterDrag"),
      extractFunction("installDockedNoteSplitterDrag"),
    ].join("\n"),
    ctx
  );

  const cleanupAi = ctx.installDockedSplitterDrag(entry, sidebar);
  const cleanupNote = ctx.installDockedNoteSplitterDrag(entry, sidebar);

  // 1) AI docked splitter: 10 mousemove events coalesce into 1 rAF with ZERO getBoundingClientRect calls
  splitter.dispatchEvent(new win.MouseEvent("mousedown", { button: 0, clientX: 1180, bubbles: true, cancelable: true }));
  assert.equal(sidebar.dockedDragging, true);
  for (let i = 1; i <= 10; i++) {
    win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 1180 - i * 10, bubbles: true }));
  }
  assert.equal(raf.pendingCount(), 1, "10 docked mousemove events must coalesce to 1 rAF");
  assert.equal(cssVarWrites, 0, "no CSS variable writes before rAF fires");
  assert.equal(prefWrites.length, 0, "no Prefs writes during docked mousemove");

  raf.flushAll();
  assert.equal(rectReads, 0, "ZERO getBoundingClientRect calls during docked AI drag");
  assert.equal(cssVarWrites, 3, "exactly 1 pass of 3 --zai-docked-* CSS vars per rAF frame");
  assert.equal(entry.dockedColumnWidth, 520, "dockedColumnWidth computed purely numerically (1600 - 1080)");

  win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
  assert.equal(sidebar.dockedDragging, false);
  assert.equal(prefWrites.length, 1, "Prefs persisted once on docked mouseup");
  assert.equal(prefWrites[0].dockedAiWidth, 520);

  // 2) Note docked splitter: rAF coalesced with ZERO getBoundingClientRect calls during mousemove
  // Use a narrow window (1420px) where desired AI width (700) is constrained to 432px
  // (1420 - 720 - 8 = 692 available; 692 - 260 min note = 432 effective aiWidth)
  Object.defineProperty(win, "innerWidth", { value: 1420, configurable: true });
  entry.dockedColumnWidth = 700;
  entry.dockedNoteColumnWidth = 300;
  cssVarWrites = 0;
  noteSplitter.dispatchEvent(new win.MouseEvent("mousedown", { button: 0, clientX: 700, bubbles: true, cancelable: true }));
  for (let i = 1; i <= 8; i++) {
    win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 700 - i * 5, bubbles: true }));
  }
  assert.equal(raf.pendingCount(), 1, "8 docked note mousemove events must coalesce to 1 rAF");
  raf.flushAll();
  assert.equal(rectReads, 0, "ZERO getBoundingClientRect calls during docked note drag");
  assert.equal(cssVarWrites, 3, "exactly 1 pass of 3 --zai-docked-* CSS vars per rAF frame");
  // Expected desiredNote = 1420 - 660 - 432 (effective aiWidth, NOT raw 700) - 4 - 4 = 320
  assert.equal(entry.dockedNoteColumnWidth, 320, "docked note drag must use effective constrained aiWidth");
  win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
  assert.equal(prefWrites.length, 2, "noteWidth persisted once on docked note mouseup");
  assert.equal(prefWrites[1].noteWidth, 320);

  cleanupAi();
  cleanupNote();
}

function testCssGuardsAndStartScriptSyntax() {
  assert.ok(!sidebarCss.includes("color-mix("), "sidebar.css must NEVER use color-mix()");

  const noteRow1Match = sidebarCss.match(/\.zai-note-head-row1\s*\{[^}]+\}/);
  assert.ok(noteRow1Match, "missing .zai-note-head-row1 rule");
  assert.match(noteRow1Match[0], /flex-direction:\s*row;/);
  assert.match(noteRow1Match[0], /flex-wrap:\s*nowrap;/);

  const actionBarMatch = sidebarCss.match(/\.composer-action-bar\s*\{[^}]+\}/);
  assert.ok(actionBarMatch, "missing .composer-action-bar rule");
  assert.match(actionBarMatch[0], /flex-direction:\s*row;/);
  assert.match(actionBarMatch[0], /flex-wrap:\s*nowrap;/);

  const messagesMatch = sidebarCss.match(/\.messages\s*\{[^}]+\}/);
  assert.ok(messagesMatch && /contain:\s*layout style;/.test(messagesMatch[0]), ".messages must set contain: layout style");

  const bubbleMatch = sidebarCss.match(/\.bubble\s*\{[^}]+\}/);
  assert.ok(bubbleMatch && /contain:\s*layout style;/.test(bubbleMatch[0]), ".bubble must set contain: layout style");

  assert.match(sidebarCss, /:root\.zai-resizing\s+iframe,\s*:root\.zai-resizing\s+browser\s*\{[^}]*pointer-events:\s*none\s*!important/s);
  assert.match(sidebarCss, /\.zai-resizing-guide\s*\{[^}]*will-change:\s*transform/s);

  const startPs1 = fs.readFileSync(startScriptPath, "utf8");
  assert.ok(startPs1.includes("[switch]$PurgeCaches"), "Start-Zotero.ps1 must expose -PurgeCaches switch");
  assert.ok(startPs1.includes("startupCache.8.little"), "Start-Zotero.ps1 must check startupCache.8.little");
  assert.ok(startPs1.includes("webext.sc.lz4"), "Start-Zotero.ps1 must check startupCache\\webext.sc.lz4");
  assert.ok(!startPs1.includes("addonStartup.json.lz4"), "Start-Zotero.ps1 must NOT compare against addonStartup.json.lz4");
  assert.ok(startPs1.includes("-purgecaches"), "Start-Zotero.ps1 must append -purgecaches when stale");

  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$e=$null;$null=[System.Management.Automation.Language.Parser]::ParseFile('${startScriptPath.replace(/'/g, "''")}',[ref]$null,[ref]$e);if($e.Count -gt 0){$e|Write-Error;exit 1}`,
      ],
      { stdio: "pipe" }
    );
  }
}

(async () => {
  testStylesheetDeduplication();
  await testDarkModeStyleDisabledInLightMode();
  testEmbeddedGhostGuideDragAndLayoutMemory();
  testDockedSplitterDragRafCoalescing();
  testCssGuardsAndStartScriptSyntax();
  console.log("Resize performance & startupCache hygiene checks passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
