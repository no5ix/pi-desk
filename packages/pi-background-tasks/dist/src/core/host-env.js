/**
 * Pi Desk host seam: sanitize the environment of every child process this
 * extension spawns (bg_run shells, delegate Pi children, Fusion children,
 * attested runs, the telemetry wrapper). See src/core/host-env.ts.
 */
export function hostChildEnv(env) {
    const seam = globalThis.__piDeskAgentChildEnv;
    if (typeof seam === "function") {
        try {
            const out = seam(env);
            if (out && typeof out === "object")
                return out;
        }
        catch {
            return process.env.PI_DESK_SANDBOX_AGENT_DIR ? { NODE_ENV: process.env.NODE_ENV ?? "production" } : env;
        }
    }
    return process.env.PI_DESK_SANDBOX_AGENT_DIR ? { NODE_ENV: process.env.NODE_ENV ?? "production" } : env;
}
//# sourceMappingURL=host-env.js.map

/** Child environment for trusted Pi subprocesses that need the brokered agent directory. */
export function hostPiChildEnv(env) {
    const seam = globalThis.__piDeskAgentPiChildEnv;
    if (typeof seam === "function") {
        try {
            const out = seam(env);
            if (out && typeof out === "object")
                return out;
        }
        catch {
            return {};
        }
    }
    return hostChildEnv(env);
}
