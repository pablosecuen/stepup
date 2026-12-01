// Ensayo de la migración 20261201100000 (base de la tarifa por clase explícita) sobre Postgres REAL: estado anterior (todas las migraciones previas) → migración → idempotencia → rollback → mismo estado.
//
//   NODE_PATH=%TEMP%\epg\node_modules node supabase/tests/postgres/rate_basis_rehearsal.cjs
//
// Huella = md5 de la definición (sin retornos de carro) de cada función afectada y presencia de las nuevas. Además: la migración no modifica NI UNA fila (alumnos, cargos, pagos, auditoría), un alumno
// «sin definir» sigue «sin definir», y el rollback devuelve exactamente las funciones anteriores sin tocar datos.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./load.cjs");

const MIGRATION = "20261201100000_rate_basis_explicit.sql";
const ROLLBACK = path.join(__dirname, "../../repairs/20261201100000_rate_basis_explicit_rollback.sql");
const OWNER = "e2000000-0000-4000-8000-000000000001";
const STUDENT = "e5000000-0000-4000-8000-0000000000a1";

(async () => {
  const pg = await start({ port: 5760 + Math.floor(Math.random() * 150), upTo: "20261126100000_billing_trial_and_hard_block.sql" });
  let checks = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); checks += 1; };
  try {
    assert.deepEqual(pg.failures, [], "las migraciones anteriores cargan");
    const fingerprint = async () => {
      const funcs = (await pg.admin.query("select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig, md5(replace(pg_get_functiondef(p.oid), chr(13), '')) as h from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('student_per_class_plan_on','set_student_billing_plan','hourly_charge_review','apply_hourly_charge_repairs','declare_student_rate_basis','per_class_rate_basis','_plan_or_null','rollback_hourly_charge_repairs') order by 1")).rows;
      return JSON.stringify(funcs);
    };
    const rowsFingerprint = async () => JSON.stringify({
      students: (await pg.admin.query("select id, billing_plan, billing_type, price from public.students order by id")).rows,
      charges: (await pg.admin.query("select id, original_amount, rate_per_hour, billed_minutes, voided_at from public.payment_charges order by id")).rows,
      payments: (await pg.admin.query("select id, amount from public.payments order by id")).rows,
      audit: (await pg.admin.query("select id, kind from public.student_billing_audit order by id")).rows,
      repairs: (await pg.admin.query("select id, reason from public.financial_repair_audit order by id")).rows,
    });

    // Datos previos: un alumno por clase SIN base declarada (plan implícito), una clase de 90 minutos y su cargo de 27.500.
    await pg.admin.query("insert into auth.users(id,email) values ($1,'r2@example.test')", [OWNER]);
    await pg.admin.query("insert into public.students (id, owner_id, name, modality, category, billing_type, date_joined, price) values ($2,$1,'Ensayo','presencial','otro','por_clase','2026-01-05',27500)", [OWNER, STUDENT]);
    await pg.admin.query("insert into public.lesson_registrations (id, owner_id, status, scheduled_start_at, scheduled_end_at) values ('e7000000-0000-4000-8000-0000000000a1',$1,'completed','2026-11-10T15:00:00Z','2026-11-10T16:30:00Z')", [OWNER]);
    await pg.admin.query("insert into public.payment_charges (id, owner_id, student_id, charge_type, original_amount, due_date, saved_lesson_id) values ('ed000000-0000-4000-8000-0000000000a1',$1,$2,'por_clase',27500,'2026-11-10','e7000000-0000-4000-8000-0000000000a1')", [OWNER, STUDENT]);

    const beforeFp = await fingerprint();
    const beforeRows = await rowsFingerprint();
    ok(!beforeFp.includes("declare_student_rate_basis"), "antes: sin la declaración de la base");

    const sql = fs.readFileSync(path.join(__dirname, "../../migrations", MIGRATION), "utf8");
    await pg.admin.query(sql);
    const afterFp = await fingerprint();
    ok(afterFp !== beforeFp, "la migración cambia la huella de las funciones");
    ok(afterFp.includes("declare_student_rate_basis") && afterFp.includes("per_class_rate_basis"), "agrega las funciones nuevas");
    ok((await rowsFingerprint()) === beforeRows, "no modifica ni una fila existente (alumno, cargo, pago, auditoría)");
    ok((await pg.admin.query("select billing_plan from public.students where id=$1", [STUDENT])).rows[0].billing_plan === null, "el alumno sin base declarada sigue sin plan explícito (no se adivina)");
    ok(Number((await pg.admin.query("select original_amount from public.payment_charges where id='ed000000-0000-4000-8000-0000000000a1'")).rows[0].original_amount) === 27500, "y su cargo conserva 27.500 hasta que la profesora responda");

    await pg.admin.query(sql); // idempotencia
    ok((await fingerprint()) === afterFp, "idempotente: la huella no cambia al repetirla");
    ok((await rowsFingerprint()) === beforeRows, "y las filas tampoco");

    await pg.admin.query(fs.readFileSync(ROLLBACK, "utf8"));
    ok((await fingerprint()) === beforeFp, "rollback: la huella vuelve EXACTAMENTE al estado anterior");
    ok((await rowsFingerprint()) === beforeRows, "y los datos siguen intactos");
    await pg.admin.query(sql);
    ok((await fingerprint()) === afterFp, "re-aplicable después del rollback");

    console.log(`${checks} comprobaciones del ensayo de la migración correctas`);
  } finally {
    await pg.stop();
  }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
