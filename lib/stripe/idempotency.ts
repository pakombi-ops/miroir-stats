import 'server-only'
import type Stripe from 'stripe'
import { getAdminClient } from '@/lib/supabase/admin'

// Stripe peut livrer plusieurs fois le même événement (retries, deux endpoints
// webhook enregistrés). On "réserve" l'événement avant d'agir : la clé primaire
// (id d'événement) et l'index unique sur session_id empêchent tout double crédit.

export type ClaimResult = 'claimed' | 'duplicate' | 'error'

export async function claimEvent(event: Stripe.Event, sessionId: string): Promise<ClaimResult> {
  const { error } = await getAdminClient()
    .from('stripe_events')
    .insert({ id: event.id, type: event.type, session_id: sessionId })

  if (!error) return 'claimed'
  if (error.code === '23505') return 'duplicate' // unique_violation
  console.error('[stripe] claim failed:', error.code, error.message)
  return 'error'
}

/** À appeler UNIQUEMENT si le crédit n'a pas été appliqué, pour permettre le retry Stripe. */
export async function releaseEvent(eventId: string): Promise<void> {
  const { error } = await getAdminClient().from('stripe_events').delete().eq('id', eventId)
  if (error) console.error('[stripe] release failed:', error.code)
}
