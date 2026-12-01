// The Pi SDK runtime's entry: register the resolver, then start the runtime.
//
// Two lines, and both are load-bearing:
//
//   - `register()` installs `resolve-hook.mjs`, which teaches Node the app's own module
//     resolution (extensionless relative specifiers, the `@/*` alias, a `".js"` that names a
//     `".ts"`, a JSON import with no attribute). The runtime loads the app's TypeScript -
//     `lib/rpc-manager.ts` and everything it reaches - with Node's type transform, so the
//     runtime process runs the *same* code the web process used to run in-process. There is no
//     second copy of the session layer to keep in sync.
//   - It is an `.mjs` file that dynamic-imports `main.ts`: a hook has to be registered before
//     the first import that needs it, and a `main.ts` cannot register the resolver that
//     resolves its own imports.
//
// It is the entry every launcher and the supervisor spawn, and it calls `main()` itself:
// importing a module that only defines a function starts nothing, which is how a runtime can
// exit cleanly in half a second and leave no endpoint record behind.
//
// It is started with `node --experimental-transform-types runtime/start.mjs`: type stripping
// alone refuses the app's TypeScript (`constructor(public readonly inner: …)` is a parameter
// property, and `strip-only` mode does not transform it). `bin/runtime-launch.js` keeps the flag
// in one place for every launcher and test.
import { register } from "node:module";

register(new URL("./resolve-hook.mjs", import.meta.url).href);

// The runtime is a service, not a script: `ps` and the supervisor's logs should say what it is.
process.title = "pi-desk-runtime";

const { main } = await import(new URL("./main.ts", import.meta.url).href);
await main();
