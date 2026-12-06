/* Installed only as an opt-in synthetic-profile acceptance add-on. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  const report = { schemaVersion: 1, syntheticOnly: true, startedAt: Date.now(), checks: {}, rounds: [] };
  const started = Date.now();
  const path = PathUtils.join(Zotero.Profile.dir, 'chatgpt-acceptance.json');
  const save = async () => IOUtils.writeJSON(path, report, { tmpPath: path + '.tmp' });
  try {
    if (Zotero.Prefs.get('extensions.zotero-ai-sidebar.acceptanceOffline', true) === true) {
      Services.io.manageOfflineStatus = false;
      Services.io.offline = true;
    }
    await Zotero.initializationPromise;
    await Zotero.uiReadyPromise;
    const mode = Zotero.Prefs.get('extensions.zotero-ai-sidebar.acceptanceMode', true);
    if (mode !== 'baseline-start') for (let i = 0; i < 200 && !Zotero.AISidebarChatGPT; i++) await Zotero.Promise.delay(50);
    const service = Zotero.AISidebarChatGPT;
    report.checks.service = !!service;
    report.readyMs = Date.now() - started;
    if (mode === 'cold-start' || mode === 'baseline-start') {
      report.checks.noAccounts = !service || service.accounts().length === 0;
      report.checks.offline = Services.io.offline;
      report.completed = true;
      await save();
      Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
      return;
    }
    if (mode !== 'synthetic-live') throw new Error('Unknown acceptance mode');
    const profile = Zotero.Profile.dir.replaceAll('\\', '/');
    if (!profile.includes('/chatgpt-integration/trial-v2/')) throw new Error('Live acceptance requires the isolated trial-v2 profile');
    const parentID = Zotero.Prefs.get('extensions.zotero-ai-sidebar.trialItemID', true);
    const attachmentID = Zotero.Prefs.get('extensions.zotero-ai-sidebar.trialAttachmentID', true);
    const parent = await Zotero.Items.getAsync(parentID);
    if (!parent || parent.getField('title') !== 'ChatGPT 辅助阅读试用：MOSFET 选段解释') throw new Error('Synthetic fixture identity mismatch');
    await Zotero.Reader.open(attachmentID);
    const presets = JSON.parse(Zotero.Prefs.get('extensions.zotero-ai-sidebar.presets', true) || '[]');
    const preset = presets.find(p => p.extras?.authMode === 'chatgpt_oauth' && service.available(p));
    if (!preset) throw new Error('No signed-in subscription reading preset');
    report.checks.authorizedPreset = true;
    const session = service.createTrialTools(parentID);
    const conversation = [];
    const prompts = [
      '先调用 zotero_get_current_item 读取当前条目，然后用中文简短说明这份材料的主题。只用两句话。',
      '调用 zotero_get_annotations 查看此材料现有批注，然后说明有没有批注。不要创建或修改批注。',
      '解释选中这段的物理意义：The threshold voltage of a MOSFET is the gate-to-source voltage required to establish a conducting channel. It depends on oxide thickness, substrate doping and body bias. 用三句话回答。',
      '继续上文，阈值电压为什么会受到体偏置影响？请用中文两句话解释，并区分栅源电压与漏源电压。',
      '把这句话翻译成自然的中文学术表达：For constant-field scaling, dimensions and voltages are reduced together. 只输出译文。'
    ];
    for (let index = 0; index < prompts.length; index++) {
      const entry = { ordinal: index + 1, textChars: 0, toolCalls: [], protocol: [], failed: false };
      service.onProtocolEvent = event => { if (entry.protocol.length < 100 && !['response.output_text.delta','response.reasoning_summary_text.delta'].includes(event.type)) entry.protocol.push(event); };
      conversation.push({ role: 'user', content: prompts[index] });
      let answer = '';
      const controller = new (Zotero.getMainWindow().AbortController)();
      for await (const chunk of service.provider().stream(conversation, '你是中文半导体论文阅读助手，使用准确的行业术语。按要求调用只读工具，不修改数据。', preset, controller.signal,
        { tools: session.tools, permissionMode: 'default', maxToolIterations: 8 })) {
        if (chunk.type === 'text_delta') answer += chunk.text;
        if (chunk.type === 'tool_call') entry.toolCalls.push({ name: chunk.name.replace(/^zotero\./, ''), status: chunk.status });
        if (chunk.type === 'error') entry.failed = true;
      }
      entry.textChars = answer.length;
      entry.success = !entry.failed && answer.trim().length > 0;
      report.rounds.push(entry);
      conversation.push({ role: 'assistant', content: answer });
      await save();
    }
    report.checks.fiveRounds = report.rounds.length === 5 && report.rounds.every(r => r.success);
    report.checks.realMetadataTool = report.rounds[0].toolCalls.some(c => c.name === 'zotero_get_current_item' && c.status === 'completed');
    report.checks.realAnnotationsTool = report.rounds[1].toolCalls.some(c => c.name === 'zotero_get_annotations' && c.status === 'completed');
    session.dispose();
    report.completed = true;
  } catch (error) {
    report.completed = false;
    // Keep token-bearing or model-generated text out of diagnostics.
    report.failure = { name: error.name, category: 'acceptance-operation-failed' };
  }
  report.finishedAt = Date.now();
  await save();
  // Only this explicit test-profile add-on controls its own process.
  Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
}
