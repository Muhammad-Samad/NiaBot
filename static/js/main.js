// Page init: restore conversation history. Loaded last.

// ─── Page init: restore conversation history ──────────────────────────────
async function initPage() {
  buildMenuGrid();
  // Ask the host page (widget script) for its current cart count.
  postToHost({ type: 'niabot:ready' });
  await loadHistory();
}

async function loadHistory() {
  try {
    const params = new URLSearchParams({ sid: sessionId });
    if (customerToken) params.set('ct', customerToken);
    if (localStorage.getItem('npk_new_chat') === '1') params.set('new_chat', '1');

    const res  = await fetch('/api/history?' + params);
    const data = await res.json();

    // Logged-in customer: the server may return their latest chat from
    // another device, or a fresh sid if this browser's chat belongs to
    // someone else. Adopt it.
    if (data.sid && data.sid !== sessionId) {
      sessionId = data.sid;
      localStorage.setItem('npk_session_id', sessionId);
      localStorage.removeItem('npk_conversation_id');
      localStorage.removeItem('npk_new_chat');
      conversationId = null;
    }
    if (!data.messages || data.messages.length === 0) {
      loadWelcomeBack();
      pollHandoff();   // still with customer support from another chat?
      return;
    }

    // Restore conversation_id so follow-up messages continue the same thread
    if (data.conversation_id) {
      conversationId = data.conversation_id;
      localStorage.setItem('npk_conversation_id', conversationId);
    }

    // Remove welcome box since we have history
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.remove();

    // Render each message with full product cards
    data.messages.forEach(m => {
      // Human-support turns: agent replies and status notes.
      if (m.role === 'agent' || m.role === 'system') {
        addSupportMessage(m);
        return;
      }
      const role = m.role === 'assistant' ? 'bot' : 'user';
      // A stored bare-number reply to an option list is shown as its label.
      const text = role === 'user' ? (activeOptionLabel(m.message) || m.message) : m.message;
      // user messages never have products; assistant messages may carry products
      appendMessage(role, text, m.products || []);
    });

    // Resume human-support mode if the chat is still queued / with an agent.
    pollHandoff();
  } catch (e) {
    console.warn('Could not load history:', e);
  }
}

initPage();
