import { randomUUID } from "node:crypto";
import net from "node:net";
import { Type } from "typebox";
import { getChildLauncherToken } from "./launch.mjs";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";

export interface SessionExecutorBridge {
  getCapability(): Promise<string>;
  request(operation: string, params: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

function socketRequest(message: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const token = getChildLauncherToken();
  if (!socketPath || !token) return Promise.reject(new Error("The trusted session executor is unavailable; strict filesystem access is disabled."));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    let settled = false;
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? {});
    };
    const timer = setTimeout(() => finish(new Error("The session executor request timed out.")), timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(JSON.stringify({ ...message, token }) + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return finish(new Error("The session executor response exceeded its size limit."));
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (!response || typeof response !== "object") throw new Error("Invalid session executor response.");
        finish(undefined, response);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once("error", (error) => finish(new Error("Session executor connection failed: " + error.message)));
    socket.once("close", () => {
      if (!settled) finish(new Error("The session executor closed the connection without a response."));
    });
  });
}

export function createSessionExecutorBridge(options: { cwd: string }): SessionExecutorBridge {
  let registration: Promise<string> | null = null;
  const getCapability = (): Promise<string> => {
    if (!registration) {
      registration = socketRequest({
        type: "register-session",
        sessionId: randomUUID(),
        cwd: options.cwd,
      }).then((response) => {
        if (response.type !== "session-registered" || typeof response.capability !== "string") {
          throw new Error(typeof response.message === "string" ? response.message : "The host did not register a session executor.");
        }
        return response.capability;
      });
    }
    return registration;
  };
  return {
    getCapability,
    async request(operation, params) {
      const capability = await getCapability();
      const response = await socketRequest({
        type: "filesystem",
        capability,
        requestId: randomUUID(),
        operation,
        params,
        cwd: options.cwd,
      });
      if (response.type !== "filesystem-result") {
        throw new Error(typeof response.message === "string" ? response.message : "Invalid filesystem executor response.");
      }
      if (typeof response.error === "string") throw new Error(response.error);
      if (typeof response.result !== "string") throw new Error("The filesystem executor returned an invalid result.");
      return response.result;
    },
  };
}

export function createSessionFilesystemExtension(
  bridge: SessionExecutorBridge,
  options: { readOnly?: boolean } = {},
): InlineExtension {
  return {
    name: "pi-desk-session-filesystem",
    hidden: true,
    factory: (pi) => {
      const register = (definition: Parameters<typeof defineTool>[0]) => pi.registerTool(defineTool({
        ...definition,
        defaultActive: false,
      }));
      register({
        name: "read",
        label: "Read",
        description: "Read a UTF-8 text file from the current session's permitted filesystem view.",
        parameters: Type.Object({
          path: Type.String({ description: "File path, absolute or relative to the session working directory." }),
          offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number to start reading." })),
          limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
        }),
        async execute(_id: string, params: Record<string, unknown>) {
          return { content: [{ type: "text", text: await bridge.request("read", params) }] };
        },
      });
      register({
        name: "grep",
        label: "Grep",
        description: "Search file contents using a regular expression within the current session's permitted filesystem view.",
        parameters: Type.Object({
          pattern: Type.String({ description: "Regular expression to search for." }),
          path: Type.Optional(Type.String({ description: "File or directory to search. Defaults to the session working directory." })),
          glob: Type.Optional(Type.String({ description: "Optional file glob, such as **/*.ts." })),
          ignoreCase: Type.Optional(Type.Boolean({ description: "Search without case sensitivity." })),
        }),
        async execute(_id: string, params: Record<string, unknown>) {
          return { content: [{ type: "text", text: await bridge.request("grep", params) }] };
        },
      });
      register({
        name: "find",
        label: "Find",
        description: "Find files and directories by name or glob pattern in the current session's permitted filesystem view.",
        parameters: Type.Object({
          pattern: Type.String({ description: "File or directory name pattern, supporting * and ? wildcards." }),
          path: Type.Optional(Type.String({ description: "Directory to search. Defaults to the session working directory." })),
        }),
        async execute(_id: string, params: Record<string, unknown>) {
          return { content: [{ type: "text", text: await bridge.request("find", params) }] };
        },
      });
      register({
        name: "ls",
        label: "List",
        description: "List the contents of a directory in the current session's permitted filesystem view.",
        parameters: Type.Object({
          path: Type.Optional(Type.String({ description: "Directory to list. Defaults to the session working directory." })),
        }),
        async execute(_id: string, params: Record<string, unknown>) {
          return { content: [{ type: "text", text: await bridge.request("ls", params) }] };
        },
      });
      if (!options.readOnly) {
        register({
          name: "write",
          label: "Write",
          description: "Write UTF-8 text to a file. Writes are enforced by this session's operating-system sandbox.",
          parameters: Type.Object({
            path: Type.String({ description: "Destination file path, absolute or relative to the session working directory." }),
            content: Type.String({ description: "Complete UTF-8 file contents." }),
          }),
          async execute(_id: string, params: Record<string, unknown>) {
            return { content: [{ type: "text", text: await bridge.request("write", params) }] };
          },
        });
        register({
          name: "edit",
          label: "Edit",
          description: "Replace one unique exact text occurrence in a file. Writes are enforced by this session's operating-system sandbox.",
          parameters: Type.Object({
            path: Type.String({ description: "File path, absolute or relative to the session working directory." }),
            oldText: Type.String({ description: "Exact existing text to replace; it must occur once." }),
            newText: Type.String({ description: "Replacement text." }),
          }),
          async execute(_id: string, params: Record<string, unknown>) {
            return { content: [{ type: "text", text: await bridge.request("edit", params) }] };
          },
        });
      }
    },
  };
}
