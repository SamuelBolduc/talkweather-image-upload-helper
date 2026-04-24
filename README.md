# TalkWeather Image Upload Helper

Chrome extension that keeps TalkWeather image uploads working during the current site issue.

The extension leaves TalkWeather's normal uploader alone while it is healthy. If an image upload fails with a server error, the image is uploaded to an anonymous image host and inserted into the post editor as an inline image.

Image hosts are tried in this order: Postimages, Catbox, then 0x0.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Select this folder: `talkweather-image-proxy`.

## Use

Use TalkWeather normally. The helper supports these image upload paths:

- Toolbar image upload.
- Paste image into the editor.
- Drag image into the editor.
- Attach files button when the selected file is an image.

If TalkWeather returns the current server error, a small toast appears while the helper uploads the image elsewhere. The image is inserted inline once an image host succeeds.

## Privacy

- Images handled by the helper are uploaded to public third-party image hosts.
- Do not use the helper for private or sensitive images.
- The extension does not collect analytics or send data anywhere except the listed image hosts when TalkWeather's normal image upload fails.

## Limitations

- Helper-inserted images are public third-party image URLs, not private TalkWeather attachments.
- Non-image files such as PDFs cannot be rescued.
- If every fallback host fails, the image is not inserted.
- When TalkWeather fixes uploads, the extension becomes inert automatically.

## Test Without Posting

Open a thread reply box, trigger an image upload, and confirm the image appears in the editor or Preview. You do not need to click **Post reply** to test the extension.
