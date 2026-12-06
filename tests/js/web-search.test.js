const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const plugin = path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local');
const sandbox = vm.createContext({ URL, Error });
vm.runInContext(fs.readFileSync(path.join(plugin, 'content/scripts/local-web-search.js'), 'utf8'), sandbox);
const key = 'test-only-private-value';
let presets = [{ id: 'ds', apiKey: key, baseUrl: 'https://api.deepseek.com/v1' }];
let selected = 'ds', requestCount = 0, failStatus = 0;
let last;
const deps = {
  URL, AbortController, setTimeout, clearTimeout,
  getPresets: () => presets, getSelectedID: () => selected, getSettings: () => ({ webSearchMode: 'live' }),
  fetch: async (url, options) => {
    requestCount++;
    last = { url, options, body: JSON.parse(options.body) };
    assert.equal(options.headers.Authorization, 'Bearer ' + key);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.ok(url.startsWith('https://api.deepseek.com/v1/tools/'));
    return { ok: !failStatus, status: failStatus || 200, json: async () => url.endsWith('/fetch')
      ? { title: 'MIT lecture', content: 'Public technical source. '.repeat(2000) }
      : { results: [
        { title: 'MIT', url: 'https://web.mit.edu/course/mosfet', snippet: 'Real source', summary: 'Lecture summary' },
        { title: 'Vendor', url: 'https://www.analog.com/doc', snippet: 'Datasheet' },
        { title: 'Duplicate', url: 'https://web.mit.edu/course/mosfet' },
        { title: 'Not public', url: 'http://127.0.0.1/secrets' }
      ] } };
  }
};
const service = sandbox.createLocalWebSearch(deps);
(async () => {
  assert.equal(service.available(), true);
  assert.equal(service.createTools({ webSearchMode: 'disabled' }).length, 0);
  assert.equal(service.createTools({}).length, 0);
  assert.deepEqual(Array.from(service.createTools({ webSearchMode: 'live' }), t => t.name), ['web_search', 'web_read']);
  const general = await service.search({ query: 'MOSFET threshold voltage' });
  assert.equal(JSON.parse(general.output).results.length, 2);
  assert.equal(general.output.includes(key), false);
  const restricted = await service.search({ query: 'MOSFET', domains: ['mit.edu'] });
  assert.equal(JSON.parse(restricted.output).results.length, 1);
  assert.match(last.body.query, /site:mit.edu/);
  const previous = requestCount;
  await assert.rejects(service.search({ query: 'x'.repeat(129) }), /128/);
  await assert.rejects(service.read({ url: 'file:///private.pdf' }), /公开/);
  await assert.rejects(service.read({ url: 'http://127.0.0.1/' }), /公开/);
  assert.equal(requestCount, previous);
  const read = JSON.parse((await service.read({ url: 'https://web.mit.edu/course/mosfet', start: 10, maxChars: 1000 })).output);
  assert.equal(read.content.length, 1000);
  assert.equal(read.start, 10);
  assert.equal(read.truncated, true);
  assert.equal(JSON.stringify(read).includes(key), false);
  failStatus = 401;
  await assert.rejects(service.search({ query: 'MOSFET' }), /HTTP 401/);
  failStatus = 0;
  const stopped = new AbortController(); stopped.abort();
  const beforeCancel = requestCount;
  await assert.rejects(service.search({ query: 'MOSFET' }, stopped.signal), /停止/);
  assert.equal(requestCount, beforeCancel);
  const netErrorService = sandbox.createLocalWebSearch({ ...deps, fetch: async () => { throw new Error(key); } });
  await assert.rejects(netErrorService.search({ query: 'MOSFET' }), e => !e.message.includes(key) && /无法连接/.test(e.message));
  presets = [{ id: 'relay', apiKey: key, baseUrl: 'https://api.deepseek.com.evil.example' }];
  assert.equal(service.available(), false);
  presets = [{ id: 'ds', apiKey: key, baseUrl: 'https://api.deepseek.com' }];
  selected = 'a-different-chat-model';
  assert.equal(service.available(), true, 'other answering models may use the configured search account');

  // Evaluate the actual bundled provider classes: both must mount the local tools.
  const source = fs.readFileSync(path.join(plugin, 'content/scripts/zotero-ai-sidebar.js'), 'utf8');
  const providers = vm.createContext({
    _globalThis: { localWebSearch: service },
    OpenAI: class {}, Anthropic: class {},
    OPENAI_REQUEST_TIMEOUT_MS: 120000,
    usesOpenAIChatCompletions: p => !!p.chat,
    promptText: (zh, en) => en,
  });
  function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
  vm.runInContext(section('  function openAIHostedToolSpecs(settings)', '  function hostedOutputItemToChunk'), providers);
  vm.runInContext(section('  var OpenAIProvider = class {', '  function functionCallReplayItem'), providers);
  vm.runInContext(section('  var AnthropicProvider = class {', '  function toAnthropicTools'), providers);
  const options = { toolSettings: { webSearchMode: 'live', mcpServers: [], arxivMcp: { enabled: false } }, tools: [{ name: 'zotero_get_current_item' }] };
  for (const provider of [new providers.OpenAIProvider(), new providers.AnthropicProvider()]) {
    provider.streamChatCompletions = provider.streamWithTools = async function* (...args) { yield args[5]; };
    for (const chat of [true, false]) {
      const output = [];
      for await (const result of provider.stream([], '', { chat, provider: 'openai', model: 'test' }, new AbortController().signal, options)) output.push(result);
      assert.equal(output[0].tools.filter(t => t.name === 'web_search').length, 1);
      assert.equal(output[0].tools.filter(t => t.name === 'web_read').length, 1);
      assert.equal(providers.openAIHostedToolSpecs(output[0].toolSettings).filter(t => t.type === 'web_search').length, 0);
    }
  }
  assert.equal(providers.openAIHostedToolSpecs(options.toolSettings).filter(t => t.type === 'web_search').length, 1,
    'keep native hosted search for installations without local tools');
  assert.equal(options.tools.length, 1, 'do not mutate existing tools or persisted settings');
  assert.equal(options.toolSettings.localWebSearch, undefined);
  console.log('Web search: real provider adapter mounting, native-tool coexistence, general/domain search, fetch, cancellation, safe errors and credential isolation passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
