import { open, type FileHandle } from "node:fs/promises";

/**
 * Names of an MP4's audio tracks, such as "Commentary with the director".
 *
 * ffmpeg writes a track's title as a `name` atom, which neither Apple's
 * players nor Jellyfin read. Jellyfin reads the handler name, which ffmpeg can
 * set. Apple's players read a `titl` atom, which ffmpeg can't write, so the
 * `name` atom is turned into one here, in place. Nothing in the file moves:
 * ffmpeg is given a name with `NAME_PADDING` after it, which leaves exactly
 * the room the longer `titl` atom needs, with an empty atom over.
 */
export const NAME_PADDING = " ".repeat(15);

/** Far more than a film's index needs; anything larger is not one. */
const MAX_MOOV = 256 * 1024 * 1024;
/** ISO 639-2 "und", packed as MP4 does. */
const UNDETERMINED = 0x55c4;

interface Atom {
  type: string;
  /** Offsets into the buffer: the whole atom, and what is inside it. */
  start: number;
  body: number;
  end: number;
}

function atoms(data: Buffer, from: number, to: number): Atom[] {
  const found: Atom[] = [];
  let offset = from;
  while (offset + 8 <= to) {
    let size = data.readUInt32BE(offset);
    let header = 8;
    if (size === 1 && offset + 16 <= to) {
      size = Number(data.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header || offset + size > to) break;
    found.push({
      type: data.toString("latin1", offset + 4, offset + 8),
      start: offset,
      body: offset + header,
      end: offset + size,
    });
    offset += size;
  }
  return found;
}

async function readMoov(handle: FileHandle): Promise<{ data: Buffer; offset: number } | undefined> {
  const { size: fileSize } = await handle.stat();
  const header = Buffer.alloc(16);
  let offset = 0;
  while (offset + 8 <= fileSize) {
    const { bytesRead } = await handle.read(header, 0, 16, offset);
    if (bytesRead < 8) return undefined;
    let size = header.readUInt32BE(0);
    if (size === 1 && bytesRead === 16) size = Number(header.readBigUInt64BE(8));
    else if (size === 0) size = fileSize - offset;
    if (size < 8 || offset + size > fileSize) return undefined;
    if (header.toString("latin1", 4, 8) === "moov") {
      if (size > MAX_MOOV) return undefined;
      const data = Buffer.alloc(size);
      const read = await handle.read(data, 0, size, offset);
      return read.bytesRead === size ? { data, offset } : undefined;
    }
    offset += size;
  }
  return undefined;
}

/** Each track's `name` atom, in track order, which is ffprobe's stream order. */
function nameAtoms(moov: Buffer): Array<Atom | undefined> {
  const [root] = atoms(moov, 0, moov.length);
  if (!root) return [];
  return atoms(moov, root.body, root.end)
    .filter((atom) => atom.type === "trak")
    .map((track) => {
      const udta = atoms(moov, track.body, track.end).find((atom) => atom.type === "udta");
      return udta && atoms(moov, udta.body, udta.end).find((atom) => atom.type === "name");
    });
}

/** Names ffmpeg wrote, by stream index; undefined where a track has none. */
export async function readTrackNames(file: string): Promise<Array<string | undefined>> {
  const handle = await open(file, "r");
  try {
    const moov = await readMoov(handle);
    if (!moov) return [];
    return nameAtoms(moov.data).map((atom) =>
      atom ? moov.data.toString("utf8", atom.body, atom.end).trim() || undefined : undefined,
    );
  } finally {
    await handle.close();
  }
}

/** Turns padded `name` atoms into the `titl` atoms Apple's players show. */
export async function nameTracksForApple(file: string): Promise<number> {
  const handle = await open(file, "r+");
  try {
    const moov = await readMoov(handle);
    if (!moov) throw new Error("no index to name tracks in");
    let named = 0;
    for (const atom of nameAtoms(moov.data)) {
      if (!atom) continue;
      const written = moov.data.toString("utf8", atom.body, atom.end);
      if (!written.endsWith(NAME_PADDING)) continue;
      const text = Buffer.from(written.slice(0, -NAME_PADDING.length), "utf8");
      const title = Buffer.alloc(8 + 4 + 2 + text.length + 1);
      title.writeUInt32BE(title.length, 0);
      title.write("titl", 4, "latin1");
      title.writeUInt16BE(UNDETERMINED, 12);
      text.copy(title, 14);
      const empty = Buffer.alloc(8);
      empty.writeUInt32BE(8, 0);
      empty.write("free", 4, "latin1");
      const replacement = Buffer.concat([title, empty]);
      // The atom's own size, so no offset in the file changes.
      if (replacement.length !== atom.end - atom.start) continue;
      await handle.write(replacement, 0, replacement.length, moov.offset + atom.start);
      named += 1;
    }
    await handle.sync();
    return named;
  } finally {
    await handle.close();
  }
}
