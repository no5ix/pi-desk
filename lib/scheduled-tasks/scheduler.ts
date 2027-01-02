import { existsSync, statSync } from "fs";
import { randomUUID } from "crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { decideSlot } from "./catch-up";
import { emitScheduledTaskEvent } from "./events";
import { acquireLease, isPidAlive, readLeaseInfo, releaseLease, type LeaseInfo } from "./lease";
import { executeRun, type RunnerDeps, type RunOutcome } from "./runner";
import { isSendLaterTask } from "../send-later.ts";
import {
  appendRun,
  claimScheduledSlot,
  claimTaskRun,
  releaseTaskRun,
  getTask,
  listRuns,
  listAllRuns,
  listTasks,
  releaseScheduledSlot,
  scheduledTasksDir,
  updateRun,
  updateTask,
  updateTaskIfIdle,
  isTaskRunActiveError,
} from "./store";
import {
  MAX_CONCURRENT_RUNS,
  MAX_CONSECUTIVE_FAILURES,
  isNamedError,
  type RunTrigger,
  type ScheduledRun,
  type ScheduledTask,
} from "./types";

export const DEFAULT_TICK_MS = 30_000;
/** A `running` record from another process is trusted this long past its limit. */
const ORPHAN_SLACK_MS = 5 * 60_000;

export interface SchedulerOptions {
  runnerDeps: RunnerDeps;
  agentDir?: string;
  tickMs?: number;
  pid?: number;
  /** Test seam; defaults to a real liveness probe. */
  isPidAlive?: (pid: number) => boolean;
  now?: () => Date;
}

export class RunRejectedError extends Error {
  readonly code: "already_running" | "not_found";

  constructor(code: "already_running" | "not_found", message: string) {
    super(message);
    this.name = "RunRejectedError";
    this.code = code;
  }
}

export class SchedulerTakeoverError extends Error {
  readonly info: LeaseInfo | null;

  constructor(
    info: LeaseInfo | null,
    message = "Another live process owns the scheduler lease",
  ) {
    super(message);
    this.name = "SchedulerTakeoverError";
    this.info = info;
  }
}

/** Use this, not `instanceof`: module graphs can duplicate the class. */
export function isSchedulerTakeoverError(error: unknown): error is SchedulerTakeoverError {
  return isNamedError(error, "SchedulerTakeoverError");
}

/** Use this, not `instanceof`: see isNamedError(). */
export function isRunRejectedError(error: unknown): error is RunRejectedError {
  return isNamedError(error, "RunRejectedError");
}

export interface StartedRun {
  /** The run record, once its session exists (or the run has already ended). */
  run: ScheduledRun;
  /** Settles when the run has ended. */
  done: Promise<ScheduledRun>;
}

export class Scheduler {
  private readonly agentDir: string;
  private readonly tickMs: number;
  private readonly pid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly clock: () => Date;
  private readonly active = new Map<string, Promise<ScheduledRun>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private owner = false;
  private ticking = false;
  private readonly options: SchedulerOptions;

  constructor(options: SchedulerOptions) {
    this.options = options;
    this.agentDir = options.agentDir ?? getAgentDir();
    this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
    this.pid = options.pid ?? process.pid;
    this.alive = options.isPidAlive ?? isPidAlive;
    this.clock = options.now ?? (() => new Date());
  }

  isOwner(): boolean {
    return this.owner;
  }

  ownerInfo(): LeaseInfo | null {
    return readLeaseInfo(scheduledTasksDir(this.agentDir), {
      now: this.clock(),
      alive: this.alive,
    });
  }

  /** Try to acquire the lease now; a live owner cannot be overridden. */
  async takeover(): Promise<boolean> {
    if (this.ticking) {
      const info = this.ownerInfo();
      if (info && info.pid !== this.pid && info.fresh && info.alive) {
        throw new SchedulerTakeoverError(info);
      }
    }
    await this.tick();
    if (this.owner) return true;
    throw new SchedulerTakeoverError(this.ownerInfo());
  }

  activeRunCount(): number {
    return this.active.size;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    // The timer must not keep a finished process alive.
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.owner) releaseLease(scheduledTasksDir(this.agentDir), this.pid);
    this.owner = false;
  }

  /** One scheduling pass. Public so tests can drive time by hand. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const wasOwner = this.owner;
      this.owner = acquireLease(scheduledTasksDir(this.agentDir), {
        pid: this.pid,
        now: this.clock(),
        alive: this.alive,
      });
      if (this.owner !== wasOwner) emitScheduledTaskEvent({ type: "scheduler_owner", owner: this.owner });
      if (!this.owner) return;
      if (!wasOwner) this.recoverOrphanedRuns();
      for (const { task, decision } of this.dueTasks()) await this.handleTask(task, decision);
    } catch (error) {
      console.error("[pi-web] scheduled task tick failed:", error instanceof Error ? error.message : error);
    } finally {
      this.ticking = false;
    }
  }

  private dueTasks(): { task: ScheduledTask; decision: ReturnType<typeof decideSlot> }[] {
    const now = this.clock();
    const tasks = listTasks(this.agentDir).filter((task) => task.enabled && task.schedule.kind !== "manual");
    // Sort by the actual slot each task is due to deliver, not by schedule kind: a cron task
    // can be earlier than a one-time task, and two recurring tasks also need deterministic
    // ordering when they share a target conversation. Non-due tasks sort after due tasks.
    return tasks
      .map((task) => ({
        task,
        decision: decideSlot(task, now, new Date(task.lastScheduledFor ?? task.createdAt)),
      }))
      .sort((a, b) => {
        const aAt = a.decision.action === "none" ? Number.POSITIVE_INFINITY : a.decision.scheduledFor.getTime();
        const bAt = b.decision.action === "none" ? Number.POSITIVE_INFINITY : b.decision.scheduledFor.getTime();
        return aAt - bAt
          || Date.parse(a.task.createdAt) - Date.parse(b.task.createdAt)
          || a.task.id.localeCompare(b.task.id);
      });
  }

  private async handleTask(
    task: ScheduledTask,
    decision: ReturnType<typeof decideSlot> = decideSlot(
      task,
      this.clock(),
      new Date(task.lastScheduledFor ?? task.createdAt),
    ),
  ): Promise<void> {
    const since = new Date(task.lastScheduledFor ?? task.createdAt);
    if (decision.action === "none") return;

    if (decision.action === "drop") {
      if (!this.claimSlot(task, since, decision.scheduledFor)) return;
      this.recordSkipped(task, decision.scheduledFor, "app-asleep", decision.skippedSlots);
      return;
    }

    if (this.hasLiveRun(task.id)) {
      if (!this.claimSlot(task, since, decision.scheduledFor)) return;
      this.recordSkipped(task, decision.scheduledFor, "overlap", decision.skippedSlots);
      return;
    }
    // Send Later is a steer submission, not a scheduled assistant run that owns the
    // conversation until generation ends. Let every due Send Later reach the session wrapper;
    // its prompt-admission queue preserves submission order while Pi handles the active run.
    // Other targeted task types retain the conversation-wide exclusion.
    if (!isSendLaterTask(task) && task.targetSessionId && this.hasLiveTargetRun(task.targetSessionId)) return;
    // Send Later runs end at prompt admission, not assistant completion. They are delivery
    // operations rather than model-run slots, so unrelated long-running scheduled jobs must
    // not prevent an expired Send Later from being submitted.
    if (!isSendLaterTask(task) && this.active.size >= MAX_CONCURRENT_RUNS) return;
    // Snapshot this task's run IDs after the preflight checks. If a manual run of the same
    // task wins between this point and begin(), its new record distinguishes that race from
    // a different task merely holding the same target conversation.
    const priorRunIds = new Set(listRuns(task.id, this.agentDir).map((run) => run.runId));
    const claimed = this.claimSlot(task, since, decision.scheduledFor);
    if (!claimed) return;

    try {
      const started = this.begin(claimed, {
        trigger: decision.trigger,
        scheduledFor: decision.scheduledFor.toISOString(),
        skippedSlots: decision.skippedSlots,
      });
      // The run outlives this tick; its outcome is recorded by begin().
      started.done.catch(() => undefined);
    } catch (error) {
      if (isRunRejectedError(error) && error.code === "already_running") {
        // The task's slot was claimed before begin() acquired its run locks. A manual run in
        // another process can win the target-session lock in that gap; restore the slot so this
        // scheduled prompt remains due instead of silently consuming its delivery.
        this.restoreClaimedSlot(claimed.id, since, decision.scheduledFor, priorRunIds);
        return;
      }
      throw error;
    }
  }

  /**
   * Advance `lastScheduledFor` before any run starts, only if nobody else did
   * first. Returns the task as stored, or undefined when another process won.
   */
  private claimSlot(task: ScheduledTask, since: Date, slot: Date): ScheduledTask | undefined {
    const current = getTask(task.id, this.agentDir);
    if (!current || !current.enabled) return undefined;
    if (new Date(current.lastScheduledFor ?? current.createdAt).getTime() !== since.getTime()) return undefined;
    // The value test above is a read-compare-write: last-writer-wins between processes, so three
    // processes that booted over a dead owner's lease all pass it and all start a run — a Send
    // Later prompt lands in the reader's conversation once per process, words and pictures alike.
    // The claim of the slot itself is therefore an exclusive create, which has exactly one winner.
    // It is taken after the value test on purpose: a process that fails the test must not spend the
    // slot the peer that passed it is about to run. A claim this process takes and cannot use (the
    // task went away under it) is released, so the slot stays retryable.
    if (!claimScheduledSlot(task.id, slot, this.agentDir)) return undefined;
    const claimed = updateTask(task.id, (stored) => ({
      ...stored,
      lastScheduledFor: slot.toISOString(),
      // A one-time task is finished the moment its slot is claimed.
      ...(stored.schedule.kind === "once" ? { enabled: false } : {}),
    }), this.agentDir);
    if (!claimed) releaseScheduledSlot(task.id, slot, this.agentDir);
    return claimed;
  }

  /** Undo a slot claim when the atomic run claim loses to another run. */
  private restoreClaimedSlot(taskId: string, previous: Date, slot: Date, priorRunIds: ReadonlySet<string>): void {
    const slotIso = slot.toISOString();
    const previousIso = previous.toISOString();
    let restored: ScheduledTask | undefined;
    try {
      // The callback runs under the same store lock as claimTaskRun. It can therefore
      // distinguish a same-task manual delivery that finished in the preflight/claim gap
      // without leaving a race between the delivery check and restoring the slot.
      restored = updateTaskIfIdle(taskId, (current) => {
        const deliveredSinceCheck = listRuns(taskId, this.agentDir).some((run) => (
          !priorRunIds.has(run.runId) && run.promptAccepted === true
        ));
        if (deliveredSinceCheck || current.lastScheduledFor !== slotIso) return current;
        return {
          ...current,
          lastScheduledFor: previousIso,
          ...(current.schedule.kind === "once" && !current.autoPausedReason ? { enabled: true } : {}),
        };
      }, this.agentDir);
    } catch (error) {
      if (!isTaskRunActiveError(error)) throw error;
    }
    releaseScheduledSlot(taskId, slot, this.agentDir);
    if (restored?.lastScheduledFor === previousIso) {
      emitScheduledTaskEvent({ type: "task_changed", taskId });
    }
  }

  private recordSkipped(task: ScheduledTask, slot: Date, reason: "app-asleep" | "overlap", skippedSlots: number): void {
    const run: ScheduledRun = {
      runId: randomUUID(),
      taskId: task.id,
      trigger: "schedule",
      scheduledFor: slot.toISOString(),
      status: "skipped",
      skipReason: reason,
      ...(skippedSlots > 0 ? { skippedSlots } : {}),
    };
    appendRun(run, this.agentDir);
    emitScheduledTaskEvent({ type: "run_skipped", taskId: task.id, runId: run.runId, skipReason: reason });
    emitScheduledTaskEvent({ type: "task_changed", taskId: task.id });
  }

  /** A run record that says `running` and belongs to a process that is still going. */
  private hasLiveRun(taskId: string): boolean {
    const now = this.clock().getTime();
    return listRuns(taskId, this.agentDir).some((run) => {
      if (run.status !== "running") return false;
      if (run.pid === this.pid) return this.active.has(run.runId);
      const startedAt = run.startedAt ? new Date(run.startedAt).getTime() : now;
      const task = getTask(taskId, this.agentDir);
      const limit = (task?.maxDurationMin ?? 30) * 60_000 + ORPHAN_SLACK_MS;
      return now - startedAt < limit && typeof run.pid === "number" && this.alive(run.pid);
    });
  }

  /** Whether any live scheduled run already owns this conversation, across task IDs. */
  private hasLiveTargetRun(sessionId: string): boolean {
    const now = this.clock().getTime();
    const tasks = new Map(listTasks(this.agentDir).map((task) => [task.id, task]));
    // Read the run index once instead of reopening every task's JSONL file in a nested loop.
    return listAllRuns(this.agentDir).some((run) => {
      if (run.status !== "running") return false;
      const task = tasks.get(run.taskId);
      // Persisted target identity covers the interval before the runner opens the session.
      // task.targetSessionId and sessionId retain compatibility with older run records.
      if ((run.targetSessionId ?? task?.targetSessionId ?? run.sessionId) !== sessionId) return false;
      if (run.pid === this.pid) return this.active.has(run.runId);
      const startedAt = run.startedAt ? new Date(run.startedAt).getTime() : now;
      const limit = (task?.maxDurationMin ?? 30) * 60_000 + ORPHAN_SLACK_MS;
      return now - startedAt < limit && typeof run.pid === "number" && this.alive(run.pid);
    });
  }

  /** Close `running` records left by a process that died mid-run. */
  private recoverOrphanedRuns(): void {
    const endedAt = this.clock().toISOString();
    for (const task of listTasks(this.agentDir)) {
      for (const run of listRuns(task.id, this.agentDir)) {
        if (run.status !== "running") continue;
        const mine = run.pid === this.pid;
        const orphaned = mine ? !this.active.has(run.runId) : !(typeof run.pid === "number" && this.alive(run.pid));
        if (!orphaned) continue;
        updateRun(task.id, run.runId, (stored) => ({
          ...stored,
          status: "aborted",
          endedAt,
          error: "Interrupted: the app closed during the run",
          errorCode: "interrupted",
        }), this.agentDir);
      }
    }
  }

  /** Start a run now, whatever the schedule says. */
  async runNow(taskId: string): Promise<StartedRun> {
    // Do not tick before a manual run: a due slot could start its scheduled run at this boundary.
    // The shared task-run claim arbitrates with every scheduler process; only one path can deliver.
    const task = getTask(taskId, this.agentDir);
    if (!task) throw new RunRejectedError("not_found", "Task not found");
    if (this.hasLiveRun(taskId)) throw new RunRejectedError("already_running", "This task is already running");
    if (!isSendLaterTask(task) && task.targetSessionId && this.hasLiveTargetRun(task.targetSessionId)) {
      throw new RunRejectedError("already_running", "Another scheduled message is already running in this conversation");
    }
    if (this.deliveredTargetRun(task)) {
      // A Send Later is one prompt into one conversation, and that conversation already has it.
      // "Run now" is a retry knob for a job that opens its own session; replaying a Send Later
      // prints the reader's words and their pictures a second time under the first copy, which is
      // the duplication this whole path exists to prevent. The task is a finished row: the sweep
      // (or its Delete) retires it, and a new send is made in the composer.
      throw new RunRejectedError(
        "already_running",
        "This prompt was already delivered to its conversation, so it was not sent again. Delete the finished row, or schedule the prompt again from the composer.",
      );
    }
    const started = this.begin(task, { trigger: "manual" });
    const run = await started.sessionKnown;
    const done = started.done.then((finished) => {
      this.rearmUndeliveredOnceTask(task, finished);
      return finished;
    });
    return { run, done };
  }

  /**
   * A manual run of a one-time task switches the task off at the press (the store's
   * `claimTaskRun` writes `enabled: false` with the claim), so "**Send it now**" *is* the
   * prompt's arrival and `schedule.at` sends nothing later — the report "even if I send now,
   * the timer didn't stop, the message would still be sent when the timer is up". That claim
   * switch must not eat a prompt that was never sent: when the run reached no accepted prompt
   * (the target could not be opened, the send was rejected, the session never started) the
   * moment re-arms, so the waiting card and the Scheduled row keep describing a prompt that
   * will still be sent, and the page's **Run now** stays a real retry knob. A run whose prompt
   * was accepted (`promptAccepted`) is an arrival — the same test the waiting card reads
   * (`sendLaterPromptArrived`) — and keeps the task retired. A task auto-paused for its five
   * consecutive failures is not switched back on by a press.
   */
  private rearmUndeliveredOnceTask(task: ScheduledTask, run: ScheduledRun): void {
    if (task.schedule.kind !== "once" || run.promptAccepted === true) return;
    let updated: ScheduledTask | undefined;
    try {
      updated = updateTaskIfIdle(task.id, (stored) => {
        if (stored.enabled || stored.autoPausedReason || stored.schedule.kind !== "once") return stored;
        const next = { ...stored, enabled: true, updatedAt: this.clock().toISOString() };
        // A scheduled tick can claim the one-time slot just before a manual run of this same
        // task wins the run lock. If that manual run never admitted its prompt, the moment must
        // be retryable again rather than remaining enabled with an already-consumed slot.
        if (stored.lastScheduledFor && Date.parse(stored.lastScheduledFor) === Date.parse(stored.schedule.at)) {
          delete next.lastScheduledFor;
        }
        return next;
      }, this.agentDir);
    } catch (error) {
      if (isTaskRunActiveError(error)) return;
      throw error;
    }
    if (updated) emitScheduledTaskEvent({ type: "task_changed", taskId: task.id });
  }

  /**
   * Whether a run of this task already put its prompt into the conversation it targets — the same
   * test the conversation's waiting card asks (`sendLaterPromptArrived`), read off the run index
   * the scheduler owns. A run that names no session says nothing; a run that reached this task's
   * target is the delivery.
   */
  private deliveredTargetRun(task: ScheduledTask): boolean {
    const target = typeof task.targetSessionId === "string" ? task.targetSessionId : "";
    if (!target) return false;
    return listRuns(task.id, this.agentDir).some((run) => (
      (run.sessionId === target && run.promptAccepted !== false)
      || (run.targetSessionId === target && run.promptAccepted === true)
    ));
  }

  private begin(
    task: ScheduledTask,
    info: { trigger: RunTrigger; scheduledFor?: string; skippedSlots?: number },
  ): { done: Promise<ScheduledRun>; sessionKnown: Promise<ScheduledRun> } {
    const runId = randomUUID();
    const startedAt = this.clock().toISOString();
    const record: ScheduledRun = {
      runId,
      taskId: task.id,
      trigger: info.trigger,
      ...(info.scheduledFor ? { scheduledFor: info.scheduledFor } : {}),
      startedAt,
      status: "running",
      ...(info.skippedSlots ? { skippedSlots: info.skippedSlots } : {}),
      ...(task.targetSessionId ? { targetSessionId: task.targetSessionId } : {}),
      pid: this.pid,
    };
    if (!claimTaskRun(task.id, runId, this.agentDir, record, {
      // Each Send Later is an independent task, but multiple tasks may steer the same
      // conversation. The AgentSessionWrapper serializes prompt admission; do not hold a
      // conversation-wide lock across assistant generation.
      lockTargetSession: !isSendLaterTask(task),
    })) {
      if (!getTask(task.id, this.agentDir)) throw new RunRejectedError("not_found", "Task not found");
      throw new RunRejectedError("already_running", "This task is already running in another process");
    }
    const claimedTask = getTask(task.id, this.agentDir) ?? task;
    emitScheduledTaskEvent({ type: "task_changed", taskId: task.id });

    let announce!: (run: ScheduledRun) => void;
    const sessionKnown = new Promise<ScheduledRun>((resolve) => { announce = resolve; });

    const done = (async (): Promise<ScheduledRun> => {
      let outcome: RunOutcome;
      if (!existsSync(claimedTask.cwd) || !statSync(claimedTask.cwd).isDirectory()) {
        outcome = {
          status: "failed",
          error: `Directory does not exist: ${claimedTask.cwd}`,
          errorCode: "cwd-missing",
          errorParams: { path: claimedTask.cwd },
          countsAsFailure: true,
        };
      } else {
        outcome = await executeRun(claimedTask, { runId, trigger: info.trigger, scheduledFor: info.scheduledFor }, this.options.runnerDeps, (sessionId) => {
          const withSession = updateRun(task.id, runId, (run) => ({ ...run, sessionId, promptAccepted: true }), this.agentDir) ?? { ...record, sessionId, promptAccepted: true };
          emitScheduledTaskEvent({ type: "run_started", taskId: claimedTask.id, taskName: claimedTask.name, runId, sessionId, trigger: info.trigger });
          announce(withSession);
        }, () => {
          // The session stays open, so the user can open it from the page and answer.
          const sessionId = listRuns(task.id, this.agentDir).find((run) => run.runId === runId)?.sessionId;
          emitScheduledTaskEvent({ type: "run_attention", taskId: claimedTask.id, taskName: claimedTask.name, runId, ...(sessionId ? { sessionId } : {}) });
        }, (sessionId) => {
          // Sent before the runner admits the prompt. A connected target chat can animate
          // the optimistic transcript row while the runner waits its bounded presentation grace.
          emitScheduledTaskEvent({
            type: "run_preparing",
            taskId: claimedTask.id,
            runId,
            sessionId,
            trigger: info.trigger,
          });
        });
      }
      const finished = updateRun(task.id, runId, (run) => ({
        ...run,
        status: outcome.status,
        endedAt: this.clock().toISOString(),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId, promptAccepted: run.promptAccepted ?? false } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.errorParams ? { errorParams: outcome.errorParams } : {}),
      }), this.agentDir) ?? { ...record, status: outcome.status };
      const autoPaused = this.recordOutcome(task.id, outcome);
      announce(finished);
      emitScheduledTaskEvent({
        type: "run_finished",
        taskId: task.id,
        taskName: claimedTask.name,
        runId,
        trigger: info.trigger,
        status: outcome.status,
        ...(autoPaused ? { autoPaused: true } : {}),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.errorParams ? { errorParams: outcome.errorParams } : {}),
      });
      emitScheduledTaskEvent({ type: "task_changed", taskId: task.id });
      return finished;
    })().finally(() => {
      this.active.delete(runId);
      try { releaseTaskRun(task.id, runId, this.agentDir); }
      catch (error) { console.error("[pi-web] could not release scheduled task run claim:", error); }
    });

    this.active.set(runId, done);
    return { done, sessionKnown };
  }

  /** Update the failure count. Returns whether this outcome paused the task. */
  private recordOutcome(taskId: string, outcome: RunOutcome): boolean {
    let paused = false;
    updateTask(taskId, (task) => {
      if (outcome.status === "succeeded") return { ...task, consecutiveFailures: 0 };
      if (!outcome.countsAsFailure) return task;
      const failures = task.consecutiveFailures + 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES && task.enabled) {
        paused = true;
        return {
          ...task,
          consecutiveFailures: failures,
          enabled: false,
          autoPausedReason: outcome.error ?? "unknown error",
        };
      }
      return { ...task, consecutiveFailures: failures };
    }, this.agentDir);
    return paused;
  }
}
