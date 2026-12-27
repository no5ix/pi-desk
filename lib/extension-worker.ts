/**
 * Runtime-side client for the per-session extension worker. Owns the
 * authenticated socket, request correlation, timeouts/cancellation and
 * proxy ToolDefinitions. The worker executes the actual plugin code; this
 * module never imports plugin JavaScript.
 */
import net from "node:net";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { launchExtensionWorkerViaLauncher } from "./sandbox/extension-worker-launcher.mjs";
import { sessionTempDir } from "./sandbox/session-context.mjs";
import {
  EXTENSION_WORKER_DEFAULT_TIMEOUT_MS,
  ExtensionWorkerErrorCode,
  encodeWorkerFrame,
} from "./sandbox/extension-worker-protocol.mjs";

export interface SandboxedToolMetadata {
  name: string; label: string; description: string; promptSnippet?: string;
  parameters: Record<string, unknown>; pluginIdentity: string;
}

export interface ExtensionWorkerDiagnostics {
  sessionId: string; pid: number | null; generation: string | null; state: "starting" | "ready" | "dead" | "stopped";
  plugins: string[]; unsupported: unknown[]; diagnostics: unknown[]; restartCount: number; startedAt: number;
}

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; }

declare global { interface GlobalThis { __piExtensionWorkers?: Map<string, ExtensionWorkerClient> } }

export class ExtensionWorkerClient {
  readonly sessionId: string;
  private socket: net.Socket | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private token = "";
  private generation = "";
  private pid: number | null = null;
  private tools: SandboxedToolMetadata[] = [];
  private plugins: string[] = [];
  private unsupported: unknown[] = [];
  private diagnostics: unknown[] = [];
  private state: ExtensionWorkerDiagnostics["state"] = "starting";
  private restartCount = 0;
  private readonly startedAt = Date.now();
  private readonly launchParams: Record<string, unknown>;

  constructor(sessionId: string, launchParams: Record<string, unknown>) {
    this.sessionId = sessionId;
    this.launchParams = launchParams;
  }

  async start(): Promise<this> {
    const launch = await launchExtensionWorkerViaLauncher(this.launchParams as never);
    this.generation = launch.generation; this.token = launch.token; this.pid = launch.pid;
    await this.connect(launch.workerSocket);
    this.state = "ready";
    return this;
  }

  private connect(socketPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      this.socket = socket;
      let buffer = ""; let authed = false;
      socket.setTimeout(30_000);
      socket.once("error", (error) => { if (!authed) reject(error); else this.markDead(error); });
      socket.on("close", () => { if (authed) this.markDead(new Error("extension worker connection closed")); });
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let frame: Record<string, unknown>;
          try { frame = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (!authed) {
            if (frame.type === "ready") {
              authed = true; this.state = "ready";
              this.tools = (frame.tools as SandboxedToolMetadata[]) ?? [];
              this.plugins = (frame.plugins as string[]) ?? [];
              this.unsupported = (frame.unsupported as unknown[]) ?? [];
              this.diagnostics = (frame.diagnostics as unknown[]) ?? [];
              if (frame.loaded === true) resolve();
              else void this.waitLoaded().then(resolve, reject);
            } else if (frame.type === "response" && frame.ok === false) reject(new Error(String((frame.error as { message?: string })?.message ?? "extension worker authentication failed")));
            continue;
          }
          if (frame.type === "response" && typeof frame.id === "string") {
            const pending = this.pending.get(frame.id);
            if (!pending) continue;
            this.pending.delete(frame.id); clearTimeout(pending.timer);
            if (frame.ok === true) pending.resolve(frame.result);
            else pending.reject(new Error(String((frame.error as { message?: string; code?: string })?.message ?? "extension worker request failed")));
          }
        }
      });
      socket.write(encodeWorkerFrame({ v: 1, type: "auth", token: this.token, sessionId: this.sessionId, generation: this.generation }));
    });
  }

  private async waitLoaded(): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const result = await this.request("ping", {}, 5_000).catch(() => null) as { loaded?: boolean } | null;
      if (result?.loaded) return;
    }
    throw new Error("extension worker did not finish loading sandboxed plugins");
  }

  private markDead(error: Error): void {
    if (this.state === "dead") return;
    this.state = "dead";
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(ExtensionWorkerErrorCode.WORKER_EXITED + ": " + error.message)); }
    this.pending.clear();
  }

  private request(op: string, payload: unknown, timeoutMs = EXTENSION_WORKER_DEFAULT_TIMEOUT_MS): Promise<unknown> {
    if (!this.socket || this.state !== "ready") return Promise.reject(new Error("extension worker is not ready"));
    const id = `${this.sessionId}:${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("extension worker request timed out: " + op)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(encodeWorkerFrame({ v: 1, type: "request", id, sessionId: this.sessionId, generation: this.generation, op, payload }));
    });
  }

  cancel(requestId: string): void {
    this.socket?.write(encodeWorkerFrame({ v: 1, type: "cancel", id: `${this.sessionId}:cancel:${Date.now()}`, sessionId: this.sessionId, generation: this.generation, requestId }));
  }

  getToolMetadata(): SandboxedToolMetadata[] { return [...this.tools]; }

  createProxyTools(): ToolDefinition[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
      parameters: tool.parameters as never,
      execute: async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined, _ctx?: unknown) => {
        void onUpdate;
        if (signal?.aborted) throw new Error("tool call cancelled");
        const abortListener = () => this.cancel(toolCallId);
        signal?.addEventListener("abort", abortListener, { once: true });
        try {
          return await this.request("tool", { toolCallId, name: tool.name, args: params }) as never;
        } finally { signal?.removeEventListener("abort", abortListener); }
      },
    })) as unknown as ToolDefinition[];
  }

  async invokeHook(event: string, payload: unknown): Promise<unknown> {
    return this.request("hook", { event, payload }, 30_000);
  }

  async restart(): Promise<this> {
    this.restartCount += 1;
    await this.shutdown().catch(() => undefined);
    return this.start();
  }

  async shutdown(): Promise<void> {
    this.state = "stopped";
    await this.request("shutdown", {}, 10_000).catch(() => undefined);
    this.socket?.destroy(); this.socket = null;
  }

  diagnosticsReport(): ExtensionWorkerDiagnostics {
    return { sessionId: this.sessionId, pid: this.pid, generation: this.generation || null, state: this.state, plugins: this.plugins, unsupported: this.unsupported, diagnostics: this.diagnostics, restartCount: this.restartCount, startedAt: this.startedAt };
  }
}

export function extensionWorkerRegistry(): Map<string, ExtensionWorkerClient> {
  const store = globalThis as unknown as { __piExtensionWorkers?: Map<string, ExtensionWorkerClient> };
  store.__piExtensionWorkers ??= new Map();
  return store.__piExtensionWorkers;
}

export async function startExtensionWorkerForSession(options: {
  sessionId: string; cwd: string; agentDir: string; sandboxedIds: string[]; permissionSettings?: Record<string, unknown>; projectTrusted?: boolean;
}): Promise<ExtensionWorkerClient> {
  const registry = extensionWorkerRegistry();
  const existing = registry.get(options.sessionId);
  if (existing && existing.diagnosticsReport().state === "ready") return existing;
  const client = new ExtensionWorkerClient(options.sessionId, {
    sessionId: options.sessionId, workspace: options.cwd,
    permissionSettings: options.permissionSettings ?? {},
    sandboxedIds: options.sandboxedIds,
    pluginStateDir: join(sessionTempDir(options.sessionId), "plugins"),
    projectTrusted: options.projectTrusted !== false,
  });
  await client.start();
  registry.set(options.sessionId, client);
  return client;
}

export async function stopExtensionWorkerForSession(sessionId: string): Promise<void> {
  const client = extensionWorkerRegistry().get(sessionId);
  if (!client) return;
  extensionWorkerRegistry().delete(sessionId);
  await client.shutdown().catch(() => undefined);
}
