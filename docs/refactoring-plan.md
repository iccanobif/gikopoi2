## Frontend Refactor Plan (Incremental)

This document tracks the step-by-step migration of frontend HTML sections from `index.html` to Vue components.

Goal: reduce the monolithic root template while preserving behavior at every step.

Approach:
- Extract one UI slice at a time.
- Keep state/effects in `src/frontend/main.ts` initially.
- Wire extracted components through explicit props/emits.
- Build and smoke-test after each extraction.
- Commit after each extraction.

## Current Progress

Status legend: `[completed]`, `[in progress]`, `[not started]`

Current step:
1. `[in progress]` Phase 2 - template stabilization and naming consistency.

## Plan of Action

### Phase 0 - Baseline and Constraints
1. `[completed]` Preserve all existing behavior while refactoring incrementally.
2. `[completed]` Validate popup open/close behavior via button, overlay click, and `Escape`.
3. `[completed]` Keep IDs/classes where needed for existing CSS and selectors.

### Phase 1 - Popup-by-popup extraction
1. `[completed]` Extract `DialogPopup` to `src/frontend/components/popups/dialog-popup.vue`.
2. `[completed]` Extract `RulaPopup` to `src/frontend/components/popups/rula-popup.vue`.
3. `[completed]` Extract `UserListPopup` to `src/frontend/components/popups/user-list-popup.vue`.
4. `[completed]` Extract `OutboundStreamSettingsPopup` to `src/frontend/components/popups/outbound-stream-settings-popup.vue`.
5. `[completed]` Extract `PreferencesPopup` to `src/frontend/components/popups/preferences-popup.vue`.
6. `[completed]` Extract `DeviceSelectionPopup` to `src/frontend/components/popups/device-selection-popup.vue`.

Rules for each extraction:
1. `[completed]` Root (`main.ts`) remains owner of state and side effects.
2. `[completed]` Component exposes display/state via props.
3. `[completed]` Component emits user intents; root methods handle actions.
4. `[completed]` Run build and smoke test.
5. `[completed]` Create one dedicated commit per extraction.

### Phase 2 - Template stabilization
1. `[completed]` Keep popup area organized in `index.html` while extraction continues.
2. `[completed]` Normalize props/emits naming (`isOpen`, `close`, intent-specific events).
3. `[completed]` Consolidate preferences popup contract to `GikopoipoiPreferences` object while preserving legacy localStorage keys.
Add minimal comments only where coupling is non-obvious.

### Phase 2.5 - Small additional refactorings
1. [completed] Instead of passing availableTTSVoices to the settings popup, compute it inside the popup component itself, since it's only used there.
2. [completed] Similarly, move getLangEntries to the popup component. Before doing it check that it's safe to do, though.
2. [completed] In the same manner as it was done for isInfoboxVisible, make all the sets of preferences go through setAndPersist(). do this one preference as a time.
3. [complete] There's still stuff in the local storage which is not handled through the GikopoipoiPreferences type. Move them there as well, and update the code to use the new type instead of directly accessing local storage.
4. [completed] stream settings (streamMode, displayAdvancedStreamSettings, streamEchoCancellation...) are all individually in the main component's data, but it should be made so that the outbound stream settings popup just references the preferences object for all of them, to reduce the amount of plumbing.
5. [completed] Remove the `createPreferenceProxy()` bridge and make `preferences` the only settings source at runtime: migrate all root/template references from top-level aliases (for example `uiTheme`, `showNotifications`, `isCrispModeEnabled`) to `preferences.*`, and update generic helpers (such as `storeSet`) to read/write `preferences` keys directly.
6. [completed] simplify the rula popup by getting the rooms list with a REST api instead of sending a websocket message from the root component and then wait for another websocket message from the server. The api can be called directly by the rula popup. For an added bonus, could display a spinner in the rula popup while the rooms are being fetched.
7. [not started] Make the API calls go through an explicit API client module instead of being scattered across the codebase, in order to:
    - keep type safety for request/response payloads
    - have a single place to handle auth tokens (it's the private user id) and error handling
8. [not started] In the backend, streamline authentication and authorization for REST API calls (now, at least for /api/areas/:areaId/rooms and /api/areas/:areaId/rooms/:roomId, it's copypasted)
9. [completed] Remove all usages of the "set-pref" emit: components should receive the `preferences` object as a prop and use `setAndPersistPreference` to mutate it instead of making the root component do it for them.
10. [completed] split rooms.ts into separate files for each room (it's just too big now).
11. [completed] Remove usage of provide/inject, make all dependencies explicit to make it easier to understand and refactor.

### Phase 3 - Introduce `RoomSession`
Introduce a `RoomSession` object to centralize the core live application state and expose a small event-bus-like API where useful.
- `RoomSession` will be the owner of the websocket connecting to the server.
- it will be the abstraction layer for websocket commands, and also provide hooks to register to events coming from the websocket.
- the main goal is that as we move more and more stuff from `index.html` into dedicated components, `main.ts` will have very little code, and all components will interact with `RoomSession` instead.
Details about this are in the [architecture.md](./architecture.md) file.
Good next step
- Move the inbound socket handlers from main.ts into RoomSession one group at a time, starting with:
    - [completed] server-update-current-room-state
    - server-stats
    - server-msg


### Phase 4 - Remaining major UI splits
After popup stabilization:
1. `[not started]` Extract canvas section into a component.
2. `[not started]` Extract chat section (input, log, toolbar buttons) into a component.
3. `[not started]` Extract stream section (`#stream-section`) into a component.

#### Stream section
##### State variables to move from main.ts to component, and that need to be updated by room session
- streams
- allowedListenerIDs (this should be owned by room session, i think, as it's read by the canvas rendering code too)
##### Functions to move
- [x] onVideoDoubleClick
- [x] toggleVideoSlotPinStatus
- [x] playVideo()
- [x] getAvatarSpriteForUser() (moved to utils.ts, shared with main.ts)
- [x] changeStreamVolume()
- [ ] onPanChanged()
- [ ] resetPan()
- [ ] onCompressionChanged()
- [ ] onGainChanged()
- [ ] wantToTakeStream()
- [ ] wantToDropStream()
- ...and more

### Phase 5 - Backend
1. Simplify annual events handling.
2. [completed] Containerize all components of the system for easier deployment and development (it would be particularly great to be able to use local janus instances for dev)
3. Kill janus! Replace it with a custom WebRTC relay written in Go with Pion. See [Design: media gateway](#design-media-gateway-janus-replacement) below for the design and the step-by-step migration.

### Phase X - Small things that can be done anytime
1. [completed] Rename common_types.ts to common-types.ts for consistency with the rest of the codebase.

## Design: media gateway (Janus replacement)

### Goals
- Replace Janus with a small, purpose-built service (the "media gateway") that only relays WebRTC media: one publisher per stream slot, N watchers, no transcoding, no mixing.
- Keep it a separate deployable, so that it can run on dedicated media servers, one or more of them.
- Take the backend out of the WebRTC signaling path. Today every offer, answer and candidate goes browser → socket.io → backend → Janus and back, and the backend has to babysit Janus sessions, rooms and handles. After the change, the backend only decides *who* may publish or watch and *where*; the browser negotiates directly with the gateway in a single HTTP request.
- Get rid of known Janus pain points: the "EMERGENCY SERVER RESTART BECAUSE OF JANUS FUCKUP" hack in `logException()`, the room/session/handle bookkeeping in `src/backend/main.ts`, and the 100-port RTP range in Docker.

### Non-goals (for now)
- Simulcast or SVC (sending different qualities to different watchers). It can be added later without changing this design.
- Recording, transcoding, server-side mixing.
- TURN. Clients reach the gateway's public IP directly over UDP, with ICE-TCP as an optional fallback (see below).

### Technology choice
Go + [Pion](https://github.com/pion/webrtc):
- Pion speaks SDP natively, so WHIP/WHEP-style signaling (one HTTP POST carrying an SDP offer, answered with an SDP answer) is natural. mediasoup was the alternative, but it has no SDP and requires `mediasoup-client` plus several round trips.
- It produces a single static binary and a tiny Docker image.
- Prior art to borrow from: Pion's `broadcast` example and the Broadcast Box project, which does essentially this with WHIP/WHEP.

The code lives in `src/gateway/` in this repository, as its own Go module.

### Architecture

```
            socket.io (unchanged, minus RTC messages)
 Browser  <------------------------------------------>  Backend (Node)
    |                                                      |   ^
    |  HTTPS: POST SDP offer + token -> SDP answer         |   |  webhook: publisher
    |  HTTPS: DELETE session                               |   |  connected/disconnected
    v                                                      v   |
 Media gateway (Go, 1..N servers)  <---- admin API: kick, stats, health
    ^
    |  UDP (single muxed port) / optional TCP: ICE + DTLS + SRTP media
 Browser
```

### Identifiers
- **Stream key**: `{areaId}:{roomId}:{slotId}:{streamId}`. `streamId` is the per-slot counter the backend already increments on every new stream (`StreamSlot.streamId`). Including it means a late or stale connection from a previous stream on the same slot can never attach to the new one. The counter starts from the backend's start time (`Date.now()`), so keys don't repeat across backend restarts either.
- **Session id**: a random, unguessable id the gateway assigns to each publisher or watcher connection. Owning it authorizes deleting that session.

### Authorization: signed tokens
The backend issues a short-lived token whenever it allows a user to publish or watch. The gateway verifies the token locally with a secret shared with the backend, so it never needs to call the backend to check permissions.

- Format: JWT, HS256 (HMAC-SHA256), signed with `mediaGatewaySecret`.
- Claims:
  - `sub`: user id (public one, used for logging and kicks)
  - `stream`: stream key
  - `role`: `"publish"` or `"watch"`
  - `exp`: issue time + 30 seconds. The token is only needed to *start* a session, not to keep it.
  - `iatMs`: issue time in milliseconds on the backend's clock (strictly increasing), used to revoke the tokens of kicked watchers, see the kick endpoint below.
  - `meta` (publish tokens only): the stream's metadata, see [Streams survive backend restarts](#streams-survive-backend-restarts).
- The backend still does all the policy checks it does today before issuing a token: slot taken, blocking, private stream allow-list, and so on.

### Gateway public API (browser → gateway)
All endpoints are served over HTTPS (browsers block mixed content and media capture needs a secure context anyway), with CORS allowing the site's origins.

| Method and path | Body | Response |
|---|---|---|
| `POST /publish/{streamKey}` | SDP offer (`application/sdp`), `Authorization: Bearer <token>` | `201`, SDP answer, `Location: ../sessions/{sessionId}` |
| `POST /watch/{streamKey}` | SDP offer (recvonly), `Authorization: Bearer <token>` | `201`, SDP answer, `Location: ../sessions/{sessionId}`; `409` if the publisher is not connected yet |
| `DELETE /sessions/{sessionId}` | – | `204`, also for unknown sessions (e.g. already closed because the backend ended the stream) |

The `Location` header is relative to the request URL (it resolves to `/sessions/{sessionId}`), so that it keeps working when a reverse proxy serves the gateway under a path prefix.

Errors: `400` malformed SDP, `401` missing, malformed, badly signed or expired token, `403` token does not match the path or role, `409` no live publisher (watch only), `415` no codec in common.

A second `POST /publish` for the same stream key replaces the previous publisher session (so there is no `409` for publish: a valid token is enough). This makes the client's reconnect logic work without extra coordination. Watchers stay connected across the replacement: their tracks are kept, and sequence numbers and timestamps are rewritten so that they see one continuous stream (if the new publisher uses a different codec, the watchers are closed instead, and their clients reconnect).

`DELETE` on a publisher session ends the whole stream (publisher and watchers): that's what happens when a streamer stops streaming. A watcher session can only be deleted by itself. Each user has at most one watcher session per stream: a new one replaces the old one.

### Gateway admin API (backend → gateway)
Authenticated with `Authorization: Bearer <mediaGatewayAdminSecret>`. It should only be reachable from the backend (firewall or private network).

| Method and path | Purpose |
|---|---|
| `DELETE /admin/streams/{streamKey}` | End a stream: close the publisher and all watchers. Used by `clearStream()`. |
| `DELETE /admin/streams/{streamKey}/watchers/{userId}?issuedBefore={ms}` | Kick one watcher. Used when a private stream's allow-list changes, when blocking, and when a listener leaves the room. Besides closing the user's sessions, it revokes the user's watch tokens for that stream with `iatMs <= issuedBefore` (a time on the backend's clock), otherwise the user could reconnect with a token it got before the kick. Revocations are kept for 2 minutes, much longer than tokens are valid. |
| `GET /admin/streams` | Live streams with their state, metadata and track bitrates, used to rebuild the stream slots after a backend restart (see [Streams survive backend restarts](#streams-survive-backend-restarts)). |
| `PUT /admin/streams/{streamKey}/metadata` | Replace a stream's metadata (JSON body). `404` if the stream doesn't exist on the gateway. |
| `GET /health` | Liveness check: `{ status, instanceId, startedAt }`. Public. `instanceId` changes when the gateway restarts. |

### Gateway → backend events (webhook)
`POST {backendUrl}/api/media-gateway/events`, authenticated with the same admin secret. The body is `{ type, streamKey, sessionId, userId }`, where `type` is one of:
- `publisher-connected`: ICE + DTLS are up and the first media packet has arrived on every track of the offer (or on at least one track, if the others don't start within 2 seconds). The backend sets `stream.isReady = true` and calls `sendUpdatedStreamSlotState()`, replacing Janus's `onWebrtcUp`.
- `publisher-disconnected`: the publisher's connection failed or closed without a DELETE, for example because the browser crashed. It's only sent for sessions that sent `publisher-connected`, and not for sessions replaced by a newer publisher or ended by the backend. The backend waits a grace period of 20 seconds (the client may be reconnecting; a `publisher-connected` for the new session cancels it), then calls `clearStream()`.

The gateway retries a failed webhook call up to 3 times.

Watcher connect and disconnect events are not needed: the backend already knows who is watching from `user-want-to-take-stream` and `user-want-to-drop-stream`.

### Media handling inside the gateway
- **ICE-lite, single port**: the gateway runs ICE-lite on a public IP (configured like Janus's `--nat-1-1`, via Pion's `SetNAT1To1IPs`). All UDP media goes through **one muxed port** (Pion `UDPMux`), with an optional ICE-TCP mux port for networks that block UDP. Docker then publishes one or two ports instead of the 10000–10099 range.
- **No candidate exchange**: because the gateway is ICE-lite with a known address, its answer already contains its only candidate, and it learns the browser's address from incoming connectivity checks (peer-reflexive candidates). The browser does not need STUN servers or trickle ICE. The current client already refuses to send its candidates (`setupRTCConnection()`), so this keeps the same privacy property.
- **Codecs**: Opus for audio; VP8 and H.264 for video. The publisher's offer decides the codec: for each kind, the gateway picks the first supported codec in the offer's order of preference (preferring H.264 with `packetization-mode=1`) and answers with only that codec, so the codec is known before any media arrives. Each watcher's answer is restricted to the codec the publisher uses; if the watcher cannot decode it, the gateway returns `415`.
- **Forwarding**: when a publisher session is created, the gateway creates one `TrackLocalStaticRTP` per kind of media (all with the same stream id, so browsers get audio and video in the same `MediaStream`), and on `OnTrack` copies RTP packets into it. Each watcher's PeerConnection adds those local tracks. Pion rewrites SSRC and payload type per watcher. RTP header extensions are stripped, since their ids were negotiated with the publisher.
- **Packet loss and keyframes**:
  - Register Pion's default interceptors: NACK generator on the publisher side, NACK responder on the watcher side (a resend buffer), RTCP reports.
  - When a watcher connects, send a PLI to the publisher so the new watcher gets a keyframe immediately.
  - Forward watchers' PLI/FIR to the publisher, rate-limited (at most one per second per stream) so a bad watcher can't make the publisher spam keyframes.
- **Timeouts**: a publisher or watcher session that does not connect within 10 seconds is closed. ICE times out after 5 seconds without traffic (disconnected) and 10 more seconds (failed). When a publisher's connection fails, its watchers are kept for 60 seconds, waiting for the publisher to reconnect or for the backend to end the stream; after that the stream is ended. Watchers are closed when the stream ends.
- **State**: everything is in memory. If the gateway restarts, all its streams end (same as Janus today), and the backend notices via `/health` and clears the affected slots.

### Backend changes (`src/backend`)
- **Settings** (`settings.ts`, `local-settings.json.example`): replace `janusServers`, `janusApiSecret`, `janusRoomNamePrefix` and `janusRoomNameIntPrefix` with:
  - `mediaGateways: { id, url }[]` (if empty, rooms have no stream slots, like with an empty `janusServers` before)
  - `mediaGatewaySecret` (token signing)
  - `mediaGatewayAdminSecret`
- **New module** `media-gateway.ts`, the only code that talks to gateways:
  - `pickGateway()`: least-used, same weighting as `getLeastUsedJanusServer()`, using stream slot state. Unhealthy gateways are skipped.
  - `issueToken(userId, streamKey, role)` (and `createGrant()`, which builds the `{ gatewayUrl, streamKey, token }` payload)
  - `endStream(gatewayId, streamKey)`
  - `kickWatcher(gatewayId, streamKey, userId)`. `user-want-to-take-stream` waits for pending kicks of the same user and stream before issuing a new token, so that a slow kick can't close the user's new session.
  - Health polling every 10 seconds: a gateway that fails two checks in a row, or whose `instanceId` changes (it restarted), gets its streams cleared.
- **`StreamSlot`** (`types.ts`): replace `janusServer`, `janusSession`, `janusRoomIntName` and `janusRoomName` with `gatewayId`, `streamKey` and `publisherSessionId` (the gateway session of the connected publisher, used to match `publisher-disconnected` events). Participants no longer hold `janusHandle`.
- **Socket protocol**:
  - `server-ok-to-stream` gains a payload: `MediaGatewayGrantDto` = `{ gatewayUrl, streamKey, token }` (in `common-types.ts`; the client needs `streamKey` to build the URL). The backend picks the gateway here, not on the first offer.
  - New `server-ok-to-take-stream(streamSlotId, { gatewayUrl, streamKey, token })` in reply to `user-want-to-take-stream`, which now also requires the stream to be ready. `server-not-ok-to-take-stream` is unchanged.
  - New `user-want-to-reconnect-stream(streamSlotId)`: a streamer whose connection dropped asks for a new publish token for the same stream; the reply is a `server-ok-to-stream` with the same `streamKey`. Nothing is sent back if the stream doesn't exist anymore.
  - Remove `user-rtc-message` and `server-rtc-message`.
  - The "No RTC message received" 10-second timeout becomes "no `publisher-connected` event received" after 15 seconds.
- **Cleanup paths** (`clearStream`, `clearRoomListener`, `dropListener`, `user-update-allowed-listener-ids`, `user-want-to-drop-stream`, blocking) call the admin API instead of detaching Janus handles. On `user-block`, listeners of streams whose publisher now blocks them (or is blocked by them) are dropped and kicked.
- **New REST endpoint** `/api/media-gateway/events` for the webhook.
- **Remove**: the `janus-videoroom-client` dependency, `janusClientConnect`, `destroySession`, and the emergency-restart branch in `logException()`.

### Frontend changes (`src/frontend`)
- **Rewrite `rtcpeer.ts`**: the `RTCPeer` class keeps wrapping one PeerConnection (created before the grant arrives, so that `main.ts` can attach its listeners), with these methods instead of the generic offer/answer/candidate relay:
  - `publish(grant, mediaStream)`: add the tracks, create the offer, `setLocalDescription`, `fetch` POST, `setRemoteDescription(answer)`, remember the session URL.
  - `watch(grant)`: the same, with two `recvonly` transceivers (audio and video).
  - `close(endSession = true)`: closes the PeerConnection and, if `endSession`, DELETEs the session (best-effort, `keepalive`). After a connection failure the session is *not* deleted, since for a streamer that would end the stream for everyone; the new session replaces it.
  - `onFailure`: called when negotiation fails (HTTP error, gateway unreachable); `main.ts` handles it like a failed ICE connection.
- **No `iceServers` are needed** (see ICE-lite above), so `defaultIceConfig` with Google's STUN servers goes away.
- **`main.ts`**:
  - `startStreaming()` uses the token from `server-ok-to-stream`.
  - `takeStream()` emits `user-want-to-take-stream` and calls `watch()` on `server-ok-to-take-stream`.
  - Remove the `server-rtc-message` handler.
- **Reconnect logic** (`iceconnectionstatechange` → `reconnect`) stays. Reconnecting means asking the backend again, which issues a fresh token, then POSTing again: `user-want-to-reconnect-stream` for a streamer, drop + take for a listener.
- **Keep the iPhone workaround** that calls `videoElement.play()` synchronously in the click handler before negotiation starts.

### Deployment
- `src/gateway/Dockerfile`: multi-stage build that ends in a distroless or `scratch` image.
- `docker-compose.gateway.yml` replaces `docker-compose.janus.yml`, and `docker-compose.yml` includes it. It has:
  - the HTTP port, published on `localhost:8090` (browser) and reached by the backend at `http://media-gateway-1:8080`
  - one UDP media port, 10000 (ICE-TCP is supported by the gateway with `MEDIA_GATEWAY_TCP_PORT`, but not enabled in compose)
  - `MEDIA_GATEWAY_PUBLIC_IP` from `.env` (same role as `JANUS_PUBLIC_IP`)
- The gateway is configured with environment variables, see `docs/setup-media-gateway.md`.
- In production, TLS terminates at a reverse proxy in front of the gateway's HTTP port (the media ports bypass the proxy).
- `docs/setup_janus_server.md` gets replaced by `docs/setup-media-gateway.md`.

### Testing
- **Gateway, Go tests** (`src/gateway/*_test.go`, run with `docker run --rm -v "$PWD/src/gateway:/src" -w /src golang:1.27.5 go test -race ./...`): run an in-process publisher and two watchers using Pion as the client. Check that:
  - watchers receive RTP
  - a new watcher triggers a PLI to the publisher
  - kicking a watcher or ending a stream closes the right PeerConnections
  - bad, expired or mismatched tokens are rejected
- **End-to-end, browser automation** (Playwright or an agent driving a browser): two browser contexts launched with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`. One logs in and streams; the other logs in, joins the same room and takes the stream. Pass if the watcher's `getStats()` shows `bytesReceived` and `framesDecoded` increasing. Also cover:
  - stop stream
  - private stream allow-list revoke
  - publisher changing room
  - publisher tab closed abruptly
- **Manual**: the device matrix in "Tests to perform on all kinds of devices" below, with iPhone being the most likely to break.

### Migration steps
1. `[completed]` Gateway prototype in `src/gateway/`: publish and watch endpoints, token verification, forwarding, PLI on join. Docker compose file for local development.
2. `[completed]` Gateway admin API, webhook events, timeouts, Go tests.
3. `[completed]` Backend: `media-gateway.ts`, new settings, `StreamSlot` changes, socket protocol changes, webhook endpoint.
4. `[completed]` Frontend: rewrite `rtcpeer.ts`, update `main.ts` stream flow.
5. `[completed]` End-to-end tests (browser automation with fake media devices): `tests/e2e/streams.spec.ts`, run with `yarn test:e2e` against a running stack.
6. `[completed]` Remove all Janus code, settings, dependency, docs and compose file.
7. `[not started]` Deploy the gateway to a staging media server; run the device matrix; switch production.

Steps 3 and 4 are a single protocol cut-over: there is no plan to run Janus and the gateway side by side, since both the client and the server change together in one release.

`[completed]` Tabs opened before the cut-over keep running the Janus client, which silently ignores gateway grants. Clients now report their version in the socket handshake (`auth.clientVersion`), and the backend refuses `user-want-to-stream` and `user-want-to-take-stream` from clients older than `minimumClientVersionForStreams` (760). Clients that don't report a version count as too old: early 760 clients can't be told apart from older ones. The refusal uses the `page_refresh_required` message, which old clients already have translations for: an alert for publishers (`server-not-ok-to-stream`), a system message in the chat log for watchers (with `server-not-ok-to-take-stream`).

### Streams survive backend restarts
The Node backend restarts every day, and today every stream dies when it does. The media itself does not depend on the backend: it flows browser → gateway → browser, and the gateway keeps running. Streams die only because the backend keeps stream slots in memory and forgets them. After a restart it broadcasts empty slots, and the frontend's `updateCurrentRoomStreams()` reacts by calling `stopStreaming()` for the publisher and dropping the stream for watchers.

Goal: a backend restart (planned or crash) is invisible to people streaming and watching, apart from the usual "connection lost" indicator while the socket is down.

When a new version is deployed, `pageRefreshRequired` only shows a message asking the user to refresh, so streams can keep going across deploys too.

Design:
- **The gateway is the source of truth for which streams are live.** Persisting slots in `PersistedState` was the alternative, but it is periodic and can be stale, while the gateway always knows.
- **Stream settings are stored on the gateway** as an opaque JSON value, the stream's *metadata* (`StreamMetadata` in `media-gateway.ts`): `publisherUserId`, `withVideo`, `withSound`, `isVisibleOnlyToSpecificUsers`, `allowedListenerIDs`, `streamIsVtuberMode`, `isNicoNicoMode`. The gateway stores it without interpreting it.
  - It travels in the publish token, as the `meta` claim: the gateway stores it when the publish request creates or replaces the publisher session (a token without `meta` keeps the stored value). This way the gateway has it from the very first moment the stream exists, with no extra request.
  - `PUT /admin/streams/{streamKey}/metadata` replaces it. The backend calls it when the allow-list changes, and on every `publisher-connected` event, since the metadata in the token can be older than the stream's settings (the allow-list may change between the grant and the publish request, when the PUT gets a `404` because the stream doesn't exist on the gateway yet).
- **New admin endpoint** `GET /admin/streams`: `{ instanceId, streams: [{ streamKey, ready, announced, publisher, watchers, tracks, metadata }] }`. `ready`: the current publisher is connected and sending media. `announced`: some publisher session of this stream has sent `publisher-connected`. `publisher` (`{ sessionId, userId, connected }`, or `null` while the stream waits for its publisher to reconnect) and `watchers` (same shape) are the gateway's sessions. `tracks` (`{ kind, codec, bitrate }`, bitrate in bits per second, measured once a second) is for debugging, the backend doesn't use it. `metadata` is `null` if it was never set.
- **Backend startup rebuilds the slots.**
  - After restoring the users from the persisted state and before listening (so before accepting socket connections and webhook calls), the backend lists the streams of every gateway (up to 3 attempts per gateway, 3 seconds each) and rebuilds the `StreamSlot`s: `isActive`, `isReady` from `announced` (same meaning as before the restart: the stream started, even if its publisher is reconnecting right now), `publisherSessionId` (the publisher's session if `ready`), `streamId` from the stream key (the slot's counter keeps the larger of the two, so the next stream gets a new key), the settings from the metadata, and listeners from the watcher list.
  - Streams that can't be rebuilt are ended through the admin API: invalid key, area, room or slot that no longer exists, slot already taken, missing or invalid metadata, unknown publisher user, publisher in another room (the persisted state is saved every 5 seconds, so it can be slightly stale), publisher who already has another stream. When several streams claim the same slot, the newest (highest `streamId`) wins.
  - Watchers that can't be listeners (unknown user, other room, blocking, not in the allow-list of a private stream) are kicked.
  - The listing's `instanceId` seeds the health polling, so a gateway restart after the listing is noticed. Health polling starts after the rebuild.
  - A gateway that is unreachable at startup is retried every 5 seconds in the background; its streams are rebuilt when it answers, and the rooms get a `server-update-current-room-streams`. Until then its slots look empty: clients that reconnect in the meantime stop or drop those streams (the publisher's client ends its stream), so in practice its streams survive only if it answers before the clients reconnect.
- **Grace periods.**
  - For each rebuilt stream, if the publisher's socket has not reconnected within 30 seconds (the user is still a ghost), the backend ends the stream, as if the socket had disconnected. Listeners whose socket doesn't come back within 30 seconds are dropped and kicked the same way.
  - Outside of restarts too, when a publisher's socket drops (not when it's closed on purpose, like on logout or by the server), the backend waits 15 seconds (`publisherSocketReconnectGracePeriod`) for it to reconnect before ending the stream, since the publisher's WebRTC connection doesn't depend on the socket. Meanwhile the publisher also stays in the room for the other clients (`server-user-left-room` is sent when the grace period ends), so that the stream keeps an owner; the other effects of the disconnection (its listener sessions are dropped, janken) still happen right away.
  - A rebuilt stream whose publisher is not connected to the gateway (`ready` is false: its connection dropped while the backend was down, or it's reconnecting) gets the same 20-second grace period as after a `publisher-disconnected` event: a `publisher-connected` for a new session cancels it.
- **Missed and late events.** Webhooks sent while the backend was down are lost after the gateway's retries. That's fine: the listing at startup reflects the current state, the backend handles a publisher already gone at rebuild time like `publisher-disconnected`, and the gateway already ends streams that have had no publisher for 60 seconds. Events retried by the gateway after the backend starts listening are harmless, since they are matched against `publisherSessionId`: a `publisher-disconnected` for an old session is ignored, a `publisher-connected` for the current one changes nothing. Events about the streams of a gateway that hasn't been rebuilt yet are ignored (their slots are empty), and the later listing reflects their effects.
- **Frontend.** While the socket is disconnected, the WebRTC connections (publishing and watching) stay open. When the socket reconnects, the server sends the room state, which already contains the rebuilt streams, so `updateCurrentRoomStreams()` only stops or drops the streams that really ended. If a media connection fails while the socket is down, its reconnection (which needs a new token from the server: `user-want-to-reconnect-stream`, or drop + take) is postponed until the socket is connected again and the room state it brings has been applied.
- **Tokens** are unaffected: the signing secrets live in settings, so existing gateway sessions don't depend on the backend process.
- **Restarting twice in a row** works the same way: the gateways still have the streams and their metadata, and the grace periods start again.

Steps:
1. `[completed]` Gateway: metadata blob on publish grant and on update, `GET /admin/streams`, Go tests.
2. `[completed]` Backend: send metadata, rebuild slots from gateways at startup before accepting connections, grace periods for publishers and watchers that don't come back.
3. `[completed]` Frontend: keep streams alive across socket reconnects; tear down only on an explicit server-side end.
4. `[completed]` E2E test (`tests/e2e/backend-restart.spec.ts`, `yarn test:e2e:restart`): restart the backend container mid-stream; the watcher keeps receiving media without interruption, the slot is still shown as live, and stopping the stream afterwards still works. Also: publisher closes their tab while the backend is down, and the slot is freed after the backend comes back.

## Tests to perform on all kinds of devices after finishing this refactoring
1. Log message sound
2. Streams

### Devices to test on
- Windows, Chrome
- Windows, Firefox
- Linux, Chrome
- Linux, Firefox
- Android
- iPhone
- iOS

## Why `RoomSession`

`RoomSession` is short, explicit, and aligned with the actual responsibility:
- own the live room/session state and socket lifecycle;
- expose high-level actions (chat, room movement, stream intents);
- avoid a vague catch-all "orchestrator" object.

A small typed event mechanism can be added later only for decoupled notifications, not as a default interaction pattern.

## Verification Checklist

After each extraction:
1. `npm run build` passes.
2. Popup open/close behavior unchanged.
3. Keyboard behavior (`Escape`, popup-specific keys) unchanged.
4. Action buttons still route to existing logic.
5. No CSS/ID regressions in the popup layout.

## Relevant Files

- `index.html`
- `src/frontend/main.ts`
- `src/frontend/components/popups/dialog-popup.vue`
- `src/frontend/components/popups/rula-popup.vue`
- `src/frontend/components/popups/user-list-popup.vue`
- `src/frontend/components/popups/outbound-stream-settings-popup.vue`
- `src/frontend/components/popups/preferences-popup.vue`
- `src/frontend/components/popups/device-selection-popup.vue`
- `src/frontend/room-session.ts` (future phase)
