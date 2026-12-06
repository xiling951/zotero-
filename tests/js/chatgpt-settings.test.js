const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local/content');
const markup = fs.readFileSync(path.join(root, 'chatgpt-settings.xhtml'), 'utf8');
const script = fs.readFileSync(path.join(root, 'chatgpt-settings.js'), 'utf8');
const dom = new JSDOM(markup, { contentType: 'application/xhtml+xml', runScripts: 'outside-only' });
const { window } = dom;
let networks = 0, saved = 0;
window.Zotero = { AISidebarChatGPT: {
  accounts: () => [{ accountRef: 'fixture-ref', label: 'Synthetic ChatGPT Account', planEnabled: true }],
  savedModels: () => ({ selected: 'account-model', models: [{ slug: 'account-model', displayName: 'Saved reading model' }] }),
  models: async () => { networks++; return []; },
  saveModel: (ref, model, catalog) => { assert.equal(ref, 'fixture-ref'); assert.equal(model, 'account-model'); assert.equal(catalog.length, 1); saved++; },
  cancelSignIn() {}
} };
window.eval(script);
window.dispatchEvent(new window.Event('DOMContentLoaded'));
assert.equal(window.document.getElementById('models').value, 'account-model');
assert.equal(networks, 0, 'opening settings reuses saved catalog without network or login');
window.document.getElementById('save').click();
assert.equal(saved, 1);
assert.ok(window.document.getElementById('status').textContent.includes('已设为当前'));
assert.ok(markup.includes('overflow-y: auto'), 'small/high-DPI windows retain access to all controls');
assert.ok(markup.includes('color-scheme: light dark'));
dom.window.close();
console.log('ChatGPT settings: real XHTML/script initialization, saved model restoration, no startup network and model save passed.');
