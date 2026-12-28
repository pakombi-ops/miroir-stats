-- ============================================================================
-- MIROIR STATS — Durcissement sécurité (2026-12-28)
--
-- À EXÉCUTER dans Supabase > SQL Editor AVANT de déployer le code correspondant
-- (le code appelle check_rate_limit et la table stripe_events).
-- Idempotent : peut être relancé sans danger.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. Limiteur de débit partagé entre toutes les instances serverless
--    (les clés sont des hash : aucune IP ni adresse email n'est stockée en clair)
-- ----------------------------------------------------------------------------
create table if not exists public.rate_limits (
  key          text        not null,
  window_start timestamptz not null,
  count        integer     not null default 0,
  primary key (key, window_start)
);

alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;

create or replace function public.check_rate_limit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_window timestamptz;
  v_count  integer;
begin
  if p_window_seconds < 1 or p_limit < 1 then
    return false;
  end if;

  v_window := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);

  insert into public.rate_limits as r (key, window_start, count)
  values (p_key, v_window, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into v_count;

  -- Nettoyage opportuniste des fenêtres de plus de 24 h
  if random() < 0.01 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;

  return v_count <= p_limit;
end;
$$;


-- ----------------------------------------------------------------------------
-- 2. Idempotence des webhooks Stripe (un événement / une session = un seul crédit)
-- ----------------------------------------------------------------------------
create table if not exists public.stripe_events (
  id         text        primary key,           -- id de l'événement Stripe (evt_...)
  type       text        not null,
  session_id text,
  created_at timestamptz not null default now()
);

create unique index if not exists stripe_events_session_id_key
  on public.stripe_events (session_id)
  where session_id is not null;

alter table public.stripe_events enable row level security;
revoke all on public.stripe_events from anon, authenticated;


-- ----------------------------------------------------------------------------
-- 3. Désinscription des emails marketing (LCAP / RGPD / CAN-SPAM)
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists email_unsubscribed boolean not null default false;


-- ----------------------------------------------------------------------------
-- 4. Fonctions SECURITY DEFINER : réservées au service_role
--    Sans cela, n'importe quel visiteur muni de la clé anon (publique) peut appeler
--    add_credits / increment_balance / deduct_credit via l'API REST Supabase
--    (ex. : se créditer des crédits gratuits ou vider ceux d'un autre utilisateur).
-- ----------------------------------------------------------------------------
revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;

do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as signature, p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'deduct_credit', 'add_credits', 'increment_balance',
        'update_user_ratio', 'get_social_stats', 'handle_new_user'
      )
  loop
    -- handle_new_user est une fonction de trigger : on ne touche pas à ses droits.
    if r.proname <> 'handle_new_user' then
      execute format('revoke all on function %s from public, anon, authenticated', r.signature);
      execute format('grant execute on function %s to service_role', r.signature);
    end if;

    -- Empêche le détournement de search_path dans les fonctions SECURITY DEFINER.
    execute format('alter function %s set search_path = public, extensions, pg_temp', r.signature);

    raise notice 'Fonction durcie : %', r.signature;
  end loop;
end $$;

-- Les futures fonctions du schéma public ne seront plus appelables par anon/authenticated
-- par défaut : un GRANT explicite sera nécessaire pour toute future RPC côté client.
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;


-- ----------------------------------------------------------------------------
-- 5. Row Level Security sur TOUTES les tables du schéma public
--    (share_tokens, analysis_cache, otp_codes… ne sont pas dans supabase-schema.sql)
--    Le service_role contourne la RLS : le code serveur n'est pas affecté.
-- ----------------------------------------------------------------------------
do $$
declare
  t record;
begin
  for t in
    select tablename from pg_tables where schemaname = 'public' and not rowsecurity
  loop
    execute format('alter table public.%I enable row level security', t.tablename);
    raise notice 'RLS activée sur public.%', t.tablename;
  end loop;
end $$;


-- ----------------------------------------------------------------------------
-- 6. Intégrité des statistiques sociales
--    analyses alimente les stats publiques : l'insertion passe par le serveur
--    (service_role), plus par un client authentifié qui pourrait fausser les chiffres.
-- ----------------------------------------------------------------------------
drop policy if exists "Users can insert own analyses" on public.analyses;


-- ----------------------------------------------------------------------------
-- 7. Purge des anciens codes OTP (le contournement « reviewer » y insérait une ligne)
-- ----------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.otp_codes') is not null then
    execute 'truncate table public.otp_codes';
  end if;
end $$;


-- Rafraîchit le cache de schéma de l'API REST
notify pgrst, 'reload schema';


-- ============================================================================
-- VÉRIFICATIONS (à lancer après la migration — chaque requête doit renvoyer 0 ligne)
--
-- a) Fonctions SECURITY DEFINER encore appelables par anon / authenticated :
--    select p.oid::regprocedure
--    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and p.prosecdef
--      and p.proname <> 'handle_new_user'
--      and (has_function_privilege('anon', p.oid, 'execute')
--           or has_function_privilege('authenticated', p.oid, 'execute'));
--
-- b) Tables publiques sans RLS :
--    select tablename from pg_tables where schemaname = 'public' and not rowsecurity;
-- ============================================================================
