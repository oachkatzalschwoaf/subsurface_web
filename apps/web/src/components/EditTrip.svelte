<script lang="ts">
  /** Rename a trip or change its notes. */
  import type { Logbook, Trip, TripEdit } from '@topside/core';
  import { formatDateRange } from '../lib/format.ts';
  import { t } from '../lib/i18n.ts';

  let {
    logbook,
    entry,
    busy,
    onSave,
    onCancel,
  }: {
    logbook: Logbook;
    entry: { trip: Trip; first: number; last: number; dives: number };
    busy: boolean;
    onSave: (edit: TripEdit) => Promise<boolean>;
    onCancel: () => void;
  } = $props();

  /** What the form started with: a sync may replace `entry` while it is open */
  // svelte-ignore state_referenced_locally
  const before = { ...entry.trip };
  // svelte-ignore state_referenced_locally
  let location = $state(entry.trip.location);
  // svelte-ignore state_referenced_locally
  let notes = $state(entry.trip.notes);

  async function save(e: SubmitEvent) {
    e.preventDefault();
    const dives = logbook.dives.filter((d) => d.trip === entry.trip).map((d) => d.when);
    const edit: TripEdit = { location: entry.trip.location, first: entry.first, dives };
    if (location.trim() && location.trim() !== before.location) edit.newLocation = location.trim();
    if (notes.trim() !== before.notes.trim()) edit.notes = notes.trim();
    if (edit.newLocation === undefined && edit.notes === undefined) onCancel();
    else await onSave(edit);
  }
</script>

<form class="card" onsubmit={save}>
  <p class="hint">{formatDateRange(entry.first, entry.last)} · {t.logbook(entry.dives)}</p>
  <label>{t.tripLocation}<input required bind:value={location} /></label>
  <label>{t.tripNotes}<textarea rows="3" bind:value={notes}></textarea></label>
  <div class="row">
    <button type="button" class="secondary" onclick={onCancel}>{t.cancel}</button>
    <button class="primary" disabled={busy}>{busy ? t.uploading : t.save}</button>
  </div>
</form>

<style>
  .row {
    display: flex;
    gap: 12px;
  }
  .row button {
    flex: 1;
  }
</style>
