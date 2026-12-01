/**
 * dsh-xiaoman-sing-qq 网页端：侧栏「点歌设置」。
 *
 * 只做两件事：谁能在哪个群点歌（allowGroups）、私聊能不能点（allowPrivate）。
 * 保存是写 settings.json，重启 DSH 生效——和其它设置项一个规矩。
 */

import React, { useEffect, useState } from 'react';

export const PANEL_ID = 'dsh-xiaoman-sing-qq';
export const inject = ['slots'];

interface ClientContext {
  slots: { inject(name: string, callback: () => unknown): unknown; register(spec: any, component: any): () => void };
  effect(effect: () => () => void, label?: string): unknown;
}

const API = 'api/dsh-xiaoman-sing-qq/settings';

const CSS = `
.qq-panel { min-height: 100vh; height: 100vh; overflow-y: auto; box-sizing: border-box;
  background: radial-gradient(1200px 700px at 50% -10%, #1b2a52 0%, #0e1428 55%, #090f1f 100%);
  color: #e6eeff; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  padding: 26px 28px 40px; }
.qq-panel * { box-sizing: border-box; }
.qq-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 4px; }
.qq-title { font-size: 20px; font-weight: 700; letter-spacing: .5px; }
.qq-sub { font-size: 12px; color: #8ea3c9; }
.qq-card { margin-top: 16px; padding: 16px 18px; border-radius: 16px;
  background: linear-gradient(160deg, rgba(76,120,220,.14), rgba(20,30,58,.6));
  border: 1px solid rgba(120,160,255,.18); }
.qq-card h3 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
.qq-hint { font-size: 12px; color: #8ea3c9; margin: 0 0 10px; }
.qq-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.qq-input { flex: 1; min-width: 160px; padding: 9px 12px; border-radius: 10px;
  border: 1px solid rgba(120,160,255,.28); background: rgba(9,15,31,.7); color: #e6eeff; font: inherit; outline: none; }
.qq-input:focus { border-color: #5b8cff; }
.qq-btn { padding: 9px 16px; border-radius: 10px; border: none; cursor: pointer; font: inherit;
  background: #3d6fff; color: #fff; font-weight: 600; }
.qq-btn:hover { background: #5b84ff; }
.qq-btn:disabled { opacity: .5; cursor: default; }
.qq-btn.ghost { background: rgba(120,160,255,.12); color: #cfe0ff; border: 1px solid rgba(120,160,255,.28); }
.qq-btn.ghost:hover { background: rgba(120,160,255,.2); }
.qq-tags { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 12px; }
.qq-tag { display: inline-flex; align-items: center; gap: 6px; padding: 5px 8px 5px 12px; border-radius: 999px;
  background: rgba(61,111,255,.2); border: 1px solid rgba(120,160,255,.35); font-size: 13px; }
.qq-tag button { border: none; background: transparent; color: #9fb8ff; cursor: pointer; font-size: 15px; line-height: 1; padding: 2px; }
.qq-tag button:hover { color: #fff; }
.qq-empty { color: #7f93b8; font-size: 13px; padding: 6px 0 12px; }
.qq-switch { display: flex; align-items: center; gap: 10px; cursor: pointer; user-select: none; }
.qq-switch input { width: 18px; height: 18px; accent-color: #3d6fff; cursor: pointer; }
.qq-note { margin-top: 12px; font-size: 13px; color: #9fd0a0; min-height: 18px; }
.qq-note.bad { color: #ff9c9c; }
.qq-warn { margin-top: 14px; padding: 10px 12px; border-radius: 12px; font-size: 12.5px; line-height: 1.6;
  background: rgba(255,180,80,.1); border: 1px solid rgba(255,180,80,.3); color: #ffd79a; }
`;

function Icon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <path d="M7.5 9.5h9M7.5 13h6M7.5 16.5h4" />
    </svg>
  );
}

async function api(method: 'GET' | 'POST', body?: unknown): Promise<any> {
  const res = await fetch(API, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function Panel() {
  const [groups, setGroups] = useState<string[]>([]);
  const [priv, setPriv] = useState(false);
  const [sendAs, setSendAs] = useState<'auto' | 'record' | 'file'>('auto');
  const [input, setInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const [bad, setBad] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const d = await api('GET');
        setGroups(Array.isArray(d.allowGroups) ? d.allowGroups : []);
        setPriv(!!d.allowPrivate);
        setSendAs(d.sendAs === 'record' || d.sendAs === 'file' ? d.sendAs : 'auto');
      } catch {
        setBad(true);
        setNote('读不到设置（插件没加载？）');
      }
    })();
  }, []);

  const add = () => {
    const v = input.trim();
    if (!/^\d{5,12}$/.test(v)) {
      setBad(true);
      setNote('群号是一串数字（5–12 位），别带空格');
      return;
    }
    if (groups.includes(v)) {
      setBad(true);
      setNote('这个群已经在了');
      return;
    }
    setGroups([...groups, v]);
    setInput('');
    setBad(false);
    setNote('');
  };

  const del = (g: string) => {
    setGroups(groups.filter((x) => x !== g));
    setBad(false);
    setNote('');
  };

  const save = async () => {
    setSaving(true);
    setBad(false);
    setNote('');
    try {
      const d = await api('POST', { allowGroups: groups, allowPrivate: priv, sendAs });
      setGroups(Array.isArray(d?.settings?.allowGroups) ? d.settings.allowGroups : groups);
      setPriv(!!d?.settings?.allowPrivate);
      if (d?.settings?.sendAs) setSendAs(d.settings.sendAs);
      setNote('已保存。重启 DSH 后生效。');
    } catch {
      setBad(true);
      setNote('保存失败，看看 DSH 日志');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="qq-panel">
      <div className="qq-head">
        <div className="qq-title">QQ 点歌</div>
        <div className="qq-sub">谁能在哪儿点歌，就在这里改</div>
      </div>

      <div className="qq-card">
        <h3>允许点歌的群</h3>
        <p className="qq-hint">填了哪个群，哪个群「唱一首 XX」才会被接。留空 = 一个群都不接。</p>
        {groups.length > 0 ? (
          <div className="qq-tags">
            {groups.map((g) => (
              <span className="qq-tag" key={g}>
                {g}
                <button onClick={() => del(g)} title="删掉这个群">×</button>
              </span>
            ))}
          </div>
        ) : (
          <div className="qq-empty">还没有群——现在任何群点歌都不会响应。</div>
        )}
        <div className="qq-row">
          <input
            className="qq-input"
            placeholder="群号，例如 4855769999"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) add();
            }}
            inputMode="numeric"
          />
          <button className="qq-btn ghost" onClick={add}>添加</button>
        </div>
      </div>

      <div className="qq-card">
        <h3>私聊也能点歌</h3>
        <p className="qq-hint">关着的时候，私聊发「唱一首 XX」不会理；开着就接。默认关。</p>
        <label className="qq-switch">
          <input type="checkbox" checked={priv} onChange={(e) => setPriv(e.target.checked)} />
          <span>{priv ? '开着：私聊可以点歌' : '关着：只有上面那些群能点'}</span>
        </label>
      </div>

      <div className="qq-card">
        <h3>发出去的方式</h3>
        <p className="qq-hint">
          语音条方便，但 QQ 会把语音再压一遍（码率很低，会有一点点底噪）；文件是原 mp3，音质好，群里点开听。
        </p>
        <label className="qq-switch">
          <input type="radio" name="send-as" checked={sendAs === 'auto'} onChange={() => setSendAs('auto')} />
          <span>自动（默认）：长歌切语音条，短歌直接语音</span>
        </label>
        <label className="qq-switch">
          <input type="radio" name="send-as" checked={sendAs === 'record'} onChange={() => setSendAs('record')} />
          <span>只要语音条：点一下就连播，音质有压缩</span>
        </label>
        <label className="qq-switch">
          <input type="radio" name="send-as" checked={sendAs === 'file'} onChange={() => setSendAs('file')} />
          <span>只发文件：原 mp3，音质好，要下载或点开</span>
        </label>
      </div>

      <div className="qq-card">
        <div className="qq-row">
          <button className="qq-btn" onClick={save} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
          <span className="qq-sub">其它设置（接法、冷却、切段）还是改 settings.json。</span>
        </div>
        <div className={bad ? 'qq-note bad' : 'qq-note'}>{note}</div>
      </div>

      <div className="qq-warn">
        改完要重启一次 DSH 才生效。默认是什么群都不接、私聊也不接——这是插件市场的安全要求：谁都能加机器人，不能默认替所有人点歌。
      </div>
    </div>
  );
}

export function apply(ctx: ClientContext): void {
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel));
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 4, label: () => '点歌设置' }, Icon));

  ctx.effect(() => {
    const style = document.createElement('style');
    style.id = 'qq-settings-style';
    style.textContent = CSS;
    document.head.appendChild(style);
    return () => { style.remove(); };
  }, 'dsh-xiaoman-sing-qq: settings styles');
}
