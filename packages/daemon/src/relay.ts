import { isIP } from 'node:net';
import { connect } from 'node:tls';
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

const UNREACHABLE = 'cannot reach it';

/**
 * Why a `wss://` relay could not be reached, in fixed words for the same reason as above.
 * Node's WebSocket reports every failed handshake as a "network error", so a TLS
 * handshake of our own finds out which one it was.
 */
const UNTRUSTED =
  'its TLS certificate is not trusted on this machine (for a private certificate, set NODE_EXTRA_CA_CERTS to its file in the environment Claude Code starts with)';
const TLS_PROBLEMS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: UNTRUSTED,
  SELF_SIGNED_CERT_IN_CHAIN: UNTRUSTED,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT: UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNTRUSTED,
  ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate is for another host name',
  CERT_HAS_EXPIRED: 'its TLS certificate has expired',
  CERT_NOT_YET_VALID: 'its TLS certificate is not valid yet (is the clock right?)',
  ERR_SSL_WRONG_VERSION_NUMBER: 'it does not speak TLS: should the address start with ws:// instead of wss://?',
  ERR_SSL_PACKET_LENGTH_TOO_LONG: 'it does not speak TLS: should the address start with ws:// instead of wss://?',
};
const SPEAKS_TLS = 'it speaks TLS: should the address start with wss:// instead of ws://?';
const TLS_TEXTS = new Set([...Object.values(TLS_PROBLEMS), SPEAKS_TLS]);

/**
 * What a TLS handshake with a relay that could not be reached says about it, in fixed words:
 * for a `wss://` address, what went wrong with the handshake; for a `ws://` one, that the relay
 * speaks TLS. Null when there is nothing to say (no relay there, or it is something else).
 */
export function tlsProblem(url: string, timeoutMs = 5000): Promise<string | null> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.resolve(null);
  }
  const secure = target.protocol === 'wss:';
  if (!secure && target.protocol !== 'ws:') return Promise.resolve(null);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const port = Number(target.port || (secure ? 443 : 80));
  return new Promise((resolve) => {
    const socket = connect({
      host,
      port,
      // A server name is sent for a host name only: TLS does not allow an IP address there.
      servername: isIP(host) ? undefined : host,
      ALPNProtocols: ['http/1.1'],
      // Behind a ws:// address the question is only whether it speaks TLS at all.
      rejectUnauthorized: secure,
    });
    const done = (problem: string | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(problem);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.once('secureConnect', () => done(secure ? null : SPEAKS_TLS));
    socket.once('error', (error: NodeJS.ErrnoException) => done(secure ? (TLS_PROBLEMS[error.code ?? ''] ?? null) : null));
  });
}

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
      if (!refused) {
        if (wasConnected) this.problem = 'the connection was lost';
        else if (opened) this.problem = 'it closed the connection before letting this checkout in';
        else {
          // A TLS problem found at the last attempt stands until this one's handshake says otherwise.
          if (!TLS_TEXTS.has(this.problem ?? '')) this.problem = UNREACHABLE;
          // Out of the socket's own event dispatch, which can be deep.
          setImmediate(() => void this.explainUnreachable());
        }
      }
      if (wasConnected) {
        this.handlers.log('relay: connection lost');
        this.handlers.onDown();
      }
      this.retryLater();
    };
    socket.addEventListener('close', down);
    let closing = false;
    socket.addEventListener('error', () => {
      // Closing a socket that failed to connect fires 'error' again: close it once.
      if (!closing) {
        closing = true;
        try {
          socket.close();
        } catch {
          // Never opened.
        }
      }
      down();
    });
  }

  /** Replaces "cannot reach it" with the TLS problem behind it, when there is one. */
  private async explainUnreachable(): Promise<void> {
    const problem = await tlsProblem(this.url);
    // Meanwhile the link may have come up, or a newer attempt may have been refused: that answer stands.
    if (this.stopped || this.connected || !(this.problem === UNREACHABLE || TLS_TEXTS.has(this.problem ?? ''))) return;
    if (problem && problem !== this.problem) this.handlers.log(`relay: ${problem}`);
    this.problem = problem ?? UNREACHABLE;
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
