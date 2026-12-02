/**
 * 在 QQ 里点歌：收到「唱晴天」→ 搜出几个版本让人选 → 选好再学 → 学完切成短语音发回。
 * QQ 这一层只管搬运；分离、换声、修音全在 dsh-xiaoman-sing 里，两边靠进程内服务通信。
 */
import { createTransport, HostTransport, type Transport } from './transport';
import { dataDir, load, normalize, save, type QqSettings } from './config';
import { plainText, parseCommand, parsePlay, naturalSong, wantsSong } from './commands';
import { splitFromCue } from './cue';
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { spawn } from 'node:child_process';

/** 每次加载都往 dataDir/boot.log 写一行：插件到底有没有被 DSH 载进来，一眼就能看出来。 */
const bootDir = process.env.DSH_XIAOMAN_SING_QQ_HOME
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-xiaoman-sing-qq');
const bootFile = join(bootDir, 'boot.log');
function boot(msg: string): void {
  try {
    mkdirSync(bootDir, { recursive: true });
    appendFileSync(bootFile, new Date().toISOString() + ' ' + msg + '\n');
  } catch {
    /* 写不进去就算了，不影响点歌 */
  }
}

export const name = 'dsh-xiaoman-sing-qq';
/** 要一条自己的 HTTP 路由，让 QQ 到底在不在线能被浏览器直接看到 */
export const inject = ['connection'];

interface VideoHit { bvid?: string; title?: string; author?: string; duration?: number }
interface Job { id: string; title: string; state: string; reason?: string; progress?: number; label?: string }
interface SongSummary { id: string; title: string; artist?: string; who?: string; durationSec: number; kind?: 'cover' | 'original' }

interface SingService {
  ready?: Promise<void>;
  search(query: string): Promise<VideoHit[] | null>;
  learn(req: Record<string, unknown>): Promise<Job>;
  jobs(): Promise<{ jobs: Job[]; missing: string | null }>;
  songs(): Promise<SongSummary[]>;
  songFile(id: string): Promise<string | null>;
  originalFile(id: string): Promise<string | null>;
}

interface Route {
  path: string;
  methods: string[];
  requestBody: 'buffered';
  fetch: (request: Request) => Response | Promise<Response>;
}

interface HostContext {
  effect(fn: () => () => void, label?: string): unknown;
  get(name: string): unknown;
  provide?(name: string, value: unknown): unknown;
  connection?: { fetch: { register(route: Route): () => void } };
}

/** 搜出多个版本后，在这个聊天里等对方回数字 */
interface Pending { hits: VideoHit[]; query: string; at: number }

/** 标题里至少要有歌名里连续两个字，才算搜到的是同一首 */
function similar(query: string, title: string): boolean {
  const q = query.replace(/\s/g, '');
  const t = title.replace(/\s/g, '');
  if (q.length < 2) return true;
  for (let i = 0; i + 2 <= q.length; i++) if (t.includes(q.slice(i, i + 2))) return true;
  return false;
}

const flat = (s: string) => s.replace(/\s/g, '').toLowerCase();
const AUDIO = /\.(flac|wav|mp3|m4a|ogg|aac|ape)$/i;

/** 在本地曲库里找这首歌的音源：文件名像歌名就算，最多往下翻四层专辑文件夹；找不到返回 null */
function localAudio(dirs: string[], want: string, depth = 0): string | null {
  const q = flat(want);
  if (!q || !dirs.length) return null;
  const found: string[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;                       // 目录不在就算了，点歌照常走 B 站
    }
    for (const name of names) {
      const p = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(p).isDirectory();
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
      if (!AUDIO.test(name)) continue;
      const stem = flat(name.replace(/\.[^.]+$/, ''));
      if (stem === q || stem.includes(q) || q.includes(stem)) found.push(p);
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => basename(a).length - basename(b).length);   // 名字最短的最像纯歌名
  return found[0];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fileUri = (p: string) => 'file:///' + p.replace(/\\/g, '/');
const badName = /[\\/:*?"<>|]/g;

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '?';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

const CN: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** '2' / '第2个' / '第二个' → 2；'0' / '算了' → 0；不是选择返回 null */
function pickIndex(text: string, count: number): number | null {
  const t = text.replace(/\s/g, '').replace(/[。.!！?？~～]/g, '');
  if (!t) return null;
  if (t === '0' || t === '算了' || t === '都不' || t === '都不要' || t === '取消') return 0;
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

/** 待选期间这句像不像在挑版本（不是随便闲聊）：「原唱吴青峰那版」「应该是2」「要这个」 */
function looksPick(raw: string): boolean {
  const t = raw.replace(/\s/g, '');
  if (!t) return false;
  if (/[0-9一二三四五六七八九十]/.test(t) && t.length <= 12) return true;
  return /原唱|原版|纯享|无损|那版|这个|这首|第|应该|翻唱|选|哪个|要买|要林/.test(t);
}

/**
 * 一句话挑候选：先认纯序号，再按作者/标题的词去命中。
 * 「原唱 吴青峰 那版」→ 命中作者里有「吴青峰」的那条；命中不了返回 null，让调用方提示重选。
 */
function matchHit(text: string, hits: VideoHit[]): number | null {
  const n = pickIndex(text, hits.length);
  if (n !== null) return n;
  const raw = text.replace(/\s/g, '').replace(/[。.!！?？~～]/g, '');
  if (!raw) return null;
  const wantOriginal = /原唱|原版|纯享|无损/.test(raw);
  let best = -1;
  let bestScore = 0;
  hits.forEach((h, i) => {
    const title = String(h.title ?? '').replace(/\s/g, '');
    const author = String(h.author ?? '').replace(/\s/g, '');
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
    if (score > bestScore) { bestScore = score; best = i; }
  });
  if (best >= 0 && bestScore >= 3) return best + 1;
  return null;
}

export function apply(ctx: HostContext): void {
  const cfg: QqSettings = load();
  const busy = new Map<string, Promise<void>>();
  const cooling = new Map<string, number>();
  const pending = new Map<string, Pending>();
  const failCool = new Map<string, number>();
  /** 冷却期内已经重试过几次：0/1 = 还能再试一次，2 = 锁到冷却过期 */
  const failTried = new Map<string, number>();
  // 把「这个聊天正在等选版本」暴露给宿主 QQ 插件：它据此决定这句话交给点歌还是当普通聊天
  try {
    ctx.provide?.('dsh-xiaoman-sing-qq', {
      pending: (chat: string) => pending.has(chat),
      busy: (chat: string) => busy.has(chat),
    });
  } catch {
    /* 不支持 provide 的宿主就算了，点歌照常 */
  }
  const log = (s: string) => console.log('[dsh-xiaoman-sing-qq] ' + s);
  let bot: Transport | null = null;

  boot('apply: enable=' + cfg.enable + ' mode=' + cfg.mode + ' wsUrl=' + cfg.wsUrl + ' listen=' + cfg.listenHost + ':' + cfg.listenPort + ' WebSocket=' + typeof WebSocket + ' ffmpeg=' + (cfg.ffmpegPath || '(PATH)'));

  /**
   * QQ 通道的三档状态：ws 没连上 / ws 连上了但账号没登录 / 账号真在线。
   * 连上 ws 不等于能收消息——NapCat 在跑、QQ 账号掉线时 ws 照样通，光看连接会骗人，
   * 所以每次都要问 NapCat 一句「你是谁」（get_login_info），回得上来才算真在线。
   * 状态写进 <dataDir>/status.json，也能从 GET /api/dsh-xiaoman-sing-qq/status 直接看（token 不进响应）。
   */
  const state = {
    mode: '' as string,
    detail: '' as string,
    ws: false,
    online: false,
    selfId: '',
    nick: '',
    since: null as number | null,
    lastEvent: null as number | null,
    checkedAt: null as number | null,
    error: '',
    hint: '',
  };
  const statusFile = join(dataDir, 'status.json');

  function saveStatus(): void {
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(statusFile, JSON.stringify({ ...state, enable: cfg.enable, wsUrl: cfg.wsUrl }, null, 2) + '\n', 'utf8');
    } catch {
      /* 写不进去也不影响点歌 */
    }
  }

  function hintOf(): string {
    if (!cfg.enable) return '设置里关着（enable=false），不连 QQ';
    if (!state.ws) {
      if (cfg.mode === 'ws-server') return '还没有 QQ 连进来：让对方填 ws://' + cfg.listenHost + ':' + cfg.listenPort + '/ 并带上同一个 token';
      if (cfg.mode === 'http') return '还没收到 QQ 的事件：让对方把上报地址填 http://' + cfg.listenHost + ':' + cfg.listenPort + '/';
      return '连不上 QQ：对方没开，或者 wsUrl / token 不对';
    }
    if (!state.online) return 'NapCat 在跑、ws 也连着，但账号没登录——要重新扫码（NapCat 的 cache/qrcode.png）';
    return '';
  }

  /** 状态变了才写 boot.log，免得刷屏；status.json 每次都写，随时能看最新 */
  function mark(patch: Record<string, unknown>): void {
    const before = state.ws + '|' + state.online;
    Object.assign(state, patch);
    state.hint = hintOf();
    saveStatus();
    if (before !== state.ws + '|' + state.online) {
      boot('status: ws=' + state.ws + ' online=' + state.online
        + (state.selfId ? ' self=' + state.selfId : '')
        + (state.error ? ' err=' + state.error.slice(0, 120) : ''));
    }
  }

  /** 问 NapCat「你是谁」：回得上来才是真在线，超时或报错就是账号没登录 */
  async function probe(): Promise<void> {
    if (!bot || !bot.connected) {
      if (state.ws || state.online) mark({ ws: false, online: false, since: null });
      return;
    }
    if (!state.ws) mark({ ws: true, since: Date.now() });
    try {
      // get_login_info 在账号掉线时仍会把上次登录的账号吐出来（NapCat 的缓存），光靠它必然假阳性；
      // 真在线与否只有 get_status.online 说了算。
      const st = await bot.call('get_status', {}, 8000);
      if (st?.online !== true) {
        mark({ online: false, checkedAt: Date.now(), error: '账号未登录（get_status.online=false），要扫码', selfId: bot.selfId || state.selfId });
        return;
      }
      const info = await bot.call('get_login_info', {}, 8000);
      mark({
        online: true,
        selfId: String(info?.user_id ?? bot.selfId ?? state.selfId),
        nick: String(info?.nickname ?? state.nick ?? ''),
        checkedAt: Date.now(),
        error: '',
      });
    } catch (err) {
      mark({ online: false, checkedAt: Date.now(), error: (err as Error).message, selfId: bot.selfId || state.selfId });
    }
  }

  /** QQ 里问「状态」时回的一句话 */
  function statusText(): string {
    if (!state.ws) return state.hint || '连不上 QQ';
    if (!state.online) return 'NapCat 连着，但账号没登录：' + (state.error || '要在 NapCat 重新扫码');
    const since = state.since ? '，已连 ' + Math.max(1, Math.round((Date.now() - state.since) / 60000)) + ' 分钟' : '';
    const last = state.lastEvent ? '，最近一次收到消息 ' + Math.max(0, Math.round((Date.now() - state.lastEvent) / 60000)) + ' 分钟前' : '';
    return '在线：' + (state.nick || '未知') + '（' + state.selfId + '）' + since + last
      + (state.mode ? '，接法 ' + state.mode : '') + (singSeen ? '' : '、唱歌插件没找到');
  }

  const SING_REPO = 'https://github.com/xiaomanla2026/dsh-xiaoman-sing';
  /** 主插件在不在：记下来给 /status 和引导文案用 */
  let singSeen = false;
  const sing = (): SingService | null => {
    try {
      const svc = (ctx.get('dsh-xiaoman-sing') as SingService) ?? null;
      singSeen = !!svc;
      return svc;
    } catch {
      singSeen = false;
      return null;
    }
  };
  /** 只装了 QQ 点歌、没装唱歌插件时：告诉他缺的是哪个、去哪装（光说「没在跑」等于没说） */
  function guideInstall(): string {
    return '还缺唱歌插件（dsh-xiaoman-sing，真正干活的那个）。\n'
      + '装它：' + SING_REPO + ' —— 照它的 INSTALL.md 走完，点歌就能用，不用改这里的设置。';
  }

  async function send(ev: any, message: unknown[]): Promise<void> {
    if (!bot) return;
    if (ev.message_type === 'group') await bot.sendGroup(String(ev.group_id), message);
    else await bot.sendPrivate(String(ev.user_id), message);
  }

  function atSeg(ev: any): unknown[] {
    return cfg.atSender && ev.message_type === 'group'
      ? [{ type: 'at', data: { qq: String(ev.user_id) } }]
      : [];
  }

  async function say(ev: any, text: string): Promise<void> {
    try {
      await send(ev, [...atSeg(ev), { type: 'text', data: { text: ' ' + text } }]);
    } catch (err) {
      log('回复失败：' + (err as Error).message);
    }
  }

  async function sendFile(ev: any, file: string, title: string): Promise<void> {
    const seg = { type: 'file', data: { file: fileUri(file), name: String(title).replace(badName, '_').slice(0, 40) + '.mp3' } };
    try {
      await send(ev, [...atSeg(ev), seg]);
    } catch (err) {
      log('发文件失败：' + (err as Error).message);
      await say(ev, '唱好了，但发不出去：' + (err as Error).message);
    }
  }

  async function sendRecord(ev: any, file: string, withAt: boolean): Promise<void> {
    const seg = { type: 'record', data: { file: fileUri(file) } };
    await send(ev, [...(withAt ? atSeg(ev) : []), seg]);
  }

  function run(cmd: string, args: string[], timeoutMs = 180_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const p = spawn(cmd, args, { windowsHide: true });
      let err = '';
      p.stderr?.on('data', (d) => {
        err += String(d);
        if (err.length > 8000) err = err.slice(-8000);
      });
      const timer = setTimeout(() => {
        try { p.kill(); } catch { /* 已经退了 */ }
        reject(new Error('ffmpeg 超时'));
      }, timeoutMs);
      p.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error('ffmpeg 退出码 ' + code + '：' + err.slice(-300)));
      });
    });
  }

  /** 按 maxRecordSec 切成若干 mp3，返回每段的绝对路径 */
  async function splitAudio(file: string, dir: string, sec: number): Promise<string[]> {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 没有就算了 */ }
    mkdirSync(dir, { recursive: true });
    const out = join(dir, 'part%03d.mp3');
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', file,
      '-f', 'segment', '-segment_time', String(Math.max(10, Math.floor(sec))),
      '-reset_timestamps', '1', '-c:a', 'libmp3lame', '-b:a', '96k', '-ar', '44100', '-ac', '2', out,
    ];
    await run(cfg.ffmpegPath || 'ffmpeg', args);
    return readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.mp3'))
      .sort()
      .map((f) => join(dir, f));
  }

  /** 用 ffprobe 量真实时长：学歌那边偶尔给 0，靠它就切不出段，整首发出去手机放不了 */
  function probeDuration(file: string): Promise<number> {
    const probe = (cfg.ffmpegPath || 'ffmpeg').replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    return new Promise<number>((resolve) => {
      let err = '';
      const p = spawn(probe, ['-hide_banner', '-i', file], { windowsHide: true });
      // 5 秒量不出来就当没量到：probeDuration 是 await 的，挂住会把整条学歌队列卡死
      const timer = setTimeout(() => { try { p.kill(); } catch { /* 已经退了 */ } resolve(0); }, 5000);
      p.stderr?.on('data', (d) => { err += String(d); if (err.length > 8000) err = err.slice(-8000); });
      p.on('error', () => { clearTimeout(timer); resolve(0); });
      p.on('exit', () => {
        clearTimeout(timer);
        const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
      });
    });
  }

  async function sendSong(ev: any, file: string, id: string, durationSec: number, title: string): Promise<void> {
    if (!(durationSec > 0)) {
      durationSec = await probeDuration(file);
      if (durationSec > 0) log('时长没给，ffprobe 量到 ' + fmt(durationSec));
    }
    if (cfg.sendAs === 'file') {
      await sendFile(ev, file, title);
      return;
    }
    const maySplit = cfg.sendAs === 'record' || cfg.splitRecord;
    if (maySplit && durationSec > cfg.maxRecordSec) {
      const dir = join(dataDir, 'tmp', 'split-' + id.replace(/[^a-zA-Z0-9_-]/g, '_'));
      let parts: string[] = [];
      try {
        parts = await splitAudio(file, dir, cfg.maxRecordSec);
      } catch (err) {
        log('切片失败：' + (err as Error).message);
      }
      if (parts.length >= 2 && parts.length <= cfg.maxParts) {
        await say(ev, '这首 ' + fmt(durationSec) + '，切成 ' + parts.length + ' 段语音发你');
        let sent = 0;
        for (let i = 0; i < parts.length; i++) {
          try {
            await sendRecord(ev, parts[i], sent === 0);
            sent++;
          } catch (err) {
            log('第 ' + (i + 1) + ' 段发不出去：' + (err as Error).message);
            break;
          }
          await sleep(700);
        }
        if (sent < parts.length) {
          // 语音发到一半断了（风控/超长/临时错）：别再试，直接发整首文件兜底
          await say(ev, '第 ' + (sent + 1) + ' 段没发出去，直接发整首文件');
          await sendFile(ev, file, title).catch(() => { /* 文件也发不出去就算了 */ });
        }
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉也没事 */ }
        return;
      }
      if (parts.length > cfg.maxParts) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 同上 */ }
        await say(ev, '这首歌要切 ' + parts.length + ' 段，太碎了，直接发整首文件');
      }
    }
    if (durationSec > cfg.maxRecordSec) {
      await sendFile(ev, file, title);
      return;
    }
    try {
      await sendRecord(ev, file, true);
    } catch (err) {
      log('发语音失败，改发文件：' + (err as Error).message);
      await sendFile(ev, file, title);
    }
  }

  async function waitJob(
    svc: SingService,
    id: string,
    timeoutMs: number,
    onTick?: (job: Job) => void,
    onLost?: () => void,
  ): Promise<Job | null> {
    const until = Date.now() + timeoutMs;
    let seen = false;
    while (Date.now() < until) {
      await sleep(5000);
      try {
        const out = await svc.jobs();
        const job = out.jobs.find((j) => String(j.id) === String(id));
        if (!job) {
          // 见过它、后来没了 = 主插件重启把记录丢了（不是超时）；一次都没见过 = 还没开始，继续等
          if (seen) onLost?.();
          return null;
        }
        seen = true;
        if (onTick) {
          try { onTick(job); } catch { /* 播报失败不影响学歌 */ }
        }
        if (job.state === 'done' || job.state === 'failed') return job;
      } catch {
        /* 查不到就再等一会儿 */
      }
    }
    return null;
  }

  /** 记一次失败：首次失败还能立刻重试一次，重试也失败就锁到冷却过期 */
  function lockFail(q: string): void {
    failCool.set(q, Date.now());
    if ((failTried.get(q) ?? 0) >= 1) failTried.set(q, 2);
    else failTried.delete(q);
  }

  async function searchAndAsk(ev: any, chat: string, q: string): Promise<void> {
    // 没学成后的冷却：允许立刻重试一次（刚修完东西想验一遍是常事），连着点才拦
    if (Date.now() - (failCool.get(q) ?? 0) < 5 * 60_000) {
      if ((failTried.get(q) ?? 0) >= 2) {
        await say(ev, '《' + q + '》刚连着没成，等 5 分钟再点它');
        return;
      }
      failTried.set(q, (failTried.get(q) ?? 0) + 1);
    }
    const last = cooling.get(q) ?? 0;
    if (Date.now() - last < cfg.cooldownMin * 60_000) {
      await say(ev, '《' + q + '》刚唱过，等会儿再点');
      return;
    }
    const svc = sing();
    if (!svc) {
      await say(ev, guideInstall());
      boot('guide: 主插件 dsh-xiaoman-sing 没找到，已提示安装');
      return;
    }
    // 1) 已经会唱的直接放，不用再学一遍
    const want = flat(q);
    const known = (await svc.songs().catch(() => [] as SongSummary[])).filter((s) => s.kind !== 'original').find((s) => {
      const t = flat(s.title);
      // 「雨」不能命中「雨爱」：包含关系只在两边都够长时才认
      return !!t && !!want && (t === want || (t.length >= 3 && want.includes(t)) || (want.length >= 3 && t.includes(want)));
    });
    if (known) {
      const file = await svc.songFile(String(known.id)).catch(() => null);
      if (file) {
        const ver = known.artist ? '（' + known.artist + '版）' : '';
        await say(ev, '这首我会' + ver + '，直接唱《' + known.title + '》');
        await sendSong(ev, file, String(known.id), Number(known.durationSec ?? 0), known.title);
        cooling.set(q, Date.now());
        failCool.delete(q);
        failTried.delete(q);
        return;
      }
    }
    // 2) 本地无损库 / 成品优先：音质比 B 站好，也省一次搜
    const local = localAudio(cfg.localDirs, q);
    if (local) {
      // 整轨 FLAC + 同名 cue：切出目标曲目，别把整张当一首歌学
      const split = splitFromCue(local, q, cfg.ffmpegPath, join(dataDir, 'split'));
      const file = split?.path ?? local;
      await learnFrom(ev, q, { file, title: q }, q + '（本地音源）',
        '本地有音源：' + (split ? split.title + '.flac（从整轨里切的）' : basename(file)) + '，用它学');
      return;
    }
    let hits: VideoHit[] | null;
    try {
      hits = await svc.search(q);
    } catch (err) {
      await say(ev, '搜歌出错了：' + (err as Error).message);
      return;
    }
    const all = hits ?? [];
    const good = all.filter((h) => h.bvid && similar(q, String(h.title ?? '')));
    if (!good.length) {
      const first = all[0];
      await say(ev, first
        ? '没搜到《' + q + '》的靠谱版本，最像的是《' + String(first.title ?? '') + '》。要这首就回「唱 ' + String(first.title ?? q) + '」'
        : '没搜到《' + q + '》，换个名字试试');
      return;
    }
    if (good.length === 1) {
      await learnAndSend(ev, q, good[0]);
      return;
    }
    const list = good.slice(0, Math.min(cfg.candidateCount, good.length));
    const old = pending.get(chat);
    pending.set(chat, { hits: list, query: q, at: Date.now() });
    if (old && Date.now() - old.at < cfg.pickTimeoutMin * 60_000) {
      await say(ev, '（之前《' + old.query + '》的候选作废了）');
    }
    const lines = ['《' + q + '》找到 ' + list.length + ' 个版本，回数字选一个：'];
    list.forEach((h, i) => {
      const dur = Number(h.duration ?? 0);
      lines.push((i + 1) + '. ' + String(h.title ?? '') + '（' + String(h.author ?? '') + (dur ? ' · ' + fmt(dur) : '') + '）');
    });
    lines.push('0. 都不学');
    await say(ev, lines.join('\n'));
    log('列出 ' + list.length + ' 个版本等选择：' + q);
  }

  async function learnAndSend(ev: any, q: string, hit: VideoHit): Promise<void> {
    const title = String(hit.title ?? q);
    await learnFrom(ev, q, { bvid: hit.bvid, title, artist: hit.author ?? '' }, title,
      '好，学这个：《' + title + '》，大概几分钟，学完直接发群里');
  }

  /** bvid 和本地文件共用这一条路：开始学、等、发回来 */
  async function learnFrom(ev: any, q: string, req: Record<string, unknown>, label: string, note: string): Promise<void> {
    const svc = sing();
    if (!svc) {
      await say(ev, guideInstall());
      boot('guide: 主插件 dsh-xiaoman-sing 没找到，已提示安装');
      return;
    }
    await say(ev, note);
    let job: Job;
    try {
      job = await svc.learn({ ...req, autoplay: false });
    } catch (err) {
      await say(ev, '开始学歌失败：' + (err as Error).message);
      return;
    }
    // 学一首要几分钟：到 30%/60%/85% 各报一次，长时间没变化就每 3 分钟说一声，别让人干等
    const told = new Set<number>();
    let lastTell = Date.now();
    const tell = (text: string) => {
      lastTell = Date.now();
      void say(ev, text).catch(() => { /* 群里发失败就跳过 */ });
    };
    let lost = false;
    const done = await waitJob(svc, String(job.id), 20 * 60_000, (j: Job) => {
      const pct = Math.round((j.progress ?? 0) * 100);
      const step = j.label || '在忙';
      // 一次跨过好几个节点时只报一条，别 15 秒里连刷三条
      const hits = [30, 60, 85].filter((n) => pct >= n && !told.has(n));
      if (hits.length) {
        hits.forEach((n) => told.add(n));
        tell('还在学《' + label + '》：' + step + '（' + pct + '%）');
        return;
      }
      if (Date.now() - lastTell > 3 * 60_000) tell('还在学《' + label + '》：' + step);
    }, () => { lost = true; });
    if (!done) {
      if (lost) {
        await say(ev, '主插件重启过，这次学歌的记录丢了；歌可能已经学完，去歌库看一眼，或者再点一次');
        return;
      }
      lockFail(q);
      await say(ev, '学歌超时了，可能卡在某一步，去看一眼学歌设置');
      return;
    }
    if (done.state === 'failed') {
      lockFail(q);
      await say(ev, '这首没学成：' + (done.reason ?? '原因不明'));
      return;
    }
    let file: string | null = null;
    try { file = await svc.songFile(String(done.id)); } catch { file = null; }
    if (!file) {
      await say(ev, '学完了但找不到音频文件');
      return;
    }
    const songs = await svc.songs().catch(() => [] as SongSummary[]);
    const song = songs.find((s) => String(s.id) === String(done.id));
    await sendSong(ev, file, String(done.id), Number(song?.durationSec ?? 0), String(done.title ?? label));
    cooling.set(q, Date.now());
    failCool.delete(q);
    failTried.delete(q);
  }

  // 学歌是显卡独占的活：不同群同时点，串起来一首一首学，别一起抢显存
  let learning: Promise<void> = Promise.resolve();
  let queued = 0;
  function queue(chat: string, fn: () => Promise<void>): void {
    queued++;
    const task = learning
      .then(fn)
      .catch((err) => log('点歌出错：' + (err as Error).message))
      .finally(() => {
        queued--;
        busy.delete(chat);
      });
    learning = task.catch(() => {});
    busy.set(chat, task);
  }

  async function onEvent(ev: any): Promise<void> {
    if (ev?.post_type !== 'message') return;
    const group = ev.message_type === 'group' ? String(ev.group_id ?? '') : '';
    const user = String(ev.user_id ?? '');
    if (!user || user === '0') return;
    if (group) {
      if (!cfg.allowGroups.includes(group)) return;
    } else if (!cfg.allowPrivate) {
      return;
    }
    if (bot?.selfId && user === bot.selfId) return;

    const text = plainText(ev.message);
    const chat = group || 'p:' + user;
    // 私聊问「唱歌状态」就把链路摊开：接法 + 账号 + 最近收消息的时间（群里不答，免得刷屏）
    // 只认这种明确问法：普通聊天里的「在吗」「状态」留给聊天插件，免得两边都回
    if (!group && /^(唱歌状态|唱歌在线|点歌状态|点歌在线|\/sing状态|\/sing在线|\/singstatus)$/i.test(text.trim().replace(/[\s。.!！?？~～]/g, ''))) {
      await say(ev, statusText());
      return;
    }
    if (busy.has(chat)) {
      // 只在有人点歌时回一句：学歌几分钟里群里随便说句话都回「还有一首在学」会被骂刷屏
      if (!parseCommand(text, cfg.prefixes) && !naturalSong(text)) return;
      await say(ev, '还有一首在学，等它唱完');
      return;
    }

    const pick = pending.get(chat);
    if (pick && Date.now() - pick.at < cfg.pickTimeoutMin * 60_000) {
      const n = matchHit(text, pick.hits.length === 0 ? [] : pick.hits);
      if (n !== null) {
        pending.delete(chat);
        if (n === 0) {
          await say(ev, '好，这次不学了');
          return;
        }
        queue(chat, () => learnAndSend(ev, pick.query, pick.hits[n - 1]));
        return;
      }
      // 还在挑版本：对不上候选就先问清楚，别把待选丢了、更别当成新歌名
      if (looksPick(text) && !parseCommand(text, cfg.prefixes)) {
        const names = pick.hits.map((h, i) => (i + 1) + '. ' + String(h.title ?? '') + '（' + String(h.author ?? '') + '）').join('\n');
        await say(ev, '这 ' + pick.hits.length + ' 个里没有你说的那个。回数字选，或者回「唱 新歌名」重新点：\n' + names);
        return;
      }
    }
    if (pick) {
      // 待选没过期：没选数字、也没明确重新点歌，就先把列表留着（别被一句闲聊作废）
      if (!parseCommand(text, cfg.prefixes) && !naturalSong(text)) return;
      pending.delete(chat);
    }

    // 「放 X」= 只放歌库里已经下载过的原曲：不学、不搜，没有就直说
    const playName = parsePlay(text);
    if (playName) {
      const svc = sing();
      if (!svc) {
        await say(ev, guideInstall());
        return;
      }
      const list = await svc.songs().catch(() => [] as SongSummary[]);
      const want = flat(playName);
      const hit = list
        .filter((x) => x.kind === 'original')
        .find((x) => {
          const t = flat(x.title);
          return !!t && !!want && (t === want || (t.length >= 3 && want.includes(t)) || (want.length >= 3 && t.includes(want)));
        });
      if (!hit) {
        await say(ev, '歌库里没有《' + playName + '》的原曲。想听的话点一首「唱 ' + playName + '」，我学完唱给你。');
        return;
      }
      const file = await svc.originalFile(String(hit.id)).catch(() => null);
      if (!file) {
        await say(ev, '《' + hit.title + '》的原曲文件不见了，再加一次吧');
        return;
      }
      await sendFile(ev, file, hit.title);
      return;
    }
    const q = parseCommand(text, cfg.prefixes) ?? naturalSong(text);
    if (!q) {
      // 想听歌但没说出歌名：给一句引导，别让聊天插件回「QQ 不能唱」
      if (wantsSong(text)) await say(ev, '想听哪首？直接说「唱 歌名」，比如「唱 晴天」');
      return;
    }
    // 学歌全局串行：别的群有歌在学时，先告诉他排上了，不然干等几分钟以为没收到
    if (queued > 0) await say(ev, '排上队了，前面还有 ' + queued + ' 首在学，轮到我会说一声');
    queue(chat, () => searchAndAsk(ev, chat, q));
  }

  let startTimer: ReturnType<typeof setTimeout> | null = null;

  function attach(b: Transport): void {
    mark({ mode: b.kind, detail: b.detail, ws: false, online: false, since: null });
    b.on((ev) => {
      state.lastEvent = Date.now();
      void onEvent(ev).catch((e) => log('处理消息出错：' + (e as Error).message));
    });
    b.start();
    bot = b;
    boot('start: mode=' + b.kind + ' ' + b.detail);
  }

  // 首选：宿主 QQ 插件（实现了 qq-host 服务的，比如本机的 dafeiyu-qq）。
  // 我们只当桥 —— 不登录 QQ、不自己连 NapCat，一条连接就够。
  function hostTransport(): HostTransport | null {
    try {
      const h: any = (ctx as any).get?.('qq-host');
      return h && typeof h.onEvent === 'function' ? new HostTransport(h, log) : null;
    } catch {
      return null;
    }
  }

  function start(): void {
    bot?.stop();
    bot = null;
    if (startTimer) {
      clearTimeout(startTimer);
      startTimer = null;
    }
    if (!cfg.enable) {
      log('设置里关着（enable=false），不连 QQ');
      return;
    }
    const host = hostTransport();
    if (host) {
      attach(host);
      return;
    }
    // 宿主可能比我们后加载：等两秒再看一眼，还是没有才按自己的设置直连
    startTimer = setTimeout(() => {
      startTimer = null;
      const h = hostTransport();
      if (h) {
        attach(h);
        return;
      }
      if (cfg.mode === 'ws-client' && typeof WebSocket !== 'function') {
        const why = '这个 Node 里没有全局 WebSocket，连不上对方的 WS（需要 Node 22 以上）';
        log(why);
        boot('start failed: ' + why);
        return;
      }
      attach(createTransport(cfg, log));
    }, 2000);
    (startTimer as any).unref?.();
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
  }, 'dsh-xiaoman-sing-qq');

  // 每隔半分钟问一次 NapCat 账号还在不在：掉线时 ws 不会断，只有主动问才知道
  ctx.effect(() => {
    const first = setTimeout(() => { void probe(); }, 1500);
    const timer = setInterval(() => { void probe(); }, 30_000);
    saveStatus();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, 'dsh-xiaoman-sing-qq: keep the qq status fresh');

  // 浏览器打开 http://127.0.0.1:<dsh>/api/dsh-xiaoman-sing-qq/status 就能看
  ctx.effect(() => {
    const conn = ctx.connection;
    if (!conn) return () => {};
    return conn.fetch.register({
      path: '/api/dsh-xiaoman-sing-qq/status',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: () => new Response(
        JSON.stringify({ ...state, enable: cfg.enable, wsUrl: cfg.wsUrl, main: sing() !== null, at: new Date().toISOString() }, null, 2),
        { headers: { 'content-type': 'application/json; charset=utf-8' } },
      ),
    });
  }, 'dsh-xiaoman-sing-qq: GET /status');

  // 设置页（侧栏「点歌设置」）：只放 allowGroups / allowPrivate 这两个最常改的，
  // 写盘后要重启 DSH 才生效。其它高级项（接法、冷却、切段）仍然手改 settings.json。
  ctx.effect(() => {
    const conn = ctx.connection as any;
    if (!conn?.fetch) return () => {};
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
    const view = () => {
      const s = load();
      return { allowGroups: s.allowGroups, allowPrivate: s.allowPrivate, sendAs: s.sendAs };
    };
    // 宿主 0.2.3 起有 requestRejection / admit：拿不到就拒绝，免得被别的网页写配置
    const denied = (req: Request): number | undefined => {
      try {
        const r = conn.requestRejection?.(req);
        if (typeof r === 'number') return r;
        if (typeof conn.admit === 'function') {
          const a = conn.admit(req);
          if (a && typeof a.rejection === 'number') return a.rejection;
        }
      } catch {
        return 403;
      }
      return undefined;
    };
    return conn.fetch.register({
      path: '/api/dsh-xiaoman-sing-qq/settings',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const no = denied(request);
        if (no) return json({ ok: false, error: 'unauthorized' }, no);
        if (request.method === 'GET') return json(view());
        let body: any = {};
        try { body = await request.json(); } catch { /* 空 body 当没改 */ }
        const cur = load();
        const groups = Array.isArray(body.allowGroups)
          ? body.allowGroups.map((x: unknown) => String(x).trim()).filter((x: string) => /^\d{5,12}$/.test(x))
          : cur.allowGroups;
        const priv = typeof body.allowPrivate === 'boolean' ? body.allowPrivate : cur.allowPrivate;
        const sendAs = body.sendAs === 'record' || body.sendAs === 'file' || body.sendAs === 'auto'
          ? body.sendAs
          : cur.sendAs;
        save(normalize({ ...cur, allowGroups: groups, allowPrivate: priv, sendAs }));
        return json({ ok: true, settings: view() });
      },
    });
  }, 'dsh-xiaoman-sing-qq: GET/POST /settings');

  log('加载好了，QQ 通道 mode=' + cfg.mode + ' → ' + (cfg.mode === 'ws-server' ? 'ws://' + cfg.listenHost + ':' + cfg.listenPort + '/' : cfg.mode === 'http' ? 'http://' + cfg.listenHost + ':' + cfg.listenPort + '/' : cfg.wsUrl));
}
