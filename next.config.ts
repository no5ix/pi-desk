import type { NextConfig } from "next";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { isVerboseLogging } from "./bin/pi-web-options.js";

const configDir = dirname(fileURLToPath(import.meta.url));

const isDesktopBuild = process.env.PI_WEB_DESKTOP_BUILD === "1";
// Multiple development servers in one checkout need independent locks and caches.
// Launchers set this to a port-scoped directory; production builds keep the default .next.
const devDistDir = process.env.NODE_ENV === "development"
  ? process.env.PI_WEB_DEV_DIST_DIR
  : undefined;

// mdast-util-gfm-autolink-literal (remark-gfm) ships a RegExp lookbehind that
// Safari parses only from 16.4, which blanked `/` on iOS 16.2 (#753). The loader
// swaps it for an equivalent built at runtime; both bundlers must run it.
const gfmAutolinkEmailLoader = join(configDir, "lib/gfm-autolink-email-loader.cjs");

console.log(
  '[next.config.ts] LOADED:',
  process.cwd(),
  'allowedDevOrigins:',
  ['macb00kpr0m4.taila0e40f.ts.net']
);

const nextConfig: NextConfig = {

  logging: {
    // Use Next's source-level switch rather than filtering arbitrary stdout.
    // Query strings can carry credentials, even when diagnostics are enabled.
    incomingRequests: isVerboseLogging() ? { ignore: [/\?/] } : false,
    browserToTerminal: "warn",
    serverFunctions: false,
  },
  // Desktop packaging gets an isolated standalone build. Keeping it outside
  // `.next` prevents a Tauri release build from disrupting `npm run dev`.
  // outputFileTracingRoot roots standalone output in this package. Runtime
  // home paths must still use userHome(): NFT's outside-root check can miss
  // Windows paths on another drive and enumerate the user's profile.
  ...(isDesktopBuild
    ? { output: "standalone" as const, distDir: ".next-desktop" }
    : devDistDir
      ? { distDir: devDistDir }
      : {}),
  outputFileTracingRoot: configDir,
  // Keep build output and this checkout's tool configuration out of the
  // standalone trace. `lib/branding.ts` imports a JSON file from `src-tauri/`, so
  // the tracer walks that directory, and `tauri build` copies
  // `src-tauri/resources` into `src-tauri/target/<profile>/resources`: without an
  // exclude each packaging run traces the previous run's staged server into the
  // new one and `resources/server` nests inside itself.
  //
  // `.pi/` is not about size: `.pi/mcp.json` can hold the Bearer keys of the
  // developer's MCP endpoints, and the payload is a distributable installer.
  // Nothing under `.pi/` is needed at runtime (a packaged session reads the
  // user's own `~/.pi`).
  //
  // Windows caveat: Next applies each entry as `path.join(dir, exclude)` and
  // picomatch reads the drive backslash as an escape, so on Windows every entry
  // below matches nothing. The list protects POSIX builds only; the defence that
  // holds everywhere is `scripts/prepare-desktop.mjs` (clear build output before
  // tracing, prune the traced `.pi/`, assert with `scripts/packaged-payload.mjs`).
  outputFileTracingExcludes: {
    "/*": [
      ".next/**",
      ".next-desktop/**",
      ".next-dev-*/**",
      ".pi/**",
      "src-tauri/target/**",
      "src-tauri/resources/server/**",
      "src-tauri/resources/node/**",
    ],
  },
  experimental: {
    ...(isDesktopBuild
      ? { webpackBuildWorker: true, webpackMemoryOptimizations: true }
      : {}),
    // `next dev` runs Turbopack in this process, and a dev server lives for
    // hours. Turbopack's own garbage collection is off by default, so the
    // compile graph only grows; with it on, work that became unreachable is
    // dropped from memory and from the persistent cache. It needs the Turbopack
    // filesystem cache, which `next dev` enables by default, and never with
    // `turbopackMemoryEviction: false` — that setting is deliberately not set
    // here, because `false` turns the collection off.
    turbopackGc: true,
    // proxy.ts matches /api/:path*, and Next buffers the request body whenever
    // a proxy is present, capped at 10 MB by default. The upload route accepts
    // up to 100 MB per request, so raise the buffer above that or large uploads
    // are truncated and fail with "Failed to parse body as FormData."
    proxyClientMaxBodySize: "128mb",
    optimizePackageImports: ["react-syntax-highlighter"],
    // Next 16.4.0 added this upgrade policy. "security" keeps `next dev` and
    // `next build` reminding about published advisories for the installed
    // version only, never about newer majors.
    agentUpgrade: "security",
  },
  // next/image is only used for the static logo, so the /_next/image optimizer
  // (and its sharp/libheif attack surface, see GHSA-2xp9-vwfh-vxw4) is not needed.
  images: { unoptimized: true },
  // `next dev` runs Turbopack and `npm run build` runs webpack.
  turbopack: {
    rules: {
      "**/mdast-util-gfm-autolink-literal/lib/index.js": { loaders: [gfmAutolinkEmailLoader] },
    },
  },
  webpack(config) {
    config.module.rules.push({
      test: /[\\/]mdast-util-gfm-autolink-literal[\\/]lib[\\/]index\.js$/,
      loader: gfmAutolinkEmailLoader,
    });
    // Two modules resolve a dependency at runtime on purpose, and webpack warns
    // about the shape it cannot see at build time. Both switches are per module, so
    // every other module keeps webpack's full "the request of a dependency is an
    // expression" critical warning and its createRequire parsing.
    //
    // - `lib/background-tasks/extension.ts` finds the `pi-background-tasks` copy
    //   this checkout ships with `createRequire(join(process.cwd(), "package.json"))`.
    //   The call has to stay relative to the app's cwd — a linked worktree's bundle
    //   location has no copy of its own — so webpack cannot evaluate the argument
    //   ("module.createRequire failed parsing argument"). `createRequire: false`
    //   stops webpack's parser from taking the call over: Node runs it as written.
    // - `app/api/sessions/[id]/export/route.ts` imports pi's HTML exporter from a
    //   `pathToFileURL()` of the installed pi package, so the request is an
    //   expression by design; `exprContextCritical: false` keeps that one route's
    //   notice out of the build log.
    config.module.rules.push(
      {
        test: /[\\/]lib[\\/]background-tasks[\\/]extension\.ts$/,
        parser: { createRequire: false },
      },
      {
        test: /[\\/]app[\\/]api[\\/]sessions[\\/]\[id\][\\/]export[\\/]route\.ts$/,
        parser: { exprContextCritical: false },
      },
    );
    return config;
  },
  // Node modules keep the syntax they ship unless listed here, and mermaid's
  // lazy diagram chunks are full of class `static {}` blocks (#753).
  transpilePackages: ["mermaid", "@mermaid-js/parser"],
  serverExternalPackages: [
    "node-pty",
    "undici",
    "web-push",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-tui",
  ],
  // Next 16 blocks cross-origin access to dev resources by default. Allow the
  // loopback and the RFC1918 LAN ranges so the dev server stays reachable
  // from other machines on the same LAN.
  allowedDevOrigins: [
    "127.0.0.1",
    "10.*.*.*",
    // 172.16.0.0/12
    "172.16.*.*",
    "172.17.*.*",
    "172.18.*.*",
    "172.19.*.*",
    "172.20.*.*",
    "172.21.*.*",
    "172.22.*.*",
    "172.23.*.*",
    "172.24.*.*",
    "172.25.*.*",
    "172.26.*.*",
    "172.27.*.*",
    "172.28.*.*",
    "172.29.*.*",
    "172.30.*.*",
    "172.31.*.*",
    "192.168.*.*",

    // Because:
    //        ⚠ Blocked cross-origin request to Next.js dev resource /_next/hmr from "macb00kpr0m4.taila0e40f.ts.net". Cross-origin access to Next.js dev resources is blocked by default for safety.
    // So now add this to allow this host in development, then I can access the dev server from my other machine via Tailscale.
    'macb00kpr0m4.taila0e40f.ts.net',
  ],
  async headers() {
    return [
      {
        source: "/",
        headers: [
          { key: "Cache-Control", value: "private, no-cache, max-age=0, must-revalidate" },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        // The bundled React preview runtime. The app page fetches it and
        // inlines it into preview documents; revalidate so an app update is
        // picked up at once.
        source: "/preview-runtime/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
    ];
  },
};

export default nextConfig;
