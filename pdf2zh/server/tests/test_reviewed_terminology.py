import csv
from pathlib import Path
from types import SimpleNamespace
import unittest

from utils.reviewed_terminology import validate_terms, with_reviewed_glossary, glossary_cli_args


class ReviewedTerminologyTests(unittest.TestCase):
    def test_renderer_contract_and_stale_cache_protection(self):
        config = SimpleNamespace(reviewed_glossary_path='controlled.csv')
        self.assertEqual(glossary_cli_args(config, True), ['--glossary-files', 'controlled.csv', '--ignore-cache'])
        self.assertEqual(glossary_cli_args(config, False), ['--glossaries', 'controlled.csv', '--ignore-cache'])
        self.assertEqual(glossary_cli_args(SimpleNamespace(), True), [])
    def test_aliases_conflicts_and_no_client_path(self):
        rows = validate_terms([{'source': 'threshold voltage', 'target': '阈值电压', 'aliases': ['Vth']}])
        self.assertEqual(rows, [('threshold voltage', '阈值电压'), ('Vth', '阈值电压')])
        with self.assertRaises(ValueError):
            validate_terms('C:/private/file.csv')
        with self.assertRaises(ValueError):
            validate_terms([{'source': 'MOSFET', 'target': '场效应管'}, {'source': 'mosfet', 'target': '另一个词'}])
        with self.assertRaises(ValueError):
            validate_terms([{'source': 'x\ncommand', 'target': '坏记录'}])

    def test_job_csv_available_only_during_call_and_removed_on_error(self):
        paths = []

        class Runner:
            @with_reviewed_glossary
            def translate(self, input_path, config, fail=False):
                path = Path(config.reviewed_glossary_path); paths.append(path)
                with path.open(encoding='utf-8-sig', newline='') as stream:
                    rows = list(csv.DictReader(stream))
                if fail:
                    raise RuntimeError('controlled translator failure')
                return rows

        config = SimpleNamespace(reviewed_terminology=[('threshold voltage', '阈值电压')], targetLang='zh-CN')
        rows = Runner().translate('fixture.pdf', config)
        self.assertEqual(rows[0], {'source': 'threshold voltage', 'target': '阈值电压', 'tgt_lng': 'zh-CN'})
        self.assertFalse(paths[0].exists())
        self.assertFalse(hasattr(config, 'reviewed_glossary_path'))
        with self.assertRaises(RuntimeError):
            Runner().translate('fixture.pdf', config, fail=True)
        self.assertFalse(paths[-1].exists())
        self.assertFalse(hasattr(config, 'reviewed_glossary_path'))


if __name__ == '__main__':
    unittest.main()
