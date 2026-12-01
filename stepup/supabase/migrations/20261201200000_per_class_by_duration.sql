-- Clases sueltas: el importe SIEMPRE sale de la duración (01/12/2026).
--
-- REGLA (decisión de producto): en una clase suelta la tarifa cargada corresponde a 60 minutos y el total es  tarifa × minutos / 60  (27.500 por 60 min → 90 min = 41.250).
-- Aplica automáticamente a TODO alumno «por clase», incluidos los históricos con plan NULL (plan implícito: tipo de cobro «por clase» + precio). NO hay que configurar nada ni responder ninguna pregunta.
-- La única excepción es un acuerdo EXPLÍCITO de importe fijo (`rateBasis: "class"` en el plan, opcional en «Plan de cobro»). Mensualidades, paquetes y cuotas de entrenamiento no pasan por esta regla.
--
-- CAUSA GENERAL del problema anterior: la base de la tarifa «por hora» era opt-in (había que elegirla) y luego una pregunta obligatoria; un plan sin ese dato se trataba como importe fijo.
-- La publicación del mismo día (20261201100000) introdujo esa pregunta; ESTA migración la reemplaza por la regla única.
--
-- QUÉ HACE (idempotente; los pagos y los importes personalizados NUNCA se tocan):
--  1) per_class_rate_basis: 'class' sólo si el acuerdo fijo es explícito; todo otro plan «por clase» (incluido el implícito) se calcula por duración.
--  2) Versiones con dueña explícita de lesson_billable_minutes y student_per_class_plan_on (para poder aplicar la misma regla en una corrección de toda la base); las públicas las envuelven.
--  3) sync_per_class_charge (reemplazo): la base calcula SIEMPRE por duración para esos alumnos y además recalcula un cargo AUTOMÁTICO anterior a la regla (importe = tarifa × resultado, sin ninguna asignación de pago).
--  4) Auditoría: un disparador registra en financial_repair_audit cada recálculo de un cargo (anterior → nuevo) — una sola vía para la corrección de toda la base, el sync y «Editar clase registrada».
--  5) hourly_charge_review(): revisión de sólo lectura en cuatro categorías; apply/rollback sin cambios de contrato.
--  6) Retira la pregunta (declare_student_rate_basis) y la corrección masiva única de cargos automáticos pendientes sin pagos.
begin;

-- 1) Regla de base de la tarifa.
create or replace function public.per_class_rate_basis(p_plan jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_plan is null or jsonb_typeof(p_plan) <> 'object' or p_plan->>'type' is distinct from 'per_class' then null
    when p_plan->>'rateBasis' = 'class' then 'class'
    else 'hour'
  end;
$$;
revoke all on function public.per_class_rate_basis(jsonb) from public, anon;
grant execute on function public.per_class_rate_basis(jsonb) to authenticated;

-- 2) Duración facturable y plan vigente a una fecha, con dueña explícita (el invocador sigue limitado por RLS).
create or replace function public._lesson_billable_minutes(p_registration_id uuid, p_owner uuid)
returns integer
language plpgsql
stable
set search_path = ''
as $$
declare
  r public.lesson_registrations;
  v_minutes integer;
begin
  select * into r from public.lesson_registrations where id = p_registration_id and owner_id = p_owner;
  if not found then
    return 60;
  end if;
  if r.actual_started_at is not null and r.actual_ended_at is not null then
    v_minutes := round(extract(epoch from (r.actual_ended_at - r.actual_started_at)) / 60)::integer;
    if v_minutes > 0 then
      return least(1440, v_minutes);
    end if;
  end if;
  if r.scheduled_start_at is not null and r.scheduled_end_at is not null then
    v_minutes := round(extract(epoch from (r.scheduled_end_at - r.scheduled_start_at)) / 60)::integer;
    return case when v_minutes > 0 then least(1440, v_minutes) else 60 end;
  end if;
  if r.calendar_lesson_id is not null then
    select round(extract(epoch from (c.end_at - c.start_at)) / 60)::integer into v_minutes
      from public.calendar_lessons c where c.id = r.calendar_lesson_id and c.owner_id = p_owner;
    if v_minutes is not null and v_minutes > 0 then
      return least(1440, v_minutes);
    end if;
  end if;
  return 60;
end;
$$;
revoke all on function public._lesson_billable_minutes(uuid, uuid) from public, anon, authenticated;

create or replace function public.lesson_billable_minutes(p_registration_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$ select public._lesson_billable_minutes(p_registration_id, auth.uid()); $$;
revoke all on function public.lesson_billable_minutes(uuid) from public, anon;
grant execute on function public.lesson_billable_minutes(uuid) to authenticated;

create or replace function public._student_per_class_plan_on(p_owner uuid, p_student_id uuid, p_on date)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_student public.students;
  v_now jsonb;
  v_plan jsonb;
begin
  select * into v_student from public.students where id = p_student_id and owner_id = p_owner;
  if not found then
    return null;
  end if;
  begin
    v_now := public.effective_student_billing_plan(v_student.billing_plan, v_student.billing_type, v_student.price);
  exception when others then
    return null;
  end;
  select a.after_state into v_plan
    from public.student_billing_audit a
    where a.owner_id = p_owner and a.student_id = p_student_id and a.kind = 'plan_change'
      and (a.created_at at time zone 'America/Argentina/Buenos_Aires')::date <= p_on
    order by a.created_at desc, a.id desc
    limit 1;
  if not found then
    select a.before_state into v_plan
      from public.student_billing_audit a
      where a.owner_id = p_owner and a.student_id = p_student_id and a.kind = 'plan_change'
        and (a.created_at at time zone 'America/Argentina/Buenos_Aires')::date > p_on
      order by a.created_at asc, a.id asc
      limit 1;
  end if;
  if v_plan is null or jsonb_typeof(v_plan) <> 'object' or v_plan->>'type' is distinct from 'per_class' then
    return v_now;
  end if;
  return v_plan;
end;
$$;
revoke all on function public._student_per_class_plan_on(uuid, uuid, date) from public, anon, authenticated;

create or replace function public.student_per_class_plan_on(p_student_id uuid, p_on date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$ select public._student_per_class_plan_on(auth.uid(), p_student_id, p_on); $$;
revoke all on function public.student_per_class_plan_on(uuid, date) from public, anon;
grant execute on function public.student_per_class_plan_on(uuid, date) to authenticated;

-- 4) Auditoría única de recálculos de importe de un cargo por clase.
create or replace function public._audit_per_class_recalculation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.charge_type = 'por_clase' and new.original_amount is distinct from old.original_amount and new.rate_per_hour is not null then
    insert into public.financial_repair_audit (owner_id, charge_id, before_state, after_state, reason)
    values (new.owner_id, new.id, to_jsonb(old), to_jsonb(new),
            case when old.rate_per_hour is null then 'hourly_rate_repair' else 'duration_recalculation' end);
  end if;
  return new;
end;
$$;
revoke all on function public._audit_per_class_recalculation() from public, anon, authenticated;
drop trigger if exists audit_per_class_recalculation on public.payment_charges;
create trigger audit_per_class_recalculation
  after update of original_amount, rate_per_hour, billed_minutes on public.payment_charges
  for each row execute function public._audit_per_class_recalculation();

-- 3) sync_per_class_charge — mismo contrato; la base calcula por duración para todo alumno «por clase» sin acuerdo fijo explícito.
create or replace function public.sync_per_class_charge(p_lesson_registration_id uuid, p_participants jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_reg public.lesson_registrations;
  v_start timestamptz;
  v_due_date date;
  v_class_date date;
  v_minutes integer;
  v_participant jsonb;
  v_student_id uuid;
  v_student public.students;
  v_amount numeric(12, 2);
  v_plan_now jsonb;
  v_plan_at jsonb;
  v_now_per_class boolean;
  v_now_hour boolean;
  v_at_hour boolean;
  v_changed boolean;
  v_frozen boolean;
  v_rate numeric(12, 2);
  v_rate_store numeric(12, 2);
  v_minutes_store integer;
  v_existing public.payment_charges;
  v_has_existing boolean;
  v_has_payments boolean;
  v_affected integer := 0;
  v_row_count integer;
begin
  if v_owner is null then
    raise exception 'No hay una sesión autenticada.' using errcode = '28000';
  end if;

  select * into v_reg from public.lesson_registrations where id = p_lesson_registration_id and owner_id = v_owner;
  if not found then
    raise exception 'El registro no existe o no te pertenece.' using errcode = 'P0002';
  end if;
  v_start := coalesce(v_reg.actual_started_at, v_reg.scheduled_start_at);
  v_due_date := coalesce(v_start::date, current_date);
  v_class_date := (coalesce(v_start, now()) at time zone 'America/Argentina/Buenos_Aires')::date;
  v_minutes := public.lesson_billable_minutes(p_lesson_registration_id);

  for v_participant in select * from jsonb_array_elements(coalesce(nullif(p_participants, 'null'::jsonb), '[]'::jsonb))
  loop
    v_student_id := nullif(v_participant->>'student_id', '')::uuid;
    v_amount := nullif(v_participant->>'amount', '')::numeric;
    select * into v_student from public.students where id = v_student_id and owner_id = v_owner;
    if v_student_id is null or not found then
      continue;
    end if;

    -- Bloquea el cargo existente ANTES de decidir: serializa contra register_payment/void_charge (mismo cargo = mismo lock).
    select * into v_existing from public.payment_charges
      where owner_id = v_owner and student_id = v_student_id and saved_lesson_id = p_lesson_registration_id and charge_type = 'por_clase'
      for update;
    v_has_existing := found;
    v_frozen := v_has_existing and v_existing.voided_at is null and v_existing.rate_per_hour is not null;
    v_rate_store := null;
    v_minutes_store := null;

    if v_amount is not null and v_amount > 0 then
      begin
        v_plan_now := public.effective_student_billing_plan(v_student.billing_plan, v_student.billing_type, v_student.price);
      exception when others then
        v_plan_now := null;
      end;
      v_now_per_class := v_plan_now is not null and v_plan_now->>'type' = 'per_class';
      v_now_hour := v_now_per_class and public.per_class_rate_basis(v_plan_now) = 'hour';

      if v_frozen then
        -- Cargo ya calculado por hora: se conserva SU tarifa (nunca la vigente) y sólo cambian los minutos de ESTA clase.
        v_rate := v_existing.rate_per_hour;
        v_at_hour := true;
      else
        v_plan_at := public.student_per_class_plan_on(v_student_id, v_class_date);
        v_at_hour := public.per_class_rate_basis(v_plan_at) = 'hour';
        v_rate := case when v_plan_at is not null and v_plan_at->>'type' = 'per_class' then (v_plan_at->>'amount')::numeric else null end;
      end if;

      if v_at_hour then
        if v_has_existing and v_existing.voided_at is null and v_existing.rate_per_hour is null then
          -- Cargo anterior a la regla por duración: sólo se recalcula si es AUTOMÁTICO (importe = tarifa × resultado de la clase) y no tiene NINGUNA asignación de pago. Un importe personalizado o con pagos no se toca.
          if exists (select 1 from public.payment_allocations pa where pa.charge_id = v_existing.id)
             or v_existing.original_amount is distinct from public.lesson_billed_amount(v_rate, v_reg.outcome, v_reg.counts_as_class, v_reg.late_cancellation_policy, v_reg.late_cancellation_percentage) then
            continue;
          end if;
        end if;
        v_rate_store := v_rate;
        v_minutes_store := v_minutes;
        v_amount := public.lesson_billed_amount(public.lesson_hourly_amount(v_rate, v_minutes), v_reg.outcome, v_reg.counts_as_class, v_reg.late_cancellation_policy, v_reg.late_cancellation_percentage);
      elsif v_now_per_class and v_plan_at is not null and v_plan_at->>'type' = 'per_class' then
        -- Importe fijo: se confía en el cálculo del servidor de aplicación salvo que la tarifa haya cambiado DESPUÉS de la fecha de la clase (entonces rige la de esa fecha).
        v_changed := (v_plan_at->>'amount')::numeric is distinct from (v_plan_now->>'amount')::numeric or v_now_hour;
        if v_changed then
          v_amount := public.lesson_billed_amount((v_plan_at->>'amount')::numeric, v_reg.outcome, v_reg.counts_as_class, v_reg.late_cancellation_policy, v_reg.late_cancellation_percentage);
        end if;
      end if;
    end if;

    if v_amount is null or v_amount <= 0 then
      -- Ya no corresponde cobro (ej. se corrigió a «cancelada sin cobro»). Sólo retira un cobro TODAVÍA sin pagos — nunca borra historial financiero real.
      if v_has_existing and v_existing.voided_at is null then
        select exists (
          select 1 from public.payment_allocations pa
          join public.payments p on p.id = pa.payment_id
          where pa.charge_id = v_existing.id and p.voided_at is null
        ) into v_has_payments;
        if not v_has_payments then
          update public.payment_charges
            set voided_at = now(), void_reason = 'Corrección automática: la clase ya no genera cobro.'
            where id = v_existing.id;
          v_affected := v_affected + 1;
        end if;
      end if;
      continue;
    end if;

    insert into public.payment_charges (owner_id, student_id, charge_type, original_amount, due_date, saved_lesson_id, rate_per_hour, billed_minutes)
    values (v_owner, v_student_id, 'por_clase', v_amount, v_due_date, p_lesson_registration_id, v_rate_store, v_minutes_store)
    on conflict (student_id, saved_lesson_id) where charge_type = 'por_clase' do update
      set original_amount = excluded.original_amount,
          rate_per_hour = excluded.rate_per_hour,
          billed_minutes = excluded.billed_minutes
      where public.payment_charges.voided_at is null
        and not exists (
          select 1 from public.payment_allocations pa
          join public.payments p on p.id = pa.payment_id
          where pa.charge_id = public.payment_charges.id and p.voided_at is null
        );
    get diagnostics v_row_count = row_count;
    v_affected := v_affected + v_row_count;
  end loop;

  return v_affected;
end;
$$;
revoke all on function public.sync_per_class_charge(uuid, jsonb) from public;
grant execute on function public.sync_per_class_charge(uuid, jsonb) to authenticated;
revoke execute on function public.sync_per_class_charge(uuid, jsonb) from anon;

-- 5) Revisión (sólo lectura) en cuatro categorías de los cargos por clase anteriores a la regla (sin tarifa congelada) de alumnos calculados por duración, con diferencia.
--      automatico_sin_pagos : sin ninguna asignación y con el importe que daba la regla anterior (tarifa × resultado de la clase) → se recalcula.
--      pago_parcial / saldado : tienen pagos → nunca se reescriben.   personalizado : importe distinto del automático → nunca se reescribe.
drop function if exists public.hourly_charge_review(boolean);
drop function if exists public.hourly_charge_review();
create or replace function public.hourly_charge_review()
returns table (charge_id uuid, student_id uuid, saved_lesson_id uuid, due_date date, current_amount numeric, expected_amount numeric, previous_rule_amount numeric, billed_minutes integer, rate_per_hour numeric, paid_amount numeric, category text)
language plpgsql
stable
set search_path = ''
as $$
begin
  return query
  with candidates as (
    select c.id as cid, c.student_id as sid, c.saved_lesson_id as lid, c.due_date as ddate, c.original_amount as cur,
           (pl.plan->>'amount')::numeric as rate,
           public.lesson_billable_minutes(c.saved_lesson_id) as mins,
           r.outcome as outcome, r.counts_as_class as counts, r.late_cancellation_policy as pol, r.late_cancellation_percentage as pct
      from public.payment_charges c
      join public.lesson_registrations r on r.id = c.saved_lesson_id and r.owner_id = auth.uid()
      cross join lateral (select public.student_per_class_plan_on(c.student_id, (coalesce(r.actual_started_at, r.scheduled_start_at, c.created_at) at time zone 'America/Argentina/Buenos_Aires')::date) as plan) pl
     where c.owner_id = auth.uid() and c.charge_type = 'por_clase' and c.voided_at is null and c.rate_per_hour is null
       and public.per_class_rate_basis(pl.plan) = 'hour'
  ), priced as (
    select k.*,
           public.lesson_billed_amount(public.lesson_hourly_amount(k.rate, k.mins), k.outcome, k.counts, k.pol, k.pct) as expected,
           public.lesson_billed_amount(k.rate, k.outcome, k.counts, k.pol, k.pct) as previous_rule,
           coalesce((select sum(a.amount) from public.payment_allocations a join public.payments p on p.id = a.payment_id where a.charge_id = k.cid and p.voided_at is null), 0) as paid,
           exists (select 1 from public.payment_allocations a where a.charge_id = k.cid) as has_alloc
      from candidates k
  )
  select p.cid, p.sid, p.lid, p.ddate, p.cur, p.expected, p.previous_rule, p.mins, p.rate, p.paid,
         case when p.has_alloc then (case when p.paid >= p.cur then 'saldado' else 'pago_parcial' end)
              when p.cur = p.previous_rule then 'automatico_sin_pagos'
              else 'personalizado' end
    from priced p
   where p.cur is distinct from p.expected and p.expected > 0
   order by p.ddate, p.cid;
end;
$$;
revoke all on function public.hourly_charge_review() from public, anon;
grant execute on function public.hourly_charge_review() to authenticated;

-- apply_hourly_charge_repairs: mismo contrato; la auditoría la escribe el disparador (una sola vía).
create or replace function public.apply_hourly_charge_repairs(p_charge_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_row record;
  v_charge public.payment_charges;
  v_total integer := 0;
begin
  if v_owner is null then
    raise exception 'No hay una sesión autenticada.' using errcode = '28000';
  end if;
  if p_charge_ids is null or cardinality(p_charge_ids) = 0 or cardinality(p_charge_ids) > 500 then
    raise exception 'Elegí entre 1 y 500 cargos para corregir.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_owner::text || ':hourly-charge-repair', 0));
  for v_row in select * from public.hourly_charge_review() r where r.charge_id = any (p_charge_ids) and r.category = 'automatico_sin_pagos' order by r.charge_id
  loop
    select * into v_charge from public.payment_charges where id = v_row.charge_id and owner_id = v_owner for update;
    if not found or v_charge.voided_at is not null or v_charge.rate_per_hour is not null
       or exists (select 1 from public.payment_allocations a where a.charge_id = v_charge.id) then
      continue;
    end if;
    update public.payment_charges
       set original_amount = v_row.expected_amount, rate_per_hour = v_row.rate_per_hour, billed_minutes = v_row.billed_minutes
     where id = v_charge.id;
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$$;
revoke all on function public.apply_hourly_charge_repairs(uuid[]) from public, anon;
grant execute on function public.apply_hourly_charge_repairs(uuid[]) to authenticated;

-- 6) Se retira la pregunta «¿por hora o fijo?» (publicada por error de producto el mismo día; ninguna cuenta la había respondido).
drop function if exists public.declare_student_rate_basis(uuid, text);

-- Corrección de TODA la base (o de una dueña): recalcula los cargos AUTOMÁTICOS sin ninguna asignación de pago, con la tarifa vigente en la fecha de cada clase y su duración confirmada.
-- Nunca toca pagos, cargos con pagos, importes personalizados, ni alumnos con importe fijo explícito. Idempotente (un cargo recalculado ya lleva su tarifa congelada). La auditoría la escribe el disparador.
create or replace function public._reconcile_automatic_per_class_charges(p_owner uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_reg public.lesson_registrations;
  v_charge public.payment_charges;
  v_plan jsonb;
  v_rate numeric;
  v_minutes integer;
  v_new numeric;
  v_total integer := 0;
begin
  for v_row in
    select c.id as cid, c.owner_id as oid, c.student_id as sid, c.saved_lesson_id as lid
      from public.payment_charges c
     where c.charge_type = 'por_clase' and c.voided_at is null and c.rate_per_hour is null and c.saved_lesson_id is not null
       and (p_owner is null or c.owner_id = p_owner)
     order by c.id
  loop
    select * into v_reg from public.lesson_registrations where id = v_row.lid and owner_id = v_row.oid;
    if not found then
      continue;
    end if;
    v_plan := public._student_per_class_plan_on(v_row.oid, v_row.sid, (coalesce(v_reg.actual_started_at, v_reg.scheduled_start_at, now()) at time zone 'America/Argentina/Buenos_Aires')::date);
    if public.per_class_rate_basis(v_plan) is distinct from 'hour' then
      continue;
    end if;
    v_rate := (v_plan->>'amount')::numeric;
    select * into v_charge from public.payment_charges where id = v_row.cid for update;
    if v_charge.voided_at is not null or v_charge.rate_per_hour is not null
       or exists (select 1 from public.payment_allocations a where a.charge_id = v_charge.id) then
      continue;
    end if;
    if v_charge.original_amount is distinct from public.lesson_billed_amount(v_rate, v_reg.outcome, v_reg.counts_as_class, v_reg.late_cancellation_policy, v_reg.late_cancellation_percentage) then
      continue; -- importe personalizado: no se toca
    end if;
    v_minutes := public._lesson_billable_minutes(v_row.lid, v_row.oid);
    v_new := public.lesson_billed_amount(public.lesson_hourly_amount(v_rate, v_minutes), v_reg.outcome, v_reg.counts_as_class, v_reg.late_cancellation_policy, v_reg.late_cancellation_percentage);
    if v_new is null or v_new <= 0 or v_new = v_charge.original_amount then
      continue;
    end if;
    update public.payment_charges set original_amount = v_new, rate_per_hour = v_rate, billed_minutes = v_minutes where id = v_charge.id;
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$$;
revoke all on function public._reconcile_automatic_per_class_charges(uuid) from public, anon, authenticated;

select public._reconcile_automatic_per_class_charges(null);

commit;
