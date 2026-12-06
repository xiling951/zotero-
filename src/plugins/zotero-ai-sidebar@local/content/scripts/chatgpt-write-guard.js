/* AGPL-3.0-or-later. Persist before side effects; ambiguous writes are never replayed. */
var createChatGPTWriteGuard = function (deps) {
  let queue = Promise.resolve();
  const error = message => ({ status: 'error', result: { output: message, summary: message, isError: true } });
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
  }
  async function guarded(toolMap, name, args, signal, mode) {
    const tool = toolMap.get(name);
    if (!tool?.requiresApproval || mode !== 'yolo' || signal.aborted) return deps.runTool(toolMap, name, args, signal, mode);
    try {
      const scope = await deps.resolveScope(tool.targetItemID, name);
      if (!scope) return error('无法确认本轮写入对应的文献，已阻止操作。');
      const encoded = new deps.TextEncoder().encode(JSON.stringify([scope, name, canonical(args)]));
      const digest = await deps.crypto.subtle.digest('SHA-256', encoded);
      const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const ledger = await deps.load();
      if (ledger[key]?.status === 'completed') return { status: 'completed', result: {
        output: 'This identical operation was already completed for this document; no duplicate was written.', summary: '此文献的相同写入已完成，未重复写入。' } };
      if (ledger[key]) return error('此前相同写入的结果尚未确认，已阻止重放。请先在 Zotero 笔记或批注中核对。');
      if (Object.keys(ledger).length >= 1000) return error('写入保护记录已满，请维护记录后再试；可先保存草稿。');
      if (signal.aborted) return error('写入已取消。');
      ledger[key] = { status: 'pending', startedAt: Date.now() };
      await deps.save(ledger);
      // Scope may change while storage was being flushed. Verify again before execution.
      if (signal.aborted || await deps.resolveScope(tool.targetItemID, name) !== scope) {
        delete ledger[key]; await deps.save(ledger); return error('当前文献发生变化或请求已取消，未执行写入。');
      }
      const result = await deps.runTool(toolMap, name, args, signal, mode);
      ledger[key] = { status: result.status === 'completed' && !result.result.isError ? 'completed' : 'uncertain', finishedAt: Date.now() };
      await deps.save(ledger);
      return result;
    } catch (_) {
      return error('写入保护检查或保存未完成。请核对笔记/批注；未自动重试写入。');
    }
  }
  return (toolMap, name, args, signal, mode) => {
    const operation = queue.then(() => guarded(toolMap, name, args, signal, mode));
    queue = operation.catch(() => {});
    return operation;
  };
};
