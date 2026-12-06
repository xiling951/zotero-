"""Unit tests for weekly_automation pipeline and DeepTutor offline notebook sync."""

from __future__ import annotations

from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import pathlib
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
EXAMPLE_TAXONOMY = REPO_ROOT / "weekly_automation" / "taxonomy.json.example"
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from weekly_automation.acp_client import (
    ACPBatchClient,
    ACPBatchError,
    cleanup_old_conversations,
    extract_json_payload,
    select_preferred_model,
)
from weekly_automation.cli import main as cli_main, run_pipeline
from weekly_automation.config import WeeklyAutomationConfig, load_taxonomy, resolve_default_taxonomy_file
from weekly_automation.deeptutor_sync import sync_outlines_to_deeptutor
from weekly_automation.generators import (
    ReviewOutline,
    _build_deterministic_outline,
    _truncate_title_word_safe,
    generate_blog_drafts,
    generate_zotero_ops,
    validate_and_filter_ops,
)
from weekly_automation.health_check import run_health_check
from weekly_automation.note_parser import (
    html_note_to_markdown,
    resolve_attachment_image_path,
    rewrite_note_image_links,
)
from weekly_automation.notifier import notify_zotero_pending_ops
from weekly_automation.state import compute_delta, load_state, save_state_atomic
from weekly_automation.zotero_reader import _resolve_storage_file, read_zotero_snapshot

# 1x1 valid PNG bytes
TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)

MOCK_WEEKLY_ACP_SCRIPT = r'''
import json
import sys

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

mode = sys.argv[1]
prompt_count = 0

def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1}})
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": "sid-weekly-1",
                "models": {
                    "currentModelId": "default-fallback-model",
                    "availableModels": [
                        {"modelId": "default-fallback-model", "name": "Default"},
                        {"modelId": "gemini-4-carbon-low", "name": "Carbon Low"},
                    ],
                },
            },
        })
    elif method == "session/set_model":
        if mode == "fail_set_model" and params.get("modelId") != "default-fallback-model":
            send({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "set_model unsupported model"},
            })
        else:
            send({"jsonrpc": "2.0", "id": req_id, "result": {}})
    elif method == "session/close":
        send({"jsonrpc": "2.0", "id": req_id, "result": {}})
    elif method == "session/prompt":
        prompt_count += 1
        sid = params.get("sessionId")
        if mode == "hang":
            import time
            time.sleep(30)
            continue
        if mode == "retry_once" and prompt_count == 1:
            reply = "这里不是合法 JSON"
        else:
            reply = "```json\n{\"status\": \"ok\", \"attempt\": " + str(prompt_count) + "}\n```"
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": reply},
                },
            },
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
'''


def _create_synthetic_zotero_db(base_dir: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path]:
    """Create a realistic synthetic Zotero SQLite DB (in WAL mode) + storage directory."""
    lib_dir = base_dir / "library"
    storage_dir = lib_dir / "storage"
    lib_dir.mkdir(parents=True, exist_ok=True)
    storage_dir.mkdir(parents=True, exist_ok=True)

    db_path = lib_dir / "zotero.sqlite"
    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL;")
    cur.executescript(
        """
        CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
        CREATE TABLE items (
            itemID INTEGER PRIMARY KEY,
            itemTypeID INTEGER,
            dateAdded TEXT,
            dateModified TEXT,
            key TEXT
        );
        CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY, dateDeleted TEXT);
        CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
        CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
        CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
        CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER);
        CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
        CREATE TABLE collections (
            collectionID INTEGER PRIMARY KEY,
            collectionName TEXT,
            parentCollectionID INTEGER,
            key TEXT
        );
        CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER, orderIndex INTEGER);
        CREATE TABLE itemAttachments (
            itemID INTEGER PRIMARY KEY,
            parentItemID INTEGER,
            linkMode INTEGER,
            contentType TEXT,
            path TEXT
        );
        CREATE TABLE itemNotes (
            itemID INTEGER PRIMARY KEY,
            parentItemID INTEGER,
            note TEXT,
            title TEXT
        );
        CREATE TABLE itemAnnotations (
            itemID INTEGER PRIMARY KEY,
            parentItemID INTEGER,
            type INTEGER,
            text TEXT,
            comment TEXT,
            color TEXT,
            pageLabel TEXT,
            sortIndex TEXT
        );
        """
    )

    cur.executemany(
        "INSERT INTO itemTypes VALUES (?, ?)",
        [
            (1, "annotation"),
            (3, "attachment"),
            (7, "book"),
            (22, "journalArticle"),
            (28, "note"),
        ],
    )
    cur.executemany(
        "INSERT INTO fields VALUES (?, ?)",
        [(1, "title"), (2, "date"), (3, "publicationTitle"), (4, "DOI")],
    )

    val_id = 1

    def set_field(item_id: int, field_id: int, value: str) -> None:
        nonlocal val_id
        cur.execute("INSERT INTO itemDataValues VALUES (?, ?)", (val_id, value))
        cur.execute("INSERT INTO itemData VALUES (?, ?, ?)", (item_id, field_id, val_id))
        val_id += 1

    # Existing collection: 01-学习 / 01-课程示例A / 01-教材
    cur.executemany(
        "INSERT INTO collections VALUES (?, ?, ?, ?)",
        [
            (1, "01-学习", None, "COLROOT1"),
            (2, "01-课程示例A", 1, "COLSUB01"),
            (3, "01-教材", 2, "COLTYP01"),
        ],
    )

    # Regular items:
    # 101: 课程示例A (book, already classified, has long note with math + image, has OCR pdf)
    # 102: MOSFET Scaling Paper (journalArticle, unclassified, English PDF missing translation, 6 annotations)
    # 103: Deleted item (must be ignored)
    # 104: Unclassified scanned paper (PDF without /Font -> missing OCR candidate, garbled attachment title)
    cur.executemany(
        "INSERT INTO items VALUES (?, ?, ?, ?, ?)",
        [
            (101, 7, "2026-11-01 08:00:00", "2026-12-02 10:00:00", "ITEMDIC1"),
            (102, 22, "2026-11-10 08:00:00", "2026-12-03 10:00:00", "ITEMMOS2"),
            (103, 22, "2026-11-12 08:00:00", "2026-12-03 11:00:00", "ITEMDEL3"),
            (104, 22, "2026-10-01 08:00:00", "2026-10-02 08:00:00", "ITEMSCN4"),
        ],
    )
    set_field(101, 1, "课程示例A")
    set_field(102, 1, "Design of Ion-Implanted MOSFETs with Small Dimensions")
    set_field(102, 3, "IEEE JSSC")
    set_field(103, 1, "Deleted Article Should Never Appear")
    set_field(104, 1, "Unknown Sensor Fabrication")

    cur.execute("INSERT INTO deletedItems VALUES (103, '2026-12-03 12:00:00')")
    cur.execute("INSERT INTO collectionItems VALUES (3, 101, 0)")

    # Existing tag on 101
    cur.execute("INSERT INTO tags VALUES (1, '课程示例A')")
    cur.execute("INSERT INTO itemTags VALUES (101, 1, 0)")

    # Attachments:
    # 201: PDF with text layer for 101 (OCR)
    # 202: Image attachment for note on 101 (IMGKEY01)
    # 203: English PDF with text layer for 102
    # 204: Split PDF attachment on 101 that ALSO has an embedded row in itemNotes (must NOT be treated as a real note!)
    # 205: Scanned PDF (no /Font) on 104
    # 206: Garbled title compare PDF on 101
    cur.executemany(
        "INSERT INTO items VALUES (?, ?, ?, ?, ?)",
        [
            (201, 3, "2026-11-01 08:05:00", "2026-11-01 08:05:00", "ATTOCR01"),
            (202, 3, "2026-12-02 09:00:00", "2026-12-02 09:00:00", "IMGKEY01"),
            (203, 3, "2026-11-10 08:05:00", "2026-11-10 08:05:00", "ATTMOS02"),
            (204, 3, "2026-11-01 08:06:00", "2026-11-01 08:06:00", "ATTSPL01"),
            (205, 3, "2026-10-01 08:05:00", "2026-10-01 08:05:00", "ATTSCN04"),
            (206, 3, "2026-11-02 08:05:00", "2026-11-02 08:05:00", "ATTGRB01"),
        ],
    )
    cur.executemany(
        "INSERT INTO itemAttachments VALUES (?, ?, ?, ?, ?)",
        [
            (201, 101, 0, "application/pdf", "storage:ocr-digital-ic.pdf"),
            (202, 301, 4, "image/png", "storage:image.png"),
            (203, 102, 0, "application/pdf", "storage:Dennard_MOSFET.pdf"),
            (204, 101, 0, "application/pdf", "storage:Part-01.pdf"),
            (205, 104, 0, "application/pdf", "storage:scan.pdf"),
            (206, 101, 0, "application/pdf", "storage:digital_ic.crop-compare.pdf"),
        ],
    )
    set_field(201, 1, "课程示例A-OCR版")
    set_field(203, 1, "Dennard MOSFET PDF")
    set_field(204, 1, "分卷 01｜原 PDF 第 1-100 页")
    set_field(205, 1, "Scanned Chapter 1")
    set_field(206, 1, "openai-crop-compare")

    # Create storage files
    (storage_dir / "ATTOCR01").mkdir(parents=True, exist_ok=True)
    (storage_dir / "ATTOCR01" / "ocr-digital-ic.pdf").write_bytes(b"%PDF-1.7\n1 0 obj << /Type /Font >> endobj\n%%EOF")
    (storage_dir / "IMGKEY01").mkdir(parents=True, exist_ok=True)
    (storage_dir / "IMGKEY01" / "image.png").write_bytes(TINY_PNG)
    (storage_dir / "ATTMOS02").mkdir(parents=True, exist_ok=True)
    (storage_dir / "ATTMOS02" / "Dennard_MOSFET.pdf").write_bytes(b"%PDF-1.7\n1 0 obj << /Type /Font >> endobj\n%%EOF")
    (storage_dir / "ATTSCN04").mkdir(parents=True, exist_ok=True)
    (storage_dir / "ATTSCN04" / "scan.pdf").write_bytes(b"%PDF-1.7\n1 0 obj << /Subtype /Image >> endobj\n%%EOF")
    (storage_dir / "ATTGRB01").mkdir(parents=True, exist_ok=True)
    (storage_dir / "ATTGRB01" / "digital_ic.crop-compare.pdf").write_bytes(b"%PDF-1.7\n1 0 obj << /Type /Font >> endobj\n%%EOF")

    # Notes:
    # 301: real child note on 101 (>300 chars, math inline + display + screenshot)
    # 204: embedded attachment description note (itemType=attachment, parentItemID=None) -> must NOT appear in item.notes
    # 302: deleted note on 101 -> must be ignored
    long_prose = (
        "在深亚微米 CMOS 数字集成电路设计中，反相器的电压传输特性与噪声容限直接决定级联逻辑门的抗干扰能力。"
        "当电源电压降低时，静态功耗显著下降，但亚阈值漏电流和工艺波动引起的阈值电压偏移会压缩噪声容限。"
        "动态功耗由负载电容充放电决定，降低翻转活动因子与等效负载电容是降低总功耗的关键手段。"
        "此外，互连线 RC 延迟在先进工艺节点中逐渐超过本征门延迟，需要通过插入中继器和合理布局布线来控制关键路径时序。"
        "本节整理了器件尺寸缩放比例、延迟估算模型与功耗优化方法，便于后续课程作业与复习时对照查阅。"
    )
    note_html = (
        f'<div class="zotero-note znv1"><h1>CMOS 反相器与功耗分析</h1>'
        f'<p>{long_prose} 其中缩放因子为 '
        f'<span class="math" data-latex="\\kappa" data-display="false">$\\kappa$</span>。</p>'
        f'<p>动态功耗公式如下：</p>'
        f'<p><span class="math" data-latex="$$P_{{\\mathrm{{dyn}}}} = \\alpha C_L V_{{DD}}^2 f$$" data-display="true">$$P$$</span></p>'
        f'<p><img alt="反相器传输曲线" width="500" height="300" data-attachment-key="IMGKEY01"></p>'
        f'<ul><li>关注高噪声容限与低噪声容限对称性</li><li>核算关键路径延时</li></ul>'
        f'<blockquote><p>重点引文：互连寄生电容不可忽略。</p></blockquote>'
        f'</div>'
    )
    cur.executemany(
        "INSERT INTO items VALUES (?, ?, ?, ?, ?)",
        [
            (301, 28, "2026-12-02 09:30:00", "2026-12-02 10:00:00", "NOTE0301"),
            (302, 28, "2026-12-02 09:40:00", "2026-12-02 09:40:00", "NOTEDEL2"),
        ],
    )
    cur.executemany(
        "INSERT INTO itemNotes VALUES (?, ?, ?, ?)",
        [
            (301, 101, note_html, "CMOS 反相器与功耗分析"),
            (204, None, "<div class='zotero-note'><p>从原始 PDF 自动拆分：第 1-100 页。</p></div>", "从原始 PDF 自动拆分：第 1-100 页。"),
            (302, 101, "<p>已删除笔记</p>", "已删除笔记"),
        ],
    )
    cur.execute("INSERT INTO deletedItems VALUES (302, '2026-12-02 11:00:00')")

    # 6 PDF annotations on attachment 203 (parent item 102) -> qualifies for blog draft (>= 5 annotations)
    for idx in range(6):
        ann_id = 401 + idx
        cur.execute(
            "INSERT INTO items VALUES (?, ?, ?, ?, ?)",
            (ann_id, 1, "2026-12-03 09:00:00", "2026-12-03 09:30:00", f"ANN000{idx+1}"),
        )
        cur.execute(
            "INSERT INTO itemAnnotations VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                ann_id,
                203,
                1,
                f"Scaling rule highlight #{idx + 1}: channel length reduces by factor kappa.",
                f"对应第 {idx + 1} 条缩放推导" if idx == 0 else "",
                "#ff6666",
                str(idx + 1),
                f"0000{idx + 1}|000001|00001",
            ),
        )

    conn.commit()
    conn.close()
    return db_path, storage_dir


class WeeklyAutomationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = pathlib.Path(tempfile.mkdtemp(prefix="zotero_weekly_test_"))
        self.db_path, self.storage_dir = _create_synthetic_zotero_db(self.tmp_dir)
        self.translated_dir = self.tmp_dir / "translated"
        self.translated_dir.mkdir(parents=True, exist_ok=True)
        (self.translated_dir / "leftover.compare.pdf").write_bytes(b"%PDF-1.7\n%%EOF")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _make_config(self, **overrides: object) -> WeeklyAutomationConfig:
        params: dict[str, object] = {
            "repo_root": REPO_ROOT,
            "zotero_sqlite": self.db_path,
            "zotero_storage_dir": self.storage_dir,
            "runtime_dir": self.tmp_dir / "runtime",
            "translated_cache_dir": self.translated_dir,
            "blog_drafts_dir": self.tmp_dir / "blog-drafts",
            "deeptutor_home": self.tmp_dir / "deeptutor_home",
            "deeptutor_sync_dir": self.tmp_dir / "deeptutor_sync",
            "deeptutor_python": self.tmp_dir / "fake-deeptutor-python.exe",
            "taxonomy_file": EXAMPLE_TAXONOMY,
        }
        params.update(overrides)
        return WeeklyAutomationConfig.from_env(**params)  # type: ignore[arg-type]

    def test_readonly_snapshot_and_temp_cleanup(self) -> None:
        snap_temp_root = self.tmp_dir / "snap_tmp"
        snap_temp_root.mkdir(parents=True, exist_ok=True)
        orig_stat = self.db_path.stat()

        snap = read_zotero_snapshot(self.db_path, self.storage_dir, temp_root=snap_temp_root)

        # 临时目录必须彻底清理
        self.assertEqual(list(snap_temp_root.iterdir()), [])
        # 原库文件未被改写
        after_stat = self.db_path.stat()
        self.assertEqual(orig_stat.st_mtime_ns, after_stat.st_mtime_ns)
        self.assertEqual(orig_stat.st_size, after_stat.st_size)

        # 已删除条目 103 必须过滤掉，保留 101/102/104
        keys = {it.key for it in snap.items}
        self.assertEqual(keys, {"ITEMDIC1", "ITEMMOS2", "ITEMSCN4"})

        dic = next(it for it in snap.items if it.key == "ITEMDIC1")
        # 区分真正的笔记（301）与分卷附件自带说明（204）及已删除笔记（302）
        self.assertEqual(len(dic.notes), 1)
        self.assertEqual(dic.notes[0].key, "NOTE0301")
        split_att = next(a for a in dic.attachments if a.key == "ATTSPL01")
        self.assertIn("从原始 PDF 自动拆分", split_att.embedded_note_html)

        # PDF 批注沿 attachment(203) -> item(102) 正确关联
        mos = next(it for it in snap.items if it.key == "ITEMMOS2")
        self.assertEqual(len(mos.annotations), 6)
        self.assertEqual(mos.annotations[0].page_label, "1")

    def test_html_note_parser_math_and_images(self) -> None:
        html_doc = (
            '<div class="zotero-note"><h1>推导笔记</h1>'
            '<p>行内公式 <span class="math" data-latex="\\alpha + \\beta" data-display="false">$\\alpha + \\beta$</span> 结束。</p>'
            '<p><span class="math" data-latex="$$\\int_0^1 x^2 dx = \\frac{1}{3}$$" data-display="true">$$...$$</span></p>'
            '<p><img alt="电路图" data-attachment-key="IMGKEY01"></p>'
            '<pre><code>V = I * R</code></pre><hr><p><span class="highlight">重点句子</span></p></div>'
        )
        parsed = html_note_to_markdown(html_doc, storage_dir=self.storage_dir)
        self.assertIn("# 推导笔记", parsed.markdown)
        # 确保不重复包裹 $ 或泄漏内部文本
        self.assertIn(r"$\alpha + \beta$", parsed.markdown)
        self.assertNotIn(r"$\alpha + \beta$$\alpha + \beta$", parsed.markdown)
        self.assertIn("$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$", parsed.markdown)
        self.assertNotIn("$$$", parsed.markdown)
        self.assertIn("```\nV = I * R\n```", parsed.markdown)
        self.assertIn("---", parsed.markdown)
        self.assertIn("重点句子", parsed.markdown)
        self.assertEqual(len(parsed.images), 1)
        self.assertEqual(parsed.images[0].attachment_key, "IMGKEY01")
        self.assertTrue(parsed.images[0].source_path and parsed.images[0].source_path.is_file())

        rewritten = rewrite_note_image_links(
            parsed.markdown, {"IMGKEY01": "./assets/demo/imgkey01-image.png"}
        )
        self.assertIn("![电路图](./assets/demo/imgkey01-image.png)", rewritten)

    def test_health_check_metrics(self) -> None:
        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        health = run_health_check(
            snap,
            self.translated_dir,
            changed_item_ids={101, 102},
            changed_note_ids={301},
            changed_annotation_ids={401, 402},
        )
        summary = health.to_summary_dict()
        self.assertEqual(summary["totalItems"], 3)
        self.assertEqual(summary["unclassifiedItems"], 2)  # 102, 104
        self.assertEqual(summary["missingTranslationCandidates"], 2)  # 102, 104
        self.assertEqual(summary["missingOcrCandidates"], 1)  # 104 (scan.pdf without /Font)
        self.assertEqual(summary["pendingTranslatedCacheFiles"], 1)  # leftover.compare.pdf

    def test_ops_whitelist_rejection_and_deduplication(self) -> None:
        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        taxonomy = load_taxonomy(EXAMPLE_TAXONOMY)

        raw_ops = [
            {"type": "delete_item", "itemKey": "ITEMDIC1", "reason": "非法删除"},
            {"type": "split_item", "itemKey": "ITEMDIC1", "reason": "非法拆分"},
            {"type": "create_collection", "path": ["99-非法一级分类", "子类"], "reason": "越权"},
            {"type": "create_collection", "path": ["01-学习", "01-课程示例A", "01-教材", "04-越级"], "reason": "超过3级"},
            # 101 已经在 01-学习/01-课程示例A/01-教材 中 -> 应幂等去重跳过
            {"type": "assign_collection", "itemKey": "ITEMDIC1", "collectionPath": ["01-学习", "01-课程示例A", "01-教材"]},
            # 101 已有标签 课程示例A -> 应幂等去重跳过
            {"type": "add_tag", "itemKey": "ITEMDIC1", "tag": "课程示例A"},
            # 合法 3 级归类（且重复 2 次，应只保留 1 条并自动补齐 1->2->3 级前置集合）
            {"type": "assign_collection", "itemKey": "ITEMMOS2", "collectionPath": ["02-调研", "01-课题调研A", "04-论文"]},
            {"type": "assign_collection", "itemKey": "ITEMMOS2", "collectionPath": ["02-调研", "01-课题调研A", "04-论文"]},
            {"type": "add_tag", "itemKey": "ITEMMOS2", "tag": "MOSFET"},
            {"type": "rename_attachment_title", "attachmentKey": "ATTGRB01", "newTitle": "01010103-课程示例A-（中英对照）"},
        ]

        accepted, rejected = validate_and_filter_ops(raw_ops, snap, taxonomy)
        # 4 条非法操作均被拦截
        self.assertEqual(len(rejected), 4)
        accepted_types = {op["type"] for op in accepted}
        self.assertNotIn("delete_item", accepted_types)
        self.assertNotIn("split_item", accepted_types)

        # 自动补齐 1->2->3 级 create_collection 且按深度升序排列
        created_paths = [op["path"] for op in accepted if op["type"] == "create_collection"]
        self.assertEqual(
            created_paths,
            [
                ["02-调研"],
                ["02-调研", "01-课题调研A"],
                ["02-调研", "01-课题调研A", "04-论文"],
            ],
        )

        # 已存在的集合与标签被去重
        assigned_keys = [op["itemKey"] for op in accepted if op["type"] == "assign_collection"]
        self.assertEqual(assigned_keys, ["ITEMMOS2"])
        added_tags = [(op["itemKey"], op["tag"]) for op in accepted if op["type"] == "add_tag"]
        self.assertEqual(added_tags, [("ITEMMOS2", "MOSFET")])
        renamed = [op for op in accepted if op["type"] == "rename_attachment_title"]
        self.assertEqual(len(renamed), 1)
        self.assertEqual(renamed[0]["oldTitle"], "openai-crop-compare")

    def test_state_delta_dry_run_and_failure_preserves_watermark(self) -> None:
        cfg = self._make_config()
        fixed_now = datetime(2026, 12, 6, 21, 0, 0, tzinfo=timezone.utc)

        # 1. dry-run 不写入正式 state.json 与正式草稿目录
        preview_dir = self.tmp_dir / "my-preview"
        res_dry = run_pipeline(
            cfg,
            bootstrap=True,
            dry_run=True,
            dry_run_dir=preview_dir,
            no_llm=True,
            skip_deeptutor=False,
            skip_notify=True,
            now=fixed_now,
        )
        self.assertTrue(res_dry["ok"])
        self.assertFalse(res_dry["stateUpdated"])
        self.assertFalse(cfg.state_file.exists())
        self.assertFalse(cfg.pending_ops_file.exists())
        self.assertFalse(cfg.blog_drafts_dir.exists())
        self.assertTrue((preview_dir / "pending-zotero-ops.json").is_file())
        self.assertTrue((preview_dir / "blog-drafts" / "latest-weekly-summary.md").is_file())

        # 2. 失败不推进 state.json（制造无效 DeepTutor python 路径触发失败）
        bad_cfg = self._make_config(deeptutor_python=self.tmp_dir / "nonexistent-python.exe")
        with self.assertRaises(RuntimeError):
            run_pipeline(
                bad_cfg,
                bootstrap=True,
                dry_run=False,
                no_llm=True,
                skip_deeptutor=False,
                skip_notify=True,
                now=fixed_now,
            )
        self.assertFalse(bad_cfg.state_file.exists())

        # 3. 正式 --bootstrap 成功推进水位线并生成草稿、截图、周报
        res_boot = run_pipeline(
            cfg,
            bootstrap=True,
            dry_run=False,
            no_llm=True,
            skip_deeptutor=True,
            skip_notify=True,
            now=fixed_now,
        )
        self.assertTrue(res_boot["stateUpdated"])
        self.assertTrue(cfg.state_file.is_file())
        self.assertEqual(res_boot["blogDraftsCount"], 2)  # 101 (>300字) + 102 (6条批注)

        dic_draft = cfg.blog_drafts_dir / "course-a-study-notes.md"
        self.assertTrue(dic_draft.is_file())
        draft_txt = dic_draft.read_text(encoding="utf-8")
        self.assertIn("layout: ../../layouts/MarkdownPostLayout.astro", draft_txt)
        self.assertIn("author: 'Author'", draft_txt)
        self.assertIn("draft: true", draft_txt)
        self.assertIn(r"$\kappa$", draft_txt)
        self.assertIn("./assets/course-a-study-notes/imgkey01-image.png", draft_txt)
        self.assertIn("node scripts/publish-zotero-draft.mjs course-a-study-notes", draft_txt)
        self.assertTrue((cfg.blog_drafts_dir / "assets" / "course-a-study-notes" / "imgkey01-image.png").is_file())

        # 4. 增量重跑无变化时 delta 为空
        res_inc = run_pipeline(
            cfg,
            bootstrap=False,
            dry_run=False,
            no_llm=True,
            skip_deeptutor=True,
            skip_notify=True,
            now=fixed_now,
        )
        self.assertEqual(res_inc["deltaCounts"], {"items": 0, "notes": 0, "annotations": 0})
        self.assertEqual(res_inc["blogDraftsCount"], 0)

        # 5. --since 模式按日期筛选
        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        delta_since = compute_delta(snap, load_state(cfg.state_file), since="2026-12-03")
        self.assertIn(102, delta_since.changed_item_ids)
        self.assertNotIn(104, delta_since.changed_item_ids)

    def test_acp_batch_client_fallback_retry_and_cleanup(self) -> None:
        # 1. JSON 提取与模型选择
        self.assertEqual(extract_json_payload("说明文字\n```json\n{\"a\": 1}\n```\n结束"), {"a": 1})
        self.assertEqual(
            select_preferred_model(["gemini-4-neon-low", "gemini-4-hydrogen-low"]),
            "gemini-4-hydrogen-low",
        )

        # 2. 旧会话清理（保留最近 10 个）
        gdir = self.tmp_dir / "agy-gemini"
        cdir = gdir / "conversations"
        cdir.mkdir(parents=True, exist_ok=True)
        for i in range(14):
            f = cdir / f"conv-{i:02d}.db"
            f.write_bytes(b"db")
            os.utime(f, (1700000000 + i, 1700000000 + i))
        removed = cleanup_old_conversations(gdir, keep=10)
        self.assertEqual(removed, 4)
        self.assertEqual(len(list(cdir.glob("*.db"))), 10)

        # 3. 模拟 ACP：set_model 失败回退默认模型 + JSON 格式异常自动重试 1 次 + 退出释放进程
        mock_script = self.tmp_dir / "mock_acp.py"
        mock_script.write_text(MOCK_WEEKLY_ACP_SCRIPT, encoding="utf-8")

        with ACPBatchClient(
            gemini_dir=gdir,
            work_dir=self.tmp_dir / "agy-work",
            command_override=[sys.executable, "-u", str(mock_script), "fail_set_model"],
            models_command_override=[sys.executable, "-c", "print('bad-model\\tBad')"],
        ) as client:
            data = client.complete_json("sys", "usr")
            self.assertEqual(data["status"], "ok")
            self.assertEqual(client.selected_model, "default-fallback-model")
        # 退出后底层进程已关闭
        self.assertIsNone(client._manager._proc)

        with ACPBatchClient(
            gemini_dir=gdir,
            work_dir=self.tmp_dir / "agy-work",
            command_override=[sys.executable, "-u", str(mock_script), "retry_once"],
            models_command_override=[sys.executable, "-c", "print('gemini-4-carbon-low\\tCarbon')"],
        ) as client2:
            data2 = client2.complete_json("sys", "usr", max_retries=1)
            self.assertEqual(data2["attempt"], 2)
        self.assertIsNone(client2._manager._proc)

    def test_notifier_header_and_offline_skip(self) -> None:
        received: list[dict[str, object]] = []

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A003
                pass

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8") if length else "{}"
                received.append(
                    {
                        "path": self.path,
                        "allowed": self.headers.get("Zotero-Allowed-Request"),
                        "body": json.loads(body),
                    }
                )
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

        server = HTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        try:
            res = notify_zotero_pending_ops(
                f"http://127.0.0.1:{port}/zai/weekly-ops/notify",
                {"pendingCount": 3},
                timeout_sec=2.0,
            )
            self.assertTrue(res.sent)
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0]["allowed"], "1")
            self.assertEqual(received[0]["body"], {"pendingCount": 3})
        finally:
            server.shutdown()
            server.server_close()

        # 未监听端口静默跳过
        res_skip = notify_zotero_pending_ops(
            f"http://127.0.0.1:{port}/zai/weekly-ops/notify",
            {"pendingCount": 3},
            timeout_sec=0.5,
        )
        self.assertFalse(res_skip.sent)
        self.assertTrue(res_skip.skipped)

    def test_deeptutor_real_venv_isolated_offline_write_and_idempotent_update(self) -> None:
        venv_py = WeeklyAutomationConfig.from_env(repo_root=REPO_ROOT).deeptutor_python
        if not venv_py.is_file():
            self.skipTest(f"DeepTutor .venv 未安装：{venv_py}")

        isolated_dt_home = pathlib.Path(tempfile.mkdtemp(prefix="dt_weekly_isolated_"))
        try:
            cfg = self._make_config(
                deeptutor_home=isolated_dt_home,
                deeptutor_python=venv_py,
            )
            local_md = self.tmp_dir / "outline.md"
            local_md.write_text("# 复习提纲 v1\n", encoding="utf-8")

            outline_v1 = ReviewOutline(
                subject="课程示例A",
                workspace_display_name="课程示例A",
                week_id="2026-W49",
                slug="course-a",
                sync_key="2026-W49:课程示例A:课程示例A",
                title="2026-W49 课程示例A复习提纲",
                summary="第一版摘要",
                user_query="整理本周课程示例A复习提纲",
                markdown="# 复习提纲 v1\n- 反相器噪声容限\n",
                local_path=local_md,
                item_keys=["ITEMDIC1"],
                used_llm=False,
            )

            # 首次写入（隔离 DEEPTUTOR_HOME 下无定制工作区，应自动回退 General workspace 并创建 reading 记录）
            res1 = sync_outlines_to_deeptutor([outline_v1], cfg, dry_run=False, timeout_sec=60)
            self.assertTrue(res1.ok, msg=res1.error)
            self.assertEqual(len(res1.results), 1)
            self.assertEqual(res1.results[0]["action"], "created")
            first_record_id = res1.results[0]["record_id"]
            first_nb_id = res1.results[0]["notebook_id"]

            # 第二次以相同 sync_key 写入，应触发幂等更新而非新增重复记录
            outline_v2 = ReviewOutline(
                subject="课程示例A",
                workspace_display_name="课程示例A",
                week_id="2026-W49",
                slug="course-a",
                sync_key="2026-W49:课程示例A:课程示例A",
                title="2026-W49 课程示例A复习提纲（修订）",
                summary="第二版摘要",
                user_query="整理本周课程示例A复习提纲",
                markdown="# 复习提纲 v2\n- 补充动态功耗公式 $P = \\alpha C_L V_{DD}^2 f$\n",
                local_path=local_md,
                item_keys=["ITEMDIC1"],
                used_llm=False,
            )
            res2 = sync_outlines_to_deeptutor([outline_v2], cfg, dry_run=False, timeout_sec=60)
            self.assertTrue(res2.ok, msg=res2.error)
            self.assertEqual(res2.results[0]["action"], "updated")
            self.assertEqual(res2.results[0]["record_id"], first_record_id)
            self.assertEqual(res2.results[0]["notebook_id"], first_nb_id)

            # 直接检查隔离目录下落盘的 Notebook JSON 文件
            nb_files = list(isolated_dt_home.rglob(f"{first_nb_id}.json"))
            self.assertEqual(len(nb_files), 1)
            nb_data = json.loads(nb_files[0].read_text(encoding="utf-8"))
            self.assertEqual(nb_data["name"], "Zotero 每周复习提纲")
            self.assertEqual(len(nb_data["records"]), 1)
            rec = nb_data["records"][0]
            self.assertEqual(rec["type"], "reading")
            self.assertEqual(rec["title"], "2026-W49 课程示例A复习提纲（修订）")
            self.assertEqual(rec["metadata"]["sync_key"], "2026-W49:课程示例A:课程示例A")
            self.assertIn("复习提纲 v2", rec["output"])
        finally:
            shutil.rmtree(isolated_dt_home, ignore_errors=True)

    def test_cli_json_summary_dry_run(self) -> None:
        preview_dir = self.tmp_dir / "cli-preview"
        # 用子进程测试完整 CLI 入口 `python -m weekly_automation.cli`
        import subprocess

        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "weekly_automation.cli",
                "--bootstrap",
                "--dry-run",
                "--dry-run-dir",
                str(preview_dir),
                "--no-llm",
                "--skip-notify",
                "--json-summary",
                "--zotero-sqlite",
                str(self.db_path),
                "--zotero-storage-dir",
                str(self.storage_dir),
                "--runtime-dir",
                str(self.tmp_dir / "cli-runtime"),
                "--translated-cache-dir",
                str(self.translated_dir),
                "--blog-drafts-dir",
                str(self.tmp_dir / "cli-blog"),
                "--deeptutor-sync-dir",
                str(self.tmp_dir / "cli-dt-sync"),
            ],
            cwd=str(REPO_ROOT),
            env={**os.environ, "ZOTERO_WEEKLY_TAXONOMY_FILE": str(EXAMPLE_TAXONOMY)},
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["dryRun"])
        self.assertFalse(payload["stateUpdated"])
        self.assertGreater(payload["pendingOpsCount"], 0)
        self.assertEqual(payload["blogDraftsCount"], 2)

    def test_pre_math_blocks_self_closing_and_empty_data_latex(self) -> None:
        html_doc = (
            '<div class="zotero-note">'
            '<p>开头</p>'
            '<pre xmlns="http://www.w3.org/1999/xhtml" class="math" data-latex="&#xA;w_s\' = \\frac{w_s}{\\kappa}&#xA;">$$fallback$$</pre>'
            '<pre class="math">$$\nX_{ox}\\frac{dX_{ox}}{dt} = \\frac{B}{2}\n$$</pre>'
            '<pre class="math">$$\\tau = f(\\tau_{chip})$$</pre>'
            '<p>自闭合公式 <span class="math" data-latex="x^2 + y^2" /> 与含 br 数学 '
            '<span class="math" data-latex="a + b">fallback<br/>line2</span> 结束。</p>'
            '<p><span class="math" data-latex="">空公式不应吞掉的正文</span></p>'
            '<pre><code>normal_code = 1</code></pre>'
            '</div>'
        )
        parsed = html_note_to_markdown(html_doc, storage_dir=self.storage_dir)
        # 所有 <pre class="math"> 必须转为 $$ 块级公式且不套 ``` 代码块
        self.assertIn("$$\nw_s' = \\frac{w_s}{\\kappa}\n$$", parsed.markdown)
        self.assertIn("$$\nX_{ox}\\frac{dX_{ox}}{dt} = \\frac{B}{2}\n$$", parsed.markdown)
        self.assertIn("$$\n\\tau = f(\\tau_{chip})\n$$", parsed.markdown)
        self.assertNotIn("```\\n$$", parsed.markdown)
        self.assertNotIn("fallback", parsed.markdown)
        self.assertNotIn("line2", parsed.markdown)
        # 自闭合与空 data-latex 处理
        self.assertIn("$x^2 + y^2$", parsed.markdown)
        self.assertIn("$a + b$", parsed.markdown)
        self.assertIn("空公式不应吞掉的正文", parsed.markdown)
        # 普通代码块仍正常输出 ```
        self.assertIn("```\nnormal_code = 1\n```", parsed.markdown)

        # 验证 _build_deterministic_outline 中块级公式独立成段，不带 `- ` 列表前缀
        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        dic = next(it for it in snap.items if it.key == "ITEMDIC1")
        outline_md, _ = _build_deterministic_outline("课程示例A", "2026-W49", [dic])
        self.assertIn("$$\nP_{\\mathrm{dyn}} = \\alpha C_L V_{DD}^2 f\n$$", outline_md)
        self.assertNotIn("- $$", outline_md)

    def test_image_and_storage_path_traversal_and_type_guards(self) -> None:
        # 1. 构造 storage 外的秘密文件与 storage 内非图片文件
        outside_png = self.tmp_dir / "secret.png"
        outside_png.write_bytes(TINY_PNG)
        non_img_dir = self.storage_dir / "NONIMG01"
        non_img_dir.mkdir(parents=True, exist_ok=True)
        (non_img_dir / "notes.txt").write_text("not an image", encoding="utf-8")

        # 路径穿越 key 与非图片目录均应返回 None
        self.assertIsNone(resolve_attachment_image_path("../secret", self.storage_dir))
        self.assertIsNone(resolve_attachment_image_path("..\\secret", self.storage_dir))
        self.assertIsNone(resolve_attachment_image_path("ATTOCR01/../../secret", self.storage_dir))
        self.assertIsNone(resolve_attachment_image_path("NONIMG01", self.storage_dir))
        # attachment_paths 越界映射也必须拦截
        self.assertIsNone(
            resolve_attachment_image_path("BADKEY01", self.storage_dir, {"BADKEY01": outside_png})
        )
        # zotero_reader storage: 路径穿越拦截
        self.assertIsNone(_resolve_storage_file(self.storage_dir, "ATTOCR01", "storage:../../secret.png"))
        self.assertIsNone(_resolve_storage_file(self.storage_dir, "../outside", "storage:secret.png"))

        # HTML 中非法 attachment-key 不产生图片引用
        parsed = html_note_to_markdown(
            '<p><img data-attachment-key="../secret" alt="bad"></p>',
            storage_dir=self.storage_dir,
        )
        self.assertEqual(parsed.images, [])
        self.assertNotIn("../secret", parsed.markdown)

    def test_whitelist_rename_guards_word_truncation_and_llm_invalid_fallback(self) -> None:
        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        taxonomy = load_taxonomy(EXAMPLE_TAXONOMY)

        # 拒绝超长附件名(>160)与笔记内嵌图片附件(IMGKEY01)
        raw_ops = [
            {"type": "rename_attachment_title", "attachmentKey": "IMGKEY01", "newTitle": "改图片名"},
            {"type": "rename_attachment_title", "attachmentKey": "ATTGRB01", "newTitle": "A" * 161},
        ]
        accepted, rejected = validate_and_filter_ops(raw_ops, snap, taxonomy)
        self.assertEqual(accepted, [])
        self.assertEqual(len(rejected), 2)

        # 英文单词边界截断不腰斩单词
        truncated = _truncate_title_word_safe(
            "Self-Adaptive Write Circuit for Magnetic Tunneling Junction Memory", max_len=48
        )
        self.assertFalse(truncated.endswith("Tunne"))
        self.assertEqual(truncated, "Self-Adaptive Write Circuit for Magnetic")

        # LLM 返回非法一级分类时，先白名单初筛后再做兜底分类，确保不确定条目不漏分
        class _BadCategoryLLM:
            selected_model = "fake"

            def complete_json(self, system_prompt: str, user_prompt: str, validator=None):
                return {
                    "ops": [
                        {
                            "type": "assign_collection",
                            "itemKey": "ITEMSCN4",
                            "collectionPath": ["99-越权分类", "子类"],
                            "reason": "非法测试",
                        }
                    ]
                }

        delta = compute_delta(snap, load_state(self.tmp_dir / "none.json"), bootstrap=True)
        health = run_health_check(snap, self.translated_dir)
        doc, rej, _ = generate_zotero_ops(
            snap,
            delta,
            health,
            taxonomy,
            batch_id="b-test",
            generated_at="2026-12-06T21:00:00+08:00",
            llm_client=_BadCategoryLLM(),  # type: ignore[arg-type]
        )
        self.assertGreaterEqual(len(rej), 1)
        scn_assigns = [
            op for op in doc["ops"] if op["type"] == "assign_collection" and op["itemKey"] == "ITEMSCN4"
        ]
        self.assertEqual(len(scn_assigns), 1)
        self.assertEqual(scn_assigns[0]["collectionPath"], ["02-调研"])
        # taxonomy.json 中 enableStatusTags=false 且 enableTopicTags=false，不应自动生成 add_tag
        auto_tags = [op for op in doc["ops"] if op["type"] == "add_tag"]
        self.assertEqual(auto_tags, [])

    def test_split_trash_three_level_validation_and_tag_toggles(self) -> None:
        from weekly_automation.health_check import is_ocr_attachment, is_translated_attachment
        from weekly_automation.zotero_reader import ZoteroAttachment

        snap = read_zotero_snapshot(self.db_path, self.storage_dir)
        taxonomy = load_taxonomy(EXAMPLE_TAXONOMY)

        # 1. health_check 新模式匹配
        att_zh = ZoteroAttachment(1, "K1", 101, "2025-Demo-（译文）", "application/pdf", 0, "storage:a.pdf", None, "", "")
        att_bi = ZoteroAttachment(2, "K2", 101, "2025-Demo-（中英对照）", "application/pdf", 0, "storage:b.pdf", None, "", "")
        att_full = ZoteroAttachment(3, "K3", 101, "中英整页对照版", "application/pdf", 0, "storage:c.pdf", None, "", "")
        att_ocr1 = ZoteroAttachment(4, "K4", 101, "01010104-课程示例A-（OCR）", "application/pdf", 0, "storage:d.pdf", None, "", "")
        att_ocr2 = ZoteroAttachment(5, "K5", 101, "课程示例文字层", "application/pdf", 0, "storage:e.pdf", None, "", "")
        self.assertTrue(is_translated_attachment(att_zh))
        self.assertTrue(is_translated_attachment(att_bi))
        self.assertTrue(is_translated_attachment(att_full))
        self.assertTrue(is_ocr_attachment(att_ocr1))
        self.assertTrue(is_ocr_attachment(att_ocr2))

        # 2. split_attachment_to_item 与 trash_duplicate_attachment 校验与排序
        raw_ops = [
            {
                "type": "split_attachment_to_item",
                "sourceItemKey": "ITEMDIC1",
                "newItemType": "book",
                "newItemTitle": "课程示例A（拆出分卷与译文）",
                "newItemDate": "2025",
                "newItemExtra": "Code: 010101",
                "newItemCreators": [{"firstName": "Jan", "lastName": "Rabaey", "creatorType": "author"}],
                "collectionPath": ["01-学习", "01-课程示例A", "02-课件"],
                "attachments": [
                    {"attachmentKey": "ATTOCR01", "newTitle": "01010204-课程示例A-（OCR）"},
                    {"attachmentKey": "ATTGRB01", "newTitle": "01010203-课程示例A-（中英对照）"},
                ],
                "noteKeys": ["NOTE0301"],
                "reason": "拆分多附件并迁移子笔记",
            },
            # 冲突：ATTGRB01 已被上面 split 占用，再 trash 必须拦截
            {
                "type": "trash_duplicate_attachment",
                "attachmentKey": "ATTGRB01",
                "reason": "重复占用测试",
            },
            # 合法去重：ATTSPL01 未被占用
            {
                "type": "trash_duplicate_attachment",
                "attachmentKey": "ATTSPL01",
                "duplicateOfItemKey": "ITEMMOS2",
                "duplicateOfTitle": "重复源条目",
                "reason": "核实重复移入回收站",
            },
            # 非法去重：内嵌图片 IMGKEY01 必须拦截
            {
                "type": "trash_duplicate_attachment",
                "attachmentKey": "IMGKEY01",
                "reason": "禁止删除内嵌图片",
            },
            # 非法拆分：附件不属于源条目 ITEMMOS2
            {
                "type": "split_attachment_to_item",
                "sourceItemKey": "ITEMMOS2",
                "newItemTitle": "归属错误",
                "attachments": [{"attachmentKey": "ATTSCN04"}],
            },
            # 非法拆分：不支持的条目类型
            {
                "type": "split_attachment_to_item",
                "sourceItemKey": "ITEMMOS2",
                "newItemType": "attachment",
                "newItemTitle": "非法类型",
                "attachments": [{"attachmentKey": "ATTMOS02"}],
            },
        ]

        accepted, rejected = validate_and_filter_ops(raw_ops, snap, taxonomy)
        self.assertEqual(len(rejected), 4)

        # 自动补齐 01-学习/01-课程示例A/02-课件（1、2级已存在，只需建第3级）
        types_in_order = [op["type"] for op in accepted]
        self.assertEqual(
            types_in_order,
            ["create_collection", "split_attachment_to_item", "trash_duplicate_attachment"],
        )
        self.assertEqual(accepted[0]["path"], ["01-学习", "01-课程示例A", "02-课件"])
        split_op = accepted[1]
        self.assertEqual(split_op["sourceItemTitle"], "课程示例A")
        self.assertEqual(split_op["attachments"][0]["oldTitle"], "课程示例A-OCR版")
        self.assertEqual(split_op["attachments"][1]["oldTitle"], "openai-crop-compare")
        self.assertEqual(split_op["noteKeys"], ["NOTE0301"])
        trash_op = accepted[2]
        self.assertEqual(trash_op["attachmentKey"], "ATTSPL01")
        self.assertEqual(trash_op["duplicateOfItemKey"], "ITEMMOS2")

        # 3. 验证开启/关闭标签开关行为
        delta = compute_delta(snap, load_state(self.tmp_dir / "none.json"), bootstrap=True)
        health = run_health_check(snap, self.translated_dir)

        tax_disabled = dict(taxonomy)
        tax_disabled["enableStatusTags"] = False
        tax_disabled["enableTopicTags"] = False
        doc_off, _, _ = generate_zotero_ops(
            snap, delta, health, tax_disabled, batch_id="tag-off", generated_at="2026-12-06T21:00:00+08:00"
        )
        self.assertEqual([op for op in doc_off["ops"] if op["type"] == "add_tag"], [])

        tax_enabled = dict(taxonomy)
        tax_enabled["enableStatusTags"] = True
        tax_enabled["enableTopicTags"] = True
        doc_on, _, _ = generate_zotero_ops(
            snap, delta, health, tax_enabled, batch_id="tag-on", generated_at="2026-12-06T21:00:00+08:00"
        )
        self.assertGreater(len([op for op in doc_on["ops"] if op["type"] == "add_tag"]), 0)

    def test_acp_prompt_timeout_and_wal_shm_cleanup(self) -> None:
        gdir = self.tmp_dir / "agy-timeout"
        cdir = gdir / "conversations"
        cdir.mkdir(parents=True, exist_ok=True)
        for i in range(12):
            db = cdir / f"conv-{i:02d}.db"
            db.write_bytes(b"db")
            pathlib.Path(f"{db}-wal").write_bytes(b"wal")
            pathlib.Path(f"{db}-shm").write_bytes(b"shm")
            os.utime(db, (1700000000 + i, 1700000000 + i))
        removed = cleanup_old_conversations(gdir, keep=10)
        self.assertEqual(removed, 2)
        self.assertFalse((cdir / "conv-00.db-wal").exists())
        self.assertFalse((cdir / "conv-00.db-shm").exists())
        self.assertTrue((cdir / "conv-11.db-wal").exists())

        mock_script = self.tmp_dir / "mock_acp_hang.py"
        mock_script.write_text(MOCK_WEEKLY_ACP_SCRIPT, encoding="utf-8")
        with ACPBatchClient(
            gemini_dir=gdir,
            work_dir=self.tmp_dir / "agy-timeout-work",
            command_override=[sys.executable, "-u", str(mock_script), "hang"],
            models_command_override=[sys.executable, "-c", "print('gemini-4-carbon-low\\tCarbon')"],
            prompt_timeout_sec=0.5,
        ) as client:
            start = time.monotonic()
            with self.assertRaises(ACPBatchError) as ctx:
                client.complete("sys", "usr")
            elapsed = time.monotonic() - start
            self.assertIn("超时", str(ctx.exception))
            # ACPManager.shutdown_process() 含 5s session/close 宽限后强制终止，应远小于 30s 僵死时长
            self.assertLess(elapsed, 12.0)
            self.assertIsNone(client._manager._proc)

    def test_llm_degradation_blocks_watermark_and_preserves_pending_ops(self) -> None:
        cfg = self._make_config()
        fixed_now = datetime(2026, 12, 6, 21, 0, 0, tzinfo=timezone.utc)

        # 1. 写入一条用户尚未确认的旧提案，验证非 dry-run 增量/回溯运行时会合并保留
        old_pending = {
            "schemaVersion": 1,
            "batchId": "2026-W48-old",
            "generatedAt": "2026-11-29T21:00:00+08:00",
            "mode": "incremental",
            "healthSummary": {},
            "ops": [
                {
                    "opId": "op-001",
                    "type": "add_tag",
                    "itemKey": "ITEMMOS2",
                    "itemTitle": "Design of Ion-Implanted MOSFETs with Small Dimensions",
                    "tag": "保留的旧提案标签",
                    "reason": "上周待审标签",
                    "checkedByDefault": True,
                }
            ],
        }
        cfg.runtime_dir.mkdir(parents=True, exist_ok=True)
        cfg.pending_ops_file.write_text(json.dumps(old_pending, ensure_ascii=False), encoding="utf-8")

        # 2. 注入必败 LLM 客户端触发降级：应产出确定性文件、合并旧提案，但绝不推进 state.json
        class _AlwaysFailLLM:
            selected_model = "fake-fail"

            def complete_json(self, *args, **kwargs):
                raise ACPBatchError("模拟模型限流失败")

        res = run_pipeline(
            cfg,
            bootstrap=True,
            dry_run=False,
            no_llm=False,
            skip_deeptutor=True,
            skip_notify=True,
            llm_client=_AlwaysFailLLM(),  # type: ignore[arg-type]
            now=fixed_now,
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res["llmDegraded"])
        self.assertFalse(res["stateUpdated"])
        self.assertFalse(cfg.state_file.exists())
        self.assertTrue(any("未推进 state.json" in w for w in res["warnings"]))
        # 确定性产物仍正常生成
        self.assertTrue(cfg.pending_ops_file.is_file())
        self.assertTrue((cfg.blog_drafts_dir / "latest-weekly-summary.md").is_file())

        # 验证旧提案已合并保留且 opId 连续重排
        merged = json.loads(cfg.pending_ops_file.read_text(encoding="utf-8"))
        tags_for_mos = [
            op["tag"]
            for op in merged["ops"]
            if op["type"] == "add_tag" and op["itemKey"] == "ITEMMOS2"
        ]
        self.assertIn("保留的旧提案标签", tags_for_mos)
        op_ids = [op["opId"] for op in merged["ops"]]
        self.assertEqual(op_ids, [f"op-{i:03d}" for i in range(1, len(op_ids) + 1)])

    def test_taxonomy_fallback_to_example_when_local_missing(self) -> None:
        fake_pkg = self.tmp_dir / "fake_weekly_pkg"
        fake_pkg.mkdir(parents=True, exist_ok=True)
        example_dst = fake_pkg / "taxonomy.json.example"
        shutil.copy2(EXAMPLE_TAXONOMY, example_dst)

        # 本地 taxonomy.json 不存在时，自动回退至 taxonomy.json.example
        resolved_missing = resolve_default_taxonomy_file(fake_pkg)
        self.assertEqual(resolved_missing, example_dst)
        loaded = load_taxonomy(resolved_missing)
        self.assertEqual(len(loaded["topLevelCategories"]), 3)
        self.assertFalse(loaded.get("enableStatusTags"))
        self.assertFalse(loaded.get("enableTopicTags"))

        # 本地 taxonomy.json 存在时，优先选用本地文件
        local_dst = fake_pkg / "taxonomy.json"
        shutil.copy2(EXAMPLE_TAXONOMY, local_dst)
        resolved_present = resolve_default_taxonomy_file(fake_pkg)
        self.assertEqual(resolved_present, local_dst)


if __name__ == "__main__":
    unittest.main()
