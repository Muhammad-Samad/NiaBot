// Shared helpers: HTML escaping, text rendering, toast, textarea resize.

// ─── Escape helpers ───────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function escapeAttr(s) { return String(s || '').replace(/"/g,'&quot;'); }

// Converts URLs to clickable links, **bold** and *italic* markdown to HTML,
// then renders newlines. Links are swapped out for placeholders first so the
// markdown rules can't mangle characters inside a URL.
const URL_RE = /\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g;
function renderText(s) {
  const links = [];
  const html = escapeHtml(s)
    .replace(URL_RE, url => {
      links.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
      return `\u0000${links.length - 1}\u0000`;
    })
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => links[i]);
}

// ─── Toast ────────────────────────────────────────────────────────────────
function showToast(msg, type = '') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast show ' + type;
  setTimeout(() => { t.className = 'toast'; }, 3000);
}

// ─── Auto-resize textarea ─────────────────────────────────────────────────
function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 100) + 'px';
}
