/**
 * Pi Desk host seam: sanitize the environment of every child process this
 * extension spawns (bg_run shells, delegate Pi children, Fusion children,
 * attested runs, the telemetry wrapper). See src/core/host-env.ts.
 *
 * The Pi SDK runtime worker runs unsandboxed: a child gets the parent
 * environment minus the app's Pi runtime coordinates. The seam is consulted
 * first when a host installs one; with no seam the strip is the whole contract.
 */
const PI_DESK_RUNTIME_KEYS = [
    "PI_RUNTIME_TOKEN",
    "PI_RUNTIME_ENDPOINT_FILE",
    "PI_RUNTIME_ENDPOINT_HOST",
    "PI_RUNTIME_ENDPOINT_PORT",
    "PI_RUNTIME_CWD",
    "PI_RUNTIME_PROJECT_ROOT",
    "PI_RUNTIME_LOG",
    "PI_DESK_CHILD_LAUNCH_SOCKET",
    "PI_DESK_SANDBOX",
    "PI_DESK_SANDBOX_PROJECTS",
    "PI_DESK_SANDBOX_SCRATCH",
    "PI_DESK_SANDBOX_AGENT_DIR",
    "PI_DESK_DELEGATE_AGENT_DIR",
    "PI_DESK_BROKER_FD",
    "PI_DESK_BROKER_ROOTS_FILE",
    "PI_DESK_BROKER_AGENT_DIR",
    "PI_DESK_GIT_COMMAND_SOCKET",
    "PI_DESK_GIT_COMMAND_TOKEN",
    "PI_DESK_GIT_COMMAND_SCRIPT",
    "PI_DESK_GIT_COMMAND_NODE",
];
function stripRuntimeCoordinates(env) {
    const child = { ...env };
    for (const key of PI_DESK_RUNTIME_KEYS)
        delete child[key];
    return child;
}
export function hostChildEnv(env = process.env) {
    const seam = globalThis.__piDeskAgentChildEnv;
    if (typeof seam === "function") {
        try {
            const out = seam(env);
            if (out && typeof out === "object")
                return out;
        }
        catch {
            return stripRuntimeCoordinates(env);
        }
    }
    return stripRuntimeCoordinates(env);
}
/** Child environment for trusted Pi subprocesses (delegate, Fusion, attested runs). */
export function hostPiChildEnv(env = process.env) {
    const seam = globalThis.__piDeskAgentPiChildEnv;
    if (typeof seam === "function") {
        try {
            const out = seam(env);
            if (out && typeof out === "object")
                return out;
        }
        catch {
            return stripRuntimeCoordinates(env);
        }
    }
    return hostChildEnv(env);
}
//# sourceMappingURL=host-env.js.map
