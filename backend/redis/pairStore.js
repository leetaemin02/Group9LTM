/**
 * pairStore.js – Quản lý đồng bộ "Giữ kết nối 1-1 & Mã hẹn gặp lại (CHAT-XXXX-XXXX)" xuyên đa Server qua Redis
 *
 * Vai trò:
 *   1. Khi chạy 1 Server (USE_REDIS=false): Giữ nguyên 100% logic In-Memory gốc của ConnectionManager.
 *   2. Khi chạy Đa Server (USE_REDIS=true):
 *      - Đồng bộ phiên bình chọn Giữ kết nối 2/2 (votes) và bộ đệm 40 tin nhắn (recentBuffer) của phòng 1-1
 *        lên RAM của Redis (chat:{pair}:room:<roomId>:*), giúp Người A ở chat1 và Người B ở chat2 cùng bấm
 *        "💛 Giữ kết nối" vẫn nhận được đủ 2/2 phiếu và gom đủ 40 tin nhắn của cả 2 phía!
 *      - Đồng bộ Phòng hẹn chờ gặp lại (waitingSlot) lên Redis (chat:{pair}:waiting:<pairId>), giúp 2 người
 *        nhập mã CHAT-XXXX-XXXX hoặc bấm "Gặp lại" ở 2 Server khác nhau tự động ghép thẳng vào phòng chat chung!
 *      - Đồng bộ Lời mời gặp lại (pendingInvite) và Trạng thái trực tuyến (presence) xuyên qua Redis Pub/Sub.
 */

'use strict';

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { ERROR_CODES } = require('../protocol');

const ROOM_SESSION_TTL = 7200; // 2 giờ cho phiên phòng đang chat
const WAITING_SLOT_TTL = 3600; // 1 giờ cho người đang mở modal phòng hẹn chờ
const INVITE_TTL = 300;        // 5 phút cho lời mời gặp lại
const PRESENCE_TTL = 3600;     // 1 giờ cho trạng thái online theo slot
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generatePairToken() {
  return crypto.randomBytes(24).toString('hex');
}

function generatePairCode() {
  const bytes = crypto.randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += PAIR_CODE_ALPHABET[bytes[i] % PAIR_CODE_ALPHABET.length];
    part2 += PAIR_CODE_ALPHABET[bytes[i + 4] % PAIR_CODE_ALPHABET.length];
  }
  return `CHAT-${part1}-${part2}`;
}

const REDIS_KEYS = {
  roomMeta: (roomId) => `chat:{pair}:room:${roomId}:meta`,
  roomVotes: (roomId) => `chat:{pair}:room:${roomId}:votes`,
  roomBuffer: (roomId) => `chat:{pair}:room:${roomId}:buffer`,
  activeRoom: (pairId) => `chat:{pair}:active:${pairId}`,
  waiting: (pairId) => `chat:{pair}:waiting:${pairId}`,
  invite: (inviteId) => `chat:{pair}:invite:${inviteId}`,
  presence: (pairId, slot) => `chat:{pair}:presence:${pairId}:${slot}`,
};

class PairClusterBridge {
  constructor({
    connectionManager,
    roomManager,
    redisManager,
    resumeSessionManager,
    matchmaker,
    clients,
    sendTo,
    serverMsg,
    leaveGroupSession,
    leaveGameRoomSession,
  }) {
    this.connectionManager = connectionManager;
    this.roomManager = roomManager;
    this.redisManager = redisManager;
    this.resumeSessionManager = resumeSessionManager;
    this.matchmaker = matchmaker;
    this.clients = clients;
    this.sendTo = sendTo;
    this.serverMsg = serverMsg;
    this.leaveGroupSession = leaveGroupSession;
    this.leaveGameRoomSession = leaveGameRoomSession;

    /** Theo dõi clientId -> pairId đang chờ trên node này */
    this.localWaitingMap = new Map();
  }

  get _useRedis() {
    return Boolean(
      this.redisManager
      && this.redisManager.enabled
      && this.redisManager.isConnected
      && this.redisManager.pubClient
    );
  }

  publishPairEvent(payload) {
    if (!this._useRedis) return false;
    this.redisManager.publishGroupEvent({
      kind: 'pair_cluster_event',
      ...payload,
    }).catch((err) => {
      console.error('[PairStore] publishPairEvent error:', err.message);
    });
    return true;
  }

  // ─── 1. Quản lý phiên phòng 1-1 & Bộ đệm 40 tin nhắn (Local vs Redis) ──────

  initRoomSession(chatRoomId, clientAId, clientBId, existingPair = null) {
    // Luôn khởi tạo bản local trong connectionManager
    this.connectionManager.initRoomSession(chatRoomId, clientAId, clientBId, existingPair);

    if (!this._useRedis || !chatRoomId) return;
    const redis = this.redisManager.pubClient;
    const pairId = existingPair && existingPair.pairId ? existingPair.pairId : null;
    const meta = {
      chatRoomId,
      clientAId,
      clientBId,
      pairId,
      createdAt: Date.now(),
    };

    const multi = redis.multi();
    multi.set(REDIS_KEYS.roomMeta(chatRoomId), JSON.stringify(meta), 'EX', ROOM_SESSION_TTL);
    if (pairId) {
      multi.sadd(REDIS_KEYS.roomVotes(chatRoomId), clientAId, clientBId);
      multi.expire(REDIS_KEYS.roomVotes(chatRoomId), ROOM_SESSION_TTL);
      multi.set(REDIS_KEYS.activeRoom(pairId), chatRoomId, 'EX', ROOM_SESSION_TTL);
    }
    multi.exec().catch((err) => {
      console.error('[PairStore] initRoomSession redis error:', err.message);
    });
  }

  async recordRoomMessage(chatRoomId, senderClientId, msgData) {
    // Chế độ 1 Server (USE_REDIS=false): gọi thẳng connectionManager gốc
    if (!this._useRedis) {
      return this.connectionManager.recordRoomMessage(chatRoomId, senderClientId, msgData);
    }

    if (!chatRoomId) return;
    const redis = this.redisManager.pubClient;
    const localSession = this.connectionManager.getRoomSession(chatRoomId);
    let senderSlot = localSession ? (localSession.slotByClientId.get(senderClientId) || null) : null;
    let pairId = localSession ? localSession.pairId : null;

    try {
      const rawMeta = await redis.get(REDIS_KEYS.roomMeta(chatRoomId));
      if (rawMeta) {
        const meta = JSON.parse(rawMeta);
        if (!senderSlot) {
          senderSlot = meta.clientBId === senderClientId ? 'B' : 'A';
        }
        if (meta.pairId) {
          pairId = meta.pairId;
        }
      }
    } catch (_) {}

    if (!senderSlot) senderSlot = 'A';

    const record = {
      id: msgData.id || uuidv4(),
      type: msgData.type || 'message',
      senderSlot,
      timestamp: msgData.timestamp || new Date().toISOString(),
    };

    if (record.type === 'message') {
      record.text = msgData.text;
      if (msgData.linkSafety) record.linkSafety = msgData.linkSafety;
    } else if (record.type === 'voice') {
      record.voiceId = msgData.voiceId;
      record.url = msgData.url;
      record.duration = msgData.duration;
    } else if (record.type === 'meme') {
      record.memeId = msgData.memeId;
      record.url = msgData.url;
      record.title = msgData.title;
      record.isSticker = Boolean(msgData.isSticker);
    }

    if (pairId) {
      await this.connectionManager._appendHistoryRecords(pairId, [record]);
    } else {
      const maxH = this.connectionManager.maxHistory || 40;
      await redis
        .multi()
        .rpush(REDIS_KEYS.roomBuffer(chatRoomId), JSON.stringify(record))
        .ltrim(REDIS_KEYS.roomBuffer(chatRoomId), -maxH, -1)
        .expire(REDIS_KEYS.roomBuffer(chatRoomId), ROOM_SESSION_TTL)
        .exec();
    }
  }

  cleanupRoomSession(chatRoomId) {
    const local = this.connectionManager.cleanupRoomSession(chatRoomId);
    if (!this._useRedis || !chatRoomId) return local;

    const redis = this.redisManager.pubClient;
    redis.get(REDIS_KEYS.roomMeta(chatRoomId))
      .then((raw) => {
        const multi = redis.multi();
        multi.del(
          REDIS_KEYS.roomMeta(chatRoomId),
          REDIS_KEYS.roomVotes(chatRoomId),
          REDIS_KEYS.roomBuffer(chatRoomId)
        );
        if (raw) {
          try {
            const meta = JSON.parse(raw);
            if (meta && meta.pairId) {
              multi.del(REDIS_KEYS.activeRoom(meta.pairId));
            }
          } catch (_) {}
        }
        return multi.exec();
      })
      .catch(() => {});

    return local;
  }

  async getActivePairIdForRoom(chatRoomId) {
    const localSess = this.connectionManager.getRoomSession(chatRoomId);
    if (localSess && localSess.pairId) return localSess.pairId;
    if (!this._useRedis || !chatRoomId) return null;
    try {
      const raw = await this.redisManager.pubClient.get(REDIS_KEYS.roomMeta(chatRoomId));
      return raw ? (JSON.parse(raw).pairId || null) : null;
    } catch {
      return null;
    }
  }

  // ─── 2. Bình chọn "Giữ kết nối" 2/2 xuyên 2 Server ─────────────────────────

  async handleVoteKeep(clientId, keep) {
    const client = this.clients.get(clientId);
    if (!client || client.state !== 'CHATTING') {
      this.sendTo(clientId, this.serverMsg.error(ERROR_CODES.NOT_IN_ROOM, 'Bạn chưa ở trong cuộc trò chuyện 1-1.'));
      return;
    }
    if (this.roomManager.isBotRoom(clientId)) {
      this.sendTo(clientId, this.serverMsg.error('PAIR_BOT_UNSUPPORTED', 'Bạn luôn có thể gặp lại Lumi bất cứ lúc nào từ Trang chủ nhé!'));
      return;
    }

    const roomId = this.roomManager.getRoomId(clientId);
    const partnerId = this.roomManager.getPartnerId(clientId);
    if (!roomId || !partnerId) {
      this.sendTo(clientId, this.serverMsg.error(ERROR_CODES.NOT_IN_ROOM, 'Đối phương hiện không còn trực tuyến trong phòng.'));
      return;
    }

    // Lấy thông tin partner (từ socket local nếu cùng server, hoặc từ participantProfiles nếu ở server khác)
    const roomObj = this.roomManager.getRoom(roomId);
    const storedPartner = roomObj && roomObj.participantProfiles
      ? roomObj.participantProfiles.get(partnerId)
      : null;
    const partnerClient = this.clients.get(partnerId) || storedPartner;

    if (!partnerClient) {
      this.sendTo(clientId, this.serverMsg.error(ERROR_CODES.NOT_IN_ROOM, 'Đối phương hiện không còn trực tuyến trong phòng.'));
      return;
    }

    let result;
    try {
      if (!this._useRedis) {
        // Chế độ 1 Server (USE_REDIS=false): chạy nguyên bản trên RAM
        result = await this.connectionManager.setKeepVote(roomId, client, partnerClient, keep);
      } else {
        // Chế độ Đa Server (USE_REDIS=true): đồng bộ phiếu bầu & 40 tin nhắn trên Redis
        result = await this._setKeepVoteRedis(roomId, client, partnerClient, keep);
      }
    } catch (error) {
      console.error('[PairStore] setKeepVote error:', error.message);
      this.sendTo(clientId, this.serverMsg.error('PAIR_UNAVAILABLE', 'Không thể cập nhật Giữ kết nối lúc này. Vui lòng thử lại.'));
      return;
    }

    if (!result.ok) {
      this.sendTo(clientId, this.serverMsg.error('PAIR_ERROR', result.error || 'Không thể cập nhật Giữ kết nối.'));
      return;
    }

    if (result.justCancelled) {
      this.sendTo(clientId, this.serverMsg.pairRemoved(result.cancelledPairId, 'Bạn đã hủy Giữ kết nối này.'));
      this.sendTo(partnerId, this.serverMsg.pairRemoved(result.cancelledPairId, `${client.nickname} đã hủy Giữ kết nối này.`));
      const cancelPayload = {
        myVote: false,
        partnerVote: false,
        keepCount: 0,
        isKept: false,
        justActivated: false,
        justCancelled: true,
        actorNickname: client.nickname,
        pairId: null,
        pairCode: null,
      };
      this.sendTo(clientId, this.serverMsg.pairKeepUpdated(cancelPayload));
      this.sendTo(partnerId, this.serverMsg.pairKeepUpdated(cancelPayload));
      return;
    }

    if (result.justActivated && Array.isArray(result.passes)) {
      for (const item of result.passes) {
        this.sendTo(item.clientId, this.serverMsg.pairKeepPass(item.pass));
      }
    }

    const pairId = result.pair ? result.pair.pairId : null;
    const pairCode = result.pair ? result.pair.pairCode : null;
    const historyCount = result.pair && Array.isArray(result.pair.history) ? result.pair.history.length : 0;

    this.sendTo(clientId, this.serverMsg.pairKeepUpdated({
      myVote: result.voterVote,
      partnerVote: result.partnerVote,
      keepCount: result.keepCount,
      isKept: result.isKept,
      justActivated: result.justActivated,
      justCancelled: false,
      actorIsMe: true,
      actorNickname: client.nickname,
      partnerNickname: partnerClient.nickname,
      pairId,
      pairCode,
      historyCount,
    }));

    this.sendTo(partnerId, this.serverMsg.pairKeepUpdated({
      myVote: result.partnerVote,
      partnerVote: result.voterVote,
      keepCount: result.keepCount,
      isKept: result.isKept,
      justActivated: result.justActivated,
      justCancelled: false,
      actorIsMe: false,
      actorNickname: client.nickname,
      partnerNickname: client.nickname,
      pairId,
      pairCode,
      historyCount,
    }));
  }

  async _setKeepVoteRedis(chatRoomId, voterClient, partnerClient, keep) {
    const redis = this.redisManager.pubClient;
    let rawMeta = await redis.get(REDIS_KEYS.roomMeta(chatRoomId));
    let meta = rawMeta ? JSON.parse(rawMeta) : null;
    if (!meta) {
      meta = {
        chatRoomId,
        clientAId: voterClient.clientId,
        clientBId: partnerClient.clientId,
        pairId: null,
        createdAt: Date.now(),
      };
      await redis.set(REDIS_KEYS.roomMeta(chatRoomId), JSON.stringify(meta), 'EX', ROOM_SESSION_TTL);
    }

    const localSession = this.connectionManager.getRoomSession(chatRoomId);
    if (localSession && localSession.pairId && !meta.pairId) {
      meta.pairId = localSession.pairId;
    }

    // Nếu phòng đã được giữ kết nối trước đó
    if (meta.pairId) {
      if (keep) {
        const existingPair = await this.connectionManager._loadPair(meta.pairId, { includeHistory: true });
        if (existingPair) {
          return {
            ok: true,
            isKept: true,
            justActivated: false,
            justCancelled: false,
            keepCount: 2,
            pair: existingPair,
            voterVote: true,
            partnerVote: true,
          };
        }
      } else {
        const cancelledPairId = meta.pairId;
        await this.connectionManager.removePairById(cancelledPairId);
        meta.pairId = null;
        await redis
          .multi()
          .set(REDIS_KEYS.roomMeta(chatRoomId), JSON.stringify(meta), 'EX', ROOM_SESSION_TTL)
          .del(REDIS_KEYS.roomVotes(chatRoomId), REDIS_KEYS.roomBuffer(chatRoomId), REDIS_KEYS.activeRoom(cancelledPairId))
          .exec();
        if (localSession) {
          localSession.pairId = null;
          localSession.votes.clear();
          localSession.recentBuffer = [];
        }
        return {
          ok: true,
          isKept: false,
          justActivated: false,
          justCancelled: true,
          cancelledPairId,
          keepCount: 0,
          voterVote: false,
          partnerVote: false,
        };
      }
    }

    if (keep) {
      await redis.sadd(REDIS_KEYS.roomVotes(chatRoomId), voterClient.clientId);
      await redis.expire(REDIS_KEYS.roomVotes(chatRoomId), ROOM_SESSION_TTL);
    } else {
      await redis.srem(REDIS_KEYS.roomVotes(chatRoomId), voterClient.clientId);
    }

    const members = await redis.smembers(REDIS_KEYS.roomVotes(chatRoomId));
    const voteSet = new Set(members || []);
    const voterVote = voteSet.has(voterClient.clientId);
    const partnerVote = voteSet.has(partnerClient.clientId);
    const keepCount = (voterVote ? 1 : 0) + (partnerVote ? 1 : 0);

    if (keepCount < 2) {
      return {
        ok: true,
        isKept: false,
        justActivated: false,
        justCancelled: false,
        keepCount,
        voterVote,
        partnerVote,
      };
    }

    // ĐỦ 2/2 PHIẾU TRÊN REDIS -> Kích hoạt Giữ kết nối & gom 40 tin nhắn từ Redis Buffer!
    const isVoterA = meta.clientAId === voterClient.clientId;
    const userA = isVoterA ? voterClient : partnerClient;
    const userB = isVoterA ? partnerClient : voterClient;

    let pairCode = generatePairCode();
    let guard = 0;
    while ((await this.connectionManager._findPairIdByCode(pairCode)) && guard < 10) {
      pairCode = generatePairCode();
      guard += 1;
    }

    const maxH = this.connectionManager.maxHistory || 40;
    const rawBuffer = await redis.lrange(REDIS_KEYS.roomBuffer(chatRoomId), -maxH, -1);
    const history = (rawBuffer || []).map((item) => {
      try {
        return JSON.parse(item);
      } catch {
        return null;
      }
    }).filter(Boolean);

    const now = Date.now();
    const pair = {
      pairId: uuidv4(),
      pairCode,
      createdAt: now,
      lastActiveAt: now,
      slots: {
        A: {
          token: generatePairToken(),
          deviceKey: userA.deviceId || userA.clientId,
          nickname: userA.nickname || 'Người lạ',
          avatar: userA.avatar || '🦊',
          mood: userA.mood || 'ngau_nhien',
          interests: Array.isArray(userA.interests) ? [...userA.interests] : [],
        },
        B: {
          token: generatePairToken(),
          deviceKey: userB.deviceId || userB.clientId,
          nickname: userB.nickname || 'Người lạ',
          avatar: userB.avatar || '🦊',
          mood: userB.mood || 'ngau_nhien',
          interests: Array.isArray(userB.interests) ? [...userB.interests] : [],
        },
      },
      history,
    };

    await this.connectionManager._savePairMeta(pair);
    if (history.length > 0) {
      await this.connectionManager._appendHistoryRecords(pair.pairId, history);
    }

    meta.pairId = pair.pairId;
    await redis
      .multi()
      .set(REDIS_KEYS.roomMeta(chatRoomId), JSON.stringify(meta), 'EX', ROOM_SESSION_TTL)
      .set(REDIS_KEYS.activeRoom(pair.pairId), chatRoomId, 'EX', ROOM_SESSION_TTL)
      .del(REDIS_KEYS.roomBuffer(chatRoomId))
      .exec();

    if (localSession) {
      localSession.pairId = pair.pairId;
      localSession.recentBuffer = [];
    }
    this.connectionManager.activePairRoom.set(pair.pairId, chatRoomId);

    // Thông báo cho các server khác trong cụm biết roomId này đã gắn với pairId
    this.publishPairEvent({
      action: 'room_pair_activated',
      chatRoomId,
      pairId: pair.pairId,
    });

    const passA = this.connectionManager.buildPassForSlot(pair, 'A');
    const passB = this.connectionManager.buildPassForSlot(pair, 'B');

    console.log(`[PairStore] ★ Redis Mutual keep activated: ${pair.pairCode} (${userA.nickname} ↔ ${userB.nickname}, seeded ${history.length} msgs)`);

    return {
      ok: true,
      isKept: true,
      justActivated: true,
      justCancelled: false,
      keepCount: 2,
      pair,
      voterVote: true,
      partnerVote: true,
      passes: [
        { clientId: userA.clientId, pass: passA },
        { clientId: userB.clientId, pass: passB },
      ],
    };
  }

  // ─── 3. Đồng bộ Hiện diện (Presence), Phòng Hẹn Chờ & Mã Hẹn Gặp Lại ──────

  async setSlotPresenceRedis(client, isOnline, waitingInPair = false) {
    if (!this._useRedis || !client || !Array.isArray(client.syncedPairLinks)) return;
    const redis = this.redisManager.pubClient;
    for (const link of client.syncedPairLinks) {
      if (!link || !link.pairId || !link.mySlot) continue;
      const key = REDIS_KEYS.presence(link.pairId, link.mySlot);
      try {
        if (isOnline) {
          await redis.set(key, JSON.stringify({
            clientId: client.clientId,
            instanceId: this.redisManager.instanceId,
            nickname: client.nickname || 'Người ấy',
            avatar: client.avatar || '🦊',
            mood: client.mood || 'ngau_nhien',
            interests: client.interests || [],
            state: client.state,
            waitingInPair: Boolean(waitingInPair),
            updatedAt: Date.now(),
          }), 'EX', PRESENCE_TTL);
        } else {
          await redis.del(key);
        }
      } catch (_) {}
    }
  }

  async getPartnerPresenceAsync(pair, otherSlot, myClientId = null) {
    // Kiểm tra local trước
    const localWaiting = this.connectionManager.getWaitingSlot(pair.pairId);
    if (localWaiting && localWaiting.slot === otherSlot && localWaiting.clientId !== myClientId && this.clients.has(localWaiting.clientId)) {
      return {
        online: true,
        busy: false,
        waitingInPair: true,
        partnerClient: this.clients.get(localWaiting.clientId),
      };
    }

    const localPartner = this.findLocalOnlineClientForPairSlot(pair, otherSlot, myClientId);
    if (localPartner) {
      const busy = localPartner.state === 'CHATTING'
        || localPartner.state === 'GROUP_CHATTING'
        || localPartner.state === 'GAME_ROOM';
      return {
        online: true,
        busy,
        waitingInPair: false,
        partnerClient: localPartner,
      };
    }

    if (!this._useRedis) {
      return { online: false, busy: false, waitingInPair: false, partnerClient: null };
    }

    // Kiểm tra trên Redis (người kia đang ở Server khác)
    const redis = this.redisManager.pubClient;
    try {
      const rawWait = await redis.get(REDIS_KEYS.waiting(pair.pairId));
      if (rawWait) {
        const waitObj = JSON.parse(rawWait);
        if (waitObj && waitObj.slot === otherSlot && waitObj.clientId !== myClientId) {
          return {
            online: true,
            busy: false,
            waitingInPair: true,
            partnerClient: waitObj,
            isRemote: true,
          };
        }
      }
      const rawPres = await redis.get(REDIS_KEYS.presence(pair.pairId, otherSlot));
      if (rawPres) {
        const pres = JSON.parse(rawPres);
        if (pres && pres.clientId && pres.clientId !== myClientId) {
          const busy = pres.state === 'CHATTING'
            || pres.state === 'GROUP_CHATTING'
            || pres.state === 'GAME_ROOM';
          return {
            online: true,
            busy,
            waitingInPair: Boolean(pres.waitingInPair),
            partnerClient: pres,
            isRemote: true,
          };
        }
      }
    } catch (_) {}

    return { online: false, busy: false, waitingInPair: false, partnerClient: null };
  }

  findLocalOnlineClientForPairSlot(pair, targetSlot, excludeClientId = null) {
    if (!pair || !pair.slots || !pair.slots[targetSlot]) return null;
    const deviceKey = pair.slots[targetSlot].deviceKey;
    let fallback = null;
    for (const c of this.clients.values()) {
      if (excludeClientId && c.clientId === excludeClientId) continue;
      if (c.ws.readyState !== 1) continue;
      const hasSyncedSlot = Array.isArray(c.syncedPairLinks)
        && c.syncedPairLinks.some((l) => l.pairId === pair.pairId && l.mySlot === targetSlot);
      const matchesDevice = Boolean(deviceKey && (c.deviceId === deviceKey || c.clientId === deviceKey));
      if (hasSyncedSlot || matchesDevice) {
        if (c.state === 'CONNECTED' || c.state === 'PAIR_WAITING') return c;
        if (!fallback) fallback = c;
      }
    }
    return fallback;
  }

  async handlePairSync(clientId, payload) {
    const client = this.clients.get(clientId);
    if (!client) return;

    try {
      const { connections, expiredPairIds } = await this.connectionManager.syncSavedPairs(
        payload.passes,
        (pair, otherSlot) => {
          const localW = this.connectionManager.getWaitingSlot(pair.pairId);
          if (localW && localW.slot === otherSlot && localW.clientId !== clientId && this.clients.has(localW.clientId)) {
            return { online: true, busy: false, waitingInPair: true };
          }
          const localP = this.findLocalOnlineClientForPairSlot(pair, otherSlot, clientId);
          if (!localP) return { online: false, busy: false, waitingInPair: false };
          const busy = localP.state === 'CHATTING' || localP.state === 'GROUP_CHATTING' || localP.state === 'GAME_ROOM';
          return { online: true, busy, waitingInPair: false };
        }
      );

      client.syncedPairLinks = connections.map((c) => ({ pairId: c.pairId, mySlot: c.mySlot }));

      // Nếu bật Redis, bổ sung trạng thái online từ các Server khác
      if (this._useRedis) {
        await this.setSlotPresenceRedis(client, true, false);
        for (const conn of connections) {
          if (!conn.partnerOnline) {
            const otherSlot = conn.mySlot === 'A' ? 'B' : 'A';
            const remotePres = await this.getPartnerPresenceAsync(
              { pairId: conn.pairId, slots: {} },
              otherSlot,
              clientId
            );
            if (remotePres.online) {
              conn.partnerOnline = true;
              conn.partnerBusy = Boolean(remotePres.busy);
              conn.partnerWaitingInPair = Boolean(remotePres.waitingInPair);
            }
          }
        }
      }

      this.sendTo(clientId, this.serverMsg.pairList(connections, expiredPairIds));
      await this.notifyPairPartnersPresence(client, true);
    } catch (error) {
      console.error('[PairStore] handlePairSync error:', error.message);
      this.sendTo(clientId, this.serverMsg.error('PAIR_UNAVAILABLE', 'Không thể đồng bộ danh sách Giữ kết nối lúc này.'));
    }
  }

  async notifyPairPartnersPresence(client, isOnline) {
    if (!client || !Array.isArray(client.syncedPairLinks) || client.syncedPairLinks.length === 0) return;
    if (this._useRedis) {
      await this.setSlotPresenceRedis(client, isOnline, client.state === 'PAIR_WAITING');
    }
    for (const link of client.syncedPairLinks) {
      try {
        const pair = await this.connectionManager._loadPair(link.pairId, { includeHistory: false });
        if (!pair) continue;
        const otherSlot = link.mySlot === 'A' ? 'B' : 'A';
        const pres = await this.getPartnerPresenceAsync(pair, otherSlot, client.clientId);
        if (pres && pres.partnerClient && pres.partnerClient.clientId) {
          const localWait = this.connectionManager.getWaitingSlot(pair.pairId);
          this.sendTo(pres.partnerClient.clientId, this.serverMsg.pairPresence({
            pairId: pair.pairId,
            partnerOnline: Boolean(isOnline),
            partnerWaitingInPair: Boolean(isOnline && ((localWait && localWait.clientId === client.clientId) || client.state === 'PAIR_WAITING')),
          }));
        }
      } catch (_) {}
    }
  }

  leavePairWaiting(clientId) {
    const client = this.clients.get(clientId);
    const removed = this.connectionManager.clearWaitingByClient(clientId);
    this.connectionManager.clearInvitesForClient(clientId);
    const waitingPairId = (removed && removed.pairId) || this.localWaitingMap.get(clientId) || null;
    this.localWaitingMap.delete(clientId);

    if (client && client.state === 'PAIR_WAITING') {
      client.state = 'CONNECTED';
    }

    if (this._useRedis && waitingPairId) {
      const redis = this.redisManager.pubClient;
      redis.get(REDIS_KEYS.waiting(waitingPairId))
        .then((raw) => {
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.clientId === clientId) {
              return redis.del(REDIS_KEYS.waiting(waitingPairId));
            }
          }
          return null;
        })
        .catch(() => {});
    }

    if (waitingPairId) {
      this.connectionManager._loadPair(waitingPairId, { includeHistory: false })
        .then(async (pair) => {
          if (!pair) return;
          const otherSlot = removed && removed.slot === 'A' ? 'B' : 'A';
          const pres = await this.getPartnerPresenceAsync(pair, otherSlot, clientId);
          if (pres && pres.partnerClient && pres.partnerClient.clientId) {
            this.sendTo(pres.partnerClient.clientId, this.serverMsg.pairPresence({
              pairId: pair.pairId,
              partnerOnline: Boolean(this.clients.has(clientId)),
              partnerWaitingInPair: false,
            }));
          }
        })
        .catch(() => {});
    }
  }

  // ─── 4. Khởi tạo Phòng Chat từ Cặp Đã Giữ (1 Server hoặc Xuyên 2 Server) ────

  async startKeptPairChat(pair, userA, userB) {
    if (!pair || !userA || !userB) return;

    const localClientA = this.clients.get(userA.clientId) || null;
    const localClientB = this.clients.get(userB.clientId) || null;

    // Nếu cả 2 cùng nằm trên Server này (Chế độ 1 Server hoặc ngẫu nhiên rơi cùng node)
    if (localClientA && localClientB) {
      await this._prepareLocalClientForKeptRoom(localClientA, pair.pairId);
      await this._prepareLocalClientForKeptRoom(localClientB, pair.pairId);
      if (!this.clients.has(localClientA.clientId) || !this.clients.has(localClientB.clientId)) return;

      await this.connectionManager.updateSlotProfile(pair, 'A', localClientA);
      await this.connectionManager.updateSlotProfile(pair, 'B', localClientB);
      const freshPair = (await this.connectionManager._loadPair(pair.pairId, { includeHistory: true })) || pair;

      if (this._useRedis) {
        await this.redisManager.pubClient.del(REDIS_KEYS.waiting(pair.pairId));
      }

      const roomId = this.roomManager.createRoom(localClientA.clientId, localClientB.clientId, false, null);
      this._populateRoomProfilesAndSendMatch(roomId, freshPair, localClientA, localClientB);
      return;
    }

    // Trường hợp Đa Server: 1 người ở Server này (chat2) và 1 người ở Server kia (chat1)
    const sharedRoomId = `pair-room-${uuidv4()}`;
    await this.connectionManager.updateSlotProfile(pair, 'A', userA);
    await this.connectionManager.updateSlotProfile(pair, 'B', userB);
    const freshPair = (await this.connectionManager._loadPair(pair.pairId, { includeHistory: true })) || pair;

    if (this._useRedis) {
      await this.redisManager.pubClient.del(REDIS_KEYS.waiting(pair.pairId));
    }

    const profileA = {
      clientId: userA.clientId,
      deviceId: userA.deviceId || freshPair.slots.A.deviceKey || userA.clientId,
      nickname: userA.nickname || freshPair.slots.A.nickname || 'Người quen',
      avatar: userA.avatar || freshPair.slots.A.avatar || '🦊',
      mood: userA.mood || freshPair.slots.A.mood || 'ngau_nhien',
      interests: Array.isArray(userA.interests) ? userA.interests : (freshPair.slots.A.interests || []),
    };
    const profileB = {
      clientId: userB.clientId,
      deviceId: userB.deviceId || freshPair.slots.B.deviceKey || userB.clientId,
      nickname: userB.nickname || freshPair.slots.B.nickname || 'Người quen',
      avatar: userB.avatar || freshPair.slots.B.avatar || '🦊',
      mood: userB.mood || freshPair.slots.B.mood || 'ngau_nhien',
      interests: Array.isArray(userB.interests) ? userB.interests : (freshPair.slots.B.interests || []),
    };

    // Khởi tạo phòng trên Server hiện tại
    await this._activateDistributedKeptRoom(sharedRoomId, freshPair, profileA, profileB);

    // Phát sự kiện qua Redis Pub/Sub cho Server bên kia cùng khởi tạo phòng với sharedRoomId
    this.publishPairEvent({
      action: 'start_distributed_kept_room',
      sharedRoomId,
      pairId: freshPair.pairId,
      profileA,
      profileB,
    });
  }

  async _prepareLocalClientForKeptRoom(c, pairId) {
    if (!c) return;
    if (c.soloHintTimer) {
      clearTimeout(c.soloHintTimer);
      c.soloHintTimer = null;
    }
    if (c.state === 'WAITING') this.matchmaker.dequeue(c.clientId);
    if (c.state === 'PAIR_WAITING') this.connectionManager.clearWaitingByClient(c.clientId);
    if (c.state === 'GROUP_CHATTING') {
      await this.leaveGroupSession(c.clientId, { silent: true });
    } else if (c.state === 'GAME_ROOM') {
      this.leaveGameRoomSession(c.clientId, { silent: true });
    }
    this.localWaitingMap.delete(c.clientId);
    this.connectionManager.clearWaitingPair(pairId);
    this.connectionManager.clearInvitesForClient(c.clientId);
  }

  async _activateDistributedKeptRoom(sharedRoomId, pair, profileA, profileB) {
    const localA = this.clients.get(profileA.clientId) || null;
    const localB = this.clients.get(profileB.clientId) || null;
    if (!localA && !localB) return;

    if (localA) await this._prepareLocalClientForKeptRoom(localA, pair.pairId);
    if (localB) await this._prepareLocalClientForKeptRoom(localB, pair.pairId);

    const roomId = this.roomManager.createRoom(
      profileA.clientId,
      profileB.clientId,
      false,
      null,
      sharedRoomId
    );
    this._populateRoomProfilesAndSendMatch(roomId, pair, localA || profileA, localB || profileB);
  }

  _populateRoomProfilesAndSendMatch(roomId, freshPair, userA, userB) {
    const localA = this.clients.get(userA.clientId) || null;
    const localB = this.clients.get(userB.clientId) || null;

    const createdRoom = this.roomManager.getRoom(roomId);
    if (createdRoom) {
      createdRoom.participantProfiles = new Map([
        [userA.clientId, {
          clientId: userA.clientId,
          deviceId: userA.deviceId || freshPair.slots.A.deviceKey || userA.clientId,
          nickname: userA.nickname || freshPair.slots.A.nickname,
          avatar: userA.avatar || freshPair.slots.A.avatar || '🦊',
          mood: userA.mood || freshPair.slots.A.mood || 'ngau_nhien',
          interests: userA.interests || freshPair.slots.A.interests || [],
        }],
        [userB.clientId, {
          clientId: userB.clientId,
          deviceId: userB.deviceId || freshPair.slots.B.deviceKey || userB.clientId,
          nickname: userB.nickname || freshPair.slots.B.nickname,
          avatar: userB.avatar || freshPair.slots.B.avatar || '🦊',
          mood: userB.mood || freshPair.slots.B.mood || 'ngau_nhien',
          interests: userB.interests || freshPair.slots.B.interests || [],
        }],
      ]);
    }

    this.initRoomSession(roomId, userA.clientId, userB.clientId, freshPair);

    if (localA) {
      const tokenA = this.resumeSessionManager.createSession(localA.clientId, roomId);
      if (tokenA) this.sendTo(localA.clientId, JSON.stringify({ type: 'resume_token', payload: { token: tokenA } }));
      localA.state = 'CHATTING';
      const passA = this.connectionManager.buildPassForSlot(freshPair, 'A');
      this.sendTo(localA.clientId, this.serverMsg.pairKeepPass(passA));
    }

    if (localB) {
      const tokenB = this.resumeSessionManager.createSession(localB.clientId, roomId);
      if (tokenB) this.sendTo(localB.clientId, JSON.stringify({ type: 'resume_token', payload: { token: tokenB } }));
      localB.state = 'CHATTING';
      const passB = this.connectionManager.buildPassForSlot(freshPair, 'B');
      this.sendTo(localB.clientId, this.serverMsg.pairKeepPass(passB));
    }

    const interestsA = userA.interests || freshPair.slots.A.interests || [];
    const interestsB = userB.interests || freshPair.slots.B.interests || [];
    const commonInterests = interestsA.filter((tag) => interestsB.includes(tag));

    if (localA) {
      const historyA = this.connectionManager.formatHistoryForSlot(freshPair, 'A');
      this.sendTo(localA.clientId, this.serverMsg.matchFound(
        userB.nickname || freshPair.slots.B.nickname,
        commonInterests,
        userB.mood || freshPair.slots.B.mood,
        false,
        {
          partnerAvatar: userB.avatar || freshPair.slots.B.avatar || '🦊',
          keptPair: {
            pairId: freshPair.pairId,
            pairCode: freshPair.pairCode,
            mySlot: 'A',
            myKeepVote: true,
            partnerKeepVote: true,
            isKept: true,
            historyCount: historyA.length,
          },
          history: historyA,
        }
      ));
    }

    if (localB) {
      const historyB = this.connectionManager.formatHistoryForSlot(freshPair, 'B');
      this.sendTo(localB.clientId, this.serverMsg.matchFound(
        userA.nickname || freshPair.slots.A.nickname,
        commonInterests,
        userA.mood || freshPair.slots.A.mood,
        false,
        {
          partnerAvatar: userA.avatar || freshPair.slots.A.avatar || '🦊',
          keptPair: {
            pairId: freshPair.pairId,
            pairCode: freshPair.pairCode,
            mySlot: 'B',
            myKeepVote: true,
            partnerKeepVote: true,
            isKept: true,
            historyCount: historyB.length,
          },
          history: historyB,
        }
      ));
    }

    console.log(`[PairStore] ★ Kept pair room active (${roomId}) for ${freshPair.pairCode}`);
  }

  // ─── 5. Xử lý Vào Phòng Hẹn & Nhập Mã CHAT-XXXX-XXXX xuyên 2 Server ────────

  async initiatePairReconnect(clientId, pair, slot, otherSlot, { issuedPass = null } = {}) {
    const client = this.clients.get(clientId);
    if (!client) return;

    if (client.state === 'CHATTING') {
      this.sendTo(clientId, this.serverMsg.error(ERROR_CODES.ALREADY_CHATTING, 'Hãy rời cuộc trò chuyện 1-1 hiện tại trước khi kết nối lại.'));
      return;
    }

    let isAlreadyActive = Boolean(this.connectionManager.getActiveRoomForPair(pair.pairId));
    if (!isAlreadyActive && this._useRedis) {
      const activeRoomId = await this.redisManager.pubClient.get(REDIS_KEYS.activeRoom(pair.pairId));
      isAlreadyActive = Boolean(activeRoomId);
    }
    if (isAlreadyActive) {
      this.sendTo(clientId, this.serverMsg.error('PAIR_ALREADY_ACTIVE', 'Phòng hẹn của kết nối này hiện đang có đủ 2 người trò chuyện.'));
      return;
    }

    if (client.state === 'WAITING') {
      if (client.soloHintTimer) {
        clearTimeout(client.soloHintTimer);
        client.soloHintTimer = null;
      }
      this.matchmaker.dequeue(clientId);
      client.state = 'CONNECTED';
    } else if (client.state === 'GROUP_CHATTING') {
      await this.leaveGroupSession(clientId, { silent: true });
      if (this.clients.get(clientId) !== client) return;
    } else if (client.state === 'GAME_ROOM') {
      this.leaveGameRoomSession(clientId, { silent: true });
    } else if (client.state === 'PAIR_WAITING') {
      this.leavePairWaiting(clientId);
    }

    await this.connectionManager.updateSlotProfile(pair, slot, client);
    if (issuedPass) {
      this.sendTo(clientId, this.serverMsg.pairKeepPass(issuedPass));
    }

    // 1. Kiểm tra xem đối phương đã đợi sẵn trong phòng hẹn chưa (Local hoặc trên Redis ở Server kia)
    let waitingPartner = this.connectionManager.getWaitingSlot(pair.pairId);
    if (waitingPartner && (!this.clients.has(waitingPartner.clientId) || waitingPartner.clientId === clientId)) {
      waitingPartner = null;
    }

    if (!waitingPartner && this._useRedis) {
      try {
        const rawWait = await this.redisManager.pubClient.get(REDIS_KEYS.waiting(pair.pairId));
        if (rawWait) {
          const parsed = JSON.parse(rawWait);
          if (parsed && parsed.clientId !== clientId) {
            waitingPartner = parsed;
          }
        }
      } catch (_) {}
    }

    if (waitingPartner && waitingPartner.clientId !== clientId) {
      // Nếu cả 2 accidentally cùng nhận slot 'A' khi đổi thiết bị mới mà chưa có deviceId, tự gán người vào sau sang slot còn lại
      const finalMySlot = waitingPartner.slot === slot ? (waitingPartner.slot === 'A' ? 'B' : 'A') : slot;
      const userA = finalMySlot === 'A' ? client : waitingPartner;
      const userB = finalMySlot === 'A' ? waitingPartner : client;
      await this.startKeptPairChat(pair, userA, userB);
      return;
    }

    // 2. Chưa có ai đợi -> Ghi nhận mình vào Phòng hẹn chờ (Local + Redis)
    const waitingEntry = {
      clientId,
      instanceId: this.redisManager.instanceId,
      slot,
      deviceId: client.deviceId,
      nickname: client.nickname || pair.slots[slot].nickname,
      avatar: client.avatar || pair.slots[slot].avatar || '🦊',
      mood: client.mood || pair.slots[slot].mood || 'ngau_nhien',
      interests: client.interests || pair.slots[slot].interests || [],
      createdAt: Date.now(),
    };

    this.connectionManager.setWaitingSlot(pair.pairId, waitingEntry);
    this.localWaitingMap.set(clientId, pair.pairId);
    client.state = 'PAIR_WAITING';

    if (this._useRedis) {
      await this.redisManager.pubClient.set(
        REDIS_KEYS.waiting(pair.pairId),
        JSON.stringify(waitingEntry),
        'EX',
        WAITING_SLOT_TTL
      );
      await this.setSlotPresenceRedis(client, true, true);
    }

    // 3. Kiểm tra đối phương có đang trực tuyến ở Server này hoặc Server kia để gửi lời mời
    const presence = await this.getPartnerPresenceAsync(pair, otherSlot, clientId);
    let invitedPartner = false;
    if (presence && presence.partnerClient && presence.partnerClient.clientId) {
      const invite = this.connectionManager.createInvite({
        pairId: pair.pairId,
        fromClientId: clientId,
        fromSlot: slot,
        toClientId: presence.partnerClient.clientId,
        toSlot: otherSlot,
      });

      if (this._useRedis) {
        await this.redisManager.pubClient.set(
          REDIS_KEYS.invite(invite.inviteId),
          JSON.stringify({
            ...invite,
            fromProfile: waitingEntry,
          }),
          'EX',
          INVITE_TTL
        );
      }

      this.sendTo(presence.partnerClient.clientId, this.serverMsg.pairInvite({
        inviteId: invite.inviteId,
        pairId: pair.pairId,
        pairCode: pair.pairCode,
        fromNickname: waitingEntry.nickname,
        fromAvatar: waitingEntry.avatar,
        historyCount: pair.history ? pair.history.length : 0,
      }));
      this.sendTo(presence.partnerClient.clientId, this.serverMsg.pairPresence({
        pairId: pair.pairId,
        partnerOnline: true,
        partnerWaitingInPair: true,
      }));
      invitedPartner = true;
    }

    const partnerSlot = pair.slots[otherSlot];
    const history = this.connectionManager.formatHistoryForSlot(pair, slot);

    this.sendTo(clientId, this.serverMsg.pairWaiting({
      pairId: pair.pairId,
      pairCode: pair.pairCode,
      partnerNickname: partnerSlot.nickname,
      partnerAvatar: partnerSlot.avatar || '🦊',
      partnerOnline: Boolean(presence.online),
      invitedPartner,
      history,
      message: invitedPartner
        ? `💛 Đã gửi lời mời gặp lại đến ${partnerSlot.nickname}! Đang chờ bạn ấy bấm chấp nhận…`
        : `⏳ ${partnerSlot.nickname} hiện chưa online. Phòng hẹn đang mở (Mã: ${pair.pairCode}) — khi bạn ấy vào lại hoặc nhập mã, hai bạn sẽ tự động kết nối ngay!`,
    }));
  }

  async handleInviteRespond(clientId, payload) {
    const client = this.clients.get(clientId);
    if (!client) return;

    let invite = this.connectionManager.consumeInvite(payload.inviteId);
    if (!invite && this._useRedis) {
      try {
        const rawInv = await this.redisManager.pubClient.get(REDIS_KEYS.invite(payload.inviteId));
        if (rawInv) {
          invite = JSON.parse(rawInv);
          await this.redisManager.pubClient.del(REDIS_KEYS.invite(payload.inviteId));
        }
      } catch (_) {}
    }

    if (!invite || invite.toClientId !== clientId) {
      this.sendTo(clientId, this.serverMsg.error('PAIR_INVITE_EXPIRED', 'Lời mời kết nối lại này đã hết hạn.'));
      return;
    }

    const localFromClient = this.clients.get(invite.fromClientId) || null;
    if (!payload.accept) {
      if (localFromClient) {
        this.leavePairWaiting(localFromClient.clientId);
      } else if (this._useRedis) {
        await this.redisManager.pubClient.del(REDIS_KEYS.waiting(invite.pairId));
        this.publishPairEvent({
          action: 'cancel_waiting_client',
          clientId: invite.fromClientId,
          pairId: invite.pairId,
        });
      }
      this.sendTo(invite.fromClientId, this.serverMsg.pairInviteDeclined({
        pairId: invite.pairId,
        partnerNickname: client.nickname || 'Đối phương',
        message: `${client.nickname || 'Người ấy'} hiện đang bận nên hẹn bạn dịp khác nhé.`,
      }));
      return;
    }

    const pair = await this.connectionManager._loadPair(invite.pairId, { includeHistory: true });
    if (!pair) {
      this.sendTo(clientId, this.serverMsg.pairRemoved(invite.pairId, 'Kết nối này không còn tồn tại.'));
      return;
    }

    if (client.state === 'CHATTING') {
      this.sendTo(clientId, this.serverMsg.error(ERROR_CODES.ALREADY_CHATTING, 'Hãy rời cuộc trò chuyện 1-1 hiện tại trước khi chấp nhận lời mời.'));
      return;
    }

    if (!client.nickname && pair.slots[invite.toSlot]) {
      client.nickname = pair.slots[invite.toSlot].nickname;
      client.avatar = pair.slots[invite.toSlot].avatar || '🦊';
      client.mood = pair.slots[invite.toSlot].mood || 'ngau_nhien';
    }

    const fromUser = localFromClient || invite.fromProfile;
    if (!fromUser) {
      this.sendTo(clientId, this.serverMsg.error('PAIR_INVITE_EXPIRED', 'Đối phương đã rời phòng hẹn trước đó.'));
      return;
    }

    const userA = invite.fromSlot === 'A' ? fromUser : client;
    const userB = invite.fromSlot === 'A' ? client : fromUser;
    await this.startKeptPairChat(pair, userA, userB);
  }

  async handleIncomingPairEvent(event) {
    if (!event) return;

    if (event.action === 'room_pair_activated') {
      const localSess = this.connectionManager.getRoomSession(event.chatRoomId);
      if (localSess) {
        localSess.pairId = event.pairId;
        localSess.recentBuffer = [];
      }
      this.connectionManager.activePairRoom.set(event.pairId, event.chatRoomId);
      return;
    }

    if (event.action === 'cancel_waiting_client') {
      if (event.clientId && this.clients.has(event.clientId)) {
        this.leavePairWaiting(event.clientId);
      }
      return;
    }

    if (event.action === 'start_distributed_kept_room') {
      const pair = await this.connectionManager._loadPair(event.pairId, { includeHistory: true });
      if (!pair) return;
      await this._activateDistributedKeptRoom(
        event.sharedRoomId,
        pair,
        event.profileA,
        event.profileB
      );
    }
  }
}

module.exports = {
  PairClusterBridge,
  REDIS_KEYS,
};
