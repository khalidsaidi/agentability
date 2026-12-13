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
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    status.textContent = 'This browser does not support notifications here.';
    return;
  }

  const storageKey = 'agentability-push';
  const setDisabled = (disabled) => topics.forEach((button) => { button.disabled = disabled; });
  let state = { topics: [] };
  try { state = JSON.parse(localStorage.getItem(storageKey)) || state; } catch { /* Keep notifications disabled when storage is unavailable. */ }
  let config;
  let registration;

  function renderTopics() {
    topics.forEach((button) => {
      const active = state.topics.includes(button.dataset.pushTopic);
      button.setAttribute('aria-pressed', String(active));
      button.textContent = `${button.dataset.pushLabel} ${active ? 'on' : 'off'}`;
    });
  }

  async function send(action, subscription, nextTopics) {
    const response = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ action, subscription: subscription.toJSON(), topics: nextTopics }),
    });
    if (!response.ok) throw new Error('Could not save notifications');
  }

  async function toggle(button) {
    const topic = button.dataset.pushTopic;
    const nextTopics = state.topics.includes(topic) ? state.topics.filter((current) => current !== topic) : [...state.topics, topic];
    if (nextTopics.length && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
      status.textContent = 'Allow notifications in your browser or device settings first.';
      return;
    }
    let subscription = await registration.pushManager.getSubscription();
    if (nextTopics.length) {
      if (!state.token) {
        state.token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        // Keep the credential before making a request so a retry can update the same endpoint.
        localStorage.setItem(storageKey, JSON.stringify(state));
      }
      subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: config.publicKey });
      await send('subscribe', subscription, nextTopics);
    } else if (subscription) {
      await send('unsubscribe', subscription, []);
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

  for (const button of topics) {
    button.addEventListener('click', async () => {
      setDisabled(true);
      status.textContent = '';
      try { await toggle(button); } catch { status.textContent = 'Could not update notifications. Try again.'; }
      finally { setDisabled(false); }
    });
  }
})();
