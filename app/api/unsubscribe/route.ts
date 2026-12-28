import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getClientIp, isUuid } from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'
import { verifyUnsubscribeToken } from '@/lib/unsubscribe'

const page = (title: string, message: string, status: number) =>
  new NextResponse(
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>` +
    `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0A0A0F;color:#e5e2dd;font-family:sans-serif;text-align:center;padding:24px">` +
    `<div><h1 style="color:#C8FF00">MIROIR</h1><p>${message}</p></div></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )

async function unsubscribe(request: NextRequest): Promise<NextResponse> {
  if (!(await rateLimit('unsubscribe', getClientIp(request), 30, 60))) {
    return page('Trop de requêtes', 'Trop de requêtes. Réessaie dans une minute.', 429)
  }

  const userId = request.nextUrl.searchParams.get('u')
  const token = request.nextUrl.searchParams.get('t')

  if (!isUuid(userId) || !token || !verifyUnsubscribeToken(userId, token)) {
    return page('Lien invalide', 'Ce lien de désinscription est invalide ou a expiré.', 400)
  }

  const supabase = await createAdminClient()
  const { error } = await supabase
    .from('profiles')
    .update({ email_unsubscribed: true })
    .eq('id', userId)

  if (error) {
    console.error('[unsubscribe] update failed:', error.code)
    return page('Erreur', 'Une erreur est survenue. Réessaie plus tard.', 500)
  }

  return page('Désinscription confirmée', 'Tu es désinscrit(e). Tu ne recevras plus d\'emails promotionnels de MiroirStats.', 200)
}

// Clic sur le lien dans l'email
export const GET = unsubscribe
// "One-click unsubscribe" (RFC 8058), utilisé par Gmail / Apple Mail
export const POST = unsubscribe
