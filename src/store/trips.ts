/**
 * Trips store — Zustand state with disk-backed persistence.
 *
 * Public API stays compatible with the in-memory version that preceded it
 * (createTrip, getTrip, updateTrip, deleteTrip). Adds:
 *   - `hydrated` flag — true once initial load from SQLite completes.
 *   - `hydrate()` — call once at app start to load existing trips.
 *   - shared-sync entry points (shareTrip / joinShared / mergeRemoteTrip /
 *     flushPending) — see the shared-sync module (src/sync/*).
 *
 * Writes are fire-and-forget: React state updates synchronously (UI feels
 * instant); the SQLite save runs in the background.
 *
 * `updateTrip` is the single mutation funnel. It DIFFS the caller's new items
 * against the old ones and stamps the CRDT merge clocks centrally, so screens
 * keep calling `updateTrip(id, t => ({ ...t, items }))` unchanged and every
 * clock/tombstone rule lives in one place:
 *   - a packed-only flip stamps the item's OWN clock (packedUpdatedAt/packedAt),
 *     never `updatedAt`, so a concurrent content edit on another device can't
 *     revert it;
 *   - a content edit stamps `updatedAt` — and so does a row being marked
 *     `userModified` for the first time, because that flag is a person's
 *     decision and has to reach the other phone;
 *   - an item the caller spliced out is NOT dropped — it becomes a tombstone,
 *     so the delete survives a cross-device merge;
 *   - a rename bumps the name's own clock (`nameUpdatedAt`).
 */

import { create } from 'zustand';
import {
  applyTripInfo,
  healFutureStamps,
  isStandIn,
  latestStamp,
  moveStamps,
  pruneTombstones,
  DEFAULT_PACKERS,
  LAUNDRY_DEFAULT_INTERVAL,
  THOROUGHNESS_DEFAULT,
  type Trip,
  type TripItem,
  type TripInfo,
} from '../data/trip';
import {
  readDeletions,
  rememberDropped,
  withRemembered,
  writeDeletions,
  type Deletions,
} from '../data/deletions';
import { makeId } from '../lib/id';
import { mergeImported } from '../lib/transfer';
import { canSyncWith, isValidShareSecret, makeShareIdentity } from '../sync/share';
import { headOf, mergeTrip } from '../sync/merge';
import { usableTrip } from '../sync/validate';
import {
  now as clockNow,
  initClock,
  observe as observeClock,
  peek as clockPeek,
  lowerClockTo,
  MAX_SKEW_MS,
} from '../sync/clock';
import {
  holdAtStart,
  LAST_REAL_DATE,
  lowered,
  readHold,
  settleHold,
  type ClockHold,
} from '../sync/clockHold';
import { getSyncMeta, setSyncMeta } from '../storage/kv';
import { useSettingsStore } from './settings';
import { loadAllTrips, saveTrip, deleteTripFromDb } from './db';
import { containListeners, readSaved } from './safety';
import { logEvent, logError, logWarn } from '../feedback/log';
import { QA_MODE } from '../qa/qaMode';
import { qaTrips } from '../qa/fixtures';

/**
 * Heal duplicate ids in loaded data (legacy `${prefix}${Date.now()}` ids
 * could collide). Reassigns colliding trip ids, and item/packer ids within
 * each trip. Returns the cleaned list plus the trips that were mutated so
 * the caller can persist just those.
 */
function repairIds(trips: Trip[]): { trips: Trip[]; changed: Trip[] } {
  const seenTrip = new Set<string>();
  const changed: Trip[] = [];

  const out = trips.map((t) => {
    let mutated = false;

    let tripId = t.id;
    if (seenTrip.has(tripId)) {
      tripId = makeId('t');
      mutated = true;
    }
    seenTrip.add(tripId);

    const seenItem = new Set<string>();
    const items = t.items.map((it) => {
      let id = it.id;
      if (seenItem.has(id)) {
        id = makeId('c');
        mutated = true;
      }
      seenItem.add(id);
      return id === it.id ? it : { ...it, id };
    });

    const seenPacker = new Set<string>();
    const packers = t.packers.map((p) => {
      let id = p.id;
      if (seenPacker.has(id)) {
        id = makeId('p');
        mutated = true;
      }
      seenPacker.add(id);
      return id === p.id ? p : { ...p, id };
    });

    if (mutated) {
      const repaired: Trip = { ...t, id: tripId, items, packers };
      changed.push(repaired);
      return repaired;
    }
    return t;
  });

  return { trips: out, changed };
}

/** Default legacy-missing merge clocks on a loaded trip's items so nothing
 *  downstream sees `undefined` addedAt/updatedAt. Trips persisted before the
 *  shared-sync fields existed read those back as absent; give them the trip's
 *  own clock. Returns the same value when nothing needed filling, or when it is
 *  not shaped like a trip at all (the check that follows deals with that). */
function migrateLoadedTrip(raw: unknown): unknown {
  const t = raw as Trip | null;
  if (!Array.isArray(t?.items)) return raw;
  let changed = false;
  const fallback = t.updatedAt || t.createdAt || 0;
  const items = t.items.map((it: TripItem | null) => {
    if (typeof it !== 'object' || it === null) return it;
    if (it.addedAt != null && it.updatedAt != null) return it;
    changed = true;
    const base = it.updatedAt ?? it.addedAt ?? fallback;
    return { ...it, addedAt: it.addedAt ?? base, updatedAt: it.updatedAt ?? base };
  });
  return changed ? { ...t, items } : raw;
}

/** Set while this phone's own dates run ahead of its clock and it isn't known
 *  yet which of the two is wrong (sync/clockHold.ts). */
let hold: ClockHold | null = null;

function setHold(next: ClockHold | null): void {
  const changed = next?.cap !== hold?.cap || next?.mark !== hold?.mark;
  hold = next;
  if (changed) setSyncMeta('clockHold', next ? JSON.stringify(next) : '').catch(() => {});
}

/** A trip as it goes out to the partner. */
export function tripToSend(trip: Trip): Trip {
  const h = hold;
  return h ? moveStamps(trip, (stamp) => lowered(stamp, h)) : trip;
}

/** Whether the time on a partner's phone is needed to settle that. */
export function needsTime(): boolean {
  return hold !== null;
}

/** What was deleted here and is no longer marked in the trip, by trip id. */
let deletions = new Map<string, Deletions>();

function saveDeletions(): void {
  setSyncMeta('deletions', writeDeletions(deletions)).catch(() => {});
}

/** Drop a trip's old deletion markers, remembering what they said. */
function pruneAndRemember(trip: Trip, now: number): Trip {
  const pruned = pruneTombstones(trip, now);
  const known = deletions.get(trip.id) ?? {};
  const next = rememberDropped(known, trip, pruned);
  if (next !== known) {
    deletions.set(trip.id, next);
    saveDeletions();
  }
  return pruned;
}

/** One saved trip, checked and tidied. Null when it can't be read. */
function readSavedTrip(raw: unknown, now: number): Trip | null {
  const trip = usableTrip(migrateLoadedTrip(raw));
  if (!trip) return null;
  if (!trip.shareIdentity && (raw as Trip).shareIdentity !== undefined) {
    logWarn('share', 'a saved sharing key could not work: trip kept, sharing removed');
  }
  // Prune old tombstones (an unpruned trip grows until public relays reject its
  // published state). Dates ahead of the clock are left as they are, because the
  // clock may be the one that is wrong (sync/clockHold.ts).
  return pruneAndRemember(healFutureStamps(trip, LAST_REAL_DATE), now);
}

/** Has a content field (anything except `packed`, which rides its own clock)
 *  changed between the old and new copy of an item? Provenance fields
 *  (fromTypeIds/originName) are deliberately excluded so a recompose that only
 *  re-tags provenance doesn't spuriously out-clock a peer's real edit. A revive
 *  (deletedAt cleared) counts as a content change so it wins the merge.
 *  `userModified` is handled separately by `userIntentGained` — it is only half
 *  provenance. */
function itemContentChanged(a: TripItem, b: TripItem): boolean {
  return (
    a.name !== b.name ||
    a.quantity !== b.quantity ||
    a.category !== b.category ||
    a.assigneeId !== b.assigneeId ||
    a.source !== b.source ||
    (a.deletedAt ?? 0) !== (b.deletedAt ?? 0)
  );
}

/**
 * Did this write just mark the row as one a PERSON has decided about?
 *
 * `userModified` is asymmetric, and filing it under provenance cost us a real
 * sync hole. It is raised ONLY by a user gesture (rename, quantity, assignee,
 * category, add-bar bump) and lowered ONLY by the composer reclassifying an
 * edited row as custom — and it is load-bearing, since it is the flag that stops
 * the composer overwriting or dropping a row.
 *
 * So false→true is a person's decision and MUST advance the merge clock. When it
 * didn't, a gesture whose other fields landed on the values already there
 * (re-confirming a rename, stepping a quantity back) wrote the flag to this
 * phone's disk and nowhere else: the row kept its old stamp, a partner's earlier
 * delete still out-clocked it, and the item vanished on both phones
 * (`qa/regressions/trip-sync-seed-161340779.json`).
 *
 * true→false stays clock-free — THAT one really is provenance, and bumping on it
 * would let a recompose out-clock a peer's real edit, the defect
 * `itemContentChanged`'s exclusions exist to prevent. Same doctrine as
 * `merge.ts`'s `foldClock`: a person's action counts, the composer's stamp does
 * not. Pinned by `../sync/__tests__/userIntentClock.test.ts`.
 */
function userIntentGained(prev: TripItem, next: TripItem): boolean {
  return !prev.userModified && !!next.userModified;
}

/**
 * Diff the caller's new trip against the old one and stamp every merge clock.
 * The heart of the CRDT store: screens stay clock-unaware, this centralizes it.
 *
 * A stand-in (a joined trip that hasn't arrived yet) must not change the real
 * one, so on it only what a person does to an item is dated now. Its own date
 * stays low: a change to the settings counts it up by one, enough to win on
 * phones that hold nothing but stand-ins. Items that merely come with a trip
 * type are dated 0, and go without a trace when the type does, because the real
 * trip has the same ones and what was decided about them there stands.
 */
function stampTripUpdate(old: Trip, base: Trip): Trip {
  const at = clockNow();
  const standIn = isStandIn(old);
  const newSettings = headOf(base) !== headOf(old);
  const justComesWithType = (it: TripItem) =>
    standIn && it.source === 'generated' && !it.userModified;
  const oldById = new Map(old.items.map((it) => [it.id, it]));
  const newIds = new Set(base.items.map((it) => it.id));

  const items: TripItem[] = [];
  for (const it of base.items) {
    const prev = oldById.get(it.id);
    if (!prev) {
      // Newly added — ensure it carries its own clocks.
      items.push({
        ...it,
        addedAt: justComesWithType(it) ? 0 : (it.addedAt ?? at),
        updatedAt: justComesWithType(it) ? 0 : (it.updatedAt ?? at),
        packed: it.packed ?? false,
      });
      continue;
    }
    let next = it;
    if (itemContentChanged(prev, it) || userIntentGained(prev, it)) {
      next = { ...next, updatedAt: justComesWithType(it) ? 0 : at };
    }
    if (!!it.packed !== !!prev.packed) {
      next = { ...next, packedUpdatedAt: at, packedAt: it.packed ? at : undefined };
    }
    items.push(next);
  }

  // Items the caller spliced out become tombstones (a delete must survive a
  // cross-device merge). An already-dead tombstone the caller dropped (e.g. a
  // display-filtered reorder) is preserved untouched so pruning can still
  // retire it — re-stamping it would keep it alive in the payload forever.
  for (const prev of old.items) {
    if (newIds.has(prev.id)) continue;
    if (prev.deletedAt != null) {
      items.push(prev);
      continue;
    }
    if (newSettings && justComesWithType(prev)) continue;
    items.push({ ...prev, deletedAt: at, updatedAt: at });
  }

  // A rename stamps the name's own clock so it wins on every paired device.
  const nameChanged = base.name !== old.name;
  const stamped: Trip = {
    ...base,
    items,
    updatedAt: standIn ? old.updatedAt + (newSettings ? 1 : 0) : at,
    nameUpdatedAt: nameChanged ? at : (base.nameUpdatedAt ?? old.nameUpdatedAt),
  };
  // Keep dead weight bounded wherever tombstones are minted.
  return pruneAndRemember(stamped, Date.now());
}

interface TripsState {
  trips: Trip[];
  /** True once the initial load from SQLite has completed (success or fail). */
  hydrated: boolean;

  /** Load all trips from SQLite. Call once at app start. */
  hydrate: () => Promise<void>;

  /** Create a new trip from a completed Trip Information step; returns the
   *  new id. */
  createTrip: (info: TripInfo) => string;

  /** Lookup by id. Returns undefined if not found. */
  getTrip: (id: string) => Trip | undefined;

  /** Apply an update function, diff-and-stamp merge clocks, bump updatedAt,
   *  persist. No-op if id missing. */
  updateTrip: (id: string, fn: (t: Trip) => Trip) => void;

  /** Clone an existing trip with a new id; returns the new id. */
  duplicateTrip: (id: string) => string | null;

  /** Trip-level-additive import (spec step 7). Never mutates existing trips;
   *  collisions get a fresh id + " (imported)" name, and so do the ones that
   *  were `shared` when exported. Returns count added. `onDisk` is every saved
   *  id (db.ts § savedTripIds): saving replaces by id, so without it a trip
   *  that couldn't be read would be overwritten. */
  importTrips: (imported: Trip[], shared?: ReadonlySet<string>, onDisk?: string[]) => number;

  deleteTrip: (id: string) => void;

  // ---- shared-sync ----
  /** Mint (or return the existing) share secret for a trip. Sharing is
   *  permanent once minted — the secret never rotates. */
  shareTrip: (tripId: string) => string | null;
  /** Create a local trip paired to an existing shared secret (tapped link /
   *  scanned QR). Idempotent: re-joining the same secret returns the trip
   *  already paired to it. Returns the local trip id, or null (and adds
   *  nothing) when the key could never work. */
  joinShared: (secret: string) => string | null;
  /** Merge an incoming remote copy, matched by shared secret (NOT id — devices
   *  have independent local ids). Conflict-free per merge.ts. */
  mergeRemoteTrip: (remote: Trip) => void;
  /** A partner's phone was asked the time and gave this answer just now. Shows
   *  whether our clock is right when our dates run ahead of it, and lowers them
   *  if so (sync/clockHold.ts). */
  heardTime: (theirTime: number) => void;
  /** Durably write all current state, AWAITED. Per-trip saves are otherwise
   *  fire-and-forget, so a change made right before the app is backgrounded can
   *  be lost if the OS suspends/kills the app before the write lands. */
  flushPending: () => Promise<void>;
}

function persist(trip: Trip): void {
  saveTrip(trip).catch((err) => {
    // "My change didn't stick" is almost always a failed write. Counts only,
    // never the packing list's contents.
    logError('trips', err, { during: 'persist', items: trip.items.length });
    console.warn('packing-list: failed to persist trip', err);
  });
}

export const useTripsStore = create<TripsState>()((set, get) => ({
  trips: [],
  hydrated: false,

  hydrate: async () => {
    const persistClock = (v: number) => {
      setSyncMeta('clock', String(v)).catch(() => {});
    };
    try {
      const [persistedClock, keptHold, keptDeletions, saved] = await Promise.all([
        getSyncMeta('clock').catch(() => null), // the trips carry stamps of their own
        getSyncMeta('clockHold').catch(() => null),
        getSyncMeta('deletions').catch(() => null),
        loadAllTrips(),
      ]);
      deletions = readDeletions(keptDeletions);
      // Hygiene before anything reads the data, one trip at a time.
      const phys = Date.now();
      const { records: healed, changed: hygieneChanged } = readSaved('trips', saved, (raw) =>
        readSavedTrip(raw, phys)
      );

      // Initialise the skew-resistant clock above both the persisted high-water
      // mark and anything already on disk.
      let maxTs = persistedClock ? Number(persistedClock) || 0 : 0;
      for (const t of healed) maxTs = Math.max(maxTs, latestStamp(t));
      maxTs = Math.min(maxTs, LAST_REAL_DATE);
      hold = readHold(keptHold);
      setHold(holdAtStart(maxTs, phys, hold));
      // Above all of it, so that the next edit is dated after what it changes.
      initClock(maxTs, persistClock, Infinity);

      if (QA_MODE && healed.length === 0) {
        set({ trips: qaTrips(), hydrated: true });
        return;
      }
      const { trips, changed } = repairIds(healed);
      // The counts that answer "I opened it and my trips were gone".
      logEvent('trips', 'hydrated', {
        trips: trips.length,
        shared: trips.filter((t) => !!t.shareIdentity).length,
        healed: hygieneChanged.length,
        repaired: changed.length,
        datesAhead: hold !== null,
      });
      set({ trips, hydrated: true });
      // Persist any trip whose data hygiene or id-repair changed on load.
      const dirty = new Set([...hygieneChanged, ...changed].map((t) => t.id));
      for (const t of trips) if (dirty.has(t.id)) persist(t);
    } catch (err) {
      // Fail open: mark hydrated so UI unblocks; trips just stay empty. The
      // user is now staring at an empty home screen with their data on disk.
      logError('trips', err, { during: 'hydrate' });
      console.warn('packing-list: failed to load trips from disk', err);
      initClock(Date.now(), persistClock);
      set({ hydrated: true });
    }
  },

  createTrip: (info) => {
    const id = makeId('t');
    const now = clockNow();
    const trip: Trip = {
      id,
      // Account gender personalizes the seeded list — read at create time.
      ...applyTripInfo(info, [], useSettingsStore.getState().gender),
      nameUpdatedAt: now,
      packers: DEFAULT_PACKERS,
      createdAt: now,
      updatedAt: now,
    };
    set((s) => ({ trips: [trip, ...s.trips] }));
    persist(trip);
    return id;
  },

  getTrip: (id) => get().trips.find((t) => t.id === id),

  updateTrip: (id, fn) => {
    let updated: Trip | undefined;
    set((s) => ({
      trips: s.trips.map((t) => {
        if (t.id !== id) return t;
        const next = fn(t);
        // Handed back as it was: nothing to date, save or send.
        if (next === t) return t;
        updated = stampTripUpdate(t, next);
        return updated;
      }),
    }));
    if (updated) persist(updated);
  },

  duplicateTrip: (id) => {
    const original = get().trips.find((t) => t.id === id);
    if (!original) return null;
    const newId = makeId('t');
    const now = clockNow();
    // Reset packed-state; drop tombstones and the share identity (a copy is a
    // new, unshared trip); same name + " (copy)".
    const dup: Trip = {
      ...original,
      id: newId,
      name: `${original.name} (copy)`,
      nameUpdatedAt: now,
      items: original.items
        .filter((it) => it.deletedAt == null)
        .map((it) => ({
          ...it,
          packed: false,
          packedAt: undefined,
          packedUpdatedAt: undefined,
          addedAt: now,
          updatedAt: now,
        })),
      shareIdentity: undefined,
      createdAt: now,
      updatedAt: now,
    };
    set((s) => ({ trips: [dup, ...s.trips] }));
    persist(dup);
    return newId;
  },

  importTrips: (imported, shared, onDisk) => {
    const { trips, addedTrips } = mergeImported(get().trips, imported, shared, onDisk);
    set({ trips });
    for (const t of addedTrips) persist(t);
    return addedTrips.length;
  },

  deleteTrip: (id) => {
    // Local hard-delete: deleting your copy of a shared trip doesn't delete the
    // partner's (matches grocery — no trip-level tombstone).
    set((s) => ({ trips: s.trips.filter((t) => t.id !== id) }));
    if (deletions.delete(id)) saveDeletions();
    deleteTripFromDb(id).catch((err) =>
      console.warn('packing-list: failed to delete trip from disk', err)
    );
  },

  shareTrip: (tripId) => {
    const trip = get().trips.find((t) => t.id === tripId);
    if (!trip) return null;
    const secret = trip.shareIdentity?.secret;
    if (canSyncWith(secret)) return secret;
    const identity = makeShareIdentity();
    // Route through updateTrip: the item diff is a no-op (items unchanged), so
    // no item clocks bump, but the whole-trip updatedAt bumps so the new
    // shareIdentity head propagates and the sync engine picks it up.
    get().updateTrip(tripId, (t) => ({ ...t, shareIdentity: identity }));
    return identity.secret;
  },

  joinShared: (secret) => {
    const existing = get().trips.find(
      (t) => t.shareIdentity?.secret === secret
    );
    if (existing) return existing.id;
    if (!isValidShareSecret(secret)) {
      logWarn('share', 'refused an invite: its key could not work');
      return null;
    }
    const now = clockNow();
    const trip: Trip = {
      id: makeId('t'),
      // "Shared trip" is only a placeholder shown until the first sync arrives.
      // nameUpdatedAt:0 makes it lose the name merge to whatever the trip is
      // actually called, so joining never renames the other person's trip.
      // updatedAt:0 does the same for the length, types and packers, which go
      // by the trip's own date, and it stays low until the real trip is here
      // (see stampTripUpdate).
      name: 'Shared trip',
      nameUpdatedAt: 0,
      duration: 3,
      typeIds: [],
      packers: [...DEFAULT_PACKERS],
      items: [],
      canDoLaundry: false,
      laundryIntervalDays: LAUNDRY_DEFAULT_INTERVAL,
      thoroughness: THOROUGHNESS_DEFAULT,
      shareIdentity: { secret, createdAt: now },
      createdAt: now,
      updatedAt: 0,
    };
    set((s) => ({ trips: [trip, ...s.trips] }));
    persist(trip);
    return trip.id;
  },

  mergeRemoteTrip: (remote) => {
    const secret = remote.shareIdentity?.secret;
    if (!secret) return;
    const local = get().trips.find((t) => t.shareIdentity?.secret === secret);
    if (!local) return;
    // Heal the INCOMING copy too (hydrate only heals disk): a peer on an older
    // build could republish far-future poisoned stamps on every sync.
    const healed = healFutureStamps(remote, Date.now() + MAX_SKEW_MS);
    // Advance our clock past every timestamp in the incoming copy so our NEXT
    // local edit out-clocks whatever the peer last did.
    observeClock(latestStamp(healed));
    // An old copy must not bring back what was deleted here, however long ago.
    const known = deletions.get(local.id);
    const merged = mergeTrip(known ? withRemembered(local, healed, known) : local, healed);
    // A repaired copy (dated 0, see usableItem) that lost to a healthy item of
    // the same name leaves nothing behind. Kept as a deletion, it would tie with
    // that same copy when a partner on 1.0.15 sends it as the one they kept, and
    // the item would be gone here and still there for them.
    merged.items = merged.items.filter((it) => it.deletedAt !== 0);
    // A converged echo (peer answering hello / reconnect force-publish) must
    // not cost a store update + full SQLite write + re-render.
    if (JSON.stringify(merged) === JSON.stringify(local)) return;
    set((s) => ({
      trips: s.trips.map((t) => (t.id === local.id ? merged : t)),
    }));
    persist(merged);
  },

  heardTime: (theirTime) => {
    const h = hold;
    if (!h) return;
    const answer = settleHold(clockPeek(), Date.now(), theirTime);
    // Either way it is settled until the next start, which looks again.
    setHold(null);
    if (answer === 'stand') return;
    const old = get().trips;
    const trips = old.map((t) => moveStamps(t, (stamp) => lowered(stamp, h)));
    lowerClockTo(lowered(clockPeek(), h));
    set({ trips });
    trips.forEach((t, i) => {
      if (t !== old[i]) persist(t);
    });
    for (const [id, items] of deletions)
      deletions.set(
        id,
        Object.fromEntries(Object.entries(items).map(([k, at]) => [k, lowered(at, h)]))
      );
    if (deletions.size > 0) saveDeletions();
  },

  flushPending: async () => {
    const trips = get().trips;
    await Promise.all(trips.map((t) => saveTrip(t).catch(() => {})));
    try {
      await setSyncMeta('clock', String(clockPeek()));
    } catch {
      /* best-effort */
    }
  },
}));
containListeners('trips', useTripsStore);
