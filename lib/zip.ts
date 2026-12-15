// A ZIP archive written one file at a time, stored (not compressed): the
// year-end bundle is CSVs and receipts that are PDFs and images already
// compressed, so deflate would cost CPU for nothing. No dependency, and the
// output streams — each file is fetched, written and let go, so a year of
// receipts never sits in memory at once (sweep S26).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32; pass the previous result as `crc` to continue over the next part. */
export function crc32(bytes: Uint8Array, crc = 0): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// MS-DOS date and time, as ZIP stores them.
function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

type Entry = { name: Uint8Array; crc: number; size: number; offset: number; time: number; date: number };

// The plain format's ceilings. Past either, the counts and offsets wrap and
// every unzip tool reads the archive wrong; ZIP64 would lift them, but a
// refusal is enough at a startup's size (L58).
export const ZIP_MAX_ENTRIES = 0xffff;
export const ZIP_MAX_BYTES = 0xffffffff;

export class ZipTooLarge extends Error {}

/**
 * Writes entries as they come. `add` returns the bytes to send for one file —
 * its header, then its data as the parts it was given, not copied into one
 * buffer; `finish` the central directory. Names are UTF-8 (flag bit 11).
 * Throws ZipTooLarge rather than write past ZIP_MAX_ENTRIES or ZIP_MAX_BYTES.
 */
export class ZipWriter {
  private entries: Entry[] = [];
  private offset = 0;
  private readonly at = dosTime(new Date());

  add(path: string, data: Uint8Array | Uint8Array[]): Uint8Array[] {
    const parts = Array.isArray(data) ? data : [data];
    const name = new TextEncoder().encode(path);
    let crc = 0;
    let size = 0;
    for (const p of parts) {
      crc = crc32(p, crc);
      size += p.length;
    }
    const header = new Uint8Array(30 + name.length);
    if (this.entries.length >= ZIP_MAX_ENTRIES || this.offset + header.length + size > ZIP_MAX_BYTES) {
      throw new ZipTooLarge("More than one ZIP file can hold.");
    }
    const v = new DataView(header.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true); // version needed
    v.setUint16(6, 0x0800, true); // UTF-8 names
    v.setUint16(8, 0, true); // stored
    v.setUint16(10, this.at.time, true);
    v.setUint16(12, this.at.date, true);
    v.setUint32(14, crc, true);
    v.setUint32(18, size, true);
    v.setUint32(22, size, true);
    v.setUint16(26, name.length, true);
    v.setUint16(28, 0, true);
    header.set(name, 30);
    this.entries.push({ name, crc, size, offset: this.offset, ...this.at });
    this.offset += header.length + size;
    return [header, ...parts];
  }

  finish(): Uint8Array {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (const e of this.entries) {
      const h = new Uint8Array(46 + e.name.length);
      const v = new DataView(h.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true); // version made by
      v.setUint16(6, 20, true); // version needed
      v.setUint16(8, 0x0800, true);
      v.setUint16(10, 0, true);
      v.setUint16(12, e.time, true);
      v.setUint16(14, e.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, e.size, true);
      v.setUint32(24, e.size, true);
      v.setUint16(28, e.name.length, true);
      v.setUint32(42, e.offset, true);
      h.set(e.name, 46);
      parts.push(h);
      size += h.length;
    }
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, this.entries.length, true);
    v.setUint16(10, this.entries.length, true);
    v.setUint32(12, size, true);
    v.setUint32(16, this.offset, true);
    const out = new Uint8Array(size + end.length);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    out.set(end, at);
    return out;
  }
}
