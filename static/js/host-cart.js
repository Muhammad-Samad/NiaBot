// Bridge to the HOST website cart (via static/niabot-widget.js postMessage).

// ─── Host website cart ──────────────────────────────────────────────────
// NiaBot has no cart of its own. Embedded on a site whose widget settings
// provide addToCart (?cart=1), "+ Add" asks that page (via the widget
// script) to add the product to the site's real cart, and the page sends
// its cart count back for the header badge. ?host= is the embedding page's
// origin: the only origin we post to or accept messages from.
const HOST_ORIGIN = (() => {
  const h = new URLSearchParams(location.search).get('host') || '';
  try { return h && new URL(h).origin === h ? h : null; } catch (e) { return null; }
})();
const IS_EMBEDDED = window.parent !== window;
const HOST_CART = IS_EMBEDDED && !!HOST_ORIGIN
  && new URLSearchParams(location.search).get('cart') === '1';
const ADD_TIMEOUT_MS = 20000;
const pendingAdds = new Map();   // requestId -> resolve
let nextAddId = 1;

function postToHost(msg) {
  if (HOST_CART) window.parent.postMessage(msg, HOST_ORIGIN);
}

function setCartCount(n) {
  const count = Math.max(0, parseInt(n, 10) || 0);
  document.getElementById('cart-count').textContent = count > 99 ? '99+' : String(count);
  document.getElementById('cart-badge').hidden = false;
}

window.addEventListener('message', e => {
  if (!HOST_CART || e.source !== window.parent || e.origin !== HOST_ORIGIN) return;
  const data = e.data || {};
  if (data.type === 'niabot:cartCount') {
    setCartCount(data.count);
  } else if (data.type === 'niabot:cartResult') {
    const resolve = pendingAdds.get(data.requestId);
    if (resolve) resolve({ ok: !!data.ok, message: String(data.message || '') });
  }
});

// Resolves { ok, message } once the host page has tried the add.
function addToHostCart(product) {
  const requestId = nextAddId++;
  return new Promise(resolve => {
    const timer = setTimeout(() => done({ ok: false, message: '' }), ADD_TIMEOUT_MS);
    function done(result) {
      clearTimeout(timer);
      pendingAdds.delete(requestId);
      resolve(result);
    }
    pendingAdds.set(requestId, done);
    postToHost({
      type: 'niabot:addToCart',
      requestId,
      product_id: String(product.product_id),
      product_name: product.product_name || '',
      sku: product.sku || '',
      price: Number(product.price) || 0,
    });
  });
}

// Only an in-stock simple product can be added by id alone; configurable /
// bundle products need options picked on the product page. Old history
// cards carry no type_id - try them, the site rejects what it can't add.
function canQuickAdd(p) {
  if (!HOST_CART || !/^\d+$/.test(String(p.product_id || ''))) return false;
  if (p.in_stock === false) return false;
  return !p.type_id || p.type_id === 'simple' || p.type_id === 'virtual';
}
