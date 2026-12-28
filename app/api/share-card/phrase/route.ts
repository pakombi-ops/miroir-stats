import { NextRequest } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import {
  getSessionUser, jsonNoStore, numberInRange, readJsonBody, tooManyRequests, unauthorized,
} from '@/lib/api/guards'
import { rateLimit } from '@/lib/rate-limit'

const client = new Anthropic()

export async function POST(req: NextRequest) {
  // Route payante (API Anthropic) : session obligatoire + quota par utilisateur.
  const user = await getSessionUser()
  if (!user) return unauthorized()
  if (!(await rateLimit('phrase', user.id, 20, 3600))) return tooManyRequests()

  const body = await readJsonBody(req)
  const ratio = numberInRange(body?.ratio, 0, 1e9)
  const searchPct = numberInRange(body?.searchPct, 0, 100)
  const selfPct = numberInRange(body?.selfPct, 0, 100)

  if (!ratio || searchPct === null || selfPct === null) {
    return jsonNoStore({ error: 'Paramètres invalides' }, 400)
  }

  try {
    const message = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 80,
      system: `Tu es le copywriter de MiroirStats, une app qui calcule le "ratio d'exigence" en amour.
Style : percutant, légèrement provocateur, jamais méchant. Humour noir bienveillant.
Génère UNE SEULE phrase en français, max 15 mots. Pas de guillemets, pas d'explication.
La phrase doit être mémorable, shareable, cinglante mais vraie.
Réponds UNIQUEMENT avec la phrase, rien d'autre.`,
      messages: [{
        role: 'user',
        // Uniquement des nombres validés : aucune chaîne fournie par le client n'atteint le prompt.
        content: `Ratio : ${ratio}x. Je cherche ${searchPct}% de la pop., je représente ${selfPct}%. Génère la phrase choc.`,
      }],
    })

    const raw = message.content[0].type === 'text' ? message.content[0].text : ''
    const phrase = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)

    return jsonNoStore({ phrase })
  } catch (error) {
    console.error('[share-card/phrase]', error instanceof Error ? error.message : 'unknown error')
    return jsonNoStore({ error: 'Erreur serveur' }, 500)
  }
}
