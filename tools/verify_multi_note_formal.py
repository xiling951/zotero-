"""Read-only preservation verification while the formal library is closed."""
from pathlib import Path
from collections import Counter
import hashlib
import json
import re
import sqlite3

ROOT = Path(__file__).resolve().parents[1]


def sha(data): return hashlib.sha256(data).hexdigest()


def prefs(path):
    result={}
    for line in path.read_text(encoding='utf-8-sig').splitlines():
        match=re.match(r'user_pref\("([^"\n]+)",\s*(.*)\);$',line)
        if match:
            try: result[match[1]]=json.loads(match[2])
            except ValueError: pass
    return result


def messages(value):
    result=[]
    if isinstance(value,dict):
        if value.get('role') in ['user','assistant','system'] and 'content' in value:
            result.append(json.dumps([value['role'],value['content']],ensure_ascii=False,sort_keys=True))
        else:
            for child in value.values(): result.extend(messages(child))
    elif isinstance(value,list):
        for child in value: result.extend(messages(child))
    return result


def main():
    control=ROOT/'runtime/multi-note-integration'
    before=Path(json.loads((control/'closed-backup.json').read_text(encoding='utf-8'))['path'])
    baseline=json.loads((before/'preservation.json').read_text(encoding='utf-8'))
    library,profile=ROOT/'runtime/library',ROOT/'runtime/profile'
    checks={}
    connection=sqlite3.connect(library/'zotero.sqlite',timeout=2)
    try:
        checks['sqliteQuickCheck']=connection.execute('PRAGMA quick_check').fetchall()==[('ok',)]
        current={(r[0],r[1]) for r in connection.execute('SELECT libraryID,key FROM items')}
        checks['originalItemKeysPreserved']=all(tuple(pair) in current for pair in baseline['originalKeys'])
        note_hashes={identifier:sha(html.encode('utf-8')) for identifier,html in connection.execute('SELECT itemID,note FROM itemNotes')}
        checks['allOriginalNotesByteIdentical']=all(note_hashes.get(note['id'])==note['sha256'] for note in baseline['notes'])
        counts={table:connection.execute('SELECT COUNT(*) FROM '+table).fetchone()[0] for table in baseline['counts']}
        checks['originalCountsPreserved']=all(counts[k]>=v for k,v in baseline['counts'].items())
    finally: connection.close()
    checks['allOriginalPDFsByteIdentical']=all(sha((library/pdf['path']).read_bytes())==pdf['sha256'] for pdf in baseline['pdfs'])
    old,new=prefs(before/'prefs.js'),prefs(profile/'prefs.js')
    protected=[key for key in old if key.startswith('extensions.zotero.ZoteroPDFTranslate.') or key in [
        'extensions.zotero-ai-sidebar.presets','extensions.zotero-ai-sidebar.selectedPresetID',
        'extensions.zotero-ai-sidebar.toolSettings','extensions.zotero.pdf2zh.llmApis']]
    checks['originalModelAndTranslationSettingsPreserved']=all(new.get(key)==old[key] for key in protected)
    checks['startupConfigurationUnchanged']=(before/'user.js').read_bytes()==(profile/'user.js').read_bytes()
    original_messages=Counter()
    history='zotero-ai-sidebar-chat-history.json'
    if (before/history).exists():
        original_messages=Counter(messages(json.loads((before/history).read_text(encoding='utf-8'))))
        current_messages=Counter(messages(json.loads((library/history).read_text(encoding='utf-8'))))
        checks['originalChatMessagesPreserved']=all(current_messages[item]>=count for item,count in original_messages.items())
    if (before/'zotero-terminology.json').exists():
        checks['terminologyStoreUnchanged']=(before/'zotero-terminology.json').read_bytes()==(library/'zotero-terminology.json').read_bytes()
    manifest=json.loads((ROOT/'manifest.json').read_text(encoding='utf-8'))
    checks['sixInstalledPackagesMatch']=all(sha((profile/'extensions'/item['file']).read_bytes())==item['sha256'] for item in manifest['plugins'])
    addons=json.loads((profile/'extensions.json').read_text(encoding='utf-8'))['addons']
    checks['sixPluginsActive']=all(any(addon['id']==item['id'] and addon['version']==item['version'] and addon.get('active') for addon in addons) for item in manifest['plugins'])
    report={'schemaVersion':1,'checks':checks,'completed':all(checks.values()),'counts':counts,
            'originalNotes':len(baseline['notes']),'originalPDFs':len(baseline['pdfs']),'originalMessages':sum(original_messages.values())}
    (control/'formal-preservation.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    print(json.dumps(report))
    return 0 if report['completed'] else 1


if __name__=='__main__': raise SystemExit(main())
