---
name: netease-music-download
description: Download a single NetEase Cloud Music (网易云音乐) track plus its original / romaji / Chinese lyrics with no login and no third-party dependencies, using the verified weapi + eapi protocol. Use when the user supplies a music.163.com song link or numeric song id and wants the audio file, a .lrc, a three-line trilingual .lrc for a lyric video or karaoke PV, or song metadata (title, artist, album, duration). Do not use for albums, bulk playlists, re-uploading copyrighted music, or bypassing VIP / copyright locks.
metadata:
  when_to_use: 用户给出网易云歌曲链接或 id，要下载音频或取日文/罗马音/中文歌词
  argument-hint: <song-id-or-url>
---

# NetEase Music Download

## Overview

Fetch one track's audio and three lyric languages from NetEase's unofficial PC endpoints.
`scripts/netease_fetch.cjs` is plain Node (builtins only: `crypto`, `fs`, `http`, `https`, `path`)
and needs no install step. Protocol constants and failure modes live in `references/protocol.md` —
read that file only when a request fails or you need to change the protocol.

Personal use only. If the API reports a trial lock or returns no stream, stop and tell the user
the track needs VIP / is region- or copyright-locked. Never forge a logged-in session to get around it.

## Quick start

```bash
# 1) 先探，不写盘
node scripts/netease_fetch.cjs 502455387 --probe

# 2) 正式下载到指定目录（写 <out>/music/ 与 <out>/lyric/）
node scripts/netease_fetch.cjs "https://music.163.com/song?id=502455387" --out "D:/TMP/myproject"
```

Accepts a bare numeric id or any link containing `id=<digits>`. Options: `--br 320000`
(cap the bitrate ladder, still falls back downward), `--no-audio`, `--no-lyric`,
`--force` (overwrite existing audio; without it an existing file is skipped, not clobbered).

## Workflow

1. **Get the id.** Pull it from the user's link. If they only gave a title, ask — or resolve it via
   the public search endpoint (documented in `references/protocol.md`), but **verify title + artist
   before downloading**: ids go stale and get reassigned. A test fixture lifted from an upstream song
   list turned out to be a different song entirely.
2. **Probe before committing.** Run `--probe` and read the lines: 曲目 (metadata right?),
   码率 (any rung `ok` rather than `trial`/`none`?), 歌词 (is `罗马音=` non-zero, and where did it
   come from?). The romaji answer decides the subtitle layout downstream — three lines or two — so
   get it before anyone builds a renderer around the assumption.
3. **Download.** Run without `--probe`, pointing `--out` at the project root so `music/` and
   `lyric/` land beside the project's other folders rather than the skill directory.
4. **Verify the result, don't trust the exit code alone.** The script prints `校验:` with the
   byte size and sniffed container. Confirm it says `mp3 (ID3v2)` or `mp3 (MPEG frame)` and the
   size is plausible for the duration (`~40 kB/s` at 320 kbps). If you want the ID3 tags read
   back, run `ffprobe -hide_banner <file>`.
5. **Report absolute paths.** List the audio path and each `.lrc` path in full.

## Output layout

Given `--out DIR` and a song `快晴 / Orangestar,初音ミク`:

| File | Content |
| --- | --- |
| `DIR/music/快晴 - Orangestar,初音ミク.mp3` | best available bitrate |
| `DIR/lyric/...lrc` | 原文（日文歌即日文），保留 `[by:...]` 等原始头 |
| `DIR/lyric/...zh.lrc` | 中文翻译（可能比原文少行） |
| `DIR/lyric/...romaji.lrc` | 罗马音，直接来自接口 `romalrc` |
| `DIR/lyric/...trilingual.lrc` | 原文 + 罗马音 + 中文，同一时间戳连写三行 |

The trilingual file is the one to feed a lyric-video renderer: each timestamp carries up to three
consecutive lines in that order, and lines that don't exist for a timestamp are omitted rather than
left blank.

## Non-obvious rules

- **Romaji is a server-side gift, not a guarantee — and never invent it.** Only `romalrc` is ever
  returned by the PC endpoint (`rlyric` / `yromalrc`, the names an upstream plugin reads, came back
  absent on every gateway/identity combination tested). Measured availability: 2 of 5 songs had it.
  When it's missing, ship two-line subtitles instead of translating kana yourself — okurigana and
  readings make local transliteration confidently wrong.
- **A present `url` does not mean a usable one.** `freeTrialInfo` set ⇒ trial clip only. The script
  refuses these; keep that behavior.
- **Availability varies per song id, not per title.** Two ids of the same 千本桜 differ: `26096272`
  has no stream at any bitrate, `22677433` downloads fine. Before concluding a track is locked, try
  another version (live / cover / other release) — and probe each id's *lyrics* too, they drift
  independently. Measured on 34 Ed Sheeran "Shape of You" ids: the ÷ / ÷(Deluxe) originals
  (`451703096`, `1304875455`) are locked at every bitrate, `2639122916` (Tour Collection) downloads
  320 kbps with full lyrics + translation, and identically-titled ids like `507129770` return no
  lyric rows at all. Major-label and Western hits are commonly locked without login (measured:
  Cruel Summer, Faded, See You Again, Lemon, 修炼爱情) while Vocaloid and indie tracks are usually
  open — that's entitlement, not a bug to engineer around.
- **Group and label with one function.** `romalrc`/`yrc` use 3-decimal seconds (`[03:12.265]`),
  `lrc`/`tlyric` usually 2. If the merge key is `toFixed(2)` while the printed stamp rounds the total
  first, half-way values land on two different labels and a line gets mis-timed — this actually
  happened on 千本桜. Keep `buildTrilingual`'s key as the stamp string itself.
- **Empty-text lyric rows are interlude markers.** `[01:07.11]` with nothing after it is skipped when
  merging; that's intended. When checking line counts, sum rows *with text*, not file lines.
- **Skip `{`-prefixed lines when parsing.** Some lyric payloads embed JSON production notes there;
  they are not lyric lines.
- **The direct stream link expires and wants headers.** Keep `Referer: https://music.163.com/` plus
  the client UA, and upgrade `http://` to `https://` before requesting.
- **eapi requests need both halves of the identity**: the `os/appver/channel` Cookie *and* a matching
  `header` object inside the encrypted payload. Omit either and you get a decryptable-but-empty body.

## Failure handling

| Symptom | Meaning / action |
| --- | --- |
| `code 400` on every weapi call, or empty `songs` | weapi constants or the RSA step drifted → `references/protocol.md` |
| `eapi 响应既不是密文也不是 JSON` | you got HTML/an interstitial. Normal AES decrypt failures are *not* this — the PC response is plaintext JSON |
| every rung `none` | Entitlement, not breakage. First try another version id of the same song; only then tell the user it needs VIP / is region- or copyright-locked. Never retry with invented params |
| rung reports `trial` | trial lock only. Same as above |
| `HTTP 403` on the stream | missing Referer/UA, or the link expired — re-fetch the stream, don't reuse an old URL |
| `无法从 "..." 解析歌曲 id` | ask the user for a proper link or numeric id |

## Tests

```bash
node tests/run_tests.cjs            # 纯函数 + 5 首真实歌曲（含下载）
node tests/run_tests.cjs --offline  # 只跑纯函数，无网络
node tests/run_tests.cjs --keep     # 保留临时输出目录以便检查
```

Zero dependencies; exit code 0 means all green. Run it before trusting the skill after a protocol
change, and after any edit to the lyric merge. The live cases assert: metadata still matches the
pinned id (guards against a stale id silently downloading a *different* song), audio container and
size, romaji coming from the server and containing no kana, absent-romaji songs producing no
fabricated `.romaji.lrc`, a locked song refusing cleanly without writing audio, and trilingual
stamp/line self-consistency.

If a pinned id stops matching its title/artist, re-resolve it (search `千本桜` etc. and probe each
candidate's stream) rather than deleting the assertion — the assertion is what caught that
`287035` in an upstream song list actually resolves to 孙燕姿's 《遇见》.

## Resources

- `scripts/netease_fetch.cjs` — the downloader. Run it; don't paste its source into context.
  It also exports its pure functions (`parseLrc`, `buildTrilingual`, `stamp`, `parseSongId`,
  `weapiEncrypt`, `eapiEncrypt`, `fetchLyrics`, `scanStreams`, `sniffAudio`) and only self-runs when
  invoked as `require.main`, so tests can drive it without a network round-trip.
- `references/protocol.md` — weapi/eapi algorithm, endpoint table, measured lyric-field availability,
  stream-availability notes, constant-drift triage. Load it when a request fails or you must change
  the protocol.
- `tests/run_tests.cjs` — the suite described above.

## Verification status

Last measured 2026-12-09: 64/64 green (30 offline + 34 live across 5 songs). Regenerating 快晴
produces files byte-identical to the reference run used for the finished lyric video.
Not verified: album/playlist fetching (out of scope) and the VIP path beyond a refusal — no logged-in
credentials are used, so a locked track stays locked.
