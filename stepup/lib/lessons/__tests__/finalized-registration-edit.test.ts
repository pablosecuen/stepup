import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { isFinalizedRegistrationWriteError, REGISTRATION_FINALIZED_MESSAGE } from '../registration-state.ts';
import { domainErrorMessage } from '../../errors/domain-error-message.ts';
const require = createRequire(import.meta.url);
const workspace = readFileSync(new URL('../../../app/(app)/registro/[calendarLessonId]/registration-workspace.tsx', import.meta.url), 'utf8');
const stale = { code: '22023', message: 'Este registro ya está finalizado — usá edit_completed_lesson_registration para editarlo.' };

test('a finalized write is a state change with a human message, never a leaked function name', () => {
  assert.equal(isFinalizedRegistrationWriteError(stale), true);
  assert.equal(domainErrorMessage(stale), REGISTRATION_FINALIZED_MESSAGE);
  assert.doesNotMatch(domainErrorMessage(stale), /edit_completed|lesson_registration/);
  assert.equal(isFinalizedRegistrationWriteError({ code: '42501', message: stale.message }), false);
  assert.equal(isFinalizedRegistrationWriteError({ code: '22023', message: 'Otra validación' }), false);
});

test('the actual participant card offers only Save changes on finalized records; ongoing records keep their existing actions', () => {
  const part = workspace.slice(workspace.indexOf('export function ParticipantCard'), workspace.indexOf('export function RegistrationWorkspace'));
  const box = ({ children }: { children?: import('react').ReactNode }) => createElement('div', null, children);
  const empty = () => null;
  const deps = {
    STATUS_LABEL: { completed: 'Completado', pending: 'Pendiente' }, ATTENDANCE_STATUS_LABEL: { presente: 'Presente' },
    participantAnchorId: (id: string) => `participante-${id}`, SCROLL_ANCHOR_CLASS: '', avatarInitials: () => 'QA', avatarToneFor: () => 'blue',
    Card: box, Badge: box, Avatar: empty, CheckCircleIcon: empty, MinusCircleIcon: empty, ClockIcon: empty, ChevronDownIcon: empty,
    AttendanceChoice: empty, EvaluationFields: empty, PersonalizedHomework: empty, PendingHomeworkReview: empty, showsPendingHomeworkReview: () => false,
    Button: ({ children, ...props }: import('react').ComponentProps<'button'>) => createElement('button', { disabled: props.disabled }, children),
  };
  const exports: Record<string, unknown> = {};
  const code = ts.transpileModule(part, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'exports', 'deps', `const {${Object.keys(deps).join(',')}}=deps; ${code}`)(require, exports, deps);
  const Card = exports.ParticipantCard as typeof import('../../../app/(app)/registro/[calendarLessonId]/registration-workspace').ParticipantCard;
  const props = { studentId: 'qa', name: 'QA alumno', level: '', status: 'completed' as const, isOpen: true, onToggle() {}, form: { attendanceStatus: 'presente' as const, lateMinutes: '', generalGrade: '', skillGrades: {}, individualObservation: 'Observación pendiente', strengths: [], areasToImprove: [], homeworkDescription: '', homeworkDueDate: '', homeworkReviews: {}, personalizeHomework: false }, onFormChange() {}, supportsHomework: false, assignsHomework: false, pendingHomework: [], attendanceError: false, homeworkError: false, busy: false, onComplete() {}, onOmit() {} };
  const finalized = renderToStaticMarkup(createElement(Card, { ...props, isFinalized: true }));
  assert.match(finalized, /Guardar cambios/); assert.doesNotMatch(finalized, /Completar alumno|Omitir por ahora/);
  const ongoing = renderToStaticMarkup(createElement(Card, { ...props, isFinalized: false }));
  assert.match(ongoing, /Completar alumno/); assert.match(ongoing, /Omitir por ahora/);
  assert.match(workspace, /onComplete=\{isFinalized \? handleFinalize :/);
});

test('the real server action returns finalized state instead of exposing a database instruction', async () => {
  const source = readFileSync(new URL('../../actions/lesson-registrations.ts', import.meta.url), 'utf8');
  const part = source.slice(source.indexOf('export async function saveParticipantAction'), source.indexOf('export interface FinalizeRegistrationActionInput'));
  const deps = { validatePedagogicalContent: () => true, requireAuthenticatedDbContext: async () => ({}), saveParticipantRegistration: async () => { throw stale; }, isFinalizedRegistrationWriteError, REGISTRATION_FINALIZED_MESSAGE, LessonRegistrationNotFoundError: class extends Error {}, actionErrorMessage: (_scope: string, error: unknown) => domainErrorMessage(error), revalidatePath() {} };
  const exports: Record<string, unknown> = {};
  const code = ts.transpileModule(part, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('exports', 'deps', `const {${Object.keys(deps).join(',')}}=deps; ${code}`)(exports, deps);
  const run = exports.saveParticipantAction as (input: object) => Promise<unknown>;
  assert.deepEqual(await run({}), { error: REGISTRATION_FINALIZED_MESSAGE, registrationFinalized: true });
});

test('Save changes sends the observation and all participant data through one atomic edit, retaining the operation on retry', async () => {
  const part = workspace.slice(workspace.indexOf('  function handleFinalize()'), workspace.indexOf('  const summary ='));
  const parsers = workspace.slice(workspace.indexOf('function parseParticipantFormFields('), workspace.indexOf('const STATUS_LABEL:'));
  const form = (observation: string) => ({ attendanceStatus: 'presente', lateMinutes: '', generalGrade: '', skillGrades: {}, strengths: [], areasToImprove: [], individualObservation: observation, homeworkDescription: '', homeworkDueDate: '', homeworkReviews: {} });
  const forms = { qa1: form('Observación nueva escrita antes del guardado'), qa2: form('Datos del otro alumno intactos') };
  const payloads: { editOperationId: string; participants: { individualObservation: string; participantStatus?: unknown }[] }[] = [];
  const requests: Promise<void>[] = []; let reject = true, cleared = 0, continued = 0;
  const deps = { setError() {}, takePendingDrafts: () => ({ content: { topics: [], objectives: [], activities: [] }, forms }), countsAsClass: true, validatePedagogicalContent: () => true, showError() {}, isGroup: true, isFinalized: true, startTransition: (run: () => Promise<void>) => requests.push(run()), flushPendingCaptions: async () => {}, assignsHomework: false, commonHomeworkDescription: '', commonHomeworkDueDate: '', durationMinutes: '60', scheduledStartAt: '2026-12-04T14:00:00.000Z', editOperationId: 'same-operation-on-retry', registration: { id: 'qa-registration' }, participants: [{ studentId: 'qa1' }, { studentId: 'qa2' }], guardNetwork: (run: () => Promise<unknown>) => run(), editCompletedRegistrationAction: async (payload: typeof payloads[number]) => { payloads.push(payload); return reject ? { error: 'Fallo recuperable' } : {}; }, clearEditOperationId: () => { cleared++; }, continueAfterSave: async () => { continued++; }, returnHref: '/registro', setFinalizedElsewhere() {} };
  const js = ts.transpileModule(parsers + part, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const save = new Function('deps', `const {${Object.keys(deps).join(',')}}=deps; ${js}; return handleFinalize;`)(deps) as () => void;
  save(); await Promise.all(requests.splice(0)); assert.equal(cleared, 0); assert.equal(continued, 0);
  reject = false; save(); await Promise.all(requests.splice(0));
  assert.equal(payloads.length, 2); assert.deepEqual(payloads[0], payloads[1]);
  assert.deepEqual(payloads[1].participants.map(p => p.individualObservation), ['Observación nueva escrita antes del guardado', 'Datos del otro alumno intactos']);
  assert.ok(payloads[1].participants.every(p => !('participantStatus' in p)));
  assert.equal(cleared, 1); assert.equal(continued, 1);
});
