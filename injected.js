(() => {
  if (window.__twImageUploadFallbackInstalled) return;
  window.__twImageUploadFallbackInstalled = true;

  const BAD_PATH = '/attachments/upload';
  const SOURCE_INJECTED = 'talkweather-image-proxy:injected';
  const SOURCE_CONTENT = 'talkweather-image-proxy:content';
  const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
  const FALLBACK_TTL_MS = 30 * 1000;
  const activeFallbacks = new Map();
  let nextId = 1;

  patchFetch();
  patchXhr();

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;

    const message = event.data;
    if (message?.__twSource !== SOURCE_CONTENT) return;

    if (message.__tw === 'insert-fallback-url') {
      const fallback = activeFallbacks.get(message.id);
      insertIntoFroala(message.url, message.editorIndex ?? fallback?.editorIndex, message.id);
      cleanupNativeArtifacts(message.id, { keepPreview: true });
      stopPreviewTracking(fallback);
      activeFallbacks.delete(message.id);
      return;
    }

    if (message.__tw === 'fallback-upload-failed') {
      const fallback = activeFallbacks.get(message.id);
      cleanupNativeArtifacts(message.id, { keepPreview: false });
      stopPreviewTracking(fallback);
      activeFallbacks.delete(message.id);
    }
  });

  function patchFetch() {
    const originalFetch = window.fetch;
    if (typeof originalFetch !== 'function') return;

    window.fetch = async function patchedFetch(input, init) {
      let context = null;
      try {
        context = makeFetchContext(input, init);
      } catch {}

      const response = await originalFetch.apply(this, arguments);

      try {
        if (context) handleObservedStatus(context, response.status);
      } catch {}

      return response;
    };
  }

  function patchXhr() {
    const proto = window.XMLHttpRequest?.prototype;
    if (!proto) return;

    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalAddEventListener = proto.addEventListener;
    const originalRemoveEventListener = proto.removeEventListener;
    const wrappedXhrListeners = new WeakMap();

    proto.open = function patchedOpen(method, url, ...rest) {
      this.__twUploadRequest = {
        method: String(method || 'GET').toUpperCase(),
        url: absoluteUrl(url),
      };

      return originalOpen.apply(this, [method, url, ...rest]);
    };

    proto.addEventListener = function patchedAddEventListener(type, listener, options) {
      if (isWrappableListener(listener) && shouldWrapXhrEvent(type)) {
        const wrapped = getWrappedXhrListener(listener, type, wrappedXhrListeners);

        return originalAddEventListener.call(this, type, wrapped, options);
      }

      return originalAddEventListener.apply(this, arguments);
    };

    proto.removeEventListener = function patchedRemoveEventListener(type, listener, options) {
      const wrapped = isWrappableListener(listener)
        ? getExistingWrappedXhrListener(listener, type, wrappedXhrListeners)
        : null;
      return originalRemoveEventListener.call(this, type, wrapped || listener, options);
    };

    proto.send = function patchedSend(body) {
      let context = null;
      try {
        context = makeXhrContext(this, body);
      } catch {}

      if (context) {
        this.__twUploadContext = context;
        wrapXhrPropertyHandlers(this);
      }

      return originalSend.apply(this, arguments);
    };
  }

  function shouldWrapXhrEvent(type) {
    return type === 'readystatechange' || type === 'load' || type === 'loadend';
  }

  function isWrappableListener(listener) {
    return typeof listener === 'function' || (listener !== null && typeof listener === 'object');
  }

  function getWrappedXhrListener(listener, type, wrappedXhrListeners) {
    let byType = wrappedXhrListeners.get(listener);
    if (!byType) {
      byType = new Map();
      wrappedXhrListeners.set(listener, byType);
    }

    if (byType.has(type)) return byType.get(type);

    const wrapped = function twObservedXhrListener(event) {
      try {
        maybeHandleXhrStatus(this);
      } catch {}

      if (typeof listener === 'function') {
        return listener.call(this, event);
      }

      return listener.handleEvent?.call(listener, event);
    };

    byType.set(type, wrapped);
    return wrapped;
  }

  function getExistingWrappedXhrListener(listener, type, wrappedXhrListeners) {
    return wrappedXhrListeners.get(listener)?.get(type) || null;
  }

  function wrapXhrPropertyHandlers(xhr) {
    if (xhr.__twWrappedPropertyHandlers) return;
    xhr.__twWrappedPropertyHandlers = true;

    const originalOnload = xhr.onload;
    const originalOnreadystatechange = xhr.onreadystatechange;

    xhr.onload = function twObservedOnload() {
      try {
        maybeHandleXhrStatus(xhr);
      } catch {}

      return originalOnload?.apply(this, arguments);
    };

    xhr.onreadystatechange = function twObservedOnreadystatechange() {
      try {
        maybeHandleXhrStatus(xhr);
      } catch {}

      return originalOnreadystatechange?.apply(this, arguments);
    };
  }

  function makeFetchContext(input, init = {}) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const url = request ? request.url : typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    const method = String(init?.method || request?.method || 'GET').toUpperCase();
    const body = init?.body;

    if (!isUploadRequest(url, method) || !(body instanceof FormData)) return null;

    const file = captureFileSync(body);
    const context = file ? makeContext(file, url, 'fetch') : null;
    if (context) prepareUploadUiTracking(context);
    return context;
  }

  function makeXhrContext(xhr, body) {
    const request = xhr.__twUploadRequest;
    if (!isUploadRequest(request?.url, request?.method) || !(body instanceof FormData)) return null;

    const file = captureFileSync(body);
    const context = file ? makeContext(file, request.url, 'xhr') : null;
    if (context) prepareUploadUiTracking(context);
    return context;
  }

  function makeContext(file, url, transport) {
    const name = file.name || `image-${Date.now()}.png`;
    const type = file.type || guessMimeType(name) || 'application/octet-stream';

    return {
      id: `tw-${Date.now()}-${nextId++}`,
      url: absoluteUrl(url),
      file,
      transport,
      handled: false,
      editorIndex: getActiveEditorIndex(),
      localPreviewUrl: null,
      stopPreviewTracking: null,
      previewCaptureTimers: [],
      meta: {
        name,
        type,
        size: Number(file.size || 0),
      },
    };
  }

  function captureFileSync(formData) {
    for (const key of ['upload', 'attachment', 'file', 'fileToUpload']) {
      const value = formData.get(key);
      if (value instanceof File || value instanceof Blob) return value;
    }

    return null;
  }

  function maybeHandleXhrStatus(xhr) {
    const context = xhr.__twUploadContext;
    if (!context?.file || context.handled || xhr.readyState !== 4) return;

    handleObservedStatus(context, xhr.status);
  }

  function handleObservedStatus(context, status) {
    const statusCode = Number(status || 0);
    if (context.handled) return;

    context.handled = true;

    if (statusCode < 500) {
      cleanupPreparedPreview(context);
      return;
    }

    if (!isImageMeta(context.meta)) {
      cleanupPreparedPreview(context);
      postToContent('upload-5xx-non-image', { meta: context.meta });
      return;
    }

    installXfErrorSuppression();
    activeFallbacks.set(context.id, {
      expires: Date.now() + FALLBACK_TTL_MS,
      meta: context.meta,
      editorIndex: context.editorIndex,
      localPreviewUrl: context.localPreviewUrl,
      stopPreviewTracking: context.stopPreviewTracking,
    });
    tagNativeArtifacts(context);
    scheduleFallbackPreviewActivation(context);

    if (context.meta.size > MAX_UPLOAD_BYTES) {
      postToContent('fallback-image-too-large', {
        id: context.id,
        meta: context.meta,
        editorIndex: context.editorIndex,
      });
      stopPreviewTracking(context);
      return;
    }

    blobToDataUrl(context.file)
      .then((dataUrl) => {
        postToContent('upload-failed-5xx', {
          id: context.id,
          meta: context.meta,
          editorIndex: context.editorIndex,
          dataUrl,
        });
      })
      .catch(() => {
        postToContent('fallback-local-read-failed', {
          id: context.id,
          meta: context.meta,
          editorIndex: context.editorIndex,
        });
      });
  }

  function installXfErrorSuppression() {
    if (window.__twXfSuppressionInstalled || !window.XF) return;
    window.__twXfSuppressionInstalled = true;

    if (typeof window.XF.alert === 'function') {
      const originalAlert = window.XF.alert;
      window.XF.alert = function twSuppressedAlert(message, ...rest) {
        if (shouldSuppressNativeUploadError(message)) return undefined;
        return originalAlert.apply(this, [message, ...rest]);
      };
    }

    if (typeof window.XF.defaultAjaxSuccessError === 'function') {
      const originalDefaultAjaxSuccessError = window.XF.defaultAjaxSuccessError;
      window.XF.defaultAjaxSuccessError = function twSuppressedDefaultAjaxSuccessError(data, status, xhr) {
        const message = data?.errors?.[0] || data?.error || xhr?.responseText || data;
        if (shouldSuppressNativeUploadError(message)) return undefined;
        return originalDefaultAjaxSuccessError.apply(this, arguments);
      };
    }
  }

  function shouldSuppressNativeUploadError(message) {
    pruneExpiredFallbacks();
    if (!activeFallbacks.size) return false;

    const text = String(message || '').toLowerCase();
    return (
      text.includes('server error') ||
      text.includes('oops') ||
      text.includes('try again later') ||
      text.includes('upload failed')
    );
  }

  function tagNativeArtifacts(context) {
    try {
      document.querySelectorAll('.js-attachmentFile').forEach((row) => {
        const flowFile = window.XF?.DataStore?.get(row, 'file');
        const sameFile = flowFile?.file === context.file;
        const sameMeta = flowFile?.name === context.meta.name && Number(flowFile?.size || 0) === context.meta.size;

        if (sameFile || sameMeta) {
          row.dataset.twFallbackId = context.id;
          row.classList.add('tw-fallback-managed');
        }
      });

      const editor = getEditor(context.editorIndex);
      const image = findFroalaUploadPlaceholder(editor);
      if (image) preserveFroalaPreview(context, image, { active: true });
    } catch {
      // Best-effort cleanup only; the helper upload should continue even if XF internals move.
    }
  }

  function prepareUploadUiTracking(context) {
    if (!isImageMeta(context.meta)) return;

    try {
      context.localPreviewUrl = URL.createObjectURL(context.file);
    } catch {}

    const capture = () => {
      if (context.handled) return;
      if (getFallbackPreviewElement(context.id)) return;

      const editor = getEditor(context.editorIndex) || getEditor(getActiveEditorIndex()) || window.FroalaEditor?.INSTANCES?.[0];
      const image = findFroalaUploadPlaceholder(editor);
      if (image) preserveFroalaPreview(context, image, { active: false });
    };

    capture();
    requestAnimationFrame(() => capture());
    context.previewCaptureTimers.push(setTimeout(capture, 0));
    context.previewCaptureTimers.push(setTimeout(capture, 50));
    context.previewCaptureTimers.push(setTimeout(capture, 250));
    context.previewCaptureTimers.push(setTimeout(() => {
      if (!activeFallbacks.has(context.id)) cleanupPreparedPreview(context);
    }, FALLBACK_TTL_MS));

    context.stopPreviewTracking = () => {
      context.previewCaptureTimers.forEach((timerId) => clearTimeout(timerId));
      context.previewCaptureTimers = [];
    };
  }

  function findFroalaUploadPlaceholder(editor) {
    const candidate = editor?.$el?.find?.('img.fr-uploading:not([data-tw-fallback-preview]), img.fr-error:not([data-tw-fallback-preview])').last?.();
    if (candidate?.length) return candidate[0];

    const images = document.querySelectorAll('.fr-element img.fr-uploading:not([data-tw-fallback-preview]), .fr-element img.fr-error:not([data-tw-fallback-preview])');
    return images.length ? images[images.length - 1] : null;
  }

  function preserveFroalaPreview(context, image, options = {}) {
    if (!image?.parentNode) return;

    const existing = getFallbackPreviewElement(context.id);
    if (existing) {
      if (options.active) showFallbackPreview(context, existing, image);
      return;
    }

    const preview = image.cloneNode(true);
    image.dataset.twFallbackNativeId = context.id;

    preview.removeAttribute('id');
    preview.dataset.twFallbackId = context.id;
    preview.dataset.twFallbackPreview = '1';
    preview.classList.remove('fr-uploading', 'fr-error');
    preview.classList.add('tw-fallback-preview');
    preview.setAttribute('aria-busy', 'true');
    preview.style.display = options.active ? '' : 'none';

    if (!preview.style.opacity) preview.style.opacity = '0.55';
    if (!preview.getAttribute('src') && context.localPreviewUrl) preview.setAttribute('src', context.localPreviewUrl);

    image.insertAdjacentElement('afterend', preview);

    if (options.active) showFallbackPreview(context, preview, image);
  }

  function activateFallbackPreview(context) {
    const preview = getFallbackPreviewElement(context.id);
    const editor = getEditor(context.editorIndex) || getEditor(getActiveEditorIndex()) || window.FroalaEditor?.INSTANCES?.[0];
    const image = findFroalaUploadPlaceholder(editor);

    if (preview) {
      showFallbackPreview(context, preview, image || getNativePreviewElement(context.id));
      return;
    }

    if (image) {
      preserveFroalaPreview(context, image, { active: true });
      return;
    }

    insertLocalFallbackPreview(context, editor);
  }

  function scheduleFallbackPreviewActivation(context) {
    const activateIfStillFallbackManaged = () => {
      if (!activeFallbacks.has(context.id)) return;
      activateFallbackPreview(context);
    };

    activateIfStillFallbackManaged();
    requestAnimationFrame(activateIfStillFallbackManaged);
    context.previewCaptureTimers.push(setTimeout(activateIfStillFallbackManaged, 0));
    context.previewCaptureTimers.push(setTimeout(activateIfStillFallbackManaged, 50));
    context.previewCaptureTimers.push(setTimeout(activateIfStillFallbackManaged, 150));
  }

  function showFallbackPreview(context, preview, nativeImage) {
    if (!preview) return;
    if (!preview.getAttribute('src') && context.localPreviewUrl) preview.setAttribute('src', context.localPreviewUrl);
    preview.style.display = '';
    preview.setAttribute('aria-busy', 'true');
    preview.classList.add('tw-fallback-preview');

    hideNativePreview(context.id, nativeImage || preview.previousElementSibling);
  }

  function hideNativePreview(id, nativeImage) {
    const candidates = new Set();
    if (nativeImage) candidates.add(nativeImage);

    document.querySelectorAll(`[data-tw-fallback-native-id="${cssEscape(id)}"]`).forEach((element) => candidates.add(element));
    document.querySelectorAll('.fr-element img.fr-uploading, .fr-element img.fr-error').forEach((element) => candidates.add(element));

    candidates.forEach((element) => {
      if (!element?.style || isFallbackPreview(element)) return;
      element.dataset.twFallbackNativeId = id;
      element.style.display = 'none';
    });
  }

  function insertLocalFallbackPreview(context, editor) {
    if (!context.localPreviewUrl) return;

    const html = `<img src="${escapeHtmlAttr(context.localPreviewUrl)}" class="tw-fallback-preview" data-tw-fallback-id="${escapeHtmlAttr(context.id)}" data-tw-fallback-preview="1" aria-busy="true">`;

    try {
      if (editor?.html?.insert) {
        editor.html.insert(html);
        return;
      }
    } catch {}

    document.execCommand?.('insertHTML', false, html);
  }

  function cleanupPreparedPreview(context) {
    document.querySelectorAll(`[data-tw-fallback-preview="1"][data-tw-fallback-id="${cssEscape(context.id)}"]`).forEach((element) => element.remove());

    document.querySelectorAll(`[data-tw-fallback-native-id="${cssEscape(context.id)}"]`).forEach((element) => {
      element.removeAttribute('data-tw-fallback-native-id');
      if (element.style.display === 'none') element.style.display = '';
    });

    stopPreviewTracking(context);
  }

  function stopPreviewTracking(contextOrFallback) {
    if (!contextOrFallback) return;

    try {
      contextOrFallback.stopPreviewTracking?.();
    } catch {}

    if (contextOrFallback.localPreviewUrl) {
      try {
        URL.revokeObjectURL(contextOrFallback.localPreviewUrl);
      } catch {}
      contextOrFallback.localPreviewUrl = null;
    }
  }

  function cleanupNativeArtifacts(id, options = {}) {
    if (!id) return;

    const nativeSelector = `[data-tw-fallback-native-id="${cssEscape(id)}"]`;
    document.querySelectorAll(nativeSelector).forEach((element) => element.remove());

    const selector = `[data-tw-fallback-id="${cssEscape(id)}"]`;
    document.querySelectorAll(selector).forEach((element) => {
      if (element.classList.contains('js-attachmentFile')) {
        removeAttachmentRow(element);
        return;
      }

      if (isFallbackPreview(element)) {
        if (options.keepPreview) {
          finalizeFallbackPreview(element);
        } else {
          element.remove();
        }
        return;
      }

      if (element.matches('img.fr-uploading, img.fr-error')) {
        element.remove();
        return;
      }

      element.removeAttribute('data-tw-fallback-id');
    });
  }

  function removeAttachmentRow(row) {
    const managerRoot = row.closest('[data-xf-init~="attachment-manager"]');
    const manager = managerRoot && window.XF?.Element?.getHandler?.(managerRoot, 'attachment-manager');

    try {
      if (manager?.removeFileRow) {
        manager.removeFileRow(row);
      } else {
        row.remove();
      }
    } catch {
      row.remove();
    }
  }

  function insertIntoFroala(url, editorIndex, fallbackId) {
    const editor = getEditor(editorIndex) || getEditor(getActiveEditorIndex()) || window.FroalaEditor?.INSTANCES?.[0];
    const html = `<img src="${escapeHtmlAttr(url)}">`;
    const preview = fallbackId ? getFallbackPreviewElement(fallbackId) : null;

    if (preview?.isConnected) {
      finalizeFallbackPreview(preview, url);
      if (editor) notifyFroalaContentChanged(editor);
      return;
    }

    if (!editor) {
      document.execCommand?.('insertHTML', false, html);
      return;
    }

    try {
      editor.events?.focus?.();
    } catch {}

    try {
      editor.popups?.hideAll?.();
    } catch {}

    const current = editor.image?.get?.();

    if (editor.image?.insert) {
      editor.image.insert(url, false, {}, current, null);
    } else if (editor.html?.insert) {
      editor.html.insert(html);
    } else {
      document.execCommand?.('insertHTML', false, html);
    }
  }

  function getFallbackPreviewElement(id) {
    return document.querySelector(`[data-tw-fallback-preview="1"][data-tw-fallback-id="${cssEscape(id)}"]`);
  }

  function getNativePreviewElement(id) {
    return document.querySelector(`[data-tw-fallback-native-id="${cssEscape(id)}"]`);
  }

  function isFallbackPreview(element) {
    return element?.dataset?.twFallbackPreview === '1' || element?.classList?.contains('tw-fallback-preview');
  }

  function finalizeFallbackPreview(element, url) {
    if (!element) return;
    if (url) element.setAttribute('src', url);
    element.removeAttribute('data-tw-fallback-id');
    element.removeAttribute('data-tw-fallback-preview');
    element.removeAttribute('aria-busy');
    element.classList.remove('tw-fallback-preview', 'fr-uploading', 'fr-error');
    element.style.opacity = '';
  }

  function notifyFroalaContentChanged(editor) {
    try {
      editor.events?.trigger?.('contentChanged');
    } catch {}

    try {
      editor.undo?.saveStep?.();
    } catch {}
  }

  function getEditor(index) {
    return Number.isInteger(index) && index >= 0 ? window.FroalaEditor?.INSTANCES?.[index] : null;
  }

  function getActiveEditorIndex() {
    const instances = window.FroalaEditor?.INSTANCES || [];
    const activeElement = document.activeElement;

    return instances.findIndex((instance) => {
      const element = instance?.el;
      return element && (element === activeElement || element.contains(activeElement));
    });
  }

  function pruneExpiredFallbacks() {
    const now = Date.now();
    for (const [id, fallback] of activeFallbacks) {
      if (fallback.expires < now) activeFallbacks.delete(id);
    }
  }

  function isUploadRequest(url, method) {
    if (String(method || '').toUpperCase() !== 'POST') return false;

    try {
      return new URL(url, location.href).pathname.includes(BAD_PATH);
    } catch {
      return String(url || '').includes(BAD_PATH);
    }
  }

  function isImageMeta(meta) {
    return /^image\//i.test(meta?.type || '') || /\.(?:avif|gif|jpe?g|png|webp)$/i.test(meta?.name || '');
  }

  function guessMimeType(name) {
    if (/\.gif$/i.test(name)) return 'image/gif';
    if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
    if (/\.png$/i.test(name)) return 'image/png';
    if (/\.webp$/i.test(name)) return 'image/webp';
    return '';
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('File read failed.'));
      reader.readAsDataURL(blob);
    });
  }

  function postToContent(type, payload) {
    window.postMessage(
      {
        __tw: type,
        __twSource: SOURCE_INJECTED,
        ...payload,
      },
      window.location.origin
    );
  }

  function absoluteUrl(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url || '');
    }
  }

  function cssEscape(value) {
    if (window.CSS?.escape) return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function escapeHtmlAttr(value) {
    return String(value).replace(/[&"<>]/g, (char) => ({
      '&': '&amp;',
      '"': '&quot;',
      '<': '&lt;',
      '>': '&gt;',
    }[char]));
  }
})();
