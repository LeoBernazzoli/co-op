import type { ClientMessage, ServerMessage } from '@coop/protocol';

export interface RelayHandlers {
  onMessage(message: ServerMessage): void;
  /** The connection was up and is now lost: whatever we knew about peers is stale. */
  onDown(): void;
  log(line: string): void;
}

/**
 * Why a relay refused this checkout, in fixed words: `coop status` and `coop who`
 * print it, and agents read those, so the relay's own text (any relay a cloned
 * `.coop.json` names) only goes to the daemon's log.
 */
const REFUSALS: Record<string, string> = {
  auth: 'wrong team token',
  version: 'it speaks another protocol version (update the plugin, or the relay)',
  room: 'it did not accept the room id',
  client: 'it did not accept the checkout id',
  user: 'it did not accept the user name',
};

/** WebSocket link to the team's relay, reconnecting forever with backoff. Uses Node's built-in client. */
export class Relay {
  connected = false;
  /** While not connected: why, when known ("it refused the connection: wrong team token"). */
  problem: string | null = null;
  private readonly url: string;
  private readonly hello: ClientMessage;
  private readonly handlers: RelayHandlers;
  private socket: WebSocket | null = null;
  private attempts = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(url: string, hello: ClientMessage, handlers: RelayHandlers) {
    this.url = url;
    this.hello = hello;
    this.handlers = handlers;
  }

  start(): void {
    this.open();
  }

  /** Returns false when the message could not be sent (not connected). */
  send(message: ClientMessage): boolean {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    try {
      this.socket?.close();
    } catch {
      // Already gone.
    }
  }

  private open(): void {
    if (this.stopped) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.handlers.log(`relay: bad url ${this.url}: ${String(error)}`);
      return;
    }
    this.socket = socket;
    let opened = false;
    let refused = false;

    socket.addEventListener('open', () => {
      opened = true;
      socket.send(JSON.stringify(this.hello));
    });

    socket.addEventListener('message', (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.t === 'welcome') {
        this.connected = true;
        this.problem = null;
        this.attempts = 0;
        this.handlers.log(`relay: connected to ${this.url}`);
      } else if (message.t === 'error') {
        if (!this.connected) {
          refused = true;
          const token = this.hello.t === 'hello' ? this.hello.token : '';
          this.problem =
            message.code === 'auth' && !token
              ? 'no team token is set'
              : `it refused the connection: ${REFUSALS[String(message.code)] ?? 'for a reason of its own (in .git/coop/daemon.log)'}`;
        }
        this.handlers.log(`relay: refused (${message.code}): ${message.message}`);
      }
      this.handlers.onMessage(message);
    });

    const down = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasConnected = this.connected;
      this.connected = false;
      if (!refused) this.problem = wasConnected ? 'the connection was lost' : opened ? 'it closed the connection before letting this checkout in' : 'cannot reach it';
      if (wasConnected) {
        this.handlers.log('relay: connection lost');
        this.handlers.onDown();
      }
      this.retryLater();
    };
    socket.addEventListener('close', down);
    socket.addEventListener('error', () => {
      try {
        socket.close();
      } catch {
        // Never opened.
      }
      down();
    });
  }

  private retryLater(): void {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.attempts++, 6));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.open();
    }, delay);
  }
}
