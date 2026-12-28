import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getSessionUser, jsonNoStore, tooManyRequests, unauthorized } from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

// Identifiant de session Stripe Checkout (cs_test_… / cs_live_…)
const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/

export async function GET(request: NextRequest) {
  // Seul l'acheteur du cadeau peut récupérer son lien.
  const user = await getSessionUser()
  if (!user) return unauthorized()
  if (!(await rateLimit('gift-token', user.id, 30, 3600))) return tooManyRequests()

  const sessionId = request.nextUrl.searchParams.get('session_id')
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
    return jsonNoStore({ error: 'Missing session_id' }, 400)
  }

  const supabase = await createAdminClient()

  const { data, error } = await supabase
    .from('gift_tokens')
    .select('token')
    .eq('stripe_session_id', sessionId)
    .eq('sender_id', user.id)
    .single()

  if (error || !data) return jsonNoStore({ error: 'Not found' }, 404)

  return jsonNoStore({ token: data.token })
}
