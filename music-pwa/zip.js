// zip.js — 极简 ZIP 读取器（纯前端）
// 支持：STORED(0) 与 DEFLATE(8)、ZIP64、UTF-8 / GBK 文件名
// 只解析中央目录，条目内容按需切片读取，不把整个压缩包读进内存

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const TD_UTF8 = new TextDecoder('utf-8');
const TD_UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
let TD_GBK = null;
try { TD_GBK = new TextDecoder('gbk'); } catch (e) { TD_GBK = null; }

function u16(d, o) { return d[o] | (d[o + 1] << 8); }
function u32(d, o) { return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0; }
function u64(d, o) {
  const lo = u32(d, o);
  const hi = u32(d, o + 4);
  const n = hi * 4294967296 + lo;
  return Number.isSafeInteger(n) ? n : lo; // 超过安全整数的文件本身无法在浏览器里处理
}

async function readAt(file, start, len) {
  const s = Math.max(0, start);
  const e = Math.min(file.size, start + len);
  if (s >= e) return new Uint8Array(0);
  return new Uint8Array(await file.slice(s, e).arrayBuffer());
}

function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return TD_UTF8.decode(bytes);
  try {
    return TD_UTF8_FATAL.decode(bytes);
  } catch (e) {
    if (TD_GBK) { try { return TD_GBK.decode(bytes); } catch (e2) { /* ignore */ } }
    return TD_UTF8.decode(bytes);
  }
}

function dosDateTime(time, date) {
  const year = ((date >> 9) & 0x7f) + 1980;
  const month = (date >> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = (time >> 11) & 0x1f;
  const min = (time >> 5) & 0x3f;
  const sec = (time & 0x1f) * 2;
  if (!month || !day) return Date.now();
  const d = new Date(year, Math.max(0, month - 1), day, hour, min, sec);
  const t = d.getTime();
  return isFinite(t) ? t : Date.now();
}

async function findCentralDir(file) {
  const tailLen = Math.min(file.size, 65557 + 20 + 56);
  const tailStart = file.size - tailLen;
  const tail = await readAt(file, tailStart, tailLen);
  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === SIG_EOCD) {
      const commentLen = u16(tail, i + 20);
      if (i + 22 + commentLen <= tail.length) { eocdPos = i; break; }
    }
  }
  if (eocdPos < 0) throw new Error('不是有效的 ZIP 文件（找不到目录末尾）');

  let total = u16(tail, eocdPos + 10);
  let cdSize = u32(tail, eocdPos + 12);
  let cdOffset = u32(tail, eocdPos + 16);

  // ZIP64
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locPos = eocdPos - 20;
    if (locPos >= 0 && u32(tail, locPos) === SIG_EOCD64_LOC) {
      const z64Off = u64(tail, locPos + 8);
      const z64 = await readAt(file, z64Off, 56);
      if (z64.length >= 56 && u32(z64, 0) === SIG_EOCD64) {
        total = u64(z64, 32);
        cdSize = u64(z64, 40);
        cdOffset = u64(z64, 48);
      }
    }
  }
  return { total, cdSize, cdOffset };
}

/**
 * 列出压缩包内所有条目
 * @param {File|Blob} file
 * @returns {Promise<Array<{name:string, method:number, flags:number, compSize:number, size:number, lastModified:number, dataStart:number, isDir:boolean}>>}
 */
export async function listZipEntries(file) {
  if (!file || !file.size) throw new Error('空文件');
  if (file.size < 22) throw new Error('文件太小，不是 ZIP');
  const { total, cdSize, cdOffset } = await findCentralDir(file);
  if (!total || !cdSize) return [];
  // 一次读出中央目录（几百~几千条目仅数百 KB；超大的分块读）
  const entries = [];
  let read = 0;
  let pos = cdOffset;
  const CHUNK = 1024 * 1024;
  let buf = new Uint8Array(0);
  let base = 0; // buf[0] 对应的文件偏移

  const ensure = async (need) => {
    if (pos + need - base <= buf.length) return;
    const from = pos;
    const len = Math.min(cdSize - read, Math.max(CHUNK, need));
    buf = await readAt(file, from, len);
    base = from;
  };

  for (let i = 0; i < total; i++) {
    await ensure(46);
    const o = pos - base;
    if (o < 0 || o + 46 > buf.length) break;
    if (u32(buf, o) !== SIG_CD) break;
    const flags = u16(buf, o + 8);
    const method = u16(buf, o + 10);
    const time = u16(buf, o + 12);
    const date = u16(buf, o + 14);
    let compSize = u32(buf, o + 20);
    let size = u32(buf, o + 24);
    const nameLen = u16(buf, o + 28);
    const extraLen = u16(buf, o + 30);
    const commentLen = u16(buf, o + 32);
    let localOff = u32(buf, o + 42);

    const totalLen = 46 + nameLen + extraLen + commentLen;
    await ensure(totalLen);
    const e = pos - base;
    if (e < 0 || e + totalLen > buf.length) break;
    const nameBytes = buf.subarray(e + 46, e + 46 + nameLen);
    const name = decodeName(nameBytes, !!(flags & 0x800));

    // ZIP64 extra field
    if (size === 0xffffffff || compSize === 0xffffffff || localOff === 0xffffffff) {
      const exStart = e + 46 + nameLen;
      const exEnd = exStart + extraLen;
      let p = exStart;
      while (p + 4 <= exEnd) {
        const id = u16(buf, p);
        const sz = u16(buf, p + 2);
        if (id === 0x0001) {
          let q = p + 4;
          if (size === 0xffffffff) { size = u64(buf, q); q += 8; }
          if (compSize === 0xffffffff) { compSize = u64(buf, q); q += 8; }
          if (localOff === 0xffffffff) { localOff = u64(buf, q); q += 8; }
          break;
        }
        p += 4 + sz;
      }
    }

    // 读本地文件头，算出数据起始偏移
    const lh = await readAt(file, localOff, 30);
    let dataStart = localOff + 30 + nameLen + extraLen;
    if (lh.length >= 30 && u32(lh, 0) === SIG_LOCAL) {
      const lName = u16(lh, 26);
      const lExtra = u16(lh, 28);
      dataStart = localOff + 30 + lName + lExtra;
    }

    entries.push({
      name,
      method,
      flags,
      compSize,
      size,
      lastModified: dosDateTime(time, date),
      dataStart,
      isDir: /\/$/.test(name),
    });

    pos += totalLen;
    read += totalLen;
  }
  return entries;
}

/** 取出条目的解压后内容（Blob） */
export async function zipEntryBlob(file, entry) {
  const raw = file.slice(entry.dataStart, entry.dataStart + entry.compSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压');
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).blob();
  }
  throw new Error('不支持的压缩方式：' + entry.method);
}

/** 取出条目的文本内容 */
export async function zipEntryText(file, entry) {
  const blob = await zipEntryBlob(file, entry);
  return await blob.text();
}
