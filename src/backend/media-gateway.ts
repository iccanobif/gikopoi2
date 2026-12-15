// The only code that talks to the media gateways (see gateway/ and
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

// Issues the token that lets a user publish or watch a stream. It's an HS256 JWT,
// verified by the gateway with the shared mediaGatewaySecret.
export function issueToken(userId: string, streamKey: string, role: MediaGatewayRole): string
{
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({
        sub: userId,
        stream: streamKey,
        role,
        iat: now,
        exp: now + tokenTtlSeconds,
    })).toString("base64url")
    const signature = createHmac("sha256", settings.mediaGatewaySecret)
        .update(header + "." + payload)
        .digest("base64url")
    return header + "." + payload + "." + signature
}

export function createGrant(gateway: MediaGatewaySettings, userId: string, streamKey: string, role: MediaGatewayRole): MediaGatewayGrantDto
{
    return {
        gatewayUrl: gateway.publicUrl,
        streamKey,
        token: issueToken(userId, streamKey, role),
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

async function adminRequest(gateway: MediaGatewaySettings, method: string, path: string): Promise<Response>
{
    const response = await fetch(gateway.adminUrl.replace(/\/$/, "") + path, {
        method,
        headers: { "Authorization": "Bearer " + settings.mediaGatewayAdminSecret },
        signal: AbortSignal.timeout(adminRequestTimeout),
    })
    if (!response.ok)
        throw new Error("Media gateway " + gateway.id + " replied " + response.status + " to " + method + " " + path)
    return response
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
        await adminRequest(gateway, "DELETE", "/v1/admin/streams/" + encodeURIComponent(streamKey))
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

export function kickWatcher(gatewayId: string, streamKey: string, userId: string): Promise<void>
{
    const gateway = getGateway(gatewayId)
    if (!gateway) return Promise.resolve()

    const kickKey = streamKey + "|" + userId
    const previousKick = pendingKicks.get(kickKey) ?? Promise.resolve()
    const kick = previousKick.then(async () =>
    {
        try
        {
            log.info("Media gateway", gatewayId, "kicking watcher", userId, "from stream", streamKey)
            await adminRequest(gateway, "DELETE", "/v1/admin/streams/" + encodeURIComponent(streamKey)
                + "/watchers/" + encodeURIComponent(userId))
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
const gatewayHealth: { [gatewayId: string]: { isHealthy: boolean, failures: number, instanceId: string | null } } = {}

export function startHealthPolling(onGatewayLost: (gatewayId: string) => Promise<void>)
{
    for (const gateway of settings.mediaGateways)
        gatewayHealth[gateway.id] = { isHealthy: true, failures: 0, instanceId: null }

    const checkGateway = async (gateway: MediaGatewaySettings) =>
    {
        const health = gatewayHealth[gateway.id]
        let instanceId: string | null = null
        try
        {
            const response = await adminRequest(gateway, "GET", "/v1/health")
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
