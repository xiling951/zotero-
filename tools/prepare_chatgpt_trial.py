"""Prepare an isolated, synthetic-data Zotero trial; never launch or touch the live profile."""
from pathlib import Path
import json
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CASE = ROOT / 'runtime/chatgpt-integration/trial-v2'

PROBE = r'''
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  const report = { schemaVersion: 1, checks: {}, sampleOnly: true };
  try {
    await Zotero.initializationPromise;
    await Zotero.uiReadyPromise;
    const win = Zotero.getMainWindow();
    report.checks.window = !!win;
    report.checks.crypto = !!win.crypto?.subtle;
    const digest = await win.crypto.subtle.digest('SHA-256', new win.TextEncoder().encode('synthetic'));
    report.checks.digest = digest.byteLength === 32;
    const { HttpServer } = ChromeUtils.importESModule('chrome://remote/content/server/httpd.sys.mjs');
    const server = new HttpServer();
    server.registerPathHandler('/auth/callback', (_, response) => { response.setStatusLine(null, 200, 'OK'); response.write('probe'); });
    server.start(-1);
    const port = server.identity.primaryPort;
    report.checks.loopback = (await (await win.fetch('http://127.0.0.1:' + port + '/auth/callback')).text()) === 'probe';
    await new Promise(resolve => server.stop(resolve));
    const origin = 'chrome://zotero-ai-sidebar', realm = 'ChatGPT Runtime Synthetic Probe';
    const old = await Services.logins.searchLoginsAsync({ origin, httpRealm: realm });
    for (const item of old) await Services.logins.removeLogin(item);
    const login = Components.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(Components.interfaces.nsILoginInfo);
    login.init(origin, null, realm, 'synthetic-probe', 'synthetic-noncredential', '', '');
    const saved = await Services.logins.addLoginAsync(login);
    const found = await Services.logins.searchLoginsAsync({ origin, httpRealm: realm });
    report.checks.credentialRoundTrip = found.some(item => item.username === 'synthetic-probe' && item.password === 'synthetic-noncredential');
    await Services.logins.removeLogin(saved);
    for (let i = 0; i < 200 && !Zotero.AISidebarChatGPT; i++) await Zotero.Promise.delay(50);
    report.checks.chatgptService = !!Zotero.AISidebarChatGPT;
    report.checks.searchService = !!Zotero.AISidebarWebSearch;
    const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    const sidebar = await AddonManager.getAddonByID('zotero-ai-sidebar@local');
    report.sidebar = { version: sidebar?.version, active: sidebar?.isActive };
    if (Zotero.AISidebarChatGPT) {
      const samplePath = Zotero.Prefs.get('extensions.zotero-ai-sidebar.trialPDF', true);
      let itemID = Zotero.Prefs.get('extensions.zotero-ai-sidebar.trialItemID', true);
      let parent = itemID ? await Zotero.Items.getAsync(itemID) : null;
      if (!parent) {
        parent = new Zotero.Item('journalArticle');
        parent.setField('title', 'ChatGPT 辅助阅读试用：MOSFET 选段解释');
        parent.setField('abstractNote', 'Synthetic fixture only. Use selection, explanation, follow-up and note tools.');
        await parent.saveTx();
        const attachment = await Zotero.Attachments.importFromFile({ file: samplePath, parentItemID: parent.id, title: '试用 PDF：阈值电压与尺寸缩放' });
        Zotero.Prefs.set('extensions.zotero-ai-sidebar.trialItemID', parent.id, true);
        Zotero.Prefs.set('extensions.zotero-ai-sidebar.trialAttachmentID', attachment.id, true);
      }
      const attachmentID = Zotero.Prefs.get('extensions.zotero-ai-sidebar.trialAttachmentID', true);
      await Zotero.Reader.open(attachmentID);
      report.checks.syntheticReader = true;
      const settings = Zotero.AISidebarChatGPT.openSettings();
      for (let i = 0; i < 200; i++) {
        if (settings?.document?.getElementById('login')) break;
        await Zotero.Promise.delay(50);
      }
      report.checks.loginWindowRendered = !!settings?.document?.getElementById('login');
      report.checks.loginWindowTitle = settings?.document?.title === 'ChatGPT 订阅连接';
      report.loginWindowURI = settings?.document?.documentURI;
    }
  } catch (error) { report.failure = { name: error.name, message: String(error.message).slice(0, 200) }; }
  await IOUtils.writeJSON(PathUtils.join(Zotero.Profile.dir, 'chatgpt-runtime-probe.json'), report);
}
'''


def main():
    profile, library = CASE / 'profile', CASE / 'library'
    (profile / 'extensions').mkdir(parents=True, exist_ok=True)
    library.mkdir(exist_ok=True)
    for name in ['zotero-ai-sidebar@local.xpi', 'zotero-ai-sidebar-dark-mode@local.xpi']:
        shutil.copy2(ROOT / 'plugins' / name, profile / 'extensions' / name)
    sample = CASE / 'reading-fixture.pdf'
    import fitz
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((48, 65), 'MOSFET Reading Fixture', fontsize=20)
    page.insert_textbox((48, 110, 545, 420),
        'The threshold voltage of a MOSFET is the gate-to-source voltage required '
        'to establish a conducting channel. It depends on oxide thickness, '
        'substrate doping and body bias.\n\n'
        'In the long-channel approximation, the saturation drain current is '
        'proportional to (W/L) and the square of the gate overdrive voltage. '
        'These assumptions can fail for short-channel devices.\n\n'
        'For constant-field scaling, dimensions and voltages are reduced together. '
        'The interpretation requires attention to physical assumptions and units.', fontsize=13)
    page.insert_text((48, 470), '试用：划线选择一段，要求用中文解释，再追问物理意义。', fontname='china-s', fontsize=13)
    doc.save(sample)
    doc.close()
    prefs = {
        'extensions.zotero.dataDir': str(library), 'extensions.zotero.useDataDir': True,
        'extensions.autoDisableScopes': 0, 'extensions.zotero.firstRun2': False,
        'extensions.zotero.firstRunGuidance': False, 'browser.shell.checkDefaultBrowser': False,
        'extensions.zotero-ai-sidebar.trialPDF': str(sample),
    }
    (profile / 'user.js').write_text(''.join('user_pref(' + json.dumps(k) + ', ' + json.dumps(v) + ');\n' for k, v in prefs.items()), encoding='utf-8')
    manifest = {'manifest_version': 2, 'name': 'ChatGPT Isolated Trial Diagnostics', 'version': '1.0.0',
                'applications': {'zotero': {'id': 'chatgpt-trial-diagnostics@local', 'strict_min_version': '10.0',
                                          'strict_max_version': '10.*', 'update_url': 'https://localhost/chatgpt-trial/updates.json'}}}
    with zipfile.ZipFile(profile / 'extensions/chatgpt-trial-diagnostics@local.xpi', 'w') as z:
        z.writestr('manifest.json', json.dumps(manifest))
        z.writestr('bootstrap.js', PROBE)
    launcher = CASE.parent / 'Start-ChatGPT-Trial.ps1'
    launcher.write_text("$ErrorActionPreference='Stop'\n"
                        "$taskRoot=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent\n"
                        "$taskExe=Join-Path $taskRoot 'app\\Zotero_win-x64\\zotero.exe'\n"
                        "$taskProfile=Join-Path $PSScriptRoot 'trial-v2\\profile'\n"
                        "Start-Process -FilePath $taskExe -ArgumentList @('-no-remote','-profile',('\"'+$taskProfile+'\"'))\n", encoding='utf-8-sig')
    cmd = '@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-ChatGPT-Trial.ps1"\r\n'
    (CASE.parent / 'Start-ChatGPT-Trial.cmd').write_bytes(cmd.encode('ascii'))
    print('Isolated trial prepared; no application was started and no live profile was modified.')


if __name__ == '__main__':
    main()
