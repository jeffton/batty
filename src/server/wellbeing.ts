import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BREAK_MINUTES, type WellbeingCommand, type WellbeingStatus } from "@/shared/wellbeing";
import {
  isWithinWorkingHours,
  normalizeWorkingHours,
  type WorkingHours,
} from "@/shared/working-hours";
import { RpcError } from "@/shared/rpc";
import type { AppConfig } from "./config";
import { setWorkingHours } from "./options";
import { advanceBreakActivity, BREAK_AFTER_MS, BREAK_GAP_MS } from "./break-window";
import type { PushNotificationPayload } from "./web-push";

export type PushMode = "send" | "defer" | "discard";

export function logPushFailure(operation: string, error: unknown) {
  const status =
    error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
  console.error(`${operation} failed${typeof status === "number" ? ` (HTTP ${status})` : ""}`);
}
export interface DeferredPush {
  payload: PushNotificationPayload;
  endpoints: string[];
}

function workingDayEnd(schedule: WorkingHours, now: number) {
  const local = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(schedule.timeZone);
  const end = Temporal.PlainTime.from(schedule.end);
  const overnight = Temporal.PlainTime.compare(local.toPlainTime(), end) >= 0;
  const date = local.toPlainDate().add({ days: overnight ? 1 : 0 });
  const target = date.toPlainDateTime(end);
  const first = target.toZonedDateTime(schedule.timeZone);
  // A skipped end closes at the clock jump. A repeated end may already have passed once.
  if (!first.toPlainDateTime().equals(target))
    return local.getTimeZoneTransition("next")!.epochMilliseconds;
  if (first.epochMilliseconds <= now)
    return target.toZonedDateTime(schedule.timeZone, { disambiguation: "later" }).epochMilliseconds;
  return first.epochMilliseconds;
}

interface SavedState {
  activity?: { start: number; last: number };
  previousActivity?: { start: number; last: number };
  activityResetAt?: number;
  notificationsEnabled: boolean;
  breakUntil: number;
  pending: DeferredPush[];
}

/** One owner per installation. The runtime lock also covers the outbox writer. */
export class Wellbeing {
  private readonly file: string;
  private state: SavedState;
  private revision = 0;
  private listeners = new Set<(status: WellbeingStatus) => void>();
  private timer?: NodeJS.Timeout;
  private draining?: Promise<void>;
  private drainAgain = false;
  private closed = false;

  constructor(
    private readonly config: AppConfig,
    private readonly deliver: (item: DeferredPush) => Promise<void>,
  ) {
    this.file = path.join(config.webPushDir, "wellbeing.json");
    this.state = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : { notificationsEnabled: true, breakUntil: 0, pending: [] };
  }

  status(): WellbeingStatus {
    const { notificationsEnabled, activity, pending, breakUntil } = this.state;
    const serverNow = Date.now();
    const nudgeUntil =
      activity && activity.last - activity.start >= BREAK_AFTER_MS
        ? activity.last + BREAK_GAP_MS + 1
        : 0;
    return {
      serverNow,
      revision: this.revision,
      breakUntil: breakUntil > serverNow ? breakUntil : 0,
      nudgeUntil: nudgeUntil > serverNow ? nudgeUntil : 0,
      notificationsEnabled,
      queued: pending.length,
      workingHours: this.config.workingHours,
      savedWorkingHours: this.config.savedWorkingHours,
    };
  }

  subscribe(listener: (status: WellbeingStatus) => void) {
    this.listeners.add(listener);
    listener(this.status());
    return () => this.listeners.delete(listener);
  }

  private persist(next: SavedState) {
    mkdirSync(this.config.webPushDir, { recursive: true });
    const temp = this.file + ".tmp";
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(temp, this.file);
    this.state = next;
  }

  message(at: number) {
    if (at < this.state.breakUntil || at <= (this.state.activityResetAt ?? 0)) return;
    let { activity, previousActivity } = this.state;
    if (activity && at < activity.start) {
      if (previousActivity && at <= previousActivity.last + BREAK_GAP_MS) {
        if (at >= previousActivity.start - BREAK_GAP_MS)
          previousActivity = {
            start: Math.min(at, previousActivity.start),
            last: Math.max(at, previousActivity.last),
          };
        if (activity.start - previousActivity.last <= BREAK_GAP_MS) {
          activity = { start: previousActivity.start, last: activity.last };
          previousActivity = undefined;
        }
      } else if (activity.start - at <= BREAK_GAP_MS) {
        activity = { ...activity, start: at };
      }
    } else {
      if (activity && at - activity.last > BREAK_GAP_MS) previousActivity = activity;
      activity = advanceBreakActivity(activity, at);
    }
    if (!activity) return;
    this.persist({ ...this.state, activity, previousActivity });
    if (activity.last - activity.start >= BREAK_AFTER_MS) this.publish();
  }

  async change(command: WellbeingCommand): Promise<WellbeingStatus> {
    const invalid = (message: string): never => {
      throw new RpcError("BAD_INPUT", message);
    };
    const now = Date.now();
    switch (command.action) {
      case "start":
      case "restOfDay": {
        let breakUntil;
        if (command.action === "restOfDay") {
          const schedule = this.config.workingHours;
          if (!schedule || !isWithinWorkingHours(schedule, new Date(now)))
            return invalid("No working hours in progress");
          breakUntil = workingDayEnd(schedule, now);
        } else {
          if (!BREAK_MINUTES.includes(command.minutes)) return invalid("Invalid break duration");
          breakUntil = now + command.minutes * 60_000;
        }
        if (this.state.breakUntil <= now)
          this.persist({
            ...this.state,
            activity: undefined,
            previousActivity: undefined,
            activityResetAt: now,
            breakUntil,
          });
        break;
      }
      case "resume":
        if (command.breakUntil === this.state.breakUntil && command.breakUntil > now)
          this.persist({
            ...this.state,
            activity: undefined,
            previousActivity: undefined,
            activityResetAt: now,
            breakUntil: 0,
          });
        break;
      case "dismiss":
        if (this.status().nudgeUntil)
          this.persist({
            ...this.state,
            activity: undefined,
            previousActivity: undefined,
            activityResetAt: now,
          });
        break;
      case "notifications":
        if (typeof command.enabled !== "boolean") return invalid("Expected a boolean");
        this.persist({ ...this.state, notificationsEnabled: command.enabled });
        break;
      case "hours": {
        if (command.schedule === undefined) return invalid("Missing working hours");
        let schedule;
        try {
          schedule = normalizeWorkingHours(command.schedule ?? undefined);
        } catch (error) {
          return invalid((error as Error).message);
        }
        const saved = await setWorkingHours(this.config.battyDir, schedule);
        this.config.workingHours = saved.workingHours;
        this.config.savedWorkingHours = saved.savedWorkingHours;
        break;
      }
      default:
        return invalid("Unknown wellbeing action");
    }
    this.publish();
    return this.status();
  }

  pushMode(): PushMode {
    if (!this.state.notificationsEnabled) return "discard";
    const now = new Date();
    return this.state.breakUntil > now.getTime() ||
      !isWithinWorkingHours(this.config.workingHours, now)
      ? "defer"
      : "send";
  }

  dispatchMode(): PushMode {
    return this.closed ? "discard" : this.pushMode();
  }

  get hasQueuedPushes() {
    return this.state.pending.length > 0;
  }

  enqueue(item: DeferredPush) {
    if (this.state.pending.some(({ payload }) => payload.tag === item.payload.tag)) return;
    this.persist({ ...this.state, pending: [...this.state.pending, item] });
    this.publish();
  }

  acknowledge(tag: string, endpoint: string) {
    const pending = this.state.pending
      .map((item) =>
        item.payload.tag === tag
          ? { ...item, endpoints: item.endpoints.filter((candidate) => candidate !== endpoint) }
          : item,
      )
      .filter((item) => item.endpoints.length);
    const changed = pending.length !== this.state.pending.length;
    this.persist({ ...this.state, pending });
    if (changed) this.publish();
  }

  private async drain() {
    const blocked = new Set<string>();
    for (let index = 0; index < this.state.pending.length;) {
      if (this.dispatchMode() !== "send") return;
      const item = this.state.pending[index]!;
      const endpoints = item.endpoints.filter((endpoint) => !blocked.has(endpoint));
      try {
        if (endpoints.length) await this.deliver({ payload: item.payload, endpoints });
      } catch (error) {
        if (!this.closed) logPushFailure("Deferred push delivery", error);
      }
      // Acknowledgements remove devices and then the item. Keep FIFO per device on retry.
      const remaining = this.state.pending[index];
      if (remaining?.payload.tag === item.payload.tag) {
        for (const endpoint of remaining.endpoints) blocked.add(endpoint);
        index++;
      }
    }
  }

  publish() {
    this.revision++;
    const status = this.status();
    for (const listener of this.listeners) listener(status);
    this.schedule();
  }

  wake() {
    if (this.closed || !this.hasQueuedPushes) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.schedule();
  }

  private schedule(retry = false) {
    clearTimeout(this.timer);
    if (this.closed) return;
    const { serverNow, breakUntil, nudgeUntil, notificationsEnabled, queued } = this.status();
    let wakeAt = breakUntil || nudgeUntil;
    if (!breakUntil && queued && notificationsEnabled && !this.draining) {
      if (!retry && this.pushMode() === "send") {
        this.draining = this.drain().finally(() => {
          this.draining = undefined;
          const rerun = this.drainAgain;
          this.drainAgain = false;
          this.schedule(!rerun);
        });
      } else {
        const nextMinute = serverNow + 60_000 - (serverNow % 60_000);
        wakeAt = wakeAt ? Math.min(wakeAt, nextMinute) : nextMinute;
      }
    }
    if (wakeAt)
      this.timer = setTimeout(() => this.tick(breakUntil, nudgeUntil), wakeAt - serverNow).unref();
  }

  private tick(expectedBreak: number, expectedNudge: number) {
    const { breakUntil, nudgeUntil } = this.status();
    if ((expectedBreak && !breakUntil) || (expectedNudge && !nudgeUntil)) this.publish();
    else this.schedule();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.draining;
  }
}
