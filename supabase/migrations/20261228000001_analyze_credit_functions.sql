-- ============================================================================
-- /api/analyze : fonctions de crédit et compteur de cache
-- À exécuter manuellement dans le SQL Editor Supabase (après 20261228000000).
-- Toutes les fonctions : SECURITY DEFINER, search_path fixé,
-- EXECUTE retiré à public/anon/authenticated, accordé à service_role seulement.
-- ============================================================================

-- 1. deduct_credit : un seul UPDATE conditionnel (atomique, sans SELECT préalable).
--    Retourne true si un crédit a été débité, false si le solde est nul ou absent.
--    Signature et type de retour inchangés (boolean) : compatible avec l'existant.
create or replace function public.deduct_credit(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
begin
  update public.credits
     set balance    = balance - 1,
         total_used = total_used + 1,
         updated_at = now()
   where user_id = p_user_id
     and balance > 0
  returning user_id into v_user;

  if v_user is null then
    return false;
  end if;

  insert into public.transactions (user_id, type, credits_amount, description)
  values (p_user_id, 'use', -1, 'Analyse démographique');

  return true;
end;
$$;

revoke all on function public.deduct_credit(uuid) from public, anon, authenticated;
grant execute on function public.deduct_credit(uuid) to service_role;

-- 2. refund_credit : rend le crédit débité quand le calcul échoue (modèle ou parsing).
--    balance + 1, total_used - 1 (jamais sous 0). Retourne true si la ligne existe.
--    Journalisé en 'use' +1 : la contrainte transactions.type n'autorise pas 'refund'.
create or replace function public.refund_credit(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
begin
  update public.credits
     set balance    = balance + 1,
         total_used = greatest(total_used - 1, 0),
         updated_at = now()
   where user_id = p_user_id
  returning user_id into v_user;

  if v_user is null then
    return false;
  end if;

  insert into public.transactions (user_id, type, credits_amount, description)
  values (p_user_id, 'use', 1, 'Remboursement analyse (échec du calcul)');

  return true;
end;
$$;

revoke all on function public.refund_credit(uuid) from public, anon, authenticated;
grant execute on function public.refund_credit(uuid) to service_role;

-- 3. increment_cache_hit : hit_count + 1 en un seul UPDATE (pas de lecture-écriture concurrente).
--    Absente du dépôt : créée ici. Si une version existe déjà en base avec une autre
--    signature, la supprimer d'abord ou adapter l'appel dans app/api/analyze/route.ts.
create or replace function public.increment_cache_hit(p_cache_key text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.analysis_cache
     set hit_count = coalesce(hit_count, 0) + 1
   where cache_key = p_cache_key;
$$;

revoke all on function public.increment_cache_hit(text) from public, anon, authenticated;
grant execute on function public.increment_cache_hit(text) to service_role;

-- Vérification (lecture seule) : seules 3 lignes service_role sont attendues,
-- aucune pour anon ni authenticated.
-- select p.proname, r.rolname
--   from pg_proc p
--   join pg_namespace n on n.oid = p.pronamespace
--   cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
--  where n.nspname = 'public'
--    and p.proname in ('deduct_credit', 'refund_credit', 'increment_cache_hit')
--    and has_function_privilege(r.rolname, p.oid, 'execute');
