"""Validate reviewed terms and provide a per-job CSV; never accept client paths."""
import csv
import functools
from pathlib import Path
import tempfile


def validate_terms(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > 2000:
        raise ValueError('已确认术语表无效或超过 2000 条，请按领域筛选。')
    result = {}
    for record in value:
        if not isinstance(record, dict):
            raise ValueError('术语表记录必须包含原词和译名。')
        source, target = record.get('source'), record.get('target')
        aliases = record.get('aliases', [])
        if not isinstance(aliases, list) or len(aliases) > 20:
            raise ValueError('术语别名无效。')
        for original in [source, *aliases]:
            if (not isinstance(original, str) or not 2 <= len(original.strip()) < 160
                    or not isinstance(target, str) or not 1 <= len(target.strip()) < 160
                    or any(ord(c) < 32 or ord(c) == 127 for c in original + target)):
                raise ValueError('术语原词、译名或别名含无效字符。')
            original, translated = original.strip(), target.strip()
            key = original.casefold()
            if key in result and result[key][1] != translated:
                raise ValueError('术语别名存在冲突，请在术语库中明确取舍。')
            result[key] = (original, translated)
    if len(result) > 6000:
        raise ValueError('术语及别名总计超过 6000 条。')
    return list(result.values())


def with_reviewed_glossary(function):
    @functools.wraps(function)
    def wrapped(self, input_path, config, *args, **kwargs):
        terms = getattr(config, 'reviewed_terminology', [])
        if not terms:
            return function(self, input_path, config, *args, **kwargs)
        with tempfile.TemporaryDirectory(prefix='zotero-reviewed-terms-', ignore_cleanup_errors=True) as directory:
            path = Path(directory) / 'reviewed.csv'
            with path.open('w', encoding='utf-8-sig', newline='') as output:
                writer = csv.writer(output)
                writer.writerow(['source', 'target', 'tgt_lng'])
                writer.writerows((source, target, config.targetLang) for source, target in terms)
            config.reviewed_glossary_path = str(path)
            try:
                return function(self, input_path, config, *args, **kwargs)
            finally:
                del config.reviewed_glossary_path
    return wrapped


def glossary_cli_args(config, layout_runtime):
    path = getattr(config, 'reviewed_glossary_path', None)
    # Prior translations may predate the user's newly confirmed terminology.
    # Do not let a renderer cache silently return an old wording.
    return (['--glossary-files' if layout_runtime else '--glossaries', path, '--ignore-cache']
            if path else [])
