/**
 * Pictures of dives, kept in this browser (IndexedDB). The logbook holds only references; the
 * image is found by the reference's file name. A small preview is stored next to each image.
 */
import { exifDate } from '@topside/core';
import { dbDelete, dbGet, dbSet } from './db.ts';

export interface MediaItem {
  /**
   * The picture's key: the logbook reference from "Topside/" on, "Topside/<folder>/<name>"
   * (pictureKey; the reference may point into a folder on the PC). Also its path on GitHub.
   */
  filename: string;
  /** Dive.when of the dive it belongs to */
  diveWhen: number;
  type: string;
  size: number;
  addedAt: number;
  /** "owner/repo" of the GitHub repository that has this picture */
  onGitHub?: string;
}

interface StoredMedia {
  blob: Blob;
  thumb: Blob | null;
}

const LIST_KEY = 'media';
const key = (filename: string) => `media:${filename}`;

export const loadMediaList = async (): Promise<MediaItem[]> => (await dbGet<MediaItem[]>(LIST_KEY)) ?? [];
export const saveMediaList = (items: MediaItem[]): Promise<void> => dbSet(LIST_KEY, items);

export async function storeMedia(filename: string, blob: Blob): Promise<void> {
  const stored: StoredMedia = { blob, thumb: await thumbnail(blob) };
  await dbSet(key(filename), stored);
}

export async function mediaBlob(filename: string, preview = false): Promise<Blob | null> {
  const stored = await dbGet<StoredMedia>(key(filename));
  return (preview ? (stored?.thumb ?? stored?.blob) : stored?.blob) ?? null;
}

export const deleteMedia = (filename: string): Promise<void> => dbDelete(key(filename));

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
};

/** The image type a file name suggests; '' if unknown (the browser then looks at the bytes). */
export function typeOfName(filename: string): string {
  return TYPES[filename.split('.').pop()?.toLowerCase() ?? ''] ?? '';
}

/** Longest side of a picture after shrinkPicture() */
const MAX_SIDE = 2560;

/**
 * A smaller copy of a large JPEG (longest side 2560 px, quality 0.85), for the GitHub repository:
 * photos of a briefing board stay readable. Other formats keep their bytes, as re-encoding would
 * change the file name the logbook refers to. Returns `blob` itself when nothing gets smaller.
 */
export async function shrinkPicture(blob: Blob): Promise<Blob> {
  if (blob.type !== 'image/jpeg' || blob.size < 1_000_000) return blob;
  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const small = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    return small && small.size < blob.size * 0.9 ? small : blob;
  } catch {
    return blob;
  }
}

/** A JPEG preview at most 480 px wide or high; null if the browser cannot decode the image. */
async function thumbnail(blob: Blob): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
  } catch {
    return null;
  }
}

/**
 * When a file was taken: from its Exif date, else from the file's modification time, as local time
 * in seconds like Dive.when.
 */
export async function takenAt(file: File): Promise<number | null> {
  const exif = exifDate(new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer()));
  if (exif !== null) return exif;
  if (!file.lastModified) return null;
  const date = new Date(file.lastModified);
  return Math.round(file.lastModified / 1000 - date.getTimezoneOffset() * 60);
}
