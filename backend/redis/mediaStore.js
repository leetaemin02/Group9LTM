/**
 * mediaStore.js – Quản lý đồng bộ Tin nhắn Thoại (Voice) & Tệp đính kèm Local xuyên đa Server qua Redis
 *
 * Vai trò:
 *   1. Khi chạy 1 Server (USE_REDIS=false): Sử dụng hoàn toàn RAM cục bộ (voiceStorage & createLocalAttachmentStorage).
 *   2. Khi chạy Đa Server (USE_REDIS=true):
 *      - Đồng bộ Voice Clip (tối đa 3MB) lên RAM của Redis dưới dạng Buffer nhị phân (key: chat:voice:<voiceId>, TTL 1 giờ),
 *        giúp người nhận ở server khác (chat2) bấm Play nghe được ngay không bị lỗi 404.
 *      - Đồng bộ Tệp đính kèm Local (khi chưa cấu hình Azure Storage) lên RAM của Redis (key: chat:media:attachment:<uploadId>, TTL 24 giờ),
 *        đồng bộ khóa ký HMAC-SHA256 chung giữa các node để upload ở chat1, gửi ở chat2, tải ở chat1/chat2 đều hợp lệ.
 */

'use strict';

const crypto = require('crypto');

const VOICE_REDIS_TTL = 3600;        // 1 giờ
const ATTACHMENT_REDIS_TTL = 86400;  // 24 giờ

function voiceKey(voiceId) {
  return `chat:voice:${voiceId}`;
}

function attachmentKey(uploadId) {
  return `chat:media:attachment:${uploadId}`;
}

function resolveSharedLocalAttachmentSecret() {
  if (process.env.ATTACHMENT_TOKEN_SECRET && Buffer.byteLength(process.env.ATTACHMENT_TOKEN_SECRET, 'utf8') >= 32) {
    return process.env.ATTACHMENT_TOKEN_SECRET;
  }
  if (process.env.USE_REDIS === 'true') {
    // Tạo secret đồng nhất giữa các server instance trong cụm Docker khi chưa cấu hình secret riêng
    const seed = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
    return crypto.createHmac('sha256', 'chatmatch-cluster-local-attachment').update(seed).digest('base64url');
  }
  return crypto.randomBytes(32).toString('base64url');
}

class MediaClusterBridge {
  constructor({ redisManager, attachmentTokenSecret }) {
    this.redisManager = redisManager;
    this.tokenSecret = attachmentTokenSecret;
  }

  get _useRedis() {
    return Boolean(
      this.redisManager
      && this.redisManager.enabled
      && this.redisManager.isConnected
      && this.redisManager.pubClient
    );
  }

  // ─── 1. Voice Storage trên Redis ──────────────────────────────────────────

  async saveVoiceRedis(voiceId, buffer, mimeType) {
    if (!this._useRedis) {
      throw new Error('Redis chưa sẵn sàng');
    }
    const data = Buffer.concat([
      Buffer.from(`${mimeType}\n`, 'utf8'),
      buffer,
    ]);
    await this.redisManager.pubClient.set(
      voiceKey(voiceId),
      data,
      'EX',
      VOICE_REDIS_TTL
    );
  }

  async getVoiceRedis(voiceId) {
    if (!this._useRedis) {
      throw new Error('Redis chưa sẵn sàng');
    }
    const data = await this.redisManager.pubClient.getBuffer(voiceKey(voiceId));
    if (!data) return null;

    const separator = data.indexOf(10); // '\n'
    if (separator < 0) {
      throw new Error('Dữ liệu Voice bị lỗi');
    }

    return {
      mimeType: data.subarray(0, separator).toString('utf8'),
      buffer: data.subarray(separator + 1),
    };
  }

  // ─── 2. Local Attachment Storage trên Redis (khi không dùng Azure) ────────

  _signDownloadToken(uploadId, exp) {
    const secret = Buffer.from(this.tokenSecret, 'utf8');
    return crypto.createHmac('sha256', secret).update(`download:${uploadId}:${exp}`).digest('base64url');
  }

  _verifyDownloadToken(uploadId, expParam, sigParam) {
    const exp = Number(expParam);
    if (!Number.isSafeInteger(exp) || exp <= Date.now() || typeof sigParam !== 'string' || !sigParam) {
      return null;
    }
    const expectedSig = this._signDownloadToken(uploadId, exp);
    const a = Buffer.from(sigParam, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    return exp;
  }

  async saveLocalAttachmentToRedis(uploadId, attachmentStorage) {
    if (!this._useRedis || !attachmentStorage || attachmentStorage.mode !== 'local') return;
    const exp = Date.now() + ATTACHMENT_REDIS_TTL * 1000;
    const sig = this._signDownloadToken(uploadId, exp);
    const item = attachmentStorage.getFile(uploadId, exp, sig);
    if (!item || !item.buffer) return;

    const header = JSON.stringify({
      fileName: item.fileName,
      contentType: item.contentType,
      category: item.category,
      size: item.size,
      expiresAt: item.expiresAt,
      disposition: item.disposition,
    });
    const payload = Buffer.concat([
      Buffer.from(`${header}\n`, 'utf8'),
      item.buffer,
    ]);

    await this.redisManager.pubClient.set(
      attachmentKey(uploadId),
      payload,
      'EX',
      ATTACHMENT_REDIS_TTL
    );
  }

  async completeLocalUpload(clientId, ticket, attachmentStorage) {
    try {
      return await attachmentStorage.completeUpload(clientId, ticket);
    } catch (err) {
      if (!this._useRedis || attachmentStorage.mode !== 'local') {
        throw err;
      }
      // Fallback sang Redis nếu file được upload lên Server khác trong cụm
      const claims = attachmentStorage.validateTicket(ticket);
      if (claims.clientId !== clientId) {
        throw err;
      }
      const raw = await this.redisManager.pubClient.getBuffer(attachmentKey(claims.uploadId));
      if (!raw) throw err;

      const sep = raw.indexOf(10);
      if (sep < 0) throw err;
      const meta = JSON.parse(raw.subarray(0, sep).toString('utf8'));
      if (!meta || meta.expiresAt <= Date.now()) {
        await this.redisManager.pubClient.del(attachmentKey(claims.uploadId));
        throw err;
      }

      const exp = meta.expiresAt;
      const sig = this._signDownloadToken(claims.uploadId, exp);
      return {
        fileName: meta.fileName,
        contentType: meta.contentType,
        category: meta.category,
        size: meta.size,
        url: `/api/attachments/file/${claims.uploadId}?exp=${exp}&sig=${sig}`,
        expiresAt: new Date(exp).toISOString(),
      };
    }
  }

  async getLocalAttachment(uploadId, expParam, sigParam, attachmentStorage) {
    const localItem = attachmentStorage.getFile(uploadId, expParam, sigParam);
    if (localItem) return localItem;

    if (!this._useRedis || attachmentStorage.mode !== 'local') return null;

    const exp = this._verifyDownloadToken(uploadId, expParam, sigParam);
    if (!exp) return null;

    try {
      const raw = await this.redisManager.pubClient.getBuffer(attachmentKey(uploadId));
      if (!raw) return null;
      const sep = raw.indexOf(10);
      if (sep < 0) return null;
      const meta = JSON.parse(raw.subarray(0, sep).toString('utf8'));
      if (!meta || meta.expiresAt <= Date.now()) {
        await this.redisManager.pubClient.del(attachmentKey(uploadId));
        return null;
      }
      return {
        ...meta,
        buffer: raw.subarray(sep + 1),
      };
    } catch (err) {
      console.error('[MediaStore] getLocalAttachment redis error:', err.message);
      return null;
    }
  }
}

module.exports = {
  MediaClusterBridge,
  resolveSharedLocalAttachmentSecret,
};
