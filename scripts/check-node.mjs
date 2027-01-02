// Imported before either the demo or the playground starts a build, a repository or a relay.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`co-op: Node.js 22.13 or newer is needed, and this is ${process.versions.node} (${process.execPath})`);
  process.exit(1);
}
