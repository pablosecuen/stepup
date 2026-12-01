import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Cableado de la base de la tarifa por clase (01/12/2026): lo que el alta, el Plan de cobro, el diálogo «Registrar pago», Cobros y la ficha del alumno deben cumplir para que NINGÚN alumno
// quede con un importe por clase de base desconocida sin que se le pregunte a la profesora, y para que lo que se propone en «Registrar pago» sea el saldo real del cobro.
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("el alta exige elegir «por hora» o «fijo» para un alumno por clase, y la base se guarda en la misma operación idempotente", () => {
  const action = read("lib/actions/students.ts");
  assert.match(action, /billingType === "por_clase" && rateBasisText !== "hour" && rateBasisText !== "class"/);
  assert.match(action, /rateBasis: billingType === "por_clase" \? \(rateBasisText as "hour" \| "class"\) : undefined/);
  const repo = read("lib/repositories/students.ts");
  assert.match(repo, /input\.billingType === "por_clase" && input\.rateBasis/);
  assert.match(repo, /rpc\("declare_student_rate_basis"/);
  const form = read("components/students/first-month-fields.tsx");
  assert.match(form, /billingType === "por_clase"/);
  assert.match(form, /type="radio" name="rateBasis" value=\{option\.value\} required/);
});

test("«Registrar pago» pregunta en el lugar de la diferencia y propone SIEMPRE el saldo vigente del cobro", () => {
  const dialog = read("components/payments/charge-actions.tsx");
  assert.match(dialog, /getRateBasisAlertAction\(\{ chargeId \}\)/);
  assert.match(dialog, /<RateBasisDecision studentId=\{studentId\}/);
  assert.doesNotMatch(dialog, /useState\(formatMoneyForInput\(balance\)\)/, "el importe propuesto ya no queda congelado en el saldo de la primera vez que se montó el diálogo");
  assert.match(dialog, /const amount = amountDraft \?\? formatMoneyForInput\(balance\);/);
  const decision = read("components/payments/rate-basis-decision.tsx");
  assert.match(decision, /declareRateBasisAction\(\{ studentId, basis \}\)/);
  assert.match(decision, /Es una tarifa por hora/);
  assert.match(decision, /Es un importe fijo por clase/);
});

test("Cobros y la ficha del alumno muestran la misma pregunta con las mismas cifras (misma consulta de la base)", () => {
  assert.match(read("app/(app)/cobros/page.tsx"), /listRateBasisAlerts\(ctx\)/);
  assert.match(read("components/students/profile/profile-tab-body.tsx"), /listRateBasisAlerts\(ctx, \{ studentId: id \}\)/);
  assert.match(read("components/students/profile/cobros-tab.tsx"), /<RateBasisDecision studentId=\{studentId\}/);
  const repo = read("lib/repositories/payments.ts");
  assert.match(repo, /rpc\("hourly_charge_review", \{ p_include_undeclared: true \}\)\.eq\("student_basis", "undeclared"\)/);
});

test("la migración de la base explícita no escribe datos por sí sola: sólo define funciones y el tipo de auditoría", () => {
  const sql = read("supabase/migrations/20261201100000_rate_basis_explicit.sql");
  assert.doesNotMatch(sql, /\bdelete\s+from\b|\btruncate\b|\bdrop\s+table\b/i);
  // Todo `update public.students` / `update public.payment_charges` vive dentro del cuerpo de una función (la declaración o la reparación existente), nunca suelto en la migración.
  const outsideFunctions = sql.replace(/create or replace function[\s\S]*?\n\$\$;/g, "");
  assert.doesNotMatch(outsideFunctions, /\bupdate\s+public\.(students|payment_charges|payments|payment_allocations)\b/i);
  assert.doesNotMatch(outsideFunctions, /\binsert\s+into\s+public\.(payment_charges|payments|payment_allocations)\b/i);
  // La declaración sólo actúa sobre alumnos «sin definir» y nunca reescribe cobros con pagos.
  assert.match(sql, /if v_state = 'undeclared' then/);
  assert.match(sql, /r\.category = 'automatico_sin_pagos'/);
});
