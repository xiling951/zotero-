"""Prepare an isolated, synthetic multi-note acceptance profile; never launch it.

Copies one existing legacy API preset to PRIVATE runtime data only, not literature
or subscription credentials. Does not change the selected formal model.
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
    parser.add_argument('--mode', choices=['live', 'restart', 'regression'], default='live')
    args = parser.parse_args()
    control = ROOT / 'runtime/multi-note-integration'
    profile, library = control / 'trial/profile', control / 'trial/library'
    for folder in [profile / 'extensions', library]:
        folder.mkdir(parents=True, exist_ok=True)
    private = {}
    for theme in ['light', 'dark']:
        (control / (('regression-' if args.mode == 'regression' else '') + 'captured-' + theme)).unlink(missing_ok=True)
    if args.mode == 'live':
        import fitz
        if (library / 'zotero.sqlite').exists():
            raise SystemExit('Existing trial retained; choose restart or use a new private trial directory.')
        document = fitz.open(); page = document.new_page(width=550, height=350)
        for index, line in enumerate(['Multi-note controlled reading fixture',
                                     'The threshold voltage depends on body bias.',
                                     'The oxide thickness influences gate capacitance.']):
            page.insert_text((25, 60 + index * 75), line, fontsize=16)
        document.save(control / 'fixture.pdf'); document.close()
        prefs = (ROOT / 'runtime/profile/prefs.js').read_text(encoding='utf-8-sig')
        match = re.search(r'user_pref\("extensions.zotero-ai-sidebar.presets",\s*(.*)\);', prefs)
        presets = json.loads(json.loads(match[1]))
        chosen = next(p for p in presets if p.get('apiKey') and 'deepseek' in p.get('model', '').lower())
        chosen = {**chosen, 'maxTokens': 4096, 'extras': {**chosen.get('extras', {}),
                  'reasoningEffort': 'none', 'reasoningEffortByModel': {}, 'reasoningSummary': 'none'}}
        private = {'extensions.zotero-ai-sidebar.presets': json.dumps([chosen], ensure_ascii=False),
                   'extensions.zotero-ai-sidebar.selectedPresetID': chosen['id']}
    for item in json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))['plugins']:
        shutil.copy2(ROOT / 'plugins' / item['file'], profile / 'extensions' / item['file'])
    meta = {'manifest_version': 2, 'name': 'Controlled Multi-note Acceptance', 'version': '1.0.0',
            'applications': {'zotero': {'id': 'multi-note-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/multi-note/updates.json'}}}
    with zipfile.ZipFile(profile / 'extensions/multi-note-acceptance@local.xpi', 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/multi-note-acceptance.js', 'bootstrap.js')
    settings = {'extensions.zotero.dataDir': str(library), 'extensions.zotero.useDataDir': True,
                'extensions.autoDisableScopes': 0, 'extensions.startupScanScopes': 1,
                'extensions.update.enabled': False, 'extensions.zotero.firstRun2': False,
                'extensions.zotero.firstRunGuidance': False, 'browser.shell.checkDefaultBrowser': False,
                'extensions.zotero-local-ocr.projectRoot': str(control / 'isolated-ocr'),
                'extensions.zotero-ai-sidebar.multiNoteAcceptanceMode': args.mode,
                'extensions.zotero-ai-sidebar.multiNoteAcceptanceControl': str(control),
                'extensions.zotero-ai-sidebar.toolSettings': json.dumps({'webSearchMode': 'disabled', 'mcpServers': [], 'arxivMcp': {'enabled': False}}), **private}
    user = profile / 'user.js'
    if args.mode == 'live': user.write_text('', encoding='utf-8')
    with user.open('a', encoding='utf-8') as out:
        for key, value in settings.items():
            out.write('user_pref(' + json.dumps(key) + ', ' + json.dumps(value, ensure_ascii=False) + ');\n')
    print('Prepared isolated multi-note acceptance:', args.mode)


if __name__ == '__main__':
    main()
