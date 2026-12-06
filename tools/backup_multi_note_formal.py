"""Consistent CLOSED-library snapshot before multi-note deployment.

Writes to the private internal-disk backup created before source edits. Does not
publish, stage a plugin, launch/stop Zotero or copy the complete PDF collection.
"""
from pathlib import Path
import hashlib
import json
import shutil
import sqlite3

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    control = ROOT / 'runtime/multi-note-integration'
    backup = Path(json.loads((control / 'backup-location.json').read_text(encoding='utf-8'))['path']) / 'closed-state'
    if backup.exists(): raise SystemExit('Existing consistent backup retained; no overwrite.')
    library, profile = ROOT / 'runtime/library', ROOT / 'runtime/profile'
    connection = sqlite3.connect(library / 'zotero.sqlite', timeout=2)
    if connection.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise SystemExit('Database consistency failed; no deployment.')
    backup.mkdir()
    with sqlite3.connect(backup / 'zotero.sqlite') as destination: connection.backup(destination)
    notes = connection.execute('SELECT itemID, note FROM itemNotes').fetchall()
    state = {'quickCheck': True, 'originalKeys': connection.execute('SELECT libraryID,key FROM items').fetchall(),
             'counts': {t: connection.execute('SELECT COUNT(*) FROM ' + t).fetchone()[0] for t in ['items','itemAttachments','itemAnnotations','itemNotes']},
             'notes': [{'id': identifier, 'sha256': hashlib.sha256(html.encode('utf-8')).hexdigest()} for identifier, html in notes],
             'pdfs': [{'path': p.relative_to(library).as_posix(), 'sha256': digest(p)} for p in (library / 'storage').rglob('*.pdf')]}
    connection.close()
    for name in ['prefs.js','user.js','extensions.json','addonStartup.json.lz4','logins.json','key4.db','chatgpt-write-ledger.json']:
        if (profile / name).exists(): shutil.copy2(profile / name, backup / name)
    shutil.copytree(profile / 'extensions', backup / 'extensions')
    for name in ['zotero-ai-sidebar-chat-history.json','zotero-terminology.json','zotero-terminology.json.bak']:
        if (library / name).exists(): shutil.copy2(library / name, backup / name)
    (backup / 'preservation.json').write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
    (control / 'closed-backup.json').write_text(json.dumps({'path': str(backup)}), encoding='utf-8')
    print('Consistent database, notes, settings, protected logins, chat, terminology and plugin backup complete.')
    print('Original PDF hashes recorded; PDF files are not duplicated in this backup.')


if __name__ == '__main__':
    main()
