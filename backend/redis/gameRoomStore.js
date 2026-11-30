/**
 * gameRoomStore.js – Quản lý đồng bộ Sảnh Phòng Game Nhiều Người (2–10 người) xuyên đa Server qua Redis
 *
 * Vai trò:
 *   1. Lưu danh bạ tất cả phòng game đang mở trên toàn cụm server vào RAM của Redis:
 *      - chat:{gameroom}:index (Set chứa các roomId đang mở)
 *      - chat:{gameroom}:meta:<roomId> (String JSON lưu thông tin phòng, số người, trạng thái, ownerInstanceId)
 *      - chat:{gameroom}:code:<roomCode> (String ánh xạ mã phòng 6 ký tự -> roomId)
 *   2. Định tuyến (RPC Relay) toàn bộ thao tác của người chơi ở Server khác (chat2) về đúng Server chủ phòng (chat1):
 *      - Ghép nhanh (GAME_ROOM_FIND) hoặc Vào phòng theo ID/Mã 6 ký tự (GAME_ROOM_JOIN)
 *      - Đổi game (GAME_ROOM_SELECT_GAME), Bắt đầu (GAME_ROOM_START), Thao tác chơi (GAME_ROOM_ACTION)
 *      - Nhắn tin văn bản (MESSAGE), Tin nhắn thoại (VOICE), Nhãn dán (MEME), Đang gõ (TYPING), Báo cáo (REPORT), Rời phòng (LEAVE)
 *   3. Phát tán (Broadcast) trạng thái bàn game và tin nhắn tới mọi thành viên trong phòng dù họ đang đứng ở bất kỳ Server nào.
 *   4. Tự động fallback về chế độ cục bộ (In-Memory) khi USE_REDIS=false.
 */

'use strict';

const { v4: uuidv4 } = require('uuid');
const { ERROR_CODES } = require('../protocol');

const GAME_ROOM_TTL_SECONDS = 7200; // 2 giờ

const REDIS_KEYS = {
  index: 'chat:{gameroom}:index',
  meta: (roomId) => `chat:{gameroom}:meta:${roomId}`,
  code: (roomCode) => `chat:{gameroom}:code:${String(roomCode || '').trim().toUpperCase()}`,
};

class GameRoomClusterBridge {
  constructor({
    gameRoomManager,
    redisManager,
    clients,
    sendTo,
    serverMsg,
    moderation,
    GAME_CATALOG,
  }) {
    this.gameRoomManager = gameRoomManager;
    this.redisManager = redisManager;
    this.clients = clients;
    this.sendTo = sendTo;
    this.serverMsg = serverMsg;
    this.moderation = moderation;
    this.GAME_CATALOG = GAME_CATALOG;

    /**
     * Theo dõi các phòng game mà client tại server này đang tham gia nhưng phòng đặt ở server khác:
     * clientId -> { roomId, roomCode, ownerInstanceId }
     */
    this.remoteClientRooms = new Map();
  }

  get _useRedis() {
    return Boolean(this.redisManager && this.redisManager.enabled && this.redisManager.isConnected && this.redisManager.pubClient);
  }

  /**
   * Lấy roomId của một client (dù phòng đó nằm ở RAM server này hay nằm ở server khác qua Redis)
   */
  getActiveRoomId(clientId) {
    const localId = this.gameRoomManager.getRoomId(clientId);
    if (localId) return localId;
    const remote = this.remoteClientRooms.get(clientId);
    return remote ? remote.roomId : null;
  }

  isClientInAnyGameRoom(clientId) {
    return this.gameRoomManager.isInGameRoom(clientId) || this.remoteClientRooms.has(clientId);
  }

  // ─── 1. Đồng bộ Metadata Phòng Game lên RAM của Redis ──────────────────────

  async syncLocalRoomToRedis(roomId) {
    if (!this._useRedis) return;
    const room = this.gameRoomManager.getRoom(roomId);
    const redis = this.redisManager.pubClient;

    if (!room || room.players.size === 0 || room.contextKey) {
      await this.removeRoomFromRedis(roomId);
      return;
    }

    const summary = this.gameRoomManager.buildRoomSummary(room);
    const meta = {
      ...summary,
      ownerInstanceId: this.redisManager.instanceId,
      kickedKeys: [...room.kickedKeys],
      players: [...room.players.values()].map((p) => ({
        clientId: p.clientId,
        nickname: p.nickname,
        avatar: p.avatar || '🦊',
        memberKey: p.memberKey,
      })),
      updatedAt: Date.now(),
    };

    try {
      await redis
        .multi()
        .sadd(REDIS_KEYS.index, room.roomId)
        .set(REDIS_KEYS.meta(room.roomId), JSON.stringify(meta), 'EX', GAME_ROOM_TTL_SECONDS)
        .set(REDIS_KEYS.code(room.roomCode), room.roomId, 'EX', GAME_ROOM_TTL_SECONDS)
        .exec();
    } catch (err) {
      console.error('[GameRoomStore] syncLocalRoomToRedis error:', err.message);
    }
  }

  async removeRoomFromRedis(roomId, roomCode = null) {
    if (!this._useRedis || !roomId) return;
    const redis = this.redisManager.pubClient;
    try {
      let codeToRemove = roomCode;
      if (!codeToRemove) {
        const raw = await redis.get(REDIS_KEYS.meta(roomId));
        if (raw) {
          try {
            codeToRemove = JSON.parse(raw).roomCode;
          } catch (_) {}
        }
      }
      const multi = redis.multi().srem(REDIS_KEYS.index, roomId).del(REDIS_KEYS.meta(roomId));
      if (codeToRemove) {
        multi.del(REDIS_KEYS.code(codeToRemove));
      }
      await multi.exec();
    } catch (err) {
      console.error('[GameRoomStore] removeRoomFromRedis error:', err.message);
    }
  }

  async getAllRoomsFromRedis({ gameType = 'all' } = {}) {
    if (!this._useRedis) {
      return this.gameRoomManager.listRooms({ gameType });
    }
    const redis = this.redisManager.pubClient;
    try {
      const roomIds = await redis.smembers(REDIS_KEYS.index);
      if (!roomIds || roomIds.length === 0) {
        return this.gameRoomManager.listRooms({ gameType });
      }
      const keys = roomIds.map((id) => REDIS_KEYS.meta(id));
      const raws = await redis.mget(...keys);
      const list = [];
      const staleIds = [];

      for (let i = 0; i < roomIds.length; i++) {
        const raw = raws[i];
        if (!raw) {
          staleIds.push(roomIds[i]);
          continue;
        }
        try {
          const meta = JSON.parse(raw);
          if (!meta || !meta.playerCount || meta.playerCount <= 0) {
            staleIds.push(roomIds[i]);
            continue;
          }
          if (gameType !== 'all' && meta.gameType !== gameType) continue;
          list.push(meta);
        } catch {
          staleIds.push(roomIds[i]);
        }
      }

      if (staleIds.length > 0) {
        redis.srem(REDIS_KEYS.index, ...staleIds).catch(() => {});
      }

      return list
        .sort((a, b) => {
          const aFull = a.playerCount >= a.maxPlayers ? 1 : 0;
          const bFull = b.playerCount >= b.maxPlayers ? 1 : 0;
          if (aFull !== bFull) return aFull - bFull;
          if (b.playerCount !== a.playerCount) return b.playerCount - a.playerCount;
          return (b.createdAt || 0) - (a.createdAt || 0);
        })
        .slice(0, 40);
    } catch (err) {
      console.error('[GameRoomStore] getAllRoomsFromRedis error:', err.message);
      return this.gameRoomManager.listRooms({ gameType });
    }
  }

  async resolveRoomMeta({ roomId = null, roomCode = null } = {}) {
    if (!this._useRedis) return null;
    const redis = this.redisManager.pubClient;
    try {
      let targetId = roomId;
      if (!targetId && typeof roomCode === 'string' && roomCode.trim()) {
        targetId = await redis.get(REDIS_KEYS.code(roomCode));
      }
      if (!targetId) return null;
      const raw = await redis.get(REDIS_KEYS.meta(targetId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  // ─── 2. Phát tán (Broadcast) xuyên toàn bộ Server qua sendTo ──────────────

  broadcastToRoom(roomId, msgString, excludeClientId = null) {
    const clientIds = this.gameRoomManager.getRoomClientIds(roomId);
    for (const cid of clientIds) {
      if (excludeClientId && cid === excludeClientId) continue;
      if (!this._useRedis) {
        // Chế độ 1 Server (In-Memory): gửi trực tiếp qua socket trong RAM
        const c = this.clients.get(cid);
        if (c && c.ws.readyState === 1) {
          c.ws.send(msgString);
        }
      } else {
        // Chế độ Đa Server (Redis): đi qua sendTo để tự động định tuyến Pub/Sub nếu người chơi ở Server khác
        this.sendTo(cid, msgString);
      }
    }
  }

  // ─── 3. Gửi lệnh RPC sang Server Chủ Phòng qua Redis Pub/Sub ──────────────

  publishGameRoomRpc(commandPayload) {
    if (!this._useRedis) return false;
    this.redisManager.publishGroupEvent({
      kind: 'game_room_rpc',
      ...commandPayload,
    }).catch((err) => {
      console.error('[GameRoomStore] publishGameRoomRpc error:', err.message);
    });
    return true;
  }

  // ─── 4. Các hàm xử lý nghiệp vụ Phòng Game (Hỗ trợ cả Local & Remote) ─────

  async handleCreateRoom(client, payload) {
    // ── Nhánh 1: Chế độ 1 Server (USE_REDIS=false) -> Chạy thuần trên RAM ──
    if (!this._useRedis) {
      const result = this.gameRoomManager.createRoom(client, payload);
      client.state = 'GAME_ROOM';
      client.gameRoomId = result.room.roomId;
      this.sendTo(client.clientId, this.serverMsg.gameRoomJoined(result.room));
      return result;
    }

    // ── Nhánh 2: Chế độ Đa Server (USE_REDIS=true) -> Lưu danh bạ & mã phòng lên Redis ──
    const result = this.gameRoomManager.createRoom(client, payload);
    this.remoteClientRooms.delete(client.clientId);
    client.state = 'GAME_ROOM';
    client.gameRoomId = result.room.roomId;
    await this.syncLocalRoomToRedis(result.room.roomId);
    this.sendTo(client.clientId, this.serverMsg.gameRoomJoined(result.room));
    return result;
  }

  async handleFindRoom(client, payload, excludeRoomId = null) {
    const requestedType = payload.gameType || 'any';
    const memberKey = client.deviceId || client.clientId;

    if (this._useRedis) {
      const allRooms = await this.getAllRoomsFromRedis({
        gameType: requestedType === 'any' ? 'all' : requestedType,
      });
      const candidates = allRooms.filter((r) => (
        r.roomId !== excludeRoomId
        && r.playerCount > 0
        && r.playerCount < r.maxPlayers
        && !(Array.isArray(r.kickedKeys) && r.kickedKeys.includes(memberKey))
        && (requestedType === 'any' || r.gameType === requestedType)
      ));

      candidates.sort((a, b) => {
        const aLobby = a.status === 'lobby' ? 0 : 1;
        const bLobby = b.status === 'lobby' ? 0 : 1;
        if (aLobby !== bLobby) return aLobby - bLobby;
        if (b.playerCount !== a.playerCount) return b.playerCount - a.playerCount;
        return (a.createdAt || 0) - (b.createdAt || 0);
      });

      if (candidates.length > 0) {
        const chosen = candidates[0];
        return this.handleJoinRoom(client, { roomId: chosen.roomId });
      }
    } else {
      const result = this.gameRoomManager.findOrCreateRoom(client, {
        gameType: requestedType,
        excludeRoomId,
      });
      if (!result.ok) {
        this.sendTo(client.clientId, this.serverMsg.error(result.code || 'GAME_ROOM_ERROR', result.error));
        return result;
      }
      client.state = 'GAME_ROOM';
      client.gameRoomId = result.room.roomId;
      this.sendTo(client.clientId, this.serverMsg.gameRoomJoined(result.room));
      if (!result.created) {
        this.broadcastToRoom(
          result.room.roomId,
          this.serverMsg.gameRoomPlayerJoined(
            result.room.roomId,
            result.player,
            result.room.playerCount,
            result.renamedMembers || []
          ),
          client.clientId
        );
      }
      return result;
    }

    const fallbackType = this.GAME_CATALOG[requestedType] ? requestedType : 'quiz_race';
    return this.handleCreateRoom(client, { gameType: fallbackType, maxPlayers: payload.maxPlayers });
  }

  async handleJoinRoom(client, payload) {
    // 1. Thử tìm trong RAM của server hiện tại trước
    const localJoin = this.gameRoomManager.joinRoom(client, payload);
    if (localJoin.ok) {
      this.remoteClientRooms.delete(client.clientId);
      client.state = 'GAME_ROOM';
      client.gameRoomId = localJoin.room.roomId;
      await this.syncLocalRoomToRedis(localJoin.room.roomId);
      this.sendTo(client.clientId, this.serverMsg.gameRoomJoined(localJoin.room));
      this.broadcastToRoom(
        localJoin.room.roomId,
        this.serverMsg.gameRoomPlayerJoined(
          localJoin.room.roomId,
          localJoin.player,
          localJoin.room.playerCount,
          localJoin.renamedMembers || []
        ),
        client.clientId
      );
      return localJoin;
    }

    // Nếu lỗi không phải do không tìm thấy phòng (ví dụ phòng đầy hoặc bị kick), báo lỗi luôn
    if (localJoin.code !== 'GAME_ROOM_NOT_FOUND' || !this._useRedis) {
      this.sendTo(client.clientId, this.serverMsg.error(localJoin.code || 'GAME_ROOM_ERROR', localJoin.error));
      return localJoin;
    }

    // 2. Phòng nằm ở Server khác trong cụm Redis -> Tra cứu Redis và chuyển tiếp RPC Join
    const remoteMeta = await this.resolveRoomMeta(payload);
    if (!remoteMeta || !remoteMeta.ownerInstanceId) {
      this.sendTo(client.clientId, this.serverMsg.error('GAME_ROOM_NOT_FOUND', 'Không tìm thấy phòng game này hoặc phòng đã đóng.'));
      return { ok: false, code: 'GAME_ROOM_NOT_FOUND' };
    }

    // Đánh dấu client này đang tham gia phòng game từ xa
    this.remoteClientRooms.set(client.clientId, {
      roomId: remoteMeta.roomId,
      roomCode: remoteMeta.roomCode,
      ownerInstanceId: remoteMeta.ownerInstanceId,
    });
    client.state = 'GAME_ROOM';
    client.gameRoomId = remoteMeta.roomId;

    this.publishGameRoomRpc({
      targetInstanceId: remoteMeta.ownerInstanceId,
      command: 'join',
      roomId: remoteMeta.roomId,
      clientId: client.clientId,
      userProfile: {
        clientId: client.clientId,
        deviceId: client.deviceId,
        nickname: client.nickname,
        avatar: client.avatar || '🦊',
      },
    });
    return { ok: true, remote: true, roomId: remoteMeta.roomId };
  }

  leaveRoomSession(clientId, { kicked = false, silent = false, reason = null } = {}) {
    const client = this.clients.get(clientId);

    // Nhánh 1: Phòng nằm ngay trên server này
    if (this.gameRoomManager.isInGameRoom(clientId)) {
      const prevRoomId = this.gameRoomManager.getRoomId(clientId);
      const prevRoom = prevRoomId ? this.gameRoomManager.getRoom(prevRoomId) : null;
      const prevCode = prevRoom ? prevRoom.roomCode : null;

      const result = this.gameRoomManager.leaveRoom(clientId, { kicked, reason });
      if (client && client.state === 'GAME_ROOM') {
        client.state = 'CONNECTED';
        client.gameRoomId = null;
      }
      if (!result) return null;

      if (result.destroyed) {
        this.removeRoomFromRedis(result.roomId, prevCode).catch(() => {});
      } else {
        this.syncLocalRoomToRedis(result.roomId).catch(() => {});
      }

      if (!result.destroyed && result.player) {
        this.broadcastToRoom(
          result.roomId,
          this.serverMsg.gameRoomPlayerLeft({
            roomId: result.roomId,
            clientId,
            nickname: result.player.nickname,
            playerCount: result.playerCount,
            hostId: result.hostId,
            hostChanged: result.hostChanged,
            hostNickname: result.hostNickname,
            kicked,
            reason,
          }),
          clientId
        );
      }

      if (!silent && !kicked && client && this.clients.get(clientId) === client) {
        this.sendTo(clientId, this.serverMsg.gameRoomLeft({
          roomId: result.roomId,
          destroyed: result.destroyed,
          reason: result.destroyed
            ? 'Mọi người chơi đã rời đi, phòng game đã tự động đóng.'
            : 'Bạn đã rời khỏi phòng game.',
        }));
      }
      return result;
    }

    // Nhánh 2: Phòng nằm ở server khác
    const remote = this.remoteClientRooms.get(clientId);
    if (!remote) return null;
    this.remoteClientRooms.delete(clientId);

    if (client && client.state === 'GAME_ROOM') {
      client.state = 'CONNECTED';
      client.gameRoomId = null;
    }

    this.publishGameRoomRpc({
      targetInstanceId: remote.ownerInstanceId,
      command: 'leave',
      roomId: remote.roomId,
      clientId,
      payload: { kicked, silent, reason },
    });

    if (!silent && !kicked && client && this.clients.get(clientId) === client) {
      this.sendTo(clientId, this.serverMsg.gameRoomLeft({
        roomId: remote.roomId,
        destroyed: false,
        reason: 'Bạn đã rời khỏi phòng game.',
      }));
    }
    return { roomId: remote.roomId, remote: true };
  }

  handleSelectGame(clientId, gameType) {
    if (this.gameRoomManager.isInGameRoom(clientId)) {
      const roomId = this.gameRoomManager.getRoomId(clientId);
      const res = this.gameRoomManager.selectGame(clientId, gameType);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ERROR', res.error));
      } else if (roomId) {
        this.syncLocalRoomToRedis(roomId).catch(() => {});
      }
      return;
    }
    const remote = this.remoteClientRooms.get(clientId);
    if (remote) {
      this.publishGameRoomRpc({
        targetInstanceId: remote.ownerInstanceId,
        command: 'select_game',
        roomId: remote.roomId,
        clientId,
        payload: { gameType },
      });
    }
  }

  handleStartGame(clientId) {
    if (this.gameRoomManager.isInGameRoom(clientId)) {
      const roomId = this.gameRoomManager.getRoomId(clientId);
      const res = this.gameRoomManager.startGame(clientId);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ERROR', res.error));
      } else if (roomId) {
        this.syncLocalRoomToRedis(roomId).catch(() => {});
      }
      return;
    }
    const remote = this.remoteClientRooms.get(clientId);
    if (remote) {
      this.publishGameRoomRpc({
        targetInstanceId: remote.ownerInstanceId,
        command: 'start_game',
        roomId: remote.roomId,
        clientId,
      });
    }
  }

  handleGameAction(clientId, payload, receivedAt = Date.now()) {
    if (this.gameRoomManager.isInGameRoom(clientId)) {
      const res = this.gameRoomManager.handleAction(clientId, payload, { receivedAt });
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ACTION_ERROR', res.error));
      }
      return;
    }
    const remote = this.remoteClientRooms.get(clientId);
    if (remote) {
      this.publishGameRoomRpc({
        targetInstanceId: remote.ownerInstanceId,
        command: 'action',
        roomId: remote.roomId,
        clientId,
        payload,
        receivedAt,
      });
    }
  }

  handleRoomChatBroadcast(clientId, type, data) {
    if (this.gameRoomManager.isInGameRoom(clientId)) {
      const roomId = this.gameRoomManager.getRoomId(clientId);
      if (!roomId) return;
      const player = this.gameRoomManager.getPlayer(roomId, clientId);
      const senderNickname = (player && player.nickname) || data.senderNickname;
      this._emitLocalRoomChat(roomId, clientId, senderNickname, type, data);
      return;
    }
    const remote = this.remoteClientRooms.get(clientId);
    if (remote) {
      this.publishGameRoomRpc({
        targetInstanceId: remote.ownerInstanceId,
        command: 'chat_event',
        roomId: remote.roomId,
        clientId,
        payload: { type, data },
      });
    }
  }

  _emitLocalRoomChat(roomId, clientId, senderNickname, type, data) {
    if (type === 'text') {
      const mentions = this.gameRoomManager.extractRoomMentions(roomId, data.text);
      this.broadcastToRoom(
        roomId,
        this.serverMsg.gameRoomMessage({
          id: uuidv4(),
          roomId,
          senderClientId: clientId,
          senderNickname,
          senderAvatar: data.senderAvatar || '🦊',
          text: data.text,
          mentions,
          timestamp: data.timestamp || new Date().toISOString(),
          linkSafety: data.linkSafety || null,
        }),
        clientId
      );
    } else if (type === 'voice') {
      this.broadcastToRoom(
        roomId,
        this.serverMsg.gameRoomVoice({
          id: uuidv4(),
          roomId,
          senderClientId: clientId,
          senderNickname,
          senderAvatar: data.senderAvatar || '🦊',
          voiceId: data.voiceId,
          url: data.url,
          duration: data.duration,
          timestamp: data.timestamp || new Date().toISOString(),
        }),
        clientId
      );
    } else if (type === 'meme') {
      this.broadcastToRoom(
        roomId,
        this.serverMsg.gameRoomMeme({
          id: uuidv4(),
          roomId,
          senderClientId: clientId,
          senderNickname,
          senderAvatar: data.senderAvatar || '🦊',
          url: data.url,
          title: data.title,
          memeId: data.memeId,
          isSticker: Boolean(data.isSticker),
          timestamp: data.timestamp || new Date().toISOString(),
        }),
        clientId
      );
    } else if (type === 'typing') {
      this.broadcastToRoom(
        roomId,
        this.serverMsg.gameRoomTyping({
          roomId,
          clientId,
          nickname: senderNickname,
          isTyping: Boolean(data.isTyping),
        }),
        clientId
      );
    }
  }

  handleReport(client, payload) {
    if (this.gameRoomManager.isInGameRoom(client.clientId)) {
      const roomId = this.gameRoomManager.getRoomId(client.clientId);
      if (!roomId || payload.targetClientId === client.clientId) return;
      const target = this.gameRoomManager.getPlayer(roomId, payload.targetClientId);
      if (!target) {
        this.sendTo(client.clientId, this.serverMsg.error('MEMBER_NOT_FOUND', 'Người chơi này không còn trong phòng game.'));
        return;
      }
      this.moderation.addReport(
        client,
        { clientId: target.clientId, deviceId: target.memberKey },
        `[GameRoom ${roomId}] ${payload.reason}`
      );
      if (this.redisManager.isConnected) {
        this.redisManager.addBlock(client.deviceId || client.clientId, target.memberKey || target.clientId, 300);
      }
      this.sendTo(client.clientId, this.serverMsg.reported());
      return;
    }

    const remote = this.remoteClientRooms.get(client.clientId);
    if (remote) {
      this.publishGameRoomRpc({
        targetInstanceId: remote.ownerInstanceId,
        command: 'report',
        roomId: remote.roomId,
        clientId: client.clientId,
        userProfile: {
          clientId: client.clientId,
          deviceId: client.deviceId,
          nickname: client.nickname,
        },
        payload,
      });
    } else {
      this.sendTo(client.clientId, this.serverMsg.error(ERROR_CODES.NOT_IN_ROOM, 'Bạn chưa ở trong phòng game để báo cáo.'));
    }
  }

  // ─── 5. Xử lý Lệnh RPC nhận được từ Server khác gửi tới ────────────────────

  handleIncomingRpc(event) {
    if (!event) return;

    // Phản hồi kết quả join thất bại cho client đang đứng ở server này
    if (event.command === 'join_failed') {
      const client = this.clients.get(event.clientId);
      this.remoteClientRooms.delete(event.clientId);
      if (client && client.state === 'GAME_ROOM') {
        client.state = 'CONNECTED';
        client.gameRoomId = null;
      }
      this.sendTo(event.clientId, this.serverMsg.error(event.code || 'GAME_ROOM_ERROR', event.error || 'Không thể vào phòng game.'));
      return;
    }

    // Chỉ server chủ phòng mới xử lý các lệnh dưới đây
    if (event.targetInstanceId && event.targetInstanceId !== this.redisManager.instanceId) {
      return;
    }

    const { command, roomId, clientId, userProfile, payload = {}, receivedAt = Date.now() } = event;
    const room = roomId ? this.gameRoomManager.getRoom(roomId) : null;

    if (command === 'join') {
      if (!room || !userProfile) {
        this.publishGameRoomRpc({
          command: 'join_failed',
          clientId,
          code: 'GAME_ROOM_NOT_FOUND',
          error: 'Phòng game này không còn tồn tại hoặc đã đóng.',
        });
        return;
      }
      const res = this.gameRoomManager.joinRoom(userProfile, { roomId: room.roomId });
      if (!res.ok) {
        this.publishGameRoomRpc({
          command: 'join_failed',
          clientId,
          code: res.code,
          error: res.error,
        });
        return;
      }
      this.syncLocalRoomToRedis(room.roomId).catch(() => {});
      this.sendTo(clientId, this.serverMsg.gameRoomJoined(res.room));
      this.broadcastToRoom(
        room.roomId,
        this.serverMsg.gameRoomPlayerJoined(
          room.roomId,
          res.player,
          res.room.playerCount,
          res.renamedMembers || []
        ),
        clientId
      );
      return;
    }

    if (!room) return;

    if (command === 'leave') {
      const result = this.gameRoomManager.leaveRoom(clientId, {
        kicked: Boolean(payload.kicked),
        reason: payload.reason || null,
      });
      if (!result) return;
      if (result.destroyed) {
        this.removeRoomFromRedis(room.roomId, room.roomCode).catch(() => {});
      } else {
        this.syncLocalRoomToRedis(room.roomId).catch(() => {});
        if (result.player) {
          this.broadcastToRoom(
            room.roomId,
            this.serverMsg.gameRoomPlayerLeft({
              roomId: room.roomId,
              clientId,
              nickname: result.player.nickname,
              playerCount: result.playerCount,
              hostId: result.hostId,
              hostChanged: result.hostChanged,
              hostNickname: result.hostNickname,
              kicked: Boolean(payload.kicked),
              reason: payload.reason || null,
            }),
            clientId
          );
        }
      }
      return;
    }

    if (command === 'select_game') {
      const res = this.gameRoomManager.selectGame(clientId, payload.gameType);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ERROR', res.error));
      } else {
        this.syncLocalRoomToRedis(room.roomId).catch(() => {});
      }
      return;
    }

    if (command === 'start_game') {
      const res = this.gameRoomManager.startGame(clientId);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ERROR', res.error));
      } else {
        this.syncLocalRoomToRedis(room.roomId).catch(() => {});
      }
      return;
    }

    if (command === 'action') {
      const res = this.gameRoomManager.handleAction(clientId, payload, { receivedAt });
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('GAME_ROOM_ACTION_ERROR', res.error));
      }
      return;
    }

    if (command === 'chat_event') {
      const player = this.gameRoomManager.getPlayer(roomId, clientId);
      if (!player) return;
      this._emitLocalRoomChat(roomId, clientId, player.nickname, payload.type, payload.data || {});
      return;
    }

    if (command === 'report') {
      const target = this.gameRoomManager.getPlayer(roomId, payload.targetClientId);
      if (!target) {
        this.sendTo(clientId, this.serverMsg.error('MEMBER_NOT_FOUND', 'Người chơi này không còn trong phòng game.'));
        return;
      }
      this.moderation.addReport(
        userProfile || { clientId },
        { clientId: target.clientId, deviceId: target.memberKey },
        `[GameRoom ${roomId}] ${payload.reason}`
      );
      if (this.redisManager.isConnected) {
        this.redisManager.addBlock(
          (userProfile && userProfile.deviceId) || clientId,
          target.memberKey || target.clientId,
          300
        );
      }
      this.sendTo(clientId, this.serverMsg.reported());
    }
  }

  // ─── 6. Điều phối Minigame Nhúng (Chat 1-1 / Nhóm chat) xuyên 2 Server ────

  publishEmbeddedGameCmd(cmd) {
    if (!this.redisManager || !this.redisManager.enabled || !this.redisManager.isConnected) return false;
    this.redisManager.publishGroupEvent({
      kind: 'embedded_game_cmd',
      ...cmd,
    }).catch((error) => {
      console.error('[EmbeddedGame] Failed to publish cross-instance command:', error.message);
    });
    return true;
  }

  handleRemoteEmbeddedGameCmd(event, {
    embeddedGameManager,
    closeEmbedded1v1Game,
    removePlayerFromGroupEmbeddedGame,
    broadcastToGroup,
  }) {
    const {
      contextKey,
      contextType,
      groupId = null,
      command,
      clientId,
      userProfile = null,
      payload = {},
      receivedAt = Date.now(),
    } = event || {};
    if (!contextKey || !command) return;

    const room = embeddedGameManager.getRoomByContext(contextKey);
    if (!room) return;

    if (command === 'sync_state') {
      if (!clientId) return;
      const snap = embeddedGameManager.buildRoomSnapshot(room);
      this.sendTo(clientId, this.serverMsg.chatGameState({
        ...snap,
        contextType: room.contextType || contextType || '1v1',
        contextKey: room.contextKey,
        groupId: room.contextType === 'group' ? room.contextKey.slice('group:'.length) : null,
        isBotSession: Boolean(room.isBotSession),
        allowAnyPlayerControl: Boolean(room.allowAnyPlayerControl),
        closed: false,
      }));
      return;
    }

    if (command === 'join') {
      if (!clientId || !userProfile) return;
      const joinRes = embeddedGameManager.joinRoom(userProfile, { roomId: room.roomId });
      if (!joinRes.ok) {
        this.sendTo(clientId, this.serverMsg.error(joinRes.code || 'GAME_ROOM_ERROR', joinRes.error));
        return;
      }
      embeddedGameManager.broadcastRoomState(room.roomId, {
        systemNotice: `🙋 ${joinRes.player.nickname} đã tham gia bàn game (${joinRes.room.playerCount}/${joinRes.room.maxPlayers})!`,
      });
      return;
    }

    if (command === 'leave') {
      if (!clientId) return;
      if (room.contextType === 'group' && groupId) {
        removePlayerFromGroupEmbeddedGame(groupId, clientId);
      } else if (room.contextType === '1v1') {
        const chatRoomId = contextKey.slice('chat:'.length);
        closeEmbedded1v1Game(chatRoomId, {
          closedByName: payload.closedByName || userProfile?.nickname || null,
          skipRemoteRelay: true,
        });
      }
      return;
    }

    if (command === 'select') {
      const res = embeddedGameManager.selectGame(clientId, payload.gameType);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('CHAT_GAME_ERROR', res.error));
      }
      return;
    }

    if (command === 'start') {
      const res = embeddedGameManager.startGame(clientId);
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('CHAT_GAME_ERROR', res.error));
      }
      return;
    }

    if (command === 'action') {
      const res = embeddedGameManager.handleAction(clientId, payload, { receivedAt });
      if (!res.ok) {
        this.sendTo(clientId, this.serverMsg.error('CHAT_GAME_ACTION_ERROR', res.error));
      }
      return;
    }

    if (command === 'close') {
      if (room.contextType === '1v1') {
        const chatRoomId = contextKey.slice('chat:'.length);
        closeEmbedded1v1Game(chatRoomId, {
          closedByName: payload.closedByName || userProfile?.nickname || null,
          silent: Boolean(payload.silent),
          skipRemoteRelay: true,
        });
      } else if (room.contextType === 'group' && groupId) {
        if (room.hostId === clientId) {
          const hostNick = room.players.get(clientId)?.nickname || userProfile?.nickname || 'Chủ bàn';
          embeddedGameManager.destroyRoomByContext(contextKey);
          broadcastToGroup(groupId, this.serverMsg.chatGameState({
            contextType: 'group',
            groupId,
            closed: true,
            closedByName: hostNick,
            systemNotice: `🎮 ${hostNick} đã đóng bàn game trong nhóm.`,
          }));
        } else if (room.players.has(clientId)) {
          removePlayerFromGroupEmbeddedGame(groupId, clientId);
        }
      }
    }
  }
}

module.exports = {
  GameRoomClusterBridge,
  REDIS_KEYS,
};
