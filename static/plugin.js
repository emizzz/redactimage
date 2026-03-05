/**
 * RedactImage Plugin
 *
 * Injects a "Redact" button on image previews in SysReptor.
 * Replaces the original image in-place (same name/URL) with the redacted version.
 * Updates the <img> src immediately so the user sees the change without reloading.
 */


// ── Redacted image registry ───────────────────────────────────────────────────
//
// Maps originalUrl → bustUrl for every image redacted in this session.
// Used by the MutationObserver to re-apply the bust URL when Vue resets a src.
//
const RI_REDACTED = new Map();

// ── Constants ─────────────────────────────────────────────────────────────────

const RI_PLUGIN_ID = '4eb51e13-1540-4d97-b04f-e298db2d0ebb';
const RI_PIXELATOR_URL = `/static/plugins/${RI_PLUGIN_ID}/pixelator.html`;

/** Tuning knobs — edit here, nowhere else. */
const RI_CFG = {
  /** How many ancestor elements to scan when classifying a preview image. */
  PARENT_SCAN_DEPTH: 12,
  /** Minimum rendered width (px) to consider an image a "preview". */
  MIN_PREVIEW_WIDTH: 320,
  /** Minimum natural width (px) used as a secondary preview heuristic. */
  MIN_NATURAL_WIDTH: 200,
  /** Fallback rendered width that overrides the natural-width check. */
  MIN_LARGE_WIDTH: 400,
  /** max page_size when listing project images via the API. */
  IMAGE_PAGE_SIZE: 200,
  /** Milliseconds to wait after a successful save before closing the modal. */
  SUCCESS_CLOSE_DELAY_MS: 900,
  /** How many times to retry the POST upload if it fails after DELETE. */
  UPLOAD_RETRY_COUNT: 3,
  /** Base delay (ms) for exponential back-off between upload retries. */
  UPLOAD_RETRY_BASE_DELAY_MS: 500,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Returns the current CSRF token from the cookie jar, or '' with a warning. */
function riCsrf() {
  const token = document.cookie
    .split('; ')
    .find(r => r.startsWith('csrftoken='))
    ?.split('=')[1];
  if (!token) {
    console.warn('[RedactImage] CSRF token not found — API requests may be rejected (403).');
  }
  return token ?? '';
}

/** Extracts the bare filename from a URL path. Returns null on failure. */
function riExtractName(src) {
  try {
    const parts = new URL(src, location.origin).pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] || null;
  } catch {
    return null;
  }
}

/**
 * Resolves the images API base URL and image filename from available context.
 *
 * Priority:
 *   1. Parse API path directly from the image src (most reliable).
 *   2. Fall back to the page URL (works when src is already a data: URI).
 *
 * @param {string} imgSrc
 * @returns {{ imagesUrl: string, imageName: string | null } | null}
 */
function riResolveCtx(imgSrc) {
  const name = riExtractName(imgSrc);

  // Extract API base from the original image src when it is a proper path.
  const srcMatch = (imgSrc || '').match(
    /(\/api\/v1\/pentestprojects\/[^/]+\/(?:findings\/[^/]+\/)?images\/)/
  );
  if (srcMatch) {
    return { imagesUrl: srcMatch[1], imageName: name };
  }

  // Fallback: derive from the current page path.
  const path = window.top?.location?.pathname || location.pathname;
  const fm = path.match(/\/projects\/([^/]+)\/findings\/([^/]+)/);
  const pm = path.match(/\/projects\/([^/]+)/);

  if (fm) {
    return {
      imagesUrl: `/api/v1/pentestprojects/${fm[1]}/findings/${fm[2]}/images/`,
      imageName: name,
    };
  }
  if (pm) {
    return {
      imagesUrl: `/api/v1/pentestprojects/${pm[1]}/images/`,
      imageName: name,
    };
  }

  return null;
}

/** Converts a data: URI to a Blob. */
function riDataURLtoBlob(dataURL) {
  const [header, data] = dataURL.split(',');
  const mime = header.match(/:(.*?);/)[1];
  const bin = atob(data);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

/** Resolves after `ms` milliseconds. */
const riDelay = ms => new Promise(resolve => setTimeout(resolve, ms));

// ── API ───────────────────────────────────────────────────────────────────────

/**
 * Replaces an existing project image in-place:
 *   1. GET image list → resolve UUID by filename.
 *   2. DELETE original by UUID (fail fast — do NOT upload if this fails).
 *   3. POST redacted blob under the same filename, with automatic retry.
 *
 * The DELETE-then-POST order is required because the API enforces unique
 * filenames per project.  If the POST fails after DELETE, all retries are
 * exhausted before the error is surfaced to the caller so the caller can
 * display a clear recovery message to the user.
 *
 * @param {Blob}   blob
 * @param {{ imagesUrl: string, imageName: string }} ctx
 * @returns {Promise<object>} Parsed JSON of the newly created image resource.
 */
async function riReplaceImage(blob, ctx) {
  const headers = { 'X-CSRFToken': riCsrf() };

  if (!ctx.imageName) {
    throw new Error('Original image name unknown — aborting to prevent accidental data loss.');
  }

  // 1. Resolve UUID ───────────────────────────────────────────────────────────
  const listRes = await fetch(`${ctx.imagesUrl}?page_size=${RI_CFG.IMAGE_PAGE_SIZE}`, {
    credentials: 'include',
  });
  if (!listRes.ok) {
    throw new Error(`Cannot list images (HTTP ${listRes.status}) — aborting.`);
  }

  const listData = await listRes.json();
  const results  = listData.results ?? listData;
  const match    = results.find(img => img.name === ctx.imageName);

  if (!match?.id) {
    throw new Error(`Image "${ctx.imageName}" not found in the API — aborting.`);
  }

  // 2. DELETE ────────────────────────────────────────────────────────────────
  const delRes = await fetch(`${ctx.imagesUrl}${match.id}/`, {
    method: 'DELETE',
    headers,
    credentials: 'include',
  });
  if (!delRes.ok) {
    throw new Error(
      `DELETE failed (HTTP ${delRes.status}) — original image was NOT deleted. Upload aborted.`
    );
  }

  // 3. POST with exponential back-off retry ──────────────────────────────────
  const fd = new FormData();
  fd.append('name', ctx.imageName);
  fd.append('file', blob, ctx.imageName);

  let lastError;
  for (let attempt = 1; attempt <= RI_CFG.UPLOAD_RETRY_COUNT; attempt++) {
    if (attempt > 1) {
      await riDelay(RI_CFG.UPLOAD_RETRY_BASE_DELAY_MS * 2 ** (attempt - 2));
    }
    const postRes = await fetch(ctx.imagesUrl, {
      method: 'POST',
      headers,
      body: fd,
      credentials: 'include',
    });
    if (postRes.ok) return postRes.json();
    lastError = `HTTP ${postRes.status}`;
  }

  throw new Error(
    `Upload failed after ${RI_CFG.UPLOAD_RETRY_COUNT} attempts (${lastError}). ` +
    `⚠ The original image has already been deleted. ` +
    `Please manually re-upload "${ctx.imageName}" to this finding.`
  );
}

// ── Modal ─────────────────────────────────────────────────────────────────────

/**
 * Opens the RedactImage editor modal for the given <img> element.
 * The iframe (pixelator.html) runs on the same origin — postMessage
 * always uses `location.origin` as targetOrigin.
 *
 * @param {HTMLImageElement} imgEl
 */
function riCreateOverlay(imgEl) {
  const riOrigSrc = imgEl.src || imgEl.getAttribute('src') || '';
  if (!riOrigSrc) return;

  const ctx = riResolveCtx(riOrigSrc);

  // ── DOM structure ──────────────────────────────────────────────────────────
  const backdrop = document.createElement('div');
  backdrop.style.cssText = `
    position:fixed;inset:0;z-index:99999;
    background:rgba(0,0,0,0.72);
    display:flex;align-items:center;justify-content:center;
    font-family:Roboto,"Helvetica Neue",Arial,sans-serif;
  `;

  const card = document.createElement('div');
  card.style.cssText = `
    display:flex;flex-direction:column;
    width:92vw;max-width:1140px;height:88vh;
    background:#1E1E1E;border-radius:8px;overflow:hidden;
    box-shadow:0 8px 40px rgba(0,0,0,0.6);
  `;

  const toolbar = document.createElement('div');
  toolbar.style.cssText = `
    display:flex;align-items:center;justify-content:space-between;
    padding:0 16px;height:56px;
    background:#272727;
    border-bottom:1px solid rgba(255,255,255,0.08);
    flex-shrink:0;
  `;
  toolbar.innerHTML = `
    <span style="font-size:1rem;font-weight:500;color:rgba(255,255,255,0.87);">RedactImage</span>
    <div style="display:flex;gap:8px;align-items:center;">
      <span id="ri-status"
            style="font-size:.8rem;color:rgba(255,255,255,0.5);max-width:400px;text-align:right;white-space:pre-wrap;"></span>
      <button id="ri-save" style="
        background:rgb(170,187,17);color:#fff;border:none;
        padding:0 20px;height:36px;border-radius:4px;
        font-size:.875rem;font-weight:500;letter-spacing:.05em;text-transform:uppercase;
        cursor:pointer;opacity:.38;pointer-events:none;transition:background .15s,opacity .15s;
      ">Save</button>
      <button id="ri-close" style="
        background:transparent;color:rgba(255,255,255,0.6);
        border:1px solid rgba(255,255,255,0.18);
        padding:0 16px;height:36px;border-radius:4px;
        font-size:.875rem;cursor:pointer;transition:background .15s;
      ">✕</button>
    </div>
  `;

  const iframe = document.createElement('iframe');
  iframe.src = `${RI_PIXELATOR_URL}?src=${encodeURIComponent(riOrigSrc)}`;
  iframe.style.cssText = 'flex:1;border:none;display:block;';
  // Minimal sandbox: allow scripts + same-origin so pixelator can postMessage back.
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');

  card.appendChild(toolbar);
  card.appendChild(iframe);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  const saveBtn  = backdrop.querySelector('#ri-save');
  const closeBtn = backdrop.querySelector('#ri-close');
  const statusEl = backdrop.querySelector('#ri-status');

  // ── Helpers ────────────────────────────────────────────────────────────────
  function setStatus(msg, color = 'rgba(255,255,255,0.5)') {
    statusEl.style.color  = color;
    statusEl.textContent  = msg;
  }

  function setSaveEnabled(enabled) {
    saveBtn.style.opacity       = enabled ? '1' : '.38';
    saveBtn.style.pointerEvents = enabled ? 'auto' : 'none';
  }

  // ── Save handler ───────────────────────────────────────────────────────────
  async function handleResult(dataURL) {
    setStatus('Saving…');
    try {
      if (!ctx) throw new Error('Cannot determine project context from the current URL.');

      const blob = riDataURLtoBlob(dataURL);
      await riReplaceImage(blob, ctx);

      // 1. Re-populate the HTTP cache with the redacted image.
      await fetch(riOrigSrc, { cache: 'reload', credentials: 'include' });

      // 2. Build a cache-bust URL (timestamp query param) to force the
      //    browser to bypass its in-memory decoded-image cache for <img>
      //    elements already rendered in this page.
      const bustUrl = riOrigSrc + (riOrigSrc.includes('?') ? '&' : '?') + '_ri=' + Date.now();

      // 3. Register the mapping so the MutationObserver can re-apply it
      //    whenever Vue resets the src back to the original URL.
      RI_REDACTED.set(riOrigSrc, bustUrl);

      // 4. Apply immediately to every <img> currently showing this image.
      document.querySelectorAll('img').forEach(el => {
        if (el.src === riOrigSrc) el.src = bustUrl;
      });

      setStatus('✓ Image replaced.', '#4CAF50');
      setTimeout(closeModal, RI_CFG.SUCCESS_CLOSE_DELAY_MS);
    } catch (err) {
      console.error('[RedactImage]', err);
      setStatus(`✗ ${err.message}`, '#F44336');
      setSaveEnabled(true);
    }
  }

  // ── postMessage bridge ─────────────────────────────────────────────────────
  function onMessage(e) {
    // Only accept messages from our own iframe on the same origin.
    if (e.source !== iframe.contentWindow) return;
    if (e.origin !== location.origin)       return;

    switch (e.data?.type) {
      case 'pixelator:selection':
        setSaveEnabled(true);
        setStatus(`${e.data.count} region(s) selected`);
        break;
      case 'pixelator:result':
        handleResult(e.data.dataURL);
        break;
      default:
        break;
    }
  }
  window.addEventListener('message', onMessage);

  // ── Close / cleanup ────────────────────────────────────────────────────────
  function closeModal() {
    window.removeEventListener('message', onMessage);
    document.removeEventListener('keydown', onEsc);
    backdrop.remove();
  }

  function onEsc(e) { if (e.key === 'Escape') closeModal(); }
  document.addEventListener('keydown', onEsc);

  // ── Button wiring ──────────────────────────────────────────────────────────
  saveBtn.onmouseenter = () => { if (saveBtn.style.pointerEvents !== 'none') saveBtn.style.background = 'rgb(148,163,10)'; };
  saveBtn.onmouseleave = () => { saveBtn.style.background = 'rgb(170,187,17)'; };
  saveBtn.onclick = () => {
    setStatus('Rendering…');
    setSaveEnabled(false);
    const ext  = (ctx?.imageName || '').split('.').pop().toLowerCase();
    const mime = (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : 'image/png';
    iframe.contentWindow.postMessage({ type: 'pixelator:requestResult', mime }, location.origin);
  };

  closeBtn.onmouseenter = () => { closeBtn.style.background = 'rgba(255,255,255,0.06)'; };
  closeBtn.onmouseleave = () => { closeBtn.style.background = 'transparent'; };
  closeBtn.onclick = closeModal;
}

// ── Button injection ──────────────────────────────────────────────────────────

/**
 * Injects a "Redact" button overlay on a qualifying <img> element.
 * Idempotent: calling it more than once on the same element is a no-op.
 *
 * @param {HTMLImageElement} imgEl
 */
function riInjectButton(imgEl) {
  if (imgEl.dataset.riInjected) return;
  imgEl.dataset.riInjected = '1';

  const parent = imgEl.parentElement;
  if (!parent) return;
  if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';

  const btn = document.createElement('button');
  btn.title = 'Redact image (open pixel editor)';
  btn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"
         aria-hidden="true" style="display:block;flex-shrink:0;">
      <!-- 3×3 mosaic grid — communicates pixelation at a glance -->
      <rect x="0" y="0" width="4" height="4" opacity="1"/>
      <rect x="5" y="0" width="4" height="4" opacity=".55"/>
      <rect x="10" y="0" width="4" height="4" opacity=".8"/>
      <rect x="0" y="5" width="4" height="4" opacity=".6"/>
      <rect x="5" y="5" width="4" height="4" opacity="1"/>
      <rect x="10" y="5" width="4" height="4" opacity=".45"/>
      <rect x="0" y="10" width="4" height="4" opacity=".85"/>
      <rect x="5" y="10" width="4" height="4" opacity=".5"/>
      <rect x="10" y="10" width="4" height="4" opacity=".9"/>
    </svg>
    <span>Redact</span>
  `;
  btn.style.cssText = `
    position:absolute;top:8px;right:8px;z-index:9000;
    display:inline-flex;align-items:center;gap:6px;
    background:rgba(170,187,17,0.9);color:#fff;border:none;
    padding:0 12px 0 10px;height:32px;border-radius:4px;
    font-family:Roboto,"Helvetica Neue",Arial,sans-serif;
    font-size:.8rem;font-weight:500;letter-spacing:.05em;text-transform:uppercase;
    cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,0.4);transition:background .15s;
  `;
  btn.onmouseenter = () => { btn.style.background = 'rgba(148,163,10,0.97)'; };
  btn.onmouseleave = () => { btn.style.background = 'rgba(170,187,17,0.9)'; };
  btn.onclick = e => { e.stopPropagation(); riCreateOverlay(imgEl); };

  parent.appendChild(btn);
}

/**
 * Returns true if `el` looks like a lightbox / preview image that should
 * receive a Redact button.
 *
 * @param {Element} el
 * @returns {boolean}
 */
function riIsPreviewImage(el) {
  if (el.tagName !== 'IMG') return false;

  const src = el.src || '';
  if (!src || src === location.href) return false;

  // Walk ancestors looking for dialog/preview containers.
  let p = el.parentElement;
  for (let i = 0; i < RI_CFG.PARENT_SCAN_DEPTH && p; i++, p = p.parentElement) {
    const cls  = (p.className || '').toLowerCase();
    const role = (p.getAttribute('role') || '').toLowerCase();
    if (
      cls.includes('lightbox')  || cls.includes('v-overlay') ||
      cls.includes('v-dialog')  || cls.includes('overlay')   ||
      cls.includes('dialog')    || cls.includes('preview')   ||
      cls.includes('modal')     || cls.includes('zoom')      ||
      role === 'dialog'
    ) return true;
  }

  // Fall back to size heuristics.
  const rect = el.getBoundingClientRect();
  return (
    rect.width > RI_CFG.MIN_PREVIEW_WIDTH &&
    (el.naturalWidth > RI_CFG.MIN_NATURAL_WIDTH || rect.width > RI_CFG.MIN_LARGE_WIDTH)
  );
}

// ── DOM observer ─────────────────────────────────────────────────────────────

/**
 * Watches the DOM for:
 *   - Newly added nodes → inject Redact button on qualifying preview images.
 *   - src attribute changes on <img> elements → if Vue just reset a redacted
 *     image back to its original URL, immediately re-apply the bust URL so
 *     the redacted version stays visible without a full page reload.
 */
function riObserveDOM() {
  let scheduled = false;
  const pendingNew = new Set();  // nodes to scan for newly added subtrees
  const pendingSrc = new Set();  // <img> elements whose src attribute changed

  /**
   * If this <img> src is a known-redacted original URL, immediately swap it
   * to the bust URL so the browser never loads the stale cached original.
   * @param {Element} el
   */
  function riRestoreIfRedacted(el) {
    if (el.tagName !== 'IMG') return;
    const bustUrl = RI_REDACTED.get(el.src);
    if (bustUrl) el.src = bustUrl;
  }

  function flush() {
    scheduled = false;

    // ── Priority 1: restore redacted images ───────────────────────────────
    //
    // Vue destroys and recreates <img> nodes on every re-render (e.g. each
    // keystroke in the markdown editor). The brand-new node arrives in
    // pendingNew carrying the original src — it has never seen the bust URL.
    // We must fix this before the browser starts fetching the stale image,
    // so restoration runs first and covers the full subtree of every added
    // node, not just top-level images.
    for (const node of pendingNew) {
      if (node.nodeType !== 1) continue;
      riRestoreIfRedacted(node);
      node.querySelectorAll?.('img').forEach(riRestoreIfRedacted);
    }

    // Belt-and-suspenders: also handle the case where Vue mutates the src
    // attribute in-place rather than replacing the node entirely.
    for (const img of pendingSrc) {
      riRestoreIfRedacted(img);
    }
    pendingSrc.clear();

    // ── Priority 2: inject Redact button on new preview images ────────────
    for (const node of pendingNew) {
      if (node.nodeType !== 1) continue;
      if (riIsPreviewImage(node)) riInjectButton(node);
      node.querySelectorAll?.('img').forEach(img => {
        if (riIsPreviewImage(img)) riInjectButton(img);
      });
    }
    pendingNew.clear();
  }

  const obs = new MutationObserver(mutations => {
    for (const m of mutations) {
      if (m.type === 'childList') {
        for (const node of m.addedNodes) pendingNew.add(node);
      } else if (m.type === 'attributes' && m.attributeName === 'src' && m.target.tagName === 'IMG') {
        pendingSrc.add(m.target);
      }
    }
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  });

  obs.observe(document.body, {
    childList:       true,
    subtree:         true,
    attributes:      true,
    attributeFilter: ['src'],
  });
}

// ── Entrypoint ────────────────────────────────────────────────────────────────

export default function (_options) {
  if (document.body) riObserveDOM();
  else document.addEventListener('DOMContentLoaded', riObserveDOM);
}