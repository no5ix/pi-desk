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
            // A sanitizer that throws must not break the spawn; the inherited
            // OS sandbox stays the boundary, and the base env is the fallback.
        }
    }
    return env;
}
//# sourceMappingURL=host-env.js.map
