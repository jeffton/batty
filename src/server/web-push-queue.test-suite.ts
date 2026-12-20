import { Agent } from "node:https";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { registerPushCompletions } from "@/server/push-completions";
import { context, type Runtime } from "@/server/runtime";
import {
  createConfig,
  createSession,
  reply,
  subscription,
  type useWebPushFixture,
  webPushMocks,
} from "@/server/web-push.test-helpers";
import { WebPushService } from "@/server/web-push";

export function testDeferredDelivery(fixture: ReturnType<typeof useWebPushFixture>) {
  describe("deferred delivery", () => {
    const { persistedEndpoints } = fixture;

    it("queues outside-hours completions across restart and delivers them in order when working hours open", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2, 3, 4, 5],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.initialize();
      for (const endpoint of [
        "https://fcm.googleapis.com/work",
        "https://web.push.apple.com/phone",
      ]) {
        await service.upsertSubscription(subscription(endpoint));
      }
      vi.setSystemTime(new Date("2026-11-16T15:00:00Z"));
      for (const state of [
        { ...reply("first", "Evening one"), workspaceId: "main" },
        { ...reply("second", "Evening two"), workspaceId: "other" },
        { ...reply("cron", "Ignored cron"), isCronSession: true },
      ])
        await service.notifyAgentCompleted(state);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      expect(service.wellbeing.status().queued).toBe(2);
      await service.close();

      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(restarted.wellbeing.status().queued).toBe(2);
      vi.setSystemTime(new Date("2026-11-17T06:59:00Z"));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([device, json]) => [
          device.endpoint,
          JSON.parse(json).body,
        ]),
      ).toEqual([
        ["https://fcm.googleapis.com/work", "Evening one"],
        ["https://web.push.apple.com/phone", "Evening one"],
        ["https://fcm.googleapis.com/work", "Evening two"],
        ["https://web.push.apple.com/phone", "Evening two"],
      ]);
      await restarted.close();
    });

    it("defers when asynchronous foreground probing crosses closing time", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T14:59:59Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/deadline"));
      vi.spyOn(service.foreground, "isVisible").mockImplementation(async () => {
        vi.setSystemTime(new Date("2026-11-16T15:00:00Z"));
        return false;
      });
      await service.notifyAgentCompleted(reply("edge", "At closing"));
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      expect(service.wellbeing.status().queued).toBe(1);
      vi.setSystemTime(new Date("2026-11-17T06:59:00Z"));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(webPushMocks.sendNotification).toHaveBeenCalledOnce();
      expect(JSON.parse(webPushMocks.sendNotification.mock.calls[0]![1]).body).toBe("At closing");
      await service.close();
    });

    it("defers remaining devices when an earlier send crosses closing time without duplicating delivered devices", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T14:59:59Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/first"));
      await service.upsertSubscription(subscription("https://web.push.apple.com/second"));
      webPushMocks.sendNotification.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date("2026-11-16T15:00:00Z"));
      });
      await service.notifyAgentCompleted(reply("split", "Split delivery"));
      expect(webPushMocks.sendNotification).toHaveBeenCalledOnce();
      expect(webPushMocks.sendNotification.mock.calls[0]![0].endpoint).toBe(
        "https://fcm.googleapis.com/first",
      );
      expect(service.wellbeing.status().queued).toBe(1);
      vi.setSystemTime(new Date("2026-11-17T06:59:00Z"));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(webPushMocks.sendNotification).toHaveBeenCalledTimes(2);
      expect(webPushMocks.sendNotification.mock.calls[1]![0].endpoint).toBe(
        "https://web.push.apple.com/second",
      );
      await service.close();
    });

    it("keeps dispatch failures visible inside working hours", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-16T10:00:00Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/failure"));
      webPushMocks.sendNotification.mockRejectedValueOnce(new Error("transport failure"));
      await expect(service.notifyAgentCompleted(createSession())).rejects.toThrow(
        "transport failure",
      );
    });

    it("persists a break across restart and dispatches distinct replies once even with visible tabs", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const first = new WebPushService(createConfig(fixture.tempDir));
      await first.initialize();
      await first.upsertSubscription(subscription("https://fcm.googleapis.com/work"));
      await first.upsertSubscription(subscription("https://web.push.apple.com/phone"));
      const visible = vi.spyOn(first.foreground, "isVisible").mockResolvedValue(true);
      const start = await first.wellbeing.change({ action: "start", minutes: 5 });
      await first.notifyAgentCompleted(reply("a"));
      await first.notifyAgentCompleted(reply("b"));
      await first.notifyAgentCompleted(reply("b"));
      await first.notifyAgentCompleted(reply("quiet", "NO_REPLY"));
      expect(visible).not.toHaveBeenCalled();
      await first.wellbeing.close();

      const next = new WebPushService(createConfig(fixture.tempDir));
      await next.initialize();
      const foreground = vi.spyOn(next.foreground, "isVisible").mockResolvedValue(true);
      expect(next.wellbeing.status()).toMatchObject({ queued: 2, breakUntil: start.breakUntil });
      await vi.advanceTimersByTimeAsync(299_999);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([
        next.wellbeing.change({ action: "resume", breakUntil: start.breakUntil }),
        next.wellbeing.change({ action: "resume", breakUntil: start.breakUntil }),
      ]);
      await vi.waitFor(() => expect(next.wellbeing.status().queued).toBe(0));
      expect(foreground).not.toHaveBeenCalled();
      const sent = webPushMocks.sendNotification.mock.calls.map(([device, json]) => [
        device.endpoint,
        JSON.parse(json).tag,
        JSON.parse(json).body,
      ]);
      expect(sent).toHaveLength(4);
      expect(new Set(sent.map(([device, tag]) => device + tag)).size).toBe(4);
      expect(sent.map(([, , body]) => body)).toEqual(["a", "a", "b", "b"]);
      await next.wellbeing.close();
      const restarted = new WebPushService(createConfig(fixture.tempDir));
      await restarted.initialize();
      expect(restarted.wellbeing.status()).toMatchObject({ queued: 0, breakUntil: 0 });
      await restarted.wellbeing.close();
    });

    it("holds queued pushes across break and off-hours, discards muted arrivals, and flushes in order on reopen", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T22:59:30Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "22:00",
        end: "00:00",
      };
      const service = new WebPushService(config);
      await service.upsertSubscription(subscription("https://web.push.apple.com/phone"));
      await service.wellbeing.change({ action: "start", minutes: 5 });
      await service.notifyAgentCompleted(reply("inside"));
      await service.wellbeing.change({ action: "notifications", enabled: false });
      await service.notifyAgentCompleted(reply("muted"));
      await vi.advanceTimersByTimeAsync(300_000);
      expect(service.wellbeing.status()).toMatchObject({
        queued: 1,
        breakUntil: 0,
        notificationsEnabled: false,
      });
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await service.close();
      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(restarted.wellbeing.status().notificationsEnabled).toBe(false);
      await restarted.notifyAgentCompleted(reply("still-muted-off-hours"));
      expect(restarted.wellbeing.status().queued).toBe(1);
      await restarted.wellbeing.change({ action: "notifications", enabled: true });
      await restarted.notifyAgentCompleted(reply("outside"));
      expect(restarted.wellbeing.status().queued).toBe(2);
      vi.setSystemTime(new Date("2026-11-17T20:59:00Z"));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([, json]) => JSON.parse(json).body),
      ).toEqual(["inside", "outside"]);
      await restarted.close();
    });

    it("does not flush early when working hours open while a break is still active", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-17T04:30:00Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2, 3, 4, 5, 6, 7],
        start: "06:00",
        end: "22:50",
      };
      const service = new WebPushService(config);
      await service.initialize();
      await service.upsertSubscription(subscription("https://web.push.apple.com/phone"));
      await service.notifyAgentCompleted(reply("off-hours-first"));
      await service.wellbeing.change({ action: "start", minutes: 60 });
      await service.notifyAgentCompleted(reply("during-overlap"));
      // Working hours open at 05:00Z (06:00 CET), while the 1h break lasts until 05:30Z.
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      expect(service.wellbeing.status().queued).toBe(2);
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([, json]) => JSON.parse(json).body),
      ).toEqual(["off-hours-first", "during-overlap"]);
      await service.close();
    });

    it("ends Friday’s manual break at closing but buffers notifications until Monday’s opening", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const closing = Date.parse("2026-11-20T21:50:00Z");
      const opening = Date.parse("2026-11-23T05:00:00Z");
      vi.setSystemTime(Date.parse("2026-11-20T20:00:00Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2, 3, 4, 5],
        start: "06:00",
        end: "22:50",
      };
      const service = new WebPushService(config);
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));
      const started = await service.wellbeing.change({ action: "restOfDay" });
      expect(started.breakUntil).toBe(closing);
      await service.notifyAgentCompleted(reply("evening"));
      await vi.advanceTimersByTimeAsync(closing - Date.now());
      expect(service.wellbeing.status()).toMatchObject({ breakUntil: 0, queued: 1 });
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await service.notifyAgentCompleted(reply("overnight"));
      await service.close();

      vi.setSystemTime(opening - 60_000);
      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(restarted.wellbeing.status()).toMatchObject({ breakUntil: 0, queued: 2 });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([, json]) => JSON.parse(json).body),
      ).toEqual(["evening", "overnight"]);
      await restarted.close();
    });

    it("does not enqueue when notifications are turned off while reading subscriptions or checking foreground", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T15:30:00Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      // Opt-out while subscription read is in flight during off-hours.
      const realReadFile = fs.readFile.bind(fs);
      const readPaused = Promise.withResolvers<void>();
      const resumeRead = Promise.withResolvers<void>();
      const readSpy = vi.spyOn(fs, "readFile").mockImplementationOnce(async (...args) => {
        readPaused.resolve();
        await resumeRead.promise;
        return realReadFile(...(args as Parameters<typeof fs.readFile>));
      });
      const pendingOffHours = service.notifyAgentCompleted(reply("muted-during-read"));
      await readPaused.promise;
      await service.wellbeing.change({ action: "notifications", enabled: false });
      resumeRead.resolve();
      await pendingOffHours;
      readSpy.mockRestore();
      expect(service.wellbeing.status().queued).toBe(0);

      // Re-enabling inside working hours delivers nothing, and muting mid-foreground also discards.
      vi.setSystemTime(new Date("2026-11-17T07:00:00Z"));
      await service.wellbeing.change({ action: "notifications", enabled: true });
      vi.spyOn(service.foreground, "isVisible").mockImplementationOnce(async () => {
        await service.wellbeing.change({ action: "notifications", enabled: false });
        return false;
      });
      await service.notifyAgentCompleted(reply("muted-during-foreground"));
      await service.wellbeing.change({ action: "notifications", enabled: true });
      expect(service.wellbeing.status().queued).toBe(0);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await service.close();
    });

    it("preserves commit FIFO across closing boundary and waits for boundary capture on shutdown", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T14:59:59Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      const models = createModels();
      models.setProvider(fauxProvider({ models: [{ id: "test" }] }).provider);
      const harness = await Harness.open(
        await openNodeSqliteStorage(path.join(fixture.tempDir, "runtime.sqlite")),
        { models, registry: createRegistry() },
        context,
      );
      const reportError = vi.fn();
      try {
        const main = await harness.root(context, {
          agent: { model: { provider: "faux", modelId: "test" } },
        });
        const probeStarted = Promise.withResolvers<void>();
        const probe = Promise.withResolvers<boolean>();
        vi.spyOn(service.foreground, "isVisible").mockImplementationOnce(() => {
          probeStarted.resolve();
          return probe.promise;
        });
        const stop = registerPushCompletions(
          { harness, main } as unknown as Runtime,
          service,
          reportError,
        );
        const append = (text: string) =>
          main.commit(async (tx) => {
            await tx.appendEntry(main.id, {
              kind: "pi.assistant",
              model: [fauxAssistantMessage(text, { stopReason: "stop" })],
            });
          }, context);

        // Reply A commits before closing and pauses on foreground probe.
        await append("A before closing");
        await probeStarted.promise;

        // Working hours close and reply B commits while A is still probing.
        vi.setSystemTime(new Date("2026-11-16T15:00:00Z"));
        await append("B after closing");

        // Shutdown begins before A's probe settles; neither stop() nor close() may drop A.
        let stopped = false;
        let closed = false;
        const stopping = stop().then(() => {
          stopped = true;
        });
        const closing = service.close().then(() => {
          closed = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(stopped).toBe(false);
        expect(closed).toBe(false);

        probe.resolve(false);
        await Promise.all([stopping, closing]);
        expect(reportError).not.toHaveBeenCalled();
      } finally {
        await harness.close(context);
      }

      // Restart and verify both replies are persisted and delivered in commit order at reopening.
      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(restarted.wellbeing.status().queued).toBe(2);
      vi.setSystemTime(new Date("2026-11-17T06:59:00Z"));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([, json]) => JSON.parse(json).body),
      ).toEqual(["A before closing", "B after closing"]);
      await restarted.close();
    });

    it("serializes deliveries per device without blocking durable break capture or shutdown", async () => {
      const service = new WebPushService(createConfig(fixture.tempDir));
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      const models = createModels();
      models.setProvider(fauxProvider({ models: [{ id: "test" }] }).provider);
      const harness = await Harness.open(
        await openNodeSqliteStorage(path.join(fixture.tempDir, "runtime-order.sqlite")),
        { models, registry: createRegistry() },
        context,
      );
      const reportError = vi.fn();
      const firstSend = Promise.withResolvers<void>();
      const secondSend = Promise.withResolvers<void>();
      const thirdSend = Promise.withResolvers<void>();
      const started: string[] = [];
      webPushMocks.sendNotification.mockImplementation((_sub, json) => {
        const body = JSON.parse(json as string).body as string;
        started.push(body);
        if (body === "first") return firstSend.promise;
        if (body === "second") return secondSend.promise;
        return thirdSend.promise;
      });
      try {
        const main = await harness.root(context, {
          agent: { model: { provider: "faux", modelId: "test" } },
        });
        const stop = registerPushCompletions(
          { harness, main } as unknown as Runtime,
          service,
          reportError,
        );
        const append = (text: string) =>
          main.commit(async (tx) => {
            await tx.appendEntry(main.id, {
              kind: "pi.assistant",
              model: [fauxAssistantMessage(text, { stopReason: "stop" })],
            });
          }, context);

        await append("first");
        await append("second");
        await vi.waitFor(() => expect(started).toEqual(["first"]));
        // Second ordinary reply must not send concurrently with first.
        await Promise.resolve();
        await Promise.resolve();
        expect(started).toEqual(["first"]);

        firstSend.resolve();
        await vi.waitFor(() => expect(started).toEqual(["first", "second"]));

        // While "second" is still hung on the network, a break capture persists and shutdown finishes.
        await service.wellbeing.change({ action: "start", minutes: 5 });
        await append("during break");
        await stop();
        await service.close();
        expect(service.wellbeing.status().queued).toBe(2);
        expect(reportError).not.toHaveBeenCalled();
      } finally {
        secondSend.resolve();
        thirdSend.resolve();
        await harness.close(context);
      }
    });

    it("keeps FIFO when a break begins during an in-flight ordinary push and waits before draining", async () => {
      const service = new WebPushService(createConfig(fixture.tempDir));
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      const firstSend = Promise.withResolvers<void>();
      const delivered: string[] = [];
      webPushMocks.sendNotification.mockImplementation(async (_sub, json) => {
        const body = JSON.parse(json as string).body as string;
        delivered.push(body);
        if (body === "one") await firstSend.promise;
      });

      const p1 = service.notifyAgentCompleted(reply("1", "one"));
      await vi.waitFor(() => expect(delivered).toEqual(["one"]));
      const p2 = service.notifyAgentCompleted(reply("2", "two"));
      await service.flushCaptures();

      const { breakUntil } = await service.wellbeing.change({ action: "start", minutes: 5 });
      await service.notifyAgentCompleted(reply("3", "three"));

      // End the break while "one" is still in flight; "three" must not overtake "one" or "two".
      await service.wellbeing.change({ action: "resume", breakUntil });
      await Promise.resolve();
      await Promise.resolve();
      expect(delivered).toEqual(["one"]);

      firstSend.resolve();
      await Promise.all([p1, p2]);
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(delivered).toEqual(["one", "two", "three"]);
      await service.close();
    });

    it("drains other devices immediately and recovers stalled endpoints without blocking the durable queue forever", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T14:59:58Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.initialize();
      const stalledEndpoint = "https://fcm.googleapis.com/stalled";
      const freshEndpoint = "https://web.push.apple.com/fresh";
      await service.upsertSubscription(subscription(stalledEndpoint));

      const hung = Promise.withResolvers<void>();
      const delivered: Array<[string, string]> = [];
      webPushMocks.sendNotification.mockImplementation((sub, json) => {
        const body = JSON.parse(json as string).body as string;
        delivered.push([sub.endpoint, body]);
        if (body === "A stalled") return hung.promise;
        return Promise.resolve();
      });

      // A starts in-hours on stalledEndpoint and never settles; B queues behind A.
      const outcomeA = expect(
        service.notifyAgentCompleted(reply("a", "A stalled")),
      ).rejects.toThrow("Push timed out");
      await vi.waitFor(() => expect(delivered).toEqual([[stalledEndpoint, "A stalled"]]));
      const sendB = service.notifyAgentCompleted(reply("b", "B behind A"));
      await service.flushCaptures();

      // Working hours close, a new device subscribes, and C arrives off-hours.
      vi.setSystemTime(new Date("2026-11-16T15:00:01Z"));
      await service.upsertSubscription(subscription(freshEndpoint));
      await service.notifyAgentCompleted(reply("c", "C off hours"));
      await sendB;
      expect(service.wellbeing.status().queued).toBe(2);

      // Reopen immediately while A is still stalled: freshEndpoint must receive C without waiting.
      await service.wellbeing.change({ action: "hours", schedule: null });
      await vi.waitFor(() =>
        expect(delivered).toEqual([
          [stalledEndpoint, "A stalled"],
          [freshEndpoint, "C off hours"],
        ]),
      );

      // Once A's 60s window expires, stalledEndpoint drains B then C in FIFO order without re-blocking.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(delivered).toEqual([
        [stalledEndpoint, "A stalled"],
        [freshEndpoint, "C off hours"],
        [stalledEndpoint, "B behind A"],
        [stalledEndpoint, "C off hours"],
      ]);

      await outcomeA;
      hung.resolve();
      await service.close();
    });

    it("cancels a timed-out ordinary push transport before releasing the next notification", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const service = new WebPushService(createConfig(fixture.tempDir));
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      const events: string[] = [];
      const started = Promise.withResolvers<void>();
      const hung = Promise.withResolvers<void>();
      webPushMocks.sendNotification.mockImplementation((_sub, json, options) => {
        const body = JSON.parse(json as string).body as string;
        events.push(`start:${body}`);
        if (body === "older") {
          expect(options.timeout).toBe(60_000);
          expect(options.agent).toBeInstanceOf(Agent);
          const originalDestroy = options.agent.destroy.bind(options.agent);
          vi.spyOn(options.agent, "destroy").mockImplementation(() => {
            events.push("destroy:older");
            return originalDestroy();
          });
          started.resolve();
          return hung.promise;
        }
        return Promise.resolve();
      });

      const olderOutcome = service
        .notifyAgentCompleted(reply("1", "older"))
        .catch((error) => error);
      await started.promise;
      await service.notifyAgentCompleted(reply("2", "newer"));

      await vi.advanceTimersByTimeAsync(59_999);
      expect(events).toEqual(["start:older"]);

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() =>
        expect(events).toEqual(["start:older", "destroy:older", "start:newer"]),
      );
      const error = await olderOutcome;
      expect(error).toBeInstanceOf(DOMException);
      expect((error as DOMException).name).toBe("TimeoutError");
      expect(events.slice(0, 3)).toEqual(["start:older", "destroy:older", "start:newer"]);
      hung.resolve();
      await service.close();
    });

    it("persists a waiting ordinary notification behind a stalled send on shutdown across closing", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-11-16T14:59:58Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2],
        start: "08:00",
        end: "16:00",
      };
      const service = new WebPushService(config);
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/work"));

      const hung = Promise.withResolvers<void>();
      webPushMocks.sendNotification.mockImplementationOnce(() => hung.promise);

      const sendA = service.notifyAgentCompleted(reply("a", "A stalled"));
      await vi.waitFor(() => expect(webPushMocks.sendNotification).toHaveBeenCalledTimes(1));
      const sendB = service.notifyAgentCompleted(reply("b", "B behind A"));
      await service.flushCaptures();

      // Closing time passes with no later off-hours message; shutdown must still persist B.
      vi.setSystemTime(new Date("2026-11-16T15:00:05Z"));
      await service.close();
      await sendB;
      hung.resolve();
      await sendA;

      webPushMocks.sendNotification.mockReset();
      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(restarted.wellbeing.status().queued).toBe(1);
      vi.setSystemTime(new Date("2026-11-17T06:59:00Z"));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([, json]) => JSON.parse(json).body),
      ).toEqual(["B behind A"]);
      await restarted.close();
    });

    it("holds a reply when a break starts during the foreground check and rechecks the endpoint on release", async () => {
      const service = new WebPushService(createConfig(fixture.tempDir));
      const phone = "https://web.push.apple.com/phone";
      const desktop = "https://fcm.googleapis.com/desktop";
      await service.upsertSubscription(subscription(phone));
      await service.upsertSubscription(subscription(desktop));
      vi.spyOn(service.foreground, "isVisible").mockImplementation(async () => {
        await service.wellbeing.change({ action: "start", minutes: 15 });
        return true;
      });
      await service.notifyAgentCompleted(reply("received"));
      expect(service.wellbeing.status().queued).toBe(1);
      await service.removeSubscription(phone);
      await service.upsertSubscription(subscription(desktop));
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/new"));
      const { breakUntil } = service.wellbeing.status();
      await service.wellbeing.change({ action: "resume", breakUntil: breakUntil - 1 });
      expect(service.wellbeing.status().breakUntil).toBe(breakUntil);
      expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
      await service.wellbeing.change({ action: "resume", breakUntil });
      await vi.waitFor(() => expect(service.wellbeing.status().queued).toBe(0));
      expect(webPushMocks.sendNotification).toHaveBeenCalledOnce();
      expect(webPushMocks.sendNotification.mock.calls[0]![0].endpoint).toBe(desktop);
      await service.wellbeing.close();
    });

    it("releases a transiently failed endpoint after restart without repeating successful devices", async () => {
      const service = new WebPushService(createConfig(fixture.tempDir));
      await service.initialize();
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/stale"));
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/ok"));
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/retry"));
      webPushMocks.sendNotification.mockImplementation(async ({ endpoint }) => {
        if (endpoint.endsWith("stale")) throw { statusCode: 410 };
        if (endpoint.endsWith("retry")) throw new Error("temporary outage");
      });
      const { breakUntil } = await service.wellbeing.change({ action: "start", minutes: 30 });
      await service.notifyAgentCompleted(reply("one"));
      await service.wellbeing.change({ action: "resume", breakUntil });
      await vi.waitFor(() => expect(failure).toHaveBeenCalled());
      await service.wellbeing.close();
      expect(service.wellbeing.status().queued).toBe(1);
      expect(await persistedEndpoints()).toEqual([
        "https://fcm.googleapis.com/ok",
        "https://fcm.googleapis.com/retry",
      ]);
      const topic = webPushMocks.sendNotification.mock.calls[0]![2].topic;
      expect(topic).toMatch(/^[a-zA-Z0-9_-]{32}$/);
      webPushMocks.sendNotification.mockReset();
      const restarted = new WebPushService(createConfig(fixture.tempDir));
      await restarted.initialize();
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(webPushMocks.sendNotification).toHaveBeenCalledOnce();
      const [device, , options] = webPushMocks.sendNotification.mock.calls[0]!;
      expect(device.endpoint).toBe("https://fcm.googleapis.com/retry");
      expect(options.topic).toBe(topic);
      await restarted.wellbeing.close();
    });

    it("retires 403 subscriptions at opening and preserves transient deliveries across restart", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date("2026-12-20T04:59:30Z"));
      const config = createConfig(fixture.tempDir);
      config.workingHours = {
        timeZone: "Europe/Stockholm",
        days: [1, 2, 3, 4, 5, 6, 7],
        start: "06:00",
        end: "22:50",
      };
      const service = new WebPushService(config);
      await service.initialize();
      const revoked = "https://fcm.googleapis.com/revoked";
      const healthy = "https://web.push.apple.com/healthy";
      const temporary = "https://fcm.googleapis.com/unavailable";
      for (const endpoint of [revoked, healthy, temporary])
        await service.upsertSubscription(subscription(endpoint));

      const attempts: Array<[string, string]> = [];
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      webPushMocks.sendNotification.mockImplementation(async ({ endpoint }, json) => {
        attempts.push([endpoint, JSON.parse(json).body]);
        if (endpoint === revoked) throw { statusCode: 403, body: "Forbidden" };
        if (endpoint === temporary) throw { statusCode: 503 };
      });

      await service.notifyAgentCompleted(reply("first"));
      await service.notifyAgentCompleted(reply("second"));
      expect(attempts).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() =>
        expect(attempts).toEqual([
          [revoked, "first"],
          [healthy, "first"],
          [temporary, "first"],
          [healthy, "second"],
        ]),
      );
      await service.close();
      expect(service.wellbeing.status().queued).toBe(2);
      expect(await persistedEndpoints()).toEqual([temporary, healthy]);
      expect(warning).toHaveBeenCalledExactlyOnceWith("Retiring push subscription (HTTP 403)");
      expect(failure).toHaveBeenCalledWith("Deferred push delivery failed (HTTP 503)");

      webPushMocks.sendNotification.mockReset();
      const restarted = new WebPushService(config);
      await restarted.initialize();
      expect(await restarted.upsertSubscription(subscription(revoked), true)).toBe(false);
      expect(await restarted.upsertSubscription(subscription(healthy), true)).toBe(true);
      const replacement = "https://fcm.googleapis.com/replacement";
      expect(await restarted.upsertSubscription(subscription(replacement))).toBe(true);
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(
        webPushMocks.sendNotification.mock.calls.map(([device, json]) => [
          device.endpoint,
          JSON.parse(json).body,
        ]),
      ).toEqual([
        [temporary, "first"],
        [temporary, "second"],
      ]);
      expect(await persistedEndpoints()).toEqual([replacement, temporary, healthy]);
      await restarted.close();
    });

    it("stops an in-flight deferred request cleanly and retains it for restart", async () => {
      const service = new WebPushService(createConfig(fixture.tempDir));
      await service.initialize();
      await service.upsertSubscription(subscription("https://fcm.googleapis.com/device"));
      const { breakUntil } = await service.wellbeing.change({ action: "start", minutes: 5 });
      await service.notifyAgentCompleted(reply("while paused"));
      const sending = Promise.withResolvers<void>();
      webPushMocks.sendNotification.mockImplementation(async (_subscription, _json, options) => {
        const request = Promise.withResolvers<never>();
        vi.spyOn(options.agent, "destroy").mockImplementation(() => {});
        sending.resolve();
        return request.promise;
      });
      await service.wellbeing.change({ action: "resume", breakUntil });
      await sending.promise;
      await service.close();
      expect(service.wellbeing.status().queued).toBe(1);

      webPushMocks.sendNotification.mockReset();
      const restarted = new WebPushService(createConfig(fixture.tempDir));
      await restarted.initialize();
      await vi.waitFor(() => expect(restarted.wellbeing.status().queued).toBe(0));
      expect(webPushMocks.sendNotification).toHaveBeenCalledOnce();
      await restarted.close();
    });
  });
}
