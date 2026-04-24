const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 45 * 1000;

const HOSTS = [
  { name: 'Postimages', upload: uploadPostimg },
  { name: 'Catbox', upload: uploadCatbox },
  { name: '0x0', upload: uploadZeroXZero },
];

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'tw-upload-image') return false;

  uploadImage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || 'Image helper upload failed.' });
    });

  return true;
});

async function uploadImage(message) {
  const meta = message.meta || {};
  const reportedSize = Number(meta.size || 0);

  if (reportedSize > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      error: `Image is larger than the ${formatBytes(MAX_UPLOAD_BYTES)} fallback limit.`,
    };
  }

  const blob = await dataUrlToBlob(message.dataUrl);
  if (blob.size > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      error: `Image is larger than the ${formatBytes(MAX_UPLOAD_BYTES)} fallback limit.`,
    };
  }

  const filename = normalizeFilename(meta.name || `image-${Date.now()}.${extensionForType(blob.type)}`);
  const errors = [];

  for (const host of HOSTS) {
    try {
      const url = await host.upload(blob, filename);
      if (isHttpUrl(url)) {
        return { ok: true, host: host.name, url };
      }
      errors.push(`${host.name}: no usable image URL returned`);
    } catch (error) {
      errors.push(`${host.name}: ${error?.message || String(error)}`);
    }
  }

  return {
    ok: false,
    error: 'All fallback image hosts failed.',
    details: errors,
  };
}

async function uploadPostimg(blob, filename) {
  const formData = new FormData();
  formData.append('upload', blob, filename);
  formData.append('optsize', '0');
  formData.append('expire', '0');
  formData.append('session', randomSessionId());

  const response = await fetchWithTimeout('https://api.postimage.org/1/upload', {
    method: 'POST',
    body: formData,
  });

  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);

  const directJsonUrl = parseJson(text, (json) => {
    const candidates = [json?.image?.url, json?.data?.image?.url, json?.data?.url, json?.url];
    return candidates.find(isLikelyDirectImageUrl) || findFirstUrl(json, isLikelyDirectImageUrl);
  });

  const url = directJsonUrl || findFirstUrl(text, isLikelyDirectImageUrl);
  if (!url) throw new Error('No direct image URL in response.');

  return url;
}

async function uploadCatbox(blob, filename) {
  const formData = new FormData();
  formData.append('reqtype', 'fileupload');
  formData.append('fileToUpload', blob, filename);

  const response = await fetchWithTimeout('https://catbox.moe/user/api.php', {
    method: 'POST',
    body: formData,
  });

  const text = (await response.text()).trim();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  if (!isHttpUrl(text)) throw new Error(`Bad response: ${text.slice(0, 160)}`);

  return text;
}

async function uploadZeroXZero(blob, filename) {
  const formData = new FormData();
  formData.append('file', blob, filename);

  const response = await fetchWithTimeout('https://0x0.st', {
    method: 'POST',
    body: formData,
  });

  const text = (await response.text()).trim();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  if (!isHttpUrl(text)) throw new Error(`Bad response: ${text.slice(0, 160)}`);

  return text;
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Timed out.');
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error('Invalid image data.');

  const contentType = match[1] || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const payload = match[3] || '';
  const binary = isBase64 ? atob(payload) : decodeURIComponent(payload);
  const chunks = [];

  for (let offset = 0; offset < binary.length; offset += 8192) {
    const slice = binary.slice(offset, offset + 8192);
    const bytes = new Uint8Array(slice.length);
    for (let i = 0; i < slice.length; i += 1) {
      bytes[i] = slice.charCodeAt(i);
    }
    chunks.push(bytes);
  }

  return new Blob(chunks, { type: contentType });
}

function parseJson(text, select) {
  try {
    return select(JSON.parse(text));
  } catch {
    return null;
  }
}

function findFirstUrl(value, predicate) {
  if (typeof value === 'string') {
    const matches = value.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
    return matches.find(predicate) || null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstUrl(item, predicate);
      if (found) return found;
    }
    return null;
  }

  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) {
      const found = findFirstUrl(item, predicate);
      if (found) return found;
    }
  }

  return null;
}

function isLikelyDirectImageUrl(url) {
  return /^https:\/\/i\.postimg\.cc\//i.test(url) || /\.(?:avif|gif|jpe?g|png|webp)(?:[?#].*)?$/i.test(url);
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

function normalizeFilename(name) {
  const cleaned = String(name || '')
    .replace(/[\\/\0\r\n]/g, '_')
    .trim()
    .slice(0, 160);

  return cleaned || `image-${Date.now()}.png`;
}

function extensionForType(type) {
  switch (type) {
    case 'image/gif':
      return 'gif';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/png':
    default:
      return 'png';
  }
}

function randomSessionId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatBytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`;
}
