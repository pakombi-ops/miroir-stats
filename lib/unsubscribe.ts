import 'server-only'
import { createHmac, timingSafeEqual } from 'node:crypto'

const BASE_URL = 'https://www.mystandards.app'

// Jeton HMAC dérivé de CRON_SECRET (séparation de domaine via le préfixe "unsubscribe:").
// Pas de nouvelle variable d'environnement à configurer.
function sign(userId: string): string {
  const secret = process.env.CRON_SECRET
  if (!secret) throw new Error('CRON_SECRET is not configured')
  return createHmac('sha256', secret).update(`unsubscribe:${userId}`).digest('hex')
}

export function unsubscribeUrl(userId: string): string {
  return `${BASE_URL}/api/unsubscribe?u=${encodeURIComponent(userId)}&t=${sign(userId)}`
}

export function verifyUnsubscribeToken(userId: string, token: string): boolean {
  try {
    const expected = Buffer.from(sign(userId), 'hex')
    const received = Buffer.from(token, 'hex')
    return expected.length === received.length && timingSafeEqual(expected, received)
  } catch {
    return false
  }
}
