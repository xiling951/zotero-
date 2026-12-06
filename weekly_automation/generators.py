"""Zotero 提案、Astro 博客草稿、每周总结与 DeepTutor 复习提纲生成器。"""

from __future__ import annotations

import dataclasses
from datetime import datetime
import pathlib
import re
import shutil
from typing import Any

from .acp_client import ACPBatchClient, ACPBatchError
from .config import WeeklyAutomationConfig
from .health_check import (
    HealthReport,
    is_ocr_attachment,
    is_pdf_attachment,
    is_translated_attachment,
)
from .note_parser import IMAGE_EXTENSIONS, is_safe_attachment_key, rewrite_note_image_links
from .state import DeltaResult, atomic_write_text
from .zotero_reader import ZoteroAttachment, ZoteroItem, ZoteroNote, ZoteroSnapshot

ALLOWED_OP_TYPES = frozenset(
    {
        "create_collection",
        "split_attachment_to_item",
        "assign_collection",
        "add_tag",
        "rename_attachment_title",
        "trash_duplicate_attachment",
    }
)

ALLOWED_SPLIT_ITEM_TYPES = frozenset(
    {
        "journalArticle",
        "book",
        "report",
        "document",
        "conferencePaper",
        "thesis",
    }
)

_GARBLED_OCR_RE = re.compile(r"^ocr-[A-Za-z0-9_-]{8,}(?:\.pdf)?$", re.IGNORECASE)
_GENERIC_COMPARE_TITLES = frozenset(
    {
        "openai-compare",
        "openai-crop-compare",
        "compare",
        "crop-compare",
        "mono",
        "pdf",
    }
)
_FORMULA_RE = re.compile(r"\$\$[\s\S]+?\$\$|\$[^$\n]+\$")
_ASCII_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")
_INVALID_FILENAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def _yaml_quote(value: str) -> str:
    cleaned = re.sub(r"[\r\n]+", " ", str(value or "")).strip()
    return "'" + cleaned.replace("'", "''") + "'"


def _safe_filename(name: str, fallback: str = "item") -> str:
    cleaned = _INVALID_FILENAME_CHARS_RE.sub("-", str(name or "").strip()).strip(". -")
    return cleaned[:80] or fallback


def _study_notes_of(item: ZoteroItem) -> list[ZoteroNote]:
    return [n for n in item.notes if not n.is_auto_split_note and (n.effective_chars > 0 or bool(n.images))]


def _valid_annotations_of(item: ZoteroItem) -> list[Any]:
    return [a for a in item.annotations if (a.text or a.comment)]


def _match_deterministic_rule(item: ZoteroItem, taxonomy: dict[str, Any]) -> dict[str, Any] | None:
    rules = taxonomy.get("deterministicRules") or []
    title_norm = item.title.strip().lower()

    # 1. 优先精确标题匹配
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        for exact in rule.get("exactTitles") or []:
            if title_norm == str(exact).strip().lower():
                return rule

    # 2. 次选关键词匹配（标题、刊物、PDF 附件名、笔记标题）
    haystack_parts = [item.title, item.publication_title]
    haystack_parts.extend(a.title for a in item.attachments if is_pdf_attachment(a))
    haystack_parts.extend(a.path for a in item.attachments if is_pdf_attachment(a))
    haystack_parts.extend(n.title for n in item.notes if not n.is_auto_split_note)
    haystack = " ".join(haystack_parts).lower()

    for rule in rules:
        if not isinstance(rule, dict):
            continue
        for kw in rule.get("keywords") or []:
            kw_norm = str(kw).strip().lower()
            if kw_norm and kw_norm in haystack:
                return rule
    return None


def _compute_status_tags(item: ZoteroItem, taxonomy: dict[str, Any]) -> list[str]:
    st = taxonomy.get("statusTags") or {}
    tag_translated = str(st.get("translated") or "状态/已译")
    tag_ocr = str(st.get("ocr") or "状态/已OCR")
    tag_has_notes = str(st.get("hasNotes") or "状态/有笔记")
    tag_needs_review = str(st.get("needsReview") or "状态/待整理")

    tags: list[str] = []
    if any(is_translated_attachment(a) for a in item.attachments):
        tags.append(tag_translated)
    if any(is_ocr_attachment(a) for a in item.attachments):
        tags.append(tag_ocr)

    has_study_content = bool(_study_notes_of(item) or _valid_annotations_of(item))
    if has_study_content:
        tags.append(tag_has_notes)
    else:
        tags.append(tag_needs_review)
    return tags


def _truncate_title_word_safe(title: str, max_len: int = 48) -> str:
    text = str(title or "").strip()
    if len(text) <= max_len:
        return text
    cut = text[:max_len]
    # 若截断点正好在英文单词/数字中间，回退到最近的空格或分隔符避免腰斩单词
    if text[max_len - 1].isascii() and text[max_len - 1].isalnum() and text[max_len].isascii() and text[max_len].isalnum():
        last_sep = max(cut.rfind(" "), cut.rfind("-"), cut.rfind("_"), cut.rfind("/"))
        if last_sep >= max_len // 3:
            cut = cut[:last_sep]
    return cut.rstrip(" -_/:：")


def _suggest_deterministic_attachment_title(item: ZoteroItem, att: ZoteroAttachment) -> tuple[str, str] | None:
    if not is_pdf_attachment(att):
        return None
    title_clean = att.title.strip()
    title_lower = title_clean.lower()
    short_parent = _truncate_title_word_safe(item.title, max_len=48)

    if title_lower in ("openai-crop-compare", "openai-compare", "crop-compare", "compare"):
        return f"中英对照：{short_parent}", "规范翻译插件生成的英文简称附件显示名"
    if _GARBLED_OCR_RE.match(title_clean):
        return f"OCR文字版：{short_parent}", "规范 OCR 插件生成的随机串附件显示名"
    if title_lower == "pdf" and len(short_parent) >= 4:
        # 仅当原始文件名不是乱码时建议更具辨识度的显示名，避免无谓改名
        return None
    return None


def _is_garbled_attachment_candidate(att: ZoteroAttachment) -> bool:
    if not is_pdf_attachment(att):
        return False
    t = att.title.strip()
    tl = t.lower()
    if tl in _GENERIC_COMPARE_TITLES and tl != "pdf":
        return True
    if _GARBLED_OCR_RE.match(t):
        return True
    if re.search(r"[A-Za-z0-9]{12,}", t) and not re.search(r"[\u4e00-\u9fff]", t) and " " not in t:
        return True
    return False


def _normalize_creators(raw_creators: Any) -> list[Any] | None:
    if raw_creators is None:
        return []
    if not isinstance(raw_creators, list):
        return None
    normalized: list[Any] = []
    for entry in raw_creators:
        if isinstance(entry, str):
            text = entry.strip()
            if text:
                normalized.append(text)
        elif isinstance(entry, dict):
            creator_type = str(entry.get("creatorType") or "author").strip() or "author"
            first_name = str(entry.get("firstName") or "").strip()
            last_name = str(entry.get("lastName") or "").strip()
            single_name = str(entry.get("name") or "").strip()
            if single_name and not (first_name or last_name):
                normalized.append({"name": single_name, "creatorType": creator_type})
            elif first_name or last_name:
                normalized.append(
                    {
                        "firstName": first_name,
                        "lastName": last_name,
                        "creatorType": creator_type,
                    }
                )
        else:
            return None
    return normalized


def validate_and_filter_ops(
    raw_ops: list[dict[str, Any]],
    snapshot: ZoteroSnapshot,
    taxonomy: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """严格白名单校验提案：放行 6 种受控可逆操作，拦截非法操作并对已有状态去重。"""
    allowed_top_levels = set((taxonomy.get("topLevelCategories") or {}).keys())
    existing_collection_paths: set[tuple[str, ...]] = {
        tuple(col.path) for col in snapshot.collections if col.path
    }
    items_by_key = {item.key: item for item in snapshot.items}
    atts_by_key = snapshot.all_attachments_by_key

    accepted: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []

    seen_create: set[tuple[str, ...]] = set()
    seen_assign: set[tuple[str, tuple[str, ...]]] = set()
    seen_tag: set[tuple[str, str]] = set()
    seen_rename: set[str] = set()
    claimed_attachments: set[str] = set()
    claimed_notes: set[str] = set()
    needed_collections: list[tuple[tuple[str, ...], str]] = []

    def _reject(op: Any, reason: str) -> None:
        rejected.append({"op": op, "rejectReason": reason})

    for op in raw_ops:
        if not isinstance(op, dict):
            _reject(op, "提案项不是合法对象")
            continue
        op_type = str(op.get("type") or "").strip()
        if op_type not in ALLOWED_OP_TYPES:
            _reject(op, f"不在白名单内的操作类型：{op_type}")
            continue

        reason = str(op.get("reason") or "按规则自动整理").strip()
        checked = bool(op.get("checkedByDefault", True))

        if op_type == "create_collection":
            raw_path = op.get("path")
            if not isinstance(raw_path, list) or not (1 <= len(raw_path) <= 3):
                _reject(op, "create_collection 的 path 必须为 1-3 级分类数组")
                continue
            path = [str(seg).strip() for seg in raw_path if str(seg).strip()]
            if len(path) != len(raw_path) or path[0] not in allowed_top_levels:
                _reject(op, f"一级分类未在固定分类树中：{path}")
                continue
            key_path = tuple(path)
            if key_path in existing_collection_paths or key_path in seen_create:
                continue
            # 若创建 2 级或 3 级分类，先确保全部缺失的前置祖先分类入队
            for depth in range(1, len(path)):
                ancestor_path = tuple(path[:depth])
                if ancestor_path not in existing_collection_paths and ancestor_path not in seen_create:
                    seen_create.add(ancestor_path)
                    accepted.append(
                        {
                            "type": "create_collection",
                            "path": list(ancestor_path),
                            "reason": "建立固定分类前置目录",
                            "checkedByDefault": True,
                        }
                    )
            seen_create.add(key_path)
            accepted.append(
                {
                    "type": "create_collection",
                    "path": path,
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )
            continue

        if op_type == "split_attachment_to_item":
            source_key = str(op.get("sourceItemKey") or "").strip()
            source_item = items_by_key.get(source_key)
            if source_item is None:
                _reject(op, f"未找到拆分源条目：{source_key}")
                continue
            new_item_type = str(op.get("newItemType") or "journalArticle").strip() or "journalArticle"
            if new_item_type not in ALLOWED_SPLIT_ITEM_TYPES:
                _reject(op, f"不支持的拆分目标条目类型：{new_item_type}")
                continue
            new_item_title = str(op.get("newItemTitle") or "").strip()
            if not new_item_title:
                _reject(op, "split_attachment_to_item 的 newItemTitle 不能为空")
                continue
            new_item_date = str(op.get("newItemDate") or "").strip()
            new_item_publication = str(op.get("newItemPublication") or "").strip()
            new_item_extra = str(op.get("newItemExtra") or "").strip()
            new_item_creators = _normalize_creators(op.get("newItemCreators"))
            if new_item_creators is None:
                _reject(op, "split_attachment_to_item 的 newItemCreators 格式无效")
                continue

            raw_col_path = op.get("collectionPath")
            col_path: list[str] = []
            if raw_col_path is not None and raw_col_path != []:
                if not isinstance(raw_col_path, list) or not (1 <= len(raw_col_path) <= 3):
                    _reject(op, "split_attachment_to_item 的 collectionPath 必须为 1-3 级分类数组")
                    continue
                col_path = [str(seg).strip() for seg in raw_col_path if str(seg).strip()]
                if len(col_path) != len(raw_col_path) or col_path[0] not in allowed_top_levels:
                    _reject(op, f"拆分目标分类不在锁定一级分类内：{col_path}")
                    continue

            raw_atts = op.get("attachments")
            if not isinstance(raw_atts, list) or not raw_atts:
                _reject(op, "split_attachment_to_item 的 attachments 必须为非空数组")
                continue

            validated_atts: list[dict[str, str]] = []
            local_att_keys: set[str] = set()
            att_err: str | None = None
            for att_spec in raw_atts:
                if not isinstance(att_spec, dict):
                    att_err = "split_attachment_to_item 的 attachments 项必须为对象"
                    break
                att_key = str(att_spec.get("attachmentKey") or "").strip()
                att = atts_by_key.get(att_key)
                if att is None:
                    att_err = f"未找到待拆分附件：{att_key}"
                    break
                if att.parent_item_id != source_item.item_id:
                    att_err = f"附件 {att_key} 不属于源条目 {source_key}"
                    break
                if (att.content_type or "").lower().startswith("image/") or att.link_mode == 4:
                    att_err = f"禁止拆分笔记内嵌图片或图像附件：{att_key}"
                    break
                if att_key in claimed_attachments or att_key in local_att_keys:
                    att_err = f"附件 {att_key} 已被其他拆分或去重提案占用"
                    break
                new_att_title = str(att_spec.get("newTitle") or "").strip()
                if len(new_att_title) > 160:
                    att_err = f"拆分附件显示名长度超过 160 字符限制（{len(new_att_title)}）"
                    break
                local_att_keys.add(att_key)
                att_out: dict[str, str] = {
                    "attachmentKey": att.key,
                    "oldTitle": att.title,
                }
                if new_att_title:
                    att_out["newTitle"] = new_att_title
                validated_atts.append(att_out)

            if att_err is not None:
                _reject(op, att_err)
                continue

            raw_note_keys = op.get("noteKeys")
            validated_notes: list[str] = []
            local_note_keys: set[str] = set()
            if raw_note_keys is not None:
                if not isinstance(raw_note_keys, list):
                    _reject(op, "split_attachment_to_item 的 noteKeys 必须为数组")
                    continue
                source_note_keys = {n.key for n in source_item.notes}
                note_err: str | None = None
                for raw_nk in raw_note_keys:
                    nk = str(raw_nk or "").strip()
                    if not nk or nk not in source_note_keys:
                        note_err = f"笔记 {nk} 不属于源条目 {source_key}"
                        break
                    if nk in claimed_notes or nk in local_note_keys:
                        note_err = f"笔记 {nk} 已被其他拆分提案占用"
                        break
                    local_note_keys.add(nk)
                    validated_notes.append(nk)
                if note_err is not None:
                    _reject(op, note_err)
                    continue

            claimed_attachments.update(local_att_keys)
            claimed_notes.update(local_note_keys)
            if col_path:
                needed_collections.append((tuple(col_path), "按固定分类树自动补齐目标集合"))
            accepted.append(
                {
                    "type": "split_attachment_to_item",
                    "sourceItemKey": source_item.key,
                    "sourceItemTitle": source_item.title,
                    "newItemType": new_item_type,
                    "newItemTitle": new_item_title,
                    "newItemDate": new_item_date,
                    "newItemPublication": new_item_publication,
                    "newItemExtra": new_item_extra,
                    "newItemCreators": new_item_creators,
                    "collectionPath": col_path,
                    "attachments": validated_atts,
                    "noteKeys": validated_notes,
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )
            continue

        if op_type == "assign_collection":
            item_key = str(op.get("itemKey") or "").strip()
            item = items_by_key.get(item_key)
            if item is None:
                _reject(op, f"未找到对应条目：{item_key}")
                continue
            raw_path = op.get("collectionPath")
            if not isinstance(raw_path, list) or not (1 <= len(raw_path) <= 3):
                _reject(op, "assign_collection 的 collectionPath 必须为 1-3 级分类数组")
                continue
            path = [str(seg).strip() for seg in raw_path if str(seg).strip()]
            if len(path) != len(raw_path) or path[0] not in allowed_top_levels:
                _reject(op, f"目标分类不在锁定一级分类内：{path}")
                continue
            key_path = tuple(path)
            existing_item_paths = {tuple(p) for p in item.collection_paths}
            if key_path in existing_item_paths or (item_key, key_path) in seen_assign:
                continue
            seen_assign.add((item_key, key_path))
            needed_collections.append((key_path, "按固定分类树自动补齐目标集合"))
            accepted.append(
                {
                    "type": "assign_collection",
                    "itemKey": item.key,
                    "itemTitle": item.title,
                    "collectionPath": path,
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )
            continue

        if op_type == "add_tag":
            item_key = str(op.get("itemKey") or "").strip()
            item = items_by_key.get(item_key)
            if item is None:
                _reject(op, f"未找到对应条目：{item_key}")
                continue
            tag = str(op.get("tag") or "").strip()
            if not tag or len(tag) > 64:
                _reject(op, f"标签名称无效：{tag!r}")
                continue
            existing_tags = {t.strip() for t in item.tags}
            if tag in existing_tags or (item_key, tag) in seen_tag:
                continue
            seen_tag.add((item_key, tag))
            accepted.append(
                {
                    "type": "add_tag",
                    "itemKey": item.key,
                    "itemTitle": item.title,
                    "tag": tag,
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )
            continue

        if op_type == "rename_attachment_title":
            att_key = str(op.get("attachmentKey") or "").strip()
            att = atts_by_key.get(att_key)
            if att is None:
                _reject(op, f"未找到对应附件：{att_key}")
                continue
            if (att.content_type or "").lower().startswith("image/") or att.link_mode == 4:
                _reject(op, f"禁止重命名笔记内嵌图片附件：{att_key}")
                continue
            new_title = str(op.get("newTitle") or "").strip()
            if not new_title:
                _reject(op, "rename_attachment_title 的 newTitle 不能为空")
                continue
            if len(new_title) > 160:
                _reject(op, f"附件显示名长度超过 160 字符限制（{len(new_title)}）")
                continue
            if new_title == att.title.strip():
                continue
            if att_key in seen_rename:
                continue
            seen_rename.add(att_key)
            parent_item = next((it for it in snapshot.items if it.item_id == att.parent_item_id), None)
            accepted.append(
                {
                    "type": "rename_attachment_title",
                    "attachmentKey": att.key,
                    "itemKey": parent_item.key if parent_item else "",
                    "itemTitle": parent_item.title if parent_item else "",
                    "oldTitle": att.title,
                    "newTitle": new_title,
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )
            continue

        if op_type == "trash_duplicate_attachment":
            att_key = str(op.get("attachmentKey") or "").strip()
            att = atts_by_key.get(att_key)
            if att is None:
                _reject(op, f"未找到待去重附件：{att_key}")
                continue
            if (att.content_type or "").lower().startswith("image/") or att.link_mode == 4:
                _reject(op, f"禁止将笔记内嵌图片或图像附件移入回收站：{att_key}")
                continue
            if att_key in claimed_attachments:
                _reject(op, f"附件 {att_key} 已被其他拆分或去重提案占用")
                continue
            claimed_attachments.add(att_key)
            parent_item = next((it for it in snapshot.items if it.item_id == att.parent_item_id), None)
            accepted.append(
                {
                    "type": "trash_duplicate_attachment",
                    "attachmentKey": att.key,
                    "itemKey": parent_item.key if parent_item else "",
                    "itemTitle": parent_item.title if parent_item else "",
                    "oldTitle": att.title,
                    "duplicateOfItemKey": str(op.get("duplicateOfItemKey") or "").strip(),
                    "duplicateOfTitle": str(op.get("duplicateOfTitle") or "").strip(),
                    "reason": reason,
                    "checkedByDefault": checked,
                }
            )

    # 为所有 assign_collection 与 split_attachment_to_item 自动补齐前置 create_collection（深度 1->2->3）
    auto_creates: list[dict[str, Any]] = []
    for path_tuple, col_reason in needed_collections:
        for depth in range(1, len(path_tuple) + 1):
            sub = path_tuple[:depth]
            if sub not in existing_collection_paths and sub not in seen_create:
                seen_create.add(sub)
                auto_creates.append(
                    {
                        "type": "create_collection",
                        "path": list(sub),
                        "reason": col_reason,
                        "checkedByDefault": True,
                    }
                )

    combined = auto_creates + accepted
    # 排序：create_collection（深度 1->2->3）-> split_attachment_to_item -> assign_collection -> add_tag -> rename_attachment_title -> trash_duplicate_attachment
    type_order = {
        "create_collection": 0,
        "split_attachment_to_item": 1,
        "assign_collection": 2,
        "add_tag": 3,
        "rename_attachment_title": 4,
        "trash_duplicate_attachment": 5,
    }
    combined.sort(
        key=lambda o: (
            type_order.get(o["type"], 9),
            len(o.get("path") or []) if o["type"] == "create_collection" else 0,
            str(o.get("sourceItemKey") or o.get("itemKey") or o.get("attachmentKey") or ""),
            str(o.get("newItemTitle") or o.get("tag") or o.get("path") or o.get("collectionPath") or ""),
        )
    )
    for idx, op in enumerate(combined, start=1):
        op["opId"] = f"op-{idx:03d}"

    return combined, rejected


def generate_zotero_ops(
    snapshot: ZoteroSnapshot,
    delta: DeltaResult,
    health: HealthReport,
    taxonomy: dict[str, Any],
    *,
    batch_id: str,
    generated_at: str,
    llm_client: ACPBatchClient | None = None,
    existing_pending_ops: list[dict[str, Any]] | None = None,
    degradation_flags: list[str] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], list[str]]:
    """生成经过白名单校验的 pending-zotero-ops.json 负载（自动合并未应用的旧提案）。"""
    raw_ops: list[dict[str, Any]] = []
    if existing_pending_ops:
        for prev_op in existing_pending_ops:
            if isinstance(prev_op, dict):
                raw_ops.append(dict(prev_op))
    warnings: list[str] = []

    target_items = [
        item
        for item in snapshot.items
        if item.item_id in delta.changed_item_ids or not item.collection_ids
    ]

    uncertain_items: list[ZoteroItem] = []
    garbled_atts: list[tuple[ZoteroItem, ZoteroAttachment]] = []
    enable_status_tags = bool(taxonomy.get("enableStatusTags", True))
    enable_topic_tags = bool(taxonomy.get("enableTopicTags", True))

    for item in target_items:
        # 1. 确定性状态标签（按 taxonomy 开关控制）
        if enable_status_tags:
            for st_tag in _compute_status_tags(item, taxonomy):
                raw_ops.append(
                    {
                        "type": "add_tag",
                        "itemKey": item.key,
                        "tag": st_tag,
                        "reason": "根据附件与笔记状态自动标记",
                        "checkedByDefault": True,
                    }
                )

        # 2. 确定性分类与主题标签
        rule = _match_deterministic_rule(item, taxonomy)
        if rule is not None:
            col_path = rule.get("collectionPath")
            if isinstance(col_path, list) and col_path:
                raw_ops.append(
                    {
                        "type": "assign_collection",
                        "itemKey": item.key,
                        "collectionPath": list(col_path),
                        "reason": f"命中规则「{rule.get('name', '固定分类')}」",
                        "checkedByDefault": True,
                    }
                )
            if enable_topic_tags:
                for topic_tag in rule.get("tags") or []:
                    raw_ops.append(
                        {
                            "type": "add_tag",
                            "itemKey": item.key,
                            "tag": str(topic_tag),
                            "reason": f"命中规则「{rule.get('name', '固定分类')}」主题标签",
                            "checkedByDefault": True,
                        }
                    )
        elif not item.collection_ids:
            uncertain_items.append(item)

        # 3. 确定性乱码附件显示名清理
        for att in item.attachments:
            suggestion = _suggest_deterministic_attachment_title(item, att)
            if suggestion is not None:
                new_title, why = suggestion
                raw_ops.append(
                    {
                        "type": "rename_attachment_title",
                        "attachmentKey": att.key,
                        "newTitle": new_title,
                        "reason": why,
                        "checkedByDefault": True,
                    }
                )
            elif _is_garbled_attachment_candidate(att):
                garbled_atts.append((item, att))

    # 4. 对未确定分类的条目或待规范附件交由 LLM 补充建议
    if llm_client is not None and (uncertain_items or garbled_atts):
        top_cats = taxonomy.get("topLevelCategories") or {}
        system_prompt = (
            "你是 Zotero 文献库整理助手。请根据给定的固定分类树为未归类文献提出整理建议，"
            "使用平实具体的中文，只返回严格合法的 JSON 对象。"
            "严禁创建新的顶级分类，严禁输出删除、拆分或改磁盘文件名操作。"
        )
        payload_for_llm = {
            "lockedTaxonomy": top_cats,
            "thirdLevelTypes": taxonomy.get("thirdLevelTypes") or {},
            "unclassifiedItems": [
                {
                    "itemKey": it.key,
                    "title": it.title,
                    "itemType": it.item_type,
                    "publication": it.publication_title,
                    "existingTags": it.tags,
                    "pdfNames": [a.title for a in it.attachments if is_pdf_attachment(a)][:5],
                }
                for it in uncertain_items
            ],
            "garbledAttachments": [
                {
                    "itemKey": it.key,
                    "itemTitle": it.title,
                    "attachmentKey": att.key,
                    "oldTitle": att.title,
                    "path": att.path,
                }
                for it, att in garbled_atts
            ],
            "outputSchema": {
                "ops": [
                    {
                        "type": "assign_collection | add_tag | rename_attachment_title"
                        if enable_topic_tags
                        else "assign_collection | rename_attachment_title",
                        "itemKey": "条目Key",
                        "collectionPath": ["一级分类", "二级分类", "三级类型"],
                        "tag": "主题标签（2-8字）",
                        "attachmentKey": "附件Key（仅 rename_attachment_title 需要）",
                        "newTitle": "规范后的显示名（仅 rename_attachment_title 需要）",
                        "reason": "简短原因",
                    }
                ]
            },
        }
        tag_instruction = (
            "1. 每个未归类条目给出 1 条 `assign_collection`（一级分类必须在 lockedTaxonomy 中，支持 1-3 级）和 1-3 条 `add_tag`；\n"
            if enable_topic_tags
            else "1. 每个未归类条目给出 1 条 `assign_collection`（一级分类必须在 lockedTaxonomy 中，支持 1-3 级），当前停用自动标签不要输出 `add_tag`；\n"
        )
        user_prompt = (
            "请为以下待整理条目和乱码附件生成提案 JSON，格式为 `{\"ops\": [...]}`。\n"
            "要求：\n"
            + tag_instruction
            + "2. 对 garbledAttachments 给出更易读的 `rename_attachment_title`；\n"
            "3. 仅返回 JSON 对象。\n\n"
            + _json_compact(payload_for_llm)
        )

        def _validate_llm_ops(data: Any) -> None:
            if not isinstance(data, dict) or not isinstance(data.get("ops"), list):
                raise ValueError("返回 JSON 必须包含 ops 数组")

        try:
            llm_result = llm_client.complete_json(system_prompt, user_prompt, validator=_validate_llm_ops)
            for llm_op in llm_result.get("ops") or []:
                if not enable_topic_tags and isinstance(llm_op, dict) and llm_op.get("type") == "add_tag":
                    continue
                raw_ops.append(llm_op)
        except ACPBatchError as exc:
            msg = f"Zotero 提案 LLM 补充失败，已使用确定性规则降级输出：{exc}"
            warnings.append(msg)
            if degradation_flags is not None:
                degradation_flags.append("zotero_ops")

    # 先按白名单初筛合法的 assign_collection，避免 LLM 返回非法一级分类时导致条目漏分
    prelim_valid, _ = validate_and_filter_ops(raw_ops, snapshot, taxonomy)
    assigned_keys = {
        str(op.get("itemKey") or "")
        for op in prelim_valid
        if op.get("type") == "assign_collection"
    }
    allowed_tops = list((taxonomy.get("topLevelCategories") or {}).keys())
    for item in uncertain_items:
        if item.key not in assigned_keys:
            if item.item_type == "book":
                fallback_path = ["01-学习"] if "01-学习" in allowed_tops else ([allowed_tops[0]] if allowed_tops else ["01-学习"])
            else:
                fallback_path = ["02-调研"] if "02-调研" in allowed_tops else ([allowed_tops[0]] if allowed_tops else ["02-调研"])
            raw_ops.append(
                {
                    "type": "assign_collection",
                    "itemKey": item.key,
                    "collectionPath": fallback_path,
                    "reason": "未命中关键词规则，先归入默认分类待审",
                    "checkedByDefault": False,
                }
            )

    accepted_ops, rejected_ops = validate_and_filter_ops(raw_ops, snapshot, taxonomy)
    if rejected_ops:
        warnings.append(f"提案白名单拦截了 {len(rejected_ops)} 条不符合规范的操作。")

    document = {
        "schemaVersion": 1,
        "batchId": batch_id,
        "generatedAt": generated_at,
        "mode": delta.mode,
        "healthSummary": health.to_summary_dict(),
        "ops": accepted_ops,
    }
    return document, rejected_ops, warnings


def _json_compact(obj: Any) -> str:
    import json

    return json.dumps(obj, ensure_ascii=False, indent=2)


def _derive_slug(item: ZoteroItem, taxonomy: dict[str, Any], used_slugs: set[str]) -> str:
    slug_map = taxonomy.get("slugMap") or {}
    candidate = str(slug_map.get(item.title.strip()) or "").strip()
    if not candidate:
        rule = _match_deterministic_rule(item, taxonomy)
        if rule and rule.get("slug"):
            candidate = str(rule["slug"]).strip()
    if not candidate:
        tokens = [t.lower() for t in _ASCII_TOKEN_RE.findall(item.title)]
        # 过滤过短的停用词以保持英文 kebab-case 简洁
        stop = {"a", "an", "the", "of", "for", "with", "in", "on", "to", "and", "by", "from"}
        filtered = [t for t in tokens if len(t) > 1 and t not in stop][:6]
        if filtered:
            candidate = "-".join(filtered)
        else:
            candidate = f"zotero-note-{item.key.lower()}"

    candidate = re.sub(r"[^a-z0-9-]+", "-", candidate.lower()).strip("-")
    if not candidate:
        candidate = f"zotero-note-{item.key.lower()}"
    base = candidate[:64].rstrip("-")
    slug = base
    suffix = 2
    while slug in used_slugs:
        slug = f"{base}-{suffix}"
        suffix += 1
    used_slugs.add(slug)
    return slug


def _copy_note_images_for_slug(
    notes: list[ZoteroNote],
    assets_dir: pathlib.Path,
    slug: str,
) -> tuple[dict[str, str], list[pathlib.Path]]:
    """将笔记引用的截图复制到 assets/<slug>/ 并返回 attachment_key -> ./assets/<slug>/... 映射。"""
    key_to_url: dict[str, str] = {}
    copied_files: list[pathlib.Path] = []
    used_names: set[str] = set()

    for note in notes:
        for ref in note.images:
            if not ref.attachment_key or ref.attachment_key in key_to_url:
                continue
            if not is_safe_attachment_key(ref.attachment_key):
                continue
            if ref.source_path is None or not ref.source_path.is_file():
                continue
            ext = ref.source_path.suffix.lower()
            if ext not in IMAGE_EXTENSIONS:
                continue
            target_dir = (assets_dir / slug).resolve()
            target_dir.mkdir(parents=True, exist_ok=True)
            safe_key = _safe_filename(ref.attachment_key.lower(), fallback="att")
            stem = _safe_filename(ref.source_path.stem, fallback="figure")
            # Zotero 截图常统一叫 image.png，带上附件 key 前缀避免多张图互相覆盖
            filename = f"{safe_key}-{stem}{ext}"
            counter = 2
            while filename.lower() in used_names:
                filename = f"{safe_key}-{stem}-{counter}{ext}"
                counter += 1
            used_names.add(filename.lower())

            dst = (target_dir / filename).resolve()
            if not dst.is_relative_to(target_dir):
                continue
            shutil.copy2(ref.source_path, dst)
            copied_files.append(dst)
            key_to_url[ref.attachment_key] = f"./assets/{slug}/{filename}"

    return key_to_url, copied_files


def _build_deterministic_blog_body(
    item: ZoteroItem,
    rewritten_notes: list[tuple[str, str]],
    annotations: list[Any],
    degraded_reason: str | None = None,
) -> str:
    sections: list[str] = []
    if degraded_reason:
        sections.append(f"> 说明：本次为确定性原始整理版（{degraded_reason}），公式与截图均已完整保留。")

    meta_lines = [f"- Zotero 条目：`{item.title}`（Key: `{item.key}`）"]
    if item.creators:
        meta_lines.append(f"- 作者：{', '.join(item.creators[:6])}")
    if item.publication_title:
        meta_lines.append(f"- 来源：{item.publication_title}")
    if item.date:
        meta_lines.append(f"- 日期：{item.date}")
    sections.append("## 资料信息\n\n" + "\n".join(meta_lines))

    if rewritten_notes:
        note_blocks: list[str] = ["## 笔记整理"]
        for idx, (note_title, md) in enumerate(rewritten_notes, start=1):
            heading = note_title or f"笔记 {idx}"
            note_blocks.append(f"### {heading}\n\n{md}")
        sections.append("\n\n".join(note_blocks))

    if annotations:
        ann_lines = ["## PDF 关键批注"]
        for ann in annotations[:60]:
            page = f"p.{ann.page_label}" if ann.page_label else "页码未知"
            if ann.text:
                ann_lines.append(f"- [{page}] {ann.text}")
            if ann.comment:
                ann_lines.append(f"  - 批注：{ann.comment}")
        sections.append("\n".join(ann_lines))

    return "\n\n".join(s.strip() for s in sections if s.strip())


def _render_astro_post(
    *,
    title: str,
    description: str,
    category: str,
    author: str,
    pub_date: str,
    tags: list[str],
    body: str,
    slug: str,
) -> str:
    dedup_tags: list[str] = []
    for t in tags:
        clean = str(t).strip()
        if clean and clean not in dedup_tags:
            dedup_tags.append(clean)
    if not dedup_tags:
        dedup_tags = ["学习笔记"]
    tags_yaml = "[" + ", ".join(_yaml_quote(t) for t in dedup_tags[:6]) + "]"
    frontmatter = "\n".join(
        [
            "---",
            "layout: ../../layouts/MarkdownPostLayout.astro",
            f"title: {_yaml_quote(title)}",
            f"description: {_yaml_quote(description)}",
            f"category: {_yaml_quote(category)}",
            f"author: {_yaml_quote(author)}",
            f"pubDate: {pub_date}",
            f"tags: {tags_yaml}",
            "draft: true",
            "---",
        ]
    )
    footer = f"<!-- 审阅通过后可在 <blog-repo> 运行：node scripts/publish-zotero-draft.mjs {slug} -->"
    return f"{frontmatter}\n\n{body.strip()}\n\n{footer}\n"


@dataclasses.dataclass
class GeneratedBlogDraft:
    slug: str
    title: str
    item_key: str
    file_path: pathlib.Path
    copied_images: list[pathlib.Path]
    note_chars: int
    annotation_count: int
    used_llm: bool


def generate_blog_drafts(
    snapshot: ZoteroSnapshot,
    delta: DeltaResult,
    config: WeeklyAutomationConfig,
    taxonomy: dict[str, Any],
    *,
    drafts_dir: pathlib.Path,
    pub_date: str,
    llm_client: ACPBatchClient | None = None,
    degradation_flags: list[str] | None = None,
) -> tuple[list[GeneratedBlogDraft], list[str]]:
    """为达到字数或批注阈值的主题生成带完整 frontmatter 与配图的 Astro 博客草稿。"""
    drafts_dir.mkdir(parents=True, exist_ok=True)
    assets_dir = drafts_dir / "assets"
    results: list[GeneratedBlogDraft] = []
    warnings: list[str] = []
    used_slugs: set[str] = set()

    for item in snapshot.items:
        if item.item_id not in delta.changed_item_ids:
            continue
        study_notes = _study_notes_of(item)
        annotations = _valid_annotations_of(item)
        total_chars = sum(n.effective_chars for n in study_notes)
        if total_chars < config.blog_min_note_chars and len(annotations) < config.blog_min_annotations:
            continue

        slug = _derive_slug(item, taxonomy, used_slugs)
        key_to_url, copied_images = _copy_note_images_for_slug(study_notes, assets_dir, slug)
        rewritten_notes = [
            (n.title, rewrite_note_image_links(n.markdown, key_to_url))
            for n in study_notes
        ]

        rule = _match_deterministic_rule(item, taxonomy)
        default_tags = list(rule.get("tags") or []) if rule else []
        for t in item.tags:
            if not t.startswith("状态/") and t not in default_tags:
                default_tags.append(t)
        if not default_tags:
            default_tags = [config.default_blog_category]

        title = f"{item.title}学习笔记" if not item.title.endswith("笔记") else item.title
        description = f"整理自 Zotero 条目《{item.title}》的阅读笔记与关键批注。"
        body = ""
        used_llm = False

        if llm_client is not None:
            system_prompt = (
                "你是工科技术博客整理助手。请根据用户的 Zotero 原始笔记与批注整理成结构清晰、平实具体的中文技术笔记。"
                "严禁杜撰原文没有的数据或结论；严禁使用空泛口号或营销腔词汇（如赋能、抓手、闭环、破局、范式、痛点）。"
                "必须完整保留所有 LaTeX 公式（$...$ 与 $$...$$）和所有 Markdown 图片链接（./assets/...）。"
                "只返回严格合法的 JSON 对象。"
            )
            notes_joined = "\n\n---\n\n".join(
                f"### {t or '笔记'}\n{m}" for t, m in rewritten_notes
            )[:12000]
            anns_joined = "\n".join(
                f"- [p.{a.page_label or '?'}] {a.text}" + (f"（批注：{a.comment}）" if a.comment else "")
                for a in annotations[:40]
            )[:6000]
            user_prompt = (
                f"请将以下《{item.title}》的笔记与批注整理为 Astro 博客草稿，返回 JSON：\n"
                '{"title": "文章标题", "description": "一句话摘要（30-80字）", '
                '"tags": ["标签1", "标签2"], "body_markdown": "正文 Markdown（不含 frontmatter）"}\n\n'
                f"可用图片路径清单（请在正文中保留）：{list(key_to_url.values())}\n\n"
                f"【原始笔记 Markdown】\n{notes_joined or '（无文字笔记）'}\n\n"
                f"【PDF 批注】\n{anns_joined or '（无批注）'}"
            )

            def _validate_draft_json(data: Any) -> None:
                if not isinstance(data, dict):
                    raise ValueError("草稿返回必须是 JSON 对象")
                if not isinstance(data.get("body_markdown"), str) or len(data["body_markdown"].strip()) < 40:
                    raise ValueError("body_markdown 为空或过短")

            try:
                parsed = llm_client.complete_json(system_prompt, user_prompt, validator=_validate_draft_json)
                title = str(parsed.get("title") or title).strip()
                description = str(parsed.get("description") or description).strip()
                if isinstance(parsed.get("tags"), list) and parsed["tags"]:
                    default_tags = [str(x).strip() for x in parsed["tags"] if str(x).strip()]
                body = str(parsed["body_markdown"]).strip()
                # 兜底检查：确保所有已复制截图路径都在正文中出现，避免模型漏图
                missing_imgs = [url for url in key_to_url.values() if url not in body]
                if missing_imgs:
                    extra = "\n".join(f"![笔记附图]({url})" for url in missing_imgs)
                    body = f"{body}\n\n## 笔记附图补充\n\n{extra}"
                used_llm = True
            except ACPBatchError as exc:
                warnings.append(f"博客草稿《{item.title}》LLM 润色失败，已降级输出确定性整理版：{exc}")
                if degradation_flags is not None:
                    degradation_flags.append(f"blog_draft:{slug}")
                body = _build_deterministic_blog_body(
                    item, rewritten_notes, annotations, degraded_reason="模型调用异常"
                )
        else:
            body = _build_deterministic_blog_body(item, rewritten_notes, annotations)

        md_content = _render_astro_post(
            title=title,
            description=description,
            category=config.default_blog_category,
            author=config.author_name,
            pub_date=pub_date,
            tags=default_tags,
            body=body,
            slug=slug,
        )
        out_path = drafts_dir / f"{slug}.md"
        atomic_write_text(out_path, md_content)
        results.append(
            GeneratedBlogDraft(
                slug=slug,
                title=title,
                item_key=item.key,
                file_path=out_path,
                copied_images=copied_images,
                note_chars=total_chars,
                annotation_count=len(annotations),
                used_llm=used_llm,
            )
        )

    return results, warnings


def _resolve_subject_and_workspace(item: ZoteroItem, taxonomy: dict[str, Any]) -> tuple[str, str]:
    dt_cfg = taxonomy.get("deeptutorWorkspaces") or {}
    fallback_ws = str(dt_cfg.get("defaultFallback") or "General workspace")
    sub_map = dt_cfg.get("subjectToWorkspace") or {}

    # 1. 优先使用条目已有集合二级名
    for path in item.collection_paths:
        if len(path) >= 2 and path[1] in sub_map:
            return path[1], str(sub_map[path[1]])

    # 2. 命中确定性规则
    rule = _match_deterministic_rule(item, taxonomy)
    if rule:
        subj = str(rule.get("subject") or "").strip()
        if subj in sub_map:
            return subj, str(sub_map[subj])
        if subj:
            return subj, subj if subj in (dt_cfg.get("knownWorkspaces") or []) else fallback_ws
        col_path = rule.get("collectionPath") or []
        if len(col_path) >= 2 and col_path[1] in sub_map:
            return col_path[1], str(sub_map[col_path[1]])

    return "综合复习", fallback_ws


def _extract_formulas_from_text(text: str) -> list[str]:
    found: list[str] = []
    for match in _FORMULA_RE.finditer(text or ""):
        expr = match.group(0).strip()
        if expr and expr not in found:
            found.append(expr)
    return found[:12]


@dataclasses.dataclass
class ReviewOutline:
    subject: str
    workspace_display_name: str
    week_id: str
    slug: str
    sync_key: str
    title: str
    summary: str
    user_query: str
    markdown: str
    local_path: pathlib.Path
    item_keys: list[str]
    used_llm: bool


def _build_deterministic_outline(
    subject: str,
    week_id: str,
    items: list[ZoteroItem],
    degraded_reason: str | None = None,
) -> tuple[str, str]:
    headings: list[str] = []
    formulas: list[str] = []
    highlights: list[str] = []
    for it in items:
        for n in _study_notes_of(it):
            for line in n.markdown.splitlines():
                if line.startswith(("# ", "## ", "### ")):
                    h = line.lstrip("# ").strip()
                    if h and h not in headings:
                        headings.append(h)
            for f in _extract_formulas_from_text(n.markdown):
                if f not in formulas:
                    formulas.append(f)
        for ann in _valid_annotations_of(it)[:12]:
            snippet = ann.text or ann.comment
            if snippet and snippet not in highlights:
                highlights.append(f"（{it.title} p.{ann.page_label or '?'}）{snippet}")

    lines: list[str] = [f"# {subject} 复习提纲（{week_id}）", ""]
    if degraded_reason:
        lines.append(f"> 说明：本次为确定性提取版（{degraded_reason}）。")
        lines.append("")
    lines.append("## 涵盖资料")
    for it in items:
        lines.append(f"- {it.title}（笔记 {len(_study_notes_of(it))} 篇，批注 {len(_valid_annotations_of(it))} 条）")
    lines.append("")

    lines.append("## 核心概念梳理")
    if headings:
        for h in headings[:15]:
            lines.append(f"- {h}")
    elif highlights:
        for hl in highlights[:10]:
            lines.append(f"- {hl}")
    else:
        lines.append("- 本周期内新增条目尚未形成细化笔记，建议结合原文目录补齐核心定义。")
    lines.append("")

    lines.append("## 关键公式与物理意义")
    if formulas:
        for expr in formulas[:10]:
            if expr.startswith("$$") or "\n" in expr:
                lines.append("")
                lines.append(expr)
                lines.append("")
            else:
                lines.append(f"- {expr}")
    else:
        lines.append("- 本周对应笔记中未提取到独立 LaTeX 公式，复习时可对照教材推导关键关系式。")
    lines.append("")

    lines.append("## 常见易错点")
    if highlights:
        for hl in highlights[:5]:
            lines.append(f"- 核对关键条件与适用前提：{hl[:120]}")
    else:
        lines.append("- 注意区分器件或工艺参数在不同假设条件下的简化近似。")
    lines.append("")

    lines.append("## 自查问题")
    for idx, it in enumerate(items[:4], start=1):
        lines.append(f"{idx}. 请用自己的话概括《{it.title}》的核心机理、关键参数以及主要限制条件。")
    if len(items) < 3:
        lines.append(f"{len(items) + 1}. 本周记录的概念与上一阶段课程知识点之间有哪些直接联系？")

    summary = f"{week_id} {subject} 复习提纲，涵盖 {len(items)} 项 Zotero 资料的核心概念、公式与自查问题。"
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip() + "\n"
    return body, summary


def generate_deeptutor_outlines(
    snapshot: ZoteroSnapshot,
    delta: DeltaResult,
    taxonomy: dict[str, Any],
    *,
    sync_dir: pathlib.Path,
    week_id: str,
    llm_client: ACPBatchClient | None = None,
    degradation_flags: list[str] | None = None,
) -> tuple[list[ReviewOutline], list[str]]:
    """按学科生成 DeepTutor 复习提纲并落盘本地副本。"""
    grouped: dict[tuple[str, str], list[ZoteroItem]] = {}
    for item in snapshot.items:
        if item.item_id not in delta.changed_item_ids:
            continue
        if not (_study_notes_of(item) or _valid_annotations_of(item)):
            continue
        subject, workspace_name = _resolve_subject_and_workspace(item, taxonomy)
        grouped.setdefault((subject, workspace_name), []).append(item)

    outlines: list[ReviewOutline] = []
    warnings: list[str] = []

    for (subject, workspace_name), items in sorted(grouped.items(), key=lambda kv: kv[0][0]):
        slug_base = _safe_filename(subject, fallback="general")
        sync_key = f"{week_id}:{workspace_name}:{subject}"
        title = f"{week_id} {subject} 每周复习提纲"
        user_query = f"整理 {week_id} Zotero 中「{subject}」相关资料的核心概念、公式物理意义、易错点与自查问题。"
        used_llm = False

        if llm_client is not None:
            system_prompt = (
                "你是工科专业课复习提纲整理助手。请根据输入的 Zotero 笔记与 PDF 批注，"
                "整理出包含「核心概念梳理」「关键公式与物理意义」「常见易错点」「自查问题」四个部分的 Markdown 复习提纲。"
                "语言平实具体，保留全部 LaTeX 公式（$...$ / $$...$$），禁止空话和营销腔词汇。"
                "只返回严格合法的 JSON 对象。"
            )
            material_parts: list[str] = []
            for it in items:
                notes_txt = "\n\n".join(n.markdown for n in _study_notes_of(it))[:5000]
                anns_txt = "\n".join(
                    f"- [p.{a.page_label or '?'}] {a.text} {a.comment}".strip()
                    for a in _valid_annotations_of(it)[:25]
                )[:3000]
                material_parts.append(
                    f"## 资料：{it.title}\n【笔记】\n{notes_txt or '无'}\n【批注】\n{anns_txt or '无'}"
                )
            user_prompt = (
                f"学科：{subject}，周次：{week_id}。\n"
                '请返回 JSON：{"title": "提纲标题", "summary": "一句话概述（30-80字）", "markdown": "完整 Markdown 提纲"}\n\n'
                + "\n\n".join(material_parts)[:15000]
            )

            def _validate_outline(data: Any) -> None:
                if not isinstance(data, dict) or not isinstance(data.get("markdown"), str):
                    raise ValueError("提纲 JSON 缺少 markdown 字段")
                if len(data["markdown"].strip()) < 40:
                    raise ValueError("提纲 markdown 内容过短")

            try:
                parsed = llm_client.complete_json(system_prompt, user_prompt, validator=_validate_outline)
                title = str(parsed.get("title") or title).strip()
                summary = str(parsed.get("summary") or f"{week_id} {subject} 复习提纲").strip()
                markdown = str(parsed["markdown"]).strip() + "\n"
                used_llm = True
            except ACPBatchError as exc:
                warnings.append(f"DeepTutor 学科「{subject}」提纲 LLM 生成失败，已降级为确定性提取：{exc}")
                if degradation_flags is not None:
                    degradation_flags.append(f"deeptutor_outline:{subject}")
                markdown, summary = _build_deterministic_outline(
                    subject, week_id, items, degraded_reason="模型调用异常"
                )
        else:
            markdown, summary = _build_deterministic_outline(subject, week_id, items)

        subject_dir = sync_dir / _safe_filename(subject, fallback="综合复习")
        filename = f"{week_id}-{slug_base}.md"
        local_path = subject_dir / filename
        atomic_write_text(local_path, markdown)

        outlines.append(
            ReviewOutline(
                subject=subject,
                workspace_display_name=workspace_name,
                week_id=week_id,
                slug=slug_base,
                sync_key=sync_key,
                title=title,
                summary=summary,
                user_query=user_query,
                markdown=markdown,
                local_path=local_path,
                item_keys=[it.key for it in items],
                used_llm=used_llm,
            )
        )

    return outlines, warnings


def generate_weekly_summary(
    snapshot: ZoteroSnapshot,
    delta: DeltaResult,
    health: HealthReport,
    blog_drafts: list[GeneratedBlogDraft],
    outlines: list[ReviewOutline],
    pending_ops_count: int,
    *,
    drafts_dir: pathlib.Path,
    week_id: str,
    generated_at: str,
    llm_client: ACPBatchClient | None = None,
    degradation_flags: list[str] | None = None,
) -> tuple[pathlib.Path, pathlib.Path, list[str]]:
    """生成每周总结与下周学习规划（weekly-YYYY-WXX.md + latest-weekly-summary.md）。"""
    warnings: list[str] = []
    changed_items = [it for it in snapshot.items if it.item_id in delta.changed_item_ids]

    # 筛出待整理或仅有批注未成文的条目用于下周规划
    unread_or_pending: list[ZoteroItem] = []
    for it in snapshot.items:
        notes = _study_notes_of(it)
        anns = _valid_annotations_of(it)
        if not notes and not anns:
            unread_or_pending.append(it)
        elif not notes and anns:
            unread_or_pending.append(it)

    key_takeaways_md = ""
    next_week_plan_md = ""

    if llm_client is not None and changed_items:
        system_prompt = (
            "你是工科科研与课程学习周报助手。请基于本周 Zotero 变动条目、笔记和体检数据，"
            "写出精炼、平实的中文学习收获汇总和可执行的下周学习规划。"
            "禁止空话和营销腔词汇（如赋能、抓手、闭环、破局、范式、实证、痛点、对齐）。只返回 JSON 对象。"
        )
        summary_input = {
            "weekId": week_id,
            "changedItems": [
                {
                    "title": it.title,
                    "notesCount": len(_study_notes_of(it)),
                    "annotationsCount": len(_valid_annotations_of(it)),
                    "noteExcerpt": "\n".join(n.markdown[:400] for n in _study_notes_of(it)[:2])[:800],
                }
                for it in changed_items[:15]
            ],
            "pendingStudyItems": [
                {
                    "title": it.title,
                    "hasAnnotations": bool(_valid_annotations_of(it)),
                    "hasNotes": bool(_study_notes_of(it)),
                }
                for it in unread_or_pending[:10]
            ],
            "health": health.to_summary_dict(),
        }
        user_prompt = (
            '请返回 JSON：{"key_takeaways": ["要点1", "要点2"], "next_week_plan": ["下周具体计划1", "下周具体计划2"]}\n\n'
            + _json_compact(summary_input)
        )

        def _validate_summary_json(data: Any) -> None:
            if not isinstance(data, dict):
                raise ValueError("周报 JSON 必须是对象")
            if not isinstance(data.get("key_takeaways"), list) or not isinstance(data.get("next_week_plan"), list):
                raise ValueError("周报 JSON 缺少 key_takeaways 或 next_week_plan 数组")

        try:
            parsed = llm_client.complete_json(system_prompt, user_prompt, validator=_validate_summary_json)
            takeaways = [str(x).strip() for x in parsed["key_takeaways"] if str(x).strip()]
            plans = [str(x).strip() for x in parsed["next_week_plan"] if str(x).strip()]
            if takeaways:
                key_takeaways_md = "\n".join(f"- {t}" for t in takeaways)
            if plans:
                next_week_plan_md = "\n".join(f"- {p}" for p in plans)
        except ACPBatchError as exc:
            warnings.append(f"每周总结 LLM 提炼失败，已改用确定性汇总：{exc}")
            if degradation_flags is not None:
                degradation_flags.append("weekly_summary")

    if not key_takeaways_md:
        if changed_items:
            takeaway_lines = [
                f"- 《{it.title}》：累计笔记 {len(_study_notes_of(it))} 篇（{sum(n.effective_chars for n in _study_notes_of(it))} 字），PDF 批注 {len(_valid_annotations_of(it))} 条。"
                for it in changed_items[:12]
            ]
            key_takeaways_md = "\n".join(takeaway_lines)
        else:
            key_takeaways_md = "- 本统计周期内 Zotero 库无新增或修改的文献、笔记与批注。"

    if not next_week_plan_md:
        plan_lines: list[str] = []
        if pending_ops_count > 0:
            plan_lines.append(f"- 在 Zotero 侧边栏审核并确认本周生成的 {pending_ops_count} 条整理提案。")
        if blog_drafts:
            plan_lines.append(f"- 复核 {len(blog_drafts)} 篇待审博客草稿，确认公式与配图后按需发布。")
        for it in unread_or_pending[:5]:
            if _valid_annotations_of(it) and not _study_notes_of(it):
                plan_lines.append(f"- 将《{it.title}》已有的 {len(_valid_annotations_of(it))} 条 PDF 批注整理成结构化笔记。")
            else:
                plan_lines.append(f"- 通读《{it.title}》并补充核心公式或关键结论摘录。")
        if health.pending_translated_cache_files:
            plan_lines.append(
                f"- 清理或导入 `pdf2zh/server/translated/` 中残留的 {len(health.pending_translated_cache_files)} 个译文文件。"
            )
        if not plan_lines:
            plan_lines.append("- 继续按课程与论文阅读节奏记录笔记，保持每周归档。")
        next_week_plan_md = "\n".join(plan_lines)

    lines: list[str] = [
        f"# Zotero 每周学习总结与下周规划（{week_id}）",
        "",
        f"- 生成时间：{generated_at}",
        f"- 运行模式：`{delta.mode}`",
        "",
        "## 一、本周文献与笔记增量",
        "",
        f"- 变动条目数：{health.weekly_new_or_changed_items}",
        f"- 新增/更新笔记数：{health.weekly_new_or_changed_notes}",
        f"- 新增/更新 PDF 批注数：{health.weekly_new_or_changed_annotations}",
        "",
        "## 二、关键学习收获",
        "",
        key_takeaways_md,
        "",
        "## 三、Zotero 文献库体检结果",
        "",
        f"- 库内常规条目总数：{health.total_items}",
        f"- 未归类条目数：{len(health.unclassified_items)}",
        f"- 疑似缺少中文译文条目数：{len(health.missing_translation_candidates)}",
        f"- 疑似缺少 OCR 文字层条目数：{len(health.missing_ocr_candidates)}",
        f"- `pdf2zh/server/translated/` 残留文件数：{len(health.pending_translated_cache_files)}",
        f"- 本次待确认 Zotero 整理提案数：{pending_ops_count}",
    ]

    if health.missing_translation_candidates:
        lines.append("")
        lines.append("### 缺少中文译文候选条目")
        for row in health.missing_translation_candidates[:10]:
            lines.append(f"- {row['title']} (`{row['itemKey']}`)")

    if health.missing_ocr_candidates:
        lines.append("")
        lines.append("### 疑似缺少 OCR 文字层候选条目")
        for row in health.missing_ocr_candidates[:10]:
            lines.append(f"- {row['title']} / {row.get('attachmentTitle', '')} (`{row['itemKey']}`)")

    if health.pending_translated_cache_files:
        lines.append("")
        lines.append("### 翻译缓存目录残留文件")
        for f in health.pending_translated_cache_files[:10]:
            lines.append(f"- `{f['name']}` ({f['sizeBytes']} bytes)")

    lines.extend(["", "## 四、待审博客草稿与 DeepTutor 同步清单", ""])
    if blog_drafts:
        lines.append("### 博客草稿")
        for d in blog_drafts:
            lines.append(
                f"- `{d.slug}.md`：《{d.title}》（笔记 {d.note_chars} 字，批注 {d.annotation_count} 条，配图 {len(d.copied_images)} 张）"
            )
    else:
        lines.append("- 本周期内没有达到生成阈值的新增博客草稿。")

    if outlines:
        lines.append("")
        lines.append("### DeepTutor 学科复习提纲")
        for o in outlines:
            lines.append(f"- **{o.subject}**（工作区：`{o.workspace_display_name}`）：`{o.local_path.name}`")

    lines.extend(["", "## 五、下周学习规划", "", next_week_plan_md, ""])

    content = "\n".join(lines)
    weekly_path = drafts_dir / f"weekly-{week_id}.md"
    latest_path = drafts_dir / "latest-weekly-summary.md"
    atomic_write_text(weekly_path, content)
    atomic_write_text(latest_path, content)
    return weekly_path, latest_path, warnings


def current_week_id(now: datetime | None = None) -> str:
    dt = now or datetime.now().astimezone()
    iso_year, iso_week, _ = dt.isocalendar()
    return f"{iso_year}-W{iso_week:02d}"
