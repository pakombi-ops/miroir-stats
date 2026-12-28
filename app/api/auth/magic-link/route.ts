import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getClientIp, jsonNoStore, normalizeEmail, readJsonBody, tooManyRequests } from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

export async function POST(request: NextRequest) {
  const body = await readJsonBody(request, 1024)
  const email = normalizeEmail(body?.email)
  if (!email) return jsonNoStore({ error: 'Adresse email invalide' }, 400)

  // Anti-abus (relais d'emails / email bombing) : quota par IP ET par destinataire.
  const allowedByIp = await rateLimit('magic-ip', getClientIp(request), 10, 3600)
  const allowedByEmail = await rateLimit('magic-email', email, 5, 3600)
  if (!allowedByIp || !allowedByEmail) return tooManyRequests()

  const supabase = await createAdminClient()

  const { data, error } = await supabase.auth.admin.generateLink({
    type: 'magiclink',
    email,
    options: {
      redirectTo: 'https://www.mystandards.app/auth/callback'
    }
  })

  if (error || !data.properties?.action_link) {
    console.error('[magic-link] generateLink failed:', error?.status ?? 'no action_link')
    return jsonNoStore({ error: "Impossible d'envoyer le lien pour le moment" }, 400)
  }

  // Extraire token et type du lien Supabase
  const url = new URL(data.properties.action_link)
  const token = url.searchParams.get('token')
  const type = url.searchParams.get('type')
  if (!token || !type) {
    console.error('[magic-link] unexpected action_link format')
    return jsonNoStore({ error: "Impossible d'envoyer le lien pour le moment" }, 500)
  }

  // Notre propre lien qui pointe directement vers notre callback
  const magicLink = `https://www.mystandards.app/auth/callback?token=${encodeURIComponent(token)}&type=${encodeURIComponent(type)}`

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'noreply@mystandards.app',
      to: email,
      subject: 'Ton lien magique MiroirStats',
      html: `
        <div style="background:#0A0A0F;padding:40px;font-family:sans-serif;color:#e5e2dd;max-width:480px;margin:0 auto;border-radius:16px">
          <h1 style="color:#C8FF00;font-size:28px;margin-bottom:8px">MIROIR</h1>
          <p style="color:#8e9479;font-style:italic;margin-bottom:32px">Tes standards face à la réalité.</p>
          <p style="font-size:16px;margin-bottom:24px">Clique sur le bouton ci-dessous pour te connecter — ce lien expire dans 1 heure.</p>
          <a href="${magicLink}" style="display:inline-block;background:#C8FF00;color:#161f00;padding:16px 32px;border-radius:12px;font-weight:700;font-size:16px;text-decoration:none">
            Accéder à MiroirStats →
          </a>
          <p style="color:#8e9479;font-size:12px;margin-top:32px">Si tu n'as pas demandé ce lien, ignore cet email.</p>
        </div>
      `
    })
  })

  if (!res.ok) return jsonNoStore({ error: 'Erreur envoi email' }, 500)

  return jsonNoStore({ success: true })
}
