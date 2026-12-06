var darkModeWindows = new Map();
var preferencesThemeSupport;
const DARK_MODE_PREF = 'extensions.zotero-ai-sidebar-dark-mode.theme';
const DARK_SCOPE = ':root[data-zai-sidebar-theme="dark"] :is(#zai-column, #zai-note-column, .zai-app, .zai-quick-ask-layer, .zai-root-independent)';
const THEME_CHOICES = [['system', '跟随 Zotero'], ['light', '浅色'], ['dark', '深色']];
// Added nodes that can need theme controls injected into them.
const RELEVANT_NODES = '.header-layout-menu,.zai-compact-menu-content';

function install() {}
function uninstall() {}

async function startup(data) {
  await Promise.all([Zotero.initializationPromise, Zotero.unlockPromise, Zotero.uiReadyPromise]);
  if (!Zotero.Prefs.get(DARK_MODE_PREF, true)) Zotero.Prefs.set(DARK_MODE_PREF, 'dark', true);
  Zotero.AISidebarDarkMode = {
    getMode: getSidebarTheme,
    setMode: setSidebarTheme,
    refresh: () => { for (const controller of darkModeWindows.values()) controller.refresh(); },
    getWindowTheme: win => win.document.documentElement.getAttribute('data-zai-sidebar-theme'),
    getDiagnostics: win => darkModeWindows.get(win)?.diagnostics()
  };
  for (const win of Zotero.getMainWindows()) attachDarkMode(win);
  const scope = {Zotero,Services};
  Services.scriptloader.loadSubScript(data.rootURI + 'preferences-theme.js',scope);
  preferencesThemeSupport = scope.PreferenceThemeSupport.start(getSidebarTheme);
}

function getSidebarTheme() {
  const value = Zotero.Prefs.get(DARK_MODE_PREF, true);
  return THEME_CHOICES.some(choice => choice[0] === value) ? value : 'dark';
}

function setSidebarTheme(value) {
  if (!THEME_CHOICES.some(choice => choice[0] === value)) throw new Error('Unknown sidebar theme');
  Zotero.Prefs.set(DARK_MODE_PREF, value, true);
  for (const controller of darkModeWindows.values()) controller.refresh();
  preferencesThemeSupport?.refresh();
}

// Color changes are restricted to the sidebar; PDF images and other Zotero
// panels are never inverted or recolored.
function parseColor(token) {
  if (token[0] === '#') {
    let value = token.slice(1);
    if ([3,4].includes(value.length)) value = [...value].map(char => char + char).join('');
    if (![6,8].includes(value.length)) return null;
    return [parseInt(value.slice(0,2),16), parseInt(value.slice(2,4),16), parseInt(value.slice(4,6),16), value.length === 8 ? parseInt(value.slice(6,8),16)/255 : 1];
  }
  const numbers = token.match(/[\d.]+%?/g);
  if (!numbers || numbers.length < 3) return null;
  return numbers.map((number,index) => number.endsWith('%') ? parseFloat(number) * (index === 3 ? .01 : 2.55) : parseFloat(number)).concat(numbers.length === 3 ? [1] : []);
}

function remapColor(token, property) {
  const color = parseColor(token);
  if (!color) return token;
  let [r,g,b,a] = color;
  const maximum = Math.max(r,g,b), minimum = Math.min(r,g,b);
  const lightness = (maximum + minimum) / 510;
  const spread = maximum - minimum;
  const isForeground = /^(color|fill|stroke|text-decoration-color|caret-color|column-rule-color)$/.test(property);
  const isBorder = /border|outline|scrollbar/.test(property);
  if (isForeground) {
    if (lightness > .87) return token;
    if (spread < 35) {
      [r,g,b] = lightness < .25 ? [229,233,240] : lightness < .5 ? [190,197,209] : [158,169,185];
    } else {
      const mix = lightness < .6 ? .48 : .25;
      [r,g,b] = [r,g,b].map(value => Math.round(value + (255-value)*mix));
    }
  } else if (isBorder) {
    if (lightness > .65 && spread < 65) [r,g,b] = [70,79,94];
    else if (spread > 40) [r,g,b] = [r,g,b].map(value => Math.round(value*.65));
    else [r,g,b] = [67,75,89];
  } else if (/shadow/.test(property)) {
    [r,g,b] = [0,0,0];
  } else if (lightness > .68) {
    if (spread < 35) [r,g,b] = lightness > .94 ? [35,41,52] : [42,49,62];
    else if (r > b + 12) [r,g,b] = [55,42,38];
    else if (b > r + 8) [r,g,b] = [32,47,68];
    else if (g > r + 8) [r,g,b] = [29,52,44];
    else [r,g,b] = [39,45,57];
  }
  return a < 1 ? `rgba(${r}, ${g}, ${b}, ${a})` : `rgb(${r}, ${g}, ${b})`;
}

function transformColorValue(value, property) {
  if (/url\(/i.test(value)) return value;
  return value.replace(/#[\da-f]{3,8}\b|rgba?\([^)]*\)/gi, token => remapColor(token, property));
}

function generatedDarkRules(rules) {
  let output = '', count = 0;
  for (const rule of rules) {
    if (rule.type === 1 && rule.selectorText && rule.style) {
      const declarations = [];
      for (let index = 0; index < rule.style.length; index++) {
        const property = rule.style[index];
        if (property.startsWith('--') || !/color|background|border|shadow|outline|fill|stroke/.test(property)) continue;
        const value = rule.style.getPropertyValue(property);
        const transformed = transformColorValue(value, property);
        if (transformed !== value) declarations.push(`${property}:${transformed} !important`);
      }
      if (declarations.length) {
        // :is() keeps commas inside functional selectors intact.
        output += `${DARK_SCOPE} :is(${rule.selectorText}){${declarations.join(';')}}\n`;
        count++;
      }
    } else if (rule.cssRules && [4,12,17].includes(rule.type)) {
      const nested = generatedDarkRules(rule.cssRules);
      if (nested.count) {
        const heading = rule.cssText.slice(0,rule.cssText.indexOf('{'));
        output += heading + '{' + nested.css + '}\n';
        count += nested.count;
      }
    }
  }
  return {css:output,count};
}

const DARK_BASE_CSS = `
:root[data-zai-sidebar-theme="dark"] {
  --zai-bg-canvas:#181a1f; --zai-bg-surface:#1e2128; --zai-bg-hover:#272b35;
  --zai-border-subtle:#2d323e; --zai-border-strong:#3b4252;
  --zai-text-primary:#e6e8ee; --zai-text-secondary:#9ca3b2; --zai-text-muted:#6e7687;
  --zai-accent:#6ca0dc; --zai-accent-hover:#85b4e8; --zai-accent-soft:#1e2b3b;
  --zai-radius-sm:4px; --zai-radius-md:6px; --zai-radius-lg:8px;
  --zai-bg:#181a1f; --zai-panel:#1e2128; --zai-panel-strong:#181a1f; --zai-surface:#1e2128;
  --zai-border:#2d323e; --zai-border-strong:#3b4252;
  --zai-text:#e6e8ee; --zai-muted:#9ca3b2; --zai-faint:#6e7687;
  --zai-accent-strong:#85b4e8;
  --zai-blue:#6ca0dc; --zai-blue-soft:#1e2b3b; --zai-green:#6ec496; --zai-red:#e87c78;
  --zai-shadow:0 4px 12px rgba(0,0,0,.35);
}
:root[data-zai-sidebar-theme="dark"] :is(#zai-column,#zai-note-column,.zai-app,.zai-root-independent) {
  color-scheme:dark; color:var(--zai-text-primary); background:var(--zai-bg-canvas) !important;
  border-color:var(--zai-border-subtle) !important; scrollbar-color:#3b4252 transparent;
}
:root[data-zai-sidebar-theme="dark"].zai-docked-window.zai-docked-note-visible #zai-note-column {
  border-left:1px solid var(--zai-border-subtle) !important;
}
:root[data-zai-sidebar-theme="dark"] :is(#zai-column-splitter,#zai-note-column-splitter) {
  background:transparent !important;
}
`;

const THEME_BASE_CSS = `
:root[data-zai-sidebar-theme="light"] :is(#zai-column,#zai-note-column,.zai-app,.zai-root-independent) {color-scheme:light;}
.zai-sidebar-theme-field select {width:100%; min-width:0; padding:3px 7px; border-radius:4px; font:inherit;}
`;

const DARK_FINISH_CSS = `
${DARK_SCOPE} :is(.chat-view,.messages,.zai-note-root,.zai-note-window-body,.zai-note-rich-editor,.composer,.bubble-assistant) {
  background:var(--zai-bg-canvas) !important; color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} :is(.preset-switcher,.ctx-card,.zai-note-window-head,.bubble-user,.input-row,.zai-note-seg,.composer-send-mode) {
  background:var(--zai-bg-surface) !important; color:var(--zai-text-primary) !important;
  border-color:var(--zai-border-subtle) !important; box-shadow:none !important;
}
${DARK_SCOPE} .composer {border-top:1px solid var(--zai-border-subtle) !important;}
${DARK_SCOPE} .input-row:focus-within {background:var(--zai-bg-canvas) !important;border-color:var(--zai-border-strong) !important;box-shadow:none !important;}
${DARK_SCOPE} :is(.zai-compact-menu-content,.zai-note-menu-pop,.model-switcher-popup,.web-search-popup,.header-layout-choice-options,.composer-browser-menu) {
  background:var(--zai-bg-surface) !important; color:var(--zai-text-primary) !important;
  border-color:var(--zai-border-strong) !important; box-shadow:0 4px 12px rgba(0,0,0,.35) !important;
}
${DARK_SCOPE} .header-actions-menu .header-layout-menu > .zai-compact-menu-content {
  background:transparent !important; border:0 !important; box-shadow:none !important;
}
${DARK_SCOPE} :is(input,textarea,select) {
  color-scheme:dark; color:var(--zai-text-primary) !important; background-color:var(--zai-bg-surface) !important;
  border-color:var(--zai-border-subtle) !important; caret-color:var(--zai-text-primary);
}
${DARK_SCOPE} .input-row textarea {background-color:transparent !important;border-color:transparent !important;}
${DARK_SCOPE} .composer-preset-select {background-color:transparent !important;border-color:transparent !important;color:var(--zai-text-secondary) !important;}
${DARK_SCOPE} .composer-preset-switcher:hover .composer-preset-select,
${DARK_SCOPE} .composer-preset-switcher:focus-within .composer-preset-select {background-color:var(--zai-bg-hover) !important;border-color:transparent !important;}
${DARK_SCOPE} .composer-preset-switcher::before,
${DARK_SCOPE} .model-switcher .model-switcher-trigger::after,
${DARK_SCOPE} .header-layout-choice-trigger::after {color:var(--zai-text-muted) !important;}
${DARK_SCOPE} .composer-preset-switcher::after {color:var(--zai-text-secondary) !important;}
${DARK_SCOPE} .composer-preset-switcher:hover::after,
${DARK_SCOPE} .composer-preset-switcher:focus-within::after {color:var(--zai-text-primary) !important;}
@container composer-width (max-width: 600px) {
  ${DARK_SCOPE} .composer-preset-select,
  ${DARK_SCOPE} .composer-preset-switcher:hover .composer-preset-select,
  ${DARK_SCOPE} .composer-preset-switcher:focus-within .composer-preset-select {color:transparent !important;}
}
${DARK_SCOPE} :is(input,textarea)::placeholder {color:var(--zai-text-muted) !important;opacity:1;}
${DARK_SCOPE} :is(.conversation-tab,.conversation-icon,.conversation-action,.zai-note-seg button,.zai-note-icobtn,.preset-switcher button,.zai-compact-menu > summary,.model-switcher .model-switcher-trigger,.bubble-actions button,.header-actions-menu > .zai-compact-menu-content > button,.header-actions-menu .zai-icon-menu > .zai-icon-btn,.header-actions-menu .copy-debug-toggle) {
  background:transparent !important; border-color:transparent !important; color:var(--zai-text-secondary) !important; box-shadow:none !important;
}
${DARK_SCOPE} :is(.header-actions-menu > .zai-compact-menu-content > button,.header-actions-menu .zai-icon-menu > .zai-icon-btn,.header-actions-menu .copy-debug-toggle) {
  color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} .input-row .composer-switchers .composer-material-chip,
${DARK_SCOPE} .input-row .web-search-switcher .web-search-trigger {
  background:transparent !important; border-color:transparent !important; color:var(--zai-text-secondary) !important; box-shadow:none !important;
}
${DARK_SCOPE} :is(.zai-multi-note-new,.open-note-button,.arxiv-full-translation-button,.bubble-actions .zai-write-note,.zai-sidebar-theme-field select,.composer-reasoning select) {
  background:var(--zai-bg-canvas) !important; background-color:var(--zai-bg-canvas) !important; border-color:var(--zai-border-subtle) !important; color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} .preset-switcher .header-layout-choice .header-layout-choice-trigger {
  background:var(--zai-bg-canvas) !important; border:1px solid var(--zai-border-subtle) !important; color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} :is(.conversation-tab:hover,.conversation-icon:hover,.zai-note-seg button:hover:not(.on),.zai-note-icobtn:hover,.preset-switcher button:hover,.zai-compact-menu > summary:hover,.zai-compact-menu[open] > summary,.model-switcher .model-switcher-trigger:hover,.bubble-actions button:hover,.zai-multi-note-new:hover,.arxiv-full-translation-button:hover,.zai-note-menu-item:hover,.header-actions-menu > .zai-compact-menu-content > button:hover,.header-actions-menu .zai-icon-menu > .zai-icon-btn:hover,.header-actions-menu .copy-debug-toggle:hover) {
  background:var(--zai-bg-hover) !important; border-color:transparent !important; color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} .input-row .composer-switchers .composer-material-chip:hover,
${DARK_SCOPE} .input-row .web-search-switcher .web-search-trigger:hover {
  background:var(--zai-bg-hover) !important; border-color:transparent !important; color:var(--zai-text-primary) !important;
}
${DARK_SCOPE} :is(.zai-note-seg button.on,.open-note-button.is-open,.zai-multi-note-target,.input-row .composer-switchers .composer-material-chip.is-active,.input-row .web-search-live .web-search-trigger,.input-row .web-search-cached .web-search-trigger,.composer-send-mode-button.is-active,.model-switcher-item-active,.header-layout-choice-option.active,.zai-toolbar-icon--active) {
  background:var(--zai-accent-soft) !important; color:var(--zai-accent) !important; border-color:transparent !important; box-shadow:none !important;
}
${DARK_SCOPE} .conversation-tab.is-active {
  background:var(--zai-accent-soft) !important; color:var(--zai-accent) !important;
  border-color:transparent !important; border-bottom:2px solid var(--zai-accent) !important; box-shadow:none !important;
}
${DARK_SCOPE} .input-row .send-btn,
${DARK_SCOPE} .zai-note-empty-cta button {background:var(--zai-accent) !important;color:#11161d !important;border:0 !important;box-shadow:none !important;}
${DARK_SCOPE} .input-row .send-btn:hover:not(:disabled),
${DARK_SCOPE} .zai-note-empty-cta button:hover:not(:disabled) {background:var(--zai-accent-hover) !important;color:#11161d !important;}
${DARK_SCOPE} .input-row .send-btn:disabled {background:var(--zai-border-subtle) !important;color:var(--zai-text-muted) !important;}
${DARK_SCOPE} .input-row .stop-btn {background:var(--zai-bg-canvas) !important;border-color:var(--zai-border-strong) !important;color:var(--zai-text-primary) !important;box-shadow:none !important;}
${DARK_SCOPE} .input-row .stop-btn:hover {background:var(--zai-bg-hover) !important;border-color:var(--zai-red) !important;color:var(--zai-red) !important;}
${DARK_SCOPE} :is(.bubble-usage,.arxiv-source-badge,.zai-note-window-status,.conversation-history-label,.composer-option-label) {
  background:transparent !important; border:0 !important; color:var(--zai-text-muted) !important;
}
${DARK_SCOPE} .bubble-avatar {background:var(--zai-bg-surface) !important;border-color:var(--zai-border-subtle) !important;color:var(--zai-text-secondary) !important;}
${DARK_SCOPE} .bubble-role {background:transparent !important;color:var(--zai-text-secondary) !important;}
${DARK_SCOPE} .yolo-toggle-track {background:var(--zai-border-strong) !important;}
${DARK_SCOPE} .yolo-toggle input:checked + .yolo-toggle-track {background:var(--zai-accent) !important;}
${DARK_SCOPE} .yolo-toggle input:checked + .yolo-toggle-track::after {background:#11161d !important;}
${DARK_SCOPE} .markdown-table-wrap {background:var(--zai-bg-canvas) !important;border-color:var(--zai-border-subtle) !important;}
${DARK_SCOPE} .markdown-table th {background:var(--zai-bg-surface) !important;color:var(--zai-text-primary) !important;border-color:var(--zai-border-subtle) !important;}
${DARK_SCOPE} .markdown-table td {background:var(--zai-bg-canvas) !important;color:var(--zai-text-primary) !important;border-color:var(--zai-border-subtle) !important;}
${DARK_SCOPE} .markdown-table tr:nth-child(even) td {background:var(--zai-bg-surface) !important;}
${DARK_SCOPE} :is(a,.markdown-body a,.bubble-content a,.bubble-body a) {color:var(--zai-accent) !important;}
${DARK_SCOPE} :is(pre,.markdown-body pre,.bubble-content pre,.bubble-body pre,.zai-note-rich-editor pre) {background:#14171c !important;color:var(--zai-text-primary) !important;border-color:var(--zai-border-subtle) !important;}
${DARK_SCOPE} :is(code,.bubble-body code,.zai-note-rich-editor code) {background:var(--zai-bg-surface) !important;color:var(--zai-text-primary) !important;}
${DARK_SCOPE} pre code {background:transparent !important;color:inherit !important;}
${DARK_SCOPE} :is(blockquote,.markdown-body blockquote,.bubble-body blockquote) {color:var(--zai-text-secondary) !important;background:var(--zai-bg-surface) !important;border-color:var(--zai-border-strong) !important;}
${DARK_SCOPE} :is(button,summary,select):focus-visible {outline:2px solid var(--zai-accent) !important;outline-offset:1px;}
${DARK_SCOPE} ::selection {background:#2b4768;color:#ffffff;}
`;

function attachDarkMode(win) {
  if (darkModeWindows.has(win)) return;
  const doc = win.document;
  let closed = false, scheduled = false, sourceSheet = null, sourceRuleCount = 0;
  const timers = [];
  const baseStyle = doc.createElementNS('http://www.w3.org/1999/xhtml','style');
  baseStyle.id = 'zai-sidebar-theme-base-style';
  baseStyle.textContent = THEME_BASE_CSS;
  const style = doc.createElementNS('http://www.w3.org/1999/xhtml','style');
  style.id = 'zai-sidebar-dark-mode-style';
  style.textContent = DARK_BASE_CSS + DARK_FINISH_CSS;
  doc.documentElement.append(baseStyle, style);
  const media = win.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    const choice = getSidebarTheme();
    const resolved = choice === 'system' ? media.matches ? 'dark' : 'light' : choice;
    if (doc.documentElement.getAttribute('data-zai-sidebar-theme') !== resolved) doc.documentElement.setAttribute('data-zai-sidebar-theme',resolved);
    const shouldDisable = resolved !== 'dark';
    style.disabled = shouldDisable;
    if (style.sheet) style.sheet.disabled = shouldDisable;
    for (const select of doc.querySelectorAll('.zai-sidebar-theme-select')) if (select.value !== choice) select.value = choice;
    for (const item of doc.querySelectorAll('[data-zai-sidebar-theme-choice]')) {
      const selected = item.getAttribute('data-zai-sidebar-theme-choice') === choice;
      if (selected) item.setAttribute('checked','true'); else item.removeAttribute('checked');
    }
  };
  let colorRuleCount = 0;
  const installColors = () => {
    const sheet = [...doc.styleSheets].find(candidate => /(?:zotero-ai-sidebar|ZoteroAISidebar).*\/sidebar\.css(?:\?|$)/i.test(candidate.href || ''));
    if (!sheet) return;
    let rules;
    try { rules = sheet.cssRules; } catch { return; }
    if (sourceSheet === sheet && sourceRuleCount === rules.length) return;
    const generated = generatedDarkRules(rules);
    sourceSheet = sheet; sourceRuleCount = rules.length; colorRuleCount = generated.count;
    style.textContent = DARK_BASE_CSS + generated.css + DARK_FINISH_CSS;
  };
  const installControls = () => {
    for (const content of doc.querySelectorAll('.header-layout-menu > .zai-compact-menu-content')) {
      if (content.querySelector('.zai-sidebar-theme-field')) continue;
      const field = doc.createElementNS('http://www.w3.org/1999/xhtml','label');
      field.className = 'header-layout-field zai-sidebar-theme-field';
      const text = doc.createElementNS('http://www.w3.org/1999/xhtml','span'); text.textContent = '侧栏主题';
      const select = doc.createElementNS('http://www.w3.org/1999/xhtml','select');
      select.className = 'zai-sidebar-theme-select'; select.setAttribute('aria-label','AI 侧栏主题');
      for (const [value,label] of THEME_CHOICES) {
        const option = doc.createElementNS('http://www.w3.org/1999/xhtml','option');
        option.value = value; option.textContent = label; select.append(option);
      }
      select.value = getSidebarTheme();
      select.addEventListener('change',() => setSidebarTheme(select.value));
      field.append(text,select); content.append(field);
    }
    if (!doc.getElementById('zai-sidebar-theme-tools')) {
      const parent = doc.getElementById('menu_ToolsPopup');
      if (parent) {
        const menu = doc.createXULElement('menu'); menu.id = 'zai-sidebar-theme-tools';menu.setAttribute('label','AI 侧栏主题');
        const popup = doc.createXULElement('menupopup');
        for (const [value,label] of THEME_CHOICES) {
          const item = doc.createXULElement('menuitem');
          item.setAttribute('label',label);item.setAttribute('type','radio');item.setAttribute('name','zai-sidebar-theme-choice');
          item.setAttribute('data-zai-sidebar-theme-choice',value);
          item.addEventListener('command',() => setSidebarTheme(value));popup.append(item);
        }
        menu.append(popup);parent.append(menu);
      }
    }
  };
  const refresh = () => {if(!closed){installColors();installControls();apply();}};
  const schedule = () => {
    if (scheduled || closed) return;
    scheduled = true;
    win.requestAnimationFrame(() => {scheduled = false;refresh();});
  };
  // The main window mutates constantly (item tree, reader tabs, streamed chat
  // replies). Only a new stylesheet link or a newly rendered layout menu can
  // change what refresh() produces, so every other mutation is ignored.
  const watchedLinks = new WeakSet();
  const watchLink = link => {
    if (watchedLinks.has(link)) return;
    watchedLinks.add(link);
    // cssRules is unavailable until the sheet has loaded.
    link.addEventListener('load',schedule,{once:true});
  };
  const isRelevant = node => {
    if (node.nodeType !== 1) return false;
    if (node.localName === 'link') {watchLink(node);return true;}
    if (node.matches?.(RELEVANT_NODES)) return true;
    if (!node.firstElementChild) return false;
    for (const link of node.querySelectorAll('link')) watchLink(link);
    return !!node.querySelector(RELEVANT_NODES + ',link');
  };
  const observer = new win.MutationObserver(records => {
    if (scheduled || closed) return;
    for (const record of records) for (const node of record.addedNodes) if (isRelevant(node)) {schedule();return;}
  });
  observer.observe(doc.documentElement,{childList:true,subtree:true});
  for (const link of doc.querySelectorAll('link')) watchLink(link);
  media.addEventListener('change',apply);
  darkModeWindows.set(win,{
    refresh,
    diagnostics:() => ({mode:getSidebarTheme(),resolved:doc.documentElement.getAttribute('data-zai-sidebar-theme'),systemDark:media.matches,colorRules:colorRuleCount,controls:doc.querySelectorAll('.zai-sidebar-theme-select').length,toolsMenu:!!doc.getElementById('zai-sidebar-theme-tools')}),
    destroy:() => {
      closed = true;observer.disconnect();media.removeEventListener('change',apply);
      for (const timer of timers) win.clearTimeout(timer);
      baseStyle.remove();style.remove();doc.documentElement.removeAttribute('data-zai-sidebar-theme');
      doc.getElementById('zai-sidebar-theme-tools')?.remove();
      for (const field of doc.querySelectorAll('.zai-sidebar-theme-field')) field.remove();
    }
  });
  refresh();
  for (const delay of [500,1500,4000,10000]) timers.push(win.setTimeout(refresh,delay));
}

async function onMainWindowLoad({window}) {attachDarkMode(window);}
async function onMainWindowUnload({window}) {darkModeWindows.get(window)?.destroy();darkModeWindows.delete(window);}
async function shutdown() {
  preferencesThemeSupport?.stop();preferencesThemeSupport = null;
  for (const controller of darkModeWindows.values()) controller.destroy();
  darkModeWindows.clear();delete Zotero.AISidebarDarkMode;
}
