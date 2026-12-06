"""Prepare marked, temporary in-app QA after the protected import and backup."""
from pathlib import Path
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    profile = ROOT / 'runtime/profile'
    migration_report = json.loads((profile / 'chatgpt-migration-report.json').read_text(encoding='utf-8'))
    if not migration_report.get('completed'):
        raise SystemExit('Protected import is not complete')
    user = profile / 'user.js'
    migration_backup = profile / 'user.js.before-chatgpt-migration'
    if migration_backup.exists():
        shutil.copy2(migration_backup, user)
    (profile / 'extensions/chatgpt-profile-migration@local.xpi').unlink(missing_ok=True)
    shutil.copy2(ROOT / 'plugins/zotero-ai-sidebar@local.xpi', profile / 'extensions/zotero-ai-sidebar@local.xpi')
    target = profile / 'extensions/chatgpt-formal-acceptance@local.xpi'
    meta = {'manifest_version': 2, 'name': 'Temporary Controlled ChatGPT QA', 'version': '1.0.0',
            'applications': {'zotero': {'id': 'chatgpt-formal-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-qa/updates.json'}}}
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/chatgpt-formal-acceptance.js', 'bootstrap.js')
    settings = {'extensions.startupScanScopes': 1,
                'extensions.zotero-ai-sidebar.trialAutomation': True,
                'extensions.zotero-ai-sidebar.allowFormalAcceptance': True,
                'extensions.zotero-ai-sidebar.acceptancePDF': str(ROOT / 'runtime/chatgpt-integration/trial-v2/reading-fixture.pdf')}
    with user.open('a', encoding='utf-8') as out:
        for key, value in settings.items():
            out.write('\nuser_pref(' + json.dumps(key) + ', ' + json.dumps(value) + ');\n')
    print('Controlled in-app QA prepared; its synthetic fixture is separate from existing documents.')


if __name__ == '__main__':
    main()
