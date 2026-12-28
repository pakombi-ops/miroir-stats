import 'server-only'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Client service-role STATELESS : aucune session, aucun cookie.
// Ne jamais le construire avec @supabase/ssr + cookies : si un utilisateur est
// connecté, le JWT du cookie remplacerait la clé service-role et les opérations
// "admin" s'exécuteraient silencieusement avec les droits (et la RLS) de l'utilisateur.
let cached: SupabaseClient | null = null

export function getAdminClient(): SupabaseClient {
  if (cached) return cached

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Supabase admin client is not configured')

  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  return cached
}
