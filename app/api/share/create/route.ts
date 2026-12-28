import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
  cleanText, getSessionUser, jsonNoStore, numberInRange, readJsonBody, tooManyRequests, unauthorized,
} from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

export async function POST(req: NextRequest) {
  // L'expéditeur est TOUJOURS l'utilisateur de la session : le userId du corps est ignoré.
  const user = await getSessionUser()
  if (!user) return unauthorized()
  if (!(await rateLimit('share', user.id, 30, 3600))) return tooManyRequests()

  const body = await readJsonBody(req)
  const ratio = numberInRange(body?.ratio, 0, 1e9)
  const searchPct = numberInRange(body?.searchPct, 0, 100)
  const selfPct = numberInRange(body?.selfPct, 0, 100)
  const viralPhrase = cleanText(body?.viralPhrase, 280)

  if (ratio === null || searchPct === null || selfPct === null || !viralPhrase) {
    return jsonNoStore({ error: 'Paramètres invalides' }, 400)
  }

  const supabase = await createAdminClient()
  const token = crypto.randomUUID()

  const { error } = await supabase.from('share_tokens').insert({
    token,
    sender_user_id: user.id,
    sender_ratio: ratio,
    sender_search_pct: searchPct,
    sender_self_pct: selfPct,
    viral_phrase: viralPhrase,
  })

  if (error) {
    console.error('[share/create] insert failed:', error.code)
    return jsonNoStore({ error: 'Erreur serveur' }, 500)
  }

  return jsonNoStore({ url: `https://mystandards.app/r/${token}` })
}
