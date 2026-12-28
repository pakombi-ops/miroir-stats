import 'server-only'
import { createHash } from 'node:crypto'
import { getAdminClient } from '@/lib/supabase/admin'

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32)

/**
 * Limiteur à fenêtre fixe, partagé entre toutes les instances serverless
 * (compteur atomique en base via la fonction SQL check_rate_limit).
 * L'identifiant est haché : aucune donnée personnelle (IP, email) n'est stockée.
 *
 * Retourne true si la requête est autorisée. En cas d'erreur du limiteur on REFUSE
 * (fail-closed) : la migration SQL doit être appliquée avant le déploiement.
 */
export async function rateLimit(
  bucket: string,
  identifier: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  try {
    const { data, error } = await getAdminClient().rpc('check_rate_limit', {
      p_key: `${bucket}:${hash(identifier)}`,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    })
    if (error) {
      console.error('[rate-limit] rpc error:', error.code, error.message)
      return false
    }
    return data === true
  } catch {
    console.error('[rate-limit] unavailable')
    return false
  }
}
