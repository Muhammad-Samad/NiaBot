// Realtime socket for handoff updates (Laravel Reverb, Pusher protocol).

// ─── Realtime socket (Laravel Reverb in naheedopsv2, Pusher protocol) ─────
function loadPusherJs() {
  if (window.Pusher) return Promise.resolve();
  if (!loadPusherJs.promise) {
    loadPusherJs.promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = PUSHER_JS_URL;
      script.onload = resolve;
      script.onerror = () => { loadPusherJs.promise = null; reject(new Error('pusher-js failed to load')); };
      document.head.appendChild(script);
    });
  }
  return loadPusherJs.promise;
}

async function connectRealtime(handoffId) {
  if (!realtimeConfig || rt.handoffId === handoffId) return;
  disconnectRealtime();
  rt.handoffId = handoffId;
  try { await loadPusherJs(); } catch (e) { return; }   // stays on polling
  if (rt.handoffId !== handoffId) return;              // handoff ended meanwhile

  const cfg = realtimeConfig;
  const authParams = { sid: sessionId, device_id: deviceId };
  if (customerToken) authParams.ct = customerToken;

  const pusher = new Pusher(cfg.key, {
    cluster: 'mt1',   // required by pusher-js, unused with wsHost
    wsHost: cfg.host,
    wsPort: cfg.port,
    wssPort: cfg.port,
    forceTLS: cfg.scheme === 'https',
    enabledTransports: ['ws', 'wss'],
    disableStats: true,
    channelAuthorization: { endpoint: '/api/handoff/ws-auth', transport: 'ajax', params: authParams },
  });
  const channel = pusher.subscribe('private-handoff.' + handoffId);
  channel.bind('pusher:subscription_succeeded', () => setRealtimeConnected(pusher.connection.state === 'connected'));
  channel.bind('pusher:subscription_error', () => setRealtimeConnected(false));
  channel.bind('handoff.updated', () => pollHandoff());   // signal -> fetch the change
  channel.bind('client-typing', data => { if (data && data.typing === false) hideAgentTyping(); else showAgentTyping(); });
  pusher.connection.bind('state_change', states => {
    if (states.current !== 'connected') setRealtimeConnected(false);
    else if (channel.subscribed) setRealtimeConnected(true);
  });
  rt.pusher = pusher;
  rt.channel = channel;
}

function disconnectRealtime() {
  if (rt.pusher) {
    try { rt.pusher.disconnect(); } catch (e) {}
  }
  rt = { pusher: null, channel: null, handoffId: null, connected: false };
  renderLive();
}

function renderLive() {
  document.getElementById('messages').classList.toggle('rt-live', rt.connected);
  document.getElementById('handoff-live').hidden = !rt.connected;
  if (!rt.connected) hideAgentTyping();
}

function setRealtimeConnected(connected) {
  if (rt.connected === connected) return;
  rt.connected = connected;
  renderLive();
  if (connected) {
    clearTimeout(handoffTimer);   // stop polling...
    pollHandoff();                // ...after one catch-up fetch
  } else {
    scheduleFallbackPoll();       // socket down: poll until it is back
  }
}
