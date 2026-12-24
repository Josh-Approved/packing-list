/**
 * What a usable trip, packer and item is. The one definition, used both for
 * what arrives over sync and for what is read back from this phone's disk.
 *
 * Four rules hold it together:
 *
 *  1. Anything the app itself wrote, in any version, comes back as the SAME
 *     object. Two phones agree only because they merge the same data, so a
 *     check that quietly changed a healthy record would pull them apart. The
 *     sync simulations assert this on every message they pass.
 *  2. The answer depends on the record alone: not on the time, not on what this
 *     phone already has. Every phone that meets the same bad record makes the
 *     same repair. (How far ahead a date may run does depend on the phone's
 *     clock, so that is a separate step: see healFutureStamps in data/trip.ts.)
 *  3. A record is repaired rather than dropped wherever something a person
 *     would recognise is left. The clock that a repaired field merges by goes
 *     to 0, so the repair never beats a healthy copy, whichever comes first.
 *  4. Fields this version doesn't know are carried along untouched: they belong
 *     to a later version, on someone else's phone.
 */

import {
  DEFAULT_PACKERS,
  DEFAULT_TRIP_NAME,
  LAUNDRY_DEFAULT_INTERVAL,
  SHARED_ASSIGNEE,
  THOROUGHNESS_DEFAULT,
  type Packer,
  type Trip,
  type TripItem,
} from '../data/trip';
import { canSyncWith } from './share';

/** Most items or packers accepted in one received trip. No real message
 *  reaches it: the smallest item the app writes is about 170 characters, so the
 *  largest message the transport lets through holds about 4,600. Never applied
 *  to what is already saved on the phone. */
export const MAX_RECORDS = 8_000;

/** How deeply a field we don't know may be nested. Beyond this it can't be
 *  compared or saved safely, so that one field is left out. */
const MAX_DEPTH = 50;

type Fields = { [key: string]: unknown };

const isRecord = (v: unknown): v is Fields =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string';
const has = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const isStamp = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
/** For a date that may be missing: true only when there is one and it is bad. */
const isBadStamp = (v: unknown): boolean => v != null && !isStamp(v);
/** A number the app can count with, inside its own range or not. The released
 *  versions import and sync whatever number a file or a partner has, so one that
 *  works today is kept as it is. */
const isAmount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(Math.round(v));
const isMissingOr = (type: 'string' | 'boolean', v: unknown): boolean =>
  v === undefined || typeof v === type;

function isTooDeep(v: unknown, levels = MAX_DEPTH): boolean {
  if (v === null || typeof v !== 'object') return false;
  return levels === 0 || Object.values(v).some((x) => isTooDeep(x, levels - 1));
}

/** `raw` with the fixes applied (undefined removes a field), or `raw` itself
 *  when there is nothing to fix. `rows` names the fields whose contents were
 *  already checked one by one. */
function withFixes<T>(raw: Fields, fixes: Fields, rows: string[] = []): T {
  const tooDeep = Object.keys(raw).filter(
    (key) => !has(fixes, key) && !rows.includes(key) && isTooDeep(raw[key])
  );
  if (Object.keys(fixes).length === 0 && tooDeep.length === 0) return raw as T;
  // Built from entries, not by spreading: a field may be called __proto__.
  const out = new Map([...Object.entries(raw), ...Object.entries(fixes)]);
  for (const key of tooDeep) out.delete(key);
  return Object.fromEntries([...out].filter(([, value]) => value !== undefined)) as T;
}

/** The checked rows, or the same array when every one was fine. */
function usableRows<T>(raw: unknown[], usable: (row: unknown) => T | null): T[] {
  const rows: T[] = [];
  let same = true;
  for (const r of raw) {
    const row = usable(r);
    if (row === null || row !== r) same = false;
    if (row !== null) rows.push(row);
  }
  return same ? (raw as T[]) : rows;
}

// ---------------------------------------------------------------------------
// Items and packers
// ---------------------------------------------------------------------------

/** Null when nothing is left to keep: a live row without a name, or a deleted
 *  one that doesn't say which. */
export function usableItem(raw: unknown): TripItem | null {
  if (!isRecord(raw)) return null;
  const deleted = isStamp(raw.deletedAt);
  if (deleted ? !isText(raw.id) : typeof raw.name !== 'string') return null;

  const fixes: Fields = {};
  if (typeof raw.name !== 'string') fixes.name = '';
  // Any text is an id, an empty one included: that is how every version merges
  // them, and phones agree only while they agree on what a row is called. This
  // one is made from the name, so that every phone gives the row the same id.
  if (!isText(raw.id)) fixes.id = `i-${raw.name}`;
  if (!isText(raw.category)) fixes.category = 'Misc';
  if (!isText(raw.assigneeId)) fixes.assigneeId = SHARED_ASSIGNEE;
  // `custom` is the one the composer never drops or overwrites.
  if (raw.source !== 'generated' && raw.source !== 'custom') fixes.source = 'custom';
  const from = raw.fromTypeIds;
  if (from !== undefined && !(Array.isArray(from) && from.every(isText))) fixes.fromTypeIds = undefined;
  if (!isMissingOr('boolean', raw.userModified)) fixes.userModified = undefined;
  if (!isMissingOr('string', raw.originName)) fixes.originName = undefined;
  if (isBadStamp(raw.deletedAt)) fixes.deletedAt = undefined;
  if (!isAmount(raw.quantity)) fixes.quantity = 1;
  // A deletion keeps its date: whatever else is wrong with it, it still says
  // that someone removed this row.
  const damaged = !deleted && Object.keys(fixes).length > 0;
  if (damaged || !isStamp(raw.updatedAt)) fixes.updatedAt = 0;

  if (!isStamp(raw.addedAt)) fixes.addedAt = 0;
  // The check mark merges by its own two dates, so those are what a bad one loses.
  const packedOk = typeof raw.packed === 'boolean';
  if (!packedOk) fixes.packed = false;
  for (const key of ['packedAt', 'packedUpdatedAt']) {
    if (has(raw, key) && (!packedOk || isBadStamp(raw[key]))) fixes[key] = undefined;
  }
  return withFixes<TripItem>(raw, fixes);
}

function usablePacker(raw: unknown): Packer | null {
  if (!isRecord(raw) || (!isText(raw.id) && !isText(raw.name))) return null;
  const fixes: Fields = {};
  if (!isText(raw.name)) fixes.name = 'Packer';
  if (!isText(raw.id)) fixes.id = `p-${raw.name}`;
  return withFixes<Packer>(raw, fixes);
}

// ---------------------------------------------------------------------------
// Trips
// ---------------------------------------------------------------------------

/** The sharing identity if its key can work, otherwise nothing: the trip then
 *  carries on as one that isn't shared, and can be shared again. */
function usableIdentity(raw: unknown): Trip['shareIdentity'] {
  if (!isRecord(raw) || !canSyncWith(raw.secret)) return undefined;
  return isStamp(raw.createdAt) && !isTooDeep(raw)
    ? (raw as unknown as Trip['shareIdentity'])
    : { secret: raw.secret, createdAt: 0 };
}

/** Fixes for what the Trip information screen sets, and for who is packing.
 *  All of it merges by the trip's own date. */
function headFixes(raw: Fields, items: TripItem[]): Fields {
  const damage: Fields = {};
  if (!isAmount(raw.duration)) damage.duration = 3;
  if (raw.laundryIntervalDays != null && !isAmount(raw.laundryIntervalDays))
    damage.laundryIntervalDays = LAUNDRY_DEFAULT_INTERVAL;
  if (raw.canDoLaundry != null && typeof raw.canDoLaundry !== 'boolean') damage.canDoLaundry = false;
  if (raw.thoroughness != null && !['minimalist', 'normal', 'thorough'].includes(raw.thoroughness as string))
    damage.thoroughness = THOROUGHNESS_DEFAULT;

  const types = Array.isArray(raw.typeIds) ? raw.typeIds : [null];
  if (!types.every(isText)) {
    // Items the chosen types no longer explain would go at the next change to
    // the trip, so the types are read back from the items themselves.
    const named = items.filter((it) => it.deletedAt == null).flatMap((it) => it.fromTypeIds ?? []);
    damage.typeIds = [...new Set([...types.filter(isText), ...named])];
  }

  const packers = usableRows(Array.isArray(raw.packers) ? raw.packers : [null], usablePacker);
  if (packers !== raw.packers) damage.packers = packers.length > 0 ? packers : DEFAULT_PACKERS;
  return damage;
}

/** Null when it has no id or its items can't be read at all: that is a record
 *  to leave alone, not one to treat as empty. */
export function usableTrip(raw: unknown): Trip | null {
  if (!isRecord(raw) || !isText(raw.id) || !Array.isArray(raw.items)) return null;
  const items = usableRows(raw.items, usableItem);
  const fixes = headFixes(raw, items);
  const damaged = Object.keys(fixes).length > 0;
  if (items !== raw.items) fixes.items = items;
  if (damaged || !isStamp(raw.updatedAt)) fixes.updatedAt = 0;
  if (!isText(raw.name) || !raw.name.trim()) fixes.name = DEFAULT_TRIP_NAME;
  if (has(fixes, 'name') || isBadStamp(raw.nameUpdatedAt)) fixes.nameUpdatedAt = 0;
  // Merging keeps the EARLIER creation date, so a stand-in must not be early.
  if (!isStamp(raw.createdAt)) fixes.createdAt = isStamp(raw.updatedAt) ? raw.updatedAt : 0;
  if (raw.shareIdentity !== undefined) {
    const identity = usableIdentity(raw.shareIdentity);
    if (identity !== raw.shareIdentity) fixes.shareIdentity = identity;
  }
  return withFixes<Trip>(raw, fixes, ['items', 'packers']);
}

const fits = (rows: unknown): boolean => !Array.isArray(rows) || rows.length <= MAX_RECORDS;

/** The same for a trip that arrives over sync, with a bound on how much. */
export function receivedTrip(raw: unknown): Trip | null {
  return isRecord(raw) && fits(raw.items) && fits(raw.packers) && fits(raw.typeIds)
    ? usableTrip(raw)
    : null;
}
