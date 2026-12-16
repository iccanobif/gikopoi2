# Streams protocol

Streams go through the media gateway (see "Design: media gateway" in `refactoring-plan.md`).
The socket.io messages only decide who may publish or watch; the browser then negotiates
WebRTC directly with the gateway with one HTTP POST.

-> = from client to server
<- = from server to client

```
MediaGatewayGrantDto: { gatewayUrl, streamKey, token }   // token: JWT valid for 30 seconds

// Streaming
    -> user-want-to-stream({ streamSlotId, withVideo, withSound, isVisibleOnlyToSpecificUsers,
                             streamIsVtuberMode, isNicoNicoMode, info })
    <- server-ok-to-stream(grant: MediaGatewayGrantDto)
           client: POST {gatewayUrl}/v1/publish/{streamKey} with the SDP offer
    <- server-not-ok-to-stream(reason: string)
    <- server-update-current-room-streams(StreamSlotDto[])  // isReady becomes true when the gateway
                                                            // tells the backend the publisher is connected

    -> user-want-to-reconnect-stream(streamSlotId)  // the streamer's connection to the gateway dropped
    <- server-ok-to-stream(grant)                   // same streamKey, new token

    -> user-want-to-stop-stream()  // each user can stream in at most one slot
    -> user-update-allowed-listener-ids(userIds: string[])  // listeners not in the list are kicked

// Watching
    -> user-want-to-take-stream(streamSlotId)
    <- server-ok-to-take-stream(streamSlotId, grant: MediaGatewayGrantDto)
           client: POST {gatewayUrl}/v1/watch/{streamKey} with a recvonly SDP offer
    <- server-not-ok-to-take-stream(streamSlotId)
    -> user-want-to-drop-stream(streamSlotId)
```

Streams are stopped by the server when the streamer changes room or disconnects, and listeners are
dropped when they leave the room.

Streams survive server restarts: the server rebuilds its stream slots from the media gateways
before accepting connections, so the `server-update-current-room-state` a client receives when its
socket reconnects already contains them. Streamers and listeners whose socket doesn't reconnect
within 30 seconds are removed. A client whose media connection fails while the socket is down
sends `user-want-to-reconnect-stream` (or drop + take) after the socket reconnects. See "Streams
survive backend restarts" in `refactoring-plan.md`.
