import { execFileSync } from "node:child_process";
import { Browser, expect, Page, test } from "@playwright/test";
import {
    expectMediaFlowing,
    expectSlotOff,
    newUser,
    slotTitle,
    startMediaGapMonitor,
    startStream,
    stopMediaGapMonitor,
    stopStream,
    takeStream,
    TestUser,
    waitForStreamReady,
} from "./helpers";

// Streams must survive backend restarts (docs/refactoring-plan.md, "Streams survive backend restarts").
//
// These tests restart the backend's Docker container, so they must never run at the same time as
// other tests: playwright.config.ts puts this file in its own project ("backend-restart"), which
// runs after all the other tests, one test at a time.
// Run only these with: yarn test:e2e:restart

const BACKEND_CONTAINER = process.env.E2E_BACKEND_CONTAINER ?? "gikopoi2-backend-1";
const SLOT = 0;
const AV = { video: true, audio: true };
// The backend persists logged in users every 5 seconds (persistInterval in src/backend/main.ts);
// users that weren't persisted yet can't log back in after a restart.
const USER_PERSIST_WAIT_MS = 6_000;

let users: TestUser[] = [];

test.beforeEach(() => test.setTimeout(240_000));

test.afterEach(async () =>
{
    for (const u of users)
        await u.context.close().catch(() => {});
    users = [];
    // In case a test failed while the backend was stopped
    docker("start", BACKEND_CONTAINER);
    await waitForBackendUp();
});

async function user(browser: Browser, prefix: string, roomId: string)
{
    const u = await newUser(browser, prefix, roomId);
    users.push(u);
    return u;
}

function docker(...args: string[])
{
    execFileSync("docker", args, { stdio: "pipe", timeout: 120_000 });
}

function backendVersionUrl()
{
    const baseURL = test.info().project.use.baseURL ?? "http://localhost:5173";
    return new URL("/api/version", baseURL).toString();
}

async function isBackendUp()
{
    try
    {
        const response = await fetch(backendVersionUrl(), { signal: AbortSignal.timeout(2_000) });
        return response.ok;
    }
    catch
    {
        return false;
    }
}

async function waitForBackendUp()
{
    await expect.poll(isBackendUp, { timeout: 120_000, intervals: [500] }).toBe(true);
}

function connectionLostIndicator(page: Page)
{
    return page.locator("#stage > h2.big-red-alert").filter({ hasText: "Reconnecting..." });
}

// Waits until the page's socket is connected again after the restart, and that the server
// accepted it (the user was restored instead of being refused).
async function expectReconnected(page: Page)
{
    await expect(connectionLostIndicator(page)).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator("#stage > h2").filter({ hasText: "Connection Lost, please refresh the page." }),
        "the server refused the user after the restart").toHaveCount(0);
    await expect(page.locator("#stream-section")).toBeVisible();
}

// Restarts the backend container; resolves once the backend answers HTTP requests again.
// Also checks that the given pages noticed that the connection was lost, to be sure that the
// restart really happened while they were connected.
async function restartBackend(pages: Page[])
{
    const connectionLostSeen = pages.map(p =>
        expect(connectionLostIndicator(p)).toBeVisible({ timeout: 60_000 }));
    const start = Date.now();
    docker("restart", BACKEND_CONTAINER);
    await waitForBackendUp();
    await Promise.all(connectionLostSeen);
    return Date.now() - start;
}

async function expectSlotLive(publisher: TestUser, watcher: TestUser, watcherHasTaken: boolean)
{
    await expect(slotTitle(publisher.page, SLOT)).toContainText(publisher.name);
    await expect(publisher.page.locator("#stop-streaming-button-" + SLOT)).toBeVisible();
    await expect(slotTitle(watcher.page, SLOT)).toContainText(publisher.name);
    if (watcherHasTaken)
    {
        await expect(watcher.page.locator("#drop-stream-button-" + SLOT)).toBeVisible();
        await expect(watcher.page.locator("#video-container-" + SLOT)).toBeVisible();
    }
}

function report(name: string, value: string)
{
    test.info().annotations.push({ type: name, description: value });
    console.log(test.info().title + ": " + name + ": " + value);
}

test("watcher keeps receiving media while the backend restarts, and the stream can still be stopped", async ({ browser }) =>
{
    const room = "radio_room3";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);
    await watcher.page.waitForTimeout(USER_PERSIST_WAIT_MS);

    await startMediaGapMonitor(watcher.page);
    const restartMs = await restartBackend([publisher.page, watcher.page]);
    report("backend restart took", restartMs + " ms");

    await expectReconnected(publisher.page);
    await expectReconnected(watcher.page);

    // Keep measuring for a while after the reconnection, to give any delayed teardown time to
    // happen; measure before asserting anything, so that the gap is reported even on failure.
    await watcher.page.waitForTimeout(8_000);
    const gaps = await stopMediaGapMonitor(watcher.page);
    report("largest gap in received media", gaps.maxGapMs + " ms over " + gaps.durationMs + " ms, "
        + "no media for the last " + gaps.currentGapMs + " ms (" + gaps.totalBytes + " bytes received)");

    // The slot is still live for both and media still flows.
    await expectSlotLive(publisher, watcher, true);
    await expectMediaFlowing(watcher.page, SLOT, AV);
    expect(gaps.maxGapMs, "largest interval without received media during the restart").toBeLessThan(3_000);

    // Stopping the stream still works after the restart.
    await stopStream(publisher.page, SLOT);
    await expectSlotOff(watcher.page, SLOT);
    await expectSlotOff(publisher.page, SLOT);
});

test("publisher's tab closes while the backend is down: the slot is freed after the backend comes back", async ({ browser }) =>
{
    const room = "takadai";
    const publisher = await user(browser, "pub", room);
    const watcher = await user(browser, "watch", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcher.page, SLOT);
    await takeStream(watcher.page, SLOT);
    await expectMediaFlowing(watcher.page, SLOT, AV);
    await watcher.page.waitForTimeout(USER_PERSIST_WAIT_MS);

    const connectionLostSeen = expect(connectionLostIndicator(watcher.page)).toBeVisible({ timeout: 60_000 });
    docker("stop", BACKEND_CONTAINER);
    await connectionLostSeen;

    // Crash the publisher's tab while the backend is down.
    const cdp = await publisher.context.newCDPSession(publisher.page);
    cdp.send("Page.crash").catch(() => {});
    await publisher.page.waitForEvent("crash", { timeout: 10_000 });

    docker("start", BACKEND_CONTAINER);
    await waitForBackendUp();
    const backendUpAt = Date.now();
    await expectReconnected(watcher.page);

    // The design has a ~30 s grace period for publishers that don't reconnect, and the gateway ends
    // streams without a publisher after 60 s; allow for both.
    await expect(slotTitle(watcher.page, SLOT)).toHaveText("OFF", { timeout: 120_000 });
    report("slot freed after backend came back", (Date.now() - backendUpAt) + " ms");
    await expectSlotOff(watcher.page, SLOT);
    await expect(watcher.page.locator("#start-video-streaming-button-" + SLOT)).toBeVisible();
});

test("a watcher who takes the stream after the backend restarted receives media", async ({ browser }) =>
{
    const room = "meganeya";
    const publisher = await user(browser, "pub", room);
    // Logged in before the restart, takes the stream only after it.
    const watcherBefore = await user(browser, "watchold", room);

    await startStream(publisher.page, SLOT);
    await waitForStreamReady(watcherBefore.page, SLOT);
    await watcherBefore.page.waitForTimeout(USER_PERSIST_WAIT_MS);

    const restartMs = await restartBackend([publisher.page, watcherBefore.page]);
    report("backend restart took", restartMs + " ms");
    await expectReconnected(publisher.page);
    await expectReconnected(watcherBefore.page);
    await expectSlotLive(publisher, watcherBefore, false);

    await waitForStreamReady(watcherBefore.page, SLOT);
    await takeStream(watcherBefore.page, SLOT);
    await expectMediaFlowing(watcherBefore.page, SLOT, AV);

    // A user who logs in after the restart can watch too.
    const watcherAfter = await user(browser, "watchnew", room);
    await expect(slotTitle(watcherAfter.page, SLOT)).toContainText(publisher.name);
    await waitForStreamReady(watcherAfter.page, SLOT);
    await takeStream(watcherAfter.page, SLOT);
    await expectMediaFlowing(watcherAfter.page, SLOT, AV);

    await stopStream(publisher.page, SLOT);
    await expectSlotOff(watcherBefore.page, SLOT);
    await expectSlotOff(watcherAfter.page, SLOT);
});
