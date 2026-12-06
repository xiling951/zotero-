/* AGPL-3.0-or-later. Chrome window only; credentials never enter form controls. */
window.addEventListener('DOMContentLoaded', () => {
  const service = window.opener?.Zotero?.AISidebarChatGPT || window.Zotero?.AISidebarChatGPT;
  const byID = id => document.getElementById(id);
  const make = tag => document.createElementNS('http://www.w3.org/1999/xhtml', tag);
  let catalog = [], querying = null;
  const message = text => { byID('status').textContent = text; };
  function accounts() {
    const selected = byID('accounts').value;
    byID('accounts').replaceChildren();
    for (const account of service.accounts()) {
      const option = make('option'); option.value = account.accountRef;
      option.textContent = account.label + (account.connected === false ? '（需要重新登录）' : account.planEnabled ? '' : '（未授权订阅使用）'); byID('accounts').append(option);
    }
    if ([...byID('accounts').options].some(o => o.value === selected)) byID('accounts').value = selected;
  }
  function clearModels() { querying?.abort(); catalog = []; byID('models').replaceChildren(); }
  function cachedModels() {
    clearModels();
    const cached = service.savedModels(byID('accounts').value);
    catalog = cached.models;
    for (const model of catalog) { const option = make('option'); option.value = model.slug; option.textContent = model.displayName; byID('models').append(option); }
    if (cached.selected) byID('models').value = cached.selected;
    if (catalog.length) message('已载入上次保存的模型；可直接使用。点击“获取可用模型”可更新账号目录。');
  }
  async function action(fn) { try { await fn(); } catch (error) { message(error.message || '操作失败，请稍后重试。'); } }
  async function login(ref) {
    byID('login').disabled = true; byID('relogin').disabled = true; byID('cancel').disabled = false;
    message('请在浏览器中完成官方授权，然后返回本窗口。');
    try {
      const account = await service.signIn(ref); accounts(); byID('accounts').value = account.accountRef; clearModels();
      message(account.planEnabled ? '登录成功。请点击“获取可用模型”。' : '已登录，但未授权订阅推理。请重新登录并检查授权范围。');
    } finally { byID('login').disabled = false; byID('relogin').disabled = false; byID('cancel').disabled = true; }
  }
  byID('login').addEventListener('click', () => action(() => login()));
  byID('relogin').addEventListener('click', () => action(() => {
    if (!byID('accounts').value) throw new Error('请先选择账号。');
    return login(byID('accounts').value);
  }));
  byID('cancel').addEventListener('click', () => service.cancelSignIn());
  byID('logout').addEventListener('click', () => action(async () => {
    const ref = byID('accounts').value; if (!ref) throw new Error('请先选择账号。');
    const result = await service.signOut(ref); clearModels(); accounts();
    message(result.remoteRevoked ? '已退出所选 ChatGPT 账号。文献和聊天记录保持。' : '已清除本机登录，但未确认远程撤销；可在 ChatGPT 设置中断开本应用。');
  }));
  byID('accounts').addEventListener('change', cachedModels);
  byID('refresh').addEventListener('click', () => action(async () => {
    const ref = byID('accounts').value; if (!ref) throw new Error('请先登录或选择账号。');
    clearModels(); const controller = new AbortController(); querying = controller; message('正在查询此账号可用的模型…');
    const result = await service.models(ref, controller.signal);
    if (controller.signal.aborted || byID('accounts').value !== ref) return;
    catalog = result;
    for (const model of catalog) { const option = make('option'); option.value = model.slug; option.textContent = model.displayName; byID('models').append(option); }
    message(catalog.length ? '模型列表已获取。可测试后用于 AI 伴读。' : '当前账号没有返回可展示模型，请检查官方账号资格。');
  }));
  byID('save').addEventListener('click', () => action(() => {
    service.saveModel(byID('accounts').value, byID('models').value, catalog);
    message('已设为当前 AI 伴读模型。回到 PDF，选中文字后提问即可。');
  }));
  byID('test').addEventListener('click', () => action(async () => {
    const model = byID('models').value; const ref = byID('accounts').value;
    if (!model || !ref) throw new Error('请先获取并选择模型。');
    querying?.abort(); const controller = new AbortController(); querying = controller;
    message('正在测试订阅推理…'); let text = '';
    for await (const chunk of service.provider().stream([{ role: 'user', content: '请只回复：连接成功。' }], '你是中文论文阅读助手。',
      { provider: 'openai', model, extras: { authMode: 'chatgpt_oauth', accountRef: ref } }, controller.signal)) {
      if (chunk.type === 'error') throw new Error(chunk.message);
      if (chunk.type === 'text_delta') text += chunk.text;
    }
    message('测试完成：' + (text || '服务返回空文本，请核对模型。'));
  }));
  window.addEventListener('unload', () => { querying?.abort(); service.cancelSignIn(); });
  if (!service) { message('未能连接 Zotero ChatGPT 模块，请重新打开设置窗口。'); return; }
  accounts();
  cachedModels();
}, { once: true });
