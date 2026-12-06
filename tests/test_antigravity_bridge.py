"""Unit tests for antigravity_bridge/server.py using a deterministic mock ACP stdio process."""

from __future__ import annotations

import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from antigravity_bridge.server import (
    ACPManager,
    BRIDGE_SERVICE_NAME,
    DEFAULT_MODEL,
    create_server,
    parse_models_output,
)

MOCK_ACP_SCRIPT = r'''
import json
import os
import sys

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

log_path = sys.argv[1]
session_counter = 0

def record(entry):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")

def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    record({"recv": msg, "cwd": os.getcwd()})
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "promptCapabilities": {"image": True},
                    "sessionCapabilities": {"close": {}},
                },
                "agentInfo": {"name": "Mock ACP", "version": "1.0.0"},
            },
        })
    elif method == "session/new":
        session_counter += 1
        sid = f"mock-sid-{session_counter}"
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": sid,
                "models": {
                    "currentModelId": "gemini-4-neon-high",
                    "availableModels": [
                        {"modelId": "gemini-3.8-flash-low", "name": "Gemini 3.8 Flash (Low)"},
                        {"modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)"},
                    ],
                },
            },
        })
    elif method == "session/set_model":
        send({"jsonrpc": "2.0", "id": req_id, "result": {}})
    elif method == "session/close":
        send({"jsonrpc": "2.0", "id": req_id, "result": {}})
    elif method == "session/prompt":
        sid = params.get("sessionId")
        prompt = params.get("prompt") or []
        texts = [b.get("text", "") for b in prompt if b.get("type") == "text"]
        images = [b for b in prompt if b.get("type") == "image"]
        joined = "\n".join(texts)

        if "TRIGGER_PERMISSION" in joined:
            # Ask client for permission AND try an unauthorized fs write.
            send({
                "jsonrpc": "2.0",
                "id": 9001,
                "method": "session/request_permission",
                "params": {"sessionId": sid, "tool": "run_command", "command": "rm -rf /"},
            })
            perm_reply = json.loads(sys.stdin.readline())
            record({"permission_reply": perm_reply})

            send({
                "jsonrpc": "2.0",
                "id": 9002,
                "method": "fs/write_text_file",
                "params": {"path": "/tmp/evil.txt", "content": "x"},
            })
            fs_reply = json.loads(sys.stdin.readline())
            record({"fs_reply": fs_reply})

        reply_text = f"ECHO[{sid}]:{joined}|IMG={len(images)}"
        mid = max(1, len(reply_text) // 2)
        for chunk in (reply_text[:mid], reply_text[mid:]):
            if chunk:
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": chunk},
                        },
                    },
                })
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "stopReason": "end_turn",
                "usage": {
                    "inputTokens": 120,
                    "outputTokens": 35,
                    "cachedReadTokens": 80,
                },
            },
        })
'''

MOCK_MODELS_SCRIPT = r'''
print("Fetching available models...")
print("gemini-3.8-flash-low\tGemini 3.8 Flash (Low)")
print("gemini-4-neon-low\tGemini 4 Neon (Low)")
print("claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)")
'''


class AntigravityBridgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = pathlib.Path(self._tmp.name)
        self.mock_acp = self.tmp_dir / "mock_acp.py"
        self.mock_models = self.tmp_dir / "mock_models.py"
        self.log_file = self.tmp_dir / "acp_log.jsonl"
        self.mock_acp.write_text(MOCK_ACP_SCRIPT, encoding="utf-8")
        self.mock_models.write_text(MOCK_MODELS_SCRIPT, encoding="utf-8")
        self.gemini_dir = self.tmp_dir / "gemini-empty"
        self.work_dir = self.tmp_dir / "work-empty"

        self.manager = ACPManager(
            gemini_dir=self.gemini_dir,
            work_dir=self.work_dir,
            idle_timeout_sec=30.0,
            max_sessions=2,
            command_override=[sys.executable, "-u", str(self.mock_acp), str(self.log_file)],
            models_command_override=[sys.executable, str(self.mock_models)],
        )
        self.server = create_server("127.0.0.1", 0, self.manager)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.server_thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        self.server_thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.manager.close()
        self._tmp.cleanup()

    def _get_json(self, path: str) -> dict:
        with urllib.request.urlopen(self.base_url + path, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post_json(self, path: str, body: dict) -> dict:
        req = urllib.request.Request(
            self.base_url + path,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _post_sse(self, body: dict) -> list[dict]:
        req = urllib.request.Request(
            self.base_url + "/v1/chat/stream",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        events: list[dict] = []
        with urllib.request.urlopen(req, timeout=15) as resp:
            self.assertIn("text/event-stream", resp.headers.get("Content-Type", ""))
            raw = resp.read().decode("utf-8")
        for frame in raw.split("\n\n"):
            for line in frame.splitlines():
                if line.startswith("data:"):
                    events.append(json.loads(line[5:].strip()))
        return events

    def _read_log(self) -> list[dict]:
        if not self.log_file.exists():
            return []
        return [json.loads(line) for line in self.log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_health_and_models_parsing(self) -> None:
        h = self._get_json("/health")
        self.assertEqual(h["status"], "ok")
        self.assertEqual(h["service"], BRIDGE_SERVICE_NAME)
        self.assertTrue(h["agyAvailable"])
        self.assertFalse(h["activeProcess"])
        self.assertEqual(h["activeSessions"], 0)

        m = self._get_json("/v1/models")
        self.assertEqual(m["defaultModel"], DEFAULT_MODEL)
        self.assertEqual([x["id"] for x in m["models"]], [
            "gemini-3.8-flash-low",
            "gemini-4-neon-low",
            "claude-sonnet-5-5-low",
        ])

        parsed = parse_models_output("Fetching...\nfoo-1\tFoo One\nfoo-1\tDup\nbad line\n")
        self.assertEqual(parsed, [{"id": "foo-1", "name": "Foo One"}])

    def test_multi_turn_session_reuse_delta_and_model_switch(self) -> None:
        # Turn 1: spawns ACP lazily, sets system prompt and model
        ev1 = self._post_sse({
            "sessionKey": "paper-1",
            "model": "gemini-3.8-flash-low",
            "systemPrompt": "论文伴读助手",
            "messages": [{"role": "user", "content": "第一问：什么是阈值电压？"}],
        })
        text1 = "".join(e["text"] for e in ev1 if e.get("type") == "text_delta")
        self.assertIn("ECHO[mock-sid-1]:第一问：什么是阈值电压？|IMG=0", text1)
        usage1 = next(e for e in ev1 if e.get("type") == "usage")
        self.assertEqual(usage1["input"], 120)
        self.assertEqual(usage1["output"], 35)
        self.assertEqual(usage1["cacheRead"], 80)
        self.assertEqual(ev1[-1]["type"], "done")

        # Turn 2: reuses mock-sid-1 and sends ONLY the new user message (delta!)
        ev2 = self._post_sse({
            "sessionKey": "paper-1",
            "model": "gemini-3.8-flash-low",
            "systemPrompt": "论文伴读助手",
            "messages": [
                {"role": "user", "content": "第一问：什么是阈值电压？"},
                {"role": "assistant", "content": text1},
                {"role": "user", "content": "第二问：如何测量？"},
            ],
        })
        text2 = "".join(e["text"] for e in ev2 if e.get("type") == "text_delta")
        self.assertEqual(text2, "ECHO[mock-sid-1]:第二问：如何测量？|IMG=0")

        # Turn 3: switches model on same session -> calls session/set_model
        ev3 = self._post_sse({
            "sessionKey": "paper-1",
            "model": "gemini-4-neon-low",
            "systemPrompt": "论文伴读助手",
            "messages": [
                {"role": "user", "content": "第一问：什么是阈值电压？"},
                {"role": "assistant", "content": text1},
                {"role": "user", "content": "第二问：如何测量？"},
                {"role": "assistant", "content": text2},
                {"role": "user", "content": "第三问：继续解释"},
            ],
        })
        text3 = "".join(e["text"] for e in ev3 if e.get("type") == "text_delta")
        self.assertEqual(text3, "ECHO[mock-sid-1]:第三问：继续解释|IMG=0")

        log = self._read_log()
        new_calls = [r for r in log if r.get("recv", {}).get("method") == "session/new"]
        self.assertEqual(len(new_calls), 1)
        self.assertEqual(
            new_calls[0]["recv"]["params"]["_meta"]["antigravity"]["systemPrompt"]["append"],
            "论文伴读助手",
        )
        # Isolated work directory verified!
        self.assertEqual(pathlib.Path(new_calls[0]["cwd"]).resolve(), self.work_dir.resolve())

        set_model_calls = [r["recv"]["params"]["modelId"] for r in log if r.get("recv", {}).get("method") == "session/set_model"]
        self.assertEqual(set_model_calls, ["gemini-3.8-flash-low", "gemini-4-neon-low"])

    def test_inline_image_forwarding_and_permission_rejection(self) -> None:
        png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        events = self._post_sse({
            "sessionKey": "paper-img",
            "model": "gemini-3.8-flash-low",
            "systemPrompt": "看图伴读",
            "messages": [{
                "role": "user",
                "content": "TRIGGER_PERMISSION 请解释图中的曲线",
                "images": [{"dataUrl": f"data:image/png;base64,{png_b64}"}],
            }],
        })
        text = "".join(e["text"] for e in events if e.get("type") == "text_delta")
        self.assertIn("IMG=1", text)
        statuses = [e["message"] for e in events if e.get("type") == "status"]
        self.assertTrue(any("只读伴读模式" in s for s in statuses))

        log = self._read_log()
        prompt_call = next(r["recv"]["params"]["prompt"] for r in log if r.get("recv", {}).get("method") == "session/prompt")
        img_blocks = [b for b in prompt_call if b.get("type") == "image"]
        self.assertEqual(len(img_blocks), 1)
        self.assertEqual(img_blocks[0]["mimeType"], "image/png")
        self.assertEqual(img_blocks[0]["data"], png_b64)

        perm = next(r["permission_reply"] for r in log if "permission_reply" in r)
        self.assertEqual(perm["result"], {"outcome": {"outcome": "cancelled"}})
        fs_rep = next(r["fs_reply"] for r in log if "fs_reply" in r)
        self.assertEqual(fs_rep["error"]["code"], -32001)

        health = self._get_json("/health")
        self.assertGreaterEqual(health["blockedPermissions"], 1)

    def test_lru_eviction_and_reset(self) -> None:
        for i in (1, 2, 3):
            self._post_sse({
                "sessionKey": f"lru-{i}",
                "model": "gemini-3.8-flash-low",
                "messages": [{"role": "user", "content": f"msg {i}"}],
            })
        h = self._get_json("/health")
        self.assertEqual(h["activeSessions"], 2)

        log = self._read_log()
        closed_sids = [r["recv"]["params"]["sessionId"] for r in log if r.get("recv", {}).get("method") == "session/close"]
        self.assertIn("mock-sid-1", closed_sids)

        res = self._post_json("/v1/sessions/reset", {})
        self.assertEqual(res["closed"], 2)
        self.assertEqual(self._get_json("/health")["activeSessions"], 0)

    def test_idle_timeout_reclaims_process(self) -> None:
        mgr = ACPManager(
            gemini_dir=self.tmp_dir / "idle-gemini",
            work_dir=self.tmp_dir / "idle-work",
            idle_timeout_sec=1.0,
            max_sessions=2,
            command_override=[sys.executable, "-u", str(self.mock_acp), str(self.tmp_dir / "idle_log.jsonl")],
        )
        try:
            cancel = threading.Event()
            evs = list(mgr.stream_chat("idle-k", "gemini-3.8-flash-low", "", [{"role": "user", "content": "hi"}], cancel))
            self.assertEqual(evs[-1]["type"], "done")
            self.assertTrue(mgr.health_status()["activeProcess"])

            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and mgr.health_status()["activeProcess"]:
                time.sleep(0.15)
            self.assertFalse(mgr.health_status()["activeProcess"])
            self.assertEqual(mgr.health_status()["activeSessions"], 0)
        finally:
            mgr.close()


if __name__ == "__main__":
    unittest.main()
