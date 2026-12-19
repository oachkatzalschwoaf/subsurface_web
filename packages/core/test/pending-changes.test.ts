/** Several changes waiting for one sync: each was made on a view with the earlier ones applied. */
import { describe, expect, it } from 'vitest';
import {
  applyDrafts,
  applyEdit,
  applyTripEdit,
  editableCopy,
  listTrips,
  newDive,
  newDiveComputer,
  newDraft,
  parseLogbook,
  tripBeforeEdits,
  type DiveDraft,
  type Logbook,
  type TripChoice,
  type TripEdit,
} from '../src/index.ts';
import { sampleRepo } from './fixtures/sample-repo.ts';
import { treeFromObject } from './helpers/git-tree.ts';

const base = (): Logbook => parseLogbook(treeFromObject(sampleRepo)).logbook;
const at = (iso: string) => Date.parse(`${iso}Z`) / 1000;
const draft = (iso: string): DiveDraft => {
  const dive = newDive(at(iso));
  dive.computers.push(newDiveComputer(dive.when, 2400));
  return newDraft({ dive, entry: null, exit: null, activityId: null, manualEntry: false, utcOffset: null, fileName: `${iso}.fit` });
};
const NEW_TRIP: TripChoice = { kind: 'new', location: 'Atoll', notes: '' };

describe('changes waiting for one sync', () => {
  it('keeps a site chosen for a dive while the site waits too', () => {
    const first = draft('2030-12-30T09:00:00');
    first.site = { kind: 'new', name: 'House Reef', location: null };
    const drafts = [first, draft('2030-12-30T12:00:00')];
    const shown = base();
    applyDrafts(shown, drafts, NEW_TRIP);
    const uuid = shown.sites.find((s) => s.name === 'House Reef')!.uuid;

    const synced = base();
    applyDrafts(synced, drafts, NEW_TRIP);
    const site = synced.sites.find((s) => s.name === 'House Reef')!;
    expect(site.uuid).not.toBe(uuid); // created again, with an ID of its own
    const dive = applyEdit(synced, { when: at('2030-12-30T12:00:00'), changes: {}, site: { kind: 'existing', uuid, name: 'House Reef' } });
    expect(dive?.siteUuid).toBe(site.uuid);
  });

  it('leaves the dive where it is when the chosen site is gone', () => {
    const logbook = base();
    const dive = logbook.dives.find((d) => d.siteUuid !== null)!;
    const before = dive.siteUuid;
    applyEdit(logbook, { when: dive.when, changes: {}, site: { kind: 'existing', uuid: 1, name: 'Nowhere' } });
    expect(dive.siteUuid).toBe(before);
  });

  it('adds dives to a trip whose new name waits', () => {
    const first = at('2030-12-30T09:00:00');
    const edits: TripEdit[] = [
      { location: 'Atoll', first, newLocation: 'North Atoll' },
      { location: 'North Atoll', first, newLocation: 'North Atoll 2030' },
    ];
    const choice = tripBeforeEdits({ kind: 'existing', location: 'North Atoll 2030', first }, edits);
    expect(choice).toEqual({ kind: 'existing', location: 'Atoll', first });

    const synced = editableCopy(base());
    applyDrafts(synced, [draft('2030-12-30T09:00:00')], NEW_TRIP);
    applyDrafts(synced, [draft('2031-01-01T09:00:00')], choice);
    for (const edit of edits) applyTripEdit(synced, edit);
    const trips = listTrips(synced).filter((t) => t.first >= first);
    expect(trips.map((t) => [t.trip.location, t.dives])).toEqual([['North Atoll 2030', 2]]);
  });

  it('leaves other trip choices alone', () => {
    const edits: TripEdit[] = [{ location: 'Atoll', first: 5, newLocation: 'North Atoll' }];
    for (const choice of [{ kind: 'none' }, NEW_TRIP, { kind: 'existing', location: 'North Atoll', first: 6 }] as TripChoice[])
      expect(tripBeforeEdits(choice, edits)).toEqual(choice);
  });

});
