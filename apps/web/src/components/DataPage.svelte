<script lang="ts">
  /** Sync status, GitHub repository, export, backup, import, travel copy and transfer, sign out. */
  import { parseLogbook, parseXml, pictureKey } from '@topside/core';
  import { APP_NAME } from '../lib/brand.ts';
  import { backupZip, downloadFile, fullExportZip, readBackupZip, today } from '../lib/files.ts';
  import { formatDate } from '../lib/format.ts';
  import { clearGear } from '../lib/gear.ts';
  import { locale, t } from '../lib/i18n.ts';
  import { isRemote, sourceLabel, type RemoteSource } from '../lib/sources.ts';
  import { workspace } from '../lib/workspace.svelte.ts';
  import InstallHint from './InstallHint.svelte';
  import LanguagePicker from './LanguagePicker.svelte';
  import RemoteForm from './RemoteForm.svelte';

  let {
    busy,
    run,
    sync,
    connectGitHub,
    savePcFolder,
  }: {
    busy: boolean;
    run: (fn: () => Promise<string | void>) => Promise<void>;
    sync: () => Promise<void>;
    /** resolves to whether the repository was accepted */
    connectGitHub: (spec: string, token: string) => Promise<boolean>;
    /** resolves to whether the folder was stored */
    savePcFolder: (path: string) => Promise<boolean>;
  } = $props();

  let panel = $state<'' | 'copy' | 'transfer'>('');
  let targetKind = $state<'cloud' | 'git'>('git');
  let copied = $state.raw<{ source: RemoteSource; secret: string } | null>(null);

  const when = $derived(workspace.savedAt ? new Date(workspace.savedAt).toLocaleString(locale) : '');
  const remote = $derived(workspace.source && isRemote(workspace.source));

  let githubSpec = $state('');
  let githubToken = $state('');

  async function submitGitHub(e: SubmitEvent) {
    e.preventDefault();
    if (await connectGitHub(githubSpec, githubToken)) {
      githubSpec = '';
      githubToken = '';
    }
  }

  let pcFolder = $state('');
  // shows the stored folder, also when another device changed it
  $effect(() => {
    pcFolder = workspace.pcFolder;
  });

  async function submitPcFolder(e: SubmitEvent) {
    e.preventDefault();
    await savePcFolder(pcFolder);
  }

  function disconnectGitHub() {
    if (!confirm(t.githubDisconnectConfirm)) return;
    void run(() => workspace.disconnectGitHub());
  }

  /** What is not synced yet, one entry per change, each can be dropped. */
  const pendingItems = $derived.by(() => {
    const siteName = (uuid: number) => workspace.view?.logbook.sites.find((s) => s.uuid === uuid)?.name || '—';
    return [
      ...workspace.pending.map((batch) => ({
        key: batch.id,
        label: `${t.pendingDives(batch.drafts.length)} · ${formatDate(Math.min(...batch.drafts.map((d) => d.fit.dive.when)))}`,
        drop: () => workspace.discardBatch(batch),
      })),
      ...workspace.edits.map((edit) => ({
        key: `dive-${edit.when}`,
        label: `${edit.delete ? t.pendingDelete : t.pendingEdit} · ${formatDate(edit.when)}`,
        drop: () => workspace.discardEdit(edit),
      })),
      ...workspace.siteEdits.map((edit) => ({
        key: `site-${edit.uuid}`,
        label: `${t.site} · ${edit.name ?? siteName(edit.uuid)}`,
        drop: () => workspace.discardSiteEdit(edit),
      })),
      ...workspace.tripEdits.map((edit, i) => ({
        key: `trip-${i}`,
        label: `${t.trip} · ${edit.newLocation ?? edit.location}`,
        drop: () => workspace.discardTripEdit(edit),
      })),
    ];
  });

  function discard(drop: () => Promise<void>) {
    if (!confirm(t.discardConfirm)) return;
    void run(drop);
  }

  function discardAll() {
    if (!confirm(t.discardAllConfirm(workspace.pendingCount))) return;
    void run(() => workspace.discardPending());
  }

  function exportXml(onlyPending: boolean) {
    const xml = workspace.exportXml(onlyPending);
    downloadFile(xml, `${onlyPending ? t.fileNewDives : t.fileLogbook}-${today()}.ssrf`, 'application/xml');
  }

  /** Pictures referenced by the logbook that are kept on this device */
  const exportable = $derived.by(() => {
    const referenced = new Set(workspace.view?.logbook.dives.flatMap((d) => d.pictures.map((p) => pictureKey(p.filename))) ?? []);
    return workspace.media.filter((m) => referenced.has(m.filename));
  });

  async function fullExport() {
    await run(async () => {
      const pictures = exportable.map((item) => ({ filename: item.filename, blob: () => workspace.mediaBlob(item.filename) }));
      const name = `${t.fileLogbook}-${today()}`;
      const zip = await fullExportZip(`${name}.ssrf`, workspace.exportXml(false), pictures, t.fullExportReadme(APP_NAME));
      downloadFile(zip, `${name}-${t.fileWithPictures}.zip`);
    });
  }

  function backup() {
    if (!workspace.tree) return;
    const zip = backupZip(workspace.tree, `${APP_NAME} backup ${new Date().toISOString()} · ${workspace.label || 'local'}`);
    downloadFile(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }), `${t.fileBackup}-${today()}.zip`);
  }

  /** The chosen file; the field is emptied, so choosing the same file again works too. */
  function picked(e: Event & { currentTarget: HTMLInputElement }): File | undefined {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    return file;
  }

  async function importFile(file: File | undefined) {
    if (!file) return;
    await run(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const incoming = bytes[0] === 0x50 && bytes[1] === 0x4b ? parseLogbook(readBackupZip(bytes)).logbook : parseXml(new TextDecoder().decode(bytes)).logbook;
      const { added, skipped } = await workspace.importDives(incoming);
      return t.imported(added.length, skipped);
    });
  }

  async function restoreFile(file: File | undefined) {
    if (!file) return;
    if (!confirm(remote ? t.restoreConfirmRemote : t.restoreConfirmLocal)) return;
    await run(async () => {
      const tree = readBackupZip(new Uint8Array(await file.arrayBuffer()));
      await workspace.restore(tree);
      return t.restored;
    });
  }

  function copyTo(source: RemoteSource, secret: string) {
    run(async () => {
      await workspace.copyToNewRemote(source, secret);
      copied = { source, secret };
      return t.copyDone(sourceLabel(source));
    });
  }

  function transferTo(source: RemoteSource, secret: string) {
    run(async () => {
      const { added, skipped } = await workspace.transferTo(source, secret);
      panel = '';
      return t.transferDone(added.length, skipped, sourceLabel(source));
    });
  }

  function switchToCopy() {
    const target = copied;
    if (!target) return;
    if (workspace.pendingCount && !confirm(t.switchConfirm)) return;
    run(async () => {
      await workspace.signOut(true);
      await workspace.connect(target.source, target.secret);
      copied = null;
      panel = '';
      return t.switched(sourceLabel(target.source));
    });
  }

  function signOut() {
    // pictures in the GitHub repository are not lost
    const onlyHere = workspace.media.filter((m) => !workspace.isOnGitHub(m)).length;
    const message =
      (workspace.pendingCount ? t.signOutPending(workspace.pendingCount) : t.signOutConfirm) +
      (onlyHere ? t.signOutMedia(onlyHere) : '');
    if (!confirm(message)) return;
    run(async () => {
      await workspace.signOut();
      clearGear();
      location.hash = '#/';
    });
  }
</script>

<div class="data">
<section class="card">
  <h3>{t.dataSource}</h3>
  <p>{workspace.source?.kind === 'local' ? t.srcLocal : workspace.label}</p>
  {#if when}<p class="hint">{t.savedAt(when)}</p>{/if}
  {#if remote}
    {#if workspace.pendingCount}
      <p class="hint">{t.pendingCount(workspace.pendingCount)}</p>
    {:else if !workspace.toUpload}
      <p class="hint">{t.allSynced}</p>
    {/if}
    {#if pendingItems.length > 0}
      <ul class="pending">
        {#each pendingItems as item (item.key)}
          <li>
            <span>{item.label}</span>
            <button class="link" disabled={busy} onclick={() => discard(item.drop)}>{t.discard}</button>
          </li>
        {/each}
      </ul>
      {#if pendingItems.length > 1}
        <button class="link discard-all" disabled={busy} onclick={discardAll}>{t.discardAll}</button>
      {/if}
    {/if}
  {/if}
  {#if remote || workspace.github}
    <button class={workspace.toUpload ? 'primary' : 'secondary'} disabled={busy} onclick={sync}>{t.syncNow}</button>
    <label class="switch">
      <span>{t.autoUpload}</span>
      <input type="checkbox" role="switch" checked={workspace.autoUpload} onchange={(e) => workspace.setAutoUpload(e.currentTarget.checked)} />
      <span class="track" aria-hidden="true"></span>
    </label>
  {/if}
</section>

<section class="card">
  <h3>{t.githubTitle}</h3>
  {#if workspace.github}
    <p>{workspace.githubRepo}</p>
    <label class="switch">
      <span>{t.githubFetchAll}</span>
      <input type="checkbox" role="switch" checked={workspace.fetchPictures} onchange={(e) => workspace.setFetchPictures(e.currentTarget.checked)} />
      <span class="track" aria-hidden="true"></span>
    </label>
    <form class="github" onsubmit={submitPcFolder}>
      <label>{t.githubPcFolder}<input autocomplete="off" autocapitalize="off" spellcheck="false" bind:value={pcFolder} /></label>
      <button class="secondary" disabled={busy || pcFolder.trim() === workspace.pcFolder}>{t.save}</button>
    </form>
    {#if workspace.picturesToFetch}
      <p class="hint" role="status">{t.githubFetching(workspace.picturesFetched, workspace.picturesToFetch)}</p>
    {/if}
    <button class="secondary" disabled={busy} onclick={disconnectGitHub}>{t.githubDisconnect}</button>
  {:else}
    <form class="github" onsubmit={submitGitHub}>
      <label>{t.githubRepo}<input required autocomplete="off" autocapitalize="off" spellcheck="false" bind:value={githubSpec} /></label>
      <label>{t.githubToken}<input type="password" required autocomplete="off" bind:value={githubToken} /></label>
      <button class="secondary" disabled={busy}>{t.githubConnect}</button>
    </form>
  {/if}
</section>

<section class="card">
  <h3>{t.exportTitle}</h3>
  <button class="secondary" onclick={() => exportXml(false)}>{t.exportAll}</button>
  {#if workspace.pendingCount}<button class="secondary" onclick={() => exportXml(true)}>{t.exportPending}</button>{/if}
  <button class="secondary" onclick={backup}>{t.backupDownload}</button>
  <p class="hint">{t.exportHint}</p>
  {#if exportable.length > 0}
    <button class="secondary" disabled={busy} onclick={fullExport}>{t.fullExport}</button>
    <p class="hint">{t.fullExportHint(exportable.length)}</p>
  {/if}
</section>

<section class="card">
  <h3>{t.importTitle}</h3>
  <label class="file">
    <span class="secondary button">{t.importSsrf}</span>
    <input type="file" accept=".ssrf,.xml,.zip" disabled={busy} onchange={(e) => importFile(picked(e))} />
  </label>
  <label class="file">
    <span class="secondary button">{t.restoreBackup}</span>
    <input type="file" accept=".zip" disabled={busy} onchange={(e) => restoreFile(picked(e))} />
  </label>
  <p class="hint">{t.importHint}</p>
</section>

<section class="card">
  <details class="advanced">
    <summary>{t.advanced}</summary>
    <div class="advanced-body">
      <h3>{t.travelTitle}</h3>
      <p class="hint">{t.travelHint}</p>
      <div class="row">
        <button class="secondary" aria-pressed={panel === 'copy'} onclick={() => (panel = panel === 'copy' ? '' : 'copy')}>{t.copyToGit}</button>
        <button class="secondary" aria-pressed={panel === 'transfer'} onclick={() => (panel = panel === 'transfer' ? '' : 'transfer')}>{t.transferDives}</button>
      </div>
      {#if panel === 'copy'}
        <p class="hint">{t.copyHint}</p>
        <RemoteForm kind="git" {busy} submitLabel={t.copyToGit} onSubmit={copyTo} />
        {#if copied}
          <button class="primary" disabled={busy} onclick={switchToCopy}>{t.switchToCopy}</button>
        {/if}
      {:else if panel === 'transfer'}
        <p class="hint">{t.transferHint}</p>
        <div class="row">
          <button class="chip" aria-pressed={targetKind === 'cloud'} onclick={() => (targetKind = 'cloud')}>{t.srcCloud}</button>
          <button class="chip" aria-pressed={targetKind === 'git'} onclick={() => (targetKind = 'git')}>{t.srcGit}</button>
        </div>
        {#key targetKind}
          <RemoteForm kind={targetKind} {busy} submitLabel={t.transferDives} onSubmit={transferTo} />
        {/key}
      {/if}
    </div>
  </details>
</section>

<section class="card">
  <LanguagePicker disabled={busy} />
  <p class="about"><a href="https://subsurface-divelog.org/" target="_blank" rel="noopener">{t.aboutSubsurface} ↗</a></p>
</section>

<InstallHint />

<section class="card">
  <button class="secondary danger" disabled={busy} onclick={signOut}>{t.signOutDelete}</button>
</section>
</div>

<style>
  @media (min-width: 900px) {
    .data {
      columns: 2;
      column-gap: 16px;
    }
    .data > :global(*) {
      break-inside: avoid;
    }
  }
  h3 {
    margin: 0;
    font-size: 0.9rem;
    color: var(--muted);
  }
  p {
    margin: 0;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .row > button {
    flex: 1;
  }
  .chip[aria-pressed='true'],
  .secondary[aria-pressed='true'] {
    background: var(--accent);
    color: var(--accent-text);
  }
  .chip {
    border: 1px solid var(--line);
    background: transparent;
    color: var(--text);
    border-radius: 999px;
  }
  .danger {
    color: var(--error);
    border-color: var(--error);
  }
  .pending {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .pending li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 6px 0;
    border-top: 1px solid var(--line);
  }
  .switch {
    position: relative;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 44px;
    font-size: 1rem;
    color: var(--text);
    cursor: pointer;
  }
  .switch input {
    position: absolute;
    opacity: 0;
    width: 1px;
    height: 1px;
    min-height: 0;
    padding: 0;
  }
  .track {
    position: relative;
    flex: none;
    width: 48px;
    height: 28px;
    border-radius: 999px;
    background: var(--line);
    transition: background 0.15s;
  }
  .track::before {
    content: '';
    position: absolute;
    top: 4px;
    left: 4px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgb(0 0 0 / 30%);
    transition: transform 0.15s;
  }
  .switch input:checked + .track {
    background: var(--accent);
  }
  .switch input:checked + .track::before {
    transform: translateX(20px);
  }
  .switch input:focus-visible + .track {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .advanced-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .advanced > summary {
    cursor: pointer;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--muted);
  }
  .advanced[open] > summary {
    margin-bottom: 12px;
  }
  .github {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .discard-all {
    align-self: flex-start;
  }
</style>
