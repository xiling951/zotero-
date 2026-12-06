"""Counted, idempotent terminology hooks for the deployed plugin baselines.

Preserves the original newline bytes. Runtime data/credentials are never read.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def patch(path, marker, replacements):
    target = ROOT / path
    original = target.read_bytes().decode('utf-8')
    newline = '\r\n' if '\r\n' in original else '\n'
    text = original.replace('\r\n', '\n')
    if marker in text:
        return
    for old, new in replacements:
        if text.count(old) != 1:
            raise ValueError(f'{path}: missing or ambiguous hook anchor')
        text = text.replace(old, new)
    target.write_bytes(text.replace('\n', newline).encode('utf-8'))


def main():
    patch('src/plugins/zotero-ai-sidebar@local/content/scripts/zotero-ai-sidebar.js',
          '// Local reviewed terminology provider hook.', [
        ('  function getProvider(preset) {', '  function getBaseProvider(preset) {'),
        ('  // src/translate/translator.ts', '''  // Local reviewed terminology provider hook.
  function getProvider(preset) {
    const provider = getBaseProvider(preset);
    return Zotero.Terminology ? Zotero.Terminology.wrapProvider(provider) : provider;
  }

  // src/translate/translator.ts'''),
        ('  function defineGlobal(name, getter) {', '''  // Explicit, read-only model gateway for reviewed terminology extraction.
  Zotero.AISidebarTextClient = {
    async *stream(text, systemPrompt, signal, applyTerminology = false) {
      const presets = JSON.parse(Zotero.Prefs.get("extensions.zotero-ai-sidebar.presets", true) || "[]");
      const selected = Zotero.Prefs.get("extensions.zotero-ai-sidebar.selectedPresetID", true);
      const preset = presets.find(p => p.id === selected);
      if (!preset?.model || !hasModelCredentials(preset)) throw new Error("请先在 AI 侧栏选择已连接的模型。");
      const provider = applyTerminology ? getProvider(preset) : getBaseProvider(preset);
      yield* provider.stream([{ role: "user", content: text }], systemPrompt, preset, signal,
        { tools: [], terminologyExtract: !applyTerminology, toolSettings: { webSearchMode: "disabled", mcpServers: [], arxivMcp: { enabled: false } } });
    }
  };
  function defineGlobal(name, getter) {''')])
    patch('src/plugins/zotero-ai-sidebar@local/bootstrap.js', 'delete Zotero.AISidebarTextClient;', [
        ('  delete Zotero.AISidebarWebSearch;', '  delete Zotero.AISidebarWebSearch;\n  delete Zotero.AISidebarTextClient;')])
    patch('src/plugins/pdf2zh@guaguastandup.com/content/scripts/pdf2zh.js', '// Reviewed terminology snapshot, before submitting a translation.', [
        ('          const config2 = this.getServerConfig();\n          tasks.push({', '''          const config2 = this.getServerConfig();
          // Reviewed terminology snapshot, before submitting a translation.
          if (endpoint === "translate" && Zotero.Terminology) {
            const attachment = await this.getAttachmentItem(item);
            const terms = await Zotero.Terminology.prepareTranslation(attachment.id, config2);
            if (terms === null) continue;
            config2.terminology = terms;
          }
          tasks.push({''')])
    patch('src/plugins/zotero-local-ocr@local/controller.js', '// Explicit opt-in: open a review window; never auto-send OCR text to AI.', [
        ('  async begin(sourceID, pages) {', '  canExtractTerminology() { return !!Zotero.Terminology; }\n  openTerminology(attachmentID) { return Zotero.Terminology?.open({ attachmentID, fromOCR: true, autoRead: true }); }\n\n  async begin(sourceID, pages, options = {}) {'),
        ('await this.beginJob(sourceID, pages);', 'await this.beginJob(sourceID, pages, options);'),
        ('  async beginJob(sourceID, pages) {', '  async beginJob(sourceID, pages, options = {}) {'),
        ('parentKey: source.parentID ? Zotero.Items.get(source.parentID).key : null, pages };', 'parentKey: source.parentID ? Zotero.Items.get(source.parentID).key : null, pages, extractTerminology: options.extractTerminology === true };'),
        ("          try { await this.importResult(id, job, state); }", """          try {
            await this.importResult(id, job, state);
            // Explicit opt-in: open a review window; never auto-send OCR text to AI.
            if (job.imported && job.request.extractTerminology && !job.termPrompted && Zotero.Terminology) {
              const marker = PathUtils.join(job.dir, 'terminology-prompted.json');
              job.termPrompted = true;
              if (!(await IOUtils.exists(marker))) {
                await this.writeJSON(marker, { opened: true });
                Zotero.Terminology.open({ attachmentID: job.imported, fromOCR: true, autoRead: true });
              }
            }
          }""")])
    patch('src/plugins/zotero-local-ocr@local/content/dialog.xhtml', 'id="extract-terminology"', [
        ('  <div class="actions"><button id="start">', '  <label><input id="extract-terminology" type="checkbox" /> 完成后打开 AI 术语提取（发送前可审核材料）</label>\n  <div class="actions"><button id="start">')])
    patch('src/plugins/zotero-local-ocr@local/content/dialog.js', '// Optional terminology review after OCR.', [
        ('await controller.begin(Number(select.value), pages);', "// Optional terminology review after OCR.\n    await controller.begin(Number(select.value), pages, { extractTerminology: byID('extract-terminology').checked });"),
        ("open.onclick = () => guarded(() => controller.openResult(job.id)); card.append(open);", """open.onclick = () => guarded(() => controller.openResult(job.id)); card.append(open);
      if (controller.canExtractTerminology?.()) {
        const terms = document.createElement('button'); terms.textContent = 'AI 提取术语…';
        terms.onclick = () => controller.openTerminology(job.importedID); card.append(terms);
      }""")])
    print('Reviewed terminology hooks applied/verified.')


if __name__ == '__main__':
    main()
