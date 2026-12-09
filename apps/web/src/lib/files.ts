/**
 * Files in and out: downloads, and the backup ZIP of a logbook's git files.
 */
import { flattenTree, unflattenTree, type GitTree } from '@topside/core';
import { strFromU8, strToU8, unzipSync, Zip, ZipDeflate, ZipPassThrough, zipSync } from 'fflate';

export function downloadFile(content: Blob | string, name: string, type = 'application/octet-stream'): void {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const BACKUP_MARKER = 'topside-backup.txt';

/** All git files of the logbook in a ZIP, as they are stored in the repository. */
export function backupZip(tree: GitTree, note: string): Uint8Array {
  const entries: Record<string, Uint8Array> = { [BACKUP_MARKER]: strToU8(`${note}\n`) };
  for (const [path, content] of flattenTree(tree)) entries[path] = path.endsWith('/') ? new Uint8Array() : strToU8(content);
  return zipSync(entries, { level: 6 });
}

/** Read a backup ZIP made by backupZip(). */
export function readBackupZip(bytes: Uint8Array): GitTree {
  const entries = unzipSync(bytes);
  if (!(BACKUP_MARKER in entries)) throw new Error('This is not a logbook backup');
  const files: [string, string][] = Object.entries(entries)
    .filter(([path]) => path !== BACKUP_MARKER)
    .map(([path, data]) => [path, path.endsWith('/') ? '' : strFromU8(data)]);
  return unflattenTree(files);
}

/**
 * The full export: the logbook as Subsurface XML plus the pictures at the paths the logbook
 * references, so Subsurface's "Find moved media files" can match them. Images are stored without
 * compression (they are compressed already). The ZIP is built one file at a time into a Blob, so
 * only one picture is in memory at once; with all of them in an array a few hundred photos took
 * more memory than a phone gives a page.
 */
export async function fullExportZip(
  ssrfName: string,
  xml: string,
  pictures: readonly { filename: string; blob: () => Promise<Blob | null> }[],
  readme: string,
): Promise<Blob> {
  const parts: Blob[] = [];
  let chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((error, data) => {
    if (error) failure = error;
    else chunks.push(data);
  });
  // the stream hands its output over while a file is pushed; it goes into a Blob after each file
  const flush = () => {
    if (chunks.length) parts.push(new Blob(chunks as BlobPart[]));
    chunks = [];
  };
  for (const [name, text] of [[ssrfName, xml], ['README.txt', readme]] as const) {
    const file = new ZipDeflate(name, { level: 6 });
    zip.add(file);
    file.push(strToU8(text), true);
  }
  flush();
  for (const picture of pictures) {
    const blob = await picture.blob();
    if (!blob) continue;
    const file = new ZipPassThrough(picture.filename);
    zip.add(file);
    file.push(new Uint8Array(await blob.arrayBuffer()), true);
    flush();
  }
  zip.end();
  flush();
  if (failure) throw failure;
  return new Blob(parts, { type: 'application/zip' });
}

export const today = (): string => new Date().toISOString().slice(0, 10);
