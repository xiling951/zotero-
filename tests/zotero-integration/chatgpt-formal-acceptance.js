/* Temporary opt-in QA. Creates only a marked synthetic entry and erases it afterwards. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise;
  if (Zotero.Prefs.get('extensions.zotero-ai-sidebar.allowFormalAcceptance', true) !== true) return;
  const report = { schemaVersion: 1, syntheticOnly: true, checks: {}, operations: [] };
  const reportPath = PathUtils.join(Zotero.Profile.dir, 'chatgpt-formal-acceptance.json');
  const save = () => IOUtils.writeJSON(reportPath, report, { tmpPath: reportPath + '.tmp' });
  const win = Zotero.getMainWindow();
  const created = [];
  let reader, session;
  const previousTab = win.Zotero_Tabs?.selectedID;
  try {
    await Zotero.uiReadyPromise;
    const service = Zotero.AISidebarChatGPT;
    const presets = JSON.parse(Zotero.Prefs.get('extensions.zotero-ai-sidebar.presets', true) || '[]');
    const preset = presets.find(p => p.extras?.authMode === 'chatgpt_oauth' && service.available(p));
    if (!preset) throw new Error('No migrated connected subscription preset');
    report.checks.migratedAccount = true;
    const parent = new Zotero.Item('journalArticle');
    const marker = 'ChatGPT controlled QA fixture ' + win.crypto.randomUUID();
    parent.setField('title', marker); await parent.saveTx(); created.push({ id: parent.id, key: parent.key, marker });
    report.temporaryEntries = created;
    await save();
    const attachment = await Zotero.Attachments.importFromFile({
      file: Zotero.Prefs.get('extensions.zotero-ai-sidebar.acceptancePDF', true), parentItemID: parent.id, title: 'Controlled synthetic reading fixture' });
    reader = await Zotero.Reader.open(attachment.id);
    session = service.createTrialTools(parent.id);
    async function ask(label, prompt, options = {}, chosen = preset) {
      const entry = { label, textChars: 0, toolCalls: [], failed: false };
      let answer = '';
      const controller = new win.AbortController();
      const timer = win.setTimeout(() => controller.abort(), 90000);
      try {
        const provider = service.createTrialProvider(chosen);
        for await (const chunk of provider.stream([{ role: 'user', content: prompt }], '你是中文论文阅读助手。此文献为受控合成测试。遵守用户对工具、引用和写入的明确要求。', chosen, controller.signal,
          { tools: session.tools, permissionMode: 'default', maxToolIterations: 8, ...options })) {
          if (chunk.type === 'text_delta') answer += chunk.text;
          if (chunk.type === 'tool_call') entry.toolCalls.push({ name: chunk.name.replace(/^zotero\./, ''), status: chunk.status });
          if (chunk.type === 'error') entry.failed = true;
          if (options.cancelAfterText && answer.length) controller.abort();
        }
      } catch (_) { entry.failed = true; }
      finally { win.clearTimeout(timer); }
      entry.textChars = answer.length; entry.success = !entry.failed && !!answer.trim();
      report.operations.push(entry); await save();
      return { entry, answer };
    }
    const basic = await ask('migrated-inference', '用中文一句话解释 MOSFET 的阈值电压。');
    report.checks.migratedInference = basic.entry.success;
    const denied = await ask('permission-default', '调用 zotero_append_to_note，内容严格为 ChatGPT synthetic permission fixture。如果工具拒绝写入，不要重复调用，只回复“草稿已准备”。');
    report.checks.defaultWriteBlocked = denied.entry.toolCalls.some(c => c.name === 'zotero_append_to_note' && c.status === 'error') && parent.getNotes().length === 0;
    const noteText = 'ChatGPT integration synthetic note fixture 20261022';
    for (let round = 0; round < 2; round++) await ask('permitted-write-' + round,
      '现在明确要求写入当前受控测试条目的笔记。只调用一次 zotero_append_to_note，content 参数严格是这段原文，不添加标点或标题：' + noteText + '。工具结果已经写入或已经完成时就停止，不要改写内容再调用。', { permissionMode: 'yolo' });
    const notes = parent.getNotes().map(id => Zotero.Items.get(id));
    const noteHTML = notes.map(item => item.getNote()).join('\n');
    report.checks.realNoteSaved = notes.length === 1 && noteHTML.includes(noteText);
    report.checks.realNoteDeduplicated = noteHTML.split(noteText).length - 1 === 1;
    const translate = await service.trialTranslate('The threshold voltage depends on substrate doping and body bias.', preset, new win.AbortController().signal);
    report.checks.existingTranslationPipeline = !!translate.text && /[\u4e00-\u9fff]/.test(translate.text);
    const search = await ask('real-web-search', '必须调用 web_search，搜索 MIT MOSFET threshold voltage lecture，并用中文给出一个真实来源链接。只回答两句话。',
      { toolSettings: { webSearchMode: 'live', mcpServers: [], arxivMcp: { enabled: false } } });
    report.checks.realWebSearch = search.entry.success && search.entry.toolCalls.some(c => c.name === 'web_search' && c.status === 'completed') && /https?:\/\//.test(search.answer);
    const read = await ask('real-web-read', '必须调用 web_read 读取 https://api-docs.deepseek.com/api/search/ ，然后用两句话说明此网页介绍的功能，并保留原链接。',
      { toolSettings: { webSearchMode: 'live', mcpServers: [], arxivMcp: { enabled: false } } });
    report.checks.realWebRead = read.entry.success && read.entry.toolCalls.some(c => c.name === 'web_read' && c.status === 'completed');
    const cancel = await ask('real-cancellation', '详细讲解 MOSFET 的短沟道效应、阈值电压与体效应，至少十段。', { cancelAfterText: true });
    report.checks.realCancellation = cancel.entry.failed && cancel.entry.textChars > 0;
    report.legacyModels = [];
    for (const old of presets.filter(p => p.extras?.authMode !== 'chatgpt_oauth' && p.apiKey && p.model)) {
      const legacy = await ask('legacy-model', '请只回复 OK。', { tools: [] }, old);
      report.legacyModels.push({ success: legacy.entry.success, qwen: /qwen/i.test(old.model), deepseek: /deepseek/i.test(old.model) });
    }
    // Exercise a real refresh on the authorized session without exposing credentials.
    const logins = await Services.logins.searchLoginsAsync({ origin: 'chrome://zotero-ai-sidebar', httpRealm: 'ChatGPT subscription credentials' });
    const login = logins.find(item => item.username === preset.extras.accountRef);
    if (login) {
      const before = JSON.parse(login.password);
      const altered = login.clone(); altered.password = JSON.stringify({ ...before, expiresAt: 0 });
      await Services.logins.modifyLogin(login, altered);
      try {
        await service.auth.access(preset.extras.accountRef);
        const afterLogin = (await Services.logins.searchLoginsAsync({ origin: 'chrome://zotero-ai-sidebar', httpRealm: 'ChatGPT subscription credentials' })).find(item => item.username === preset.extras.accountRef);
        const after = JSON.parse(afterLogin.password);
        report.checks.realRefresh = after.expiresAt > Date.now() && after.refreshToken !== before.refreshToken;
      } catch (_) {
        const currentLogin = (await Services.logins.searchLoginsAsync({ origin: 'chrome://zotero-ai-sidebar', httpRealm: 'ChatGPT subscription credentials' })).find(item => item.username === preset.extras.accountRef);
        const current = JSON.parse(currentLogin.password);
        if (current.refreshToken === before.refreshToken && current.expiresAt === 0) await Services.logins.modifyLogin(currentLogin, login);
        report.checks.realRefresh = false;
      }
    }
    const afterRefresh = await ask('post-refresh-inference', '请只回复：连接正常。', { tools: [] });
    report.checks.inferenceAfterRefresh = afterRefresh.entry.success;
    report.completed = true;
  } catch (_) { report.completed = false; report.failure = 'formal-acceptance-operation-failed'; }
  finally {
    session?.dispose();
    if (reader?.tabID) { try { await win.Zotero_Tabs.close(reader.tabID); } catch (_) {} }
    if (previousTab) { try { win.Zotero_Tabs.select(previousTab); } catch (_) {} }
    for (const target of created) {
      const item = await Zotero.Items.getAsync(target.id);
      if (item && item.key === target.key && item.getField('title') === target.marker) await Zotero.Items.erase([item.id]);
    }
    report.checks.syntheticCleanup = created.every(target => !Zotero.Items.get(target.id));
    report.finishedAt = Date.now(); await save();
    Zotero.Prefs.set('extensions.zotero-ai-sidebar.allowFormalAcceptance', false, true);
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
}
