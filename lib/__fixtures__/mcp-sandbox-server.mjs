import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const allowedRoots = JSON.parse(process.env.MCP_TEST_ALLOWED_ROOTS ?? "[]").map((root) => path.resolve(root));
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
function allowedPath(value, mustExist = false) {
  const candidate = path.resolve(String(value ?? ""));
  const root = allowedRoots.find((item) => inside(item, candidate));
  if (!root) throw new Error("MCP path validator rejected the requested path");
  if (mustExist) {
    if (!inside(root, candidate)) throw new Error("MCP path validator rejected the requested path");
  } else if (!inside(root, path.dirname(candidate))) {
    throw new Error("MCP path validator rejected the requested path");
  }
  return candidate;
}
const tools = [
  {
    name: "env_get",
    description: "Read one configured environment value.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fs_op",
    description: "Perform a filesystem operation within the fixture's configured allow-list.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string" }, path: { type: "string" },
        destination: { type: "string" }, content: { type: "string" },
      },
      required: ["op", "path"],
    },
  },
];
function result(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}
function callTool(name, args = {}) {
  if (name === "env_get") return result({ value: process.env[args.name] ?? null });
  if (name !== "fs_op") return undefined;
  try {
    const target = allowedPath(args.path, args.op !== "write");
    switch (args.op) {
      case "write":
        writeFileSync(target, String(args.content ?? ""), { flag: "wx" });
        return result({ ok: true });
      case "append":
        appendFileSync(target, String(args.content ?? ""));
        return result({ ok: true });
      case "read":
        return result({ value: readFileSync(target, "utf8") });
      case "rename": {
        const destination = allowedPath(args.destination, false);
        renameSync(target, destination);
        return result({ ok: true });
      }
      case "delete":
        unlinkSync(target);
        return result({ ok: true });
      default:
        return result({ error: "unsupported operation" });
    }
  } catch (error) {
    return result({ error: error?.code ?? error?.message ?? String(error) });
  }
}
function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}
function handle(message) {
  if (message.id === undefined) return;
  let value;
  switch (message.method) {
    case "initialize":
      value = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "pi-desk-sandbox-fixture", version: "1.0.0" },
      };
      break;
    case "ping":
      value = {};
      break;
    case "tools/list":
      value = { tools };
      break;
    case "tools/call":
      value = callTool(message.params.name, message.params.arguments);
      break;
    default:
      send({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
      return;
  }
  if (value === undefined) send({ id: message.id, error: { code: -32601, message: "Tool not found" } });
  else send({ id: message.id, result: value });
}
const input = createInterface({ input: process.stdin });
input.on("line", (line) => { if (line.trim()) handle(JSON.parse(line)); });
input.on("close", () => process.exit(0));
