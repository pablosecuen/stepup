# Base de la tarifa por clase explícita (01/12/2026)

Corrige de raíz por qué el arreglo del 24/11 (tarifa por hora) **no resolvía el uso real**. Complementa `docs/TARIFA_POR_HORA_20261124.md` (la regla de cálculo no cambia).

## Causa demostrada (datos reales de Production, sólo lectura)

* El arreglo del 24/11 sólo calculaba por hora si la profesora **elegía** «Tarifa por hora» en Plan de cobro. Un alumno creado antes, o que nunca abrió esa pantalla, tiene `students.billing_plan = NULL`
  (plan implícito: tipo de cobro «por clase» + `price`) y se interpretaba **siempre como importe fijo**.
* El caso informado: plan implícito, precio $ 27.500, clase de 90 minutos. La duración **no se perdía** (el registro estaba enlazado a la clase de 90 minutos del calendario), pero el cargo se creó
  en $ 27.500 con `rate_per_hour` y `billed_minutes` en NULL. La migración del 24/11 estaba aplicada (no hay desfase de versión).
* El alta de alumno nunca preguntaba si el precio era por hora o fijo. **Los datos históricos no permiten distinguirlo**; convertir todo por duración cambiaría importes fijos legítimos.
* Alcance medido (Production, 01/12/2026): 14 alumnos por clase con la base sin definir. Entre los cargos vigentes de esos alumnos sólo **un** cargo real difiere (clase de 90 min a $ 27.500 → $ 41.250
  si fuera por hora); el resto de los cargos reales duró 60 minutos (no cambia con ninguna de las dos respuestas). Hay además datos de prueba (cuentas QA).

## Regla (no cambia)

`importe = tarifa por hora × minutos facturables / 60` (centavos enteros, mitad hacia arriba): con $ 27.500/h → 60 = 27.500 · 75 = 34.375 · 90 = 41.250 · 120 = 55.000 · 135 = 61.875.
Los minutos son los reales confirmados al registrar la clase; si no, los programados (con «Extender duración» y cambios de horario ya aplicados); 60 sólo como último recurso.

## Qué se cambió

1. **La base es siempre explícita y de tres estados**: `rateBasis: "hour"` (por hora), `"class"` (importe fijo) o ausente = **sin definir** (sólo alumnos anteriores). Ningún alta ni edición puede dejarla sin definir:
   * Alta de alumno «por clase»: pregunta obligatoria «¿El precio es por hora o fijo por clase?» (`first-month-fields.tsx`, `createStudentAction`, `declare_student_rate_basis` tras la RPC de alta).
   * Plan de cobro: sin opción preseleccionada para un alumno sin definir; guardar sin elegir se rechaza (`buildPlanFromForm`); `set_student_billing_plan` guarda `'hour'` o `'class'`.
2. **No se adivina**: un alumno sin definir conserva su importe (un fijo legítimo no se convierte), **pero la diferencia aparece** donde se ve el problema y se responde **una vez**:
   * «Registrar pago» (Cobros, ficha del alumno y Registro), Cobros y la ficha muestran: «Esta clase duró 90 min y su importe es $ 27.500. Si $ 27.500 es el valor de una hora, vale $ 41.250. Si es un importe fijo por clase, queda como está.» con dos botones.
   * Sólo se pregunta si la clase **no** dura 60 minutos (con 60 las dos respuestas dan lo mismo).
   * El importe propuesto en «Registrar pago» ahora sigue al saldo real del cobro (antes quedaba congelado en el primer valor con que se montó el diálogo).
3. **`declare_student_rate_basis(student, basis)`** (base de datos): sólo alumnos sin definir, idempotente, auditada (`student_billing_audit.kind = 'rate_basis_declared'`), retroactiva para el mismo importe
   (`student_per_class_plan_on`). Si la respuesta es «por hora» corrige los cargos **automáticos sin ningún pago** de ese alumno con el mecanismo ya existente (`apply_hourly_charge_repairs`, con auditoría y reversión).
4. **Cargos ya generados** — `hourly_charge_review(p_include_undeclared boolean default false)` (sólo lectura) en **cuatro categorías**:
   `automatico_sin_pagos` (se corrige solo al declarar «por hora») · `pago_parcial` · `saldado` · `personalizado` (estos tres **nunca se reescriben**: se informan). Con `p_include_undeclared = true` muestra la diferencia
   **hipotética** de los alumnos sin definir (para decidir con datos, sin tocar nada).
5. Los pagos, los importes personalizados y la historia saldada nunca se tocan. Rebill no se modifica.

## Cómo se aplica a los datos reales (NO se ejecuta solo)

1. Migración `20261201100000_rate_basis_explicit.sql` (aditiva, idempotente; no modifica ni una fila). Rollback: `supabase/repairs/20261201100000_rate_basis_explicit_rollback.sql`. Ensayo: `rate_basis_rehearsal.cjs`.
2. Revisión previa (sólo lectura): `select * from hourly_charge_review(true)` con la sesión de la dueña.
3. Presentar alcance y diferencias concretas a la profesora; ella responde por alumno (o se decide el conjunto) y recién entonces se declara.
4. Reversión de lo corregido: `rollback_hourly_charge_repairs(array[…])` mientras el cargo siga sin pagos.

## Pruebas

`supabase/tests/postgres/hourly_rate_billing.mjs` (sección 16: configuración histórica con `billing_plan` NULL, clase de 90 min registrada sin editar, 60/75/90/120/135, extensión 60→90→120, fijo declarado, 60 min sin
diferencia, pago parcial/saldado/personalizado intactos, reversión, plan histórico, aislamiento entre cuentas, privilegios), `rate_basis_rehearsal.cjs`, `lib/payments/__tests__/rate-basis-wiring.test.ts`,
`lesson-amount.test.ts`, `plan-form.test.ts`.
