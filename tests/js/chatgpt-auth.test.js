const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../src/plugins/zotero-ai-sidebar@local/content/scripts/chatgpt-auth.js'), 'utf8');
const ctx = vm.createContext({ Map, Set, Uint8Array, Object, Error, String, Number, JSON, Date });
vm.runInContext(source, ctx);
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

(async () => {
  const pair = await webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']);
  const jwk = { ...await webcrypto.subtle.exportKey('jwk', pair.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
  async function jwt(claims, header = {}) {
    const unsigned = b64({ alg: 'RS256', kid: 'fixture-key', ...header }) + '.' + b64(claims);
    const signature = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(unsigned));
    return unsigned + '.' + Buffer.from(signature).toString('base64url');
  }
  function fixture(overrides = {}) {
    let time = Date.now(), accounts = [], host = '', callback, opened, tokenCalls = 0, mode = '', closed = 0;
    const secrets = new Map(), requests = [];
    const deps = {
      crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
      btoa: v => Buffer.from(v, 'binary').toString('base64'), atob: v => Buffer.from(v, 'base64').toString('binary'),
      now: () => time, getHostID: () => host, setHostID: v => { host = v; },
      getAccounts: () => accounts, setAccounts: v => { accounts = v; },
      storage: { get: async r => secrets.get(r), put: async (r, s) => { secrets.set(r, structuredClone(s)); } },
      listenCallback: async fn => { callback = fn; return { port: 54321, close: async () => { closed++; } }; },
      openURL: url => { opened = new URL(url); },
      fetch: async (url, options) => {
        requests.push({ url, options });
        assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
        if (url.endsWith('/jwks.json')) return { ok: true, json: async () => ({ keys: [jwk] }) };
        if (url.endsWith('/revoke')) return { ok: true, json: async () => { throw new Error('empty success'); } };
        tokenCalls++;
        if (mode === 'network') throw new Error('untrusted-upstream-do-not-expose');
        if (mode === 'invalid_grant') return { ok: false, status: 400, json: async () => ({ error: mode }) };
        const params = new URLSearchParams(options.body);
        assert.equal(params.get('resource'), 'https://api.openai.com/v1');
        assert.equal(params.get('client_id'), 'oaiapp_fixture');
        if (params.get('grant_type') === 'authorization_code') {
          assert.equal(params.get('redirect_uri'), opened.searchParams.get('redirect_uri'));
          const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(params.get('code_verifier')));
          assert.equal(Buffer.from(digest).toString('base64url'), opened.searchParams.get('code_challenge'));
        }
        const claims = { iss: 'https://auth.openai.com', aud: 'oaiapp_fixture', sub: mode === 'wrong_identity' ? 'different' : 'fixture-user', exp: Math.floor(time / 1000) + 3600, nonce: mode === 'wrong_nonce' ? 'wrong' : opened.searchParams.get('nonce') };
        return { ok: true, json: async () => ({ access_token: 'synthetic-access-' + tokenCalls, refresh_token: 'synthetic-refresh-' + tokenCalls,
          token_type: 'Bearer', expires_in: 3600, scope: mode === 'no_scope' ? 'openid profile' : 'openid offline_access resource.invoke chatgpt.tokens.use.direct', id_token: await jwt(claims) }) };
      }, ...overrides
    };
    const service = ctx.createChatGPTAuth(deps);
    async function begun(ref) {
      opened = null;
      const pending = service.signIn(ref);
      // Avoid unhandled rejections for intentionally malformed callbacks.
      pending.catch(() => {});
      for (let i = 0; i < 100 && !opened; i++) await new Promise(resolve => setTimeout(resolve, 1));
      assert.ok(opened);
      return { pending, query: new URLSearchParams({ state: opened.searchParams.get('state'), code: 'synthetic-code', client_id: 'oaiapp_fixture' }) };
    }
    async function login(ref) { const { pending, query } = await begun(ref); assert.equal(callback(query), true); return pending; }
    return { service, secrets, requests, begun, login, accept: q => callback(q), get opened() { return opened; }, get accounts() { return accounts; }, get calls() { return tokenCalls; }, get closed() { return closed; }, set mode(v) { mode = v; }, advance: n => { time += n; } };
  }

  const f = fixture();
  assert.equal(f.requests.length, 0, 'constructing auth never performs network requests');
  const account = await f.login();
  assert.equal(account.planEnabled, true);
  assert.equal(f.opened.origin, 'https://auth.openai.com');
  assert.equal(f.opened.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.match(f.opened.searchParams.get('ext_agent_host_id'), /^urn:uuid:/);
  assert.equal(JSON.stringify(f.accounts).includes('synthetic-'), false, 'preferences index contains no tokens');
  assert.equal(f.closed, 1);
  const host = f.opened.searchParams.get('ext_agent_host_id');
  assert.equal(await f.service.access(account.accountRef), 'synthetic-access-1');
  f.advance(3600000);
  const tokens = await Promise.all([f.service.access(account.accountRef), f.service.access(account.accountRef), f.service.access(account.accountRef)]);
  assert.equal(f.calls, 2, 'rotating refresh is serialized');
  assert.equal(new Set(tokens).size, 1);
  assert.equal(f.secrets.get(account.accountRef).refreshToken, 'synthetic-refresh-2');
  const next = await f.begun(account.accountRef);
  assert.equal(f.opened.searchParams.get('client_id'), 'oaiapp_fixture');
  assert.equal(f.opened.searchParams.get('ext_agent_host_id'), host);
  assert.equal(f.accept(new URLSearchParams({ state: 'forged', code: 'x' })), false);
  assert.equal(f.accept(next.query), true);
  assert.equal(f.accept(next.query), false, 'callbacks are single use');
  await next.pending;
  assert.equal(f.accounts.length, 1, 'reauthorization does not duplicate accounts');

  for (const mode of ['wrong_nonce', 'wrong_identity']) {
    f.mode = mode;
    const before = JSON.stringify(f.secrets.get(account.accountRef));
    await assert.rejects(f.login(account.accountRef), /身份|账号/);
    assert.equal(JSON.stringify(f.secrets.get(account.accountRef)), before, 'failed sign-in cannot replace active credentials');
  }
  f.mode = 'network'; f.advance(3600000);
  await assert.rejects(f.service.access(account.accountRef), e => !e.message.includes('untrusted'));
  assert.ok(f.secrets.get(account.accountRef).refreshToken, 'temporary errors preserve tokens');
  f.mode = 'invalid_grant';
  await assert.rejects(f.service.access(account.accountRef), /失效/);
  assert.equal(f.secrets.get(account.accountRef).refreshToken, '');

  const denied = fixture(); denied.mode = 'no_scope';
  const identityOnly = await denied.login(); assert.equal(identityOnly.planEnabled, false);
  await assert.rejects(denied.service.access(identityOnly.accountRef), /未授权/);
  const cancelled = fixture(); const attempt = await cancelled.begun();
  cancelled.service.cancelSignIn(); await assert.rejects(attempt.pending, /取消/);
  assert.equal(cancelled.accounts.length, 0); assert.equal(cancelled.closed, 1);
  const incomplete = fixture(); const missing = await incomplete.begun(); missing.query.delete('client_id'); incomplete.accept(missing.query);
  await assert.rejects(missing.pending, /不完整/);
  const badJWT = await jwt({ iss: 'https://not-openai.example', sub: 'x', aud: 'x', exp: Date.now() / 1000 + 1000 });
  await assert.rejects(f.service.validateIDToken(badJWT, 'x'), /身份校验/);
  await assert.rejects(f.service.validateIDToken(b64({ alg: 'none' }) + '.' + b64({}) + '.x', 'x'), /签名/);
  await assert.rejects(f.service.validateIDToken(badJWT.slice(0, -6) + 'AAAAAA', 'x'), /身份校验/);
  const out = fixture(); const signed = await out.login();
  assert.equal((await out.service.signOut(signed.accountRef)).remoteRevoked, true);
  assert.equal(out.secrets.get(signed.accountRef).accessToken, '');
  await out.service.close();
  await assert.rejects(out.service.access(signed.accountRef), /关闭/);
  console.log('ChatGPT OAuth: signed JWT/PKCE, callback isolation, scopes, protected-store boundary, token rotation, transient/terminal recovery and sign-out passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
