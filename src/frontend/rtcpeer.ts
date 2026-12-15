import type { MediaGatewayGrantDto } from "../common/common-types"

export class MediaGatewayError extends Error
{
    constructor(public status: number, message: string)
    {
        super("Media gateway error " + status + ": " + message)
    }
}

// A connection to the media gateway, either to publish a stream or to watch one.
// The offer is sent to the gateway with a single HTTP POST and the answer comes back
// in the response (WHIP/WHEP style). The gateway is ICE-lite with a public address,
// so no STUN servers are needed and no candidates are exchanged: the gateway's only
// candidate is in its answer, and it learns the browser's address from the browser's
// connectivity checks.
export class RTCPeer
{
    public conn: RTCPeerConnection | null = null
    private sessionUrl: string | null = null
    private hasStartedNegotiation = false

    // Called when publishing or watching fails before the connection is established
    // (for example the gateway replied with an error, or couldn't be reached).
    public onFailure: (error: any) => void = (error) => console.error(error)

    public open()
    {
        if (this.conn !== null) return;
        this.conn = new RTCPeerConnection();
    }

    // Closes the connection. If endSession is true, the gateway is also told to close
    // its side (for a publisher, that ends the stream for all watchers). It's false when
    // the connection failed and the client is going to reconnect: the gateway notices
    // the failure on its own, and a new publisher session replaces the old one.
    public close(endSession: boolean = true)
    {
        if (this.conn === null) return;
        this.conn.close()
        this.conn = null
        if (endSession && this.sessionUrl)
            deleteSession(this.sessionUrl)
        this.sessionUrl = null
    }

    public async publish(grant: MediaGatewayGrantDto, mediaStream: MediaStream)
    {
        const conn = this.conn
        if (conn === null || this.hasStartedNegotiation) return;
        this.hasStartedNegotiation = true
        for (const track of mediaStream.getTracks())
            conn.addTrack(track, mediaStream)
        await this.negotiate(conn, grant, "publish")
    }

    public async watch(grant: MediaGatewayGrantDto)
    {
        const conn = this.conn
        // A late reply to an earlier take request may arrive after a new one was sent:
        // only the first grant is used.
        if (conn === null || this.hasStartedNegotiation) return;
        this.hasStartedNegotiation = true
        conn.addTransceiver("audio", { direction: "recvonly" })
        conn.addTransceiver("video", { direction: "recvonly" })
        await this.negotiate(conn, grant, "watch")
    }

    private async negotiate(conn: RTCPeerConnection, grant: MediaGatewayGrantDto, role: "publish" | "watch")
    {
        try
        {
            const offer = await conn.createOffer()
            await conn.setLocalDescription(offer)

            const url = grant.gatewayUrl.replace(/\/$/, "") + "/v1/" + role + "/" + encodeURIComponent(grant.streamKey)
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/sdp",
                    "Authorization": "Bearer " + grant.token,
                },
                body: offer.sdp,
            })
            const body = await response.text()
            if (response.status != 201)
                throw new MediaGatewayError(response.status, body)

            const location = response.headers.get("Location")
            const sessionUrl = location ? new URL(location, url).toString() : null

            if (this.conn !== conn)
            {
                // Closed while waiting for the gateway: close the session that was just created
                if (sessionUrl) deleteSession(sessionUrl)
                return
            }
            this.sessionUrl = sessionUrl
            await conn.setRemoteDescription({ type: "answer", sdp: body })
        }
        catch (error)
        {
            if (this.conn !== conn) return // closed on purpose, nothing to report
            this.onFailure(error)
        }
    }
}

function deleteSession(sessionUrl: string)
{
    // Best effort. keepalive lets the request complete even if the page is closing.
    fetch(sessionUrl, { method: "DELETE", keepalive: true })
        .catch(error => console.error("Error closing media gateway session", error))
}
