-- 055: HavnLine's own logs, per restaurant, for the admin dashboard.
--
-- Every step of every call (what was heard, what the AI said, each action
-- it took and whether it worked, every check that stepped in), plus money
-- (payment links, payments, refunds, cash) and the kitchen (tickets
-- printed or failed). Read only from Admin › Restaurants › Logs; owners
-- never see it. Kept 30 days (the morning report job deletes older rows).
--
-- problem_reports: an owner's "Report a problem" on a call.
--
-- Safe to run more than once.

create table if not exists public.call_logs (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  call_id uuid references public.calls(id) on delete set null,
  created_at timestamptz not null default now(),
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  kind text not null,
  message text not null,
  data jsonb
);

create index if not exists call_logs_business_time on public.call_logs (business_id, created_at desc);
create index if not exists call_logs_call_time on public.call_logs (call_id, created_at) where call_id is not null;
create index if not exists call_logs_problems on public.call_logs (created_at desc) where level <> 'info';

-- Only the server (service role) reads or writes these. No policies on purpose.
alter table public.call_logs enable row level security;

create table if not exists public.problem_reports (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  call_id uuid references public.calls(id) on delete set null,
  reported_by uuid,
  note text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists problem_reports_business_time on public.problem_reports (business_id, created_at desc);
alter table public.problem_reports enable row level security;

-- Health: m055 shows once this has run.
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
    'm054', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'cash_tendered_cents'),
    'm055', exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'call_logs'),
    'tables_without_rls', coalesce((
      select jsonb_agg(c.relname order by c.relname)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
    ), '[]'::jsonb)
  );
$$;
