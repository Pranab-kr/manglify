# <img src="apps/web/public/icon/48.png" width="36" height="36" alt=""> Manglify

Read Japanese manga, Korean manhwa and Chinese manhua in English. Manglify puts translations inside speech bubbles. Compare the original, adjust the lettering and export your own copy.

[Quick start](#quick-start) · [Translation](#set-up-translation) · [Chrome extension](#chrome-extension) · [Troubleshooting](#troubleshooting) · [Tests](#run-the-tests)

| What you want to do | Where to start | What you need |
| --- | --- | --- |
| Read a chapter from your computer | **Reader** | The web app |
| Add your own English text and export a copy | **Studio** | The web app |
| Translate local pages automatically | **Reader** or **Studio** | The web app, text scanner and a translator |
| Translate on a manga site | **Chrome extension** | The extension, text scanner and a translator |

## Quick start

Install **Node.js 24+** and **pnpm 12.21.0**. If you already have the project, open its folder in a terminal and skip the first two commands.

```sh
git clone https://github.com/Pranab-kr/manglify.git
cd manglify
pnpm install --frozen-lockfile
pnpm --filter @manglify/shared build
pnpm --filter @manglify/web dev
```

Open [Manglify](http://127.0.0.1:3000) and keep the terminal running. Click **Choose files** or **Open folder**, then **Open in Reader**.

**Try it without an API key.** Pick a [Japanese page](experiments/feasibility/fixtures/images/ja_page.png), [Korean strip](experiments/feasibility/fixtures/images/ko_strip.png), [Simplified Chinese page](experiments/feasibility/fixtures/images/zhs_page.png) or [Traditional Chinese page](experiments/feasibility/fixtures/images/zht_page.png) from `experiments/feasibility/fixtures/images`.

- **Files** · PNG, JPG, WebP, AVIF, folders and CBZ/ZIP archives. Extract CBR/RAR first.
- **Layouts** · Choose **Single**, **Spread** for right-to-left pairs, or **Strip** for continuous scrolling.
- **Navigation** · Use the left and right arrow keys to turn pages. Scroll inside the artwork to keep the controls visible.

Next time, just run `pnpm --filter @manglify/web dev` from the project folder. Press **Ctrl+C** to stop it.

## Set up translation

The **scanner** reads text from the image. The **translator** turns that text into English. You can run both on your computer.

### 1. Start the text scanner

Install **Python 3.11** and **uv**. In a second terminal, run these commands once from the project folder to install the scanner and download its five models.

```sh
uv sync --project services/ai-worker --locked
uv run --directory services/ai-worker python -m app.prepare
```

For automatic translation, start the scanner and leave it running.

```sh
uv run --directory services/ai-worker uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

The [health check](http://127.0.0.1:8000/health) should list the device and languages. In **Settings → Local Text Scanner (OCR)**, confirm `http://127.0.0.1:8000` and click **Save & Check**.

### 2. Choose a translator

| Option | Setup |
| --- | --- |
| Ollama | Start Ollama, choose **Ollama (Local)** at `http://localhost:11434/v1` and select an installed model with **Load Models**. |
| LM Studio | Load a model, start its local server and select **LM Studio (Local)**. Check the server address and model name. |
| Cloud provider | Under **Advanced settings → Network Access**, choose **Online**. Select a provider such as OpenAI, OpenRouter, DeepSeek or Gemini, then enter the model and API key in Settings. |
| Chrome translator | Extension only. If available, select a language and run the sample test. Download the language pack if prompted. No key needed. |

For a local or cloud provider, review the destination and click **Save & Test Connection**. Cloud providers may charge for requests.

### 3. Translate and review

In **Reader**, try **Translate page** before **Translate all**. Press **C** to compare with the original. For consistent names, add preferred spellings to **Glossaries** and translate again.

## Edit and export in Studio

1. To correct a bubble, click it, edit the line and choose **Save English text**. To add a bubble, choose **Select text** and drag around the words.
2. Drag the box to move it or pull a corner to resize. With **Place box**, use arrows to move and **Shift + arrows** to resize.
3. Choose **Translate selection** or type an English line. Review it, click **Add to page** and use **Adjust area** to reposition it later.
4. Export a separate copy with **Export page** (PNG or WebP) or **Export CBZ** (whole chapter).

After a refresh, reopen the same files in the same browser profile to restore saved edits. Keep the original files.

## Chrome extension

Follow [Quick start](#quick-start) through the shared build, then run the command below. The extension works independently of the web app.

```sh
pnpm --filter @manglify/extension build:chrome
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `apps/extension/.output/chrome-mv3` inside the project.
3. Pin Manglify. Open its **Settings** and connect the [scanner and translator](#set-up-translation). The extension and web app save settings separately.
4. On a manga site, click **Translate chapter**. For a smaller area, open the floating controls, choose **Select Region**, adjust the box and click **Translate**.

After rebuilding, click **Reload** on the extension and refresh any open manga tabs.

## What gets shared

Opening a local chapter for reading keeps the files in your browser. When you translate, the scanner receives the selected page or crop. The text provider receives dialogue, relevant glossary terms and reading context. Direct vision requires separate permission to send images.

Keep **Local only** enabled to use services on this computer. Enter keys in Settings and keep them out of project files. Use **Privacy** to clear saved translations, edits, history or credentials.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Scanner shows offline | Check that the scanner terminal is running and the [health check](http://127.0.0.1:8000/health) opens. If models are missing, rerun the [scanner setup commands](#set-up-translation). |
| No models appear | Start the local model server, confirm its address and click **Load Models** again. |
| A cloud connection is blocked | Check **Network Access** and review the destination before granting permission. |
| The extension can’t see images | Some sites host images on another domain. Review the domain in the popup before choosing **Allow Images & Translate**. |
| A long page reads in the wrong order | Choose **Strip** and set **Options → Order** to **Vertical Strip**. |

## Run the tests

Run `pnpm test` for unit tests. The browser tests below use synthetic pages and simulated translation services.

```sh
pnpm --filter @manglify/web exec playwright install chromium
pnpm build
pnpm --filter @manglify/web test:e2e
pnpm --filter @manglify/extension test:e2e
```

For more detail, see [self-hosting](docs/SELF_HOSTING.md), [privacy](docs/PRIVACY.md), [testing](docs/TESTING.md) and the [roadmap](PLAN.md).
