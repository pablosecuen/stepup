import "server-only";
import type { AuthenticatedDbContext } from "@/lib/db/server-context";
import type { PaymentAllocationRow, PaymentChargeRow, PaymentMethod, PaymentRow, TrainingBillingAgreementRow } from "@/lib/db/database.types";
import {
  toPaymentAllocationRecord,
  toPaymentChargeRecord,
  toPaymentRecord,
  toTrainingBillingAgreementRecord,
  type PaymentAllocationRecord,
  type PaymentChargeRecord,
  type PaymentRecord,
  type TrainingBillingAgreementRecord,
} from "./payments-mapping";
import { listStudents } from "./students";
import { readTable, readTableByIds, readRpc } from "@/lib/db/read";
import { summarizeRegistrationCharge, type RegistrationChargeSummary } from "@/lib/payments/registration-charge-status";
import type { ChargeWithPaidAmount } from "@/lib/payments/collections-center";
import { listRecurrenceRules, type RecurrenceRuleRecord } from "./recurrence-rules";
import { listRecurrenceExceptionsForRules } from "./recurrence-exceptions";
import { listCalendarLessonsForRecurrence } from "./calendar-lessons";
import { resolveEffectiveMonthlyAmount, resolveStudentBillingPlan, type MonthlyBillingPlan, type StudentBillingPlan } from "@/lib/payments/billing-plan";
import { buildPeriodicChargeCandidates, type PeriodicChargeCandidate } from "@/lib/payments/periodic-charge-candidates";
import { hasMonthlyPlanStarted, isStudentBillableForPeriod } from "@/lib/payments/monthly-charge-plan";
import { resolveMonthlyDueDate, billingPeriodOfDateKey, firstDayOfBillingPeriod, lastDateKeyOfBillingPeriod } from "@/lib/payments/dates";
import {
  computeTrainingFirstPeriodCharge,
  resolveEarliestParticipantOccurrenceDateInRange,
  resolveEffectiveTrainingFee,
  isStudentEligibleForTrainingCharge,
} from "@/lib/payments/training-charge-plan";

/**
 * Repositorio de Cobros — única puerta de entrada real a `payment_charges`/
 * `payments`/`payment_allocations`/`training_billing_agreements`. Toda
 * escritura real pasa por una RPC atómica (`supabase/migrations/
 * 20260925100000_payments_engine.sql`) — nunca un `.insert()`/`.update()`
 * directo desde acá para estas cuatro tablas (mismo criterio que Fase 4).
 */
export type { PaymentChargeRecord, PaymentRecord, PaymentAllocationRecord, TrainingBillingAgreementRecord } from "./payments-mapping";

export class PaymentNotFoundError extends Error {}
export class ChargeNotFoundError extends Error {}

/** Todos los cargos vigentes o anulados del profesor — base de Centro de cobros. Filtro de "vigentes" lo decide el llamador (charge-balance.ts). */
// R2: todas las listas de Cobros se leen COMPLETAS por páginas (ver `lib/db/read.ts`): saldos, vencidos e ingresos nunca se
// calculan sobre una respuesta truncada en `max_rows`. Mismo orden de antes + `id` como desempate estable.
const CHARGE_ORDER = [
  { column: "due_date", ascending: true },
  { column: "id", ascending: true },
] as const;
const PAYMENT_ORDER = [
  { column: "paid_at", ascending: false },
  { column: "id", ascending: false },
] as const;

export async function listAllCharges(ctx: AuthenticatedDbContext): Promise<PaymentChargeRecord[]> {
  const data = await readTable<PaymentChargeRow>(ctx.supabase, "payment_charges", {
    filter: (query) => query.eq("owner_id", ctx.ownerId),
    order: CHARGE_ORDER,
  });
  return data.map(toPaymentChargeRecord);
}

/** Cargos de entrenamiento ligados a un acuerdo — lo único que necesita la generación periódica (no toda la historia de cargos). */
async function listTrainingAgreementCharges(ctx: AuthenticatedDbContext): Promise<PaymentChargeRecord[]> {
  const data = await readTable<PaymentChargeRow>(ctx.supabase, "payment_charges", {
    filter: (query) => query.eq("owner_id", ctx.ownerId).eq("charge_type", "entrenamiento").not("training_billing_agreement_id", "is", null),
    order: CHARGE_ORDER,
  });
  return data.map(toPaymentChargeRecord);
}

export async function listChargesForStudent(ctx: AuthenticatedDbContext, studentId: string): Promise<PaymentChargeRecord[]> {
  const data = await readTable<PaymentChargeRow>(ctx.supabase, "payment_charges", {
    filter: (query) => query.eq("owner_id", ctx.ownerId).eq("student_id", studentId),
    order: CHARGE_ORDER,
  });
  return data.map(toPaymentChargeRecord);
}

export async function listAllPayments(ctx: AuthenticatedDbContext): Promise<PaymentRecord[]> {
  const data = await readTable<PaymentRow>(ctx.supabase, "payments", {
    filter: (query) => query.eq("owner_id", ctx.ownerId),
    order: PAYMENT_ORDER,
  });
  return data.map(toPaymentRecord);
}

export async function listPaymentsForStudent(ctx: AuthenticatedDbContext, studentId: string): Promise<PaymentRecord[]> {
  const data = await readTable<PaymentRow>(ctx.supabase, "payments", {
    filter: (query) => query.eq("owner_id", ctx.ownerId).eq("student_id", studentId),
    order: PAYMENT_ORDER,
  });
  return data.map(toPaymentRecord);
}

/** Cobros por clase VIGENTES de UN registro (uno por alumno) con su situación real: sólo los pagos asignados a cada cobro. */
export async function listChargeStatusForRegistration(ctx: AuthenticatedDbContext, registrationId: string): Promise<Array<{ chargeId: string; studentId: string; dueDate: string } & RegistrationChargeSummary>> {
  const charges = await readTable<PaymentChargeRow>(ctx.supabase, "payment_charges", {
    filter: (query) => query.eq("owner_id", ctx.ownerId).eq("saved_lesson_id", registrationId).eq("charge_type", "por_clase").is("voided_at", null),
  });
  if (charges.length === 0) return [];
  const allocations = await readTableByIds<PaymentAllocationRow>(ctx.supabase, "payment_allocations", { matchColumn: "charge_id", ids: charges.map((charge) => charge.id), filter: (query) => query.eq("owner_id", ctx.ownerId) });
  const paymentIds = [...new Set(allocations.map((allocation) => allocation.payment_id))];
  const paymentRows = paymentIds.length === 0 ? [] : await readTableByIds<PaymentRow>(ctx.supabase, "payments", { matchColumn: "id", ids: paymentIds, filter: (query) => query.eq("owner_id", ctx.ownerId) });
  const payments = new Map(paymentRows.map((row) => [row.id, { paidAt: row.paid_at, voidedAt: row.voided_at }]));
  return charges.map((row) => {
    const charge = toPaymentChargeRecord(row);
    const summary = summarizeRegistrationCharge({
      originalAmount: charge.originalAmount,
      allocations: allocations.filter((allocation) => allocation.charge_id === charge.id).map((allocation) => ({ paymentId: allocation.payment_id, amount: allocation.amount })),
      payments,
    });
    return { chargeId: charge.id, studentId: charge.studentId, dueDate: charge.dueDate, ...summary };
  });
}

export async function listAllAllocations(ctx: AuthenticatedDbContext): Promise<PaymentAllocationRecord[]> {
  const data = await readTable<PaymentAllocationRow>(ctx.supabase, "payment_allocations", {
    filter: (query) => query.eq("owner_id", ctx.ownerId),
  });
  return data.map(toPaymentAllocationRecord);
}

/**
 * Cargos vigentes con saldo pendiente + lo ya pagado (R2) — base de Inicio, Cobros y Recordatorios. Los calcula la RPC
 * `list_open_charge_balances` (propietario = `auth.uid()`, RLS aplica) en vez de descargar toda la historia de cargos,
 * asignaciones y pagos. Las reglas de vencimiento siguen en TypeScript. Se lee COMPLETA por páginas (clave `charge_id`).
 */
export async function listOpenChargeBalances(ctx: AuthenticatedDbContext): Promise<ChargeWithPaidAmount[]> {
  const rows = await readRpc<{
    charge_id: string;
    student_id: string;
    charge_type: PaymentChargeRow["charge_type"];
    due_date: string;
    original_amount: number | string;
    paid_amount: number | string;
  }>(ctx.supabase, "list_open_charge_balances", {}, { order: [{ column: "charge_id", ascending: true }], idColumn: "charge_id" });
  return rows.map((row) => ({
    charge: {
      id: row.charge_id,
      studentId: row.student_id,
      chargeType: row.charge_type,
      originalAmount: Number(row.original_amount),
      dueDate: row.due_date,
      voidedAt: null,
    },
    paidAmount: Number(row.paid_amount),
  }));
}

export async function listAllocationsForStudent(ctx: AuthenticatedDbContext, studentId: string): Promise<PaymentAllocationRecord[]> {
  const data = await readTable<PaymentAllocationRow>(ctx.supabase, "payment_allocations", {
    filter: (query) => query.eq("owner_id", ctx.ownerId).eq("student_id", studentId),
  });
  return data.map(toPaymentAllocationRecord);
}

export interface RegisterPaymentInput {
  operationId: string;
  studentId: string;
  amount: number;
  method: PaymentMethod;
  paidAt: string; // YYYY-MM-DD
  notes?: string | null;
  /** `null`/ausente: reparte "obligación más antigua primero" entre TODAS las obligaciones vigentes del alumno. */
  chargeId?: string | null;
  /** Corrección/reemplazo: anula este pago viejo en la MISMA transacción. */
  replacesPaymentId?: string | null;
}

export async function registerPayment(ctx: AuthenticatedDbContext, input: RegisterPaymentInput): Promise<PaymentRecord> {
  const { data, error } = await ctx.supabase.rpc("register_payment", {
    p_payload: {
      operation_id: input.operationId,
      student_id: input.studentId,
      amount: input.amount,
      method: input.method,
      paid_at: input.paidAt,
      notes: input.notes ?? null,
      charge_id: input.chargeId ?? null,
      replaces_payment_id: input.replacesPaymentId ?? null,
    },
  });
  if (error) {
    if (error.code === "P0002") throw new PaymentNotFoundError(error.message);
    throw error;
  }
  return toPaymentRecord(data as PaymentRow);
}

export async function voidPayment(ctx: AuthenticatedDbContext, input: { paymentId: string; voidReason: string }): Promise<PaymentRecord> {
  const { data, error } = await ctx.supabase.rpc("void_payment", { p_payload: { payment_id: input.paymentId, void_reason: input.voidReason } });
  if (error) {
    if (error.code === "P0002") throw new PaymentNotFoundError(error.message);
    throw error;
  }
  return toPaymentRecord(data as PaymentRow);
}

export async function voidCharge(ctx: AuthenticatedDbContext, input: { chargeId: string; voidReason: string }): Promise<PaymentChargeRecord> {
  const { data, error } = await ctx.supabase.rpc("void_charge", { p_payload: { charge_id: input.chargeId, void_reason: input.voidReason } });
  if (error) {
    if (error.code === "P0002") throw new ChargeNotFoundError(error.message);
    throw error;
  }
  return toPaymentChargeRecord(data as PaymentChargeRow);
}

export interface MonthlyChargeCandidate {
  studentId: string;
  amount: number;
  dueDate: string;
}

/** Genera las mensualidades faltantes del período — idempotente, se puede llamar en cada carga de Centro de cobros sin riesgo de duplicar. */
export async function ensureMonthlyCharges(ctx: AuthenticatedDbContext, billingPeriod: string, candidates: MonthlyChargeCandidate[]): Promise<number> {
  if (candidates.length === 0) return 0;
  const { data, error } = await ctx.supabase.rpc("ensure_monthly_charges", {
    p_billing_period: billingPeriod,
    p_candidates: candidates.map((c) => ({ student_id: c.studentId, amount: c.amount, due_date: c.dueDate })),
  });
  if (error) throw error;
  return data as number;
}

export interface PerClassChargeParticipant {
  studentId: string;
  /** `null`/`0`: retira el cobro si todavía no tiene pagos asignados (corrección). */
  amount: number | null;
}

/** Materializa el cobro por clase de un registro pedagógico ya finalizado/editado — se llama SIEMPRE inmediatamente después de esa RPC, nunca por separado. */
export async function syncPerClassCharge(ctx: AuthenticatedDbContext, lessonRegistrationId: string, participants: PerClassChargeParticipant[]): Promise<number> {
  if (participants.length === 0) return 0;
  const { data, error } = await ctx.supabase.rpc("sync_per_class_charge", {
    p_lesson_registration_id: lessonRegistrationId,
    p_participants: participants.map((p) => ({ student_id: p.studentId, amount: p.amount })),
  });
  if (error) throw error;
  return data as number;
}

export interface ConfigureTrainingBillingChargeInput {
  studentId: string;
  amount: number;
  dueDate: string;
  billingPeriod: string;
}

export interface ConfigureTrainingBillingInput {
  operationId: string;
  recurrenceRuleIds: string[];
  monthlyFee: number;
  trainingSeriesName: string | null;
  startPeriod: string;
  charges: ConfigureTrainingBillingChargeInput[];
}

export async function configureTrainingBilling(ctx: AuthenticatedDbContext, input: ConfigureTrainingBillingInput): Promise<{ agreementId: string; chargeIds: string[] }> {
  const { data, error } = await ctx.supabase.rpc("configure_training_billing", {
    p_payload: {
      operation_id: input.operationId,
      recurrence_rule_ids: input.recurrenceRuleIds,
      monthly_fee: input.monthlyFee,
      training_series_name: input.trainingSeriesName,
      start_period: input.startPeriod,
      charges: input.charges.map((c) => ({ student_id: c.studentId, amount: c.amount, due_date: c.dueDate, billing_period: c.billingPeriod })),
    },
  });
  if (error) throw error;
  const result = data as { agreement_id: string; charge_ids: string[] };
  return { agreementId: result.agreement_id, chargeIds: result.charge_ids };
}

export async function editTrainingBillingFee(
  ctx: AuthenticatedDbContext,
  input: { agreementId: string; pendingMonthlyFee: number; pendingMonthlyFeeEffectiveFrom: string },
): Promise<TrainingBillingAgreementRecord> {
  const { data, error } = await ctx.supabase.rpc("edit_training_billing_fee", {
    p_payload: {
      agreement_id: input.agreementId,
      pending_monthly_fee: input.pendingMonthlyFee,
      pending_monthly_fee_effective_from: input.pendingMonthlyFeeEffectiveFrom,
    },
  });
  if (error) throw error;
  return toTrainingBillingAgreementRecord(data as TrainingBillingAgreementRow);
}

export async function listTrainingBillingAgreements(ctx: AuthenticatedDbContext): Promise<TrainingBillingAgreementRecord[]> {
  const data = await readTable<TrainingBillingAgreementRow>(ctx.supabase, "training_billing_agreements", {
    filter: (query) => query.eq("owner_id", ctx.ownerId),
  });
  return data.map(toTrainingBillingAgreementRecord);
}

/**
 * Genera las mensualidades faltantes del período dado para TODOS los
 * alumnos con plan `'monthly'` (derivado — `resolveStudentBillingPlan`) —
 * pensada para llamarse en cada carga del Centro de cobros, igual criterio
 * que el motor automático del móvil. Idempotente por clave natural
 * (`ensure_monthly_charges`), segura de llamar en cada render/reintento.
 * Alcance de esta fase: sólo `'monthly'`/`'per_class'` — `'weekly'`/
 * `'biweekly'`/`'class_package'`/`'complimentary'` quedan fuera (no están en
 * la lista de motores pedida), documentado en WEB_PARITY_PLAN.md.
 */
export async function ensureCurrentMonthlyCharges(ctx: AuthenticatedDbContext, billingPeriod: string): Promise<number> {
  const students = await listStudents(ctx);
  const candidates: MonthlyChargeCandidate[] = [];
  for (const student of students) {
    if (!isStudentBillableForPeriod({ status: student.status, statusChangeDate: student.statusChangeDate, billingPeriod })) continue;
    const plan = resolveStudentBillingPlan({ billingPlan: student.billingPlan as MonthlyBillingPlan | null, billingType: student.billingType, price: student.price });
    if (plan.type !== "monthly") continue;
    // Una mensualidad que empieza en un período futuro (`startPeriod`, p. ej. «empieza el mes próximo» al cambiar de plan) no genera cargo todavía. Regla del original.
    if (!hasMonthlyPlanStarted(plan, billingPeriod)) continue;
    const amount = resolveEffectiveMonthlyAmount(plan, billingPeriod);
    if (amount <= 0) continue;
    candidates.push({ studentId: student.id, amount, dueDate: resolveMonthlyDueDate(billingPeriod, plan.dueDay) });
  }
  return ensureMonthlyCharges(ctx, billingPeriod, candidates);
}

async function ensurePeriodicChargesRpc(ctx: AuthenticatedDbContext, kind: "semanal" | "quincenal", candidates: PeriodicChargeCandidate[]): Promise<number> {
  if (candidates.length === 0) return 0;
  const { data, error } = await ctx.supabase.rpc("ensure_periodic_charges", {
    p_kind: kind,
    p_candidates: candidates.map((c) => ({ student_id: c.studentId, amount: c.amount, period_key: c.periodKey, due_date: c.dueDate })),
  });
  if (error) throw error;
  return data as number;
}

/**
 * Genera los cargos SEMANALES y QUINCENALES del día `todayKey` (fecha civil de Buenos Aires) para los alumnos con ese plan — puerto de
 * `runPeriodicChargeGeneration` (móvil). Idempotente por (alumno, período) en la base: llamarla varias veces o desde dos pestañas nunca duplica.
 */
export async function ensureCurrentPeriodicCharges(ctx: AuthenticatedDbContext, todayKey: string): Promise<number> {
  const students = await listStudents(ctx);
  const { weekly, biweekly } = buildPeriodicChargeCandidates(
    students.map((student) => ({ id: student.id, status: student.status, statusChangeDate: student.statusChangeDate, billingPlan: student.billingPlan as StudentBillingPlan | null, billingType: student.billingType, price: student.price })),
    todayKey,
  );
  const [created, createdBiweekly] = await Promise.all([ensurePeriodicChargesRpc(ctx, "semanal", weekly), ensurePeriodicChargesRpc(ctx, "quincenal", biweekly)]);
  return created + createdBiweekly;
}

/** Guarda el plan de cobro elegido (atómico, con auditoría). El monto de un plan YA mensual no se cambia por acá: ver `changeStudentMonthlyAmount`. */
export async function setStudentBillingPlan(
  ctx: AuthenticatedDbContext,
  studentId: string,
  plan: StudentBillingPlan,
  options: { currentPeriod: string; acknowledgeOverlap: boolean; monthlyStart: "this_period" | "next_period" },
): Promise<void> {
  const { error } = await ctx.supabase.rpc("set_student_billing_plan", {
    p_payload: { student_id: studentId, plan, current_period: options.currentPeriod, acknowledge_overlap: options.acknowledgeOverlap, monthly_start: options.monthlyStart },
  });
  if (error) throw error;
}

/** Una clase de un alumno con la base de la tarifa SIN DEFINIR cuyo importe cambiaría si el importe fuera por hora (ver migración 20261201100000). */
export interface RateBasisAlert {
  chargeId: string;
  studentId: string;
  billedMinutes: number;
  /** Lo que vale hoy el cargo (importe del alumno sin convertir). */
  currentAmount: number;
  /** Lo que valdría si el importe fuera por hora (tarifa × minutos / 60, con el resultado de la clase). */
  expectedIfHourly: number;
  ratePerHour: number;
  paidAmount: number;
  /** automatico_sin_pagos = se corrige solo al declarar «por hora»; el resto (pago_parcial, saldado, personalizado) NUNCA se reescribe. */
  category: "automatico_sin_pagos" | "pago_parcial" | "saldado" | "personalizado";
}

/** Diferencias pendientes de un alumno «sin definir» (sólo lectura). Con `chargeId`/`studentId` acota el resultado. */
export async function listRateBasisAlerts(ctx: AuthenticatedDbContext, filter: { chargeId?: string; studentId?: string } = {}): Promise<RateBasisAlert[]> {
  let query = ctx.supabase.rpc("hourly_charge_review", { p_include_undeclared: true }).eq("student_basis", "undeclared");
  if (filter.chargeId) query = query.eq("charge_id", filter.chargeId);
  if (filter.studentId) query = query.eq("student_id", filter.studentId);
  const { data, error } = await query;
  if (error) throw error;
  return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    chargeId: String(row.charge_id),
    studentId: String(row.student_id),
    billedMinutes: Number(row.billed_minutes),
    currentAmount: Number(row.current_amount),
    expectedIfHourly: Number(row.expected_amount),
    ratePerHour: Number(row.rate_per_hour),
    paidAmount: Number(row.paid_amount),
    category: row.category as RateBasisAlert["category"],
  }));
}

export interface DeclareRateBasisResult {
  /** Cobros automáticos sin pagos que se corrigieron al declarar «por hora». */
  repaired: number;
  /** Cobros que quedan para revisión humana (con pagos o con importe personalizado): nunca se reescriben. */
  review: number;
}

/** La profesora responde si el importe por clase de un alumno es por hora o fijo (retroactivo, idempotente, auditado). */
export async function declareStudentRateBasis(ctx: AuthenticatedDbContext, studentId: string, basis: "hour" | "class"): Promise<DeclareRateBasisResult> {
  const { data, error } = await ctx.supabase.rpc("declare_student_rate_basis", { p_student_id: studentId, p_basis: basis });
  if (error) throw error;
  const result = (data ?? {}) as { repaired?: number; review?: number };
  return { repaired: Number(result.repaired ?? 0), review: Number(result.review ?? 0) };
}

export interface ChangeMonthlyAmountResult {
  chargeCreated: boolean;
  chargeUpdated: boolean;
  previousChargeAmount: number | null;
  effectiveFrom: "this_month" | "next_month";
}

/** «Modificar monto mensual»: corrige el cargo del mes junto con el plan («este mes») o deja el importe pendiente («próximo mes»), todo en una sola transacción. */
export async function changeStudentMonthlyAmount(
  ctx: AuthenticatedDbContext,
  input: { studentId: string; newAmount: number; effectiveFrom: "this_month" | "next_month"; currentPeriod: string; dueDate: string },
): Promise<ChangeMonthlyAmountResult> {
  const { data, error } = await ctx.supabase.rpc("change_student_monthly_amount", {
    p_payload: { student_id: input.studentId, new_amount: input.newAmount, effective_from: input.effectiveFrom, current_period: input.currentPeriod, due_date: input.dueDate },
  });
  if (error) throw error;
  const result = data as { charge_created: boolean; charge_updated: boolean; previous_charge_amount: number | null; effective_from: "this_month" | "next_month" };
  return { chargeCreated: result.charge_created, chargeUpdated: result.charge_updated, previousChargeAmount: result.previous_charge_amount === null ? null : Number(result.previous_charge_amount), effectiveFrom: result.effective_from };
}

export interface FirstMonthResult {
  situation: "paid" | "pending" | "starts_next_month";
  billingPeriod: string;
  chargeId: string | null;
  chargeCreated: boolean;
  paymentId: string | null;
  replayed: boolean;
  startPeriod: string | null;
}

function toFirstMonthResult(data: unknown): FirstMonthResult {
  const r = data as { situation: FirstMonthResult["situation"]; billing_period: string; charge_id: string | null; charge_created: boolean; payment_id: string | null; replayed: boolean; start_period?: string | null };
  return { situation: r.situation, billingPeriod: r.billing_period, chargeId: r.charge_id ?? null, chargeCreated: r.charge_created === true, paymentId: r.payment_id ?? null, replayed: r.replayed === true, startPeriod: r.start_period ?? null };
}

/** «Marcar mes actual como pagado»: crea el cargo del mes si falta y registra UN pago completo declarado, todo en una transacción; repetir con la misma clave devuelve el mismo pago. */
export async function markCurrentMonthPaid(
  ctx: AuthenticatedDbContext,
  input: { operationId: string; studentId: string; currentPeriod: string; dueDate: string; paidAt: string },
): Promise<FirstMonthResult> {
  const { data, error } = await ctx.supabase.rpc("mark_current_month_paid", {
    p_payload: { operation_id: input.operationId, student_id: input.studentId, current_period: input.currentPeriod, due_date: input.dueDate, paid_at: input.paidAt },
  });
  if (error) throw error;
  return toFirstMonthResult(data);
}

/** «Retomar el cobro mensual» (al reactivar): «este mes» genera el cargo si no existía; «el próximo mes» sólo mueve el inicio de la mensualidad. Nunca duplica deuda. */
export async function resumeMonthlyBilling(
  ctx: AuthenticatedDbContext,
  input: { studentId: string; choice: "this_month" | "next_month"; currentPeriod: string; dueDate: string },
): Promise<FirstMonthResult> {
  const { data, error } = await ctx.supabase.rpc("resume_monthly_billing", {
    p_payload: { student_id: input.studentId, choice: input.choice, current_period: input.currentPeriod, due_date: input.dueDate },
  });
  if (error) throw error;
  return toFirstMonthResult(data);
}

export interface TrainingChargeCandidate {
  agreementId: string;
  studentId: string;
  amount: number;
  dueDate: string;
  billingPeriod: string;
  trainingSeriesName: string | null;
}

async function ensureTrainingChargesRpc(ctx: AuthenticatedDbContext, candidates: TrainingChargeCandidate[]): Promise<number> {
  if (candidates.length === 0) return 0;
  const { data, error } = await ctx.supabase.rpc("ensure_training_charges", {
    p_candidates: candidates.map((c) => ({
      agreement_id: c.agreementId,
      student_id: c.studentId,
      amount: c.amount,
      due_date: c.dueDate,
      billing_period: c.billingPeriod,
      training_series_name: c.trainingSeriesName,
    })),
  });
  if (error) throw error;
  return data as number;
}

function toEngineRule(rule: RecurrenceRuleRecord) {
  return {
    recurrenceId: rule.id,
    studentId: rule.primaryStudentId,
    participantIds: rule.participantIds,
    cycleLengthWeeks: rule.cycleLengthWeeks,
    weeks: rule.weeks,
    modality: rule.modality,
    timezone: rule.timezone,
    startDate: rule.startDate,
    endDate: rule.endDate,
    status: rule.status,
    classTitle: rule.classTitle,
    activityKind: rule.activityKind,
  };
}

/**
 * Generación PERIÓDICA real de cuotas de entrenamiento — brecha real
 * encontrada en la revisión de esta fase: `configure_training_billing`
 * sólo generaba el cargo del período INICIAL; nada generaba octubre,
 * noviembre, etc. de una serie ya configurada, ni consumía
 * `pending_monthly_fee` una vez llegado su período. Pensada para llamarse
 * en cada carga de Centro de cobros (y de la pestaña Cobros del alumno,
 * que puede abrirse sin pasar antes por Centro de cobros) — idempotente
 * por clave natural (`training_billing_agreement_id, student_id,
 * billing_period`, el mismo índice único de siempre).
 *
 * CORRECCIÓN REAL (revisión de esta ronda — a pedido explícito de Joaquín,
 * verificado contra el código real del móvil): la versión anterior usaba
 * `recurrence_rule_participants.created_at` como "fecha de incorporación" y
 * rellenaba con un `while` todos los períodos entre el último facturado y
 * el actual — dos errores reales:
 *   (a) `created_at` es una fecha TÉCNICA de inserción de fila, no la fecha
 *       comercial real de incorporación — el móvil NUNCA usa un campo así
 *       (no existe tal campo en su modelo). El móvil recalcula esta fecha
 *       EN VIVO a partir de ocurrencias REALES de calendario
 *       (`resolveEarliestParticipantOccurrenceDateInRange`, ver
 *       `training-charge-plan.ts` — puerto exacto, mismas dos fuentes:
 *       clases materializadas + ocurrencias virtuales sólo si la regla está
 *       activa).
 *   (b) El motor automático REAL del móvil (`runTrainingChargeGeneration`,
 *       `trainingChargeGenerationService.ts`) NUNCA mira hacia atrás — sólo
 *       evalúa el período ACTUAL en cada corrida, nunca un rango. Un
 *       `while` que rellena huecos podía generar de nuevo un período en el
 *       que el alumno ya estaba inactivo (sólo porque hoy volvió a estar
 *       activo) — la regla real, estricta, es que un período NUNCA se
 *       revisita retroactivamente por generación automática. Corregido:
 *       esta función ahora sólo evalúa `currentBillingPeriod` (el "ahora"
 *       real, igual que el móvil) — nunca un rango. Como consecuencia
 *       directa y estructural (no un caso especial agregado a mano):
 *     - un alumno activo en agosto, inactivo en septiembre, reactivado en
 *       octubre nunca recibe un cargo de septiembre (esa corrida nunca lo
 *       evalúa) — sólo agosto (cuando corrió) y octubre (cuando corre de
 *       nuevo, ya reactivado);
 *     - una serie pausada y luego reanudada nunca "rellena" los períodos
 *       de la pausa — vuelve a evaluar sólo desde el período en que se
 *       reanuda en adelante;
 *     - un hueco real (la profesora no abrió Cobros durante meses) se
 *       comporta EXACTAMENTE igual que el móvil: esos períodos intermedios
 *       nunca se generan, nunca hay backfill — mismo límite real, no una
 *       regresión de este puerto.
 *
 * `effectiveBillingStart` (nunca antes del inicio real del acuerdo ni de la
 * regla) se aplica acotando el RANGO DE BÚSQUEDA de la ocurrencia más
 * temprana — nunca hace falta "clampear" después: `resolveEarliestParticipantOccurrenceDateInRange`
 * estructuralmente no puede devolver una fecha anterior al máximo de
 * (`agreement.startPeriod`, `rule.startDate`) porque nunca busca ahí.
 */
export async function ensureTrainingCharges(ctx: AuthenticatedDbContext, currentBillingPeriod: string): Promise<number> {
  const [agreements, allRules, allStudents, allTrainingCharges] = await Promise.all([
    listTrainingBillingAgreements(ctx),
    listRecurrenceRules(ctx),
    listStudents(ctx),
    listTrainingAgreementCharges(ctx),
  ]);
  if (agreements.length === 0) return 0;

  const studentsById = new Map(allStudents.map((s) => [s.id, s]));
  const rulesByAgreement = new Map<string, RecurrenceRuleRecord[]>();
  allRules.forEach((rule) => {
    if (!rule.trainingBillingAgreementId) return;
    const list = rulesByAgreement.get(rule.trainingBillingAgreementId) ?? [];
    list.push(rule);
    rulesByAgreement.set(rule.trainingBillingAgreementId, list);
  });
  const trainingChargesByAgreement = new Map<string, PaymentChargeRecord[]>();
  allTrainingCharges
    .filter((c) => c.chargeType === "entrenamiento" && c.trainingBillingAgreementId)
    .forEach((c) => {
      const key = c.trainingBillingAgreementId as string;
      const list = trainingChargesByAgreement.get(key) ?? [];
      list.push(c);
      trainingChargesByAgreement.set(key, list);
    });

  const currentPeriodStartDateKey = firstDayOfBillingPeriod(currentBillingPeriod);
  const currentPeriodEndDateKey = lastDateKeyOfBillingPeriod(currentBillingPeriod);
  const candidates: TrainingChargeCandidate[] = [];

  for (const agreement of agreements) {
    const rules = rulesByAgreement.get(agreement.id) ?? [];
    const activeRules = rules.filter((r) => r.status === "active");
    if (activeRules.length === 0) continue; // serie pausada/finalizada -> nunca genera cargos nuevos (ver comentario de arriba).

    const activeRuleIds = activeRules.map((r) => r.id);
    const [exceptions, lessonsPerRule] = await Promise.all([
      listRecurrenceExceptionsForRules(ctx, activeRuleIds),
      Promise.all(activeRuleIds.map((id) => listCalendarLessonsForRecurrence(ctx, id))),
    ]);
    // Lecciones separadas por regla — nunca mezcladas entre reglas del mismo
    // linaje (una materializada de la regla sucesora jamás puede atribuirse
    // a la original, ni viceversa).
    const lessonsByRuleId = new Map(activeRuleIds.map((id, index) => [id, lessonsPerRule[index]]));
    const trainingSeriesName = activeRules[0]?.classTitle ?? null;
    const agreementStartDateKey = firstDayOfBillingPeriod(agreement.startPeriod);

    const studentIds = new Set(activeRules.flatMap((r) => r.participantIds));
    const existingForAgreement = trainingChargesByAgreement.get(agreement.id) ?? [];

    for (const studentId of studentIds) {
      const student = studentsById.get(studentId);
      if (!student || !isStudentEligibleForTrainingCharge(student.status)) continue;

      const existingForStudent = existingForAgreement.filter((c) => c.studentId === studentId);

      if (existingForStudent.length > 0) {
        // No es el primer período — sólo asegura el período ACTUAL (nunca
        // retrocede), mismo alcance real que `runTrainingChargeGeneration`.
        if (existingForStudent.some((c) => c.billingPeriod === currentBillingPeriod)) continue;
        candidates.push({
          agreementId: agreement.id,
          studentId,
          amount: resolveEffectiveTrainingFee(agreement, currentBillingPeriod),
          dueDate: resolveMonthlyDueDate(currentBillingPeriod, 10),
          billingPeriod: currentBillingPeriod,
          trainingSeriesName,
        });
        continue;
      }

      // Primer período real jamás facturado — busca la fecha efectiva REAL
      // de incorporación (nunca antes del inicio del acuerdo ni de la
      // regla) a través de TODAS las reglas activas donde participa.
      // Nunca hacia atrás: la búsqueda siempre arranca (como mínimo) en el
      // inicio del período ACTUAL — nunca puede "descubrir" retroactivamente
      // una ocurrencia de un período ya pasado (p. ej. el acuerdo empezó en
      // septiembre pero esta corrida es de octubre: septiembre nunca se
      // evalúa). Mismo alcance real que `runTrainingChargeGeneration`.
      let effectiveJoinDate: string | null = null;
      let matchingRule: RecurrenceRuleRecord | null = null;
      for (const rule of activeRules) {
        if (!rule.participantIds.includes(studentId)) continue;
        const searchStartDateKey = [currentPeriodStartDateKey, agreementStartDateKey, rule.startDate].reduce((max, key) => (key > max ? key : max));
        const found = resolveEarliestParticipantOccurrenceDateInRange({
          rule: toEngineRule(rule),
          studentId,
          exceptions,
          existingLessons: lessonsByRuleId.get(rule.id) ?? [],
          rangeStartDateKey: searchStartDateKey,
          rangeEndDateKey: currentPeriodEndDateKey,
        });
        if (found !== null && (effectiveJoinDate === null || found < effectiveJoinDate)) {
          effectiveJoinDate = found;
          matchingRule = rule;
        }
      }
      if (effectiveJoinDate === null || matchingRule === null) continue; // todavía ninguna ocurrencia real en el período actual -> nada que facturar por ahora.

      const first = computeTrainingFirstPeriodCharge({
        rule: toEngineRule(matchingRule),
        exceptions,
        existingLessons: lessonsByRuleId.get(matchingRule.id) ?? [],
        effectiveJoinDate,
        monthlyFee: resolveEffectiveTrainingFee(agreement, billingPeriodOfDateKey(effectiveJoinDate)),
      });
      // Defensivo: estructuralmente `amount` nunca debería ser 0 acá (ver
      // comentario de `resolveEarliestParticipantOccurrenceDateInRange` —
      // la fecha siempre sale de una ocurrencia real dentro del período) —
      // pero `payment_charges.original_amount` exige > 0, así que nunca se
      // inserta un candidato inválido de todos modos.
      if (first.amount <= 0) continue;
      // Defensivo: la fecha de búsqueda ya está acotada al período actual,
      // así que esto nunca debería dispararse — pero se descarta explícitamente
      // cualquier candidato cuyo billingPeriod no sea el período que esta
      // corrida está generando (nunca se inserta un período distinto al actual).
      if (first.billingPeriod !== currentBillingPeriod) continue;
      candidates.push({ agreementId: agreement.id, studentId, amount: first.amount, dueDate: first.dueDate, billingPeriod: first.billingPeriod, trainingSeriesName });
    }
  }

  return ensureTrainingChargesRpc(ctx, candidates);
}
