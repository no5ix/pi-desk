// The declaration TypeScript reads for lib/runtime-install-stamp.mjs, which is plain JavaScript so
// the plain-node supervisor can load it. Keep the two in step: the runtime, the supervisor and the
// web client all ask the same question, and this is the only shape it has.

// The stamp's shape is wire vocabulary - the endpoint record and `/health` both carry it - so it is
// declared once, in lib/runtime-protocol.ts, which imports nothing. This file adds only the drift,
// which is a local verdict and never crosses the wire.
import type { RuntimeInstallStamp } from "./runtime-protocol.ts";

export type { RuntimeInstallStamp };

/** Why the install tree is not the one a runtime booted from, and what follows from that. */
export interface RuntimeInstallDrift {
  /**
   * `identical` (a rewrite with the same bytes) | `removed` | `installed` | `version` |
   * `reinstalled` | `receipt`.
   */
  kind: string;
  /**
   * `none` (nothing changed: re-baseline, report nothing) | `transient` (the install's own window) |
   * `changed` (the tree on disk is not the tree this process loads).
   *
   * A verdict about a tree, never an instruction about a process: nothing here stops a runtime.
   */
  severity: "none" | "transient" | "changed";
  /** The sentence for the runtime's log, the supervisor's report and the UI. */
  reason: string;
  from: RuntimeInstallStamp;
  to: RuntimeInstallStamp;
}

export declare const INSTALL_RECEIPT_RELATIVE_PATH: string;
export declare const INSTALL_GUARD_INTERVAL_MS: number;
export declare const INSTALL_GUARD_CONFIRMATIONS: number;
export declare const INSTALL_GUARD_TRANSIENT_MS: number;
export declare const INSTALL_DRIFT_SEVERITIES: readonly string[];

export declare function hashInstallReceipt(text: string): string;

export declare function readInstallStamp(
  cwd: string,
  options?: { readFile?: (path: string) => string; readReceipt?: (path: string) => string },
): RuntimeInstallStamp;

/**
 * The drift rule: presence, receipt bytes (sha256), receipt inode, receipt size, app version.
 * Never the receipt's mtime.
 */
export declare function installStampDrift(
  from: RuntimeInstallStamp | null | undefined,
  to: RuntimeInstallStamp | null | undefined,
): RuntimeInstallDrift | null;

/** Is this verdict news? An identical rewrite (`severity: "none"`) is not. */
export declare function isInstallDriftActionable(found: RuntimeInstallDrift | null | undefined): boolean;

export declare function formatInstallStamp(stamp: RuntimeInstallStamp | null | undefined): string;

/**
 * Watch a checkout's install tree and report what it does to this process. The guard never ends a
 * process: the runtime is the user's daemon, and only a user stop ends it.
 */
export declare function startInstallGuard(options: {
  cwd: string;
  stamp: RuntimeInstallStamp;
  onDrift: (drift: RuntimeInstallDrift, strikes: number) => void;
  onAdopt?: (drift: RuntimeInstallDrift) => void;
  intervalMs?: number;
  confirmations?: number;
  transientMs?: number;
  readStamp?: (cwd: string) => RuntimeInstallStamp;
}): () => void;
