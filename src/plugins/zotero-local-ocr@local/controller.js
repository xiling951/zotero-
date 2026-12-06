/* Local file bridge: direct argument arrays, no shell, no network endpoint. */
var LocalOCRController = class {
  constructor() {
    this.windows = new Map();
    this.dialogs = new Set();
    this.jobs = new Map();
    this.stopped = false;
    this.toolbarHandler = event => {
      if (event.reader._type !== 'pdf') return;
      const button = event.doc.createElement('button');
      button.textContent = 'OCR';
      button.className = 'toolbar-button zotero-local-ocr-button';
      button.title = '为当前 PDF 添加可选择文字层';
      button.style.cssText = 'width:auto;min-width:36px;font-size:12px;padding:0 5px';
      button.addEventListener('click', () => this.open(Zotero.getMainWindow(), event.reader.itemID));
      event.append(button);
    };
  }

  async start() {
    const profile = Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path;
    this.root = Zotero.Prefs.get('extensions.zotero-local-ocr.projectRoot', true)
      || PathUtils.parent(PathUtils.parent(profile));
    this.runtime = PathUtils.join(this.root, 'runtime');
    this.jobRoot = PathUtils.join(this.runtime, 'ocr-jobs');
    this.python = PathUtils.join(this.root, 'ocr', 'runtime', 'Scripts', 'python.exe');
    this.worker = PathUtils.join(this.root, 'ocr', 'zotero_worker.py');
    this.Subprocess = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs').Subprocess;
    await IOUtils.makeDirectory(this.jobRoot, { ignoreExisting: true });
    if (await IOUtils.exists(this.python) && await IOUtils.exists(this.worker)) {
      const recovery = await this.Subprocess.call({ command: this.python,
        arguments: ['-I', this.worker, '--recover', this.jobRoot], stderr: 'stdout' });
      while (await recovery.stdout.readString()) {}
      await recovery.wait();
    }
    for (const win of Zotero.getMainWindows()) this.attach(win);
    Zotero.Reader.registerEventListener('renderToolbar', this.toolbarHandler, 'zotero-local-ocr@local');
    // Recover finished/pending jobs after a reader restart; never rerun a worker implicitly.
    for (const dir of await IOUtils.getChildren(this.jobRoot)) {
      const request = await this.readJSON(PathUtils.join(dir, 'request.json'));
      if (!request?.sourceKey || !request.libraryID) continue;
      const source = Zotero.Items.getByLibraryAndKey(request.libraryID, request.sourceKey);
      if (!source || source.deleted) continue;
      this.jobs.set(PathUtils.filename(dir), { dir, request, source, process: null });
    }
    this.timer = Zotero.getMainWindow().setInterval(() => this.tick().catch(e => Zotero.logError(e)), 1000);
    await this.tick();
  }

  attach(win) {
    if (this.windows.has(win)) return;
    const doc = win.document;
    const popup = doc.getElementById('zotero-itemmenu');
    const tools = doc.getElementById('menu_ToolsPopup');
    const nodes = [];
    const add = (parent, id) => {
      if (!parent) return;
      const item = doc.createXULElement('menuitem');
      item.id = id;
      item.setAttribute('label', 'OCR：添加可选择文字层…');
      item.addEventListener('command', () => this.open(win));
      parent.append(item);
      nodes.push(item);
      return item;
    };
    const context = add(popup, 'local-ocr-item');
    add(tools, 'local-ocr-tools');
    const showing = event => {
      if (event.target !== popup || !context) return;
      const selected = win.ZoteroPane.getSelectedItems();
      context.hidden = selected.length !== 1 || !(selected[0].isRegularItem()
        || (selected[0].isAttachment() && selected[0].attachmentContentType === 'application/pdf'));
    };
    popup?.addEventListener('popupshowing', showing);
    this.windows.set(win, { nodes, popup, showing });
  }

  detach(win) {
    const entry = this.windows.get(win);
    if (!entry) return;
    entry.popup?.removeEventListener('popupshowing', entry.showing);
    entry.nodes.forEach(node => node.remove());
    this.windows.delete(win);
  }

  async open(win, itemID) {
    try {
      let item = itemID ? Zotero.Items.get(itemID) : null;
      if (!item && win.Zotero_Tabs?.selectedType === 'reader') {
        item = Zotero.Items.get(Zotero.Reader.getByTabID(win.Zotero_Tabs.selectedID)?.itemID);
      }
      if (!item) {
        const selected = win.ZoteroPane.getSelectedItems();
        if (selected.length === 1) item = selected[0];
      }
      const candidates = item?.isRegularItem() ? item.getAttachments().map(id => Zotero.Items.get(id)) : [item];
      const attachments = candidates.filter(a => a && !a.deleted && a.isAttachment()
        && a.attachmentContentType === 'application/pdf');
      if (!attachments.length) throw new Error('请先在文献库选择一个 PDF 附件，或打开 PDF 后使用工具菜单。');
      const reader = Zotero.Reader._readers.find(r => attachments.some(a => a.id === r.itemID));
      const currentPage = (reader?._internalReader?._state?.primaryViewState?.pageIndex
        ?? attachments[0].getAttachmentLastPageIndex() ?? 0) + 1;
      const dialog = win.openDialog('chrome://zotero-local-ocr/content/dialog.xhtml', '',
        'chrome,centerscreen,resizable,width=620,height=610',
        { controller: this, attachments, currentPage });
      this.dialogs.add(dialog);
      dialog.addEventListener('unload', () => this.dialogs.delete(dialog), { once: true });
    } catch (e) { Services.prompt.alert(win, 'PDF 文字层', e.message); }
  }

  async readJSON(path) {
    try { return await IOUtils.readJSON(path); } catch (_) { return null; }
  }

  async hasLocalFile(item) {
    const path = await item.getFilePathAsync();
    return !!path && await IOUtils.exists(path);
  }

  async writeJSON(path, data) {
    await IOUtils.writeJSON(path, data, { tmpPath: path + '.tmp' });
  }

  canExtractTerminology() { return !!Zotero.Terminology; }
  openTerminology(attachmentID) { return Zotero.Terminology?.open({ attachmentID, fromOCR: true, autoRead: true }); }

  async begin(sourceID, pages, options = {}) {
    if (this.starting) throw new Error('正在准备 OCR 任务，请稍候。');
    this.starting = true;
    try { return await this.beginJob(sourceID, pages, options); }
    finally { this.starting = false; }
  }

  async beginJob(sourceID, pages, options = {}) {
    if (this.stopped) throw new Error('OCR 插件正在关闭。');
    const source = Zotero.Items.get(sourceID);
    if (!source || source.deleted || !source.isAttachment()
      || source.attachmentContentType !== 'application/pdf') throw new Error('原 PDF 附件不可用。');
    const library = Zotero.Libraries.get(source.libraryID);
    if (!library.editable || !library.filesEditable) throw new Error('此文献库没有新增附件的权限。');
    const path = await source.getFilePathAsync();
    if (!path || !(await IOUtils.exists(path))) throw new Error('附件尚未下载到本机，请先在 Zotero 打开原 PDF。');
    if (!(await IOUtils.exists(this.python)) || !(await IOUtils.exists(this.worker))) {
      throw new Error('本地 OCR 环境未安装。请在项目目录运行 scripts/Setup-OCR.ps1。');
    }
    // A single worker limits memory/CPU use and prevents checkpoint write races.
    for (const [id, job] of this.jobs) {
      const state = await this.readJSON(PathUtils.join(job.dir, 'state.json'));
      if (state?.status === 'running' || job.launching) {
        if (job.source.id === sourceID) return id;
        throw new Error('已有 OCR 任务正在运行，请等待完成或在进度窗口取消后再开始。');
      }
    }
    const id = Zotero.Utilities.randomString(16);
    const dir = PathUtils.join(this.jobRoot, id);
    await IOUtils.makeDirectory(dir);
    const request = { source: path, sourceKey: source.key, libraryID: source.libraryID,
      parentKey: source.parentID ? Zotero.Items.get(source.parentID).key : null, pages, extractTerminology: options.extractTerminology === true };
    await this.writeJSON(PathUtils.join(dir, 'request.json'), request);
    await this.writeJSON(PathUtils.join(dir, 'state.json'), { status: 'running', message: '正在启动本地 OCR…' });
    const job = { dir, request, source, launching: true, process: null };
    this.jobs.set(id, job);
    try {
      job.process = await this.Subprocess.call({ command: this.python,
        arguments: ['-I', '-u', this.worker, '--request', PathUtils.join(dir, 'request.json')], stderr: 'stdout' });
      job.launching = false;
      // Drain diagnostic output to avoid a full pipe blocking the OCR process.
      job.output = (async () => { while (await job.process.stdout.readString()) {} })();
      job.process.wait().then(async () => {
        await job.output;
        const state = await this.readJSON(PathUtils.join(dir, 'state.json'));
        if (state?.status === 'running') await this.writeJSON(PathUtils.join(dir, 'state.json'),
          { status: 'failed', message: 'OCR 进程意外退出。再次开始可沿用已识别页面。' });
        await this.tick();
      }).catch(e => Zotero.logError(e));
      return id;
    } catch (e) {
      job.launching = false;
      await this.writeJSON(PathUtils.join(dir, 'state.json'), { status: 'failed', message: 'OCR 启动失败：' + e.message });
      throw e;
    }
  }

  async cancel(id) {
    const job = this.jobs.get(id);
    if (job) { await IOUtils.writeUTF8(PathUtils.join(job.dir, 'cancel'), 'cancel'); job.cancelling = true; }
  }

  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      for (const [id, job] of this.jobs) {
        const state = await this.readJSON(PathUtils.join(job.dir, 'state.json'));
        if (state?.status === 'ready') {
          try {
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
          }
          catch (e) { job.importError = '识别完成，但导入失败：' + e.message + '。可点击“重试导入”。'; }
        }
      }
    } finally { this.ticking = false; }
  }

  async importResult(id, job, state) {
    if (job.imported || job.importing) return;
    const ownMarker = await this.readJSON(PathUtils.join(job.dir, 'imported.json'));
    if (ownMarker) {
      const item = Zotero.Items.getByLibraryAndKey(job.request.libraryID, ownMarker.key);
      if (item && !item.deleted && await this.hasLocalFile(item)) { job.imported = item.id; return; }
    }
    if (job.importError) return;
    job.importing = true;
    try {
      const source = Zotero.Items.getByLibraryAndKey(job.request.libraryID, job.request.sourceKey);
      if (!source || source.deleted) throw new Error('原附件已删除，结果保留在本机任务目录。');
      const parent = job.request.parentKey ? Zotero.Items.getByLibraryAndKey(source.libraryID, job.request.parentKey) : null;
      if (job.request.parentKey && (!parent || parent.deleted || source.parentID !== parent.id)) {
        throw new Error('原条目的归属已改变，请恢复原归属后重试。');
      }
      const library = Zotero.Libraries.get(source.libraryID);
      if (!library.editable || !library.filesEditable) throw new Error('文献库不允许新增附件。');
      const report = state.report;
      const output = PathUtils.join(job.dir, 'result.pdf');
      if (!report?.ready || !report.verification?.passed || report.output !== output
        || !(await IOUtils.exists(output))) throw new Error('结果未通过校验或文件缺失，已阻止导入。');
      // Repeated requests for identical source/page range reuse an existing result.
      for (const other of this.jobs.values()) {
        if (other === job || other.request.sourceKey !== job.request.sourceKey
          || other.request.libraryID !== source.libraryID || other.request.parentKey !== job.request.parentKey) continue;
        const marker = await this.readJSON(PathUtils.join(other.dir, 'imported.json'));
        if (marker?.resultKey !== state.resultKey) continue;
        const existing = Zotero.Items.getByLibraryAndKey(source.libraryID, marker.key);
        if (existing && !existing.deleted && existing.parentID === source.parentID
          && await this.hasLocalFile(existing)) {
          job.imported = existing.id;
          await this.writeJSON(PathUtils.join(job.dir, 'imported.json'), marker);
          return;
        }
      }
      const siblings = parent ? parent.getAttachments().map(key => Zotero.Items.get(key))
        : (await Zotero.Items.getAll(source.libraryID, true)).filter(i => i.isAttachment());
      // Deterministic filename recovers a crash between attachment creation and ledger save.
      let imported = siblings.find(a => !a.deleted && a.attachmentFilename === `ocr-${id}.pdf`);
      if (!imported) {
        const options = { file: output, libraryID: source.libraryID,
          title: `OCR文字层${report.partial ? '（PDF页 ' + report.requestedPages + '）' : ''}：${source.getField('title')}`,
          fileBaseName: `ocr-${id}`, contentType: 'application/pdf' };
        if (parent) options.parentItemID = parent.id;
        else options.collections = source.getCollections();
        imported = await Zotero.Attachments.importFromFile(options);
      }
      imported.addRelatedItem(source);
      await imported.saveTx();
      await this.writeJSON(PathUtils.join(job.dir, 'imported.json'),
        { key: imported.key, resultKey: state.resultKey });
      job.imported = imported.id;
      job.importError = null;
    } finally { job.importing = false; }
  }

  async snapshot(sourceID) {
    const result = [];
    for (const [id, job] of this.jobs) {
      if (job.source.id !== sourceID) continue;
      const state = await this.readJSON(PathUtils.join(job.dir, 'state.json'));
      if (state) result.push({ id, ...state, importedID: job.imported, importError: job.importError, cancelling: job.cancelling });
    }
    return result.reverse();
  }

  async retryImport(id) {
    const job = this.jobs.get(id);
    if (job) { job.importError = null; await this.tick(); }
  }

  async openResult(id) { const job = this.jobs.get(id); if (job?.imported) await Zotero.Reader.open(job.imported); }

  async stop() {
    this.stopped = true;
    const win = Zotero.getMainWindow();
    if (win && this.timer) win.clearInterval(this.timer);
    Zotero.Reader.unregisterEventListener('renderToolbar', this.toolbarHandler);
    for (const dialog of this.dialogs) if (!dialog.closed) dialog.close();
    for (const win of [...this.windows.keys()]) this.detach(win);
    // Workers can finish without the reader; next startup recovers and imports verified results.
  }
};
