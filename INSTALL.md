# 安装 dsh-xiaoman-sing-qq

从零到在群里点到一首歌。全部在本机跑，不需要公网服务器。

## 0. 先确认主插件能用

这个插件不是「点歌插件」，是「在 QQ 里点歌」的那一层。它自己不会分离、不会换声——那些活全在 [dsh-xiaoman-sing](https://github.com/xiaomanla2026/dsh-xiaoman-sing) 里。

**要装两样**：
1. `dsh-xiaoman-sing`——真正干活的（学歌、换声、训练）
2. `dsh-xiaoman-sing-qq`——本插件，QQ 那一层

只装本插件、不装主插件：群里有人点歌，它会回「还缺唱歌插件 dsh-xiaoman-sing」并给出安装地址。不会报错，但也唱不出来。

两个插件装在同一个 DSH profile 里即可，**不需要互相配置路径**。

自检：DSH 侧栏能看到「小满的歌」，打开后在歌库里点一首能放。

放不出来就先回去把那边的 INSTALL.md 走完，别往下装。

## 1. 装一个 OneBot 11 实现

推荐 [NapCat](https://github.com/NapNeko/NapCatQQ)：

1. 下载 NapCat 的 Windows 版本，解压到一个不会乱动的目录（例如 `D:/napcat`）。
2. 用**小号**扫码登录。主号一旦被风控，聊天记录和好友列表都可能受影响。
3. 登录成功后先别急着配，把 QQ 客户端关掉——NapCat 自己占着协议。

## 2. 开 WebSocket 服务端

NapCat 的配置目录下有 `config/onebot11.json`（不同版本可能是 `onebot11_<QQ号>.json`）。

要有一条 `websocketServers` 记录，指向本机端口：

```json
{
  "network": {
    "websocketServers": [
      {
        "name": "dsh-sing",
        "enable": true,
        "host": "127.0.0.1",
        "port": 12551,
        "messagePostFormat": "array",
        "token": "自己生成一串随机字符",
        "heartInterval": 30000
      }
    ]
  }
}
```

三个字段错了就连不上：

- `messagePostFormat` 必须是 `array`。填 `string` 的话本插件拿不到文字内容。
- `token` 两边必须一样。留空表示不校验，但本机也别留空。
- `host` 写 `127.0.0.1`，别写 `0.0.0.0`。

改完重启 NapCat。确认端口在听：

```bash
netstat -ano | findstr :12551
```

有 `LISTENING` 就对了。

## 3. 装本插件

```bash
git clone https://github.com/xiaomanla2026/dsh-xiaoman-sing-qq.git D:/dsh-xiaoman-sing-qq
cd D:/dsh-xiaoman-sing-qq
npm install
npm run build
```

成功时最后一行是 `built lib/index.js`。

### 挂到 DSH 上

编辑 `~/.dsh/profiles/desktop/package.json`（Windows 上就是 `C:/Users/<你>/.dsh/profiles/desktop/package.json`），改两个地方：

```json
"dependencies": {
  "dsh-xiaoman-sing-qq": "link:D:/dsh-xiaoman-sing-qq"
},
"dsh": {
  "profile": {
    "bundles": [
      "dsh-xiaoman-sing-qq"
    ]
  }
}
```

然后在 `~/.dsh/profiles/desktop/node_modules/` 里建一个目录链接，让 DSH 找得到源码：

```powershell
New-Item -ItemType Junction `
  -Path "C:\Users\<你>\.dsh\profiles\desktop\node_modules\dsh-xiaoman-sing-qq" `
  -Target "D:\dsh-xiaoman-sing-qq"
```

## 4. 写设置

`~/.dsh/dsh-xiaoman-sing-qq/settings.json`：

```json
{
  "enable": true,
  "mode": "ws-client",
  "wsUrl": "ws://127.0.0.1:12551",
  "token": "对方配的那个 token，没有就留空",
  "listenHost": "127.0.0.1",
  "listenPort": 12554,
  "apiUrl": "http://127.0.0.1:3000",
  "prefixes": ["唱", "点歌", "翻唱"],
  "allowGroups": [],
  "allowPrivate": true,
  "sendAs": "auto",
  "maxRecordSec": 50,
  "splitRecord": true,
  "maxParts": 12,
  "candidateCount": 4,
  "pickTimeoutMin": 10,
  "ffmpegPath": "",
  "localDirs": ["D:/songs_final"],
  "cooldownMin": 30,
  "atSender": true
}
```

改完这个 json 要重启 DSH 才生效（目前没有网页设置页）。

## 5. 重启 DSH 并自检

重启后看 DSH 日志，应该有一行连上 OneBot 的记录。然后在**私聊**里先试：

```
唱 晴天
```

预期依次发生：

1. 已经学会的歌直接放；`localDirs` 里找到本地音源就用它学（比 B 站音质好）；都没有才去 B 站搜。
2. 走进 B 站搜索时先列版本（有多个时）：「《晴天》找到 N 个版本，回数字选一个：… 0. 都不学」。只有一个命中就直接开始。
3. 选好之后回：「好，学这个：《…》，大概三分钟」。
4. 主插件侧栏歌库里多出一首在学。
5. 几分钟后机器人把音频发回来；超过 `maxRecordSec` 的会切成几段语音，一段一段发。

私聊通了再去群里试。

## 6. 常见错误

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| 点歌毫无反应 | `enable` 为 false，或前缀没命中 | 检查 settings.json；前缀要出现在句首 |
| 私聊能用、群里不能用 | 那个群不在 `allowGroups` 里（非空时白名单生效） | 加群号，或把 `allowGroups` 清空 |
| 回「唱歌插件没在跑」 | 主插件没加载或服务没起来 | 先确认侧栏「小满的歌」能用，再重启 DSH |
| 一直不回 | WebSocket 没连上 | `netstat` 看 12551；查 token 是否一致 |
| 回「学歌失败了」 | 搜不到这首歌，或分离/换声报错 | 换个更准确的歌名；去看主插件 jobs 与日志 |
| 语音发出来只有 60 秒 | QQ 语音上限 | 把 `maxRecordSec` 调到 55 以下，或 `sendAs` 改 `file` |
| 学一首要十几分钟 | 显卡弱或首次加载模型 | 首首都要预热；后续会快 |

## 7. 卸载

1. 从 profile `package.json` 的 `dependencies` 与 `bundles` 里删掉那两行。
2. 删掉 `node_modules/dsh-xiaoman-sing-qq` 那个目录链接。
3. 重启 DSH。

插件自己的设置留在 `~/.dsh/dsh-xiaoman-sing-qq/`，要清就整个目录删掉。
