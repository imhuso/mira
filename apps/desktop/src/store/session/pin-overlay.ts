import type { SessionSummary } from "./types.ts";

/**
 * Optimistic pin / pinned-order changes, kept apart from what Core reported.
 *
 * While a request is in flight the store shows Core's sessions with the newest
 * pending change laid on top. Failing just drops that layer, so a rollback can
 * neither undo a newer change nor touch any field other than these two.
 */
export interface PinFields {
  readonly pinned: boolean;
  readonly sortOrder: number | undefined;
}

export interface PinChange {
  readonly seq: number;
  readonly fields: ReadonlyMap<string, PinFields>;
  /** Sessions Core reported on since this change started. */
  readonly reported: Set<string>;
}

let nextSeq = 1;
const pending: PinChange[] = [];
/** Core's latest known fields of every session touched by a pending change. */
const reportedFields = new Map<string, PinFields>();
/** Newest change Core already answered per session; older ones no longer apply to it. */
const answeredSeq = new Map<string, number>();

function pinFieldsOf(s: SessionSummary): PinFields {
  return { pinned: Boolean(s.pinned), sortOrder: s.sortOrder };
}

function samePinFields(a: PinFields, b: PinFields): boolean {
  return a.pinned === b.pinned && a.sortOrder === b.sortOrder;
}

function withPinFields(s: SessionSummary, fields: PinFields): SessionSummary {
  if (samePinFields(pinFieldsOf(s), fields)) return s;
  const { pinned: _pinned, sortOrder: _sortOrder, ...rest } = s;
  return {
    ...rest,
    ...(fields.pinned ? { pinned: true } : {}),
    ...(fields.sortOrder !== undefined ? { sortOrder: fields.sortOrder } : {}),
  };
}

function recordReported(id: string, fields: PinFields): void {
  reportedFields.set(id, fields);
  for (const change of pending) change.reported.add(id);
}

export function beginPinChange(
  sessions: readonly SessionSummary[],
  fields: ReadonlyMap<string, PinFields>,
): PinChange {
  for (const s of sessions) {
    if (fields.has(s.id) && !reportedFields.has(s.id)) {
      reportedFields.set(s.id, pinFieldsOf(s));
    }
  }
  const change: PinChange = { seq: nextSeq++, fields, reported: new Set() };
  pending.push(change);
  return change;
}

/** Records a summary pushed by Core, even when it matches what is already shown. */
export function reportPinFields(summary: SessionSummary): void {
  if (reportedFields.has(summary.id)) recordReported(summary.id, pinFieldsOf(summary));
}

/** Ends a change with Core's answer, or `null` when the request failed. */
export function settlePinChange(
  change: PinChange,
  answer: readonly SessionSummary[] | null,
): void {
  const index = pending.indexOf(change);
  if (index === -1) return;
  pending.splice(index, 1);
  if (!answer) return;
  const answered = new Map(answer.map((s) => [s.id, pinFieldsOf(s)]));
  for (const [id, optimistic] of change.fields) {
    if ((answeredSeq.get(id) ?? 0) > change.seq) continue;
    answeredSeq.set(id, change.seq);
    const fields = answered.get(id);
    if (fields) reportedFields.set(id, fields);
    else if (!change.reported.has(id)) reportedFields.set(id, optimistic);
  }
}

/** Applied to every write of `sessions`; returns the same array when nothing changes. */
export function applyPinOverlay(
  shownById: Readonly<Record<string, SessionSummary>>,
  sessions: readonly SessionSummary[],
): readonly SessionSummary[] {
  if (reportedFields.size === 0) return sessions;
  let changed = false;
  const next = sessions.map((s) => {
    if (!reportedFields.has(s.id)) return s;
    const shown = shownById[s.id];
    // Local edits copy the shown fields; a difference can only come from Core.
    if (s !== shown && !(shown && samePinFields(pinFieldsOf(s), pinFieldsOf(shown)))) {
      recordReported(s.id, pinFieldsOf(s));
    }
    const answered = answeredSeq.get(s.id) ?? 0;
    const newest = pending.findLast((c) => c.seq > answered && c.fields.has(s.id));
    const result = withPinFields(s, newest?.fields.get(s.id) ?? reportedFields.get(s.id)!);
    if (result !== s) changed = true;
    return result;
  });
  if (pending.length === 0) {
    reportedFields.clear();
    answeredSeq.clear();
  }
  return changed ? next : sessions;
}

export function resetPinOverlay(): void {
  pending.length = 0;
  reportedFields.clear();
  answeredSeq.clear();
}
