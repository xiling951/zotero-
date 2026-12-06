"""DeepTutor Notebook 离线写入脚本（在目标 DeepTutor Python 虚拟环境下运行）。

接收 JSON 输入（--input <file> 或 stdin），按 display_name 动态匹配 DeepTutor 工作区
（未匹配则回退 General workspace），调用 DeepTutorApp(workspace_id=...) 在
「Zotero 每周复习提纲」Notebook 中按 metadata["sync_key"] 幂等新增或更新 reading 记录。
"""

from __future__ import annotations

import argparse
from contextlib import nullcontext
import json
import os
import pathlib
import sys
from typing import Any


def _load_payload(input_file: str | None) -> dict[str, Any]:
    if input_file:
        text = pathlib.Path(input_file).read_text(encoding="utf-8")
    else:
        text = sys.stdin.read()
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("输入负载必须是 JSON 对象")
    return data


def _resolve_workspace_id(
    workspaces: list[dict[str, Any]],
    target_display_name: str,
) -> tuple[str, str]:
    """按 display_name 精确/忽略大小写匹配未归档工作区；未匹配则回退 General workspace。"""
    wanted = (target_display_name or "").strip()
    wanted_lower = wanted.lower()

    active = [w for w in workspaces if isinstance(w, dict) and not w.get("archived")]

    # 1. 精确匹配 display_name
    for ws in active:
        if str(ws.get("display_name") or "").strip() == wanted and wanted:
            return str(ws["workspace_id"]), str(ws["display_name"])

    # 2. 忽略大小写匹配
    for ws in active:
        if str(ws.get("display_name") or "").strip().lower() == wanted_lower and wanted_lower:
            return str(ws["workspace_id"]), str(ws["display_name"])

    # 3. 回退 General workspace
    for ws in active:
        if str(ws.get("kind") or "").lower() == "general":
            return str(ws["workspace_id"]), str(ws.get("display_name") or "General workspace")
    for ws in active:
        if "general" in str(ws.get("display_name") or "").lower():
            return str(ws["workspace_id"]), str(ws.get("display_name") or "General workspace")

    if active:
        return str(active[0]["workspace_id"]), str(active[0].get("display_name") or active[0]["workspace_id"])
    raise RuntimeError("未找到任何可用的 DeepTutor 工作区。")


def _write_records(payload: dict[str, Any]) -> dict[str, Any]:
    deeptutor_home = str(payload.get("deeptutor_home") or "").strip()
    if deeptutor_home:
        os.environ["DEEPTUTOR_HOME"] = deeptutor_home

    # 确保在设置 DEEPTUTOR_HOME 后再导入 deeptutor 模块
    from deeptutor.app.facade import DeepTutorApp
    from deeptutor.services.workspace.service import get_content_workspace_service

    try:
        from deeptutor.services.workspace.activity import data_activity
    except Exception:
        data_activity = nullcontext

    notebook_name = str(payload.get("notebook_name") or "Zotero 每周复习提纲").strip()
    notebook_desc = str(
        payload.get("notebook_description") or "由 Zotero 每周自动化流水线同步生成的学科复习提纲"
    ).strip()
    records = payload.get("records") or []
    if not isinstance(records, list):
        raise ValueError("records 必须是数组")

    ws_service = get_content_workspace_service()
    workspaces = ws_service.list_workspaces()

    results: list[dict[str, Any]] = []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        wanted_ws = str(rec.get("workspace_display_name") or rec.get("subject") or "").strip()
        ws_id, resolved_ws_name = _resolve_workspace_id(workspaces, wanted_ws)

        sync_key = str(rec.get("sync_key") or "").strip()
        title = str(rec.get("title") or "Zotero 复习提纲").strip()
        summary = str(rec.get("summary") or "").strip()
        user_query = str(rec.get("user_query") or title).strip()
        output = str(rec.get("output") or "").strip()
        metadata = dict(rec.get("metadata") or {})
        if sync_key:
            metadata["sync_key"] = sync_key

        app = DeepTutorApp(workspace_id=ws_id)
        with app._workspace_context(), data_activity():
            notebook = app.notebooks.get_or_create_notebook(
                notebook_name,
                description=notebook_desc,
            )
        notebook_id = str(notebook["id"])
        full_nb = app.get_notebook(notebook_id) or notebook

        existing_record_id: str | None = None
        if sync_key:
            for existing in full_nb.get("records") or []:
                if not isinstance(existing, dict):
                    continue
                ex_meta = existing.get("metadata") or {}
                if isinstance(ex_meta, dict) and str(ex_meta.get("sync_key") or "") == sync_key:
                    existing_record_id = str(existing.get("id") or "")
                    break

        if existing_record_id:
            updated = app.update_record(
                notebook_id,
                existing_record_id,
                title=title,
                summary=summary,
                user_query=user_query,
                output=output,
                metadata=metadata,
            )
            action = "updated"
            record_id = str((updated or {}).get("id") or existing_record_id)
        else:
            created = app.add_record(
                notebook_ids=[notebook_id],
                record_type="reading",
                title=title,
                summary=summary,
                user_query=user_query,
                output=output,
                metadata=metadata,
            )
            action = "created"
            record_id = str((created.get("record") or {}).get("id") or "")

        results.append(
            {
                "sync_key": sync_key,
                "subject": str(rec.get("subject") or ""),
                "workspace_id": ws_id,
                "workspace_display_name": resolved_ws_name,
                "notebook_id": notebook_id,
                "notebook_name": notebook_name,
                "record_id": record_id,
                "action": action,
            }
        )

    return {"ok": True, "count": len(results), "results": results}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Write Zotero review outlines to DeepTutor Notebooks")
    parser.add_argument("--input", type=str, default=None, help="Path to JSON payload file (default: stdin)")
    args = parser.parse_args(argv)
    try:
        payload = _load_payload(args.input)
        result = _write_records(payload)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0
    except Exception as exc:
        err = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        sys.stdout.write(json.dumps(err, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
