"""Zotero 每周自动化命令行入口。"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import pathlib
import sys
from typing import Any

from .acp_client import ACPBatchClient
from .config import WeeklyAutomationConfig, load_taxonomy
from .deeptutor_sync import sync_outlines_to_deeptutor
from .generators import (
    current_week_id,
    generate_blog_drafts,
    generate_deeptutor_outlines,
    generate_weekly_summary,
    generate_zotero_ops,
)
from .health_check import run_health_check
from .notifier import notify_zotero_pending_ops
from .state import (
    atomic_write_json,
    build_next_state,
    compute_delta,
    load_state,
    save_state_atomic,
)
from .zotero_reader import read_zotero_snapshot


def _load_existing_pending_ops(path: pathlib.Path) -> tuple[list[dict[str, Any]], str | None]:
    if not path.is_file():
        return [], None
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("ops"), list):
            return [op for op in data["ops"] if isinstance(op, dict)], None
        return [], None
    except (OSError, json.JSONDecodeError) as exc:
        return [], f"读取旧待审提案文件失败，已忽略旧队列：{exc}"


def run_pipeline(
    config: WeeklyAutomationConfig,
    *,
    bootstrap: bool = False,
    since: str | None = None,
    dry_run: bool = False,
    dry_run_dir: pathlib.Path | None = None,
    no_llm: bool = False,
    skip_deeptutor: bool = False,
    skip_notify: bool = False,
    llm_client: ACPBatchClient | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """执行完整每周自动化流水线，返回结构化执行摘要。"""
    run_dt = now or datetime.now(timezone.utc).astimezone()
    generated_at = run_dt.isoformat(timespec="seconds")
    pub_date = run_dt.strftime("%Y-%m-%d")
    week_id = current_week_id(run_dt)
    batch_id = f"{week_id}-{run_dt.strftime('%Y%m%d-%H%M%S')}"

    taxonomy = load_taxonomy(config.taxonomy_file)

    # 确定输出目录（dry-run 完全隔离，绝不写入正式目录与 state.json）
    if dry_run:
        preview_root = (
            pathlib.Path(dry_run_dir).expanduser()
            if dry_run_dir is not None
            else config.runtime_dir / "dry-run-preview" / batch_id
        )
        pending_ops_path = preview_root / "pending-zotero-ops.json"
        drafts_out_dir = preview_root / "blog-drafts"
        dt_sync_out_dir = preview_root / "deeptutor_sync"
    else:
        preview_root = None
        pending_ops_path = config.pending_ops_file
        drafts_out_dir = config.blog_drafts_dir
        dt_sync_out_dir = config.deeptutor_sync_dir

    # 1. 只读快照提取
    snapshot = read_zotero_snapshot(config.zotero_sqlite, config.zotero_storage_dir)

    # 2. 读取旧水位线并计算增量
    prev_state = load_state(config.state_file)
    delta = compute_delta(snapshot, prev_state, bootstrap=bootstrap, since=since)

    # 3. 文献库体检
    health = run_health_check(
        snapshot,
        config.translated_cache_dir,
        changed_item_ids=delta.changed_item_ids,
        changed_note_ids=delta.changed_note_ids,
        changed_annotation_ids=delta.changed_annotation_ids,
    )

    warnings: list[str] = []
    degradation_flags: list[str] = []
    existing_pending_ops: list[dict[str, Any]] = []
    if not dry_run:
        existing_pending_ops, load_warn = _load_existing_pending_ops(config.pending_ops_file)
        if load_warn:
            warnings.append(load_warn)

    owns_client = False
    active_llm: ACPBatchClient | None = llm_client
    if active_llm is None and not no_llm:
        active_llm = ACPBatchClient(
            gemini_dir=config.agy_gemini_dir,
            work_dir=config.agy_work_dir,
            agy_path=config.agy_path,
            preferred_models=config.preferred_models,
            max_kept_conversations=config.max_kept_conversations,
        )
        owns_client = True

    try:
        # 4. 生成 Zotero 整理提案并原子落盘（非 dry-run 自动并入上轮未确认提案）
        ops_doc, rejected_ops, ops_warnings = generate_zotero_ops(
            snapshot,
            delta,
            health,
            taxonomy,
            batch_id=batch_id,
            generated_at=generated_at,
            llm_client=active_llm,
            existing_pending_ops=existing_pending_ops,
            degradation_flags=degradation_flags,
        )
        warnings.extend(ops_warnings)
        atomic_write_json(pending_ops_path, ops_doc)

        # 5. 生成 Astro 博客草稿
        blog_drafts, draft_warnings = generate_blog_drafts(
            snapshot,
            delta,
            config,
            taxonomy,
            drafts_dir=drafts_out_dir,
            pub_date=pub_date,
            llm_client=active_llm,
            degradation_flags=degradation_flags,
        )
        warnings.extend(draft_warnings)

        # 6. 生成 DeepTutor 学科复习提纲并落盘本地副本
        outlines, outline_warnings = generate_deeptutor_outlines(
            snapshot,
            delta,
            taxonomy,
            sync_dir=dt_sync_out_dir,
            week_id=week_id,
            llm_client=active_llm,
            degradation_flags=degradation_flags,
        )
        warnings.extend(outline_warnings)

        # 7. 生成每周总结与下周规划
        weekly_summary_path, latest_summary_path, sum_warnings = generate_weekly_summary(
            snapshot,
            delta,
            health,
            blog_drafts,
            outlines,
            len(ops_doc["ops"]),
            drafts_dir=drafts_out_dir,
            week_id=week_id,
            generated_at=generated_at,
            llm_client=active_llm,
            degradation_flags=degradation_flags,
        )
        warnings.extend(sum_warnings)
    finally:
        if owns_client and active_llm is not None:
            active_llm.close()

    # 8. 同步 DeepTutor Notebook（仅在非 dry-run 且未跳过时执行）
    dt_sync_summary: dict[str, Any]
    if skip_deeptutor:
        dt_sync_summary = {"ok": True, "skipped": True, "reason": "通过 --skip-deeptutor 跳过", "results": []}
    else:
        dt_res = sync_outlines_to_deeptutor(outlines, config, dry_run=dry_run)
        dt_sync_summary = {
            "ok": dt_res.ok,
            "skipped": dt_res.skipped,
            "reason": dt_res.reason,
            "error": dt_res.error,
            "results": dt_res.results,
        }
        if not dt_res.ok:
            raise RuntimeError(dt_res.error or "DeepTutor Notebook 同步失败")

    # 9. 核心阶段全部成功、非 dry-run 且未发生模型降级时，原子推进 state.json
    llm_degraded = (not no_llm) and bool(degradation_flags)
    state_updated = False
    if not dry_run:
        if llm_degraded:
            warnings.append(
                "本轮存在模型调用降级，已保留确定性降级产物供查看，但未推进 state.json 水位线，下次运行将自动重试。"
            )
        else:
            next_state = build_next_state(
                snapshot,
                delta,
                prev_state,
                week_id=week_id,
                completed_at=generated_at,
                bootstrap_completed=True if bootstrap else None,
            )
            save_state_atomic(config.state_file, next_state)
            state_updated = True

    # 10. 若 Zotero 正在运行且有待确认提案，发本地非阻塞刷新通知
    notify_summary: dict[str, Any]
    if dry_run or skip_notify or not ops_doc["ops"]:
        notify_summary = {
            "sent": False,
            "skipped": True,
            "reason": "dry-run / skip-notify / 无待确认提案",
        }
    else:
        nres = notify_zotero_pending_ops(
            config.zotero_notify_url,
            payload={
                "batchId": batch_id,
                "pendingCount": len(ops_doc["ops"]),
                "generatedAt": generated_at,
            },
        )
        notify_summary = {
            "sent": nres.sent,
            "skipped": nres.skipped,
            "statusCode": nres.status_code,
            "reason": nres.reason,
        }

    return {
        "ok": True,
        "batchId": batch_id,
        "weekId": week_id,
        "generatedAt": generated_at,
        "mode": delta.mode,
        "dryRun": dry_run,
        "dryRunDir": str(preview_root) if preview_root else None,
        "stateUpdated": state_updated,
        "llmEnabled": not no_llm,
        "llmDegraded": llm_degraded,
        "selectedModel": active_llm.selected_model if active_llm is not None else None,
        "healthSummary": health.to_summary_dict(),
        "deltaCounts": {
            "items": len(delta.changed_item_ids),
            "notes": len(delta.changed_note_ids),
            "annotations": len(delta.changed_annotation_ids),
        },
        "pendingOpsPath": str(pending_ops_path),
        "pendingOpsCount": len(ops_doc["ops"]),
        "rejectedOpsCount": len(rejected_ops),
        "blogDraftsCount": len(blog_drafts),
        "blogDrafts": [
            {
                "slug": d.slug,
                "title": d.title,
                "path": str(d.file_path),
                "imagesCount": len(d.copied_images),
            }
            for d in blog_drafts
        ],
        "weeklySummaryPath": str(weekly_summary_path),
        "latestSummaryPath": str(latest_summary_path),
        "deeptutorOutlinesCount": len(outlines),
        "deeptutorOutlines": [
            {
                "subject": o.subject,
                "workspace": o.workspace_display_name,
                "path": str(o.local_path),
                "syncKey": o.sync_key,
            }
            for o in outlines
        ],
        "deeptutorSync": dt_sync_summary,
        "zoteroNotify": notify_summary,
        "warnings": warnings,
    }


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Zotero 每周自动化核心流水线")
    parser.add_argument("--bootstrap", action="store_true", help="首次全库回溯处理所有现有条目、笔记与批注")
    parser.add_argument("--since", type=str, default=None, help="手动指定起始日期重跑（YYYY-MM-DD）")
    parser.add_argument("--dry-run", action="store_true", help="仅生成预览产物，不写正式目录、Notebook 与 state.json")
    parser.add_argument("--dry-run-dir", type=str, default=None, help="自定义 dry-run 预览输出目录")
    parser.add_argument("--no-llm", action="store_true", help="离线降级模式，不调用 agy acp 模型")
    parser.add_argument("--skip-deeptutor", action="store_true", help="跳过写入 DeepTutor Notebook")
    parser.add_argument("--skip-notify", action="store_true", help="跳过向 Zotero 本地端口发送通知")
    parser.add_argument("--json-summary", action="store_true", help="向 stdout 输出单行/格式化 JSON 摘要")

    # 路径覆写参数（便于隔离演练与测试）
    parser.add_argument("--zotero-sqlite", type=str, default=None, help="覆写 zotero.sqlite 路径")
    parser.add_argument("--zotero-storage-dir", type=str, default=None, help="覆写 Zotero storage 目录")
    parser.add_argument("--runtime-dir", type=str, default=None, help="覆写 runtime/weekly-automation 目录")
    parser.add_argument("--translated-cache-dir", type=str, default=None, help="覆写 pdf2zh translated 目录")
    parser.add_argument("--blog-drafts-dir", type=str, default=None, help="覆写 Astro 草稿输出目录")
    parser.add_argument("--deeptutor-home", type=str, default=None, help="覆写 DEEPTUTOR_HOME 路径")
    parser.add_argument("--deeptutor-sync-dir", type=str, default=None, help="覆写 DeepTutor 本地提纲归档目录")
    parser.add_argument("--deeptutor-python", type=str, default=None, help="覆写 DeepTutor .venv python 路径")
    parser.add_argument("--notify-url", type=str, default=None, help="覆写 Zotero 本地通知端点 URL")
    parser.add_argument("--agy-path", type=str, default=None, help="覆写 agy.exe 路径")
    return parser


def _format_text_summary(summary: dict[str, Any]) -> str:
    lines = [
        f"Zotero 每周自动化完成（批次 {summary['batchId']}，模式 {summary['mode']}）",
        f"- 增量统计：条目 {summary['deltaCounts']['items']}，笔记 {summary['deltaCounts']['notes']}，批注 {summary['deltaCounts']['annotations']}",
        f"- 待确认 Zotero 整理提案：{summary['pendingOpsCount']} 条（{summary['pendingOpsPath']}）",
        f"- 新增/更新博客草稿：{summary['blogDraftsCount']} 篇",
        f"- 本周总结：{summary['weeklySummaryPath']}",
        f"- DeepTutor 复习提纲：{summary['deeptutorOutlinesCount']} 份",
        f"- 水位线已更新：{'是' if summary['stateUpdated'] else ('否（模型降级保留旧水位线）' if summary.get('llmDegraded') else '否（dry-run）')}",
    ]
    if summary.get("warnings"):
        lines.append(f"- 告警（{len(summary['warnings'])} 条）：" + "；".join(summary["warnings"]))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = _build_arg_parser()
    args = parser.parse_args(argv)

    config = WeeklyAutomationConfig.from_env(
        zotero_sqlite=args.zotero_sqlite,
        zotero_storage_dir=args.zotero_storage_dir,
        runtime_dir=args.runtime_dir,
        translated_cache_dir=args.translated_cache_dir,
        blog_drafts_dir=args.blog_drafts_dir,
        deeptutor_home=args.deeptutor_home,
        deeptutor_sync_dir=args.deeptutor_sync_dir,
        deeptutor_python=args.deeptutor_python,
        zotero_notify_url=args.notify_url,
        agy_path=args.agy_path,
    )

    try:
        summary = run_pipeline(
            config,
            bootstrap=args.bootstrap,
            since=args.since,
            dry_run=args.dry_run,
            dry_run_dir=pathlib.Path(args.dry_run_dir) if args.dry_run_dir else None,
            no_llm=args.no_llm,
            skip_deeptutor=args.skip_deeptutor,
            skip_notify=args.skip_notify,
        )
    except Exception as exc:
        err_payload = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        if args.json_summary:
            sys.stdout.write(json.dumps(err_payload, ensure_ascii=False) + "\n")
        else:
            sys.stderr.write(f"[weekly-automation] 执行失败：{exc}\n")
        return 1

    if args.json_summary:
        sys.stdout.write(json.dumps(summary, ensure_ascii=False) + "\n")
    else:
        sys.stdout.write(_format_text_summary(summary) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
