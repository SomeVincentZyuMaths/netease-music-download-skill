#!/usr/bin/env node
/**
 * netease-music-download 的测试跑手（零依赖）
 *
 * 用法:
 *   node tests/run_tests.cjs            # 纯函数 + 真实联网用例
 *   node tests/run_tests.cjs --offline  # 只跑纯函数（无网络也能跑）
 *   node tests/run_tests.cjs --keep     # 联网用例结束后保留临时目录
 *
 * 退出码: 0 全部通过 / 1 有失败
 *
 * 歌曲 id 取自 lazer-plugin-netease 的 scripts/check_yrc.js 选曲表，
 * 换歌时同时改 title/artist 断言，否则 id 漂移到别的歌会悄悄通过。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('../scripts/netease_fetch.cjs');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    pass++;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err).split('\n').slice(0, 4).join('\n        ');
    console.log(`  FAIL  ${name}\n        ${msg}`);
    fail++;
    failures.push(name);
  }
}

function section(title) {
  console.log(`\n--- ${title} ---`);
}

const KANA = /[぀-ゟ゠-ヿ]/;

// ---------------- 纯函数 ----------------
function unitTests() {
  section('parseSongId');
  check('纯数字 id', () => assert.strictEqual(lib.parseSongId('502455387'), 502455387));
  check('分享链接带额外参数', () =>
    assert.strictEqual(lib.parseSongId('https://music.163.com/song?id=502455387&ct=300&userid=1'), 502455387));
  check('无 id 的文本要报错', () => assert.throws(() => lib.parseSongId('千本桜'), /无法从/));

  section('parseLrc');
  check('解析 mm:ss.xx 并换算成秒', () => {
    const rows = lib.parseLrc('[01:05.50]hello\n[00:00.00]start');
    assert.deepStrictEqual(rows, [
      { time: 65.5, text: 'hello' },
      { time: 0, text: 'start' },
    ]);
  });
  check('跳过 { 开头的 JSON 制作信息行', () => {
    const rows = lib.parseLrc('[00:01.00]a\n{"content":[[1,[0,10],0]]}\n[00:02.00]b');
    assert.strictEqual(rows.length, 2);
    assert.ok(!rows.some((r) => r.text.startsWith('{')));
  });
  check('跳过 [by:...] / [offset:...] 等非时间轴行', () => {
    const rows = lib.parseLrc('[by:someone]\n[offset:-100]\n[00:03.00]line');
    assert.deepStrictEqual(rows, [{ time: 3, text: 'line' }]);
  });
  check('接受 3 位小数时间戳（romalrc 格式）', () => {
    const rows = lib.parseLrc('[00:56.150]tsu yu ga a ke ru');
    assert.strictEqual(rows[0].time, 56.15);
  });
  check('忽略空行与无时间戳的散文行', () => {
    assert.deepStrictEqual(lib.parseLrc('\n   \nno timestamp here\n'), []);
  });

  section('stamp');
  check('常规换算', () => assert.strictEqual(lib.stamp(65.5), '[01:05.50]'));
  check('59.999s 不进位成 [01:60.00]', () => assert.strictEqual(lib.stamp(59.999), '[01:00.00]'));
  check('0 点补零', () => assert.strictEqual(lib.stamp(0), '[00:00.00]'));

  section('buildTrilingual');
  const original = [
    { time: 56.15, text: '梅雨が明けるまで' },
    { time: 58.79, text: 'まだ紫陽花の' },
  ];
  const romaji = [
    { time: 56.15, text: 'tsu yu ga a ke ru' },
    { time: 58.79, text: 'ma da a ji sa i no' },
  ];
  const chinese = [{ time: 56.15, text: '梅雨停歇之前' }];
  check('同一时间戳按 原文→罗马音→译文 叠三行', () => {
    const out = lib.buildTrilingual(original, romaji, chinese);
    const lines = out.trim().split('\n');
    assert.deepStrictEqual(lines.slice(0, 3), [
      '[00:56.15]梅雨が明けるまで',
      '[00:56.15]tsu yu ga a ke ru',
      '[00:56.15]梅雨停歇之前',
    ]);
  });
  check('缺译文的行只输出两行，不留空行', () => {
    const out = lib.buildTrilingual(original, romaji, chinese);
    const tail = out.trim().split('\n').slice(3);
    assert.deepStrictEqual(tail, ['[00:58.79]まだ紫陽花の', '[00:58.79]ma da a ji sa i no']);
    assert.ok(!out.split('\n').some((l) => /\]$/.test(l)));
  });
  check('3 位小数的罗马音与 2 位小数原文对齐', () => {
    const out = lib.buildTrilingual(lib.parseLrc('[00:56.15]本'), lib.parseLrc('[00:56.150]hon'), []);
    assert.strictEqual(out.trim().split('\n').length, 2);
    assert.ok(out.includes('[00:56.15]hon'));
  });
  check('完全没有罗马音时退化为原文+译文两行', () => {
    const out = lib.buildTrilingual(original, [], chinese);
    assert.strictEqual(out.trim().split('\n').length, 3);
  });
  check('时间戳并集按时间升序', () => {
    const out = lib.buildTrilingual([{ time: 70, text: 'b' }, { time: 10, text: 'a' }], [], []);
    assert.ok(out.indexOf('[00:10.00]a') < out.indexOf('[01:10.00]b'));
  });

  section('safeName');
  check('去掉文件名非法字符', () =>
    assert.strictEqual(lib.safeName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j'));
  check('折叠多余空白', () => assert.strictEqual(lib.safeName('  快晴   -  Orangestar  '), '快晴 - Orangestar'));

  section('加密原语');
  check('modPow 已知值 2^10 mod 1000 = 24', () =>
    assert.strictEqual(lib.modPow(2n, 10n, 1000n), 24n));
  check('aesCbcBase64 可用同 key/iv 还原', () => {
    const payload = { id: 1, name: '快晴' };
    const enc = lib.aesCbcBase64(JSON.stringify(payload), lib.WEAPI_KEY);
    const d = require('crypto').createDecipheriv('aes-128-cbc', lib.WEAPI_KEY, lib.IV);
    const back = Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
    assert.deepStrictEqual(JSON.parse(back), payload);
  });
  check('weapiEncrypt 输出 params(base64) + 256 位大写十六进制 encSecKey', () => {
    const out = lib.weapiEncrypt({ a: 1 });
    assert.ok(/^[A-Za-z0-9+/=]+$/.test(out.params), 'params 不是 base64');
    assert.ok(/^[0-9A-F]{256}$/.test(out.encSecKey), `encSecKey 形状不对: ${out.encSecKey}`);
  });
  check('weapiEncrypt 的 encSecKey 每次不同（随机 secret）', () =>
    assert.notStrictEqual(lib.weapiEncrypt({ a: 1 }).encSecKey, lib.weapiEncrypt({ a: 1 }).encSecKey));
  check('eapiEncrypt 明文严格是 path-36cd479b6b5-json-36cd479b6b5-md5', () => {
    const p = '/api/song/lyric/v1';
    const payload = { id: 1, header: { os: 'pc' } };
    const cipher = lib.eapiEncrypt(p, payload);
    assert.ok(/^[0-9A-F]+$/.test(cipher), 'eapi 密文不是大写 hex');
    const d = require('crypto').createDecipheriv('aes-128-ecb', lib.EAPI_KEY, null);
    const plain = Buffer.concat([d.update(Buffer.from(cipher, 'hex')), d.final()]).toString('utf8');
    const json = JSON.stringify(payload);
    const digest = require('crypto').createHash('md5').update(`nobody${p}use${json}md5forencrypt`).digest('hex');
    assert.strictEqual(plain, `${p}-36cd479b6b5-${json}-36cd479b6b5-${digest}`);
  });
  check('eapiDecrypt 能吃明文 JSON（PC 端点实测行为）', () =>
    assert.deepStrictEqual(lib.eapiDecrypt(Buffer.from('{"code":200}')), { code: 200 }));
  check('eapiDecrypt 对非 JSON 响应给出可读错误', () =>
    assert.throws(() => lib.eapiDecrypt(Buffer.from('<html>blocked</html>')), /既不是密文也不是 JSON/));

  section('sniffAudio');
  const sniff = (buf) => {
    const f = path.join(os.tmpdir(), `ncm-sniff-${Math.random().toString(16).slice(2)}.bin`);
    fs.writeFileSync(f, buf);
    try {
      return lib.sniffAudio(f);
    } finally {
      fs.unlinkSync(f);
    }
  };
  check('ID3v2', () => assert.match(sniff(Buffer.from('ID3\x03\x00')), /^mp3 \(ID3v2\)/));
  check('MPEG 帧同步', () => assert.match(sniff(Buffer.from([0xff, 0xfb, 0x10, 0x00])), /^mp3 \(MPEG frame\)/));
  check('FLAC', () => assert.match(sniff(Buffer.from('fLaC\x00\x00\x00\x22')), /^flac$/));
  check('MP4/M4A', () => assert.match(sniff(Buffer.from('\x00\x00\x00\x18ftypM4A ')), /^mp4\/m4a$/));
  check('未知容器不崩', () => assert.strictEqual(sniff(Buffer.from('whatever')), 'unknown'));
}

// ---------------- 真实歌曲联网 ----------------
// id 均已实测（2026-12-09）：音频/歌词可得性见 note。别用仓库选曲表里的 287035——
// 那个 id 在网易云上实际是「遇见 / 孙燕姿」，且全档位无音源。
const LIVE_SONGS = [
  {
    id: '22677433',
    label: '千本桜 / 黒うさP,初音ミク（术力口，服务端有罗马音）',
    title: '千本桜',
    artist: '初音ミク',
    expectAudio: true,
    expectRomaji: true,
    expectTranslation: true,
  },
  {
    id: '502455387',
    label: '快晴 / Orangestar,初音ミク（术力口，服务端有罗马音）',
    title: '快晴',
    artist: 'Orangestar',
    expectAudio: true,
    expectRomaji: true,
    expectTranslation: true,
  },
  {
    // 同一首歌的不同 id 可得性不同：÷ / ÷(Deluxe) 里的原版（451703096、1304875455）全档位无音源，
    // 而 Tour Collection 这条 2639122916 能下且歌词齐全。选 id 必须逐个探，别按标题下结论。
    id: '2639122916',
    label: 'Shape of You / Ed Sheeran（欧美流行，原版被锁但取 Tour Collection 版）',
    title: 'Shape of You',
    artist: 'Ed Sheeran',
    expectAudio: true,
    expectRomaji: false,
    expectTranslation: true,
  },
  {
    id: '2116728806',
    label: 'this is what winter feels like / JVKE（英文，无罗马音属正常）',
    title: 'this is what winter feels like',
    artist: 'JVKE',
    expectAudio: true,
    expectRomaji: false,
    expectTranslation: true,
  },
  {
    // 主流版权曲：无登录时全档位拿不到音源，脚本必须干净拒绝而不是硬下试听片段
    id: '1382576173',
    label: 'Cruel Summer / Taylor Swift（版权锁定，应拒绝下载）',
    title: 'Cruel Summer',
    artist: 'Taylor Swift',
    expectAudio: false,
    expectRomaji: false,
    expectTranslation: true,
  },
];

function liveTests(outDir, keep) {
  section(`真实联网（${LIVE_SONGS.length} 首，音频按 128kbps 取，输出 ${outDir}）`);
  const script = path.resolve(__dirname, '..', 'scripts', 'netease_fetch.cjs');
  const run = (args) =>
    execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 240000 });

  for (const song of LIVE_SONGS) {
    let stdout = '';
    let failed = null;
    try {
      stdout = run([song.id, '--out', outDir, '--br', '128000']);
    } catch (e) {
      stdout = String(e.stdout || '');
      failed = String(e.stderr || e.message);
    }

    // id 漂移防护：解析回来的歌名/歌手必须还是当初那首
    check(`${song.label} 元数据未被换掉`, () => {
      assert.ok(stdout.includes(`曲目: ${song.title}`), `曲名不符: ${firstLine(stdout)}`);
      assert.ok(stdout.includes(song.artist), `歌手不符: ${firstLine(stdout)}`);
    });

    const musicDir = path.join(outDir, 'music');
    const lyricDir = path.join(outDir, 'lyric');
    const audio = fs.existsSync(musicDir)
      ? fs.readdirSync(musicDir).filter((f) => f.startsWith(song.title))
      : [];

    if (song.expectAudio) {
      check(`${song.label} 脚本执行成功`, () => {
        if (failed) throw new Error(`退出非 0: ${failed.slice(0, 200)}`);
        assert.ok(stdout.includes('完成'), `输出没有"完成": ${firstLine(stdout)}`);
      });
      check(`${song.label} 音频已下载且容器可识别`, () => {
        assert.strictEqual(audio.length, 1, `music/ 下匹配文件数=${audio.length}`);
        const file = path.join(musicDir, audio[0]);
        const size = fs.statSync(file).size;
        assert.ok(size > 1024000, `音频过小: ${size} bytes`);
        assert.ok(lib.sniffAudio(file).startsWith('mp3'), `容器不是 mp3: ${lib.sniffAudio(file)}`);
        assert.match(stdout, /校验: .+mp3/, 'stdout 缺少校验行');
      });
    } else {
      check(`${song.label} 无音源时干净拒绝`, () => {
        assert.ok(failed, '本应失败却成功退出了');
        assert.match(failed + stdout, /无可下载音源/, `失败原因不对: ${failed.slice(0, 160)}`);
        assert.doesNotMatch(failed + stdout, /试听/, '不该把试听片段当成可用音源');
        assert.strictEqual(audio.length, 0, '拒绝下载却仍然写出了音频');
      });
    }

    const lrcOf = (suffix) => {
      if (!fs.existsSync(lyricDir)) return null;
      const f = fs.readdirSync(lyricDir).find((n) => n.startsWith(song.title) && n.endsWith(suffix));
      return f ? path.join(lyricDir, f) : null;
    };

    check(`${song.label} 原文歌词可用且带时间轴`, () => {
      const f = lrcOf('.lrc');
      assert.ok(f, '原文 .lrc 未生成');
      const rows = lib.parseLrc(fs.readFileSync(f, 'utf8')).filter((r) => r.text);
      assert.ok(rows.length >= 10, `时间轴行数过少: ${rows.length}`);
      assert.ok(rows[rows.length - 1].time > 30, '时间轴范围异常');
    });

    check(`${song.label} 译文${song.expectTranslation ? '存在' : '缺席时不编造'}`, () => {
      const f = lrcOf('.zh.lrc');
      if (song.expectTranslation) {
        assert.ok(f, '期望有中文译文但没生成');
        assert.ok(lib.parseLrc(fs.readFileSync(f, 'utf8')).filter((r) => r.text).length >= 5, '译文行数过少');
      } else {
        assert.match(stdout, /译文=0|服务端未提供/, '无译文时应在 stdout 明示');
      }
    });

    check(`${song.label} 罗马音${song.expectRomaji ? '来自服务端且不含假名' : '缺席时不生成文件'}`, () => {
      const f = lrcOf('.romaji.lrc');
      if (!song.expectRomaji) {
        assert.strictEqual(f, null, '服务端没有罗马音却写出了 .romaji.lrc');
        assert.match(stdout, /无服务端罗马音|服务端未提供/, '罗马音缺席时应在 stdout 明示');
        return;
      }
      assert.ok(f, '期望有罗马音但没生成');
      assert.match(stdout, /罗马音=\d+\(romalrc\)/, `未标明罗马音来源字段: ${firstLine(stdout)}`);
      const text = fs.readFileSync(f, 'utf8');
      const body = text.split('\n').filter((l) => l.includes(']') && !l.endsWith(']'));
      assert.ok(body.length >= 10, '罗马音行数过少');
      assert.ok(!KANA.test(text), '罗马音里出现假名，疑似把原文当罗马音写出');
    });

    check(`${song.label} 三语文件时间戳/行数自洽`, () => {
      const f = lrcOf('.trilingual.lrc');
      assert.ok(f, '三语 .lrc 未生成');
      const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
      assert.ok(lines.every((l) => /^\[\d{2}:\d{2}\.\d{2}\]/.test(l)), '存在缺时间戳的行');

      const stamps = lines.map((l) => l.slice(1, 9));
      const groups = new Map();
      for (const s of stamps) groups.set(s, (groups.get(s) || 0) + 1);
      assert.ok(Math.max(...groups.values()) <= 3, `单个时间戳叠了 ${Math.max(...groups.values())} 行`);

      // 空文本行（间奏/伴奏标记）不进三语，所以只统计有内容的行
      const single = [lrcOf('.lrc'), lrcOf('.romaji.lrc'), lrcOf('.zh.lrc')].filter(Boolean);
      const union = new Set();
      let expectedLines = 0;
      for (const p of single) {
        const rows = lib.parseLrc(fs.readFileSync(p, 'utf8')).filter((r) => r.text);
        expectedLines += rows.length;
        for (const r of rows) union.add(lib.stamp(r.time).slice(1, 9));
      }
      assert.strictEqual(lines.length, expectedLines, '三语行数应等于三份单语有效行之和');
      assert.deepStrictEqual(
        [...new Set(stamps)].sort(),
        [...union].sort(),
        '三语时间戳集合与三份单语的并集不一致'
      );

      if (song.expectRomaji) {
        const idx = lines.findIndex((l) => groups.get(l.slice(1, 9)) === 3);
        assert.ok(idx >= 0, '找不到三行齐全的时间戳');
        const group = lines.slice(idx, idx + 3);
        assert.ok(KANA.test(group[0]), `组内第一行应是原文: ${group[0]}`);
        assert.ok(!KANA.test(group[1]) && /^[\x20-\x7e]+$/.test(group[1].slice(10)), `组内第二行应是 ASCII 罗马音: ${group[1]}`);
        assert.ok(/[㐀-鿿]/.test(group[2]), `组内第三行应是中文译文: ${group[2]}`);
      }
    });
  }

  if (!keep) fs.rmSync(outDir, { recursive: true, force: true });
  else console.log(`  保留临时目录: ${outDir}`);
}

function firstLine(text) {
  return String(text).split('\n')[0] || '(空输出)';
}

function main() {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const keep = args.includes('--keep');
  console.log('netease-music-download 测试');
  unitTests();
  if (offline) {
    console.log('\n（已跳过联网用例）');
  } else {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncm-live-'));
    liveTests(outDir, keep);
  }
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  if (fail) console.log(`失败项: ${failures.join(' , ')}`);
  process.exit(fail ? 1 : 0);
}

main();
