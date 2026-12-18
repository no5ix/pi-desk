import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * Blocks agent-issued file-tool requests that could inspect the broker directory.
 *
 * ModelRuntime and MCP read brokered configuration through host code, not through
 * agent tool calls, so those trusted reads are unaffected. This guard is loaded
 * only in strict mode, where third-party in-process extensions are refused.
 */
export function createBrokerReadGuardExtension(agentDir: string): ExtensionFactory {
  const brokerDir = resolve(agentDir, "pi-web", "sandbox-broker");

  return (pi) => {
    pi.on("tool_call", async (event, context) => {
      const call = event as unknown as {
        toolName?: unknown;
        input?: unknown;
      };
      const input = call.input;
      if (!input || typeof input !== "object") return;

      const cwd = typeof (context as { cwd?: unknown } | undefined)?.cwd === "string"
        ? (context as { cwd: string }).cwd
        : process.env.PI_RUNTIME_CWD || process.cwd();
      const candidates: string[] = [];
      const collect = (value: unknown, depth = 0): void => {
        if (depth > 5 || !value || typeof value !== "object") return;
        if (Array.isArray(value)) {
          for (const item of value) collect(item, depth + 1);
          return;
        }
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          if (["path", "paths", "file", "files", "directory", "directories", "root", "cwd"].includes(key)) {
            if (typeof child === "string") candidates.push(child);
            else if (Array.isArray(child)) {
              for (const item of child) {
                if (typeof item === "string") candidates.push(item);
                else collect(item, depth + 1);
              }
            }
          } else if (child && typeof child === "object") {
            collect(child, depth + 1);
          }
        }
      };
      collect(input);
      if (candidates.length === 0) return;

      const resolveThroughSymlinks = (raw: string): string => {
        const expanded = raw.startsWith("~/")
          ? join(process.env.HOME || "", raw.slice(2))
          : raw;
        let current = resolve(isAbsolute(expanded) ? expanded : join(cwd, expanded));
        const missing: string[] = [];
        while (true) {
          try {
            const physical = realpathSync.native(current);
            return resolve(physical, ...missing.reverse());
          } catch {
            const parent = dirname(current);
            if (parent === current) return resolve(current, ...missing.reverse());
            missing.unshift(basename(current));
            current = parent;
          }
        }
      };

      const overlapsBroker = (candidate: string): boolean => {
        const target = resolveThroughSymlinks(candidate);
        let broker = brokerDir;
        try {
          broker = realpathSync.native(brokerDir);
        } catch {
          // The broker directory may not exist until the first credential is materialized.
        }
        const targetToBroker = relative(broker, target);
        const brokerToTarget = relative(target, broker);
        const insideBroker = targetToBroker === "" || (!targetToBroker.startsWith(".."+sep) && targetToBroker !== ".." && !isAbsolute(targetToBroker));
        const containsBroker = brokerToTarget === "" || (!brokerToTarget.startsWith(".."+sep) && brokerToTarget !== ".." && !isAbsolute(brokerToTarget));
        return insideBroker || containsBroker;
      };

      if (candidates.some(overlapsBroker)) {
        return {
          block: true,
          reason: "Strict sandbox blocked access to Pi Desk's private credential broker directory.",
        };
      }
    });
  };
}
