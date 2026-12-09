/**
 * An in-memory stand-in for the parts of GitHub's REST API that sync/github.ts uses: repository
 * info, refs, commits, recursive trees, blobs, trees with base_tree (paths, sha: null deletes,
 * inline content), the contents API (raw read, first README). Blob ids are git's; tree and commit
 * ids are made up. Behaviour follows GitHub's documentation: 409 on an empty repository, 422 when a
 * ref update is not a fast-forward or a ref exists.
 */
import { blobId } from '../../src/sync/github.ts';

interface Commit {
  tree: string;
  parents: string[];
  message: string;
}

export interface FakeGitHub {
  fetch: typeof fetch;
  token: string;
  blobs: Map<string, Uint8Array>;
  refs: Map<string, string>;
  commits: Map<string, Commit>;
  /** Files of a branch, path → content. */
  files(branch: string): Map<string, Uint8Array>;
  /** Called once before the next ref update, e.g. to move the branch like another device. */
  beforeRefUpdate: (() => Promise<void>) | null;
  /** Sizes of the request bodies of tree creations. */
  treeRequestSizes: number[];
  /** Commit files directly, as another device would. */
  push(branch: string, files: Record<string, string>, message?: string): Promise<string>;
  private: boolean;
  canWrite: boolean;
}

export async function fakeGitHub(options: { owner?: string; repo?: string; empty?: boolean } = {}): Promise<FakeGitHub> {
  const owner = options.owner ?? 'diver';
  const repo = options.repo ?? 'dive-media';
  const trees = new Map<string, Map<string, string>>();
  let counter = 0;
  const newId = (prefix: string) => `${prefix}${(++counter).toString(16)}`.padEnd(40, '0');
  const enc = new TextEncoder();

  const state: FakeGitHub = {
    fetch: undefined as unknown as typeof fetch,
    token: 'test-token',
    blobs: new Map(),
    refs: new Map(),
    commits: new Map(),
    beforeRefUpdate: null,
    treeRequestSizes: [],
    private: true,
    canWrite: true,
    files(branch) {
      const tip = state.refs.get(branch);
      const out = new Map<string, Uint8Array>();
      if (!tip) return out;
      for (const [path, sha] of trees.get(state.commits.get(tip)!.tree)!) out.set(path, state.blobs.get(sha)!);
      return out;
    },
    async push(branch, files, message = 'other device') {
      const tip = state.refs.get(branch);
      const base = new Map(tip ? trees.get(state.commits.get(tip)!.tree)! : []);
      for (const [path, text] of Object.entries(files)) {
        const data = enc.encode(text);
        const sha = await blobId(data);
        state.blobs.set(sha, data);
        base.set(path, sha);
      }
      const tree = newId('7');
      trees.set(tree, base);
      const commit = newId('c');
      state.commits.set(commit, { tree, parents: tip ? [tip] : [], message });
      state.refs.set(branch, commit);
      return commit;
    },
  };
  const empty = () => state.refs.size === 0;

  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const isEmptyError = () => reply(409, { message: 'Git Repository is empty.' });

  state.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (headers.get('Authorization') !== `Bearer ${state.token}`) return reply(401, { message: 'Bad credentials' });
    const prefix = `/repos/${owner}/${repo}`;
    if (!url.pathname.startsWith(prefix)) return reply(404, { message: 'Not Found' });
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const writing = method !== 'GET';
    if (writing && !state.canWrite) return reply(403, { message: 'Resource not accessible by personal access token' });

    if (path === '' && method === 'GET') {
      return reply(200, { default_branch: 'main', private: state.private, permissions: { push: state.canWrite } });
    }
    let m = /^\/git\/ref\/heads\/(.+)$/.exec(path);
    if (m && method === 'GET') {
      if (empty()) return isEmptyError();
      const sha = state.refs.get(m[1]!);
      return sha ? reply(200, { ref: `refs/heads/${m[1]}`, object: { sha, type: 'commit' } }) : reply(404, { message: 'Not Found' });
    }
    m = /^\/git\/commits\/(\w+)$/.exec(path);
    if (m && method === 'GET') {
      const c = state.commits.get(m[1]!);
      return c ? reply(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }) : reply(404, {});
    }
    m = /^\/git\/trees\/(\w+)$/.exec(path);
    if (m && method === 'GET') {
      const t = trees.get(m[1]!);
      if (!t) return reply(404, {});
      const dirs = new Set<string>();
      for (const p of t.keys()) for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
      return reply(200, {
        sha: m[1],
        truncated: false,
        tree: [...[...dirs].map((d) => ({ path: d, type: 'tree', sha: 'tree' })), ...[...t].map(([p, sha]) => ({ path: p, type: 'blob', sha }))],
      });
    }
    if (path === '/git/blobs' && method === 'POST') {
      if (empty()) return isEmptyError();
      const data = Uint8Array.from(atob(String(body.content)), (c) => c.charCodeAt(0));
      const sha = await blobId(data);
      state.blobs.set(sha, data);
      return reply(201, { sha });
    }
    if (path === '/git/trees' && method === 'POST') {
      if (empty()) return isEmptyError();
      state.treeRequestSizes.push(String(init!.body).length);
      const base = body.base_tree ? trees.get(String(body.base_tree)) : new Map<string, string>();
      if (!base) return reply(422, { message: 'base_tree not found' });
      const next = new Map(base);
      for (const e of body.tree as { path: string; sha?: string | null; content?: string }[]) {
        if (e.content !== undefined) {
          const data = enc.encode(e.content);
          const sha = await blobId(data);
          state.blobs.set(sha, data);
          next.set(e.path, sha);
        } else if (e.sha === null) {
          next.delete(e.path);
        } else {
          if (!state.blobs.has(e.sha!)) return reply(422, { message: 'tree.sha is not a valid blob' });
          next.set(e.path, e.sha!);
        }
      }
      const sha = newId('7');
      trees.set(sha, next);
      return reply(201, { sha });
    }
    if (path === '/git/commits' && method === 'POST') {
      if (!trees.has(String(body.tree))) return reply(422, { message: 'tree not found' });
      const sha = newId('c');
      state.commits.set(sha, { tree: String(body.tree), parents: body.parents as string[], message: String(body.message) });
      return reply(201, { sha });
    }
    m = /^\/git\/refs\/heads\/(.+)$/.exec(path);
    if (m && method === 'PATCH') {
      if (state.beforeRefUpdate) {
        const hook = state.beforeRefUpdate;
        state.beforeRefUpdate = null;
        await hook();
      }
      const current = state.refs.get(m[1]!);
      const commit = state.commits.get(String(body.sha));
      if (!current) return reply(422, { message: 'Reference does not exist' });
      if (!commit || (!body.force && !commit.parents.includes(current))) return reply(422, { message: 'Update is not a fast forward' });
      state.refs.set(m[1]!, String(body.sha));
      return reply(200, { object: { sha: body.sha } });
    }
    if (path === '/git/refs' && method === 'POST') {
      const name = String(body.ref).replace(/^refs\/heads\//, '');
      if (state.refs.has(name)) return reply(422, { message: 'Reference already exists' });
      state.refs.set(name, String(body.sha));
      return reply(201, { ref: body.ref, object: { sha: body.sha } });
    }
    m = /^\/contents\/(.+)$/.exec(path);
    if (m && method === 'PUT') {
      if (!empty()) return reply(422, { message: 'sha wasn\'t supplied' });
      const data = Uint8Array.from(atob(String(body.content)), (c) => c.charCodeAt(0));
      const sha = await blobId(data);
      state.blobs.set(sha, data);
      const tree = newId('7');
      trees.set(tree, new Map([[m[1]!, sha]]));
      const commit = newId('c');
      state.commits.set(commit, { tree, parents: [], message: String(body.message) });
      state.refs.set('main', commit);
      return reply(201, {});
    }
    if (m && method === 'GET') {
      if (headers.get('Accept') !== 'application/vnd.github.raw+json') return reply(415, {});
      const data = state.files(url.searchParams.get('ref') ?? 'main').get(m[1]!);
      return data ? new Response(data as BodyInit, { status: 200 }) : reply(404, { message: 'Not Found' });
    }
    return reply(404, { message: `fake: ${method} ${path}` });
  }) as typeof fetch;

  // like a repository created with a README
  if (!options.empty) await state.push('main', { 'README.md': '# dive-media\n' }, 'Initial commit');
  return state;
}
