-- Base de la tarifa por clase EXPLÍCITA + revisión de cobros por duración (01/12/2026).
--
-- CAUSA DEMOSTRADA (datos reales de Production, sólo lectura): la corrección del 24/11 (tarifa por hora) exigía que la profesora ELIGIERA «tarifa por hora» en Plan de cobro. Un alumno creado antes —o sin haber
-- abierto esa pantalla— tiene `billing_plan` NULL (plan implícito: tipo de cobro «por clase» + precio) y se interpretaba SIEMPRE como importe fijo: una clase de 90 minutos con $ 27.500 generaba $ 27.500 aunque
-- esa cifra fuera el valor de una hora. El formulario de alta nunca preguntaba si el precio era por hora o fijo, así que el sistema NO PUEDE saberlo de los datos históricos: no se asume (convertir todo por duración
-- cambiaría importes fijos legítimos).
--
-- QUÉ HACE (todo ADITIVO e idempotente; ningún plan, cargo ni pago existente cambia por correr esta migración):
--  1) La base de la tarifa por clase pasa a ser TRIESTADO y explícito: 'hour' (por hora), 'class' (importe fijo) o «sin definir» (alumnos anteriores). Ningún alta ni edición nueva puede quedar «sin definir».
--  2) declare_student_rate_basis — la profesora responde UNA pregunta («¿el importe es por hora o fijo por clase?») en el lugar donde aparece la diferencia. Es retroactiva y sólo sobre alumnos «sin definir»:
--     guarda la base, deja una fila de auditoría ('rate_basis_declared') y, si es por hora, corrige los cargos AUTOMÁTICOS SIN NINGÚN PAGO de ese alumno con el mecanismo ya existente (con auditoría y reversión).
--     Cargos con pagos (parciales o saldados) o con importe personalizado NUNCA se reescriben: quedan informados.
--  3) hourly_charge_review(p_include_undeclared) — revisión de sólo lectura en CUATRO categorías (automatico_sin_pagos / pago_parcial / saldado / personalizado); con p_include_undeclared = true también
--     muestra la diferencia que HABRÍA si los alumnos «sin definir» fueran por hora (para decidir con datos, sin tocar nada).
--  4) student_per_class_plan_on hereda la base declarada para el mismo importe (la declaración es retroactiva para ese importe).
--  5) set_student_billing_plan guarda 'hour' o 'class' explícitos.
begin;

-- 0) Auditoría: tipo nuevo.
do $$
declare
  v_name text;
begin
  select c.conname into v_name
    from pg_constraint c
    where c.conrelid = 'public.student_billing_audit'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%plan_change%';
  if v_name is not null then
    execute format('alter table public.student_billing_audit drop constraint %I', v_name);
  end if;
  alter table public.student_billing_audit
    add constraint student_billing_audit_kind_check
    check (kind in ('plan_change', 'monthly_amount_change', 'initial_month_situation', 'monthly_billing_resume', 'rate_basis_declared'));
end
$$;

-- 1) Utilidades puras.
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

create or replace function public._plan_or_null(p_plan jsonb, p_type text, p_price numeric)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
begin
  return public.effective_student_billing_plan(p_plan, p_type, p_price);
exception when others then
  return null;
end;
$$;
revoke all on function public._plan_or_null(jsonb, text, numeric) from public, anon;
grant execute on function public._plan_or_null(jsonb, text, numeric) to authenticated;

-- 2) El plan «por clase» vigente en una FECHA (igual que antes) + la base declarada vale también para un plan histórico «sin definir» del MISMO importe.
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

-- 3) Revisión (sólo lectura) en cuatro categorías.
--      automatico_sin_pagos : sin ninguna asignación y con el importe que daba la regla anterior (tarifa × resultado de la clase) → corregible.
--      pago_parcial         : tiene pagos aplicados pero no cubren el importe → revisión humana, no se toca.
--      saldado              : los pagos cubren el importe → historia financiera cerrada, no se toca.
--      personalizado        : su importe no coincide con la regla anterior → pudo fijarlo la profesora → revisión humana, no se toca.
--    student_basis: 'hour' (declarado por hora) | 'undeclared' (sólo con p_include_undeclared = true: diferencia HIPOTÉTICA si fuera por hora).
drop function if exists public.hourly_charge_review();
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

-- 4) Aplicación (sólo `automatico_sin_pagos` de alumnos DECLARADOS por hora) y reversión: mismo contrato que antes.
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

-- 5) Declaración de la base por la profesora (sólo alumnos «sin definir»; idempotente; retroactiva sobre cargos automáticos sin pagos).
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

-- 5) set_student_billing_plan — igual que la vigente, salvo que guarda la base EXPLÍCITA ('hour' o 'class').
create or replace function public.set_student_billing_plan(p_payload jsonb)
returns public.students
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_student public.students;
  v_plan jsonb := p_payload->'plan';
  v_type text := p_payload->'plan'->>'type';
  v_period text := p_payload->>'current_period';
  v_start text := coalesce(nullif(p_payload->>'monthly_start', ''), 'this_period');
  v_ack boolean := coalesce(p_payload->>'acknowledge_overlap', 'false') = 'true';
  v_charge_type text;
  v_overlap_count int := 0;
  v_overlap_total numeric := 0;
  v_current jsonb;
  v_new jsonb;
  v_amount numeric;
  v_weekday int;
  v_included int;
  v_from date;
  v_until date;
begin
  if v_owner is null then
    raise exception 'No hay una sesión autenticada.' using errcode = '28000';
  end if;
  if v_plan is null or jsonb_typeof(v_plan) <> 'object' or v_type is null then
    raise exception 'Elegí un plan de cobro.' using errcode = '22023';
  end if;

  select * into v_student from public.students where id = nullif(p_payload->>'student_id', '')::uuid and owner_id = v_owner for update;
  if not found then
    raise exception 'Alumno no encontrado.' using errcode = 'P0002';
  end if;

  -- Plan vigente (el mismo criterio que la aplicación: si no hay plan explícito se deriva del tipo de cobro y el precio).
  v_current := public.effective_student_billing_plan(v_student.billing_plan, v_student.billing_type, v_student.price);

  if v_type = 'complimentary' then
    v_new := jsonb_build_object('type', 'complimentary');
  elsif v_type in ('per_class', 'weekly', 'biweekly', 'monthly', 'class_package') then
    begin
      v_amount := (v_plan->>'amount')::numeric;
    exception when others then
      v_amount := null;
    end;
    if v_amount is null or v_amount <= 0 or v_amount >= 1000000000 then
      raise exception 'El importe debe ser un número mayor a cero.' using errcode = '22023';
    end if;
    v_amount := round(v_amount, 2);
    if v_type = 'per_class' then
      -- Base de la tarifa EXPLÍCITA: 'hour' (tarifa por hora) o 'class' (importe fijo por clase) se guardan tal cual; sin dato queda «sin definir» (sólo alumnos anteriores a esta regla). Otro valor se rechaza.
      if v_plan ? 'rateBasis' and jsonb_typeof(v_plan->'rateBasis') <> 'null' and coalesce(v_plan->>'rateBasis', '') not in ('hour', 'class') then
        raise exception 'La base de la tarifa no es válida.' using errcode = '22023';
      end if;
      v_new := jsonb_build_object('type', 'per_class', 'amount', v_amount)
               || case when v_plan->>'rateBasis' in ('hour', 'class') then jsonb_build_object('rateBasis', v_plan->>'rateBasis') else '{}'::jsonb end;
    elsif v_type = 'weekly' then
      begin
        v_weekday := (v_plan->>'dueWeekday')::int;
      exception when others then
        v_weekday := null;
      end;
      if v_weekday is null or v_weekday < 0 or v_weekday > 6 then
        raise exception 'Elegí el día de vencimiento de la semana.' using errcode = '22023';
      end if;
      v_new := jsonb_build_object('type', 'weekly', 'amount', v_amount, 'dueWeekday', v_weekday);
    elsif v_type = 'biweekly' then
      begin
        v_from := (v_plan->>'anchorDate')::date;
      exception when others then
        v_from := null;
      end;
      if v_from is null then
        raise exception 'La fecha de referencia no es válida.' using errcode = '22023';
      end if;
      v_new := jsonb_build_object('type', 'biweekly', 'amount', v_amount, 'anchorDate', to_char(v_from, 'YYYY-MM-DD'));
    elsif v_type = 'monthly' then
      if v_current->>'type' = 'monthly' then
        if round((v_current->>'amount')::numeric, 2) <> v_amount then
          raise exception 'Para cambiar el monto mensual usá «Modificar monto mensual»: corrige el cargo del mes junto con el plan, sin dejarlos desincronizados.' using errcode = '22023';
        end if;
        v_new := v_current; -- mismo plan mensual: se conserva tal cual (incluida una vigencia pendiente ya programada)
      else
        v_new := jsonb_build_object('type', 'monthly', 'amount', v_amount, 'dueDay', 10);
      end if;
    else
      begin
        v_included := (v_plan->>'includedClasses')::int;
        v_from := (v_plan->>'validFrom')::date;
        v_until := nullif(v_plan->>'validUntil', '')::date;
      exception when others then
        v_included := null;
      end;
      if v_included is null or v_included <= 0 then
        raise exception 'La cantidad de clases incluidas debe ser un entero mayor a cero.' using errcode = '22023';
      end if;
      if v_from is null then
        raise exception 'La fecha de inicio no es válida.' using errcode = '22023';
      end if;
      if v_until is not null and v_until < v_from then
        raise exception 'La fecha de fin no puede ser anterior a la de inicio.' using errcode = '22023';
      end if;
      v_new := jsonb_build_object('type', 'class_package', 'amount', v_amount, 'includedClasses', v_included, 'validFrom', to_char(v_from, 'YYYY-MM-DD'))
               || case when v_until is null then '{}'::jsonb else jsonb_build_object('validUntil', to_char(v_until, 'YYYY-MM-DD')) end;
    end if;
  else
    raise exception 'El tipo de plan no es válido.' using errcode = '22023';
  end if;

  -- Transición entre planes: un cambio NUNCA borra ni reescribe cargos ni pagos existentes; sólo cambia lo que se genera de ahora en más. Si el período vigente ya tiene cobros de OTRO tipo de plan
  -- (por clase, semanal, quincenal o mensual), el nuevo plan también generará el suyo para ese período: se exige confirmación explícita (y, para el mensual, elegir desde cuándo empieza)
  -- en vez de duplicar la deuda en silencio. Cambiar al mismo tipo de plan (p. ej. otro día de la semana) no cuenta como transición.
  if v_start not in ('this_period', 'next_period') then
    raise exception 'Elegí desde cuándo empieza la mensualidad.' using errcode = '22023';
  end if;
  if v_type in ('per_class', 'weekly', 'biweekly', 'monthly') and v_type <> coalesce(v_current->>'type', '') then
    if v_period is null or v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
      raise exception 'El período no es válido.' using errcode = '22023';
    end if;
    v_charge_type := case v_type when 'per_class' then 'por_clase' when 'weekly' then 'semanal' when 'biweekly' then 'quincenal' else 'mensual' end;
    select count(*), coalesce(sum(original_amount), 0) into v_overlap_count, v_overlap_total
      from public.payment_charges
      where owner_id = v_owner and student_id = v_student.id and voided_at is null
        and charge_type in ('por_clase', 'semanal', 'quincenal', 'mensual') and charge_type <> v_charge_type
        and to_char(due_date, 'YYYY-MM') = v_period;
    if v_overlap_count > 0 and not v_ack then
      raise exception 'Este mes ya tiene % cobro(s) de otro tipo de plan. Confirmá que se conservan antes de cambiar el plan: no se borran ni se modifican.', v_overlap_count using errcode = '22023';
    end if;
    if v_type = 'monthly' and v_start = 'next_period' then
      v_new := v_new || jsonb_build_object('startPeriod', to_char((v_period || '-01')::date + interval '1 month', 'YYYY-MM'));
    end if;
  end if;

  update public.students
    set billing_plan = v_new,
        billing_type = case when v_type = 'monthly' then 'mensual' when v_type = 'per_class' then 'por_clase' else billing_type end
    where id = v_student.id and owner_id = v_owner
    returning * into v_student;

  insert into public.student_billing_audit (owner_id, student_id, kind, before_state, after_state, detail)
  values (v_owner, v_student.id, 'plan_change', v_current, v_new,
          jsonb_build_object('period', v_period, 'overlap_count', v_overlap_count, 'overlap_total', v_overlap_total, 'acknowledged', v_ack, 'monthly_start', v_start));

  return v_student;
end;
$$;
revoke all on function public.set_student_billing_plan(jsonb) from public, anon;
grant execute on function public.set_student_billing_plan(jsonb) to authenticated;

-- 6) Reversión de correcciones ya aplicadas: sin cambios (se redefine idéntica para que la migración sea autosuficiente).
create or replace function public.rollback_hourly_charge_repairs(p_charge_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_audit record;
  v_charge public.payment_charges;
  v_total integer := 0;
begin
  if v_owner is null then
    raise exception 'No hay una sesión autenticada.' using errcode = '28000';
  end if;
  if p_charge_ids is null or cardinality(p_charge_ids) = 0 or cardinality(p_charge_ids) > 500 then
    raise exception 'Elegí entre 1 y 500 cargos para revertir.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_owner::text || ':hourly-charge-repair', 0));
  for v_audit in
    select distinct on (a.charge_id) a.* from public.financial_repair_audit a
     where a.owner_id = v_owner and a.reason = 'hourly_rate_repair' and a.charge_id = any (p_charge_ids)
     order by a.charge_id, a.created_at desc
  loop
    select * into v_charge from public.payment_charges where id = v_audit.charge_id and owner_id = v_owner for update;
    if not found or v_charge.voided_at is not null or v_charge.rate_per_hour is null
       or v_charge.original_amount <> (v_audit.after_state->>'original_amount')::numeric
       or exists (select 1 from public.payment_allocations x where x.charge_id = v_charge.id) then
      continue;
    end if;
    update public.payment_charges
       set original_amount = (v_audit.before_state->>'original_amount')::numeric, rate_per_hour = null, billed_minutes = null
     where id = v_charge.id;
    insert into public.financial_repair_audit (owner_id, charge_id, before_state, after_state, reason)
    values (v_owner, v_charge.id, to_jsonb(v_charge), (select to_jsonb(x) from public.payment_charges x where x.id = v_charge.id), 'hourly_rate_repair_rollback');
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$$;
revoke all on function public.rollback_hourly_charge_repairs(uuid[]) from public, anon;
grant execute on function public.rollback_hourly_charge_repairs(uuid[]) to authenticated;

commit;
