/* AGPL-3.0-or-later. Zotero Weekly Automation proposal review and batch rollback runtime. */
var createZoteroWeeklyOps = function (env) {
  const { Zotero, ctx } = env || {};
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';
  const ENDPOINT_PATH = '/zai/weekly-ops/notify';
  const PREF_WEEKLY_DIR = 'extensions.zotero-ai-sidebar.weeklyAutomationDir';
  const PENDING_FILENAME = 'pending-zotero-ops.json';
  const LOG_FILENAME = 'applied-zotero-ops-log.jsonl';
  const TOOLS_MENU_ITEM_ID = 'zai-weekly-ops-tools-menuitem';
  const MODAL_ID = 'zai-weekly-ops-modal';
  const BANNER_CLASS = 'zai-weekly-banner';

  const ALLOWED_OP_TYPES = new Set([
    'create_collection',
    'split_attachment_to_item',
    'assign_collection',
    'add_tag',
    'rename_attachment_title',
    'trash_duplicate_attachment',
  ]);

  const ALLOWED_SPLIT_ITEM_TYPES = new Set([
    'journalArticle',
    'book',
    'report',
    'document',
    'conferencePaper',
    'thesis',
  ]);

  const TYPE_ORDER = {
    create_collection: 0,
    split_attachment_to_item: 1,
    assign_collection: 2,
    add_tag: 3,
    rename_attachment_title: 4,
    trash_duplicate_attachment: 5,
  };

  const TYPE_LABELS = {
    create_collection: '新建分类',
    split_attachment_to_item: '拆分附件为独立条目',
    assign_collection: '条目归类',
    add_tag: '添加标签',
    rename_attachment_title: '规范附件显示名',
    trash_duplicate_attachment: '重复附件移入回收站',
  };

  let cachedPending = null;
  let dismissedSignature = null;
  let endpointRegistered = false;
  let notifyEndpointCtor = null;
  let activeMutation = null;
  const attachedWindows = new Set();
  const openModals = new Map();
  const modalOpenSeq = new WeakMap();

  async function runExclusiveMutation(opName, fn) {
    if (activeMutation) {
      throw new Error('正在执行「' + activeMutation + '」，请等待当前操作完成后重试');
    }
    activeMutation = opName;
    try {
      return await fn();
    } finally {
      activeMutation = null;
    }
  }

  function getIOUtils() {
    return env?.IOUtils || ctx?.IOUtils || (typeof IOUtils !== 'undefined' ? IOUtils : null);
  }

  function getPathUtils() {
    return env?.PathUtils || ctx?.PathUtils || (typeof PathUtils !== 'undefined' ? PathUtils : null);
  }

  function debugLog(msg) {
    try {
      Zotero?.debug?.('[Zotero AI Sidebar][WeeklyOps] ' + msg);
    } catch (_) {}
  }

  function getUserLibraryID() {
    return Zotero?.Libraries?.userLibraryID ?? 1;
  }

  function normParentID(id) {
    return id === false || id == null || id === 0 || id === '' ? null : id;
  }

  function isNotFoundError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const code = String(err.code || '');
    const msg = String(err.message || err);
    return (
      name === 'NotFoundError' ||
      code === 'ENOENT' ||
      /NotFoundError|ENOENT|NS_ERROR_FILE_NOT_FOUND|does not exist|no such file/i.test(msg)
    );
  }

  function getWeeklyAutomationDir() {
    try {
      const override = Zotero?.Prefs?.get?.(PREF_WEEKLY_DIR, true);
      if (typeof override === 'string' && override.trim()) {
        return override.trim();
      }
    } catch (_) {}
    const PU = getPathUtils();
    const profileDir = Zotero?.Profile?.dir;
    if (!PU || !profileDir) {
      throw new Error('无法定位 weekly-automation 目录（缺少 Zotero.Profile.dir 或 PathUtils）');
    }
    const baseDir = PU.parent(PU.parent(profileDir));
    return PU.join(baseDir, 'runtime', 'weekly-automation');
  }

  function getPendingFilePath() {
    return getPathUtils().join(getWeeklyAutomationDir(), PENDING_FILENAME);
  }

  function getLogFilePath() {
    return getPathUtils().join(getWeeklyAutomationDir(), LOG_FILENAME);
  }

  function normalizePendingDoc(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 1,
      batchId: typeof raw.batchId === 'string' ? raw.batchId : '',
      generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
      mode: typeof raw.mode === 'string' ? raw.mode : '',
      healthSummary: raw.healthSummary && typeof raw.healthSummary === 'object' ? { ...raw.healthSummary } : {},
      ops: Array.isArray(raw.ops) ? raw.ops.filter(op => op && typeof op === 'object') : [],
    };
  }

  async function ensureDir(dirPath) {
    const IO = getIOUtils();
    if (IO && typeof IO.makeDirectory === 'function') {
      await IO.makeDirectory(dirPath, { ignoreExisting: true });
    }
  }

  async function readPendingFromDisk() {
    const IO = getIOUtils();
    const filePath = getPendingFilePath();
    try {
      let data;
      if (typeof IO.readJSON === 'function') {
        data = await IO.readJSON(filePath);
      } else {
        const text = await IO.readUTF8(filePath);
        data = JSON.parse(text);
      }
      return normalizePendingDoc(data);
    } catch (err) {
      if (isNotFoundError(err)) return null;
      debugLog('readPendingFromDisk failed: ' + (err?.message || String(err)));
      return null;
    }
  }

  async function writePendingAtomic(doc) {
    const IO = getIOUtils();
    const dirPath = getWeeklyAutomationDir();
    const filePath = getPendingFilePath();
    await ensureDir(dirPath);
    const tmpPath = filePath + '.tmp';
    if (typeof IO.writeJSON === 'function') {
      await IO.writeJSON(filePath, doc, { tmpPath });
    } else {
      await IO.writeUTF8(filePath, JSON.stringify(doc, null, 2) + '\n', { tmpPath });
    }
  }

  async function appendLogRecord(record) {
    const IO = getIOUtils();
    const dirPath = getWeeklyAutomationDir();
    const filePath = getLogFilePath();
    await ensureDir(dirPath);
    const line = JSON.stringify(record) + '\n';
    await IO.writeUTF8(filePath, line, { mode: 'appendOrCreate' });
  }

  async function readLogRecords() {
    const IO = getIOUtils();
    const filePath = getLogFilePath();
    let text;
    try {
      text = await IO.readUTF8(filePath);
    } catch (err) {
      if (isNotFoundError(err)) return [];
      debugLog('readLogRecords failed: ' + (err?.message || String(err)));
      return [];
    }
    const records = [];
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') records.push(parsed);
      } catch (err) {
        debugLog('Skipping malformed JSONL line: ' + (err?.message || String(err)));
      }
    }
    return records;
  }

  function buildBatchesFromLog(records) {
    const batchMap = new Map();
    const entryIndex = new Map();

    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      const batchId = String(rec.batchId || '');
      const opId = String(rec.opId || '');
      if (!batchId || !opId) continue;

      if (rec.action === 'revert') {
        const key = batchId + '::' + opId;
        const entry = entryIndex.get(key);
        if (entry) {
          if (rec.reverted === true) {
            entry.reverted = true;
            entry.revertedAt = rec.revertedAt || '';
            entry.revertSkipped = !!rec.skipped;
            entry.revertReason = rec.reason || '';
          } else {
            entry.lastRevertError = rec.error || rec.reason || '';
            entry.revertSkipped = !!rec.skipped;
            entry.revertReason = rec.reason || '';
          }
        }
        continue;
      }

      let batch = batchMap.get(batchId);
      if (!batch) {
        batch = {
          batchId,
          appliedAt: rec.appliedAt || '',
          entries: [],
        };
        batchMap.set(batchId, batch);
      }
      if (rec.appliedAt && (!batch.appliedAt || rec.appliedAt > batch.appliedAt)) {
        batch.appliedAt = rec.appliedAt;
      }
      const entry = {
        ...rec,
        reverted: !!rec.reverted,
      };
      batch.entries.push(entry);
      entryIndex.set(batchId + '::' + opId, entry);
    }

    const batches = Array.from(batchMap.values()).map((batch, orderIdx) => {
      const totalCount = batch.entries.length;
      const skippedCount = batch.entries.filter(e => e.skipped).length;
      const appliedCount = totalCount - skippedCount;
      const revertedCount = batch.entries.filter(e => e.reverted && !e.skipped).length;
      const revertableCount = batch.entries.filter(e => !e.reverted && !e.skipped).length;
      const allSkipped = totalCount > 0 && appliedCount === 0;
      const allReverted = totalCount > 0 && appliedCount > 0 && batch.entries.every(e => e.reverted || e.skipped);
      const partiallyReverted = !allReverted && !allSkipped && revertedCount > 0;
      return {
        ...batch,
        _orderIdx: orderIdx,
        totalCount,
        appliedCount,
        skippedCount,
        revertedCount,
        revertableCount,
        allSkipped,
        allReverted,
        partiallyReverted,
      };
    });

    batches.sort((a, b) => {
      const cmp = String(b.appliedAt || '').localeCompare(String(a.appliedAt || ''));
      if (cmp !== 0) return cmp;
      return b._orderIdx - a._orderIdx;
    });

    return batches.map(({ _orderIdx, ...rest }) => rest);
  }

  function getPendingCount() {
    return cachedPending?.ops?.length || 0;
  }

  function currentSignature() {
    const count = getPendingCount();
    if (count === 0) return null;
    const ids = (cachedPending?.ops || []).map(o => o.opId || '').join(',');
    return (cachedPending?.batchId || '') + '|' + count + '|' + ids;
  }

  function shouldShowBanner() {
    const sig = currentSignature();
    if (!sig) return false;
    return dismissedSignature !== sig;
  }

  function dismissBannerForSession() {
    dismissedSignature = currentSignature();
    syncAllWindowBanners();
  }

  function getCollectionsInLibrary(libraryID) {
    if (!Zotero?.Collections) return [];
    if (typeof Zotero.Collections.getByLibrary === 'function') {
      return Zotero.Collections.getByLibrary(libraryID, true) || [];
    }
    return [];
  }

  function findCollectionByNameAndParent(libraryID, parentID, name) {
    const targetName = String(name || '').trim();
    const targetParent = normParentID(parentID);
    const candidates =
      targetParent != null && typeof Zotero?.Collections?.getByParent === 'function'
        ? (Zotero.Collections.getByParent(targetParent) || [])
        : getCollectionsInLibrary(libraryID);
    for (const col of candidates) {
      if (!col || col.deleted) continue;
      if (col.libraryID !== libraryID) continue;
      if (normParentID(col.parentID) !== targetParent) continue;
      if (String(col.name || '').trim() === targetName) return col;
    }
    return null;
  }

  function findCollectionByPath(pathArr, libraryID) {
    if (!Array.isArray(pathArr) || !pathArr.length) return null;
    let parentID = null;
    let current = null;
    for (const rawSeg of pathArr) {
      const seg = String(rawSeg || '').trim();
      if (!seg) return null;
      current = findCollectionByNameAndParent(libraryID, parentID, seg);
      if (!current) return null;
      parentID = current.id;
    }
    return current;
  }

  function findCollectionByIDOrKey(libraryID, collectionID, collectionKey) {
    if (!Zotero?.Collections) return null;
    if (collectionID != null && typeof Zotero.Collections.get === 'function') {
      const col = Zotero.Collections.get(collectionID);
      if (col && !col.deleted) return col;
    }
    if (collectionKey && typeof Zotero.Collections.getByLibraryAndKey === 'function') {
      const col = Zotero.Collections.getByLibraryAndKey(libraryID, collectionKey);
      if (col && !col.deleted) return col;
    }
    const all = getCollectionsInLibrary(libraryID);
    return (
      all.find(
        c =>
          c &&
          !c.deleted &&
          ((collectionID != null && c.id === collectionID) || (collectionKey && c.key === collectionKey))
      ) || null
    );
  }

  async function getItemByKey(libraryID, itemKey) {
    const key = String(itemKey || '').trim();
    if (!key) return null;
    if (typeof Zotero?.Items?.getByLibraryAndKeyAsync === 'function') {
      return (await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key)) || null;
    }
    if (typeof Zotero?.Items?.getByLibraryAndKey === 'function') {
      return Zotero.Items.getByLibraryAndKey(libraryID, key) || null;
    }
    return null;
  }

  async function getItemByIDOrKey(libraryID, itemID, itemKey) {
    const byKey = await getItemByKey(libraryID, itemKey);
    if (byKey) return byKey;
    if (itemID != null) {
      if (typeof Zotero?.Items?.getAsync === 'function') {
        const byId = await Zotero.Items.getAsync(itemID);
        if (byId) return byId;
      }
      if (typeof Zotero?.Items?.get === 'function') {
        const byId = Zotero.Items.get(itemID);
        if (byId) return byId;
      }
    }
    return null;
  }

  function safeSetOptionalField(item, fieldName, value) {
    const text = String(value || '').trim();
    if (!text || typeof item?.setField !== 'function') return;
    try {
      if (
        typeof Zotero?.ItemFields?.isValidForType === 'function' &&
        typeof item.itemTypeID === 'number' &&
        !Zotero.ItemFields.isValidForType(fieldName, item.itemTypeID)
      ) {
        return;
      }
      item.setField(fieldName, text);
    } catch (err) {
      debugLog('Ignoring unsupported optional field ' + fieldName + ': ' + (err?.message || String(err)));
    }
  }

  function normalizeCreatorsForZotero(rawCreators) {
    if (!Array.isArray(rawCreators) || !rawCreators.length) return [];
    const out = [];
    for (const entry of rawCreators) {
      if (typeof entry === 'string') {
        const text = entry.trim();
        if (!text) continue;
        if (text.includes(',')) {
          const parts = text.split(',');
          out.push({
            lastName: parts[0].trim(),
            firstName: parts.slice(1).join(',').trim(),
            creatorType: 'author',
          });
        } else {
          const tokens = text.split(/\s+/).filter(Boolean);
          if (tokens.length >= 2) {
            out.push({
              firstName: tokens.slice(0, -1).join(' '),
              lastName: tokens[tokens.length - 1],
              creatorType: 'author',
            });
          } else {
            out.push({
              name: text,
              fieldMode: 1,
              creatorType: 'author',
            });
          }
        }
      } else if (entry && typeof entry === 'object') {
        const creatorType = String(entry.creatorType || 'author').trim() || 'author';
        const firstName = String(entry.firstName || '').trim();
        const lastName = String(entry.lastName || '').trim();
        const name = String(entry.name || '').trim();
        if (name && !firstName && !lastName) {
          out.push({ name, fieldMode: 1, creatorType });
        } else if (firstName || lastName) {
          out.push({ firstName, lastName, creatorType });
        }
      }
    }
    return out;
  }

  async function itemHasRemainingChildren(item) {
    if (!item) return false;
    const checkChildList = async (list) => {
      if (!Array.isArray(list) || !list.length) return false;
      for (const entry of list) {
        if (entry && typeof entry === 'object') {
          if (!entry.deleted) return true;
          continue;
        }
        if (typeof Zotero?.Items?.getAsync === 'function') {
          const child = await Zotero.Items.getAsync(entry);
          if (child && !child.deleted) return true;
        } else if (typeof Zotero?.Items?.get === 'function') {
          const child = Zotero.Items.get(entry);
          if (child && !child.deleted) return true;
        } else {
          return true;
        }
      }
      return false;
    };
    if (typeof item.getAttachments === 'function') {
      if (await checkChildList(item.getAttachments(false))) return true;
    }
    if (typeof item.getNotes === 'function') {
      if (await checkChildList(item.getNotes(false))) return true;
    }
    return false;
  }

  function itemIsInCollection(item, collectionID) {
    if (typeof item.inCollection === 'function') {
      return !!item.inCollection(collectionID);
    }
    const cols = typeof item.getCollections === 'function' ? item.getCollections() : [];
    return Array.isArray(cols) && cols.includes(collectionID);
  }

  function itemHasTag(item, tag) {
    if (typeof item.hasTag === 'function') {
      return !!item.hasTag(tag);
    }
    const tags = typeof item.getTags === 'function' ? item.getTags() : [];
    return Array.isArray(tags) && tags.some(t => (typeof t === 'string' ? t : t?.tag) === tag);
  }

  function isCollectionEmpty(col, libraryID) {
    if (!col) return false;
    if (typeof col.hasChildItems === 'function' && col.hasChildItems()) return false;
    if (typeof col.getChildItems === 'function') {
      const items = col.getChildItems(true);
      if (Array.isArray(items) && items.length > 0) return false;
    }
    if (typeof col.hasChildCollections === 'function' && col.hasChildCollections()) return false;
    if (typeof col.getChildCollections === 'function') {
      const children = col.getChildCollections(true);
      if (Array.isArray(children) && children.length > 0) return false;
    }
    const all = getCollectionsInLibrary(libraryID);
    for (const other of all) {
      if (other && !other.deleted && other.id !== col.id && normParentID(other.parentID) === col.id) {
        return false;
      }
    }
    return true;
  }

  async function applySingleOp(op, batchId) {
    if (!op || typeof op !== 'object') {
      throw new Error('无效的操作对象');
    }
    const opType = String(op.type || '').trim();
    if (!ALLOWED_OP_TYPES.has(opType)) {
      throw new Error('禁止执行不在白名单内的操作类型：' + (opType || '(空)'));
    }

    const libraryID = getUserLibraryID();
    const appliedAt = new Date().toISOString();
    const opId = String(op.opId || '');

    if (opType === 'create_collection') {
      const rawPath = op.path;
      if (!Array.isArray(rawPath) || rawPath.length < 1 || rawPath.length > 3) {
        throw new Error('create_collection 的 path 必须为 1-3 级数组');
      }
      const path = rawPath.map(s => String(s || '').trim());
      if (path.some(s => !s)) {
        throw new Error('create_collection 的 path 包含空名称');
      }

      const existingLeaf = findCollectionByPath(path, libraryID);
      if (existingLeaf) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: existingLeaf.key || String(existingLeaf.id),
          path,
          before: { existed: true, collectionID: existingLeaf.id, collectionKey: existingLeaf.key || '' },
          after: { existed: true, collectionID: existingLeaf.id, collectionKey: existingLeaf.key || '' },
          skipped: true,
          reverted: false,
        };
      }

      let parentID = null;
      const createdCollections = [];
      let leafCol = null;
      let lastCreatedDepth = 0;
      try {
        for (let idx = 0; idx < path.length; idx++) {
          const seg = path[idx];
          let col = findCollectionByNameAndParent(libraryID, parentID, seg);
          if (!col) {
            const initObj = parentID != null ? { name: seg, libraryID, parentID } : { name: seg, libraryID };
            col = new Zotero.Collection(initObj);
            col.name = seg;
            col.libraryID = libraryID;
            if (parentID != null) col.parentID = parentID;
            await col.saveTx();
            createdCollections.push({
              id: col.id,
              key: col.key || '',
              name: seg,
              parentID: normParentID(col.parentID),
            });
            lastCreatedDepth = idx + 1;
          }
          parentID = col.id;
          leafCol = col;
        }
      } catch (err) {
        if (createdCollections.length > 0) {
          const lastCreated = createdCollections[createdCollections.length - 1];
          err.partialLogRecord = {
            batchId,
            opId: opId + ':partial-parent',
            appliedAt,
            type: opType,
            targetKey: lastCreated.key || String(lastCreated.id),
            path: path.slice(0, lastCreatedDepth || createdCollections.length),
            before: { existed: false },
            after: {
              existed: true,
              collectionID: lastCreated.id,
              collectionKey: lastCreated.key || '',
              createdCollections,
            },
            skipped: false,
            partial: true,
            reverted: false,
          };
        }
        throw err;
      }

      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: leafCol.key || String(leafCol.id),
        path,
        before: { existed: false },
        after: {
          existed: true,
          collectionID: leafCol.id,
          collectionKey: leafCol.key || '',
          createdCollections,
        },
        skipped: false,
        reverted: false,
      };
    }

    if (opType === 'split_attachment_to_item') {
      const sourceItemKey = String(op.sourceItemKey || '').trim();
      const newItemType = String(op.newItemType || 'journalArticle').trim() || 'journalArticle';
      const newItemTitle = String(op.newItemTitle || '').trim();
      const rawAtts = Array.isArray(op.attachments) ? op.attachments : [];
      const rawNoteKeys = Array.isArray(op.noteKeys) ? op.noteKeys : [];
      const rawColPath = Array.isArray(op.collectionPath) ? op.collectionPath : [];
      const collectionPath = rawColPath.map(s => String(s || '').trim()).filter(Boolean);

      if (!sourceItemKey || !newItemTitle || !rawAtts.length) {
        throw new Error('split_attachment_to_item 缺少有效的 sourceItemKey、newItemTitle 或 attachments');
      }
      if (!ALLOWED_SPLIT_ITEM_TYPES.has(newItemType)) {
        throw new Error('split_attachment_to_item 不支持的目标条目类型：' + newItemType);
      }
      if (rawColPath.length > 0 && (rawColPath.length > 3 || collectionPath.length !== rawColPath.length)) {
        throw new Error('split_attachment_to_item 的 collectionPath 必须为 1-3 级有效数组');
      }

      const sourceItem = await getItemByKey(libraryID, sourceItemKey);
      if (!sourceItem || sourceItem.deleted) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: sourceItemKey,
          sourceItemKey,
          sourceItemTitle: op.sourceItemTitle || '',
          newItemTitle,
          collectionPath,
          before: { deleted: true },
          after: { deleted: true },
          skipped: true,
          skipReason: '源父条目不存在或已移入回收站',
          reverted: false,
        };
      }

      let targetCol = null;
      if (collectionPath.length > 0) {
        targetCol = findCollectionByPath(collectionPath, libraryID);
        if (!targetCol) {
          throw new Error('目标分类不存在：' + collectionPath.join(' / ') + '（请先勾选对应的创建分类提案）');
        }
      }

      const embeddedImageMode = Zotero?.Attachments?.LINK_MODE_EMBEDDED_IMAGE ?? 4;
      const eligibleAtts = [];
      let alreadyMovedCount = 0;
      for (const spec of rawAtts) {
        const attKey = String(spec?.attachmentKey || '').trim();
        if (!attKey) continue;
        const att = await getItemByKey(libraryID, attKey);
        if (!att || att.deleted) continue;
        if (typeof att.isAttachment === 'function' && !att.isAttachment()) {
          throw new Error('待拆分目标不是附件：' + attKey);
        }
        const contentType = String(att.attachmentContentType || '');
        if (att.attachmentLinkMode === embeddedImageMode || /^image\//i.test(contentType)) {
          throw new Error('禁止拆分笔记内嵌图片或图像附件：' + attKey);
        }
        if (normParentID(att.parentID) !== sourceItem.id) {
          alreadyMovedCount++;
          continue;
        }
        const nextTitle = String(spec?.newTitle || '').trim();
        if (nextTitle.length > 160) {
          throw new Error('拆分附件显示名长度超过 160 字符限制：' + attKey);
        }
        eligibleAtts.push({ att, newTitle: nextTitle });
      }

      const resolvedSourceTitle =
        op.sourceItemTitle || (typeof sourceItem.getField === 'function' ? String(sourceItem.getField('title') || '') : '');

      if (eligibleAtts.length === 0) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: sourceItem.key || sourceItemKey,
          sourceItemKey: sourceItem.key || sourceItemKey,
          sourceItemTitle: resolvedSourceTitle,
          newItemTitle,
          collectionPath,
          before: { sourceItemID: sourceItem.id, sourceItemKey: sourceItem.key || sourceItemKey, attachments: [], notes: [] },
          after: { attachments: [], notes: [] },
          skipped: true,
          skipReason: alreadyMovedCount > 0 ? '目标附件均已迁出源条目，幂等跳过' : '目标附件不存在或已移入回收站，跳过拆分',
          reverted: false,
        };
      }

      const eligibleNotes = [];
      for (const rawNk of rawNoteKeys) {
        const nk = String(rawNk || '').trim();
        if (!nk) continue;
        const note = await getItemByKey(libraryID, nk);
        if (!note || note.deleted) continue;
        if (typeof note.isNote === 'function' && !note.isNote()) continue;
        if (normParentID(note.parentID) !== sourceItem.id) continue;
        eligibleNotes.push(note);
      }

      let createdNewItem = null;
      const migratedAttachments = [];
      const migratedNotes = [];
      try {
        const newItem = new Zotero.Item(newItemType);
        newItem.libraryID = libraryID;
        newItem.setField('title', newItemTitle);
        safeSetOptionalField(newItem, 'date', op.newItemDate);
        safeSetOptionalField(newItem, 'publicationTitle', op.newItemPublication);
        safeSetOptionalField(newItem, 'extra', op.newItemExtra);
        const creators = normalizeCreatorsForZotero(op.newItemCreators);
        if (creators.length && typeof newItem.setCreators === 'function') {
          try {
            newItem.setCreators(creators);
          } catch (creatorErr) {
            debugLog('Ignoring creators error on split item: ' + (creatorErr?.message || String(creatorErr)));
          }
        }
        if (targetCol && typeof newItem.addToCollection === 'function') {
          newItem.addToCollection(targetCol.id);
        }
        await newItem.saveTx();
        createdNewItem = newItem;

        for (const { att, newTitle } of eligibleAtts) {
          const oldParentID = normParentID(att.parentID);
          const oldTitle = typeof att.getField === 'function' ? String(att.getField('title') || '') : '';
          att.parentID = newItem.id;
          if (newTitle) {
            att.setField('title', newTitle);
          }
          try {
            await att.saveTx();
          } catch (saveErr) {
            att.parentID = oldParentID != null ? oldParentID : false;
            if (typeof att.setField === 'function') {
              att.setField('title', oldTitle);
            }
            throw saveErr;
          }
          migratedAttachments.push({
            key: att.key || '',
            id: att.id,
            oldParentID,
            oldTitle,
            newParentID: newItem.id,
            newTitle: newTitle || oldTitle,
          });
        }

        for (const note of eligibleNotes) {
          const oldParentID = normParentID(note.parentID);
          note.parentID = newItem.id;
          try {
            await note.saveTx();
          } catch (saveErr) {
            note.parentID = oldParentID != null ? oldParentID : false;
            throw saveErr;
          }
          migratedNotes.push({
            key: note.key || '',
            id: note.id,
            oldParentID,
            newParentID: newItem.id,
          });
        }
      } catch (err) {
        if (createdNewItem || migratedAttachments.length > 0 || migratedNotes.length > 0) {
          err.partialLogRecord = {
            batchId,
            opId: opId + ':partial-split',
            appliedAt,
            type: opType,
            targetKey: createdNewItem ? (createdNewItem.key || String(createdNewItem.id)) : sourceItemKey,
            sourceItemKey: sourceItem.key || sourceItemKey,
            sourceItemTitle: resolvedSourceTitle,
            newItemTitle,
            collectionPath,
            before: {
              sourceItemID: sourceItem.id,
              sourceItemKey: sourceItem.key || sourceItemKey,
              attachments: migratedAttachments.map(a => ({
                key: a.key,
                id: a.id,
                oldParentID: a.oldParentID,
                oldTitle: a.oldTitle,
              })),
              notes: migratedNotes.map(n => ({
                key: n.key,
                id: n.id,
                oldParentID: n.oldParentID,
              })),
            },
            after: {
              newItemID: createdNewItem ? createdNewItem.id : null,
              newItemKey: createdNewItem ? (createdNewItem.key || '') : '',
              newItemType,
              newItemTitle,
              collectionID: targetCol ? targetCol.id : null,
              collectionKey: targetCol ? (targetCol.key || '') : '',
              attachments: migratedAttachments,
              notes: migratedNotes,
            },
            skipped: false,
            partial: true,
            reverted: false,
          };
        }
        throw err;
      }

      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: createdNewItem.key || String(createdNewItem.id),
        sourceItemKey: sourceItem.key || sourceItemKey,
        sourceItemTitle: resolvedSourceTitle,
        newItemTitle,
        collectionPath,
        before: {
          sourceItemID: sourceItem.id,
          sourceItemKey: sourceItem.key || sourceItemKey,
          attachments: migratedAttachments.map(a => ({
            key: a.key,
            id: a.id,
            oldParentID: a.oldParentID,
            oldTitle: a.oldTitle,
          })),
          notes: migratedNotes.map(n => ({
            key: n.key,
            id: n.id,
            oldParentID: n.oldParentID,
          })),
        },
        after: {
          newItemID: createdNewItem.id,
          newItemKey: createdNewItem.key || '',
          newItemType,
          newItemTitle,
          collectionID: targetCol ? targetCol.id : null,
          collectionKey: targetCol ? (targetCol.key || '') : '',
          attachments: migratedAttachments,
          notes: migratedNotes,
        },
        skipped: false,
        reverted: false,
      };
    }

    if (opType === 'assign_collection') {
      const itemKey = String(op.itemKey || '').trim();
      const rawColPath = op.collectionPath;
      if (!Array.isArray(rawColPath) || rawColPath.length < 1 || rawColPath.length > 3) {
        throw new Error('assign_collection 的 collectionPath 必须为 1-3 级数组');
      }
      const collectionPath = rawColPath.map(s => String(s || '').trim()).filter(Boolean);
      if (!itemKey || collectionPath.length !== rawColPath.length) {
        throw new Error('assign_collection 缺少有效的 itemKey 或 collectionPath');
      }
      const item = await getItemByKey(libraryID, itemKey);
      if (!item || item.deleted) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: itemKey,
          itemTitle: op.itemTitle || '',
          collectionPath,
          before: { deleted: true },
          after: { deleted: true },
          skipped: true,
          skipReason: '目标条目不存在或已移入回收站',
          reverted: false,
        };
      }
      const col = findCollectionByPath(collectionPath, libraryID);
      if (!col) {
        throw new Error('目标分类不存在：' + collectionPath.join(' / ') + '（请先勾选对应的创建分类提案）');
      }
      const alreadyIn = itemIsInCollection(item, col.id);
      if (alreadyIn) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: item.key || itemKey,
          itemTitle: op.itemTitle || (typeof item.getField === 'function' ? String(item.getField('title') || '') : ''),
          collectionPath,
          before: { inCollection: true, collectionID: col.id, collectionKey: col.key || '' },
          after: { inCollection: true, collectionID: col.id, collectionKey: col.key || '' },
          skipped: true,
          reverted: false,
        };
      }
      item.addToCollection(col.id);
      await item.saveTx();
      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: item.key || itemKey,
        itemTitle: op.itemTitle || (typeof item.getField === 'function' ? String(item.getField('title') || '') : ''),
        collectionPath,
        before: { inCollection: false, collectionID: col.id, collectionKey: col.key || '' },
        after: { inCollection: true, collectionID: col.id, collectionKey: col.key || '' },
        skipped: false,
        reverted: false,
      };
    }

    if (opType === 'add_tag') {
      const itemKey = String(op.itemKey || '').trim();
      const tag = String(op.tag || '').trim();
      if (!itemKey || !tag) {
        throw new Error('add_tag 缺少有效的 itemKey 或 tag');
      }
      const item = await getItemByKey(libraryID, itemKey);
      if (!item || item.deleted) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: itemKey,
          itemTitle: op.itemTitle || '',
          before: { deleted: true, tag },
          after: { deleted: true, tag },
          skipped: true,
          skipReason: '目标条目不存在或已移入回收站',
          reverted: false,
        };
      }
      const alreadyHas = itemHasTag(item, tag);
      if (alreadyHas) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: item.key || itemKey,
          itemTitle: op.itemTitle || (typeof item.getField === 'function' ? String(item.getField('title') || '') : ''),
          before: { hasTag: true, tag },
          after: { hasTag: true, tag },
          skipped: true,
          reverted: false,
        };
      }
      item.addTag(tag, 0);
      await item.saveTx();
      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: item.key || itemKey,
        itemTitle: op.itemTitle || (typeof item.getField === 'function' ? String(item.getField('title') || '') : ''),
        before: { hasTag: false, tag },
        after: { hasTag: true, tag },
        skipped: false,
        reverted: false,
      };
    }

    if (opType === 'rename_attachment_title') {
      const attachmentKey = String(op.attachmentKey || '').trim();
      const newTitle = String(op.newTitle || '').trim();
      if (!attachmentKey || !newTitle) {
        throw new Error('rename_attachment_title 缺少有效的 attachmentKey 或 newTitle');
      }
      const att = await getItemByKey(libraryID, attachmentKey);
      if (!att || att.deleted) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: attachmentKey,
          itemTitle: op.itemTitle || '',
          before: { deleted: true },
          after: { deleted: true },
          skipped: true,
          skipReason: '目标附件不存在或已移入回收站',
          reverted: false,
        };
      }
      if (typeof att.isAttachment === 'function' && !att.isAttachment()) {
        throw new Error('目标条目不是附件：' + attachmentKey);
      }
      const oldTitle = typeof att.getField === 'function' ? String(att.getField('title') || '') : String(op.oldTitle || '');
      const embeddedImageMode = Zotero?.Attachments?.LINK_MODE_EMBEDDED_IMAGE ?? 4;
      const contentType = String(att.attachmentContentType || '');
      if (att.attachmentLinkMode === embeddedImageMode || /^image\//i.test(contentType)) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: att.key || attachmentKey,
          itemTitle: op.itemTitle || '',
          before: { title: oldTitle, attachmentLinkMode: att.attachmentLinkMode, attachmentContentType: contentType },
          after: { title: oldTitle },
          skipped: true,
          skipReason: '内嵌图片或图像附件禁止改名，已安全跳过',
          reverted: false,
        };
      }
      if (oldTitle === newTitle) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: att.key || attachmentKey,
          itemTitle: op.itemTitle || '',
          before: { title: oldTitle },
          after: { title: newTitle },
          skipped: true,
          reverted: false,
        };
      }
      att.setField('title', newTitle);
      await att.saveTx();
      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: att.key || attachmentKey,
        itemTitle: op.itemTitle || '',
        before: { title: oldTitle },
        after: { title: newTitle },
        skipped: false,
        reverted: false,
      };
    }

    if (opType === 'trash_duplicate_attachment') {
      const attachmentKey = String(op.attachmentKey || '').trim();
      if (!attachmentKey) {
        throw new Error('trash_duplicate_attachment 缺少有效的 attachmentKey');
      }
      const att = await getItemByKey(libraryID, attachmentKey);
      if (!att || att.deleted) {
        return {
          batchId,
          opId,
          appliedAt,
          type: opType,
          targetKey: attachmentKey,
          itemTitle: op.itemTitle || '',
          oldTitle: op.oldTitle || '',
          duplicateOfItemKey: op.duplicateOfItemKey || '',
          duplicateOfTitle: op.duplicateOfTitle || '',
          before: { deleted: true },
          after: { deleted: true },
          skipped: true,
          skipReason: '目标附件不存在或已在回收站中',
          reverted: false,
        };
      }
      if (typeof att.isAttachment === 'function' && !att.isAttachment()) {
        throw new Error('目标条目不是附件：' + attachmentKey);
      }
      const embeddedImageMode = Zotero?.Attachments?.LINK_MODE_EMBEDDED_IMAGE ?? 4;
      const contentType = String(att.attachmentContentType || '');
      if (att.attachmentLinkMode === embeddedImageMode || /^image\//i.test(contentType)) {
        throw new Error('禁止将笔记内嵌图片或图像附件移入回收站：' + attachmentKey);
      }
      const oldTitle = typeof att.getField === 'function' ? String(att.getField('title') || '') : String(op.oldTitle || '');
      const oldParentID = normParentID(att.parentID);
      att.deleted = true;
      try {
        await att.saveTx();
      } catch (saveErr) {
        att.deleted = false;
        throw saveErr;
      }
      return {
        batchId,
        opId,
        appliedAt,
        type: opType,
        targetKey: att.key || attachmentKey,
        itemTitle: op.itemTitle || '',
        oldTitle,
        duplicateOfItemKey: op.duplicateOfItemKey || '',
        duplicateOfTitle: op.duplicateOfTitle || '',
        before: { deleted: false, id: att.id, parentID: oldParentID, title: oldTitle },
        after: { deleted: true, id: att.id, parentID: oldParentID, title: oldTitle },
        skipped: false,
        reverted: false,
      };
    }

    throw new Error('未知操作类型：' + opType);
  }

  async function revertSingleEntry(entry) {
    const libraryID = getUserLibraryID();
    const revertedAt = new Date().toISOString();
    const base = {
      action: 'revert',
      batchId: entry.batchId,
      opId: entry.opId,
      revertedAt,
      type: entry.type,
      targetKey: entry.targetKey || '',
    };

    if (entry.skipped) {
      return {
        ...base,
        reverted: true,
        skipped: true,
        reason: '应用时已跳过（原状态已满足），无需还原',
      };
    }

    if (entry.type === 'rename_attachment_title') {
      const att = await getItemByKey(libraryID, entry.targetKey);
      if (!att || att.deleted) {
        return { ...base, reverted: false, skipped: true, reason: '目标附件不存在或已移入回收站，跳过还原' };
      }
      const restoreTitle = String(entry.before?.title ?? '');
      att.setField('title', restoreTitle);
      await att.saveTx();
      return { ...base, reverted: true, skipped: false, reason: '已恢复原显示名' };
    }

    if (entry.type === 'add_tag') {
      if (entry.before?.hasTag === true) {
        return { ...base, reverted: true, skipped: true, reason: '执行前已存在该标签，未移除' };
      }
      const tag = String(entry.after?.tag || entry.before?.tag || '');
      const item = await getItemByKey(libraryID, entry.targetKey);
      if (!item || item.deleted) {
        return { ...base, reverted: false, skipped: true, reason: '目标条目不存在或已移入回收站，跳过还原' };
      }
      if (itemHasTag(item, tag)) {
        item.removeTag(tag);
        await item.saveTx();
      }
      return { ...base, reverted: true, skipped: false, reason: '已移除本次新增标签' };
    }

    if (entry.type === 'assign_collection') {
      if (entry.before?.inCollection === true) {
        return { ...base, reverted: true, skipped: true, reason: '执行前已在该分类中，未移除' };
      }
      const item = await getItemByKey(libraryID, entry.targetKey);
      if (!item || item.deleted) {
        return { ...base, reverted: false, skipped: true, reason: '目标条目不存在或已移入回收站，跳过还原' };
      }
      let col = findCollectionByIDOrKey(libraryID, entry.after?.collectionID, entry.after?.collectionKey);
      if (!col && Array.isArray(entry.collectionPath)) {
        col = findCollectionByPath(entry.collectionPath, libraryID);
      }
      const colID = col ? col.id : entry.after?.collectionID;
      if (colID != null && itemIsInCollection(item, colID)) {
        item.removeFromCollection(colID);
        await item.saveTx();
      }
      return { ...base, reverted: true, skipped: false, reason: '已移出本次新增归类' };
    }

    if (entry.type === 'trash_duplicate_attachment') {
      const att = await getItemByIDOrKey(libraryID, entry.before?.id ?? entry.after?.id, entry.targetKey);
      if (!att) {
        return { ...base, reverted: false, skipped: true, reason: '目标附件已彻底清除，无法从回收站还原' };
      }
      if (!att.deleted) {
        return { ...base, reverted: true, skipped: true, reason: '目标附件当前不在回收站，无需还原' };
      }
      att.deleted = false;
      await att.saveTx();
      return { ...base, reverted: true, skipped: false, reason: '已从回收站还原重复附件' };
    }

    if (entry.type === 'split_attachment_to_item') {
      const movedAtts = Array.isArray(entry.before?.attachments) ? entry.before.attachments : [];
      for (const info of movedAtts) {
        const att = await getItemByIDOrKey(libraryID, info.id, info.key);
        if (!att || att.deleted) continue;
        att.parentID = info.oldParentID != null ? info.oldParentID : false;
        if (typeof att.setField === 'function') {
          att.setField('title', String(info.oldTitle ?? ''));
        }
        await att.saveTx();
      }
      const movedNotes = Array.isArray(entry.before?.notes) ? entry.before.notes : [];
      for (const info of movedNotes) {
        const note = await getItemByIDOrKey(libraryID, info.id, info.key);
        if (!note || note.deleted) continue;
        note.parentID = info.oldParentID != null ? info.oldParentID : false;
        await note.saveTx();
      }

      const newItem = await getItemByIDOrKey(libraryID, entry.after?.newItemID, entry.after?.newItemKey);
      if (newItem && !newItem.deleted) {
        const hasChildren = await itemHasRemainingChildren(newItem);
        if (!hasChildren) {
          if (typeof newItem.eraseTx === 'function') {
            await newItem.eraseTx();
          } else {
            newItem.deleted = true;
            await newItem.saveTx();
          }
          return { ...base, reverted: true, skipped: false, reason: '已迁回附件并清理空新建条目' };
        }
        return { ...base, reverted: true, skipped: false, reason: '已迁回附件，新建条目仍含其他子项故保留' };
      }
      return { ...base, reverted: true, skipped: false, reason: '已迁回附件' };
    }

    if (entry.type === 'create_collection') {
      if (entry.before?.existed === true) {
        return { ...base, reverted: true, skipped: true, reason: '执行前该分类已存在，未删除' };
      }
      const createdList = Array.isArray(entry.after?.createdCollections) && entry.after.createdCollections.length
        ? entry.after.createdCollections
        : [{ id: entry.after?.collectionID, key: entry.after?.collectionKey }];

      const blockedNames = [];
      for (let i = createdList.length - 1; i >= 0; i--) {
        const info = createdList[i];
        const col = findCollectionByIDOrKey(libraryID, info.id, info.key);
        if (!col) continue;
        if (!isCollectionEmpty(col, libraryID)) {
          blockedNames.push(col.name || String(col.id));
          continue;
        }
        await col.eraseTx();
      }
      if (blockedNames.length) {
        return {
          ...base,
          reverted: false,
          skipped: true,
          reason: '集合非空或包含子集合，已跳过删除：' + blockedNames.join('、'),
        };
      }
      return { ...base, reverted: true, skipped: false, reason: '已删除本次新建的空分类' };
    }

    return { ...base, reverted: false, skipped: false, error: '不支持回滚的操作类型：' + entry.type };
  }

  function sortOpsForApply(ops) {
    return ops
      .map((op, index) => ({ op, index }))
      .sort((a, b) => {
        const ta = TYPE_ORDER[a.op?.type] ?? 99;
        const tb = TYPE_ORDER[b.op?.type] ?? 99;
        if (ta !== tb) return ta - tb;
        if (a.op?.type === 'create_collection' && b.op?.type === 'create_collection') {
          const da = Array.isArray(a.op.path) ? a.op.path.length : 0;
          const db = Array.isArray(b.op.path) ? b.op.path.length : 0;
          if (da !== db) return da - db;
        }
        return a.index - b.index;
      })
      .map(x => x.op);
  }

  async function applyOps(selectedOpIds, options = {}) {
    return runExclusiveMutation('应用每周整理提案', async () => {
      const pendingDoc = (await readPendingFromDisk()) || {
        schemaVersion: 1,
        batchId: 'manual-' + new Date().toISOString().replace(/[:.]/g, '-'),
        generatedAt: new Date().toISOString(),
        mode: 'manual',
        healthSummary: {},
        ops: [],
      };

      const idSet = Array.isArray(selectedOpIds) ? new Set(selectedOpIds.map(String)) : null;
      const chosen = idSet
        ? pendingDoc.ops.filter(op => idSet.has(String(op.opId || '')))
        : [...pendingDoc.ops];

      const ordered = sortOpsForApply(chosen);
      const batchId = pendingDoc.batchId || ('batch-' + Date.now());
      const stopOnError = options.stopOnError !== false;

      const completedOpIds = new Set();
      const results = [];
      const errors = [];
      let appliedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let partialLoggedCount = 0;

      for (const op of ordered) {
        const opId = String(op.opId || '');
        try {
          const record = await applySingleOp(op, batchId);
          await appendLogRecord(record);
          completedOpIds.add(opId);
          if (record.skipped) {
            skippedCount++;
            results.push({ opId, type: op.type, status: 'skipped', record });
          } else {
            appliedCount++;
            results.push({ opId, type: op.type, status: 'applied', record });
          }
        } catch (err) {
          if (err?.partialLogRecord) {
            await appendLogRecord(err.partialLogRecord);
            partialLoggedCount++;
          }
          failedCount++;
          const msg = err?.message || String(err);
          errors.push({ opId, type: op?.type || '', error: msg });
          results.push({ opId, type: op?.type || '', status: 'failed', error: msg });
          if (stopOnError) break;
        }
      }

      const remainingOps = pendingDoc.ops.filter(op => !completedOpIds.has(String(op.opId || '')));
      const nextDoc = {
        ...pendingDoc,
        ops: remainingOps,
      };
      await writePendingAtomic(nextDoc);
      cachedPending = nextDoc;
      if (remainingOps.length === 0) {
        dismissedSignature = null;
      }
      syncAllWindowBanners();

      return {
        batchId,
        appliedCount,
        skippedCount,
        failedCount,
        partialLoggedCount,
        remainingCount: remainingOps.length,
        results,
        errors,
      };
    });
  }

  async function dismissPendingOps(opIds) {
    return runExclusiveMutation('忽略未勾选提案', async () => {
      const pendingDoc = await readPendingFromDisk();
      if (!pendingDoc) return { removedCount: 0, remainingCount: 0 };
      const removeSet = new Set((opIds || []).map(String));
      const beforeLen = pendingDoc.ops.length;
      const remainingOps = pendingDoc.ops.filter(op => !removeSet.has(String(op.opId || '')));
      const nextDoc = { ...pendingDoc, ops: remainingOps };
      await writePendingAtomic(nextDoc);
      cachedPending = nextDoc;
      if (remainingOps.length === 0) dismissedSignature = null;
      syncAllWindowBanners();
      return { removedCount: beforeLen - remainingOps.length, remainingCount: remainingOps.length };
    });
  }

  async function clearPendingOps() {
    return runExclusiveMutation('清空待审队列', async () => {
      const pendingDoc = await readPendingFromDisk();
      if (!pendingDoc) return { removedCount: 0, remainingCount: 0 };
      const removedCount = pendingDoc.ops.length;
      const nextDoc = { ...pendingDoc, ops: [] };
      await writePendingAtomic(nextDoc);
      cachedPending = nextDoc;
      dismissedSignature = null;
      syncAllWindowBanners();
      return { removedCount, remainingCount: 0 };
    });
  }

  async function revertBatch(batchId) {
    return runExclusiveMutation('撤销整理批次', async () => {
      const targetBatchId = String(batchId || '').trim();
      const records = await readLogRecords();
      const batches = buildBatchesFromLog(records);
      const batch = batches.find(b => b.batchId === targetBatchId);
      if (!batch) {
        return {
          batchId: targetBatchId,
          total: 0,
          revertedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          results: [],
        };
      }

      const unreverted = batch.entries.filter(e => !e.reverted);
      const reversed = [...unreverted].reverse();
      const results = [];
      let revertedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;

      for (const entry of reversed) {
        let revertRecord;
        try {
          revertRecord = await revertSingleEntry(entry);
        } catch (err) {
          revertRecord = {
            action: 'revert',
            batchId: entry.batchId,
            opId: entry.opId,
            revertedAt: new Date().toISOString(),
            type: entry.type,
            targetKey: entry.targetKey || '',
            reverted: false,
            skipped: false,
            error: err?.message || String(err),
          };
        }
        await appendLogRecord(revertRecord);
        if (revertRecord.reverted && !revertRecord.skipped) {
          revertedCount++;
        } else if (revertRecord.skipped) {
          skippedCount++;
        } else {
          failedCount++;
        }
        results.push(revertRecord);
      }

      return {
        batchId: targetBatchId,
        total: reversed.length,
        revertedCount,
        skippedCount,
        failedCount,
        results,
      };
    });
  }

  async function listBatches() {
    const records = await readLogRecords();
    return buildBatchesFromLog(records);
  }

  async function refreshPendingState(options = {}) {
    cachedPending = await readPendingFromDisk();
    if (options.resetDismissed && getPendingCount() > 0) {
      dismissedSignature = null;
    }
    syncAllWindowBanners();
    return {
      batchId: cachedPending?.batchId || null,
      pendingCount: getPendingCount(),
      doc: cachedPending,
    };
  }

  function registerEndpoint() {
    if (endpointRegistered || !Zotero?.Server?.Endpoints) return;
    function WeeklyOpsNotifyEndpoint() {}
    WeeklyOpsNotifyEndpoint.prototype = {
      supportedMethods: ['POST'],
      supportedDataTypes: ['application/json', 'text/plain'],
      permitBookmarklet: false,
      allowRequestsFromUnsafeWebContent: false,
      async init() {
        const info = await refreshPendingState({ resetDismissed: true });
        return [
          200,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: true,
            batchId: info.batchId,
            pendingCount: info.pendingCount,
          }),
        ];
      },
    };
    notifyEndpointCtor = WeeklyOpsNotifyEndpoint;
    Zotero.Server.Endpoints[ENDPOINT_PATH] = WeeklyOpsNotifyEndpoint;
    endpointRegistered = true;
  }

  function unregisterEndpoint() {
    if (!endpointRegistered) return;
    if (Zotero?.Server?.Endpoints && Zotero.Server.Endpoints[ENDPOINT_PATH] === notifyEndpointCtor) {
      delete Zotero.Server.Endpoints[ENDPOINT_PATH];
    }
    notifyEndpointCtor = null;
    endpointRegistered = false;
  }

  function makeEl(doc, tag, className, text) {
    const node = doc.createElementNS ? doc.createElementNS(XHTML_NS, tag) : doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderBanner(doc, win) {
    if (!shouldShowBanner()) return null;
    const count = getPendingCount();
    const banner = makeEl(doc, 'div', BANNER_CLASS);
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', '每周整理待确认提醒');

    const text = makeEl(doc, 'span', 'zai-weekly-banner-text', '每周整理：' + count + ' 项待确认');
    text.title = text.textContent;

    const actions = makeEl(doc, 'span', 'zai-weekly-banner-actions');
    const reviewBtn = makeEl(doc, 'button', 'zai-weekly-banner-review', '审核');
    reviewBtn.type = 'button';
    reviewBtn.addEventListener('click', () => {
      void openModal(win || doc.defaultView);
    });

    const laterBtn = makeEl(doc, 'button', 'zai-weekly-banner-later', '稍后');
    laterBtn.type = 'button';
    laterBtn.addEventListener('click', () => {
      dismissBannerForSession();
    });

    actions.append(reviewBtn, laterBtn);
    banner.append(text, actions);
    return banner;
  }

  function syncBannerInWindow(win) {
    const doc = win?.document;
    if (!doc) return;
    const apps = doc.querySelectorAll('.zai-app');
    for (const app of apps) {
      for (const old of app.querySelectorAll('.' + BANNER_CLASS)) {
        old.remove();
      }
      const next = renderBanner(doc, win);
      if (!next) continue;
      const messages = app.querySelector('.messages');
      const ctxCard = app.querySelector('.ctx-card');
      if (messages && messages.parentElement === app) {
        app.insertBefore(next, messages);
      } else if (ctxCard && ctxCard.parentElement === app) {
        ctxCard.insertAdjacentElement('afterend', next);
      } else {
        app.prepend(next);
      }
    }
  }

  function syncAllWindowBanners() {
    for (const win of Array.from(attachedWindows)) {
      if (!win || win.closed) {
        attachedWindows.delete(win);
        continue;
      }
      syncBannerInWindow(win);
    }
  }

  function createHeaderMenuItem(doc, win) {
    const btn = makeEl(doc, 'button', 'zai-weekly-menu-btn', '每周整理提案与回滚…');
    btn.type = 'button';
    btn.title = '查看每周自动整理提案或按批次撤销已应用更改';
    btn.addEventListener('click', () => {
      const details = btn.closest('details');
      if (details) details.removeAttribute('open');
      void openModal(win || doc.defaultView);
    });
    return btn;
  }

  function installToolsMenuItem(win) {
    const doc = win?.document;
    if (!doc) return;
    if (doc.getElementById(TOOLS_MENU_ITEM_ID)) return;
    const popup = doc.getElementById('menu_ToolsPopup');
    if (!popup) return;
    const item = typeof doc.createXULElement === 'function'
      ? doc.createXULElement('menuitem')
      : doc.createElement('menuitem');
    item.id = TOOLS_MENU_ITEM_ID;
    item.setAttribute('label', '每周整理提案与回滚…');
    item.addEventListener('command', () => {
      void openModal(win);
    });
    popup.append(item);
  }

  function removeToolsMenuItem(win) {
    const doc = win?.document;
    if (!doc) return;
    doc.getElementById(TOOLS_MENU_ITEM_ID)?.remove();
  }

  function attachWindow(win) {
    if (!win) return;
    attachedWindows.add(win);
    installToolsMenuItem(win);
    syncBannerInWindow(win);
  }

  function closeModal(win) {
    const entry = openModals.get(win);
    if (!entry) return;
    entry.cleanup();
    openModals.delete(win);
  }

  function detachWindow(win) {
    if (!win) return;
    modalOpenSeq.set(win, (modalOpenSeq.get(win) || 0) + 1);
    closeModal(win);
    removeToolsMenuItem(win);
    const doc = win.document;
    if (doc) {
      for (const node of doc.querySelectorAll('.' + BANNER_CLASS)) {
        node.remove();
      }
    }
    attachedWindows.delete(win);
  }

  function describeOpTarget(op) {
    if (op.type === 'create_collection') {
      return Array.isArray(op.path) ? op.path.join(' / ') : '';
    }
    if (op.type === 'split_attachment_to_item') {
      const src = op.sourceItemTitle || op.sourceItemKey || '';
      const dstTitle = op.newItemTitle || '';
      const attCount = Array.isArray(op.attachments) ? op.attachments.length : 0;
      const noteCount = Array.isArray(op.noteKeys) ? op.noteKeys.length : 0;
      const countText = noteCount > 0 ? attCount + ' 个附件、' + noteCount + ' 篇笔记' : attCount + ' 个附件';
      const destCol = Array.isArray(op.collectionPath) && op.collectionPath.length ? ' → ' + op.collectionPath.join(' / ') : '';
      return src + ' → ' + dstTitle + '（' + countText + '）' + destCol;
    }
    if (op.type === 'assign_collection') {
      const title = op.itemTitle || op.itemKey || '';
      const dest = Array.isArray(op.collectionPath) ? op.collectionPath.join(' / ') : '';
      return title + ' → ' + dest;
    }
    if (op.type === 'add_tag') {
      const title = op.itemTitle || op.itemKey || '';
      return title + '  +' + (op.tag || '');
    }
    if (op.type === 'rename_attachment_title') {
      const oldT = op.oldTitle || '(无标题)';
      const newT = op.newTitle || '';
      const parent = op.itemTitle ? '（' + op.itemTitle + '）' : '';
      return oldT + ' → ' + newT + parent;
    }
    if (op.type === 'trash_duplicate_attachment') {
      const oldT = op.oldTitle || op.attachmentKey || '(无标题)';
      const parent = op.itemTitle ? '（' + op.itemTitle + '）' : '';
      const dup = op.duplicateOfTitle || op.duplicateOfItemKey;
      const dupSuffix = dup ? ' [重复于：' + dup + ']' : '';
      return oldT + parent + dupSuffix;
    }
    return String(op.itemTitle || op.itemKey || op.attachmentKey || op.opId || '');
  }

  function describeLogEntry(entry) {
    const typeLabel = TYPE_LABELS[entry.type] || entry.type;
    if (entry.type === 'create_collection') {
      return typeLabel + '：' + (Array.isArray(entry.path) ? entry.path.join(' / ') : entry.targetKey);
    }
    if (entry.type === 'split_attachment_to_item') {
      const src = entry.sourceItemTitle || entry.sourceItemKey || '';
      const dst = entry.newItemTitle || entry.after?.newItemTitle || entry.targetKey;
      const attCount = Array.isArray(entry.after?.attachments) ? entry.after.attachments.length : 0;
      const noteCount = Array.isArray(entry.after?.notes) ? entry.after.notes.length : 0;
      const countText = noteCount > 0 ? attCount + ' 个附件、' + noteCount + ' 篇笔记' : attCount + ' 个附件';
      return typeLabel + '：' + src + ' → ' + dst + '（' + countText + '）';
    }
    if (entry.type === 'assign_collection') {
      const title = entry.itemTitle || entry.targetKey;
      const dest = Array.isArray(entry.collectionPath) ? entry.collectionPath.join(' / ') : '';
      return typeLabel + '：' + title + ' → ' + dest;
    }
    if (entry.type === 'add_tag') {
      const title = entry.itemTitle || entry.targetKey;
      return typeLabel + '：' + title + ' +' + (entry.after?.tag || entry.before?.tag || '');
    }
    if (entry.type === 'rename_attachment_title') {
      return typeLabel + '：' + (entry.before?.title || '') + ' → ' + (entry.after?.title || '');
    }
    if (entry.type === 'trash_duplicate_attachment') {
      const oldT = entry.before?.title || entry.oldTitle || entry.targetKey;
      const parent = entry.itemTitle ? '（' + entry.itemTitle + '）' : '';
      return typeLabel + '：' + oldT + parent;
    }
    return typeLabel + '：' + (entry.targetKey || entry.opId);
  }

  async function openModal(win, options = {}) {
    if (!win?.document || win.closed) return null;
    const doc = win.document;
    const seq = (modalOpenSeq.get(win) || 0) + 1;
    modalOpenSeq.set(win, seq);
    closeModal(win);

    let activeTab = options.tab === 'history' ? 'history' : 'pending';
    let lastRenderedTab = activeTab;
    let pendingDoc = await readPendingFromDisk();
    if (win.closed || modalOpenSeq.get(win) !== seq) return null;
    cachedPending = pendingDoc;
    syncAllWindowBanners();
    let batches = await listBatches();
    if (win.closed || modalOpenSeq.get(win) !== seq) return null;

    let statusMessage = '';
    let statusTone = 'info';
    let lastAppliedBatchId = null;
    let busy = false;
    const checkedMap = new Map();

    function initCheckedFromPending() {
      checkedMap.clear();
      for (const op of pendingDoc?.ops || []) {
        if (!ALLOWED_OP_TYPES.has(op.type)) {
          checkedMap.set(op.opId, false);
        } else {
          checkedMap.set(op.opId, op.checkedByDefault !== false);
        }
      }
    }
    initCheckedFromPending();

    closeModal(win);
    const backdrop = makeEl(doc, 'div', 'zai-weekly-modal-backdrop');
    backdrop.id = MODAL_ID;
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', '每周整理提案与回滚');

    const dialog = makeEl(doc, 'div', 'zai-weekly-modal');
    backdrop.append(dialog);

    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        closeModal(win);
      }
    };
    const onBackdropClick = (event) => {
      if (event.target === backdrop && !busy) {
        closeModal(win);
      }
    };
    win.addEventListener('keydown', onKeyDown, true);
    backdrop.addEventListener('click', onBackdropClick);

    const cleanup = () => {
      win.removeEventListener('keydown', onKeyDown, true);
      backdrop.removeEventListener('click', onBackdropClick);
      backdrop.remove();
    };
    openModals.set(win, { backdrop, cleanup });

    const hostParent = doc.body || doc.documentElement;
    hostParent.append(backdrop);

    async function reloadFromDisk() {
      pendingDoc = await readPendingFromDisk();
      cachedPending = pendingDoc;
      syncAllWindowBanners();
      batches = await listBatches();
      initCheckedFromPending();
    }

    function renderDialog() {
      const prevBody = dialog.querySelector('.zai-weekly-modal-body');
      const prevScrollTop = prevBody && lastRenderedTab === activeTab ? prevBody.scrollTop : 0;
      lastRenderedTab = activeTab;

      dialog.replaceChildren();
      const ops = pendingDoc?.ops || [];
      const validOps = ops.filter(op => ALLOWED_OP_TYPES.has(op.type));
      const selectedIds = validOps.filter(op => checkedMap.get(op.opId)).map(op => op.opId);

      // Header
      const header = makeEl(doc, 'div', 'zai-weekly-modal-header');
      const titleBox = makeEl(doc, 'div', 'zai-weekly-modal-title-wrap');
      titleBox.append(makeEl(doc, 'h2', 'zai-weekly-modal-title', '每周整理提案与回滚'));
      const metaText = pendingDoc?.batchId
        ? '批次：' + pendingDoc.batchId + (pendingDoc.generatedAt ? ' · ' + pendingDoc.generatedAt : '')
        : '当前无待审提案队列';
      titleBox.append(makeEl(doc, 'div', 'zai-weekly-modal-subtitle', metaText));

      const headerBtns = makeEl(doc, 'div', 'zai-weekly-modal-header-actions');
      const refreshBtn = makeEl(doc, 'button', 'zai-weekly-btn', '刷新');
      refreshBtn.type = 'button';
      refreshBtn.disabled = busy;
      refreshBtn.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        statusMessage = '正在重新读取磁盘提案与回滚日志…';
        statusTone = 'info';
        renderDialog();
        try {
          await reloadFromDisk();
          statusMessage = '已刷新最新提案与批次记录。';
          statusTone = 'info';
        } finally {
          busy = false;
          renderDialog();
        }
      });

      const closeBtn = makeEl(doc, 'button', 'zai-weekly-btn zai-weekly-modal-close', '×');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', '关闭弹窗');
      closeBtn.disabled = busy;
      closeBtn.addEventListener('click', () => {
        if (busy) return;
        closeModal(win);
      });

      headerBtns.append(refreshBtn, closeBtn);
      header.append(titleBox, headerBtns);
      dialog.append(header);

      // Tabs
      const tabs = makeEl(doc, 'div', 'zai-weekly-tabs');
      tabs.setAttribute('role', 'tablist');

      const tabPending = makeEl(
        doc,
        'button',
        'zai-weekly-tab' + (activeTab === 'pending' ? ' is-active' : ''),
        '待审提案 (' + ops.length + ')'
      );
      tabPending.type = 'button';
      tabPending.disabled = busy;
      tabPending.setAttribute('role', 'tab');
      tabPending.setAttribute('aria-selected', activeTab === 'pending' ? 'true' : 'false');
      tabPending.addEventListener('click', () => {
        if (busy) return;
        activeTab = 'pending';
        renderDialog();
      });

      const tabHistory = makeEl(
        doc,
        'button',
        'zai-weekly-tab' + (activeTab === 'history' ? ' is-active' : ''),
        '已应用与撤销 (' + batches.length + ')'
      );
      tabHistory.type = 'button';
      tabHistory.disabled = busy;
      tabHistory.setAttribute('role', 'tab');
      tabHistory.setAttribute('aria-selected', activeTab === 'history' ? 'true' : 'false');
      tabHistory.addEventListener('click', () => {
        if (busy) return;
        activeTab = 'history';
        renderDialog();
      });

      tabs.append(tabPending, tabHistory);
      dialog.append(tabs);

      // Status strip
      if (statusMessage) {
        const statusBar = makeEl(doc, 'div', 'zai-weekly-status zai-weekly-status-' + statusTone);
        statusBar.append(makeEl(doc, 'span', 'zai-weekly-status-text', statusMessage));
        if (lastAppliedBatchId && statusTone === 'error') {
          const quickRevert = makeEl(doc, 'button', 'zai-weekly-btn zai-weekly-btn-danger', '撤销本批次已执行项');
          quickRevert.type = 'button';
          quickRevert.disabled = busy;
          quickRevert.addEventListener('click', async () => {
            await handleRevertBatch(lastAppliedBatchId);
          });
          statusBar.append(quickRevert);
        }
        dialog.append(statusBar);
      }

      // Body
      const body = makeEl(doc, 'div', 'zai-weekly-modal-body');

      if (activeTab === 'pending') {
        if (ops.length === 0) {
          body.append(makeEl(doc, 'div', 'zai-weekly-empty', '当前没有待确认的每周整理提案。'));
        } else {
          const groups = new Map();
          for (const type of [
            'create_collection',
            'split_attachment_to_item',
            'assign_collection',
            'add_tag',
            'rename_attachment_title',
            'trash_duplicate_attachment',
          ]) {
            groups.set(type, []);
          }
          const invalidOps = [];
          for (const op of ops) {
            if (groups.has(op.type)) groups.get(op.type).push(op);
            else invalidOps.push(op);
          }

          for (const [type, list] of groups.entries()) {
            if (!list.length) continue;
            const section = makeEl(doc, 'div', 'zai-weekly-group');
            const gHead = makeEl(doc, 'div', 'zai-weekly-group-header');
            gHead.append(
              makeEl(doc, 'span', 'zai-weekly-group-title', TYPE_LABELS[type] || type),
              makeEl(doc, 'span', 'zai-weekly-group-count', list.length + ' 项')
            );
            section.append(gHead);

            for (const op of list) {
              const row = makeEl(doc, 'label', 'zai-weekly-op-row');
              const cb = makeEl(doc, 'input', 'zai-weekly-op-checkbox');
              cb.type = 'checkbox';
              cb.dataset.opId = op.opId || '';
              cb.checked = !!checkedMap.get(op.opId);
              cb.disabled = busy;
              cb.addEventListener('change', () => {
                checkedMap.set(op.opId, cb.checked);
                renderDialog();
              });

              const main = makeEl(doc, 'div', 'zai-weekly-op-main');
              main.append(makeEl(doc, 'div', 'zai-weekly-op-target', describeOpTarget(op)));
              if (op.reason) {
                main.append(makeEl(doc, 'div', 'zai-weekly-op-reason', op.reason));
              }
              row.append(cb, main);
              section.append(row);
            }
            body.append(section);
          }

          if (invalidOps.length) {
            const section = makeEl(doc, 'div', 'zai-weekly-group');
            section.append(makeEl(doc, 'div', 'zai-weekly-group-header', '已拦截的不安全操作 (' + invalidOps.length + ')'));
            for (const op of invalidOps) {
              const row = makeEl(doc, 'div', 'zai-weekly-op-row zai-weekly-op-blocked');
              row.append(
                makeEl(doc, 'span', 'zai-weekly-badge-danger', '已拦截'),
                makeEl(doc, 'span', 'zai-weekly-op-target', String(op.type || '(未知)') + ' · ' + describeOpTarget(op))
              );
              section.append(row);
            }
            body.append(section);
          }
        }
      } else {
        if (!batches.length) {
          body.append(makeEl(doc, 'div', 'zai-weekly-empty', '尚无已应用的每周整理批次记录。'));
        } else {
          for (const batch of batches) {
            const card = makeEl(doc, 'div', 'zai-weekly-batch-card');
            const top = makeEl(doc, 'div', 'zai-weekly-batch-top');
            const info = makeEl(doc, 'div', 'zai-weekly-batch-info');
            info.append(
              makeEl(doc, 'div', 'zai-weekly-batch-id', batch.batchId),
              makeEl(
                doc,
                'div',
                'zai-weekly-batch-meta',
                (batch.appliedAt || '') +
                  ' · 共 ' + batch.totalCount + ' 项（执行 ' + batch.appliedCount + '，跳过 ' + batch.skippedCount + '，已撤销 ' + batch.revertedCount + '）'
              )
            );

            const right = makeEl(doc, 'div', 'zai-weekly-batch-actions');
            const badgeText = batch.allSkipped
              ? '已跳过'
              : batch.allReverted
                ? '已回滚'
                : batch.partiallyReverted
                  ? '部分回滚'
                  : '已应用';
            right.append(makeEl(doc, 'span', 'zai-weekly-badge', badgeText));

            const revertBtn = makeEl(doc, 'button', 'zai-weekly-btn zai-weekly-btn-danger', '撤销此批次');
            revertBtn.type = 'button';
            revertBtn.disabled = busy || batch.allReverted || batch.allSkipped;
            revertBtn.addEventListener('click', async () => {
              await handleRevertBatch(batch.batchId);
            });
            right.append(revertBtn);
            top.append(info, right);
            card.append(top);

            const details = makeEl(doc, 'details', 'zai-weekly-batch-details');
            details.append(makeEl(doc, 'summary', 'zai-weekly-batch-summary', '查看操作明细 (' + batch.entries.length + ')'));
            const listEl = makeEl(doc, 'ul', 'zai-weekly-batch-list');
            for (const entry of batch.entries) {
              const li = makeEl(doc, 'li', 'zai-weekly-batch-item');
              const stateText = entry.skipped
                ? '已跳过'
                : entry.reverted
                  ? '已撤销'
                  : entry.revertReason
                    ? entry.revertReason
                    : '已应用';
              li.textContent = '[' + stateText + '] ' + describeLogEntry(entry);
              listEl.append(li);
            }
            details.append(listEl);
            card.append(details);
            body.append(card);
          }
        }
      }

      dialog.append(body);
      if (prevScrollTop > 0) {
        body.scrollTop = prevScrollTop;
      }

      // Footer
      const footer = makeEl(doc, 'div', 'zai-weekly-modal-footer');
      if (activeTab === 'pending') {
        const left = makeEl(doc, 'div', 'zai-weekly-footer-left');
        const selAllBtn = makeEl(doc, 'button', 'zai-weekly-btn', '全选');
        selAllBtn.type = 'button';
        selAllBtn.disabled = busy || validOps.length === 0;
        selAllBtn.addEventListener('click', () => {
          for (const op of validOps) checkedMap.set(op.opId, true);
          renderDialog();
        });

        const selNoneBtn = makeEl(doc, 'button', 'zai-weekly-btn', '全不选');
        selNoneBtn.type = 'button';
        selNoneBtn.disabled = busy || validOps.length === 0;
        selNoneBtn.addEventListener('click', () => {
          for (const op of validOps) checkedMap.set(op.opId, false);
          renderDialog();
        });

        const countSpan = makeEl(doc, 'span', 'zai-weekly-footer-count', '已选 ' + selectedIds.length + ' / ' + validOps.length);
        left.append(selAllBtn, selNoneBtn, countSpan);

        const right = makeEl(doc, 'div', 'zai-weekly-footer-right');
        const ignoreUncheckedBtn = makeEl(doc, 'button', 'zai-weekly-btn', '忽略未选');
        ignoreUncheckedBtn.type = 'button';
        const uncheckedIds = ops.filter(op => !checkedMap.get(op.opId)).map(op => op.opId);
        ignoreUncheckedBtn.disabled = busy || uncheckedIds.length === 0;
        ignoreUncheckedBtn.addEventListener('click', async () => {
          if (busy) return;
          busy = true;
          renderDialog();
          try {
            const res = await dismissPendingOps(uncheckedIds);
            await reloadFromDisk();
            statusMessage = '已忽略 ' + res.removedCount + ' 项未勾选提案。';
            statusTone = 'info';
          } catch (err) {
            statusMessage = '忽略失败：' + (err?.message || String(err));
            statusTone = 'error';
          } finally {
            busy = false;
            renderDialog();
          }
        });

        const clearBtn = makeEl(doc, 'button', 'zai-weekly-btn', '清空队列');
        clearBtn.type = 'button';
        clearBtn.disabled = busy || ops.length === 0;
        clearBtn.addEventListener('click', async () => {
          if (busy) return;
          busy = true;
          renderDialog();
          try {
            const res = await clearPendingOps();
            await reloadFromDisk();
            statusMessage = '已清空待审队列（共移除 ' + res.removedCount + ' 项）。';
            statusTone = 'info';
          } catch (err) {
            statusMessage = '清空失败：' + (err?.message || String(err));
            statusTone = 'error';
          } finally {
            busy = false;
            renderDialog();
          }
        });

        const applyBtn = makeEl(
          doc,
          'button',
          'zai-weekly-btn zai-weekly-btn-primary',
          '应用勾选 (' + selectedIds.length + ')'
        );
        applyBtn.type = 'button';
        applyBtn.disabled = busy || selectedIds.length === 0;
        applyBtn.addEventListener('click', async () => {
          if (busy || !selectedIds.length) return;
          busy = true;
          statusMessage = '正在逐条应用并写入回滚日志…';
          statusTone = 'info';
          renderDialog();
          try {
            const res = await applyOps(selectedIds);
            lastAppliedBatchId = (res.appliedCount > 0 || res.partialLoggedCount > 0) ? res.batchId : null;
            await reloadFromDisk();
            if (res.failedCount > 0) {
              const firstErr = res.errors[0]?.error || '未知错误';
              statusMessage =
                '执行中断：成功 ' + res.appliedCount + ' 项，跳过 ' + res.skippedCount + ' 项，失败 ' + res.failedCount + ' 项（' + firstErr + '）。';
              statusTone = 'error';
            } else {
              statusMessage =
                '已完成应用：执行 ' + res.appliedCount + ' 项，跳过 ' + res.skippedCount + ' 项（已记录至回滚日志）。';
              statusTone = 'success';
            }
          } catch (err) {
            statusMessage = '应用失败：' + (err?.message || String(err));
            statusTone = 'error';
          } finally {
            busy = false;
            renderDialog();
          }
        });

        right.append(ignoreUncheckedBtn, clearBtn, applyBtn);
        footer.append(left, right);
      } else {
        const hint = makeEl(doc, 'span', 'zai-weekly-footer-count', '回滚按批次逆序执行；仅清理本次新建且当前仍为空的分类或拆分条目，移入回收站的附件将还原。');
        const closeFooterBtn = makeEl(doc, 'button', 'zai-weekly-btn', '关闭');
        closeFooterBtn.type = 'button';
        closeFooterBtn.disabled = busy;
        closeFooterBtn.addEventListener('click', () => {
          if (busy) return;
          closeModal(win);
        });
        footer.append(hint, closeFooterBtn);
      }

      dialog.append(footer);
    }

    async function handleRevertBatch(targetBatchId) {
      if (busy) return;
      busy = true;
      statusMessage = '正在按逆序撤销批次 ' + targetBatchId + '…';
      statusTone = 'info';
      renderDialog();
      try {
        const res = await revertBatch(targetBatchId);
        await reloadFromDisk();
        if (res.failedCount > 0) {
          statusMessage =
            '批次 ' + targetBatchId + ' 撤销完成但有异常：已还原 ' + res.revertedCount + ' 项，跳过 ' + res.skippedCount + ' 项，失败 ' + res.failedCount + ' 项。';
          statusTone = 'error';
        } else {
          const skipNotes = res.results.filter(r => r.skipped && !r.reverted && r.reason).map(r => r.reason);
          statusMessage =
            '批次 ' + targetBatchId + ' 撤销完成：已还原 ' + res.revertedCount + ' 项，跳过 ' + res.skippedCount + ' 项' +
            (skipNotes.length ? '（' + skipNotes[0] + '）' : '。');
          statusTone = 'success';
        }
        lastAppliedBatchId = null;
      } catch (err) {
        statusMessage = '撤销失败：' + (err?.message || String(err));
        statusTone = 'error';
      } finally {
        busy = false;
        renderDialog();
      }
    }

    renderDialog();
    return {
      backdrop,
      dialog,
      close: () => closeModal(win),
    };
  }

  async function startup() {
    registerEndpoint();
    await refreshPendingState({ resetDismissed: false });
  }

  function shutdown() {
    unregisterEndpoint();
    for (const win of Array.from(attachedWindows)) {
      detachWindow(win);
    }
    for (const win of Array.from(openModals.keys())) {
      closeModal(win);
    }
    attachedWindows.clear();
  }

  return {
    ENDPOINT_PATH,
    ALLOWED_OP_TYPES,
    getWeeklyAutomationDir,
    getPendingFilePath,
    getLogFilePath,
    readPendingFromDisk,
    readLogRecords,
    listBatches,
    refreshPendingState,
    getPendingCount,
    shouldShowBanner,
    dismissBannerForSession,
    applyOps,
    dismissPendingOps,
    clearPendingOps,
    revertBatch,
    renderBanner,
    syncBannerInWindow,
    syncAllWindowBanners,
    createHeaderMenuItem,
    attachWindow,
    detachWindow,
    openModal,
    closeModal,
    startup,
    shutdown,
  };
};
