import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { hasResolvedAttendanceStatus } from '../attendance.ts';

const source = readFileSync(new URL('../../../app/(app)/registro/[calendarLessonId]/registration-workspace.tsx', import.meta.url), 'utf8');
const handler = source.slice(source.indexOf('  function saveParticipant('), source.indexOf('  const headerTimes'));
function harness(options: { attendance?: string | null; homework?: boolean; validContent?: boolean; failure?: 'server' | 'throw' | 'caption' | 'finalized'; finalized?: boolean } = {}) {
  const modeChanges: boolean[] = [];
  const messages: { message: string; anchor?: string }[] = [], busy: (string | null)[] = [], saved: string[] = [], requests: Promise<void>[] = [];
  const form = { attendanceStatus: options.attendance === undefined ? 'presente' : options.attendance, individualObservation: 'Observación que debe conservarse', strengths: ['fortaleza'] };
  let failure = options.failure, writes = 0;
  const deps = {
    isFinalized: options.finalized ?? false, handleFinalize: () => saved.push("atomic-edit"), setFinalizedElsewhere: (value: boolean) => modeChanges.push(value),
    setError() {}, setProgressSaved() {}, setParticipantActionError() {},
    takePendingDrafts: () => ({ content: { topics: [] }, forms: { qa: form } }),
    validatePedagogicalContent: () => options.validContent !== false,
    showError: (message: string) => messages.push({ message, anchor: 'registro-error' }),
    hasResolvedAttendanceStatus, setAttendanceErrorId() {}, setHomeworkErrorId() {},
    showParticipantError: (_id: string, message: string, anchor = 'error-participante-qa') => messages.push({ message, anchor }),
    blockingTasksFor: () => options.homework ? ['task'] : [],
    document: { activeElement: null }, HTMLElement: class {},
    setBusyParticipantId: (id: string | null) => busy.push(id),
    startTransition: (run: () => Promise<void>) => requests.push(run()),
    flushPendingCaptions: async () => { if (failure === 'caption') throw Error('caption failed'); },
    guardNetwork: (run: () => Promise<unknown>) => run(),
    saveParticipantAction: async (input: { observation: string }) => {
      writes++;
      assert.equal(input.observation, form.individualObservation);
      if (failure === 'finalized') return { error: 'Usá Guardar cambios', registrationFinalized: true };
      if (failure === 'throw') throw Error('unexpected failure');
      return failure === 'server' ? { error: 'El servidor no pudo guardar' } : {};
    },
    buildSaveParticipantInput: (_r: string, _s: string, f: typeof form) => ({ observation: f.individualObservation }),
    registration: { id: 'registration' },
    handleParticipantSaved: (id: string) => saved.push(id),
  };
  const js = ts.transpileModule(handler, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const run = new Function('deps', `const {${Object.keys(deps).join(',')}} = deps; ${js}; return saveParticipant;`)(deps) as (id: string, status: string) => void;
  return { messages, busy, saved, form, modeChanges, writes: () => writes, recover: () => { failure = undefined; }, async submit() { run('qa', 'completed'); await Promise.all(requests.splice(0)); } };
}

test('missing attendance and homework explain the blocked completion and target the actual pending field', async () => {
  for (const [options, anchor] of [[{ attendance: null }, 'asistencia-qa'], [{ homework: true }, 'tarea-pendiente-qa']] as const) {
    const h = harness(options); await h.submit();
    assert.equal(h.messages.length, 1); assert.equal(h.messages[0].anchor, anchor);
    assert.equal(h.writes(), 0); assert.equal(h.saved.length, 0);
  }
});
test('invalid shared content gives a visible error instead of a silent button', async () => {
  const h = harness({ validContent: false }); await h.submit();
  assert.equal(h.messages[0].anchor, 'registro-error'); assert.equal(h.writes(), 0);
});
test('server errors, exceptions and caption failures unblock retry and preserve the observation', async () => {
  for (const failure of ['server', 'throw', 'caption'] as const) {
    const h = harness({ failure }); await h.submit();
    assert.equal(h.messages[0].anchor, 'error-participante-qa');
    assert.equal(h.busy.at(-1), null); assert.equal(h.saved.length, 0);
    assert.equal(h.form.individualObservation, 'Observación que debe conservarse');
    h.recover(); await h.submit(); assert.deepEqual(h.saved, ['qa']); assert.equal(h.busy.at(-1), null);
  }
});
test('valid ungraded completion saves once and advances to the next participant', async () => {
  const h = harness(); await h.submit(); assert.equal(h.writes(), 1); assert.deepEqual(h.saved, ['qa']); assert.equal(h.messages.length, 0);
});


test('already finalized participants route to the atomic edit instead of the draft save', async () => {
  const h = harness({ finalized: true, attendance: null }); await h.submit();
  assert.deepEqual(h.saved, ['atomic-edit']); assert.equal(h.writes(), 0);
});
test('a concurrent finalization switches to edit mode without losing the pending observation', async () => {
  const h = harness({ failure: 'finalized' }); await h.submit();
  assert.deepEqual(h.modeChanges, [true]); assert.equal(h.saved.length, 0);
  assert.equal(h.form.individualObservation, 'Observación que debe conservarse');
  assert.equal(h.busy.at(-1), null);
});
