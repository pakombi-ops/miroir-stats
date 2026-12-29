import { NextRequest } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import { getSessionUser, jsonNoStore, readJsonBody, tooManyRequests, unauthorized } from '@/lib/api/guards'
import { getAdminClient } from '@/lib/supabase/admin'
import { rateLimit } from '@/lib/rate-limit'
import type { AnalysisResult, Criteria } from '@/lib/types'

// Modèle actif (legacy, retrait annoncé au plus tôt le 17/02/2027).
const MODEL = 'claude-sonnet-4-6'
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const RATE_LIMIT_PER_HOUR = 15
const MAX_BODY_BYTES = 2048

// Timeout explicite : un appel bloqué ne doit pas garder le crédit en suspens trop longtemps.
const anthropic = new Anthropic({ timeout: 30_000, maxRetries: 1 })

const SYSTEM_PROMPT = `Tu es un expert en démographie mondiale. Réponds UNIQUEMENT avec un objet JSON valide (sans markdown, sans backticks, sans texte avant ou après) ayant exactement cette structure :
{"percentage":<nombre décimal entre 0.000001 et 100>,"count":"<estimation ex: ~2,3 millions>","reasoning":"<2-3 phrases factuelles basées sur des données démographiques réelles>","confidence":"<faible|moyen|élevé>"}
IMPORTANT : Si une zone géographique est spécifiée, le percentage ET le count doivent être calculés PAR RAPPORT À LA POPULATION DE CETTE ZONE UNIQUEMENT, pas par rapport à la population mondiale. Par exemple, si la zone est "France" (68 millions), le percentage est sur 68 millions. Utilise des probabilités conditionnelles réalistes. Si aucun critère actif, retourne percentage: 100.`

// ---------------------------------------------------------------------------
// Validation : listes fermées reprises de components/analysis/CriteriaPanel.tsx
// et lib/types.ts (getDefaultCriteria). Union des modes « search » et « self » :
// l'onglet « Je suis » part des valeurs par défaut (« Tous », « Toutes »…).
// Aucune chaîne libre ne peut atteindre le prompt.
// ---------------------------------------------------------------------------
const ENUMS = {
  genre: ['Tous', 'Femme', 'Homme', 'Non-binaire'],
  revenuType: ['mensuel', 'annuel'],
  zone: ['Monde entier', 'France', 'Europe', 'Amérique du Nord', 'Asie', 'Afrique'],
  ethnie: ['Toutes', 'Blanche', 'Noire', 'Asiatique', 'Latino', 'Arabe', 'Métissée'],
  dejaMarie: ['Peu importe', 'Jamais marié(e)', 'Divorcé(e)', 'Veuf/Veuve'],
  tailleUnit: ['cm', 'pieds'],
  obesite: ['Peu importe', 'Non', 'Oui'],
  enfants: ['Peu importe', 'Sans enfants', 'Avec enfants', 'Non', 'Oui'],
  religion: ['Toutes', 'Athée / Agnostique', 'Chrétienne', 'Musulmane', 'Juive', 'Hindoue', 'Bouddhiste', 'Autre'],
  cheveuxCouleur: ['Toutes', 'Noirs', 'Bruns', 'Châtains', 'Blonds', 'Roux', 'Blancs / Gris', 'Autre'],
  yeuxCouleur: ['Toutes', 'Noirs', 'Marron', 'Noisette', 'Verts', 'Bleus', 'Gris', 'Autre'],
} as const satisfies Partial<Record<keyof Criteria, readonly string[]>>

// Bornes des curseurs de l'interface (revenu : maximum annuel, 240 000).
const INTS = {
  ageMin: [18, 80],
  ageMax: [18, 80],
  age: [18, 80],
  revenuMin: [0, 240_000],
  revenu: [0, 240_000],
  tailleMin: [0, 220],
  taille: [140, 220],
} as const satisfies Partial<Record<keyof Criteria, readonly [number, number]>>

const CRITERIA_KEYS = [...Object.keys(ENUMS), ...Object.keys(INTS)].sort()

type ProfileType = 'search' | 'self'

function parseCriteria(value: unknown): Criteria | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  if (keys.length !== CRITERIA_KEYS.length || !keys.every(k => CRITERIA_KEYS.includes(k))) return null

  const out: Record<string, string | number> = {}
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const v = input[key]
    if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) return null
    out[key] = v
  }
  for (const [key, [min, max]] of Object.entries(INTS)) {
    const v = input[key]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return null
    out[key] = v
  }
  const criteria = out as unknown as Criteria
  if (criteria.ageMin >= criteria.ageMax) return null
  return criteria
}

function parseProfileType(value: unknown): ProfileType | null {
  return value === 'search' || value === 'self' ? value : null
}

// Même empreinte qu'avant (clés triées) : les entrées existantes d'analysis_cache restent valides.
function buildCacheKey(criteria: Criteria, profileType: ProfileType): string {
  const sorted: Record<string, unknown> = {}
  for (const key of CRITERIA_KEYS) sorted[key] = criteria[key as keyof Criteria]
  return createHash('sha256').update(JSON.stringify({ profileType, criteria: sorted })).digest('hex')
}

// ---------------------------------------------------------------------------
// Prompt : mêmes critères que l'ancienne route, valeurs issues des listes fermées.
// ---------------------------------------------------------------------------
function buildUserPrompt(c: Criteria): string {
  const filters: string[] = []
  if (c.genre !== 'Tous') filters.push(`- Genre : ${c.genre}`)
  if (c.ageMin !== 18 || c.ageMax !== 80) filters.push(`- Âge : entre ${c.ageMin} et ${c.ageMax} ans`)
  if (c.revenuMin > 0) {
    filters.push(`- Revenu minimum : ${c.revenuMin.toLocaleString('fr-FR')} € / ${c.revenuType === 'mensuel' ? 'mois' : 'an'}`)
  }
  if (c.zone !== 'Monde entier') filters.push(`- Zone géographique : ${c.zone}`)
  if (c.ethnie !== 'Toutes') filters.push(`- Origine ethnique : ${c.ethnie}`)
  if (c.dejaMarie !== 'Peu importe') filters.push(`- Statut marital : ${c.dejaMarie}`)
  if (c.tailleMin > 0) {
    if (c.tailleUnit === 'cm') filters.push(`- Taille minimum : ${c.tailleMin} cm`)
    else {
      const feet = Math.floor(c.tailleMin / 30.48)
      const inches = Math.round((c.tailleMin / 30.48 - feet) * 12)
      filters.push(`- Taille minimum : ${feet}'${inches}"`)
    }
  }
  if (c.obesite !== 'Peu importe') filters.push(`- En obésité : ${c.obesite}`)

  const zone = c.zone !== 'Monde entier' ? c.zone : null
  if (filters.length === 0) {
    return 'Aucun critère spécifique — population mondiale complète. Retourne percentage: 100.'
  }
  return `Estime le pourcentage de la population ${zone ? `de la zone "${zone}"` : 'mondiale'} correspondant à ces critères :
${filters.join('\n')}

${zone ? `Base de calcul : population de "${zone}" uniquement. Le percentage et le count doivent refléter cette zone, pas le monde entier.` : ''}

Réponds uniquement en JSON strict.`
}

// ---------------------------------------------------------------------------
// Sortie : bornée et nettoyée, que la source soit le modèle ou le cache.
// ---------------------------------------------------------------------------
const CONFIDENCE = ['faible', 'moyen', 'élevé'] as const

function cleanOutputText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLength)
}

function sanitizeResult(value: unknown): AnalysisResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  const pct = typeof o.percentage === 'number' ? o.percentage
    : typeof o.percentage === 'string' ? Number(o.percentage) : NaN
  if (!Number.isFinite(pct)) return null
  const confidence = CONFIDENCE.find(c => c === o.confidence) ?? 'moyen'
  return {
    percentage: Math.min(100, Math.max(0, pct)),
    count: cleanOutputText(o.count, 80),
    reasoning: cleanOutputText(o.reasoning, 600),
    confidence,
  }
}

function parseModelText(raw: string): AnalysisResult | null {
  const stripped = raw.replace(/```json|```/g, '').trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return sanitizeResult(JSON.parse(stripped.slice(start, end + 1)))
  } catch {
    return null
  }
}

async function callModel(criteria: Criteria): Promise<AnalysisResult | null> {
  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 500,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildUserPrompt(criteria) }],
    })
    if (response.stop_reason !== 'end_turn') {
      console.error('[analyze] model stop_reason:', response.stop_reason)
      return null
    }
    const text = response.content.find(b => b.type === 'text')
    return text?.type === 'text' ? parseModelText(text.text) : null
  } catch (error) {
    console.error('[analyze] model error:', error instanceof Anthropic.APIError ? error.status : 'network/unknown')
    return null
  }
}

const unavailable = () => jsonNoStore({ error: 'Calcul temporairement indisponible', code: 'ANALYSIS_UNAVAILABLE' }, 503)

export async function POST(req: NextRequest) {
  // 1. Session obligatoire : l'identifiant vient de la session, jamais du corps.
  const user = await getSessionUser()
  if (!user) return unauthorized()

  // 2. Quota par utilisateur (fail-closed : limiteur indisponible = refus).
  if (!(await rateLimit('analyze', user.id, RATE_LIMIT_PER_HOUR, 3600))) return tooManyRequests()

  // 3. Corps borné et critères validés par listes fermées.
  const body = await readJsonBody(req, MAX_BODY_BYTES)
  const profileType = parseProfileType(body?.profileType)
  const criteria = parseCriteria(body?.criteria)
  if (!profileType || !criteria) return jsonNoStore({ error: 'Critères invalides' }, 400)

  let supabase: ReturnType<typeof getAdminClient>
  try {
    supabase = getAdminClient()
  } catch {
    console.error('[analyze] admin client unavailable')
    return unavailable()
  }

  const userId = user.id
  const cacheKey = buildCacheKey(criteria, profileType)
  const pctColumn = profileType === 'search' ? 'search_pct' : 'self_pct'

  const recordAnalysis = async (result: AnalysisResult) => {
    const { error } = await supabase.from('analyses').insert({
      user_id: userId, profile_type: profileType, criteria, result, [pctColumn]: result.percentage,
    })
    if (error) console.error('[analyze] analyses insert failed:', error.code)
  }

  let charged = false
  try {
    // 4. Cache : un résultat valide et non expiré est servi gratuitement.
    const { data: cached, error: cacheError } = await supabase
      .from('analysis_cache')
      .select('result_json')
      .eq('cache_key', cacheKey)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle()
    if (cacheError) console.error('[analyze] cache read failed:', cacheError.code)

    const cachedResult = cached ? sanitizeResult(cached.result_json) : null
    if (cachedResult) {
      const { error: hitError } = await supabase.rpc('increment_cache_hit', { p_cache_key: cacheKey })
      if (hitError) console.error('[analyze] increment_cache_hit failed:', hitError.code)
      await recordAnalysis(cachedResult)
      return jsonNoStore({ ...cachedResult, fromCache: true })
    }

    // 5. Pas de cache : débit AVANT l'appel payant.
    const { data: deducted, error: deductError } = await supabase.rpc('deduct_credit', { p_user_id: userId })
    if (deductError) {
      console.error('[analyze] deduct_credit failed:', deductError.code)
      return unavailable()
    }
    if (deducted !== true) {
      return jsonNoStore({ error: 'Crédits insuffisants', code: 'NO_CREDITS' }, 402)
    }
    charged = true

    // 6. Modèle + parsing ; en cas d'échec, remboursement.
    const result = await callModel(criteria)
    if (!result) {
      await refund(supabase, userId)
      charged = false
      return unavailable()
    }
    charged = false // crédit consommé : le résultat sera rendu quoi qu'il arrive ensuite

    // 7. Écritures best-effort : un échec n'empêche pas de rendre le résultat payé.
    try {
      const { error: upsertError } = await supabase.from('analysis_cache').upsert({
        cache_key: cacheKey,
        result_json: result,
        profile_type: profileType,
        hit_count: 1,
        expires_at: new Date(Date.now() + CACHE_TTL_MS).toISOString(),
      }, { onConflict: 'cache_key' })
      if (upsertError) console.error('[analyze] cache upsert failed:', upsertError.code)
      await recordAnalysis(result)
    } catch {
      console.error('[analyze] post-result writes failed')
    }

    return jsonNoStore(result)
  } catch {
    console.error('[analyze] unexpected error')
    if (charged) await refund(supabase, userId)
    return unavailable()
  }
}

async function refund(supabase: ReturnType<typeof getAdminClient>, userId: string) {
  try {
    const { error } = await supabase.rpc('refund_credit', { p_user_id: userId })
    if (error) console.error('[analyze] REFUND FAILED for user', userId, error.code)
  } catch {
    console.error('[analyze] REFUND FAILED (exception) for user', userId)
  }
}
