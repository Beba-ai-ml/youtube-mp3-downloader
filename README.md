# YouTube → MP3 Downloader

Browser-based YouTube to MP3 downloader. 100% client-side. No backend, no tracking, no installation.

![Screenshot](assets/screenshot.png)

---

> **⚠️ Disclaimer:** **Use only for content you have the right to download** (e.g., your own uploads, Creative Commons, public domain). YouTube's Terms of Service apply. You are responsible for copyright compliance. **This tool does not bypass any DRM.**

---

## Features

- **100% client-side** — runs entirely in your browser, nothing passes through any server I control
- **Dark mode** UI with Inter font
- **Keyboard shortcuts** — `Space` pause/resume, `S` skip, `R` retry failed
- **MP3 extraction** — 128 / 256 / 320 kbps bitrate picker
- **Batch CSV upload** — drag-and-drop a CSV of YouTube URLs and queue them up
- **Mobile-responsive** layout
- **Smart queue** — auto-retry on failure, duplicate detection, persistent across reloads (localStorage)
- **Rate limiter** — token-bucket throttle (1–10 downloads/min, slider-adjustable)
- **Folder picker** — File System Access API on Chromium browsers, standard download fallback elsewhere

## How it works

This app is a thin frontend over the **[cobalt.tools](https://cobalt.tools)** public API. When you queue a URL:

1. The app loads a working public cobalt instance (with automatic failover across known mirrors).
2. It solves a **Cloudflare Turnstile** challenge in your browser (no captcha for you in most cases — `interaction-only` mode).
3. It exchanges the Turnstile token for a short-lived **JWT** issued by the cobalt instance.
4. The JWT is used to POST your YouTube URL to cobalt, which returns a direct stream URL.
5. The browser fetches the stream and saves it locally — either via the File System Access API into your chosen folder, or via a regular browser download.

**Credit:** all the heavy lifting (extraction, transcoding, format negotiation) is done by [cobalt](https://github.com/imputnet/cobalt) — an excellent open-source media downloader by [imputnet](https://github.com/imputnet). This app just talks to their public API the same way the official cobalt webapp does.

> **Note:** if cobalt changes their auth scheme (Turnstile sitekey, JWT format, instance discovery), this app may need updates to keep working. The instance list in `app.js` is intentionally easy to edit.

## Quick Start

```bash
git clone https://github.com/Beba-ai-ml/youtube-mp3-downloader.git
cd youtube-mp3-downloader
python3 -m http.server 8080
# open http://localhost:8080
```

Or just open `index.html` directly in your browser — most things work, but the folder picker (File System Access API) needs `http://` to function, so the server is recommended.

No install, no build, no dependencies.

## Tech stack

- Vanilla JavaScript (ES6+) — no React, no Vue, no framework
- Plain CSS (custom dark theme, Inter from Google Fonts)
- No bundler, no transpiler, no `package.json`
- APIs used: `fetch`, `crypto.randomUUID`, `localStorage`, `File System Access API`, Cloudflare Turnstile widget

## File layout

```
youtube-mp3-downloader/
├── index.html    Main page layout
├── style.css     Dark mode styles
├── app.js        All application logic (CSV parser, rate limiter, cobalt client, queue engine)
└── README.md     You are here
```

## License

MIT — see [LICENSE](LICENSE).

The disclaimer at the top of this README applies regardless of the license. The license covers the **code**; it does not grant you any right to download copyrighted content you don't own.
