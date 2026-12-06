"""Bridge tests use generated scans and a deterministic engine, never user PDFs."""
from pathlib import Path
import json
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_text_layer import build_scan, ScriptedEngine
from zotero_worker import atomic_json, perform_job, recover_jobs, worker_lock


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'scanned 中文.pdf'
        self.truth = build_scan(self.source, pages=2)

    def request(self, name='job', pages='1'):
        folder = self.root / 'runtime/ocr-jobs' / name
        request = folder / 'request.json'
        atomic_json(request, {'source': str(self.source), 'pages': pages})
        return request

    def state(self, request):
        return json.loads((request.parent / 'state.json').read_text(encoding='utf-8'))

    def test_verified_partial_result_and_stable_identity(self):
        original = self.source.read_bytes()
        first, second = self.request(), self.request('second')
        self.assertEqual(perform_job(first, ScriptedEngine([self.truth])), 0)
        self.assertEqual(perform_job(second, ScriptedEngine([self.truth])), 0)
        state = self.state(first)
        self.assertEqual(state['status'], 'ready')
        self.assertTrue(state['report']['verification']['passed'])
        self.assertTrue(state['report']['partial'])
        self.assertEqual(state['report']['pageCount'], 2)
        self.assertEqual(state['resultKey'], self.state(second)['resultKey'])
        self.assertTrue(self.state(second)['progress']['event'] == 'verifying')
        self.assertEqual(self.source.read_bytes(), original)

    def test_failure_has_no_importable_result(self):
        request = self.request(pages='1-999')
        self.assertEqual(perform_job(request, ScriptedEngine([self.truth])), 1)
        self.assertEqual(self.state(request)['status'], 'failed')
        self.assertFalse((request.parent / 'result.pdf').exists())

    def test_cancel_before_run(self):
        request = self.request()
        (request.parent / 'cancel').touch()
        self.assertEqual(perform_job(request, ScriptedEngine([self.truth])), 130)
        self.assertEqual(self.state(request)['status'], 'cancelled')
        self.assertFalse((request.parent / 'result.pdf').exists())

    def test_failed_page_is_not_importable(self):
        request = self.request()
        self.assertEqual(perform_job(request, ScriptedEngine([self.truth], fail_on=(1,))), 2)
        self.assertEqual(self.state(request)['status'], 'failed')
        self.assertEqual(self.state(request)['report']['failedPages'], [1])

    def test_recovery_does_not_interrupt_live_worker(self):
        request = self.request()
        path = request.parent / 'state.json'
        atomic_json(path, {'status': 'running'})
        with worker_lock(request.parent.parent):
            recover_jobs(request.parent.parent)
            self.assertEqual(self.state(request)['status'], 'running')
        recover_jobs(request.parent.parent)
        self.assertEqual(self.state(request)['status'], 'interrupted')


if __name__ == '__main__':
    unittest.main()
