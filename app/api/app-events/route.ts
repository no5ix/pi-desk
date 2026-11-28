import { appEventSources, parseAppEventTopics } from "@/lib/app-events/topics";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";

export const dynamic = "force-dynamic";

/** Longer than any proxy idle timeout we meet; shorter than a browser's stream stall. */
const HEARTBEAT_MS = 30_000;

/**
 * GET /api/app-events[?topics=running,scheduled,backgroundTasks]
 *
 * One connection for the frames every tab of the app wants. A browser allows about six
 * open connections to one host over HTTP/1.1; spent on long-lived streams, the rest is
 * queued inside the browser, which is what made the file tree and the Git view sit empty
 * for minutes (`lib/app-events/topics.ts` has the whole story). The three app-wide
 * streams — the running set, the scheduled changes, the background-task counts — carry
 * the same frames to every tab, so this route carries all three on one socket.
 *
 * Frames are unnamed (`data:`), one JSON object per frame, each stamped with its
 * `topic`; the individual routes keep their own event names for a client that wants one
 * stream. `hooks`/`components` reach this through `lib/app-events/bus.ts`, which shares
 * the connection across the tabs of a browser.
 */
export async function GET(req: Request) {
  const releasePage = registerPageStream(pageStreamLabel("app-events", req));
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const topics = parseAppEventTopics(new URL(req.url).searchParams.get("topics"));
      const releases: (() => void)[] = [];
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        for (const release of releases) {
          try {
            release();
          } catch {
            // One publisher failing to release must not strand the others.
          }
        }
        releases.length = 0;
        req.signal?.removeEventListener("abort", cleanup);
        releasePage();
        try {
          controller.close();
        } catch {
          // Already closed by the client going away.
        }
      };
      dispose = cleanup;
      req.signal?.addEventListener("abort", cleanup, { once: true });

      const encode = (data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };

      for (const topic of topics) {
        const source = appEventSources[topic];
        const release = source.open((payload) => encode({ topic, ...payload }));
        if (closed) return;
        releases.push(release);
      }

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(":\n\n"));
        } catch {
          cleanup();
        }
      }, HEARTBEAT_MS);
    },
    cancel() {
      dispose();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      // Next compresses route-handler responses; `no-transform` keeps that middleware off
      // this stream, whose events a gzipper with no per-chunk flush would hold in its
      // buffer. The same pair as every other stream in the app.
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
