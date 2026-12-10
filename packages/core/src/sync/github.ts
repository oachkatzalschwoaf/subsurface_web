/**
 * An own GitHub repository next to the logbook: the pictures, at the paths the logbook references,
 * on the repository's default branch, and a copy of the logbook's git files on a branch of their
 * own. Uses GitHub's REST API, which browsers may call directly (CORS). Cloning with git would
 * fetch every picture on each sync; the API reads only the file list and the files asked for.
 *
 * Nothing here deletes a picture: a sync of another device may be about to reference it.
 */

export interface GitHubTarget {
  owner: string;
  repo: string;
  /** a token that may read and write the repository's contents */
  token: string;
  /** for tests; the global fetch otherwise */
  fetch?: typeof fetch;
}

export type GitHubErrorKind = 'network' | 'auth' | 'forbidden' | 'not-found' | 'conflict' | 'other';

export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  readonly status: number;
  constructor(kind: GitHubErrorKind, status: number, message: string) {
    super(message);
    this.name = 'GitHubError';
    this.kind = kind;
    this.status = status;
  }
}

const API = 'https://api.github.com';

/** "owner/repo", also as a github.com URL; null if it is neither. */
export function parseRepo(spec: string): { owner: string; repo: string } | null {
  const text = spec
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(text);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

async function call(target: GitHubTarget, method: string, path: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<Response> {
  const url = `${API}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}${path}`;
  let response: Response;
  try {
    response = await (target.fetch ?? fetch)(url, {
      method,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${target.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
    });
  } catch (error) {
    throw new GitHubError('network', 0, error instanceof Error ? error.message : String(error));
  }
  return response;
}

async function failure(response: Response): Promise<GitHubError> {
  let message = '';
  try {
    message = ((await response.json()) as { message?: string }).message ?? '';
  } catch {
    // no JSON body
  }
  const s = response.status;
  const kind: GitHubErrorKind =
    s === 401 ? 'auth' : s === 403 ? 'forbidden' : s === 404 ? 'not-found' : s === 409 || s === 422 ? 'conflict' : 'other';
  return new GitHubError(kind, s, message || `HTTP ${s}`);
}

async function json<T>(target: GitHubTarget, method: string, path: string, body?: unknown): Promise<T> {
  const response = await call(target, method, path, body);
  if (!response.ok) throw await failure(response);
  return (await response.json()) as T;
}

export interface RepoInfo {
  defaultBranch: string;
  private: boolean;
  canWrite: boolean;
}

export async function repoInfo(target: GitHubTarget): Promise<RepoInfo> {
  const r = await json<{ default_branch: string; private: boolean; permissions?: { push?: boolean } }>(target, 'GET', '');
  return { defaultBranch: r.default_branch, private: r.private, canWrite: r.permissions?.push === true };
}

/** The commit a branch points to; 'missing' if there is no such branch, 'empty' for a repository without commits. */
async function branchTip(target: GitHubTarget, branch: string): Promise<string | 'missing' | 'empty'> {
  const response = await call(target, 'GET', `/git/ref/heads/${encodePath(branch)}`);
  if (response.status === 404) return 'missing';
  if (response.status === 409) return 'empty';
  if (!response.ok) throw await failure(response);
  return ((await response.json()) as { object: { sha: string } }).object.sha;
}

export interface BranchListing {
  commit: string;
  tree: string;
  /** path → blob id */
  files: Map<string, string>;
}

/** The files on a branch; null if the branch (or any commit) does not exist yet. */
export async function listBranch(target: GitHubTarget, branch: string): Promise<BranchListing | null> {
  const tip = await branchTip(target, branch);
  return tip === 'missing' || tip === 'empty' ? null : listCommit(target, tip);
}

async function listCommit(target: GitHubTarget, tip: string): Promise<BranchListing> {
  const commit = await json<{ tree: { sha: string } }>(target, 'GET', `/git/commits/${tip}`);
  const tree = await json<{ tree: { path: string; type: string; sha: string }[]; truncated: boolean }>(
    target,
    'GET',
    `/git/trees/${commit.tree.sha}?recursive=1`,
  );
  if (tree.truncated) throw new GitHubError('other', 0, 'The repository has too many files to list');
  const files = new Map<string, string>();
  for (const entry of tree.tree) if (entry.type === 'blob') files.set(entry.path, entry.sha);
  return { commit: tip, tree: commit.tree.sha, files };
}

/** The bytes of a file, or null if it is not there. */
export async function readFile(target: GitHubTarget, branch: string, path: string): Promise<Uint8Array | null> {
  const response = await call(target, 'GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, undefined, 'application/vnd.github.raw+json');
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response);
  return new Uint8Array(await response.arrayBuffer());
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** git's id of a file with this content */
export async function blobId(content: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${content.length}\0`);
  const all = new Uint8Array(header.length + content.length);
  all.set(header);
  all.set(content, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A repository created without a README has no commit, and GitHub's git API refuses to write to
 * it; the contents API can, so the first commit is a README on the default branch.
 */
async function startRepository(target: GitHubTarget): Promise<void> {
  const text = 'Pictures and a copy of the dive logbook, written by Topside.\n';
  const response = await call(target, 'PUT', '/contents/README.md', {
    message: 'Start repository',
    content: toBase64(new TextEncoder().encode(text)),
  });
  // 422: someone else wrote the README meanwhile
  if (!response.ok && response.status !== 422) throw await failure(response);
}

type TreeEntry = { path: string; mode: '100644'; type: 'blob' } & ({ sha: string | null } | { content: string });

/**
 * Commit tree entries on top of a branch (or as its first commit) and move the branch, unless it
 * moved meanwhile. `entries` is called again for each try with the then current files.
 * Returns the new commit, or null when `entries` has nothing to change.
 */
async function commitOnBranch(
  target: GitHubTarget,
  branch: string,
  message: string,
  entries: (current: Map<string, string>) => TreeEntry[] | Promise<TreeEntry[]>,
  maxRequestBytes: number,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      let tip = await branchTip(target, branch);
      if (tip === 'empty') {
        await startRepository(target);
        tip = await branchTip(target, branch);
      }
      const listing = tip === 'missing' || tip === 'empty' ? null : await listCommit(target, tip);
      const changes = await entries(listing?.files ?? new Map());
      if (changes.length === 0) return null;
      // Large changes in several steps, each on top of the tree before, so no request gets too big.
      let tree = listing?.tree;
      for (let start = 0; start < changes.length; ) {
        let size = 0;
        let end = start;
        while (end < changes.length && (end === start || size < maxRequestBytes)) {
          const e = changes[end]!;
          size += 'content' in e ? e.content.length : 100;
          end++;
        }
        const made = await json<{ sha: string }>(target, 'POST', '/git/trees', {
          ...(tree ? { base_tree: tree } : {}),
          tree: changes.slice(start, end),
        });
        tree = made.sha;
        start = end;
      }
      const commit = await json<{ sha: string }>(target, 'POST', '/git/commits', {
        message,
        tree,
        parents: listing ? [listing.commit] : [],
      });
      const response = listing
        ? await call(target, 'PATCH', `/git/refs/heads/${encodePath(branch)}`, { sha: commit.sha, force: false })
        : await call(target, 'POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
      if (response.ok) return commit.sha;
      const error = await failure(response);
      // the branch moved (another device): try again on top of it
      if (error.kind !== 'conflict' || attempt >= 3) throw error;
    } catch (error) {
      // a repository without any commit, if GitHub did not say so when asked for the branch
      if (error instanceof GitHubError && error.status === 409 && /empty/i.test(error.message) && attempt < 3) {
        await startRepository(target);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Add files to a branch in one commit; files already there under the same path are left alone
 * (another device uploaded them). Returns the paths that were added.
 */
export async function addFiles(
  target: GitHubTarget,
  branch: string,
  files: readonly { path: string; data: Uint8Array }[],
  message: string,
): Promise<string[]> {
  const blobs = new Map<string, string>();
  let added: string[] = [];
  await commitOnBranch(
    target,
    branch,
    message,
    async (current) => {
      const missing = files.filter((f) => !current.has(f.path));
      for (const file of missing) {
        if (blobs.has(file.path)) continue;
        const blob = await json<{ sha: string }>(target, 'POST', '/git/blobs', { content: toBase64(file.data), encoding: 'base64' });
        blobs.set(file.path, blob.sha);
      }
      added = missing.map((f) => f.path);
      return missing.map((f) => ({ path: f.path, mode: '100644', type: 'blob', sha: blobs.get(f.path)! }));
    },
    Infinity,
  );
  return added;
}

/**
 * Make a branch hold exactly these text files (an empty directory, "path/", cannot be stored and
 * is left out). Commits only what differs; returns whether there was a commit.
 */
export async function mirrorFiles(
  target: GitHubTarget,
  branch: string,
  files: ReadonlyMap<string, string>,
  message: string,
  maxRequestBytes = 4_000_000,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const ids = new Map<string, string>();
  for (const [path, text] of files) if (!path.endsWith('/')) ids.set(path, await blobId(encoder.encode(text)));
  const commit = await commitOnBranch(
    target,
    branch,
    message,
    (current) => {
      const entries: TreeEntry[] = [];
      for (const path of current.keys()) if (!ids.has(path)) entries.push({ path, mode: '100644', type: 'blob', sha: null });
      for (const [path, id] of ids) if (current.get(path) !== id) entries.push({ path, mode: '100644', type: 'blob', content: files.get(path)! });
      return entries;
    },
    maxRequestBytes,
  );
  return commit !== null;
}

/** Make a branch hold `text` at `path`; commits only when it differs. Returns whether there was a commit. */
export async function writeTextFile(target: GitHubTarget, branch: string, path: string, text: string, message: string): Promise<boolean> {
  const data = new TextEncoder().encode(text);
  const id = await blobId(data);
  let blob: string | null = null;
  const commit = await commitOnBranch(
    target,
    branch,
    message,
    async (current) => {
      if (current.get(path) === id) return [];
      // its own request, not inline in the tree: the XML copy of a logbook has megabytes
      blob ??= (await json<{ sha: string }>(target, 'POST', '/git/blobs', { content: toBase64(data), encoding: 'base64' })).sha;
      return [{ path, mode: '100644', type: 'blob', sha: blob }];
    },
    Infinity,
  );
  return commit !== null;
}
