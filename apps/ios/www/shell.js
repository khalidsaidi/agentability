/* Injected by the iOS shell at document start, on the app's own pages only. */
(function () {
  'use strict';
  var config = window.__APP_SHELL_CONFIG__ || {};
  var cap = window.Capacitor;
  if (window.AppShell || !cap || typeof cap.nativePromise !== 'function') return;
  if ((config.hosts || []).indexOf(location.hostname.toLowerCase()) === -1) return;

  var root = document.documentElement;
  root.classList.add('app-shell', 'app-shell-ios');
  root.setAttribute('data-app-shell', 'ios');

  function call(plugin, method, options) {
    return cap.nativePromise(plugin, method, options || {});
  }

  // ---- Haptics -------------------------------------------------------------
  var IMPACTS = { light: 'LIGHT', medium: 'MEDIUM', heavy: 'HEAVY' };
  var NOTICES = { success: 'SUCCESS', warning: 'WARNING', error: 'ERROR' };
  function haptic(kind) {
    kind = kind || 'light';
    if (NOTICES[kind]) return call('Haptics', 'notification', { type: NOTICES[kind] }).catch(function () {});
    if (kind === 'selection') {
      return call('Haptics', 'selectionStart')
        .then(function () { return call('Haptics', 'selectionChanged'); })
        .then(function () { return call('Haptics', 'selectionEnd'); })
        .catch(function () {});
    }
    return call('Haptics', 'impact', { style: IMPACTS[kind] || 'LIGHT' }).catch(function () {});
  }
  // Pages that already call navigator.vibrate() get the Taptic Engine.
  if (typeof navigator.vibrate !== 'function') {
    try {
      Object.defineProperty(navigator, 'vibrate', {
        configurable: true,
        value: function (pattern) {
          var total = Array.isArray(pattern) ? pattern.reduce(function (a, b) { return a + b; }, 0) : Number(pattern) || 0;
          if (total <= 0) return true;
          if (total <= 30) haptic('light'); else call('Haptics', 'vibrate', { duration: total }).catch(function () {});
          return true;
        }
      });
    } catch (e) { /* navigator.vibrate stays unavailable */ }
  }
  document.addEventListener('click', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-haptic], [role="switch"], input[type="checkbox"], input[type="radio"], button[type="submit"]') : null;
    if (target) haptic(target.getAttribute('data-haptic') || 'light');
  }, true);

  // ---- Share ---------------------------------------------------------------
  var webShare = typeof navigator.share === 'function' ? navigator.share.bind(navigator) : null;
  function share(data) {
    data = data || {};
    if (data.files && data.files.length && webShare) return webShare(data);
    var payload = { dialogTitle: data.title || document.title };
    if (data.title) payload.title = String(data.title);
    if (data.text) payload.text = String(data.text);
    payload.url = String(data.url || location.href);
    haptic('light');
    return call('Share', 'share', payload).then(function () { return undefined; }, function (error) {
      // The web API reports a dismissed sheet as AbortError; pages rely on that to stay quiet.
      if (/cancel/i.test(String((error && error.message) || error))) throw new DOMException('Share canceled', 'AbortError');
      throw error;
    });
  }
  try {
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: function (data) { return !data || !data.files || !data.files.length || !!webShare; }
    });
  } catch (e) { /* the page keeps the web share sheet */ }

  // ---- Push (APNs) ---------------------------------------------------------
  var pushConfig = config.push || null;
  var tokenWaiters = [];
  var lastToken = null;

  function settle(error, token) {
    var waiters = tokenWaiters;
    tokenWaiters = [];
    waiters.forEach(function (w) { clearTimeout(w.timer); if (error) w.reject(error); else w.resolve(token); });
  }
  function device(token) {
    return { token: token, bundleId: config.bundleId, environment: config.apsEnvironment || 'production' };
  }
  function requestToken() {
    return new Promise(function (resolve, reject) {
      var waiter = { resolve: resolve, reject: reject };
      waiter.timer = setTimeout(function () {
        tokenWaiters = tokenWaiters.filter(function (w) { return w !== waiter; });
        reject(new Error('Apple did not return a device token. Check the connection and try again.'));
      }, 20000);
      tokenWaiters.push(waiter);
      call('PushNotifications', 'register').catch(function (error) { settle(error); });
    });
  }
  var push = {
    supported: !!pushConfig,
    // 'granted' | 'denied' | 'prompt'
    permission: function () {
      if (!pushConfig) return Promise.resolve('denied');
      return call('PushNotifications', 'checkPermissions').then(function (r) { return r.receive === 'prompt-with-rationale' ? 'prompt' : r.receive; });
    },
    // Asks iOS for permission if needed and resolves with { token, bundleId, environment }.
    enable: function () {
      if (!pushConfig) return Promise.reject(new Error('Notifications are not available in this app.'));
      return call('PushNotifications', 'requestPermissions').then(function (r) {
        if (r.receive !== 'granted') {
          var denied = new Error('Notifications are turned off for this app in iOS Settings.');
          denied.name = 'NotAllowedError';
          throw denied;
        }
        return requestToken();
      }).then(function (token) { haptic('success'); return device(token); });
    },
    // Resolves with the current device (or null) without ever prompting.
    current: function () {
      if (!pushConfig) return Promise.resolve(null);
      return push.permission().then(function (state) {
        if (state !== 'granted') return null;
        return (lastToken ? Promise.resolve(lastToken) : requestToken()).then(device, function () { return null; });
      });
    },
    disable: function () {
      if (!pushConfig) return Promise.resolve();
      lastToken = null;
      return call('PushNotifications', 'unregister').catch(function () {});
    }
  };
  if (pushConfig && typeof cap.addListener === 'function') {
    cap.addListener('PushNotifications', 'registration', function (result) {
      lastToken = String(result.value || '').toLowerCase();
      settle(null, lastToken);
      window.dispatchEvent(new CustomEvent('appshell:pushtoken', { detail: device(lastToken) }));
    });
    cap.addListener('PushNotifications', 'registrationError', function (result) {
      settle(new Error(result.error || 'Could not register for notifications.'));
    });
    // Tapping a notification opens the page it points to.
    cap.addListener('PushNotifications', 'pushNotificationActionPerformed', function (result) {
      var data = (result && result.notification && result.notification.data) || {};
      if (!data.url) return;
      try {
        var target = new URL(data.url, location.origin);
        if ((config.hosts || []).indexOf(target.hostname.toLowerCase()) === -1) return;
        if (!target.searchParams.has('source')) target.searchParams.set('source', 'push');
        location.assign(target.toString());
      } catch (e) { /* ignore a malformed link */ }
    });
  }

  // ---- Pull-to-refresh guard ----------------------------------------------
  // The shell refreshes when the page is pulled down. A drag that belongs to the page
  // (an open dialog or sheet, a slider, a reorder handle, an inner scroller) must not trigger it.
  var pullLocked = false;   // set by the page through AppShell.setPullToRefresh(false)
  var pullEnabled = true;   // what the native side currently has
  function applyPull(enabled) {
    if (enabled === pullEnabled) return;
    pullEnabled = enabled;
    call('Shell', 'setPullToRefresh', { enabled: enabled }).catch(function () {});
  }
  function ownsDrag(node) {
    for (var el = node; el && el.nodeType === 1 && el !== document.body && el !== root; el = el.parentElement) {
      if (el.matches('[data-no-pull-to-refresh], [draggable="true"], input[type="range"], canvas, dialog[open], [aria-modal="true"], [role="dialog"], [role="slider"], .maplibregl-map, .mapboxgl-map, .leaflet-container, .gm-style')) return true;
      var style = getComputedStyle(el);
      if (style.position === 'fixed') return true;
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) return true;
    }
    return false;
  }
  document.addEventListener('touchstart', function (event) {
    applyPull(!pullLocked && !ownsDrag(event.target));
  }, { capture: true, passive: true });

  window.AppShell = {
    platform: 'ios',
    version: config.version || '',
    bundleId: config.bundleId || '',
    share: share,
    haptic: haptic,
    push: push,
    openExternal: function (url) { return call('Shell', 'openExternal', { url: String(url) }); },
    // Pages with their own full-screen gestures can switch the shell's pull-to-refresh off and on.
    setPullToRefresh: function (enabled) { pullLocked = !enabled; applyPull(!!enabled); }
  };
  window.dispatchEvent(new CustomEvent('appshell:ready'));
})();
