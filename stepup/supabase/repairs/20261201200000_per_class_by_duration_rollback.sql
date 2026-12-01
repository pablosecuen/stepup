-- ROLLBACK de 20261201200000_per_class_by_duration.sql (regla única por duración).
-- Vuelve las funciones reemplazadas a su definición anterior (20261124100000 / 20261201100000), quita el disparador de auditoría y las funciones nuevas. NO revierte datos: los cargos que la
-- migración recalculó se revierten ANTES, uno por dueña, con rollback_hourly_charge_repairs(uuid[]) (usa financial_repair_audit, sólo mientras el cargo siga sin pagos).
begin;

drop trigger if exists audit_per_class_recalculation on public.payment_charges;
drop function if exists public._audit_per_class_recalculation();
drop function if exists public._reconcile_automatic_per_class_charges(uuid);
drop function if exists public.hourly_charge_review();

create or replace function public.per_class_rate_basis(p_plan jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_plan is null or jsonb_typeof(p_plan) <> 'object' or p_plan->>'type' is distinct from 'per_class' then null
    when p_plan->>'rateBasis' = 'hour' then 'hour'
    when p_plan->>'rateBasis' = 'class' then 'class'
    else 'undeclared'
  end;
$$;
revoke all on function public.per_class_rate_basis(jsonb) from public, anon;
grant execute on function public.per_class_rate_basis(jsonb) to authenticated;

create or replace function public.lesson_billable_minutes(p_registration_id uuid)
returns integer
language plpgsql
stable
set search_path = ''
as $$
declare
  r public.lesson_registrations;
  v_minutes integer;
begin
  select * into r from public.lesson_registrations where id = p_registration_id and owner_id = auth.uid();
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
      from public.calendar_lessons c where c.id = r.calendar_lesson_id and c.owner_id = auth.uid();
    if v_minutes is not null and v_minutes > 0 then
      return least(1440, v_minutes);
    end if;
  end if;
  return 60;
end;
$$;
revoke all on function public.lesson_billable_minutes(uuid) from public, anon;
grant execute on function public.lesson_billable_minutes(uuid) to authenticated;

create or replace function public.student_per_class_plan_on(p_student_id uuid, p_on date)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_student public.students;
  v_now jsonb;
  v_plan jsonb;
begin
  select * into v_student from public.students where id = p_student_id and owner_id = v_owner;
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
    where a.owner_id = v_owner and a.student_id = p_student_id and a.kind = 'plan_change'
      and (a.created_at at time zone 'America/Argentina/Buenos_Aires')::date <= p_on
    order by a.created_at desc, a.id desc
    limit 1;
  if not found then
    select a.before_state into v_plan
      from public.student_billing_audit a
      where a.owner_id = v_owner and a.student_id = p_student_id and a.kind = 'plan_change'
        and (a.created_at at time zone 'America/Argentina/Buenos_Aires')::date > p_on
      order by a.created_at asc, a.id asc
      limit 1;
  end if;
  if v_plan is null or jsonb_typeof(v_plan) <> 'object' or v_plan->>'type' is distinct from 'per_class' then
    return v_now;
  end if;
  -- La declaración de la base («por hora» / «fijo») es sobre un IMPORTE: un plan histórico del mismo importe y sin base hereda la declarada hoy.
  if public.per_class_rate_basis(v_plan) = 'undeclared' and public.per_class_rate_basis(v_now) in ('hour', 'class')
     and (v_plan->>'amount')::numeric = (v_now->>'amount')::numeric then
    return v_plan || jsonb_build_object('rateBasis', v_now->>'rateBasis');
  end if;
  return v_plan;
end;
$$;
revoke all on function public.student_per_class_plan_on(uuid, date) from public, anon;
grant execute on function public.student_per_class_plan_on(uuid, date) to authenticated;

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
      v_now_hour := v_now_per_class and coalesce(v_plan_now->>'rateBasis', '') = 'hour';

      if v_frozen then
        -- Cargo ya calculado por hora: se conserva SU tarifa (nunca la vigente) y sólo cambian los minutos de ESTA clase.
        v_rate := v_existing.rate_per_hour;
        v_at_hour := true;
      else
        v_plan_at := public.student_per_class_plan_on(v_student_id, v_class_date);
        v_at_hour := v_plan_at is not null and v_plan_at->>'type' = 'per_class' and coalesce(v_plan_at->>'rateBasis', '') = 'hour';
        v_rate := case when v_plan_at is not null and v_plan_at->>'type' = 'per_class' then (v_plan_at->>'amount')::numeric else null end;
      end if;

      if v_at_hour then
        if v_has_existing and v_existing.voided_at is null and v_existing.rate_per_hour is null then
          continue; -- cargo generado ANTES de la tarifa horaria: no se reescribe solo (ver apply_hourly_charge_repairs).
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

create or replace function public.hourly_charge_review(p_include_undeclared boolean default false)
returns table (charge_id uuid, student_id uuid, saved_lesson_id uuid, due_date date, current_amount numeric, expected_amount numeric, previous_rule_amount numeric, billed_minutes integer, rate_per_hour numeric, paid_amount numeric, category text, student_basis text)
language plpgsql
stable
set search_path = ''
as $$
begin
  return query
  with candidates as (
    select c.id as cid, c.student_id as sid, c.saved_lesson_id as lid, c.due_date as ddate, c.original_amount as cur,
           (pl.plan->>'amount')::numeric as rate,
           public.per_class_rate_basis(pl.plan) as basis,
           public.lesson_billable_minutes(c.saved_lesson_id) as mins,
           r.outcome as outcome, r.counts_as_class as counts, r.late_cancellation_policy as pol, r.late_cancellation_percentage as pct
      from public.payment_charges c
      join public.students s on s.id = c.student_id and s.owner_id = auth.uid()
      join public.lesson_registrations r on r.id = c.saved_lesson_id and r.owner_id = auth.uid()
      cross join lateral (select public._plan_or_null(s.billing_plan, s.billing_type, s.price) as plan) pl
     where c.owner_id = auth.uid() and c.charge_type = 'por_clase' and c.voided_at is null and c.rate_per_hour is null
       and pl.plan is not null
       and (public.per_class_rate_basis(pl.plan) = 'hour' or (p_include_undeclared and public.per_class_rate_basis(pl.plan) = 'undeclared'))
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
              else 'personalizado' end,
         p.basis
    from priced p
   where p.cur is distinct from p.expected and p.expected > 0
   order by p.ddate, p.cid;
end;
$$;
revoke all on function public.hourly_charge_review(boolean) from public, anon;
grant execute on function public.hourly_charge_review(boolean) to authenticated;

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
  for v_row in select * from public.hourly_charge_review(false) r where r.charge_id = any (p_charge_ids) and r.category = 'automatico_sin_pagos' order by r.charge_id
  loop
    select * into v_charge from public.payment_charges where id = v_row.charge_id and owner_id = v_owner for update;
    -- Re-verifica ya con el cargo bloqueado: sigue vigente, sin tarifa congelada y SIN ninguna asignación.
    if not found or v_charge.voided_at is not null or v_charge.rate_per_hour is not null
       or exists (select 1 from public.payment_allocations a where a.charge_id = v_charge.id) then
      continue;
    end if;
    update public.payment_charges
       set original_amount = v_row.expected_amount, rate_per_hour = v_row.rate_per_hour, billed_minutes = v_row.billed_minutes
     where id = v_charge.id;
    insert into public.financial_repair_audit (owner_id, charge_id, before_state, after_state, reason)
    values (v_owner, v_charge.id, to_jsonb(v_charge), (select to_jsonb(x) from public.payment_charges x where x.id = v_charge.id), 'hourly_rate_repair');
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$$;
revoke all on function public.apply_hourly_charge_repairs(uuid[]) from public, anon;
grant execute on function public.apply_hourly_charge_repairs(uuid[]) to authenticated;

create or replace function public.declare_student_rate_basis(p_student_id uuid, p_basis text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_student public.students;
  v_current jsonb;
  v_new jsonb;
  v_state text;
  v_ids uuid[];
  v_repaired integer := 0;
  v_review integer := 0;
begin
  if v_owner is null then
    raise exception 'No hay una sesión autenticada.' using errcode = '28000';
  end if;
  if p_basis is null or p_basis not in ('hour', 'class') then
    raise exception 'Elegí si el importe es por hora o fijo por clase.' using errcode = '22023';
  end if;
  select * into v_student from public.students where id = p_student_id and owner_id = v_owner for update;
  if not found then
    raise exception 'Alumno no encontrado.' using errcode = 'P0002';
  end if;
  v_current := public.effective_student_billing_plan(v_student.billing_plan, v_student.billing_type, v_student.price);
  v_state := public.per_class_rate_basis(v_current);
  if v_state is null then
    raise exception 'Este alumno no tiene un plan por clase.' using errcode = '22023';
  end if;
  if v_state = 'undeclared' then
    v_new := v_current || jsonb_build_object('rateBasis', p_basis);
    update public.students set billing_plan = v_new where id = v_student.id and owner_id = v_owner;
    insert into public.student_billing_audit (owner_id, student_id, kind, before_state, after_state, detail)
    values (v_owner, v_student.id, 'rate_basis_declared', v_current, v_new, jsonb_build_object('basis', p_basis));
  elsif v_state <> p_basis then
    raise exception 'La base de la tarifa ya está definida. Para cambiarla usá «Plan de cobro»: el cambio rige hacia adelante y no modifica cobros ya generados.' using errcode = '22023';
  end if;

  if p_basis = 'hour' then
    select coalesce(array_agg(x.charge_id), '{}'::uuid[]) into v_ids
      from (select r.charge_id from public.hourly_charge_review(false) r
             where r.student_id = v_student.id and r.category = 'automatico_sin_pagos' order by r.charge_id limit 500) x;
    if cardinality(v_ids) > 0 then
      v_repaired := public.apply_hourly_charge_repairs(v_ids);
    end if;
  end if;
  select count(*) into v_review from public.hourly_charge_review(false) r where r.student_id = v_student.id;
  return jsonb_build_object('basis', p_basis, 'repaired', v_repaired, 'review', v_review, 'already_declared', v_state <> 'undeclared');
end;
$$;
revoke all on function public.declare_student_rate_basis(uuid, text) from public, anon;
grant execute on function public.declare_student_rate_basis(uuid, text) to authenticated;

drop function if exists public._lesson_billable_minutes(uuid, uuid);
drop function if exists public._student_per_class_plan_on(uuid, uuid, date);

commit;
