/* Temporary, opt-in profile migration add-on. Same-user DPAPI transfer; no plaintext files. */
function install() {}
function uninstall() {}
function shutdown() {}
async function startup() {
  await Zotero.initializationPromise;
  const report = { schemaVersion: 1, credentialsLogged: false, checks: {} };
  const prefix = 'extensions.zotero-ai-sidebar.';
  const mode = Zotero.Prefs.get(prefix + 'migrationMode', true);
  if (!['export-trial', 'import-formal', 'cleanup-trial'].includes(mode)) return;
  const reportPath = PathUtils.join(Zotero.Profile.dir, mode === 'cleanup-trial' ? 'chatgpt-trial-cleanup.json' : 'chatgpt-migration-report.json');
  try {
    const helper = Zotero.Prefs.get(prefix + 'migrationHelper', true);
    const transfer = Zotero.Prefs.get(prefix + 'migrationTransfer', true);
    const origin = 'chrome://zotero-ai-sidebar', realm = 'ChatGPT subscription credentials';
    const read = (key, fallback) => { try { return JSON.parse(Zotero.Prefs.get(prefix + key, true) || 'null') ?? fallback; } catch (_) { return fallback; } };
    const write = (key, value) => Zotero.Prefs.set(prefix + key, JSON.stringify(value), true);
    if (mode === 'cleanup-trial') {
      if (!Zotero.Profile.dir.replaceAll('\\', '/').includes('/chatgpt-integration/trial-v2/')) throw new Error('Not the isolated trial profile');
      // Local stale copy only: revoking would also revoke the migrated formal session.
      for (const login of await Services.logins.searchLoginsAsync({ origin, httpRealm: realm })) await Services.logins.removeLogin(login);
      write('chatgptAccounts', []);
      write('presets', read('presets', []).filter(p => p.extras?.authMode !== 'chatgpt_oauth'));
      report.checks.localCredentialsRemoved = !(await Services.logins.searchLoginsAsync({ origin, httpRealm: realm })).length;
      report.checks.noRemoteRevocation = true;
      report.completed = Object.values(report.checks).every(Boolean);
      await IOUtils.writeJSON(reportPath, report);
      Zotero.getMainWindow().setTimeout(() => Zotero.AISidebarChatGPT.finishMaintenance().catch(() => {}), 250);
      return;
    }
    const { Subprocess } = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
    const windows = Services.dirsvc.get('WinD', Components.interfaces.nsIFile).path;
    async function crypt(operation, data) {
      const child = await Subprocess.call({ command: PathUtils.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        arguments: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-Operation', operation], stdin: 'pipe', stderr: 'pipe' });
      const output = (async () => { let text = '', part; while ((part = await child.stdout.readString())) { text += part; if (text.length > 300000) throw new Error('Transfer output too large'); } return text; })();
      const drain = (async () => { while (await child.stderr.readString()) {} })();
      await child.stdin.write(data); await child.stdin.close();
      const status = await child.wait(); await drain;
      if (status.exitCode !== 0) throw new Error('Protected transfer helper failed');
      return output;
    }
    if (mode === 'export-trial') {
      if (!Zotero.Profile.dir.replaceAll('\\', '/').includes('/chatgpt-integration/trial-v2/')) throw new Error('Not the isolated trial profile');
      const accounts = read('chatgptAccounts', []);
      const credentials = await Services.logins.searchLoginsAsync({ origin, httpRealm: realm });
      const records = credentials.map(item => JSON.parse(item.password)).filter(item => accounts.some(a => a.accountRef === item.accountRef) && item.accessToken && item.refreshToken);
      if (!records.length) throw new Error('No connected trial account');
      const presets = read('presets', []).filter(p => p.extras?.authMode === 'chatgpt_oauth' && records.some(r => r.accountRef === p.extras.accountRef));
      const envelope = { schemaVersion: 1, hostID: read('chatgptHostID', ''), accounts, records, presets };
      const encrypted = await crypt('Protect', JSON.stringify(envelope));
      // Verify decryption in memory before storing only the protected ciphertext.
      const verified = JSON.parse(await crypt('Unprotect', encrypted));
      if (verified.records.length !== records.length || verified.records[0].refreshToken !== records[0].refreshToken) throw new Error('Transfer verification failed');
      await IOUtils.writeUTF8(transfer, encrypted, { tmpPath: transfer + '.tmp' });
      report.checks.encryptedTransfer = true; report.accountCount = records.length;
    } else {
      if (!Zotero.Prefs.get(prefix + 'allowFormalMigration', true)) throw new Error('Formal migration was not enabled');
      const envelope = JSON.parse(await crypt('Unprotect', await IOUtils.readUTF8(transfer)));
      if (envelope.schemaVersion !== 1 || !envelope.records?.length || !envelope.presets?.length) throw new Error('Invalid transfer envelope');
      const previousLogins = await Services.logins.searchLoginsAsync({ origin, httpRealm: realm });
      for (const record of envelope.records) {
        if (!record.accountRef || !record.clientID || !record.subject || !record.accessToken || !record.refreshToken) throw new Error('Incomplete transferred registration');
        const duplicate = previousLogins.find(item => item.username === record.accountRef);
        if (duplicate) throw new Error('Target account already exists; refuse overwrite');
        const login = Components.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(Components.interfaces.nsILoginInfo);
        login.init(origin, null, realm, record.accountRef, JSON.stringify(record), '', '');
        await Services.logins.addLoginAsync(login);
      }
      const refs = new Set(envelope.records.map(r => r.accountRef));
      const accounts = read('chatgptAccounts', []);
      write('chatgptAccounts', [...accounts.filter(a => !refs.has(a.accountRef)), ...envelope.accounts.filter(a => refs.has(a.accountRef))]);
      if (!read('chatgptHostID', '')) write('chatgptHostID', envelope.hostID);
      const presets = read('presets', []);
      const ids = new Set(envelope.presets.map(p => p.id));
      if (presets.some(p => ids.has(p.id))) throw new Error('Target preset ID already exists; refuse overwrite');
      write('presets', [...presets, ...envelope.presets]);
      Zotero.Prefs.set(prefix + 'selectedPresetID', envelope.presets[0].id, true);
      const saved = await Services.logins.searchLoginsAsync({ origin, httpRealm: realm });
      report.checks.protectedCredentialImport = envelope.records.every(r => saved.some(item => item.username === r.accountRef));
      report.checks.previousPresetCountPreserved = read('presets', []).length === presets.length + envelope.presets.length;
      report.accountCount = envelope.records.length;
      // The cipher is retained until formal inference and data checks pass.
    }
    Zotero.Prefs.set(prefix + 'migrationMode', '', true);
    report.completed = true;
  } catch (_) { report.completed = false; report.failure = 'protected-profile-migration-failed'; }
  await IOUtils.writeJSON(reportPath, report, { tmpPath: reportPath + '.tmp' });
  Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
}
