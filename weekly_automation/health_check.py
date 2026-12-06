"""Zotero 文献库体检与每周增量统计。"""

from __future__ import annotations

import dataclasses
import pathlib
import re
from typing import Any

from .zotero_reader import ZoteroAttachment, ZoteroItem, ZoteroSnapshot

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")

TRANSLATED_PATTERNS = (
    "中文译文",
    "中英对照",
    "中英整页对照",
    "（译文）",
    "（中英对照）",
    ".zh-cn.",
    ".compare.pdf",
    ".crop-compare.pdf",
    ".mono.pdf",
    "openai-compare",
    "openai-crop-compare",
    "babeldoc",
    "译文",
)

OCR_PATTERNS = (
    "ocr-",
    "_ocr",
    "-ocr",
    "ocr文字",
    "ocr 版",
    "ocr版",
    "（ocr）",
    "文字层",
)


def is_pdf_attachment(att: ZoteroAttachment) -> bool:
    if (att.content_type or "").lower() == "application/pdf":
        return True
    return (att.path or "").lower().endswith(".pdf") or (att.title or "").lower().endswith(".pdf")


def is_translated_attachment(att: ZoteroAttachment) -> bool:
    if not is_pdf_attachment(att):
        return False
    combined = f"{att.title} {att.path}".lower()
    return any(pat in combined for pat in TRANSLATED_PATTERNS)


def is_ocr_attachment(att: ZoteroAttachment) -> bool:
    if not is_pdf_attachment(att):
        return False
    combined = f"{att.title} {att.path}".lower()
    return any(pat in combined for pat in OCR_PATTERNS)


def pdf_has_embedded_text_layer(pdf_path: pathlib.Path, max_scan_bytes: int = 8 * 1024 * 1024) -> bool | None:
    """用纯标准库启发式检测 PDF 是否含字体/文字层（无法读取时返回 None）。"""
    if not pdf_path.is_file():
        return None
    try:
        scanned = 0
        with pdf_path.open("rb") as fh:
            if not fh.read(5).startswith(b"%PDF-"):
                return None
            fh.seek(0)
            overlap = b""
            while scanned < max_scan_bytes:
                chunk = fh.read(256 * 1024)
                if not chunk:
                    break
                scanned += len(chunk)
                buf = overlap + chunk
                if b"/Font" in buf or b"/ToUnicode" in buf or b"/Subtype /Type0" in buf:
                    return True
                overlap = buf[-32:]
        return False
    except OSError:
        return None


def _is_likely_english_item(item: ZoteroItem) -> bool:
    if _CJK_RE.search(item.title):
        return False
    pdfs = [a for a in item.attachments if is_pdf_attachment(a) and not is_translated_attachment(a)]
    if not pdfs:
        return False
    # 过滤 Zotero 中文界面自动生成的「Author 等 - Title.pdf」中的单个「等」字
    for att in pdfs:
        cleaned_path = re.sub(r"\s*等\s*-", " et al -", att.path)
        cleaned_title = re.sub(r"\s*等\s*-", " et al -", att.title)
        if len(_CJK_RE.findall(cleaned_path)) >= 2 or len(_CJK_RE.findall(cleaned_title)) >= 2:
            return False
    return True


def _is_manual_item(item: ZoteroItem) -> bool:
    lower = item.title.lower()
    return any(k in lower for k in ("manual", "guide", "datasheet", "handbook", "手册"))


@dataclasses.dataclass
class HealthReport:
    total_items: int
    unclassified_items: list[dict[str, str]]
    missing_ocr_candidates: list[dict[str, str]]
    missing_translation_candidates: list[dict[str, str]]
    pending_translated_cache_files: list[dict[str, Any]]
    weekly_new_or_changed_items: int
    weekly_new_or_changed_notes: int
    weekly_new_or_changed_annotations: int

    def to_summary_dict(self) -> dict[str, int]:
        return {
            "totalItems": self.total_items,
            "unclassifiedItems": len(self.unclassified_items),
            "missingOcrCandidates": len(self.missing_ocr_candidates),
            "missingTranslationCandidates": len(self.missing_translation_candidates),
            "pendingTranslatedCacheFiles": len(self.pending_translated_cache_files),
        }

    def to_detail_dict(self) -> dict[str, Any]:
        return {
            **self.to_summary_dict(),
            "weeklyChangedItems": self.weekly_new_or_changed_items,
            "weeklyChangedNotes": self.weekly_new_or_changed_notes,
            "weeklyChangedAnnotations": self.weekly_new_or_changed_annotations,
            "unclassifiedList": self.unclassified_items,
            "missingOcrList": self.missing_ocr_candidates,
            "missingTranslationList": self.missing_translation_candidates,
            "translatedCacheFiles": self.pending_translated_cache_files,
        }


def run_health_check(
    snapshot: ZoteroSnapshot,
    translated_cache_dir: pathlib.Path | None = None,
    *,
    changed_item_ids: set[int] | None = None,
    changed_note_ids: set[int] | None = None,
    changed_annotation_ids: set[int] | None = None,
) -> HealthReport:
    """对 Zotero 快照执行只读体检并汇总统计。"""
    unclassified: list[dict[str, str]] = []
    missing_ocr: list[dict[str, str]] = []
    missing_translation: list[dict[str, str]] = []

    for item in snapshot.items:
        if not item.collection_ids:
            unclassified.append({"itemKey": item.key, "title": item.title})

        pdfs = [a for a in item.attachments if is_pdf_attachment(a)]
        has_translated = any(is_translated_attachment(a) for a in pdfs)
        has_ocr = any(is_ocr_attachment(a) for a in pdfs)

        if pdfs and not has_translated and _is_likely_english_item(item) and not _is_manual_item(item):
            missing_translation.append({"itemKey": item.key, "title": item.title})

        if pdfs and not has_ocr:
            # 抽检条目下原始 PDF 是否疑似缺少文字层
            for att in pdfs:
                if is_translated_attachment(att):
                    continue
                if att.resolved_path is not None:
                    has_text = pdf_has_embedded_text_layer(att.resolved_path)
                    if has_text is False:
                        missing_ocr.append(
                            {
                                "itemKey": item.key,
                                "title": item.title,
                                "attachmentKey": att.key,
                                "attachmentTitle": att.title,
                            }
                        )
                        break

    cache_files: list[dict[str, Any]] = []
    if translated_cache_dir is not None and translated_cache_dir.is_dir():
        for p in sorted(translated_cache_dir.iterdir(), key=lambda f: f.name.lower()):
            if p.is_file():
                try:
                    size = p.stat().st_size
                except OSError:
                    size = 0
                cache_files.append({"name": p.name, "sizeBytes": size, "path": str(p)})

    return HealthReport(
        total_items=len(snapshot.items),
        unclassified_items=unclassified,
        missing_ocr_candidates=missing_ocr,
        missing_translation_candidates=missing_translation,
        pending_translated_cache_files=cache_files,
        weekly_new_or_changed_items=len(changed_item_ids or set()),
        weekly_new_or_changed_notes=len(changed_note_ids or set()),
        weekly_new_or_changed_annotations=len(changed_annotation_ids or set()),
    )
