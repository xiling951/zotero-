"""轻量级 Antigravity ACP 批处理客户端（复用 antigravity_bridge.server.ACPManager）。"""

from __future__ import annotations

import json
import pathlib
import re
import threading
import uuid
from typing import Any, Callable, Sequence

from antigravity_bridge.server import ACPBridgeError, ACPManager

from .config import DEFAULT_PREFERRED_MODELS

_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


class ACPBatchError(RuntimeError):
    """批处理调用模型或校验输出失败时抛出的异常。"""


def _safe_mtime(path: pathlib.Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def cleanup_old_conversations(gemini_dir: pathlib.Path, keep: int = 10) -> int:
    """清理持久化 agy-gemini 隔离目录中超过上限的旧会话数据库文件（含伴生 -wal/-shm），防止磁盘膨胀。"""
    if keep < 0:
        keep = 0
    candidate_dirs = [
        gemini_dir / "conversations",
        gemini_dir / "antigravity-cli" / "conversations",
    ]
    removed = 0
    for conv_dir in candidate_dirs:
        if not conv_dir.is_dir():
            continue
        files = [
            p
            for p in conv_dir.iterdir()
            if p.is_file() and p.suffix.lower() in (".db", ".pb", ".sqlite", ".sqlite3")
        ]
        if len(files) <= keep:
            continue
        files.sort(key=lambda p: (_safe_mtime(p), p.name), reverse=True)
        for stale in files[keep:]:
            try:
                stale.unlink()
                removed += 1
            except OSError:
                pass
            if stale.suffix.lower() in (".db", ".sqlite", ".sqlite3"):
                for sidecar_suffix in ("-wal", "-shm"):
                    sidecar = pathlib.Path(f"{stale}{sidecar_suffix}")
                    try:
                        if sidecar.is_file():
                            sidecar.unlink()
                    except OSError:
                        pass
    return removed


def extract_json_payload(raw_text: str) -> Any:
    """从模型文本中提取合法 JSON（兼容 ```json``` 代码块与首尾说明文字）。"""
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("模型返回为空，无法解析 JSON。")

    # 1. 直接解析
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass

    # 2. 提取 fenced code block 中的 JSON
    for match in _FENCED_JSON_RE.finditer(text):
        candidate = match.group(1).strip()
        if not candidate:
            continue
        try:
            return json.loads(candidate)
        except json.JSONDecodeError:
            continue

    # 3. 尝试从最外层括号截取 JSON 对象或数组
    for open_ch, close_ch in (("{", "}"), ("[", "]")):
        start = text.find(open_ch)
        end = text.rfind(close_ch)
        if start != -1 and end > start:
            candidate = text[start : end + 1]
            try:
                return json.loads(candidate)
            except json.JSONDecodeError:
                continue

    raise ValueError("未能从模型输出中提取合法 JSON。")


def select_preferred_model(
    available_ids: Sequence[str],
    preferred_models: Sequence[str] = DEFAULT_PREFERRED_MODELS,
    default_model_id: str | None = None,
) -> str | None:
    """按优先列表从可用模型中择优选择轻量模型；无匹配时回退 default_model_id 或首个可用模型。"""
    available = [m.strip() for m in available_ids if isinstance(m, str) and m.strip()]
    available_set = set(available)
    for pref in preferred_models:
        if pref in available_set:
            return pref
    if default_model_id and default_model_id.strip():
        return default_model_id.strip()
    for mid in available:
        if "low" in mid.lower() or "flash" in mid.lower():
            return mid
    return available[0] if available else None


class ACPBatchClient:
    """单次批处理生命周期的 ACP 客户端，退出时保证关闭底层 agy.exe 进程。"""

    def __init__(
        self,
        *,
        gemini_dir: pathlib.Path,
        work_dir: pathlib.Path,
        agy_path: str | None = None,
        preferred_models: Sequence[str] = DEFAULT_PREFERRED_MODELS,
        max_kept_conversations: int = 10,
        command_override: list[str] | None = None,
        models_command_override: list[str] | None = None,
        idle_timeout_sec: float = 120.0,
        prompt_timeout_sec: float = 180.0,
    ) -> None:
        self.gemini_dir = pathlib.Path(gemini_dir)
        self.work_dir = pathlib.Path(work_dir)
        self.preferred_models = tuple(preferred_models) or DEFAULT_PREFERRED_MODELS
        self.max_kept_conversations = max_kept_conversations
        self.prompt_timeout_sec = max(0.1, float(prompt_timeout_sec))
        self._selected_model: str | None = None
        self._closed = False
        self._manager = ACPManager(
            agy_path=agy_path,
            gemini_dir=self.gemini_dir,
            work_dir=self.work_dir,
            idle_timeout_sec=idle_timeout_sec,
            max_sessions=2,
            command_override=command_override,
            models_command_override=models_command_override,
        )

    def __enter__(self) -> "ACPBatchClient":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    @property
    def selected_model(self) -> str | None:
        return self._selected_model

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._manager.close()
        finally:
            cleanup_old_conversations(self.gemini_dir, keep=self.max_kept_conversations)

    def _probe_session_models(self) -> tuple[list[str], str | None]:
        """当 `agy models` 不可用或 set_model 失败时，通过 session/new 探测真实可用模型与默认模型。"""
        self._manager._ensure_process()
        created = self._manager._rpc_call(
            "session/new",
            {"cwd": str(self.work_dir), "mcpServers": []},
            timeout=45.0,
        )
        sid = created.get("sessionId")
        try:
            models_info = created.get("models")
            available: list[str] = []
            current_id: str | None = None
            if isinstance(models_info, dict):
                raw_cur = models_info.get("currentModelId")
                if isinstance(raw_cur, str) and raw_cur.strip():
                    current_id = raw_cur.strip()
                raw_avail = models_info.get("availableModels")
                if isinstance(raw_avail, list):
                    for entry in raw_avail:
                        if isinstance(entry, dict):
                            mid = entry.get("modelId") or entry.get("id")
                            if isinstance(mid, str) and mid.strip():
                                available.append(mid.strip())
                        elif isinstance(entry, str) and entry.strip():
                            available.append(entry.strip())
            return available, current_id
        finally:
            if isinstance(sid, str) and sid:
                self._manager._close_acp_session_best_effort(sid)

    def resolve_model(self) -> str:
        """动态解析本次批处理应使用的轻量模型 ID。"""
        if self._selected_model:
            return self._selected_model

        # 优先使用 `agy models`（非静态 fallback）
        info = self._manager.list_models(force_refresh=True)
        if not info.get("fallback"):
            ids = [str(m.get("id") or "") for m in (info.get("models") or []) if isinstance(m, dict)]
            chosen = select_preferred_model(ids, self.preferred_models)
            if chosen:
                self._selected_model = chosen
                return chosen

        # 若 `agy models` 未返回有效列表，通过 session/new 实时查询
        try:
            avail_ids, default_id = self._probe_session_models()
            chosen = select_preferred_model(avail_ids, self.preferred_models, default_model_id=default_id)
            if chosen:
                self._selected_model = chosen
                return chosen
        except Exception:
            pass

        self._selected_model = self.preferred_models[0]
        return self._selected_model

    def _run_once(self, system_prompt: str, user_prompt: str, model_id: str) -> str:
        session_key = f"weekly-{uuid.uuid4().hex[:12]}"
        cancel_event = threading.Event()
        timed_out = threading.Event()

        def _on_timeout() -> None:
            timed_out.set()
            cancel_event.set()
            try:
                self._manager.shutdown_process()
            except Exception:
                pass

        timer = threading.Timer(self.prompt_timeout_sec, _on_timeout)
        timer.daemon = True
        timer.start()

        chunks: list[str] = []
        error_msg: str | None = None
        try:
            for event in self._manager.stream_chat(
                session_key=session_key,
                model=model_id,
                system_prompt=system_prompt,
                messages=[{"role": "user", "content": user_prompt}],
                cancel_event=cancel_event,
            ):
                etype = event.get("type")
                if etype == "text_delta":
                    chunks.append(str(event.get("text") or ""))
                elif etype == "error":
                    error_msg = str(event.get("message") or "ACP 请求失败")
                    break
        finally:
            timer.cancel()

        if timed_out.is_set():
            try:
                self._manager.shutdown_process()
            except Exception:
                pass
            raise ACPBatchError(
                f"Antigravity ACP 单次请求超时（>{self.prompt_timeout_sec:g}s），已强制关闭底层进程。"
            )

        # 每次调用独立无状态，主动回收会话
        try:
            self._manager.reset_sessions(session_key=session_key, shutdown_process=False)
        except Exception:
            pass
        if error_msg:
            raise ACPBatchError(error_msg)
        return "".join(chunks).strip()

    def complete(self, system_prompt: str, user_prompt: str) -> str:
        """发起单次无状态文本生成；若 set_model 不被支持则自动回退到 session/new 默认模型。"""
        model_id = self.resolve_model()
        try:
            return self._run_once(system_prompt, user_prompt, model_id)
        except (ACPBatchError, ACPBridgeError) as first_exc:
            msg = str(first_exc).lower()
            if "set_model" in msg or "model" in msg:
                # 尝试探测 session/new 默认模型并回退
                try:
                    avail_ids, default_id = self._probe_session_models()
                    fallback_candidates: list[str] = []
                    for pref in self.preferred_models:
                        if pref != model_id and (not avail_ids or pref in avail_ids):
                            fallback_candidates.append(pref)
                    if default_id and default_id != model_id and default_id not in fallback_candidates:
                        fallback_candidates.append(default_id)
                    for cand in fallback_candidates:
                        try:
                            text = self._run_once(system_prompt, user_prompt, cand)
                            self._selected_model = cand
                            return text
                        except (ACPBatchError, ACPBridgeError):
                            continue
                except Exception:
                    pass
            raise ACPBatchError(str(first_exc)) from first_exc

    def complete_json(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        validator: Callable[[Any], None] | None = None,
        max_retries: int = 1,
    ) -> Any:
        """发起结构化 JSON 请求并校验；格式异常自动重试 max_retries 次。"""
        last_err: Exception | None = None
        prompt = user_prompt
        for attempt in range(max_retries + 1):
            raw = self.complete(system_prompt, prompt)
            try:
                parsed = extract_json_payload(raw)
                if validator is not None:
                    validator(parsed)
                return parsed
            except Exception as exc:
                last_err = exc
                if attempt < max_retries:
                    prompt = (
                        f"{user_prompt}\n\n"
                        f"【格式修正】你上一次输出未能通过 JSON 校验（原因：{exc}）。"
                        "请只返回严格合法的 JSON，不要附加任何解释或多余字符。"
                    )
        raise ACPBatchError(f"模型 JSON 输出校验失败（已重试 {max_retries} 次）：{last_err}")
