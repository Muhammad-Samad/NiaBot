// Complaint image upload panel (bot prompt ends with "IMAGE_UPLOAD::{...}").

// A prompt asking for complaint photos ends with an "IMAGE_UPLOAD::{...}" line
// ({"optional": bool}). It is rendered as an upload panel: pick one or more
// images, review/remove the thumbnails, then Upload (or Skip, if optional).
const IMAGE_UPLOAD_RE = /^IMAGE_UPLOAD::(.+)$/m;
const MAX_UPLOAD_IMAGES = 10;
const uploadFiles = new WeakMap();   // panel element -> selected File[]

function renderImageUpload(text, opts) {
  const intro = text.replace(IMAGE_UPLOAD_RE, '').replace(/^\n+|\n+$/g, '');
  return (intro ? `<div>${renderText(intro)}</div>` : '') + `
    <div class="image-upload">
      <label class="iu-drop">
        <input type="file" class="iu-input" accept="image/*" multiple>
        <span class="iu-icon">📷</span>
        <strong>Choose images</strong>
        <span class="iu-hint">JPG, PNG, GIF or WEBP · up to ${MAX_UPLOAD_IMAGES} images</span>
      </label>
      <div class="iu-grid"></div>
      <div class="iu-footer">
        <span class="iu-count">No images selected</span>
        ${opts.optional ? '<button type="button" class="iu-skip">Skip</button>' : ''}
        <button type="button" class="option-submit iu-submit" disabled>Upload</button>
      </div>
    </div>`;
}

// ─── Complaint image upload panel ─────────────────────────────────────────
function addUploadFiles(panel, fileList) {
  const files = uploadFiles.get(panel) || [];
  const images = [...fileList].filter(f => f.type.startsWith('image/'));
  if (images.length < fileList.length) showToast('Only image files can be uploaded.', 'red');
  files.push(...images);
  if (files.length > MAX_UPLOAD_IMAGES) {
    files.length = MAX_UPLOAD_IMAGES;
    showToast(`You can upload up to ${MAX_UPLOAD_IMAGES} images.`, 'red');
  }
  uploadFiles.set(panel, files);
  renderUploadThumbs(panel);
}

function renderUploadThumbs(panel) {
  const files = uploadFiles.get(panel) || [];
  const grid = panel.querySelector('.iu-grid');
  grid.querySelectorAll('img').forEach(img => URL.revokeObjectURL(img.src));
  grid.innerHTML = files.map((f, i) => `
    <div class="iu-thumb">
      <img src="${URL.createObjectURL(f)}" alt="${escapeAttr(f.name)}">
      <button type="button" class="iu-remove" data-i="${i}" title="Remove" aria-label="Remove ${escapeAttr(f.name)}">✕</button>
    </div>`).join('');
  panel.querySelector('.iu-count').textContent = files.length
    ? `${files.length} image${files.length > 1 ? 's' : ''} selected`
    : 'No images selected';
  panel.querySelector('.iu-submit').disabled = !files.length;
}

async function submitUploadPanel(panel) {
  const files = uploadFiles.get(panel) || [];
  if (!files.length) return;
  const submit = panel.querySelector('.iu-submit');
  panel.querySelectorAll('input, button').forEach(el => { el.disabled = true; });
  submit.textContent = 'Uploading…';
  try {
    const urls = await Promise.all(files.map(async file => {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: formData });
      const data = await res.json();
      if (data.error || !data.url) throw new Error(data.error || 'Upload failed');
      return data.url;
    }));
    const msg = `[Images Uploaded: ${urls.join(', ')}]`;
    await postChatMessage(msg, msg);
  } catch (err) {
    showToast(err.message && err.message !== 'Failed to fetch' ? err.message : 'Upload failed. Please try again.', 'red');
    panel.querySelectorAll('input, button').forEach(el => { el.disabled = false; });
    submit.textContent = 'Upload';
  }
}

const messagesEl = document.getElementById('messages');
messagesEl.addEventListener('change', e => {
  const input = e.target.closest('.image-upload .iu-input');
  if (!input) return;
  addUploadFiles(input.closest('.image-upload'), input.files);
  input.value = '';
});
messagesEl.addEventListener('click', e => {
  if (e.target.closest('.skip-option:not(.used) .skip-btn') && !document.getElementById('send-btn').disabled) {
    postChatMessage('skip', 'Skip');
    return;
  }
  const panel = e.target.closest('.image-upload:not(.used)');
  if (!panel || document.getElementById('send-btn').disabled) return;
  const remove = e.target.closest('.iu-remove');
  if (remove) {
    uploadFiles.get(panel).splice(Number(remove.dataset.i), 1);
    renderUploadThumbs(panel);
  } else if (e.target.closest('.iu-submit')) {
    submitUploadPanel(panel);
  } else if (e.target.closest('.iu-skip')) {
    postChatMessage('[Image Skipped]', '[Image Skipped]');
  }
});
['dragover', 'dragleave', 'drop'].forEach(type => messagesEl.addEventListener(type, e => {
  const drop = e.target.closest('.image-upload:not(.used) .iu-drop');
  if (!drop) return;
  e.preventDefault();
  drop.classList.toggle('dragover', type === 'dragover');
  if (type === 'drop') addUploadFiles(drop.closest('.image-upload'), e.dataTransfer.files);
}));
