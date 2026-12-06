/* AGPL-3.0-or-later. Text-only rendering of untrusted document/model content. */
window.addEventListener('DOMContentLoaded', () => {
  const args = window.arguments[0], service = args.controller;
  const $ = id => document.getElementById(id);
  const make = tag => document.createElementNS('http://www.w3.org/1999/xhtml', tag);
  let candidates = [], controls = [], running, libraryControls = [];
  const status = text => { $('status').textContent = text; };
  const guarded = fn => async () => { try { await fn(); } catch (e) { status(e.message || '操作失败。'); } };
  function panel(name) { for (const id of ['extract', 'library', 'share']) $('panel-' + id).hidden = id !== name; }
  for (const id of ['extract', 'library', 'share']) $('tab-' + id).onclick = () => { panel(id); if (id === 'library') renderLibrary(); };
  const initial = service.snapshot();
  $('enabled').checked = initial.settings.enabled !== false;
  $('active-domain').value = initial.settings.domain || '';
  $('shui-dir').value = initial.settings.shuiDir || '';
  if (args.fromOCR) $('pages').value = 0;
  $('source-label').textContent = args.attachmentID ? '材料绑定当前附件；读取范围由下方页数控制。' : '未选中 PDF；可先粘贴文字或打开 PDF 后重开此窗口。';
  function editor(term, parent, selected) {
    const card = make('details'); card.className = 'entry';
    const heading = make('summary'), check = make('input'); check.type = 'checkbox'; check.checked = selected;
    check.addEventListener('click', e => e.stopPropagation());
    const title = make('span'); title.textContent = term.source + ' → ' + term.target + ' · ' + term.domain;
    heading.append(check, title); card.append(heading);
    const fields = make('div'); fields.className = 'grid'; const inputs = {};
    for (const [key, label] of [['source', '原词'], ['target', '首选中文名'], ['aliases', '别名/缩写（分号分隔）'], ['domain', '领域'], ['pinyin', '全拼（单引号分音节，可留空）'], ['avoid', '避免的译法（分号分隔）']]) {
      const wrap = make('label'); wrap.textContent = label; const input = make('input');
      input.value = Array.isArray(term[key]) ? term[key].join('; ') : term[key] || ''; inputs[key] = input; wrap.append(input); fields.append(wrap);
    }
    const enabledWrap = make('label'), enabled = make('input'); enabled.type = 'checkbox'; enabled.checked = term.enabled !== false;
    enabledWrap.append(enabled, document.createTextNode('启用此术语')); fields.append(enabledWrap); card.append(fields);
    const result = { term, card, check, value: () => ({ ...term, ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])), enabled: enabled.checked }) };
    parent.append(card); return result;
  }
  function renderCandidates() {
    $('candidates').replaceChildren(); controls = [];
    const existing = service.snapshot().entries;
    for (const term of candidates) {
      const old = existing.find(e => e.source.toLowerCase() === term.source.toLowerCase() && e.domain === term.domain);
      const row = editor(term, $('candidates'), !old); controls.push(row);
      if (old) {
        const warning = make('p'); warning.className = old.target === term.target ? 'muted' : 'conflict';
        warning.textContent = old.target === term.target ? '词库已存在，默认不重复入库。' : '与词库已有译名冲突，默认不选。请到已确认词库明确修改；不会静默覆盖。'; row.card.append(warning);
      }
    }
    if (!candidates.length) $('candidates').textContent = '未发现可用候选。可更换选段或手动添加。';
    panel('extract');
  }
  function renderLibrary() {
    const query = $('filter').value.toLowerCase(); $('library').replaceChildren(); libraryControls = [];
    const rows = service.snapshot().entries.filter(e => JSON.stringify([e.source, e.target, e.domain]).toLowerCase().includes(query));
    for (const term of rows.slice(0, 300)) {
      const row = editor(term, $('library'), false); libraryControls.push(row);
      const save = make('button'); save.textContent = '保存修改'; save.onclick = guarded(async () => { await service.update(term.id, row.value()); renderLibrary(); status('已保存；后续请求将使用新译名。已有回复不会自动改写。'); }); row.card.append(save);
    }
    if (rows.length > 300) { const note = make('p'); note.textContent = '显示前 300 条，请通过筛选缩小范围。'; $('library').append(note); }
    if (!rows.length) $('library').textContent = '还没有匹配的已确认术语。';
  }
  $('selection').onclick = guarded(async () => { const text = service.selectedText(args.attachmentID); if (!text) throw new Error('没有读取到当前选区，请先在 PDF 中选择文字。'); $('material').value = text.slice(0, 60000); status('已载入当前选区，尚未发送给 AI。'); });
  const read = async () => { const result = await service.readPDF(args.attachmentID, $('pages').value); $('material').value = result.text; status('已读取 ' + result.text.length + ' 字符，尚未发送给 AI。' + (result.truncated ? '超过 60000 字符，当前只载入前 60000 字符；可改用选区。' : '') + (result.maxPages ? '范围为前 ' + result.maxPages + ' 页内可读取的文字。' : '已按全书范围读取。')); };
  $('read').onclick = guarded(read);
  $('extract').onclick = guarded(async () => {
    if (running) return;
    running = new window.AbortController(); $('extract').disabled = true; $('stop').disabled = false;
    const timer = window.setTimeout(() => running?.abort(), 480000);
    try {
      candidates = await service.extract($('material').value, $('candidate-domain').value, running.signal, (n, total) => status('正在使用侧栏当前模型提取术语：第 ' + n + '/' + total + ' 段。结果只供预览，尚未入库。'));
      if (args.attachmentID) for (const e of candidates) e.sources = [{ attachmentID: args.attachmentID, origin: args.fromOCR ? 'ocr' : 'pdf', capturedAt: new Date().toISOString() }];
      renderCandidates(); status('提取出 ' + candidates.length + ' 条候选，请核对译名、领域与拼音，再将勾选项入库。');
    } finally { window.clearTimeout(timer); running = null; $('extract').disabled = false; $('stop').disabled = true; }
  });
  $('stop').onclick = () => running?.abort();
  $('manual').onclick = () => { candidates.push({ source: '', target: '', aliases: [], avoid: [], pinyin: '', domain: $('candidate-domain').value || '通用', enabled: true }); renderCandidates(); controls.at(-1).card.open = true; };
  $('select-all').onclick = () => controls.forEach(row => { row.check.checked = true; });
  $('select-none').onclick = () => controls.forEach(row => { row.check.checked = false; });
  $('commit').onclick = guarded(async () => {
    const rows = controls.filter(r => r.check.checked).map(r => r.value()); if (!rows.length) throw new Error('请先勾选要入库的候选术语。');
    const result = await service.commit(rows); candidates = []; renderCandidates(); renderLibrary(); status('已入库 ' + result.added + ' 条，跳过相同译名 ' + result.skipped + ' 条。后续 AI 请求与翻译使用已确认术语。');
  });
  $('filter').oninput = renderLibrary;
  $('delete').onclick = guarded(async () => { const ids = libraryControls.filter(r => r.check.checked).map(r => r.term.id); if (!ids.length) throw new Error('请勾选要删除的术语。'); await service.remove(ids); renderLibrary(); status('已移除 ' + ids.length + ' 条。上次保存前的词库保留为本机 .bak。'); });
  const settings = async () => service.settings({ enabled: $('enabled').checked, domain: $('active-domain').value, shuiDir: $('shui-dir').value });
  $('settings').onclick = guarded(async () => { await settings(); status('应用设置已保存。未开启自动提取或自动同步输入法。'); });
  $('export').onclick = guarded(async () => { await settings(); const result = await service.exportShui(); status('已导出 ' + result.count + ' 条术语到：' + result.path + '\n中文词组使用水杉“批量导入纯汉字词组”；全拼/英文文件用相应“批量导入”。释义文件不要作为全拼词库导入。'); });
  $('open-share').onclick = guarded(() => service.openShare());
  $('sync').onclick = guarded(async () => { await settings(); const result = await service.syncShuiTranslations(); status('已同步 ' + result.count + ' 条中英释义，跳过与水杉原设置冲突的 ' + result.conflicts + ' 条。原文件已备份。请在水杉中重启输入法使其生效；未更改输入法历史或词频。'); });
  $('import-file').onchange = guarded(async () => {
    const file = $('import-file').files[0]; if (!file) return;
    if (file.size > 5000000) throw new Error('导入文件超过 5 MB。');
    candidates = service.parseImport(await file.text(), $('import-format').value); renderCandidates(); status('已读取 ' + candidates.length + ' 条候选，尚未入库；请核对双语含义。');
  });
  $('close').onclick = () => window.close();
  if (args.translation) {
    $('translation-choice').hidden = false; $('continue').hidden = false; $('close').textContent = '取消本次翻译';
    $('continue').onclick = guarded(async () => {
      if (running) throw new Error('请先完成或停止术语提取。');
      await settings(); const terms = $('use-glossary').checked ? service.glossary() : [];
      if (terms.length && args.engine !== 'pdf2zh_next') throw new Error('已确认术语表需要 PDF2zh Next 引擎；请切换引擎或取消本次使用术语表。');
      if (terms.length > 2000) throw new Error('本次术语超过 2000 条，请指定启用领域。');
      if (terms.length) await service.checkBackend(args.serverURL);
      args.finish(terms); window.close();
    });
  }
  window.addEventListener('unload', () => running?.abort(), { once: true });
  status('已载入 ' + initial.entries.length + ' 条已确认术语。提取、入库和输入法同步均由你点击触发。');
  if (args.autoRead) read().catch(e => status(e.message));
}, { once: true });
