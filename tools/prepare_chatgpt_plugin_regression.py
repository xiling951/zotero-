"""Prepare a controlled scan fixture and temporary in-app visual/OCR regression."""
from pathlib import Path
import json
import shutil
import zipfile
import fitz
import argparse

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--visual-only', action='store_true')
    args = parser.parse_args()
    control = ROOT / 'runtime/chatgpt-integration/plugin-regression'
    control.mkdir(parents=True, exist_ok=True)
    for theme in ['light', 'dark']:
        (control / ('captured-' + theme)).unlink(missing_ok=True)
    visible = fitz.open()
    page = visible.new_page(width=500, height=280)
    page.insert_text((30, 45), 'Threshold voltage and oxide thickness', fontsize=17)
    page.insert_text((30, 85), 'MOSFET threshold voltage depends on body bias.', fontsize=14)
    page.insert_text((30, 130), '氧化层厚度与衬底掺杂影响阈值电压。', fontname='china-s', fontsize=16)
    pix = page.get_pixmap(matrix=fitz.Matrix(2, 2))
    scan = fitz.open()
    target = scan.new_page(width=500, height=280)
    target.insert_image(target.rect, stream=pix.tobytes('png'))
    scan.save(control / 'scan.pdf'); scan.close(); visible.close()
    profile = ROOT / 'runtime/profile'
    user = profile / 'user.js'
    shutil.copy2(profile / 'user.js.before-chatgpt-migration', user)
    shutil.copy2(ROOT / 'plugins/zotero-ai-sidebar@local.xpi', profile / 'extensions/zotero-ai-sidebar@local.xpi')
    target = profile / 'extensions/chatgpt-formal-acceptance@local.xpi'
    meta = {'manifest_version': 2, 'name': 'Temporary Controlled Plugin Regression', 'version': '1.1.0',
            'applications': {'zotero': {'id': 'chatgpt-formal-acceptance@local', 'strict_min_version': '10.0',
                                      'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-qa/updates.json'}}}
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(meta))
        archive.write(ROOT / 'tests/zotero-integration/chatgpt-plugin-regression.js', 'bootstrap.js')
    prefs = {'extensions.startupScanScopes': 1, 'extensions.zotero-ai-sidebar.allowPluginRegression': True,
             'extensions.zotero-ai-sidebar.visualOnly': args.visual_only,
             'extensions.zotero-ai-sidebar.regressionDir': str(control)}
    with user.open('a', encoding='utf-8') as out:
        for key, value in prefs.items():
            out.write('\nuser_pref('+json.dumps(key)+', '+json.dumps(value)+');\n')
    print('Prepared controlled theme and offline OCR regression.')


if __name__ == '__main__':
    main()
