import { getLiveSessionEpoch, getRunningRpcSessionIds, getRuntimeStatus, subscribeLiveSessionChange, subscribeRuntimeStatus, subscribeRunningSessions } from "@/lib/runtime-client";
import { getSessionListVersion } from "@/lib/session-reader";
import { getSessionUiStateRevision, subscribeSessionUiStateChange } from "@/lib/session-ui-state";
import { subscribeScheduledTaskEvents } from "@/lib/scheduled-tasks";
import { schedulerOwnerSnapshot } from "@/lib/scheduled-tasks/runtime-bridge";
import { listBackgroundTasksRunning, subscribeBackgroundTasksRunning } from "@/lib/background-tasks/client";

/**
 * The browser's connection budget is the reason this file exists.
 *
 * A browser allows about six open connections to one host over HTTP/1.1, and a page
 * here already spends them on long-lived streams: the open session's events, a terminal
 * panel, the file watchers, and three streams every tab wants — the set of running
 * sessions, the scheduled-task changes, and the background-task counts. With those six
 * sockets held, the requests a panel makes are queued *inside the browser*: opening the
 * file tree waits on `GET /api/files/<dir>?type=list` and the Git view on
 * `POST /api/git/execute`, and neither has an answer until a socket frees. Both panels
 * render their neutral state while they queue, so a healthy server looked like a project
 * with no files, no branches and no commits for minutes at a time.
 *
 * Those three streams carry the same frames to every tab, so one connection can carry
 * all three: this module is the server side of that one stream. Each topic keeps its
 * own publisher, its own snapshot rule, and its own frame shape — the frames are the
 * ones the individual routes always sent, with `topic` added so one connection can
 * fan out to the three clients. `app/api/app-events/route.ts` opens exactly the topics
 * a page asked for; the individual routes stay for a client that wants only one
 * (e2e/relay.mjs, the phone's shell) and for the shape tests that pin them.
 */

export const APP_EVENT_TOPICS = ["runtime", "running", "scheduled", "backgroundTasks"] as const;

export type AppEventTopic = (typeof APP_EVENT_TOPICS)[number];

/** A frame on the bus: the topic it belongs to and the payload its publisher sent. */
export interface AppEventFrame {
  topic: AppEventTopic;
  type?: string;
  [key: string]: unknown;
}

export interface AppEventSource {
  topic: AppEventTopic;
  /**
   * Start publishing. `send` takes one topic's payload; the route stamps the topic onto
   * it. Subscribe *before* the snapshot so a change in the gap is not lost, and push a
   * snapshot first so a client that just opened the stream renders at once. The returned
   * function releases the publisher.
   */
  open(send: (payload: Record<string, unknown>) => void): () => void;
}

/**
 * The runtime-client subscribes answer with the current value synchronously, so a
 * publisher that also pushes its own snapshot would send the same frame twice.
 * The first delivery is the snapshot the publisher sends itself; later ones are
 * changes. The other subscribes (scheduled events, ui-state, live sessions) do
 * not fire on subscribe, so their publishers keep the explicit snapshot alone.
 */
function skipFirstDelivery<T>(handler: (value: T) => void): (value: T) => void {
  let first = true;
  return (value) => {
    if (first) {
      first = false;
      return;
    }
    handler(value);
  };
}

export const appEventSources: Record<AppEventTopic, AppEventSource> = {
  // The runtime connection - the process the sessions, the tool calls and the MCP children live
  // in. A page must be able to say "reconnecting to the runtime" (the agent is still running)
  // from "the runtime is not running" (nothing is), and the two look the same to a fetch that
  // fails. One frame per state change, and the current state at open.
  runtime: {
    topic: "runtime",
    open(send) {
      const unsubscribe = subscribeRuntimeStatus(skipFirstDelivery((status) => send({ type: "runtime", ...status })));
      send({ type: "runtime", ...getRuntimeStatus() });
      return unsubscribe;
    },
  },

  // The sidebar's marks: which conversations are working, and the revision of the
  // sidebar's own shared state (a pin, an archive, a rename made in another window).
  running: {
    topic: "running",
    open(send) {
      const unsubscribeRunning = subscribeRunningSessions(skipFirstDelivery((ids) => {
        send({
          type: "running",
          runningSessionIds: ids,
          sessionListVersion: getSessionListVersion(),
          sessionUiStateRevision: getSessionUiStateRevision(),
        });
      }));
      const unsubscribeUiState = subscribeSessionUiStateChange(() => {
        send({ type: "ui-state", sessionUiStateRevision: getSessionUiStateRevision() });
      });
      // A session the **runtime** created - the supervisor's evaluator, a subagent child, a
      // conversation another window started - is in no disk scan and bumps no session-list
      // version, so this frame is the only news a sidebar ever gets of the row.
      const unsubscribeLive = subscribeLiveSessionChange(() => {
        send({
          type: "live-sessions",
          liveSessionEpoch: getLiveSessionEpoch(),
          sessionUiStateRevision: getSessionUiStateRevision(),
        });
      });
      send({
        type: "running",
        runningSessionIds: getRunningRpcSessionIds(),
        sessionListVersion: getSessionListVersion(),
        sessionUiStateRevision: getSessionUiStateRevision(),
        liveSessionEpoch: getLiveSessionEpoch(),
      });
      return () => {
        unsubscribeRunning();
        unsubscribeUiState();
        unsubscribeLive();
      };
    },
  },

  // The Scheduled badge and view: a run started, a run finished, the lease moved.
  scheduled: {
    topic: "scheduled",
    open(send) {
      const unsubscribe = subscribeScheduledTaskEvents((event) => send(event as unknown as Record<string, unknown>));
      send({ type: "scheduler_owner", owner: schedulerOwnerSnapshot().owner });
      return unsubscribe;
    },
  },

  // The composer's stop disc and the sidebar's task marks: the extension's counts,
  // as one whole map per change.
  backgroundTasks: {
    topic: "backgroundTasks",
    open(send) {
      const unsubscribe = subscribeBackgroundTasksRunning(skipFirstDelivery((map) => send({ type: "running", sessions: map })));
      send({ type: "running", sessions: listBackgroundTasksRunning() });
      return unsubscribe;
    },
  },
};

/**
 * The topics to publish, from `?topics=a,b`. A request that names nothing (or nothing
 * valid) gets every topic: a page that opens the bus wants the whole app-wide set, and
 * a client that asks for a subset says so explicitly.
 */
export function parseAppEventTopics(raw: string | null | undefined): AppEventTopic[] {
  const names = (raw ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name): name is AppEventTopic => (APP_EVENT_TOPICS as readonly string[]).includes(name));
  return names.length > 0 ? [...new Set(names)] : [...APP_EVENT_TOPICS];
}
