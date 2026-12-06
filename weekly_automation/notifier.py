"""Zotero 本地待审提案刷新通知客户端（非阻塞、失败静默跳过）。"""

from __future__ import annotations

import dataclasses
import json
import urllib.error
import urllib.request
from typing import Any


@dataclasses.dataclass
class NotifyResult:
    sent: bool
    skipped: bool
    status_code: int | None = None
    reason: str = ""


def notify_zotero_pending_ops(
    url: str,
    payload: dict[str, Any] | None = None,
    *,
    timeout_sec: float = 2.0,
) -> NotifyResult:
    """向 Zotero 本地插件端点发送刷新提示条通知；若 Zotero 未运行则静默跳过。"""
    target = (url or "").strip()
    if not target:
        return NotifyResult(sent=False, skipped=True, reason="未配置通知 URL")

    body = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        target,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Zotero-Allowed-Request": "1",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            status = getattr(resp, "status", 200)
            return NotifyResult(
                sent=200 <= status < 300,
                skipped=False,
                status_code=status,
                reason="ok" if 200 <= status < 300 else f"HTTP {status}",
            )
    except urllib.error.HTTPError as exc:
        return NotifyResult(
            sent=False,
            skipped=True,
            status_code=exc.code,
            reason=f"Zotero 端点返回 HTTP {exc.code}，已跳过通知",
        )
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return NotifyResult(
            sent=False,
            skipped=True,
            reason=f"Zotero 未运行或本地端点不可达，已跳过通知（{exc}）",
        )
