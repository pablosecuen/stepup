// Ensayo de la migración 20261201200000 (regla única por duración) sobre Postgres REAL: estado anterior (todas las migraciones previas, incluida la del mismo día) → migración → idempotencia → rollback.
//
//   NODE_PATH=%TEMP%\epg\node_modules node supabase/tests/postgres/per_class_duration_rehearsal.cjs
//
// A diferencia de las migraciones puramente aditivas, ésta CORRIGE datos: recalcula los cargos AUTOMÁTICOS sin pagos de un alumno por clase. Se comprueba que cambia exactamente esos cargos (con una fila de
// auditoría cada uno) y que no toca pagos, pagos parciales, importes personalizados, acuerdos fijos explícitos ni cargos que no son por clase.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./load.cjs");

const MIGRATION = "20261201200000_per_class_by_duration.sql";
const ROLLBACK = path.join(__dirname, "../../repairs/20261201200000_per_class_by_duration_rollback.sql");
const OWNER = "e3000000-0000-4000-8000-000000000001";
const S_IMPLICIT = "e5000000-0000-4000-8000-0000000000b1";
const S_FIXED = "e5000000-0000-4000-8000-0000000000b2";
const S_MONTHLY = "e5000000-0000-4000-8000-0000000000b3";

(async () => {
  const pg = await start({ port: 5760 + Math.floor(Math.random() * 150), upTo: "20261201100000_rate_basis_explicit.sql" });
  let checks = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); checks += 1; };
  try {
    assert.deepEqual(pg.failures, [], "las migraciones anteriores cargan");
    const q = (sql, args) => pg.admin.query(sql, args);
    const fingerprint = async () => JSON.stringify((await q("select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig, md5(replace(pg_get_functiondef(p.oid), chr(13), '')) as h from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('sync_per_class_charge','lesson_billable_minutes','_lesson_billable_minutes','student_per_class_plan_on','_student_per_class_plan_on','per_class_rate_basis','hourly_charge_review','apply_hourly_charge_repairs','declare_student_rate_basis','_reconcile_automatic_per_class_charges','_audit_per_class_recalculation') order by 1")).rows);
    const chargesOf = async () => (await q("select id, original_amount::numeric as amount, rate_per_hour, billed_minutes from public.payment_charges order by id")).rows.map((r) => `${r.id}:${Number(r.amount)}:${r.rate_per_hour}:${r.billed_minutes}`);
    const paymentsFp = async () => JSON.stringify((await q("select id, amount from public.payments order by id")).rows);

    await q("insert into auth.users(id,email) values ($1,'r3@example.test')", [OWNER]);
    const student = (id, name, type, plan) => q("insert into public.students (id, owner_id, name, modality, category, billing_type, billing_plan, date_joined, price) values ($1,$2,$3,'presencial','otro',$4,$5::jsonb,'2026-01-05',27500)", [id, OWNER, name, type, plan]);
    await student(S_IMPLICIT, "Implícito", "por_clase", null);
    await student(S_FIXED, "Fijo", "por_clase", JSON.stringify({ type: "per_class", amount: 27500, rateBasis: "class" }));
    await student(S_MONTHLY, "Mensual", "mensual", null);
    const reg = async (n, minutes) => {
      const id = `e7000000-0000-4000-8000-0000000000${n}`;
      const startAt = new Date(Date.UTC(2026, 10, 10 + n, 15, 0, 0));
      await q("insert into public.lesson_registrations (id, owner_id, status, scheduled_start_at, scheduled_end_at) values ($1,$2,'completed',$3,$4)", [id, OWNER, startAt.toISOString(), new Date(startAt.getTime() + minutes * 60000).toISOString()]);
      return id;
    };
    const chargeRow = async (n, student, regId, amount) => {
      const id = `ed000000-0000-4000-8000-0000000000${n}`;
      await q("insert into public.payment_charges (id, owner_id, student_id, charge_type, original_amount, due_date, saved_lesson_id) values ($1,$2,$3,'por_clase',$4,'2026-11-10',$5)", [id, OWNER, student, amount, regId]);
      return id;
    };
    const cAuto = await chargeRow("01", S_IMPLICIT, await reg("01", 90), 27500);
    const cPartial = await chargeRow("02", S_IMPLICIT, await reg("02", 90), 27500);
    const cCustom = await chargeRow("03", S_IMPLICIT, await reg("03", 90), 30000);
    const cSixty = await chargeRow("04", S_IMPLICIT, await reg("04", 60), 27500);
    const cFixed = await chargeRow("05", S_FIXED, await reg("05", 120), 27500);
    await q("insert into public.payments (id, owner_id, student_id, amount, method, paid_at) values ('e9000000-0000-4000-8000-0000000000b1',$1,$2,10000,'efectivo',current_date)", [OWNER, S_IMPLICIT]);
    await q("insert into public.payment_allocations (owner_id, payment_id, charge_id, student_id, amount) values ($1,'e9000000-0000-4000-8000-0000000000b1',$2,$3,10000)", [OWNER, cPartial, S_IMPLICIT]);

    const beforeFp = await fingerprint();
    const beforeCharges = await chargesOf();
    const beforePayments = await paymentsFp();

    const sql = fs.readFileSync(path.join(__dirname, "../../migrations", MIGRATION), "utf8");
    await q(sql);
    const afterFp = await fingerprint();
    ok(afterFp !== beforeFp, "la migración cambia la huella de las funciones");
    const amount = async (id) => Number((await q("select original_amount from public.payment_charges where id=$1", [id])).rows[0].original_amount);
    ok((await amount(cAuto)) === 41250, "el cargo automático sin pagos de 90 min pasa a 41.250 (27.500 × 90 / 60)");
    ok((await amount(cPartial)) === 27500, "con pago parcial: intacto");
    ok((await amount(cCustom)) === 30000, "importe personalizado: intacto");
    ok((await amount(cSixty)) === 27500, "60 min: sin cambio");
    ok((await amount(cFixed)) === 27500, "acuerdo fijo explícito: intacto");
    ok((await paymentsFp()) === beforePayments, "ningún pago cambia");
    const audit = (await q("select reason, (before_state->>'original_amount')::numeric as b, (after_state->>'original_amount')::numeric as a from public.financial_repair_audit where charge_id=$1", [cAuto])).rows;
    ok(audit.length === 1 && audit[0].reason === "hourly_rate_repair" && Number(audit[0].b) === 27500 && Number(audit[0].a) === 41250, "queda una fila de auditoría con el importe anterior y el nuevo");
    const changed = (await chargesOf()).filter((row, i) => row !== beforeCharges[i]);
    ok(changed.length === 1, "cambió exactamente un cargo");

    const afterCharges = await chargesOf();
    await q(sql); // idempotencia
    ok((await fingerprint()) === afterFp, "idempotente: la huella no cambia al repetirla");
    ok(JSON.stringify(await chargesOf()) === JSON.stringify(afterCharges), "y los cargos tampoco");
    ok(Number((await q("select count(*) from public.financial_repair_audit where charge_id=$1", [cAuto])).rows[0].count) === 1, "sin auditoría duplicada");

    await q("update public.payment_charges set original_amount = 27500, rate_per_hour = null, billed_minutes = null where id=$1", [cAuto]); // la reversión de datos se hace con rollback_hourly_charge_repairs; aquí se simula para ensayar el script de funciones
    await q(fs.readFileSync(ROLLBACK, "utf8"));
    ok((await fingerprint()) === beforeFp, "rollback: la huella de las funciones vuelve EXACTAMENTE al estado anterior");
    await q(sql);
    ok((await fingerprint()) === afterFp, "re-aplicable después del rollback");
    console.log(`${checks} comprobaciones del ensayo de la migración correctas`);
  } finally {
    await pg.stop();
  }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
