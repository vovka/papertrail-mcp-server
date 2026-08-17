// Scratch harness: drives the stdio server through a real handshake + tool call.
import { spawn } from "node:child_process";

const child = spawn("node", ["mcp-stdio-entry.mjs"], {
  cwd: import.meta.dirname,
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

let buf = "";
const pending = new Map();

child.stdout.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("NON-JSON ON STDOUT (would corrupt transport):", line);
      continue;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

child.stderr.on("data", (c) => process.stderr.write(`[server] ${c}`));

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 45000);
  });
}

const init = await request("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "probe", version: "1.0" },
});
console.log("INITIALIZE OK:", JSON.stringify(init.result?.serverInfo));

child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const tools = await request("tools/list", {});
console.log("TOOLS:", tools.result?.tools?.map((t) => t.name).join(", "));

// Time args are optional; omitting them exercises the server's own defaults.
const call = await request("tools/call", {
  name: "search_logs",
  arguments: {
    query: process.argv[2] || "error",
    ...(process.argv[3] && { minTime: process.argv[3] }),
    ...(process.argv[4] && { maxTime: process.argv[4] }),
    limit: Number(process.argv[5] || 5),
  },
});
const text = call.result?.content?.[0]?.text ?? JSON.stringify(call).slice(0, 2000);
console.log("--- TOOL RESULT ---");
console.log(text.slice(0, 2500));

child.kill();
process.exit(0);
