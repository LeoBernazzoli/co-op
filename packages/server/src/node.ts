// Imported before anything else: an older Node.js stops at the first import it does not have, with a stack trace.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`coop-server: Node.js 22.13 or newer is needed, and this is ${process.versions.node} (${process.execPath})`);
  process.exit(1);
}

// Node says at every start that its SQLite is experimental, next to the secret that `invite` prints. Its other warnings stay.
const emitWarning = process.emitWarning as (...args: unknown[]) => void;
process.emitWarning = (...args: unknown[]) => {
  if (!String(args[0]).startsWith('SQLite is an experimental feature')) emitWarning.apply(process, args);
};
