import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

// Regla única (01/12/2026): la tarifa por clase es la de 60 minutos y el total sale de la duración, sin preguntas ni configuración.
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("no hay ninguna pregunta «por hora o fijo» ni selección obligatoria en el alta, el diálogo de pago, Cobros ni la ficha", () => {
  assert.equal(existsSync(new URL("../../../components/payments/rate-basis-decision.tsx", import.meta.url)), false);
  for (const file of ["components/students/first-month-fields.tsx", "components/payments/charge-actions.tsx", "components/payments/collections-view.tsx", "components/students/profile/cobros-tab.tsx", "app/(app)/cobros/page.tsx", "lib/actions/students.ts", "lib/actions/payments.ts"]) {
    assert.doesNotMatch(read(file), /RateBasisDecision|declareRateBasis|getRateBasisAlert|listRateBasisAlerts|name="rateBasis"|Falta definir/, file);
  }
});

test("el importe de una clase sale de la duración en todas las vías: el registro usa la regla y la base la repite (sync, edición y corrección)", () => {
  assert.match(read("lib/actions/lesson-registrations.ts"), /rateBasis: plan\.rateBasis === "class" \? "class" : "hour"/);
  const sql = read("supabase/migrations/20261201200000_per_class_by_duration.sql");
  assert.match(sql, /when p_plan->>'rateBasis' = 'class' then 'class'\s+else 'hour'/, "sólo un acuerdo fijo explícito conserva el importe");
  assert.match(sql, /v_at_hour := public\.per_class_rate_basis\(v_plan_at\) = 'hour';/);
  assert.match(sql, /drop function if exists public\.declare_student_rate_basis\(uuid, text\);/);
  assert.match(sql, /create trigger audit_per_class_recalculation/, "toda corrección queda auditada");
});

test("la corrección masiva sólo toca cargos automáticos sin ninguna asignación de pago y no es invocable por una usuaria", () => {
  const sql = read("supabase/migrations/20261201200000_per_class_by_duration.sql");
  const body = sql.slice(sql.indexOf("create or replace function public._reconcile_automatic_per_class_charges"));
  assert.match(body, /exists \(select 1 from public\.payment_allocations a where a\.charge_id = v_charge\.id\)/);
  assert.match(body, /importe personalizado: no se toca/);
  assert.match(body, /revoke all on function public\._reconcile_automatic_per_class_charges\(uuid\) from public, anon, authenticated;/);
  assert.doesNotMatch(sql, /\bdelete\s+from\b|\btruncate\b|update public\.(payments|payment_allocations)\b/i);
});
