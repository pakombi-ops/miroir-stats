import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getClientIp, jsonNoStore, tooManyRequests } from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

// Les anciens jetons font 8 caractères hexadécimaux, les nouveaux 32.
const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/

export async function GET(request: NextRequest) {
  // Anti-énumération des jetons cadeaux : quota par IP.
  if (!(await rateLimit('gift-check', getClientIp(request), 30, 60))) return tooManyRequests()

  const token = request.nextUrl.searchParams.get('token')
  if (!token || !TOKEN_RE.test(token)) return jsonNoStore({ valid: false }, 400)

  const supabase = await createAdminClient()

  const { data, error } = await supabase
    .from('gift_tokens')
    .select('*')
    .eq('token', token)
    .single()

  if (error || !data) return jsonNoStore({ valid: false })

  // Jeton expiré (colonne expires_at du schéma, ignorée si absente).
  if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) {
    return jsonNoStore({ valid: false })
  }

  return jsonNoStore({ valid: true, redeemed: data.redeemed })
}
