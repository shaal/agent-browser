/**
 * Agent Browser Bridge - Chrome Extension Service Worker
 *
 * Connects to agent-browser's extension bridge server via WebSocket.
 * Uses chrome.debugger API to forward CDP commands to browser tabs.
 */

const DEFAULT_PORT = 9225;

let ws = null;
let isConnected = false;
let attachedTabs = new Map(); // tabId -> true
let port = DEFAULT_PORT;
let reconnectTimer = null;

// --- WebSocket Connection ---

function connect(targetPort) {
  if (ws && ws.readyState === WebSocket.OPEN) return;

  port = targetPort || port;

  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  } catch (e) {
    isConnected = false;
    updateBadge(false);
    return;
  }

  ws.onopen = () => {
    isConnected = true;
    updateBadge(true);
    clearReconnectTimer();
    sendTabList();
  };

  ws.onmessage = async (event) => {
    try {
      const msg = JSON.parse(event.data);
      await handleBridgeMessage(msg);
    } catch (e) {
      console.error('Failed to handle message:', e);
    }
  };

  ws.onclose = () => {
    isConnected = false;
    updateBadge(false);
    ws = null;
    // Don't auto-reconnect - let the user control this
  };

  ws.onerror = () => {
    isConnected = false;
    updateBadge(false);
  };
}

function disconnect() {
  clearReconnectTimer();
  if (ws) {
    ws.close();
    ws = null;
  }
  // Detach all debuggers
  for (const [tabId] of attachedTabs) {
    try {
      chrome.debugger.detach({ tabId });
    } catch (e) {
      // Ignore
    }
  }
  attachedTabs.clear();
  isConnected = false;
  updateBadge(false);
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

// --- Badge UI ---

function updateBadge(connected) {
  chrome.action.setBadgeText({ text: connected ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({
    color: connected ? '#4CAF50' : '#9E9E9E',
  });
}

// --- Tab Management ---

async function sendTabList() {
  try {
    const tabs = await chrome.tabs.query({});
    send({
      type: 'tab_list',
      tabs: tabs
        .filter((t) => t.url && !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://'))
        .map((t) => ({
          id: t.id,
          url: t.url || '',
          title: t.title || '',
          active: t.active,
        })),
    });
  } catch (e) {
    console.error('Failed to send tab list:', e);
  }
}

// --- Bridge Message Handling ---

async function handleBridgeMessage(msg) {
  switch (msg.type) {
    case 'cdp': {
      const { tabId, method, params, id, sessionId } = msg;
      try {
        // Ensure debugger is attached
        if (!attachedTabs.has(tabId)) {
          await chrome.debugger.attach({ tabId }, '1.3');
          attachedTabs.set(tabId, true);
        }

        const result = await new Promise((resolve, reject) => {
          chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(res);
            }
          });
        });

        send({
          type: 'cdp_response',
          id,
          sessionId,
          result: result || {},
        });
      } catch (error) {
        send({
          type: 'cdp_response',
          id,
          sessionId,
          error: { message: error.message || String(error) },
        });
      }
      break;
    }

    case 'attach': {
      const { tabId } = msg;
      try {
        if (!attachedTabs.has(tabId)) {
          await chrome.debugger.attach({ tabId }, '1.3');
          attachedTabs.set(tabId, true);
        }
        send({ type: 'attached', tabId });
      } catch (error) {
        send({ type: 'attach_error', tabId, error: error.message });
      }
      break;
    }

    case 'detach': {
      const { tabId } = msg;
      try {
        if (attachedTabs.has(tabId)) {
          await chrome.debugger.detach({ tabId });
          attachedTabs.delete(tabId);
        }
        send({ type: 'detached', tabId });
      } catch (error) {
        send({ type: 'detach_error', tabId, error: error.message });
      }
      break;
    }

    case 'create_tab': {
      try {
        const tab = await chrome.tabs.create({ url: msg.url || 'about:blank' });
        send({ type: 'tab_created', tabId: tab.id, url: tab.url, title: tab.title });
        // Also refresh tab list
        sendTabList();
      } catch (error) {
        send({ type: 'tab_create_error', error: error.message });
      }
      break;
    }

    case 'close_tab': {
      try {
        await chrome.tabs.remove(msg.tabId);
        attachedTabs.delete(msg.tabId);
        send({ type: 'tab_closed', tabId: msg.tabId });
      } catch (error) {
        send({ type: 'tab_close_error', tabId: msg.tabId, error: error.message });
      }
      break;
    }

    case 'get_tabs': {
      await sendTabList();
      break;
    }
  }
}

// --- Chrome Debugger Events ---

chrome.debugger.onEvent.addListener((source, method, params) => {
  send({
    type: 'cdp_event',
    tabId: source.tabId,
    method,
    params,
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  attachedTabs.delete(source.tabId);
  send({
    type: 'debugger_detached',
    tabId: source.tabId,
    reason,
  });
});

// --- Tab Events ---

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!isConnected) return;
  if (changeInfo.url || changeInfo.title) {
    send({
      type: 'tab_updated',
      tabId,
      url: tab.url || '',
      title: tab.title || '',
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  if (!isConnected) return;
  send({
    type: 'tab_removed',
    tabId,
  });
});

chrome.tabs.onCreated.addListener((tab) => {
  if (!isConnected) return;
  send({
    type: 'tab_created',
    tabId: tab.id,
    url: tab.url || '',
    title: tab.title || '',
  });
});

// --- Popup Communication ---

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {
    case 'connect':
      connect(msg.port || DEFAULT_PORT);
      sendResponse({ status: 'connecting' });
      break;
    case 'disconnect':
      disconnect();
      sendResponse({ status: 'disconnected' });
      break;
    case 'status':
      sendResponse({ connected: isConnected, port });
      break;
  }
  return true;
});
