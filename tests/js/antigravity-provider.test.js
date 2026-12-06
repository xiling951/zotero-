const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const pluginDir = path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local');
const providerSrc = fs.readFileSync(path.join(pluginDir, 'content/scripts/antigravity-provider.js'), 'utf8');
const runtimeSrc = fs.readFileSync(path.join(pluginDir, 'content/scripts/antigravity-runtime.js'), 'utf8');
const bundleSrc = fs.readFileSync(path.join(pluginDir, 'content/scripts/zotero-ai-sidebar.js'), 'utf8');
const prefsXhtml = fs.readFileSync(path.join(pluginDir, 'content/preferences.xhtml'), 'utf8');

function makeSseResponse(events, options = {}) {
  const payload = events.map(ev => 'data: ' + JSON.stringify(ev) + '\n\n').join('');
  const encoded = new TextEncoder().encode(payload);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= encoded.length) {
        if (!options.hang) controller.close();
        return;
      }
      const end = Math.min(offset + 7, encoded.length);
      controller.enqueue(encoded.slice(offset, end));
      offset = end;
    }
  }), { status: options.status || 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function createRuntimeFixture(fetchImpl) {
  const prefs = new Map();
  const sandbox = vm.createContext({
    Map, Set, Error, String, JSON, Array, Object, Number, SyntaxError, Math,
    URL, AbortController, TextDecoder, setTimeout, clearTimeout,
    fetch: fetchImpl
  });
  vm.runInContext(providerSrc, sandbox);
  vm.runInContext(runtimeSrc, sandbox);

  const Zotero = {
    Prefs: {
      get(key) { return prefs.has(key) ? prefs.get(key) : null; },
      set(key, val) { prefs.set(key, val); }
    }
  };
  const runtime = sandbox.createZoteroAntigravity({ Zotero, Services: {}, ctx: sandbox, rootURI: 'chrome://zotero-ai-sidebar/' });
  return { runtime, prefs, sandbox };
}

(async () => {
  // 1. Runtime preset creation, credentials, loopback guard, health & catalog refresh
  const requests = [];
  const { runtime, prefs } = createRuntimeFixture(async (url, opts) => {
    requests.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
    if (url.endsWith('/health')) {
      return Response.json({
        status: 'ok',
        service: 'zotero-antigravity-bridge',
        version: '1.0.0',
        agyAvailable: true,
        activeProcess: false,
        activeSessions: 0,
        idleTimeoutSec: 600
      });
    }
    if (url.includes('/v1/models')) {
      return Response.json({
        defaultModel: 'gemini-3.8-flash-low',
        models: [
          { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
          { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' }
        ]
      });
    }
    if (url.endsWith('/v1/chat/stream')) {
      return makeSseResponse([
        { type: 'status', message: '已连接本地 Antigravity 会话' },
        { type: 'text_delta', text: '阈值电压是' },
        { type: 'text_delta', text: '沟道导通的关键参数。' },
        { type: 'usage', input: 100, output: 24, cacheRead: 70 },
        { type: 'done' }
      ]);
    }
    throw new Error('Unexpected URL: ' + url);
  });

  const preset = runtime.createPreset();
  assert.equal(runtime.isPreset(preset), true);
  assert.equal(runtime.available(preset), true);
  assert.equal(preset.apiKey, '');
  assert.equal(preset.model, 'gemini-3.8-flash-low');
  assert.equal(preset.baseUrl, 'http://127.0.0.1:8895');
  assert.equal(preset.extras.authMode, 'antigravity_local');

  // Non-loopback bridgeUrl must be rejected by available() and stream()
  const badPreset = runtime.createPreset({ bridgeUrl: 'https://evil.example.com' });
  assert.equal(runtime.available(badPreset), false);
  const badChunks = [];
  for await (const c of runtime.provider().stream([{ role: 'user', content: 'hi' }], '', badPreset, new AbortController().signal)) {
    badChunks.push(c);
  }
  assert.match(badChunks[0].message, /回环地址/);

  // Health + testConnectivity + model catalog refresh preserving selection
  const conn = await runtime.testConnectivity(preset);
  assert.equal(conn.preset.extras.testStatus, 'ok');
  assert.equal(conn.preset.models.length, 3);
  assert.equal(conn.preset.model, 'gemini-3.8-flash-low');
  assert.equal(conn.preset.extras.modelNames['claude-sonnet-5-5-low'], 'Claude Sonnet 5.5 (Low)');

  // Persisted refresh via preset ID (used by renderModelSwitcher)
  const customSelected = runtime.createPreset({ id: 'ag-saved', model: 'gemini-4-neon-low' });
  prefs.set('extensions.zotero-ai-sidebar.presets', JSON.stringify([customSelected]));
  const updated = await runtime.refreshModelCatalog('ag-saved', { automatic: false });
  assert.equal(updated.model, 'gemini-4-neon-low', 'valid selected model must be preserved');
  assert.equal(updated.models.length, 3);
  const savedAfter = JSON.parse(prefs.get('extensions.zotero-ai-sidebar.presets'));
  assert.equal(savedAfter[0].models.length, 3);

  // 2. Streaming with pinnedFullText + inline screenshot image (exempt from prose limit)
  const screenshot = 'data:image/png;base64,' + 'A'.repeat(1500000);
  const chunks = [];
  for await (const c of runtime.provider().stream(
    [{ role: 'user', content: '请解释图 2 中的拟合曲线', images: [{ dataUrl: screenshot }] }],
    '中文论文伴读助手',
    preset,
    new AbortController().signal,
    { promptCacheKey: 'item-42', pinnedFullText: '论文摘要与方法节全文。' }
  )) {
    chunks.push(c);
  }
  assert.equal(chunks.some(c => c.type === 'error'), false, 'large base64 image must not trigger prose limit');
  assert.equal(chunks.filter(c => c.type === 'text_delta').map(c => c.text).join(''), '阈值电压是沟道导通的关键参数。');
  const usage = chunks.find(c => c.type === 'usage');
  assert.equal(usage.input, 100);
  assert.equal(usage.output, 24);
  assert.equal(usage.cacheRead, 70);

  const chatReq = requests.find(r => r.url.endsWith('/v1/chat/stream'));
  assert.ok(chatReq);
  assert.equal(chatReq.body.model, 'gemini-3.8-flash-low');
  assert.equal(chatReq.body.systemPrompt, '中文论文伴读助手');
  assert.equal(chatReq.body.messages.length, 2);
  assert.match(chatReq.body.messages[0].content, /论文摘要与方法节全文/);
  assert.equal(chatReq.body.messages[1].images[0].dataUrl, screenshot);

  // Prose limit and image count bounds still enforced
  const tooLongChunks = [];
  for await (const c of runtime.provider().stream([{ role: 'user', content: '字'.repeat(900001) }], '', preset, new AbortController().signal)) {
    tooLongChunks.push(c);
  }
  assert.match(tooLongChunks[0].message, /文字内容过长/);

  const tooManyImgChunks = [];
  for await (const c of runtime.provider().stream(
    [{ role: 'user', content: '看图', images: Array.from({ length: 33 }, () => ({ dataUrl: 'data:image/png;base64,AAAA' })) }],
    '',
    preset,
    new AbortController().signal
  )) {
    tooManyImgChunks.push(c);
  }
  assert.match(tooManyImgChunks[0].message, /图片数量或体积过大/);

  // 3. Unreachable bridge yields actionable Chinese error
  const offline = createRuntimeFixture(async () => { throw new Error('ECONNREFUSED'); });
  const offlineChunks = [];
  for await (const c of offline.runtime.provider().stream([{ role: 'user', content: 'hello' }], '', preset, new AbortController().signal)) {
    offlineChunks.push(c);
  }
  assert.equal(offlineChunks[0].type, 'error');
  assert.match(offlineChunks[0].message, /无法连接本地 Antigravity 桥接服务/);
  assert.match(offlineChunks[0].message, /Start-AntigravityBridge\.ps1/);

  // 4. AbortController cancels streaming cleanly
  const hanging = createRuntimeFixture(async (url, opts) => {
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    });
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const abortedChunks = [];
  for await (const c of hanging.runtime.provider().stream([{ role: 'user', content: 'hi' }], '', preset, ac.signal)) {
    abortedChunks.push(c);
  }
  assert.equal(abortedChunks[0].type, 'error');
  assert.match(abortedChunks[0].message, /已停止/);

  // 5. Preferences card rendering & readPresetCard roundtrip in jsdom
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  let deletedId = null;
  const card = runtime.renderPresetRow(dom.window.document, preset, {
    onDelete(id) { deletedId = id; }
  });
  assert.equal(card.dataset.antigravity, 'true');
  assert.equal(card.dataset.id, preset.id);
  card.querySelector('[data-field="label"]').value = '我的论文伴读';
  card.querySelector('[data-field="bridgeUrl"]').value = 'http://127.0.0.1:8899/';
  card.querySelector('[data-field="model"]').value = 'gemini-4-neon-low';
  const roundtrip = runtime.readPresetCard(card, preset);
  assert.equal(roundtrip.label, '我的论文伴读');
  assert.equal(roundtrip.baseUrl, 'http://127.0.0.1:8899');
  assert.equal(roundtrip.extras.bridgeUrl, 'http://127.0.0.1:8899');
  assert.equal(roundtrip.model, 'gemini-4-neon-low');
  assert.equal(roundtrip.apiKey, '');
  const delBtn = Array.from(card.querySelectorAll('button')).find(b => b.textContent === '删除');
  delBtn.click();
  assert.equal(deletedId, preset.id);

  // 6. Coexistence with ChatGPT OAuth and DeepSeek/OpenAI in real sidebar bundle factory
  const factoryStart = bundleSrc.indexOf('  // src/providers/factory.ts');
  const factoryEnd = bundleSrc.indexOf('  // src/translate/translator.ts');
  assert.ok(factoryStart > 0 && factoryEnd > factoryStart, 'factory section found in sidebar bundle');
  const factorySlice = bundleSrc.slice(factoryStart, factoryEnd);

  const factoryCtx = vm.createContext({
    Zotero: { Prefs: { get: () => false }, Terminology: null },
    _globalThis: {
      chatGPT: {
        available: p => p.extras?.accountRef === 'acct-1',
        configureTransport() {},
        provider: () => ({ kind: 'chatgpt' })
      },
      antigravity: {
        available: p => runtime.available(p),
        provider: () => ({ kind: 'antigravity' })
      }
    },
    toOpenAIInput: x => x,
    runValidatedTool: async () => ({}),
    usageChunk: x => x,
    OpenAIProvider: class { constructor() { this.kind = 'openai'; } },
    AnthropicProvider: class { constructor() { this.kind = 'anthropic'; } }
  });
  vm.runInContext(factorySlice, factoryCtx);

  const deepseekPreset = { id: 'ds', provider: 'openai', apiKey: 'sk-test', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' };
  const chatgptPreset = { id: 'cg', provider: 'openai', apiKey: '', model: 'gpt-5', extras: { authMode: 'chatgpt_oauth', accountRef: 'acct-1' } };
  const agPreset = runtime.createPreset();

  assert.equal(factoryCtx.hasModelCredentials(deepseekPreset), true);
  assert.equal(factoryCtx.hasModelCredentials(chatgptPreset), true);
  assert.equal(factoryCtx.hasModelCredentials(agPreset), true);
  assert.equal(factoryCtx.hasModelCredentials({ ...deepseekPreset, apiKey: '' }), false);

  assert.equal(factoryCtx.getBaseProvider(deepseekPreset).kind, 'openai');
  assert.equal(factoryCtx.getBaseProvider(chatgptPreset).kind, 'chatgpt');
  assert.equal(factoryCtx.getBaseProvider(agPreset).kind, 'antigravity');

  // Verify Preferences XHTML button presence alongside ChatGPT & OpenAI
  assert.ok(prefsXhtml.includes('id="zai-preset-add-antigravity"'));
  assert.ok(prefsXhtml.includes('id="zai-preset-add-chatgpt"'));
  assert.ok(prefsXhtml.includes('id="zai-preset-add-openai"'));

  console.log('antigravity-provider tests: OK');
})();
