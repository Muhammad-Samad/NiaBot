// Clickable numbered options, multi-select lists and the complaint item picker.

// ─── Clickable numbered options in bot replies ─────────────────────────────
// Backend menus (main menu, policy topics, cancel reasons, complaint types,
// ...) are plain text: a "Please choose ..." line followed by "1. Label"
// lines. Such a list is rendered as buttons that send just the number, the
// same way the welcome menu does. The prompt check keeps ordinary numbered
// text (e.g. steps in an FAQ answer) from turning into buttons.
const OPTION_LINE_RE   = /^\s*(\d{1,2})[.)]\s+(.+?)\s*$/;
const OPTION_PROMPT_RE = /\b(choose|select|pick)\b|reply with a number/i;
const BARE_NUMBER_RE   = /^\s*(\d{1,2})\s*[.):]?\s*$/;
// A prompt saying "one or more" (e.g. complaint item selection) is rendered
// as a multi-select: options toggle and a Submit button sends "1, 3".
const MULTI_PROMPT_RE  = /\bone or more\b/i;
const NUMBER_LIST_RE   = /^\s*\d{1,2}(?:\s*[,\s]\s*\d{1,2})*\s*$/;
const OPTIONS_MARKER_RE = /^OPTIONS::(.*)$/m;

// The complaint item-selection prompt ends with an "ITEM_PICKER::[...]" line
// holding the order items as JSON. It is rendered as a product table
// (checkbox, image, name, price, ordered qty, complaint qty) in place of
// the plain numbered list; Submit sends "1:2, 3:1" (item number:qty).
const ITEM_PICKER_RE = /^ITEM_PICKER::(.+)$/m;

function formatQty(q) {
  return String(Number(Number(q || 0).toFixed(4)));
}

function renderItemPicker(text, items) {
  // Keep the prompt text, minus the numbered list and the typing hint.
  const intro = text.replace(ITEM_PICKER_RE, '').split('\n')
    .filter(l => !OPTION_LINE_RE.test(l) && !/^\s*reply with the item numbers/i.test(l))
    .join('\n').replace(/^\n+|\n+$/g, '');
  const rows = items.map(it => {
    const ordered = Number(it.qty || 0);
    const maxQty = Math.max(1, Math.floor(ordered));
    let opts = '';
    for (let q = 1; q <= maxQty; q++) opts += `<option value="${q}"${q === 1 ? ' selected' : ''}>${q}</option>`;
    const img = it.image_url
      ? `<img class="ip-img" src="${escapeAttr(it.image_url)}" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
        + `<div class="ip-img-placeholder" style="display:none">📦</div>`
      : `<div class="ip-img-placeholder">📦</div>`;
    const price = Number(it.price || 0).toLocaleString('en-PK', { minimumFractionDigits: 2 });
    return `
      <tr data-n="${Number(it.n)}" data-label="${escapeAttr(it.name)}">
        <td><input type="checkbox" class="ip-check" aria-label="Select ${escapeAttr(it.name)}"></td>
        <td>${img}</td>
        <td class="ip-name">${escapeHtml(it.name)}</td>
        <td class="ip-num">${price}</td>
        <td class="ip-num">${formatQty(ordered)}</td>
        <td><select class="ip-qty" aria-label="Complaint quantity">${opts}</select></td>
      </tr>`;
  }).join('');
  return (intro ? `<div>${renderText(intro)}</div>` : '') + `
    <div class="item-picker">
      <div class="item-picker-scroll">
        <table>
          <thead><tr>
            <th></th><th>Image</th><th>Name</th><th>Price</th><th>Ordered Qty</th><th>Complaint Qty</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="ip-footer"><button type="button" class="option-submit ip-submit" disabled>Submit</button></div>
    </div>`;
}

// A prompt for an optional answer ends with a "SKIP_OPTION::" line, shown as
// a Skip button that replies "skip".
const SKIP_OPTION_RE = /^SKIP_OPTION::.*$/m;

function renderBotContent(s) {
  const raw = String(s || '');
  if (SKIP_OPTION_RE.test(raw)) {
    return renderText(raw.replace(SKIP_OPTION_RE, '').replace(/\n+$/, ''))
      + '<div class="skip-option"><button type="button" class="iu-skip skip-btn">Skip</button></div>';
  }
  const upload = raw.match(IMAGE_UPLOAD_RE);
  if (upload) {
    let opts = {};
    try { opts = JSON.parse(upload[1]) || {}; } catch (e) { /* not optional */ }
    return renderImageUpload(raw, opts);
  }
  const picker = raw.match(ITEM_PICKER_RE);
  if (picker) {
    try {
      const items = JSON.parse(picker[1]);
      if (Array.isArray(items) && items.length) return renderItemPicker(raw, items);
    } catch (e) { /* fall back to the numbered list below */ }
  }
  // Replies rewritten into the customer's language end with an
  // "OPTIONS::{...}" line instead, since the prompt words may not be English.
  const marker = raw.match(OPTIONS_MARKER_RE);
  const text = raw.replace(ITEM_PICKER_RE, '').replace(OPTIONS_MARKER_RE, '').replace(/\n+$/, '');
  let markerOpts = null;
  if (marker) {
    try { markerOpts = JSON.parse(marker[1]) || {}; } catch (e) { markerOpts = {}; }
  }
  if (!markerOpts && !OPTION_PROMPT_RE.test(text)) return renderText(text);
  const multi = markerOpts ? !!markerOpts.multi : MULTI_PROMPT_RE.test(text);

  const lines = text.split('\n');
  let html = '', buffer = [], found = false;
  const flushText = () => {
    const chunk = buffer.join('\n').replace(/^\n+|\n+$/g, '');
    if (chunk) html += `<div>${renderText(chunk)}</div>`;
    buffer = [];
  };

  for (let i = 0; i < lines.length; ) {
    // An option list is a run of lines numbered 1, 2, 3, ... - at least two,
    // except a multi-select prompt (e.g. an order with a single item).
    const items = [];
    while (i + items.length < lines.length) {
      const m = lines[i + items.length].match(OPTION_LINE_RE);
      if (!m || Number(m[1]) !== items.length + 1) break;
      items.push({ n: items.length + 1, label: m[2] });
    }
    if (items.length >= (multi ? 1 : 2)) {
      flushText();
      html += `<div class="option-list${multi ? ' multi' : ''}">` + items.map(it => `
        <button type="button" class="option-btn" data-n="${it.n}" data-label="${escapeHtml(it.label)}">
          <span class="num">${it.n}</span>
          <span class="label">${renderText(it.label)}</span>
        </button>`).join('')
        + (multi ? '<button type="button" class="option-submit" disabled>Submit</button>' : '')
        + '</div>';
      found = true;
      i += items.length;
    } else {
      buffer.push(lines[i]);
      i++;
    }
  }
  if (!found) return renderText(text);
  flushText();
  return html;
}

function activeOptionList() {
  const lists = document.querySelectorAll('.option-list:not(.used)');
  return lists.length ? lists[lists.length - 1] : null;
}

// Numbers picked by a reply: a bare number, or "1, 3" for a multi-select list.
function pickedNumbers(text, list) {
  const s = String(text || '');
  const m = s.match(BARE_NUMBER_RE);
  if (m) return [Number(m[1])];
  if (list && list.classList.contains('multi') && NUMBER_LIST_RE.test(s)) {
    return s.match(/\d+/g).map(Number);
  }
  return [];
}

// Label(s) of the on-screen option(s) a number reply picks, else null.
function activeOptionLabel(text) {
  const list = activeOptionList();
  if (!list) return null;
  const labels = pickedNumbers(text, list)
    .map(n => list.querySelector(`.option-btn[data-n="${n}"]`))
    .filter(Boolean)
    .map(btn => btn.dataset.label);
  return labels.length ? labels.join(', ') : null;
}

// Locks every open option list; if `answer` (the user's reply) picks
// options by number or label, those options stay highlighted.
function settleOptions(answer) {
  const typed = answer != null ? String(answer).trim().toLowerCase() : null;
  document.querySelectorAll('.option-list:not(.used)').forEach(list => {
    const nums = answer != null ? pickedNumbers(answer, list) : [];
    list.querySelectorAll('.option-btn').forEach(btn => {
      const picked = nums.includes(Number(btn.dataset.n))
        || (typed && btn.dataset.label.toLowerCase() === typed);
      if (picked) btn.classList.add('selected');
      btn.disabled = true;
    });
    list.classList.add('used');
  });
  document.querySelectorAll('.item-picker:not(.used)').forEach(picker => {
    picker.querySelectorAll('input, select, button').forEach(el => { el.disabled = true; });
    picker.classList.add('used');
  });
  document.querySelectorAll('.skip-option:not(.used)').forEach(el => el.classList.add('used'));
  document.querySelectorAll('.image-upload:not(.used)').forEach(panel => {
    panel.querySelectorAll('input, button').forEach(el => { el.disabled = true; });
    panel.classList.add('used');
  });
}

// Complaint item picker: a ticked row is highlighted, Submit needs one ticked.
document.getElementById('messages').addEventListener('change', e => {
  const check = e.target.closest('.item-picker .ip-check');
  if (!check) return;
  const picker = check.closest('.item-picker');
  check.closest('tr').classList.toggle('checked', check.checked);
  picker.querySelector('.ip-submit').disabled = !picker.querySelector('.ip-check:checked');
});

document.getElementById('messages').addEventListener('click', e => {
  if (document.getElementById('send-btn').disabled) return;
  const pickerSubmit = e.target.closest('.ip-submit');
  if (pickerSubmit) {
    if (pickerSubmit.disabled) return;
    const rows = [...pickerSubmit.closest('.item-picker').querySelectorAll('tbody tr')]
      .filter(tr => tr.querySelector('.ip-check').checked)
      .map(tr => ({ n: tr.dataset.n, label: tr.dataset.label, qty: tr.querySelector('.ip-qty').value }));
    postChatMessage(
      rows.map(r => `${r.n}:${r.qty}`).join(', '),
      rows.map(r => `${r.label} (Qty: ${r.qty})`).join(', ')
    );
    return;
  }
  const submit = e.target.closest('.option-submit');
  if (submit && !submit.disabled) {
    const chosen = [...submit.closest('.option-list').querySelectorAll('.option-btn.selected')];
    postChatMessage(chosen.map(b => b.dataset.n).join(', '), chosen.map(b => b.dataset.label).join(', '));
    return;
  }
  const btn = e.target.closest('.option-btn');
  if (!btn || btn.disabled) return;
  const list = btn.closest('.option-list');
  if (list.classList.contains('multi')) {
    btn.classList.toggle('selected');
    list.querySelector('.option-submit').disabled = !list.querySelector('.option-btn.selected');
    return;
  }
  postChatMessage(btn.dataset.n, btn.dataset.label);
});
