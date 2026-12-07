// Human support handoff: agent messages, queue banner, receipts, typing, rating, polling.

// ─── Human support (domains/handoff) ──────────────────────────────────────
// When NiaBot hands the chat to Naheed Customer Support, /api/chat answers
// with mode "human": the AI is paused and the customer's messages go to the
// agent. Agent replies / status notes are fetched from /api/handoff/updates:
//   - instantly, when a Reverb event arrives on private-handoff.{id}
//     (socket authorized by /api/handoff/ws-auth);
//   - by polling ONLY while that socket is not connected (Reverb off/down,
//     network drop), plus one catch-up fetch on every (re)connect.
const DEFAULT_PLACEHOLDER = document.getElementById('user-input').placeholder;
const PUSHER_JS_URL = 'https://cdn.jsdelivr.net/npm/pusher-js@8.4.0/dist/web/pusher.min.js';
const shownSupportIds = new Set();
let handoff = null;        // {id, status, queue_position, agent_name, poll_ms} while active
let lastSupportId = 0;
let handoffTimer = null;
let realtimeConfig = null; // {key, host, port, scheme} from the server, null = poll only
let rt = { pusher: null, channel: null, handoffId: null, connected: false };

// Sent / seen ticks and typing (live socket only, see .rt-live).
const TYPING_SEND_EVERY_MS = 2000;
const TYPING_HIDE_AFTER_MS = 4000;
const myHandoffBubbles = new Map();   // message id -> receipt element of the customer's own messages
let agentReadId = 0;                  // newest message id the agent has seen
let readSentId = 0;                   // newest support message id reported as read
let typingLastSentAt = 0;
let agentTypingTimer = null;

function setReceipt(el, state) {
  el.className = 'receipt' + (state === 'seen' ? ' seen' : '');
  el.textContent = state === 'pending' ? '🕓' : state === 'seen' ? '✓✓' : '✓';
  el.title = state === 'pending' ? 'Sending' : state === 'seen' ? 'Seen' : 'Sent';
}

function setAgentReadId(id) {
  agentReadId = Math.max(agentReadId, Number(id) || 0);
  myHandoffBubbles.forEach((el, mid) => { if (mid <= agentReadId) setReceipt(el, 'seen'); });
}

// Tells the agent "Seen" - only while this chat is really on screen.
function markSupportRead() {
  if (!handoff || handoff.status !== 'open' || document.visibilityState !== 'visible') return;
  if (lastSupportId <= readSentId) return;
  readSentId = lastSupportId;
  const body = { sid: sessionId, device_id: deviceId, handoff_id: handoff.id, last_id: lastSupportId };
  if (customerToken) body.ct = customerToken;
  fetch('/api/handoff/read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => { readSentId = 0; });
}
document.addEventListener('visibilitychange', markSupportRead);
// Mobile browsers suspend background tabs (socket + timers): catch up on return.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && handoff) pollHandoff(); });

function showAgentTyping() {
  const msgs = document.getElementById('messages');
  let row = document.getElementById('agent-typing');
  if (!row) {
    row = document.createElement('div');
    row.className = 'msg-row bot';
    row.id = 'agent-typing';
    row.innerHTML = `<div class="avatar agent">🎧</div><div class="bubble agent typing"></div>`;
    msgs.appendChild(row);
    msgs.scrollTop = msgs.scrollHeight;
  }
  row.querySelector('.bubble').textContent = `${(handoff && handoff.agent_name) || 'The agent'} is typing…`;
  clearTimeout(agentTypingTimer);
  agentTypingTimer = setTimeout(hideAgentTyping, TYPING_HIDE_AFTER_MS);
}

function hideAgentTyping() {
  clearTimeout(agentTypingTimer);
  document.getElementById('agent-typing')?.remove();
}

function sendTyping(isTyping) {
  if (!handoff || handoff.status !== 'open' || !rt.connected || !rt.channel || !rt.channel.subscribed) return;
  const now = Date.now();
  if (isTyping && now - typingLastSentAt < TYPING_SEND_EVERY_MS) return;
  typingLastSentAt = isTyping ? now : 0;
  rt.channel.trigger('client-typing', { typing: isTyping });
}
document.getElementById('user-input').addEventListener('input', function () {
  sendTyping(this.value.trim() !== '');
});

function appendSupportMessage(role, text, agentName) {
  const welcome = document.getElementById('welcome');
  if (welcome) welcome.remove();
  settleOptions(null);

  const msgs = document.getElementById('messages');
  const row = document.createElement('div');
  if (role === 'system') {
    row.className = 'msg-row system';
    row.innerHTML = `<div class="system-note" dir="auto">${escapeHtml(text)}</div>`;
  } else {
    row.className = 'msg-row bot';
    row.innerHTML = `<div class="avatar agent" title="Naheed Customer Support">🎧</div>`
      + `<div class="bubble agent" dir="auto"><span class="agent-name">${escapeHtml(agentName || 'Customer Support')}</span>${renderText(text)}</div>`;
  }
  msgs.appendChild(row);
  msgs.scrollTop = msgs.scrollHeight;
}

function addSupportMessage(m) {
  if (!m || shownSupportIds.has(m.id)) return;
  shownSupportIds.add(m.id);
  lastSupportId = Math.max(lastSupportId, m.id || 0);
  if (m.role === 'agent') hideAgentTyping();
  appendSupportMessage(m.role, m.message, m.agent_name);
}

function renderHandoffBanner() {
  const banner = document.getElementById('handoff-banner');
  if (!handoff) { banner.hidden = true; return; }
  let text;
  if (handoff.status === 'open') {
    text = `You're chatting with ${handoff.agent_name || 'our support team'} from Naheed Customer Support`;
  } else if (handoff.queue_position) {
    text = `Waiting for a support agent - you are #${handoff.queue_position} in the queue`;
  } else {
    text = 'Connecting you to a support agent…';
  }
  document.getElementById('handoff-banner-text').textContent = text;
  banner.hidden = false;
}

function setHandoff(h) {
  const next = h && (h.status === 'waiting' || h.status === 'open') ? h : null;
  if (!next || !handoff || next.id !== handoff.id) {
    // Another (or no) handoff: read pointers start over.
    agentReadId = 0;
    readSentId = 0;
    hideAgentTyping();
  }
  handoff = next;
  renderHandoffBanner();
  document.getElementById('user-input').placeholder = handoff
    ? 'Type your message to Naheed Customer Support…' : DEFAULT_PLACEHOLDER;
  if (handoff) {
    connectRealtime(handoff.id);
    scheduleFallbackPoll();
  } else {
    clearTimeout(handoffTimer);
    disconnectRealtime();
  }
}

// Optional 1-5 star rating (+ comment) offered once after an agent closes the
// chat. The customer can dismiss it with the ✕; nothing is stored then.
const ratingPrompted = new Set();
const RATING_SKIPPED_KEY = 'npk_rating_skipped';
const ratingSkipped = (id) => { try { return (localStorage.getItem(RATING_SKIPPED_KEY) || '').split(',').includes(String(id)); } catch (e) { return false; } };
const rememberRatingSkipped = (id) => { try { localStorage.setItem(RATING_SKIPPED_KEY, (localStorage.getItem(RATING_SKIPPED_KEY) || '').split(',').filter(Boolean).slice(-9).concat(String(id)).join(',')); } catch (e) {} };

function showRatingPrompt(handoffId) {
  if (ratingPrompted.has(handoffId) || ratingSkipped(handoffId)) return;
  ratingPrompted.add(handoffId);

  const msgs = document.getElementById('messages');
  const row = document.createElement('div');
  row.className = 'msg-row system';
  row.innerHTML = `<div class="rating-card">
      <button type="button" class="rating-close" aria-label="Skip rating" title="Skip">✕</button>
      <div class="rating-title">How was your chat with Customer Support?</div>
      <div class="rating-stars" role="radiogroup" aria-label="Rating">
        ${[1, 2, 3, 4, 5].map(n => `<button type="button" class="rating-star" data-v="${n}" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('')}
      </div>
      <textarea class="rating-comment" maxlength="1000" rows="2" placeholder="Add a comment (optional)" hidden></textarea>
      <button type="button" class="rating-submit" disabled hidden>Submit</button>
    </div>`;
  msgs.appendChild(row);
  msgs.scrollTop = msgs.scrollHeight;

  const stars = [...row.querySelectorAll('.rating-star')];
  const comment = row.querySelector('.rating-comment');
  const submit = row.querySelector('.rating-submit');
  let value = 0;
  const paint = (n) => stars.forEach(s => s.classList.toggle('on', Number(s.dataset.v) <= n));

  stars.forEach(s => {
    s.addEventListener('mouseenter', () => paint(Number(s.dataset.v)));
    s.addEventListener('mouseleave', () => paint(value));
    s.addEventListener('click', () => {
      value = Number(s.dataset.v);
      paint(value);
      comment.hidden = false;
      submit.hidden = false;
      submit.disabled = false;
    });
  });
  row.querySelector('.rating-close').addEventListener('click', () => { rememberRatingSkipped(handoffId); row.remove(); });
  submit.addEventListener('click', async () => {
    if (!value) return;
    submit.disabled = true;
    try {
      const res = await fetch('/api/handoff/rate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sid: sessionId, device_id: deviceId, ct: customerToken || undefined,
          handoff_id: handoffId, rating: value, comment: comment.value.trim(),
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      row.querySelector('.rating-card').innerHTML = '<div class="rating-title">Thank you for your feedback! ⭐</div>';
      setTimeout(() => row.remove(), 4000);
    } catch (e) {
      submit.disabled = false;
      submit.textContent = 'Retry';
    }
  });
}

// Polls only while the socket is down; a no-op while it is connected.
function scheduleFallbackPoll(delay) {
  clearTimeout(handoffTimer);
  if (handoff && !rt.connected) {
    handoffTimer = setTimeout(pollHandoff, delay || handoff.poll_ms || 3000);
  }
}

async function pollHandoff() {
  const trackedId = handoff ? handoff.id : null;
  try {
    const params = new URLSearchParams({ sid: sessionId, device_id: deviceId, after_id: String(lastSupportId) });
    if (customerToken) params.set('ct', customerToken);
    if (trackedId) params.set('handoff_id', String(trackedId));
    const res = await fetch('/api/handoff/updates?' + params);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.realtime !== undefined) realtimeConfig = data.realtime;
    (data.messages || []).forEach(addSupportMessage);
    if (data.active && data.handoff) {
      setHandoff(data.handoff);
      setAgentReadId(data.handoff.agent_last_read_id);
      markSupportRead();
    } else {
      if (trackedId) setHandoff(null);   // closed by the agent: NiaBot answers again
      if (data.handoff && data.handoff.can_rate) showRatingPrompt(data.handoff.id);
    }
  } catch (e) {
    // Keep trying while the chat is with support; a blip must not drop it.
    if (handoff) scheduleFallbackPoll((handoff.poll_ms || 3000) * 2);
  }
}
