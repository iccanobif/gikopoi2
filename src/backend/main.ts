const isProduction = process.env.NODE_ENV == "production"

import express, { Request } from "express"
import { rooms, dynamicRooms } from "./rooms.js";
import type { SiteAreasInfo, RoomStateDto, LoginResponseDto, PlayerDto, StreamSlotDto, StreamSlot, PersistedState, CharacterSvgDto, RoomStateCollection, JankenStateDto, Room, DynamicRoom, MoveDto, ListedRoom } from "./types.js";
import { addNewUser, getConnectedUserList, getUsersByIp, getAllUsers, getUserByPrivateId, getUser, Player, removeUser, getFilteredConnectedUserList, setUserAsActive, restoreUserState, isUserBlocking } from "./users.js";
import got from "got";
import log from "loglevel";
import { settings } from "./settings.js";
import compression from 'compression';
import { checkIfBadIp } from "./abuse-ip-db.js";
import { existsSync, readdirSync, readFileSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { Socket } from "socket.io";
import { subscribeToAnnualEvents } from "../common/annualevents.js";
import http from "http";
import { Server } from "socket.io"
import { elaborateUserName } from "./utils.js";
import cookieParser from "cookie-parser";
import { HTTPS } from "express-sslify"
import { createGrant, endStream, getGateway, getStreamMetadata, isMediaGatewayConfigured, isValidAdminAuthorization, kickWatcher, listStreams, makeStreamKey, parseStreamKey, parseStreamMetadata, pickGateway, startHealthPolling, updateStreamMetadata, waitForPendingKicks } from "./media-gateway.js";
import type { GatewayStreamInfo, GatewayStreamList } from "./media-gateway.js";
import { siteAreas } from "../common/site-areas.js";

const app = express()
const server = http.createServer(app);

const io = new Server(server, {
    pingInterval: 25 * 1000, // Heroku fails with "H15 Idle connection" if a socket is inactive for more than 55 seconds with
    pingTimeout: 60 * 1000
})

const persistInterval = 5 * 1000
const maxGhostRetention = 30 * 60 * 1000
const inactivityTimeout = 30 * 60 * 1000
const maximumUsersPerIpPerArea = 2

const appVersion = Number.parseInt(readFileSync("version").toString())

// Clients older than this use Janus for streams and can't talk to the media gateway.
// Clients only report their version in the socket handshake since after version 760, so
// clients that don't report it (including early 760 ones, which can't be told apart
// from older ones) are considered too old.
const minimumClientVersionForStreams = 760

function getClientVersion(socket: Socket): number
{
    const version = Number(socket.handshake.auth?.clientVersion)
    return Number.isFinite(version) ? version : 0
}

log.setLevel(log.levels.INFO)

console.log("Gikopoipoi (version " + appVersion + ")")
console.log("Using settings:", JSON.stringify(settings))

if (settings.isBehindProxy)
    app.set('trust proxy', true)

// How long the backend waits for a publisher to connect to the media gateway after
// server-ok-to-stream, and for a publisher whose connection dropped to reconnect.
const publisherConnectTimeout = 15 * 1000
const publisherReconnectGracePeriod = 20 * 1000
// How long the stream of a publisher whose socket dropped (for example, because of a network
// or Heroku router hiccup) is kept alive, waiting for the socket to reconnect. The publisher's
// WebRTC connection to the media gateway doesn't depend on the socket.
const publisherSocketReconnectGracePeriod = 15 * 1000

// Initialize room states:
let roomStates: RoomStateCollection = {};
let bannedIPs: Set<string> = new Set<string>()

function initializeRoomStates()
{
    // Stream ids start from the current time so that stream keys (see makeStreamKey())
    // never repeat across backend restarts, even if a gateway still has old streams.
    const initialStreamId = Date.now()
    roomStates = Object.fromEntries(siteAreas.map((area) =>
    {
        return [area.id, Object.fromEntries(Object.entries(rooms).map(([roomId, room]) =>
        {
            const roomState = {
                streams: (!isMediaGatewayConfigured() ? [] : Array.from({ length: room.streamSlotCount }, (v, i) => i).map(slotId =>
                {
                    return {
                        streamId: initialStreamId,
                        streamKey: null,
                        gatewayId: null,
                        publisherSessionId: null,
                        isActive: false,
                        isReady: false,
                        withSound: null,
                        withVideo: null,
                        publisher: null,
                        listeners: [],
                        isVisibleOnlyToSpecificUsers: null,
                        allowedListenerIDs: [],
                        streamIsVtuberMode: false,
                        isNicoNicoMode: false,
                    }
                })),
                janken: {
                    stage: "joining",
                    player1Id: null,
                    player2Id: null,
                    player1Hand: null,
                    player2Hand: null,
                    namedPlayerId: null,
                    timeoutTimer: null,
                },
                coinCounter: 0,
            }
            return [roomId, roomState]
        }))]
    }))
}

initializeRoomStates()

// Reject HTTP connections from bad IPs
app.use(async function (req, res, next) {
    const ip = getRealIp(req)

    const { status, abuseDbConfidenceScore } = await checkIfBadIp(ip, bannedIPs)

    if (status == "banned")
    {
        log.info(`Rejected HTTP connection from ip [${ip}] (banned)`)
        res.end("")
        return
    }
    
    if (status == "abusedb" || status == "vpn")
    {
        const logText = `Rejected HTTP connection from ip [${ip}] (${status})` + 
            (status == "abusedb" ? ` score ${abuseDbConfidenceScore}` : "")
        log.info(logText)
        res.setHeader("Content-Type", "text/html; charset=utf-8")

        const abuseIPDBURL = "https://www.abuseipdb.com/check/" + ip
        res.end("あなたのIPは拒否されました。TorやVPNを使わないでください。Your IP was rejected. Please do not use Tor or VPNs. <a href='" + abuseIPDBURL + "'>" + abuseIPDBURL + "</a>")
        return
    }

    next()
})

// Reject websocket connections from bad IPs
io.use(async (socket: Socket, next: () => void) => {

    let user: Player | null = null
    try
    {
        const privateUserId = socket.handshake.headers["private-user-id"]

        // Array.isArray(privateUserId) is needed only to make typescript happy
        // and make it understand that I expect privateUserId to be just a string
        user = (privateUserId && !Array.isArray(privateUserId)) 
                            ? getUserByPrivateId(privateUserId) 
                            : null;

        const ip = getRealIpWebSocket(socket)

        log.info("Connection attempt",
                ip,
                user?.id,
                "private-user-id:", privateUserId
                );
        
        if (!user)
        {
            log.info("server-cant-log-you-in", privateUserId)
            socket.emit("server-cant-log-you-in")
            // socket.disconnect(true)
            // return;
            next()
            return
        }

        socket.data = { user: user }

        if (!user.ips.some(i => i == ip))
        {
            log.info("Adding ip", ip, "for user", user.id)
            user.ips.push(ip)
        }

        if (!ip) {
            next();
            return;
        }

        const ipCheckResult = await checkIfBadIp(ip, bannedIPs)

        if (ipCheckResult.status != "ok")
            socket.disconnect()
        else
            next()
    }
    catch (exc)
    {
        logException(exc, user)
    }
})


const sendRoomState = (socket: Socket, user: Player, currentRoom: Room) =>
{
    const connectedUsers: PlayerDto[] = getFilteredConnectedUserList(user, user.roomId, user.areaId)
        .map(p => toPlayerDto(p))

    const state: RoomStateDto = {
        currentRoom,
        connectedUsers,
        streams: toStreamSlotDtoArray(user, roomStates[user.areaId][user.roomId].streams),
        jankenState: buildJankenStateDto(user.areaId, user.roomId),
        coinCounter: roomStates[user.areaId][user.roomId].coinCounter,
    }

    socket.emit("server-update-current-room-state", state)
}

io.on("connection", function (socket)
{
    let user: Player;
    
    const sendCurrentRoomState = () => sendRoomState(socket, user, rooms[user.roomId]);
    const sendNewUserInfo = () => userRoomEmit(user, "server-user-joined-room", toPlayerDto(user))

    socket.on("disconnect", async function (reason: string)
    {
        try
        {
            if (!user) return;

            log.info("disconnect", user.id, "socket id:", socket.id, "reason:", reason)

            if (user.socketId != socket.id)
            {
                // No need to do anything because before we got this "disconnect" event, a new valid socket
                // has already connected.
                return;
            }

            user.isGhost = true
            user.disconnectionTime = Date.now()
            user.socketId = null

            // If the socket was closed on purpose (by the client, for example when logging out, or by the server)
            // end the stream now, otherwise give the client some time to reconnect. A publisher whose stream is
            // kept also stays in the room for the other users until then, so that the stream still has an owner.
            const isStreamKept = reason != "client namespace disconnect" && reason != "server namespace disconnect"
                && startPublisherSocketReconnectGracePeriod(user)
            if (!isStreamKept)
                await clearStream(user) // This also calls emitServerStats(), but only if the user was streaming...
            emitServerStats(user.areaId)
            await clearRoomListener(user)
            if (!isStreamKept)
                userRoomEmit(user, "server-user-left-room", user.id);
            quitJanken(user)
        }
        catch (exc)
        {
            logException(exc, user)
        }
    })

    function handleNewSocketConnection() {
        // NOTE: keep in mind that it's possible that another socket is still open (for example, because the old socket
        //       is about to timeout, but the client has already opened a new one).
        try
        {
            user = socket.data.user;
            if (!user)
            {
                log.info(getRealIpWebSocket(socket), "tried to connect to websocket but failed authentication", socket.id)
                // Tell the client and close the socket, otherwise it would keep sending events
                // that all the handlers below would process with an undefined user.
                socket.emit("server-cant-log-you-in")
                socket.disconnect(true)
                return
            }
            user.socketId = socket.id;
    
            log.info("user-connect userId:", user.id, "name:", "<" + user.name + ">", "disconnectionTime:", user.disconnectionTime, "socket id:" , socket.id);
    
            socket.join(user.areaId)
            socket.join(user.areaId + user.roomId)
    
            user.isGhost = false
            user.disconnectionTime = null
    
            sendCurrentRoomState()
    
            sendNewUserInfo()
    
            emitServerStats(user.areaId)
        }
        catch (e)
        {
            logException(e, socket?.data?.user)
            try
            {
                socket.emit("server-cant-log-you-in")
                log.info("DISCONNECTING WEBSOCKET")
                socket.disconnect(true)
            }
            catch (e)
            {
                logException(e, socket?.data?.user)
            }
        }
    }
    handleNewSocketConnection()
    
    const lastEventDates: number[] = []
    socket.onAny((...params) => {
        try {
            // Flood detection (no more than 50 events in the span of one second)
            lastEventDates.push(Date.now())
            if (lastEventDates.length > 50)
            {
                const firstEventTime = lastEventDates.shift()!
                if (Date.now() - firstEventTime < 1000)
                {
                    socket.disconnect(true)
                }
            }

            // It seems that sometimes (when network conditions are bad) the server receives a "disconnect"
            // event (which removes the user from all clients) but, when the socket reconnects, a
            // "connection" event is not raised again, leaving him as a ghost. To try to recover
            // from this anomalous state, I execute here the code that should run when a socket connects
            // or reconnects. It's possible that this problem won't happen anymore now that "disconnect" events
            // don't do anything if the user's current socket id is different from the disconnecting socket's id.
            if (user && user.isGhost)
            {
                log.info(`${getRealIpWebSocket(socket)} ${user.id} TRYING TO RECOVER FROM SOCKET ANOMALY. Received this event:`, ...params)
                handleNewSocketConnection()
            }
        } catch (exc)
        {
            logException(exc, socket?.data?.user)
        }
    })

    socket.on("user-msg", function (msg: string)
    {
        try
        {
            setUserAsActive(user)

            // Don't do flood control on henshin, after all it's not more spammy or affects performance more than user-move
            if (msg == "#henshin")
            {
                changeCharacter(user, user.characterId, !user.isAlternateCharacter)
                return;
            }
            
            // Whitespace becomes an empty string (to clear bubbles)
            if (!msg.match(/[^\s]/g))
            {
                msg = ""
            }
            
            if (msg == "" && user.lastRoomMessage == "")
            {
                return;
            }
            
            if (msg != "")
            {
                // No more than 5 messages in the last 5 seconds
                user.lastMessageDates.push(Date.now())
                if (user.lastMessageDates.length > 5)
                {
                    const firstMessageTime = user.lastMessageDates.shift()!
                    if (Date.now() - firstMessageTime < 5000)
                    {
                        socket.emit("server-system-message", "flood_warning", msg)
                        return
                    }
                }
                
                if (msg == "#ika")
                {
                    changeCharacter(user, "ika", false)
                    return;
                }
                
                // no TIGER TIGER pls
                if (msg.length > "TIGER".length && "TIGER".startsWith(msg.replace(/TIGER/gi, "").replace(/\s/g, "")))
                    msg = "(´・ω・`)"

                // msg = msg.replace(/(BOKUDEN)|(ＢＯＫＵＤＥＮ)|(ボクデン)|(ぼくでん)|(卜伝)|(ﾎﾞｸﾃﾞﾝ)|(ボクデソ)/gi,
                //     "$&o(≧▽≦)o")

                // if (msg.match(/(合言葉)|(あいことば)|(アイコトバ)|aikotoba/gi))
                //     msg = "٩(ˊᗜˋ*)و"

                // and for the love of god no moonwalking
                if (msg.toLowerCase().includes("moonwalk") || msg.toLowerCase().includes("moon-walk"))
                    msg = "(^Д^)"

                msg = msg.replace(/◆/g, "◇")
                
                msg = msg.substr(0, 500)
            }

            user.lastRoomMessage = msg;

            // Log only if non empty message
            if (msg)
                log.info("MSG:", "[" + user.ips.join(",") + "]", user.id, user.areaId, user.roomId, "<" + user.name + ">" + ": " + msg.replace(/[\n\r]+/g, "<br>"));

            user.lastAction = Date.now()

            if (msg.toLowerCase().match(settings.censoredWordsRegex))
                socket.emit("server-msg", user.id, msg) // if there's a bad word, show the message only to the guy who wrote it
            else
                userRoomEmit(user, "server-msg", user.id, msg);
        }
        catch (e)
        {
            logException(e, user)
        }
    });
    socket.on("user-move", async function (direction: string)
    {
        try
        {
            if (direction != "up" && direction != "down" && direction != "left" && direction != "right")
                return

            if (user.disconnectionTime)
            {
                log.error("user-move called for disconnected user!", user.id)
                return
            }

            log.debug("user-move", user.id, direction)
            setUserAsActive(user)

            const shouldSpinwalk = user.directionChangedAt !== null
                && user.lastDirection == direction
                && (Date.now() - user.directionChangedAt) < 500

            if (user.direction != direction && !shouldSpinwalk)
            {
                // ONLY CHANGE DIRECTION
                user.lastDirection = user.direction;
                user.direction = direction;
                user.directionChangedAt = Date.now();
            }
            else
            {
                // MOVE
                let newX = user.position.x
                let newY = user.position.y

                user.directionChangedAt = null;

                switch (direction)
                {
                    case "up": newY++; break;
                    case "down": newY--; break;
                    case "left": newX--; break;
                    case "right": newX++; break;
                }

                const rejectMovement = () =>
                {
                    log.debug("movement rejected", user.id)
                    socket.emit("server-reject-movement")
                }

                // prevent going outside of the map
                if (newX < 0) { rejectMovement(); return }
                if (newY < 0) { rejectMovement(); return }
                if (newX >= rooms[user.roomId].size.x) { rejectMovement(); return }
                if (newY >= rooms[user.roomId].size.y) { rejectMovement(); return }

                // prevent moving over a blocked square
                if (rooms[user.roomId].blocked.find(p => p.x == newX && p.y == newY))
                {
                    rejectMovement();
                    return
                }
                if (rooms[user.roomId].forbiddenMovements.find(p =>
                    p.xTo == newX &&
                    p.yTo == newY &&
                    p.xFrom == user.position.x &&
                    p.yFrom == user.position.y))
                {
                    rejectMovement()
                    return
                }

                // Become fat if you're at position 2,4 in yoshinoya room
                // But if you're a squid, you'll stay a squid all your life!
                if (user.roomId == "yoshinoya" && user.position.x == 2 && user.position.y == 4)
                {
                    changeCharacter(user, "hungry_giko", false)
                }

                user.position.x = newX
                user.position.y = newY
                user.lastMovement = Date.now()
                
                if (user.roomId == "idoA" && user.position.x == 6 && user.position.y == 6)
                {
                    setTimeout(() => {
                        if (user.position.x == 6 && user.position.y == 6)
                        {
                            log.info(user.id, "changing to takenoko")
                            changeCharacter(user, "takenoko", false)
                        }
                    }, 10000)
                }

            }

            const move: MoveDto = {
                userId: user.id,
                x: user.position.x,
                y: user.position.y,
                direction: user.direction,
                lastMovement: user.lastMovement,
                isInstant: false,
                shouldSpinwalk,
            }
            userRoomEmit(user, "server-move", move);
        }
        catch (e)
        {
            logException(e, user)
        }
    });
    socket.on("user-bubble-position", function (position: string)
    {
        try
        {
            if (position != "up" && position != "down" && position != "left" && position != "right")
                return

            user.bubblePosition = position;

            userRoomEmit(user, "server-bubble-position", user.id, position);
        }
        catch (e)
        {
            logException(e, user)
        }
    });
    socket.on("user-want-to-stream", async function (data: {
        streamSlotId: number,
        withVideo: boolean,
        withSound: boolean,
        isVisibleOnlyToSpecificUsers: boolean,
        isPrivateStream: boolean,
        isNicoNicoMode: boolean,
        streamIsVtuberMode: boolean,
        info: any,
    })
    {
        try
        {
            const {
                streamSlotId,
                withVideo,
                withSound,
                info,
                isVisibleOnlyToSpecificUsers,
                streamIsVtuberMode,
                isNicoNicoMode
            } = data

            log.info("user-want-to-stream", user.id,
                     "streamSlotId:", streamSlotId,
                     "room:", user.roomId,
                     "isVisibleOnlyToSpecificUsers:", isVisibleOnlyToSpecificUsers,
                     "streamIsVtuberMode:", streamIsVtuberMode,
                     JSON.stringify(info))

            if (getClientVersion(socket) < minimumClientVersionForStreams)
            {
                // page_refresh_required is used because old clients already have a translation for it
                log.info("ERROR server-not-ok-to-stream", "client too old", user.id, getClientVersion(socket))
                socket.emit("server-not-ok-to-stream", "page_refresh_required")
                return
            }

            if (!getUser(user.id))
            {
                log.info("ERROR server-not-ok-to-stream", "start_stream_user_does_not_exist", user.id, user.roomId, streamSlotId)
                socket.emit("server-not-ok-to-stream", "start_stream_user_does_not_exist")
                return
            }

            const { areaId, roomId } = user
            const roomState = roomStates[areaId][roomId];
            const stream = roomState.streams[streamSlotId]

            if (!stream)
            {
                // I'm not sure why the log is full of errors about the stream object being undefined... Maybe
                // there are some race conditions with users quickly starting a stream after changing room? Sounds unlikely,
                // so for now I'll just add some more detailed logging and let the client also know something wrong happened.
                log.info("ERROR server-not-ok-to-stream", "start_stream_stream_slot_does_not_exist", user.id, user.roomId, streamSlotId)
                socket.emit("server-not-ok-to-stream", "start_stream_stream_slot_does_not_exist")
                return
            }

            if (stream.publisher == user)
            {
                await clearStream(user);

                // The user may have changed room in the meantime
                if (user.areaId != areaId || user.roomId != roomId)
                {
                    log.info("ERROR server-not-ok-to-stream", "user changed room", user.id, areaId, roomId, streamSlotId)
                    socket.emit("server-not-ok-to-stream", "start_stream_unknown_error")
                    return
                }
            }

            if (stream.isActive && stream.publisher !== null)
            {
                log.info("server-not-ok-to-stream", user.id)
                if (isUserBlocking(stream.publisher, user))
                    socket.emit("server-not-ok-to-stream", "start_stream_stream_slot_already_taken_by_blocking_streamer")
                else if (isUserBlocking(user, stream.publisher))
                    socket.emit("server-not-ok-to-stream", "start_stream_stream_slot_already_taken_by_blocked_streamer")
                else
                    socket.emit("server-not-ok-to-stream", "start_stream_stream_slot_already_taken")
                return;
            }
            
            const gateway = pickGateway(getAllStreamSlots())
            if (!gateway)
            {
                log.info("ERROR server-not-ok-to-stream", "no media gateway available", user.id)
                socket.emit("server-not-ok-to-stream", "start_stream_unknown_error")
                return
            }

            const streamId = stream.streamId + 1
            const streamKey = makeStreamKey(areaId, roomId, streamSlotId, streamId)

            stream.streamId = streamId
            stream.streamKey = streamKey
            stream.gatewayId = gateway.id
            stream.publisherSessionId = null
            stream.isActive = true
            stream.isReady = false
            stream.withVideo = withVideo
            stream.withSound = withSound
            stream.isVisibleOnlyToSpecificUsers = isVisibleOnlyToSpecificUsers
            stream.publisher = user;
            stream.listeners = []
            stream.streamIsVtuberMode = streamIsVtuberMode
            stream.isNicoNicoMode = isNicoNicoMode

            setTimeout(async () =>
            {
                if (stream.streamId == streamId &&
                    stream.isActive &&
                    !stream.isReady &&
                    stream.publisher == user)
                {
                    log.info(user.id, "No publisher-connected event received for", streamKey)
                    await clearStream(user)
                }
            }, publisherConnectTimeout);

            sendUpdatedStreamSlotState(user)

            emitServerStats(user.areaId)

            log.info("server-ok-to-stream", user.id, streamKey, "gateway:", gateway.id)
            socket.emit("server-ok-to-stream", createGrant(gateway, user.id, streamKey, "publish", getStreamMetadata(stream)))
        }
        catch (e)
        {
            logException(e, user)
            socket.emit("server-not-ok-to-stream", "start_stream_unknown_error")
        }
    })
    socket.on("user-want-to-stop-stream", async function ()
    {
        try
        {
            log.info(user.id, "user-want-to-stop-stream")
            await clearStream(user)
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    // Sent by a streamer whose connection to the media gateway dropped: it gets a new
    // token for the same stream, and the new publisher session replaces the old one.
    socket.on("user-want-to-reconnect-stream", function (streamSlotId: number)
    {
        try
        {
            log.info("user-want-to-reconnect-stream", user.id, streamSlotId)

            const stream = roomStates[user.areaId][user.roomId].streams[streamSlotId]
            const gateway = stream && getGateway(stream.gatewayId)
            if (!stream || !stream.isActive || stream.publisher != user || !gateway || !stream.streamKey)
            {
                log.info("user-want-to-reconnect-stream", user.id, "no stream to reconnect to")
                return
            }

            socket.emit("server-ok-to-stream", createGrant(gateway, user.id, stream.streamKey, "publish", getStreamMetadata(stream)))
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-want-to-take-stream", async function (streamSlotId: number)
    {
        try
        {
            log.info("user-want-to-take-stream", user.id, streamSlotId)

            if (streamSlotId === undefined) return;

            if (getClientVersion(socket) < minimumClientVersionForStreams)
            {
                log.info("server-not-ok-to-take-stream", "client too old", user.id, streamSlotId, getClientVersion(socket))
                socket.emit("server-not-ok-to-take-stream", streamSlotId);
                // Old clients don't show anything when they get server-not-ok-to-take-stream, so also tell
                // them why in the chat log. page_refresh_required is used because they already have a translation for it.
                socket.emit("server-system-message", "page_refresh_required")
                return
            }

            const roomState = roomStates[user.areaId][user.roomId];
            const stream = roomState.streams[streamSlotId];
            const gateway = stream && getGateway(stream.gatewayId)
            const streamKey = stream?.streamKey

            if (!stream || !gateway || !streamKey || !canTakeStream(user, stream, streamKey))
            {
                log.info("server-not-ok-to-take-stream", user.id, streamSlotId)
                socket.emit("server-not-ok-to-take-stream", streamSlotId);
                return;
            };

            // If this user was just kicked from this stream (or dropped it), make sure the
            // gateway processed that before giving out a new token.
            await waitForPendingKicks(streamKey, user.id)

            // Everything may have changed while waiting: the user may have changed room,
            // or blocked or been blocked by the streamer, or been removed from the allow-list.
            if (!canTakeStream(user, stream, streamKey))
            {
                log.info("server-not-ok-to-take-stream", user.id, streamSlotId, "stream or user changed")
                socket.emit("server-not-ok-to-take-stream", streamSlotId);
                return
            }

            if (!stream.listeners.some(l => l == user))
                stream.listeners.push(user);

            log.info("server-ok-to-take-stream", user.id, streamKey, "gateway:", gateway.id)
            socket.emit("server-ok-to-take-stream", streamSlotId, createGrant(gateway, user.id, streamKey, "watch"));
        }
        catch (e)
        {
            logException(e, user)
            socket.emit("server-not-ok-to-take-stream", streamSlotId);
        }
    })

    socket.on("user-want-to-drop-stream", async function (streamSlotId: number)
    {
        try
        {
            log.info(user.id, "user-want-to-drop-stream")
            if (streamSlotId === undefined) return;
            const roomState = roomStates[user.areaId][user.roomId];
            const stream = roomState.streams[streamSlotId];
            if (!stream) return;
            await dropListener(user, stream);
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-change-room", async function (data: { targetRoomId: string, targetDoorId?: string })
    {
        try
        {
            let { targetRoomId, targetDoorId } = data

            log.info("user-change-room", user.id, targetRoomId, targetDoorId)

            // Validation
            if (!rooms.hasOwnProperty(targetRoomId)) return;
            if (targetDoorId && !rooms[targetRoomId].doors.hasOwnProperty(targetDoorId)) return;
            
            await clearStream(user)
            await clearRoomListener(user)
            quitJanken(user)
            userRoomEmit(user, "server-user-left-room", user.id)
            socket.leave(user.areaId + user.roomId)

            if (targetDoorId == undefined)
                targetDoorId = rooms[targetRoomId].spawnPoint;

            if (!(targetDoorId in rooms[targetRoomId].doors))
            {
                log.error(user.id, "Could not find door " + targetDoorId + " in room " + targetRoomId);
                return;
            }

            const door = rooms[targetRoomId].doors[targetDoorId]

            user.position = { x: door.x, y: door.y }
            if (door.direction !== null) user.direction = door.direction
            user.roomId = targetRoomId
            setUserAsActive(user)
            user.lastRoomMessage = "";

            sendCurrentRoomState()

            socket.join(user.areaId + targetRoomId)
            sendNewUserInfo()
        }
        catch (e)
        {
            logException(e, user)
        }
    })


    socket.on("user-block", function ( userId: string )
    {
        try
        {
            log.info("user-block", user.id, userId)
            const blockedUser = getUser(userId);
            if (!blockedUser) return; // TODO Return a message to tell the user that the blocking failed
            
            // filter out previous blockers and blockees
            const blockersUserList = getFilteredConnectedUserList(user, user.roomId, user.areaId)

            for (const ip of blockedUser.ips)
                user.blockedIps.push(ip);

            const streams = roomStates[user.areaId][user.roomId].streams;

            blockersUserList
                .filter((u) => u.socketId && isUserBlocking(user, u))
                .forEach((u) =>
            {
                io.to(u.socketId!).emit("server-user-left-room", user.id)
                io.to(u.socketId!).emit("server-update-current-room-streams", toStreamSlotDtoArray(u, streams))

                socket.emit("server-user-left-room", u.id);
            })

            socket.emit("server-update-current-room-streams", toStreamSlotDtoArray(user, streams))

            // Disconnect listeners from streams they can't see anymore
            for (const stream of streams)
            {
                if (!stream.publisher) continue
                for (const listener of stream.listeners.slice())
                    if (isUserBlocking(stream.publisher, listener) || isUserBlocking(listener, stream.publisher))
                        dropListener(listener, stream)
            }

            emitServerStats(user.areaId);
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-ping", function() {
        try
        {
            if (!user) return
            if (user.disconnectionTime) return

            log.info("user-ping", user.id)
            setUserAsActive(user)
            userRoomEmit(user, "server-user-active", user.id);
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("special-events:client-add-shrine-coin", function () {
        try
        {
            if (user.roomId != "jinja")
                return;
            //this only triggers in the jinja room so, technically speaking, I don't have to check for state
            //get donation box
            roomStates[user.areaId][user.roomId].coinCounter += 10;
            //send the value to users
            userRoomEmit(user, "special-events:server-add-shrine-coin", roomStates[user.areaId][user.roomId].coinCounter);
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-want-to-join-janken", function()
    {
        try
        {
            log.info("user-want-to-join-janken", user.id)
            const state = roomStates[user.areaId][user.roomId].janken
            if(state.stage != "joining") return
            
            if(!state.player1Id)
            {
                state.player1Id = user.id
                sendUpdatedJankenState(user.areaId, user.roomId)
            }
            else if(!state.player2Id)
            {
                state.player2Id = user.id
                setupJankenStageChoosing(user.areaId, user.roomId)
            }
        }
        catch (e)
        {
            logException(e, user)
        }
    })
    
    socket.on("user-want-to-choose-janken-hand", function(hand: any)
    {
        try
        {
            log.info("user-want-to-choose-janken-hand", user.id, hand)
            const state = roomStates[user.areaId][user.roomId].janken
            if (state.stage != "choosing") return
            
            if(state.player1Id == user.id && !state.player1Hand)
                state.player1Hand = hand
            if(state.player2Id == user.id && !state.player2Hand)
                state.player2Hand = hand
            if (!state.player1Hand || !state.player2Hand)
                return
            state.stage = "phrase"
            sendUpdatedJankenState(user.areaId, user.roomId)
            if (state.player1Hand && state.player2Hand)
                setTimeout(determineJankenResults, 2000, user.areaId, user.roomId)
        }
        catch (e)
        {
            logException(e, user)
        }
    })
    
    socket.on("user-want-to-quit-janken", function()
    {
        try
        {
            log.info("user-want-to-quit-janken", user.id)
            quitJanken(user)
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-update-allowed-listener-ids", async function (allowedListenerIDs: string[]) {
        try
        {
            log.info("user-update-allowed-listener-ids", user.id, JSON.stringify(allowedListenerIDs))
            const stream = roomStates[user.areaId][user.roomId].streams.find(s => s.publisher?.id == user.id)
            if(!stream) return;
            if (!Array.isArray(allowedListenerIDs) || !allowedListenerIDs.every(id => typeof id == "string")) return;
            stream.allowedListenerIDs = allowedListenerIDs
            // Keep the copy on the gateway up to date, it's used to rebuild the slot after a backend restart
            const metadata = getStreamMetadata(stream)
            if (stream.gatewayId !== null && stream.streamKey !== null && metadata)
                updateStreamMetadata(stream.gatewayId, stream.streamKey, metadata)
            const revokedListeners = stream.listeners.filter(l => !allowedListenerIDs.includes(l.id));
            for (const listener of revokedListeners) {
                await dropListener(listener, stream);
            }
            
            sendUpdatedStreamSlotState(user)
        }
        catch (e)
        {
            logException(e, user)
        }
    })

    socket.on("user-get-room-list", function() {
        try {
            const areaId = user.areaId
            const roomList = getRoomList(user, areaId)
            if (user.socketId)
                io.to(user.socketId).emit("server-room-list", roomList)
        } catch (e) {
            logException(e, user)
        }
    })

});

function emitServerStats(areaId: string)
{
    const allConnectedUsers = getAllUsers().filter(u => !u.isGhost)
    const logLineAreas = siteAreas.map(area =>
    {
        return area.id + " users: " + allConnectedUsers.filter(u => u.areaId == area.id).length + " " +
            area.id + " streams: " + Object.values(roomStates[area.id]).map(s => s.streams).flat().filter(s => s.publisher != null && s.publisher.id).length
    }).join(" ")
    const allIps = new Set(allConnectedUsers.map(u => Array.from(u.ips.values())).flat())
    const allActiveIps = new Set(allConnectedUsers.filter(u => !u.isInactive).map(u => Array.from(u.ips.values())).flat())

    log.info("Server stats:", logLineAreas, "total IPs:", allIps.size, "active IPs:", allActiveIps.size)

    getConnectedUserList(null, areaId).forEach((u) =>
    {
        const connectedUserIds: Set<string> = getFilteredConnectedUserList(u, null, areaId)
            .reduce((acc, val) => acc.add(val.id), new Set<string>())

        if (u.socketId)
            io.to(u.socketId).emit("server-stats", {
                userCount: connectedUserIds.size,
                streamCount: Object.values(roomStates[areaId])
                    .map(s => s.streams)
                    .flat()
                    .filter(s => s.publisher !== null && s.publisher.id && connectedUserIds.has(s.publisher.id))
                    .length.toString()
            })
    });
}

function changeCharacter(user: Player, characterId: string, isAlternateCharacter: boolean)
{
    if (user.characterId == "ika")
        return // The curse of being a squid can never be lifted.

    user.characterId = characterId
    user.isAlternateCharacter = isAlternateCharacter
    user.lastAction = Date.now()
    userRoomEmit(user, "server-character-changed", user.id, user.characterId, user.isAlternateCharacter)
}

function userRoomEmit(user: Player, event: string, ...params: any[])
{
    for (const u of getFilteredConnectedUserList(user, user.roomId, user.areaId))
        if (u.socketId)
            io.to(u.socketId).emit(event, ...params)
}

function roomEmit(areaId: string, roomId: string, event: string, ...msg: any[])
{
    getConnectedUserList(roomId, areaId)
        .forEach((u) => u.socketId && io.to(u.socketId).emit(event, ...msg));
}

function toStreamSlotDtoArray(user: Player, streamSlots: StreamSlot[]): StreamSlotDto[]
{
    return streamSlots.map((s) =>
    {
        const isInactive = !s.publisher
            || (user && s.publisher.id != user.id
                && (isUserBlocking(user, s.publisher)
                    || isUserBlocking(s.publisher, user)));
        return {
            isActive: isInactive ? false : s.isActive,
            isReady: isInactive ? false : s.isReady,
            withSound: isInactive ? null : s.withSound,
            withVideo: isInactive ? null : s.withVideo,
            userId: isInactive ? null : (s.publisher?.id || null),
            isVisibleOnlyToSpecificUsers: isInactive ? null : s.isVisibleOnlyToSpecificUsers,
            isAllowed: !s.isVisibleOnlyToSpecificUsers
                       || !!s.allowedListenerIDs.find(id => id == user.id)
                       || s.publisher?.id == user.id,
            streamIsVtuberMode: isInactive ? null : s.streamIsVtuberMode,
            isNicoNicoMode: isInactive ? null : s.isNicoNicoMode,
            isJumping: false,
        }
    })
}

function toPlayerDto(player: Player): PlayerDto
{
    const playerDto: PlayerDto = {
        id: player.id,
        name: player.name,
        position: player.position,
        direction: player.direction,
        roomId: player.roomId,
        characterId: player.characterId,
        isInactive: player.isInactive,
        bubblePosition: player.bubblePosition,
        voicePitch: player.voicePitch,
        lastRoomMessage: player.lastRoomMessage?.toLocaleLowerCase().match(settings.censoredWordsRegex) ? "" : player.lastRoomMessage,
        isAlternateCharacter: player.isAlternateCharacter,
        lastMovement: player.lastMovement,
    };
    if (rooms[player.roomId].forcedAnonymous)
    {
        playerDto.name = "";
    }
    return playerDto;
}

if (settings.enableSSL)
    app.use(HTTPS({ trustProtoHeader: true }))

app.use(compression({
    filter: (req, res) =>
    {
        if (req.headers['x-no-compression'])
        {
            // don't compress responses with this request header
            return false
        }

        // fallback to standard filter function
        return compression.filter(req, res)
    }
}))

// https://stackoverflow.com/a/18517550
// "The router doesn't overwrite X-Forwarded-For, but it does guarantee that the real origin will always be the last item in the list."
function getRealIp(req: Request)
{
    return req.ips[req.ips.length - 1] ?? req.ip
}

function getRealIpWebSocket(socket: Socket): string
{
    const forwardedFor = socket.request.headers["x-forwarded-for"] as string
    if (!forwardedFor)
        return socket.request.socket.remoteAddress!

    return forwardedFor.split(",").map(x => x.trim()).pop()!
}

const cachedJsBundle = (() => {
    return ""
      + readFileSync("public/scripts/riffwave.js").toString() + '\n'
      + readFileSync("public/scripts/Blob.js").toString() + '\n'
      + readFileSync("public/scripts/animalese.js").toString() + '\n'
      + readFileSync("public/scripts/input-knobs.js").toString() + '\n'
      + readFileSync("public/scripts/polyfills.js").toString() + '\n'
      + 'window.EXPECTED_SERVER_VERSION = Number.parseInt("' + appVersion.toString() + '")' + '\n'
})()

app.get("/api/server_generated_bundle.js", async (req, res) =>
{
    const siteAreasInfo: SiteAreasInfo = Object.fromEntries(Object.keys(roomStates).map(areaId =>
    {
        const connectedUserIds: Set<string> = getConnectedUserList(null, areaId)
            .filter((u) => !u.blockedIps.includes(getRealIp(req)))
            .reduce((acc, val) => acc.add(val.id), new Set<string>())

        return [areaId, {
            userCount: connectedUserIds.size,
            streamCount: Object.values(roomStates[areaId])
                .map(s => s.streams)
                .flat()
                .filter(s => s.publisher != null && s.publisher.id && connectedUserIds.has(s.publisher.id))
                .length
        }]
    }))

    const fullJsBundle = cachedJsBundle + 'window.siteAreasInfo = JSON.parse("' + JSON.stringify(siteAreasInfo).replace(/\"/g, "\\\"") + '")' + '\n';

    res.set({
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache'
    })
    res.end(fullJsBundle)
})

const svgCrispCache: { [path: string]: string } = {};

app.get(/(.+)\.crisp\.svg$/i, async (req, res) =>
{
    try
    {
        const returnImage = function (data: string)
        {
            res.set({
                'Content-Type': 'image/svg+xml',
                'Cache-Control': 'public, max-age=604800, immutable'
            });
            res.end(data);
        };

        const svgPath = req.params[0] + ".svg";

        if (svgPath in svgCrispCache)
        {
            returnImage(svgCrispCache[svgPath]);
            return;
        }

        log.info("Fetching svg: " + svgPath)
        let data = await readFile("public" + svgPath, 'utf8')

        data = data.replace('<svg', '<svg shape-rendering="crispEdges"');

        svgCrispCache[svgPath] = data;

        returnImage(data);
    }
    catch (e)
    {
        res.end(stringifyException(e))
    }
})

app.use(function (req, res, next) {
    // This middleware only works in production because when using `yarn dev-frontend`, the frontend
    // is served by vite and not by express.
    if (req.path == "/")
        log.info("Fetching root..." + getRealIp(req) + " " + req.rawHeaders.filter(h => !h.startsWith(adminKeyName)).join("|"))
    next()
})

if (isProduction)
{
    const static_properties = {
        setHeaders: (res: any, path: any) => {
            // Cache images for one week. I made the frontend append ?v=version to image URLs,
            // so that it won't try to use the cached images when it's opening a new version of the website.
            if (path.match(/\.(svg|png)$/i))
                res.set("Cache-Control", "public, max-age=604800, immutable")
            else
                res.set("Cache-Control", "no-cache")
        }
    };

    app.use(express.static('dist', static_properties));
    app.use(express.static('dist/favicons', static_properties));
}

app.get("/api/areas/:areaId/rooms/:roomId", (req, res) =>
{
    try
    {
        function setResponseToUnauthorized(msg: string)
        {
            log.error(getRealIp(req), msg)
            res.status(401)
            res.end("")
        }

        const roomId = req.params.roomId
        const areaId = req.params.areaId

        const bearerHeader = req.headers["authorization"]
        if (!bearerHeader)
        {
            setResponseToUnauthorized(`ERROR: Room API called with no authentication`)
            return
        }
        
        const userPrivateId = bearerHeader.split(" ")[1]
        const user = getUserByPrivateId(userPrivateId)

        if (!user)
        {
            setResponseToUnauthorized(`ERROR: User ${userPrivateId} doesn't exist`)
            return
        }

        if (user.areaId != areaId || user.roomId != roomId)
        {
            setResponseToUnauthorized(`ERROR: User ${userPrivateId} tried to access room ${roomId} on ${areaId} but he's in room ${user.roomId} on ${user.areaId}`)
            return
        }

        const filteredList: Player[] = getFilteredConnectedUserList(user, roomId, areaId)

        const dto: RoomStateDto = {
            currentRoom: rooms[roomId],
            connectedUsers: filteredList.map(toPlayerDto),
            streams: [],
            jankenState: buildJankenStateDto(areaId, roomId),
            coinCounter: roomStates[areaId][roomId].coinCounter,
        }

        res.json(dto)
    }
    catch (e)
    {
        res.end(stringifyException(e))
    }
})

app.get("/api/areas/:areaId/rooms", (req, res) =>
{
    try
    {
        function setResponseToUnauthorized(msg: string)
        {
            log.error(getRealIp(req), msg)
            res.status(401)
            res.end("")
        }

        const areaId = req.params.areaId
        const bearerHeader = req.headers["authorization"]

        if (!bearerHeader)
        {
            setResponseToUnauthorized("ERROR: Room list API called with no authentication")
            return
        }

        const userPrivateId = bearerHeader.split(" ")[1]
        const user = getUserByPrivateId(userPrivateId)

        if (!user)
        {
            setResponseToUnauthorized(`ERROR: User ${userPrivateId} doesn't exist`)
            return
        }

        if (user.areaId != areaId)
        {
            setResponseToUnauthorized(`ERROR: User ${userPrivateId} tried to access room list on ${areaId} but he's on ${user.areaId}`)
            return
        }

        res.json(getRoomList(user, areaId))
    }
    catch (e)
    {
        res.end(stringifyException(e))
    }
})

function getCharacterImages(crisp: boolean)
{
    const characterIds = readdirSync("public/characters")

    const output: { [characterId: string]: CharacterSvgDto} = {}
    for (const characterId of characterIds)
    {
        const extension = characterId == "molgiko" ? "png" : "svg"

        const getCharacterImage = (path: string, crisp: boolean) => {
            const completePath = "public/characters/" + path

            if (!existsSync(completePath))
                return null
            
            let text = readFileSync(completePath, { encoding: path.endsWith(".svg") ? "utf-8" : "base64"})

            if (crisp && path.endsWith(".svg"))
                text = text.replace('<svg', '<svg shape-rendering="crispEdges"')

            return text
        }

        output[characterId] = {
            isBase64: extension == "png",
            frontSitting: (getCharacterImage(characterId + "/front-sitting." + extension, crisp))!,
            frontStanding: (getCharacterImage(characterId + "/front-standing." + extension, crisp))!,
            frontWalking1: (getCharacterImage(characterId + "/front-walking-1." + extension, crisp))!,
            frontWalking2: (getCharacterImage(characterId + "/front-walking-2." + extension, crisp))!,
            backSitting: (getCharacterImage(characterId + "/back-sitting." + extension, crisp))!,
            backStanding: (getCharacterImage(characterId + "/back-standing." + extension, crisp))!,
            backWalking1: (getCharacterImage(characterId + "/back-walking-1." + extension, crisp))!,
            backWalking2: (getCharacterImage(characterId + "/back-walking-2." + extension, crisp))!,
            frontSittingAlt: getCharacterImage(characterId + "/front-sitting-alt." + extension, crisp),
            frontStandingAlt: getCharacterImage(characterId + "/front-standing-alt." + extension, crisp),
            frontWalking1Alt: getCharacterImage(characterId + "/front-walking-1-alt." + extension, crisp),
            frontWalking2Alt: getCharacterImage(characterId + "/front-walking-2-alt." + extension, crisp),
            backSittingAlt: getCharacterImage(characterId + "/back-sitting-alt." + extension, crisp),
            backStandingAlt: getCharacterImage(characterId + "/back-standing-alt." + extension, crisp),
            backWalking1Alt: getCharacterImage(characterId + "/back-walking-1-alt." + extension, crisp),
            backWalking2Alt: getCharacterImage(characterId + "/back-walking-2-alt." + extension, crisp),
        }
    }
    return output
}

const regularCharacterImages = getCharacterImages(false)
app.get("/api/characters/regular", async (req, res) =>
{
    try
    {
        res.set("Cache-Control", "public, max-age=604800, immutable")
        res.json(regularCharacterImages) 
    }
    catch (e) { res.end(stringifyException(e)) }
})

const crispCharacterImages = getCharacterImages(true)
app.get("/api/characters/crisp", async (req, res) =>
{
    try
    {
        res.set("Cache-Control", "public, max-age=604800, immutable")
        res.json(crispCharacterImages) 
    }
    catch (e) { res.end(stringifyException(e)) }
})

app.use(express.urlencoded({ extended: false }))
app.use(express.json());
app.use(express.text());

// Events from the media gateways, see docs/refactoring-plan.md ("Gateway -> backend events")
app.post("/api/media-gateway/events", async (req, res) =>
{
    try
    {
        if (!isValidAdminAuthorization(req.headers.authorization))
        {
            res.sendStatus(401)
            return
        }

        const { type, streamKey, sessionId, userId } = req.body ?? {}
        log.info("media gateway event", type, streamKey, sessionId, userId)

        const parsedKey = typeof streamKey == "string" ? parseStreamKey(streamKey) : null
        const stream = parsedKey && roomStates[parsedKey.areaId]?.[parsedKey.roomId]?.streams[parsedKey.slotId]
        const publisher = stream?.publisher

        // Ignore events about streams that already ended
        if (!stream || !publisher || !stream.isActive || stream.streamKey !== streamKey || publisher.id !== userId)
        {
            res.sendStatus(204)
            return
        }

        if (type == "publisher-connected")
        {
            stream.publisherSessionId = sessionId
            // The metadata in the publish token may be older than the stream's current
            // settings (for example if the allow-list changed before the publisher connected)
            const metadata = getStreamMetadata(stream)
            if (stream.gatewayId !== null && metadata)
                updateStreamMetadata(stream.gatewayId, streamKey, metadata)
            if (!stream.isReady)
            {
                stream.isReady = true
                sendUpdatedStreamSlotState(publisher)
            }
        }
        else if (type == "publisher-disconnected" && stream.publisherSessionId === sessionId)
        {
            stream.publisherSessionId = null
            startPublisherReconnectGracePeriod(stream)
        }

        res.sendStatus(204)
    }
    catch (e)
    {
        logException(e, null)
        res.sendStatus(500)
    }
})

app.get("/api/version", (req, res) =>
{
    res.json(appVersion)
})
app.get("/version", (req, res) =>
{
    res.json(appVersion)
})

// not sure if it's okay to have the secret in the URL. where could it be leaked?
// it could be leaked on heroku's logs...
app.get(`/admin`, (req, res) => {
    try 
    {
        const output = `<p>
                            <a href='/admin/user-list'>user-list</a>
                            <a href='/admin/banned-ip-list'>banned-ip-list</a>
                            <a href='/admin/ban-ip-entry'>ban-ip-entry</a>
                        </p>
                        <form action='/admin/admin-login' method='post'>
                            <input type='text' name='key'><br/>
                            <input type='submit' value='login'>
                        </form>`

        res.set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
        })

        res.end(output)
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

const adminKeyName = "gikopoipoi-admin-key"

app.post("/admin/admin-login", (req, res) => {
    try 
    {
        res.cookie(adminKeyName, req.body.key, { httpOnly: true, secure: true })
        res.redirect(301, "/admin")
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.use(cookieParser());

app.get(`/admin/user-list`, (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        const users = getAllUsers()
                        .filter(u => !u.isGhost)
                        .sort((a, b) => (a.areaId + a.roomId + a.name + a.lastRoomMessage).localeCompare(b.areaId + b.roomId + b.name + b.lastRoomMessage))

        const streamSlots = Object.values(roomStates).map(x => Object.values(x))
                                .flat()
                                .map(x => x.streams)
                                .flat()

        const userList: string = users.map(user => "<input type='checkbox' name='" + user.id + "' id='" + user.id + "'><label for='" + user.id + "'>"
                                                    + user.areaId + " "
                                                    + user.roomId + " "
                                                    + " &lt;" + user.name +  "&gt;"
                                                    + user.lastRoomMessage
                                                    + " streaming: " + (streamSlots.find(s=> s.publisher == user) ? "Y" : "N")
                                                    + " " + user.ips
                                                    + "</label>").join("</br>")

        const banButton = "<br/><input type='submit' name='ban_button' value='ban'><input type='submit' name='kick_button' value='kick'>"

        const output = "<form action='/admin/ban-or-kick' method='post'>" + userList + banButton + "</form>"

        res.set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
        })

        res.end(output)
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.get(`/admin/banned-ip-list`, (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        const userList: string = Array.from(bannedIPs).map(ip => `<input type='checkbox' name='${ip}' id='${ip}'><label for='${ip}'>${ip}</label>`).join("</br>")
        const banButton = "<br/><input type='submit' value='unban'>"
        const output = "<form action='/admin/unban' method='post'>" + userList + banButton + "</form>"
        res.set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
        })
        res.end(output)
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.get(`/admin/ban-ip-entry`, (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        const output = `<form action='/admin/ban-ip' method='post'>
                            <input type='text' name='ip'><br/>
                            <input type='submit' value='ban'>
                        </form>`

        res.set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
        })

        res.end(output)
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.post(`/admin/ban-or-kick`, async (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        const isBan = !!req.body["ban_button"]

        const userIdsToBan = Object
            .keys(req.body)
            .filter(k => k != "ban_button" && k != "kick_button")

        for (const id of userIdsToBan)
        {
            const user = getUser(id)
            if (!user)
                continue
            for (const ip of user.ips)
                await banOrKickIP(ip, isBan ? "ban" : "kick")
        }
        res.end("done")
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.post(`/admin/ban-ip`, async (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        await banOrKickIP(req.body.ip, "ban")
        res.end("done")
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.post(`/admin/unban`, async (req, res) => {
    try 
    {
        if (req.cookies[adminKeyName] != settings.adminKey)
        {
            res.end("no")
            return
        }

        const userIPsToUnban = Object.keys(req.body)
        for (const ip of userIPsToUnban)
        {
            log.info("UNBANNING " + ip)
            bannedIPs.delete(ip)
        }
        res.end("done")
    }
    catch (exc)
    {
        logException(exc, null)
        res.end("error")
    }
})

app.post("/api/client-log", (req, res) =>
{
    try
    {
        log.error(`Client log ${getRealIp(req)}:`, req.body.replace(/[\n\r]/g, ""))
        res.end()
    }
    catch (exc)
    {
        logException(exc, null)
        res.end()
    }
})

app.post("/api/login", async (req, res) =>
{
    try
    {
        const sendResponse = (response: LoginResponseDto) =>
        {
            // These are expected rejections, not server errors, so don't use 5xx codes
            if (response.error == "ip_restricted")
                res.statusCode = 403
            else if (!response.isLoginSuccessful)
                res.statusCode = 400
            res.json(response)
        }

        const ip = getRealIp(req)
        if (bannedIPs.has(ip))
        {
            sendResponse({
                appVersion,
                isLoginSuccessful: false,
                error: "ip_restricted",
            })
            return
        }

        const { userName, characterId, areaId, roomId } = req.body

        if (typeof userName !== "string")
        {
            try
            {
                log.info("Invalid username", getRealIp(req), "<" + JSON.stringify(userName) + ">", characterId, areaId)
            }
            catch {}

            sendResponse({
                appVersion,
                isLoginSuccessful: false,
                error: "invalid_username",
            })
            return;
        }

        log.info("Attempting to login", getRealIp(req), "<" + userName.replace(/#.*/, "#??????") + ">", characterId, areaId)

        if (settings.restrictLoginByIp)
        {
            const users = getUsersByIp(getRealIp(req), areaId);
            let sameIpUserCount = 0;
            for (const u of users)
            {
                // Don't count ghosts and also remove them, while we're at it
                if (u.isGhost)
                    await disconnectUser(u);
                else
                    sameIpUserCount++

                if (sameIpUserCount >= maximumUsersPerIpPerArea)
                    // No need to keep counting,
                    break;
            }
            if (sameIpUserCount >= maximumUsersPerIpPerArea)
            {
                sendResponse({
                    appVersion,
                    isLoginSuccessful: false,
                    error: "ip_restricted",
                })
                return;
            }
        }

        // Calculate tripcode and trim excessively long names
        const processedUserName = elaborateUserName(userName);

        const user = addNewUser(processedUserName, characterId, areaId, roomId, getRealIp(req));

        log.info("Logged in", user.id, user.privateId, "<" + user.name + ">", "from", getRealIp(req), areaId)
        sendResponse({
            appVersion,
            isLoginSuccessful: true,
            userId: user.id,
            privateUserId: user.privateId,
        })

    }
    catch (e)
    {
        logException(e, null)
        res.statusCode = 500
        res.end(stringifyException(e))
    }
})

// Whether the user may watch the stream, whose key is streamKey (the key is passed
// separately so that callers can check that the stream is still the same one).
function canTakeStream(user: Player, stream: StreamSlot, streamKey: string): boolean
{
    const key = parseStreamKey(streamKey)
    return !!key
        && stream.streamKey === streamKey
        && stream.isActive
        && stream.isReady
        && stream.publisher !== null
        && key.areaId == user.areaId
        && key.roomId == user.roomId
        && roomStates[key.areaId]?.[key.roomId]?.streams[key.slotId] === stream
        // Both directions: a user who blocked the streamer is invisible to the streamer,
        // so it mustn't be able to watch the stream unnoticed.
        && !isUserBlocking(stream.publisher, user)
        && !isUserBlocking(user, stream.publisher)
        && (!stream.isVisibleOnlyToSpecificUsers || stream.allowedListenerIDs.includes(user.id))
}

function getAllStreamSlots(): StreamSlot[]
{
    return Object.values(roomStates)
        .flatMap(area => Object.values(area))
        .flatMap(roomState => roomState.streams)
}

// Removes a listener from a stream and disconnects it from the media gateway.
async function dropListener(user: Player, stream: StreamSlot)
{
    const listenerIndex = stream.listeners.findIndex(p => p == user);
    if (listenerIndex === -1) return
    stream.listeners.splice(listenerIndex, 1)
    log.info("dropListener", user.id, stream.streamKey)
    if (stream.gatewayId !== null && stream.streamKey !== null)
        await kickWatcher(stream.gatewayId, stream.streamKey, user.id)
}

async function clearStream(user: Player)
{
    try
    {
        if (!user) return

        log.info(user.id, "trying clearStream:", user.areaId, user.roomId)

        const roomState = roomStates[user.areaId][user.roomId];
        const stream = roomState.streams.find(s => s.publisher == user);

        if (stream && stream.isActive)
        {
            const gatewayId = stream.gatewayId
            const streamKey = stream.streamKey

            stream.isActive = false
            stream.isReady = false
            // Need to clear stream.publisher before calling sendUpdatedStreamSlotState(),
            // otherwise the DTO sent to the clients will erroneously have a userId despite
            // not being active.
            stream.publisher = null
            stream.listeners = []
            stream.isVisibleOnlyToSpecificUsers = null
            stream.allowedListenerIDs = []
            stream.gatewayId = null
            stream.streamKey = null
            stream.publisherSessionId = null

            sendUpdatedStreamSlotState(user)
            emitServerStats(user.areaId)

            if (gatewayId !== null && streamKey !== null)
                await endStream(gatewayId, streamKey)
        }
    }
    catch (error)
    {
        logException(error, user)
    }
}

async function clearRoomListener(user: Player)
{
    try
    {
        if (!user) return

        log.info(user.id, "trying to clear room of listener:", user.areaId, user.roomId)

        for (const s of roomStates[user.areaId][user.roomId].streams)
            await dropListener(user, s)
    }
    catch (error)
    {
        logException(error, user)
    }
}

// Called when a media gateway is down or restarted: all its streams are gone.
async function clearStreamsOfGateway(gatewayId: string)
{
    for (const stream of getAllStreamSlots())
        if (stream.gatewayId == gatewayId && stream.publisher !== null)
            await clearStream(stream.publisher)
}

// Gives a publisher whose connection to the media gateway dropped some time to
// reconnect (with a new publisher session, which sends publisher-connected), then
// ends the stream.
function startPublisherReconnectGracePeriod(stream: StreamSlot)
{
    const streamKey = stream.streamKey
    const publisher = stream.publisher
    if (!publisher || !streamKey) return
    setTimeout(async () =>
    {
        if (stream.streamKey === streamKey && stream.isActive
            && stream.publisher == publisher && stream.publisherSessionId === null)
        {
            log.info(publisher.id, "publisher didn't reconnect to the media gateway", streamKey)
            await clearStream(publisher)
        }
    }, publisherReconnectGracePeriod)
}

// Gives a publisher whose socket disconnected some time to reconnect it, then ends the
// stream and removes the user from the room. Returns false if the user isn't streaming.
// Nothing needs to be cancelled: if in the meantime the socket reconnects (disconnectionTime
// is reset), nothing happens; if the stream ends for any other reason (stop, gateway
// events...) it's left alone; if the user is removed (kick, ban, ghost cleanup), so is
// everything else.
function startPublisherSocketReconnectGracePeriod(user: Player): boolean
{
    const stream = roomStates[user.areaId][user.roomId].streams.find(s => s.publisher == user && s.isActive)
    if (!stream) return false
    const streamKey = stream.streamKey
    const disconnectionTime = user.disconnectionTime
    log.info(user.id, "publisher socket disconnected, waiting for it to reconnect", streamKey)
    setTimeout(async () =>
    {
        try
        {
            if (!getUser(user.id) || !user.isGhost || user.disconnectionTime !== disconnectionTime)
                return
            log.info(user.id, "publisher socket didn't reconnect", streamKey)
            if (stream.streamKey === streamKey && stream.isActive && stream.publisher == user)
                await clearStream(user)
            userRoomEmit(user, "server-user-left-room", user.id)
        }
        catch (exc)
        {
            logException(exc, user)
        }
    }, publisherSocketReconnectGracePeriod)
    return true
}

// ---------------------------------------------------------------------------
// Rebuilding stream slots after a backend restart (see "Streams survive backend
// restarts" in docs/refactoring-plan.md). The gateways are the source of truth for
// which streams are live, and keep each stream's settings as metadata.

// How long a restarted backend waits for the publisher and the listeners of a rebuilt
// stream to reconnect their sockets.
const rebuiltStreamSocketGracePeriod = 30 * 1000
const gatewayRebuildRetryInterval = 5 * 1000

// Rebuilds the slots of the given gateway streams. Streams that can't be rebuilt are
// ended on their gateway. Returns the rebuilt slots.
function rebuildStreamSlots(gatewayStreams: { gatewayId: string, info: GatewayStreamInfo }[]): StreamSlot[]
{
    const rebuiltSlots: StreamSlot[] = []
    // Newest first: if several streams claim the same slot, the newest one wins.
    const sortedStreams = gatewayStreams
        .map(s => ({ ...s, key: parseStreamKey(s.info.streamKey) }))
        .sort((a, b) => (b.key?.streamId ?? 0) - (a.key?.streamId ?? 0))

    for (const { gatewayId, info, key } of sortedStreams)
    {
        try
        {
            const slot = key && roomStates[key.areaId]?.[key.roomId]?.streams[key.slotId]
            if (slot && slot.streamKey === info.streamKey && slot.gatewayId === gatewayId)
                continue // already known

            const result = rebuildStreamSlot(gatewayId, info)
            if (typeof result == "string")
            {
                log.info("Not rebuilding stream", info.streamKey, "from media gateway", gatewayId + ":", result)
                endStream(gatewayId, info.streamKey)
                continue
            }
            rebuiltSlots.push(result)
            log.info("Rebuilt stream", info.streamKey, "from media gateway", gatewayId,
                "publisher:", result.publisher?.id, "ready:", info.ready,
                "listeners:", result.listeners.map(l => l.id).join(","))
        }
        catch (exc)
        {
            logException(exc, null)
        }
    }
    return rebuiltSlots
}

// Returns the rebuilt slot, or the reason why the stream can't be rebuilt.
function rebuildStreamSlot(gatewayId: string, info: GatewayStreamInfo): StreamSlot | string
{
    const key = parseStreamKey(info.streamKey)
    if (!key) return "invalid stream key"
    const slot = roomStates[key.areaId]?.[key.roomId]?.streams[key.slotId]
    if (!slot) return "the stream slot doesn't exist"
    if (slot.isActive) return "the slot is taken by another stream"
    const metadata = parseStreamMetadata(info.metadata)
    if (!metadata) return "no valid metadata"
    const publisher = getUser(metadata.publisherUserId)
    if (!publisher) return "unknown publisher " + metadata.publisherUserId
    if (info.publisher && info.publisher.userId != publisher.id) return "the publisher session belongs to another user"
    if (publisher.areaId != key.areaId || publisher.roomId != key.roomId) return "the publisher is in another room"
    if (getAllStreamSlots().some(s => s.publisher == publisher)) return "the publisher has another stream"

    slot.streamId = Math.max(slot.streamId, key.streamId) // the next stream on this slot gets a new key
    slot.streamKey = info.streamKey
    slot.gatewayId = gatewayId
    // Same meaning as when set by the publisher-connected event: the session that is
    // connected and sending media, if any.
    slot.publisherSessionId = info.ready && info.publisher ? info.publisher.sessionId : null
    slot.isActive = true
    slot.isReady = info.announced
    slot.withVideo = metadata.withVideo
    slot.withSound = metadata.withSound
    slot.isVisibleOnlyToSpecificUsers = metadata.isVisibleOnlyToSpecificUsers
    slot.allowedListenerIDs = metadata.allowedListenerIDs
    slot.streamIsVtuberMode = metadata.streamIsVtuberMode
    slot.isNicoNicoMode = metadata.isNicoNicoMode
    slot.publisher = publisher
    slot.listeners = []

    for (const watcher of info.watchers)
    {
        const listener = getUser(watcher.userId)
        if (listener
            && listener != publisher
            && listener.areaId == key.areaId && listener.roomId == key.roomId
            && !isUserBlocking(publisher, listener) && !isUserBlocking(listener, publisher)
            && (!slot.isVisibleOnlyToSpecificUsers || slot.allowedListenerIDs.includes(listener.id))
            && !slot.listeners.some(l => l == listener))
        {
            slot.listeners.push(listener)
        }
        else
        {
            log.info("Not rebuilding listener", watcher.userId, "of stream", info.streamKey)
            kickWatcher(gatewayId, info.streamKey, watcher.userId)
        }
    }

    // A publisher that isn't connected to the gateway right now (the connection
    // dropped while the backend was down, or it is reconnecting) is handled like
    // after a publisher-disconnected event.
    if (slot.publisherSessionId === null)
        startPublisherReconnectGracePeriod(slot)

    // Publishers and listeners whose socket doesn't come back are removed, as if
    // their socket had disconnected.
    const streamKey = info.streamKey
    setTimeout(async () =>
    {
        try
        {
            if (slot.streamKey !== streamKey || !slot.publisher) return
            const publisherUser = slot.publisher
            if (publisherUser.isGhost)
            {
                log.info(publisherUser.id, "publisher of rebuilt stream", streamKey, "didn't reconnect")
                await clearStream(publisherUser)
                return
            }
            for (const listener of slot.listeners.slice())
                if (listener.isGhost)
                {
                    log.info(listener.id, "listener of rebuilt stream", streamKey, "didn't reconnect")
                    await dropListener(listener, slot)
                }
        }
        catch (exc)
        {
            logException(exc, null)
        }
    }, rebuiltStreamSocketGracePeriod)

    return slot
}

// Called at startup, before accepting connections, so that clients reconnecting after
// a restart get room states that already contain the rebuilt streams. A gateway that
// can't be reached is retried in the background.
async function rebuildStreamsFromGateways()
{
    const listings = await Promise.all(settings.mediaGateways.map(async gateway =>
    {
        for (let attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                return { gatewayId: gateway.id, list: await listStreams(gateway.id, 3000) as GatewayStreamList | null }
            }
            catch (exc)
            {
                log.error("Can't list the streams of media gateway", gateway.id, "attempt", attempt + ":", String(exc))
                if (attempt < 3)
                    await new Promise(resolve => setTimeout(resolve, 1000))
            }
        }
        return { gatewayId: gateway.id, list: null }
    }))

    const rebuiltSlots = rebuildStreamSlots(listings.flatMap(({ gatewayId, list }) =>
        (list?.streams ?? []).map(info => ({ gatewayId, info }))))
    log.info("Rebuilt", rebuiltSlots.length, "streams from the media gateways")

    for (const { gatewayId, list } of listings)
        if (!list)
            retryGatewayRebuild(gatewayId)
}

function retryGatewayRebuild(gatewayId: string)
{
    setTimeout(async () =>
    {
        let list: GatewayStreamList
        try
        {
            list = await listStreams(gatewayId)
        }
        catch (exc)
        {
            log.error("Can't list the streams of media gateway", gatewayId + ":", String(exc))
            retryGatewayRebuild(gatewayId)
            return
        }
        try
        {
            // Events about these streams received in the meantime were ignored, since
            // their slots were empty: the listing reflects their effects.
            const rebuiltSlots = rebuildStreamSlots(list.streams.map(info => ({ gatewayId, info })))
            log.info("Rebuilt", rebuiltSlots.length, "streams from media gateway", gatewayId)
            const areaIds = new Set<string>()
            for (const slot of rebuiltSlots)
            {
                sendUpdatedStreamSlotState(slot.publisher!)
                areaIds.add(slot.publisher!.areaId)
            }
            for (const areaId of areaIds)
                emitServerStats(areaId)
        }
        catch (exc)
        {
            logException(exc, null)
        }
    }, gatewayRebuildRetryInterval)
}

function buildJankenStateDto(areaId: string, roomId: string): JankenStateDto
{
    const state = roomStates[areaId][roomId].janken
    return {
        stage: state.stage,
        player1Id: state.player1Id,
        player2Id: state.player2Id,
        player1Hand: (state.stage == "win" || state.stage == "draw" ? state.player1Hand : null),
        player2Hand: (state.stage == "win" || state.stage == "draw" ? state.player2Hand : null),
        namedPlayerId: state.namedPlayerId,
    }
}

function sendUpdatedJankenState(areaId: string, roomId: string)
{
    const stateDTO: JankenStateDto = buildJankenStateDto(areaId, roomId)
    roomEmit(areaId, roomId, "server-update-janken", stateDTO);
}

function startJankenTimeout(areaId: string, roomId: string, length: number)
{
    const state = roomStates[areaId][roomId].janken
    if (state.timeoutTimer) clearTimeout(state.timeoutTimer)
    state.timeoutTimer = setTimeout(() =>
    {
        state.stage = "timeout"
        sendUpdatedJankenState(areaId, roomId)
        resetJanken(areaId, roomId, true)
    }, length)
}

function setupJankenStageChoosing(areaId: string, roomId: string)
{
    const state = roomStates[areaId][roomId].janken
    state.stage = "choosing"
    state.player1Hand = null
    state.player2Hand = null
    startJankenTimeout(areaId, roomId, 20000)
    sendUpdatedJankenState(areaId, roomId)
}

function determineJankenResults(areaId: string, roomId: string)
{
    const state = roomStates[areaId][roomId].janken
    if (state.player1Hand === null || state.player2Hand === null) return
    if (state.player1Hand !== state.player2Hand)
    {
        state.stage = "win"
        const winningHands = {
            rock: "scissors",
            paper: "rock",
            scissors: "paper",
        }
        state.namedPlayerId = (winningHands[state.player1Hand] == state.player2Hand
            ? state.player1Id
            : state.player2Id)
    }
    else
    {
        state.stage = "draw"
    }
    sendUpdatedJankenState(areaId, roomId)
    if (state.stage == "draw")
    {
        setTimeout(setupJankenStageChoosing, 2000, areaId, roomId)
    }
    else
    {
        resetJanken(areaId, roomId, true)
    }
}

function resetJanken(areaId: string, roomId: string, withoutEmit?: boolean)
{
    const state = roomStates[areaId][roomId].janken
    state.stage = "joining"
    state.player1Id = null
    state.player2Id = null
    state.namedPlayerId = null
    state.player1Hand = null
    state.player2Hand = null
    if (state.timeoutTimer) clearTimeout(state.timeoutTimer)
    state.timeoutTimer = null
    if (!withoutEmit)
        sendUpdatedJankenState(areaId, roomId)
}

function quitJanken(user: Player)
{
    const state = roomStates[user.areaId][user.roomId].janken
    if (!(state.player1Id == user.id || state.player2Id == user.id))
        return
    state.stage = "quit"
    state.namedPlayerId = user.id
    sendUpdatedJankenState(user.areaId, user.roomId)
    resetJanken(user.areaId, user.roomId, true)
}

async function disconnectUser(user: Player)
{
    log.info("Removing user ", user.id, "<" + user.name + ">", user.areaId)
    await clearStream(user)
    await clearRoomListener(user)
    removeUser(user)

    userRoomEmit(user, "server-user-left-room", user.id);
    emitServerStats(user.areaId)
}

async function banOrKickIP(ip: string, operationType: "ban" | "kick")
{
    log.info((operationType == "ban" ? "BANNING " : "KICKING ") + ip)

    if (operationType == "ban")
        bannedIPs.add(ip)

    for (const user of getUsersByIp(ip, null))
    {
        if (user.socketId)
        {
            const socket = io.sockets.sockets.get(user.socketId)
            if (socket)
                socket.disconnect();
        }

        await disconnectUser(user)
    }
}

// TODO rename "user" parameter (what does it mean? it's not immediately clear)
function sendUpdatedStreamSlotState(user: Player)
{
    const roomState = roomStates[user.areaId][user.roomId]
    for (const u of getFilteredConnectedUserList(user, user.roomId, user.areaId))
        if (u.socketId)
        {
            const dtoArray = toStreamSlotDtoArray(u, roomState.streams)
            io.to(u.socketId).emit("server-update-current-room-streams", dtoArray)
        }
}

function stringifyException(exception: any)
{
    // Handle the case when exception isn't an Exception object
    const logMessage = exception.message
                        ? (exception.message + " " + exception.stack)
                        : (exception + "")
    return logMessage.replace(/\n/g, "")
}

export function logException(exception: any, user: Player | null)
{
    if (user)
        log.error("Server error:", user.id, stringifyException(exception));
    else
        log.error("Server error:", stringifyException(exception));
}

let isBackgroundTaskRunning = false
setInterval(async () =>
{
    if (isBackgroundTaskRunning)
        return
    isBackgroundTaskRunning = true
    try
    {
        for (const user of getAllUsers())
        {
            if (user.disconnectionTime)
            {
                // Remove ghosts (that is, users for which there is no active websocket)
                if (Date.now() - user.disconnectionTime > maxGhostRetention)
                {
                    log.info("Remove ghost without websocket", user.id, Date.now(), user.disconnectionTime, Date.now() - user.disconnectionTime)
                    await disconnectUser(user)
                }
            }
            else if (user.isGhost)
            {
                log.info(user.id, "is a ghost without connection time")
                await disconnectUser(user)
            }
            else
            {
                // Make user transparent after 30 minutes without moving or talking
                if (!user.isInactive && Date.now() - user.lastAction > inactivityTimeout)
                {
                    userRoomEmit(user, "server-user-inactive", user.id);
                    user.isInactive = true
                    log.info(user.id, "is inactive", Date.now(), user.lastAction);
                }
            }
        }
    }
    catch (e)
    {
        logException(e, null)
    }
    isBackgroundTaskRunning = false
}, 1 * 1000)

// Persist state every few seconds, so that people can seamless reconnect on a server restart

async function persistState()
{
    try
    {
        const state: PersistedState = {
            users: getAllUsers(),
            bannedIPs: Array.from(bannedIPs),
            areas: siteAreas.map(area =>
            {
                return {
                    id: area.id,
                    coinCounter: roomStates[area.id]["jinja"].coinCounter
                }
            }),
        }

        if (settings.persistorUrl)
        {
            await got.post(settings.persistorUrl, {
                headers: {
                    "persistor-secret": settings.persistorSecret,
                    "Content-Type": "text/plain"
                },
                body: JSON.stringify(state)
            })
        }
        else
        {
            // use local file
            await writeFile("persisted-state",
                JSON.stringify(state, null, 2),
                { encoding: "utf-8" },
                )
        }
    }
    catch (exc)
    {
        logException(exc, null)
    }
}

function applyState(state: PersistedState)
{
    restoreUserState(state.users)
    bannedIPs = new Set(state.bannedIPs)
    
    if(state.areas) state.areas.forEach(area =>
    {
        try {
            roomStates[area.id]["jinja"].coinCounter = area.coinCounter
        } catch {}
    })
    
    // backwards compatibility
    try {
        if (state.forCoinCount) roomStates["for"]["jinja"].coinCounter = state.forCoinCount
        if (state.genCoinCount) roomStates["gen"]["jinja"].coinCounter = state.genCoinCount
    } catch {}
}

async function restoreState()
{
    try
    {
        initializeRoomStates()
        // If there's an error, just don't deserialize anything
        // and start with a fresh state

        log.info("Restoring state...")
        if (settings.persistorUrl)
        {
            // remember to do it as defensive as possible

                const response = await got.get(settings.persistorUrl, {
                    headers: {
                        "persistor-secret": settings.persistorSecret
                    }
                })
                if (response.statusCode == 200)
                {
                    const state = JSON.parse(response.body) as PersistedState
                    applyState(state)
                }
        }
        else
        {
            const data = await readFile("persisted-state", { encoding: "utf-8" })
            try
            {
                const state = JSON.parse(data) as PersistedState
                applyState(state)
            }
            catch (exc)
            {
                logException(exc, null)
            }
        }
    }
    catch (exc)
    {
        logException(exc, null)
    }
}

function getRoomList(user: Player, areaId: string): ListedRoom[] {
    return Object.values(rooms)
        .filter(room => !room.secret)
        .map(room => ({
            id: room.id,
            group: room.group,
            userCount: getFilteredConnectedUserList(user, room.id, areaId).length,
            streams: toStreamSlotDtoArray(user, roomStates[areaId][room.id].streams)
                .filter(stream => stream.isActive && stream.userId != null)
                .map(stream => {
                    if (room.forcedAnonymous)
                        return { userName: "", isVisibleOnlyToSpecificUsers: stream.isVisibleOnlyToSpecificUsers! }

                    const streamUser = getUser(stream.userId!)
                    if (!streamUser)
                    {
                        log.error("ERROR: Can't find user", stream.userId, "when doing #rula")
                        return { userName: "N/A", isVisibleOnlyToSpecificUsers: stream.isVisibleOnlyToSpecificUsers! }
                    }

                    return { userName: streamUser.name, isVisibleOnlyToSpecificUsers: stream.isVisibleOnlyToSpecificUsers! }
                }),
        }));
}

setInterval(() => persistState(), persistInterval)

dynamicRooms.forEach((dynamicRoom: DynamicRoom) =>
{
    let previousVariant: string | null = null
    subscribeToAnnualEvents(dynamicRoom.subscribedAnnualEvents, (current, added, removed) =>
    {
        log.info("subscribed event", dynamicRoom)
        const room = dynamicRoom.build(current, added, removed)
        if (previousVariant != room.variant)
        {
            rooms[dynamicRoom.roomId] = room
            siteAreas.forEach(area =>
            {
                for (const u of getConnectedUserList(dynamicRoom.roomId, area.id))
                    if (u.socketId)
                    {
                        const socket = io.sockets.sockets.get(u.socketId)
                        if (socket)
                            sendRoomState(socket, u, rooms[dynamicRoom.roomId]);
                    }
            })
            if (typeof room.variant === "string")
                previousVariant = room.variant
        }
    })
})

const port = process.env.PORT == undefined
    ? 8085
    : Number.parseInt(process.env.PORT)

restoreState()
    .then(async () =>
    {
        if (isMediaGatewayConfigured())
        {
            // Users must be restored first, to match the streams' publishers and listeners
            try
            {
                await rebuildStreamsFromGateways()
            }
            catch (exc)
            {
                logException(exc, null)
            }
            startHealthPolling(clearStreamsOfGateway)
        }

        server.listen(port, "0.0.0.0")
        log.info("Server running on http://localhost:" + port)
    })
    .catch(log.error)
