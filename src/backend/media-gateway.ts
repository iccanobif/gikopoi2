// The only code that talks to the media gateways (see src/gateway/ and
// docs/refactoring-plan.md, "Design: media gateway").
import { createHmac, timingSafeEqual } from "crypto"
import log from "loglevel"
import { settings, MediaGatewaySettings } from "./settings.js"
import type { StreamSlot, MediaGatewayGrantDto } from "./types.js"

const tokenTtlSeconds = 30
const healthCheckInterval = 10 * 1000
const adminRequestTimeout = 5 * 1000

export type MediaGatewayRole = "publish" | "watch"

export function makeStreamKey(areaId: string, roomId: string, slotId: number, streamId: number): string
{
    return areaId + ":" + roomId + ":" + slotId + ":" + streamId
}

export function parseStreamKey(streamKey: string): { areaId: string, roomId: string, slotId: number, streamId: number } | null
{
    const parts = streamKey.split(":")
    if (parts.length != 4) return null
    const slotId = Number.parseInt(parts[2])
    const streamId = Number.parseInt(parts[3])
    if (Number.isNaN(slotId) || Number.isNaN(streamId)) return null
    return { areaId: parts[0], roomId: parts[1], slotId, streamId }
}

export function isMediaGatewayConfigured(): boolean
{
    return settings.mediaGateways.length > 0
}

export function getGateway(gatewayId: string | null): MediaGatewaySettings | null
{
    return settings.mediaGateways.find(g => g.id == gatewayId) ?? null
}

// The settings of a stream, stored on the gateway as an opaque JSON value (sent in the
// publish token and with updateStreamMetadata()), so that a restarted backend can
// rebuild the stream slot from GET /admin/streams.
export interface StreamMetadata
{
    publisherUserId: string
    withVideo: boolean | null
    withSound: boolean | null
    isVisibleOnlyToSpecificUsers: boolean | null
    allowedListenerIDs: string[]
    streamIsVtuberMode: boolean | null
    isNicoNicoMode: boolean | null
}

export function getStreamMetadata(stream: StreamSlot): StreamMetadata | null
{
    if (!stream.publisher) return null
    return {
        publisherUserId: stream.publisher.user.id,
        withVideo: stream.withVideo,
        withSound: stream.withSound,
        isVisibleOnlyToSpecificUsers: stream.isVisibleOnlyToSpecificUsers,
        allowedListenerIDs: stream.allowedListenerIDs,
        streamIsVtuberMode: stream.streamIsVtuberMode,
        isNicoNicoMode: stream.isNicoNicoMode,
    }
}

// Validates metadata read back from a gateway. Returns null if it's not usable.
export function parseStreamMetadata(value: unknown): StreamMetadata | null
{
    if (typeof value != "object" || value === null) return null
    const meta = value as Partial<StreamMetadata>
    const isBooleanOrNull = (v: unknown) => v === null || v === undefined || typeof v == "boolean"
    if (typeof meta.publisherUserId != "string"
        || !Array.isArray(meta.allowedListenerIDs) || !meta.allowedListenerIDs.every(id => typeof id == "string")
        || !isBooleanOrNull(meta.withVideo) || !isBooleanOrNull(meta.withSound)
        || !isBooleanOrNull(meta.isVisibleOnlyToSpecificUsers)
        || !isBooleanOrNull(meta.streamIsVtuberMode) || !isBooleanOrNull(meta.isNicoNicoMode))
        return null
    return {
        publisherUserId: meta.publisherUserId,
        withVideo: meta.withVideo ?? null,
        withSound: meta.withSound ?? null,
        isVisibleOnlyToSpecificUsers: meta.isVisibleOnlyToSpecificUsers ?? null,
        allowedListenerIDs: meta.allowedListenerIDs,
        streamIsVtuberMode: meta.streamIsVtuberMode ?? null,
        isNicoNicoMode: meta.isNicoNicoMode ?? null,
    }
}

// Strictly increasing millisecond timestamps, used to order token issuance and kicks
// (see kickWatcher()): a token issued before a kick always has a smaller timestamp
// than the kick, a token issued after it a larger one.
let lastTimestampMs = 0
function nextTimestampMs(): number
{
    lastTimestampMs = Math.max(Date.now(), lastTimestampMs + 1)
    return lastTimestampMs
}

// Issues the token that lets a user publish or watch a stream. It's an HS256 JWT,
// verified by the gateway with the shared mediaGatewaySecret. Publish tokens carry
// the stream's metadata, which the gateway stores.
export function issueToken(userId: string, streamKey: string, role: MediaGatewayRole, meta: StreamMetadata | null = null): string
{
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({
        sub: userId,
        stream: streamKey,
        role,
        iat: now,
        iatMs: nextTimestampMs(),
        exp: now + tokenTtlSeconds,
        ...(meta ? { meta } : {}),
    })).toString("base64url")
    const signature = createHmac("sha256", settings.mediaGatewaySecret)
        .update(header + "." + payload)
        .digest("base64url")
    return header + "." + payload + "." + signature
}

export function createGrant(gateway: MediaGatewaySettings, userId: string, streamKey: string, role: MediaGatewayRole, meta: StreamMetadata | null = null): MediaGatewayGrantDto
{
    return {
        gatewayUrl: gateway.url,
        streamKey,
        token: issueToken(userId, streamKey, role, meta),
    }
}

// Checks the Authorization header of a webhook call from a gateway.
export function isValidAdminAuthorization(authorizationHeader: string | undefined): boolean
{
    if (!authorizationHeader || !settings.mediaGatewayAdminSecret) return false
    const expected = Buffer.from("Bearer " + settings.mediaGatewayAdminSecret)
    const actual = Buffer.from(authorizationHeader)
    return actual.length == expected.length && timingSafeEqual(actual, expected)
}

// Least-used gateway: each stream weighs as much as its number of listeners or, if
// larger, 5, to give streams space to expand into. Gateways that failed their health
// checks are skipped, unless all of them did.
export function pickGateway(allStreamSlots: StreamSlot[]): MediaGatewaySettings | null
{
    const healthyGateways = settings.mediaGateways.filter(g => gatewayHealth[g.id]?.isHealthy ?? true)
    const candidates = healthyGateways.length ? healthyGateways : settings.mediaGateways
    if (!candidates.length) return null

    const usageWeights: { [gatewayId: string]: number } = Object.fromEntries(candidates.map(g => [g.id, 0]))
    for (const slot of allStreamSlots)
        if (slot.publisher !== null && slot.gatewayId !== null && slot.gatewayId in usageWeights)
            usageWeights[slot.gatewayId] += Math.max(slot.listeners.length, 5)

    return candidates.reduce((best, current) =>
        usageWeights[current.id] < usageWeights[best.id] ? current : best)
}

class AdminRequestError extends Error
{
    constructor(public status: number, message: string)
    {
        super(message)
    }
}

async function adminRequest(gateway: MediaGatewaySettings, method: string, path: string,
    options: { body?: unknown, timeout?: number } = {}): Promise<Response>
{
    const headers: Record<string, string> = { "Authorization": "Bearer " + settings.mediaGatewayAdminSecret }
    if (options.body !== undefined)
        headers["Content-Type"] = "application/json"
    const baseUrl = gateway.internalUrl ?? gateway.url
    const response = await fetch(baseUrl.replace(/\/$/, "") + path, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(options.timeout ?? adminRequestTimeout),
    })
    if (!response.ok)
        throw new AdminRequestError(response.status, "Media gateway " + gateway.id + " replied " + response.status + " to " + method + " " + path)
    return response
}

// Replaces the metadata the gateway keeps for a stream. A 404 means the publisher
// hasn't created the stream on the gateway yet: the metadata is sent again when it
// connects (see the publisher-connected webhook).
export async function updateStreamMetadata(gatewayId: string, streamKey: string, meta: StreamMetadata): Promise<void>
{
    const gateway = getGateway(gatewayId)
    if (!gateway) return
    try
    {
        await adminRequest(gateway, "PUT", "/admin/streams/" + encodeURIComponent(streamKey) + "/metadata", { body: meta })
    }
    catch (exc)
    {
        if (exc instanceof AdminRequestError && exc.status == 404) return
        log.error("updateStreamMetadata failed:", streamKey, String(exc))
    }
}

// Response of GET /admin/streams
export interface GatewaySessionInfo
{
    sessionId: string
    userId: string
    connected: boolean
}

export interface GatewayStreamInfo
{
    streamKey: string
    ready: boolean // the current publisher is connected and sending media
    announced: boolean // publisher-connected was sent at least once for this stream
    publisher: GatewaySessionInfo | null
    watchers: GatewaySessionInfo[]
    metadata: unknown
}

export interface GatewayStreamList
{
    instanceId: string
    streams: GatewayStreamInfo[]
}

// Lists the live streams of a gateway. Throws if the gateway can't be reached. The
// instanceId is remembered for health polling, so that a gateway restart after the
// listing is noticed.
export async function listStreams(gatewayId: string, timeout = adminRequestTimeout): Promise<GatewayStreamList>
{
    const gateway = getGateway(gatewayId)
    if (!gateway) throw new Error("Unknown media gateway " + gatewayId)
    const response = await adminRequest(gateway, "GET", "/admin/streams", { timeout })
    const list = await response.json() as GatewayStreamList
    if (typeof list?.instanceId != "string" || !Array.isArray(list.streams))
        throw new Error("Media gateway " + gatewayId + " sent an invalid stream list")
    gatewayHealth[gatewayId].instanceId = list.instanceId
    return list
}

// Closes the publisher and all the watchers of a stream. Errors are only logged: if the
// gateway is unreachable, the stream is gone anyway or will be ended by the gateway's
// own timeouts.
export async function endStream(gatewayId: string, streamKey: string): Promise<void>
{
    const gateway = getGateway(gatewayId)
    if (!gateway) return
    try
    {
        log.info("Media gateway", gatewayId, "ending stream", streamKey)
        await adminRequest(gateway, "DELETE", "/admin/streams/" + encodeURIComponent(streamKey))
    }
    catch (exc)
    {
        log.error("endStream failed:", streamKey, String(exc))
    }
}

// Kicks requested but not completed yet, by streamKey + userId. A new watch token for
// the same user and stream is issued only after the kick completed, otherwise a slow
// kick could close the user's new watcher session.
const pendingKicks = new Map<string, Promise<void>>()

// Closes the user's watcher sessions of the stream and revokes the watch tokens the
// user got for it until now, so that the user can't reconnect with one of them.
export function kickWatcher(gatewayId: string, streamKey: string, userId: string): Promise<void>
{
    const gateway = getGateway(gatewayId)
    if (!gateway) return Promise.resolve()

    // Taken now and not when the request is sent, which may be later if another kick
    // for the same user and stream is pending.
    const issuedBefore = nextTimestampMs()
    const kickKey = streamKey + "|" + userId
    const previousKick = pendingKicks.get(kickKey) ?? Promise.resolve()
    const kick = previousKick.then(async () =>
    {
        try
        {
            log.info("Media gateway", gatewayId, "kicking watcher", userId, "from stream", streamKey)
            await adminRequest(gateway, "DELETE", "/admin/streams/" + encodeURIComponent(streamKey)
                + "/watchers/" + encodeURIComponent(userId) + "?issuedBefore=" + issuedBefore)
        }
        catch (exc)
        {
            log.error("kickWatcher failed:", streamKey, userId, String(exc))
        }
    })
    pendingKicks.set(kickKey, kick)
    kick.finally(() =>
    {
        if (pendingKicks.get(kickKey) === kick)
            pendingKicks.delete(kickKey)
    })
    return kick
}

export async function waitForPendingKicks(streamKey: string, userId: string): Promise<void>
{
    await pendingKicks.get(streamKey + "|" + userId)
}

// Health polling. When a gateway stops answering, or restarts (its instanceId changes),
// all the streams it was relaying are gone, so onGatewayLost() is called to clear them.
const gatewayHealth: { [gatewayId: string]: { isHealthy: boolean, failures: number, instanceId: string | null } } =
    Object.fromEntries(settings.mediaGateways.map(g => [g.id, { isHealthy: true, failures: 0, instanceId: null }]))

export function startHealthPolling(onGatewayLost: (gatewayId: string) => Promise<void>)
{
    const checkGateway = async (gateway: MediaGatewaySettings) =>
    {
        const health = gatewayHealth[gateway.id]
        let instanceId: string | null = null
        try
        {
            const response = await adminRequest(gateway, "GET", "/health")
            instanceId = (await response.json()).instanceId ?? null
        }
        catch (exc)
        {
            health.failures++
            log.error("Media gateway", gateway.id, "health check failed:", String(exc))
            if (health.isHealthy && health.failures >= 2)
            {
                health.isHealthy = false
                log.error("Media gateway", gateway.id, "is down, clearing its streams")
                await onGatewayLost(gateway.id)
            }
            return
        }

        if (!health.isHealthy)
            log.info("Media gateway", gateway.id, "is up again")
        health.isHealthy = true
        health.failures = 0
        if (health.instanceId !== null && instanceId !== health.instanceId)
        {
            log.error("Media gateway", gateway.id, "restarted, clearing its streams")
            await onGatewayLost(gateway.id)
        }
        health.instanceId = instanceId
    }

    setInterval(() =>
    {
        for (const gateway of settings.mediaGateways)
            checkGateway(gateway).catch(exc => log.error("Media gateway health check error:", String(exc)))
    }, healthCheckInterval)
}
