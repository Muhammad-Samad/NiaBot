// Sending messages to /api/chat.

// ─── Send a chat message (shared by typed messages and image uploads) ─────
async function postChatMessage(rawText, displayText) {
  const userBubble = appendMessage('user', displayText);
  // To customer support: clock until saved, then ✓ (sent) and ✓✓ (seen).
  let receipt = null;
  if (handoff) {
    sendTyping(false);
    receipt = document.createElement('span');
    setReceipt(receipt, 'pending');
    userBubble.appendChild(receipt);
  }

  const msgs = document.getElementById('messages');
  // With a human agent there is no instant reply - no "NiaBot is typing".
  if (!handoff) {
    const typingRow = document.createElement('div');
    typingRow.className = 'msg-row bot';
    typingRow.id = 'typing';
    typingRow.innerHTML = `
      <div class="avatar bot">N</div>
      <div class="bubble bot typing">NiaBot is typing…</div>`;
    msgs.appendChild(typingRow);
  }
  msgs.scrollTop = msgs.scrollHeight;

  const sendBtn = document.getElementById('send-btn');
  sendBtn.disabled = true;

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: rawText,
        sid: sessionId,
        conversation_id: conversationId,
        device_id: deviceId,
        customer_token: customerToken,
      }),
    });
    const data = await res.json();
    document.getElementById('typing')?.remove();

    if (data.error) {
      appendMessage('bot', '⚠️ ' + data.error);
    } else {
      conversationId = data.conversation_id || conversationId;
      localStorage.setItem('npk_conversation_id', conversationId);
      localStorage.removeItem('npk_new_chat');

      if (data.mode === 'human') {
        // Transferred to / already with customer support.
        if (data.realtime !== undefined) realtimeConfig = data.realtime;
        if (receipt && data.message_id) {
          myHandoffBubbles.set(Number(data.message_id), receipt);
          setReceipt(receipt, Number(data.message_id) <= agentReadId ? 'seen' : 'sent');
        } else {
          receipt?.remove();
        }
        if (data.answer) appendMessage('bot', data.answer);
        const wasActive = !!handoff;
        setHandoff(data.handoff);
        if (!wasActive) pollHandoff();   // pick up "agent joined" at once
      } else {
        receipt?.remove();
        if (handoff) setHandoff(null);
        appendMessage('bot', data.answer, data.products);
      }
    }
    if (data.error) receipt?.remove();
  } catch (err) {
    receipt?.remove();
    document.getElementById('typing')?.remove();
    appendMessage('bot', '⚠️ Network error. Please try again.');
  } finally {
    sendBtn.disabled = false;
    document.getElementById('user-input').focus();
  }
}

async function sendMessage() {
  const input = document.getElementById('user-input');
  const text  = input.value.trim();
  if (!text) return;

  input.value = '';
  autoResize(input);
  // A typed "2" against an on-screen option list is shown as that option's label.
  await postChatMessage(text, activeOptionLabel(text) || text);
}

function handleKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
}
