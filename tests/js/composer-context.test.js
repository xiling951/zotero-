const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const scripts = path.join(__dirname, "../../src/plugins/zotero-ai-sidebar@local/content/scripts");
const bundle = fs.readFileSync(path.join(scripts, "zotero-ai-sidebar.js"), "utf8");
const runtime = fs.readFileSync(path.join(scripts, "chatgpt-runtime.js"), "utf8");
const turn = () => new Promise(resolve => setImmediate(resolve));
function extract(name) {
  const start = bundle.search(new RegExp("\n  (?:async )?function " + name + "\\("));
  assert.notEqual(start, -1, name);
  const end = bundle.indexOf("\n  }\n", start);
  assert.notEqual(end, -1, name);
  return bundle.slice(start, end + 4);
}

async function modelCatalog() {
  const dom = new JSDOM("<main></main>");
  const doc = dom.window.document;
  const mount = doc.querySelector("main");
  const preset = {
    id: "one", model: "gpt-6.1-sol", models: ["gpt-6.1-sol"],
    extras: { authMode: "chatgpt_oauth", accountRef: "account-one", agentPermissionMode: "yolo" }
  };
  const other = {
    id: "two", model: "other-model", models: ["other-model"],
    extras: { authMode: "chatgpt_oauth", accountRef: "account-two" }
  };
  const state = { presets: [preset, other], selectedId: preset.id };
  const preferences = new Map([["extensions.zotero-ai-sidebar.presets", JSON.stringify(state.presets)]]);
  let requests = 0, accountIsConnected = true, pending;
  const env = {
    Zotero: {
      Profile: { dir: "fixture" }, Prefs: {
        get: key => preferences.get(key), set: (key, value) => preferences.set(key, value)
      }
    },
    PathUtils: { join: (...parts) => parts.join("/") },
    ctx: {
      createChatGPTAuth: () => ({
        accounts: () => [{ accountRef: "account-one", planEnabled: true, connected: accountIsConnected }]
      }),
      createChatGPTWriteGuard: () => () => {},
      createChatGPTProvider: () => ({
        models: ref => {
          assert.equal(ref, "account-one");
          requests++;
          return pending;
        }
      })
    }
  };
  const context = vm.createContext({
    states2: new WeakMap([[mount, state]]), uiText: (_zh, en) => en, errorMessage: error => error.message,
    selectedPreset: () => state.presets.find(item => item.id === state.selectedId),
    selectedChatPreset: () => context.selectedPreset(),
    isChatGPTPreset: value => value?.extras?.authMode === "chatgpt_oauth",
    initializeChatGPT: () => service,
    el: (_doc, tag, cls, text) => Object.assign(doc.createElement(tag), { className: cls, textContent: text ?? "" }),
    conversationIsSending: () => false,
    withModelPreservingReasoningEffort: (p, model) => ({ ...p, model }),
    upsertPreset: (_, next) => { state.presets = state.presets.map(p => p.id === next.id ? next : p); },
    persist: () => preferences.set("extensions.zotero-ai-sidebar.presets", JSON.stringify(state.presets)),
    updateToolbarOption: () => {}, renderPanel: () => {}
  });
  vm.runInContext(runtime + extract("renderModelSwitcher"), context);
  const service = context.createZoteroChatGPT(env);
  service.configureTransport({});
  const modelList = [
    { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
    { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra" },
    { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol" }
  ];
  let finish;
  pending = new Promise(resolve => { finish = resolve; });
  mount.append(context.renderModelSwitcher(doc, mount, state));
  const trigger = mount.querySelector(".model-switcher-trigger");
  trigger.click();
  const concurrent = service.refreshModelCatalog(preset.id, preset.extras.accountRef);
  assert.equal(requests, 1, "a one-model account has a picker and pending catalog requests are shared");
  finish(modelList);
  await concurrent;
  await turn();
  assert.equal(trigger.textContent, "gpt-6.1-sol");
  assert.deepEqual([...mount.querySelectorAll(".model-switcher-item")].map(button => button.textContent),
    ["GPT-6.2-Sol", "GPT-6.2-Astra", "GPT-6.1-Sol"]);
  mount.querySelector('[title="gpt-6.2-sol"]').click();
  const saved = () => JSON.parse(preferences.get("extensions.zotero-ai-sidebar.presets"));
  assert.equal(saved()[0].model, "gpt-6.2-sol");
  assert.equal(saved()[0].extras.agentPermissionMode, "yolo");
  assert.deepEqual(saved()[1], other);
  assert.equal(await service.refreshModelCatalog(preset.id, preset.extras.accountRef, true), null);
  assert.equal(requests, 1);

  pending = Promise.resolve([]);
  await assert.rejects(service.refreshModelCatalog(preset.id, preset.extras.accountRef), /no selectable models/);
  assert.equal(saved()[0].model, "gpt-6.2-sol");
  pending = new Promise(resolve => { finish = resolve; });
  const late = service.refreshModelCatalog(preset.id, preset.extras.accountRef);
  accountIsConnected = false;
  finish([{ slug: "unavailable-after-signout", displayName: "Unavailable" }]);
  assert.equal(await late, null);
  assert.equal(saved()[0].model, "gpt-6.2-sol");
  dom.window.close();
}

async function currentPdf() {
  const item = id => ({ id, parentID: 1, isPDFAttachment: () => true });
  const items = new Map([[2, item(2)], [3, item(3)], [4, { ...item(4), parentID: 5 }]]);
  const sourcesRead = [];
  const reader = { itemID: 3 };
  const win = {};
  const source = {
    async getParsedPdfText(id, options) {
      sourcesRead.push(["parsed", id]);
      assert.ok(options?.attachmentOnly || id === 1);
      return id === 2 ? "parsed A exactly" : null;
    },
    async getFullText() { throw new Error("Do not read parent or sibling text for a bound turn"); }
  };
  const context = vm.createContext({
    Zotero: { Items: { get: id => items.get(id) } },
    getZ: () => ({
      PDFWorker: {
        async getFullText(id, maxPages) {
          sourcesRead.push(["worker", id]);
          assert.equal(maxPages, null);
          return { text: "extracted B exactly" };
        }
      }
    }),
    readFulltextCache: async (_, item) => { sourcesRead.push(["index", item.id]); return ""; },
    DEFAULT_CONTEXT_POLICY: { fullTextCacheReadCharLimit: 100 },
    uiText: (_zh, en) => en,
    truncateByTokenBudget: (text, cap) => text.slice(0, cap),
    getFrozenFullText: async () => "legacy parent text from A",
    freezeFullText: async () => { throw new Error("bound PDF turns must not write to the parent cache"); },
    isArxivTocBlock: () => false,
    isPaperPinned: async () => true,
    buildArxivTocFrontBlock: async () => { throw new Error("bound PDF turns must not substitute LaTeX"); },
    getActiveReader: window => { assert.equal(window, win); return reader; },
    hostWindowForMount: () => win
  });
  vm.runInContext([
    "getItem", "isPdf", "conversationItemID", "readerAttachmentID", "currentPdfAttachment",
    "pdfAttachmentForItem", "readCurrentPdfText", "currentItemID", "getToolPdfText", "resolvePinnedFullText"
  ].map(extract).join("\n"), context);
  const policy = { fullPdfTokenBudget: 12 };
  const captured = context.currentPdfAttachment({}, 1).id;
  reader.itemID = 2;
  assert.equal(await context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: captured, pinned: true }),
    "extracted B ", "queued turn keeps the PDF selected when it was submitted");
  assert.deepEqual(sourcesRead, [["parsed", 3], ["index", 3], ["worker", 3]]);
  assert.equal(await context.getToolPdfText({ source, itemID: 1, pdfAttachmentID: 2 }, 1), "parsed A exactly");
  assert.equal(await context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: 3, pinned: false }), undefined);
  assert.equal(await context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: 3, pinned: true, suppressPinned: true }), undefined);
  assert.equal(await context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: 2, pinned: false, force: true }), "parsed A exa");
  await assert.rejects(context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: 4, pinned: true }), /current PDF/);
  items.get(3).deleted = true;
  await assert.rejects(context.resolvePinnedFullText(1, source, policy, { pdfAttachmentID: 3, pinned: true }), /current PDF/);
  assert.ok(extract("sendMessage").includes("{ pdfAttachmentID, pdfFullTextPinned: state.paperPinned === true }"));
  assert.ok(extract("streamAssistant").includes("pdfAttachmentID,\n            pinned: userMessage.context?.pdfFullTextPinned"));
}

(async () => {
  await modelCatalog();
  await currentPdf();
  console.log("Composer: refreshed account-scoped GPT models and attachment-bound full-text requests passed.");
})().catch(error => { console.error(error); process.exitCode = 1; });
