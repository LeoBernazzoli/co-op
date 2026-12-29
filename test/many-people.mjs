// What many-people.test.mjs and many-people-late.test.mjs share: two files, so that no CI machine waits for all of it.
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

export const TOKEN = 'many-token';
export const FILE = 'src/list.ts';
export const START = `export const list = [\n${Array.from({ length: 50 }, (_, i) => `  row${i},\n`).join('')}]\n`;
export const told = async (alice, options) => JSON.stringify((await alice.hook('PostToolUse', options)).json) ?? '';

/** Alice's real checkout, and teammates who answer for theirs: each changed its files an hour ago, so that only a trial merge can tell. */
export async function setup(t, files, env = {}) {
  const world = await makeWorld(files, ['alice']);
  const relay = await startRelay(world.dir, TOKEN);
  const alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true', ...env });
  const links = [];
  t.after(async () => {
    for (const link of links) link.stop();
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  const room = roomFor(await repoKey(alice.clone));
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  await alice.hook('SessionStart');
  /** `answer`: what their checkout replies to a request for code instead of its version, null for never, or a function of the request that says so, at once or later. */
  const teammate = (user, texts, { delay = 0, answer, touchedAt = Date.now() - 60 * 60_000 } = {}) => {
    const lights = Object.keys(texts).map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt }));
    const link = new Relay(relay.url, { t: 'hello', v: PROTOCOL_VERSION, room, token: TOKEN, clientId: `client-${user}`, user }, {
      log: () => {},
      onDown: () => {},
      onMessage: async (message) => {
        if (message.t === 'welcome') link.send({ t: 'presence', branch: `feat/${user}`, what: '', code: true, version: 1, lights });
        const given = message.t === 'code-request' && (await (typeof answer === 'function' ? answer(message) : answer));
        if (message.t === 'code-request' && given !== null) {
          const reply = { t: 'code-reply', to: message.from, id: message.id, ok: true, error: '', path: message.path, symbol: '', status: files[message.path] ? 'modified' : 'added', base, text: texts[message.path], lines: null, truncated: false, ...given };
          setTimeout(() => link.send(reply), delay);
        }
      },
    });
    link.start();
    links.push(link);
    return waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === user && peer.online && peer.lights.length) && link, { what: `${user} on the board` });
  };
  return { alice, teammate, relay, room };
}
