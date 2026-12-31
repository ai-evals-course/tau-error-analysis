// server.mjs imports this first, so an old Node gets a readable message.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 6)) {
  console.error(`This app needs Node.js 22.6 or later. You have ${process.versions.node}. Get a newer one from https://nodejs.org/.`);
  process.exit(1);
}
