"""Back up a CLOSED formal profile, then stage packages and an opt-in native check.

Contains no credentials. Runtime snapshots are private and excluded from Git.
"""
from pathlib import Path
import json
import re
import shutil
import sqlite3
import hashlib
import zipfile
import os
from datetime import datetime

ROOT = Path(__file__).resolve().parents[1]


def main():
    profile = ROOT / 'runtime/profile'
    control = ROOT / 'runtime/terminology-integration'
    backup = control / 'formal-before'
    if backup.exists():
        raise SystemExit('Formal pre-install snapshot already exists; refuse to overwrite it.')
    # SQLite must be accessible after Zotero has closed; a live exclusive lock aborts.
    library = ROOT / 'runtime/library'
    connection = sqlite3.connect(str(library / 'zotero.sqlite'), timeout=2)
    if connection.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise SystemExit('Database consistency check did not pass; no packages were staged.')
    backup.mkdir(parents=True)
    with sqlite3.connect(str(backup / 'zotero.sqlite')) as target:
        connection.backup(target)
    counts = {table: connection.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0]
              for table in ['items', 'itemAttachments', 'itemAnnotations', 'itemNotes']}
    keys = connection.execute('SELECT libraryID, key FROM items').fetchall()
    connection.close()
    for name in ['prefs.js', 'user.js', 'logins.json', 'key4.db', 'extensions.json', 'addonStartup.json.lz4']:
        if (profile / name).exists():
            shutil.copy2(profile / name, backup / name)
    shutil.copytree(profile / 'extensions', backup / 'extensions')
    history = library / 'zotero-ai-sidebar-chat-history.json'
    if history.exists():
        shutil.copy2(history, backup / history.name)
    values = {}
    for line in (profile / 'prefs.js').read_text(encoding='utf-8-sig').splitlines():
        match = re.match(r'user_pref\("([^"]+)",\s*(.*)\);$', line)
        if match and (match[1].startswith('extensions.zotero.ZoteroPDFTranslate.')
                      or match[1] in ['extensions.zotero-ai-sidebar.presets', 'extensions.zotero-ai-sidebar.selectedPresetID',
                                      'extensions.zotero.pdf2zh.llmApis', 'extensions.zotero-ai-sidebar.toolSettings']):
            values[match[1]] = json.loads(match[2])
    pdfs = [{'path': p.relative_to(library).as_posix(), 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}
            for p in (library / 'storage').rglob('*.pdf')]
    (backup / 'preservation.json').write_text(json.dumps({'counts': counts, 'originalKeys': keys, 'settings': values, 'pdfs': pdfs}), encoding='utf-8')
    internal = Path(os.environ['LOCALAPPDATA']) / 'ZoteroReaderBackups' / ('terminology-' + datetime.now().strftime('%Y%m%d-%H%M%S'))
    internal.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(backup, internal)
    (control / 'internal-backup-location.json').write_text(json.dumps({'path': str(internal)}), encoding='utf-8')
    manifest = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
    for plugin in manifest['plugins']:
        shutil.copy2(ROOT / 'plugins' / plugin['file'], profile / 'extensions' / plugin['file'])
    meta = {'manifest_version': 2, 'name': 'Temporary Terminology Installation Check', 'version': '1.3.0',
            'applications': {'zotero': {'id': 'chatgpt-formal-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/terminology-check/updates.json'}}}
    with zipfile.ZipFile(profile / 'extensions/chatgpt-formal-acceptance@local.xpi', 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/terminology-install.js', 'bootstrap.js')
    settings = {'extensions.startupScanScopes': 1, 'extensions.zotero-ai-sidebar.maintenanceCleanup': True,
                'extensions.zotero-terminology.installValidation': True,
                'extensions.zotero-terminology.installControl': str(control)}
    with (profile / 'user.js').open('a', encoding='utf-8') as output:
        for key, value in settings.items():
            output.write('\nuser_pref(' + json.dumps(key) + ', ' + json.dumps(value) + ');\n')
    print('Closed profile backed up; six packages and native installation checks staged.')


if __name__ == '__main__':
    main()
