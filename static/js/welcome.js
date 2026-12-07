// Welcome screen: category chips, order-help menu, "welcome back" note.

// ─── Chip shortcuts ───────────────────────────────────────────────────────
function sendChip(el) {
  document.getElementById('user-input').value = el.textContent;
  sendMessage();
}

// ─── Welcome menu (order-help quick actions) ───────────────────────────────
// Mirrors router/menu.py's visible MAIN_MENU entries, in the same order -
// numbers are positions in this list and must match, since the backend
// resolves a bare number typed/sent as a message against that list.
const MAIN_MENU = [
  { icon: '📦', label: 'Track My Order' },
  { icon: '❌', label: 'Cancel an Order' },
  { icon: '📝', label: 'File a Complaint' },
  { icon: '🔍', label: 'Track My Complaint / Ticket' },
  // Hidden for now (visible=False in router/menu.py) - flows still exist.
  // { icon: '💰', label: 'Refund / Return Request' },
  // { icon: '✏️', label: 'Modify Order' },
  { icon: 'ℹ️', label: 'Policy & FAQ' },
];

function buildMenuGrid() {
  const grid = document.getElementById('menu-grid');
  if (!grid) return;
  grid.innerHTML = MAIN_MENU.map((item, i) => `
    <div class="menu-item" onclick="sendMenuOption(${i + 1}, '${escapeAttr(item.label).replace(/'/g, "\\'")}')">
      <span class="num">${i + 1}</span>
      <span class="ico">${item.icon}</span>
      <span class="label">${escapeHtml(item.label)}</span>
    </div>`).join('');
}

// Sends just the number to the backend (so the menu numeric shortcut
// resolves it), but shows the readable label as the user's chat bubble.
function sendMenuOption(number, label) {
  postChatMessage(String(number), label);
}

// ─── Welcome back (returning customer, fresh chat) ─────────────────────────
// Server-side memory (services/memory_service.py) decides whether there's
// a recent earlier conversation worth offering to continue.
async function loadWelcomeBack() {
  try {
    const res = await fetch('/api/welcome', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: sessionId, device_id: deviceId, customer_token: customerToken }),
    });
    const data = await res.json();
    const box = document.getElementById('welcome-back');
    if (!data.message || !box) return;

    box.textContent = data.message;
    if (data.resume_prompt) {
      const chips = document.createElement('div');
      chips.className = 'welcome-chips';
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = 'Continue: ' + data.resume_prompt;
      chip.onclick = () => {
        document.getElementById('user-input').value = data.resume_prompt;
        sendMessage();
      };
      chips.appendChild(chip);
      box.appendChild(chips);
    }
    box.hidden = false;
  } catch (e) {
    console.warn('Could not load welcome back:', e);
  }
}
