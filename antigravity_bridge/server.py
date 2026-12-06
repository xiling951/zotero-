"""Local HTTP-to-ACP stdio bridge for Zotero AI Sidebar Antigravity companion mode.

Uses Python 3.11+ standard library only. Listens strictly on 127.0.0.1 and
manages a lazy, isolated `agy acp --stdio` child process with bounded LRU
sessions, idle process reclamation, and unconditional permission rejection.
"""

from __future__ import annotations

import argparse
import collections
import dataclasses
import hashlib
import json
import os
import pathlib
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

BRIDGE_SERVICE_NAME = "zotero-antigravity-bridge"
BRIDGE_VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8895
DEFAULT_IDLE_TIMEOUT_SEC = 600
DEFAULT_MAX_SESSIONS = 4
DEFAULT_MODEL = "gemini-3.8-flash-low"
MODELS_CACHE_TTL_SEC = 300.0
MAX_REQUEST_BYTES = 40 * 1024 * 1024
MAX_IMAGES_PER_PROMPT = 32
MAX_IMAGE_CHARS = 32 * 1024 * 1024

FALLBACK_MODELS: list[dict[str, str]] = [
    {"id": "gemini-3.8-flash-low", "name": "Gemini 3.8 Flash (Low)"},
    {"id": "gemini-3.8-flash-medium", "name": "Gemini 3.8 Flash (Medium)"},
    {"id": "gemini-3.8-flash-high", "name": "Gemini 3.8 Flash (High)"},
    {"id": "gemini-4-argon-low", "name": "Gemini 4 Argon (Low)"},
    {"id": "gemini-4-carbon-low", "name": "Gemini 4 Carbon (Low)"},
    {"id": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)"},
]

_DATA_URL_RE = re.compile(r"^data:([^;,]+);base64,(.+)$", re.DOTALL | re.IGNORECASE)
_REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent


def resolve_agy_path(explicit: str | None = None) -> str | None:
    """Locate the official Antigravity CLI binary (`agy` / `agy.exe`)."""
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_path = os.environ.get("ANTIGRAVITY_CLI_PATH", "").strip()
    if env_path:
        candidates.append(env_path)
    for name in ("agy.exe", "agy"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        candidates.append(os.path.join(local_app_data, "agy", "bin", "agy.exe"))
    home = pathlib.Path.home()
    candidates.append(str(home / ".local" / "bin" / "agy"))
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            return os.path.abspath(candidate)
    return None


def parse_models_output(output: str) -> list[dict[str, str]]:
    """Parse `agy models` stdout (`<slug>\\t<label>`) into model descriptors."""
    models: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw_line in output.splitlines():
        line = raw_line.strip()
        if not line or "\t" not in line:
            continue
        slug, label = line.split("\t", 1)
        slug = slug.strip()
        label = label.strip() or slug
        if not slug or slug in seen or " " in slug:
            continue
        seen.add(slug)
        models.append({"id": slug, "name": label})
    return models


def _creation_flags() -> int:
    if os.name == "nt":
        return getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return 0


def _short_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", errors="replace")).hexdigest()[:24]


def _normalize_message_parts(msg: dict[str, Any]) -> tuple[str, list[dict[str, str]]]:
    """Extract plain text and image dataUrl entries from a Zotero/OpenAI message."""
    texts: list[str] = []
    images: list[dict[str, str]] = []
    content = msg.get("content")
    if isinstance(content, str):
        if content:
            texts.append(content)
    elif isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype in ("text", "input_text", "output_text"):
                text_val = block.get("text")
                if isinstance(text_val, str) and text_val:
                    texts.append(text_val)
            elif btype in ("image_url", "input_image"):
                url = block.get("image_url")
                if isinstance(url, dict):
                    url = url.get("url")
                if isinstance(url, str) and url:
                    images.append({"dataUrl": url})
            elif btype == "image" and isinstance(block.get("data"), str):
                mime = str(block.get("mimeType") or "image/png")
                images.append({"data": block["data"], "mimeType": mime})
    raw_images = msg.get("images")
    if isinstance(raw_images, list):
        for img in raw_images:
            if isinstance(img, dict):
                if isinstance(img.get("dataUrl"), str) and img["dataUrl"]:
                    images.append({"dataUrl": img["dataUrl"]})
                elif isinstance(img.get("data"), str) and img["data"]:
                    images.append({
                        "data": img["data"],
                        "mimeType": str(img.get("mimeType") or "image/png"),
                    })
    return "\n".join(texts), images


def _hash_messages(messages: list[dict[str, Any]]) -> str:
    h = hashlib.sha256()
    for msg in messages:
        role = str(msg.get("role") or "user")
        text, images = _normalize_message_parts(msg)
        h.update(role.encode("utf-8"))
        h.update(b"\x00")
        h.update(text.encode("utf-8", errors="replace"))
        h.update(b"\x00")
        for img in images:
            data = img.get("dataUrl") or img.get("data") or ""
            h.update(hashlib.sha256(data.encode("ascii", errors="ignore")).digest())
        h.update(b"\x01")
    return h.hexdigest()[:32]


def _to_acp_image_block(img: dict[str, str]) -> dict[str, str] | None:
    if "data" in img and img["data"]:
        mime = str(img.get("mimeType") or "image/png").strip() or "image/png"
        return {"type": "image", "data": img["data"].strip(), "mimeType": mime}
    data_url = str(img.get("dataUrl") or "").strip()
    if not data_url:
        return None
    match = _DATA_URL_RE.match(data_url)
    if not match:
        return None
    mime = match.group(1).strip().lower()
    if not mime.startswith("image/"):
        mime = "image/png"
    b64 = re.sub(r"\s+", "", match.group(2))
    if not b64:
        return None
    return {"type": "image", "data": b64, "mimeType": mime}


def build_prompt_blocks(messages: list[dict[str, Any]], is_replay: bool) -> list[dict[str, str]]:
    """Build ACP `session/prompt` content blocks from one or more messages."""
    blocks: list[dict[str, str]] = []
    image_count = 0
    image_chars = 0

    def append_images(imgs: list[dict[str, str]]) -> None:
        nonlocal image_count, image_chars
        for img in imgs:
            block = _to_acp_image_block(img)
            if not block:
                continue
            image_count += 1
            image_chars += len(block["data"])
            if image_count > MAX_IMAGES_PER_PROMPT or image_chars > MAX_IMAGE_CHARS:
                raise ValueError("本次图片数量或体积过大，请减少图片后重试。")
            blocks.append(block)

    if not messages:
        return blocks

    if not is_replay and len(messages) == 1:
        text, imgs = _normalize_message_parts(messages[0])
        if text:
            blocks.append({"type": "text", "text": text})
        append_images(imgs)
        if not blocks:
            blocks.append({"type": "text", "text": "请结合附带内容回答。"})
        return blocks

    # Multiple messages (fresh session replay or multi-part delta):
    # format prior turns cleanly while preserving native image blocks.
    transcript_parts: list[str] = []
    collected_images: list[dict[str, str]] = []
    for idx, msg in enumerate(messages):
        role = str(msg.get("role") or "user").lower()
        text, imgs = _normalize_message_parts(msg)
        is_last_user = idx == len(messages) - 1 and role == "user"
        if is_last_user and len(messages) > 1:
            if transcript_parts:
                transcript_parts.append(f"[Current user request]\n{text}".strip())
            elif text:
                transcript_parts.append(text)
        else:
            label = "User" if role == "user" else "Assistant" if role == "assistant" else "System"
            if text:
                transcript_parts.append(f"[{label}]\n{text}")
        if imgs:
            collected_images.extend(imgs)

    combined_text = "\n\n".join(part for part in transcript_parts if part)
    if combined_text:
        blocks.append({"type": "text", "text": combined_text})
    append_images(collected_images)
    if not blocks:
        blocks.append({"type": "text", "text": "请结合附带内容回答。"})
    return blocks


def extract_usage_event(payload: Any) -> dict[str, Any] | None:
    """Normalize ACP usage metadata (from result or session/update) to sidebar usage chunk."""
    if not isinstance(payload, dict):
        return None
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        usage = payload.get("tokenUsage")
    if not isinstance(usage, dict):
        if any(k in payload for k in ("inputTokens", "outputTokens", "input_tokens", "output_tokens")):
            usage = payload
        else:
            return None

    def pick(*keys: str) -> int | None:
        for k in keys:
            val = usage.get(k)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                return int(val)
        return None

    inp = pick("inputTokens", "input_tokens", "promptTokens", "prompt_tokens")
    out = pick("outputTokens", "output_tokens", "completionTokens", "completion_tokens")
    cache_read = pick("cachedReadTokens", "cached_read_tokens", "cachedTokens", "cached_tokens")
    if cache_read is None and isinstance(usage.get("input_tokens_details"), dict):
        val = usage["input_tokens_details"].get("cached_tokens")
        if isinstance(val, (int, float)):
            cache_read = int(val)
    if inp is None and out is None and cache_read is None:
        return None
    event: dict[str, Any] = {
        "type": "usage",
        "input": inp or 0,
        "output": out or 0,
    }
    if cache_read is not None:
        event["cacheRead"] = cache_read
    return event


@dataclasses.dataclass
class _SessionEntry:
    session_key: str
    acp_session_id: str
    model_id: str
    system_prompt_hash: str
    last_sent_len: int
    sent_prefix_hash: str
    last_used: float


class ACPBridgeError(RuntimeError):
    """Error raised during ACP lifecycle or request handling."""


class ACPManager:
    """Manages a single lazy `agy acp --stdio` child process and bounded LRU sessions."""

    def __init__(
        self,
        agy_path: str | None = None,
        gemini_dir: str | pathlib.Path | None = None,
        work_dir: str | pathlib.Path | None = None,
        idle_timeout_sec: float = DEFAULT_IDLE_TIMEOUT_SEC,
        max_sessions: int = DEFAULT_MAX_SESSIONS,
        command_override: list[str] | None = None,
        models_command_override: list[str] | None = None,
    ) -> None:
        self._explicit_agy_path = agy_path
        self._command_override = list(command_override) if command_override else None
        self._models_command_override = list(models_command_override) if models_command_override else None
        if gemini_dir is None:
            env_gemini = os.environ.get("ANTIGRAVITY_BRIDGE_GEMINI_DIR", "").strip()
            self.gemini_dir = pathlib.Path(env_gemini) if env_gemini else (_REPO_ROOT / "runtime" / "antigravity-bridge-gemini")
        else:
            self.gemini_dir = pathlib.Path(gemini_dir)
        if work_dir is None:
            env_work = os.environ.get("ANTIGRAVITY_BRIDGE_WORK_DIR", "").strip()
            if env_work:
                self.work_dir = pathlib.Path(env_work)
            elif gemini_dir is not None:
                self.work_dir = self.gemini_dir.parent / (self.gemini_dir.name + "-work")
            else:
                self.work_dir = _REPO_ROOT / "runtime" / "antigravity-bridge-work"
        else:
            self.work_dir = pathlib.Path(work_dir)

        self.idle_timeout_sec = max(1.0, float(idle_timeout_sec))
        self.max_sessions = max(1, int(max_sessions))

        self._lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._stderr_tail: collections.deque[str] = collections.deque(maxlen=40)
        self._next_id = 1
        self._pending: dict[int, tuple[threading.Event, dict[str, Any]]] = {}
        self._stream_queues: dict[str, queue.Queue[dict[str, Any]]] = {}
        self._sessions: collections.OrderedDict[str, _SessionEntry] = collections.OrderedDict()
        self._session_locks: dict[str, threading.Lock] = {}
        self._active_requests = 0
        self._last_activity = time.monotonic()
        self._blocked_permissions = 0
        self._closed = False

        self._models_cache_lock = threading.Lock()
        self._models_cache: list[dict[str, str]] | None = None
        self._models_cache_ts = 0.0

        self._watchdog_stop = threading.Event()
        self._watchdog_thread = threading.Thread(
            target=self._watchdog_loop, name="acp-idle-watchdog", daemon=True
        )
        self._watchdog_thread.start()

    @property
    def agy_path(self) -> str | None:
        if self._command_override:
            return self._command_override[0]
        return resolve_agy_path(self._explicit_agy_path)

    def health_status(self) -> dict[str, Any]:
        with self._lock:
            agy = self.agy_path
            active_proc = self._proc is not None and self._proc.poll() is None
            return {
                "status": "ok",
                "service": BRIDGE_SERVICE_NAME,
                "version": BRIDGE_VERSION,
                "agyPath": agy,
                "agyAvailable": bool(agy and (self._command_override or os.path.isfile(agy))),
                "activeProcess": active_proc,
                "activeSessions": len(self._sessions) if active_proc else 0,
                "idleTimeoutSec": int(self.idle_timeout_sec),
                "blockedPermissions": self._blocked_permissions,
            }

    def list_models(self, force_refresh: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        with self._models_cache_lock:
            if (
                not force_refresh
                and self._models_cache is not None
                and (now - self._models_cache_ts) < MODELS_CACHE_TTL_SEC
            ):
                return {
                    "models": list(self._models_cache),
                    "defaultModel": DEFAULT_MODEL,
                }

        cmd: list[str] | None = None
        if self._models_command_override:
            cmd = list(self._models_command_override)
        else:
            agy = self.agy_path
            if agy:
                cmd = [agy, "models"]

        models: list[dict[str, str]] = []
        if cmd:
            self.work_dir.mkdir(parents=True, exist_ok=True)
            try:
                proc = subprocess.run(
                    cmd,
                    cwd=str(self.work_dir),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=20,
                    creationflags=_creation_flags(),
                )
                if proc.returncode == 0:
                    models = parse_models_output(proc.stdout)
            except Exception:
                models = []

        if not models:
            return {
                "models": list(FALLBACK_MODELS),
                "defaultModel": DEFAULT_MODEL,
                "fallback": True,
            }

        with self._models_cache_lock:
            self._models_cache = list(models)
            self._models_cache_ts = time.monotonic()
        return {
            "models": models,
            "defaultModel": DEFAULT_MODEL,
        }

    def _build_acp_command(self) -> list[str]:
        if self._command_override:
            return list(self._command_override)
        agy = self.agy_path
        if not agy:
            raise ACPBridgeError(
                "未找到官方 Antigravity CLI（agy.exe）。请先安装并登录 agy，或设置环境变量 ANTIGRAVITY_CLI_PATH。"
            )
        return [
            agy,
            "acp",
            "--stdio",
            "--include-default-customizations=false",
            f"--gemini-dir={str(self.gemini_dir)}",
        ]

    def _ensure_process(self) -> None:
        with self._lock:
            if self._closed:
                raise ACPBridgeError("Antigravity 桥接服务正在关闭。")
            if self._proc is not None and self._proc.poll() is None:
                return
            self._cleanup_dead_process_locked()
            self.gemini_dir.mkdir(parents=True, exist_ok=True)
            self.work_dir.mkdir(parents=True, exist_ok=True)
            cmd = self._build_acp_command()
            try:
                child_env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(self.work_dir),
                    env=child_env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    creationflags=_creation_flags(),
                )
            except OSError as exc:
                raise ACPBridgeError(f"无法启动 Antigravity CLI 进程：{exc}") from exc

            self._proc = proc
            self._sessions.clear()
            self._pending.clear()
            self._stderr_tail.clear()
            self._last_activity = time.monotonic()

            self._reader_thread = threading.Thread(
                target=self._stdout_loop, args=(proc,), name="acp-stdout-reader", daemon=True
            )
            self._reader_thread.start()
            self._stderr_thread = threading.Thread(
                target=self._stderr_loop, args=(proc,), name="acp-stderr-reader", daemon=True
            )
            self._stderr_thread.start()

        # Perform ACP initialize handshake outside the main lock.
        try:
            self._rpc_call(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": BRIDGE_SERVICE_NAME,
                        "version": BRIDGE_VERSION,
                    },
                },
                timeout=30.0,
            )
        except Exception as exc:
            self.shutdown_process()
            raise ACPBridgeError(f"Antigravity ACP 握手失败：{exc}") from exc

    def _cleanup_dead_process_locked(self) -> None:
        self._proc = None
        self._sessions.clear()
        for req_id, (ev, box) in list(self._pending.items()):
            box["error"] = {"code": -32000, "message": "ACP subprocess exited unexpectedly"}
            ev.set()
        self._pending.clear()
        for q in list(self._stream_queues.values()):
            q.put({"_internal_error": "Antigravity 子进程已退出，请重试。"})
        self._stream_queues.clear()

    def _send_json(self, obj: dict[str, Any]) -> None:
        payload = json.dumps(obj, ensure_ascii=False) + "\n"
        with self._write_lock:
            proc = self._proc
            if proc is None or proc.poll() is not None or proc.stdin is None:
                raise ACPBridgeError("Antigravity ACP 进程未运行。")
            try:
                proc.stdin.write(payload)
                proc.stdin.flush()
            except OSError as exc:
                raise ACPBridgeError(f"写入 Antigravity ACP 进程失败：{exc}") from exc

    def _rpc_call(self, method: str, params: dict[str, Any], timeout: float = 60.0) -> dict[str, Any]:
        with self._lock:
            req_id = self._next_id
            self._next_id += 1
            ev = threading.Event()
            box: dict[str, Any] = {}
            self._pending[req_id] = (ev, box)
        try:
            self._send_json({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        except Exception:
            with self._lock:
                self._pending.pop(req_id, None)
            raise
        if not ev.wait(timeout=timeout):
            with self._lock:
                self._pending.pop(req_id, None)
            raise ACPBridgeError(f"Antigravity ACP 请求超时（{method}）。")
        if "error" in box:
            err = box["error"]
            msg = err.get("message") if isinstance(err, dict) else str(err)
            raise ACPBridgeError(f"Antigravity 返回错误（{method}）：{msg}")
        return box.get("result") if isinstance(box.get("result"), dict) else {}

    def _send_notification(self, method: str, params: dict[str, Any]) -> None:
        try:
            self._send_json({"jsonrpc": "2.0", "method": method, "params": params})
        except Exception:
            pass

    def _handle_server_request(self, msg: dict[str, Any]) -> None:
        req_id = msg.get("id")
        method = str(msg.get("method") or "")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method == "session/request_permission":
            with self._lock:
                self._blocked_permissions += 1
                sid = params.get("sessionId")
                q = self._stream_queues.get(sid) if isinstance(sid, str) else None
            try:
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"outcome": {"outcome": "cancelled"}},
                })
            except Exception:
                pass
            if q is not None:
                q.put({
                    "type": "status",
                    "message": "伴读安全保护已拦截模型的本机操作请求（只读伴读模式）。",
                })
            return

        # Reject any other agent-initiated RPC (e.g., filesystem/terminal requests).
        try:
            self._send_json({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32001,
                    "message": f"Method {method} is disabled in Zotero read-only companion mode.",
                },
            })
        except Exception:
            pass

    def _handle_notification(self, msg: dict[str, Any]) -> None:
        method = msg.get("method")
        if method != "session/update":
            return
        params = msg.get("params")
        if not isinstance(params, dict):
            return
        sid = params.get("sessionId")
        if not isinstance(sid, str):
            return
        with self._lock:
            q = self._stream_queues.get(sid)
        if q is None:
            return
        update = params.get("update")
        if not isinstance(update, dict):
            return
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            content = update.get("content")
            texts: list[str] = []
            if isinstance(content, dict):
                if content.get("type") == "text" and isinstance(content.get("text"), str):
                    texts.append(content["text"])
            elif isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                        texts.append(item["text"])
            text = "".join(texts)
            if text:
                q.put({"type": "text_delta", "text": text})
        elif kind == "usage_update":
            usage_ev = extract_usage_event(update)
            if usage_ev:
                q.put(usage_ev)

    def _stdout_loop(self, proc: subprocess.Popen[str]) -> None:
        assert proc.stdout is not None
        try:
            for raw_line in proc.stdout:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if "method" in msg and "id" in msg:
                    self._handle_server_request(msg)
                elif "method" in msg:
                    self._handle_notification(msg)
                elif "id" in msg:
                    req_id = msg["id"]
                    with self._lock:
                        pending = self._pending.pop(req_id, None)
                    if pending is not None:
                        ev, box = pending
                        if "error" in msg:
                            box["error"] = msg["error"]
                        else:
                            box["result"] = msg.get("result")
                        ev.set()
        finally:
            with self._lock:
                if self._proc is proc:
                    self._cleanup_dead_process_locked()

    def _stderr_loop(self, proc: subprocess.Popen[str]) -> None:
        assert proc.stderr is not None
        try:
            for line in proc.stderr:
                cleaned = line.strip()
                if cleaned:
                    self._stderr_tail.append(cleaned[:400])
        except Exception:
            pass

    def _close_acp_session_best_effort(self, acp_session_id: str) -> None:
        try:
            self._rpc_call("session/close", {"sessionId": acp_session_id}, timeout=5.0)
        except Exception:
            pass

    def reset_sessions(self, session_key: str | None = None, shutdown_process: bool = False) -> int:
        to_close: list[str] = []
        with self._lock:
            if session_key:
                entry = self._sessions.pop(session_key, None)
                if entry is not None:
                    to_close.append(entry.acp_session_id)
            else:
                for entry in self._sessions.values():
                    to_close.append(entry.acp_session_id)
                self._sessions.clear()
        for sid in to_close:
            self._close_acp_session_best_effort(sid)
        if shutdown_process:
            self.shutdown_process()
        return len(to_close)

    def _get_session_lock(self, session_key: str) -> threading.Lock:
        with self._lock:
            lock = self._session_locks.get(session_key)
            if lock is None:
                lock = threading.Lock()
                self._session_locks[session_key] = lock
            return lock

    def stream_chat(
        self,
        session_key: str,
        model: str,
        system_prompt: str,
        messages: list[dict[str, Any]],
        cancel_event: threading.Event,
    ):
        """Yield SSE event dicts for a chat turn, reusing ACP session when valid."""
        if not messages:
            yield {"type": "error", "message": "消息列表为空，无法发起提问。"}
            return

        target_model = (model or "").strip() or DEFAULT_MODEL
        sys_prompt = (system_prompt or "").strip()
        sys_hash = _short_hash(sys_prompt)
        skey = (session_key or "").strip() or f"default-{sys_hash[:12]}"

        session_lock = self._get_session_lock(skey)
        with session_lock:
            with self._lock:
                self._active_requests += 1
                self._last_activity = time.monotonic()
            acp_sid: str | None = None
            prompt_req_id: int | None = None
            completed_ok = False
            cancelled_sent = False
            entry: _SessionEntry | None = None
            try:
                self._ensure_process()

                # Determine whether we can reuse an existing ACP session and send delta only.
                delta_messages: list[dict[str, Any]] | None = None
                evicted_sids: list[str] = []

                with self._lock:
                    existing = self._sessions.get(skey)
                    if existing is not None and existing.system_prompt_hash == sys_hash:
                        if (
                            existing.last_sent_len > 0
                            and len(messages) > existing.last_sent_len
                            and _hash_messages(messages[: existing.last_sent_len]) == existing.sent_prefix_hash
                        ):
                            next_idx = existing.last_sent_len
                            # Skip the single assistant reply ACP itself produced for the prior turn.
                            if (
                                next_idx < len(messages)
                                and str(messages[next_idx].get("role") or "").lower() == "assistant"
                            ):
                                next_idx += 1
                            if next_idx < len(messages):
                                entry = existing
                                delta_messages = messages[next_idx:]
                                self._sessions.move_to_end(skey)
                    if entry is None and existing is not None:
                        self._sessions.pop(skey, None)
                        evicted_sids.append(existing.acp_session_id)

                for old_sid in evicted_sids:
                    self._close_acp_session_best_effort(old_sid)

                if entry is None:
                    # Enforce bounded LRU capacity before opening a new ACP session.
                    lru_to_close: list[str] = []
                    with self._lock:
                        while len(self._sessions) >= self.max_sessions:
                            _, old_entry = self._sessions.popitem(last=False)
                            lru_to_close.append(old_entry.acp_session_id)
                    for old_sid in lru_to_close:
                        self._close_acp_session_best_effort(old_sid)

                    new_params: dict[str, Any] = {
                        "cwd": str(self.work_dir),
                        "mcpServers": [],
                    }
                    if sys_prompt:
                        new_params["_meta"] = {
                            "antigravity": {"systemPrompt": {"append": sys_prompt}}
                        }
                    created = self._rpc_call("session/new", new_params, timeout=45.0)
                    new_sid = created.get("sessionId")
                    if not isinstance(new_sid, str) or not new_sid:
                        raise ACPBridgeError("Antigravity 未返回有效的会话 ID。")
                    current_model = ""
                    models_info = created.get("models")
                    if isinstance(models_info, dict) and isinstance(models_info.get("currentModelId"), str):
                        current_model = models_info["currentModelId"]
                    entry = _SessionEntry(
                        session_key=skey,
                        acp_session_id=new_sid,
                        model_id=current_model,
                        system_prompt_hash=sys_hash,
                        last_sent_len=0,
                        sent_prefix_hash="",
                        last_used=time.monotonic(),
                    )
                    with self._lock:
                        self._sessions[skey] = entry
                    delta_messages = messages
                    is_replay = len(messages) > 1
                else:
                    is_replay = False

                acp_sid = entry.acp_session_id

                if entry.model_id != target_model:
                    self._rpc_call(
                        "session/set_model",
                        {"sessionId": acp_sid, "modelId": target_model},
                        timeout=30.0,
                    )
                    entry.model_id = target_model

                assert delta_messages is not None
                prompt_blocks = build_prompt_blocks(delta_messages, is_replay=is_replay)

                event_q: queue.Queue[dict[str, Any]] = queue.Queue()
                with self._lock:
                    self._stream_queues[acp_sid] = event_q
                    prompt_req_id = self._next_id
                    self._next_id += 1
                    done_ev = threading.Event()
                    done_box: dict[str, Any] = {}
                    self._pending[prompt_req_id] = (done_ev, done_box)

                def _watch_completion() -> None:
                    done_ev.wait()
                    event_q.put({"_rpc_done": True, "box": done_box})

                watcher = threading.Thread(target=_watch_completion, daemon=True)
                watcher.start()

                self._send_json({
                    "jsonrpc": "2.0",
                    "id": prompt_req_id,
                    "method": "session/prompt",
                    "params": {"sessionId": acp_sid, "prompt": prompt_blocks},
                })

                saw_usage = False

                while True:
                    if cancel_event.is_set() and not cancelled_sent:
                        cancelled_sent = True
                        self._send_notification("session/cancel", {"sessionId": acp_sid})
                    try:
                        item = event_q.get(timeout=0.25)
                    except queue.Empty:
                        if cancel_event.is_set():
                            break
                        continue

                    if "_internal_error" in item:
                        yield {"type": "error", "message": item["_internal_error"]}
                        break

                    if "_rpc_done" in item:
                        box = item["box"]
                        if "error" in box:
                            err = box["error"]
                            msg = err.get("message") if isinstance(err, dict) else str(err)
                            yield {"type": "error", "message": f"Antigravity 请求失败：{msg}"}
                        else:
                            result = box.get("result")
                            if not saw_usage:
                                usage_ev = extract_usage_event(result)
                                if usage_ev:
                                    saw_usage = True
                                    yield usage_ev
                            completed_ok = not cancel_event.is_set()
                            if completed_ok:
                                yield {"type": "done"}
                        break

                    if item.get("type") == "usage":
                        saw_usage = True
                    yield item

                if completed_ok:
                    entry.last_sent_len = len(messages)
                    entry.sent_prefix_hash = _hash_messages(messages)
                    entry.last_used = time.monotonic()
            except ValueError as exc:
                yield {"type": "error", "message": str(exc)}
            except ACPBridgeError as exc:
                yield {"type": "error", "message": str(exc)}
            except Exception as exc:
                yield {"type": "error", "message": f"Antigravity 桥接异常：{exc}"}
            finally:
                if not completed_ok and cancel_event.is_set() and acp_sid is not None:
                    if not cancelled_sent:
                        self._send_notification("session/cancel", {"sessionId": acp_sid})
                    with self._lock:
                        if entry is not None and self._sessions.get(skey) is entry:
                            self._sessions.pop(skey, None)
                    self._close_acp_session_best_effort(acp_sid)
                with self._lock:
                    if acp_sid is not None:
                        self._stream_queues.pop(acp_sid, None)
                    if prompt_req_id is not None:
                        self._pending.pop(prompt_req_id, None)
                    self._active_requests = max(0, self._active_requests - 1)
                    self._last_activity = time.monotonic()

    def _watchdog_loop(self) -> None:
        poll_interval = min(5.0, max(0.25, self.idle_timeout_sec / 4.0))
        while not self._watchdog_stop.wait(timeout=poll_interval):
            should_reclaim = False
            with self._lock:
                if (
                    self._proc is not None
                    and self._proc.poll() is None
                    and self._active_requests == 0
                    and (time.monotonic() - self._last_activity) >= self.idle_timeout_sec
                ):
                    should_reclaim = True
            if should_reclaim:
                self.shutdown_process()

    def shutdown_process(self) -> None:
        sids: list[str] = []
        proc: subprocess.Popen[str] | None = None
        with self._lock:
            proc = self._proc
            if proc is None:
                return
            for entry in self._sessions.values():
                sids.append(entry.acp_session_id)
            self._sessions.clear()
        if proc.poll() is None:
            for sid in sids:
                self._close_acp_session_best_effort(sid)
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except Exception:
                    pass
        with self._lock:
            if self._proc is proc:
                self._cleanup_dead_process_locked()

    def close(self) -> None:
        self._closed = True
        self._watchdog_stop.set()
        self.shutdown_process()


class BridgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], manager: ACPManager) -> None:
        self.manager = manager
        super().__init__(server_address, BridgeRequestHandler)


class BridgeRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        # Concise request log to stderr (never prints user content or secrets).
        sys.stderr.write(f"[antigravity-bridge] {self.command} {self.path} - {format % args}\n")
        sys.stderr.flush()

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def _read_json_body(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return {}
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > MAX_REQUEST_BYTES:
            raise ValueError("Request body exceeds maximum allowed size")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def do_GET(self) -> None:  # noqa: N802
        server: BridgeHTTPServer = self.server  # type: ignore[assignment]
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._send_json(HTTPStatus.OK, server.manager.health_status())
            return
        if path == "/v1/models":
            force = "refresh=1" in self.path or "refresh=true" in self.path
            self._send_json(HTTPStatus.OK, server.manager.list_models(force_refresh=force))
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        server: BridgeHTTPServer = self.server  # type: ignore[assignment]
        path = self.path.split("?", 1)[0]
        if path == "/v1/sessions/reset":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            session_key = body.get("sessionKey")
            shutdown_proc = bool(body.get("shutdownProcess", False))
            closed = server.manager.reset_sessions(
                session_key=str(session_key) if session_key else None,
                shutdown_process=shutdown_proc,
            )
            self._send_json(HTTPStatus.OK, {"status": "ok", "closed": closed})
            return

        if path == "/v1/chat/stream":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            messages = body.get("messages")
            if not isinstance(messages, list) or not messages:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "messages must be a non-empty list"})
                return
            session_key = str(body.get("sessionKey") or "")
            model = str(body.get("model") or DEFAULT_MODEL)
            system_prompt = str(body.get("systemPrompt") or "")

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "close")
            self.end_headers()

            cancel_event = threading.Event()
            try:
                for event in server.manager.stream_chat(
                    session_key=session_key,
                    model=model,
                    system_prompt=system_prompt,
                    messages=messages,
                    cancel_event=cancel_event,
                ):
                    frame = f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")
                    try:
                        self.wfile.write(frame)
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                        cancel_event.set()
                        break
            finally:
                cancel_event.set()
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    manager: ACPManager | None = None,
) -> BridgeHTTPServer:
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("Antigravity bridge only allows loopback host bindings (127.0.0.1).")
    mgr = manager or ACPManager()
    return BridgeHTTPServer((host, port), mgr)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Zotero AI Sidebar -> Antigravity ACP local bridge")
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("ANTIGRAVITY_BRIDGE_PORT", str(DEFAULT_PORT))),
        help=f"Loopback port on 127.0.0.1 (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--idle-timeout",
        type=float,
        default=float(os.environ.get("ANTIGRAVITY_IDLE_TIMEOUT_SEC", str(DEFAULT_IDLE_TIMEOUT_SEC))),
        help=f"Idle timeout in seconds before reclaiming agy process (default: {DEFAULT_IDLE_TIMEOUT_SEC})",
    )
    parser.add_argument(
        "--max-sessions",
        type=int,
        default=DEFAULT_MAX_SESSIONS,
        help=f"Maximum cached ACP sessions (default: {DEFAULT_MAX_SESSIONS})",
    )
    parser.add_argument(
        "--agy-path",
        type=str,
        default=None,
        help="Optional explicit path to agy.exe",
    )
    parser.add_argument(
        "--gemini-dir",
        type=str,
        default=None,
        help="Isolated empty directory passed to agy --gemini-dir",
    )
    parser.add_argument(
        "--work-dir",
        type=str,
        default=None,
        help="Isolated empty working directory for agy subprocess",
    )
    args = parser.parse_args(argv)

    manager = ACPManager(
        agy_path=args.agy_path,
        gemini_dir=args.gemini_dir,
        work_dir=args.work_dir,
        idle_timeout_sec=args.idle_timeout,
        max_sessions=args.max_sessions,
    )
    server = create_server(DEFAULT_HOST, args.port, manager)

    def _handle_stop(signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    sys.stderr.write(
        f"[antigravity-bridge] listening on http://{DEFAULT_HOST}:{args.port} "
        f"(idleTimeout={int(args.idle_timeout)}s, agyAvailable={manager.health_status()['agyAvailable']})\n"
    )
    sys.stderr.flush()
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        manager.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
