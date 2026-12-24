/**
 * What a healthy trip looks like, for tests. NOT a test file and never bundled:
 * nothing in the app imports it.
 *
 * Tests that feed the app damaged data ask one question afterwards: is
 * everything the app kept still something its screens, its merge, its composer
 * and its database can use? These helpers answer it by listing what is wrong,
 * so a failure names the field. They accept every state the app itself can
 * produce, including records from old versions that lack newer fields, and they
 * ignore fields they don't know. Blank text is fine wherever the app can show it
 * and merge by it, which is everywhere but a name.
 */

import { MAX_SKEW_MS } from '../sync/clock';

type Obj = { [k: string]: unknown };

const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isTextList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Stamps may run ahead of this phone by the clock's own allowance, plus a
 *  minute for the ticks a test itself makes. */
const latest = (): number => Date.now() + MAX_SKEW_MS + 60_000;

function stamp(o: Obj, key: string, required: boolean, where: string): string[] {
  const v = o[key];
  if (v === undefined || v === null) return required ? [`${where}.${key} is missing`] : [];
  if (typeof v !== 'number' || !Number.isFinite(v)) return [`${where}.${key} is not a number`];
  if (v < 0) return [`${where}.${key} is negative`];
  if (v > latest()) return [`${where}.${key} is in the far future`];
  return [];
}

function text(o: Obj, key: string, where: string): string[] {
  return typeof o[key] === 'string' ? [] : [`${where}.${key} is not text`];
}
function name(o: Obj, where: string): string[] {
  const v = o.name;
  return typeof v === 'string' && !v.trim() ? [`${where}.name is blank`] : text(o, 'name', where);
}

/** Any number the app can count with. Its own screens stay within limits, but a
 *  file or a partner may hold one outside them, and every version keeps it. */
function amount(o: Obj, key: string, where: string): string[] {
  const v = o[key];
  return typeof v === 'number' && Number.isSafeInteger(Math.round(v))
    ? []
    : [`${where}.${key} is not a number to count with`];
}

function itemProblems(raw: unknown, where: string): string[] {
  if (!isObj(raw)) return [`${where} is not a record`];
  return [
    ...text(raw, 'id', where),
    // A deleted item's name is emptied once it is old enough.
    ...(raw.deletedAt != null ? text(raw, 'name', where) : name(raw, where)),
    ...amount(raw, 'quantity', where),
    ...text(raw, 'category', where),
    ...text(raw, 'assigneeId', where),
    ...(typeof raw.packed === 'boolean' ? [] : [`${where}.packed is not true or false`]),
    ...(raw.source === 'generated' || raw.source === 'custom'
      ? []
      : [`${where}.source is not one the app knows`]),
    ...(raw.fromTypeIds === undefined || isTextList(raw.fromTypeIds)
      ? []
      : [`${where}.fromTypeIds is not a list of trip types`]),
    ...(raw.userModified === undefined || typeof raw.userModified === 'boolean'
      ? []
      : [`${where}.userModified is not true or false`]),
    ...(raw.originName === undefined || typeof raw.originName === 'string'
      ? []
      : [`${where}.originName is not text`]),
    ...stamp(raw, 'addedAt', true, where),
    ...stamp(raw, 'updatedAt', true, where),
    ...stamp(raw, 'packedAt', false, where),
    ...stamp(raw, 'packedUpdatedAt', false, where),
    ...stamp(raw, 'deletedAt', false, where),
  ];
}

/** Everything wrong with one trip, or [] when it is fit to use. */
export function tripProblems(raw: unknown): string[] {
  if (!isObj(raw)) return ['trip is not a record'];
  const out = [
    ...text(raw, 'id', 'trip'),
    ...name(raw, 'trip'),
    ...amount(raw, 'duration', 'trip'),
    ...stamp(raw, 'nameUpdatedAt', false, 'trip'),
    ...stamp(raw, 'createdAt', true, 'trip'),
    ...stamp(raw, 'updatedAt', true, 'trip'),
  ];
  if (!isTextList(raw.typeIds)) out.push('trip.typeIds is not a list of trip types');
  if (raw.canDoLaundry != null && typeof raw.canDoLaundry !== 'boolean')
    out.push('trip.canDoLaundry is not true or false');
  if (raw.laundryIntervalDays != null) out.push(...amount(raw, 'laundryIntervalDays', 'trip'));
  if (raw.thoroughness != null && !['minimalist', 'normal', 'thorough'].includes(raw.thoroughness as string))
    out.push('trip.thoroughness is not one the app knows');
  if (!Array.isArray(raw.packers)) out.push('trip.packers is not a list');
  else
    raw.packers.forEach((p, i) => {
      const where = `trip.packers[${i}]`;
      if (!isObj(p)) out.push(`${where} is not a record`);
      else out.push(...text(p, 'id', where), ...name(p, where));
    });
  if (!Array.isArray(raw.items)) out.push('trip.items is not a list');
  else raw.items.forEach((it, i) => out.push(...itemProblems(it, `trip.items[${i}]`)));
  return out;
}
