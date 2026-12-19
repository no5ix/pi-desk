import net from "node:net";
import { constants as fsConstants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type GrepToolDetails,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { getChildLauncherToken } from "./launch.mjs";

export interface SessionExecutorBridge {
  readonly cwd: string;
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
    cwd: options.cwd,
    getCapability,
    async request(operation, params) {
      const capability = await getCapability();
      const response = await socketRequest({
        type: "filesystem",
        capability,
        requestId: randomUUID(),
        operation,
        params,
      });
      if (response.type !== "filesystem-result") {
        throw new Error(typeof response.message === "string" ? response.message : "Invalid filesystem executor response.");
      }
      if (typeof response.error === "string") {
        const error = new Error(response.error) as Error & { code?: string };
        if (typeof response.code === "string") error.code = response.code;
        throw error;
      }
      if (typeof response.result !== "string") throw new Error("The filesystem executor returned an invalid result.");
      return response.result;
    },
    async close() {
      if (!registration) return;
      try {
        const capability = await registration;
        await socketRequest({ type: "close-session", capability });
      } catch {
        // The trusted host cleanup path is authoritative if the session is already gone.
      }
    },
  };
}

function decodeBuffer(value: string): Buffer {
  return Buffer.from(value, "base64");
}

export function createSessionFilesystemExtension(
  bridge: SessionExecutorBridge,
  options: { readOnly?: boolean } = {},
): InlineExtension {
  return {
    name: "pi-desk-session-filesystem",
    hidden: true,
    factory: (pi) => {
      const readOperations = {
        readFile: async (absolutePath: string) => decodeBuffer(await bridge.request("read-buffer", { path: absolutePath })),
        access: async (absolutePath: string, mode?: number) => { await bridge.request("access", { path: absolutePath, mode }); },
        detectImageMimeType: async (absolutePath: string) => {
          const mime = await bridge.request("detect-image", { path: absolutePath });
          return mime || null;
        },
        async *createReadStream(absolutePath: string, settings: { signal?: AbortSignal } = {}) {
          let offset = 0;
          let snapshotSize: number | undefined;
          while (!settings.signal?.aborted) {
            const chunk = JSON.parse(await bridge.request("read-chunk", {
              path: absolutePath,
              offset,
              length: 64 * 1024,
              ...(snapshotSize === undefined ? {} : { snapshotSize }),
            })) as { data: string; bytesRead: number; size: number };
            if (snapshotSize === undefined) snapshotSize = chunk.size;
            if (chunk.bytesRead <= 0) break;
            yield decodeBuffer(chunk.data);
            offset += chunk.bytesRead;
            if (offset >= snapshotSize) break;
          }
        },
      };
      const writeOperations = {
        mkdir: async (directory: string) => { await bridge.request("mkdir", { path: directory }); },
        writeFile: async (absolutePath: string, content: string) => {
          await bridge.request("write-file", { path: absolutePath, content });
        },
      };
      const editOperations = {
        ...readOperations,
        access: async (absolutePath: string) => { await bridge.request("access", { path: absolutePath, mode: fsConstants.R_OK | fsConstants.W_OK }); },
        writeFile: writeOperations.writeFile,
      };
      const register = (definition: Parameters<typeof defineTool>[0]) => {
        // Preserve each built-in tool's normal activation behavior while replacing
        // only its filesystem operations.
        pi.registerTool(defineTool(definition));
      };

      register(createReadToolDefinition(bridge.cwd, { operations: readOperations }));
      const grepDefinition = createGrepToolDefinition(bridge.cwd);
      register({
        ...grepDefinition,
        async execute(...args: Parameters<typeof grepDefinition.execute>) {
          const [, params, signal, , ctx] = args;
          if (signal?.aborted) throw new Error("Operation aborted");
          const result = JSON.parse(await bridge.request("grep", {
            ...(params as Record<string, unknown>),
            cwd: ctx?.cwd ?? bridge.cwd,
          })) as { text: string; details?: GrepToolDetails };
          if (signal?.aborted) throw new Error("Operation aborted");
          return {
            content: [{ type: "text" as const, text: result.text }],
            details: result.details,
          };
        },
      });
      register(createFindToolDefinition(bridge.cwd, {
        operations: {
          exists: async (absolutePath: string) => (await bridge.request("exists", { path: absolutePath })) === "true",
          glob: async (pattern: string, cwd: string, settings: { ignore: string[]; limit: number }) =>
            JSON.parse(await bridge.request("glob", { pattern, path: cwd, ignore: settings.ignore, limit: settings.limit })) as string[],
        },
      }));
      register(createLsToolDefinition(bridge.cwd, {
        operations: {
          exists: async (absolutePath: string) => (await bridge.request("exists", { path: absolutePath })) === "true",
          stat: async (absolutePath: string) => {
            const result = JSON.parse(await bridge.request("stat", { path: absolutePath })) as { isDirectory: boolean };
            return { isDirectory: () => result.isDirectory };
          },
          readdir: async (absolutePath: string) =>
            JSON.parse(await bridge.request("readdir", { path: absolutePath })) as string[],
        },
      }));
      if (!options.readOnly) {
        register(createWriteToolDefinition(bridge.cwd, { operations: writeOperations }));
        register(createEditToolDefinition(bridge.cwd, { operations: editOperations }));
      }
    },
  };
}
