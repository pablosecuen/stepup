import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instantRangesOverlap } from '../../calendar-conflicts.ts';
import { daySlots, type SlotItem } from '../parity.ts';
import type { TeacherAvailability } from '../availability.ts';
const open: TeacherAvailability = { schemaVersion: 1, timezone: 'America/Argentina/Buenos_Aires', weeklyBlocks: [], exceptions: [] };
const start = '2026-12-15T19:00:00.000Z', end = '2026-12-15T20:00:00.000Z';
const encodings = ['2026-12-15T20:00:00+00:00', '2026-12-15T20:00:00Z', '2026-12-15T20:00:00.000Z', '2026-12-15T17:00:00-03:00'];
test('16–17 and 17–18 remain consecutive in every persisted ISO representation', () => {
  for (const nextStart of encodings) {
    assert.equal(instantRangesOverlap(start, end, nextStart, '2026-12-15T21:00:00+00:00'), false);
    assert.equal(instantRangesOverlap(nextStart, '2026-12-15T21:00:00+00:00', start, end), false);
    assert.equal(instantRangesOverlap(start, '2026-12-15T20:00:00.001Z', nextStart, '2026-12-15T21:00:00+00:00'), true);
    assert.equal(instantRangesOverlap(start, end, '2026-12-15T19:59:00+00:00', '2026-12-15T21:00:00+00:00'), true);
  }
});
test('the video slot stays free beside a moved lesson; overlap and occupied times stay blocked', () => {
  for (const nextStart of encodings) {
    const item: SlotItem = { id: 'moved', start: nextStart, end: '2026-12-15T21:00:00+00:00', status: 'rescheduled', studentName: 'QA siguiente', occupiesSlot: true };
    const slots = daySlots('2026-12-15', 60, [item], open);
    assert.equal(slots.find(s => s.time === '16:00')?.available, true);
    assert.equal(slots.find(s => s.time === '16:30')?.available, false);
    assert.equal(slots.find(s => s.time === '17:00')?.available, false);
    assert.equal(slots.find(s => s.time === '18:00')?.available, true);
    const freed = { ...item, start, end, occupiesSlot: false };
    assert.equal(daySlots('2026-12-15', 60, [freed, item], open).find(s => s.time === '16:00')?.available, true);
    assert.equal(daySlots('2026-12-15', 60, [item], open, 'moved').find(s => s.time === '17:00')?.available, true);
    assert.equal(daySlots('2026-12-15', 60, [{ ...item, status: 'cancelled' }], open).find(s => s.time === '17:00')?.available, true);
  }
});

// Ejecuta la acción real con lecturas y escritura simuladas; no toca cuentas ni clases reales.
test('server reschedule saves consecutive classes without asking to replace the next class', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const ts = await import('typescript');
  const { occupiesAgendaSlot } = await import('../agenda.ts');
  const { localDateTimeToInstantIso } = await import('../timezone.ts');
  const require = createRequire(import.meta.url);
  let calls = 0, writes = 0;
  const source = { id: 'source', start: '2026-12-12T15:30:00.000Z', end: '2026-12-12T16:30:00.000Z', studentId: 'qa', participantIds: [], studentName: 'QA origen', status: 'scheduled' };
  let other = { id: 'next', start: encodings[0], end: '2026-12-15T21:00:00+00:00', studentName: 'QA siguiente', status: 'rescheduled', occupiesSlot: true };
  const query = { select() { return this; }, eq() { return this; }, async maybeSingle() { return { data: null, error: null }; } };
  const deps: Record<string, unknown> = {
    'next/cache': { revalidatePath() {} },
    '@/lib/db/server-context': { requireAuthenticatedDbContext: async () => ({ ownerId: 'qa', supabase: { from: () => query, rpc: async (_name: string, args: { p_replace_ids: string[] }) => { writes++; assert.deepEqual(args.p_replace_ids, []); return { error: null }; } } }) },
    '@/lib/calendar/view': { loadCalendarViewForRange: async () => (++calls % 2 ? [source] : [other]) },
    '@/lib/calendar/agenda': { occupiesAgendaSlot },
    '@/lib/calendar-conflicts': { instantRangesOverlap },
    '@/lib/calendar/change-preview': { replacementPreviewKey: () => 'preview-key' },
    '@/lib/repositories/students': { listStudents: async () => [{ id: 'qa', name: 'QA origen', levels: [] }] },
    '@/lib/repositories/teacher-availability': { getTeacherAvailability: async () => open },
    '@/lib/calendar/availability': await import('../availability.ts'),
    '@/lib/calendar/parity': { calendarEditPayload: () => ({}) },
    '@/lib/calendar/timezone': { localDateTimeToInstantIso },
    '@/lib/errors/action-error': { actionErrorMessage: (_scope: string, e: Error) => e.message },
  };
  const exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(new URL('../../actions/reschedule-parity.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'exports', code)((id: string) => deps[id] ?? require(id), exports);
  const run = exports.rescheduleWithAvailabilityAction as (input: object) => Promise<{ error?: string; confirmation?: string }>;
  const input = { id: 'source', originalStart: source.start, date: '2026-12-15', hour: 16, minute: 0, operationId: '00000000-0000-4000-8000-000000000001' };
  assert.deepEqual(await run(input), {});
  assert.equal(writes, 1);
  other = { ...other, start: '2026-12-15T19:59:00+00:00' };
  assert.equal((await run(input)).confirmation, 'replace');
  assert.equal(writes, 1, 'a real overlap does not save or cancel another class');
});
