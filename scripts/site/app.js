(() => {
  if ('serviceWorker' in navigator) {
    const keepPage = () => navigator.serviceWorker.controller?.postMessage({ type: 'keep-page', url: location.href });
    navigator.serviceWorker.register('/sw.js').then(keepPage).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', keepPage);
    addEventListener('pageshow', keepPage);
    addEventListener('popstate', keepPage);
    for (const method of ['pushState', 'replaceState']) {
      const update = history[method];
      history[method] = function (...args) {
        const before = location.href;
        const result = update.apply(this, args);
        if (location.href !== before) keepPage();
        return result;
      };
    }
  }

  document.querySelectorAll('[data-analytics]').forEach((button) => {
    button.disabled = false;
    const render = () => {
      // On unless turned off here.
      const enabled = localStorage.getItem('agentability-analytics') !== 'off';
      button.setAttribute('aria-pressed', String(enabled));
      button.textContent = enabled ? 'Analytics on' : 'Analytics off';
    };
    try { render(); } catch { button.disabled = true; }
    button.addEventListener('click', () => {
      const enabled = button.getAttribute('aria-pressed') === 'true';
      localStorage.setItem('agentability-analytics', enabled ? 'off' : 'on');
      if (enabled) {
        window['ga-disable-G-55RKNLGPNT'] = true;
        for (const name of document.cookie.split(';').map((entry) => entry.split('=')[0].trim())) {
          if (name !== '_ga' && !/^_ga_[A-Z\d]+$/.test(name)) continue;
          document.cookie = `${name}=; Max-Age=0; Path=/`;
          document.cookie = `${name}=; Max-Age=0; Path=/; Domain=${location.hostname}`;
        }
      }
      location.reload();
    });
  });

  const topics = [...document.querySelectorAll('[data-push-topic]')];
  if (!topics.length) return;
  const status = document.querySelector('[data-push-status]');
  const storageKey = 'agentability-push';
  const setDisabled = (disabled) => topics.forEach((button) => { button.disabled = disabled; });
  let state = { topics: [] };
  try { state = JSON.parse(localStorage.getItem(storageKey)) || state; } catch { /* Keep notifications disabled when storage is unavailable. */ }

  function renderTopics() {
    topics.forEach((button) => {
      const active = state.topics.includes(button.dataset.pushTopic);
      button.setAttribute('aria-pressed', String(active));
      button.textContent = `${button.dataset.pushLabel} ${active ? 'on' : 'off'}`;
    });
  }

  // `device` is { subscription } for a browser and { apns } for the iOS app.
  async function send(action, device, nextTopics) {
    const response = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ action, ...device, topics: nextTopics }),
    });
    if (!response.ok) throw new Error('Could not save notifications');
  }

  function ensureToken() {
    if (state.token) return;
    state.token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    // Keep the credential before making a request so a retry can update the same endpoint.
    localStorage.setItem(storageKey, JSON.stringify(state));
  }

  function listen(toggle) {
    for (const button of topics) {
      button.addEventListener('click', async () => {
        setDisabled(true);
        status.textContent = '';
        try { await toggle(button); } catch { status.textContent = 'Could not update notifications. Try again.'; }
        finally { setDisabled(false); }
      });
    }
  }

  // The iOS app has no service worker push. Its shell hands over an Apple device token instead.
  function appPush(push) {
    let device = null;
    const sameDevice = (a, b) => a && b && a.token === b.token && a.environment === b.environment;

    // iOS can replace the device token. Move the saved topics to the new one without asking again.
    async function follow(next) {
      if (!next?.token || !state.token || !state.topics.length || sameDevice(state.apns, next)) return;
      const previous = state.apns;
      await send('subscribe', { apns: next }, state.topics);
      state.apns = next;
      localStorage.setItem(storageKey, JSON.stringify(state));
      if (previous?.token && previous.token !== next.token) await send('unsubscribe', { apns: previous }, []).catch(() => {});
    }

    async function toggle(button) {
      const topic = button.dataset.pushTopic;
      const nextTopics = state.topics.includes(topic) ? state.topics.filter((current) => current !== topic) : [...state.topics, topic];
      if (nextTopics.length) {
        try { device = await push.enable(); } catch (error) {
          if (error?.name !== 'NotAllowedError') throw error;
          status.textContent = 'Allow notifications for Agentability in iOS Settings first.';
          return;
        }
        ensureToken();
        await send('subscribe', { apns: device }, nextTopics);
        state.apns = device;
      } else {
        const registered = device || state.apns;
        if (registered) await send('unsubscribe', { apns: registered }, []);
        await push.disable();
        device = null;
        delete state.apns;
      }
      state.topics = nextTopics;
      localStorage.setItem(storageKey, JSON.stringify(state));
      renderTopics();
      status.textContent = 'Notification settings saved.';
    }

    addEventListener('appshell:pushtoken', (event) => {
      device = event.detail || device;
      follow(event.detail).catch(() => {});
    });
    push.current().then(async (current) => {
      device = current;
      // Topics show as off while iOS has notifications turned off for the app. The management
      // token is kept so turning them back on can update the record for the same device.
      if (!device || !Array.isArray(state.topics) || !state.token) state = { ...state, topics: [] };
      await follow(device).catch(() => {});
      renderTopics();
      setDisabled(false);
    }).catch(() => { status.textContent = 'Notifications are unavailable right now. Try again later.'; });
    listen(toggle);
  }

  function webPush() {
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
      status.textContent = document.documentElement.classList.contains('app-shell-ios')
        ? 'Notifications are unavailable right now. Try again later.'
        : 'This browser does not support notifications here.';
      return;
    }
    let config;
    let registration;

    async function toggle(button) {
      const topic = button.dataset.pushTopic;
      const nextTopics = state.topics.includes(topic) ? state.topics.filter((current) => current !== topic) : [...state.topics, topic];
      if (nextTopics.length && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
        status.textContent = 'Allow notifications in your browser or device settings first.';
        return;
      }
      let subscription = await registration.pushManager.getSubscription();
      if (nextTopics.length) {
        ensureToken();
        subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: config.publicKey });
        await send('subscribe', { subscription: subscription.toJSON() }, nextTopics);
      } else if (subscription) {
        await send('unsubscribe', { subscription: subscription.toJSON() }, []);
        await subscription.unsubscribe();
      }
      state.topics = nextTopics;
      localStorage.setItem(storageKey, JSON.stringify(state));
      renderTopics();
      status.textContent = 'Notification settings saved.';
    }

    Promise.all([
      fetch('/api/push').then((response) => {
        if (!response.ok) throw new Error('Notifications unavailable');
        return response.json();
      }),
      navigator.serviceWorker.ready,
    ]).then(async ([settings, worker]) => {
      config = settings;
      registration = worker;
      if (!config.publicKey) throw new Error('Notifications unavailable');
      if (!(await registration.pushManager.getSubscription()) || !Array.isArray(state.topics) || !state.token) {
        state = { topics: [] };
      }
      renderTopics();
      setDisabled(false);
    }).catch(() => { status.textContent = 'Notifications are unavailable right now. Try again later.'; });
    listen(toggle);
  }

  const start = () => (window.AppShell?.push?.supported ? appPush(window.AppShell.push) : webPush());
  // The shell defines AppShell at document start. Wait for it if this script ever runs first.
  if (document.documentElement.classList.contains('app-shell-ios') && !window.AppShell) addEventListener('appshell:ready', start, { once: true });
  else start();
})();
