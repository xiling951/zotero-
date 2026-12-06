"""One synthetic page through the existing local backend, without logging credentials.

Uses the already-active PDF2zh preset; backs up and restores backend config files.
Refuses to start alongside another active translation. No library items are changed.
"""
from pathlib import Path
import base64
import hashlib
import json
import re
import shutil
import time
import urllib.request
import argparse
import unicodedata
import fitz

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'runtime/chatgpt-integration/pdf2zh-smoke'


def request(path, body=None):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request('http://127.0.0.1:8890' + path, data=data,
                                 headers={'Content-Type': 'application/json', 'X-PDF2zh-Protocol': 'accepted'})
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)


def main():
    global BASE
    parser = argparse.ArgumentParser()
    parser.add_argument('--terminology', action='store_true', help='Use the synthetic terminology acceptance snapshot')
    options = parser.parse_args()
    if options.terminology:
        BASE = ROOT / 'runtime/terminology-integration/pdf2zh-smoke'
    BASE.mkdir(parents=True, exist_ok=True)
    report = {'syntheticOnly': True, 'credentialsLogged': False, 'checks': {}}
    prefs = {}
    for line in (ROOT / 'runtime/profile/prefs.js').read_text(encoding='utf-8', errors='replace').splitlines():
        match = re.match(r'user_pref\("([^\"]+)",\s*(.*)\);', line)
        if match:
            try:
                prefs[match[1]] = json.loads(match[2])
            except ValueError:
                pass
    apis = json.loads(prefs.get('extensions.zotero.pdf2zh.llmApis', '[]'))
    api = next(item for item in apis if item.get('activate'))
    if any(task.get('active') for task in request('/api/tasks').get('tasks', [])):
        raise SystemExit('Another translation is active; smoke task was not started.')
    original_configs = {}
    config_dir = ROOT / 'pdf2zh/server/config'
    for source in config_dir.glob('*'):
        if source.is_file():
            original_configs[source.name] = source.read_bytes()
    (BASE / 'config-backup').mkdir(exist_ok=True)
    for name, contents in original_configs.items():
        (BASE / 'config-backup' / name).write_bytes(contents)
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((48, 60), 'MOSFET Reading Regression', fontsize=17)
    page.insert_textbox(fitz.Rect(48, 100, 540, 500),
        'The threshold voltage of a MOSFET depends on oxide thickness, substrate doping and body bias. '
        'The gate-to-source voltage should be distinguished from the drain-to-source voltage. '
        'For constant-field scaling, dimensions and voltages are reduced together. '
        'These statements describe a controlled synthetic example for translation verification.', fontsize=12)
    source = BASE / 'source.pdf'
    doc.save(source)
    doc.close()
    payload = {'engine': 'pdf2zh_next', 'service': api['service'], 'next_service': api['service'],
               'llm_api': {key: api.get(key, '') for key in ['apiKey', 'apiUrl', 'model', 'extraData']},
               'fileName': 'chatgpt-controlled-translation-regression.pdf',
               'fileContent': base64.b64encode(source.read_bytes()).decode(),
               'sourceLang': 'en', 'targetLang': 'zh-CN', 'mono': True, 'dual': False, 'noDual': True,
               'disableGlossary': True, 'saveGlossary': False, 'noWatermark': True,
               'qps': 2, 'poolSize': 0, 'asyncJob': True}
    if options.terminology:
        snapshot = ROOT / 'runtime/terminology-integration/translation-snapshot.json'
        payload['terminology'] = json.loads(snapshot.read_text(encoding='utf-8'))
        if request('/health').get('reviewedTerminology') is not True:
            raise SystemExit('Backend does not advertise reviewed terminology support.')
        payload['fileName'] = 'terminology-controlled-translation-regression.pdf'
    accepted = request('/translate', payload)
    task_id = accepted.get('taskId')
    if not task_id:
        raise SystemExit('Translation did not return a task ID; no response body was logged.')
    report['accepted'] = True
    (BASE / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    task = None
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        tasks = request('/api/tasks').get('tasks', [])
        task = next((item for item in tasks if item.get('taskId') == task_id), task)
        if task and task.get('finished'):
            break
        time.sleep(1)
    if not task or not task.get('finished'):
        report['pending'] = True
        (BASE / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
        raise SystemExit('Synthetic translation is still active; configs were not changed back mid-task.')
    report['checks']['backendTaskSucceeded'] = task.get('status') == '完成'
    paths = task.get('filePaths') or task.get('result', {}).get('filePaths') or []
    results = []
    preferred_term_found = False
    for index, path in enumerate(paths):
        pdf = Path(path)
        if not pdf.is_file() or pdf.suffix.lower() != '.pdf':
            continue
        dest = BASE / f'result-{index}.pdf'
        shutil.copy2(pdf, dest)
        with fitz.open(dest) as result:
            text = ''.join(page.get_text() for page in result)
            preferred_term_found |= '统一术语' in unicodedata.normalize('NFKC', text)
            results.append({'pages': len(result), 'chineseCharacters': len(re.findall(r'[\u4e00-\u9fff]', text)),
                            'sha256': hashlib.sha256(dest.read_bytes()).hexdigest()})
    report['checks']['translatedPDF'] = bool(results) and any(item['chineseCharacters'] > 20 for item in results)
    if options.terminology:
        report['checks']['reviewedPreferredTermUsed'] = preferred_term_found
    report['results'] = results
    for name, contents in original_configs.items():
        (config_dir / name).write_bytes(contents)
    report['checks']['originalBackendConfigsRestored'] = all((config_dir / name).read_bytes() == contents for name, contents in original_configs.items())
    report['completed'] = all(report['checks'].values())
    (BASE / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps({'completed': report['completed'], 'checks': report['checks'], 'resultCount': len(results)}))


if __name__ == '__main__':
    main()
