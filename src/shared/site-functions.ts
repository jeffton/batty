export interface SiteConnection {
  /** Fixed HTTPS endpoint. Function code cannot change the destination. */
  url: string;
  headers?: Record<string, string>;
  /** Header name -> environment variable name; values never enter the sandbox. */
  secretHeaders?: Record<string, { env: string; prefix?: string }>;
}

export interface SiteFunction {
  code: string;
}

export const SITE_POPOVER_PATH = "site-popover";
export const SITE_INVITE_CHANNEL = "batty.site.invite";
export const SITE_READY_CHANNEL = "batty.site.ready";
export const SITE_CALL_CHANNEL = "batty.site.call";
export const SITE_RESULT_CHANNEL = "batty.site.result";

/** Loaded by a sandboxed site; authentication stays in its Batty parent. */
export const SITE_CLIENT_SCRIPT = `(() => {
  const script = new URL(document.currentScript.src);
  const base = script.pathname.slice(0, -'site-runtime.js'.length);
  const prefix = base + '${SITE_POPOVER_PATH}/';
  const nonce = location.origin === script.origin && location.pathname.startsWith(prefix)
    ? location.pathname.slice(prefix.length).split('/')[1]
    : null;
  let nextId = 0;
  let challenge = null;
  let port = null;
  const pending = new Map();
  function send(call) {
    try {
      port.postMessage({ channel: '${SITE_CALL_CHANNEL}', id: call.id, name: call.name, input: call.input });
      call.sent = true;
    } catch (error) {
      pending.delete(call.id);
      clearTimeout(call.timer);
      call.reject(error);
    }
  }
  const handleResult = event => {
    if (event.data?.channel !== '${SITE_RESULT_CHANNEL}') return;
    const call = pending.get(event.data.id);
    if (!call) return;
    pending.delete(event.data.id);
    clearTimeout(call.timer);
    if (event.data.error) call.reject(new Error(event.data.error));
    else call.resolve(event.data.value);
  };
  if (nonce && parent !== window) {
    window.addEventListener('message', event => {
      if (
        event.source !== parent ||
        event.origin !== script.origin ||
        event.data?.channel !== '${SITE_INVITE_CHANNEL}' ||
        typeof event.data.challenge !== 'string' ||
        event.data.challenge === challenge
      ) return;
      challenge = event.data.challenge;
      port?.close();
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = handleResult;
      parent.postMessage({ channel: '${SITE_READY_CHANNEL}', nonce, challenge }, script.origin, [channel.port2]);
      for (const call of pending.values()) {
        if (!call.sent) send(call);
      }
    });
    if (document.readyState === 'complete') {
      parent.postMessage({ channel: '${SITE_READY_CHANNEL}' }, script.origin);
    }
  }
  window.batty = Object.freeze({ call(name, input = null) {
    if (!nonce || parent === window) return Promise.reject(new Error('Open this site inside Batty to use backend functions.'));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Site function timed out.')); }, 65000);
      const entry = { id, name, input, resolve, reject, timer, sent: false };
      pending.set(id, entry);
      if (port) send(entry);
    });
  }});
})();`;
