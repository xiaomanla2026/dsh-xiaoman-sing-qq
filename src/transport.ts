/**
 * QQ 通道层：三种接法，按对方 QQ 插件支持的那一种选。
 *   ws-client  我们当客户端，连对方的 OneBot WS 服务（NapCat 的 websocketServers、go-cqhttp 正向 WS）
 *   ws-server  我们当服务端，等对方的「反向 WS / websocketClients」连进来（用户最省事，不用改我们的地址）
 *   http       对方只会把事件 POST 过来，我们就用它的 HTTP API 回发（go-cqhttp 的 HTTP 上报、一些框架只有这个）
 *
 * 不引第三方包：ws 服务端是手写的最小实现（只处理文本帧 + ping/close），够 OneBot 11 用。
 * 三种接法向上暴露同一套接口，index.ts 不关心底下是哪种。
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

export type Ev = Record<string, any>;

interface Waiter {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface Transport {
  /** 给状态页看：ws-client / ws-server / http */
  readonly kind: string;
  /** 机器人的 QQ 号（收到第一个事件后才知道，或从反向 WS 的 X-Self-ID 里读） */
  readonly selfId: string;
  readonly connected: boolean;
  /** 一句人话：现在在哪等、往哪发 */
  readonly detail: string;
  on(fn: (ev: Ev) => void): void;
  start(): void;
  stop(): void;
  call(action: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  sendGroup(groupId: string, message: unknown[]): Promise<any>;
  sendPrivate(userId: string, message: unknown[]): Promise<any>;
}

abstract class Base implements Transport {
  abstract readonly kind: string;
  protected self = '';
  protected stopped = false;
  private seq = 1;
  private readonly waiting = new Map<number, Waiter>();
  private readonly handlers = new Set<(ev: Ev) => void>();

  constructor(protected readonly log: (s: string) => void) {}

  get selfId(): string {
    return this.self;
  }

  abstract get connected(): boolean;
  abstract get detail(): string;
  abstract start(): void;

  stop(): void {
    this.stopped = true;
    this.failAll('连接已关闭');
  }

  on(fn: (ev: Ev) => void): void {
    this.handlers.add(fn);
  }

  abstract call(action: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;

  sendGroup(groupId: string, message: unknown[]): Promise<any> {
    return this.call('send_group_msg', { group_id: Number(groupId), message });
  }

  sendPrivate(userId: string, message: unknown[]): Promise<any> {
    return this.call('send_private_msg', { user_id: Number(userId), message });
  }

  /** 排一个等回执的坑：返回 echo 和等它的 promise */
  protected expect(action: string, timeoutMs: number): { echo: number; promise: Promise<any> } {
    const echo = this.seq++;
    const promise = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(echo);
        reject(new Error('等 ' + action + ' 回执超时'));
      }, timeoutMs);
      this.waiting.set(echo, { resolve, reject, timer });
    });
    return { echo, promise };
  }

  protected giveUp(echo: number, err: Error): void {
    const w = this.waiting.get(echo);
    if (!w) return;
    this.waiting.delete(echo);
    clearTimeout(w.timer);
    w.reject(err);
  }

  protected failAll(reason: string): void {
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    this.waiting.clear();
  }

  /** 收一条原始 JSON（WS 文本或 HTTP 事件体）：先认回执，再当事件往上抛 */
  protected feed(raw: string | Ev): void {
    let data: any = raw;
    if (typeof raw === 'string') {
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!data || typeof data !== 'object') return;
    if (data.echo !== undefined && data.echo !== null) {
      const echo = Number(data.echo);
      const w = this.waiting.get(echo);
      if (w) {
        this.waiting.delete(echo);
        clearTimeout(w.timer);
        if (data.status === 'ok' || data.retcode === 0) w.resolve(data.data);
        else w.reject(new Error(String(data?.wording ?? data?.message ?? 'OneBot 调用失败')));
        return;
      }
    }
    if (data.self_id) this.self = String(data.self_id);
    for (const fn of this.handlers) {
      try {
        fn(data as Ev);
      } catch (err) {
        this.log('处理事件出错：' + (err as Error).message);
      }
    }
  }
}

/** 主动连对方：NapCat 的 websocketServers、go-cqhttp 的正向 WS 都走这条 */
export class WsClient extends Base {
  readonly kind = 'ws-client';
  private ws: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly url: string,
    private readonly token: string,
    log: (s: string) => void,
  ) {
    super(log);
  }

  get connected(): boolean {
    return this.ws?.readyState === 1;
  }

  get detail(): string {
    return this.url;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    super.stop();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    try {
      this.ws?.close();
    } catch {
      /* 已经关了 */
    }
    this.ws = null;
  }

  private open(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      // 全局 WebSocket 只认 URL + protocols，塞不了自定义头；token 走查询参数（NapCat / Lagrange 都认这个）
      ws = new WebSocket(this.token ? withToken(this.url, this.token) : this.url);
    } catch (err) {
      this.log('连不上 ' + this.url + '：' + (err as Error).message);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => this.log('已连上 ' + this.url);
    ws.onmessage = (event) => this.feed(String((event as MessageEvent).data ?? ''));
    ws.onerror = () => this.log('连接出错（对方没开？地址或 token 不对？）');
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.stopped) this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open();
    }, 3000);
  }

  call(action: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<any> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('还没连上 QQ'));
    const { echo, promise } = this.expect(action, timeoutMs);
    try {
      ws.send(JSON.stringify({ action, params, echo }));
    } catch (err) {
      this.giveUp(echo, err as Error);
    }
    return promise;
  }
}

interface Peer {
  socket: Duplex;
  openedAt: number;
  lastEvent: number;
  buf: Buffer;
  frag: Buffer[];
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function withToken(raw: string, token: string): string {
  try {
    const u = new URL(raw);
    if (!u.searchParams.has('access_token')) u.searchParams.set('access_token', token);
    return u.toString();
  } catch {
    return raw;
  }
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let head: Buffer;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** 从缓冲区里切一帧出来；不够一帧就返回 null，留着等下一块数据 */
function readFrame(peer: Peer): { fin: boolean; opcode: number; payload: Buffer } | null {
  const b = peer.buf;
  if (b.length < 2) return null;
  const fin = (b[0] & 0x80) !== 0;
  const opcode = b[0] & 0x0f;
  const masked = (b[1] & 0x80) !== 0;
  let len = b[1] & 0x7f;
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

/** 让对方的 QQ 插件连我们：NapCat / Lagrange 的「反向 WebSocket」填这个地址就行 */
export class WsServer extends Base {
  readonly kind = 'ws-server';
  private server: Server | null = null;
  private readonly peers = new Map<Duplex, Peer>();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly token: string,
    log: (s: string) => void,
  ) {
    super(log);
  }

  get connected(): boolean {
    for (const p of this.peers.values()) if (!p.socket.destroyed) return true;
    return false;
  }

  get detail(): string {
    return 'ws://' + this.host + ':' + this.port + '/' + (this.token ? '?access_token=***' : '');
  }

  start(): void {
    if (this.server) return;
    if (!this.token) {
      this.log('ws-server 没配 access_token，拒绝监听（谁都能连进来伪造消息）。在「QQ 通道」里填一个访问口令再来');
      return;
    }
    this.stopped = false;
    const srv = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('这里只收 WebSocket');
    });
    srv.on('upgrade', (req, socket) => this.upgrade(req, socket));
    srv.on('error', (err) => this.log('监听 ' + this.host + ':' + this.port + ' 失败：' + err.message));
    srv.listen(this.port, this.host, () => this.log('等 QQ 连进来：ws://' + this.host + ':' + this.port + '/'));
    this.server = srv;
  }

  stop(): void {
    super.stop();
    for (const p of this.peers.values()) {
      try {
        p.socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      } catch {
        /* 已经断了 */
      }
      try {
        p.socket.destroy();
      } catch {
        /* 已经断了 */
      }
    }
    this.peers.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      try {
        srv.close();
      } catch {
        /* 已经关了 */
      }
    }
  }

  private authOk(req: IncomingMessage): boolean {
    // fail closed：没配 token 就一律拒绝（纵深防御，start() 里也已经拒绝监听）
    if (!this.token) return false;
    const h = String(req.headers['authorization'] ?? '');
    if (h === 'Bearer ' + this.token || h === 'Token ' + this.token) return true;
    try {
      const u = new URL(req.url ?? '/', 'http://placeholder');
      return u.searchParams.get('access_token') === this.token;
    } catch {
      return false;
    }
  }

  private upgrade(req: IncomingMessage, socket: Duplex): void {
    if (!this.authOk(req)) {
      try {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
      } catch {
        /* 已经断了 */
      }
      this.log('有个连接被拒：token 不对');
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n',
    );
    const peer: Peer = { socket, openedAt: Date.now(), lastEvent: 0, buf: Buffer.alloc(0), frag: [] };
    this.peers.set(socket, peer);
    socket.on('data', (chunk: Buffer) => this.onData(peer, chunk));
    socket.on('error', () => {
      /* 对端断了 */
    });
    socket.on('close', () => {
      this.peers.delete(socket);
      this.log('QQ 那条连接断了');
    });
    this.log('QQ 连进来了（' + String(req.headers['x-self-id'] ?? '等第一个事件认账号') + '）');
  }

  private onData(peer: Peer, chunk: Buffer): void {
    peer.buf = Buffer.concat([peer.buf, chunk]);
    for (;;) {
      const frame = readFrame(peer);
      if (!frame) break;
      if (frame.opcode === 0x9) {
        try {
          peer.socket.write(encodeFrame(0xa, frame.payload));
        } catch {
          /* 已经断了 */
        }
        continue;
      }
      if (frame.opcode === 0x8) {
        this.peers.delete(peer.socket);
        try {
          peer.socket.destroy();
        } catch {
          /* 已经断了 */
        }
        return;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x1) peer.frag = [frame.payload];
      else if (frame.opcode === 0x0) peer.frag.push(frame.payload);
      else continue;
      if (!frame.fin) continue;
      const text = Buffer.concat(peer.frag).toString('utf8');
      peer.frag = [];
      peer.lastEvent = Date.now();
      this.feed(text);
    }
  }

  /** 回消息发给「最近说过话」的那条连接，没有就挑一条开着的 */
  private active(): Peer | null {
    let best: Peer | null = null;
    for (const p of this.peers.values()) {
      if (p.socket.destroyed) continue;
      if (!best || p.lastEvent > best.lastEvent) best = p;
    }
    return best;
  }

  call(action: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<any> {
    const peer = this.active();
    if (!peer) return Promise.reject(new Error('还没有 QQ 连进来'));
    const { echo, promise } = this.expect(action, timeoutMs);
    try {
      peer.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify({ action, params, echo }))));
    } catch (err) {
      this.giveUp(echo, err as Error);
    }
    return promise;
  }
}

/** 收 HTTP 上报、用 HTTP API 回发：只有 HTTP 模式的 QQ 框架也能接 */
export class HttpReport extends Base {
  readonly kind = 'http';
  private server: Server | null = null;
  private lastSeen = 0;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly apiUrl: string,
    private readonly token: string,
    log: (s: string) => void,
  ) {
    super(log);
  }

  get connected(): boolean {
    return Date.now() - this.lastSeen < 90_000;
  }

  get detail(): string {
    return 'POST http://' + this.host + ':' + this.port + '/ → ' + this.apiUrl;
  }

  start(): void {
    if (this.server) return;
    this.stopped = false;
    const srv = createServer((req, res) => {
      void this.handle(req, res);
    });
    srv.on('error', (err) => this.log('监听 ' + this.host + ':' + this.port + ' 失败：' + err.message));
    srv.listen(this.port, this.host, () => this.log('等 QQ 把事件 POST 过来：http://' + this.host + ':' + this.port + '/'));
    this.server = srv;
  }

  stop(): void {
    super.stop();
    const srv = this.server;
    this.server = null;
    if (srv) {
      try {
        srv.close();
      } catch {
        /* 已经关了 */
      }
    }
  }

  /** 入站事件验签：只认 Bearer / Token 头或 ?access_token=，没配 token 一律拒收 */
  private authOk(req: IncomingMessage): boolean {
    if (!this.token) return false;
    const h = String(req.headers['authorization'] ?? '');
    if (h === 'Bearer ' + this.token || h === 'Token ' + this.token) return true;
    try { return new URL(req.url ?? '/', 'http://placeholder').searchParams.get('access_token') === this.token } catch { return false }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    if (!this.authOk(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('unauthorized');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > 4 * 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(buf);
    }
    const selfId = String(req.headers['x-self-id'] ?? '');
    if (selfId) this.self = selfId;
    this.lastSeen = Date.now();
    this.feed(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(204);
    res.end();
  }

  async call(action: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<any> {
    const url = this.apiUrl.replace(/\/+$/, '') + '/' + action;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = 'Bearer ' + this.token;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(action + ' 回的不是 JSON：' + text.slice(0, 120));
    }
    if (data?.retcode !== 0 && data?.status !== 'ok') {
      throw new Error(String(data?.wording ?? data?.message ?? 'OneBot 调用失败'));
    }
    return data?.data ?? data;
  }
}

/**
 * 挂在宿主 QQ 插件上（宿主实现了 qq-host 服务：onEvent / sendPrivate / sendGroup / online）。
 * 这是首选接法：我们不登录 QQ、不连 NapCat，消息由宿主转过来，发消息也借宿主的手。
 */
export class HostTransport implements Transport {
  readonly kind = 'host';
  private readonly handlers = new Set<(ev: Ev) => void>();
  private off: (() => void) | null = null;

  constructor(private readonly host: any, private readonly log: (s: string) => void) {}

  get selfId(): string {
    return String(this.host?.selfId ?? '');
  }

  get connected(): boolean {
    return Boolean(this.host?.online);
  }

  get detail(): string {
    if (!this.connected) return '挂在宿主 QQ 插件上（宿主还没登录）';
    const who = this.host?.nick || this.host?.selfId;
    return '挂在宿主 QQ 插件上' + (who ? '（' + who + '）' : '（在线）');
  }

  on(fn: (ev: Ev) => void): void {
    this.handlers.add(fn);
  }

  start(): void {
    if (this.off) return;
    const sub = this.host?.onEvent;
    if (typeof sub !== 'function') {
      this.log('宿主没提供 onEvent，收不到消息');
      return;
    }
    const off = sub.call(this.host, (ev: Ev) => {
      for (const fn of this.handlers) {
        try {
          fn(ev);
        } catch (e) {
          this.log('事件处理出错：' + (e instanceof Error ? e.message : String(e)));
        }
      }
    });
    this.off = typeof off === 'function' ? off : () => {};
    this.log('接上宿主 QQ 插件了，不再自己连 NapCat');
  }

  stop(): void {
    this.off?.();
    this.off = null;
  }

  async call(action: string, params: Record<string, unknown> = {}): Promise<any> {
    const h = this.host;
    if (!h) throw new Error('宿主 QQ 插件不见了');
    if (action === 'send_private_msg') return h.sendPrivate(params.user_id, params.message);
    if (action === 'send_group_msg') return h.sendGroup(params.group_id, params.message);
    if (action === 'get_login_info') return { user_id: Number(h.selfId || 0), nickname: h.nick || '' };
    if (action === 'get_status') return { online: Boolean(h.online), good: Boolean(h.online) };
    throw new Error('宿主 QQ 插件不支持 ' + action);
  }

  sendGroup(groupId: string, message: unknown[]): Promise<any> {
    return this.call('send_group_msg', { group_id: Number(groupId), message });
  }

  sendPrivate(userId: string, message: unknown[]): Promise<any> {
    return this.call('send_private_msg', { user_id: Number(userId), message });
  }
}

export interface TransportConfig {
  mode: 'ws-client' | 'ws-server' | 'http';
  wsUrl: string;
  token: string;
  listenHost: string;
  listenPort: number;
  apiUrl: string;
}

export function createTransport(cfg: TransportConfig, log: (s: string) => void): Transport {
  if (cfg.mode === 'ws-server') return new WsServer(cfg.listenHost, cfg.listenPort, cfg.token, log);
  if (cfg.mode === 'http') return new HttpReport(cfg.listenHost, cfg.listenPort, cfg.apiUrl, cfg.token, log);
  return new WsClient(cfg.wsUrl, cfg.token, log);
}
