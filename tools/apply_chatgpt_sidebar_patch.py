"""Apply small, counted SIWC hooks to the deployed upstream sidebar bundle.

Run once against the preserved 0.8.18.1 base. Independent modules hold the
implementation. Re-running verifies the marker rather than duplicating hooks.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / 'src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js'
MARKER = '  // Local ChatGPT subscription adapter hooks (SIWC v1).'


def apply(source):
    if MARKER in source:
        return source

    def replace(old, new, count=1):
        nonlocal source
        actual = source.count(old)
        if actual != count:
            raise ValueError(f'Patch anchor count {actual}, expected {count}: {old[:100]!r}')
        source = source.replace(old, new)

    helpers = '''  // Local ChatGPT subscription adapter hooks (SIWC v1).
  function isChatGPTPreset(preset) {
    return preset?.extras?.authMode === "chatgpt_oauth";
  }
  function initializeChatGPT() {
    _globalThis.chatGPT?.configureTransport({ toInput: toOpenAIInput, runTool: runValidatedTool, usage: usageChunk });
    return _globalThis.chatGPT;
  }
  function hasModelCredentials(preset) {
    return isChatGPTPreset(preset) ? !!_globalThis.chatGPT?.available(preset) : !!preset?.apiKey?.trim();
  }
'''
    replace('  function getProvider(preset) {\n', helpers + '  function getProvider(preset) {\n    if (isChatGPTPreset(preset)) return initializeChatGPT().provider();\n')
    replace('  async function onStartup() {\n', '  async function onStartup() {\n    initializeChatGPT();\n')
    replace('    return !!preset.apiKey.trim() && !!preset.model.trim();', '    return hasModelCredentials(preset) && !!preset.model.trim();')
    replace('!!preset?.apiKey && !!preset.model', 'hasModelCredentials(preset) && !!preset?.model', count=2)
    replace('!preset.apiKey || !preset.model', '!hasModelCredentials(preset) || !preset.model', count=2)
    replace('!preset?.apiKey || !preset.model', '!hasModelCredentials(preset) || !preset?.model')
    replace('  async function testPresetConnectivity(preset, signal) {\n', '''  async function testPresetConnectivity(preset, signal) {
    if (isChatGPTPreset(preset)) {
      if (!hasModelCredentials(preset)) throw new Error("请先登录 ChatGPT 并选择可用模型。");
      let text = "";
      for await (const chunk of getProvider(preset).stream([{ role: "user", content: "请只回复：连接成功。" }], "中文阅读助手连接测试。", preset, signal)) {
        if (chunk.type === "error") throw new Error(chunk.message);
        if (chunk.type === "text_delta") text += chunk.text;
      }
      if (!text.trim()) throw new Error("ChatGPT 测试完成但未返回文本。");
      return { preset, message: "ChatGPT 订阅连接成功：" + preset.model };
    }
''')
    replace('  async function detectOpenAIModelTransports(preset, signal) {\n', '  async function detectOpenAIModelTransports(preset, signal) {\n    if (isChatGPTPreset(preset)) return preset;\n')
    replace('  async function testPresetPromptCache(preset, signal, options = {}) {\n', '  async function testPresetPromptCache(preset, signal, options = {}) {\n    if (isChatGPTPreset(preset)) throw new Error("ChatGPT 订阅通道不使用普通 API 缓存测试。");\n')
    replace('  function presetRow(doc, preset) {\n', '  function presetRow(doc, preset) {\n    if (isChatGPTPreset(preset)) return initializeChatGPT().renderPresetRow(doc, preset);\n')
    replace('      const card = row;\n      const provider = controlValue(card, "provider")', '''      const card = row;
      if (card.dataset.chatgpt === "true") return previous.get(card.dataset.id);
      const provider = controlValue(card, "provider")''')
    replace('      if (!preset.apiKey.trim()) {\n', '      if (!isChatGPTPreset(preset) && !preset.apiKey.trim()) {\n')
    replace('if (preset.provider === "openai" && connectionChanged) {', 'if (preset.provider === "openai" && !isChatGPTPreset(preset) && connectionChanged) {')
    replace('    byID(doc, "zai-preset-add-openai")?.addEventListener(\n', '''    byID(doc, "zai-preset-add-chatgpt")?.addEventListener("click", () => initializeChatGPT().openSettings());
    byID(doc, "zai-preset-add-openai")?.addEventListener(
''')
    replace('    const root = byID(doc, "zotero-ai-sidebar-tool-settings");\n    if (!root) return;\n', '''    const root = byID(doc, "zotero-ai-sidebar-tool-settings");
    if (!root) return;
    const chatGPT = initializeChatGPT();
    if (chatGPT) chatGPT.onPresetsChanged = () => {
      refreshSidebarPreferences();
      if (root.isConnected) renderPresetSettings(doc, getActiveSidebarPresetId());
    };
''')
    return source


def apply_write_scope(source):
    marker = '    // Local SIWC write scope: bind callbacks to the original item.'
    if marker in source:
        return source
    edits = [
        ('    return { tools, dispose: highlightSession.dispose };', marker + '\n    return { tools: tools.map(tool => ({ ...tool, targetItemID: options.itemID })), dispose: highlightSession.dispose };'),
        ('const result = await options.appendToChildNote(content);', 'const result = await options.appendToChildNote(content, options.itemID);'),
        ('appendToChildNote: async (content) => {', 'appendToChildNote: async (content, boundItemID) => {'),
        ('            state.itemID,\n            content\n          );\n          refreshVisibleNoteWindow(', '            boundItemID,\n            content\n          );\n          refreshVisibleNoteWindow('),
    ]
    for old, new in edits:
        count = source.count(old)
        if count != 1:
            raise ValueError(f'Write scope anchor count {count}: {old[:80]!r}')
        source = source.replace(old, new)
    return source


def apply_trial_bridge(source):
    marker = '    // Opt-in isolated-profile acceptance bridge; no credential export.'
    if marker in source:
        return source
    old = '    return _globalThis.chatGPT;\n  }\n  function hasModelCredentials'
    new = '''    // Opt-in isolated-profile acceptance bridge; no credential export.
    if (_globalThis.chatGPT && Zotero.Prefs.get("extensions.zotero-ai-sidebar.trialAutomation", true) === true) {
      _globalThis.chatGPT.createTrialTools = itemID => createZoteroAgentToolSession({
        itemID, source: zoteroContextSource,
        appendToChildNote: (content, boundItemID) => appendAssistantContentToItemNote(Zotero.getMainWindow().document, boundItemID, content)
      });
    }
    return _globalThis.chatGPT;
  }
  function hasModelCredentials'''
    if source.count(old) != 1:
        raise ValueError('Acceptance bridge anchor missing/ambiguous')
    return source.replace(old, new)


def apply_acceptance_accessors(source):
    marker = '      // Isolated acceptance also exercises original API and translation paths.'
    if marker in source:
        return source
    old = '      _globalThis.chatGPT.createTrialTools = itemID => createZoteroAgentToolSession({'
    new = marker + '''
      _globalThis.chatGPT.createTrialProvider = preset => getProvider(preset);
      _globalThis.chatGPT.trialTranslate = (text, preset, signal) => requestTranslation([{ role: "user", content: text }], preset, signal);
''' + old
    if source.count(old) != 1:
        raise ValueError('Acceptance accessor anchor missing/ambiguous')
    return source.replace(old, new)


if __name__ == '__main__':
    original = TARGET.read_bytes().decode('utf-8')
    newline = '\r\n' if '\r\n' in original else '\n'
    patched = apply_acceptance_accessors(apply_trial_bridge(apply_write_scope(apply(original.replace('\r\n', '\n')))))
    TARGET.write_bytes(patched.replace('\n', newline).encode('utf-8'))
    print('ChatGPT subscription entry hooks applied/verified.')
