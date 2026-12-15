export * from '../common/common-types.js'
import type { Room, JankenStateDto } from '../common/common-types.js'

import { Player } from "./users.js";

export interface Participant
{
    user: Player;
}

export interface StreamSlot
{
    streamId: number,
    streamKey: string | null, // see makeStreamKey() in media-gateway.ts
    gatewayId: string | null,
    publisherSessionId: string | null, // gateway session of the connected publisher, if any
    isActive: boolean,
    isReady: boolean,
    withSound: boolean | null,
    withVideo: boolean | null,
    publisher: Participant | null,
    listeners: Participant[],
    isVisibleOnlyToSpecificUsers: boolean | null,
    allowedListenerIDs: string[],
    streamIsVtuberMode: boolean | null,
    isNicoNicoMode: boolean | null,
}

export type RoomStateCollection = {
    [areaId: string]: { [roomId: string]: RoomState }
}

export interface RoomState
{
    streams: StreamSlot[],
    janken: JankenState,
    coinCounter: number
}

export interface LoginResponseDto
{
    appVersion: number,
    isLoginSuccessful: boolean,
    error?: "invalid_username" | "ip_restricted",
    userId?: string,
    privateUserId?: string,
}

export interface JankenState extends JankenStateDto {
    timeoutTimer: any,
}

export interface PersistedState
{
    users: Player[],
    bannedIPs: string[],
    areas: { id: string, coinCounter: number }[],
    forCoinCount?: number, // backwards compatibility
    genCoinCount?: number // backwards compatibility
}

export type DynamicRoomBuildFunction = (currentAnnualEvents: string[], addedEvents: string[], removedEvents: string[]) => Room

export interface DynamicRoom
{
    roomId: string
    subscribedAnnualEvents: string[]
    build: DynamicRoomBuildFunction
}
