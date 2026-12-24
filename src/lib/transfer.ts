/**
 * Export / import transfer layer (spec step 7 — recovery UX).
 *
 * UI-agnostic and pure except for the ids and dates an import mints:
 *   1. serializeTrips()  — write the trips a person has into a versioned file.
 *   2. parseTransfer()   — read such a file, one trip and one item at a time.
 *   3. mergeImported()   — fold parsed trips into the live list.
 *
 * EXPORT is built field by field from what a person would recognise as theirs.
 * Anything else stays on the phone, including whatever would let someone join a
 * shared trip: the file goes wherever its owner sends it. So never copy or
 * spread a stored object into it, and add a field here only on purpose.
 *
 * IMPORT only ever adds. It never changes, replaces or deletes a trip that is
 * already here.
 *   - The file is outside data (another person, another version, a text editor),
 *     so every trip gets the same check as one that arrives over sync, and only
 *     the fields named here are kept. Whatever makes no sense is left out, the
 *     rest comes in, and `leftOut` says so.
 *   - An imported trip is never shared, whatever the file says. Files from
 *     older versions hold the sharing key; it is ignored. The person has their
 *     own copy, and opens the share link to pack together again.
 *   - The name gets " (imported)" when the trip could be mistaken for another:
 *     when it is already on this phone, or when it was shared, because the
 *     shared one may well be rejoined right beside it.
 *   - Importing the same file twice therefore yields visible duplicates.
 *     Accepted: visible + reversible (long-press → Delete) beats silent
 *     dedupe/reconciliation, which is exactly the magic we rejected.
 */

import { makeId } from './id';
import {
  SHARED_ASSIGNEE,
  tripOpts,
  visibleItems,
  type Packer,
  type Trip,
  type TripItem,
} from '../data/trip';
import { usableTrip } from '../sync/validate';
import { t } from '../i18n';

/** Bump only on a breaking envelope-shape change. Unknown/newer → rejected.
 *  Still 1: versions up to 1.0.15 can open these files. */
export const TRANSFER_SCHEMA = 1;

const APP_TAG = 'packing-list';

// Limits no real file comes near: a trip with 100 items is under 30 KB. A file
// over one of them is refused whole. Nothing in a file is ever shortened: the
// app sets no limit on a name, so neither does this.
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TRIPS = 2_000;
/** Items, packers and trip types, across the whole file. */
const MAX_ENTRIES = 100_000;

/** Thrown with a user-facing message — surface .message directly in an Alert. */
export class TransferError extends Error {}

// ---------- the file ----------

type ExportedItem = Pick<
  TripItem,
  | 'id' | 'name' | 'category' | 'quantity' | 'assigneeId' | 'packed'
  // Where the item came from: a later change of trip type or length needs it.
  | 'source' | 'fromTypeIds' | 'userModified' | 'originName'
>;

type ExportedTrip = Pick<
  Trip,
  | 'id' | 'name' | 'duration' | 'typeIds'
  | 'canDoLaundry' | 'laundryIntervalDays' | 'thoroughness'
  | 'createdAt' | 'updatedAt'
> & {
  packers: Pick<Packer, 'id' | 'name'>[];
  items: ExportedItem[];
  /** It was shared. Only so that an import can say it no longer is. */
  shared?: true;
};

interface TransferEnvelope {
  app: string;
  schema: number;
  exportedAt: number;
  trips: ExportedTrip[];
}

function exportedTrip(trip: Trip): ExportedTrip {
  return {
    id: trip.id,
    name: trip.name,
    duration: trip.duration,
    typeIds: trip.typeIds,
    packers: trip.packers.map((p) => ({ id: p.id, name: p.name })),
    items: visibleItems(trip).map((it) => ({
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
    canDoLaundry: trip.canDoLaundry,
    laundryIntervalDays: trip.laundryIntervalDays,
    thoroughness: trip.thoroughness,
    shared: trip.shareIdentity ? true : undefined,
    createdAt: trip.createdAt,
    updatedAt: trip.updatedAt,
  };
}

export function serializeTrips(trips: Trip[]): string {
  const envelope: TransferEnvelope = {
    app: APP_TAG,
    schema: TRANSFER_SCHEMA,
    exportedAt: Date.now(),
    trips: trips.map(exportedTrip),
  };
  return JSON.stringify(envelope, null, 2);
}

// ---------- reading a file ----------

export interface ImportFile {
  trips: Trip[];
  /** Ids of the trips that were shared when the file was made. */
  shared: Set<string>;
  /** Something in the file was damaged, and isn't in `trips` as it was written. */
  leftOut: boolean;
}

type Fields = { [key: string]: unknown };

const isRecord = (v: unknown): v is Fields =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The same text without what the database can't hold: halves of characters,
 *  and NULs, which would end it early. */
function storable(v: string): string {
  return v.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF\u0000]/g, (m) =>
    m.length === 2 ? m : ''
  );
}

/** The file's own id when it can be saved as it is and nothing in `taken` has
 *  it, otherwise a new one. */
function idFrom(v: unknown, prefix: string, taken: Set<string>): string {
  const usable = typeof v === 'string' && v !== '' && storable(v) === v && !taken.has(v);
  const id = usable ? v : makeId(prefix);
  taken.add(id);
  return id;
}

/** One trip from a file, or null when there is nothing in it to keep. */
function readTrip(
  raw: unknown,
  tripIds: Set<string>,
  now: number
): { trip: Trip; leftOut: boolean } | null {
  if (!isRecord(raw)) return null;
  // The dates and the key in a file are never used, so nothing is said about
  // them either: every item starts again from the moment it is imported.
  const given = {
    ...raw,
    id: idFrom(raw.id, 't', tripIds),
    updatedAt: now,
    nameUpdatedAt: now,
    shareIdentity: undefined,
    items: Array.isArray(raw.items)
      ? raw.items.map((it: unknown) =>
          isRecord(it)
            ? { ...it, addedAt: now, updatedAt: now, packedAt: undefined, packedUpdatedAt: undefined }
            : it
        )
      : raw.items,
  };
  const read = usableTrip(given);
  if (!read) return null;

  const taken = new Set<string>([SHARED_ASSIGNEE]);
  /** Who each packer in the file is here, so that nothing changes hands. */
  const assignees = new Map<string, string>([[SHARED_ASSIGNEE, SHARED_ASSIGNEE]]);
  const packers = read.packers.map((p) => {
    const id = idFrom(p.id, 'p', taken);
    if (!assignees.has(p.id)) assignees.set(p.id, id);
    return { id, name: storable(p.name) };
  });
  const itemIds = new Set<string>();
  const items: TripItem[] = [];
  let blank = 0;
  for (const it of read.items) {
    if (it.deletedAt != null) continue; // older files hold deleted items too
    const name = storable(it.name);
    if (!name.trim()) {
      blank += 1;
      continue;
    }
    items.push({
      id: idFrom(it.id, 'c', itemIds),
      name,
      category: it.category,
      quantity: it.quantity,
      assigneeId: assignees.get(it.assigneeId) ?? SHARED_ASSIGNEE,
      packed: it.packed,
      source: it.source,
      fromTypeIds: it.fromTypeIds,
      userModified: it.userModified,
      originName: it.originName,
      addedAt: now,
      updatedAt: now,
      packedAt: it.packed ? now : undefined,
    });
  }

  const { canDoLaundry, laundryIntervalDays, thoroughness } = tripOpts(read);
  return {
    trip: {
      id: read.id,
      name: storable(read.name),
      nameUpdatedAt: now,
      duration: read.duration,
      typeIds: read.typeIds,
      packers,
      items,
      canDoLaundry,
      laundryIntervalDays,
      thoroughness,
      createdAt: Math.min(read.createdAt, now) || now,
      updatedAt: now,
    },
    // The check hands back the same object when it found nothing wrong.
    leftOut: blank > 0 || read !== given,
  };
}

function tooLarge(trips: unknown[]): boolean {
  if (trips.length > MAX_TRIPS) return true;
  let entries = 0;
  for (const raw of trips) {
    if (!isRecord(raw)) continue;
    for (const rows of [raw.items, raw.packers, raw.typeIds]) {
      if (Array.isArray(rows)) entries += rows.length;
    }
  }
  return entries > MAX_ENTRIES;
}

/**
 * Read an export file. Throws TransferError with a user-facing .message when
 * there is nothing in it to add; otherwise returns what could be read, and
 * whether anything had to be left out.
 */
export function parseTransfer(file: string): ImportFile {
  let raw: unknown;
  try {
    // Some text editors put a byte-order mark in front, which isn't JSON.
    raw = JSON.parse(file.replace(/^\uFEFF/, ''));
  } catch {
    // Every version writes its own name first, so a file that was cut short
    // can still be told from one that was never ours.
    const ours = /^\uFEFF?\s*\{\s*"app"\s*:\s*"packing-list"/.test(file);
    throw new TransferError(t(ours ? 'settings.damagedExport' : 'settings.notAnExport'));
  }
  if (!isRecord(raw) || raw.app !== APP_TAG) {
    throw new TransferError(t('settings.notAnExport'));
  }
  if (typeof raw.schema === 'number' && raw.schema > TRANSFER_SCHEMA) {
    throw new TransferError(t('settings.newerExport'));
  }
  if (typeof raw.schema !== 'number' || !Array.isArray(raw.trips)) throw new TransferError(t('settings.damagedExport'));
  if (raw.trips.length === 0) throw new TransferError(t('settings.emptyExport'));
  if (tooLarge(raw.trips)) throw new TransferError(t('settings.couldntImportMessage'));

  const now = Date.now();
  const tripIds = new Set<string>();
  const out: ImportFile = { trips: [], shared: new Set(), leftOut: false };
  for (const entry of raw.trips) {
    const read = readTrip(entry, tripIds, now);
    if (!read) {
      out.leftOut = true;
      continue;
    }
    out.trips.push(read.trip);
    if (read.leftOut) out.leftOut = true;
    if (entry.shared === true || isRecord(entry.shareIdentity)) out.shared.add(read.trip.id);
  }
  if (out.trips.length === 0) throw new TransferError(t('settings.damagedExport'));
  return out;
}

// ---------- merge ----------

/**
 * Trip-level-additive merge. Returns the new full list (imported block
 * prepended, newest-first, matching createTrip/duplicateTrip ordering) and
 * the processed imported trips so the caller can persist exactly those.
 * `onDisk` is every saved id, including trips the app couldn't read.
 *
 * updatedAt is reset to now so imported trips stay pinned to the top both
 * this session and after the next hydrate (DB sorts by updatedAt DESC) —
 * a trip vanishing down the list right after you import it is more
 * confusing than losing its original "last edited" stamp. createdAt is
 * preserved (semantic origin). packed state is preserved — this is
 * recovery, so half-packed lists must survive the round-trip.
 */
export function mergeImported(
  existing: Trip[],
  imported: Trip[],
  shared: ReadonlySet<string> = new Set(),
  onDisk: string[] = []
): { trips: Trip[]; addedTrips: Trip[] } {
  const usedTripIds = new Set([...existing.map((trip) => trip.id), ...onDisk]);
  const now = Date.now();

  const addedTrips = imported.map((trip) => {
    const collides = usedTripIds.has(trip.id);
    const id = collides ? makeId('t') : trip.id;
    usedTripIds.add(id);
    return {
      ...trip,
      id,
      name: collides || shared.has(trip.id) ? `${trip.name} (imported)` : trip.name,
      updatedAt: now,
    };
  });

  return { trips: [...addedTrips, ...existing], addedTrips };
}
