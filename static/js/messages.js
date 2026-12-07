// Rendering chat bubbles (bot / user).

// ─── Append message bubble ────────────────────────────────────────────────
function appendMessage(role, content, products = []) {
  const welcome = document.getElementById('welcome');
  if (welcome) welcome.remove();

  const msgs = document.getElementById('messages');
  const row  = document.createElement('div');
  row.className = 'msg-row ' + role;

  const avatar = document.createElement('div');
  avatar.className = 'avatar ' + (role === 'bot' ? 'bot' : 'user');
  avatar.textContent = role === 'bot' ? 'N' : '👤';

  // Any new message answers (or supersedes) the options still on screen,
  // so lock them - a stale click would be interpreted in the wrong context.
  settleOptions(role === 'user' ? content : null);

  const bubble = document.createElement('div');
  bubble.className = 'bubble ' + (role === 'bot' ? 'bot' : 'user');
  bubble.dir = 'auto';  // Urdu-script replies read right-to-left
  bubble.innerHTML = role === 'bot' ? renderBotContent(content) : renderUserContent(content);

  // Product cards (horizontal carousel, see products.js)
  let carousel = null;
  if (products && products.length > 0) {
    carousel = renderProductCarousel(products);
    bubble.classList.add('has-products');
    bubble.appendChild(carousel);
  }

  row.appendChild(avatar);
  row.appendChild(bubble);
  msgs.appendChild(row);
  if (carousel) updateCarouselNav(carousel);   // needs layout, so after it is in the DOM
  msgs.scrollTop = msgs.scrollHeight;
  return bubble;
}

// The customer's "[Images Uploaded: url, url]" message is shown as thumbnails.
const IMAGES_MSG_RE = /^\[Images? Uploaded:\s*([^\]]+)\]$/i;
function renderUserContent(s) {
  const text = String(s || '').trim();
  if (/^\[Image Skipped\]$/i.test(text)) return renderText('Skipped image upload');
  const m = text.match(IMAGES_MSG_RE);
  if (!m) return renderText(text);
  const urls = m[1].split(',').map(u => u.trim()).filter(Boolean);
  return `<div class="msg-images">` + urls.map(u => `
    <a class="msg-image" href="${escapeAttr(u)}" target="_blank" rel="noopener noreferrer">
      <img src="${escapeAttr(u)}" alt="Uploaded image" onerror="this.replaceWith(document.createTextNode('📷'))">
    </a>`).join('') + `</div>`;
}
