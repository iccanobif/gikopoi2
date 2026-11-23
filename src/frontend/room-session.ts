import { io, type Socket } from "socket.io-client";

import type {
  ClientRoom,
  Direction,
  ListedRoom,
  PlayerDto,
  RoomStateDto,
  Stats,
  StreamSlotDto,
  Users,
} from "./types";
import { postJson } from "./utils";
import { characters } from "./character";
import { t } from "i18next";
import User from "./user";

export interface ConnectToServerResult {
  userId: string;
  privateUserId: string;
  pageRefreshRequired: boolean;
  initialRoomState: RoomStateDto;
}

// TODO: make createRoomSession() function, so that I can set more stuff in the state to nonullable.

export class RoomSession {
  // FIXME: it's not very beautiful that now other parts of the code have access to
  //        the internal state directly, maybe we should provide getter methods instead
  state: {
    users: Users;
    currentRoom: ClientRoom | null;
    streams: StreamSlotDto[]; // TODO: keep `streams` updated when their state change on the server side
    serverStats: Stats; // TODO: populate
    highlightedUserId: string | null;
    highlightedUserName: string | null;
    ignoredUserIds: Set<string>; // TODO: populate
    connectionLost: boolean; // TODO: populate
  };
  socket: Socket | null = null;
  myUserID: string | null = null;
  myPrivateUserID: string | null = null;
  pageRefreshRequired = false;

  private readonly highlightUserEventHandlers = new Set<
    (userId: string | null, userName: string | null) => void
  >();
  private readonly clearLogEventHandlers = new Set<() => void>();
  private readonly userJoinedRoomEventHandlers = new Set<(user: PlayerDto) => void>();
  private readonly userLeftRoomEventHandlers = new Set<(userId: string) => void>();
  // TODO: split the room state updated event into more granulare events (streams updates, user updates, etc.)
  //       it's silly to recreate the user state even if for example only the janken status has changed.
  private readonly roomStateUpdateEventHandlers = new Set<(dto: RoomStateDto) => void>();
  // Used instead of addUser() for users received from the server, see setAddUserInterceptor()
  private addUserInterceptor: ((userDTO: PlayerDto) => User) | null = null;

  constructor() {
    this.state = {
      users: {},
      currentRoom: null,
      streams: [],
      serverStats: {
        streamCount: 0,
        userCount: 0,
      },
      highlightedUserId: null,
      highlightedUserName: null,
      ignoredUserIds: new Set(),
      connectionLost: false,
    };
  }

  // Called only once during login
  async connectToServer(
    username: string,
    characterId: string,
    areaId: string,
    roomId: string,
  ): Promise<ConnectToServerResult> {
    const loginResponse = await postJson("/api/login", {
      userName: username,
      characterId,
      areaId,
      roomId,
    });
    const loginMessage = (await loginResponse.json()) as {
      isLoginSuccessful: boolean;
      error?: string;
      userId: string;
      privateUserId: string;
      appVersion: number;
    };

    if (!loginMessage.isLoginSuccessful) {
      throw new Error(loginMessage.error || "Login failed");
    }

    this.myUserID = loginMessage.userId;
    this.myPrivateUserID = loginMessage.privateUserId;
    this.pageRefreshRequired =
      window.EXPECTED_SERVER_VERSION != loginMessage.appVersion;

    const response = await fetch("/api/areas/" + areaId + "/rooms/" + roomId, {
      headers: { Authorization: "Bearer " + this.myPrivateUserID },
    });
    if (!response.ok) {
      throw new Error(response.status + " " + response.statusText);
    }

    const initialRoomState = (await response.json()) as RoomStateDto;
    this.state.currentRoom = initialRoomState.currentRoom as ClientRoom;
    this.state.streams = initialRoomState.streams;

    this.state.users = {};
    for (const user of initialRoomState.connectedUsers) {
      this.addUserFromServer(user);
    }

    return {
      userId: this.myUserID,
      privateUserId: this.myPrivateUserID,
      pageRefreshRequired: this.pageRefreshRequired,
      initialRoomState,
    };
  }

  initializeSocket() {
    if (!this.myPrivateUserID) {
      throw new Error("Cannot initialize socket before login");
    }

    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
    }

    this.socket = io({
      extraHeaders: { "private-user-id": this.myPrivateUserID },
      // The backend refuses stream requests from clients that are too old
      auth: { clientVersion: window.EXPECTED_SERVER_VERSION },
      closeOnBeforeunload: false,
    });
    this.state.connectionLost = false;

    this.socket.on("server-user-joined-room", (user: PlayerDto) => {
      this.addUserFromServer(user);

      for (const handler of this.userJoinedRoomEventHandlers) {
        handler(user);
      }
    });

    this.socket.on("server-user-left-room", (userId: string) => {
      if (userId != this.myUserID) delete this.state.users[userId];

      for (const handler of this.userLeftRoomEventHandlers) {
        handler(userId);
      }
    });

    this.socket.on("server-update-current-room-state", (dto: RoomStateDto) => {
      this.state.streams = dto.streams;
      this.state.currentRoom = dto.currentRoom;

      this.state.users = {};
      for (const user of dto.connectedUsers) {
        this.addUserFromServer(user);
      }

      for (const handler of this.roomStateUpdateEventHandlers) {
        handler(dto);
      }
    });
  }

  registerRoomStateUpdateEventHandler(
    handler: (dto: RoomStateDto) => void,
  ) {
    this.roomStateUpdateEventHandlers.add(handler);
  }

  sendMessage(message: string) {
    this.requireSocket().emit("user-msg", message);
  }

  move(direction: Direction) {
    this.requireSocket().emit("user-move", direction);
  }

  setBubblePosition(position: Direction) {
    this.requireSocket().emit("user-bubble-position", position);
  }

  changeRoom(roomId: string, doorId?: string) {
    this.requireSocket().emit("user-change-room", {
      targetRoomId: roomId,
      targetDoorId: doorId,
    });
  }

  highlightUser(userId: string | null, userName: string | null) {
    this.state.highlightedUserId =
      this.state.highlightedUserId == userId ? null : userId;
    this.state.highlightedUserName = this.state.highlightedUserId
      ? userName
      : null;
    for (const handler of this.highlightUserEventHandlers) {
      handler(this.state.highlightedUserId, this.state.highlightedUserName);
    }
  }

  registerHighlightUserEventHandler(
    handler: (userId: string | null, userName: string | null) => void,
  ) {
    this.highlightUserEventHandlers.add(handler);
  }

  clearLog() {
    for (const handler of this.clearLogEventHandlers) {
      handler();
    }
  }

  registerClearLogEventHandler(
    handler: () => void,
  ) {
    this.clearLogEventHandlers.add(handler);
  }

  // TODO: remove this once this.socket is guaranteed to be non-null
  private requireSocket(): Socket {
    if (!this.socket) {
      throw new Error("Socket is not initialized yet");
    }

    return this.socket;
  }

  private async websocketRPC<ReqT, ResT>(
    requestType: "user-get-room-list",
    responseType: "server-room-list",
    request: ReqT,
  ): Promise<ResT> {
    {
      this.requireSocket().emit(requestType, request);

      const outputPromise = new Promise<ResT>((resolve, reject) => {
        const responseHandler = (response: ResT) => {
          resolve(response);
          this.requireSocket().off(responseType, responseHandler);
        };
        this.requireSocket().on(responseType, responseHandler);
      });

      return outputPromise;
    }
  }

  getRoomList(): Promise<ListedRoom[]> {
    return this.websocketRPC<{}, ListedRoom[]>(
      "user-get-room-list",
      "server-room-list",
      {},
    );
  }

  registerUserJoinedRoomEventHandler(
    handler: (user: PlayerDto) => void,
  ) {
    this.userJoinedRoomEventHandlers.add(handler);
  }

  registerUserLeftRoomEventHandler(
    handler: (userId: string) => void,
  ) {
    this.userLeftRoomEventHandlers.add(handler);
  }

  addUser(userDTO: PlayerDto)
  {
      // Check that the characterId is valid (need to use hasOwnProperty() too to make sure that a characterId
      // like "toString" is not used). If not valid, default to giko
      const character = characters.hasOwnProperty(userDTO.characterId) ? characters[userDTO.characterId] : characters.giko;
      const name = userDTO.name != "" ? userDTO.name : t("default_user_name");
      const newUser = new User(userDTO.id, name, character);
      // TODO: remove `if` guard once state.currentRoom is guaranteed to be non-null
      if (this.state.currentRoom)
        newUser.moveImmediatelyToPosition(
            this.state.currentRoom,
            userDTO.position.x,
            userDTO.position.y,
            userDTO.direction
        );
      newUser.lastMovement = userDTO.lastMovement;
      newUser.isInactive = userDTO.isInactive;
      newUser.message = userDTO.lastRoomMessage;
      newUser.bubblePosition = userDTO.bubblePosition;
      newUser.voicePitch = userDTO.voicePitch
      newUser.isAlternateCharacter = userDTO.isAlternateCharacter

      this.state.users[userDTO.id] = newUser;

      return newUser;
  }

  // Userscripts (e.g. poipoi-extension) monkeypatch the root component's addUser() to rewrite
  // user names, auto-ignore users, etc. This lets the root component route all users received
  // from the server through its addUser(), so that those patches keep working.
  setAddUserInterceptor(interceptor: (userDTO: PlayerDto) => User) {
    this.addUserInterceptor = interceptor;
  }

  private addUserFromServer(userDTO: PlayerDto): User {
    return this.addUserInterceptor
      ? this.addUserInterceptor(userDTO)
      : this.addUser(userDTO);
  }

  getUser(userId: string): User | undefined {
    return this.state.users[userId];
  }
}
