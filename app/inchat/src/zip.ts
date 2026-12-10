// A folder as a .zip, every file in it (its .git too, so the download is the whole history, not a copy of today's
// text). Plain deflate, no zip64: a draft's folder is far under the 4 GB that would need it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

/** Every file, and every folder as `name/` (git needs its empty ones, such as refs/heads after a gc). */
function files(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const s = statSync(full);
    if (s.isDirectory()) out.push(rel + "/", ...files(full, rel));
    else if (s.isFile()) out.push(rel);
  }
  return out;
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** The folder's files as a zip whose entries all sit under `top/`. */
export function zipFolder(dir: string, top: string): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const rel of files(dir)) {
    const full = join(dir, rel);
    const folder = rel.endsWith("/");
    const data = folder ? Buffer.alloc(0) : readFileSync(full);
    const packed = deflateRawSync(data);
    const store = folder || packed.length >= data.length;
    const body = store ? data : packed;
    const name = Buffer.from(`${top}/${rel}`, "utf8");
    const { time, date } = dosTime(statSync(full).mtime);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names in UTF-8
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, so the mode below is read
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((statSync(full).mode & 0o777) | (folder ? 0o040000 : 0o100000)) << 16 >>> 0, 38);
    if (folder) central.writeUInt8(0x10, 38); // and the DOS folder bit
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const dirBytes = centrals.reduce((n, b) => n + b.length, 0);
  const count = centrals.length / 2;
  if (count > 0xffff) throw new Error("Too many files for one zip.");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(dirBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
