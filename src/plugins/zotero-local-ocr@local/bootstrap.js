/* Local OCR integration, AGPL-3.0-or-later. All document data stays local. */
var OCR;
var chromeHandle;
var OCR_ID = 'zotero-local-ocr@local';

function install() {}
function uninstall() {}

async function startup(data) {
  await Promise.all([Zotero.initializationPromise, Zotero.unlockPromise, Zotero.uiReadyPromise]);
  const aom = Components.classes['@mozilla.org/addons/addon-manager-startup;1']
    .getService(Components.interfaces.amIAddonManagerStartup);
  chromeHandle = aom.registerChrome(Services.io.newURI(data.rootURI + 'manifest.json'),
    [['content', 'zotero-local-ocr', data.rootURI + 'content/']]);
  Components.utils.importGlobalProperties(['PathUtils', 'IOUtils']);
  const scope = { Zotero, Services, ChromeUtils, Components, PathUtils, IOUtils };
  Services.scriptloader.loadSubScript(data.rootURI + 'controller.js', scope);
  OCR = new scope.LocalOCRController();
  Zotero.LocalOCR = OCR;
  await OCR.start();
}

function onMainWindowLoad({ window }) { OCR?.attach(window); }
function onMainWindowUnload({ window }) { OCR?.detach(window); }

async function shutdown() {
  await OCR?.stop();
  delete Zotero.LocalOCR;
  OCR = null;
  chromeHandle?.destruct();
  chromeHandle = null;
}
