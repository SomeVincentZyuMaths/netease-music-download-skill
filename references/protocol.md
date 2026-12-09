# 网易云 weapi / eapi 协议要点

以下常量与算法在 `scripts/netease_fetch.cjs` 中已实测跑通（单曲元数据、音源、三语歌词）。
接口非官方，仅用于个人用途；不要用于批量抓取或绕过付费/版权限制。

## 域名与身份

| 用途 | 值 |
| --- | --- |
| weapi 基址 | `https://music.163.com`，请求路径 `/weapi/...`（把 `/api/...` 的 `/api` 前缀换成 `/weapi`） |
| eapi 基址 | `https://interfacepc.music.163.com`，路径 `/eapi/...`（同样替换前缀） |
| User-Agent | 必须带 `NeteaseMusicDesktop/<ver>` 字样的客户端 UA |
| Referer | `https://music.163.com/` —— 音频直链缺它会被拒 |
| eapi Cookie | `os=pc; appver=<APPVER>; channel=netease;`，且 payload 内必须有同值的 `header` 字段 |

## weapi 加密（双重 AES + 裸 RSA）

1. `secret = 16 位随机 hex`（`crypto.randomBytes(8).toString('hex')`）。
2. `first = AES-128-CBC(JSON(payload), key="0CoJUm6Qyw8W8jud", iv="0102030405060708")` → base64。
3. `params = AES-128-CBC(first, key=secret, iv=同上)` → base64。
4. `encSecKey = RSA(secret)`，**不是 PKCS#1 v1.5/OAEP**，而是教科书式裸模幂：
   - 把 `secret` **按字符反转**，取 UTF-8 字节的十六进制当作大整数 `m`；
   - `c = m^65537 mod N`，N 即 `RSA_MODULUS`（1024-bit）；
   - 结果转十六进制、**大写**、左侧补 `0` 到 256 位。
5. 请求体是 `params=<enc>&encSecKey=<...>` 的 form-urlencoded。

漏掉"反转"或"补零到大写 256 位"任一细节，服务端会回 `code 400` 或空 `songs`，而不是明确报错。

## eapi 加密（AES-128-ECB，无 IV）

- key = `e82ckenh8dichen8`。
- 明文拼接格式**必须**是这个分隔串（`36cd479b6b5` 是固定魔术串）：

  ```
  {path}-36cd479b6b5-{json}-36cd479b6b5-{md5("nobody" + path + "use" + json + "md5forencrypt")}
  ```

  其中 `path` 是**原始的 `/api/...` 路径**（不是 `/eapi/...`），`json` 是含 `header` 的完整 payload。
- 密文 hex 大写，放 form 字段 `params`。
- 响应体：**PC 端点实测直接返回明文 JSON**（首字节就是 `{"sgc":...`）。脚本仍先试 AES-ECB 解密、失败再
  `JSON.parse`，只是为了兼容会加密的旧版本 —— 解密报 `wrong final block length` 是**正常现象**，不是常量漂移。
- 两条路都不通（拿到 HTML/空壳）才可能是风控或网关拦截；此时把响应头几十字节打出来看，别去改密钥。

## 端点

| 端点 | 族 | 关键入参 | 关键返回 |
| --- | --- | --- | --- |
| `/api/v3/song/detail` | weapi | `c: JSON.stringify([{id}])` | `songs[0].name` / `.ar[].name` / `.al.name` / `.dt` |
| `/api/song/enhance/player/url` | weapi | `ids: JSON.stringify([id])`, `br` | `data[0].url` / `.br` / `.type` / `.size` / `.freeTrialInfo` |
| `/api/song/lyric/v1` | eapi | `id`, 其余 `tv/lv/rv/kv/yv/ytv/yrv` 全填 `-1`，`cp:false` | 明文 JSON：`lrc` / `tlyric` / `romalrc` / `yrc` 为 `{lyric: "..."}`；`rlyric` / `yromalrc` / `klyric` 实测缺席或空 |
| `/api/search/get/web` | 明文 GET | `s=<kw>&type=1&offset=0&total=true&limit=5`，带 UA + Referer 即可 | `result.songs[].id` / `.name` / `.artists[].name`。只在需要按曲名定位 id 时用；拿到候选仍要逐个探音源 |

## 音源判定

- 码率按 `999000 → 320000 → 192000 → 128000` 递降试，取第一个 `url` 非空的档；实际返回码率看 `data[0].br`（`999000` 常回落成有损上限）。
- **`freeTrialInfo` 非空 = 试听锁**。此时 `url` 存在但只有几十秒，必须判定为不可用而不是照单下载。
- 全档 `url` 为 null = 需要 VIP / 版权下架 / 区域限制。不要伪造登录态。
- 直链常以 `http://` 返回，**改成 `https://`** 再请求，并保留 UA + Referer；直链有时效，取到就立刻下。

## 歌词语义

`/api/song/lyric/v1` 的返回是**明文 JSON**（不是 AES 密文）。实测各曲返回的键：

| 字段 | 含义 | 实测可得性（无登录） |
| --- | --- | --- |
| `lrc` | 原文歌词 | 基本都有 |
| `tlyric` | 中文翻译 | 常有，但只覆盖部分句子；纯日文老歌可能没有 |
| `romalrc` | **逐行罗马音** | **少数歌才有**，且键存在但常为空 |
| `yrc` | 逐字原文（`[mm:ss.xxx](起,时长)词` 形式） | 较常见，用于卡拉OK逐字，不是罗马音 |
| `klyric` | 逐字（另一套） | 实测键存在但恒为空 |
| `rlyric` / `yromalrc` | 上游插件用的逐行/逐字罗马音别名 | **PC 端点一次都没返回过** |
| `ytlrc` | 逐字译文 | 英文歌可见 |

关于 `rlyric` / `yromalrc`（2026-12 上游 `lazer-plugin-netease` 1.3.4 的命名）：

- 插件的 `ncm/catalog.lua` 读 `body.rlyric` 当逐行罗马音、`body.yromalrc` 当逐字罗马音。
- 本机实测：把 `interfacepc.music.163.com` / `interface.music.163.com` / `music.163.com` 三个网关、
  `os=pc|android|weixin` 三种身份各问一遍，键集合始终是 `lrc,klyric,tlyric,romalrc,yrc`（外加 `sgc/sfy/qfy/code`），
  **没有出现 `rlyric` 或 `yromalrc`**。所以别名只是往前的兼容位，不是可用的取数路径。
- 因此脚本按 `romalrc → rlyric` 的优先链取值，并在 stdout 标出实际来源，例如 `罗马音=1890(romalrc)`。

**罗马音很稀有，绝不能假定为有。** 测试套件 5 首里只有 2 首有：快晴 `502455387`（有）、千本桜 `22677433`（有）；
Cruel Summer、Shape of You `2639122916`、this is what winter feels like `2116728806`（JVKE）全无，早先测的 Lemon、
Let Her Go 也无。服务端没给就**不要本地转写**：振假名/送假名/训读的边界靠规则一定转错，
转出来的东西看着像但会毁掉整条字幕。`--probe` 会打印 `[该曲无服务端罗马音]`，据此决定字幕排版是两行还是三行。

其他要点：

- 时间戳精度不齐：`romalrc`/`yrc` 常用 3 位小数（`[03:12.265]`），`lrc`/`tlyric` 多为 2 位。合并三语时
  **分组键和写出的标签必须同源于一个函数**，否则 `.265` 这种半偶数值上 `toFixed(2)` 与"先四舍五入再拆分秒"
  会各舍一边，同一句被贴错时间戳（这个坑在千本桜上实测复现过）。
- 原文里会有空文本行（`[01:07.11]` 后面没字，多为间奏/和声标记）。三语合并跳过它们是有意的，
  校验行数时要用"有文本的行"算，不是文件行数。
- 解析时跳过以 `{` 开头的 JSON 制作信息行；`[by:...]` / `[offset:...]` 这类头也不进时间轴。

## 音源可得性（无登录）

- 阶梯 `999000 → 320000 → 192000 → 128000`，取第一个 `url` 非空且 `freeTrialInfo` 为空的档。
- **同一首歌不同 id 的可得性不同**：千本桜 `26096272` 全档位无音源，`22677433`（同为 黒うさP/初音ミク）却能下。
  遇到 `none` 可以先换同一曲目的其他版本（现场版/翻唱/不同发行），别直接放弃。
  Ed Sheeran《Shape of You》是极端例子：搜到 34 个同名 id，÷ 与 ÷(Deluxe) 里的原版（`451703096`、`1304875455`、
  `2630189452`）全 `none`，但 `2639122916`（+-=÷× Tour Collection）320kbps 能下且歌词齐全。
- **音频和歌词各自独立**：上面那批能下的 id 里，`507129770`、`507129490` 名字歌手都对却一行歌词都没有，
  `3316560517`（JVKE 那首）则是 "何谓凛冬0.8版" 的减慢翻唱。挑样本要逐个 `--probe` 看 `原文=` 行数，别只看标题。
- 主流厂牌与欧美热单基本锁死：实测 Taylor Swift《Cruel Summer》、Alan Walker《Faded》、Wiz Khalifa《See You Again》、
  米津玄師《Lemon》、林俊杰《修炼爱情》、Ed Sheeran《Shape of You》原版全部 `none`；而 Vocaloid / 独立曲目通常开放。
  这不是脚本故障，缺的是登录态与账号权益 —— 不要伪造，也不要下试听片段充数。
- 直链带 `http://`，改 `https://` 再请求，并保留 UA + Referer；直链有时效，取到就当下用完。
- 没观察到限流：6 个并发 eapi 歌词请求全部 200 且正常返回。批量跑时加个几百毫秒间隔是稳妥，但不要把失败先归因于风控。

## 常量漂移时怎么排障

症状：`weapi` 全部返回 `code 400`/空结果，或 `eapi` 解密后是乱码。

1. 先用 `curl -sI https://music.163.com/` 确认不是网络/证书问题。
2. 只有单一端点挂 → 该端点参数格式变了，先比对上表的入参。
3. 全挂 → 常量（AES key / RSA modulus / `36cd479b6b5` / `appver`）失效，需要重新从客户端逆向。可参考开源播放器插件 `lazer-plugin-netease` 的 `ncm/config.lua`（加密常量）、`ncm/transport.lua`（请求封装）、`ncm/catalog.lua`（端点表）；本机不含该仓库源码，需先自行取得再逐项对齐，不要凭记忆改常量。
