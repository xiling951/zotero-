/* AGPL-3.0-or-later. Official SIWC public-client OAuth; no browser session extraction. */
var createChatGPTAuth = function (deps) {
  const AUTH = 'https://auth.openai.com';
  const RESOURCE = 'https://api.openai.com/v1';
  const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
  const refreshing = new Map();
  const signingOut = new Set();
  const subscribers = new Set();
  const controllers = new Set();
  let pending = null;
  let closed = false;
  const now = () => deps.now ? deps.now() : Date.now();
  const encode = value => new deps.TextEncoder().encode(value);
  const base64 = bytes => deps.btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const random = () => base64(deps.crypto.getRandomValues(new Uint8Array(32)));
  const parseJWT = part => {
    if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('身份令牌格式无效。');
    const binary = deps.atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - part.length % 4) % 4));
    return Uint8Array.from(binary, c => c.charCodeAt(0));
  };
  function failure(code, status) {
    const known = {
      invalid_grant: '登录凭据已失效，请重新登录 ChatGPT。',
      invalid_refresh_token: '登录凭据已失效，请重新登录 ChatGPT。',
      refresh_token_reused: '登录凭据已失效，请重新登录 ChatGPT。',
      refresh_token_expired: '登录凭据已过期，请重新登录 ChatGPT。',
      token_expired: '登录凭据已过期，请重新登录 ChatGPT。',
      refresh_token_invalidated: '登录凭据已失效，请重新登录 ChatGPT。',
      subscription_sharing_usage_limit_exceeded: 'ChatGPT 订阅用量达到限制。请查看 ChatGPT 设置中的用量，或手动选择其他账号。',
      subscription_sharing_usage_unavailable: 'ChatGPT 暂时无法检查订阅用量，请稍后重试。',
      subscription_sharing_user_not_eligible: '当前 ChatGPT 账号或工作区暂不支持订阅接入。',
      subscription_sharing_unsupported_capability: 'ChatGPT 订阅通道不支持本次请求中的能力，请检查适配配置。',
      subscription_sharing_route_not_supported: 'ChatGPT 订阅请求的接口不受支持。',
      subscription_sharing_invalid_user: 'ChatGPT 身份校验失败，请检查账号连接。',
      chatpass_v2_scope_not_authorized: '当前 ChatGPT 账号未授权订阅推理。',
      invalid_client: 'ChatGPT 客户端注册信息无效，请重新连接账号。'
    };
    const error = new Error(known[code] || ({ 401: 'ChatGPT 身份验证失败，请检查账号登录状态。', 403: 'ChatGPT 拒绝本次访问，请检查账号资格、地区及工作区政策。', 429: 'ChatGPT 请求或用量受限，请稍后重试。', 503: 'ChatGPT 服务暂时不可用，请稍后重试。' }[status]) || '无法完成 ChatGPT 请求，请检查网络或稍后重试。');
    error.code = Object.hasOwn(known, code || '') ? code : 'chatgpt_request_failed';
    error.status = status || 0;
    return error;
  }
  async function request(url, options = {}) {
    if (closed) throw new Error('ChatGPT 连接已关闭。');
    const parsed = new deps.URL(url);
    if (parsed.origin !== AUTH || parsed.username || parsed.password) throw new Error('拒绝向非官方地址发送认证请求。');
    const controller = new deps.AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    if (options.signal?.aborted) throw new Error('ChatGPT 请求已停止。');
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = deps.setTimeout(abort, 45000);
    try {
      const response = await deps.fetch(url, { ...options, signal: controller.signal, credentials: 'omit', redirect: 'error' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw failure(typeof body.error === 'string' ? body.error : body.error?.code, response.status);
      return body;
    } catch (error) {
      if (error.status) throw error;
      if (options.signal?.aborted) throw new Error('ChatGPT 请求已停止。');
      throw new Error('无法完成 ChatGPT 认证请求，请检查网络或稍后重试。');
    } finally {
      deps.clearTimeout(timer);
      controllers.delete(controller);
      options.signal?.removeEventListener('abort', abort);
    }
  }
  const notify = () => { for (const fn of subscribers) { try { fn(); } catch (_) {} } };
  const index = () => deps.getAccounts() || [];
  function publicAccount(record) {
    return { accountRef: record.accountRef, label: record.label, clientID: record.clientID,
      connected: !!record.accessToken && !!record.refreshToken,
      planEnabled: String(record.scope || '').split(/\s+/).includes('chatgpt.tokens.use.direct') };
  }
  async function persist(record) {
    await deps.storage.put(record.accountRef, record);
    const accounts = index().filter(item => item.accountRef !== record.accountRef);
    accounts.push(publicAccount(record));
    deps.setAccounts(accounts);
    notify();
  }
  async function validateIDToken(token, clientID, nonce) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw new Error('ChatGPT 身份令牌无效。');
    let header, claims;
    try {
      const decoder = new deps.TextDecoder('utf-8', { fatal: true });
      header = JSON.parse(decoder.decode(parseJWT(parts[0])));
      claims = JSON.parse(decoder.decode(parseJWT(parts[1])));
    } catch (_) { throw new Error('ChatGPT 身份令牌无法解析。'); }
    if (!['RS256', 'ES256'].includes(header.alg) || !header.kid || header.jku || header.x5u || header.crit?.length) throw new Error('不支持的 ChatGPT 身份签名。');
    const jwks = await request(AUTH + '/.well-known/jwks.json');
    const jwk = jwks.keys?.find(k => k.kid === header.kid && (!k.use || k.use === 'sig') && (!k.alg || k.alg === header.alg));
    if (!jwk) throw new Error('无法验证 ChatGPT 身份签名。');
    const algorithm = header.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } : { name: 'ECDSA', namedCurve: 'P-256' };
    const key = await deps.crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    const valid = await deps.crypto.subtle.verify(header.alg === 'RS256' ? algorithm : { name: 'ECDSA', hash: 'SHA-256' }, key, parseJWT(parts[2]), encode(parts[0] + '.' + parts[1]));
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!valid || claims.iss !== AUTH || !audiences.includes(clientID) || (audiences.length > 1 && claims.azp !== clientID)
      || typeof claims.exp !== 'number' || claims.exp * 1000 <= now() || !claims.sub
      || (claims.nbf && claims.nbf * 1000 > now() + 60000) || (nonce && claims.nonce !== nonce)) {
      throw new Error('ChatGPT 身份校验失败，账号未被替换。');
    }
    return claims;
  }
  async function exchange(fields, signal) {
    const params = new deps.URLSearchParams({ ...fields, resource: RESOURCE });
    return request(AUTH + '/api/accounts/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString(), signal });
  }
  function mergeTokens(record, tokens) {
    if (!tokens.access_token || !tokens.refresh_token || !(Number(tokens.expires_in) > 0) || (tokens.token_type && tokens.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('ChatGPT 未返回完整的可续期凭据。');
    }
    return { ...record, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
      idToken: tokens.id_token || record.idToken, scope: tokens.scope ?? record.scope ?? '',
      expiresAt: now() + Number(tokens.expires_in) * 1000, savedAt: now() };
  }
  async function signIn(accountRef) {
    if (closed) throw new Error('ChatGPT 连接已关闭。');
    if (pending) throw new Error('已有 ChatGPT 登录正在进行，请完成或取消后再试。');
    if (accountRef && signingOut.has(accountRef)) throw new Error('此账号正在退出，请稍后重新登录。');
    const old = accountRef ? await deps.storage.get(accountRef) : null;
    if (accountRef && !old) throw new Error('找不到已保存的账号注册，请添加新账号。');
    const controller = new deps.AbortController();
    const attempt = { accountRef, state: random(), nonce: random(), verifier: random(), controller, listener: null, consumed: false };
    pending = attempt;
    let timer;
    try {
      let hostID = deps.getHostID();
      if (!hostID) { hostID = 'urn:uuid:' + deps.crypto.randomUUID(); deps.setHostID(hostID); }
      const challenge = base64(await deps.crypto.subtle.digest('SHA-256', encode(attempt.verifier)));
      const callbackPromise = new Promise((resolve, reject) => {
        attempt.resolve = resolve; attempt.reject = reject;
        controller.signal.addEventListener('abort', () => reject(new Error('ChatGPT 登录已取消或超时。')), { once: true });
      });
      // Attach a rejection handler before opening a browser or awaiting any other work.
      callbackPromise.catch(() => {});
      attempt.listener = await deps.listenCallback(query => {
        if (attempt.consumed || query.get('state') !== attempt.state) return false;
        attempt.consumed = true;
        attempt.resolve(query);
        return true;
      });
      if (controller.signal.aborted || closed) throw new Error('ChatGPT 登录已取消。');
      const redirectURI = 'http://127.0.0.1:' + attempt.listener.port + '/auth/callback';
      const params = new deps.URLSearchParams({ client_id: old?.clientID || 'dynamic_agent_client', ext_agent_host_id: hostID,
        response_type: 'code', redirect_uri: redirectURI, scope: SCOPE, resource: RESOURCE,
        state: attempt.state, nonce: attempt.nonce, code_challenge_method: 'S256', code_challenge: challenge });
      if (!old) params.set('agent_name_hint', 'Zotero AI Sidebar');
      else if (old.idToken) params.set('id_token_hint', old.idToken);
      if (old && !publicAccount(old).planEnabled) params.set('prompt', 'consent');
      timer = deps.setTimeout(() => controller.abort(), 600000);
      deps.openURL(AUTH + '/api/accounts/authorize?' + params.toString());
      const callback = await callbackPromise;
      if (callback.has('error')) throw new Error('ChatGPT 授权未完成，原账号保持可用。');
      const clientID = callback.get('client_id') || old?.clientID;
      if (!clientID || clientID === 'dynamic_agent_client' || (old && old.clientID !== clientID) || !callback.get('code')) throw new Error('ChatGPT 注册回调不完整或账号注册不匹配。');
      const tokens = await exchange({ grant_type: 'authorization_code', client_id: clientID,
        code: callback.get('code'), code_verifier: attempt.verifier, redirect_uri: redirectURI }, controller.signal);
      const claims = await validateIDToken(tokens.id_token, clientID, attempt.nonce);
      if (old && claims.sub !== old.subject) throw new Error('返回的 ChatGPT 账号与所选账号不同，原账号未被替换。');
      const record = mergeTokens({ accountRef: old?.accountRef || deps.crypto.randomUUID(), clientID,
        subject: claims.sub, label: old?.label || 'ChatGPT 账号 ' + (index().length + 1) }, tokens);
      if (controller.signal.aborted) throw new Error('ChatGPT 登录已取消。');
      await persist(record);
      return publicAccount(record);
    } finally {
      if (timer) deps.clearTimeout(timer);
      if (attempt.listener) await attempt.listener.close();
      if (pending === attempt) pending = null;
      notify();
    }
  }
  async function access(accountRef) {
    if (closed) throw new Error('ChatGPT 连接已关闭。');
    if (signingOut.has(accountRef)) throw new Error('此 ChatGPT 账号正在退出。');
    if (refreshing.has(accountRef)) return refreshing.get(accountRef);
    const operation = (async () => {
      let record = await deps.storage.get(accountRef);
      if (!record?.accessToken) throw new Error('请先登录 ChatGPT 账号。');
      if (!publicAccount(record).planEnabled) throw new Error('已登录，但尚未授权使用 ChatGPT 订阅。');
      if (record.expiresAt > now() + 60000) return record.accessToken;
      try {
        const tokens = await exchange({ grant_type: 'refresh_token', client_id: record.clientID, refresh_token: record.refreshToken });
        record = mergeTokens(record, tokens);
        if (tokens.id_token) {
          const claims = await validateIDToken(tokens.id_token, record.clientID);
          if (claims.sub !== record.subject) throw new Error('续期返回了不同的账号身份。');
        }
        await persist(record);
        return record.accessToken;
      } catch (error) {
        if (['invalid_grant', 'invalid_refresh_token', 'refresh_token_reused', 'refresh_token_expired', 'token_expired', 'refresh_token_invalidated'].includes(error.code)) {
          await persist({ ...record, accessToken: '', refreshToken: '', idToken: '' });
        }
        throw error;
      }
    })();
    refreshing.set(accountRef, operation);
    try { return await operation; } finally { refreshing.delete(accountRef); }
  }
  async function signOut(accountRef) {
    if (signingOut.has(accountRef)) throw new Error('此账号正在退出。');
    signingOut.add(accountRef);
    if (pending?.accountRef === accountRef) pending.controller.abort();
    try {
    // Let an in-flight rotating refresh settle before revoking that session.
    await refreshing.get(accountRef)?.catch(() => {});
    const record = await deps.storage.get(accountRef);
    let remoteRevoked = !record?.refreshToken;
    if (record?.refreshToken) {
      try {
        await request(AUTH + '/api/accounts/oauth/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new deps.URLSearchParams({ token: record.refreshToken, token_type_hint: 'refresh_token', client_id: record.clientID }).toString() });
        remoteRevoked = true;
      } catch (_) {}
    }
    if (record) await persist({ ...record, accessToken: '', refreshToken: '', idToken: '' });
    return { remoteRevoked };
    } finally { signingOut.delete(accountRef); }
  }
  return { signIn, signOut, access, failure, validateIDToken, accounts: index,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    cancelSignIn() { pending?.controller.abort(); },
    async close() { closed = true; pending?.controller.abort(); for (const controller of controllers) controller.abort(); if (pending?.listener) await pending.listener.close(); subscribers.clear(); }
  };
};
