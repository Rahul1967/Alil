import { inflateRawSync } from "node:zlib";

/** Total bytes a zip-based document (xlsx, docx) may expand to before it is refused. */
export const MAX_EXPANDED_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 2_000;

const EOCD_SIG = 0x06054b50;
const CDIR_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/**
 * Refuses a zip-based document whose entries expand past `maxBytes` in total. A spreadsheet is a
 * zip of XML parts, and the on-disk size says nothing about what a parser will hold in memory: a
 * few hundred KB can inflate to gigabytes. The budget is enforced by inflating each entry with a
 * bounded output, not by trusting the sizes the archive declares about itself.
 */
export function assertZipExpansionWithin(bytes: Uint8Array, maxBytes = MAX_EXPANDED_BYTES, maxEntries = MAX_ENTRIES): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(view);
  if (eocd < 0) throw new Error("refused: not a readable zip archive");
  const entries = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  if (entries === 0xffff || p === 0xffffffff) throw new Error("refused: zip64 archives are not supported");
  if (entries > maxEntries) throw new Error(`refused: ${entries} archive entries (cap ${maxEntries})`);

  let total = 0;
  for (let i = 0; i < entries; i++) {
    if (p + 46 > view.byteLength || view.getUint32(p, true) !== CDIR_SIG) throw new Error("refused: corrupt zip directory");
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const local = view.getUint32(p + 42, true);
    p += 46 + view.getUint16(p + 28, true) + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);

    if (local + 30 > view.byteLength || view.getUint32(local, true) !== LOCAL_SIG) throw new Error("refused: corrupt zip entry");
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + compSize);
    const room = maxBytes - total;
    let size: number;
    if (method === 0) {
      size = data.byteLength;
    } else if (method === 8) {
      try {
        size = inflateRawSync(data, { maxOutputLength: room + 1 }).byteLength;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") size = room + 1;
        else throw new Error("refused: corrupt compressed zip entry");
      }
    } else {
      throw new Error(`refused: unsupported zip compression method ${method}`);
    }
    total += size;
    if (total > maxBytes) throw new Error(`refused: document expands past ${maxBytes} bytes`);
  }
}

/** Offset of the end-of-central-directory record, scanning back over a possible trailing comment. */
function findEocd(view: DataView): number {
  const min = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let i = view.byteLength - 22; i >= min; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) return i;
  }
  return -1;
}
