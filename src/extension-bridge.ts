/**
 * Extension Bridge Server
 *
 * Acts as a CDP proxy between Playwright's connectOverCDP and the Chrome extension.
 *
 * Architecture:
 *   Playwright  <-->  Bridge Server  <-->  Chrome Extension  <-->  chrome.debugger
 *
 * The bridge server:
 * 1. Serves HTTP endpoints for CDP discovery (/json/version, /json/list)
 * 2. Accepts Playwright's browser-level CDP WebSocket connection
 * 3. Accepts the Chrome extension's WebSocket connection
 * 4. Translates between browser-level CDP (Target domain) and tab-level chrome.debugger
 */

import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

export const DEFAULT_BRIDGE_PORT = 9225;

interface ExtensionTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
}

interface Target {
  targetId: string;
  tabId: number;
  url: string;
  title: string;
}

interface Session {
  sessionId: string;
  targetId: string;
  tabId: number;
}

interface PendingCommand {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ExtensionBridge {
  private port: number;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;

  // Extension WebSocket connection
  private extensionWs: WebSocket | null = null;
  private extensionReady: boolean = false;
  private extensionReadyCallbacks: Array<() => void> = [];

  // Playwright CDP WebSocket connection
  private playwrightWs: WebSocket | null = null;

  // Target tracking (targetId -> Target)
  private targets: Map<string, Target> = new Map();
  // Reverse lookup (tabId -> targetId)
  private tabToTarget: Map<number, string> = new Map();

  // Session tracking (sessionId -> Session)
  private sessions: Map<string, Session> = new Map();

  // Pending CDP commands sent to extension, awaiting response
  private pendingCommands: Map<number, PendingCommand> = new Map();
  private nextCommandId: number = 1;

  // IDs for the CDP protocol
  private browserId: string = randomUUID();
  private browserContextId: string = randomUUID();

  constructor(port?: number) {
    this.port = port ?? DEFAULT_BRIDGE_PORT;
  }

  /**
   * Start the bridge server
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer(this.handleHttp.bind(this));

      this.wss = new WebSocketServer({ noServer: true });

      this.httpServer.on('upgrade', (request, socket, head) => {
        const url = new URL(request.url!, `http://127.0.0.1:${this.port}`);
        const pathname = url.pathname;

        this.wss!.handleUpgrade(request, socket as any, head, (ws) => {
          if (pathname === '/extension') {
            this.handleExtensionConnection(ws);
          } else if (pathname.startsWith('/devtools/browser/')) {
            this.handlePlaywrightConnection(ws);
          } else {
            ws.close(4004, 'Unknown endpoint');
          }
        });
      });

      this.httpServer.listen(this.port, '127.0.0.1', () => {
        resolve();
      });

      this.httpServer.on('error', reject);
    });
  }

  /**
   * HTTP handler for CDP discovery endpoints
   */
  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url!, `http://127.0.0.1:${this.port}`);

    // CORS headers for local development
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (url.pathname === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/Extension-Bridge',
          'Protocol-Version': '1.3',
          'User-Agent': 'Chrome',
          'V8-Version': '0.0.0',
          'WebKit-Version': '0.0.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/browser/${this.browserId}`,
        })
      );
      return;
    }

    if (url.pathname === '/json/list' || url.pathname === '/json') {
      const targetList = Array.from(this.targets.values()).map((t) => ({
        description: '',
        devtoolsFrontendUrl: '',
        id: t.targetId,
        title: t.title,
        type: 'page',
        url: t.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/page/${t.targetId}`,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(targetList));
      return;
    }

    if (url.pathname === '/json/protocol') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ domains: [] }));
      return;
    }

    // Health check
    if (url.pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          extensionConnected: this.extensionReady,
          targets: this.targets.size,
          sessions: this.sessions.size,
        })
      );
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  }

  /**
   * Handle Chrome extension WebSocket connection
   */
  private handleExtensionConnection(ws: WebSocket): void {
    // If there's already an extension connected, close the old one
    if (this.extensionWs) {
      this.extensionWs.close();
    }

    this.extensionWs = ws;
    this.extensionReady = true;

    // Notify anyone waiting for extension
    for (const cb of this.extensionReadyCallbacks) {
      cb();
    }
    this.extensionReadyCallbacks = [];

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleExtensionMessage(msg);
      } catch (e) {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      this.extensionWs = null;
      this.extensionReady = false;
      this.targets.clear();
      this.tabToTarget.clear();

      // Reject all pending commands
      for (const [id, pending] of this.pendingCommands) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Extension disconnected'));
      }
      this.pendingCommands.clear();
    });

    // Request initial tab list
    this.sendToExtension({ type: 'get_tabs' });
  }

  /**
   * Handle Playwright's CDP WebSocket connection
   */
  private handlePlaywrightConnection(ws: WebSocket): void {
    this.playwrightWs = ws;

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handlePlaywrightMessage(msg);
      } catch (e) {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      this.playwrightWs = null;
    });
  }

  /**
   * Handle CDP messages from Playwright
   */
  private async handlePlaywrightMessage(msg: any): Promise<void> {
    const { id, method, params, sessionId } = msg;

    // Session-level commands (page-level CDP)
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        this.sendToPlaywright({
          id,
          sessionId,
          error: { code: -32601, message: `Session not found: ${sessionId}` },
        });
        return;
      }

      try {
        const result = await this.sendCdpToExtension(session.tabId, method, params, sessionId);
        this.sendToPlaywright({ id, sessionId, result: result ?? {} });
      } catch (error: any) {
        this.sendToPlaywright({
          id,
          sessionId,
          error: { code: -32000, message: error.message || String(error) },
        });
      }
      return;
    }

    // Browser-level commands
    switch (method) {
      case 'Target.setDiscoverTargets': {
        this.sendToPlaywright({ id, result: {} });

        // Emit existing targets as targetCreated events
        for (const target of this.targets.values()) {
          this.sendToPlaywright({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: target.targetId,
                type: 'page',
                title: target.title,
                url: target.url,
                attached: false,
                canAccessOpener: false,
                browserContextId: this.browserContextId,
              },
            },
          });
        }
        break;
      }

      case 'Target.getTargets': {
        const targetInfos = Array.from(this.targets.values()).map((t) => ({
          targetId: t.targetId,
          type: 'page',
          title: t.title,
          url: t.url,
          attached: Array.from(this.sessions.values()).some((s) => s.targetId === t.targetId),
          canAccessOpener: false,
          browserContextId: this.browserContextId,
        }));
        this.sendToPlaywright({ id, result: { targetInfos } });
        break;
      }

      case 'Target.attachToTarget': {
        const targetId = params?.targetId;
        const target = this.targets.get(targetId);
        if (!target) {
          this.sendToPlaywright({
            id,
            error: { code: -32602, message: `Target not found: ${targetId}` },
          });
          return;
        }

        const newSessionId = `session-${randomUUID().substring(0, 8)}`;
        this.sessions.set(newSessionId, {
          sessionId: newSessionId,
          targetId: target.targetId,
          tabId: target.tabId,
        });

        // Tell extension to attach debugger to this tab
        this.sendToExtension({ type: 'attach', tabId: target.tabId });

        // Return session ID
        this.sendToPlaywright({ id, result: { sessionId: newSessionId } });

        // Emit attachedToTarget event (Playwright expects this when flatten: true)
        this.sendToPlaywright({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: newSessionId,
            targetInfo: {
              targetId: target.targetId,
              type: 'page',
              title: target.title,
              url: target.url,
              attached: true,
              canAccessOpener: false,
              browserContextId: this.browserContextId,
            },
            waitingForDebugger: false,
          },
        });
        break;
      }

      case 'Target.detachFromTarget': {
        const detachSessionId = params?.sessionId;
        const session = this.sessions.get(detachSessionId);
        if (session) {
          this.sendToExtension({ type: 'detach', tabId: session.tabId });
          this.sessions.delete(detachSessionId);
        }
        this.sendToPlaywright({ id, result: {} });
        break;
      }

      case 'Target.createTarget': {
        // Create new tab via extension
        const url = params?.url || 'about:blank';
        this.sendToExtension({ type: 'create_tab', url });

        // We need to wait for the tab_created event to get the target ID
        // For now, respond with a placeholder - Playwright will get the target
        // via targetCreated events
        const tempTargetId = `pending-${randomUUID().substring(0, 8)}`;
        this.sendToPlaywright({ id, result: { targetId: tempTargetId } });
        break;
      }

      case 'Target.closeTarget': {
        const closeTargetId = params?.targetId;
        const closeTarget = this.targets.get(closeTargetId);
        if (closeTarget) {
          this.sendToExtension({ type: 'close_tab', tabId: closeTarget.tabId });
        }
        this.sendToPlaywright({ id, result: { success: true } });
        break;
      }

      case 'Target.getBrowserContexts': {
        this.sendToPlaywright({
          id,
          result: {
            browserContextIds: [this.browserContextId],
          },
        });
        break;
      }

      case 'Target.createBrowserContext': {
        // Return existing context - extension can't create isolated contexts
        this.sendToPlaywright({
          id,
          result: {
            browserContextId: this.browserContextId,
          },
        });
        break;
      }

      case 'Browser.getVersion': {
        this.sendToPlaywright({
          id,
          result: {
            protocolVersion: '1.3',
            product: 'Chrome/Extension-Bridge',
            revision: '0',
            userAgent: 'Mozilla/5.0 Extension-Bridge',
            jsVersion: '0',
          },
        });
        break;
      }

      default: {
        // For any unrecognized browser-level command, try forwarding to the
        // first active tab's debugger (some commands like Browser.* may work)
        const firstSession = this.sessions.values().next().value;
        if (firstSession) {
          try {
            const result = await this.sendCdpToExtension(firstSession.tabId, method, params);
            this.sendToPlaywright({ id, result: result ?? {} });
          } catch {
            this.sendToPlaywright({
              id,
              error: { code: -32601, message: `Method not found: ${method}` },
            });
          }
        } else {
          this.sendToPlaywright({
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
        break;
      }
    }
  }

  /**
   * Send a CDP command to the extension and wait for the response
   */
  private sendCdpToExtension(
    tabId: number,
    method: string,
    params: any,
    sessionId?: string
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.extensionReady) {
        reject(new Error('Extension not connected'));
        return;
      }

      const cmdId = this.nextCommandId++;

      const timer = setTimeout(() => {
        this.pendingCommands.delete(cmdId);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 30000);

      this.pendingCommands.set(cmdId, { resolve, reject, timer });

      this.sendToExtension({
        type: 'cdp',
        id: cmdId,
        tabId,
        method,
        params: params || {},
        sessionId,
      });
    });
  }

  /**
   * Handle messages from the Chrome extension
   */
  private handleExtensionMessage(msg: any): void {
    switch (msg.type) {
      case 'tab_list': {
        this.targets.clear();
        this.tabToTarget.clear();

        for (const tab of msg.tabs as ExtensionTab[]) {
          const targetId = `target-${tab.id}`;
          this.targets.set(targetId, {
            targetId,
            tabId: tab.id,
            url: tab.url,
            title: tab.title,
          });
          this.tabToTarget.set(tab.id, targetId);
        }
        break;
      }

      case 'cdp_response': {
        const pending = this.pendingCommands.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCommands.delete(msg.id);
          if (msg.error) {
            pending.reject(new Error(msg.error.message || 'CDP command failed'));
          } else {
            pending.resolve(msg.result);
          }
        }
        break;
      }

      case 'cdp_event': {
        // Forward CDP events from extension to Playwright with the correct sessionId
        const targetId = this.tabToTarget.get(msg.tabId);
        if (targetId) {
          for (const session of this.sessions.values()) {
            if (session.targetId === targetId) {
              this.sendToPlaywright({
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

      case 'tab_updated': {
        const targetId = this.tabToTarget.get(msg.tabId);
        if (targetId) {
          const target = this.targets.get(targetId);
          if (target) {
            target.url = msg.url;
            target.title = msg.title;
            this.sendToPlaywright({
              method: 'Target.targetInfoChanged',
              params: {
                targetInfo: {
                  targetId: target.targetId,
                  type: 'page',
                  title: target.title,
                  url: target.url,
                  attached: true,
                  canAccessOpener: false,
                  browserContextId: this.browserContextId,
                },
              },
            });
          }
        }
        break;
      }

      case 'tab_removed': {
        const targetId = this.tabToTarget.get(msg.tabId);
        if (targetId) {
          this.targets.delete(targetId);
          this.tabToTarget.delete(msg.tabId);

          // Remove associated sessions
          for (const [sid, session] of this.sessions) {
            if (session.targetId === targetId) {
              this.sessions.delete(sid);
            }
          }

          this.sendToPlaywright({
            method: 'Target.targetDestroyed',
            params: { targetId },
          });
        }
        break;
      }

      case 'tab_created': {
        const tabId = msg.tabId;
        const targetId = `target-${tabId}`;
        this.targets.set(targetId, {
          targetId,
          tabId,
          url: msg.url || '',
          title: msg.title || '',
        });
        this.tabToTarget.set(tabId, targetId);

        // Notify Playwright of new target
        this.sendToPlaywright({
          method: 'Target.targetCreated',
          params: {
            targetInfo: {
              targetId,
              type: 'page',
              title: msg.title || '',
              url: msg.url || '',
              attached: false,
              canAccessOpener: false,
              browserContextId: this.browserContextId,
            },
          },
        });
        break;
      }

      case 'attached': {
        // Debugger attached to tab - no action needed
        break;
      }

      case 'debugger_detached': {
        const detachedTargetId = this.tabToTarget.get(msg.tabId);
        if (detachedTargetId) {
          for (const [sid, session] of this.sessions) {
            if (session.targetId === detachedTargetId) {
              this.sendToPlaywright({
                method: 'Target.detachedFromTarget',
                params: { sessionId: sid, targetId: detachedTargetId },
              });
              this.sessions.delete(sid);
            }
          }
        }
        break;
      }
    }
  }

  /**
   * Send message to Playwright's CDP WebSocket
   */
  private sendToPlaywright(msg: any): void {
    if (this.playwrightWs && this.playwrightWs.readyState === WebSocket.OPEN) {
      this.playwrightWs.send(JSON.stringify(msg));
    }
  }

  /**
   * Send message to the Chrome extension WebSocket
   */
  private sendToExtension(msg: any): void {
    if (this.extensionWs && this.extensionWs.readyState === WebSocket.OPEN) {
      this.extensionWs.send(JSON.stringify(msg));
    }
  }

  /**
   * Wait for the Chrome extension to connect
   */
  waitForExtension(timeout: number = 60000): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.extensionReady) {
        // Wait a bit for tab list to arrive
        setTimeout(resolve, 200);
        return;
      }

      const timeoutId = setTimeout(() => {
        // Remove callback from list
        const idx = this.extensionReadyCallbacks.indexOf(onReady);
        if (idx !== -1) this.extensionReadyCallbacks.splice(idx, 1);

        reject(
          new Error(
            `Chrome extension did not connect within ${timeout / 1000}s. ` +
              'Make sure the Agent Browser Bridge extension is installed and click Connect.'
          )
        );
      }, timeout);

      const onReady = () => {
        clearTimeout(timeoutId);
        // Wait for tab list
        setTimeout(resolve, 200);
      };

      this.extensionReadyCallbacks.push(onReady);
    });
  }

  /**
   * Get the bridge server port
   */
  getPort(): number {
    return this.port;
  }

  /**
   * Check if the extension is connected
   */
  isExtensionConnected(): boolean {
    return this.extensionReady;
  }

  /**
   * Stop the bridge server and clean up
   */
  async stop(): Promise<void> {
    // Reject all pending commands
    for (const [, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Bridge server stopping'));
    }
    this.pendingCommands.clear();

    if (this.extensionWs) {
      this.extensionWs.close();
      this.extensionWs = null;
    }
    if (this.playwrightWs) {
      this.playwrightWs.close();
      this.playwrightWs = null;
    }
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
    if (this.httpServer) {
      this.httpServer.close();
      this.httpServer = null;
    }

    this.extensionReady = false;
    this.targets.clear();
    this.tabToTarget.clear();
    this.sessions.clear();
  }
}
