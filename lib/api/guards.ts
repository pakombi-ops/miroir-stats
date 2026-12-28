import 'server-only'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

/** Utilisateur de la session (JWT vérifié auprès de Supabase Auth), ou null. */
export async function getSessionUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user
}

/**
 * IP du client. Sur Vercel, x-forwarded-for est écrasé par la plateforme
 * (non falsifiable par le client). Hors Vercel, ne pas s'y fier.
 */
export function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || req.headers.get('x-real-ip') || 'unknown'
}

export function jsonNoStore(body: unknown, status = 200, headers?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } })
}

export function unauthorized() {
  return jsonNoStore({ error: 'Authentification requise' }, 401)
}

export function tooManyRequests() {
  return jsonNoStore({ error: 'Trop de requêtes, réessaie un peu plus tard' }, 429, { 'Retry-After': '60' })
}

/** Lit un corps JSON avec une taille maximale. Retourne null si invalide ou trop gros. */
export async function readJsonBody(req: Request, maxBytes = 4096): Promise<Record<string, unknown> | null> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (declared > maxBytes) return null
  try {
    const text = await req.text()
    if (text.length > maxBytes) return null
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Nombre fini dans [min, max], sinon null. Refuse les chaînes (anti injection de prompt). */
export function numberInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null
}

/** Texte nettoyé (caractères de contrôle retirés, longueur bornée), sinon null. */
export function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return cleaned.length > 0 && cleaned.length <= maxLength ? cleaned : null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

const EMAIL_RE = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]{2,}$/
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null
}
