/**
 * The logbook on this device: an offline copy of the remote logbook (or the only copy, in local
 * mode), plus dives entered but not synced yet. Everything is kept in IndexedDB so the app works
 * without network and without signing in again.
 *
 * Syncing never merges on the device: it fetches the current remote state, applies the pending
 * dives to it and pushes a new commit on top. Nothing is ever overwritten.
 */
import {
  addFiles,
  applyDrafts,
  applyEdit,
  applySiteEdit,
  applyTripEdit,
  clashingPictureNames,
  commitMessageForChanges,
  editableCopy,
  mergeEdits,
  pictureFileName,
  pictureKey,
  pictureOffset,
  placePictures,
  commitMessageForNewDives,
  flattenTree,
  inspect,
  listBranch,
  mergeDives,
  mirrorFiles,
  parseRepo,
  readFile,
  renamePictures,
  repoInfo,
  newSettings,
  parseLogbook,
  serializeLogbook,
  serializeXml,
  SyncError,
  tripBeforeEdits,
  unflattenTree,
  writeTextFile,
  type CommitInfo,
  type Dive,
  type DiveDraft,
  type DiveEdit,
  type DiveSite,
  type SiteEdit,
  type Trip,
  type TripEdit,
  type DiveNote,
  type GitHubTarget,
  type GitTree,
  type Logbook,
  type Remote,
  type TripChoice,
} from '@topside/core';
import { APP_NAME } from './brand.ts';
import { dbChanges, dbDelete, dbGet, dbReplace, dbSet, dbUpdate, persistStorage, type Revisions } from './db.ts';
import { fetchLogbook, freshEnv, initRemote, pushLogbook, remoteHasBranch } from './git.ts';
import { deleteMedia, MEDIA_KEY, mediaBlob, shrinkPicture, storeMedia, takenAt, typeOfName, type MediaItem } from './media.ts';
import {
  credentialId,
  isRemote,
  recallSecret,
  rememberSecret,
  remoteFor,
  requireProxy,
  sourceLabel,
  type RemoteSource,
  type Source,
} from './sources.ts';

/** From apps/web/package.json (vite.config.ts) */
export const APP_VERSION = __APP_VERSION__;

interface StoredWorkspace {
  source: Source;
  files: [string, string][];
  commit: string | null;
  savedAt: number;
  /** inspect() of `files` when they were saved; older versions did not store it */
  problems?: string[];
}

export interface PendingBatch {
  id: string;
  drafts: DiveDraft[];
  trip: TripChoice;
  createdAt: number;
}

export interface ChangeResult {
  added: Dive[];
  skipped: number;
  /** Number of changed dives that were uploaded */
  edited?: number;
  /** What the sync did in the GitHub repository, if one is set up */
  github?: GitHubResult;
}

/**
 * The own GitHub repository for pictures and a copy of the logbook. Kept on this device, token
 * included (the user chose that over typing it in again).
 */
interface GitHubConfig {
  owner: string;
  repo: string;
  token: string;
  /** the repository's default branch, where the pictures go */
  branch: string;
  /**
   * The logbook state last copied (branch "logbook" and LOGBOOK_XML): its commit, or
   * "local <savedAt>". Replaces "mirrored", which was set before the XML copy existed.
   */
  copied?: string;
  /**
   * The folder on the PC with a clone of the repository; Topside's picture references point
   * into it. Shared by all devices through SETTINGS_FILE in the repository; '' or missing: none.
   */
  pcFolder?: string;
}

export interface GitHubResult {
  /** pictures uploaded */
  pictures: number;
  /** what went wrong; the logbook sync itself still counts as done */
  error?: unknown;
}

/** Why a GitHub repository was not accepted. */
export class GitHubSetupError extends Error {
  readonly reason: 'invalid' | 'public' | 'read-only' | 'folder';
  constructor(reason: 'invalid' | 'public' | 'read-only' | 'folder') {
    super(reason);
    this.reason = reason;
  }
}

/** The branch of the GitHub repository with the copy of the logbook */
const LOGBOOK_BRANCH = 'logbook';
/** Settings all devices share, on the repository's default branch */
const SETTINGS_FILE = 'topside.json';
/** The logbook as Subsurface XML, on the default branch: opens in Subsurface Desktop from the clone */
const LOGBOOK_XML = 'logbook.ssrf';

/**
 * A folder on a PC as written into picture references: forward slashes, no slash at the end, and
 * without a last "/Topside" (the references add that). null if it is not an absolute path.
 */
function normalizeFolder(path: string): string | null {
  const folder = path.trim().replace(/\\/g, '/').replace(/\/+$/, '').replace(/\/Topside$/i, '');
  if (folder === '') return '';
  return /^(?:[A-Za-z]:\/|\/)/.test(folder) ? folder : null;
}

/** Pictures per upload commit, at most about this many bytes (all are held in memory) */
const UPLOAD_BATCH_BYTES = 20_000_000;

/** Message of the SyncError thrown when the password prompt is cancelled. */
export const NO_PASSWORD = 'No password given';

/** The remote branch does not exist yet (new, empty repository). */
export class EmptyRemoteError extends Error {}

const WORKSPACE_KEY = 'workspace';
const PENDING_KEY = 'pending';
const EDITS_KEY = 'edits';
const SITE_EDITS_KEY = 'siteEdits';
const TRIP_EDITS_KEY = 'tripEdits';
const NOTES_KEY = 'notes';
const ADD_INPUT_KEY = 'addInput';
const GITHUB_KEY = 'github';
/** Everything all tabs of the app share (see refresh); the input of the "New" page is each tab's own */
const SHARED_KEYS = [WORKSPACE_KEY, PENDING_KEY, EDITS_KEY, SITE_EDITS_KEY, TRIP_EDITS_KEY, NOTES_KEY, MEDIA_KEY, GITHUB_KEY];
/** localStorage, like the other settings of this device */
const AUTO_UPLOAD_KEY = 'topside.autoUpload';
const FETCH_PICTURES_KEY = 'topside.fetchPictures';

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // private mode: not remembered
  }
}

/** What is typed on the "New" page before uploading, kept so that leaving the page loses nothing. */
export interface AddInput {
  drafts: DiveDraft[];
  /** draft key → id of the note that filled it */
  noteFor: Record<string, string>;
  trip: TripChoice;
}

/** Two edits of the same dive as one (see mergeEdits). */
function mergeEdit(edits: DiveEdit[], edit: DiveEdit): DiveEdit[] {
  const earlier = edits.find((e) => e.when === edit.when);
  return earlier ? edits.map((e) => (e === earlier ? mergeEdits(earlier, edit) : e)) : [...edits, edit];
}

function mergeSiteEdit(edits: SiteEdit[], edit: SiteEdit): SiteEdit[] {
  const earlier = edits.find((e) => e.uuid === edit.uuid);
  return earlier ? edits.map((e) => (e === earlier ? { ...earlier, ...edit } : e)) : [...edits, edit];
}

/**
 * `list` without the entries of `gone`. Compared by content: the stored list holds other objects
 * than the ones the pages or a running sync got.
 */
function without<T>(list: readonly T[], gone: readonly T[]): T[] {
  const texts = new Set(gone.map((x) => JSON.stringify(x)));
  return texts.size === 0 ? [...list] : list.filter((x) => !texts.has(JSON.stringify(x)));
}

export function emptyLogbook(): Logbook {
  return { settings: { ...newSettings(), units: 'METRIC' }, sites: [], filterPresets: [], trips: [], dives: [] };
}

function commitInfo(remote: Remote, message: string): CommitInfo {
  const email = remote.username.includes('@') ? remote.username : `${remote.username}@topside.invalid`;
  return { message, authorName: APP_NAME, authorEmail: email };
}

const agent = () => `${APP_NAME}:${APP_VERSION}:${navigator.platform || 'web'}`;

class Workspace {
  loaded = $state(false);
  source = $state.raw<Source | null>(null);
  tree = $state.raw<GitTree | null>(null);
  commit = $state<string | null>(null);
  savedAt = $state(0);
  pending = $state.raw<PendingBatch[]>([]);
  /** Changes to dives already in the logbook, not synced yet. */
  edits = $state.raw<DiveEdit[]>([]);
  /** Changes to dive sites, not synced yet. */
  siteEdits = $state.raw<SiteEdit[]>([]);
  /** Changes to trips, not synced yet; applied in order (a trip is named by its location) */
  tripEdits = $state.raw<TripEdit[]>([]);
  /** Notes for dives whose FIT file does not exist yet. Kept on this device only. */
  notes = $state.raw<DiveNote[]>([]);
  /** Pictures kept on this device */
  media = $state.raw<MediaItem[]>([]);
  /** Why the current logbook must not be written. */
  problems = $state.raw<string[]>([]);
  /** The own GitHub repository for pictures and a logbook copy, if set up on this device */
  github = $state.raw<GitHubConfig | null>(null);
  githubRepo = $derived(this.github ? `${this.github.owner}/${this.github.repo}` : '');
  /** Where Topside's picture references point on the PC; '' for relative references */
  pcFolder = $derived(this.github?.pcFolder ?? '');
  /** Upload each change right away (otherwise only with "Sync"). A setting of this device. */
  autoUpload = $state(readFlag(AUTO_UPLOAD_KEY, true));

  setAutoUpload(on: boolean): void {
    this.autoUpload = on;
    writeFlag(AUTO_UPLOAD_KEY, on);
  }

  /** After a sync, fetch every picture of the logbook from GitHub (otherwise only when shown). */
  fetchPictures = $state(readFlag(FETCH_PICTURES_KEY, true));
  /** The background download after a sync: pictures done and planned; 0 / 0 when none runs */
  picturesFetched = $state(0);
  picturesToFetch = $state(0);

  setFetchPictures(on: boolean): void {
    this.fetchPictures = on;
    writeFlag(FETCH_PICTURES_KEY, on);
    if (on) void this.fetchMissingPictures();
  }

  /** The secret for the current source, in memory only. */
  private secret: string | null = null;
  /** Set by the UI: asks the user for a password or token. */
  askSecret: ((label: string) => Promise<string | null>) | null = null;

  /**
   * The stored logbook, parsed once per state. Never change it: changes go to an editableCopy(),
   * which shares the samples with it.
   */
  logbook = $derived(this.tree ? parseLogbook(this.tree).logbook : null);

  /** The logbook with pending dives and edits applied, and which dives are not synced. */
  view = $derived.by(() => {
    if (!this.logbook) return null;
    const logbook = editableCopy(this.logbook);
    const pendingDives = new Set<Dive>();
    for (const batch of this.pending) {
      try {
        for (const d of applyDrafts(logbook, batch.drafts, batch.trip).added) pendingDives.add(d);
      } catch {
        // a chosen trip vanished; shown again after the next sync
      }
    }
    for (const edit of this.edits) {
      const dive = applyEdit(logbook, edit);
      if (dive) pendingDives.add(dive);
    }
    for (const edit of this.siteEdits) applySiteEdit(logbook, edit);
    for (const edit of this.tripEdits) applyTripEdit(logbook, edit);
    return { logbook, pendingDives };
  });

  pendingCount = $derived(this.pending.reduce((n, b) => n + b.drafts.length, 0) + this.edits.length + this.siteEdits.length + this.tripEdits.length);

  /** The stored logbook's state, as the GitHub copy remembers it: its commit, or "local <savedAt>" */
  private logbookState = $derived(this.commit ?? `local ${this.savedAt}`);

  /** GitHub lacks the copy of the stored logbook or one of its pictures that this device has. */
  githubBehind = $derived.by(() => {
    const config = this.github;
    if (!config || !this.logbook) return false;
    if (config.copied !== this.logbookState) return true;
    const repo = this.githubRepo;
    const referenced = new Set(this.logbook.dives.flatMap((d) => d.pictures.map((p) => pictureKey(p.filename))));
    return this.media.some((m) => m.onGitHub !== repo && referenced.has(m.filename));
  });

  /** Something of this device is not uploaded yet: what "Sync" would send. */
  toUpload = $derived(this.pendingCount > 0 || this.githubBehind);
  label = $derived(this.source ? sourceLabel(this.source) : '');

  async load(): Promise<void> {
    try {
      await this.refresh();
    } finally {
      this.loaded = true;
    }
  }

  /** Revisions of the shared values this tab holds */
  private revisions: Revisions = {};

  /**
   * Take over what another tab of the app stored meanwhile. Costs next to nothing when there is
   * nothing new, so it runs before each change and whenever the tab comes to the front.
   */
  async refresh(): Promise<void> {
    for (const { key, value, revision } of await dbChanges(SHARED_KEYS, this.revisions)) {
      this.revisions[key] = revision;
      if (key === WORKSPACE_KEY) this.takeWorkspace(value as StoredWorkspace | undefined);
      else if (key === PENDING_KEY) this.pending = (value as PendingBatch[] | undefined) ?? [];
      else if (key === EDITS_KEY) this.edits = (value as DiveEdit[] | undefined) ?? [];
      else if (key === SITE_EDITS_KEY) this.siteEdits = (value as SiteEdit[] | undefined) ?? [];
      else if (key === TRIP_EDITS_KEY) this.tripEdits = (value as TripEdit[] | undefined) ?? [];
      else if (key === NOTES_KEY) this.notes = (value as DiveNote[] | undefined) ?? [];
      else if (key === MEDIA_KEY) this.media = (value as MediaItem[] | undefined) ?? [];
      else if (key === GITHUB_KEY) this.github = (value as GitHubConfig | undefined) ?? null;
    }
  }

  private takeWorkspace(stored: StoredWorkspace | undefined): void {
    const source = stored?.source ?? null;
    // the password belongs to the account used so far
    if (JSON.stringify(source) !== JSON.stringify(this.source)) this.secret = null;
    this.source = source;
    this.tree = stored ? unflattenTree(stored.files) : null;
    this.commit = stored?.commit ?? null;
    this.savedAt = stored?.savedAt ?? 0;
    // the check is stored with the logbook; parsing and writing it again here took seconds
    this.problems = stored ? (stored.problems ?? inspect(this.tree!).problems) : [];
  }

  /** Change a shared list as it is stored now, which may differ from what this tab holds. */
  private async update<T>(key: string, change: (stored: T[]) => T[]): Promise<T[]> {
    const { value, revision } = await dbUpdate<T[]>(key, (stored) => change(stored ?? []));
    this.revisions[key] = revision;
    return value ?? [];
  }

  /** Set a shared value whatever is stored; undefined deletes it. */
  private async replace(key: string, value: unknown): Promise<void> {
    this.revisions[key] = await dbReplace(key, value);
  }

  /**
   * Keep `tree` as the logbook on this device. `problems` is what inspect() says about it; the
   * callers know it already (a fetched snapshot was inspected, and Topside's own output of a
   * logbook that passed the check needs none). Remote writes are checked again on every fetch.
   */
  private async save(source: Source, tree: GitTree, commit: string | null, problems: string[]): Promise<void> {
    const stored: StoredWorkspace = { source, files: [...flattenTree(tree)], commit, savedAt: Date.now(), problems };
    await this.replace(WORKSPACE_KEY, stored);
    this.source = source;
    this.tree = tree;
    this.commit = commit;
    this.savedAt = stored.savedAt;
    this.problems = problems;
    void persistStorage();
  }

  /** A copy of the stored logbook to change (local mode). */
  private editable(): Logbook {
    if (!this.logbook) throw new Error('No logbook');
    return editableCopy(this.logbook);
  }

  private async updatePending(change: (pending: PendingBatch[]) => PendingBatch[]): Promise<void> {
    this.pending = await this.update(PENDING_KEY, change);
  }

  private async updateEdits(change: (edits: DiveEdit[]) => DiveEdit[]): Promise<void> {
    this.edits = await this.update(EDITS_KEY, change);
  }

  private async updateSiteEdits(change: (edits: SiteEdit[]) => SiteEdit[]): Promise<void> {
    this.siteEdits = await this.update(SITE_EDITS_KEY, change);
  }

  private async updateTripEdits(change: (edits: TripEdit[]) => TripEdit[]): Promise<void> {
    this.tripEdits = await this.update(TRIP_EDITS_KEY, change);
  }

  private async updateNotes(change: (notes: DiveNote[]) => DiveNote[]): Promise<void> {
    this.notes = await this.update(NOTES_KEY, change);
  }

  /** The list of pictures on this device; downloads change it alongside other work. */
  private async updateMedia(change: (media: MediaItem[]) => MediaItem[]): Promise<void> {
    this.media = await this.update(MEDIA_KEY, change);
  }

  // ---- Notes ------------------------------------------------------------------------------------

  async saveNote(note: DiveNote): Promise<void> {
    const saved = structuredClone(note);
    await this.updateNotes((notes) => [...notes.filter((n) => n.id !== saved.id), saved].sort((a, b) => a.when - b.when));
    void persistStorage();
  }

  loadAddInput(): Promise<AddInput | undefined> {
    return dbGet<AddInput>(ADD_INPUT_KEY);
  }

  /** Keep the input of the "New" page; null when there is nothing left to upload. */
  async saveAddInput(input: AddInput | null): Promise<void> {
    if (input) await dbSet(ADD_INPUT_KEY, input);
    else await dbDelete(ADD_INPUT_KEY);
  }

  async deleteNotes(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.updateNotes((notes) => notes.filter((n) => !ids.includes(n.id)));
  }

  // ---- Secrets --------------------------------------------------------------------------------

  /**
   * Set when the server rejected the password: the password manager's copy is then skipped and
   * the user is asked, otherwise a changed password could never be typed in (Chrome hands the
   * stored one over without asking).
   */
  private askAgain = false;

  private async secretFor(source: RemoteSource): Promise<string> {
    if (this.secret) return this.secret;
    if (!this.askAgain) {
      const recalled = await recallSecret(credentialId(source));
      if (recalled) return (this.secret = recalled);
    }
    const asked = await this.askSecret?.(sourceLabel(source));
    if (!asked) throw new SyncError('auth', NO_PASSWORD);
    return asked;
  }

  /** The server accepted `secret`. */
  private accepted(secret: string): void {
    this.secret = secret;
    this.askAgain = false;
  }

  /** Runs an operation on the current remote; a rejected password is forgotten. */
  private async withCurrentSecret<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SyncError && error.kind === 'auth') {
        this.secret = null;
        this.askAgain = true;
      }
      throw error;
    }
  }

  // ---- Setting up -----------------------------------------------------------------------------

  /** Connect to a remote and keep its logbook. Throws EmptyRemoteError for an empty repository. */
  async connect(source: RemoteSource, secret: string): Promise<void> {
    await requireProxy();
    const remote = remoteFor(source, secret);
    if (!(await remoteHasBranch(await freshEnv(), remote))) throw new EmptyRemoteError();
    const snapshot = await fetchLogbook(await freshEnv(), remote);
    this.accepted(secret);
    await this.save(source, snapshot.tree, snapshot.commit, snapshot.problems);
    await rememberSecret(credentialId(source), secret, sourceLabel(source));
  }

  /** Start an empty remote repository with `logbook`, then connect to it. */
  async createRemote(source: RemoteSource, secret: string, logbook: Logbook): Promise<void> {
    await requireProxy();
    const remote = remoteFor(source, secret);
    await initRemote(await freshEnv(), remote, logbook, commitInfo(remote, `Start logbook\n\nCreated by ${agent()}\n`));
    await this.connect(source, secret);
  }

  /** Keep a logbook on this device only. */
  async startLocal(logbook: Logbook): Promise<void> {
    await this.save({ kind: 'local' }, serializeLogbook(logbook), null, []);
  }

  /**
   * Delete everything on this device. With `keepDeviceData` the dive notes and pictures stay
   * (switching to a copy of the same logbook).
   */
  async signOut(keepDeviceData = false): Promise<void> {
    await this.refresh();
    for (const key of [WORKSPACE_KEY, PENDING_KEY, EDITS_KEY, SITE_EDITS_KEY, TRIP_EDITS_KEY]) await this.replace(key, undefined);
    if (!keepDeviceData) {
      await this.replace(NOTES_KEY, undefined);
      await dbDelete(ADD_INPUT_KEY);
      this.notes = [];
      for (const item of this.media) await deleteMedia(item.filename);
      await this.updateMedia(() => []);
      await this.replace(GITHUB_KEY, undefined);
      this.github = null;
    }
    this.source = null;
    this.tree = null;
    this.commit = null;
    this.pending = [];
    this.edits = [];
    this.siteEdits = [];
    this.tripEdits = [];
    this.problems = [];
    this.secret = null;
    navigator.credentials?.preventSilentAccess?.();
  }

  // ---- Adding dives -----------------------------------------------------------------------------

  /**
   * Add new dives. In local mode they go straight into the logbook; otherwise they are kept as
   * pending and uploaded by sync().
   */
  async addDives(drafts: DiveDraft[], trip: TripChoice): Promise<ChangeResult> {
    await this.refresh();
    if (!this.source || !this.tree) throw new Error('No logbook');
    if (this.source.kind === 'local') {
      const logbook = this.editable();
      const { added, duplicates } = applyDrafts(logbook, drafts, trip);
      await this.save(this.source, serializeLogbook(logbook), null, []);
      return { added, skipped: duplicates.length };
    }
    const batch: PendingBatch = { id: crypto.randomUUID(), drafts: structuredClone(drafts), trip: this.view ? tripBeforeEdits(structuredClone(trip), this.tripEdits, this.view.logbook) : structuredClone(trip), createdAt: Date.now() };
    await this.updatePending((pending) => [...pending, batch]);
    return { added: [], skipped: 0 };
  }

  // ---- Dropping changes that are not synced yet ----------------------------------------------

  /** Drop new dives that are not synced yet, with their changes and their pictures on this device. */
  async discardBatch(batch: PendingBatch): Promise<void> {
    const whens = new Set(batch.drafts.map((d) => d.fit.dive.when));
    await this.updatePending((pending) => pending.filter((b) => b.id !== batch.id));
    await this.updateEdits((edits) => edits.filter((e) => !whens.has(e.when)));
    await this.dropMedia((m) => whens.has(m.diveWhen));
  }

  /** Drop a change of a dive; pictures it added stay off the dive and leave this device. */
  async discardEdit(edit: DiveEdit): Promise<void> {
    await this.updateEdits((edits) => without(edits, [edit]));
    const added = new Set((edit.addPictures ?? []).map((p) => pictureKey(p.filename)));
    await this.dropMedia((m) => added.has(m.filename));
  }

  async discardSiteEdit(edit: SiteEdit): Promise<void> {
    await this.updateSiteEdits((edits) => without(edits, [edit]));
  }

  async discardTripEdit(edit: TripEdit): Promise<void> {
    await this.updateTripEdits((edits) => without(edits, [edit]));
  }

  /** Drop everything that is not synced yet. */
  async discardPending(): Promise<void> {
    await this.refresh();
    for (const batch of this.pending) await this.discardBatch(batch);
    for (const edit of this.edits) await this.discardEdit(edit);
    await this.updateSiteEdits(() => []);
    await this.updateTripEdits(() => []);
  }

  /** Keep pictures on this device under the names a sync gave them (see clashingPictureNames). */
  private async renameMedia(renames: ReadonlyMap<string, string>): Promise<void> {
    for (const [fromName, toName] of renames) {
      const from = pictureKey(fromName);
      const to = pictureKey(toName);
      const item = this.media.find((m) => m.filename === from);
      if (!item) continue;
      const blob = await mediaBlob(from);
      if (blob) await storeMedia(to, blob);
      await deleteMedia(from);
      await this.updateMedia((media) => media.map((m) => (m.filename === from ? { filename: to, diveWhen: m.diveWhen, type: m.type, size: m.size, addedAt: m.addedAt } : m)));
    }
  }

  private async dropMedia(drop: (item: MediaItem) => boolean): Promise<void> {
    const gone = this.media.filter(drop);
    if (gone.length === 0) return;
    for (const item of gone) await deleteMedia(item.filename);
    await this.updateMedia((media) => media.filter((m) => !drop(m)));
  }

  // ---- Editing dives ----------------------------------------------------------------------------

  /**
   * Change a dive. In local mode the logbook changes directly; otherwise the edit is kept and
   * uploaded by sync(), applied to the then current state of the remote logbook.
   */
  async editDive(edit: DiveEdit): Promise<void> {
    await this.refresh();
    if (!this.source || !this.tree) throw new Error('No logbook');
    if (this.source.kind === 'local') {
      const logbook = this.editable();
      if (!applyEdit(logbook, edit)) throw new Error('This dive is no longer in the logbook');
      await this.save(this.source, serializeLogbook(logbook), null, []);
      return;
    }
    const added = structuredClone(edit);
    await this.updateEdits((edits) => mergeEdit(edits, added));
  }

  /**
   * Delete a dive. One that is not synced yet is simply dropped from the pending dives; its
   * pictures on this device go as well.
   */
  async deleteDive(dive: Dive): Promise<void> {
    await this.refresh();
    if (!this.source || !this.tree) throw new Error('No logbook');
    const when = dive.when;
    const pendingNew = this.pending.some((b) => b.drafts.some((d) => d.fit.dive.when === when));
    if (pendingNew) {
      await this.updatePending((pending) =>
        pending.map((b) => ({ ...b, drafts: b.drafts.filter((d) => d.fit.dive.when !== when) })).filter((b) => b.drafts.length > 0),
      );
      await this.updateEdits((edits) => edits.filter((e) => e.when !== when));
    } else {
      await this.editDive({ when, changes: {}, delete: true });
    }
    await this.dropMedia((m) => m.diveWhen === when);
  }

  /** Rename a trip or change its notes; like editDive(). */
  async editTrip(edit: TripEdit): Promise<void> {
    await this.refresh();
    if (!this.source || !this.tree) throw new Error('No logbook');
    if (this.source.kind === 'local') {
      const logbook = this.editable();
      if (!applyTripEdit(logbook, edit)) throw new Error('This trip is no longer in the logbook');
      await this.save(this.source, serializeLogbook(logbook), null, []);
      return;
    }
    const added = structuredClone(edit);
    await this.updateTripEdits((edits) => [...edits, added]);
  }

  /** Change a dive site; like editDive(). Only sites that are already synced can be changed. */
  async editSite(edit: SiteEdit): Promise<void> {
    await this.refresh();
    if (!this.source || !this.tree) throw new Error('No logbook');
    if (this.source.kind === 'local') {
      const logbook = this.editable();
      if (!applySiteEdit(logbook, edit)) throw new Error('This dive site is no longer in the logbook');
      await this.save(this.source, serializeLogbook(logbook), null, []);
      return;
    }
    const added = structuredClone(edit);
    await this.updateSiteEdits((edits) => mergeSiteEdit(edits, added));
  }

  // ---- Pictures ---------------------------------------------------------------------------------

  /**
   * Keep pictures on this device and add references to them to the dive. The reference is a logbook
   * change like any edit: direct in local mode, otherwise uploaded with the next sync.
   */
  async addPictures(dive: Dive, files: readonly File[]): Promise<number> {
    await this.refresh();
    const logbook = this.view?.logbook;
    if (!logbook || files.length === 0) return 0;
    const taken = new Set([...logbook.dives.flatMap((d) => d.pictures), ...this.media].map((p) => pictureKey(p.filename).toLowerCase()));
    const folder = this.pcFolder;
    const added: MediaItem[] = [];
    const pictures = [];
    for (const file of files) {
      // "Topside/<date time site>/<name>": the key on this device and the path on GitHub
      const key = pictureFileName(logbook, dive, file.name, taken);
      taken.add(key.toLowerCase());
      await storeMedia(key, file);
      added.push({ filename: key, diveWhen: dive.when, type: file.type, size: file.size, addedAt: Date.now() });
      pictures.push({ offset: pictureOffset(dive, await takenAt(file)), filename: folder ? `${folder}/${key}` : key, location: null });
    }
    await this.updateMedia((media) => [...media, ...added]);
    void persistStorage();
    await this.editDive({ when: dive.when, changes: {}, addPictures: pictures });
    return added.length;
  }

  /** Remove a picture reference from the dive, and the picture from this device. */
  async removePicture(dive: Dive, filename: string): Promise<void> {
    await this.editDive({ when: dive.when, changes: {}, removePictures: [filename] });
    const key = pictureKey(filename);
    await deleteMedia(key);
    await this.updateMedia((media) => media.filter((m) => m.filename !== key));
  }

  mediaBlob(filename: string, preview = false): Promise<Blob | null> {
    return mediaBlob(filename, preview);
  }

  /** Whether a site can be edited: it must exist in the synced logbook, not only in a pending dive. */
  isSyncedSite(uuid: number): boolean {
    return this.logbook?.sites.some((s) => s.uuid === uuid) ?? false;
  }

  // ---- Syncing ----------------------------------------------------------------------------------

  /** The remote operation that runs now; the next one waits for it. */
  private running: Promise<unknown> = Promise.resolve();

  /** Remote operations run one after the other, so two syncs never work on the same changes. */
  private queued<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.running.then(operation, operation);
    this.running = result.catch(() => undefined);
    return result;
  }

  /**
   * Fetch the remote state, apply pending dives, push. Retries once if the remote moved on. Then
   * bring the GitHub repository up to date (also in local mode); its errors do not fail the sync.
   */
  sync(): Promise<ChangeResult> {
    return this.queued(async () => {
      // another tab may have uploaded or added something
      await this.refresh();
      const source = this.source;
      if (this.github) await this.readRepoSettings();
      const result: ChangeResult = source && isRemote(source) ? await this.withCurrentSecret(() => this.syncNow()) : await this.placeLocalPictures();
      if (this.github) {
        result.github = await this.syncGitHubNow();
        void this.fetchMissingPictures();
      }
      return result;
    });
  }

  /**
   * Forget the changes a sync uploaded. Changes made while it ran, also in another tab, stay for
   * the next one (an edit of the same dive replaces the uploaded one by a merged edit, which is
   * applied again then).
   */
  private async forgetSynced(synced: { pending: PendingBatch[]; edits: DiveEdit[]; siteEdits: SiteEdit[]; tripEdits: TripEdit[] }): Promise<void> {
    await this.updatePending((pending) => without(pending, synced.pending));
    await this.updateEdits((edits) => without(edits, synced.edits));
    await this.updateSiteEdits((edits) => without(edits, synced.siteEdits));
    await this.updateTripEdits((edits) => without(edits, synced.tripEdits));
  }

  private async syncNow(): Promise<ChangeResult> {
    const source = this.source;
    if (!source || !isRemote(source)) throw new Error('Nothing to sync');
    await requireProxy();
    const secret = await this.secretFor(source);
    const remote = remoteFor(source, secret);
    for (let attempt = 1; ; attempt++) {
      const env = await freshEnv();
      const snapshot = await fetchLogbook(env, remote);
      this.accepted(secret);
      if (snapshot.problems.length > 0) {
        await this.save(source, snapshot.tree, snapshot.commit, snapshot.problems);
        throw new SyncError('unsupported', snapshot.problems[0]!);
      }
      // fetched for this sync only, so it can take the changes directly
      const logbook = snapshot.logbook;
      const synced = { pending: this.pending, edits: this.edits, siteEdits: this.siteEdits, tripEdits: this.tripEdits };
      const added: Dive[] = [];
      const edited: Dive[] = [];
      let skipped = 0;
      for (const batch of synced.pending) {
        const result = applyDrafts(logbook, batch.drafts, batch.trip);
        added.push(...result.added);
        skipped += result.duplicates.length;
      }
      const deleted: Dive[] = [];
      // a picture whose name another device used meanwhile goes up under a new one
      const renames = clashingPictureNames(logbook, synced.edits, this.media.map((m) => m.filename));
      for (const edit of synced.edits) {
        // an edit of a dive that was deleted elsewhere meanwhile is dropped
        const dive = applyEdit(logbook, renamePictures(edit, renames));
        if (!dive) skipped++;
        else if (edit.delete) deleted.push(dive);
        else edited.push(dive);
      }
      const sites: DiveSite[] = [];
      for (const edit of synced.siteEdits) {
        const site = applySiteEdit(logbook, edit);
        if (site) sites.push(site);
      }
      const trips: Trip[] = [];
      for (const edit of synced.tripEdits) {
        const trip = applyTripEdit(logbook, edit);
        if (trip) trips.push(trip);
      }
      // pictures added elsewhere (or before the PC folder was set) point into the PC folder too
      const folder = this.pcFolder;
      if (folder) for (const dive of placePictures(logbook, folder)) if (!edited.includes(dive) && !added.includes(dive)) edited.push(dive);
      const changes = edited.length + deleted.length + sites.length + new Set(trips).size;
      if (added.length === 0 && changes === 0) {
        await this.save(source, snapshot.tree, snapshot.commit, []);
        await this.forgetSynced(synced);
        return { added, skipped, edited: 0 };
      }
      try {
        const message = commitMessageForChanges(logbook, added, edited, agent(), { sites, trips, deleted });
        const commit = await pushLogbook(env, remote, snapshot, logbook, commitInfo(remote, message));
        await this.save(source, serializeLogbook(logbook), commit, []);
        await this.renameMedia(renames);
        await this.forgetSynced(synced);
        await rememberSecret(credentialId(source), secret, sourceLabel(source));
        return { added, skipped, edited: changes };
      } catch (error) {
        if (error instanceof SyncError && error.kind === 'conflict' && attempt < 2) continue;
        throw error;
      }
    }
  }

  // ---- GitHub -----------------------------------------------------------------------------------

  /** Local mode: point the pictures into the PC folder, as a sync does for a remote logbook. */
  private async placeLocalPictures(): Promise<ChangeResult> {
    await this.refresh();
    const folder = this.pcFolder;
    if (!folder || !this.source || !this.logbook) return { added: [], skipped: 0 };
    const logbook = this.editable();
    const moved = placePictures(logbook, folder);
    if (moved.length > 0) await this.save(this.source, serializeLogbook(logbook), null, []);
    return { added: [], skipped: 0, edited: moved.length };
  }

  /** The shared settings from the repository; on failure (offline) the ones known so far. */
  private async readRepoSettings(): Promise<void> {
    const config = this.github;
    if (!config) return;
    try {
      // runs before the logbook sync, so a dead connection must not hold that up for long
      const quick: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) });
      const bytes = await readFile({ ...this.target(config), fetch: quick }, config.branch, SETTINGS_FILE);
      let folder = '';
      if (bytes) {
        const value = (JSON.parse(new TextDecoder().decode(bytes)) as { pcFolder?: unknown }).pcFolder;
        folder = (typeof value === 'string' ? normalizeFolder(value) : null) ?? '';
      }
      if (folder !== (config.pcFolder ?? '') && this.github === config) await this.saveGitHub({ ...config, pcFolder: folder });
    } catch {
      // offline, or not readable: keep the folder known so far
    }
  }

  /**
   * Set the folder on the PC where the repository is cloned ('' for none), for all devices: it is
   * stored in the repository. The next sync points the pictures' references into it.
   */
  setPcFolder(path: string): Promise<void> {
    const folder = normalizeFolder(path);
    if (folder === null) return Promise.reject(new GitHubSetupError('folder'));
    return this.queued(async () => {
      const config = this.github;
      if (!config) throw new Error('No GitHub repository');
      const text = `${JSON.stringify({ pcFolder: folder }, null, 2)}\n`;
      const message = `${folder ? 'Set' : 'Clear'} the picture folder on the PC\n\nCreated by ${agent()}\n`;
      await writeTextFile(this.target(config), config.branch, SETTINGS_FILE, text, message);
      if (this.github === config) await this.saveGitHub({ ...config, pcFolder: folder });
    });
  }

  /** Pictures GitHub did not have (or could not send) since the last sync; not asked for again until then. */
  private notOnGitHub = new Set<string>();
  /** Pictures being downloaded */
  private fetching = new Map<string, Promise<boolean>>();

  private target(config: GitHubConfig): GitHubTarget {
    return { owner: config.owner, repo: config.repo, token: config.token };
  }

  private async saveGitHub(config: GitHubConfig | null): Promise<void> {
    await this.replace(GITHUB_KEY, config ?? undefined);
    this.github = config;
    this.notOnGitHub.clear();
  }

  /** Whether this picture is in the GitHub repository set up now. */
  isOnGitHub(item: MediaItem): boolean {
    return item.onGitHub !== undefined && item.onGitHub === this.githubRepo;
  }

  /**
   * Use a private GitHub repository for pictures and a copy of the logbook, then bring it up to
   * date. Throws GitHubSetupError or GitHubError.
   */
  async connectGitHub(spec: string, token: string): Promise<GitHubResult> {
    const name = parseRepo(spec);
    if (!name) throw new GitHubSetupError('invalid');
    const target: GitHubTarget = { ...name, token: token.trim() };
    const info = await repoInfo(target);
    // the logbook holds names of people
    if (!info.private) throw new GitHubSetupError('public');
    if (!info.canWrite) throw new GitHubSetupError('read-only');
    await this.saveGitHub({ owner: name.owner, repo: name.repo, token: target.token, branch: info.defaultBranch });
    await this.readRepoSettings();
    const result = await this.queued(() => this.syncGitHubNow());
    void this.fetchMissingPictures();
    return result;
  }

  /** Forget the repository and its token on this device; nothing in the repository changes. */
  disconnectGitHub(): Promise<void> {
    return this.saveGitHub(null);
  }

  /**
   * Upload the pictures of the synced logbook that are on this device but not in the repository,
   * and copy the logbook when it changed since the last copy: its files to the branch "logbook",
   * as Subsurface XML to LOGBOOK_XML. Never throws: an error is returned with what was done until then.
   */
  private async syncGitHubNow(): Promise<GitHubResult> {
    const config = this.github;
    const { tree, logbook, commit, logbookState: state } = this;
    if (!config || !tree || !logbook) return { pictures: 0 };
    const target = this.target(config);
    const repo = `${config.owner}/${config.repo}`;
    let pictures = 0;
    try {
      const referenced = new Set(logbook.dives.flatMap((d) => d.pictures.map((p) => pictureKey(p.filename))));
      const todo = this.media.filter((m) => m.onGitHub !== repo && referenced.has(m.filename));
      if (todo.length > 0) {
        const there = (await listBranch(target, config.branch))?.files ?? new Map<string, string>();
        await this.markOnGitHub(todo.filter((m) => there.has(m.filename)).map((m) => m.filename), repo);
        let batch: { path: string; data: Uint8Array }[] = [];
        let size = 0;
        const send = async () => {
          const message = `Add ${batch.length === 1 ? 'picture' : `${batch.length} pictures`}\n\nCreated by ${agent()}\n`;
          pictures += (await addFiles(target, config.branch, batch, message)).length;
          await this.markOnGitHub(batch.map((f) => f.path), repo);
          batch = [];
          size = 0;
        };
        for (const item of todo) {
          if (there.has(item.filename)) continue;
          const blob = await this.uploadCopy(item);
          if (!blob) continue;
          batch.push({ path: item.filename, data: new Uint8Array(await blob.arrayBuffer()) });
          size += blob.size;
          if (size >= UPLOAD_BATCH_BYTES) await send();
        }
        if (batch.length > 0) await send();
      }
      if (config.copied !== state) {
        const message = `Copy of the logbook${commit ? ` at ${commit.slice(0, 12)}` : ''}\n\nCreated by ${agent()}\n`;
        await mirrorFiles(target, LOGBOOK_BRANCH, flattenTree(tree), message);
        await writeTextFile(target, config.branch, LOGBOOK_XML, serializeXml(logbook), message);
        // not if the repository was disconnected or changed meanwhile
        if (this.github?.owner === config.owner && this.github.repo === config.repo) await this.saveGitHub({ ...this.github, copied: state });
      }
      this.notOnGitHub.clear();
      return { pictures };
    } catch (error) {
      return { pictures, error };
    }
  }

  private prefetching = false;

  /**
   * Fetch the pictures of the logbook that are in the repository but not on this device, newest
   * dives first. Runs in the background after a sync (alongside other work, not queued); stops
   * after three failures in a row, when switched off, or when the repository changes.
   */
  private async fetchMissingPictures(): Promise<void> {
    const config = this.github;
    const logbook = this.logbook;
    if (!config || !logbook || !this.fetchPictures || this.prefetching) return;
    const repo = this.githubRepo;
    const here = new Set(this.media.map((m) => m.filename));
    const wanted = [...logbook.dives]
      .sort((a, b) => b.when - a.when)
      .flatMap((d) => d.pictures.map((p) => ({ filename: pictureKey(p.filename), when: d.when })).filter((p) => !here.has(p.filename)));
    if (wanted.length === 0) return;
    this.prefetching = true;
    try {
      const there = (await listBranch(this.target(config), config.branch))?.files;
      const todo = wanted.filter((w) => there?.has(w.filename));
      this.picturesFetched = 0;
      this.picturesToFetch = todo.length;
      let failures = 0;
      for (const w of todo) {
        if (this.githubRepo !== repo || !this.fetchPictures) break;
        if (await this.fetchPicture(w.filename, w.when)) {
          this.picturesFetched++;
          failures = 0;
        } else if (++failures >= 3) break;
      }
      if (this.picturesFetched > 0) void persistStorage();
    } catch {
      // no listing (offline?): the next sync tries again
    } finally {
      this.prefetching = false;
      this.picturesFetched = 0;
      this.picturesToFetch = 0;
    }
  }

  private async markOnGitHub(filenames: readonly string[], repo: string): Promise<void> {
    if (filenames.length === 0) return;
    const names = new Set(filenames);
    await this.updateMedia((media) => media.map((m) => (names.has(m.filename) ? { ...m, onGitHub: repo } : m)));
  }

  /**
   * The picture as it goes to GitHub: a large JPEG shrunk, and from then on kept shrunk on this
   * device too, so every device has the same file. null if it is no longer on this device.
   */
  private async uploadCopy(item: MediaItem): Promise<Blob | null> {
    const blob = await mediaBlob(item.filename);
    if (!blob) return null;
    const small = await shrinkPicture(blob);
    if (small !== blob) {
      await storeMedia(item.filename, small);
      await this.updateMedia((media) => media.map((m) => (m.filename === item.filename ? { ...m, type: small.type, size: small.size } : m)));
    }
    return small;
  }

  /**
   * Get a picture that is not on this device from the GitHub repository and keep it here.
   * Resolves to whether it is here now; a picture GitHub does not have is not asked for again
   * until the next sync.
   */
  fetchPicture(filename: string, diveWhen: number): Promise<boolean> {
    const config = this.github;
    if (!config || this.notOnGitHub.has(filename)) return Promise.resolve(false);
    if (this.media.some((m) => m.filename === filename)) return Promise.resolve(true);
    let download = this.fetching.get(filename);
    if (!download) {
      download = this.download(config, filename, diveWhen).finally(() => this.fetching.delete(filename));
      this.fetching.set(filename, download);
    }
    return download;
  }

  private async download(config: GitHubConfig, filename: string, diveWhen: number): Promise<boolean> {
    try {
      const bytes = await readFile(this.target(config), config.branch, filename);
      if (!bytes) {
        this.notOnGitHub.add(filename);
        return false;
      }
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: typeOfName(filename) });
      await storeMedia(filename, blob);
      const item: MediaItem = { filename, diveWhen, type: blob.type, size: blob.size, addedAt: Date.now(), onGitHub: `${config.owner}/${config.repo}` };
      await this.updateMedia((media) => [...media.filter((m) => m.filename !== filename), item]);
      return true;
    } catch {
      this.notOnGitHub.add(filename);
      return false;
    }
  }

  // ---- Data -------------------------------------------------------------------------------------

  /** Subsurface XML of the whole logbook (with pending dives), or of the pending dives only. */
  exportXml(onlyPending: boolean): string {
    const view = this.view;
    if (!view) throw new Error('No logbook');
    return serializeXml(view.logbook, onlyPending ? { dives: [...view.pendingDives] } : {});
  }

  /**
   * Bring the dives of `incoming` that are missing here into this logbook: directly in local
   * mode, otherwise as a commit on the remote.
   */
  async importDives(incoming: Logbook): Promise<ChangeResult> {
    await this.refresh();
    const source = this.source;
    if (!source || !this.tree) throw new Error('No logbook');
    if (source.kind === 'local') {
      const logbook = this.editable();
      const { added, skipped } = mergeDives(logbook, incoming);
      await this.save(source, serializeLogbook(logbook), null, []);
      return { added, skipped: skipped.length };
    }
    return this.queued(() =>
      this.withCurrentSecret(async () => {
        const secret = await this.secretFor(source);
        const result = await this.mergeIntoRemote(source, secret, incoming, true);
        this.accepted(secret);
        return result;
      }),
    );
  }

  /** Copy the dives of this logbook that the target is missing into another remote. */
  async transferTo(target: RemoteSource, secret: string): Promise<ChangeResult> {
    const view = this.view;
    if (!view) throw new Error('No logbook');
    await requireProxy();
    return this.queued(() => this.mergeIntoRemote(target, secret, view.logbook, false));
  }

  private async mergeIntoRemote(target: RemoteSource, secret: string, incoming: Logbook, isCurrent: boolean): Promise<ChangeResult> {
    await requireProxy();
    const remote = remoteFor(target, secret);
    for (let attempt = 1; ; attempt++) {
      const env = await freshEnv();
      const snapshot = await fetchLogbook(env, remote);
      if (snapshot.problems.length > 0) throw new SyncError('unsupported', snapshot.problems[0]!);
      const logbook = snapshot.logbook;
      const { added, skipped } = mergeDives(logbook, incoming);
      if (added.length === 0) {
        if (isCurrent) await this.save(target, snapshot.tree, snapshot.commit, []);
        return { added, skipped: skipped.length };
      }
      try {
        const commit = await pushLogbook(env, remote, snapshot, logbook, commitInfo(remote, commitMessageForNewDives(logbook, added, agent())));
        if (isCurrent) await this.save(target, serializeLogbook(logbook), commit, []);
        return { added, skipped: skipped.length };
      } catch (error) {
        if (error instanceof SyncError && error.kind === 'conflict' && attempt < 2) continue;
        throw error;
      }
    }
  }

  /** Start an empty own repository with a copy of this logbook (pending dives included). */
  async copyToNewRemote(target: RemoteSource, secret: string): Promise<void> {
    const view = this.view;
    if (!view) throw new Error('No logbook');
    await requireProxy();
    const remote = remoteFor(target, secret);
    await initRemote(await freshEnv(), remote, view.logbook, commitInfo(remote, `Copy of ${this.label}\n\nCreated by ${agent()}\n`));
  }

  /**
   * Make a backup the current state: in local mode by replacing the logbook, otherwise as a new
   * commit on top (the history keeps everything in between).
   */
  async restore(tree: GitTree): Promise<void> {
    const source = this.source;
    if (!source) throw new Error('No logbook');
    const check = inspect(tree);
    if (check.problems.length > 0) throw new SyncError('unsupported', check.problems[0]!);
    if (source.kind === 'local') {
      await this.save(source, tree, null, []);
      return;
    }
    await this.queued(() => this.withCurrentSecret(async () => {
      await requireProxy();
      const secret = await this.secretFor(source);
      const remote = remoteFor(source, secret);
      const env = await freshEnv();
      const snapshot = await fetchLogbook(env, remote);
      this.accepted(secret);
      const commit = await pushLogbook(env, remote, snapshot, check.logbook, commitInfo(remote, `Restore backup\n\nCreated by ${agent()}\n`));
      await this.save(source, serializeLogbook(check.logbook), commit, []);
    }));
  }
}

export const workspace = new Workspace();
