<script lang="ts">
  /**
   * The pictures of a dive: previews of those kept on this device, the names of the others
   * (added on a PC or another phone; fetched from the GitHub repository if one is set up), adding
   * and removing, and a full-screen view.
   */
  import { pictureKey, type Dive, type Picture } from '@topside/core';
  import { t } from '../lib/i18n.ts';
  import { overlay } from '../lib/overlay.ts';
  import { workspace } from '../lib/workspace.svelte.ts';

  let {
    dive,
    onChange,
    previews = $bindable({}),
  }: {
    dive: Dive;
    /** Saves a change and uploads it when possible; missing = read-only */
    onChange?: ((change: () => Promise<void>) => Promise<boolean>) | undefined;
    /** Object URLs of the previews, by picture key (pictureKey); bound for the profile's thumbnails */
    previews?: Record<string, string>;
  } = $props();

  let input = $state<HTMLInputElement>();
  let open = $state<{ picture: Picture; url: string | null } | null>(null);

  const stored = $derived(new Set(workspace.media.map((m) => m.filename)));

  // Load previews for the pictures on this device; release them when they are no longer shown.
  $effect(() => {
    const wanted = dive.pictures.map((p) => pictureKey(p.filename)).filter((key) => stored.has(key));
    let cancelled = false;
    const urls: Record<string, string> = {};
    void (async () => {
      for (const filename of wanted) {
        const blob = await workspace.mediaBlob(filename, true);
        if (cancelled) return;
        if (blob) urls[filename] = URL.createObjectURL(blob);
      }
      previews = { ...urls };
    })();
    return () => {
      cancelled = true;
      for (const url of Object.values(urls)) URL.revokeObjectURL(url);
    };
  });

  // Pictures from other devices: from the GitHub repository, one after the other, while shown.
  $effect(() => {
    if (!workspace.github) return;
    const missing = dive.pictures.map((p) => pictureKey(p.filename)).filter((key) => !stored.has(key));
    const when = dive.when;
    let cancelled = false;
    void (async () => {
      for (const filename of missing) {
        if (cancelled) return;
        await workspace.fetchPicture(filename, when);
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  const label = (p: Picture) => {
    const minutes = Math.round(p.offset / 60);
    return p.offset < 0 ? t.pictureBefore(-minutes) : t.pictureAt(minutes);
  };
  const shortName = (filename: string) => filename.split('/').pop() ?? filename;

  /** Open the full-screen view; also used by the profile's thumbnails. */
  export async function show(picture: Picture) {
    const key = pictureKey(picture.filename);
    if (!stored.has(key)) await workspace.fetchPicture(key, dive.when);
    const blob = await workspace.mediaBlob(key);
    open = { picture, url: blob ? URL.createObjectURL(blob) : null };
  }
  function close() {
    if (open?.url) URL.revokeObjectURL(open.url);
    open = null;
  }

  async function add(files: FileList | null) {
    const list = files ? Array.from(files) : [];
    if (input) input.value = '';
    await addFiles(list);
  }

  async function addFiles(list: File[]) {
    if (!list.length || !onChange) return;
    await onChange(async () => {
      await workspace.addPictures(dive, list);
    });
  }

  let zone = $state<HTMLElement>();
  let dropping = $state(false);

  // On a PC: pictures dragged onto the card are added like chosen ones. Listeners, not attributes:
  // the card is no control of its own (pictures can also be chosen with the button).
  $effect(() => {
    const el = zone;
    if (!el || !onChange) return;
    let depth = 0;
    const files = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false;
    const enter = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      depth++;
      dropping = true;
    };
    const over = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'copy';
    };
    const leave = (e: DragEvent) => {
      if (!files(e) || --depth > 0) return;
      depth = 0;
      dropping = false;
    };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      dropping = false;
      void addFiles([...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/')));
    };
    // a picture dropped next to the card would otherwise replace the app with the file
    const guard = (e: DragEvent) => {
      if (!files(e) || el.contains(e.target as Node)) return;
      e.preventDefault();
      if (e.type === 'dragover') e.dataTransfer!.dropEffect = 'none';
    };
    const listeners: [EventTarget, string, (e: DragEvent) => void][] = [
      [el, 'dragenter', enter],
      [el, 'dragover', over],
      [el, 'dragleave', leave],
      [el, 'drop', drop],
      [window, 'dragover', guard],
      [window, 'drop', guard],
    ];
    for (const [target, type, fn] of listeners) target.addEventListener(type, fn as EventListener);
    return () => {
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn as EventListener);
      dropping = false;
    };
  });

  async function remove(picture: Picture) {
    if (!onChange || !confirm(t.pictureRemoveConfirm)) return;
    const filename = picture.filename;
    close();
    await onChange(() => workspace.removePicture(dive, filename));
  }
</script>

{#if dive.pictures.length > 0 || onChange}
  <section class="card" class:dropping bind:this={zone}>
    <h3>{t.pictures}</h3>
    {#if dive.pictures.length > 0}
      <ul class="grid-pics">
        {#each dive.pictures as p (p.filename)}
          <li>
            <button class="pic" onclick={() => show(p)} title={shortName(p.filename)}>
              {#if previews[pictureKey(p.filename)]}
                <img src={previews[pictureKey(p.filename)]} alt={shortName(p.filename)} loading="lazy" />
              {:else}
                <span class="missing">{shortName(p.filename)}<small>{stored.has(pictureKey(p.filename)) ? '' : t.pictureMissing}</small></span>
              {/if}
              <small class="when">{label(p)}</small>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if onChange}
      <label class="file">
        <span class="secondary button">{t.addPictures}</span>
        <input bind:this={input} type="file" accept="image/*" multiple onchange={(e) => add(e.currentTarget.files)} />
      </label>
      <p class="hint">{workspace.github ? t.picturesHintGitHub : t.picturesHint}</p>
    {/if}
  </section>
{/if}

{#if open}
  <dialog class="viewer" use:overlay={close} aria-label={shortName(open.picture.filename)}>
    {#if open.url}
      <img src={open.url} alt={shortName(open.picture.filename)} />
    {:else}
      <p class="hint">{shortName(open.picture.filename)} – {t.pictureMissing}</p>
    {/if}
    <div class="bar">
      <span>{label(open.picture)}</span>
      {#if onChange}<button class="link" onclick={() => open && remove(open.picture)}>{t.pictureRemove}</button>{/if}
      <!-- the dialog focuses its first button otherwise, which would be "Remove" -->
      <!-- svelte-ignore a11y_autofocus -->
      <button class="primary" onclick={close} autofocus>{t.close}</button>
    </div>
  </dialog>
{/if}

<style>
  h3 {
    margin: 0;
    font-size: 0.9rem;
    color: var(--muted);
  }
  .dropping {
    outline: 2px dashed var(--accent);
    outline-offset: -2px;
    background: color-mix(in srgb, var(--accent) 10%, var(--card));
  }
  .grid-pics {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(100px, 1fr));
    gap: 8px;
  }
  .pic {
    position: relative;
    width: 100%;
    aspect-ratio: 1;
    padding: 0;
    min-height: 0;
    border-radius: 8px;
    overflow: hidden;
    background: var(--bg);
    border: 1px solid var(--line);
    font-weight: 400;
    color: var(--text);
  }
  .pic img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .missing {
    display: flex;
    flex-direction: column;
    justify-content: center;
    height: 100%;
    padding: 6px;
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
  .missing small {
    color: var(--muted);
  }
  .when {
    position: absolute;
    left: 4px;
    bottom: 4px;
    background: rgb(0 0 0 / 55%);
    color: #fff;
    border-radius: 4px;
    padding: 0 4px;
    font-size: 0.7rem;
  }
  .viewer {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    margin: 0;
    border: 0;
    color: inherit;
    background: rgb(0 0 0 / 92%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 12px;
    gap: 12px;
  }
  .viewer img {
    max-width: 100%;
    max-height: calc(100dvh - 100px);
    object-fit: contain;
  }
  .viewer .hint {
    color: #ddd;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 16px;
    color: #eee;
  }
  .bar .link {
    color: #ff9c94;
  }
</style>
