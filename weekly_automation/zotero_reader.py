"""Zotero 本地 SQLite 库安全只读快照提取器。"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timezone
import pathlib
import shutil
import sqlite3
import tempfile
from typing import Any

from .note_parser import NoteImageRef, html_note_to_markdown, is_safe_attachment_key

NON_REGULAR_TYPES = frozenset({"attachment", "note", "annotation"})
AUTO_SPLIT_NOTE_TITLES = frozenset({"PDF 分卷导航"})
AUTO_SPLIT_NOTE_PREFIX = "从原始 PDF 自动拆分："


@dataclasses.dataclass
class ZoteroAttachment:
    item_id: int
    key: str
    parent_item_id: int | None
    title: str
    content_type: str
    link_mode: int
    path: str
    resolved_path: pathlib.Path | None
    date_added: str
    date_modified: str
    embedded_note_html: str = ""


@dataclasses.dataclass
class ZoteroNote:
    item_id: int
    key: str
    parent_item_id: int | None
    title: str
    html: str
    date_added: str
    date_modified: str
    markdown: str = ""
    images: list[NoteImageRef] = dataclasses.field(default_factory=list)
    effective_chars: int = 0
    is_auto_split_note: bool = False


@dataclasses.dataclass
class ZoteroAnnotation:
    item_id: int
    key: str
    parent_attachment_id: int | None
    parent_item_id: int | None
    annotation_type: int
    text: str
    comment: str
    color: str
    page_label: str
    sort_index: str
    date_added: str
    date_modified: str


@dataclasses.dataclass
class ZoteroCollection:
    collection_id: int
    key: str
    name: str
    parent_collection_id: int | None
    path: list[str] = dataclasses.field(default_factory=list)


@dataclasses.dataclass
class ZoteroItem:
    item_id: int
    key: str
    item_type: str
    title: str
    creators: list[str]
    date: str
    publication_title: str
    doi: str
    url: str
    abstract: str
    extra: str
    date_added: str
    date_modified: str
    tags: list[str] = dataclasses.field(default_factory=list)
    collection_ids: list[int] = dataclasses.field(default_factory=list)
    collection_paths: list[list[str]] = dataclasses.field(default_factory=list)
    attachments: list[ZoteroAttachment] = dataclasses.field(default_factory=list)
    notes: list[ZoteroNote] = dataclasses.field(default_factory=list)
    annotations: list[ZoteroAnnotation] = dataclasses.field(default_factory=list)


@dataclasses.dataclass
class ZoteroSnapshot:
    extracted_at: str
    db_path: pathlib.Path
    storage_dir: pathlib.Path
    items: list[ZoteroItem]
    collections: list[ZoteroCollection]
    standalone_notes: list[ZoteroNote]
    all_attachment_paths: dict[str, pathlib.Path]
    all_attachments_by_key: dict[str, ZoteroAttachment]


def _resolve_storage_file(
    storage_dir: pathlib.Path,
    att_key: str,
    raw_path: str,
) -> pathlib.Path | None:
    if not raw_path:
        return None
    if raw_path.startswith("storage:"):
        if not is_safe_attachment_key(att_key):
            return None
        try:
            storage_root = storage_dir.resolve()
            key_dir = (storage_dir / att_key).resolve()
            if not key_dir.is_relative_to(storage_root):
                return None
        except (OSError, ValueError):
            return None
        filename = raw_path[len("storage:") :].strip()
        if filename:
            if "/" in filename or "\\" in filename or ".." in pathlib.PurePosixPath(filename).parts:
                return None
            try:
                candidate = (key_dir / filename).resolve()
                if not (candidate.is_relative_to(storage_root) and candidate.is_relative_to(key_dir)):
                    return None
                if candidate.is_file():
                    return candidate
            except (OSError, ValueError):
                return None
        if key_dir.is_dir():
            files = sorted(
                (
                    p.resolve()
                    for p in key_dir.iterdir()
                    if p.is_file() and p.resolve().is_relative_to(storage_root)
                ),
                key=lambda p: p.name.lower(),
            )
            if files:
                return files[0]
        return None
    candidate = pathlib.Path(raw_path)
    if candidate.is_file():
        return candidate
    return None


def _build_collection_paths(collections: dict[int, ZoteroCollection]) -> None:
    for cid, col in collections.items():
        parts: list[str] = []
        visited: set[int] = set()
        curr: ZoteroCollection | None = col
        while curr is not None and curr.collection_id not in visited:
            visited.add(curr.collection_id)
            parts.append(curr.name)
            if curr.parent_collection_id is None:
                break
            curr = collections.get(curr.parent_collection_id)
        parts.reverse()
        col.path = parts


def _open_readonly_snapshot(copied_db: pathlib.Path) -> sqlite3.Connection:
    """以只读方式打开临时副本 SQLite（使用规范 file:// URI 转义并在回退前释放原连接）。"""
    uri = f"{copied_db.resolve().as_uri()}?mode=ro"
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        # 试读一次确认 WAL/SHM 兼容
        conn.execute("SELECT name FROM sqlite_master LIMIT 1").fetchone()
        return conn
    except sqlite3.OperationalError:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        # 若原库处于 WAL 模式但未产生 -shm，只读 URI 在个别环境会报错；
        # 由于操作对象已是独立临时副本，安全回退普通只读查询且仍绝不触碰原库。
        fallback_conn = sqlite3.connect(str(copied_db), timeout=5.0)
        fallback_conn.execute("PRAGMA query_only = ON")
        return fallback_conn


def _table_exists(cur: sqlite3.Cursor, table_name: str) -> bool:
    row = cur.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
        (table_name,),
    ).fetchone()
    return row is not None


def _table_columns(cur: sqlite3.Cursor, table_name: str) -> set[str]:
    return {str(r[1]) for r in cur.execute(f"PRAGMA table_info({table_name})").fetchall()}


def read_zotero_snapshot(
    sqlite_path: pathlib.Path,
    storage_dir: pathlib.Path | None = None,
    *,
    temp_root: pathlib.Path | None = None,
) -> ZoteroSnapshot:
    """将 zotero.sqlite(+wal/shm) 拷贝到临时目录后只读提取完整库快照，结束彻底清理临时目录。"""
    src_db = pathlib.Path(sqlite_path)
    if not src_db.is_file():
        raise FileNotFoundError(f"未找到 Zotero 数据库文件：{src_db}")
    resolved_storage = pathlib.Path(storage_dir) if storage_dir else (src_db.parent / "storage")

    temp_dir = pathlib.Path(
        tempfile.mkdtemp(
            prefix="zotero_weekly_snap_",
            dir=str(temp_root) if temp_root is not None else None,
        )
    )
    conn: sqlite3.Connection | None = None
    cur: sqlite3.Cursor | None = None
    try:
        for suffix in ("", "-wal", "-shm"):
            src_file = pathlib.Path(f"{src_db}{suffix}")
            if src_file.is_file():
                shutil.copy2(src_file, temp_dir / src_file.name)

        copied_db = temp_dir / src_db.name
        conn = _open_readonly_snapshot(copied_db)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()

        # 1. 回收站条目集合
        deleted_ids: set[int] = set()
        if _table_exists(cur, "deletedItems"):
            deleted_ids = {int(r["itemID"]) for r in cur.execute("SELECT itemID FROM deletedItems")}

        # 2. 集合树
        collections_map: dict[int, ZoteroCollection] = {}
        if _table_exists(cur, "collections"):
            col_cols = _table_columns(cur, "collections")
            key_expr = "key" if "key" in col_cols else "'' AS key"
            for r in cur.execute(
                f"SELECT collectionID, collectionName, parentCollectionID, {key_expr} FROM collections"
            ):
                cid = int(r["collectionID"])
                parent_cid = int(r["parentCollectionID"]) if r["parentCollectionID"] is not None else None
                collections_map[cid] = ZoteroCollection(
                    collection_id=cid,
                    key=str(r["key"] or ""),
                    name=str(r["collectionName"] or ""),
                    parent_collection_id=parent_cid,
                )
        _build_collection_paths(collections_map)

        # 3. 字段值映射 (itemID -> {fieldName: value})
        fields_by_item: dict[int, dict[str, str]] = {}
        if _table_exists(cur, "itemData") and _table_exists(cur, "fields") and _table_exists(cur, "itemDataValues"):
            for r in cur.execute(
                """
                SELECT d.itemID, f.fieldName, v.value
                FROM itemData d
                JOIN fields f ON d.fieldID = f.fieldID
                JOIN itemDataValues v ON d.valueID = v.valueID
                """
            ):
                iid = int(r["itemID"])
                fields_by_item.setdefault(iid, {})[str(r["fieldName"])] = str(r["value"] or "")

        # 4. 作者映射
        creators_by_item: dict[int, list[str]] = {}
        if _table_exists(cur, "itemCreators") and _table_exists(cur, "creators"):
            for r in cur.execute(
                """
                SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode
                FROM itemCreators ic
                JOIN creators c ON ic.creatorID = c.creatorID
                ORDER BY ic.itemID, ic.orderIndex
                """
            ):
                iid = int(r["itemID"])
                first = str(r["firstName"] or "").strip()
                last = str(r["lastName"] or "").strip()
                name = f"{first} {last}".strip() if first and last else (last or first)
                if name:
                    creators_by_item.setdefault(iid, []).append(name)

        # 5. 标签映射
        tags_by_item: dict[int, list[str]] = {}
        if _table_exists(cur, "itemTags") and _table_exists(cur, "tags"):
            for r in cur.execute(
                """
                SELECT it.itemID, t.name
                FROM itemTags it
                JOIN tags t ON it.tagID = t.tagID
                ORDER BY it.itemID, t.name
                """
            ):
                name = str(r["name"] or "").strip()
                if name:
                    tags_by_item.setdefault(int(r["itemID"]), []).append(name)

        # 6. 条目-集合映射
        cids_by_item: dict[int, list[int]] = {}
        if _table_exists(cur, "collectionItems"):
            for r in cur.execute("SELECT collectionID, itemID FROM collectionItems"):
                cid = int(r["collectionID"])
                if cid in collections_map:
                    cids_by_item.setdefault(int(r["itemID"]), []).append(cid)

        # 7. 读取所有条目基本信息 (含 itemTypeName)
        item_rows = cur.execute(
            """
            SELECT i.itemID, i.key, it.typeName, i.dateAdded, i.dateModified
            FROM items i
            JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
            ORDER BY i.itemID
            """
        ).fetchall()
        item_meta: dict[int, dict[str, Any]] = {}
        for r in item_rows:
            iid = int(r["itemID"])
            item_meta[iid] = {
                "item_id": iid,
                "key": str(r["key"] or ""),
                "type_name": str(r["typeName"] or ""),
                "date_added": str(r["dateAdded"] or ""),
                "date_modified": str(r["dateModified"] or ""),
            }

        # 8. 常规条目
        items_by_id: dict[int, ZoteroItem] = {}
        for iid, meta in item_meta.items():
            if iid in deleted_ids:
                continue
            if meta["type_name"] in NON_REGULAR_TYPES:
                continue
            fmap = fields_by_item.get(iid, {})
            cids = sorted(set(cids_by_item.get(iid, [])))
            cpaths = [collections_map[cid].path for cid in cids if cid in collections_map]
            items_by_id[iid] = ZoteroItem(
                item_id=iid,
                key=meta["key"],
                item_type=meta["type_name"],
                title=fmap.get("title", "").strip() or f"未命名条目-{meta['key']}",
                creators=creators_by_item.get(iid, []),
                date=fmap.get("date", "").strip(),
                publication_title=fmap.get("publicationTitle", "").strip(),
                doi=fmap.get("DOI", "").strip(),
                url=fmap.get("url", "").strip(),
                abstract=fmap.get("abstractNote", "").strip(),
                extra=fmap.get("extra", "").strip(),
                date_added=meta["date_added"],
                date_modified=meta["date_modified"],
                tags=tags_by_item.get(iid, []),
                collection_ids=cids,
                collection_paths=cpaths,
            )

        # 9. 读取 itemNotes 表，先按 itemType 区分附件自带说明 vs 真正的子笔记/独立笔记
        attachment_embedded_notes: dict[int, str] = {}
        raw_notes: list[dict[str, Any]] = []
        if _table_exists(cur, "itemNotes"):
            for r in cur.execute("SELECT itemID, parentItemID, note, title FROM itemNotes ORDER BY itemID"):
                nid = int(r["itemID"])
                if nid in deleted_ids:
                    continue
                meta = item_meta.get(nid)
                if not meta:
                    continue
                if meta["type_name"] == "attachment":
                    # 附件自带说明（如 PDF 分卷自动拆分说明），归属附件而非真正笔记
                    attachment_embedded_notes[nid] = str(r["note"] or "")
                    continue
                if meta["type_name"] != "note":
                    continue
                parent_id = int(r["parentItemID"]) if r["parentItemID"] is not None else None
                if parent_id is not None and parent_id in deleted_ids:
                    continue
                raw_notes.append(
                    {
                        "item_id": nid,
                        "key": meta["key"],
                        "parent_item_id": parent_id,
                        "title": str(r["title"] or "").strip(),
                        "html": str(r["note"] or ""),
                        "date_added": meta["date_added"],
                        "date_modified": meta["date_modified"],
                    }
                )

        # 10. 附件
        attachments_by_id: dict[int, ZoteroAttachment] = {}
        all_attachment_paths: dict[str, pathlib.Path] = {}
        all_attachments_by_key: dict[str, ZoteroAttachment] = {}
        if _table_exists(cur, "itemAttachments"):
            for r in cur.execute(
                "SELECT itemID, parentItemID, linkMode, contentType, path FROM itemAttachments ORDER BY itemID"
            ):
                aid = int(r["itemID"])
                if aid in deleted_ids:
                    continue
                meta = item_meta.get(aid)
                if not meta:
                    continue
                parent_id = int(r["parentItemID"]) if r["parentItemID"] is not None else None
                if parent_id is not None and parent_id in deleted_ids:
                    continue
                att_key = meta["key"]
                raw_path = str(r["path"] or "")
                resolved = _resolve_storage_file(resolved_storage, att_key, raw_path)
                att_title = fields_by_item.get(aid, {}).get("title", "").strip()
                if not att_title and raw_path.startswith("storage:"):
                    att_title = raw_path[len("storage:") :].strip()
                att = ZoteroAttachment(
                    item_id=aid,
                    key=att_key,
                    parent_item_id=parent_id,
                    title=att_title,
                    content_type=str(r["contentType"] or "").strip(),
                    link_mode=int(r["linkMode"]) if r["linkMode"] is not None else 0,
                    path=raw_path,
                    resolved_path=resolved,
                    date_added=meta["date_added"],
                    date_modified=meta["date_modified"],
                    embedded_note_html=attachment_embedded_notes.get(aid, ""),
                )
                attachments_by_id[aid] = att
                all_attachments_by_key[att_key] = att
                if resolved is not None:
                    all_attachment_paths[att_key] = resolved
                if parent_id is not None and parent_id in items_by_id:
                    items_by_id[parent_id].attachments.append(att)

        # 11. 解析真正的笔记并挂载到对应父条目（或独立笔记列表）
        standalone_notes: list[ZoteroNote] = []
        for rn in raw_notes:
            parsed = html_note_to_markdown(
                rn["html"],
                storage_dir=resolved_storage,
                attachment_paths=all_attachment_paths,
            )
            title = rn["title"]
            is_auto_split = (
                title in AUTO_SPLIT_NOTE_TITLES
                or title.startswith(AUTO_SPLIT_NOTE_PREFIX)
                or parsed.markdown.startswith(AUTO_SPLIT_NOTE_PREFIX)
            )
            note = ZoteroNote(
                item_id=rn["item_id"],
                key=rn["key"],
                parent_item_id=rn["parent_item_id"],
                title=title,
                html=rn["html"],
                date_added=rn["date_added"],
                date_modified=rn["date_modified"],
                markdown=parsed.markdown,
                images=parsed.images,
                effective_chars=parsed.effective_chars,
                is_auto_split_note=is_auto_split,
            )
            pid = rn["parent_item_id"]
            if pid is not None and pid in items_by_id:
                items_by_id[pid].notes.append(note)
            elif pid is None:
                standalone_notes.append(note)

        # 12. PDF 批注（沿 attachment -> parentItemID 链路关联到主条目）
        if _table_exists(cur, "itemAnnotations"):
            ann_cols = _table_columns(cur, "itemAnnotations")
            sort_expr = "sortIndex" if "sortIndex" in ann_cols else "'' AS sortIndex"
            for r in cur.execute(
                f"""
                SELECT itemID, parentItemID, type, text, comment, color, pageLabel, {sort_expr}
                FROM itemAnnotations
                ORDER BY itemID
                """
            ):
                ann_id = int(r["itemID"])
                if ann_id in deleted_ids:
                    continue
                meta = item_meta.get(ann_id)
                if not meta:
                    continue
                att_parent_id = int(r["parentItemID"]) if r["parentItemID"] is not None else None
                if att_parent_id is None or att_parent_id in deleted_ids:
                    continue
                # 解析批注所属常规主条目
                resolved_parent_id: int | None = None
                if att_parent_id in attachments_by_id:
                    resolved_parent_id = attachments_by_id[att_parent_id].parent_item_id
                elif att_parent_id in items_by_id:
                    resolved_parent_id = att_parent_id
                if resolved_parent_id is None or resolved_parent_id not in items_by_id:
                    continue
                ann = ZoteroAnnotation(
                    item_id=ann_id,
                    key=meta["key"],
                    parent_attachment_id=att_parent_id,
                    parent_item_id=resolved_parent_id,
                    annotation_type=int(r["type"]) if r["type"] is not None else 1,
                    text=str(r["text"] or "").strip(),
                    comment=str(r["comment"] or "").strip(),
                    color=str(r["color"] or "").strip(),
                    page_label=str(r["pageLabel"] or "").strip(),
                    sort_index=str(r["sortIndex"] or "").strip(),
                    date_added=meta["date_added"],
                    date_modified=meta["date_modified"],
                )
                items_by_id[resolved_parent_id].annotations.append(ann)

        # 对各条目内批注按页码与排序索引稳定排序
        for item in items_by_id.values():
            item.annotations.sort(key=lambda a: (a.sort_index or "", a.item_id))

        return ZoteroSnapshot(
            extracted_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            db_path=src_db,
            storage_dir=resolved_storage,
            items=list(items_by_id.values()),
            collections=list(collections_map.values()),
            standalone_notes=standalone_notes,
            all_attachment_paths=all_attachment_paths,
            all_attachments_by_key=all_attachments_by_key,
        )
    finally:
        if cur is not None:
            try:
                cur.close()
            except Exception:
                pass
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        shutil.rmtree(temp_dir, ignore_errors=True)
