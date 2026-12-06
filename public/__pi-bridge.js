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
    if (ev.source !== window.parent || ev.origin !== window.location.origin) return;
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
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          throw new Error('Clipboard unavailable in this browser context');
        }
        try {
          await navigator.clipboard.writeText(text);
        } catch (error) {
          throw new Error('Clipboard write failed: ' + (error.message || String(error)));
        }
        return { ok: true };
      }

      if (channel === 'shell.openExternal') {
        var url;
        try { url = new URL(String(payload && payload.url || '')); }
        catch { throw new Error('Invalid external URL'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw new Error('Only HTTP(S) external URLs without credentials are supported');
        }
        // Open a blank tab during the user gesture, detach its opener before
        // navigating, and fail explicitly if the browser blocks the popup.
        var popup = window.open('about:blank', '_blank');
        if (!popup) throw new Error('External link popup was blocked by the browser');
        try {
          popup.opener = null;
          popup.location.replace(url.href);
          return { ok: true };
        } catch (error) {
          try { popup.close(); } catch {}
          throw new Error('External URL could not be opened: ' + (error.message || String(error)));
        }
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
