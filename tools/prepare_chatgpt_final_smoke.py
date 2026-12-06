"""Prepare final smoke test and native cleanup; does not start the application."""
from pathlib import Path
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    profile = ROOT / 'runtime/profile'
    shutil.copy2(profile / 'user.js.before-chatgpt-migration', profile / 'user.js')
    shutil.copy2(ROOT / 'plugins/zotero-ai-sidebar@local.xpi', profile / 'extensions/zotero-ai-sidebar@local.xpi')
    meta = {'manifest_version': 2, 'name': 'Temporary ChatGPT Final Smoke', 'version': '1.2.0',
            'applications': {'zotero': {'id': 'chatgpt-formal-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-qa/updates.json'}}}
    with zipfile.ZipFile(profile / 'extensions/chatgpt-formal-acceptance@local.xpi', 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/chatgpt-finalize.js', 'bootstrap.js')
    with (profile / 'user.js').open('a', encoding='utf-8') as out:
        for key, value in {'extensions.startupScanScopes': 1, 'extensions.zotero-ai-sidebar.maintenanceCleanup': True,
                           'extensions.zotero-ai-sidebar.finalAcceptance': True}.items():
            out.write('\nuser_pref('+json.dumps(key)+', '+json.dumps(value)+');\n')
    print('Final smoke and temporary-add-on cleanup prepared.')


if __name__ == '__main__':
    main()
