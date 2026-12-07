// Product cards shown under a bot reply: horizontal carousel + Add / View buttons.
// Layout (2 full cards + a peek of the 3rd) lives in static/css/products.css.

function formatPrice(price) {
  return 'Rs. ' + Number(price).toLocaleString('en-PK', { minimumFractionDigits: 2 });
}

// One vertical card: image → name → price → category → Add / View button.
function productCardHtml(p) {
  const imgHtml = p.image_url
    ? `<img class="product-img" src="${escapeAttr(p.image_url)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
      + `<div class="product-img-placeholder" style="display:none">📦</div>`
    : `<div class="product-img-placeholder">📦</div>`;
  return `
    <div class="product-card">
      ${imgHtml}
      <div class="product-name" dir="auto" title="${escapeAttr(p.product_name)}">${escapeHtml(p.display_name || p.product_name)}</div>
      ${p.price ? `<div class="product-price">${formatPrice(p.price)}</div>` : ''}
      ${p.category ? `<div class="product-cat">${escapeHtml(p.category.split(', ')[0]).replace(/&#39;/g, "'")}</div>` : ''}
      ${productButtonHtml(p)}
    </div>`;
}

// Returns the carousel element: the scrolling card row plus prev / next
// arrows (shown on mouse devices only, see .carousel-nav).
function renderProductCarousel(products) {
  const carousel = document.createElement('div');
  carousel.className = 'product-carousel';
  carousel.dir = 'ltr';   // same card order / arrows even inside an Urdu (RTL) bubble
  carousel.innerHTML = `
    <button type="button" class="carousel-nav prev" aria-label="Previous products" hidden>‹</button>
    <div class="product-grid">${products.map(productCardHtml).join('')}</div>
    <button type="button" class="carousel-nav next" aria-label="More products" hidden>›</button>`;

  const grid = carousel.querySelector('.product-grid');
  carousel.querySelector('.prev').addEventListener('click', () => scrollCarousel(grid, -1));
  carousel.querySelector('.next').addEventListener('click', () => scrollCarousel(grid, 1));
  grid.addEventListener('scroll', () => updateCarouselNav(carousel), { passive: true });
  if (window.ResizeObserver) new ResizeObserver(() => updateCarouselNav(carousel)).observe(grid);
  return carousel;
}

// Moves the row by one card (scroll-snap then lines it up on a card edge).
function scrollCarousel(grid, direction) {
  const card = grid.querySelector('.product-card');
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
  const step = card ? card.getBoundingClientRect().width + gap : grid.clientWidth / 2;
  grid.scrollBy({ left: direction * step, behavior: 'smooth' });
}

// Hides an arrow when there is nothing more to scroll that way.
function updateCarouselNav(carousel) {
  const grid = carousel.querySelector('.product-grid');
  const maxScroll = grid.scrollWidth - grid.clientWidth;
  carousel.querySelector('.prev').hidden = grid.scrollLeft <= 2;
  carousel.querySelector('.next').hidden = grid.scrollLeft >= maxScroll - 2;
}

// Product cards rendered so far; buttons refer to them by index.
const shownProducts = [];

function productButtonHtml(p) {
  if (canQuickAdd(p)) {
    shownProducts.push(p);
    return `<button class="add-btn" onclick="addFromCard(this, ${shownProducts.length - 1})">+ Add</button>`;
  }
  if (!/^https?:\/\//i.test(p.url || '')) return '';
  // Embedded: open the product in the host page itself (options, stock, etc.).
  const target = IS_EMBEDDED ? '_top' : '_blank';
  const label = p.in_stock === false ? 'Out of stock' : 'View';
  return `<a class="add-btn" href="${escapeAttr(p.url)}" target="${target}" rel="noopener">${label}</a>`;
}

async function addFromCard(btn, index) {
  const product = shownProducts[index];
  if (!product || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Adding…';
  const result = await addToHostCart(product);
  const name = product.display_name || product.product_name || 'Item';
  if (result.ok) {
    btn.textContent = '✓ Added';
    btn.classList.add('added');
    showToast(`✓ ${name} added to your cart`, 'green');
  } else {
    btn.textContent = '+ Add';
    showToast(result.message || `Sorry, couldn't add ${name} to your cart. Please try again.`, 'red');
  }
  // One item per press: re-enable so the customer can add another.
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = '+ Add';
    btn.classList.remove('added');
  }, result.ok ? 1500 : 0);
}
