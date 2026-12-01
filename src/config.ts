/**
 * 插件设置：存在 <DSH_HOME>/dsh-xiaoman-sing-qq/settings.json。
 * 改完这个 json 要重启 DSH 生效（README 里有示例）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface QqSettings {
  /** 关掉就不连 QQ */
  enable: boolean;
  /** 怎么连对方的 QQ 插件：ws-client 我们连它 / ws-server 它连我们 / http 它把事件 POST 过来 */
  mode: 'ws-client' | 'ws-server' | 'http';
  /** mode=ws-client 用：OneBot 11 的 WebSocket 地址（NapCat 的 ws 服务），不是 DSH 的网址 */
  wsUrl: string;
  /** 对方配的 access token；没配就留空。三种接法都用它 */
  token: string;
  /** mode=ws-server / http 时我们监听在哪：只写 127.0.0.1，别开公网 */
  listenHost: string;
  /** 我们监听的端口：反向 WS 就让对方连 ws://127.0.0.1:<这个端口>/ */
  listenPort: number;
  /** mode=http 时回发消息用的 API 地址（go-cqhttp 默认 http://127.0.0.1:3000） */
  apiUrl: string;
  /** 指令前缀，命中任意一个就当成点歌 */
  prefixes: string[];
  /** 只在这些群里响应；空 = 所有群 */
  allowGroups: string[];
  /** 私聊也能点 */
  allowPrivate: boolean;
  /** auto = 短的直接发语音、长的切段发语音；record = 一律切段发语音；file = 一律发整首文件 */
  sendAs: 'auto' | 'record' | 'file';
  /** 单条语音最长多少秒（QQ 语音上限大约 60 秒） */
  maxRecordSec: number;
  /** 超过 maxRecordSec 时切成多条语音，而不是压成一个文件 */
  splitRecord: boolean;
  /** 最多切几段，超过就改发整首文件，免得刷屏 */
  maxParts: number;
  /** 搜到几个版本以上就让人选 */
  candidateCount: number;
  /** 待选多久作废（分钟） */
  pickTimeoutMin: number;
  /** 同一首歌的冷却分钟，防止一群人连着点同一首 */
  cooldownMin: number;
  /** 回复时 @ 点歌的人 */
  atSender: boolean;
  /** ffmpeg 路径；空 = 用 PATH 里的 ffmpeg */
  ffmpegPath: string;
  /** 本地音源目录（成品歌、无损库）：点歌先在这里找，找不到再上 B 站搜；空 = 不找本地 */
  localDirs: string[];
}

export const DEFAULTS: QqSettings = {
  enable: true,
  mode: 'ws-client',
  wsUrl: 'ws://127.0.0.1:12551',
  token: '',
  listenHost: '127.0.0.1',
  listenPort: 12554,
  apiUrl: 'http://127.0.0.1:3000',
  prefixes: ['唱', '点歌', '翻唱'],
  allowGroups: [],
  allowPrivate: false,
  sendAs: 'auto',
  maxRecordSec: 50,
  splitRecord: true,
  maxParts: 12,
  candidateCount: 4,
  pickTimeoutMin: 10,
  cooldownMin: 30,
  atSender: true,
  ffmpegPath: '',
  localDirs: [],
};

export const dataDir =
  process.env.DSH_XIAOMAN_SING_QQ_HOME ??
  join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-xiaoman-sing-qq');
export const settingsFile = join(dataDir, 'settings.json');

const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const num = (v: unknown, d: number, min: number, max: number) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d;
};
const list = (v: unknown, d: string[]) =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : d;

export function normalize(raw: any): QqSettings {
  const sendAs = raw?.sendAs;
  const mode = raw?.mode === 'ws-server' || raw?.mode === 'http' ? raw.mode : DEFAULTS.mode;
  return {
    enable: bool(raw?.enable, DEFAULTS.enable),
    mode,
    wsUrl: str(raw?.wsUrl, DEFAULTS.wsUrl),
    token: typeof raw?.token === 'string' ? raw.token.trim() : DEFAULTS.token,
    listenHost: str(raw?.listenHost, DEFAULTS.listenHost),
    listenPort: num(raw?.listenPort, DEFAULTS.listenPort, 1, 65535),
    apiUrl: str(raw?.apiUrl, DEFAULTS.apiUrl),
    prefixes: list(raw?.prefixes, DEFAULTS.prefixes).map((p) => p.slice(0, 8)),
    allowGroups: list(raw?.allowGroups, DEFAULTS.allowGroups),
    allowPrivate: bool(raw?.allowPrivate, DEFAULTS.allowPrivate),
    sendAs: sendAs === 'record' || sendAs === 'file' ? sendAs : DEFAULTS.sendAs,
    maxRecordSec: num(raw?.maxRecordSec, DEFAULTS.maxRecordSec, 10, 59),
    splitRecord: bool(raw?.splitRecord, DEFAULTS.splitRecord),
    maxParts: num(raw?.maxParts, DEFAULTS.maxParts, 2, 30),
    candidateCount: num(raw?.candidateCount, DEFAULTS.candidateCount, 2, 8),
    pickTimeoutMin: num(raw?.pickTimeoutMin, DEFAULTS.pickTimeoutMin, 1, 60),
    cooldownMin: num(raw?.cooldownMin, DEFAULTS.cooldownMin, 0, 720),
    atSender: bool(raw?.atSender, DEFAULTS.atSender),
    ffmpegPath: typeof raw?.ffmpegPath === 'string' ? raw.ffmpegPath.trim() : DEFAULTS.ffmpegPath,
    localDirs: list(raw?.localDirs, DEFAULTS.localDirs),
  };
}

export function load(): QqSettings {
  try {
    return normalize(JSON.parse(readFileSync(settingsFile, 'utf8')));
  } catch {
    return { ...DEFAULTS };
  }
}

export function save(s: QqSettings): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n', 'utf8');
}
