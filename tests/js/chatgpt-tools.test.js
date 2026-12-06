const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const root = path.join(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'src/plugins/zotero-ai-sidebar@local/content/scripts/chatgpt-write-guard.js'), 'utf8');
const sandbox = vm.createContext({ Promise, Map, Object, Array, Date, JSON, Uint8Array });
vm.runInContext(source, sandbox);
function fixture() {
  let ledger = {}, scope = 'library:parent:attachment', executions = 0, failSaveAfterWrite = false, failExecute = false;
  const tool = { name: 'zotero_append_to_note', requiresApproval: true, targetItemID: 6 };
  const toolMap = new Map([[tool.name, tool]]);
  const deps = {
    crypto: webcrypto, TextEncoder,
    resolveScope: async target => target === 6 ? scope : null,
    load: async () => structuredClone(ledger),
    save: async value => {
      if (failSaveAfterWrite && executions) throw new Error('simulated crash after side effect');
      ledger = structuredClone(value);
    },
    runTool: async (map, name, args, signal, mode) => {
      if (mode !== 'yolo' || signal.aborted) return { status: 'error', result: { output: 'requires approval', isError: true } };
      executions++;
      if (failExecute) return { status: 'completed', result: { output: 'ambiguous execution failure', isError: true } };
      return { status: 'completed', result: { output: 'saved', summary: 'saved' } };
    }
  };
  const invoke = (guard, content = '阅读笔记', mode = 'yolo') => guard(toolMap, tool.name, { content }, new AbortController().signal, mode);
  return { deps, invoke, guard: sandbox.createChatGPTWriteGuard(deps), get ledger() { return ledger; }, get executions() { return executions; },
    set scope(value) { scope = value; }, set failSave(value) { failSaveAfterWrite = value; }, set failExecute(value) { failExecute = value; } };
}
(async () => {
  const f = fixture();
  assert.equal((await f.invoke(f.guard, 'draft', 'default')).status, 'error');
  assert.equal(f.executions, 0); assert.equal(Object.keys(f.ledger).length, 0);
  const concurrent = await Promise.all([f.invoke(f.guard), f.invoke(f.guard), f.invoke(f.guard)]);
  assert.equal(concurrent.every(r => r.status === 'completed'), true); assert.equal(f.executions, 1, 'duplicate writes serialize and execute once');
  assert.equal(JSON.stringify(f.ledger).includes('阅读笔记'), false, 'ledger records hashes and state, not note contents');
  const restarted = sandbox.createChatGPTWriteGuard(f.deps);
  await f.invoke(restarted); assert.equal(f.executions, 1, 'durable dedup survives process restart');
  f.scope = 'library:parent:attachment:note:B';
  await f.invoke(restarted); assert.equal(f.executions, 2, 'same content can be intentionally written to a different selected child note');
  await f.invoke(restarted); assert.equal(f.executions, 2, 'same note still deduplicates');
  f.scope = null;
  assert.equal((await f.invoke(restarted, 'different')).status, 'error'); assert.equal(f.executions, 2, 'unbound/read-only/deleted/current-item mismatch is blocked');
  const crash = fixture(); crash.failSave = true;
  assert.equal((await crash.invoke(crash.guard)).status, 'error'); assert.equal(crash.executions, 1);
  crash.failSave = false;
  const afterCrash = sandbox.createChatGPTWriteGuard(crash.deps);
  assert.equal((await crash.invoke(afterCrash)).status, 'error'); assert.equal(crash.executions, 1, 'ambiguous post-write crashes never replay');
  const failure = fixture(); failure.failExecute = true;
  await failure.invoke(failure.guard); await failure.invoke(failure.guard);
  assert.equal(failure.executions, 1, 'underlying isError does not become a success/retry');
  const bundle = fs.readFileSync(path.join(root, 'src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js'), 'utf8');
  assert.ok(bundle.includes('targetItemID: options.itemID'), 'real tool sessions export captured document identity');
  assert.ok(bundle.includes('options.appendToChildNote(content, options.itemID)'), 'note callback uses original captured target');
  assert.ok(bundle.includes('appendToChildNote: async (content, boundItemID)'), 'UI callback accepts immutable target');
  assert.ok(bundle.includes('            boundItemID,\n            content'), 'actual write no longer uses mutable panel item ID');
  const runtime = fs.readFileSync(path.join(root, 'src/plugins/zotero-ai-sidebar@local/content/scripts/chatgpt-runtime.js'), 'utf8');
  assert.ok(runtime.includes('Zotero.AISidebarNotes?.selected(win.document, itemID)'), 'production dedup scope follows the actual selected note');
  console.log('ChatGPT writes: real captured target, existing permission gate, persistent dedup, concurrent calls and ambiguous crash protection passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
