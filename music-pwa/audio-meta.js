// audio-meta.js
// 纯前端音频元数据解析：FLAC / MP3(ID3v2) / OGG(Vorbis, Opus) / WAV / M4A
// 不依赖 DOM，可在浏览器与 Node 中运行

export const AUDIO_EXTS = new Set(['flac', 'mp3', 'wav', 'm4a', 'mp4', 'ogg', 'opus']);

export function fileExt(name) {
  const i = String(name).lastIndexOf('.');
  return i >= 0 ? String(name).slice(i + 1).toLowerCase() : '';
}

export function isAudioFile(name) {
  return AUDIO_EXTS.has(fileExt(name));
}

export function isLrcFile(name) {
  return fileExt(name) === 'lrc';
}

/** 去掉目录与扩展名，得到文件名主体 */
export function baseName(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  const b = i >= 0 ? s.slice(i + 1) : s;
  const j = b.lastIndexOf('.');
  return j > 0 ? b.slice(0, j) : b;
}

// ---------------------------------------------------------------- 字节工具
function str(b, off, len) {
  let s = '';
  for (let i = 0; i < len && off + i < b.length; i++) s += String.fromCharCode(b[off + i]);
  return s;
}
function u16be(b, o) { return (b[o] << 8) | b[o + 1]; }
function u32be(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function u32le(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function syncsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}
function u64leNum(b, o) {
  const lo = u32le(b, o), hi = u32le(b, o + 4);
  return hi * 4294967296 + lo;
}

const TD = {
  latin1: new TextDecoder('latin1'),
  utf8: new TextDecoder('utf-8'),
  utf16le: new TextDecoder('utf-16le'),
  utf16be: new TextDecoder('utf-16be'),
};

function decodeEncoded(enc, bytes) {
  try {
    let s;
    if (enc === 0) s = TD.latin1.decode(bytes);
    else if (enc === 2) s = TD.utf16be.decode(bytes);
    else if (enc === 3) s = TD.utf8.decode(bytes);
    else {
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) s = TD.utf16le.decode(bytes.subarray(2));
      else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) s = TD.utf16be.decode(bytes.subarray(2));
      else s = TD.utf16le.decode(bytes);
    }
    const parts = s.split(/\u0000+/).map((x) => x.trim()).filter(Boolean);
    return parts.join(' / ');
  } catch (e) {
    return '';
  }
}

/** 读取以 null 结尾（UTF-16 为双字节 null）的字符串，返回 { text, next } */
function splitTerminated(enc, d, start) {
  if (enc === 0 || enc === 3) {
    let p = start;
    while (p < d.length && d[p] !== 0) p++;
    return { text: decodeEncoded(enc, d.subarray(start, p)), next: Math.min(p + 1, d.length) };
  }
  let p = start;
  while (p + 1 < d.length && !(d[p] === 0 && d[p + 1] === 0)) p += 2;
  return { text: decodeEncoded(enc, d.subarray(start, p)), next: Math.min(p + 2, d.length) };
}

async function readAt(file, start, len) {
  const s = Math.max(0, start);
  const e = Math.min(file.size, start + len);
  if (s >= e) return new Uint8Array(0);
  return new Uint8Array(await file.slice(s, e).arrayBuffer());
}

function setCover(meta, pic) {
  if (!pic || !pic.data || !pic.data.length) return;
  const cur = meta._coverPic;
  if (!cur || pic.type === 3) meta._coverPic = pic;
}

// ---------------------------------------------------------------- 入口
/**
 * 解析一个音频文件（File / Blob，需带 .size）
 * @returns {{title:string, artist:string, album:string, duration:number, cover:Blob|null, lyrics:string|null, track:number, year:string}}
 */
export async function parseAudioFile(file, path) {
  const probeName = path || file.name || '';
  const ext = fileExt(probeName) || fileExt(file.name || '');
  const meta = { title: '', artist: '', album: '', duration: 0, cover: null, lyrics: null, track: 0, year: '' };
  try {
    if (ext === 'flac') await parseFlac(file, meta);
    else if (ext === 'mp3') await parseMp3(file, meta);
    else if (ext === 'ogg' || ext === 'opus') await parseOgg(file, meta);
    else if (ext === 'wav') await parseWav(file, meta);
    else if (ext === 'm4a' || ext === 'mp4') await parseM4a(file, meta);
  } catch (e) {
    // 解析失败保留文件名兜底
  }
  const pic = meta._coverPic;
  if (pic && pic.data && pic.data.length) {
    try { meta.cover = new Blob([pic.data], { type: pic.mime || 'image/jpeg' }); } catch (e) { /* ignore */ }
  }
  delete meta._coverPic;
  delete meta._byteRate;
  if (!meta.title) meta.title = baseName(probeName || file.name || '未命名');
  if (typeof meta.duration !== 'number' || !isFinite(meta.duration) || meta.duration < 0) meta.duration = 0;
  return meta;
}

// ---------------------------------------------------------------- Vorbis Comment（FLAC / OGG 共用）
function parseVorbisComment(b, meta) {
  if (b.length < 8) return;
  let p = 0;
  const vlen = u32le(b, p); p += 4 + vlen;
  if (p + 4 > b.length) return;
  const count = u32le(b, p); p += 4;
  for (let i = 0; i < count && p + 4 <= b.length; i++) {
    const len = u32le(b, p); p += 4;
    if (p + len > b.length) break;
    const kv = TD.utf8.decode(b.subarray(p, p + len));
    p += len;
    const eq = kv.indexOf('=');
    if (eq <= 0) continue;
    const k = kv.slice(0, eq).trim().toUpperCase();
    const v = kv.slice(eq + 1).trim();
    if (!v) continue;
    if (k === 'TITLE' && !meta.title) meta.title = v;
    else if (k === 'ARTIST' && !meta.artist) meta.artist = v;
    else if (k === 'ALBUM' && !meta.album) meta.album = v;
    else if (k === 'TRACKNUMBER' && !meta.track) meta.track = parseInt(v, 10) || 0;
    else if (k === 'DATE' && !meta.year) meta.year = v;
    else if ((k === 'LYRICS' || k === 'UNSYNCEDLYRICS' || k === 'LYRIC') && !meta.lyrics) meta.lyrics = v;
  }
}

// ---------------------------------------------------------------- FLAC
function parseFlacPicture(b) {
  if (b.length < 32) return null;
  let p = 0;
  const type = u32be(b, p); p += 4;
  const mimeLen = u32be(b, p); p += 4;
  if (p + mimeLen > b.length) return null;
  const mime = str(b, p, mimeLen); p += mimeLen;
  const descLen = u32be(b, p); p += 4 + descLen;
  p += 16; // width height depth colors
  if (p + 4 > b.length) return null;
  const dataLen = u32be(b, p); p += 4;
  const data = b.subarray(p, Math.min(p + dataLen, b.length));
  return { type, mime: mime || 'image/jpeg', data };
}

async function parseFlac(file, meta) {
  const head = await readAt(file, 0, 8);
  if (head.length < 4 || head[0] !== 0x66 || head[1] !== 0x4c || head[2] !== 0x61 || head[3] !== 0x43) return;
  let off = 4;
  for (let guard = 0; guard < 256; guard++) {
    const hdr = await readAt(file, off, 4);
    if (hdr.length < 4) break;
    const last = (hdr[0] & 0x80) !== 0;
    const type = hdr[0] & 0x7f;
    const len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    off += 4;
    if (type === 0 && len >= 34) {
      const b = await readAt(file, off, 34);
      const sampleRate = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
      const totalHi = (b[13] & 0x0f) * 4294967296;
      const totalLo = ((b[14] << 24) | (b[15] << 16) | (b[16] << 8) | b[17]) >>> 0;
      const total = totalHi + totalLo;
      if (sampleRate > 0 && total > 0) meta.duration = total / sampleRate;
    } else if (type === 4 && len <= 16 * 1024 * 1024) {
      const b = await readAt(file, off, len);
      parseVorbisComment(b, meta);
    } else if (type === 6 && len <= 16 * 1024 * 1024) {
      const b = await readAt(file, off, len);
      const pic = parseFlacPicture(b);
      if (pic) setCover(meta, pic);
    }
    off += len;
    if (last) break;
  }
}

// ---------------------------------------------------------------- ID3v2（MP3 / WAV id3 块共用）
function parseApic(d, ver2, meta) {
  if (d.length < 6) return;
  const enc = d[0];
  let p = 1;
  let mime = 'image/jpeg';
  if (ver2) {
    const fmt = str(d, p, 3).toUpperCase();
    p += 3;
    if (fmt === 'PNG') mime = 'image/png';
  } else {
    let q = p;
    while (q < d.length && d[q] !== 0) q++;
    mime = str(d, p, q - p) || 'image/jpeg';
    if (mime.indexOf('/') < 0) mime = 'image/' + mime.toLowerCase();
    p = Math.min(q + 1, d.length);
  }
  if (p >= d.length) return;
  const picType = d[p]; p += 1;
  const r = splitTerminated(enc, d, p);
  p = r.next;
  if (p >= d.length) return;
  setCover(meta, { type: picType, mime, data: d.subarray(p) });
}

function parseUslt(d, meta) {
  if (d.length < 5) return;
  if (meta.lyrics) return;
  const enc = d[0];
  // d[1..3] 语言
  const r = splitTerminated(enc, d, 4);
  const txt = decodeEncoded(enc, d.subarray(r.next)).trim();
  if (txt) meta.lyrics = txt;
}

function parseId3Frames(b, ver, flags, meta) {
  let p = 0;
  if (flags & 0x40) {
    // 扩展头
    if (b.length >= 4) {
      if (ver === 3) p = 4 + u32be(b, 0);
      else if (ver === 4) p = syncsafe(b, 0);
      else p = 0;
    }
  }
  let guard = 0;
  while (p + 6 <= b.length && guard++ < 4096) {
    if (b[p] === 0) break;
    let id, fsize, hdrLen;
    if (ver === 2) {
      id = str(b, p, 3);
      fsize = (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5];
      hdrLen = 6;
    } else {
      id = str(b, p, 4);
      fsize = ver === 4 ? syncsafe(b, p + 4) : u32be(b, p + 4);
      hdrLen = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || fsize <= 0 || p + hdrLen + fsize > b.length) break;
    const d = b.subarray(p + hdrLen, p + hdrLen + fsize);
    p += hdrLen + fsize;
    switch (id) {
      case 'TIT2': case 'TT2': if (!meta.title) meta.title = decodeEncoded(d[0], d.subarray(1)); break;
      case 'TPE1': case 'TP1': if (!meta.artist) meta.artist = decodeEncoded(d[0], d.subarray(1)); break;
      case 'TALB': case 'TAL': if (!meta.album) meta.album = decodeEncoded(d[0], d.subarray(1)); break;
      case 'TRCK': case 'TRK': if (!meta.track) meta.track = parseInt(decodeEncoded(d[0], d.subarray(1)), 10) || 0; break;
      case 'TYER': case 'TDRC': case 'TYE': if (!meta.year) meta.year = decodeEncoded(d[0], d.subarray(1)); break;
      case 'USLT': case 'ULT': parseUslt(d, meta); break;
      case 'APIC': parseApic(d, false, meta); break;
      case 'PIC': parseApic(d, true, meta); break;
      default: break;
    }
  }
}

// ---------------------------------------------------------------- MP3
const BR_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BR_V1L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const BR_V1L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const BR_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const BR_V2L2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const BR_V2L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const SR_V1 = [44100, 48000, 32000];
const SR_V2 = [22050, 24000, 16000];
const SR_V25 = [11025, 12000, 8000];

function findMpegFrame(b) {
  const lim = Math.min(b.length - 4, 131072);
  for (let i = 0; i <= lim; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const verBits = (b[i + 1] >> 3) & 3;
    const layerBits = (b[i + 1] >> 1) & 3;
    const brIdx = (b[i + 2] >> 4) & 0xf;
    const srIdx = (b[i + 2] >> 2) & 3;
    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const version = verBits === 3 ? 1 : (verBits === 2 ? 2 : 2.5);
    const layer = 4 - layerBits;
    let brTable, srTable;
    if (version === 1) {
      brTable = layer === 3 ? BR_V1L3 : (layer === 2 ? BR_V1L2 : BR_V1L1);
      srTable = SR_V1;
    } else {
      brTable = layer === 3 ? BR_V2L3 : (layer === 2 ? BR_V2L2 : BR_V2L1);
      srTable = version === 2 ? SR_V2 : SR_V25;
    }
    const bitrate = brTable[brIdx], sampleRate = srTable[srIdx];
    if (!bitrate || !sampleRate) continue;
    return { offset: i, version, layer, bitrate: bitrate * 1000, sampleRate, mono: ((b[i + 3] >> 6) & 3) === 3 };
  }
  return null;
}

function detectXing(probe, fr) {
  const side = fr.version === 1 ? (fr.mono ? 17 : 32) : (fr.mono ? 9 : 17);
  const p = fr.offset + 4 + side;
  if (p + 8 > probe.length) return 0;
  const tag = str(probe, p, 4);
  if (tag !== 'Xing' && tag !== 'Info') return 0;
  const flags = u32be(probe, p + 4);
  if (!(flags & 1) || p + 12 > probe.length) return 0;
  return u32be(probe, p + 8);
}

async function parseMp3(file, meta) {
  const size = file.size;
  const h10 = await readAt(file, 0, 10);
  let tagEnd = 0;
  if (h10.length >= 10 && h10[0] === 0x49 && h10[1] === 0x44 && h10[2] === 0x33) {
    const ver = h10[3];
    const flags = h10[5];
    const tagSize = syncsafe(h10, 6);
    tagEnd = 10 + tagSize + ((flags & 0x10) ? 10 : 0);
    if (tagSize > 0 && tagSize <= 64 * 1024 * 1024) {
      const b = await readAt(file, 10, Math.min(tagSize, 8 * 1024 * 1024));
      parseId3Frames(b, ver, flags, meta);
    }
  }
  // ID3 头后直接是 FLAC？（少见）
  const probeStart = Math.min(tagEnd, Math.max(0, size - 4));
  const probe = await readAt(file, probeStart, 262144);
  if (probe.length >= 4 && probe[0] === 0x66 && probe[1] === 0x4c && probe[2] === 0x61 && probe[3] === 0x43) {
    const fake = { size, slice: (s, e) => file.slice(probeStart + s, probeStart + e) };
    await parseFlac(fake, meta);
    return;
  }
  const fr = findMpegFrame(probe);
  if (fr) {
    const frames = detectXing(probe, fr);
    const spf = (fr.version === 1 || fr.layer === 2) ? 1152 : 576;
    if (frames > 0 && fr.sampleRate > 0) {
      meta.duration = frames * spf / fr.sampleRate;
    } else if (fr.bitrate > 0) {
      meta.duration = Math.max(0, size - tagEnd) * 8 / fr.bitrate;
    }
  }
}

// ---------------------------------------------------------------- OGG（Vorbis / Opus）
function indexOfBytes(hay, needle, from) {
  const start = from || 0;
  outer: for (let i = start; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

async function parseOgg(file, meta) {
  const head = await readAt(file, 0, Math.min(262144, file.size));
  if (head.length < 28 || str(head, 0, 4) !== 'OggS') return;
  const nseg = head[26];
  let dlen = 0;
  for (let i = 0; i < nseg; i++) dlen += head[27 + i];
  const d1 = 27 + nseg;
  if (d1 >= head.length) return;
  const payload1 = head.subarray(d1, Math.min(d1 + dlen, head.length));
  const isOpus = payload1.length >= 19 && str(payload1, 0, 8) === 'OpusHead';
  const isVorbis = payload1.length >= 16 && payload1[0] === 1 && str(payload1, 1, 6) === 'vorbis';
  if (!isOpus && !isVorbis) return;
  let rate = 0, preSkip = 0;
  if (isVorbis) {
    rate = u32le(payload1, 12);
  } else {
    rate = 48000;
    preSkip = payload1[10] | (payload1[11] << 8);
  }
  if (isOpus) {
    const idx = indexOfBytes(head, [0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]); // 'OpusTags'
    if (idx >= 0) parseVorbisComment(head.subarray(idx + 8), meta);
  } else {
    let idx = -1;
    for (let i = 0; i < head.length - 7; i++) {
      if (head[i] === 0x03 && str(head, i + 1, 6) === 'vorbis') { idx = i; break; }
    }
    if (idx >= 0) parseVorbisComment(head.subarray(idx + 7), meta);
  }
  const tailLen = Math.min(65536, file.size);
  const tail = await readAt(file, file.size - tailLen, tailLen);
  let last = -1;
  for (let i = tail.length - 4; i >= 0; i--) {
    if (tail[i] === 0x4f && tail[i + 1] === 0x67 && tail[i + 2] === 0x67 && tail[i + 3] === 0x53) { last = i; break; }
  }
  if (last >= 0 && last + 14 <= tail.length && rate > 0) {
    const gp = u64leNum(tail, last + 6);
    if (gp > 0) meta.duration = Math.max(0, (gp - preSkip) / rate);
  }
}

// ---------------------------------------------------------------- WAV
function parseWavInfo(b, meta) {
  if (b.length < 12 || str(b, 0, 4) !== 'INFO') return;
  let p = 4;
  while (p + 8 <= b.length) {
    const id = str(b, p, 4);
    const sz = u32le(b, p + 4);
    const s = p + 8, e = Math.min(s + sz, b.length);
    const val = TD.utf8.decode(b.subarray(s, e)).replace(/\u0000+.*$/, '').trim();
    if (val) {
      if (id === 'INAM' && !meta.title) meta.title = val;
      else if (id === 'IART' && !meta.artist) meta.artist = val;
      else if (id === 'IPRD' && !meta.album) meta.album = val;
      else if (id === 'ICRD' && !meta.year) meta.year = val;
      else if (id === 'ITRK' && !meta.track) meta.track = parseInt(val, 10) || 0;
    }
    p = s + sz + (sz & 1);
  }
}

async function parseWav(file, meta) {
  const head = await readAt(file, 0, Math.min(1048576, file.size));
  if (head.length < 12 || str(head, 0, 4) !== 'RIFF' || str(head, 8, 4) !== 'WAVE') return;
  let p = 12;
  let byteRate = 0;
  while (p + 8 <= head.length) {
    const id = str(head, p, 4);
    const sz = u32le(head, p + 4);
    p += 8;
    if (id === 'fmt ' && p + 16 <= head.length) {
      byteRate = u32le(head, p + 8);
    } else if (id === 'data') {
      if (byteRate > 0) meta.duration = sz / byteRate;
      break;
    } else if (id === 'LIST') {
      parseWavInfo(head.subarray(p, Math.min(p + sz, head.length)), meta);
    } else if (id === 'id3 ' || id === 'ID3 ') {
      if (p + 10 <= head.length && str(head, p, 3) === 'ID3') {
        const tagSize = syncsafe(head, p + 6);
        const body = head.subarray(p + 10, Math.min(p + 10 + tagSize, head.length));
        parseId3Frames(body, head[p + 3], head[p + 5], meta);
      }
    }
    if (sz > 0x7fffffff) break;
    p += sz + (sz & 1);
  }
}

// ---------------------------------------------------------------- M4A / MP4
async function parseM4a(file, meta) {
  const size = file.size;
  let off = 0, moovOff = -1, moovSize = 0;
  for (let guard = 0; guard < 64 && off + 8 <= size; guard++) {
    const h = await readAt(file, off, 16);
    if (h.length < 8) break;
    let bsize = u32be(h, 0);
    const type = str(h, 4, 4);
    let hdr = 8;
    if (bsize === 1 && h.length >= 16) { bsize = u32be(h, 8) * 4294967296 + u32be(h, 12); hdr = 16; }
    else if (bsize === 0) bsize = size - off;
    if (bsize < 8) break;
    if (type === 'moov') { moovOff = off + hdr; moovSize = bsize - hdr; break; }
    off += bsize;
  }
  if (moovOff < 0 || moovSize > 32 * 1024 * 1024) return;
  const buf = await readAt(file, moovOff, moovSize);

  function parseIlst(s, e) {
    let p = s;
    while (p + 8 <= e) {
      const bsize = u32be(buf, p);
      const type = str(buf, p + 4, 4);
      if (bsize < 8) break;
      const ce = Math.min(p + bsize, e);
      let q = p + 8;
      while (q + 8 <= ce) {
        const dsize = u32be(buf, q);
        const dtype = str(buf, q + 4, 4);
        if (dsize < 8) break;
        if (dtype === 'data' && q + 16 <= ce) {
          const kind = u32be(buf, q + 8) & 0xffffff;
          const payload = buf.subarray(q + 16, Math.min(q + dsize, ce));
          if (type === '\u00a9nam') { if (!meta.title) meta.title = TD.utf8.decode(payload).trim(); }
          else if (type === '\u00a9ART') { if (!meta.artist) meta.artist = TD.utf8.decode(payload).trim(); }
          else if (type === '\u00a9alb') { if (!meta.album) meta.album = TD.utf8.decode(payload).trim(); }
          else if (type === 'covr') {
            const mime = kind === 14 ? 'image/png' : 'image/jpeg';
            setCover(meta, { type: 3, mime, data: payload });
          } else if (type === 'trkn' && payload.length >= 4) {
            meta.track = u16be(payload, 2);
          } else if (type === '\u00a9lyr') {
            if (!meta.lyrics) meta.lyrics = TD.utf8.decode(payload).trim();
          }
        }
        q += dsize;
      }
      p += bsize;
    }
  }

  function walk(s, e) {
    let p = s;
    while (p + 8 <= e) {
      let bsize = u32be(buf, p);
      const type = str(buf, p + 4, 4);
      let hdr = 8;
      if (bsize === 1 && p + 16 <= e) { bsize = u32be(buf, p + 8) * 4294967296 + u32be(buf, p + 12); hdr = 16; }
      else if (bsize === 0) bsize = e - p;
      if (bsize < hdr) break;
      const cs = p + hdr, ce = Math.min(p + bsize, e);
      if (type === 'mvhd') {
        const v = buf[cs];
        if (v === 1) {
          const ts = u32be(buf, cs + 20);
          const dur = u32be(buf, cs + 24) * 4294967296 + u32be(buf, cs + 28);
          if (ts) meta.duration = dur / ts;
        } else if (cs + 20 <= ce) {
          const ts = u32be(buf, cs + 12);
          const dur = u32be(buf, cs + 16);
          if (ts) meta.duration = dur / ts;
        }
      } else if (type === 'meta') {
        walk(cs + 4, ce);
      } else if (type === 'ilst') {
        parseIlst(cs, ce);
      } else if (type === 'trak' || type === 'mdia' || type === 'udta') {
        walk(cs, ce);
      }
      p += bsize;
    }
  }
  walk(0, buf.length);
}

// ---------------------------------------------------------------- LRC 歌词
/**
 * 解析 LRC 文本为 [{time, text}]（按时间升序）。
 * 支持一行多时间标签、[offset:] 偏移（毫秒）；空行/元信息行跳过。
 */
export function parseLrc(text) {
  const lines = String(text || '').split(/\r\n|\n|\r/);
  const timeRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const items = [];
  let offsetSec = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const meta = /^\[(ti|ar|al|by|offset|length|re|ve|au|encoding):(.*)\]$/i.exec(line);
    if (meta) {
      if (meta[1].toLowerCase() === 'offset') offsetSec = (parseFloat(meta[2]) || 0) / 1000;
      continue;
    }
    timeRe.lastIndex = 0;
    const times = [];
    let m;
    while ((m = timeRe.exec(line))) {
      const min = parseInt(m[1], 10), sec = parseInt(m[2], 10);
      let frac = 0;
      if (m[3]) frac = parseInt(m[3], 10) / Math.pow(10, m[3].length);
      times.push(min * 60 + sec + frac);
    }
    if (!times.length) continue;
    const body = line.replace(/^(\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/, '').trim();
    for (const t of times) items.push({ time: t, text: body });
  }
  for (const it of items) it.time = Math.max(0, it.time + offsetSec);
  items.sort((a, b) => a.time - b.time);
  return items;
}
