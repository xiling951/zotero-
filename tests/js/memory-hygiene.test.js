const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scriptsDir = path.join(__dirname, "../../src/plugins/zotero-ai-sidebar@local/content/scripts");
const bundle = fs.readFileSync(path.join(scriptsDir, "zotero-ai-sidebar.js"), "utf8");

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

function createMockEventTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${!!capture}`;
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${!!capture}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${!!capture}`;
      for (const fn of Array.from(listeners.get(key) ?? [])) {
        fn(event);
      }
    },
    listenerCount(type, capture) {
      if (type == null) {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      }
      return listeners.get(`${type}:${!!capture}`)?.size ?? 0;
    },
  };
}

function createMockWindow(opts = {}) {
  const target = createMockEventTarget();
  const docTarget = createMockEventTarget();
  const elements = new Map();
  if (opts.withCopyNodes) {
    for (const id of ["cmd_copy", "key_copy", "editMenuCommands", "editMenuKeys"]) {
      elements.set(id, createMockEventTarget());
    }
  }
  const intervals = new Map();
  let nextIntervalID = 1;
  const win = {
    ...target,
    closed: false,
    frameElement: opts.frameElement ?? null,
    document: {
      ...docTarget,
      defaultView: null,
      getElementById: (id) => elements.get(id) ?? null,
    },
    elements,
    intervals,
    setInterval(fn) {
      const id = nextIntervalID++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    tickIntervals() {
      for (const fn of Array.from(intervals.values())) fn();
    },
    getSelection() {
      return null;
    },
  };
  win.document.defaultView = win;
  return win;
}

async function testM1PromptShortcutsAndCopyHandlerCleanup() {
  assert.ok(
    bundle.includes("const installedTargets = /* @__PURE__ */ new WeakSet();"),
    "installSidebarCopyHandler must track installedTargets in a WeakSet"
  );
  assert.ok(
    !bundle.includes("const installedTargets = [];"),
    "installedTargets must not be a strong array"
  );

  const mainWin = createMockWindow({ withCopyNodes: true });
  const readerWin1 = createMockWindow({ withCopyNodes: true });
  const readerWin2 = createMockWindow({ withCopyNodes: true, frameElement: { isConnected: true } });
  let currentReaderWindows = [readerWin1];
  const sidebar = {
    column: createMockEventTarget(),
    noteColumn: createMockEventTarget(),
  };

  const ctx = vm.createContext({
    WeakSet,
    Map,
    Array,
    getActiveReader: () => ({ _iframeWindow: currentReaderWindows[0] }),
    activeReaderWindows: () => currentReaderWindows,
    installDescendantFrameCopyHandlers: () => {},
    findActiveNoteEditor: () => null,
    handleImmersiveModeShortcut: () => false,
    handleQuickAskShortcut: () => false,
    handleMaterialPickShortcut: () => false,
    handleReaderTaskEscape: () => false,
    handleReaderPromptShortcut: () => {},
    copySidebarSelectionFromEvent: () => {},
    handleSidebarCopyEvent: () => {},
    isCopyCommandEvent: () => false,
    selectionBelongsToSidebar: () => false,
    serializeSidebarSelectionForClipboard: () => "",
    cacheSidebarSelection: () => {},
  });

  vm.runInContext(
    [
      extractFunction("isWindowStale"),
      extractFunction("installReaderPromptShortcutHandler"),
      extractFunction("installSidebarCopyHandler"),
    ].join("\n"),
    ctx
  );

  // 1) Prompt shortcut handler: pagehide cleanup + stale window pruning
  ctx.installReaderPromptShortcutHandler(mainWin, sidebar);
  assert.equal(mainWin.listenerCount("keydown", true), 1);
  assert.equal(readerWin1.listenerCount("keydown", true), 1);
  assert.equal(readerWin1.listenerCount("unload", false), 1);
  assert.equal(readerWin1.listenerCount("pagehide", false), 1);

  readerWin1.dispatch("pagehide", { target: readerWin1 }, false);
  assert.equal(readerWin1.listenerCount("keydown", true), 0, "closed reader tab removes keydown listener");
  assert.equal(readerWin1.listenerCount("unload", false), 0);
  assert.equal(readerWin1.listenerCount("pagehide", false), 0);
  assert.equal(mainWin.listenerCount("keydown", true), 1, "main window shortcut remains active");

  // Second reader window closes silently (closed = true without unload) -> pruned on next scan tick
  currentReaderWindows = [readerWin2];
  mainWin.tickIntervals();
  assert.equal(readerWin2.listenerCount("keydown", true), 1);
  currentReaderWindows = [];
  readerWin2.closed = true;
  mainWin.tickIntervals();
  assert.equal(readerWin2.listenerCount("keydown", true), 0, "stale reader window pruned on scan");

  sidebar.promptShortcutCleanup();
  assert.equal(mainWin.listenerCount("keydown", true), 0);
  assert.equal(mainWin.intervals.size, 0);

  // 2) Copy handler: unload cleans window + document + menu targets, detached iframe pruned on scan
  const copyReader1 = createMockWindow({ withCopyNodes: true });
  const copyReader2 = createMockWindow({ withCopyNodes: true, frameElement: { isConnected: true } });
  currentReaderWindows = [copyReader1];
  ctx.installSidebarCopyHandler(mainWin, sidebar);
  assert.equal(copyReader1.listenerCount("keydown", true), 1);
  assert.equal(copyReader1.document.listenerCount("copy", true), 1);
  assert.equal(copyReader1.elements.get("cmd_copy").listenerCount("command", true), 1);

  copyReader1.dispatch("unload", { target: copyReader1 }, false);
  assert.equal(copyReader1.listenerCount("keydown", true), 0);
  assert.equal(copyReader1.document.listenerCount("copy", true), 0);
  assert.equal(copyReader1.elements.get("cmd_copy").listenerCount("command", true), 0);
  assert.equal(mainWin.listenerCount("keydown", true), 1, "main window copy handler intact");

  currentReaderWindows = [copyReader2];
  mainWin.tickIntervals();
  assert.equal(copyReader2.listenerCount("copy", true), 1);
  assert.equal(copyReader2.elements.get("key_copy").listenerCount("keydown", true), 1);

  currentReaderWindows = [];
  copyReader2.frameElement.isConnected = false;
  mainWin.tickIntervals();
  assert.equal(copyReader2.listenerCount("copy", true), 0, "detached iframe pruned on scan");
  assert.equal(copyReader2.elements.get("key_copy").listenerCount("keydown", true), 0);

  sidebar.copyHandlerCleanup();
  assert.equal(mainWin.listenerCount("keydown", true), 0);
  assert.equal(mainWin.intervals.size, 0);
}

async function testM1ReaderByAttachmentIDPruning() {
  const win1 = createMockWindow();
  const win2 = createMockWindow();
  const win3 = createMockWindow();
  const r1 = { _item: { id: 101 }, _iframeWindow: win1 };
  const r2 = { _item: { id: 102 }, _iframeWindow: win2 };
  const r3 = { _item: { id: 103 }, _iframeWindow: win3 };
  const liveReaders = [r1, r2, r3];

  const ctx = vm.createContext({
    Map,
    WeakSet,
    Array,
    Zotero: {
      Reader: {
        _readers: liveReaders,
      },
    },
    getActiveReaderForItem: () => null,
    readerConversationItemID: () => 1,
    debugZai: () => {},
  });

  vm.runInContext(
    [
      extractVar("readerByAttachmentID"),
      extractVar("trackedReaderWindows"),
      extractFunction("readerAttachmentID"),
      extractFunction("allZoteroReaders"),
      extractFunction("readerHasAttachmentID"),
      extractFunction("activeReaderWindows"),
      extractFunction("isWindowStale"),
      extractFunction("isReaderAlive"),
      extractFunction("pruneClosedReaders"),
      extractFunction("trackReaderForAttachment"),
      extractFunction("getReaderForAttachmentOrItem"),
    ].join("\n"),
    ctx
  );

  ctx.trackReaderForAttachment(101, r1);
  ctx.trackReaderForAttachment(102, r2);
  ctx.trackReaderForAttachment(103, r3);
  assert.equal(ctx.readerByAttachmentID.size, 3);
  assert.equal(ctx.getReaderForAttachmentOrItem({}, 1, 101), r1);

  // Close r1 via unload -> deleted immediately
  win1.dispatch("unload", { target: win1 }, false);
  assert.equal(ctx.readerByAttachmentID.has(101), false, "unload deletes closed reader entry");

  // Close r2 by removing from Zotero.Reader._readers (no unload) -> evicted on read
  liveReaders.splice(liveReaders.indexOf(r2), 1);
  assert.equal(ctx.getReaderForAttachmentOrItem({}, 1, 102), null);
  assert.equal(ctx.readerByAttachmentID.has(102), false, "stale reader evicted on lookup");

  // Close r3 via closed flag -> evicted by pruneClosedReaders
  r3.closed = true;
  ctx.pruneClosedReaders();
  assert.equal(ctx.readerByAttachmentID.size, 0, "pruneClosedReaders drops closed readers");
}

async function testM2BoundedLRUCachesAndClear() {
  const ctx = vm.createContext({
    Map,
    WeakMap,
    JSON,
    Promise,
    PAPER_FIGURE_THUMBNAIL_WIDTH: 360,
    paperFigureListCache: new Map([[1, { sourceStamp: "s", figures: [] }]]),
    renderPaperFigureDataUrl: async (fig) => `data:image/png;base64,${fig.id}`,
    loadPreview: async (arxivId, sourcePath) => ({ sourcePath, previewUrl: `data:${arxivId}:${sourcePath}` }),
    loadArxivSectionsForArxivId: async (id) => [{ title: id }],
  });

  vm.runInContext(
    [
      extractFunction("lruGet"),
      extractFunction("lruSet"),
      extractVar("ASSET_PREVIEW_CACHE_MAX"),
      extractVar("assetPreviewCaches"),
      extractFunction("cachedPreview"),
      extractFunction("clearPaperFigureCache"),
      extractVar("PAPER_FIGURE_DATA_URL_CACHE_MAX"),
      extractVar("paperFigureDataUrlCache"),
      extractFunction("readPaperFigureDataUrl"),
      extractVar("OVERVIEW_SECTION_CACHE_MAX"),
      extractVar("overviewSectionCache"),
      extractFunction("cachedArxivSections"),
    ].join("\n"),
    ctx
  );

  assert.equal(ctx.PAPER_FIGURE_DATA_URL_CACHE_MAX, 40);
  assert.equal(ctx.ASSET_PREVIEW_CACHE_MAX, 30);
  assert.equal(ctx.OVERVIEW_SECTION_CACHE_MAX, 30);

  // 1) paperFigureDataUrlCache cap 40 + LRU touch + clearPaperFigureCache
  for (let i = 1; i <= 40; i++) {
    await ctx.readPaperFigureDataUrl({ id: `fig-${i}` }, {}, 360, "K1");
  }
  assert.equal(ctx.paperFigureDataUrlCache.size, 40);
  // Touch fig-1 so fig-2 becomes oldest
  await ctx.readPaperFigureDataUrl({ id: "fig-1" }, {}, 360, "K1");
  for (let i = 41; i <= 45; i++) {
    await ctx.readPaperFigureDataUrl({ id: `fig-${i}` }, {}, 360, "K1");
  }
  assert.equal(ctx.paperFigureDataUrlCache.size, 40, "paperFigureDataUrlCache capped at 40");
  assert.ok(ctx.paperFigureDataUrlCache.has("fig-1:360:K1"), "recently accessed key kept by LRU");
  assert.ok(!ctx.paperFigureDataUrlCache.has("fig-2:360:K1"), "oldest untouched key evicted");

  ctx.clearPaperFigureCache();
  assert.equal(ctx.paperFigureListCache.size, 0);
  assert.equal(ctx.paperFigureDataUrlCache.size, 0, "clearPaperFigureCache also clears data URL cache");

  // 2) assetPreviewCaches cap 30
  const doc = {};
  for (let i = 1; i <= 30; i++) {
    await ctx.cachedPreview("2501.00001", `img-${i}.png`, doc, "mk");
  }
  await ctx.cachedPreview("2501.00001", "img-1.png", doc, "mk");
  for (let i = 31; i <= 35; i++) {
    await ctx.cachedPreview("2501.00001", `img-${i}.png`, doc, "mk");
  }
  const docCache = ctx.assetPreviewCaches.get(doc);
  assert.equal(docCache.size, 30, "assetPreviewCaches per-doc map capped at 30");
  assert.ok(docCache.has(JSON.stringify(["2501.00001", "mk", "img-1.png"])));
  assert.ok(!docCache.has(JSON.stringify(["2501.00001", "mk", "img-2.png"])));

  // 3) overviewSectionCache cap 30
  for (let i = 1; i <= 30; i++) {
    await ctx.cachedArxivSections(`2501.${String(i).padStart(5, "0")}`);
  }
  await ctx.cachedArxivSections("2501.00001");
  for (let i = 31; i <= 35; i++) {
    await ctx.cachedArxivSections(`2501.${String(i).padStart(5, "0")}`);
  }
  assert.equal(ctx.overviewSectionCache.size, 30, "overviewSectionCache capped at 30");
  assert.ok(ctx.overviewSectionCache.has("2501.00001"));
  assert.ok(!ctx.overviewSectionCache.has("2501.00002"));
}

async function testM3TimersPollingCacheAndCompactJson() {
  // 1) SELECTION_MONITOR_MS === 200
  const selCtx = vm.createContext({});
  vm.runInContext(extractVar("SELECTION_MONITOR_MS"), selCtx);
  assert.equal(selCtx.SELECTION_MONITOR_MS, 200, "SELECTION_MONITOR_MS must be relaxed to 200ms");

  // 2) onMainWindowUnload clears watchPreferencesPane timer
  const winA = createMockWindow();
  const winB = createMockWindow();
  const prefCtx = vm.createContext({
    WeakSet,
    windowSidebars: new Map(),
    saveVisibleNoteBeforeSwitch: async () => {},
    unregisterSidebarForWindow: () => {},
    ztoolkit: { unregisterAll: () => {} },
    byID: () => null,
    setupPreferencesPane: () => {},
    tryFocusPendingPreference: () => {},
  });
  vm.runInContext(
    [
      extractVar("preferenceWatchWindows"),
      extractVar("preferenceWatchTimers"),
      extractFunction("watchPreferencesPane"),
      extractFunction("stopPreferenceWatcherForWindow"),
      extractFunction("stopPreferenceWatchers"),
      extractFunction("onMainWindowUnload"),
    ].join("\n"),
    prefCtx
  );

  prefCtx.watchPreferencesPane(winA);
  prefCtx.watchPreferencesPane(winB);
  assert.equal(prefCtx.preferenceWatchTimers.length, 2);
  assert.equal(winA.intervals.size, 1);
  assert.equal(winB.intervals.size, 1);

  await prefCtx.onMainWindowUnload(winA);
  assert.equal(winA.intervals.size, 0, "unloaded window clears its preference watcher timer");
  assert.equal(winB.intervals.size, 1, "other open main window keeps its timer");
  assert.equal(prefCtx.preferenceWatchTimers.length, 1);

  await prefCtx.onMainWindowUnload(winB);
  assert.equal(winB.intervals.size, 0);
  assert.equal(prefCtx.preferenceWatchTimers.length, 0);

  // 3) CACHE_FILE mtime/size read cache + invalidation + compact JSON
  let diskContent = JSON.stringify({ "item:10": { pinned: true, fullText: "hello world", charCount: 11, capturedAt: "2026-01-01", source: "full_pdf" } });
  let diskExists = true;
  let diskMtime = 1000;
  let readCalls = 0;
  let lastWritten = null;

  const cacheCtx = vm.createContext({
    Promise,
    JSON,
    Date,
    Number,
    String,
    Array,
    appendLocalPath: (dir, file) => `${dir}/${file}`,
    globalThis: null,
  });
  cacheCtx.globalThis = cacheCtx;
  cacheCtx.IOUtils = {
    async stat() {
      if (!diskExists) {
        const err = new Error("NotFoundError");
        err.name = "NotFoundError";
        throw err;
      }
      return { size: Buffer.byteLength(diskContent, "utf8"), lastModified: diskMtime };
    },
  };
  cacheCtx.Zotero = {
    DataDirectory: { dir: "/data" },
    Profile: { dir: "/profile" },
    File: {
      async getContentsAsync() {
        readCalls++;
        if (!diskExists) throw new Error("ENOENT");
        return diskContent;
      },
      async putContentsAsync(_p, content) {
        lastWritten = content;
        diskContent = content;
        diskExists = true;
        diskMtime += 100;
      },
    },
  };

  vm.runInContext(
    [
      extractVar("CACHE_FILE"),
      extractVar("writeQueue2"),
      extractVar("paperCacheReadMemo"),
      extractFunction("getZotero"),
      extractFunction("cacheDir"),
      extractFunction("cachePath"),
      extractFunction("entryKey"),
      extractFunction("isRecord4"),
      extractFunction("invalidatePaperCacheReadCache"),
      extractFunction("isPaperCacheNotFoundError"),
      extractFunction("statPaperCacheFile"),
      extractFunction("readFile"),
      extractFunction("writeFile"),
      extractFunction("normalizeEntry"),
      extractFunction("loadEntry"),
      extractFunction("mutateEntry"),
      extractFunction("freezeFullText"),
      extractFunction("getFrozenFullText"),
      extractFunction("isPaperPinned"),
      extractFunction("setPaperPinned"),
    ].join("\n"),
    cacheCtx
  );

  assert.equal(await cacheCtx.isPaperPinned(10), true);
  assert.equal(readCalls, 1, "first read hits disk");
  assert.equal(await cacheCtx.isPaperPinned(10), true);
  assert.equal(await cacheCtx.getFrozenFullText(10), "hello world");
  assert.equal(readCalls, 1, "repeated reads with unchanged mtime/size use in-memory cache");

  // External modification changes mtime -> cache invalidated & re-read
  diskContent = JSON.stringify({ "item:10": { pinned: false, fullText: "updated text", charCount: 12, capturedAt: "2026-01-02", source: "full_pdf" } });
  diskMtime += 50;
  assert.equal(await cacheCtx.isPaperPinned(10), false);
  assert.equal(readCalls, 2, "mtime/size change triggers fresh disk read");

  // Write via setPaperPinned -> compact JSON (no pretty newlines) + updates cache
  await cacheCtx.setPaperPinned(10, true);
  assert.ok(lastWritten && !lastWritten.includes("\n  "), "CACHE_FILE must be written as compact JSON");
  assert.equal(JSON.parse(lastWritten)["item:10"].pinned, true);
  assert.equal(await cacheCtx.isPaperPinned(10), true);
  assert.equal(readCalls, 2, "read right after write uses refreshed in-memory cache");

  // External deletion -> cache invalidated, defaults returned without disk read
  diskExists = false;
  assert.equal(await cacheCtx.getFrozenFullText(10), null);
  assert.equal(await cacheCtx.isPaperPinned(10), true);
  assert.equal(readCalls, 2, "deleted file short-circuits cleanly without stale cache");

  // 4) HISTORY_FILE compact JSON write
  let writtenHistory = null;
  const histCtx = vm.createContext({
    JSON,
    getZotero3: () => ({
      Profile: { dir: "/profile" },
      File: {
        async putContentsAsync(_p, content) {
          writtenHistory = content;
        },
      },
    }),
    historyDir: () => "/data",
  });
  vm.runInContext(
    [
      extractVar("HISTORY_FILE"),
      extractFunction("chatHistoryPath"),
      extractFunction("appendLocalFile"),
      extractFunction("writeThreads"),
    ].join("\n"),
    histCtx
  );
  const sampleThreads = { "item:1": { conversations: [{ id: "c1", messages: [{ role: "user", content: "hi" }] }] } };
  await histCtx.writeThreads(sampleThreads);
  assert.ok(writtenHistory && !writtenHistory.includes("\n  "), "HISTORY_FILE must be written as compact JSON");
  assert.deepEqual(JSON.parse(writtenHistory), sampleThreads);
}

(async () => {
  await testM1PromptShortcutsAndCopyHandlerCleanup();
  await testM1ReaderByAttachmentIDPruning();
  await testM2BoundedLRUCachesAndClear();
  await testM3TimersPollingCacheAndCompactJson();
  console.log("Memory hygiene (M1-M3): closed-tab cleanup, reader pruning, LRU caches, unload timer cleanup, polling & compact JSON passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
