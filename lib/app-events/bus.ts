"use client";

import { openSharedEventStreamHandle, type SharedStreamHandle } from "@/lib/scheduled-tasks/shared-stream";

/**
 * One connection for the frames every tab of the app wants.
 *
 * A browser allows about six open connections to one host over HTTP/1.1. Three of them
 * used to go to streams whose frames are the same for every tab — the running set, the
 * scheduled changes, the background-task counts — and each of those already shared one
 * connection across a browser through lib/scheduled-tasks/shared-stream.ts. Three
 * connections for three streams that carry the same news is three times the budget the
 * page has left for the requests it actually asks for: with the pool full, the file
 * tree's `GET /api/files/<dir>?type=list` and the Git view's `POST /api/git/execute`
 * sit in the browser's queue, and both panels sit in their neutral state while they
 * wait. So the three topics ride one stream (`app/api/app-events/route.ts`), and one
 * leader per browser holds it.
 *
 * The URL is fixed, and so are the topics: a shared stream is led by one tab, and a
 * follower only hears what its leader subscribes to. A page that wants a subset asks
 * the bus for that topic; the connection carries the whole app-wide set for the browser.
 */

export type AppEventTopic = "runtime" | "running" | "scheduled" | "backgroundTasks";

export interface AppEventFrame {
  topic: AppEventTopic;
  type?: string;
  [key: string]: unknown;
}

export interface AppEventHandlers {
  onEvent: (frame: AppEventFrame) => void;
  /**
   * The stream (re)connected, so anything missed while it was down must be re-read.
   * Leader only, as in lib/scheduled-tasks/shared-stream.ts: a follower hears nothing
   * until its leader reconnects and forwards what it missed.
   */
  onOpen?: () => void;
}

export const APP_EVENTS_STREAM_NAME = "pi-web:app-events";

/** The topics the route publishes, in a fixed order so every tab asks for the same URL. */
export const APP_EVENTS_URL = "/api/app-events?topics=runtime,backgroundTasks,scheduled,running";

export interface AppEventBusEnv {
  openStream?: typeof openSharedEventStreamHandle;
}

const handlers = new Map<AppEventTopic, Set<AppEventHandlers>>();
/**
 * The last frame of each topic, as this tab heard it.
 *
 * A shared stream sends its snapshot when the **leader** opens it, and a tab whose first
 * subscriber mounts after that connection exists receives no such thing: it is a follower, and
 * the leader's frames are already in flight. That is the ordinary shape of this app — the
 * sidebar mounts first, so the title row's background-tasks chip, the composer's disc and the
 * sidebar's running marks all mount *after* the browser's first `running` frame, and a page
 * reloaded into a project whose tasks are running painted an app with no marks at all until the
 * next task event, which may be minutes away. So the bus keeps the newest frame per topic and
 * hands it to every new subscriber: the stream is the truth, and the last frame is the newest
 * truth this browser has.
 */
const lastFrames = new Map<AppEventTopic, AppEventFrame>();
let stream: SharedStreamHandle | null = null;
let pageListeners: (() => void) | null = null;

function dispatch(topic: AppEventTopic, frame: AppEventFrame): void {
  const subscribers = handlers.get(topic);
  lastFrames.set(topic, frame);
  if (!subscribers) return;
  for (const handler of [...subscribers]) {
    try {
      handler.onEvent(frame);
    } catch {
      // One consumer's frame must not stop the others; the stream is not theirs to break.
    }
  }
}

function notifyOpen(): void {
  for (const subscribers of handlers.values()) {
    for (const handler of [...subscribers]) {
      try {
        handler.onOpen?.();
      } catch {
        // A consumer that cannot re-read now will be told again by the next frame.
      }
    }
  }
}

/** The frame's topic, when the bus knows it. A frame from an older server has none. */
function frameTopic(frame: unknown): AppEventTopic | null {
  const topic = (frame as AppEventFrame | null)?.topic;
  return topic === "running" || topic === "scheduled" || topic === "backgroundTasks" ? topic : null;
}

function connect(env: AppEventBusEnv): void {
  if (stream) return;
  const open = env.openStream ?? openSharedEventStreamHandle;
  stream = open<AppEventFrame>({
    url: APP_EVENTS_URL,
    name: APP_EVENTS_STREAM_NAME,
    onEvent: (frame) => {
      const topic = frameTopic(frame);
      if (topic) dispatch(topic, frame);
    },
    onOpen: notifyOpen,
  });
  // Visibility and online events repair only a source the browser has permanently
  // closed; EventSource handles its own CONNECTING retry. A real BFCache restore below
  // forces a new source because the frozen document's socket may no longer be usable.
  if (typeof document === "undefined" && typeof window === "undefined") return;
  const onVisible = () => {
    if (document.visibilityState === "visible") stream?.reconnectIfUnhealthy();
  };
  const onOnline = () => stream?.reconnectIfUnhealthy();
  // A page restored from the browser's back/forward cache comes back with its
  // sockets torn down: the EventSource the leader held is dead, and the next
  // frame may be minutes away. `pageshow` is the restore's own signal (it also
  // fires on a plain load, where a reconnect is a no-op against a live stream),
  // so re-arm here too — on a phone, a page left open and returned to is the
  // ordinary way the stream dies, and a bus that only watches visibility
  // leaves every topic silent until the next frame happens to arrive.
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) stream?.reconnect();
    else stream?.reconnectIfUnhealthy();
  };
  document.addEventListener?.("visibilitychange", onVisible);
  window.addEventListener?.("online", onOnline);
  window.addEventListener?.("pageshow", onPageShow);
  pageListeners = () => {
    document.removeEventListener?.("visibilitychange", onVisible);
    window.removeEventListener?.("online", onOnline);
    window.removeEventListener?.("pageshow", onPageShow);
  };
}

function disconnect(): void {
  pageListeners?.();
  pageListeners = null;
  stream?.stop();
  stream = null;
}

/**
 * Receive one topic's frames. The first subscriber in the tab opens the shared stream,
 * the last one closes it; every tab of a browser shares the leader's connection.
 */
export function subscribeAppEvent(topic: AppEventTopic, handlersForTopic: AppEventHandlers, env: AppEventBusEnv = {}): () => void {
  let set = handlers.get(topic);
  if (!set) {
    set = new Set();
    handlers.set(topic, set);
  }
  set.add(handlersForTopic);
  connect(env);
  // The news this topic already carried, handed to the subscriber that arrived late. A consumer
  // whose state is a map of the whole snapshot (the running counts, the scheduled list) applies it
  // as it would any frame; the stream overwrites it the moment the server says more.
  const last = lastFrames.get(topic);
  if (last) {
    try {
      handlersForTopic.onEvent(last);
    } catch {
      // A consumer that throws on the replay is its own bug to fix; the stream is not theirs.
    }
  }
  return () => {
    const current = handlers.get(topic);
    if (!current) return;
    current.delete(handlersForTopic);
    if (current.size === 0) {
      handlers.delete(topic);
      if (handlers.size === 0) disconnect();
    }
  };
}

/** The newest frame of one topic this tab has heard, or null. For a late subscriber's first paint. */
export function lastAppEventFrame(topic: AppEventTopic): AppEventFrame | null {
  return lastFrames.get(topic) ?? null;
}

/** The bus's own state, for the Debug panel and the tests. */
export function appEventBusStats(): { subscribed: AppEventTopic[]; connected: boolean } {
  return { subscribed: [...handlers.keys()], connected: stream !== null };
}
