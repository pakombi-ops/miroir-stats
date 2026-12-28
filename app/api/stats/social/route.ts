import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
  getClientIp, getSessionUser, jsonNoStore, numberInRange, readJsonBody, tooManyRequests,
} from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

export async function POST(request: NextRequest) {
  try {
    const user = await getSessionUser()

    // Quota par utilisateur connecté, sinon par IP.
    const limiterId = user ? `u:${user.id}` : `ip:${getClientIp(request)}`
    if (!(await rateLimit('stats', limiterId, 60, 60))) return tooManyRequests()

    const body = await readJsonBody(request)
    const ratio = numberInRange(body?.ratio, 0, 1e9)
    if (ratio === null) return jsonNoStore({ error: 'Ratio invalide' }, 400)

    const supabase = await createAdminClient()

    // Écriture : réservée à l'utilisateur de la session. Le userId du corps est ignoré
    // (sinon n'importe qui pouvait écraser le ratio d'un autre utilisateur).
    if (user) {
      const { error } = await supabase.rpc('update_user_ratio', { p_user_id: user.id, p_ratio: ratio })
      if (error) console.error('[stats/social] update_user_ratio:', error.code)
    }

    // Lecture : statistiques agrégées, publiques.
    const { data, error } = await supabase.rpc('get_social_stats', { p_ratio: ratio })
    if (error) {
      console.error('[stats/social] get_social_stats:', error.code)
      return jsonNoStore({ error: 'Erreur stats' }, 500)
    }

    return jsonNoStore(data)
  } catch (error) {
    console.error('[stats/social]', error instanceof Error ? error.message : 'unknown error')
    return jsonNoStore({ error: 'Erreur serveur' }, 500)
  }
}
