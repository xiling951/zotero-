"""通过子进程调用 DeepTutor .venv 写入学科 Notebook 的标准库桥接层。"""

from __future__ import annotations

import dataclasses
import json
import os
import pathlib
import subprocess
from typing import Any

from .config import WeeklyAutomationConfig
from .generators import ReviewOutline


def _creation_flags() -> int:
    if os.name == "nt":
        return getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return 0


@dataclasses.dataclass
class DeepTutorSyncResult:
    ok: bool
    skipped: bool = False
    reason: str = ""
    results: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    error: str = ""


def sync_outlines_to_deeptutor(
    outlines: list[ReviewOutline],
    config: WeeklyAutomationConfig,
    *,
    dry_run: bool = False,
    timeout_sec: int = 90,
) -> DeepTutorSyncResult:
    """将生成的复习提纲通过独立子进程同步到 DeepTutor 对应学科工作区的 Notebook。"""
    if not outlines:
        return DeepTutorSyncResult(ok=True, skipped=True, reason="本周期无可同步的复习提纲")

    if dry_run:
        return DeepTutorSyncResult(
            ok=True,
            skipped=True,
            reason="dry-run 模式跳过写入 DeepTutor Notebook",
            results=[
                {
                    "sync_key": o.sync_key,
                    "subject": o.subject,
                    "workspace_display_name": o.workspace_display_name,
                    "action": "dry-run",
                }
                for o in outlines
            ],
        )

    py_exe = pathlib.Path(config.deeptutor_python)
    if not py_exe.is_file():
        return DeepTutorSyncResult(
            ok=False,
            error=f"未找到 DeepTutor 虚拟环境 Python：{py_exe}",
        )

    writer_script = pathlib.Path(__file__).resolve().parent / "deeptutor_notebook_writer.py"
    payload = {
        "deeptutor_home": str(config.deeptutor_home),
        "notebook_name": config.notebook_name,
        "records": [
            {
                "subject": o.subject,
                "workspace_display_name": o.workspace_display_name,
                "sync_key": o.sync_key,
                "title": o.title,
                "summary": o.summary,
                "user_query": o.user_query,
                "output": o.markdown,
                "metadata": {
                    "sync_key": o.sync_key,
                    "source": "zotero-weekly-automation",
                    "week_id": o.week_id,
                    "subject": o.subject,
                    "item_keys": o.item_keys,
                    "local_path": str(o.local_path),
                },
            }
            for o in outlines
        ],
    }

    env = os.environ.copy()
    env["DEEPTUTOR_HOME"] = str(config.deeptutor_home)
    env["PYTHONIOENCODING"] = "utf-8"

    try:
        proc = subprocess.run(
            [str(py_exe), str(writer_script)],
            input=json.dumps(payload, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=timeout_sec,
            creationflags=_creation_flags(),
        )
    except subprocess.TimeoutExpired:
        return DeepTutorSyncResult(
            ok=False,
            error=f"调用 DeepTutor Notebook 写入脚本超时（>{timeout_sec}s）。",
        )
    except OSError as exc:
        return DeepTutorSyncResult(
            ok=False,
            error=f"无法启动 DeepTutor 写入子进程：{exc}",
        )

    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()

    parsed: dict[str, Any] | None = None
    if stdout:
        # 兼容 DeepTutor 内部日志输出，从末尾逐行查找 JSON 结果
        for line in reversed(stdout.splitlines()):
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            try:
                cand = json.loads(line)
                if isinstance(cand, dict) and "ok" in cand:
                    parsed = cand
                    break
            except json.JSONDecodeError:
                continue

    if proc.returncode == 0 and parsed and parsed.get("ok"):
        return DeepTutorSyncResult(
            ok=True,
            results=list(parsed.get("results") or []),
        )

    err_msg = (
        str(parsed.get("error"))
        if isinstance(parsed, dict) and parsed.get("error")
        else (stderr or stdout or f"退出码 {proc.returncode}")
    )
    return DeepTutorSyncResult(
        ok=False,
        error=f"DeepTutor Notebook 同步失败：{err_msg[:500]}",
    )
