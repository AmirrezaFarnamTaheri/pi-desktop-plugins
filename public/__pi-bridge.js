(function () {
  'use strict';

  var currentScript = document.currentScript;
  var pluginId = '';
  try {
    if (currentScript && currentScript.src) {
      pluginId = new URL(currentScript.src, window.location.href).searchParams.get('pluginId') || '';
    }
  } catch {
    pluginId = '';
  }

  // Workbench iframes have no Electron 46px drag band
  try {
    document.documentElement.style.setProperty('--pi-plugin-titlebar-height', '0px');
  } catch {}

  var listeners = new Map();

  function emit(event, payload) {
    var set = listeners.get(event);
    if (!set) return;
    set.forEach(function (fn) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[pi-bridge listener]', err);
      }
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || data.__piHostEvent !== true) return;
    if (data.event === 'appearance:changed' && data.payload) {
      emit('appearance:changed', data.payload);
    } else if (data.event) {
      emit(data.event, data.payload);
    }
  });

  window.pluginBridge = {
    invoke: async function (channel, payload) {
      if (channel === 'clipboard.writeText') {
        var text = payload && payload.text != null ? String(payload.text) : '';
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return { ok: true };
          }
        } catch {}
        window.parent.postMessage({ __piToast: true, message: 'Copied to workbench clipboard buffer', level: 'info' }, '*');
        return { ok: true };
      }

      if (channel === 'shell.openExternal') {
        var url = payload && payload.url ? String(payload.url) : '';
        window.parent.postMessage({ __piToast: true, message: 'External link: ' + url, level: 'info' }, '*');
        return { ok: true };
      }

      var res = await fetch('/api/plugins/' + encodeURIComponent(pluginId) + '/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: channel, payload: payload || {} }),
      });

      var data;
      try {
        data = await res.json();
      } catch {
        throw new Error('Invalid JSON response from plugin host');
      }

      if (channel === 'ui.showToast' && payload && payload.message) {
        window.parent.postMessage({ __piToast: true, message: payload.message, level: payload.level || 'info' }, '*');
      }

      if (!res.ok && (!data || data.ok !== false)) {
        throw new Error((data && data.error) || ('Host bridge error (' + res.status + ')'));
      }
      return data;
    },
    on: function (event, fn) {
      if (typeof fn !== 'function') return function () {};
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return function () {
        var set = listeners.get(event);
        if (set) set.delete(fn);
      };
    },
    off: function (event, fn) {
      var set = listeners.get(event);
      if (set) set.delete(fn);
    },
  };
})();
