/* The privileged controller is supplied by the add-on, not a web page. */
// Chrome XHTML can execute a deferred script before its body is constructed.
window.addEventListener('DOMContentLoaded', () => {
const { controller, attachments, currentPage } = window.arguments[0];
const byID = id => document.getElementById(id);
const select = byID('attachment');
for (const item of attachments) {
  const option = document.createElement('option');
  option.value = item.id;
  option.textContent = item.getField('title') || item.attachmentFilename;
  select.append(option);
}
byID('current-page').textContent = `（第 ${currentPage} 页）`;
const pageForSelection = () => Number(select.value) === attachments[0].id
  ? currentPage : (attachments.find(a => a.id === Number(select.value))?.getAttachmentLastPageIndex() ?? 0) + 1;
byID('pages').addEventListener('focus', () => { document.querySelector('[value="range"]').checked = true; });
byID('close').onclick = () => window.close();
let busy = false;
let lastRendered = '';
async function guarded(action) {
  byID('error').textContent = '';
  try { await action(); } catch (e) { byID('error').textContent = e.message; }
}
byID('start').onclick = () => guarded(async () => {
  if (busy) return;
  const scope = document.querySelector('input[name=scope]:checked').value;
  const pages = scope === 'all' ? '' : scope === 'current' ? String(pageForSelection()) : byID('pages').value.trim();
  if (scope === 'range' && !/^\d+(?:\s*[-–~]\s*\d+)?(?:\s*[,，]\s*\d+(?:\s*[-–~]\s*\d+)?)*$/.test(pages)) {
    throw new Error('请填写有效 PDF 页码，例如 16-20,25。');
  }
  busy = true;
  byID('start').disabled = true;
  try { // Optional terminology review after OCR.
    await controller.begin(Number(select.value), pages, { extractTerminology: byID('extract-terminology').checked }); await refresh(); }
  finally { busy = false; byID('start').disabled = false; }
});
async function refresh() {
  const jobs = await controller.snapshot(Number(select.value));
  const signature = JSON.stringify(jobs);
  if (signature === lastRendered) return;
  lastRendered = signature;
  byID('jobs').replaceChildren();
  if (!jobs.length) { byID('jobs').textContent = '尚未开始任务。'; return; }
  for (const job of jobs) {
    const card = document.createElement('div'); card.className = 'job';
    const status = document.createElement('p');
    status.textContent = job.importedID ? '已完成，文字层附件已添加到原条目。' : job.importError || job.message;
    card.append(status);
    if (job.status === 'running') {
      const bar = document.createElement('progress');
      if (job.progress?.event === 'page') { bar.max = job.progress.total; bar.value = job.progress.done; }
      card.append(bar);
      const cancel = document.createElement('button');
      cancel.textContent = job.cancelling ? '正在取消，等待当前页结束…' : '取消任务';
      cancel.disabled = !!job.cancelling;
      cancel.onclick = () => guarded(async () => {
        await controller.cancel(job.id); cancel.disabled = true; cancel.textContent = '正在取消，等待当前页结束…';
      });
      card.append(cancel);
    }
    if (job.importedID) {
      const open = document.createElement('button'); open.textContent = '打开文字层附件';
      open.onclick = () => guarded(() => controller.openResult(job.id)); card.append(open);
      if (controller.canExtractTerminology?.()) {
        const terms = document.createElement('button'); terms.textContent = 'AI 提取术语…';
        terms.onclick = () => controller.openTerminology(job.importedID); card.append(terms);
      }
    } else if (job.importError) {
      const retry = document.createElement('button'); retry.textContent = '重试导入';
      retry.onclick = () => guarded(async () => { await controller.retryImport(job.id); await refresh(); }); card.append(retry);
    }
    if (job.report?.warnings?.length) {
      const warning = document.createElement('p'); warning.className = 'muted';
      warning.textContent = job.report.warnings.join('；'); card.append(warning);
    }
    byID('jobs').append(card);
  }
}
select.onchange = () => guarded(async () => {
  byID('current-page').textContent = `（第 ${pageForSelection()} 页）`;
  await refresh();
});
const timer = window.setInterval(() => guarded(refresh), 1000);
window.addEventListener('unload', () => window.clearInterval(timer), { once: true });
guarded(refresh);
}, { once: true });
