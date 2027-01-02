import { Browser, BrowserContext, expect, Page } from "@playwright/test";

// Helpers for the stream end-to-end tests. They only drive the UI (ids from index.html and the
// popup components) and observe WebRTC through standard browser APIs, so they don't depend on
// which media server is behind the backend.

let userCounter = 0;

// Usernames are limited to 20 characters (see login.vue)
export function uniqueName(prefix: string): string
{
    userCounter++;
    const suffix = Math.random().toString(36).slice(2, 7) + userCounter.toString(36);
    return (prefix.slice(0, 20 - suffix.length - 1) + "_" + suffix);
}

declare global
{
    interface Window
    {
        __e2ePeerConnections: RTCPeerConnection[]
    }
}

// Records every RTCPeerConnection created by the page, regardless of who creates it.
function recordPeerConnections()
{
    const Original = window.RTCPeerConnection;
    if (!Original || (Original as any).__e2eWrapped) return;
    window.__e2ePeerConnections = [];
    class RecordedRTCPeerConnection extends Original
    {
        constructor(...args: any[])
        {
            super(...(args as [RTCConfiguration?]));
            window.__e2ePeerConnections.push(this);
        }
    }
    (RecordedRTCPeerConnection as any).__e2eWrapped = true;
    window.RTCPeerConnection = RecordedRTCPeerConnection as any;
}

export interface TestUser
{
    name: string
    context: BrowserContext
    page: Page
}

export async function newUser(browser: Browser, namePrefix: string, roomId: string): Promise<TestUser>
{
    const context = await browser.newContext({ permissions: ["camera", "microphone"], locale: "en-US" });
    await context.addInitScript(recordPeerConnections);
    // Avoid the notification permission request after login.
    await context.addInitScript(() => localStorage.setItem("showNotifications", "false"));
    const page = await context.newPage();
    page.on("dialog", d => d.dismiss().catch(() => {}));
    const name = uniqueName(namePrefix);
    await login(page, name, roomId);
    return { name, context, page };
}

export async function login(page: Page, name: string, roomId: string)
{
    await page.goto("/?areaid=for&roomid=" + encodeURIComponent(roomId));
    await page.locator("#username-textbox").fill(name);
    await page.locator("#login-button").click();
    await expect(page.locator("#stream-section")).toBeVisible();
    // Wait until the room's stream slots have been received from the server.
    await expect(page.locator("#start-video-streaming-button-0, #take-stream-button-0, #drop-stream-button-0, #stop-streaming-button-0").first()).toBeAttached();
}

export type StreamMode = "video_sound" | "sound" | "video";

export async function startStream(page: Page, slot: number, options: { mode?: StreamMode, specificUsers?: boolean } = {})
{
    const mode = options.mode ?? "video_sound";
    await page.locator("#start-video-streaming-button-" + slot).click();

    const settingsPopup = page.locator("#outbound-stream-settings-popup");
    await expect(settingsPopup).toBeVisible();
    await settingsPopup.locator({
        video_sound: "#stream-form-video-sound-mode",
        sound: "#stream-form-sound-only-mode",
        video: "#stream-form-video-only-mode",
    }[mode]).check();
    if (mode != "sound")
        await settingsPopup.locator("#stream-form-screen-capture").uncheck();
    await settingsPopup.locator(options.specificUsers
        ? "#stream-form-visible-only-to-specific-users"
        : "#stream-form-visible-to-all-room").check();
    await settingsPopup.locator(".popup-buttons button").first().click();

    // Device selection popup: select the first fake device of each kind, unless the popup
    // already selected one.
    const deviceRadios = page.locator("input[name=audio-device], input[name=video-device]");
    await expect(deviceRadios.first()).toBeVisible();
    for (const name of ["audio-device", "video-device"])
    {
        const radios = page.locator(`input[name=${name}]`);
        if (await radios.count() && !(await page.locator(`input[name=${name}]:checked`).count()))
            await radios.first().check();
    }
    await deviceRadios.first().locator("xpath=ancestor::fieldset[contains(@class, 'popup')]")
        .locator(".popup-buttons button").first().click();
    await expect(deviceRadios).toHaveCount(0);

    // The server accepted the stream: the slot now shows the streamer's name instead of "OFF".
    await expect(slotTitle(page, slot)).not.toHaveText("OFF");
    await expect(page.locator("#stop-streaming-button-" + slot)).toBeVisible();
}

export async function stopStream(page: Page, slot: number)
{
    await page.locator("#stop-streaming-button-" + slot).click();
    await expect(page.locator("#stop-streaming-button-" + slot)).toHaveCount(0);
}

export async function takeStream(page: Page, slot: number)
{
    const button = page.locator("#take-stream-button-" + slot);
    await expect(button).toBeVisible();
    await button.click();
    await expect(page.locator("#drop-stream-button-" + slot)).toBeVisible();
}

export async function dropStream(page: Page, slot: number)
{
    await page.locator("#drop-stream-button-" + slot).click();
    await expect(page.locator("#drop-stream-button-" + slot)).toHaveCount(0);
}

// Waits until the publisher's stream is "ready" for others, i.e. its take button turns red.
export async function waitForStreamReady(page: Page, slot: number)
{
    await expect(
        page.locator("#take-stream-button-" + slot + ".red-button, #drop-stream-button-" + slot).first(),
        "stream in slot " + slot + " never became ready (did the publisher's connection to the media server succeed?)"
    ).toBeVisible({ timeout: 30_000 });
}

export interface InboundStats
{
    connections: number
    openConnections: number
    audioBytes: number
    videoBytes: number
    framesDecoded: number
}

// Sums inbound-rtp stats over all the page's peer connections that aren't closed.
export async function getInboundStats(page: Page): Promise<InboundStats>
{
    return await page.evaluate(async () =>
    {
        const result = { connections: 0, openConnections: 0, audioBytes: 0, videoBytes: 0, framesDecoded: 0 };
        for (const pc of window.__e2ePeerConnections ?? [])
        {
            result.connections++;
            if (pc.connectionState == "closed" || pc.signalingState == "closed") continue;
            result.openConnections++;
            let stats: RTCStatsReport;
            try { stats = await pc.getStats(); } catch { continue; }
            stats.forEach((s: any) =>
            {
                if (s.type != "inbound-rtp") return;
                if (s.kind == "audio") result.audioBytes += s.bytesReceived ?? 0;
                if (s.kind == "video")
                {
                    result.videoBytes += s.bytesReceived ?? 0;
                    result.framesDecoded += s.framesDecoded ?? 0;
                }
            });
        }
        return result;
    });
}

export async function receivedVideoHasSrcObject(page: Page, slot: number): Promise<boolean>
{
    return await page.locator("#received-video-" + slot).evaluate((v: HTMLVideoElement) =>
    {
        const stream = v.srcObject as MediaStream | null;
        return !!stream && stream.getTracks().some(t => t.readyState == "live");
    });
}

// What the slot's <video> element is playing: the live tracks of its srcObject, and whether it
// has video frames to show.
export async function getReceivedVideoElementState(page: Page, slot: number): Promise<{ tracks: string[], showsVideo: boolean }>
{
    return await page.locator("#received-video-" + slot).evaluate((v: HTMLVideoElement) =>
    {
        const stream = v.srcObject as MediaStream | null;
        const tracks = stream ? stream.getTracks().filter(t => t.readyState == "live").map(t => t.kind).sort() : [];
        return { tracks, showsVideo: v.videoWidth > 0 };
    });
}

// Asserts that inbound media keeps increasing on the watcher page, and that the slot's <video>
// element plays exactly the expected kinds of media.
export async function expectMediaFlowing(page: Page, slot: number, kinds: { video: boolean, audio: boolean })
{
    await expect.poll(() => receivedVideoHasSrcObject(page, slot), { timeout: 30_000 }).toBe(true);

    const expectedTracks = [...(kinds.audio ? ["audio"] : []), ...(kinds.video ? ["video"] : [])];
    await expect.poll(() => getReceivedVideoElementState(page, slot), { timeout: 30_000 })
        .toEqual({ tracks: expectedTracks, showsVideo: kinds.video });

    // Wait for the first packets, then check that the counters keep growing.
    await expect.poll(async () =>
    {
        const s = await getInboundStats(page);
        return (!kinds.video || (s.videoBytes > 0 && s.framesDecoded > 0)) && (!kinds.audio || s.audioBytes > 0);
    }, { timeout: 30_000 }).toBe(true);

    const before = await getInboundStats(page);
    await expect.poll(async () =>
    {
        const after = await getInboundStats(page);
        return (!kinds.video || (after.videoBytes > before.videoBytes && after.framesDecoded > before.framesDecoded + 10))
            && (!kinds.audio || after.audioBytes > before.audioBytes);
    }, { timeout: 15_000 }).toBe(true);

    if (!kinds.video)
    {
        const s = await getInboundStats(page);
        expect(s.videoBytes).toBe(0);
    }
}

// Asserts that no inbound media is being received anymore (the peer connection was closed,
// or at least nothing arrives on it).
export async function expectMediaNotFlowing(page: Page)
{
    let previous = await getInboundStats(page);
    await expect.poll(async () =>
    {
        const current = await getInboundStats(page);
        const stalled = current.audioBytes == previous.audioBytes && current.videoBytes == previous.videoBytes;
        previous = current;
        return stalled;
    }, { timeout: 20_000, intervals: [2_000] }).toBe(true);
}

export async function expectSlotOff(page: Page, slot: number)
{
    // The slot's title shows "OFF" when there's no active stream in it.
    await expect(slotTitle(page, slot)).toHaveText("OFF");
    await expect(page.locator("#video-container-" + slot)).toBeHidden();
}

export function slotTitle(page: Page, slot: number)
{
    return page.locator("#stream-section > div").nth(slot).locator(".stream-title").first();
}

export async function openUserList(page: Page)
{
    await page.locator("#btn-list").click();
    await expect(page.locator("#user-list-popup")).toBeVisible();
}

export async function closeUserList(page: Page)
{
    await page.locator("#user-list-popup .popup-buttons button").click();
    await expect(page.locator("#user-list-popup")).toHaveCount(0);
}

export function userListRow(page: Page, userName: string)
{
    return page.locator("#user-list-popup tr[id^=user-list-element-]").filter({ hasText: userName });
}

export async function changeRoom(page: Page, roomId: string)
{
    await page.locator("#btn-rula").click();
    const row = page.locator("#room-tr-" + roomId);
    await expect(row).toBeVisible();
    await row.dblclick();
    await expect(page.locator("#rula-popup")).toHaveCount(0);
}

// Private streams: the publisher allows ("Show stream") or revokes a user from the user list popup.
export async function setUserAllowedToWatch(publisherPage: Page, userName: string, allowed: boolean)
{
    await openUserList(publisherPage);
    const row = userListRow(publisherPage, userName);
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: allowed ? "Show stream" : "Revoke stream" }).click();
    await expect(row.getByRole("button", { name: allowed ? "Revoke stream" : "Show stream" })).toBeVisible();
    await closeUserList(publisherPage);
}

// Samples the page's inbound RTP byte counters every 200 ms, to measure the longest interval
// during which no new media arrived. A connection replaced by a new one still counts as
// "media arriving" as soon as the new one receives bytes.
export async function startMediaGapMonitor(page: Page)
{
    await page.evaluate(() =>
    {
        const w = window as any;
        const lastBytes = new Map<RTCPeerConnection, number>();
        const monitor = { startTime: Date.now(), lastIncrease: Date.now(), maxGap: 0, maxGapEndedAt: 0, totalIncrease: 0, timer: 0 };
        w.__e2eGapMonitor = monitor;
        let busy = false;
        monitor.timer = window.setInterval(async () =>
        {
            if (busy) return;
            busy = true;
            try
            {
                let increased = false;
                for (const pc of window.__e2ePeerConnections ?? [])
                {
                    if (pc.connectionState == "closed") continue;
                    let bytes = 0;
                    try
                    {
                        (await pc.getStats()).forEach((s: any) =>
                        {
                            if (s.type == "inbound-rtp") bytes += s.bytesReceived ?? 0;
                        });
                    }
                    catch { continue; }
                    const previous = lastBytes.get(pc) ?? 0;
                    if (bytes > previous)
                    {
                        increased = true;
                        monitor.totalIncrease += bytes - previous;
                    }
                    lastBytes.set(pc, bytes);
                }
                const now = Date.now();
                if (increased)
                    monitor.lastIncrease = now;
                const gap = now - monitor.lastIncrease;
                if (gap > monitor.maxGap)
                {
                    monitor.maxGap = gap;
                    monitor.maxGapEndedAt = now - monitor.startTime;
                }
            }
            finally
            {
                busy = false;
            }
        }, 200);
    });
}

export interface MediaGapReport
{
    durationMs: number
    maxGapMs: number
    // Gap still open when the monitor was stopped (media not arriving anymore)
    currentGapMs: number
    totalBytes: number
}

export async function stopMediaGapMonitor(page: Page): Promise<MediaGapReport>
{
    return await page.evaluate(() =>
    {
        const monitor = (window as any).__e2eGapMonitor;
        clearInterval(monitor.timer);
        const now = Date.now();
        return {
            durationMs: now - monitor.startTime,
            maxGapMs: Math.max(monitor.maxGap, now - monitor.lastIncrease),
            currentGapMs: now - monitor.lastIncrease,
            totalBytes: monitor.totalIncrease,
        };
    });
}

// Closes the page's socket.io connection as if the network dropped it (the server sees a
// "transport close", not a deliberate disconnection). The WebRTC connections are untouched.
// With reconnect: false, socket.io's automatic reconnection is disabled first, so the socket
// stays down.
export async function dropSocket(page: Page, options: { reconnect: boolean })
{
    await page.evaluate((reconnect) =>
    {
        const socket = (window as any).vueApp._instance.proxy.roomSession.socket;
        if (!reconnect)
            socket.io.reconnection(false);
        socket.io.engine.close();
    }, options.reconnect);
}

export async function isSocketConnected(page: Page): Promise<boolean>
{
    return await page.evaluate(() => !!(window as any).vueApp._instance.proxy.roomSession.socket?.connected);
}
