#!/usr/bin/env node
/**
 * 网易云音乐单曲下载（weapi / eapi，零第三方依赖，Node >= 16）
 *
 * 用法:
 *   node netease_fetch.cjs <id|url> [选项]
 *
 * 选项:
 *   --out DIR      输出根目录，音频写 DIR/music/，歌词写 DIR/lyric/（默认当前目录）
 *   --probe        只查询元数据 / 可用码率 / 歌词字段长度，不写任何文件
 *   --br N         最高码率上限（999000 | 320000 | 192000 | 128000），仍会向下回退
 *   --no-audio     只取歌词
 *   --no-lyric     只取音频
 *   --force        覆盖已存在的音频
 *
 * 退出码: 0 成功 / 1 失败
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

// ---- 协议常量（已验证，详见 references/protocol.md）----
const API = 'https://music.163.com';
const EAPI_HOST = 'https://interfacepc.music.163.com';
const WEAPI_KEY = Buffer.from('0CoJUm6Qyw8W8jud');
const EAPI_KEY = Buffer.from('e82ckenh8dichen8');
const IV = Buffer.from('0102030405060708');
const RSA_MODULUS =
  'e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b72515' +
  '2b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ec' +
  'bda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d8' +
  '13cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.29.205117';
const APPVER = '3.1.17.204416';
const LADDER = [999000, 320000, 192000, 128000];

// ---- 加密 ----
function aesCbcBase64(text, key) {
  const c = crypto.createCipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function weapiEncrypt(payload) {
  const first = aesCbcBase64(JSON.stringify(payload), WEAPI_KEY);
  const secret = crypto.randomBytes(8).toString('hex');
  const params = aesCbcBase64(first, Buffer.from(secret, 'utf8'));
  const reversed = Buffer.from(secret.split('').reverse().join(''), 'utf8');
  const encSecKey = modPow(BigInt('0x' + reversed.toString('hex')), 65537n, BigInt('0x' + RSA_MODULUS))
    .toString(16)
    .padStart(256, '0')
    .toUpperCase();
  return { params, encSecKey };
}

function eapiEncrypt(reqPath, payload) {
  const json = JSON.stringify(payload);
  const digest = crypto.createHash('md5').update(`nobody${reqPath}use${json}md5forencrypt`).digest('hex');
  const plain = `${reqPath}-36cd479b6b5-${json}-36cd479b6b5-${digest}`;
  const c = crypto.createCipheriv('aes-128-ecb', EAPI_KEY, null);
  return (c.update(plain, 'utf8', 'hex') + c.final('hex')).toUpperCase();
}

function eapiDecrypt(buffer) {
  // PC 端点实测直接返回明文 JSON；AES-ECB 解密分支只是兼容会加密的旧版本。
  // 两条路都不通 = 拿到的是 HTML/风控页，不要误判成"常量漂移"。
  try {
    const d = crypto.createDecipheriv('aes-128-ecb', EAPI_KEY, null);
    return JSON.parse(Buffer.concat([d.update(buffer), d.final()]).toString('utf8'));
  } catch (e) {
    try {
      return JSON.parse(buffer.toString('utf8'));
    } catch (e2) {
      throw new Error(
        `eapi 响应既不是密文也不是 JSON（前 60 字节: ${JSON.stringify(buffer.slice(0, 60).toString('utf8'))}）`
      );
    }
  }
}

// ---- HTTP ----
function formBody(values) {
  return Object.entries(values)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

function post(url, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = formBody(body);
    const target = new URL(url);
    const req = https.request(
      {
        method: 'POST',
        hostname: target.hostname,
        path: target.pathname + target.search,
        headers: Object.assign(
          {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(data),
            'User-Agent': UA,
            Referer: `${API}/`,
          },
          extraHeaders || {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function weapi(reqPath, payload) {
  const res = await post(`${API}/weapi${reqPath.slice(4)}`, weapiEncrypt(payload));
  if (res.status !== 200) throw new Error(`${reqPath} -> HTTP ${res.status}`);
  const json = JSON.parse(res.body.toString('utf8'));
  if (json.code !== undefined && json.code !== 200) throw new Error(`${reqPath} -> code ${json.code}`);
  return json;
}

async function eapi(reqPath, payload) {
  payload.header = {
    os: 'pc',
    appver: APPVER,
    osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
    channel: 'netease',
    requestId: `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
  };
  const res = await post(
    `${EAPI_HOST}/eapi${reqPath.slice(4)}`,
    { params: eapiEncrypt(reqPath, payload) },
    { Cookie: `os=pc; appver=${APPVER}; channel=netease;` }
  );
  if (res.status !== 200) throw new Error(`${reqPath} -> HTTP ${res.status}`);
  const json = eapiDecrypt(res.body);
  if (json.code !== undefined && json.code !== 200) throw new Error(`${reqPath} -> code ${json.code}`);
  return json;
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (current, hops) => {
      if (hops > 5) return reject(new Error('too many redirects'));
      const client = current.startsWith('https:') ? https : http;
      const req = client.get(
        current,
        { headers: { 'User-Agent': UA, Referer: `${API}/` } },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return get(new URL(res.headers.location, current).toString(), hops + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`HTTP ${res.statusCode} for ${current}`));
          }
          const file = fs.createWriteStream(dest);
          res.pipe(file);
          file.on('finish', () => file.close(() => resolve(Number(res.headers['content-length']) || 0)));
          file.on('error', reject);
        }
      );
      req.on('error', reject);
    };
    get(url, 0);
  });
}

// ---- 业务 ----
function safeName(value) {
  return String(value).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
}

function parseArgs(argv) {
  const opts = { out: process.cwd(), probe: false, noAudio: false, noLyric: false, force: false, br: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--probe') opts.probe = true;
    else if (a === '--no-audio') opts.noAudio = true;
    else if (a === '--no-lyric') opts.noLyric = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--out') opts.out = path.resolve(argv[++i] || '.');
    else if (a.startsWith('--out=')) opts.out = path.resolve(a.slice(6));
    else if (a === '--br') opts.br = Number(argv[++i]);
    else if (a.startsWith('--br=')) opts.br = Number(a.slice(5));
    else if (a.startsWith('--')) throw new Error(`未知选项: ${a}`);
    else positional.push(a);
  }
  if (opts.br !== null && !LADDER.includes(opts.br)) throw new Error(`--br 只能是 ${LADDER.join(' | ')}`);
  return { target: positional[0], opts };
}

function parseSongId(value) {
  const m = String(value).match(/id=(\d+)/) || String(value).match(/^(\d{3,})$/);
  if (!m) throw new Error(`无法从 "${value}" 解析歌曲 id（需要纯数字或含 id=数字 的链接）`);
  return Number(m[1]);
}

async function fetchSong(id) {
  const detail = await weapi('/api/v3/song/detail', { c: JSON.stringify([{ id }]) });
  const song = (detail.songs || [])[0];
  if (!song) throw new Error(`歌曲 ${id} 不存在或已下架`);
  return song;
}

async function scanStreams(id, ladder) {
  const rungs = [];
  for (const br of ladder) {
    const body = await weapi('/api/song/enhance/player/url', { ids: JSON.stringify([id]), br });
    const row = (body.data || [])[0] || {};
    rungs.push({ br, url: row.url || null, trial: !!row.freeTrialInfo, size: row.size, type: row.type, realBr: row.br });
  }
  return rungs;
}

// 字段名按"实测存在优先"排列：PC 端点只回 romalrc，rlyric / yromalrc 是上游插件里的别名，
// 见到不代表有内容。逐字罗马音（yromalrc）实测同样缺席。
function fieldText(body, ...names) {
  for (const n of names) {
    const v = body[n] && body[n].lyric;
    if (v && v.trim()) return { text: v, from: n };
  }
  return { text: '', from: null };
}

async function fetchLyrics(id) {
  const body = await eapi('/api/song/lyric/v1', {
    id,
    cp: false,
    tv: -1,
    lv: -1,
    rv: -1,
    kv: -1,
    yv: -1,
    ytv: -1,
    yrv: -1,
  });
  const original = fieldText(body, 'lrc');
  const translation = fieldText(body, 'tlyric', 'ytlrc');
  const romaji = fieldText(body, 'romalrc', 'rlyric');
  const wordRomaji = fieldText(body, 'yromalrc');
  const wordOriginal = fieldText(body, 'yrc');
  const karaoke = fieldText(body, 'klyric');
  return {
    original: original.text,
    translation: translation.text,
    romaji: romaji.text || wordRomaji.text,
    romajiFrom: romaji.from || wordRomaji.from,
    wordRomaji: wordRomaji.text,
    wordOriginal: wordOriginal.text,
    karaoke: karaoke.text,
    fields: {
      lrc: original.from,
      tlyric: translation.from,
      romalrc: romaji.from,
      yrc: wordOriginal.from,
      klyric: karaoke.from,
    },
  };
}

function stamp(time) {
  const rounded = Math.round(time * 100) / 100; // 先归整，避免 59.999s 进位成 [01:60.00]
  const min = Math.floor(rounded / 60);
  const sec = rounded - min * 60;
  return `[${String(min).padStart(2, '0')}:${sec.toFixed(2).padStart(5, '0')}]`;
}

// 分组键必须和写出的时间戳同源：否则 [03:12.265] 这类半偶数值上
// toFixed(2) 与 stamp() 会各舍一边，导致同一句被拆开或贴错标签。
function buildTrilingual(original, romaji, chinese) {
  const key = (r) => stamp(r.time);
  const romajiByTime = new Map(romaji.map((r) => [key(r), r.text]));
  const chineseByTime = new Map(chinese.map((r) => [key(r), r.text]));
  const labels = [...new Set([...original.map(key), ...romaji.map(key), ...chinese.map(key)])].sort();
  const out = [];
  for (const label of labels) {
    const originalText = (original.find((r) => key(r) === label) || {}).text;
    if (originalText) out.push(`${label}${originalText}`);
    if (romajiByTime.get(label)) out.push(`${label}${romajiByTime.get(label)}`);
    if (chineseByTime.get(label)) out.push(`${label}${chineseByTime.get(label)}`);
  }
  return out.join('\n') + '\n';
}

// 解析时跳过以 { 开头的 JSON 制作信息行
function parseLrc(text) {
  const rows = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('{')) continue;
    const m = line.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (!m) continue;
    rows.push({ time: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() });
  }
  return rows;
}

function sniffAudio(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(12);
  const bytes = fs.readSync(fd, buf, 0, 12, 0);
  fs.closeSync(fd);
  if (bytes >= 3 && buf.slice(0, 3).toString('latin1') === 'ID3') return 'mp3 (ID3v2)';
  if (bytes >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3 (MPEG frame)';
  if (bytes >= 4 && buf.slice(0, 4).toString('latin1') === 'fLaC') return 'flac';
  if (bytes >= 12 && buf.slice(4, 8).toString('latin1') === 'ftyp') return 'mp4/m4a';
  return 'unknown';
}

function human(bytes) {
  return (bytes / 1048576).toFixed(2) + 'MB';
}

async function main() {
  const { target, opts } = parseArgs(process.argv.slice(2));
  if (!target) {
    console.log('用法: node netease_fetch.cjs <id|url> [--out DIR] [--probe] [--br N] [--no-audio] [--no-lyric] [--force]');
    process.exit(1);
  }
  const id = parseSongId(target);
  const musicDir = path.join(opts.out, 'music');
  const lyricDir = path.join(opts.out, 'lyric');

  const song = await fetchSong(id);
  const artists = (song.ar || []).map((a) => a.name).join(',');
  const base = safeName(`${song.name} - ${artists}`);
  console.log(
    `曲目: ${song.name} / ${artists} / 专辑 ${song.al && song.al.name} / ` +
      `${((song.dt || 0) / 1000).toFixed(1)}s (id ${id})`
  );

  const ladder = opts.br === null ? LADDER : LADDER.filter((br) => br <= opts.br);
  const rungs = await scanStreams(id, ladder);
  const best = rungs.find((r) => r.url && !r.trial);
  const trial = rungs.find((r) => r.url && r.trial);
  console.log(
    `码率: ${rungs
      .map((r) => `${r.br / 1000}k=${r.url ? (r.trial ? 'trial' : 'ok') : 'none'}`)
      .join(' ')}`
  );
  if (!opts.noLyric) {
    const probeLyric = await fetchLyrics(id);
    console.log(
      `歌词: 原文=${probeLyric.original.length} 译文=${probeLyric.translation.length} ` +
        `罗马音=${probeLyric.romaji.length}${probeLyric.romajiFrom ? `(${probeLyric.romajiFrom})` : ''} ` +
        `逐字=${probeLyric.wordOriginal.length} 字符` +
        (probeLyric.original && !probeLyric.romaji ? ' [该曲无服务端罗马音]' : '')
    );
    if (opts.probe) {
      console.log('probe 完成: 未写入文件');
      return;
    }
    await writeLyrics(probeLyric, base, lyricDir);
  } else if (opts.probe) {
    console.log('probe 完成: 未写入文件');
    return;
  }

  if (!opts.noAudio) {
    if (!best) throw new Error(trial ? `歌曲 ${id} 仅有试听片段（需要权限，已拒绝）` : `歌曲 ${id} 无可下载音源`);
    fs.mkdirSync(musicDir, { recursive: true });
    const audioPath = path.join(musicDir, `${base}.${best.type || 'mp3'}`);
    if (fs.existsSync(audioPath) && !opts.force) {
      console.log(`音频: 已存在，跳过（--force 覆盖）-> ${audioPath}`);
    } else {
      console.log(`音频: ${best.realBr / 1000}kbps ${best.type} ${best.size ? human(best.size) : '?'} -> ${audioPath}`);
      await downloadFile(best.url.replace(/^http:/, 'https:'), audioPath);
      const actual = fs.statSync(audioPath).size;
      const magic = sniffAudio(audioPath);
      if (actual < 102400) throw new Error(`音频过小 (${actual} bytes)，判定下载失败`);
      const mismatch = best.size && Math.abs(actual - best.size) / best.size > 0.01;
      console.log(`校验: ${human(actual)} / ${magic}${mismatch ? ` [与声明大小 ${human(best.size)} 不符]` : ''}`);
    }
  }
  console.log('完成');
}

async function writeLyrics(lyrics, base, lyricDir) {
  if (!lyrics.original.trim()) {
    console.log('歌词: 原文缺失，跳过写盘');
    return;
  }
  fs.mkdirSync(lyricDir, { recursive: true });
  const write = (suffix, content) => {
    if (!content.trim()) {
      console.log(`歌词: ${suffix || '原文'} 服务端未提供，跳过（不本地转写）`);
      return null;
    }
    const file = path.join(lyricDir, `${base}${suffix}.lrc`);
    fs.writeFileSync(file, content.endsWith('\n') ? content : content + '\n', 'utf8');
    return file;
  };
  write('', lyrics.original);
  write('.zh', lyrics.translation);
  write('.romaji', lyrics.romaji);
  const tri = buildTrilingual(
    parseLrc(lyrics.original),
    parseLrc(lyrics.romaji),
    parseLrc(lyrics.translation)
  );
  const triPath = path.join(lyricDir, `${base}.trilingual.lrc`);
  fs.writeFileSync(triPath, tri, 'utf8');
  console.log(`歌词: 三语 ${parseLrc(lyrics.original).length} 句 -> ${triPath}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('失败:', err.message);
    process.exit(1);
  });
}

module.exports = {
  LADDER,
  WEAPI_KEY,
  EAPI_KEY,
  IV,
  aesCbcBase64,
  modPow,
  weapiEncrypt,
  eapiEncrypt,
  eapiDecrypt,
  fieldText,
  parseArgs,
  parseSongId,
  safeName,
  parseLrc,
  stamp,
  buildTrilingual,
  sniffAudio,
  fetchSong,
  fetchLyrics,
  scanStreams,
};
