"""增量水位线管理（state.json 原子写入与变更检测）。"""

from __future__ import annotations

import dataclasses
from datetime import datetime
import hashlib
import json
import os
import pathlib
import tempfile
from typing import Any

from .zotero_reader import ZoteroAnnotation, ZoteroItem, ZoteroNote, ZoteroSnapshot

STATE_SCHEMA_VERSION = 1


def _sha256_json(payload: Any) -> str:
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def hash_item(item: ZoteroItem) -> str:
    return _sha256_json(
        {
            "key": item.key,
            "type": item.item_type,
            "title": item.title,
            "creators": item.creators,
            "date": item.date,
            "publication": item.publication_title,
            "doi": item.doi,
            "tags": sorted(item.tags),
            "collections": sorted("/".join(p) for p in item.collection_paths),
            "attachments": sorted(
                (a.key, a.title, a.content_type, a.path) for a in item.attachments
            ),
        }
    )


def hash_note(note: ZoteroNote) -> str:
    return _sha256_json(
        {
            "key": note.key,
            "parentItemId": note.parent_item_id,
            "title": note.title,
            "html": note.html,
        }
    )


def hash_annotation(ann: ZoteroAnnotation) -> str:
    return _sha256_json(
        {
            "key": ann.key,
            "parentAttachmentId": ann.parent_attachment_id,
            "parentItemId": ann.parent_item_id,
            "type": ann.annotation_type,
            "text": ann.text,
            "comment": ann.comment,
            "color": ann.color,
            "pageLabel": ann.page_label,
        }
    )


def empty_state() -> dict[str, Any]:
    return {
        "schemaVersion": STATE_SCHEMA_VERSION,
        "lastSuccessAt": None,
        "lastWeekId": None,
        "bootstrapCompleted": False,
        "items": {},
        "notes": {},
        "annotations": {},
    }


def load_state(state_file: pathlib.Path) -> dict[str, Any]:
    if not state_file.is_file():
        return empty_state()
    try:
        with state_file.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return empty_state()
        base = empty_state()
        base.update(data)
        for section in ("items", "notes", "annotations"):
            if not isinstance(base.get(section), dict):
                base[section] = {}
        return base
    except (OSError, json.JSONDecodeError):
        return empty_state()


def atomic_write_json(path: pathlib.Path, payload: Any) -> None:
    """使用同目录临时文件 + os.replace 原子写入 JSON，防止中途中断导致文件损坏。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = pathlib.Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def atomic_write_text(path: pathlib.Path, content: str) -> None:
    """使用同目录临时文件 + os.replace 原子写入 UTF-8 文本。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = pathlib.Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def save_state_atomic(state_file: pathlib.Path, state: dict[str, Any]) -> None:
    atomic_write_json(state_file, state)


def _validate_since_date(since: str) -> str:
    try:
        dt = datetime.strptime(since.strip(), "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError(f"--since 日期格式错误（需要 YYYY-MM-DD）：{since!r}") from exc
    return dt.strftime("%Y-%m-%d")


def _matches_since(date_modified: str, date_added: str, since_str: str) -> bool:
    for val in (date_modified, date_added):
        prefix = (val or "").strip()[:10]
        if len(prefix) == 10 and prefix >= since_str:
            return True
    return False


@dataclasses.dataclass
class DeltaResult:
    mode: str
    changed_item_ids: set[int]
    changed_note_ids: set[int]
    changed_annotation_ids: set[int]
    item_hashes: dict[int, str]
    note_hashes: dict[int, str]
    annotation_hashes: dict[int, str]

    @property
    def has_changes(self) -> bool:
        return bool(self.changed_item_ids or self.changed_note_ids or self.changed_annotation_ids)


def compute_delta(
    snapshot: ZoteroSnapshot,
    prev_state: dict[str, Any],
    *,
    bootstrap: bool = False,
    since: str | None = None,
) -> DeltaResult:
    """根据运行模式计算本次需要处理的增量条目、笔记与批注集合。"""
    item_hashes: dict[int, str] = {}
    note_hashes: dict[int, str] = {}
    annotation_hashes: dict[int, str] = {}

    all_notes: list[ZoteroNote] = list(snapshot.standalone_notes)
    all_annotations: list[ZoteroAnnotation] = []
    for item in snapshot.items:
        item_hashes[item.item_id] = hash_item(item)
        all_notes.extend(item.notes)
        all_annotations.extend(item.annotations)
    for note in all_notes:
        note_hashes[note.item_id] = hash_note(note)
    for ann in all_annotations:
        annotation_hashes[ann.item_id] = hash_annotation(ann)

    changed_items: set[int] = set()
    changed_notes: set[int] = set()
    changed_annotations: set[int] = set()

    if bootstrap:
        mode = "bootstrap"
        changed_items = {item.item_id for item in snapshot.items}
        changed_notes = {note.item_id for note in all_notes}
        changed_annotations = {ann.item_id for ann in all_annotations}
    elif since:
        since_norm = _validate_since_date(since)
        mode = f"since:{since_norm}"
        for item in snapshot.items:
            if _matches_since(item.date_modified, item.date_added, since_norm):
                changed_items.add(item.item_id)
            for att in item.attachments:
                if _matches_since(att.date_modified, att.date_added, since_norm):
                    changed_items.add(item.item_id)
        for note in all_notes:
            if _matches_since(note.date_modified, note.date_added, since_norm):
                changed_notes.add(note.item_id)
                if note.parent_item_id is not None:
                    changed_items.add(note.parent_item_id)
        for ann in all_annotations:
            if _matches_since(ann.date_modified, ann.date_added, since_norm):
                changed_annotations.add(ann.item_id)
                if ann.parent_item_id is not None:
                    changed_items.add(ann.parent_item_id)
    else:
        mode = "incremental"
        prev_items = prev_state.get("items") or {}
        prev_notes = prev_state.get("notes") or {}
        prev_anns = prev_state.get("annotations") or {}

        for item in snapshot.items:
            old = prev_items.get(str(item.item_id))
            if (
                not isinstance(old, dict)
                or old.get("dateModified") != item.date_modified
                or old.get("contentHash") != item_hashes[item.item_id]
            ):
                changed_items.add(item.item_id)

        for note in all_notes:
            old = prev_notes.get(str(note.item_id))
            if (
                not isinstance(old, dict)
                or old.get("dateModified") != note.date_modified
                or old.get("contentHash") != note_hashes[note.item_id]
            ):
                changed_notes.add(note.item_id)
                if note.parent_item_id is not None:
                    changed_items.add(note.parent_item_id)

        for ann in all_annotations:
            old = prev_anns.get(str(ann.item_id))
            if (
                not isinstance(old, dict)
                or old.get("dateModified") != ann.date_modified
                or old.get("contentHash") != annotation_hashes[ann.item_id]
            ):
                changed_annotations.add(ann.item_id)
                if ann.parent_item_id is not None:
                    changed_items.add(ann.parent_item_id)

    return DeltaResult(
        mode=mode,
        changed_item_ids=changed_items,
        changed_note_ids=changed_notes,
        changed_annotation_ids=changed_annotations,
        item_hashes=item_hashes,
        note_hashes=note_hashes,
        annotation_hashes=annotation_hashes,
    )


def build_next_state(
    snapshot: ZoteroSnapshot,
    delta: DeltaResult,
    prev_state: dict[str, Any],
    *,
    week_id: str,
    completed_at: str,
    bootstrap_completed: bool | None = None,
) -> dict[str, Any]:
    """基于当前快照构造下一版水位线状态。"""
    items_state: dict[str, dict[str, str]] = {}
    notes_state: dict[str, dict[str, str]] = {}
    anns_state: dict[str, dict[str, str]] = {}

    for item in snapshot.items:
        items_state[str(item.item_id)] = {
            "key": item.key,
            "dateModified": item.date_modified,
            "contentHash": delta.item_hashes[item.item_id],
        }
        for note in item.notes:
            notes_state[str(note.item_id)] = {
                "key": note.key,
                "dateModified": note.date_modified,
                "contentHash": delta.note_hashes[note.item_id],
            }
        for ann in item.annotations:
            anns_state[str(ann.item_id)] = {
                "key": ann.key,
                "dateModified": ann.date_modified,
                "contentHash": delta.annotation_hashes[ann.item_id],
            }

    for note in snapshot.standalone_notes:
        notes_state[str(note.item_id)] = {
            "key": note.key,
            "dateModified": note.date_modified,
            "contentHash": delta.note_hashes[note.item_id],
        }

    done_bootstrap = (
        bool(bootstrap_completed)
        if bootstrap_completed is not None
        else bool(prev_state.get("bootstrapCompleted"))
    )
    return {
        "schemaVersion": STATE_SCHEMA_VERSION,
        "lastSuccessAt": completed_at,
        "lastWeekId": week_id,
        "bootstrapCompleted": done_bootstrap,
        "items": items_state,
        "notes": notes_state,
        "annotations": anns_state,
    }
