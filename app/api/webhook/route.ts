import { NextRequest, NextResponse } from 'next/server'
import { randomBytes } from 'node:crypto'
import type Stripe from 'stripe'
import { CREDIT_PACKS, stripe, type PackId } from '@/lib/stripe/config'
import { claimEvent, releaseEvent } from '@/lib/stripe/idempotency'
import { isUuid } from '@/lib/api/guards'
import { createAdminClient } from '@/lib/supabase/server'

const CREDITS_MAP: Record<string, number> = {
  'price_1TeKVQAy1q5oBZPbPnmdvasi': 20,  // Pack Analyse
  'price_1TeKVwAy1q5oBZPbxGZHBsbc': 60,  // Pack Explorateur
  'price_1TeKWTAy1q5oBZPb2XjiBGY5': 3,   // Cadeau Viral
}

const GIFT_PRICE_ID = 'price_1TeKWTAy1q5oBZPb2XjiBGY5'

// Identifiant de pack du catalogue CREDIT_PACKS (jamais le price_id Stripe) pour transactions.pack_id.
const PACK_ID_BY_PRICE: Record<string, PackId> = {
  'price_1TeKVQAy1q5oBZPbPnmdvasi': 'analyse',
  'price_1TeKVwAy1q5oBZPbxGZHBsbc': 'explorateur',
}

export async function POST(request: NextRequest) {
  const body = await request.text()
  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Webhook invalide' }, { status: 400 })

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET!)
  } catch {
    return NextResponse.json({ error: 'Webhook invalide' }, { status: 400 })
  }

  if (event.type !== 'checkout.session.completed') {
    return NextResponse.json({ received: true })
  }

  const session = event.data.object as Stripe.Checkout.Session

  // Paiement réellement encaissé uniquement.
  if (session.payment_status !== 'paid') {
    return NextResponse.json({ received: true })
  }

  const userId = session.metadata?.user_id
  const priceId = session.metadata?.price_id
  const creditsToAdd = priceId ? (CREDITS_MAP[priceId] ?? 0) : 0

  if (!isUuid(userId) || !priceId || creditsToAdd <= 0) {
    console.error('[webhook] unusable metadata on session', session.id)
    return NextResponse.json({ received: true })
  }

  // Idempotence : un même événement / une même session ne crédite jamais deux fois.
  const claim = await claimEvent(event, session.id)
  if (claim === 'duplicate') return NextResponse.json({ received: true, duplicate: true })
  if (claim === 'error') return NextResponse.json({ error: 'Temporary error' }, { status: 500 })

  const supabase = await createAdminClient()

  try {
    if (priceId === GIFT_PRICE_ID) {
      // Génère un token cadeau (128 bits) au lieu de créditer directement l'acheteur
      const token = randomBytes(16).toString('hex')

      const { error } = await supabase.from('gift_tokens').insert({
        token,
        sender_id: userId,
        credits_amount: creditsToAdd,
        stripe_session_id: session.id,
        redeemed: false,
      })
      if (error) throw new Error(`gift_tokens insert failed (${error.code})`)
    } else {
      // Crédite directement l'acheteur (packs Analyse / Explorateur)
      const { error } = await supabase.rpc('increment_balance', { user_id: userId, amount: creditsToAdd })
      if (error) throw new Error(`increment_balance failed (${error.code})`)
    }
  } catch (err) {
    // Rien n'a été appliqué : on libère l'événement pour que Stripe puisse réessayer.
    console.error('[webhook] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
    await releaseEvent(event.id)
    return NextResponse.json({ error: 'Temporary error' }, { status: 500 })
  }

  // Journal des transactions, best-effort APRÈS le crédit : un échec est seulement loggé,
  // il n'annule jamais le crédit et ne libère pas l'événement.
  // - Pack : increment_balance ne journalise pas, c'est donc ce fichier qui écrit la ligne 'purchase'
  //   (/api/stripe/webhook s'appuie sur add_credits, qui l'écrit lui-même).
  // - Cadeau : rien dans transactions, gift_tokens garde déjà la trace.
  if (priceId !== GIFT_PRICE_ID) {
    const packId = PACK_ID_BY_PRICE[priceId]
    if (!packId) {
      console.error('[webhook] transactions log skipped: unknown pack for session', session.id)
    } else {
      const { error: logError } = await supabase.from('transactions').insert({
        user_id: userId,
        type: 'purchase',
        credits_amount: creditsToAdd,
        pack_id: CREDIT_PACKS[packId].id,
        stripe_session_id: session.id,
        description: `Achat pack ${CREDIT_PACKS[packId].id}`,
      })
      if (logError) console.error('[webhook] transactions log failed:', logError.code)
    }
  }

  return NextResponse.json({ received: true })
}
