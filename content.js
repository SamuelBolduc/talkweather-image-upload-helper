(() => {
  const SOURCE_INJECTED = 'talkweather-image-proxy:injected';
  const SOURCE_CONTENT = 'talkweather-image-proxy:content';
  const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
  const BACKGROUND_UPLOAD_TIMEOUT_MS = 180 * 1000;

  injectMainWorldScript();

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;

    const message = event.data;
    if (message?.__twSource !== SOURCE_INJECTED) return;

    switch (message.__tw) {
      case 'upload-failed-5xx':
        void handleFallbackUpload(message);
        break;
      case 'fallback-local-read-failed':
        handleLocalReadFailed(message);
        break;
      case 'fallback-image-too-large':
        handleImageTooLarge(message);
        break;
      case 'upload-5xx-non-image':
        showTemporaryToast(
          `TalkWeather attachments are not working right now. Image files can still be inserted; ${message.meta?.name || 'this file'} cannot.`,
          'error',
          7000
        );
        break;
      default:
        break;
    }
  });

  async function handleFallbackUpload(message) {
    const id = message.id;
    const meta = message.meta || {};
    const toast = showToast(id, `Uploading ${shortName(meta.name || 'image')}...`, 'loading');

    try {
      if (Number(meta.size || 0) > MAX_UPLOAD_BYTES) {
        throw new Error(`Image is larger than the ${formatBytes(MAX_UPLOAD_BYTES)} fallback limit.`);
      }

      toast.update(`Sending ${shortName(meta.name || 'image')} to image host...`, 'loading');

      const response = await sendRuntimeMessageWithTimeout({
        type: 'tw-upload-image',
        id,
        meta,
        dataUrl: message.dataUrl,
      }, BACKGROUND_UPLOAD_TIMEOUT_MS);

      if (!response?.ok) {
        const detail = Array.isArray(response?.details) && response.details.length
          ? ` ${response.details.join(' | ')}`
          : '';
        throw new Error(`${response?.error || 'All fallback hosts failed.'}${detail}`.trim());
      }

      postToInjected('insert-fallback-url', {
        id,
        url: response.url,
        editorIndex: message.editorIndex,
      });

      toast.update(`Inserted image via ${response.host}.`, 'success');
      toast.hideAfter(3500);
    } catch (error) {
      postToInjected('fallback-upload-failed', { id });
      toast.update(`Image helper upload failed: ${error?.message || 'unknown error'}`, 'error');
      toast.hideAfter(9000);
    }
  }

  function sendRuntimeMessageWithTimeout(message, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Image helper did not respond within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);

      chrome.runtime.sendMessage(message, (response) => {
        clearTimeout(timeoutId);

        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }

        resolve(response);
      });
    });
  }

  function handleLocalReadFailed(message) {
    postToInjected('fallback-upload-failed', { id: message.id });
    showTemporaryToast(
      `Could not read ${shortName(message.meta?.name || 'the selected image')} for image helper upload.`,
      'error',
      8000
    );
  }

  function handleImageTooLarge(message) {
    postToInjected('fallback-upload-failed', { id: message.id });
    showTemporaryToast(
      `${shortName(message.meta?.name || 'Image')} is larger than the ${formatBytes(MAX_UPLOAD_BYTES)} helper limit.`,
      'error',
      8000
    );
  }

  function injectMainWorldScript() {
    if (document.documentElement?.dataset.twImageFallbackInjected) return;
    document.documentElement.dataset.twImageFallbackInjected = '1';

    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('injected.js');
    script.onload = () => script.remove();
    script.onerror = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  function postToInjected(type, payload) {
    window.postMessage(
      {
        __tw: type,
        __twSource: SOURCE_CONTENT,
        ...payload,
      },
      window.location.origin
    );
  }

  function showTemporaryToast(text, state, durationMs) {
    const toast = showToast(`tw-info-${Date.now()}-${Math.random().toString(36).slice(2)}`, text, state);
    toast.hideAfter(durationMs);
    return toast;
  }

  function showToast(id, text, state) {
    const stack = getToastStack();
    let element = stack.querySelector(`[data-tw-toast-id="${cssEscape(id)}"]`);

    if (!element) {
      element = document.createElement('div');
      element.className = 'tw-img-toast';
      element.dataset.twToastId = id;
      element.setAttribute('role', 'status');
      element.setAttribute('aria-live', 'polite');
      stack.appendChild(element);
    }

    let timeoutId = null;

    const api = {
      update(nextText, nextState) {
        if (timeoutId) clearTimeout(timeoutId);
        element.className = `tw-img-toast is-${nextState}`;
        element.textContent = nextText;
      },
      hide() {
        if (timeoutId) clearTimeout(timeoutId);
        element.remove();
        if (!stack.children.length) stack.remove();
      },
      hideAfter(ms) {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => api.hide(), ms);
      },
    };

    api.update(text, state);
    return api;
  }

  function getToastStack() {
    let stack = document.querySelector('#tw-img-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'tw-img-toast-stack';
      (document.body || document.documentElement).appendChild(stack);
    }
    return stack;
  }

  function cssEscape(value) {
    if (window.CSS?.escape) return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function shortName(name) {
    const text = String(name || 'image');
    return text.length > 42 ? `${text.slice(0, 19)}...${text.slice(-18)}` : text;
  }

  function formatBytes(bytes) {
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`;
  }
})();
