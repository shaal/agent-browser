# Agent Browser Bridge - Chrome Extension

Connect `agent-browser` CLI to your existing Chrome browser session without
launching a separate browser. Zero changes to agent-browser source code required.

## How it works

```
agent-browser --cdp 9225
    ↕  (standard CDP protocol)
bridge.mjs  (local CDP proxy, port 9225)
    ↕  (WebSocket)
Chrome Extension  (chrome.debugger API)
    ↕
Your Chrome Browser
```

The bridge server emulates a Chrome DevTools Protocol endpoint. Agent-browser
connects to it via the existing `--cdp` flag and Playwright's `connectOverCDP`.
The Chrome extension uses `chrome.debugger` to forward CDP commands to your
real browser tabs.

## Setup

### 1. Install the extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode** (top right toggle)
3. Click **Load unpacked** → select this `chrome-extension/` folder

### 2. Start the bridge server

```bash
cd chrome-extension
npm install   # one-time: installs 'ws' package
node bridge.mjs
```

You should see:

```
  Agent Browser Extension Bridge
  ──────────────────────────────
  CDP endpoint:  http://127.0.0.1:9225
  Waiting for Chrome extension to connect...
```

### 3. Connect the extension

Click the **Agent Browser Bridge** extension icon in Chrome and click **Connect**.
The bridge terminal will show `✓ Chrome extension connected`.

### 4. Use agent-browser

```bash
agent-browser --cdp 9225 open https://example.com
agent-browser --cdp 9225 screenshot
agent-browser --cdp 9225 snapshot
agent-browser --cdp 9225 click "a"
```

All commands work through your existing Chrome session.

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `--port <n>` | `9225` | Bridge server port |
| `AGENT_BROWSER_EXTENSION_PORT` | `9225` | Same, via env var |

## Notes

- Chrome will show a "debugging this browser" info bar when the extension
  attaches its debugger — this is expected and required for CDP access.
- The extension only controls tabs you already have open. It filters out
  `chrome://` and `chrome-extension://` pages.
- The bridge server runs locally and only accepts connections from `127.0.0.1`.
