// The upstream server logs progress with console.log, which on a stdio transport
// writes into the JSON-RPC stream and breaks the MCP handshake. Divert all
// console output to stderr before loading it, so stdout carries protocol only.
const toStderr = (...args) =>
  process.stderr.write(
    args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ") + "\n",
  );

console.log = toStderr;
console.info = toStderr;
console.warn = toStderr;
console.debug = toStderr;

const { startServer } = await import("./src/server.js");
await startServer();
