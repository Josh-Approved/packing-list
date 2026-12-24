/**
 * Intent-fuzz MODEL — packing-list trust core (Uplevel 3 / T1). NOT a test file.
 *
 * Drives the REAL `useTripsStore` (loaded once per test file and put back to its
 * initial state at the start of every run; persistence + settings mocked by the
 * CALLING test file so it stays hermetic — Google's "small" test: no disk, no
 * network, no real timers) through random user stories, and after every
 * command asserts INTENT —
 * what a person expects, not "the state happened to converge".
 *
 * The trust core here is trips × items × trip-types (the "kits") × packed state,
 * plus the export/import transfer layer. Three of the four oracles come straight
 * from the T1 spec's packing bullet; the two structural ones bind everywhere:
 *
 *   I-NODUP        no two items in a trip share a name (case-insensitive) — kit
 *                  composition (max() merge) and add-item (bump-not-duplicate)
 *                  both dedupe, so a duplicate row is always a bug.
 *   I-PACKED       checked (packed) state survives a trip edit: for any item
 *                  name that persists across a type toggle / duration change,
 *                  its packed flag is unchanged (spec: "checked state survives
 *                  trip edits").
 *   I-KEEP         a user-modified / custom item survives type toggles — its
 *                  name is still present after recompose (spec + trip.ts §3).
 *   I-ROUNDTRIP    parseTransfer(serializeTrips(trips)) restores everything a
 *                  person would recognise as theirs (spec: "import restores
 *                  exactly what export wrote"). Deleted items, merge clocks and
 *                  the sharing key are left out of the file on purpose.
 *   I-IMPORT-NOLOSS  importing an exported set is purely additive: every prior
 *                  trip is untouched and exactly N trips are added.
 *
 * Oracles are intent statements, never convergence alone (canon, 2026-07-03).
 * The model is only the intent ledger (which trips exist); it never
 * re-implements composeItems — every quantity/drop/merge decision is read back
 * from the real store.
 *
 * Gender is held at 'unspecified' (the default, and the overwhelmingly common
 * path); the gendered seed rules are a small, orthogonal surface. Varying it is
 * a future extension, not a weakened oracle.
 *
 * WHY THIS LIVES HERE AND NOT IN THE TEST FILE. The replay kit enumerates EVERY
 * checked-in fixture from every call site, so a `packing` fixture has to be
 * replayable from the trip-sync file too — and a builder that lives inside a
 * `*.test.ts` can't be imported by another test without re-registering that
 * file's whole suite. Keeping the model here (the shape `replay.ts` documents)
 * is what lets one call site register every model. Requiring this module does
 * NOT install the store mocks — the test file that imports it must (see
 * `src/store/__tests__/intentFuzz.test.ts`).
 */

import fc from 'fast-check';
import { intent } from '../harness';

import {
  applyTypeToggle,
  applyDurationChange,
  MAX_DURATION_DAYS,
  MIN_DURATION_DAYS,
  SHARED_ASSIGNEE,
  TRIP_TYPES,
  tripOpts,
  visibleItems,
  type Trip,
  type TripItem,
  type TripInfo,
  type TripTypeId,
} from '../../../src/data/trip';
import { serializeTrips, parseTransfer } from '../../../src/lib/transfer';

/** The model key crystallized fixtures carry. */
export const PACKING_MODEL = 'packing';

const TYPE_IDS: TripTypeId[] = TRIP_TYPES.map((t) => t.id);
// Names a user types by hand. A deliberate mix: some collide with generated
// rule names (exercises the add-item bump-not-duplicate dedupe path) and some
// are wholly novel (exercises a real custom item surviving recompose).
const CUSTOM_NAMES = ['Socks', 'Passport', 'Charger cable', 'Snacks', 'Book', 'Journal', 'Kite', 'Fishing rod'];

const norm = (s: string) => s.trim().toLowerCase();

// Shared-sync stores deletes as tombstones (deletedAt != null) that ride in the
// trip for cross-device merge but are never shown or counted. Every oracle
// reasons over VISIBLE items, exactly like the UI.
const visible = (t: Trip): TripItem[] => t.items.filter((it) => it.deletedAt == null);

/**
 * Key-order-insensitive structural serialization. "Import restores exactly what
 * export wrote" is a claim about the DATA, not object key insertion order —
 * validateTrip legitimately rebuilds each trip with a canonical key order. Array
 * order is preserved (item order must survive the round-trip); object keys are
 * sorted so two structurally-identical values stringify identically.
 */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, (val as Record<string, unknown>)[k]]))
      : val
  );
}

// The REAL store type (just the slice the fuzzer drives).
type TripsState = {
  trips: Trip[];
  createTrip: (info: TripInfo) => string;
  getTrip: (id: string) => Trip | undefined;
  updateTrip: (id: string, fn: (t: Trip) => Trip) => void;
  duplicateTrip: (id: string) => string | null;
  importTrips: (imported: Trip[]) => number;
  deleteTrip: (id: string) => void;
};
type TripsStore = {
  getState: () => TripsState;
  getInitialState: () => TripsState;
  setState: (state: TripsState, replace: true) => void;
};

export interface Real {
  store: TripsStore;
}
export interface Model {
  // Intent ledger: the trip ids we believe exist. Resynced from the real store
  // after every mutation, so it is authoritative but never re-derives item
  // state (that is always read back from the store — the oracle's source).
  tripIds: string[];
}

// ---------------------------------------------------------------------------
// Oracle helpers
// ---------------------------------------------------------------------------

function tripAt(m: Model, r: Real, pick: number): Trip | undefined {
  if (m.tripIds.length === 0) return undefined;
  const id = m.tripIds[pick % m.tripIds.length];
  return r.store.getState().getTrip(id);
}

function resync(m: Model, r: Real): void {
  m.tripIds = r.store.getState().trips.map((t) => t.id);
}

/** I-NODUP: no two VISIBLE items share a case-insensitive name. (Tombstones may
 *  legitimately share a name with a live re-add — they're invisible.) */
function assertNoDupNames(t: Trip, ctx: string): void {
  const seen = new Set<string>();
  for (const it of visible(t)) {
    const k = norm(it.name);
    intent(`${ctx}: two items named "${it.name}" — kit composition/add must dedupe`, !seen.has(k));
    seen.add(k);
  }
}

/** name -> packed, for the before/after "checked survives" comparison. */
function packedByName(t: Trip): Map<string, boolean> {
  const m = new Map<string, boolean>();
  for (const it of visible(t)) m.set(norm(it.name), it.packed);
  return m;
}

/**
 * I-PACKED + I-KEEP after a recompose (type toggle / duration change). For any
 * item NAME present both before and after, packed must be unchanged (a still-
 * present item never silently loses its check). And any custom/user-modified
 * item present before must still be present after (its edits are never dropped).
 */
function assertRecomposePreserved(before: Trip, after: Trip, ctx: string): void {
  const afterPacked = packedByName(after);
  const beforePacked = packedByName(before);
  for (const [name, packed] of beforePacked) {
    if (afterPacked.has(name)) {
      intent(
        `${ctx}: packed state of "${name}" changed across a trip edit (was ${packed}, now ${afterPacked.get(name)})`,
        afterPacked.get(name) === packed
      );
    }
  }
  const afterNames = new Set(visible(after).map((it) => norm(it.name)));
  for (const it of visible(before)) {
    if (it.source === 'custom' || it.userModified) {
      intent(
        `${ctx}: user-modified/custom item "${it.name}" was dropped by a trip edit`,
        afterNames.has(norm(it.name))
      );
    }
  }
}

/** I-DELETE-STICKS: a row the user deleted stays gone through a recompose that
 *  did not switch a new kit on (defect packing-list-20260908-1). Switching a kit
 *  ON is the one edit that may bring a row back, and only rows no already-chosen
 *  kit produced — so the caller passes `mayRevive: false` for a duration change
 *  and for switching a kit OFF. */
function assertDeletesStuck(before: Trip, after: Trip, ctx: string): void {
  const afterVisible = new Set(visible(after).map((it) => it.id));
  for (const it of before.items) {
    if (it.deletedAt == null) continue;
    intent(
      `${ctx}: deleted item ${it.id} ("${it.name}") came back — a trip edit must never undo a delete`,
      !afterVisible.has(it.id)
    );
  }
}

// ---------------------------------------------------------------------------
// Commands — one per real user action
// ---------------------------------------------------------------------------

class CreateTrip implements fc.Command<Model, Real> {
  constructor(readonly typeIds: TripTypeId[], readonly duration: number) {}
  check = () => true;
  run(m: Model, r: Real): void {
    const info: TripInfo = {
      name: `Trip ${m.tripIds.length + 1}`,
      duration: this.duration,
      // Essentials is always in the real create flow's default; include it so
      // trips are never empty, plus the drawn extras.
      typeIds: Array.from(new Set<TripTypeId>(['essentials', ...this.typeIds])),
      canDoLaundry: false,
      laundryIntervalDays: 4,
      thoroughness: 'normal',
    };
    const id = r.store.getState().createTrip(info);
    const t = r.store.getState().getTrip(id)!;
    assertNoDupNames(t, 'create');
    resync(m, r);
  }
  toString = () => `create([${this.typeIds.join(',')}], ${this.duration}d)`;
}

class ToggleType implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly typeId: TripTypeId) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const before = tripAt(m, r, this.pick);
    if (!before) return;
    const id = before.id;
    const switchingOff = before.typeIds.includes(this.typeId);
    r.store.getState().updateTrip(id, (t) => {
      const { typeIds, items } = applyTypeToggle(t, this.typeId);
      return { ...t, typeIds, items };
    });
    const after = r.store.getState().getTrip(id)!;
    assertNoDupNames(after, 'toggle-type');
    assertRecomposePreserved(before, after, 'toggle-type');
    // Switching a kit ON legitimately restores rows only that kit brings.
    if (switchingOff) assertDeletesStuck(before, after, 'toggle-type-off');
    resync(m, r);
  }
  toString = () => `toggleType(#${this.pick}, ${this.typeId})`;
}

class ChangeDuration implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly duration: number) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const before = tripAt(m, r, this.pick);
    if (!before) return;
    const id = before.id;
    r.store.getState().updateTrip(id, (t) => ({
      ...t,
      duration: Math.min(MAX_DURATION_DAYS, Math.max(MIN_DURATION_DAYS, Math.round(this.duration))),
      items: applyDurationChange(t, this.duration),
    }));
    const after = r.store.getState().getTrip(id)!;
    assertNoDupNames(after, 'change-duration');
    assertRecomposePreserved(before, after, 'change-duration');
    assertDeletesStuck(before, after, 'change-duration');
    resync(m, r);
  }
  toString = () => `changeDuration(#${this.pick}, ${this.duration}d)`;
}

class TogglePacked implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly itemPick: number) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const vis = visible(t);
    if (vis.length === 0) return;
    const item = vis[this.itemPick % vis.length];
    const want = !item.packed;
    r.store.getState().updateTrip(t.id, (tr) => ({
      ...tr,
      items: tr.items.map((it) => (it.id === item.id ? { ...it, packed: want } : it)),
    }));
    const after = r.store.getState().getTrip(t.id)!.items.find((it) => it.id === item.id);
    intent(`last check action on "${item.name}" wins (wanted ${want})`, after?.packed === want);
    resync(m, r);
  }
  toString = () => `togglePacked(#${this.pick}, item#${this.itemPick})`;
}

class AddCustomItem implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly name: string) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const id = t.id;
    const name = this.name.trim();
    // Mirror handleAddItem: dedupe/revive against VISIBLE items, else append.
    r.store.getState().updateTrip(id, (tr) => {
      const lower = norm(name);
      const visIdx = tr.items.findIndex(
        (it) => it.deletedAt == null && norm(it.name) === lower
      );
      if (visIdx >= 0) {
        return {
          ...tr,
          items: tr.items.map((it, i) =>
            i === visIdx ? { ...it, quantity: it.quantity + 1, userModified: true } : it
          ),
        };
      }
      const deadIdx = tr.items.findIndex(
        (it) => it.deletedAt != null && norm(it.name) === lower
      );
      if (deadIdx >= 0) {
        return {
          ...tr,
          items: tr.items.map((it, i) =>
            i === deadIdx
              ? { ...it, deletedAt: undefined, quantity: 1, packed: false, userModified: true }
              : it
          ),
        };
      }
      const newItem: TripItem = {
        id: `c-${lower}-${tr.items.length}`,
        name,
        category: 'Misc',
        quantity: 1,
        assigneeId: SHARED_ASSIGNEE,
        packed: false,
        source: 'custom',
        addedAt: 0,
        updatedAt: 0,
      };
      return { ...tr, items: [...tr.items, newItem] };
    });
    const after = r.store.getState().getTrip(id)!;
    assertNoDupNames(after, 'add-item');
    intent(
      `added item "${name}" is present after add`,
      visible(after).some((it) => norm(it.name) === norm(name))
    );
    resync(m, r);
  }
  toString = () => `addItem(#${this.pick}, ${this.name})`;
}

class EditQuantity implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly itemPick: number, readonly qty: number) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const vis = visible(t);
    if (vis.length === 0) return;
    const item = vis[this.itemPick % vis.length];
    r.store.getState().updateTrip(t.id, (tr) => ({
      ...tr,
      items: tr.items.map((it) => (it.id === item.id ? { ...it, quantity: this.qty, userModified: true } : it)),
    }));
    const after = r.store.getState().getTrip(t.id)!.items.find((it) => it.id === item.id);
    intent(`quantity edit on "${item.name}" sticks (wanted ${this.qty})`, after?.quantity === this.qty);
    resync(m, r);
  }
  toString = () => `editQty(#${this.pick}, item#${this.itemPick}, ${this.qty})`;
}

class RenameItem implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly itemPick: number, readonly name: string) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const vis = visible(t);
    if (vis.length === 0) return;
    const item = vis[this.itemPick % vis.length];
    const trimmed = this.name.trim();
    if (!trimmed) return;
    // Renaming to a name another VISIBLE item already holds is a rare, unguarded
    // UI action (the store does not dedupe on rename); skip it so I-NODUP stays
    // a true invariant of the compose/add trust core rather than a claim the
    // rename path never made.
    const collides = vis.some((it) => it.id !== item.id && norm(it.name) === norm(trimmed));
    if (collides) return;
    r.store.getState().updateTrip(t.id, (tr) => ({
      ...tr,
      items: tr.items.map((it) => (it.id === item.id ? { ...it, name: trimmed, userModified: true } : it)),
    }));
    const after = r.store.getState().getTrip(t.id)!;
    assertNoDupNames(after, 'rename');
    intent(
      `renamed item "${trimmed}" is present after rename`,
      after.items.some((it) => norm(it.name) === norm(trimmed))
    );
    resync(m, r);
  }
  toString = () => `rename(#${this.pick}, item#${this.itemPick}, ${this.name})`;
}

class DeleteItem implements fc.Command<Model, Real> {
  constructor(readonly pick: number, readonly itemPick: number) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const vis = visible(t);
    if (vis.length === 0) return;
    const item = vis[this.itemPick % vis.length];
    const deadId = item.id;
    r.store.getState().updateTrip(t.id, (tr) => ({
      ...tr,
      items: tr.items.filter((it) => it.id !== deadId),
    }));
    const after = r.store.getState().getTrip(t.id)!;
    // The delete becomes a tombstone (invisible), so it must be gone from the
    // VISIBLE set — not necessarily absent from the raw items array.
    intent(
      `deleted item ${deadId} ("${item.name}") must not remain visible`,
      !visible(after).some((it) => it.id === deadId)
    );
    resync(m, r);
  }
  toString = () => `deleteItem(#${this.pick}, item#${this.itemPick})`;
}

class DuplicateTrip implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  // Bound total trips so repeated dup/import can't explode the story.
  check = (m: Model) => m.tripIds.length > 0 && m.tripIds.length < 8;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const newId = r.store.getState().duplicateTrip(t.id);
    if (!newId) return;
    const dup = r.store.getState().getTrip(newId)!;
    assertNoDupNames(dup, 'duplicate');
    // A fresh duplicate is reset to fully-unpacked (recovery from a template).
    intent('duplicated trip starts fully unpacked', dup.items.every((it) => it.packed === false));
    resync(m, r);
  }
  toString = () => `duplicateTrip(#${this.pick})`;
}

class DeleteTrip implements fc.Command<Model, Real> {
  constructor(readonly pick: number) {}
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const t = tripAt(m, r, this.pick);
    if (!t) return;
    const deadId = t.id;
    r.store.getState().deleteTrip(deadId);
    intent(`deleted trip ${deadId} must not remain`, !r.store.getState().trips.some((x) => x.id === deadId));
    resync(m, r);
  }
  toString = () => `deleteTrip(#${this.pick})`;
}

/** A trip as its owner knows it. */
function recognisable(t: Trip): unknown {
  return {
    id: t.id,
    name: t.name,
    duration: t.duration,
    typeIds: t.typeIds,
    packers: t.packers.map((p) => ({ id: p.id, name: p.name })),
    ...tripOpts(t),
    items: visibleItems(t).map((it) => ({
      id: it.id,
      name: it.name,
      category: it.category,
      quantity: it.quantity,
      assigneeId: it.assigneeId,
      packed: it.packed,
      source: it.source,
      fromTypeIds: it.fromTypeIds,
      userModified: it.userModified,
      originName: it.originName,
    })),
  };
}

class ExportImport implements fc.Command<Model, Real> {
  check = (m: Model) => m.tripIds.length > 0;
  run(m: Model, r: Real): void {
    const before = r.store.getState().trips;
    // I-ROUNDTRIP — everything a person would recognise as theirs comes back.
    const parsed = parseTransfer(serializeTrips(before)).trips;
    intent(
      'export→import restores every trip and every item on it',
      stable(parsed.map(recognisable)) === stable(before.map(recognisable))
    );
    // I-IMPORT-NOLOSS — merge is purely additive, existing trips untouched.
    if (before.length <= 4) {
      const beforeSnapshot = JSON.parse(JSON.stringify(before)) as Trip[];
      const added = r.store.getState().importTrips(parsed);
      intent(`import adds exactly ${parsed.length} trips`, added === parsed.length);
      const now = r.store.getState().trips;
      for (const prior of beforeSnapshot) {
        const stillThere = now.find((t) => t.id === prior.id);
        intent(
          `import must not mutate existing trip ${prior.id}`,
          !!stillThere && stable(stillThere) === stable(prior)
        );
      }
    }
    resync(m, r);
  }
  toString = () => `exportImport()`;
}

// ---------------------------------------------------------------------------
// Command arbitraries + setup
// ---------------------------------------------------------------------------

const smallInt = fc.nat({ max: 20 });
const duration = fc.integer({ min: 1, max: 60 });

export const packingCommands: fc.Arbitrary<fc.Command<Model, Real>>[] = [
  fc.tuple(fc.subarray(TYPE_IDS, { maxLength: 4 }), duration).map(([ts, d]) => new CreateTrip(ts, d)),
  fc.tuple(smallInt, fc.constantFrom(...TYPE_IDS)).map(([p, ty]) => new ToggleType(p, ty)),
  fc.tuple(smallInt, duration).map(([p, d]) => new ChangeDuration(p, d)),
  fc.tuple(smallInt, smallInt).map(([p, i]) => new TogglePacked(p, i)),
  fc.tuple(smallInt, fc.constantFrom(...CUSTOM_NAMES)).map(([p, n]) => new AddCustomItem(p, n)),
  fc.tuple(smallInt, smallInt, fc.integer({ min: 1, max: 99 })).map(([p, i, q]) => new EditQuantity(p, i, q)),
  fc.tuple(smallInt, smallInt, fc.constantFrom(...CUSTOM_NAMES)).map(([p, i, n]) => new RenameItem(p, i, n)),
  fc.tuple(smallInt, smallInt).map(([p, i]) => new DeleteItem(p, i)),
  smallInt.map((p) => new DuplicateTrip(p)),
  smallInt.map((p) => new DeleteTrip(p)),
  fc.constant(new ExportImport()),
];

export const PACKING_MAX_COMMANDS = 50;

// Loaded once per test file, lazily on the first run so the calling file's
// jest.mocks are already in place. A fresh module graph per run kept every
// run's store alive and ran the nightly profile out of memory.
let sharedStore: TripsStore | undefined;

/** The REAL store, put back to its starting state for each run. */
export function packingSetup(): { model: Model; real: Real } {
  if (!sharedStore) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sharedStore = require('../../../src/store/trips').useTripsStore as TripsStore;
  }
  const store = sharedStore;
  store.setState(store.getInitialState(), true);
  return { model: { tripIds: [] }, real: { store } };
}

/** Shared by the live fuzzer and the regression replayer (same property).
 *  `replayPath` is fast-check's commands-level replay token; a crystallized
 *  fixture cannot be walked without it (see the REPLAY PATH note in `qa/intent-fuzz/replay.ts`),
 *  and the live fuzzer simply passes nothing. */
export function buildPackingProperty(replayPath?: string): fc.IPropertyWithHooks<unknown> {
  return fc.property(
    fc.commands(packingCommands, { maxCommands: PACKING_MAX_COMMANDS, replayPath }),
    (cmds) => {
      const s = packingSetup();
      fc.modelRun(() => ({ model: s.model, real: s.real }), cmds);
    }
  ) as unknown as fc.IPropertyWithHooks<unknown>;
}
