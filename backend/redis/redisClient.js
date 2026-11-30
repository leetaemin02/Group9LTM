const Redis = require("ioredis");

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const USE_REDIS = process.env.USE_REDIS === "true";

// Cấu hình chung: khi chưa bật USE_REDIS=true thì để lazyConnect=true
// để tránh tự động mở kết nối ngầm gây báo lỗi ECONNREFUSED khi chạy chế độ In-Memory.
const baseOptions = {
  lazyConnect: !USE_REDIS,

  // Không giữ lệnh trong hàng đợi khi Redis chưa sẵn sàng
  enableOfflineQueue: false,

  // Giới hạn retry cho lệnh đang chờ
  maxRetriesPerRequest: 1,

  // Thời gian tối đa thiết lập kết nối
  connectTimeout: 2000,

  // Thời gian tối đa chờ phản hồi một lệnh
  commandTimeout: 2000,

  // Tự kết nối lại khi Redis bị ngắt
  retryStrategy(times) {
    const delay = Math.min(times * 500, 5000);

    console.log(
      `[Redis] Thử kết nối lại lần ${times}, sau ${delay}ms`
    );

    return delay;
  }
};

// redis dùng đọc và ghi dữ liệu
const redis = new Redis(REDIS_URL, baseOptions);

// redis dùng publish ghi sự kiện
const publisher = new Redis(REDIS_URL, baseOptions);

// redis dùng subscribe sự kiện
const subscriber = new Redis(REDIS_URL, baseOptions);

const clients = {
    redis,
    publisher,
    subscriber
};

for (const [name, client] of Object.entries(clients)) {
    client.on ('ready',()=>{
        console.log(`[Redis] ${name} connected`);
    });

    client.on('error',(err)=>{
        console.error(`[Redis] ${name}: `, err.message );
    });
}

async function closeRedis() {
    await Promise.all(
        Object.values(clients).map(async (client) => {
            if (client.status === "ready" || client.status === "connecting" || client.status === "connect") {
                try {
                    await client.quit();
                } catch {
                    client.disconnect();
                }
            } else {
                client.disconnect();
            }
        })
    );
}

module.exports = {
    redis,
    publisher,
    subscriber,
    closeRedis
};