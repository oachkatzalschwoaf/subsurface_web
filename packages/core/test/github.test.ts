import { describe, expect, it } from 'vitest';
import { addFiles, blobId, GitHubError, listBranch, mirrorFiles, parseRepo, readFile, repoInfo, writeTextFile, type GitHubTarget } from '../src/sync/github.ts';
import { flattenTree, serializeLogbook } from '../src/index.ts';
import { parseLogbook } from '../src/subsurface/parse.ts';
import { sampleRepo } from './fixtures/sample-repo.ts';
import { fakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';
import { treeFromObject } from './helpers/git-tree.ts';

const target = (gh: FakeGitHub, token = gh.token): GitHubTarget => ({ owner: 'diver', repo: 'dive-media', token, fetch: gh.fetch });
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const text = (data: Uint8Array | undefined) => (data ? new TextDecoder().decode(data) : undefined);

describe('parseRepo', () => {
  it('takes owner/repo and GitHub URLs', () => {
    expect(parseRepo('diver/dive-media')).toEqual({ owner: 'diver', repo: 'dive-media' });
    expect(parseRepo(' https://github.com/diver/dive-media.git/ ')).toEqual({ owner: 'diver', repo: 'dive-media' });
    expect(parseRepo('diver')).toBeNull();
    expect(parseRepo('https://gitlab.com/diver/x')).toBeNull();
    expect(parseRepo('a/b/c')).toBeNull();
  });
});

describe('GitHub repository for pictures', () => {
  it('tells whether the repository is private and writable', async () => {
    const gh = await fakeGitHub();
    expect(await repoInfo(target(gh))).toEqual({ defaultBranch: 'main', private: true, canWrite: true });
    await expect(repoInfo(target(gh, 'wrong'))).rejects.toMatchObject({ kind: 'auth', status: 401 });
  });

  it('adds pictures in one commit and reads them back', async () => {
    const gh = await fakeGitHub();
    const t = target(gh);
    const a = bytes(300_000, 1);
    const b = bytes(1000, 2);
    const added = await addFiles(t, 'main', [
      { path: 'Topside/2026-11-20 10-00 Riff Süd/IMG_1.jpg', data: a },
      { path: 'Topside/2026-11-20 10-00 Riff Süd/IMG_2.jpg', data: b },
    ], 'Pictures');
    expect(added).toHaveLength(2);
    const listing = await listBranch(t, 'main');
    expect([...listing!.files.keys()].sort()).toEqual(['README.md', 'Topside/2026-11-20 10-00 Riff Süd/IMG_1.jpg', 'Topside/2026-11-20 10-00 Riff Süd/IMG_2.jpg']);
    expect(listing!.files.get('Topside/2026-11-20 10-00 Riff Süd/IMG_1.jpg')).toBe(await blobId(a));
    expect(await readFile(t, 'main', 'Topside/2026-11-20 10-00 Riff Süd/IMG_1.jpg')).toEqual(a);
    expect(await readFile(t, 'main', 'Topside/missing.jpg')).toBeNull();
    // one commit on top of the README
    const tip = gh.commits.get(gh.refs.get('main')!)!;
    expect(gh.commits.get(tip.parents[0]!)!.message).toBe('Initial commit');
  });

  it('leaves pictures alone that are there already, and writes nothing when all are', async () => {
    const gh = await fakeGitHub();
    const t = target(gh);
    await addFiles(t, 'main', [{ path: 'Topside/a.jpg', data: bytes(10, 1) }], 'one');
    const tip = gh.refs.get('main');
    expect(await addFiles(t, 'main', [{ path: 'Topside/a.jpg', data: bytes(10, 9) }], 'again')).toEqual([]);
    expect(gh.refs.get('main')).toBe(tip);
    expect(await addFiles(t, 'main', [{ path: 'Topside/a.jpg', data: bytes(10, 9) }, { path: 'Topside/b.jpg', data: bytes(10, 2) }], 'two')).toEqual(['Topside/b.jpg']);
    expect(gh.files('main').get('Topside/a.jpg')).toEqual(bytes(10, 1));
  });

  it('starts a repository that has no commit yet', async () => {
    const gh = await fakeGitHub({ empty: true });
    const t = target(gh);
    expect(await listBranch(t, 'main')).toBeNull();
    await addFiles(t, 'main', [{ path: 'Topside/a.jpg', data: bytes(5, 1) }], 'first');
    expect([...gh.files('main').keys()].sort()).toEqual(['README.md', 'Topside/a.jpg']);
  });

  it('builds on top of another device that wrote meanwhile', async () => {
    const gh = await fakeGitHub();
    const t = target(gh);
    gh.beforeRefUpdate = async () => {
      await gh.push('main', { 'Topside/other.jpg': 'from the other phone' });
    };
    await addFiles(t, 'main', [{ path: 'Topside/mine.jpg', data: bytes(5, 3) }], 'mine');
    expect([...gh.files('main').keys()].sort()).toEqual(['README.md', 'Topside/mine.jpg', 'Topside/other.jpg']);
  });

  it('reports a token that may not write', async () => {
    const gh = await fakeGitHub();
    gh.canWrite = false;
    expect((await repoInfo(target(gh))).canWrite).toBe(false);
    const error = await addFiles(target(gh), 'main', [{ path: 'x.jpg', data: bytes(1, 1) }], 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).kind).toBe('forbidden');
  });
});

describe('GitHub copy of the logbook', () => {
  const logbookFiles = (tree = treeFromObject(sampleRepo)) => new Map(flattenTree(tree));

  it('copies the git files to a branch of their own and commits only changes', async () => {
    const gh = await fakeGitHub();
    const t = target(gh);
    const files = logbookFiles();
    expect(await mirrorFiles(t, 'logbook', files, 'copy 1')).toBe(true);
    const copied = gh.files('logbook');
    const expected = [...files].filter(([path]) => !path.endsWith('/'));
    expect(copied.size).toBe(expected.length);
    for (const [path, content] of expected) expect(text(copied.get(path))).toBe(content);
    // a branch of its own, without the pictures branch's history
    expect(gh.commits.get(gh.refs.get('logbook')!)!.parents).toEqual([]);
    expect(gh.files('main').has('00-Subsurface')).toBe(false);

    const tip = gh.refs.get('logbook');
    expect(await mirrorFiles(t, 'logbook', files, 'copy 2')).toBe(false);
    expect(gh.refs.get('logbook')).toBe(tip);

    // one dive edited, one file gone
    const logbook = parseLogbook(treeFromObject(sampleRepo)).logbook;
    logbook.dives[0]!.notes = 'changed on the boat';
    const next = new Map(flattenTree(serializeLogbook(logbook)));
    const removed = [...next.keys()].find((p) => p.startsWith('01-Divesites/'))!;
    next.delete(removed);
    expect(await mirrorFiles(t, 'logbook', next, 'copy 3')).toBe(true);
    const after = gh.files('logbook');
    expect(after.has(removed)).toBe(false);
    for (const [path, content] of next) if (!path.endsWith('/')) expect(text(after.get(path))).toBe(content);
    expect(gh.commits.get(gh.refs.get('logbook')!)!.parents).toEqual([tip]);
  });

  it('splits a large copy into several requests', async () => {
    const gh = await fakeGitHub();
    const files = new Map<string, string>();
    for (let i = 0; i < 40; i++) files.set(`2026/11/dive-${i}/Divecomputer`, `samples ${'x'.repeat(5000)} ${i}\n`);
    expect(await mirrorFiles(target(gh), 'logbook', files, 'copy', 20_000)).toBe(true);
    expect(gh.treeRequestSizes.length).toBeGreaterThan(5);
    expect(Math.max(...gh.treeRequestSizes)).toBeLessThan(40_000);
    const copied = gh.files('logbook');
    expect(copied.size).toBe(40);
    expect(text(copied.get('2026/11/dive-39/Divecomputer'))).toBe(files.get('2026/11/dive-39/Divecomputer'));
  });

  it('writes a settings file, and only when it changes', async () => {
    const gh = await fakeGitHub();
    const t = target(gh);
    const settings = '{ "pcFolder": "C:/Users/diver/dive-media" }\n';
    expect(await writeTextFile(t, 'main', 'topside.json', settings, 'settings')).toBe(true);
    expect(new TextDecoder().decode((await readFile(t, 'main', 'topside.json'))!)).toBe(settings);
    expect(gh.files('main').has('README.md')).toBe(true);
    expect(await writeTextFile(t, 'main', 'topside.json', settings, 'again')).toBe(false);
    expect(await writeTextFile(t, 'main', 'topside.json', '{ "site": "Bäckerriff" }\n', 'changed')).toBe(true);
    expect(new TextDecoder().decode(gh.files('main').get('topside.json'))).toBe('{ "site": "Bäckerriff" }\n');
  });
});
