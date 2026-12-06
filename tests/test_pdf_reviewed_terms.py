from pathlib import Path
import csv
import importlib.util
import json
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('guard', ROOT / 'tools/pdf_reviewed_terms.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReviewedGuardTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        path = Path(self.temp.name) / 'terms.csv'
        with path.open('w', encoding='utf-8-sig', newline='') as stream:
            writer = csv.writer(stream); writer.writerow(['source', 'target']); writer.writerow(['threshold voltage', '阈值电压（统一术语）'])
        self.guard = module.ReviewedTermGuard([path])
        self.prompt = 'Rules\n## Here is the input:\n' + json.dumps([{'id': 0, 'input': 'The threshold voltage changes.'}])

    def tearDown(self):
        self.temp.cleanup()

    def test_one_correction_preserves_exact_target(self):
        calls = []
        def model(prompt):
            calls.append(prompt)
            return json.dumps([{'id': 0, 'output': '阈值电压变化。' if len(calls) == 1 else '阈值电压（统一术语）变化。'}])
        result = self.guard.checked_call(model, self.prompt)
        self.assertIn('统一术语', json.loads(result)[0]['output'])
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.guard.report()['correctionCalls'], 1)

    def test_failed_correction_blocks_document_even_if_renderer_catches(self):
        with self.assertRaises(ValueError):
            self.guard.checked_call(lambda _: '[{"id":0,"output":"阈值电压变化。"}]', self.prompt)
        with self.assertRaises(ValueError):
            self.guard.assert_valid()

    def test_code_placeholders_and_unrelated_words_are_not_rewritten(self):
        prompt = 'Now translate the following text:\n<code>threshold voltage</code> {threshold voltage} unrelated'
        calls = []
        result = self.guard.checked_call(lambda p: calls.append(p) or '原样代码', prompt)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0], prompt)
        self.assertEqual(result, '原样代码')


if __name__ == '__main__':
    unittest.main()
