import { once } from 'node:events';
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import { LIMITS, type ClientMessage, type ServerMessage } from '@coop/protocol';

/**
 * How a dead link is told from a quiet one: after `pingAfterMs` without a word from the relay it is
 * asked, and has `pongWithinMs` to answer. A link being opened has `openWithinMs` to complete its
 * handshake: Node's WebSocket sets no limit, and over a network that swallows packets it waits forever.
 * The relay then has `welcomeWithinMs` to let it in: longer, for a large board on a slow link.
 */
export interface Liveness {
  pingAfterMs: number;
  pongWithinMs: number;
  openWithinMs: number;
  welcomeWithinMs: number;
}

/**
 * A link can die without a word: a network change or a laptop that slept leaves the socket open on
 * this side, and Node's WebSocket reports nothing until TCP gives up, minutes later or never. Until
 * then the checkout believes it is connected while its edits reach nobody. So a quiet link is asked,
 * and one that does not answer is dropped and opened again: noticed within half a minute.
 */
const LIVENESS: Liveness = { pingAfterMs: 20_000, pongWithinMs: 10_000, openWithinMs: 15_000, welcomeWithinMs: 60_000 };
/**
 * The clock went this much further than the time between two looks at the link, or back: this machine slept, or its clock was set.
 * The link is then opened again at once: it may be dead, what it said is old, and the welcome says how far the two clocks are apart.
 */
const SLEPT_MS = 20_000;

export interface RelayHandlers {
  onMessage(message: ServerMessage): void;
  /** The connection was up and is now lost: whatever we knew about peers is stale. Without a `problem` it is being opened again already. `replaced`: another daemon came with this checkout's id. */
  onDown(replaced: boolean): void;
  log(line: string): void;
}

/**
 * Why a relay refused this checkout, in fixed words: `coop status` and `coop who`
 * print it, and agents read those, so the relay's own text (any relay a cloned
 * `.coop.json` names) only goes to the daemon's log.
 */
const REFUSALS: Record<string, string> = {
  auth: 'wrong team token (it was started with one, and takes no invites)',
  unknown: 'it does not know your invite',
  removed: 'your invite was removed',
  repository: 'your invite does not open this repository',
  version: 'it speaks another protocol version (update the plugin, or the relay)',
  room: 'it did not accept the room id',
  // In this order: a daemon started between the two would read the old id (#434). git says where the file is: in a worktree or a submodule .git is not a folder (#734).
  client: `this checkout was first used with another person's invite (to use it with yours: run rm "$(git rev-parse --git-path coop/client-id)", then run coop stop, then start a new session)`,
  user: 'it did not accept the user name',
  message: 'something fails on its side, for example a full disk. Whoever runs it finds in its log what it is',
  checkouts: 'you have too many checkouts on this board (run coop stop in those not in use: each leaves the board some hours after it disconnects)',
};

const UNREACHABLE = 'cannot reach it: check its address, that it is running and its machine awake, that you are on its network or VPN, and that its port is open';
/** Said by the same second look as a TLS problem. A network that is away gives this error too. */
const NO_SUCH_HOST = 'cannot reach it: this machine does not find its host name. Check its address, and that you are on its network or VPN';
/** Trying again does not help with these: the settings or the Node.js have to change. */
export const BAD_ADDRESS = 'its address is not valid: the line you set must start with ws:// or wss://, with nothing before it';
const NO_WEBSOCKET = 'this Node.js has no WebSocket: co-op needs Node.js 22.13 or newer';
export const SECRET_IN_ADDRESS =
  'an invite was pasted as its address, which is not kept secret: put the whole line in "Your invite" (team_token) and leave the address empty';
export const SECRET_IN_REPOSITORY =
  "the address in this repository's .coop.json holds a secret, which everyone with the repository can read: take it out, and ask whoever runs the relay to remove that person and invite them again";
export const TOKEN_NOT_FOR_REPOSITORY =
  "this address comes only from the repository's .coop.json, and your team token is not sent there. If the person confirms that it is their team's relay, they set it themselves as the relay address (server_url, or COOP_SERVER)";
export const RELAY_NOT_CONFIRMED =
  "this address comes only from the repository's .coop.json, which anyone can write, so nothing is sent there. If the person confirms that it is their team's relay, they set it themselves as the relay address (server_url, or COOP_SERVER)";
export const REPOSITORY_FILE_NOT_VALID = "this repository's .coop.json is not valid JSON, or cannot be read: nothing in it counts, and coop adopt is off until it is fixed";
export const INVITE_NOT_WHOLE = "an invite is set but it is not whole: paste the entire line, ws://...#... (a team token needs the relay's address too)";
export const FILE_NOT_VALID = '~/.coop/config.json is not valid JSON, or cannot be read: it must look like { "team_token": "ws://...#...", "share_code": true }';
/** Of a note or a decision, when nothing tells whether the relay has it. Run again it goes out with the same id, which every relay takes once. */
export const NO_ANSWER = 'the relay did not answer in time, and may have done it all the same: run the same command again in a moment, nothing is done twice';
export const isFinal = (problem: string): boolean => [BAD_ADDRESS, NO_WEBSOCKET, SECRET_IN_ADDRESS, SECRET_IN_REPOSITORY, TOKEN_NOT_FOR_REPOSITORY, RELAY_NOT_CONFIRMED, REPOSITORY_FILE_NOT_VALID, INVITE_NOT_WHOLE, FILE_NOT_VALID].includes(problem);

/**
 * Why a `wss://` relay could not be reached, in fixed words for the same reason as above.
 * Node's WebSocket reports every failed handshake as a "network error", so a TLS
 * handshake of our own finds out which one it was.
 */
const UNTRUSTED =
  'its TLS certificate is not trusted on this machine (for a private certificate, set NODE_EXTRA_CA_CERTS to its file in the environment your agent starts with)';
const INCOMPLETE_CHAIN =
  "it sends its TLS certificate without the rest of the chain: whoever runs the relay has to give --tls-cert the file with the whole chain, fullchain.pem and not cert.pem (when an authority of your own signed it, set NODE_EXTRA_CA_CERTS to the authority's certificate in the environment your agent starts with)";
const TLS_PROBLEMS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: UNTRUSTED,
  SELF_SIGNED_CERT_IN_CHAIN: UNTRUSTED,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: INCOMPLETE_CHAIN,
  UNABLE_TO_GET_ISSUER_CERT: UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNTRUSTED,
  ERR_TLS_CERT_ALTNAME_INVALID: 'its TLS certificate is for another host name',
  CERT_HAS_EXPIRED: 'its TLS certificate has expired',
  CERT_NOT_YET_VALID: 'its TLS certificate is not valid yet (is the clock right?)',
  ERR_SSL_WRONG_VERSION_NUMBER: 'it does not speak TLS: its address may have to start with ws:// instead of wss://',
  ERR_SSL_PACKET_LENGTH_TOO_LONG: 'it does not speak TLS: its address may have to start with ws:// instead of wss://',
};
const SPEAKS_TLS = 'it speaks TLS: its address may have to start with wss:// instead of ws://';
const TLS_TEXTS = new Set([...Object.values(TLS_PROBLEMS), SPEAKS_TLS, NO_SUCH_HOST]);

/**
 * What a TLS handshake with a relay that could not be reached says about it, in fixed words:
 * for a `wss://` address, what went wrong with the handshake; for a `ws://` one, that the relay
 * speaks TLS; for both, that the host name is not found. Null when there is nothing to say (no relay there, or it is something else).
 */
export function tlsProblem(url: string, timeoutMs = 5000): Promise<string | null> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.resolve(null);
  }
  // A WebSocket takes https:// for wss://, and http:// for ws://.
  const secure = /^(wss|https):$/.test(target.protocol);
  if (!secure && !/^(ws|http):$/.test(target.protocol)) return Promise.resolve(null);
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
    // EAI_AGAIN is what a restricted network or a resolver that cannot answer gives: no name found either (#1105).
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN' ? NO_SUCH_HOST : secure ? (TLS_PROBLEMS[error.code ?? ''] ?? null) : null));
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
  private readonly liveness: Liveness;
  private watchdog: NodeJS.Timeout | null = null;

  constructor(url: string, hello: ClientMessage, handlers: RelayHandlers, liveness: Liveness = LIVENESS) {
    this.url = url;
    this.hello = hello;
    this.handlers = handlers;
    this.liveness = liveness;
  }

  start(): void {
    this.open();
  }

  /** Returns false when the message could not be sent (not connected). */
  send(message: ClientMessage): boolean {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return false;
    const text = JSON.stringify(message);
    // The relay would close the connection, and again after each reconnection.
    if (Buffer.byteLength(text) > LIMITS.maxMessageBytes) {
      this.handlers.log(`relay: a message (${message.t}) is too large to be sent`);
      return false;
    }
    this.socket.send(text);
    return true;
  }

  /** Settles once the relay has closed its side too, which it does after reading all that was sent; at once when not connected. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    const closed = this.connected && this.socket && once(this.socket, 'close');
    try {
      this.socket?.close();
    } catch {
      // Already gone.
    }
    await closed;
  }

  private open(): void {
    if (this.stopped) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.problem = typeof WebSocket === 'undefined' ? NO_WEBSOCKET : BAD_ADDRESS;
      this.handlers.log(`relay: cannot open ${this.url}: ${String(error)}`);
      return;
    }
    this.socket = socket;
    let opened = false;
    let refused = false;
    // When the relay last said anything; whether it has ever answered a ping (a relay from before
    // pings never does, and must not be taken for dead); when the unanswered ping went out.
    let heard = Date.now();
    let answers = false;
    let asked: number | null = null;
    let opening = setTimeout(() => {
      if (opened || this.socket !== socket) return;
      // Closing a socket that is still connecting fails it: 'error' and 'close' follow, and down() with them.
      try {
        socket.close();
      } catch {
        down();
      }
    }, this.liveness.openWithinMs);
    opening.unref?.();

    socket.addEventListener('open', () => {
      clearTimeout(opening);
      opened = true;
      opening = setTimeout(() => this.socket === socket && this.dropSilent(), this.liveness.welcomeWithinMs);
      opening.unref?.();
      socket.send(JSON.stringify(this.hello));
    });

    socket.addEventListener('message', (event) => {
      heard = Date.now();
      asked = null;
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.t === 'pong') {
        answers = true;
        return;
      }
      if (message.t === 'welcome') {
        clearTimeout(opening);
        this.connected = true;
        this.problem = null;
        this.attempts = 0;
        this.handlers.log(`relay: connected to ${this.url}`);
        let looked = Date.now();
        this.watch(socket, () => {
          if (this.socket !== socket || !this.connected) return 'gone';
          const now = Date.now();
          if (Math.abs(now - looked) >= SLEPT_MS) return 'slept';
          looked = now;
          if (asked !== null && answers && now - asked >= this.liveness.pongWithinMs) return 'dead';
          if (asked === null && now - heard >= this.liveness.pingAfterMs) {
            asked = now;
            socket.send(JSON.stringify({ t: 'ping' } satisfies ClientMessage));
          }
          return 'alive';
        });
        // The first ping goes out at once: it tells whether this relay answers them.
        asked = Date.now();
        socket.send(JSON.stringify({ t: 'ping' } satisfies ClientMessage));
      } else if (message.t === 'error') {
        if (!this.connected) {
          refused = true;
          const token = this.hello.t === 'hello' ? this.hello.token : '';
          this.problem =
            message.code === 'auth' && !token
              ? 'no invite or team token is set for it'
              : `it refused the connection: ${REFUSALS[String(message.reason)] ?? REFUSALS[String(message.code)] ?? 'for a reason of its own (in the log: git rev-parse --git-path coop/daemon.log says where it is)'}`;
        }
        this.handlers.log(`relay: refused (${message.code}): ${message.message}`);
      }
      this.handlers.onMessage(message);
    });

    const down = (silent = false, replaced = false, slept = false) => {
      clearTimeout(opening);
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.watchdog) clearInterval(this.watchdog);
      this.watchdog = null;
      const wasConnected = this.connected;
      this.connected = false;
      if (!refused && !slept) {
        if (silent) this.problem = 'it stopped answering: the network may have changed, or this machine slept';
        else if (wasConnected) this.problem = 'the connection was lost';
        else if (opened) this.problem = 'it closed the connection before letting this checkout in';
        else {
          // A TLS problem found at the last attempt stands until this one's handshake says otherwise.
          if (!TLS_TEXTS.has(this.problem ?? '')) this.problem = UNREACHABLE;
          // Out of the socket's own event dispatch, which can be deep.
          setImmediate(() => void this.explainUnreachable());
        }
      }
      if (wasConnected) {
        this.handlers.log(slept ? 'relay: this machine slept or its clock was set, opening the link again' : silent ? 'relay: no answer to a ping, dropping the link' : 'relay: connection lost');
        this.handlers.onDown(replaced);
      }
      if (slept) this.open();
      else this.retryLater(refused);
    };
    this.dropSilent = (slept) => {
      down(true, false, slept);
      try {
        socket.close();
      } catch {
        // Already closing.
      }
    };
    socket.addEventListener('close', ({ code }) => down(false, code === 4002));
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

  /** Drops the current link as dead; set for each socket by open(). */
  private dropSilent: (slept?: boolean) => void = () => {};

  /** Checks the link every so often; `check` says whether it is alive, dead, to be opened again after a sleep, or already gone. */
  private watch(socket: WebSocket, check: () => 'alive' | 'dead' | 'slept' | 'gone'): void {
    if (this.watchdog) clearInterval(this.watchdog);
    const every = Math.max(50, Math.min(this.liveness.pingAfterMs, this.liveness.pongWithinMs) / 4);
    this.watchdog = setInterval(() => {
      const state = check();
      if ((state === 'dead' || state === 'slept') && this.socket === socket) this.dropSilent(state === 'slept');
      else if (state === 'gone' && this.watchdog) {
        clearInterval(this.watchdog);
        this.watchdog = null;
      }
    }, every);
    this.watchdog.unref?.();
  }

  /** Replaces "cannot reach it" with the TLS problem behind it, when there is one. */
  private async explainUnreachable(): Promise<void> {
    const problem = await tlsProblem(this.url);
    // Meanwhile the link may have come up, or a newer attempt may have been refused: that answer stands.
    if (this.stopped || this.connected || !(this.problem === UNREACHABLE || TLS_TEXTS.has(this.problem ?? ''))) return;
    if (problem && problem !== this.problem) this.handlers.log(`relay: ${problem}`);
    this.problem = problem ?? UNREACHABLE;
  }

  private retryLater(refused: boolean): void {
    if (this.stopped || this.timer) return;
    // Refused, it waits for a person to change something. A relay that is away, or a network, can be back at any moment.
    const delay = Math.min(refused ? 30_000 : 8_000, 500 * 2 ** Math.min(this.attempts++, 6));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.open();
    }, delay);
  }
}
