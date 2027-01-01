/**
 * Pictures of a dive (briefing sketch, highlights). The logbook only holds a reference per picture
 * (file name, time offset into the dive, position), as Subsurface does; the image itself stays on
 * the device and goes into the full export.
 *
 * The file name is a relative path, "Topside/<date time site>/<name>". Unpacked from the full
 * export anywhere on a PC, Subsurface's "Find moved media files" matches it by name and folders.
 */
import { toTm, pad2, pad4 } from '../subsurface/units.ts';
import { comparePictures, type Dive, type Logbook, type Picture } from '../subsurface/model.ts';
import type { DiveEdit } from './edits.ts';

export const MEDIA_ROOT = 'Topside';

/** "…/Topside/<folder>/<name>" at the end of a reference; group 1 is the part from "Topside" on. */
const OWN_PICTURE = /(?:^|\/)(Topside\/[^/]+\/[^/]+)$/;

/**
 * The part of a picture reference from "Topside/" on ("Topside/<date time site>/<name>"): the
 * same whether the reference is relative or points into a folder on a PC (placePictures). It is
 * the image's key on a device and its path in the GitHub repository. Other references (added in
 * Subsurface) are their own key.
 */
export function pictureKey(filename: string): string {
  return OWN_PICTURE.exec(filename)?.[1] ?? filename;
}

/**
 * Point the references to Topside's pictures at a folder on the PC, "<folder>/Topside/<…>/<name>"
 * (a clone of the GitHub repository), so Subsurface Desktop finds them there without searching;
 * with folder '' they become relative again. References added in Subsurface stay as they are.
 * Returns the dives that changed.
 */
export function placePictures(logbook: Logbook, folder: string): Dive[] {
  const changed: Dive[] = [];
  for (const dive of logbook.dives) {
    let touched = false;
    const pictures = dive.pictures.map((p) => {
      const key = OWN_PICTURE.exec(p.filename)?.[1];
      const wanted = key && (folder ? `${folder}/${key}` : key);
      if (!wanted || wanted === p.filename) return p;
      touched = true;
      return { ...p, filename: wanted };
    });
    if (touched) {
      dive.pictures = pictures.sort(comparePictures);
      changed.push(dive);
    }
  }
  return changed;
}

/** Letters that do not become ASCII by dropping their accent */
const SPELLED_OUT: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss', æ: 'ae', Æ: 'Ae', ø: 'o', Ø: 'O' };

/**
 * A file name without characters Windows, macOS or Linux reject, and without a path. ASCII only:
 * Subsurface for Windows passes the path of a picture through the ANSI code page and then reads it
 * as UTF-8 (qPrintable() in core/imagedownloader.cpp), so it never finds one with an umlaut in it.
 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const ascii = base
    .normalize('NFC')
    .replace(/[äöüÄÖÜßæÆøØ]/g, (c) => SPELLED_OUT[c]!)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^ -~]/gu, '_');
  const cleaned = ascii.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '').trim();
  return cleaned || 'picture';
}

/** The folder for a dive's pictures: "2026-11-20 10-00 House Reef". */
export function pictureFolder(logbook: Logbook, dive: Dive): string {
  const tm = toTm(dive.when);
  const site = logbook.sites.find((s) => s.uuid === dive.siteUuid)?.name ?? '';
  const name = `${pad4(tm.year)}-${pad2(tm.month)}-${pad2(tm.day)} ${pad2(tm.hour)}-${pad2(tm.minute)}${site ? ` ${site}` : ''}`;
  return safeFileName(name.slice(0, 80));
}

/**
 * The logbook file name for a new picture of `dive`; `taken` are names already in use (in the
 * logbook or about to be added), which get a number appended: "IMG_1 (2).jpg".
 */
export function pictureFileName(logbook: Logbook, dive: Dive, originalName: string, taken: ReadonlySet<string>): string {
  return freeName(`${MEDIA_ROOT}/${pictureFolder(logbook, dive)}/${safeFileName(originalName)}`, taken);
}

/**
 * `filename`, or "<stem> (2)<ext>", "(3)" … in the same folder: the first whose key
 * (pictureKey, lower case) is not in `taken`.
 */
function freeName(filename: string, taken: ReadonlySet<string>): string {
  const slash = filename.lastIndexOf('/');
  const folder = filename.slice(0, slash + 1);
  const name = filename.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let candidate = filename;
  for (let n = 2; taken.has(pictureKey(candidate).toLowerCase()); n++) candidate = `${folder}${stem} (${n})${ext}`;
  return candidate;
}

/** Two pictures of a dive this many seconds apart or closer are taken as the same picture. */
const SAME_MOMENT = 2;

/**
 * New names for pictures that pending edits add, where the logbook meanwhile holds a different
 * picture of the same name: another device added it before this one synced (iPhones call many
 * photos "image.jpg"). Without a new name the reference would be dropped as already there, and
 * the picture would never reach the logbook. A picture the dive already has at the same moment is
 * the same one (added on both devices, or uploaded by an earlier sync) and keeps its name, so it
 * stays a single picture. `taken`: further names in use, such as the pictures on this device.
 * Returns old name → new name; apply it with renamePictures().
 */
export function clashingPictureNames(logbook: Logbook, edits: readonly DiveEdit[], taken: Iterable<string> = []): Map<string, string> {
  // compared by key, so a relative reference and one into a PC folder are the same picture
  const key = (filename: string) => pictureKey(filename).toLowerCase();
  const inLogbook = new Set(logbook.dives.flatMap((d) => d.pictures.map((p) => key(p.filename))));
  const used = new Set([...inLogbook, ...[...taken].map(key)]);
  for (const edit of edits) for (const p of edit.addPictures ?? []) used.add(key(p.filename));
  const renames = new Map<string, string>();
  for (const edit of edits) {
    const dive = logbook.dives.find((d) => d.when === edit.when);
    for (const p of edit.addPictures ?? []) {
      if (!inLogbook.has(key(p.filename))) continue;
      if (dive?.pictures.some((q) => Math.abs(q.offset - p.offset) <= SAME_MOMENT)) continue;
      const name = freeName(p.filename, used);
      used.add(key(name));
      renames.set(p.filename, name);
    }
  }
  return renames;
}

/** The edit with the pictures it adds renamed (see clashingPictureNames); the edit itself if none is. */
export function renamePictures(edit: DiveEdit, renames: ReadonlyMap<string, string>): DiveEdit {
  if (!edit.addPictures?.some((p) => renames.has(p.filename))) return edit;
  return { ...edit, addPictures: edit.addPictures.map((p) => ({ ...p, filename: renames.get(p.filename) ?? p.filename })) };
}

/**
 * Seconds into the dive at which a picture was taken (local time, like Dive.when). Pictures from
 * more than 12 hours around the dive, or without a time, go to the start of the dive.
 */
export function pictureOffset(dive: Dive, takenAt: number | null): number {
  if (takenAt === null) return 0;
  const end = dive.when + (dive.computers[0]?.duration ?? 0);
  if (takenAt < dive.when - 12 * 3600 || takenAt > end + 12 * 3600) return 0;
  return Math.round(takenAt - dive.when);
}

/**
 * When a picture of the dive was taken (local time, like Dive.when), from its place in the dive;
 * null if unknown: pictures without a time are kept at 0, 1, 2 … s (see pictureOffset, addPicture).
 */
export function pictureTime(dive: Dive, picture: Picture): number | null {
  return picture.offset >= 0 && picture.offset < dive.pictures.length ? null : dive.when + picture.offset;
}

/** Seconds into the dive's profile at a time (local, like Dive.when); null outside the profile. */
export function momentInDive(dive: Dive, time: number | null): number | null {
  const end = dive.computers[0]?.samples.at(-1)?.time;
  if (time === null || end === undefined) return null;
  const seconds = time - dive.when;
  return seconds >= 0 && seconds <= end ? seconds : null;
}

/**
 * Add a picture the way Subsurface's add_picture() does (sorted by offset, then file name). In the
 * git format each picture is a file named after its offset, so two pictures cannot share one:
 * a taken offset moves on by a second. Pictures are told apart by their key: a reference that got
 * the PC folder meanwhile (placePictures) is still the same picture.
 */
export function addPicture(dive: Dive, picture: Picture): boolean {
  const key = pictureKey(picture.filename);
  if (dive.pictures.some((p) => pictureKey(p.filename) === key)) return false;
  const added = { ...picture };
  while (dive.pictures.some((p) => p.offset === added.offset)) added.offset++;
  const at = dive.pictures.findIndex((p) => comparePictures(added, p) < 0);
  if (at < 0) dive.pictures.push(added);
  else dive.pictures.splice(at, 0, added);
  return true;
}

export function removePicture(dive: Dive, filename: string): boolean {
  const key = pictureKey(filename);
  const at = dive.pictures.findIndex((p) => pictureKey(p.filename) === key);
  if (at < 0) return false;
  dive.pictures.splice(at, 1);
  return true;
}

/**
 * When a photo was taken, from its Exif data (DateTimeOriginal, else DateTime), as local time in
 * seconds like Dive.when. JPEG only; null if there is no usable date.
 */
export function exifDate(bytes: Uint8Array): number | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1]!;
    const length = (bytes[pos + 2]! << 8) | bytes[pos + 3]!;
    if (marker === 0xda || marker === 0xd9) break; // image data starts: no Exif
    if (marker === 0xe1 && String.fromCharCode(...bytes.subarray(pos + 4, pos + 8)) === 'Exif') {
      return tiffDate(bytes.subarray(pos + 10, pos + 2 + length));
    }
    pos += 2 + length;
  }
  return null;
}

function tiffDate(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (at: number) => (at + 2 <= tiff.length ? view.getUint16(at, little) : 0);
  const u32 = (at: number) => (at + 4 <= tiff.length ? view.getUint32(at, little) : 0);
  /** Tag → value offset (or value) in an IFD */
  const entries = (ifd: number) => {
    const out = new Map<number, { type: number; count: number; value: number }>();
    const n = u16(ifd);
    for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= tiff.length; i++) {
      const at = ifd + 2 + i * 12;
      out.set(u16(at), { type: u16(at + 2), count: u32(at + 4), value: u32(at + 8) });
    }
    return out;
  };
  const text = (entry: { type: number; count: number; value: number } | undefined) => {
    if (!entry || entry.type !== 2 || entry.count < 19 || entry.value + 19 > tiff.length) return null;
    return String.fromCharCode(...tiff.subarray(entry.value, entry.value + 19));
  };
  const ifd0 = entries(u32(4));
  const exifIfd = ifd0.get(0x8769);
  const exif = exifIfd ? entries(exifIfd.value) : new Map();
  const value = text(exif.get(0x9003)) ?? text(exif.get(0x9004)) ?? text(ifd0.get(0x0132));
  const m = value && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const seconds = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) / 1000;
  return Number.isFinite(seconds) && +m[1]! > 1990 ? seconds : null;
}
