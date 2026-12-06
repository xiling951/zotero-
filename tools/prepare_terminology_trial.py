"""Prepare isolated terminology acceptance with a synthetic PDF and one legacy model.

Never copies a literature database or OAuth credentials; does not launch Zotero.
"""
from pathlib import Path
import argparse
import json
import re
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['live', 'persistence', 'integration'], default='live')
    parser.add_argument('--model-family', choices=['qwen', 'deepseek'], default='deepseek')
    parser.add_argument('--reset-reviewed-fixture', action='store_true')
    args = parser.parse_args()
    control = ROOT / 'runtime/terminology-integration'
    profile, library = control / 'trial/profile', control / 'trial/library'
    for p in [profile / 'extensions', library]:
        p.mkdir(parents=True, exist_ok=True)
    previous = control / ('native-' + args.mode + '.json')
    if previous.exists():
        shutil.copy2(previous, previous.with_suffix('.previous.json'))
        previous.unlink()
    terms = library / 'zotero-terminology.json'
    if args.reset_reviewed_fixture and terms.exists():
        current = json.loads(terms.read_text(encoding='utf-8'))
        if any(e.get('domain') != 'Controlled semiconductor' for e in current['entries']):
            raise SystemExit('Refuse to reset a library containing non-fixture terminology.')
        shutil.copy2(terms, library / 'reviewed-before-retest.json')
        current['entries'] = []; current['revision'] += 1
        terms.write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding='utf-8')
    if args.mode == 'live':
        import fitz
        document = fitz.open()
        page = document.new_page(width=550, height=320)
        for index, line in enumerate(['MOSFET terminology reading fixture',
                                      'The threshold voltage depends on body bias.',
                                      'The oxide thickness influences gate capacitance.']):
            page.insert_text((25, 50 + index * 60), line, fontsize=16)
        document.save(control / 'fixture.pdf'); document.close()
        source = (ROOT / 'runtime/profile/prefs.js').read_text(encoding='utf-8-sig')
        match = re.search(r'user_pref\("extensions.zotero-ai-sidebar.presets",\s*(.*)\);', source)
        presets = json.loads(json.loads(match[1]))
        chosen = next((p for p in presets if p.get('apiKey') and args.model_family in p.get('model', '').lower()), None)
        if not chosen:
            raise SystemExit('No configured legacy model available; no credentials were printed.')
        # Only the isolated synthetic acceptance preset is adjusted, not user settings.
        chosen = {**chosen, 'maxTokens': 8192, 'extras': {**chosen.get('extras', {}),
                  'reasoningEffort': 'none', 'reasoningEffortByModel': {}, 'reasoningSummary': 'none'}}
        private_settings = {'extensions.zotero-ai-sidebar.presets': json.dumps([chosen], ensure_ascii=False),
                            'extensions.zotero-ai-sidebar.selectedPresetID': chosen['id']}
    else:
        private_settings = {}
    for entry in json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))['plugins']:
        shutil.copy2(ROOT / 'plugins' / entry['file'], profile / 'extensions' / entry['file'])
    meta = {'manifest_version': 2, 'name': 'Synthetic Terminology Acceptance', 'version': '1.0.0',
            'applications': {'zotero': {'id': 'terminology-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/terminology-acceptance/updates.json'}}}
    with zipfile.ZipFile(profile / 'extensions/terminology-acceptance@local.xpi', 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/terminology-acceptance.js', 'bootstrap.js')
    settings = {'extensions.zotero.dataDir': str(library), 'extensions.zotero.useDataDir': True,
                'extensions.autoDisableScopes': 0, 'extensions.startupScanScopes': 1,
                'extensions.update.enabled': False, 'extensions.zotero.firstRun2': False,
                'extensions.zotero.firstRunGuidance': False, 'browser.shell.checkDefaultBrowser': False,
                'extensions.zotero-local-ocr.projectRoot': str(control / 'isolated-ocr'),
                'extensions.zotero-terminology.acceptanceMode': args.mode,
                'extensions.zotero-terminology.acceptanceControl': str(control), **private_settings}
    user = profile / 'user.js'
    if args.mode == 'live':
        user.write_text('', encoding='utf-8')
    with user.open('a', encoding='utf-8') as out:
        for key, value in settings.items():
            out.write('user_pref(' + json.dumps(key) + ', ' + json.dumps(value, ensure_ascii=False) + ');\n')
    for theme in ['light', 'dark']:
        (control / ('captured-' + theme)).unlink(missing_ok=True)
    print('Prepared isolated terminology acceptance:', args.mode)


if __name__ == '__main__':
    main()
