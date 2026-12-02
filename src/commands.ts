/** CQ 码（messagePostFormat: "string" 的实现会用，比如 go-cqhttp 的纯文本模式）：整段扔掉 */
const CQ = /\[CQ:[^\]]*\]/g;
function unescapeCq(s: string): string {
  return s
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

/** 把 OneBot 的 message 拼成纯文本：只要文字，@ 和图片都不算；消息段数组和 CQ 码字符串都认 */
export function plainText(message: unknown): string {
  if (typeof message === 'string') return unescapeCq(message.replace(CQ, '')).trim();
  if (!Array.isArray(message)) return '';
  return message
    .filter((seg: any) => seg?.type === 'text')
    .map((seg: any) => String(seg?.data?.text ?? ''))
    .join('')
    .trim();
}

/** 开头这些词去掉：「唱一首晴天」→「晴天」 */
const LEAD = /^(?:帮我|给我|我想听|想听|我要听|要听|点一首|点一个|点个|点|来一首|来一个|来|听听|听|翻唱|唱|一首|首|一曲|曲|一个|个|一下|下|的|，|,|:|：|\s)+/;
/** 结尾的标点与空白 */
const TAIL = /[\s\u3000，,。.!！?？~～…、:：;；_)）」』”"'\]]+$/;
/** 结尾的语气词：「慢慢喜欢你吧」→「慢慢喜欢你」 */
const TAIL_WORD = /(?:吧|呀|啊|嘛|呢|哦|噢|喔|哈|啦|呗|咯|咧|哟|哒|呐|嘞)+$/;
const WRAP = /^[《「『“"'\[]+|[》」』”"'\]]+$/g;

function stripTail(raw: string): string {
  let out = raw;
  for (let i = 0; i < 5; i++) {
    const before = out;
    out = out.replace(TAIL_WORD, '').replace(TAIL, '').trim();
    if (out === before) break;
  }
  return out;
}

/** 「唱 慢慢喜欢你 吧」→「慢慢喜欢你」：去前缀、尾部语气词与标点、书名号，折空白 */
export function cleanName(raw: string, prefixes: string[]): string {
  let t = raw.replace(/\u3000/g, ' ').trim();
  if (t.startsWith('/')) t = t.slice(1).trim();
  for (const p of prefixes) {
    if (p && t.startsWith(p)) {
      t = t.slice(p.length);
      break;
    }
  }
  t = stripTail(t).replace(LEAD, '');
  t = stripTail(t).replace(WRAP, '');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * 从一句话里认出想听什么歌；不是点歌就返回 null。
 * 必须以前缀开头，避免把「唱歌好好听」这种闲聊当成点歌。
 */
/** 「放 02 逆光」「放一首 02 逆光」= 放歌库里已经下载过的原曲；不是这种说法就 null */
export function parsePlay(text: string): string | null {
  const t = text.replace(/\u3000/g, ' ').trim();
  const body = t.startsWith('/') ? t.slice(1).trim() : t;
  const m =
    /^放\s+(?:一首\s+|一个\s+)?(.{1,40})$/.exec(body) ??
    /^放(?:一首|一个)\s*(.{1,40})$/.exec(body);
  if (!m) return null;
  const name = stripTail(m[1]).replace(WRAP, '').trim();
  return name || null;
}

export function parseCommand(text: string, prefixes: string[]): string | null {
  const t = text.replace(/\u3000/g, ' ').trim();
  if (!t) return null;
  let body = t.startsWith('/') ? t.slice(1).trim() : t;
  // 「那点一首 X」「那就唱 X」「再唱一个 X」：开头的口语词不剥就认不出点歌。
  // 只剥引导词、后面必须紧跟点歌动词，避免吃掉《那女孩对我说》这类歌名。
  const LEAD_CHAT = /^(?:那|就|再|嗯|呃|好|行)\s*(?=(?:(?:那|就|再|嗯|呃|好|行)\s*)*(?:点|唱|来|要|想|给我|帮我|翻唱|听|一首|一曲))/;
  for (let i = 0; i < 2 && !prefixes.some((p) => p && body.startsWith(p)); i++) {
    const next = body.replace(LEAD_CHAT, '');
    if (next === body) break;
    body = next;
  }
  // 「张靓颖唱的 她」：没有点歌前缀，但意思就是点这首歌——歌手 + 唱的 + 歌名
  const sang = /^(.{2,12}?)(?:唱的那首|唱的)\s*(.{1,30})$/.exec(body);
  if (!prefixes.some((p) => p && body.startsWith(p))) {
    if (!sang) return null;
    const who = sang[1].trim();
    const title = stripTail(sang[2]).replace(WRAP, '').trim();
    // 「你唱的真好听」这类是评价不是点歌：主语是你/我/他/她，或者宾语是「真好听」这种
    if (!title || /^(?:你|我|他|她|它|小满)/.test(who) || /^(?:真|好|太|很|不|得|挺|还)/.test(title)) return null;
    return `${who}-${title}`;
  }
  const raw = cleanName(body, prefixes);
  // 「想听你唱 晴天」：前缀后面还挂着「你唱」「小满唱的」这种话，再剥一层
  const name = raw.replace(/^(?:你|小满|你给我|你给|帮我|给我|替)?(?:唱|翻唱)(?:的|一首|一曲|一个|个)?\s*/, '');
  // 「唱歌真好听」「唱歌好好听」这类闲聊别当点歌：前缀「唱」后面直接跟「歌」的，是动词不是歌名
  if (body.startsWith('唱') && name.startsWith('歌')) return null;
  // 歌名不像话的开头：「唱得真好」「你唱这首歌」这类是聊天
  if (NOT_NAME.test(name)) return null;
  // 单字歌名太少，容易是「唱啊」这类闲聊
  if (name.length >= 2 && name.length <= 60) return name;
  return null;
}

/** 歌名不像话的开头：只拦「唱得真好」「唱完了」「唱这首歌」「唱几首」这类明确短语；单字开头（起/好/不/这/那/每/几/到/出）不能再拦，会误杀《起风了》《好久不见》《不该》 */
const NOT_NAME = /^(?:得(?:真|好|不|太|很|挺|蛮)|的(?:真|好|不|太|很|挺|蛮)|完了?$|了$|好几|几(?:首|个|遍|次|句)|每(?:首|个)|这(?:首|个|些)|那(?:首|个|些)|首歌|啊|吧|呀|嘛|呢|哦|噢|喔|啥)/;

/** 自然说法里的点歌：「我要听你唱 晴天」「想听你唱 晴天」「来一首 晴天」「点歌 晴天」 */
const WANT_PATTERNS: RegExp[] = [
  /^(?:我|俺)?(?:要|想|好想|特别想|超想|非常想)?(?:听)?(?:你|小满)?(?:给|帮|替)?(?:我)?(?:唱|翻唱)(?:一首|一曲|一个|个)?\s*(.+)$/,
  /^(?:我|俺)?(?:要|想)?(?:点|来|要)(?:一首|一曲|一个|个)\s*(.+)$/,
  /^点歌(?:一首|一曲|一个|个)?\s*(.+)$/,
];

/**
 * 不用「唱」开头也能点歌：只认「我要听你唱 X / 来一首 X / 点歌 X」这几种说法。
 * 判不准的（「你唱得真好」「你唱这首歌」）一律返回 null，别把闲聊当点歌。
 */
export function naturalSong(text: string): string | null {
  const t = text.replace(/\u3000/g, ' ').trim();
  if (!t || t.length > 80) return null;
  for (const re of WANT_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    let name = stripTail(m[1]).replace(WRAP, '');
    name = stripTail(name).replace(LEAD, '');
    name = stripTail(name);
    if (name.length < 2 || name.length > 60) continue;
    if (name.startsWith('歌')) continue;
    if (NOT_NAME.test(name)) continue;
    return name;
  }
  return null;
}

/** 像是在问「想听歌」但没认出歌名：用来给一句引导，不让聊天插件说「QQ 不能唱」 */
export function wantsSong(text: string): boolean {
  const t = text.replace(/\u3000/g, ' ').trim();
  if (!t || t.length > 80) return false;
  return /(?:想听|要听|听你唱|给我唱|替你唱|来一首|点一首|点歌|唱一首|唱个|翻唱)/.test(t);
}
