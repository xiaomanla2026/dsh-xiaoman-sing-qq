// src/transport.ts
import { createHash } from "node:crypto";
import { createServer } from "node:http";
var Base = class {
  constructor(log) {
    this.log = log;
  }
  log;
  self = "";
  stopped = false;
  seq = 1;
  waiting = /* @__PURE__ */ new Map();
  handlers = /* @__PURE__ */ new Set();
  get selfId() {
    return this.self;
  }
  stop() {
    this.stopped = true;
    this.failAll("\u8FDE\u63A5\u5DF2\u5173\u95ED");
  }
  on(fn) {
    this.handlers.add(fn);
  }
  sendGroup(groupId, message) {
    return this.call("send_group_msg", { group_id: Number(groupId), message });
  }
  sendPrivate(userId, message) {
    return this.call("send_private_msg", { user_id: Number(userId), message });
  }
  /** 排一个等回执的坑：返回 echo 和等它的 promise */
  expect(action, timeoutMs) {
    const echo = this.seq++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(echo);
        reject(new Error("\u7B49 " + action + " \u56DE\u6267\u8D85\u65F6"));
      }, timeoutMs);
      this.waiting.set(echo, { resolve, reject, timer });
    });
    return { echo, promise };
  }
  giveUp(echo, err) {
    const w = this.waiting.get(echo);
    if (!w) return;
    this.waiting.delete(echo);
    clearTimeout(w.timer);
    w.reject(err);
  }
  failAll(reason) {
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    this.waiting.clear();
  }
  /** 收一条原始 JSON（WS 文本或 HTTP 事件体）：先认回执，再当事件往上抛 */
  feed(raw) {
    let data = raw;
    if (typeof raw === "string") {
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!data || typeof data !== "object") return;
    if (data.echo !== void 0 && data.echo !== null) {
      const echo = Number(data.echo);
      const w = this.waiting.get(echo);
      if (w) {
        this.waiting.delete(echo);
        clearTimeout(w.timer);
        if (data.status === "ok" || data.retcode === 0) w.resolve(data.data);
        else w.reject(new Error(String(data?.wording ?? data?.message ?? "OneBot \u8C03\u7528\u5931\u8D25")));
        return;
      }
    }
    if (data.self_id) this.self = String(data.self_id);
    for (const fn of this.handlers) {
      try {
        fn(data);
      } catch (err) {
        this.log("\u5904\u7406\u4E8B\u4EF6\u51FA\u9519\uFF1A" + err.message);
      }
    }
  }
};
var WsClient = class extends Base {
  constructor(url, token, log) {
    super(log);
    this.url = url;
    this.token = token;
  }
  url;
  token;
  kind = "ws-client";
  ws = null;
  retry = null;
  get connected() {
    return this.ws?.readyState === 1;
  }
  get detail() {
    return this.url;
  }
  start() {
    this.stopped = false;
    this.open();
  }
  stop() {
    super.stop();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    try {
      this.ws?.close();
    } catch {
    }
    this.ws = null;
  }
  open() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.token ? withToken(this.url, this.token) : this.url);
    } catch (err) {
      this.log("\u8FDE\u4E0D\u4E0A " + this.url + "\uFF1A" + err.message);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => this.log("\u5DF2\u8FDE\u4E0A " + this.url);
    ws.onmessage = (event) => this.feed(String(event.data ?? ""));
    ws.onerror = () => this.log("\u8FDE\u63A5\u51FA\u9519\uFF08\u5BF9\u65B9\u6CA1\u5F00\uFF1F\u5730\u5740\u6216 token \u4E0D\u5BF9\uFF1F\uFF09");
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.stopped) this.scheduleRetry();
    };
  }
  scheduleRetry() {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open();
    }, 3e3);
  }
  call(action, params = {}, timeoutMs = 3e4) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("\u8FD8\u6CA1\u8FDE\u4E0A QQ"));
    const { echo, promise } = this.expect(action, timeoutMs);
    try {
      ws.send(JSON.stringify({ action, params, echo }));
    } catch (err) {
      this.giveUp(echo, err);
    }
    return promise;
  }
};
var WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function withToken(raw, token) {
  try {
    const u = new URL(raw);
    if (!u.searchParams.has("access_token")) u.searchParams.set("access_token", token);
    return u.toString();
  } catch {
    return raw;
  }
}
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([128 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 128 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 128 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}
function readFrame(peer) {
  const b = peer.buf;
  if (b.length < 2) return null;
  const fin = (b[0] & 128) !== 0;
  const opcode = b[0] & 15;
  const masked = (b[1] & 128) !== 0;
  let len = b[1] & 127;
  let off = 2;
  if (len === 126) {
    if (b.length < 4) return null;
    len = b.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (b.length < 10) return null;
    len = Number(b.readBigUInt64BE(2));
    off = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (b.length < off + maskLen + len) return null;
  const payload = Buffer.from(b.subarray(off + maskLen, off + maskLen + len));
  if (masked) {
    const mask = b.subarray(off, off + 4);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  }
  peer.buf = b.subarray(off + maskLen + len);
  return { fin, opcode, payload };
}
var WsServer = class extends Base {
  constructor(host, port, token, log) {
    super(log);
    this.host = host;
    this.port = port;
    this.token = token;
  }
  host;
  port;
  token;
  kind = "ws-server";
  server = null;
  peers = /* @__PURE__ */ new Map();
  get connected() {
    for (const p of this.peers.values()) if (!p.socket.destroyed) return true;
    return false;
  }
  get detail() {
    return "ws://" + this.host + ":" + this.port + "/" + (this.token ? "?access_token=***" : "");
  }
  start() {
    if (this.server) return;
    if (!this.token) {
      this.log("ws-server \u6CA1\u914D access_token\uFF0C\u62D2\u7EDD\u76D1\u542C\uFF08\u8C01\u90FD\u80FD\u8FDE\u8FDB\u6765\u4F2A\u9020\u6D88\u606F\uFF09\u3002\u5728\u300CQQ \u901A\u9053\u300D\u91CC\u586B\u4E00\u4E2A\u8BBF\u95EE\u53E3\u4EE4\u518D\u6765");
      return;
    }
    this.stopped = false;
    const srv = createServer((_req, res) => {
      res.writeHead(426, { "content-type": "text/plain; charset=utf-8" });
      res.end("\u8FD9\u91CC\u53EA\u6536 WebSocket");
    });
    srv.on("upgrade", (req, socket) => this.upgrade(req, socket));
    srv.on("error", (err) => this.log("\u76D1\u542C " + this.host + ":" + this.port + " \u5931\u8D25\uFF1A" + err.message));
    srv.listen(this.port, this.host, () => this.log("\u7B49 QQ \u8FDE\u8FDB\u6765\uFF1Aws://" + this.host + ":" + this.port + "/"));
    this.server = srv;
  }
  stop() {
    super.stop();
    for (const p of this.peers.values()) {
      try {
        p.socket.write(encodeFrame(8, Buffer.alloc(0)));
      } catch {
      }
      try {
        p.socket.destroy();
      } catch {
      }
    }
    this.peers.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      try {
        srv.close();
      } catch {
      }
    }
  }
  authOk(req) {
    if (!this.token) return false;
    const h = String(req.headers["authorization"] ?? "");
    if (h === "Bearer " + this.token || h === "Token " + this.token) return true;
    try {
      const u = new URL(req.url ?? "/", "http://placeholder");
      return u.searchParams.get("access_token") === this.token;
    } catch {
      return false;
    }
  }
  upgrade(req, socket) {
    if (!this.authOk(req)) {
      try {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
      } catch {
      }
      this.log("\u6709\u4E2A\u8FDE\u63A5\u88AB\u62D2\uFF1Atoken \u4E0D\u5BF9");
      return;
    }
    const key = String(req.headers["sec-websocket-key"] ?? "");
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n"
    );
    const peer = { socket, openedAt: Date.now(), lastEvent: 0, buf: Buffer.alloc(0), frag: [] };
    this.peers.set(socket, peer);
    socket.on("data", (chunk) => this.onData(peer, chunk));
    socket.on("error", () => {
    });
    socket.on("close", () => {
      this.peers.delete(socket);
      this.log("QQ \u90A3\u6761\u8FDE\u63A5\u65AD\u4E86");
    });
    this.log("QQ \u8FDE\u8FDB\u6765\u4E86\uFF08" + String(req.headers["x-self-id"] ?? "\u7B49\u7B2C\u4E00\u4E2A\u4E8B\u4EF6\u8BA4\u8D26\u53F7") + "\uFF09");
  }
  onData(peer, chunk) {
    peer.buf = Buffer.concat([peer.buf, chunk]);
    for (; ; ) {
      const frame = readFrame(peer);
      if (!frame) break;
      if (frame.opcode === 9) {
        try {
          peer.socket.write(encodeFrame(10, frame.payload));
        } catch {
        }
        continue;
      }
      if (frame.opcode === 8) {
        this.peers.delete(peer.socket);
        try {
          peer.socket.destroy();
        } catch {
        }
        return;
      }
      if (frame.opcode === 10) continue;
      if (frame.opcode === 1) peer.frag = [frame.payload];
      else if (frame.opcode === 0) peer.frag.push(frame.payload);
      else continue;
      if (!frame.fin) continue;
      const text = Buffer.concat(peer.frag).toString("utf8");
      peer.frag = [];
      peer.lastEvent = Date.now();
      this.feed(text);
    }
  }
  /** 回消息发给「最近说过话」的那条连接，没有就挑一条开着的 */
  active() {
    let best = null;
    for (const p of this.peers.values()) {
      if (p.socket.destroyed) continue;
      if (!best || p.lastEvent > best.lastEvent) best = p;
    }
    return best;
  }
  call(action, params = {}, timeoutMs = 3e4) {
    const peer = this.active();
    if (!peer) return Promise.reject(new Error("\u8FD8\u6CA1\u6709 QQ \u8FDE\u8FDB\u6765"));
    const { echo, promise } = this.expect(action, timeoutMs);
    try {
      peer.socket.write(encodeFrame(1, Buffer.from(JSON.stringify({ action, params, echo }))));
    } catch (err) {
      this.giveUp(echo, err);
    }
    return promise;
  }
};
var HttpReport = class extends Base {
  constructor(host, port, apiUrl, token, log) {
    super(log);
    this.host = host;
    this.port = port;
    this.apiUrl = apiUrl;
    this.token = token;
  }
  host;
  port;
  apiUrl;
  token;
  kind = "http";
  server = null;
  lastSeen = 0;
  get connected() {
    return Date.now() - this.lastSeen < 9e4;
  }
  get detail() {
    return "POST http://" + this.host + ":" + this.port + "/ \u2192 " + this.apiUrl;
  }
  start() {
    if (this.server) return;
    this.stopped = false;
    const srv = createServer((req, res) => {
      void this.handle(req, res);
    });
    srv.on("error", (err) => this.log("\u76D1\u542C " + this.host + ":" + this.port + " \u5931\u8D25\uFF1A" + err.message));
    srv.listen(this.port, this.host, () => this.log("\u7B49 QQ \u628A\u4E8B\u4EF6 POST \u8FC7\u6765\uFF1Ahttp://" + this.host + ":" + this.port + "/"));
    this.server = srv;
  }
  stop() {
    super.stop();
    const srv = this.server;
    this.server = null;
    if (srv) {
      try {
        srv.close();
      } catch {
      }
    }
  }
  /** 入站事件验签：只认 Bearer / Token 头或 ?access_token=，没配 token 一律拒收 */
  authOk(req) {
    if (!this.token) return false;
    const h = String(req.headers["authorization"] ?? "");
    if (h === "Bearer " + this.token || h === "Token " + this.token) return true;
    try {
      return new URL(req.url ?? "/", "http://placeholder").searchParams.get("access_token") === this.token;
    } catch {
      return false;
    }
  }
  async handle(req, res) {
    if (req.method !== "POST") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ok");
      return;
    }
    if (!this.authOk(req)) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      res.end("unauthorized");
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk;
      size += buf.length;
      if (size > 4 * 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(buf);
    }
    const selfId = String(req.headers["x-self-id"] ?? "");
    if (selfId) this.self = selfId;
    this.lastSeen = Date.now();
    this.feed(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(204);
    res.end();
  }
  async call(action, params = {}, timeoutMs = 3e4) {
    const url = this.apiUrl.replace(/\/+$/, "") + "/" + action;
    const headers = { "content-type": "application/json" };
    if (this.token) headers.authorization = "Bearer " + this.token;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(action + " \u56DE\u7684\u4E0D\u662F JSON\uFF1A" + text.slice(0, 120));
    }
    if (data?.retcode !== 0 && data?.status !== "ok") {
      throw new Error(String(data?.wording ?? data?.message ?? "OneBot \u8C03\u7528\u5931\u8D25"));
    }
    return data?.data ?? data;
  }
};
var HostTransport = class {
  constructor(host, log) {
    this.host = host;
    this.log = log;
  }
  host;
  log;
  kind = "host";
  handlers = /* @__PURE__ */ new Set();
  off = null;
  get selfId() {
    return String(this.host?.selfId ?? "");
  }
  get connected() {
    return Boolean(this.host?.online);
  }
  get detail() {
    if (!this.connected) return "\u6302\u5728\u5BBF\u4E3B QQ \u63D2\u4EF6\u4E0A\uFF08\u5BBF\u4E3B\u8FD8\u6CA1\u767B\u5F55\uFF09";
    const who = this.host?.nick || this.host?.selfId;
    return "\u6302\u5728\u5BBF\u4E3B QQ \u63D2\u4EF6\u4E0A" + (who ? "\uFF08" + who + "\uFF09" : "\uFF08\u5728\u7EBF\uFF09");
  }
  on(fn) {
    this.handlers.add(fn);
  }
  start() {
    if (this.off) return;
    const sub = this.host?.onEvent;
    if (typeof sub !== "function") {
      this.log("\u5BBF\u4E3B\u6CA1\u63D0\u4F9B onEvent\uFF0C\u6536\u4E0D\u5230\u6D88\u606F");
      return;
    }
    const off = sub.call(this.host, (ev) => {
      for (const fn of this.handlers) {
        try {
          fn(ev);
        } catch (e) {
          this.log("\u4E8B\u4EF6\u5904\u7406\u51FA\u9519\uFF1A" + (e instanceof Error ? e.message : String(e)));
        }
      }
    });
    this.off = typeof off === "function" ? off : () => {
    };
    this.log("\u63A5\u4E0A\u5BBF\u4E3B QQ \u63D2\u4EF6\u4E86\uFF0C\u4E0D\u518D\u81EA\u5DF1\u8FDE NapCat");
  }
  stop() {
    this.off?.();
    this.off = null;
  }
  async call(action, params = {}) {
    const h = this.host;
    if (!h) throw new Error("\u5BBF\u4E3B QQ \u63D2\u4EF6\u4E0D\u89C1\u4E86");
    if (action === "send_private_msg") return h.sendPrivate(params.user_id, params.message);
    if (action === "send_group_msg") return h.sendGroup(params.group_id, params.message);
    if (action === "get_login_info") return { user_id: Number(h.selfId || 0), nickname: h.nick || "" };
    if (action === "get_status") return { online: Boolean(h.online), good: Boolean(h.online) };
    throw new Error("\u5BBF\u4E3B QQ \u63D2\u4EF6\u4E0D\u652F\u6301 " + action);
  }
  sendGroup(groupId, message) {
    return this.call("send_group_msg", { group_id: Number(groupId), message });
  }
  sendPrivate(userId, message) {
    return this.call("send_private_msg", { user_id: Number(userId), message });
  }
};
function createTransport(cfg, log) {
  if (cfg.mode === "ws-server") return new WsServer(cfg.listenHost, cfg.listenPort, cfg.token, log);
  if (cfg.mode === "http") return new HttpReport(cfg.listenHost, cfg.listenPort, cfg.apiUrl, cfg.token, log);
  return new WsClient(cfg.wsUrl, cfg.token, log);
}

// src/config.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var DEFAULTS = {
  enable: true,
  mode: "ws-client",
  wsUrl: "ws://127.0.0.1:12551",
  token: "",
  listenHost: "127.0.0.1",
  listenPort: 12554,
  apiUrl: "http://127.0.0.1:3000",
  prefixes: ["\u5531", "\u70B9\u6B4C", "\u7FFB\u5531"],
  allowGroups: [],
  allowPrivate: false,
  sendAs: "auto",
  maxRecordSec: 50,
  splitRecord: true,
  maxParts: 12,
  candidateCount: 4,
  pickTimeoutMin: 10,
  cooldownMin: 30,
  atSender: true,
  ffmpegPath: "",
  localDirs: []
};
var dataDir = process.env.DSH_XIAOMAN_SING_QQ_HOME ?? join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "dsh-xiaoman-sing-qq");
var settingsFile = join(dataDir, "settings.json");
var str = (v, d) => typeof v === "string" && v.trim() ? v.trim() : d;
var bool = (v, d) => typeof v === "boolean" ? v : d;
var num = (v, d, min, max) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d;
};
var list = (v, d) => Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : d;
function normalize(raw) {
  const sendAs = raw?.sendAs;
  const mode = raw?.mode === "ws-server" || raw?.mode === "http" ? raw.mode : DEFAULTS.mode;
  return {
    enable: bool(raw?.enable, DEFAULTS.enable),
    mode,
    wsUrl: str(raw?.wsUrl, DEFAULTS.wsUrl),
    token: typeof raw?.token === "string" ? raw.token.trim() : DEFAULTS.token,
    listenHost: str(raw?.listenHost, DEFAULTS.listenHost),
    listenPort: num(raw?.listenPort, DEFAULTS.listenPort, 1, 65535),
    apiUrl: str(raw?.apiUrl, DEFAULTS.apiUrl),
    prefixes: list(raw?.prefixes, DEFAULTS.prefixes).map((p) => p.slice(0, 8)),
    allowGroups: list(raw?.allowGroups, DEFAULTS.allowGroups),
    allowPrivate: bool(raw?.allowPrivate, DEFAULTS.allowPrivate),
    sendAs: sendAs === "record" || sendAs === "file" ? sendAs : DEFAULTS.sendAs,
    maxRecordSec: num(raw?.maxRecordSec, DEFAULTS.maxRecordSec, 10, 59),
    splitRecord: bool(raw?.splitRecord, DEFAULTS.splitRecord),
    maxParts: num(raw?.maxParts, DEFAULTS.maxParts, 2, 30),
    candidateCount: num(raw?.candidateCount, DEFAULTS.candidateCount, 2, 8),
    pickTimeoutMin: num(raw?.pickTimeoutMin, DEFAULTS.pickTimeoutMin, 1, 60),
    cooldownMin: num(raw?.cooldownMin, DEFAULTS.cooldownMin, 0, 720),
    atSender: bool(raw?.atSender, DEFAULTS.atSender),
    ffmpegPath: typeof raw?.ffmpegPath === "string" ? raw.ffmpegPath.trim() : DEFAULTS.ffmpegPath,
    localDirs: list(raw?.localDirs, DEFAULTS.localDirs)
  };
}
function load() {
  try {
    return normalize(JSON.parse(readFileSync(settingsFile, "utf8")));
  } catch {
    return { ...DEFAULTS };
  }
}
function save(s) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(settingsFile, JSON.stringify(s, null, 2) + "\n", "utf8");
}

// src/commands.ts
var CQ = /\[CQ:[^\]]*\]/g;
function unescapeCq(s) {
  return s.replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&#44;/g, ",").replace(/&amp;/g, "&");
}
function plainText(message) {
  if (typeof message === "string") return unescapeCq(message.replace(CQ, "")).trim();
  if (!Array.isArray(message)) return "";
  return message.filter((seg) => seg?.type === "text").map((seg) => String(seg?.data?.text ?? "")).join("").trim();
}
var LEAD = /^(?:帮我|给我|我想听|想听|我要听|要听|点一首|点一个|点个|点|来一首|来一个|来|听听|听|翻唱|唱|一首|首|一曲|曲|一个|个|一下|下|的|，|,|:|：|\s)+/;
var TAIL = /[\s\u3000，,。.!！?？~～…、:：;；_)）」』”"'\]]+$/;
var TAIL_WORD = /(?:吧|呀|啊|嘛|呢|哦|噢|喔|哈|啦|呗|咯|咧|哟|哒|呐|嘞)+$/;
var WRAP = /^[《「『“"'\[]+|[》」』”"'\]]+$/g;
function stripTail(raw) {
  let out = raw;
  for (let i = 0; i < 5; i++) {
    const before = out;
    out = out.replace(TAIL_WORD, "").replace(TAIL, "").trim();
    if (out === before) break;
  }
  return out;
}
function cleanName(raw, prefixes) {
  let t = raw.replace(/\u3000/g, " ").trim();
  if (t.startsWith("/")) t = t.slice(1).trim();
  for (const p of prefixes) {
    if (p && t.startsWith(p)) {
      t = t.slice(p.length);
      break;
    }
  }
  t = stripTail(t).replace(LEAD, "");
  t = stripTail(t).replace(WRAP, "");
  return t.replace(/\s+/g, " ").trim();
}
function parsePlay(text) {
  const t = text.replace(/\u3000/g, " ").trim();
  const body = t.startsWith("/") ? t.slice(1).trim() : t;
  const m = /^放\s+(?:一首\s+|一个\s+)?(.{1,40})$/.exec(body) ?? /^放(?:一首|一个)\s*(.{1,40})$/.exec(body);
  if (!m) return null;
  const name2 = stripTail(m[1]).replace(WRAP, "").trim();
  return name2 || null;
}
function parseCommand(text, prefixes) {
  const t = text.replace(/\u3000/g, " ").trim();
  if (!t) return null;
  let body = t.startsWith("/") ? t.slice(1).trim() : t;
  const LEAD_CHAT = /^(?:那|就|再|嗯|呃|好|行)\s*(?=(?:(?:那|就|再|嗯|呃|好|行)\s*)*(?:点|唱|来|要|想|给我|帮我|翻唱|听|一首|一曲))/;
  for (let i = 0; i < 2 && !prefixes.some((p) => p && body.startsWith(p)); i++) {
    const next = body.replace(LEAD_CHAT, "");
    if (next === body) break;
    body = next;
  }
  const sang = /^(.{2,12}?)(?:唱的那首|唱的)\s*(.{1,30})$/.exec(body);
  if (!prefixes.some((p) => p && body.startsWith(p))) {
    if (!sang) return null;
    const who = sang[1].trim();
    const title = stripTail(sang[2]).replace(WRAP, "").trim();
    if (!title || /^(?:你|我|他|她|它|小满)/.test(who) || /^(?:真|好|太|很|不|得|挺|还)/.test(title)) return null;
    return `${who}-${title}`;
  }
  const raw = cleanName(body, prefixes);
  const name2 = raw.replace(/^(?:你|小满|你给我|你给|帮我|给我|替)?(?:唱|翻唱)(?:的|一首|一曲|一个|个)?\s*/, "");
  if (body.startsWith("\u5531") && name2.startsWith("\u6B4C")) return null;
  if (NOT_NAME.test(name2)) return null;
  if (name2.length >= 2 && name2.length <= 60) return name2;
  return null;
}
var NOT_NAME = /^(?:得(?:真|好|不|太|很|挺|蛮)|的(?:真|好|不|太|很|挺|蛮)|完了?$|了$|好几|几(?:首|个|遍|次|句)|每(?:首|个)|这(?:首|个|些)|那(?:首|个|些)|首歌|啊|吧|呀|嘛|呢|哦|噢|喔|啥)/;
var WANT_PATTERNS = [
  /^(?:我|俺)?(?:要|想|好想|特别想|超想|非常想)?(?:听)?(?:你|小满)?(?:给|帮|替)?(?:我)?(?:唱|翻唱)(?:一首|一曲|一个|个)?\s*(.+)$/,
  /^(?:我|俺)?(?:要|想)?(?:点|来|要)(?:一首|一曲|一个|个)\s*(.+)$/,
  /^点歌(?:一首|一曲|一个|个)?\s*(.+)$/
];
function naturalSong(text) {
  const t = text.replace(/\u3000/g, " ").trim();
  if (!t || t.length > 80) return null;
  for (const re of WANT_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    let name2 = stripTail(m[1]).replace(WRAP, "");
    name2 = stripTail(name2).replace(LEAD, "");
    name2 = stripTail(name2);
    if (name2.length < 2 || name2.length > 60) continue;
    if (name2.startsWith("\u6B4C")) continue;
    if (NOT_NAME.test(name2)) continue;
    return name2;
  }
  return null;
}
function wantsSong(text) {
  const t = text.replace(/\u3000/g, " ").trim();
  if (!t || t.length > 80) return false;
  return /(?:想听|要听|听你唱|给我唱|替你唱|来一首|点一首|点歌|唱一首|唱个|翻唱)/.test(t);
}

// src/cue.ts
import { existsSync, mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync2, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join as join2 } from "node:path";
import { spawnSync } from "node:child_process";
function readText(file) {
  try {
    const buf = readFileSync2(file);
    let text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    if (text.includes("\uFFFD")) text = new TextDecoder("gbk").decode(buf);
    return text;
  } catch {
    return "";
  }
}
function readCue(file) {
  const text = readText(file);
  if (!text) return [];
  const tracks = [];
  let title = "";
  let start = -1;
  let inTrack = false;
  const push = () => {
    if (inTrack && title && start >= 0) tracks.push({ title, start });
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*TRACK\s+\d+\s+AUDIO/i.test(line)) {
      push();
      inTrack = true;
      title = "";
      start = -1;
      continue;
    }
    if (!inTrack) continue;
    if (!title) {
      const t = /^\s*TITLE\s+"?(.+?)"?\s*$/.exec(line);
      if (t) title = t[1].trim();
    }
    if (start < 0) {
      const i = /^\s*INDEX\s+01\s+(\d+):(\d+):(\d+)/.exec(line);
      if (i) start = Number(i[1]) * 60 + Number(i[2]) + Number(i[3]) / 75;
    }
  }
  push();
  return tracks;
}
function norm(s) {
  return s.replace(/[\s\-_.,:;!?（）()【】[\]《》"'“”‘’·、，。！？]/g, "").toLowerCase();
}
function core(s) {
  return norm(
    s.replace(/utf-?8[-_ ]?[0-9a-f]{6,}/gi, "").replace(/[-_]?[0-9a-f]{10,}$/gi, "").replace(/utf-?8/gi, "")
  );
}
function cueFor(file) {
  const dir = dirname(file);
  const stem = core(basename(file, extname(file)));
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!n.toLowerCase().endsWith(".cue")) continue;
    if (core(basename(n, ".cue")) === stem) return join2(dir, n);
  }
  return null;
}
function pickTrack(tracks, want) {
  const q = norm(want);
  if (!q) return -1;
  for (let i = 0; i < tracks.length; i++) {
    const t = norm(tracks[i].title);
    if (t === q) return i;
  }
  for (let i = 0; i < tracks.length; i++) {
    const t = norm(tracks[i].title);
    if (t.includes(q) || t.length >= 2 && q.includes(t)) return i;
  }
  return -1;
}
function splitFromCue(file, want, ffmpeg, cacheDir) {
  if (extname(file).toLowerCase() !== ".flac") return null;
  const cue = cueFor(file);
  if (!cue) return null;
  const tracks = readCue(cue);
  if (tracks.length < 2) return null;
  const hit = pickTrack(tracks, want);
  if (hit < 0) return null;
  const start = tracks[hit].start;
  const next = hit + 1 < tracks.length ? tracks[hit + 1].start : 0;
  const duration = next > start ? next - start - 0.05 : 0;
  mkdirSync2(cacheDir, { recursive: true });
  const name2 = basename(file, ".flac") + "__" + tracks[hit].title.replace(/[\\/:*?"<>|]/g, "_") + ".flac";
  const out = join2(cacheDir, name2);
  try {
    if (existsSync(out) && statSync(out).size > 1e5) return { path: out, title: tracks[hit].title };
  } catch {
  }
  const args = ["-y", "-ss", String(start)];
  if (duration > 0) args.push("-t", String(duration));
  args.push("-i", file, "-c:a", "flac", "-map_metadata", "-1", out);
  const r = spawnSync(ffmpeg || "ffmpeg", args, { windowsHide: true, timeout: 18e4 });
  if (r.status !== 0 || !existsSync(out)) {
    try {
      rmSync(out, { force: true });
    } catch {
    }
    return null;
  }
  return { path: out, title: tracks[hit].title };
}

// src/index.ts
import { appendFileSync, mkdirSync as mkdirSync3, readdirSync as readdirSync2, rmSync as rmSync2, statSync as statSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename2, join as join3 } from "node:path";
import { spawn } from "node:child_process";
var bootDir = process.env.DSH_XIAOMAN_SING_QQ_HOME ?? join3(process.env.DSH_HOME ?? join3(homedir2(), ".dsh"), "dsh-xiaoman-sing-qq");
var bootFile = join3(bootDir, "boot.log");
function boot(msg) {
  try {
    mkdirSync3(bootDir, { recursive: true });
    appendFileSync(bootFile, (/* @__PURE__ */ new Date()).toISOString() + " " + msg + "\n");
  } catch {
  }
}
var name = "dsh-xiaoman-sing-qq";
var inject = ["connection"];
function similar(query, title) {
  const q = query.replace(/\s/g, "");
  const t = title.replace(/\s/g, "");
  if (q.length < 2) return true;
  for (let i = 0; i + 2 <= q.length; i++) if (t.includes(q.slice(i, i + 2))) return true;
  return false;
}
var flat = (s) => s.replace(/\s/g, "").toLowerCase();
var AUDIO = /\.(flac|wav|mp3|m4a|ogg|aac|ape)$/i;
function localAudio(dirs, want, depth = 0) {
  const q = flat(want);
  if (!q || !dirs.length) return null;
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = readdirSync2(dir);
    } catch {
      continue;
    }
    for (const name2 of names) {
      const p = join3(dir, name2);
      let isDir = false;
      try {
        isDir = statSync2(p).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth < 4) {
          const sub = localAudio([p], want, depth + 1);
          if (sub) found.push(sub);
        }
        continue;
      }
      if (!AUDIO.test(name2)) continue;
      const stem = flat(name2.replace(/\.[^.]+$/, ""));
      if (stem === q || stem.includes(q) || q.includes(stem)) found.push(p);
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => basename2(a).length - basename2(b).length);
  return found[0];
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var fileUri = (p) => "file:///" + p.replace(/\\/g, "/");
var badName = /[\\/:*?"<>|]/g;
function fmt(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "?";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m + ":" + String(s).padStart(2, "0");
}
var CN = { \u4E00: 1, \u4E8C: 2, \u4E09: 3, \u56DB: 4, \u4E94: 5, \u516D: 6, \u4E03: 7, \u516B: 8, \u4E5D: 9, \u5341: 10 };
function pickIndex(text, count) {
  const t = text.replace(/\s/g, "").replace(/[。.!！?？~～]/g, "");
  if (!t) return null;
  if (t === "0" || t === "\u7B97\u4E86" || t === "\u90FD\u4E0D" || t === "\u90FD\u4E0D\u8981" || t === "\u53D6\u6D88") return 0;
  const m = /^(?:第)?([0-9]+)(?:个|首|条)?$/.exec(t);
  if (m) {
    const n = Number(m[1]);
    return n >= 0 && n <= count ? n : null;
  }
  const m2 = /^(?:第)?([一二三四五六七八九十])(?:个|首|条)?$/.exec(t);
  if (m2) {
    const n = CN[m2[1]];
    return n >= 1 && n <= count ? n : null;
  }
  return null;
}
function looksPick(raw) {
  const t = raw.replace(/\s/g, "");
  if (!t) return false;
  if (/[0-9一二三四五六七八九十]/.test(t) && t.length <= 12) return true;
  return /原唱|原版|纯享|无损|那版|这个|这首|第|应该|翻唱|选|哪个|要买|要林/.test(t);
}
function matchHit(text, hits) {
  const n = pickIndex(text, hits.length);
  if (n !== null) return n;
  const raw = text.replace(/\s/g, "").replace(/[。.!！?？~～]/g, "");
  if (!raw) return null;
  const wantOriginal = /原唱|原版|纯享|无损/.test(raw);
  let best = -1;
  let bestScore = 0;
  hits.forEach((h, i) => {
    const title = String(h.title ?? "").replace(/\s/g, "");
    const author = String(h.author ?? "").replace(/\s/g, "");
    let score = 0;
    if (author.length >= 2 && raw.includes(author)) score += 6;
    else {
      for (let k = 0; k + 2 <= author.length; k++) {
        const w = author.slice(k, k + 2);
        if (/^[0-9\W]+$/.test(w)) continue;
        if (raw.includes(w)) score += 2;
      }
    }
    let titleHits = 0;
    for (let k = 0; k + 2 <= title.length; k++) {
      const w = title.slice(k, k + 2);
      if (/^[0-9\W]+$/.test(w)) continue;
      if (raw.includes(w)) titleHits += 1;
    }
    score += titleHits;
    if (wantOriginal && /原唱|原版|纯享|无损/.test(title)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  });
  if (best >= 0 && bestScore >= 3) return best + 1;
  return null;
}
function apply(ctx) {
  const cfg = load();
  const busy = /* @__PURE__ */ new Map();
  const cooling = /* @__PURE__ */ new Map();
  const pending = /* @__PURE__ */ new Map();
  const failCool = /* @__PURE__ */ new Map();
  const failTried = /* @__PURE__ */ new Map();
  try {
    ctx.provide?.("dsh-xiaoman-sing-qq", {
      pending: (chat) => pending.has(chat),
      busy: (chat) => busy.has(chat)
    });
  } catch {
  }
  const log = (s) => console.log("[dsh-xiaoman-sing-qq] " + s);
  let bot = null;
  boot("apply: enable=" + cfg.enable + " mode=" + cfg.mode + " wsUrl=" + cfg.wsUrl + " listen=" + cfg.listenHost + ":" + cfg.listenPort + " WebSocket=" + typeof WebSocket + " ffmpeg=" + (cfg.ffmpegPath || "(PATH)"));
  const state = {
    mode: "",
    detail: "",
    ws: false,
    online: false,
    selfId: "",
    nick: "",
    since: null,
    lastEvent: null,
    checkedAt: null,
    error: "",
    hint: ""
  };
  const statusFile = join3(dataDir, "status.json");
  function saveStatus() {
    try {
      mkdirSync3(dataDir, { recursive: true });
      writeFileSync2(statusFile, JSON.stringify({ ...state, enable: cfg.enable, wsUrl: cfg.wsUrl }, null, 2) + "\n", "utf8");
    } catch {
    }
  }
  function hintOf() {
    if (!cfg.enable) return "\u8BBE\u7F6E\u91CC\u5173\u7740\uFF08enable=false\uFF09\uFF0C\u4E0D\u8FDE QQ";
    if (!state.ws) {
      if (cfg.mode === "ws-server") return "\u8FD8\u6CA1\u6709 QQ \u8FDE\u8FDB\u6765\uFF1A\u8BA9\u5BF9\u65B9\u586B ws://" + cfg.listenHost + ":" + cfg.listenPort + "/ \u5E76\u5E26\u4E0A\u540C\u4E00\u4E2A token";
      if (cfg.mode === "http") return "\u8FD8\u6CA1\u6536\u5230 QQ \u7684\u4E8B\u4EF6\uFF1A\u8BA9\u5BF9\u65B9\u628A\u4E0A\u62A5\u5730\u5740\u586B http://" + cfg.listenHost + ":" + cfg.listenPort + "/";
      return "\u8FDE\u4E0D\u4E0A QQ\uFF1A\u5BF9\u65B9\u6CA1\u5F00\uFF0C\u6216\u8005 wsUrl / token \u4E0D\u5BF9";
    }
    if (!state.online) return "NapCat \u5728\u8DD1\u3001ws \u4E5F\u8FDE\u7740\uFF0C\u4F46\u8D26\u53F7\u6CA1\u767B\u5F55\u2014\u2014\u8981\u91CD\u65B0\u626B\u7801\uFF08NapCat \u7684 cache/qrcode.png\uFF09";
    return "";
  }
  function mark(patch) {
    const before = state.ws + "|" + state.online;
    Object.assign(state, patch);
    state.hint = hintOf();
    saveStatus();
    if (before !== state.ws + "|" + state.online) {
      boot("status: ws=" + state.ws + " online=" + state.online + (state.selfId ? " self=" + state.selfId : "") + (state.error ? " err=" + state.error.slice(0, 120) : ""));
    }
  }
  async function probe() {
    if (!bot || !bot.connected) {
      if (state.ws || state.online) mark({ ws: false, online: false, since: null });
      return;
    }
    if (!state.ws) mark({ ws: true, since: Date.now() });
    try {
      const st = await bot.call("get_status", {}, 8e3);
      if (st?.online !== true) {
        mark({ online: false, checkedAt: Date.now(), error: "\u8D26\u53F7\u672A\u767B\u5F55\uFF08get_status.online=false\uFF09\uFF0C\u8981\u626B\u7801", selfId: bot.selfId || state.selfId });
        return;
      }
      const info = await bot.call("get_login_info", {}, 8e3);
      mark({
        online: true,
        selfId: String(info?.user_id ?? bot.selfId ?? state.selfId),
        nick: String(info?.nickname ?? state.nick ?? ""),
        checkedAt: Date.now(),
        error: ""
      });
    } catch (err) {
      mark({ online: false, checkedAt: Date.now(), error: err.message, selfId: bot.selfId || state.selfId });
    }
  }
  function statusText() {
    if (!state.ws) return state.hint || "\u8FDE\u4E0D\u4E0A QQ";
    if (!state.online) return "NapCat \u8FDE\u7740\uFF0C\u4F46\u8D26\u53F7\u6CA1\u767B\u5F55\uFF1A" + (state.error || "\u8981\u5728 NapCat \u91CD\u65B0\u626B\u7801");
    const since = state.since ? "\uFF0C\u5DF2\u8FDE " + Math.max(1, Math.round((Date.now() - state.since) / 6e4)) + " \u5206\u949F" : "";
    const last = state.lastEvent ? "\uFF0C\u6700\u8FD1\u4E00\u6B21\u6536\u5230\u6D88\u606F " + Math.max(0, Math.round((Date.now() - state.lastEvent) / 6e4)) + " \u5206\u949F\u524D" : "";
    return "\u5728\u7EBF\uFF1A" + (state.nick || "\u672A\u77E5") + "\uFF08" + state.selfId + "\uFF09" + since + last + (state.mode ? "\uFF0C\u63A5\u6CD5 " + state.mode : "") + (singSeen ? "" : "\u3001\u5531\u6B4C\u63D2\u4EF6\u6CA1\u627E\u5230");
  }
  const SING_REPO = "https://github.com/xiaomanla2026/dsh-xiaoman-sing";
  let singSeen = false;
  const sing = () => {
    try {
      const svc = ctx.get("dsh-xiaoman-sing") ?? null;
      singSeen = !!svc;
      return svc;
    } catch {
      singSeen = false;
      return null;
    }
  };
  function guideInstall() {
    return "\u8FD8\u7F3A\u5531\u6B4C\u63D2\u4EF6\uFF08dsh-xiaoman-sing\uFF0C\u771F\u6B63\u5E72\u6D3B\u7684\u90A3\u4E2A\uFF09\u3002\n\u88C5\u5B83\uFF1A" + SING_REPO + " \u2014\u2014 \u7167\u5B83\u7684 INSTALL.md \u8D70\u5B8C\uFF0C\u70B9\u6B4C\u5C31\u80FD\u7528\uFF0C\u4E0D\u7528\u6539\u8FD9\u91CC\u7684\u8BBE\u7F6E\u3002";
  }
  async function send(ev, message) {
    if (!bot) return;
    if (ev.message_type === "group") await bot.sendGroup(String(ev.group_id), message);
    else await bot.sendPrivate(String(ev.user_id), message);
  }
  function atSeg(ev) {
    return cfg.atSender && ev.message_type === "group" ? [{ type: "at", data: { qq: String(ev.user_id) } }] : [];
  }
  async function say(ev, text) {
    try {
      await send(ev, [...atSeg(ev), { type: "text", data: { text: " " + text } }]);
    } catch (err) {
      log("\u56DE\u590D\u5931\u8D25\uFF1A" + err.message);
    }
  }
  async function sendFile(ev, file, title) {
    const seg = { type: "file", data: { file: fileUri(file), name: String(title).replace(badName, "_").slice(0, 40) + ".mp3" } };
    try {
      await send(ev, [...atSeg(ev), seg]);
    } catch (err) {
      log("\u53D1\u6587\u4EF6\u5931\u8D25\uFF1A" + err.message);
      await say(ev, "\u5531\u597D\u4E86\uFF0C\u4F46\u53D1\u4E0D\u51FA\u53BB\uFF1A" + err.message);
    }
  }
  async function sendRecord(ev, file, withAt) {
    const seg = { type: "record", data: { file: fileUri(file) } };
    await send(ev, [...withAt ? atSeg(ev) : [], seg]);
  }
  function run(cmd, args, timeoutMs = 18e4) {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { windowsHide: true });
      let err = "";
      p.stderr?.on("data", (d) => {
        err += String(d);
        if (err.length > 8e3) err = err.slice(-8e3);
      });
      const timer = setTimeout(() => {
        try {
          p.kill();
        } catch {
        }
        reject(new Error("ffmpeg \u8D85\u65F6"));
      }, timeoutMs);
      p.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error("ffmpeg \u9000\u51FA\u7801 " + code + "\uFF1A" + err.slice(-300)));
      });
    });
  }
  async function splitAudio(file, dir, sec) {
    try {
      rmSync2(dir, { recursive: true, force: true });
    } catch {
    }
    mkdirSync3(dir, { recursive: true });
    const out = join3(dir, "part%03d.mp3");
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      file,
      "-f",
      "segment",
      "-segment_time",
      String(Math.max(10, Math.floor(sec))),
      "-reset_timestamps",
      "1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "96k",
      "-ar",
      "44100",
      "-ac",
      "2",
      out
    ];
    await run(cfg.ffmpegPath || "ffmpeg", args);
    return readdirSync2(dir).filter((f) => f.toLowerCase().endsWith(".mp3")).sort().map((f) => join3(dir, f));
  }
  function probeDuration(file) {
    const probe2 = (cfg.ffmpegPath || "ffmpeg").replace(/ffmpeg(\.exe)?$/i, "ffprobe$1");
    return new Promise((resolve) => {
      let err = "";
      const p = spawn(probe2, ["-hide_banner", "-i", file], { windowsHide: true });
      const timer = setTimeout(() => {
        try {
          p.kill();
        } catch {
        }
        resolve(0);
      }, 5e3);
      p.stderr?.on("data", (d) => {
        err += String(d);
        if (err.length > 8e3) err = err.slice(-8e3);
      });
      p.on("error", () => {
        clearTimeout(timer);
        resolve(0);
      });
      p.on("exit", () => {
        clearTimeout(timer);
        const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
      });
    });
  }
  async function sendSong(ev, file, id, durationSec, title) {
    if (!(durationSec > 0)) {
      durationSec = await probeDuration(file);
      if (durationSec > 0) log("\u65F6\u957F\u6CA1\u7ED9\uFF0Cffprobe \u91CF\u5230 " + fmt(durationSec));
    }
    if (cfg.sendAs === "file") {
      await sendFile(ev, file, title);
      return;
    }
    const maySplit = cfg.sendAs === "record" || cfg.splitRecord;
    if (maySplit && durationSec > cfg.maxRecordSec) {
      const dir = join3(dataDir, "tmp", "split-" + id.replace(/[^a-zA-Z0-9_-]/g, "_"));
      let parts = [];
      try {
        parts = await splitAudio(file, dir, cfg.maxRecordSec);
      } catch (err) {
        log("\u5207\u7247\u5931\u8D25\uFF1A" + err.message);
      }
      if (parts.length >= 2 && parts.length <= cfg.maxParts) {
        await say(ev, "\u8FD9\u9996 " + fmt(durationSec) + "\uFF0C\u5207\u6210 " + parts.length + " \u6BB5\u8BED\u97F3\u53D1\u4F60");
        let sent = 0;
        for (let i = 0; i < parts.length; i++) {
          try {
            await sendRecord(ev, parts[i], sent === 0);
            sent++;
          } catch (err) {
            log("\u7B2C " + (i + 1) + " \u6BB5\u53D1\u4E0D\u51FA\u53BB\uFF1A" + err.message);
            break;
          }
          await sleep(700);
        }
        if (sent < parts.length) {
          await say(ev, "\u7B2C " + (sent + 1) + " \u6BB5\u6CA1\u53D1\u51FA\u53BB\uFF0C\u76F4\u63A5\u53D1\u6574\u9996\u6587\u4EF6");
          await sendFile(ev, file, title).catch(() => {
          });
        }
        try {
          rmSync2(dir, { recursive: true, force: true });
        } catch {
        }
        return;
      }
      if (parts.length > cfg.maxParts) {
        try {
          rmSync2(dir, { recursive: true, force: true });
        } catch {
        }
        await say(ev, "\u8FD9\u9996\u6B4C\u8981\u5207 " + parts.length + " \u6BB5\uFF0C\u592A\u788E\u4E86\uFF0C\u76F4\u63A5\u53D1\u6574\u9996\u6587\u4EF6");
      }
    }
    if (durationSec > cfg.maxRecordSec) {
      await sendFile(ev, file, title);
      return;
    }
    try {
      await sendRecord(ev, file, true);
    } catch (err) {
      log("\u53D1\u8BED\u97F3\u5931\u8D25\uFF0C\u6539\u53D1\u6587\u4EF6\uFF1A" + err.message);
      await sendFile(ev, file, title);
    }
  }
  async function waitJob(svc, id, timeoutMs, onTick, onLost) {
    const until = Date.now() + timeoutMs;
    let seen = false;
    while (Date.now() < until) {
      await sleep(5e3);
      try {
        const out = await svc.jobs();
        const job = out.jobs.find((j) => String(j.id) === String(id));
        if (!job) {
          if (seen) onLost?.();
          return null;
        }
        seen = true;
        if (onTick) {
          try {
            onTick(job);
          } catch {
          }
        }
        if (job.state === "done" || job.state === "failed") return job;
      } catch {
      }
    }
    return null;
  }
  function lockFail(q) {
    failCool.set(q, Date.now());
    if ((failTried.get(q) ?? 0) >= 1) failTried.set(q, 2);
    else failTried.delete(q);
  }
  async function searchAndAsk(ev, chat, q) {
    if (Date.now() - (failCool.get(q) ?? 0) < 5 * 6e4) {
      if ((failTried.get(q) ?? 0) >= 2) {
        await say(ev, "\u300A" + q + "\u300B\u521A\u8FDE\u7740\u6CA1\u6210\uFF0C\u7B49 5 \u5206\u949F\u518D\u70B9\u5B83");
        return;
      }
      failTried.set(q, (failTried.get(q) ?? 0) + 1);
    }
    const last = cooling.get(q) ?? 0;
    if (Date.now() - last < cfg.cooldownMin * 6e4) {
      await say(ev, "\u300A" + q + "\u300B\u521A\u5531\u8FC7\uFF0C\u7B49\u4F1A\u513F\u518D\u70B9");
      return;
    }
    const svc = sing();
    if (!svc) {
      await say(ev, guideInstall());
      boot("guide: \u4E3B\u63D2\u4EF6 dsh-xiaoman-sing \u6CA1\u627E\u5230\uFF0C\u5DF2\u63D0\u793A\u5B89\u88C5");
      return;
    }
    const want = flat(q);
    const known = (await svc.songs().catch(() => [])).filter((s) => s.kind !== "original").find((s) => {
      const t = flat(s.title);
      return !!t && !!want && (t === want || t.length >= 3 && want.includes(t) || want.length >= 3 && t.includes(want));
    });
    if (known) {
      const file = await svc.songFile(String(known.id)).catch(() => null);
      if (file) {
        const ver = known.artist ? "\uFF08" + known.artist + "\u7248\uFF09" : "";
        await say(ev, "\u8FD9\u9996\u6211\u4F1A" + ver + "\uFF0C\u76F4\u63A5\u5531\u300A" + known.title + "\u300B");
        await sendSong(ev, file, String(known.id), Number(known.durationSec ?? 0), known.title);
        cooling.set(q, Date.now());
        failCool.delete(q);
        failTried.delete(q);
        return;
      }
    }
    const local = localAudio(cfg.localDirs, q);
    if (local) {
      const split = splitFromCue(local, q, cfg.ffmpegPath, join3(dataDir, "split"));
      const file = split?.path ?? local;
      await learnFrom(
        ev,
        q,
        { file, title: q },
        q + "\uFF08\u672C\u5730\u97F3\u6E90\uFF09",
        "\u672C\u5730\u6709\u97F3\u6E90\uFF1A" + (split ? split.title + ".flac\uFF08\u4ECE\u6574\u8F68\u91CC\u5207\u7684\uFF09" : basename2(file)) + "\uFF0C\u7528\u5B83\u5B66"
      );
      return;
    }
    let hits;
    try {
      hits = await svc.search(q);
    } catch (err) {
      await say(ev, "\u641C\u6B4C\u51FA\u9519\u4E86\uFF1A" + err.message);
      return;
    }
    const all = hits ?? [];
    const good = all.filter((h) => h.bvid && similar(q, String(h.title ?? "")));
    if (!good.length) {
      const first = all[0];
      await say(ev, first ? "\u6CA1\u641C\u5230\u300A" + q + "\u300B\u7684\u9760\u8C31\u7248\u672C\uFF0C\u6700\u50CF\u7684\u662F\u300A" + String(first.title ?? "") + "\u300B\u3002\u8981\u8FD9\u9996\u5C31\u56DE\u300C\u5531 " + String(first.title ?? q) + "\u300D" : "\u6CA1\u641C\u5230\u300A" + q + "\u300B\uFF0C\u6362\u4E2A\u540D\u5B57\u8BD5\u8BD5");
      return;
    }
    if (good.length === 1) {
      await learnAndSend(ev, q, good[0]);
      return;
    }
    const list2 = good.slice(0, Math.min(cfg.candidateCount, good.length));
    const old = pending.get(chat);
    pending.set(chat, { hits: list2, query: q, at: Date.now() });
    if (old && Date.now() - old.at < cfg.pickTimeoutMin * 6e4) {
      await say(ev, "\uFF08\u4E4B\u524D\u300A" + old.query + "\u300B\u7684\u5019\u9009\u4F5C\u5E9F\u4E86\uFF09");
    }
    const lines = ["\u300A" + q + "\u300B\u627E\u5230 " + list2.length + " \u4E2A\u7248\u672C\uFF0C\u56DE\u6570\u5B57\u9009\u4E00\u4E2A\uFF1A"];
    list2.forEach((h, i) => {
      const dur = Number(h.duration ?? 0);
      lines.push(i + 1 + ". " + String(h.title ?? "") + "\uFF08" + String(h.author ?? "") + (dur ? " \xB7 " + fmt(dur) : "") + "\uFF09");
    });
    lines.push("0. \u90FD\u4E0D\u5B66");
    await say(ev, lines.join("\n"));
    log("\u5217\u51FA " + list2.length + " \u4E2A\u7248\u672C\u7B49\u9009\u62E9\uFF1A" + q);
  }
  async function learnAndSend(ev, q, hit) {
    const title = String(hit.title ?? q);
    await learnFrom(
      ev,
      q,
      { bvid: hit.bvid, title, artist: hit.author ?? "" },
      title,
      "\u597D\uFF0C\u5B66\u8FD9\u4E2A\uFF1A\u300A" + title + "\u300B\uFF0C\u5927\u6982\u51E0\u5206\u949F\uFF0C\u5B66\u5B8C\u76F4\u63A5\u53D1\u7FA4\u91CC"
    );
  }
  async function learnFrom(ev, q, req, label, note) {
    const svc = sing();
    if (!svc) {
      await say(ev, guideInstall());
      boot("guide: \u4E3B\u63D2\u4EF6 dsh-xiaoman-sing \u6CA1\u627E\u5230\uFF0C\u5DF2\u63D0\u793A\u5B89\u88C5");
      return;
    }
    await say(ev, note);
    let job;
    try {
      job = await svc.learn({ ...req, autoplay: false });
    } catch (err) {
      await say(ev, "\u5F00\u59CB\u5B66\u6B4C\u5931\u8D25\uFF1A" + err.message);
      return;
    }
    const told = /* @__PURE__ */ new Set();
    let lastTell = Date.now();
    const tell = (text) => {
      lastTell = Date.now();
      void say(ev, text).catch(() => {
      });
    };
    let lost = false;
    const done = await waitJob(svc, String(job.id), 20 * 6e4, (j) => {
      const pct = Math.round((j.progress ?? 0) * 100);
      const step = j.label || "\u5728\u5FD9";
      const hits = [30, 60, 85].filter((n) => pct >= n && !told.has(n));
      if (hits.length) {
        hits.forEach((n) => told.add(n));
        tell("\u8FD8\u5728\u5B66\u300A" + label + "\u300B\uFF1A" + step + "\uFF08" + pct + "%\uFF09");
        return;
      }
      if (Date.now() - lastTell > 3 * 6e4) tell("\u8FD8\u5728\u5B66\u300A" + label + "\u300B\uFF1A" + step);
    }, () => {
      lost = true;
    });
    if (!done) {
      if (lost) {
        await say(ev, "\u4E3B\u63D2\u4EF6\u91CD\u542F\u8FC7\uFF0C\u8FD9\u6B21\u5B66\u6B4C\u7684\u8BB0\u5F55\u4E22\u4E86\uFF1B\u6B4C\u53EF\u80FD\u5DF2\u7ECF\u5B66\u5B8C\uFF0C\u53BB\u6B4C\u5E93\u770B\u4E00\u773C\uFF0C\u6216\u8005\u518D\u70B9\u4E00\u6B21");
        return;
      }
      lockFail(q);
      await say(ev, "\u5B66\u6B4C\u8D85\u65F6\u4E86\uFF0C\u53EF\u80FD\u5361\u5728\u67D0\u4E00\u6B65\uFF0C\u53BB\u770B\u4E00\u773C\u5B66\u6B4C\u8BBE\u7F6E");
      return;
    }
    if (done.state === "failed") {
      lockFail(q);
      await say(ev, "\u8FD9\u9996\u6CA1\u5B66\u6210\uFF1A" + (done.reason ?? "\u539F\u56E0\u4E0D\u660E"));
      return;
    }
    let file = null;
    try {
      file = await svc.songFile(String(done.id));
    } catch {
      file = null;
    }
    if (!file) {
      await say(ev, "\u5B66\u5B8C\u4E86\u4F46\u627E\u4E0D\u5230\u97F3\u9891\u6587\u4EF6");
      return;
    }
    const songs = await svc.songs().catch(() => []);
    const song = songs.find((s) => String(s.id) === String(done.id));
    await sendSong(ev, file, String(done.id), Number(song?.durationSec ?? 0), String(done.title ?? label));
    cooling.set(q, Date.now());
    failCool.delete(q);
    failTried.delete(q);
  }
  let learning = Promise.resolve();
  let queued = 0;
  function queue(chat, fn) {
    queued++;
    const task = learning.then(fn).catch((err) => log("\u70B9\u6B4C\u51FA\u9519\uFF1A" + err.message)).finally(() => {
      queued--;
      busy.delete(chat);
    });
    learning = task.catch(() => {
    });
    busy.set(chat, task);
  }
  async function onEvent(ev) {
    if (ev?.post_type !== "message") return;
    const group = ev.message_type === "group" ? String(ev.group_id ?? "") : "";
    const user = String(ev.user_id ?? "");
    if (!user || user === "0") return;
    if (group) {
      if (!cfg.allowGroups.includes(group)) return;
    } else if (!cfg.allowPrivate) {
      return;
    }
    if (bot?.selfId && user === bot.selfId) return;
    const text = plainText(ev.message);
    const chat = group || "p:" + user;
    if (!group && /^(唱歌状态|唱歌在线|点歌状态|点歌在线|\/sing状态|\/sing在线|\/singstatus)$/i.test(text.trim().replace(/[\s。.!！?？~～]/g, ""))) {
      await say(ev, statusText());
      return;
    }
    if (busy.has(chat)) {
      if (!parseCommand(text, cfg.prefixes) && !naturalSong(text)) return;
      await say(ev, "\u8FD8\u6709\u4E00\u9996\u5728\u5B66\uFF0C\u7B49\u5B83\u5531\u5B8C");
      return;
    }
    const pick = pending.get(chat);
    if (pick && Date.now() - pick.at < cfg.pickTimeoutMin * 6e4) {
      const n = matchHit(text, pick.hits.length === 0 ? [] : pick.hits);
      if (n !== null) {
        pending.delete(chat);
        if (n === 0) {
          await say(ev, "\u597D\uFF0C\u8FD9\u6B21\u4E0D\u5B66\u4E86");
          return;
        }
        queue(chat, () => learnAndSend(ev, pick.query, pick.hits[n - 1]));
        return;
      }
      if (looksPick(text) && !parseCommand(text, cfg.prefixes)) {
        const names = pick.hits.map((h, i) => i + 1 + ". " + String(h.title ?? "") + "\uFF08" + String(h.author ?? "") + "\uFF09").join("\n");
        await say(ev, "\u8FD9 " + pick.hits.length + " \u4E2A\u91CC\u6CA1\u6709\u4F60\u8BF4\u7684\u90A3\u4E2A\u3002\u56DE\u6570\u5B57\u9009\uFF0C\u6216\u8005\u56DE\u300C\u5531 \u65B0\u6B4C\u540D\u300D\u91CD\u65B0\u70B9\uFF1A\n" + names);
        return;
      }
    }
    if (pick) {
      if (!parseCommand(text, cfg.prefixes) && !naturalSong(text)) return;
      pending.delete(chat);
    }
    const playName = parsePlay(text);
    if (playName) {
      const svc = sing();
      if (!svc) {
        await say(ev, guideInstall());
        return;
      }
      const list2 = await svc.songs().catch(() => []);
      const want = flat(playName);
      const hit = list2.filter((x) => x.kind === "original").find((x) => {
        const t = flat(x.title);
        return !!t && !!want && (t === want || t.length >= 3 && want.includes(t) || want.length >= 3 && t.includes(want));
      });
      if (!hit) {
        await say(ev, "\u6B4C\u5E93\u91CC\u6CA1\u6709\u300A" + playName + "\u300B\u7684\u539F\u66F2\u3002\u60F3\u542C\u7684\u8BDD\u70B9\u4E00\u9996\u300C\u5531 " + playName + "\u300D\uFF0C\u6211\u5B66\u5B8C\u5531\u7ED9\u4F60\u3002");
        return;
      }
      const file = await svc.originalFile(String(hit.id)).catch(() => null);
      if (!file) {
        await say(ev, "\u300A" + hit.title + "\u300B\u7684\u539F\u66F2\u6587\u4EF6\u4E0D\u89C1\u4E86\uFF0C\u518D\u52A0\u4E00\u6B21\u5427");
        return;
      }
      await sendFile(ev, file, hit.title);
      return;
    }
    const q = parseCommand(text, cfg.prefixes) ?? naturalSong(text);
    if (!q) {
      if (wantsSong(text)) await say(ev, "\u60F3\u542C\u54EA\u9996\uFF1F\u76F4\u63A5\u8BF4\u300C\u5531 \u6B4C\u540D\u300D\uFF0C\u6BD4\u5982\u300C\u5531 \u6674\u5929\u300D");
      return;
    }
    if (queued > 0) await say(ev, "\u6392\u4E0A\u961F\u4E86\uFF0C\u524D\u9762\u8FD8\u6709 " + queued + " \u9996\u5728\u5B66\uFF0C\u8F6E\u5230\u6211\u4F1A\u8BF4\u4E00\u58F0");
    queue(chat, () => searchAndAsk(ev, chat, q));
  }
  let startTimer = null;
  function attach(b) {
    mark({ mode: b.kind, detail: b.detail, ws: false, online: false, since: null });
    b.on((ev) => {
      state.lastEvent = Date.now();
      void onEvent(ev).catch((e) => log("\u5904\u7406\u6D88\u606F\u51FA\u9519\uFF1A" + e.message));
    });
    b.start();
    bot = b;
    boot("start: mode=" + b.kind + " " + b.detail);
  }
  function hostTransport() {
    try {
      const h = ctx.get?.("qq-host");
      return h && typeof h.onEvent === "function" ? new HostTransport(h, log) : null;
    } catch {
      return null;
    }
  }
  function start() {
    bot?.stop();
    bot = null;
    if (startTimer) {
      clearTimeout(startTimer);
      startTimer = null;
    }
    if (!cfg.enable) {
      log("\u8BBE\u7F6E\u91CC\u5173\u7740\uFF08enable=false\uFF09\uFF0C\u4E0D\u8FDE QQ");
      return;
    }
    const host = hostTransport();
    if (host) {
      attach(host);
      return;
    }
    startTimer = setTimeout(() => {
      startTimer = null;
      const h = hostTransport();
      if (h) {
        attach(h);
        return;
      }
      if (cfg.mode === "ws-client" && typeof WebSocket !== "function") {
        const why = "\u8FD9\u4E2A Node \u91CC\u6CA1\u6709\u5168\u5C40 WebSocket\uFF0C\u8FDE\u4E0D\u4E0A\u5BF9\u65B9\u7684 WS\uFF08\u9700\u8981 Node 22 \u4EE5\u4E0A\uFF09";
        log(why);
        boot("start failed: " + why);
        return;
      }
      attach(createTransport(cfg, log));
    }, 2e3);
    startTimer.unref?.();
  }
  ctx.effect(() => {
    start();
    return () => {
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      bot?.stop();
      bot = null;
    };
  }, "dsh-xiaoman-sing-qq");
  ctx.effect(() => {
    const first = setTimeout(() => {
      void probe();
    }, 1500);
    const timer = setInterval(() => {
      void probe();
    }, 3e4);
    saveStatus();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, "dsh-xiaoman-sing-qq: keep the qq status fresh");
  ctx.effect(() => {
    const conn = ctx.connection;
    if (!conn) return () => {
    };
    return conn.fetch.register({
      path: "/api/dsh-xiaoman-sing-qq/status",
      methods: ["GET"],
      requestBody: "buffered",
      fetch: () => new Response(
        JSON.stringify({ ...state, enable: cfg.enable, wsUrl: cfg.wsUrl, main: sing() !== null, at: (/* @__PURE__ */ new Date()).toISOString() }, null, 2),
        { headers: { "content-type": "application/json; charset=utf-8" } }
      )
    });
  }, "dsh-xiaoman-sing-qq: GET /status");
  ctx.effect(() => {
    const conn = ctx.connection;
    if (!conn?.fetch) return () => {
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
    const view = () => {
      const s = load();
      return { allowGroups: s.allowGroups, allowPrivate: s.allowPrivate, sendAs: s.sendAs };
    };
    const denied = (req) => {
      try {
        const r = conn.requestRejection?.(req);
        if (typeof r === "number") return r;
        if (typeof conn.admit === "function") {
          const a = conn.admit(req);
          if (a && typeof a.rejection === "number") return a.rejection;
        }
      } catch {
        return 403;
      }
      return void 0;
    };
    return conn.fetch.register({
      path: "/api/dsh-xiaoman-sing-qq/settings",
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        const no = denied(request);
        if (no) return json({ ok: false, error: "unauthorized" }, no);
        if (request.method === "GET") return json(view());
        let body = {};
        try {
          body = await request.json();
        } catch {
        }
        const cur = load();
        const groups = Array.isArray(body.allowGroups) ? body.allowGroups.map((x) => String(x).trim()).filter((x) => /^\d{5,12}$/.test(x)) : cur.allowGroups;
        const priv = typeof body.allowPrivate === "boolean" ? body.allowPrivate : cur.allowPrivate;
        const sendAs = body.sendAs === "record" || body.sendAs === "file" || body.sendAs === "auto" ? body.sendAs : cur.sendAs;
        save(normalize({ ...cur, allowGroups: groups, allowPrivate: priv, sendAs }));
        return json({ ok: true, settings: view() });
      }
    });
  }, "dsh-xiaoman-sing-qq: GET/POST /settings");
  log("\u52A0\u8F7D\u597D\u4E86\uFF0CQQ \u901A\u9053 mode=" + cfg.mode + " \u2192 " + (cfg.mode === "ws-server" ? "ws://" + cfg.listenHost + ":" + cfg.listenPort + "/" : cfg.mode === "http" ? "http://" + cfg.listenHost + ":" + cfg.listenPort + "/" : cfg.wsUrl));
}
export {
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
