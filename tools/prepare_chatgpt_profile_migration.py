"""Prepare a temporary protected-profile transfer add-on. Does not launch Zotero."""
from pathlib import Path
import json
import shutil
import zipfile
import argparse

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'runtime/chatgpt-integration'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['export-trial', 'import-formal', 'cleanup-trial'])
    args = parser.parse_args()
    profile = BASE / 'trial-v2/profile' if args.mode != 'import-formal' else ROOT / 'runtime/profile'
    if args.mode == 'cleanup-trial':
        shutil.copy2(ROOT / 'plugins/zotero-ai-sidebar@local.xpi', profile / 'extensions/zotero-ai-sidebar@local.xpi')
    extensions = profile / 'extensions'
    target = extensions / 'chatgpt-profile-migration@local.xpi'
    meta = {'manifest_version': 2, 'name': 'Temporary ChatGPT Protected Profile Migration', 'version': '1.0.0',
            'applications': {'zotero': {'id': 'chatgpt-profile-migration@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-migration/updates.json'}}}
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/chatgpt-profile-migration.js', 'bootstrap.js')
    user = profile / 'user.js'
    backup = profile / 'user.js.before-chatgpt-migration'
    if not backup.exists():
        shutil.copy2(user, backup)
    settings = {'migrationMode': args.mode, 'migrationHelper': str(ROOT / 'tools/chatgpt_credential_transfer.ps1'),
                'migrationTransfer': str(BASE / 'chatgpt-transfer.dpapi'), 'allowFormalMigration': args.mode == 'import-formal'}
    if args.mode == 'cleanup-trial':
        settings['maintenanceCleanup'] = True
    with user.open('a', encoding='utf-8') as out:
        out.write('\nuser_pref("extensions.startupScanScopes", 1);\n')
        for name, value in settings.items():
            out.write('\nuser_pref(' + json.dumps('extensions.zotero-ai-sidebar.' + name) + ', ' + json.dumps(value) + ');\n')
    print('Prepared protected migration mode:', args.mode)


if __name__ == '__main__':
    main()
