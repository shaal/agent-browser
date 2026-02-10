#!/usr/bin/env node

/**
 * Agent Browser Extension Bridge
 *
 * Standalone CDP proxy server that bridges between:
 *   - Playwright/agent-browser (connects via --cdp flag)
 *   - The Agent Browser Bridge Chrome extension (connects via WebSocket)
 *
 * The bridge emulates a Chrome DevTools Protocol endpoint so that
 * agent-browser can connect with:  agent-browser --cdp 9225 <command>
 *
 * Usage:
 *   node bridge.mjs [--port 9225]
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";

// --- Configuration ---

const DEFAULT_PORT = 9225;
const port = getPort();

function getPort() {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) {
    const p = parseInt(process.argv[idx + 1], 10);
    if (p > 0 && p <= 65535) return p;
  }
  return parseInt(process.env.AGENT_BROWSER_EXTENSION_PORT || "", 10) || DEFAULT_PORT;
}

// --- State ---

// Extension connection
let extensionWs = null;
let extensionReady = false;

// Playwright CDP connection
let playwrightWs = null;

// Targets: targetId -> { targetId, tabId, url, title }
const targets = new Map();
// Reverse: tabId -> targetId
const tabToTarget = new Map();

// Sessions: sessionId -> { sessionId, targetId, tabId }
const sessions = new Map();

// Pending CDP commands to extension: cmdId -> { resolve, reject, timer }
const pendingCommands = new Map();
let nextCommandId = 1;

// IDs for CDP protocol
const browserId = randomUUID();
const browserContextId = randomUUID();

// --- HTTP + WebSocket Server ---

const httpServer = http.createServer(handleHttp);
const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  const pathname = url.pathname;

  wss.handleUpgrade(request, socket, head, (ws) => {
    if (pathname === "/extension") {
      handleExtensionConnection(ws);
    } else if (pathname.startsWith("/devtools/browser/")) {
      handlePlaywrightConnection(ws);
    } else {
      ws.close(4004, "Unknown endpoint");
    }
  });
});

httpServer.listen(port, "127.0.0.1", () => {
  console.log(`\n  Agent Browser Extension Bridge`);
  console.log(`  ──────────────────────────────`);
  console.log(`  CDP endpoint:  http://127.0.0.1:${port}`);
  console.log(`  Status:        http://127.0.0.1:${port}/status`);
  console.log(`\n  Waiting for Chrome extension to connect...`);
  console.log(`  Then use:  agent-browser --cdp ${port} <command>\n`);
});

// --- HTTP Handler (CDP discovery) ---

function handleHttp(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (url.pathname === "/json/version") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        Browser: "Chrome/Extension-Bridge",
        "Protocol-Version": "1.3",
        "User-Agent": "Chrome",
        "V8-Version": "0.0.0",
        "WebKit-Version": "0.0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${browserId}`,
      })
    );
    return;
  }

  if (url.pathname === "/json/list" || url.pathname === "/json") {
    const targetList = Array.from(targets.values()).map((t) => ({
      description: "",
      devtoolsFrontendUrl: "",
      id: t.targetId,
      title: t.title,
      type: "page",
      url: t.url,
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.targetId}`,
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(targetList));
    return;
  }

  if (url.pathname === "/json/protocol") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ domains: [] }));
    return;
  }

  if (url.pathname === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        extensionConnected: extensionReady,
        targets: targets.size,
        sessions: sessions.size,
      })
    );
    return;
  }

  res.writeHead(404);
  res.end("Not found");
}

// --- Extension Connection ---

function handleExtensionConnection(ws) {
  if (extensionWs) {
    extensionWs.close();
  }

  extensionWs = ws;
  extensionReady = true;
  console.log("  ✓ Chrome extension connected");

  ws.on("message", (data) => {
    try {
      handleExtensionMessage(JSON.parse(data.toString()));
    } catch (e) {
      // ignore malformed
    }
  });

  ws.on("close", () => {
    console.log("  ✗ Chrome extension disconnected");
    extensionWs = null;
    extensionReady = false;
    targets.clear();
    tabToTarget.clear();

    for (const [, pending] of pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Extension disconnected"));
    }
    pendingCommands.clear();
  });

  sendToExtension({ type: "get_tabs" });
}

// --- Playwright CDP Connection ---

function handlePlaywrightConnection(ws) {
  playwrightWs = ws;
  console.log("  ✓ CDP client connected (agent-browser / Playwright)");

  ws.on("message", (data) => {
    try {
      handlePlaywrightMessage(JSON.parse(data.toString()));
    } catch (e) {
      // ignore malformed
    }
  });

  ws.on("close", () => {
    console.log("  ✗ CDP client disconnected");
    playwrightWs = null;
  });
}

// --- CDP Message Handling (from Playwright) ---

async function handlePlaywrightMessage(msg) {
  const { id, method, params, sessionId } = msg;

  // Session-level commands → forward to extension's chrome.debugger
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (!session) {
      sendToPlaywright({
        id,
        sessionId,
        error: { code: -32601, message: `Session not found: ${sessionId}` },
      });
      return;
    }

    try {
      const result = await sendCdpToExtension(session.tabId, method, params, sessionId);
      sendToPlaywright({ id, sessionId, result: result ?? {} });
    } catch (error) {
      sendToPlaywright({
        id,
        sessionId,
        error: { code: -32000, message: error.message || String(error) },
      });
    }
    return;
  }

  // Browser-level commands
  switch (method) {
    case "Target.setDiscoverTargets": {
      sendToPlaywright({ id, result: {} });
      for (const target of targets.values()) {
        sendToPlaywright({
          method: "Target.targetCreated",
          params: {
            targetInfo: {
              targetId: target.targetId,
              type: "page",
              title: target.title,
              url: target.url,
              attached: false,
              canAccessOpener: false,
              browserContextId,
            },
          },
        });
      }
      break;
    }

    case "Target.getTargets": {
      const targetInfos = Array.from(targets.values()).map((t) => ({
        targetId: t.targetId,
        type: "page",
        title: t.title,
        url: t.url,
        attached: Array.from(sessions.values()).some((s) => s.targetId === t.targetId),
        canAccessOpener: false,
        browserContextId,
      }));
      sendToPlaywright({ id, result: { targetInfos } });
      break;
    }

    case "Target.attachToTarget": {
      const targetId = params?.targetId;
      const target = targets.get(targetId);
      if (!target) {
        sendToPlaywright({
          id,
          error: { code: -32602, message: `Target not found: ${targetId}` },
        });
        return;
      }

      const newSessionId = `session-${randomUUID().substring(0, 8)}`;
      sessions.set(newSessionId, {
        sessionId: newSessionId,
        targetId: target.targetId,
        tabId: target.tabId,
      });

      sendToExtension({ type: "attach", tabId: target.tabId });
      sendToPlaywright({ id, result: { sessionId: newSessionId } });

      sendToPlaywright({
        method: "Target.attachedToTarget",
        params: {
          sessionId: newSessionId,
          targetInfo: {
            targetId: target.targetId,
            type: "page",
            title: target.title,
            url: target.url,
            attached: true,
            canAccessOpener: false,
            browserContextId,
          },
          waitingForDebugger: false,
        },
      });
      break;
    }

    case "Target.detachFromTarget": {
      const detachSessionId = params?.sessionId;
      const session = sessions.get(detachSessionId);
      if (session) {
        sendToExtension({ type: "detach", tabId: session.tabId });
        sessions.delete(detachSessionId);
      }
      sendToPlaywright({ id, result: {} });
      break;
    }

    case "Target.createTarget": {
      sendToExtension({ type: "create_tab", url: params?.url || "about:blank" });
      const tempTargetId = `pending-${randomUUID().substring(0, 8)}`;
      sendToPlaywright({ id, result: { targetId: tempTargetId } });
      break;
    }

    case "Target.closeTarget": {
      const closeTarget = targets.get(params?.targetId);
      if (closeTarget) {
        sendToExtension({ type: "close_tab", tabId: closeTarget.tabId });
      }
      sendToPlaywright({ id, result: { success: true } });
      break;
    }

    case "Target.getBrowserContexts": {
      sendToPlaywright({ id, result: { browserContextIds: [browserContextId] } });
      break;
    }

    case "Target.createBrowserContext": {
      sendToPlaywright({ id, result: { browserContextId } });
      break;
    }

    case "Browser.getVersion": {
      sendToPlaywright({
        id,
        result: {
          protocolVersion: "1.3",
          product: "Chrome/Extension-Bridge",
          revision: "0",
          userAgent: "Mozilla/5.0 Extension-Bridge",
          jsVersion: "0",
        },
      });
      break;
    }

    default: {
      // Try forwarding unknown commands to the first active tab
      const firstSession = sessions.values().next().value;
      if (firstSession) {
        try {
          const result = await sendCdpToExtension(firstSession.tabId, method, params);
          sendToPlaywright({ id, result: result ?? {} });
        } catch {
          sendToPlaywright({
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
      } else {
        sendToPlaywright({
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
      break;
    }
  }
}

// --- CDP Command Forwarding ---

function sendCdpToExtension(tabId, method, params, sessionId) {
  return new Promise((resolve, reject) => {
    if (!extensionReady) {
      reject(new Error("Extension not connected"));
      return;
    }

    const cmdId = nextCommandId++;

    const timer = setTimeout(() => {
      pendingCommands.delete(cmdId);
      reject(new Error(`CDP command timed out: ${method}`));
    }, 30000);

    pendingCommands.set(cmdId, { resolve, reject, timer });

    sendToExtension({
      type: "cdp",
      id: cmdId,
      tabId,
      method,
      params: params || {},
      sessionId,
    });
  });
}

// --- Extension Message Handling ---

function handleExtensionMessage(msg) {
  switch (msg.type) {
    case "tab_list": {
      targets.clear();
      tabToTarget.clear();
      for (const tab of msg.tabs) {
        const targetId = `target-${tab.id}`;
        targets.set(targetId, { targetId, tabId: tab.id, url: tab.url, title: tab.title });
        tabToTarget.set(tab.id, targetId);
      }
      console.log(`  ✓ ${targets.size} tab(s) available`);
      break;
    }

    case "cdp_response": {
      const pending = pendingCommands.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingCommands.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || "CDP command failed"));
        } else {
          pending.resolve(msg.result);
        }
      }
      break;
    }

    case "cdp_event": {
      const targetId = tabToTarget.get(msg.tabId);
      if (targetId) {
        for (const session of sessions.values()) {
          if (session.targetId === targetId) {
            sendToPlaywright({
              method: msg.method,
              params: msg.params,
              sessionId: session.sessionId,
            });
            break;
          }
        }
      }
      break;
    }

    case "tab_updated": {
      const targetId = tabToTarget.get(msg.tabId);
      if (targetId) {
        const target = targets.get(targetId);
        if (target) {
          target.url = msg.url;
          target.title = msg.title;
          sendToPlaywright({
            method: "Target.targetInfoChanged",
            params: {
              targetInfo: {
                targetId: target.targetId,
                type: "page",
                title: target.title,
                url: target.url,
                attached: true,
                canAccessOpener: false,
                browserContextId,
              },
            },
          });
        }
      }
      break;
    }

    case "tab_removed": {
      const targetId = tabToTarget.get(msg.tabId);
      if (targetId) {
        targets.delete(targetId);
        tabToTarget.delete(msg.tabId);
        for (const [sid, session] of sessions) {
          if (session.targetId === targetId) sessions.delete(sid);
        }
        sendToPlaywright({ method: "Target.targetDestroyed", params: { targetId } });
      }
      break;
    }

    case "tab_created": {
      const tabId = msg.tabId;
      const targetId = `target-${tabId}`;
      targets.set(targetId, { targetId, tabId, url: msg.url || "", title: msg.title || "" });
      tabToTarget.set(tabId, targetId);
      sendToPlaywright({
        method: "Target.targetCreated",
        params: {
          targetInfo: {
            targetId,
            type: "page",
            title: msg.title || "",
            url: msg.url || "",
            attached: false,
            canAccessOpener: false,
            browserContextId,
          },
        },
      });
      break;
    }

    case "attached":
      break;

    case "debugger_detached": {
      const detachedTargetId = tabToTarget.get(msg.tabId);
      if (detachedTargetId) {
        for (const [sid, session] of sessions) {
          if (session.targetId === detachedTargetId) {
            sendToPlaywright({
              method: "Target.detachedFromTarget",
              params: { sessionId: sid, targetId: detachedTargetId },
            });
            sessions.delete(sid);
          }
        }
      }
      break;
    }
  }
}

// --- Helpers ---

function sendToPlaywright(msg) {
  if (playwrightWs && playwrightWs.readyState === WebSocket.OPEN) {
    playwrightWs.send(JSON.stringify(msg));
  }
}

function sendToExtension(msg) {
  if (extensionWs && extensionWs.readyState === WebSocket.OPEN) {
    extensionWs.send(JSON.stringify(msg));
  }
}

// --- Graceful Shutdown ---

process.on("SIGINT", () => {
  console.log("\n  Shutting down...");
  if (extensionWs) extensionWs.close();
  if (playwrightWs) playwrightWs.close();
  wss.close();
  httpServer.close();
  process.exit(0);
});
