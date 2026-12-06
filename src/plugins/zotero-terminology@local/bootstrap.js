/* AGPL-3.0-or-later. Reviewed terminology stays in the local Zotero data directory. */
var terminology, chromeHandle;
function install() {}
function uninstall() {}
async function startup(data) {
  await Promise.all([Zotero.initializationPromise, Zotero.uiReadyPromise]);
  const aom = Components.classes['@mozilla.org/addons/addon-manager-startup;1'].getService(Components.interfaces.amIAddonManagerStartup);
  chromeHandle = aom.registerChrome(Services.io.newURI(data.rootURI + 'manifest.json'), [['content', 'zotero-terminology', data.rootURI + 'content/']]);
  const scope = { Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils };
  Services.scriptloader.loadSubScript(data.rootURI + 'core.js', scope);
  Services.scriptloader.loadSubScript(data.rootURI + 'controller.js', scope);
  terminology = new scope.TerminologyController();
  await terminology.start();
  Zotero.Terminology = terminology;
}
function onMainWindowLoad({ window }) { terminology?.attach(window); }
function onMainWindowUnload({ window }) { terminology?.detach(window); }
async function shutdown() {
  await terminology?.stop();
  if (Zotero.Terminology === terminology) delete Zotero.Terminology;
  terminology = null; chromeHandle?.destruct(); chromeHandle = null;
}
