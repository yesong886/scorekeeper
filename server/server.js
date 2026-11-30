"use strict";
/**
 * 多人计分器后端（Upstash Redis 版）
 * - 房间管理：创建 / 加入 / 密码校验
 * - 实时同步：WebSocket 广播房间状态
 * - 数据持久化：Upstash Redis（免费平台重启不丢数据）
 *
 * 环境变量（Render 上配置）：
 *   UPSTASH_REDIS_REST_URL   Upstash REST URL
 *   UPSTASH_REDIS_REST_TOKEN Upstash REST Token
 *   PORT                     端口（Render 自动注入）
 */
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = require("path").join(__dirname, ".."); // 前端文件在上一级目录

// ---------- Upstash Redis REST 客户端 ----------
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const REDIS_ENABLED = !!(UPSTASH_URL && UPSTASH_TOKEN);

// 内存缓存：roomId -> room 对象（加速读取；Redis 为真实存储）
const rooms = {};
// 已加载标记：roomId -> true（避免重复从 Redis 拉取）
const loaded = new Set();

async function redisCmd(...args) {
  if (!REDIS_ENABLED) return null;
  const resp = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + UPSTASH_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  const data = await resp.json();
  if (data.error) throw new Error("Redis: " + data.error);
  return data.result;
}

const KEY = (id) => "scorekeeper:room:" + id;
const ROOM_TTL = 7 * 24 * 3600; // 7 天未更新过期（秒）

async function persistRoom(room) {
  rooms[room.id] = room;
  loaded.add(room.id);
  if (REDIS_ENABLED) {
    try {
      await redisCmd("SET", KEY(room.id), JSON.stringify(room), "EX", ROOM_TTL);
    } catch (e) {
      console.error("[redis] 写入失败:", e.message);
    }
  }
}

async function getRoom(id) {
  if (loaded.has(id) && rooms[id]) return rooms[id];
  // 从 Redis 拉取
  if (REDIS_ENABLED) {
    try {
      const raw = await redisCmd("GET", KEY(id));
      if (raw) {
        const room = typeof raw === "string" ? JSON.parse(raw) : raw;
        rooms[id] = room;
        loaded.add(id);
        return room;
      }
    } catch (e) {
      console.error("[redis] 读取失败:", e.message);
    }
  }
  return rooms[id] || null;
}

// ---------- 工具 ----------
async function genRoomId() {
  // 6 位数字房间号，避免与现有冲突
  let id;
  let tries = 0;
  do {
    id = String(Math.floor(100000 + Math.random() * 900000));
    tries++;
  } while ((await getRoom(id)) && tries < 50);
  return id;
}
function hashPwd(pwd) {
  return crypto.createHash("sha256").update(String(pwd)).digest("hex");
}
function defaultState() {
  return { players: [], roundNo: 1, history: [] };
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "1mb" }));

// CORS（允许前端从任意域访问）
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// 创建房间
app.post("/api/rooms", async (req, res) => {
  try {
    const { password } = req.body || {};
    const id = await genRoomId();
    const room = {
      id,
      password: password ? hashPwd(password) : null,
      state: defaultState(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await persistRoom(room);
    res.json({ ok: true, roomId: id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 校验房间 + 密码
app.post("/api/rooms/:id/verify", async (req, res) => {
  try {
    const room = await getRoom(req.params.id);
    if (!room) return res.status(404).json({ ok: false, error: "房间不存在" });
    if (room.password) {
      const { password } = req.body || {};
      if (!password || hashPwd(password) !== room.password) {
        return res.status(403).json({ ok: false, error: "密码错误", needPassword: true });
      }
    }
    res.json({ ok: true, roomId: room.id, hasPassword: !!room.password });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 查询房间是否存在 / 是否需要密码
app.get("/api/rooms/:id", async (req, res) => {
  try {
    const room = await getRoom(req.params.id);
    if (!room) return res.status(404).json({ ok: false, error: "房间不存在" });
    res.json({ ok: true, exists: true, hasPassword: !!room.password });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 健康检查
app.get("/api/health", (req, res) =>
  res.json({ ok: true, redis: REDIS_ENABLED, cachedRooms: Object.keys(rooms).length })
);

// 静态前端（生产时前端与后端同域部署）
app.use(express.static(PUBLIC_DIR, { index: "index.html" }));

// ---------- WebSocket 实时同步 ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// roomId -> Set<ws>
const roomClients = new Map();

function broadcast(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const clients = roomClients.get(roomId);
  if (!clients) return;
  const msg = JSON.stringify({ type: "state", state: room.state });
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}

wss.on("connection", (ws) => {
  ws.roomId = null;

  ws.on("message", async (buf) => {
    let msg;
    try {
      msg = JSON.parse(buf.toString());
    } catch (e) {
      return;
    }

    if (msg.type === "join") {
      const { roomId, password } = msg;
      const room = await getRoom(roomId);
      if (!room) {
        ws.send(JSON.stringify({ type: "error", error: "房间不存在" }));
        return;
      }
      if (room.password) {
        if (!password || hashPwd(password) !== room.password) {
          ws.send(JSON.stringify({ type: "error", error: "密码错误" }));
          return;
        }
      }
      // 离开旧房间
      if (ws.roomId && roomClients.has(ws.roomId)) {
        roomClients.get(ws.roomId).delete(ws);
      }
      ws.roomId = roomId;
      if (!roomClients.has(roomId)) roomClients.set(roomId, new Set());
      roomClients.get(roomId).add(ws);
      // 推送当前状态
      ws.send(JSON.stringify({ type: "state", state: room.state }));
      return;
    }

    // 以下操作需要已加入房间
    if (!ws.roomId) return;
    const room = await getRoom(ws.roomId);
    if (!room) return;

    if (msg.type === "update") {
      if (msg.state && typeof msg.state === "object") {
        room.state = msg.state;
        room.updatedAt = Date.now();
        await persistRoom(room);
        broadcast(ws.roomId);
      }
    }
  });

  ws.on("close", () => {
    if (ws.roomId && roomClients.has(ws.roomId)) {
      roomClients.get(ws.roomId).delete(ws);
    }
  });
});

// 心跳保活（防止免费平台断开空闲连接）
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.readyState === ws.OPEN) {
      try { ws.ping(); } catch (e) {}
    }
  });
}, 30000);

server.listen(PORT, () => {
  console.log(`[server] 计分器后端已启动，端口 ${PORT}`);
  console.log(`[server] Redis: ${REDIS_ENABLED ? "已启用 (Upstash)" : "未配置（仅内存，重启丢失）"}`);
});
