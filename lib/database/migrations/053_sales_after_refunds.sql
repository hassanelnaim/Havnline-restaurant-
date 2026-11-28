-- 053: partly refunded orders count toward sales, at what was kept.
--
-- Until now a partly refunded order (a $40 order with $5 given back) left
-- every sales total completely, so it counted as $0. It now counts as
-- $35, the same as lib/orders/sales.ts (countsTowardSales + keptCents).
-- A fully refunded order still counts for nothing.
--
-- Redefines the three database-side totals that follow that rule:
-- sales_buckets (the Overview sales chart and "Total sales today"),
-- top_sellers (item revenue, scaled by the share kept) and
-- admin_daily_activity (the admin dashboard). Nothing is stored or
-- changed in any order; these are read-only functions.
--
-- Safe to run more than once.

create or replace function public.sales_buckets(
  p_business_id uuid,
  p_unit text,
  p_tz text,
  p_count int
)
returns table (bucket_local text, total_cents bigint, order_count bigint)
language plpgsql
stable
as $$
declare
  v_step interval;
  v_now_local timestamp;
  v_first_local timestamp;
begin
  if p_unit not in ('hour', 'day', 'week', 'month') then
    raise exception 'sales_buckets: unit must be hour, day, week or month';
  end if;
  if p_count < 1 or p_count > 60 then
    raise exception 'sales_buckets: count must be between 1 and 60';
  end if;

  v_step := case p_unit
    when 'hour' then interval '1 hour'
    when 'day' then interval '1 day'
    when 'week' then interval '1 week'
    else interval '1 month'
  end;

  v_now_local := date_trunc(p_unit, now() at time zone p_tz);
  v_first_local := v_now_local - (p_count - 1) * v_step;

  return query
  with series as (
    select v_first_local + g * v_step as b
    from generate_series(0, p_count - 1) as g
  ),
  sales as (
    select date_trunc(p_unit, o.created_at at time zone p_tz) as b,
           sum(greatest(o.total_cents - coalesce(o.amount_refunded_cents, 0), 0))::bigint as cents,
           count(*)::bigint as n
    from public.orders o
    where o.business_id = p_business_id
      and o.created_at >= (v_first_local at time zone p_tz) - interval '1 day'
      and o.status not in ('building', 'cancelled')
      and o.payment_status in ('paid', 'not_required', 'partially_refunded')
    group by 1
  )
  select to_char(s.b, 'YYYY-MM-DD"T"HH24:MI:SS'),
         coalesce(x.cents, 0)::bigint,
         coalesce(x.n, 0)::bigint
  from series s
  left join sales x on x.b = s.b
  order by s.b;
end;
$$;

create or replace function public.top_sellers(
  p_business_id uuid,
  p_since timestamptz
)
returns table (
  menu_item_id uuid,
  item_name text,
  category_name text,
  units bigint,
  revenue_cents bigint
)
language sql
stable
as $$
  with sold as (
    select oi.menu_item_id,
           sum(oi.quantity)::bigint as units,
           -- Scaled by the share of the order that was kept after refunds.
           round(sum(
             (oi.unit_price_cents + coalesce(m.mod_cents, 0)) * oi.quantity
             * case when o.total_cents > 0 and coalesce(o.amount_refunded_cents, 0) > 0
                    then greatest(o.total_cents - o.amount_refunded_cents, 0)::numeric / o.total_cents
                    else 1 end
           ))::bigint as revenue_cents
    from public.order_items oi
    join public.orders o on o.id = oi.order_id
    left join lateral (
      select sum(oim.price_delta_cents) as mod_cents
      from public.order_item_modifiers oim
      where oim.order_item_id = oi.id
    ) m on true
    where o.business_id = p_business_id
      and o.created_at >= p_since
      and o.status not in ('building', 'cancelled')
      and o.payment_status in ('paid', 'not_required', 'partially_refunded')
      and oi.menu_item_id is not null
    group by oi.menu_item_id
  )
  select mi.id,
         mi.name,
         coalesce(mc.name, 'Other'),
         coalesce(s.units, 0)::bigint,
         coalesce(s.revenue_cents, 0)::bigint
  from public.menu_items mi
  left join public.menu_categories mc on mc.id = mi.category_id
  left join sold s on s.menu_item_id = mi.id
  where mi.business_id = p_business_id
    and mi.is_active = true;
$$;

create or replace function public.admin_daily_activity(p_days integer, p_tz text)
returns table (day date, calls bigint, orders bigint, sales_cents bigint)
language sql
stable
security definer
set search_path = public
as $$
  with days as (
    select generate_series(
      (now() at time zone p_tz)::date - (p_days - 1),
      (now() at time zone p_tz)::date,
      interval '1 day'
    )::date as day
  ),
  since as (
    select (((now() at time zone p_tz)::date - (p_days - 1))::timestamp at time zone p_tz) as t
  ),
  c as (
    select (started_at at time zone p_tz)::date as day, count(*) as n
    from public.calls, since
    where started_at >= since.t
    group by 1
  ),
  o as (
    select (created_at at time zone p_tz)::date as day, count(*) as n, coalesce(sum(greatest(total_cents - coalesce(amount_refunded_cents, 0), 0)), 0) as cents
    from public.orders, since
    where created_at >= since.t
      and status not in ('building', 'cancelled')
      and payment_status in ('paid', 'not_required', 'partially_refunded')
    group by 1
  )
  select d.day, coalesce(c.n, 0), coalesce(o.n, 0), coalesce(o.cents, 0)::bigint
  from days d
  left join c on c.day = d.day
  left join o on o.day = d.day
  order by d.day;
$$;

-- Health: m053 shows once this has run.
create or replace function public.admin_schema_check()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'm032', not exists (select 1 from pg_policies where schemaname = 'public' and cmd <> 'SELECT'),
    'm033', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'payment_link_sms_status'),
    'm034', exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'rate_limit_hit'),
    'm035', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'printer_devices' and column_name = 'device_token_hash'),
    'm036', exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'claim_print_jobs'),
    'm037', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'calls' and column_name = 'twilio_call_sid'),
    'm038', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'printer_print_jobs' and column_name = 'handled_at'),
    'm039', exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'purge_old_call_messages'),
    'm040', exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sms_consents'),
    'm041', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'fee_return_owed_cents'),
    'm042', exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'compliance_flags'),
    'm043', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'businesses' and column_name = 'texting_entity_type'),
    'm044', exists (select 1 from pg_constraint where conname = 'businesses_ein_format' and pg_get_constraintdef(oid) like '%enc:v1:%'),
    'm045', exists (select 1 from pg_constraint where conname = 'calls_outcome_check' and pg_get_constraintdef(oid) like '%order_placed%'),
    'm046', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'stripe_connect_account_id'),
    'm047', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'pay_token'),
    'm048', exists (select 1 from pg_class where relname = 'tts_audio_cache' and relrowsecurity)
      and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'businesses' and column_name = 'cancel_at_period_end'),
    'm049', to_regclass('public.platform_message_recipients') is not null,
    'm050', to_regclass('public.ai_pause_targets') is not null,
    'm051', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'businesses' and column_name = 'ready_minutes')
      and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'ai_receptionists' and column_name = 'ordering_rules'),
    'm052', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'payment_method'),
    'm053', exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'sales_buckets' and p.prosrc like '%partially_refunded%'),
    'tables_without_rls', coalesce((
      select jsonb_agg(c.relname order by c.relname)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
    ), '[]'::jsonb)
  );
$$;
