/* AGPL-3.0-or-later. Local Antigravity ACP bridge transport for Zotero AI Sidebar. */
var createAntigravityProvider = function (deps) {
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8895';
  const DEFAULT_MODEL = 'gemini-3.8-flash-low';
  const MAX_IMAGES = 32;
  const MAX_IMAGE_CHARS = 32 * 1024 * 1024;
  const MAX_TEXT_CHARS = 900000;
  const active = new Set();

  const isPreset = preset => preset?.extras?.authMode === 'antigravity_local';

  function normalizeBridgeUrl(raw) {
    const trimmed = String(raw || DEFAULT_BRIDGE_URL).trim().replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new deps.URL(trimmed);
    } catch (_) {
      throw new Error('Antigravity 桥接地址无效，请填写本地地址（如 http://127.0.0.1:8895）。');
    }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
      throw new Error('Antigravity 桥接仅允许本机回环地址（127.0.0.1 / localhost）。');
    }
    return parsed.origin;
  }

  function hashString(input) {
    const str = String(input || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function computeSessionKey(preset, systemPrompt, options = {}) {
    const scope = options.promptCacheKey || options.relayRoutingItemKey || preset?.id || 'antigravity-local';
    const sysHash = hashString(systemPrompt || '');
    const fullText = options.pinnedFullText
      ? hashString(String(options.pinnedFullText).slice(0, 2000) + ':' + String(options.pinnedFullText).length)
      : 'no-ft';
    return 'ag:' + scope + ':' + sysHash + ':' + fullText;
  }

  function serializeMessages(messages, pinnedFullText) {
    const out = [];
    if (pinnedFullText) {
      out.push({ role: 'user', content: '[Paper full text]\n' + String(pinnedFullText) });
    }
    for (const msg of Array.isArray(messages) ? messages : []) {
      if (!msg || typeof msg !== 'object') continue;
      const role = msg.role === 'assistant' || msg.role === 'system' ? msg.role : 'user';
      let text = '';
      const images = [];
      if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textParts = [];
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if ((block.type === 'image_url' || block.type === 'input_image')) {
            const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url;
            if (typeof url === 'string' && url) images.push({ dataUrl: url });
          }
        }
        text = textParts.join('\n');
      }
      if (Array.isArray(msg.images)) {
        for (const img of msg.images) {
          if (img && typeof img.dataUrl === 'string' && img.dataUrl) {
            images.push({ dataUrl: img.dataUrl });
          }
        }
      }
      const item = { role, content: text };
      if (images.length) item.images = images;
      out.push(item);
    }
    return out;
  }

  function checkLimits(serializedMessages, systemPrompt) {
    let imageCount = 0;
    let imageChars = 0;
    let textChars = String(systemPrompt || '').length;
    for (const msg of serializedMessages) {
      textChars += String(msg.content || '').length;
      if (Array.isArray(msg.images)) {
        for (const img of msg.images) {
          imageCount++;
          imageChars += String(img.dataUrl || '').length;
        }
      }
    }
    if (imageCount > MAX_IMAGES || imageChars > MAX_IMAGE_CHARS) {
      throw new Error('本次图片数量或体积过大，请减少图片，或裁剪需要提问的区域后重试。');
    }
    if (textChars > MAX_TEXT_CHARS) {
      throw new Error('本次文字内容过长（不含图片），请减少历史对话，并关闭“原文”或改用选段提问。');
    }
  }

  function createTimeoutSignal(signal, ms) {
    const controller = new deps.AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = deps.setTimeout(abort, ms);
    return {
      controller,
      cleanup() {
        deps.clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    };
  }

  async function checkHealth(bridgeUrl, signal) {
    const origin = normalizeBridgeUrl(bridgeUrl);
    const { controller, cleanup } = createTimeoutSignal(signal, 5000);
    try {
      let response;
      try {
        response = await deps.fetch(origin + '/health', {
          method: 'GET',
          signal: controller.signal,
          redirect: 'error',
          credentials: 'omit'
        });
      } catch (_) {
        throw new Error('无法连接本地 Antigravity 桥接服务（' + origin + '）。请先运行 scripts/Start-AntigravityBridge.ps1 或重新运行 Start-Zotero.ps1。');
      }
      if (!response.ok) {
        throw new Error('本地 Antigravity 桥接健康检查失败（HTTP ' + response.status + '）。');
      }
      const data = await response.json().catch(() => null);
      if (!data || data.service !== 'zotero-antigravity-bridge') {
        throw new Error('端口 ' + origin + ' 响应的服务不是 Zotero Antigravity 桥接，请检查端口配置。');
      }
      return data;
    } finally {
      cleanup();
    }
  }

  async function models(bridgeUrl, signal, forceRefresh = false) {
    const origin = normalizeBridgeUrl(bridgeUrl);
    const { controller, cleanup } = createTimeoutSignal(signal, 25000);
    try {
      let response;
      try {
        response = await deps.fetch(origin + '/v1/models' + (forceRefresh ? '?refresh=1' : ''), {
          method: 'GET',
          signal: controller.signal,
          redirect: 'error',
          credentials: 'omit'
        });
      } catch (_) {
        throw new Error('无法获取 Antigravity 模型列表，请确认本地桥接已启动（' + origin + '）。');
      }
      if (!response.ok) {
        throw new Error('获取 Antigravity 模型列表失败（HTTP ' + response.status + '）。');
      }
      const body = await response.json().catch(() => null);
      if (!body || !Array.isArray(body.models)) {
        throw new Error('Antigravity 模型列表格式不受支持。');
      }
      const seen = new Set();
      const catalog = [];
      for (const item of body.models) {
        const slug = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        catalog.push({ slug, displayName: String(item.name || slug) });
      }
      return {
        models: catalog,
        defaultModel: typeof body.defaultModel === 'string' && body.defaultModel ? body.defaultModel : DEFAULT_MODEL,
        fallback: !!body.fallback
      };
    } finally {
      cleanup();
    }
  }

  async function resetSessions(bridgeUrl, sessionKey, signal) {
    const origin = normalizeBridgeUrl(bridgeUrl);
    const { controller, cleanup } = createTimeoutSignal(signal, 5000);
    try {
      const response = await deps.fetch(origin + '/v1/sessions/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionKey ? { sessionKey } : {}),
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit'
      });
      return response.ok;
    } catch (_) {
      return false;
    } finally {
      cleanup();
    }
  }

  async function* readSSE(response, signal) {
    if (!response.body?.getReader) {
      throw new Error('Antigravity 桥接未返回有效的流式响应。');
    }
    const reader = response.body.getReader();
    const decoder = new deps.TextDecoder('utf-8');
    let buffer = '';
    let done = false;
    const abort = () => { reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      while (!done) {
        if (signal?.aborted) throw new Error('Antigravity 请求已停止。');
        const chunk = await reader.read();
        done = chunk.done;
        if (chunk.value) {
          buffer += decoder.decode(chunk.value, { stream: !done });
        } else if (done) {
          buffer += decoder.decode();
        }
        if (buffer.length > 4000000) {
          throw new Error('Antigravity 单个流事件过大，已停止。');
        }
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data || data === '[DONE]') continue;
          try {
            yield JSON.parse(data);
          } catch (error) {
            if (error instanceof SyntaxError) throw new Error('Antigravity 返回了无效的流式事件。');
            throw error;
          }
        }
      }
      if (buffer.trim()) {
        const trailing = buffer
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (trailing && trailing !== '[DONE]') {
          try { yield JSON.parse(trailing); } catch (_) {}
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  const Provider = class {
    async *stream(messages, systemPrompt, preset, signal, options = {}) {
      if (!isPreset(preset)) {
        yield { type: 'error', message: '当前预设不是 Antigravity 本地伴读配置。' };
        return;
      }
      const model = String(preset.model || DEFAULT_MODEL).trim();
      if (!model) {
        yield { type: 'error', message: '请先为 Antigravity 伴读选择一个模型。' };
        return;
      }
      let bridgeUrl;
      try {
        bridgeUrl = normalizeBridgeUrl(preset.extras?.bridgeUrl || preset.baseUrl || DEFAULT_BRIDGE_URL);
      } catch (error) {
        yield { type: 'error', message: error.message };
        return;
      }

      const controller = new deps.AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) controller.abort();
      active.add(controller);

      let timer;
      const resetTimeout = () => {
        if (timer) deps.clearTimeout(timer);
        timer = deps.setTimeout(abort, 180000);
      };

      try {
        if (controller.signal.aborted) {
          yield { type: 'error', message: 'Antigravity 请求已停止。' };
          return;
        }
        const serialized = serializeMessages(messages, options.pinnedFullText);
        if (!serialized.length) {
          yield { type: 'error', message: '消息内容为空，无法发送到 Antigravity。' };
          return;
        }
        checkLimits(serialized, systemPrompt);

        const sessionKey = computeSessionKey(preset, systemPrompt, options);
        resetTimeout();

        let response;
        try {
          response = await deps.fetch(bridgeUrl + '/v1/chat/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionKey,
              model,
              systemPrompt: String(systemPrompt || ''),
              messages: serialized
            }),
            signal: controller.signal,
            redirect: 'error',
            credentials: 'omit'
          });
        } catch (_) {
          if (controller.signal.aborted) {
            yield { type: 'error', message: 'Antigravity 请求已停止。' };
            return;
          }
          yield {
            type: 'error',
            message: '无法连接本地 Antigravity 桥接服务（' + bridgeUrl + '）。请先运行 scripts/Start-AntigravityBridge.ps1 或使用 Start-Zotero.ps1 启动。'
          };
          return;
        }

        if (!response.ok) {
          const errBody = await response.json().catch(() => ({}));
          yield {
            type: 'error',
            message: errBody.error || ('Antigravity 桥接返回错误（HTTP ' + response.status + '）。')
          };
          return;
        }

        let sawText = false;
        let sawDone = false;
        for await (const event of readSSE(response, controller.signal)) {
          resetTimeout();
          if (!event || typeof event !== 'object') continue;
          if (event.type === 'text_delta' && typeof event.text === 'string') {
            if (event.text) sawText = true;
            yield { type: 'text_delta', text: event.text };
          } else if (event.type === 'usage') {
            yield {
              type: 'usage',
              input: Number(event.input) || 0,
              output: Number(event.output) || 0,
              ...(typeof event.cacheRead === 'number' ? { cacheRead: event.cacheRead } : {})
            };
          } else if (event.type === 'status' && typeof event.message === 'string') {
            yield { type: 'status', message: event.message };
          } else if (event.type === 'error') {
            yield { type: 'error', message: String(event.message || 'Antigravity 返回未知错误。') };
            return;
          } else if (event.type === 'done') {
            sawDone = true;
            break;
          }
        }

        if (!sawDone && !sawText) {
          yield { type: 'error', message: 'Antigravity 连接已关闭，但未收到正文内容，请重试或检查 agy 登录状态。' };
        }
      } catch (error) {
        yield {
          type: 'error',
          message: controller.signal.aborted
            ? 'Antigravity 请求已停止或超时，已保留收到的内容。'
            : (error?.message || String(error))
        };
      } finally {
        if (timer) deps.clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        active.delete(controller);
      }
    }
  };

  return {
    Provider,
    isPreset,
    normalizeBridgeUrl,
    computeSessionKey,
    serializeMessages,
    checkHealth,
    models,
    resetSessions,
    DEFAULT_BRIDGE_URL,
    DEFAULT_MODEL,
    close() {
      for (const controller of active) controller.abort();
      active.clear();
    }
  };
};
