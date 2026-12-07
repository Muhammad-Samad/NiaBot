// Client identity (session / device / customer token), New Chat, widget close.

// ─── Client-side session id (browser cache) ────────────────────────────────
// Identity lives in localStorage instead of a Flask cookie session so it
// survives cross-origin embedding; the server persists all conversation
// state (both shopping and support turns) in MySQL keyed by this id.
function getSessionId() {
  let sid = localStorage.getItem('npk_session_id');
  if (!sid) {
    sid = (crypto.randomUUID ? crypto.randomUUID()
      : 'sid-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    localStorage.setItem('npk_session_id', sid);
  }
  return sid;
}
// let: /api/history may hand back a different sid for a logged-in customer
// (their latest chat from another device) and loadHistory() adopts it.
let sessionId = getSessionId();

// ─── Long-term memory identity ─────────────────────────────────────────────
// device_id lives as long as the browser profile — "New Chat" keeps it, so
// NiaBot can still remember a returning customer after a reset.
// customer_token is for a logged-in customer: the host site signs their id
// ("<id>.<HMAC-SHA256(CUSTOMER_TOKEN_SECRET, id)>") and passes it either as
// window.NIABOT_CUSTOMER_TOKEN or a ?ct= URL parameter.
function getDeviceId() {
  let id = localStorage.getItem('npk_device_id');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID()
      : 'dev-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    localStorage.setItem('npk_device_id', id);
  }
  return id;
}
const deviceId = getDeviceId();
const customerToken = window.NIABOT_CUSTOMER_TOKEN
  || new URLSearchParams(location.search).get('ct') || null;

// conversation_id: persisted in localStorage so it survives page reloads,
// same lifetime as sessionId.
let conversationId = localStorage.getItem('npk_conversation_id') || null;

// ─── Reset conversation ─────────────────────────────────────────────────
// Nothing is deleted server-side (chat history is looked up by sid) — this
// just retires the current sid and mints a fresh one, so the old
// conversation is simply no longer referenced and the app comes
// back up as a brand new session (including the welcome menu).
function resetConversation() {
  if (!confirm('Start a new conversation? Your current chat will no longer be shown here (nothing is deleted).')) return;
  const newSid = (crypto.randomUUID ? crypto.randomUUID()
    : 'sid-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  localStorage.setItem('npk_session_id', newSid);
  localStorage.removeItem('npk_conversation_id');
  // Keeps /api/history from swapping this fresh chat for the customer's
  // previous one; cleared once the new chat has its first message.
  localStorage.setItem('npk_new_chat', '1');
  location.reload();
}

// ─── Embedded widget ────────────────────────────────────────────────────
// When loaded by static/niabot-widget.js the page lives in an iframe on the
// host site; the ✕ button asks the host script to collapse the widget.
function closeWidget() {
  if (window.parent !== window) window.parent.postMessage({ type: 'niabot:close' }, '*');
}
