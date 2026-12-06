const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const plugin = path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local');
const bundle = fs.readFileSync(path.join(plugin, 'content/scripts/zotero-ai-sidebar.js'), 'utf8');
const source = fs.readFileSync(path.join(plugin, 'content/scripts/chatgpt-provider.js'), 'utf8');
const sandbox = vm.createContext({ Map, Set, Error, String, JSON, Array, Object, Number, SyntaxError });
vm.runInContext(source, sandbox);
// The real deployed permission executor, not a second copy in a fixture.
const execution = vm.createContext({ Map, Error });
vm.runInContext(bundle.slice(bundle.indexOf('  async function runValidatedTool('), bundle.indexOf('\n  // src/providers/anthropic.ts')), execution);

const preset = { provider: 'openai', baseUrl: 'https://attacker.invalid', apiKey: '', model: 'account-model', maxTokens: 9999,
  extras: { authMode: 'chatgpt_oauth', accountRef: 'account-a', reasoningEffort: 'high' } };
function event(type, value = {}) { return { type, ...value }; }
const completed = (output = [], usage) => event('response.completed', { response: { output, usage } });
function response(events, options = {}) {
  const text = events.map(item => 'data: ' + JSON.stringify(item) + '\r\n\r\n').join('');
  const encoded = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(new ReadableStream({ pull(controller) {
    if (offset >= encoded.length) { if (!options.hang) controller.close(); return; }
    // Split UTF-8 Chinese and event delimiters across reads.
    const end = Math.min(offset + 7, encoded.length);
    controller.enqueue(encoded.slice(offset, end)); offset = end;
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}
function fixture(sequences = [[event('response.output_text.delta', { delta: '阈值电压解释。' }), completed()]]) {
  const requests = [];
  let executions = 0;
  const deps = {
    AbortController, TextDecoder, setTimeout, clearTimeout,
    auth: { access: async ref => { assert.equal(ref, 'account-a'); return 'synthetic-only-access'; },
      failure: (code, status) => Object.assign(new Error('safe ChatGPT error: ' + (code || status || 'unknown')), { code, status }) },
    toInput: messages => messages.map(m => ({ role: m.role, content: m.content })),
    usage: raw => ({ type: 'usage', input: raw.input_tokens, output: raw.output_tokens }),
    runTool: execution.runValidatedTool,
    fetch: async (url, options) => {
      requests.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
      assert.equal(options.headers.Authorization, 'Bearer synthetic-only-access');
      assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
      assert.ok(url.startsWith('https://api.openai.com/v1/'));
      if (url.endsWith('/models')) return Response.json({ models: [
        { slug: 'account-model', display_name: 'Reading model', visibility: 'list' },
        { slug: 'hidden', visibility: 'hidden' }, { slug: 'account-model', visibility: 'list' }
      ] });
      const next = sequences.shift();
      if (typeof next === 'function') return next(options);
      assert.ok(next, 'no unexpected retries');
      return response(next);
    }
  };
  const service = sandbox.createChatGPTProvider(deps);
  const tool = { name: 'zotero_append_to_note', description: 'Write a note', requiresApproval: true,
    parameters: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'], additionalProperties: false },
    execute: async args => { executions++; return { output: 'saved:' + args.content, summary: 'saved' }; } };
  async function run(options = {}, messages = [{ role: 'user', content: '解释这个划线选段：threshold voltage' }]) {
    const chunks = [];
    for await (const chunk of new service.Provider().stream(messages, '中文半导体论文伴读', preset, new AbortController().signal, options)) chunks.push(chunk);
    return chunks;
  }
  return { deps, service, requests, tool, run, get executions() { return executions; } };
}

(async () => {
  const plain = fixture();
  const result = await plain.run({}, [{ role: 'user', content: '什么是阈值电压？' }, { role: 'assistant', content: '它是导通相关的参数。' }, { role: 'user', content: '解释划线段落。' }]);
  assert.equal(result.filter(c => c.type === 'text_delta').map(c => c.text).join(''), '阈值电压解释。');
  const body = plain.requests[0].body;
  assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions', 'model', 'store', 'stream']);
  assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.input.length, 3);
  assert.equal(plain.requests[0].url, 'https://api.openai.com/v1/responses', 'preset URL cannot redirect bearer credentials');
  const catalog = await plain.service.models('account-a');
  assert.equal(catalog.length, 1); assert.equal(catalog[0].displayName, 'Reading model');

  // Exercise the deployed image converter, not a separate simplified payload.
  const converter = vm.createContext({});
  vm.runInContext(bundle.slice(bundle.indexOf('  function toOpenAIInput('), bundle.indexOf('  function isFunctionCall(')), converter);
  const screenshot = 'data:image/png;base64,' + 'A'.repeat(1600000);
  const vision = fixture(); vision.deps.toInput = converter.toOpenAIInput;
  const imageChunks = await vision.run({}, [{ role: 'user', content: '解释截图中的公式。', images: [{ dataUrl: screenshot }] }]);
  assert.equal(imageChunks.some(c => c.type === 'error'), false, 'base64 must not trigger the prose context limit');
  assert.equal(vision.requests[0].body.input[0].content.find(c => c.type === 'input_image').image_url, screenshot, 'original image reaches the request without truncation');
  for (const content of ['正文'.repeat(460000), screenshot]) {
    const tooLong = fixture(); const chunks = await tooLong.run({}, [{ role: 'user', content }]);
    assert.equal(tooLong.requests.length, 0, 'large prose and base64 pasted as text remain bounded');
    assert.match(chunks.find(c => c.type === 'error').message, /文字内容过长/);
  }
  const tooMany = fixture(); tooMany.deps.toInput = converter.toOpenAIInput;
  const manyChunks = await tooMany.run({}, [{ role: 'user', content: '看图', images: Array.from({ length: 33 }, () => ({ dataUrl: 'data:image/png;base64,AAAA' })) }]);
  assert.equal(tooMany.requests.length, 0);
  assert.match(manyChunks.find(c => c.type === 'error').message, /图片数量或体积过大/);
  const largeImage = fixture(); largeImage.deps.toInput = converter.toOpenAIInput;
  const largeChunks = await largeImage.run({}, [{ role: 'user', content: '看图', images: [{ dataUrl: 'data:image/png;base64,' + 'A'.repeat(32 * 1024 * 1024) }] }]);
  assert.equal(largeImage.requests.length, 0);
  assert.match(largeChunks.find(c => c.type === 'error').message, /图片数量或体积过大/);
  const instructions = fixture(); const instructionChunks = [];
  for await (const c of new instructions.service.Provider().stream([{ role: 'user', content: '问' }], 'x'.repeat(900001), preset, new AbortController().signal)) instructionChunks.push(c);
  assert.equal(instructions.requests.length, 0, 'instructions count against the text budget too');
  assert.match(instructionChunks.find(c => c.type === 'error').message, /文字内容过长/);

  const call = { id: 'fc_fixture', type: 'function_call', namespace: 'zotero', name: 'zotero_append_to_note', call_id: 'call-fixture', arguments: '{"content":"阅读笔记"}' };
  const streamed = fixture([[event('response.output_item.done', { item: call }), completed([])], [event('response.output_text.delta', { delta: '完成' }), completed([])]]);
  const streamedChunks = await streamed.run({ tools: [streamed.tool], permissionMode: 'yolo' });
  assert.equal(streamed.executions, 1, 'empty completed.output cannot erase streamed tool items');
  assert.equal(streamedChunks.some(c => c.type === 'tool_call' && c.status === 'completed'), true);
  for (const permissionMode of ['default', 'yolo']) {
    const f = fixture([[completed([call])], [event('response.output_text.delta', { delta: '已处理。' }), completed([], { input_tokens: 10, output_tokens: 5 })]]);
    const chunks = await f.run({ tools: [f.tool], permissionMode, pinnedFullText: '当前 PDF 正文。' });
    assert.equal(f.requests[0].body.tools[0].type, 'namespace');
    assert.equal(f.requests[0].body.tools[0].name, 'zotero');
    assert.equal(f.requests[1].body.input.some(i => i.type === 'function_call_output'), true);
    assert.equal(f.requests[1].body.input[0].content.includes('当前 PDF 正文'), true);
    assert.equal(f.executions, permissionMode === 'yolo' ? 1 : 0, 'real existing write-permission gate is retained');
    assert.equal(chunks.some(c => c.type === 'usage'), true);
  }
  for (const invalid of [
    { ...call, namespace: 'malicious' }, { ...call, arguments: 'bad JSON' },
    { ...call, arguments: '{"content":1}' }, { ...call, arguments: '{"content":"x","extra":true}' },
    { ...call, name: 'unknown' }
  ]) {
    const f = fixture([[completed([invalid])], [completed()]]);
    await f.run({ tools: [f.tool], permissionMode: 'yolo' }); assert.equal(f.executions, 0);
  }
  for (const failure of [
    [event('response.output_text.delta', { delta: '部分内容' })],
    [event('response.failed', { response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } })],
    [event('response.incomplete')],
    [event('error', { code: 'subscription_sharing_usage_unavailable' })]
  ]) {
    const f = fixture([failure]); const chunks = await f.run();
    assert.equal(chunks.some(c => c.type === 'error'), true);
    assert.equal(f.requests.length, 1, 'failed inference is not silently retried or switched to paid API');
  }
  const web = fixture();
  web.deps.webSearch = { extendOptions: options => ({ ...options, tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object' }, execute: async () => ({ output: 'result' }) }], toolSettings: { ...options.toolSettings, localWebSearch: true } }) };
  // Construct after injecting web-search dependency.
  const withSearch = sandbox.createChatGPTProvider(web.deps);
  for await (const _ of new withSearch.Provider().stream([{ role: 'user', content: '联网查找' }], '', preset, new AbortController().signal, { toolSettings: { webSearchMode: 'live' } })) {}
  assert.equal(web.requests[0].body.tools[0].tools[0].name, 'web_search');
  assert.equal(web.requests[0].body.tools.some(t => t.type === 'web_search'), false, 'no duplicate hosted search');
  assert.equal(web.requests[0].options.headers.Authorization.includes('deepseek'), false);
  const stopped = fixture([options => response([], { hang: true })]);
  const controller = new AbortController();
  const stream = new stopped.service.Provider().stream([{ role: 'user', content: 'hello' }], '', preset, controller.signal);
  const first = stream.next(); setTimeout(() => controller.abort(), 15);
  assert.equal((await first).value.type, 'error');
  await stream.return();
  const refreshing = fixture();
  let finishRefresh;
  refreshing.deps.auth.access = () => new Promise(resolve => { finishRefresh = resolve; });
  const duringRefresh = new AbortController();
  const pending = new refreshing.service.Provider().stream([{ role: 'user', content: 'hello' }], '', preset, duringRefresh.signal);
  const waiting = pending.next();
  setTimeout(() => duringRefresh.abort(), 10);
  assert.equal((await waiting).value.type, 'error', 'stop is responsive while a shared refresh is in flight');
  assert.equal(refreshing.requests.length, 0);
  await pending.return(); finishRefresh('synthetic-only-access');

  // Verify actual factory and API-key admission hooks, not only the standalone class.
  const factory = vm.createContext({ _globalThis: { chatGPT: { available: p => !!p.extras.accountRef,
    configureTransport: () => {}, provider: () => ({ marker: 'subscription' }) } },
    Zotero: { Prefs: { get: () => false } },
    toOpenAIInput() {}, runValidatedTool() {}, usageChunk() {}, OpenAIProvider: class {}, AnthropicProvider: class {} });
  vm.runInContext(bundle.slice(bundle.indexOf('  // Local ChatGPT subscription adapter hooks'), bundle.indexOf('\n  // src/translate/translator.ts')), factory);
  assert.equal(factory.getProvider(preset).marker, 'subscription');
  assert.equal(factory.hasModelCredentials(preset), true);
  assert.equal(factory.hasModelCredentials({ provider: 'openai', apiKey: 'old-key' }), true);
  assert.equal(factory.hasModelCredentials({ provider: 'openai', apiKey: '' }), false);
  assert.ok(bundle.includes('if (!hasModelCredentials(preset) || !preset?.model)'), 'selection quick-ask accepts OAuth without an API key');
  console.log('ChatGPT Provider: actual factory/selection admission, fixed endpoint, subscription request contract, fragmented SSE, tool replay/permissions, search mounting and failure/cancellation passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
