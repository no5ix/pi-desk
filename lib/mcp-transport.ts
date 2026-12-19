import type { ChildProcess } from "node:child_process";
import type { McpServerConfig, McpTransportFactory } from "@earendil-works/pi-coding-agent";
import type { McpConfigFieldRef } from "./api-types";
import { findWebPasswordField, resolvedConfigValues, WEB_PASSWORD_VARIABLE, type McpResolvedConfigValue } from "./mcp-config-values";
import type { McpTransport, PiSdkInternals } from "./pi-sdk-internals";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { agentChildEnv, sandboxTaskChildSpawn } from "./sandbox/launch.mjs";
import { SANDBOX_ENV, SANDBOX_MODE_STRICT } from "./sandbox/core.mjs";

export { findWebPasswordField, resolvedConfigValues, WEB_PASSWORD_VARIABLE, type McpResolvedConfigValue };

type TransportInternals = Pick<
  PiSdkInternals,
  "createDefaultTransport" | "StdioTransport" | "JsonRpcLineReader" | "getConfigValueEnvVarNames" | "isCommandConfigValue"
>;
type ConfigValueInternals = Pick<PiSdkInternals, "getConfigValueEnvVarNames" | "isCommandConfigValue">;

export interface PiWebMcpTransportOptions {
  baseEnvironment?: NodeJS.ProcessEnv;
  sessionCapabilityProvider?: () => Promise<string>;
  platform?: NodeJS.Platform;
}

export function describeConfigField(field: McpConfigFieldRef): string {
  if (field.kind === "oauth-client-secret") return "oauth.clientSecret";
  return `${field.kind} "${field.name}"`;
}

export function findWebPasswordReference(
  config: McpServerConfig,
  internals: ConfigValueInternals,
): string | undefined {
  const field = findWebPasswordField(config, internals);
  return field && describeConfigField(field);
}

function serverEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  configured: Record<string, string>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const environment: Record<string, string> = {};
  const strict = baseEnvironment[SANDBOX_ENV] === SANDBOX_MODE_STRICT;
  const baseEnvironment2 = strict ? agentChildEnv(baseEnvironment) : baseEnvironment;
  for (const [name, value] of Object.entries(sanitizeProjectCommandEnvironment(baseEnvironment2, platform))) {
    if (value !== undefined) environment[name] = value;
  }
  for (const [name, value] of Object.entries(configured)) {
    if (platform === "win32") {
      for (const existing of Object.keys(environment)) {
        if (existing.toUpperCase() === name.toUpperCase()) delete environment[existing];
      }
    }
    environment[name] = value;
  }
  return environment;
}

type MessageListener = Parameters<McpTransport["onMessage"]>[0];
type ErrorListener = Parameters<McpTransport["onError"]>[0];
type CloseListener = Parameters<McpTransport["onClose"]>[0];

function createLauncherStdioTransport(
  internals: TransportInternals,
  stdioOptions: ConstructorParameters<PiSdkInternals["StdioTransport"]>[0],
  launch: {
    baseEnvironment: NodeJS.ProcessEnv;
    configuredEnvironment: Record<string, string>;
    sessionCapabilityProvider: () => Promise<string>;
  },
): McpTransport {
  class LauncherStdioTransport extends internals.StdioTransport {
    private child: ChildProcess | undefined;
    private readonly reader: InstanceType<PiSdkInternals["JsonRpcLineReader"]>;
    private readonly messageListeners = new Set<MessageListener>();
    private readonly errorListeners = new Set<ErrorListener>();
    private readonly closeListeners = new Set<CloseListener>();
    private started = false;
    private closed = false;
    private closeEmitted = false;
    private closePromise: Promise<void> | undefined;

    constructor() {
      super(stdioOptions);
      this.reader = new internals.JsonRpcLineReader({
        maxMessageBytes: stdioOptions.maxMessageBytes,
        maxStderrBytes: stdioOptions.maxStderrBytes,
        onStderr: stdioOptions.onStderr,
        onMessage: (message) => {
          for (const listener of this.messageListeners) listener(message as Parameters<MessageListener>[0]);
        },
        onError: (error) => this.emitError(error),
      });
    }

    get pid(): number | undefined {
      return this.child?.pid;
    }

    get stderr(): string {
      return this.reader.stderr;
    }

    onMessage(listener: MessageListener): () => void {
      this.messageListeners.add(listener);
      return () => this.messageListeners.delete(listener);
    }

    onError(listener: ErrorListener): () => void {
      this.errorListeners.add(listener);
      return () => this.errorListeners.delete(listener);
    }

    onClose(listener: CloseListener): () => void {
      this.closeListeners.add(listener);
      return () => this.closeListeners.delete(listener);
    }

    private emitError(value: unknown): void {
      const error = value instanceof Error ? value : new Error(String(value));
      for (const listener of this.errorListeners) listener(error);
    }

    private emitClose(): void {
      if (this.closeEmitted) return;
      this.closeEmitted = true;
      for (const listener of this.closeListeners) listener();
    }

    async start(): Promise<void> {
      if (this.started) throw new Error("MCP stdio transport already started");
      if (this.closed) throw new Error("MCP stdio transport is closed");
      this.started = true;

      const sessionCapability = await launch.sessionCapabilityProvider();
      if (typeof sessionCapability !== "string" || sessionCapability.length < 32) {
        throw new Error("the owning session sandbox capability is unavailable; refusing to launch MCP unsandboxed");
      }
      if (this.closed) throw new Error("MCP stdio transport is closed");

      const child = sandboxTaskChildSpawn(stdioOptions.command, [...(stdioOptions.args ?? [])], {
        cwd: stdioOptions.cwd,
        env: launch.baseEnvironment,
        configuredEnv: launch.configuredEnvironment,
        sessionCapability,
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", stdioOptions.stderr === "inherit" ? "inherit" : "pipe"],
      });
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) => this.reader.readStdout(chunk));
      child.stdout?.on("error", (error) => this.emitError(error));
      child.stdin?.on("error", (error) => {
        if (!this.closed) this.emitError(error);
      });
      child.stderr?.on("data", (chunk: Buffer) => this.reader.readStderr(chunk));
      child.stderr?.on("error", (error) => this.emitError(error));
      child.on("error", (error) => this.emitError(error));
      child.once("close", () => {
        this.reader.end();
        this.child = undefined;
        this.emitClose();
      });

      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          child.off("spawn", onSpawn);
          reject(error);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
    }

    async send(
      message: Parameters<McpTransport["send"]>[0],
      options?: Parameters<McpTransport["send"]>[1],
    ): Promise<void> {
      if (options?.signal?.aborted) {
        throw options.signal.reason instanceof Error ? options.signal.reason : new Error("MCP send aborted");
      }
      const stdin = this.child?.stdin;
      if (!this.started || this.closed || !stdin?.writable) {
        throw new Error("MCP stdio transport is closed");
      }
      const payload = JSON.stringify(message) + "\n";
      await new Promise<void>((resolve, reject) => {
        stdin.write(payload, (error) => error ? reject(error) : resolve());
      });
    }

    async close(): Promise<void> {
      if (this.closePromise) return this.closePromise;
      this.closed = true;
      const child = this.child;
      if (!child) {
        this.emitClose();
        return;
      }
      const closePromise = new Promise<void>((resolve) => {
        const timeoutMs = stdioOptions.closeTimeoutMs ?? 2_000;
        const graceMs = Math.min(500, timeoutMs);
        let settled = false;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const finish = () => {
          if (settled) return;
          settled = true;
          for (const timer of timers) clearTimeout(timer);
          this.emitClose();
          resolve();
        };
        child.once("close", finish);
        timers.push(setTimeout(() => {
          try { child.kill("SIGTERM"); } catch {}
        }, graceMs));
        timers.push(setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, graceMs + timeoutMs));
        for (const timer of timers) timer.unref?.();
        child.stdin?.end();
      });
      this.closePromise = closePromise;
      return closePromise;
    }
  }

  return new LauncherStdioTransport();
}

export function createPiWebMcpTransportFactory(
  internals: TransportInternals,
  options: PiWebMcpTransportOptions = {},
): McpTransportFactory {
  const platform = options.platform ?? process.platform;
  return (entry, cwd, authProvider) => {
    const field = findWebPasswordReference(entry.config, internals);
    if (field) {
      throw new Error(`MCP server "${entry.name}" ${field} references ${WEB_PASSWORD_VARIABLE}, which Pi Web does not pass to MCP servers`);
    }
    const transport = internals.createDefaultTransport(entry, cwd, authProvider);
    if ("url" in entry.config) return transport;
    if (!(transport instanceof internals.StdioTransport)) {
      throw new Error(`MCP server "${entry.name}": the SDK did not create a stdio transport`);
    }
    const { env: configured = {}, ...stdioOptions } = transport.options;
    const declared = new Set(Object.keys(entry.config.env ?? {}));
    const unexpected = Object.keys(configured).find((name) => !declared.has(name));
    if (unexpected !== undefined) {
      throw new Error(`MCP server "${entry.name}": the SDK set environment variable ${unexpected}, which its config does not declare`);
    }
    const baseEnvironment = options.baseEnvironment ?? process.env;
    const env = serverEnvironment(baseEnvironment, configured, platform);
    if (baseEnvironment[SANDBOX_ENV] === SANDBOX_MODE_STRICT) {
      if (!options.sessionCapabilityProvider) {
        throw new Error("strict MCP stdio launch requires the owning session sandbox capability; refusing an unsandboxed launch");
      }
      const launcherBaseEnvironment = sanitizeProjectCommandEnvironment(baseEnvironment, platform);
      return createLauncherStdioTransport(internals, {
        ...stdioOptions,
        env,
        inheritEnv: false,
      }, {
        baseEnvironment: launcherBaseEnvironment,
        configuredEnvironment: configured,
        sessionCapabilityProvider: options.sessionCapabilityProvider,
      });
    }
    return new internals.StdioTransport({
      ...stdioOptions,
      env,
      inheritEnv: false,
    });
  };
}
