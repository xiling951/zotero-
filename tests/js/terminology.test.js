const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '../..');
const plugin = path.join(root, 'src/plugins/zotero-terminology@local');
const files = new Map();
let failWrites = false;
const ctx = vm.createContext({
  Zotero: { Utilities: { randomString: () => 'id-' + Math.random() }, DataDirectory: { dir: '/library' } },
  IOUtils: { exists: async p => files.has(p), readUTF8: async p => files.get(p), makeDirectory: async () => {},
    writeUTF8: async (p, value) => { if (failWrites && !p.endsWith('.bak')) throw Error('disk full'); files.set(p, value); } },
  PathUtils: { join: (...p) => p.join('/') }, Services: {}, Components: {}, ChromeUtils: {}
});
vm.runInContext(fs.readFileSync(path.join(plugin, 'core.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(plugin, 'controller.js'), 'utf8'), ctx);
const core = ctx.TermCore;
const term = { source: 'threshold voltage', target: '阈值电压', aliases: ['Vth'], domain: '器件', pinyin: "yu'zhi'dian'ya", avoid: ['临界电压'] };

(async () => {
  const initial = core.merge([], [term], () => 'one');
  assert.equal(initial.added.length, 1);
  assert.equal(core.merge(initial.entries, [term], () => 'two').entries.length, 1);
  assert.throws(() => core.merge(initial.entries, [{ ...term, target: '门限电压' }], () => 'x'), /冲突/);
  const context = core.context(initial.entries, 'Explain Vth and threshold voltage', '器件');
  assert.ok(context.includes('阈值电压') && context.includes('临界电压') && context.includes('不改写'));
  assert.equal(core.context(initial.entries, 'unrelated topic'), '');
  assert.equal(core.contains('FETs are used', 'FET'), false, 'whole-term matching, no substring substitution');
  const ambiguous = [term, { ...term, target: '另一含义', domain: '其他学科' }];
  assert.equal(core.active(ambiguous).length, 0);
  assert.equal(core.active(ambiguous, '器件')[0].target, '阈值电压');
  const aliasCollision = core.active([{ source: 'substrate', target: '衬底', aliases: ['body'] }, { source: 'body', target: '体区' }]);
  assert.equal(aliasCollision.find(e => e.source === 'substrate').aliases.length, 0);
  const candidates = core.parseCandidates(JSON.stringify([term, { source: 'invented term', target: '捏造术语' }]), 'The threshold voltage changes.', '器件');
  assert.equal(candidates.length, 1, 'model-invented terms absent from the source cannot enter review');
  const exported = core.shuiExports(initial.entries, '器件');
  assert.equal(exported.pinyin, "阈值电压\tyu'zhi'dian'ya\t10000\n");
  assert.ok(exported.english.includes('vth\tVth\t10000'));
  assert.ok(exported.translations.includes('threshold voltage\t阈值电压'));
  assert.ok(exported.translations.includes('阈值电压\tthreshold voltage'));
  const original = '# user data\nthreshold voltage\t用户原有译名\nother\t其他\n';
  const merged = core.mergeShuiTranslations(original, exported.translations);
  assert.equal(merged.conflicts.length, 1);
  assert.ok(merged.text.includes('threshold voltage\t用户原有译名'));
  assert.ok(!merged.text.includes('threshold voltage\t阈值电压'));
  assert.equal(core.mergeShuiTranslations('THRESHOLD VOLTAGE\t原释义\n', exported.translations).conflicts.length, 1);
  assert.equal(core.mergeShuiTranslations(merged.text, exported.translations).text, merged.text, 'sharing must be idempotent');
  assert.throws(() => core.mergeShuiTranslations('# BEGIN Zotero reviewed terminology\n', ''), /不完整/);
  assert.equal(core.parseShui(exported.pinyin, 'pinyin')[0].target, '阈值电压');
  assert.equal(core.parseShui(exported.translations, 'translations')[0].target, '阈值电压');

  const service = new ctx.TerminologyController();
  service.path = '/library/zotero-terminology.json'; service.raw = '';
  service.store = { schemaVersion: 1, revision: 0, entries: [], settings: { enabled: true, domain: '器件' } };
  await service.commit([term]);
  const stored = files.get(service.path);
  await assert.rejects(service.commit([{ ...term, target: '冲突译名' }]), /冲突/);
  assert.equal(files.get(service.path), stored);
  failWrites = true;
  await assert.rejects(service.commit([{ source: 'body bias', target: '体偏置' }]), /disk full/);
  assert.equal(service.store.entries.length, 1, 'failed atomic save must not update the in-memory library');
  failWrites = false;
  files.set(service.path, 'externally edited');
  await assert.rejects(service.commit([{ source: 'body bias', target: '体偏置' }]), /其他程序修改/);
  files.set(service.path, stored);
  const preset = {}, abort = new AbortController(); let received;
  const provider = { secret: 'instance', label() { return this.secret; }, async *stream(messages, system, chosen, signal, options) {
    received = { messages, system, chosen, signal, options, sameThis: this === provider };
    yield { type: 'text_delta', text: '阈值电压' };
  } };
  const wrapped = service.wrapProvider(provider);
  for await (const _ of wrapped.stream([{ role: 'user', content: 'Explain threshold voltage.' }], 'Original instructions', preset, abort.signal, { tools: ['unchanged'] })) {}
  assert.ok(received.system.startsWith('Original instructions') && received.system.includes('阈值电压'));
  assert.equal(received.chosen, preset); assert.equal(received.signal, abort.signal);
  assert.equal(received.options.tools[0], 'unchanged'); assert.ok(received.sameThis); assert.equal(wrapped.label(), 'instance');
  for await (const _ of wrapped.stream([{ content: 'threshold voltage' }], 'Extraction', preset, abort.signal, { terminologyExtract: true })) {}
  assert.equal(received.system, 'Extraction');
  let poll, finish, cleared = 0;
  ctx.Zotero.getMainWindow = () => ({ setInterval: fn => { poll = fn; return 1; }, clearInterval: () => { cleared++; } });
  const fakeDialog = { closed: false };
  service.open = options => { finish = options.finish; return fakeDialog; };
  let settled = false;
  const pending = service.prepareTranslation(1, { engine: 'pdf2zh_next' }).then(value => { settled = true; return value; });
  poll(); await Promise.resolve();
  assert.equal(settled, false, 'an open chrome window must not cancel when its initial about:blank document unloads');
  finish([term]); assert.equal((await pending).length, 1); assert.equal(cleared, 1);
  const cancelled = service.prepareTranslation(1, { engine: 'pdf2zh_next' }); fakeDialog.closed = true; poll();
  assert.equal(await cancelled, null); assert.equal(cleared, 2);
  const html = fs.readFileSync(path.join(plugin, 'content/manager.xhtml'), 'utf8');
  const dom = new JSDOM(html, { contentType: 'application/xhtml+xml', runScripts: 'outside-only' });
  const win = dom.window;
  win.arguments = [{ controller: service, attachmentID: null }];
  win.eval(fs.readFileSync(path.join(plugin, 'content/manager.js'), 'utf8'));
  win.dispatchEvent(new win.Event('DOMContentLoaded'));
  assert.ok(win.document.getElementById('status').textContent.includes('1 条'));
  win.document.getElementById('tab-library').click();
  assert.equal(win.document.querySelectorAll('#library details').length, 1);
  assert.equal(win.document.querySelector('#library summary span').textContent.includes('阈值电压'), true);
  win.close();
  const sidebar = fs.readFileSync(path.join(root, 'src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js'), 'utf8');
  assert.ok(sidebar.includes('Zotero.Terminology.wrapProvider(provider)'));
  assert.ok(sidebar.includes('Zotero.AISidebarTextClient'));
  const pdf2zh = fs.readFileSync(path.join(root, 'src/plugins/pdf2zh@guaguastandup.com/content/scripts/pdf2zh.js'), 'utf8');
  assert.ok(pdf2zh.includes('if (terms === null) continue;'));
  console.log('Terminology: reviewed conflicts, domain disambiguation, real provider hook, atomic-save failure, private IME preservation, Shui formats and actual XHTML passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
