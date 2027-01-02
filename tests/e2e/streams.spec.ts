import { Browser, expect, test } from "@playwright/test";
import {
    changeRoom,
    dropSocket,
    dropStream,
    expectMediaFlowing,
    expectMediaNotFlowing,
    expectSlotOff,
    getInboundStats,
    isSocketConnected,
    login,
    newUser,
    setUserAllowedToWatch,
    slotTitle,
    startStream,
    stopStream,
    takeStream,
    TestUser,
    uniqueName,
    waitForStreamReady,
} from "./helpers";

// End-to-end tests for streams. They go through the UI only and observe media with getStats(),
// so they should pass with any media server implementation behind the backend.
//
// Every test spawns its users in a room of its own (using the ?roomid= URL parameter), so that
// tests running in parallel don't see each other's streams.

const SLOT = 0;
const AV = { video: true, audio: true };

let users: TestUser[] = [];

test.afterEach(async () =>
{
    for (const u of users)
        await u.context.close().catch(() => {});
    users = [];
});

async function user(browser: Browser, prefix: string, roomId: string)
{
    const u = await newUser(browser, prefix, roomId);
    users.push(u);
    return u;
}

test("video+audio stream: a watcher in the same room receives media", async ({ browser }) =>
{
    const room = "bar";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT, { mode: "video_sound" });
    await expect(slotTitle(watcher.page, SLOT)).toContainText(publisher.name);
    await waitForStreamReady(watcher.page, SLOT);

    await takeStream(watcher.page, SLOT);
    await expect(watcher.page.locator("#received-video-" + SLOT)).toBeVisible();
    await expectMediaFlowing(watcher.page, SLOT, AV);
});

test("publisher stops the stream: the watcher's stream ends", async ({ browser }) =>
{
    const room = "bar_giko";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    await stopStream(publisher.page, SLOT);

    await expectSlotOff(watcher.page, SLOT);
    await expectSlotOff(publisher.page, SLOT);
    await expectMediaNotFlowing(watcher.page);
    // The slot is free again
    await expect(watcher.page.locator("#start-video-streaming-button-" + SLOT)).toBeVisible();
});

test("two watchers of the same stream both receive media", async ({ browser }) =>
{
    const room = "enkai";
    const publisher = await user(browser, "pub", room);
    const watcher1 = await user(browser, "watch1", room);
    const watcher2 = await user(browser, "watch2", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher1.page, SLOT);
    await waitForStreamReady(watcher2.page, SLOT);

    await takeStream(watcher1.page, SLOT);
    await expectMediaFlowing(watcher1.page, SLOT, AV);

    await takeStream(watcher2.page, SLOT);
    await expectMediaFlowing(watcher2.page, SLOT, AV);
    // The first watcher still receives media after the second one joined
    await expectMediaFlowing(watcher1.page, SLOT, AV);
});

test("publisher changes room: the stream stops for the watcher", async ({ browser }) =>
{
    const room = "izakaya774";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    await changeRoom(publisher.page, "kyougijou");

    await expectSlotOff(watcher.page, SLOT);
    await expectMediaNotFlowing(watcher.page);
    // The publisher isn't streaming anymore in the new room either
    await expect(publisher.page.locator("#stop-streaming-button-" + SLOT)).toHaveCount(0);
});

test("watcher drops the stream and takes it again", async ({ browser }) =>
{
    const room = "jinja";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    await dropStream(watcher.page, SLOT);
    await expect(watcher.page.locator("#video-container-" + SLOT)).toBeHidden();
    await expectMediaNotFlowing(watcher.page);

    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);
});

test("private stream: only allowed users can watch, revoking stops their media", async ({ browser }) =>
{
    const room = "taiikukan";
    const publisher = await user(browser, "pub", room);
    const allowed = await user(browser, "allowed", room);
    const notAllowed = await user(browser, "notallowed", room);

    await startStream(publisher.page, SLOT, { specificUsers: true });
    await expect(slotTitle(allowed.page, SLOT)).toContainText(publisher.name);
    await expect(slotTitle(notAllowed.page, SLOT)).toContainText(publisher.name);

    // Nobody is allowed yet: no take button for anyone.
    await expect(allowed.page.locator("#take-stream-button-" + SLOT)).toHaveCount(0);
    await expect(notAllowed.page.locator("#take-stream-button-" + SLOT)).toHaveCount(0);

    await setUserAllowedToWatch(publisher.page, allowed.name, true);

    await waitForStreamReady(allowed.page, SLOT);
    await takeStream(allowed.page, SLOT);
    await expectMediaFlowing(allowed.page, SLOT, AV);

    // The other user still can't take the stream and doesn't receive anything.
    await expect(notAllowed.page.locator("#take-stream-button-" + SLOT)).toHaveCount(0);
    await expect(notAllowed.page.locator("#video-container-" + SLOT)).toBeHidden();
    const notAllowedStats = await getInboundStats(notAllowed.page);
    expect(notAllowedStats.audioBytes + notAllowedStats.videoBytes).toBe(0);

    await setUserAllowedToWatch(publisher.page, allowed.name, false);

    await expect(allowed.page.locator("#video-container-" + SLOT)).toBeHidden();
    await expect(allowed.page.locator("#take-stream-button-" + SLOT)).toHaveCount(0);
    await expectMediaNotFlowing(allowed.page);
});

test("publisher's tab closes abruptly: the slot becomes free again", async ({ browser }) =>
{
    test.setTimeout(180_000);
    const room = "karaoke_box";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    // Crash the publisher's renderer process: no beforeunload, no "stop stream" message.
    const cdp = await publisher.context.newCDPSession(publisher.page);
    const closedAt = Date.now();
    // Page.crash never gets a response (the target is gone), so don't wait for it.
    cdp.send("Page.crash").catch(() => {});
    await publisher.page.waitForEvent("crash", { timeout: 10_000 });

    // The socket.io connection dies with the renderer, so the backend should notice quickly;
    // the timeout is generous enough to also cover socket.io's ping timeout (25s + 60s).
    await expect(slotTitle(watcher.page, SLOT)).toHaveText("OFF", { timeout: 100_000 });
    const elapsed = Date.now() - closedAt;
    test.info().annotations.push({ type: "slot freed after", description: elapsed + " ms" });
    console.log("Publisher crash: slot freed after " + elapsed + " ms");
    await expectSlotOff(watcher.page, SLOT);
    await expect(watcher.page.locator("#start-video-streaming-button-" + SLOT)).toBeVisible();
    await expectMediaNotFlowing(watcher.page);
});

test("audio-only stream: the watcher receives audio", async ({ browser }) =>
{
    const room = "school_international";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT, { mode: "sound" });
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);

    // No video is shown for an audio-only stream, but the audio controls are.
    await expect(watcher.page.locator("#volume-" + SLOT)).toBeVisible();
    await expect(watcher.page.locator("#video-container-" + SLOT)).toBeHidden();
    await expectMediaFlowing(watcher.page, SLOT, { video: false, audio: true });
});

test("video-only stream: the watcher receives and shows the video", async ({ browser }) =>
{
    const room = "yaneura";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT, { mode: "video" });
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);

    await expect(watcher.page.locator("#received-video-" + SLOT)).toBeVisible();
    await expectMediaFlowing(watcher.page, SLOT, { video: true, audio: false });
});

test("watcher whose connection to the gateway always fails gives up after 5 retries", async ({ browser }) =>
{
    const room = "yojouhan";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);

    // Make every watch request to the gateway fail right away, like a blocked request does.
    let watchRequests = 0;
    await watcher.context.route("**/watch/**", route =>
    {
        watchRequests++;
        return route.abort("blockedbyclient");
    });

    await watcher.page.locator("#take-stream-button-" + SLOT).click();

    // The first attempt is followed by 5 retries, 1, 1, 2, 3 and 4 seconds apart, so they're all
    // done in about 11 seconds.
    await expect.poll(() => watchRequests, { timeout: 30_000 }).toBeGreaterThanOrEqual(6);
    // Then the watcher gives up: no more attempts, and the stream is dropped and can be taken again.
    await watcher.page.waitForTimeout(8_000);
    expect(watchRequests).toBe(6);
    await expect(watcher.page.locator("#drop-stream-button-" + SLOT)).toHaveCount(0);
    await expect(watcher.page.locator("#take-stream-button-" + SLOT)).toBeVisible();

    // Once the gateway is reachable again, taking the stream works.
    await watcher.context.unroute("**/watch/**");
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);
});

// Must match publisherSocketReconnectGracePeriod in src/backend/main.ts
const PUBLISHER_SOCKET_GRACE_PERIOD_MS = 15_000;

test("publisher's socket drops and reconnects quickly: the stream keeps going", async ({ browser }) =>
{
    const room = "densha";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    await dropSocket(publisher.page, { reconnect: true });
    await expect.poll(() => isSocketConnected(publisher.page)).toBe(false);
    await expect(slotTitle(watcher.page, SLOT)).toContainText(publisher.name);
    await expect.poll(() => isSocketConnected(publisher.page), { timeout: 10_000 }).toBe(true);

    // Wait until the grace period would have expired, then check that nothing was torn down.
    await watcher.page.waitForTimeout(PUBLISHER_SOCKET_GRACE_PERIOD_MS + 3_000);
    await expect(slotTitle(watcher.page, SLOT)).toContainText(publisher.name);
    await expect(watcher.page.locator("#drop-stream-button-" + SLOT)).toBeVisible();
    await expectMediaFlowing(watcher.page, SLOT, AV);
    // The publisher's client still considers itself streaming, consistently with the server.
    await expect(publisher.page.locator("#stop-streaming-button-" + SLOT)).toBeVisible();
    await expect(slotTitle(publisher.page, SLOT)).toContainText(publisher.name);
    await expect(publisher.page.locator(".big-red-alert")).toHaveCount(0);

    // Stopping the stream still works after the reconnection.
    await stopStream(publisher.page, SLOT);
    await expectSlotOff(watcher.page, SLOT);
    await expectMediaNotFlowing(watcher.page);
});

test("publisher's socket drops and doesn't reconnect: the stream ends after the grace period", async ({ browser }) =>
{
    const room = "konbini";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    const droppedAt = Date.now();
    await dropSocket(publisher.page, { reconnect: false });
    await expect.poll(() => isSocketConnected(publisher.page)).toBe(false);

    // During the grace period the stream is still live for the watcher.
    // The publisher stays in the room meanwhile, so the slot still shows their name.
    await watcher.page.waitForTimeout(PUBLISHER_SOCKET_GRACE_PERIOD_MS / 2);
    await expect(slotTitle(watcher.page, SLOT)).toContainText(publisher.name);
    await expectMediaFlowing(watcher.page, SLOT, AV);

    await expect(slotTitle(watcher.page, SLOT)).toHaveText("OFF", { timeout: PUBLISHER_SOCKET_GRACE_PERIOD_MS + 10_000 });
    expect(Date.now() - droppedAt).toBeGreaterThanOrEqual(PUBLISHER_SOCKET_GRACE_PERIOD_MS - 1_000);
    await expectSlotOff(watcher.page, SLOT);
    await expectMediaNotFlowing(watcher.page);
    await expect(watcher.page.locator("#start-video-streaming-button-" + SLOT)).toBeVisible();
});

test("clients older than the minimum version can't start or take streams", async ({ browser }) =>
{
    const room = "kyougijou";
    const publisher = await user(browser, "pub", room);

    // Pretend to be an old client: the version a client reports comes from server_generated_bundle.js.
    const oldClientContext = await browser.newContext({ permissions: ["camera", "microphone"], locale: "en-US" });
    await oldClientContext.addInitScript(() => localStorage.setItem("showNotifications", "false"));
    await oldClientContext.route("**/api/server_generated_bundle.js", async route =>
    {
        const response = await route.fetch();
        const body = (await response.text()).replace(/window\.EXPECTED_SERVER_VERSION = .*/, "window.EXPECTED_SERVER_VERSION = 759");
        await route.fulfill({ response, body });
    });
    const oldClientPage = await oldClientContext.newPage();
    const oldClient: TestUser = { name: uniqueName("old"), context: oldClientContext, page: oldClientPage };
    users.push(oldClient);
    await login(oldClientPage, oldClient.name, room);

    const refreshMessage = "An update is ready, so please refresh this page.";

    // Taking a stream is refused, and the reason is written in the chat log.
    await startStream(publisher.page, SLOT);
    await waitForStreamReady(oldClientPage, SLOT);
    await oldClientPage.locator("#take-stream-button-" + SLOT).click();
    await expect(oldClientPage.locator("#chatLog .system-message", { hasText: refreshMessage })).toBeVisible();
    await expect(oldClientPage.locator("#drop-stream-button-" + SLOT)).toHaveCount(0);
    await expectMediaNotFlowing(oldClientPage);

    // Starting a stream is refused with an alert.
    await stopStream(publisher.page, SLOT);
    await expectSlotOff(oldClientPage, SLOT);
    await oldClientPage.locator("#start-video-streaming-button-" + SLOT).click();
    const settingsPopup = oldClientPage.locator("#outbound-stream-settings-popup");
    await expect(settingsPopup).toBeVisible();
    await settingsPopup.locator("#stream-form-video-sound-mode").check();
    await settingsPopup.locator("#stream-form-screen-capture").uncheck();
    await settingsPopup.locator(".popup-buttons button").first().click();
    const deviceRadios = oldClientPage.locator("input[name=audio-device], input[name=video-device]");
    await expect(deviceRadios.first()).toBeVisible();
    for (const name of ["audio-device", "video-device"])
        await oldClientPage.locator(`input[name=${name}]`).first().check();
    await deviceRadios.first().locator("xpath=ancestor::fieldset[contains(@class, 'popup')]")
        .locator(".popup-buttons button").first().click();
    await expect(oldClientPage.locator("#dialog-popup", { hasText: refreshMessage })).toBeVisible();
    await expectSlotOff(publisher.page, SLOT);
    await expect(oldClientPage.locator("#stop-streaming-button-" + SLOT)).toHaveCount(0);
});
