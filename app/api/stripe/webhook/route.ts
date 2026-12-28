import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { CREDIT_PACKS, stripe, type PackId } from '@/lib/stripe/config'
import { claimEvent, releaseEvent } from '@/lib/stripe/idempotency'
import { isUuid, normalizeEmail } from '@/lib/api/guards'
import { createAdminClient } from '@/lib/supabase/server'

export async function POST(request: NextRequest) {
  const body = await request.text()
  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })

  let event: Stripe.Event

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!
    )
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  if (event.type !== 'checkout.session.completed') {
    return NextResponse.json({ received: true })
  }

  const session = event.data.object as Stripe.Checkout.Session

  // Paiement réellement encaissé uniquement.
  if (session.payment_status !== 'paid') {
    return NextResponse.json({ received: true })
  }

  const { user_id, pack_id, is_gift, recipient_email } = session.metadata ?? {}

  // Les crédits viennent du catalogue serveur (CREDIT_PACKS), jamais des métadonnées.
  const pack = pack_id && pack_id in CREDIT_PACKS ? CREDIT_PACKS[pack_id as PackId] : null
  if (!isUuid(user_id) || !pack) {
    console.error('[stripe/webhook] unusable metadata on session', session.id)
    return NextResponse.json({ received: true })
  }

  // Idempotence : un même événement / une même session ne crédite jamais deux fois.
  const claim = await claimEvent(event, session.id)
  if (claim === 'duplicate') return NextResponse.json({ received: true, duplicate: true })
  if (claim === 'error') return NextResponse.json({ error: 'Temporary error' }, { status: 500 })

  const supabase = await createAdminClient()

  try {
    const giftRecipient = is_gift === 'true' ? normalizeEmail(recipient_email) : null

    if (giftRecipient) {
      // Créer un token cadeau
      const { error } = await supabase.from('gift_tokens').insert({
        sender_id: user_id,
        recipient_email: giftRecipient,
        credits_amount: pack.credits,
        stripe_session_id: session.id,
      })
      if (error) throw new Error(`gift_tokens insert failed (${error.code})`)
    } else {
      // Créditer directement le compte
      const { error } = await supabase.rpc('add_credits', {
        p_user_id: user_id,
        p_amount: pack.credits,
        p_pack_id: pack.id,
        p_stripe_session_id: session.id,
      })
      if (error) throw new Error(`add_credits failed (${error.code})`)
    }
  } catch (err) {
    // Rien n'a été appliqué : on libère l'événement pour que Stripe puisse réessayer.
    console.error('[stripe/webhook] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
    await releaseEvent(event.id)
    return NextResponse.json({ error: 'Temporary error' }, { status: 500 })
  }

  return NextResponse.json({ received: true })
}
