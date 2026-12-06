from collections import deque
from types import SimpleNamespace
from unittest.mock import patch
import threading
import time
import unittest

import server
from utils.task_manager import TaskManager


class MemoryHygieneTests(unittest.TestCase):
    def test_parse_max_concurrent_translations_defaults_and_bounds(self):
        self.assertEqual(server._parse_max_concurrent_translations(None, default=2), 2)
        self.assertEqual(server._parse_max_concurrent_translations('', default=2), 2)
        self.assertEqual(server._parse_max_concurrent_translations('invalid', default=2), 2)
        self.assertEqual(server._parse_max_concurrent_translations('0', default=2), 1)
        self.assertEqual(server._parse_max_concurrent_translations('-5', default=2), 1)
        self.assertEqual(server._parse_max_concurrent_translations('3', default=2), 3)

    def test_translation_semaphore_limits_concurrency_to_two_and_queues_excess(self):
        manager = TaskManager()
        sem = threading.BoundedSemaphore(2)
        lock = threading.Lock()
        active = 0
        max_active = 0
        entered = threading.Barrier(2, timeout=5)
        release_first_wave = threading.Event()
        third_started = threading.Event()

        def make_worker(idx):
            def worker():
                nonlocal active, max_active
                with lock:
                    active += 1
                    if active > max_active:
                        max_active = active
                if idx < 2:
                    entered.wait()
                    release_first_wave.wait(timeout=5)
                else:
                    third_started.set()
                with lock:
                    active -= 1
                return idx
            return worker

        for i in range(3):
            manager.add_task(f't{i}', {'taskId': f't{i}', 'status': '初始化中', 'message': ''})

        results = {}
        with patch.object(server, '_translation_semaphore', sem), \
             patch.object(server, 'MAX_CONCURRENT_TRANSLATIONS', 2), \
             patch.object(server, 'task_manager', manager):
            threads = []
            for i in range(2):
                t = threading.Thread(
                    target=lambda idx=i: results.__setitem__(
                        idx, server._run_with_translation_slot(f't{idx}', make_worker(idx))
                    )
                )
                t.start()
                threads.append(t)

            # Wait until first 2 tasks occupy both slots.
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with lock:
                    if active == 2:
                        break
                time.sleep(0.01)
            self.assertEqual(active, 2)

            # Launch 3rd task; it must queue rather than running concurrently.
            t3 = threading.Thread(
                target=lambda: results.__setitem__(
                    2, server._run_with_translation_slot('t2', make_worker(2))
                )
            )
            t3.start()
            threads.append(t3)

            time.sleep(0.08)
            self.assertFalse(third_started.is_set(), '3rd task must wait while 2 slots are occupied')
            task2_snapshot = next(x for x in manager.get_active_tasks_list() if x['taskId'] == 't2')
            self.assertEqual(task2_snapshot['status'], '排队等待中')

            release_first_wave.set()
            for t in threads:
                t.join(timeout=5)
                self.assertFalse(t.is_alive())

        self.assertTrue(third_started.is_set())
        self.assertEqual(max_active, 2)
        self.assertEqual(results, {0: 0, 1: 1, 2: 2})

    def test_translation_semaphore_releases_on_exception(self):
        sem = threading.BoundedSemaphore(1)

        def boom():
            raise RuntimeError('simulated crash')

        with patch.object(server, '_translation_semaphore', sem), \
             patch.object(server, 'MAX_CONCURRENT_TRANSLATIONS', 1):
            with self.assertRaisesRegex(RuntimeError, 'simulated crash'):
                server._run_with_translation_slot(None, boom)
            # Slot must be released so a follow-up call succeeds immediately.
            result = server._run_with_translation_slot(None, lambda: 'recovered')
            self.assertEqual(result, 'recovered')

    def test_winexe_stderr_lines_bounded_deque(self):
        self.assertEqual(server.STDERR_MAX_LINES, 500)

        fake_lines = [f'line-{i}\n' for i in range(1200)]

        class FakeStderr:
            def __init__(self, lines):
                self._iter = iter(lines)
                self.closed = False

            def __iter__(self):
                return self._iter

            def close(self):
                self.closed = True

        captured_error = []

        class FakeProcess:
            def __init__(self):
                self.stderr = FakeStderr(fake_lines)

            def wait(self):
                return 1

        fake_args = SimpleNamespace(
            enable_venv=False,
            enable_winexe=True,
            winexe_path=r'C:\fake\pdf2zh.exe',
            winexe_attach_console=True,
        )
        translator = server.PDFTranslator(fake_args)
        config = SimpleNamespace(
            service='openai',
            qps=1,
            sourceLang='en',
            targetLang='zh',
            no_watermark=True,
            skip_last_pages=0,
            no_dual=True,
            no_mono=False,
            trans_first=False,
            skip_clean=False,
            disable_rich_text_translate=False,
            enhance_compatibility=False,
            save_auto_extracted_glossary=False,
            disable_glossary=False,
            dual_mode='LR',
            translate_table_text=False,
            ocr=False,
            auto_ocr=False,
            font_family='',
            pool_size=1,
            update_config_file=lambda _path: None,
        )

        def fake_extract_value_error(stderr_text):
            captured_error.append(stderr_text)
            return None

        with patch.object(server, 'args', fake_args, create=True), \
             patch.object(server, 'apply_layout_policy', lambda *_a, **_kw: None), \
             patch.object(server.os.path, 'exists', return_value=True), \
             patch.object(server.os.path, 'isfile', return_value=False), \
             patch.object(server.os.path, 'isdir', return_value=False), \
             patch.object(server.subprocess, 'Popen', return_value=FakeProcess()), \
             patch.object(server.sys.stderr, 'write'), \
             patch.object(server.sys.stderr, 'flush'), \
             patch.object(translator, '_extract_value_error', side_effect=fake_extract_value_error):
            with self.assertRaises(RuntimeError):
                translator.translate_pdf_next('in.pdf', config)

        self.assertEqual(len(captured_error), 1)
        kept = captured_error[0].splitlines()
        self.assertEqual(len(kept), server.STDERR_MAX_LINES)
        self.assertEqual(kept[0], 'line-700')
        self.assertEqual(kept[-1], 'line-1199')


if __name__ == '__main__':
    unittest.main()
