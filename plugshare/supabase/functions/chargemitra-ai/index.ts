import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

type ChatRequest = {
  question: string
  vehicle_id?: string | null
  charger_id?: string | null
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405)

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const openAiKey = Deno.env.get('OPENAI_API_KEY')
  if (!supabaseUrl || !anonKey) {
    return jsonResponse({ error: 'Supabase function configuration is missing.' }, 503)
  }
  if (!openAiKey) {
    return jsonResponse({ error: 'ChargeMitra AI is not configured. Add the OPENAI_API_KEY Supabase secret.' }, 503)
  }

  const authorization = request.headers.get('Authorization')
  if (!authorization?.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Sign in to use ChargeMitra AI.' }, 401)
  }

  const supabase = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return jsonResponse({ error: 'Your session expired. Sign in again.' }, 401)

  let body: ChatRequest
  try {
    body = await request.json() as ChatRequest
  } catch {
    return jsonResponse({ error: 'Request body must be valid JSON.' }, 400)
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Request body must be a JSON object.' }, 400)
  }
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  if (!question || question.length > 1200) {
    return jsonResponse({ error: 'Enter a question of 1 to 1200 characters.' }, 400)
  }
  const vehicleId = body.vehicle_id ?? null
  const chargerId = body.charger_id ?? null
  if ((vehicleId !== null && (typeof vehicleId !== 'string' || !uuidPattern.test(vehicleId)))
    || (chargerId !== null && (typeof chargerId !== 'string' || !uuidPattern.test(chargerId)))) {
    return jsonResponse({ error: 'Vehicle or charger selection is invalid.' }, 400)
  }

  let vehicleContext: Record<string, unknown> | null = null
  if (vehicleId) {
    const { data: vehicle, error } = await supabase
      .from('vehicles')
      .select('brand,model,usable_battery_kwh,max_ac_kw,max_dc_kw,connector_types')
      .eq('id', vehicleId)
      .eq('owner_id', user.id)
      .maybeSingle()
    if (error) return jsonResponse({ error: 'Could not load the selected EV from your account.' }, 500)
    if (!vehicle) return jsonResponse({ error: 'The selected EV was not found in your account.' }, 404)
    vehicleContext = vehicle
  }

  let chargerContext: Record<string, unknown> | null = null
  if (chargerId) {
    const { data: charger, error } = await supabase
      .from('chargers')
      .select('id,provider_id,name,charger_type,rated_power_kw,site_power_limit_kw,connector_type,price_per_kwh')
      .eq('id', chargerId)
      .eq('is_active', true)
      .maybeSingle()
    if (error) return jsonResponse({ error: 'Could not load the selected active charger.' }, 500)
    if (!charger) return jsonResponse({ error: 'The selected charger is not available.' }, 404)

    const { data: provider, error: providerError } = await supabase
      .from('providers')
      .select('business_name')
      .eq('id', charger.provider_id)
      .maybeSingle()
    if (providerError) return jsonResponse({ error: 'Could not load the charger host details.' }, 500)
    chargerContext = {
      name: charger.name,
      charger_type: charger.charger_type,
      rated_power_kw: charger.rated_power_kw,
      site_power_limit_kw: charger.site_power_limit_kw,
      connector_type: charger.connector_type,
      price_per_kwh: charger.price_per_kwh,
      provider_name: provider?.business_name ?? null,
    }
  }

  const context = JSON.stringify({ vehicle: vehicleContext, charger: chargerContext })
  let openAiResponse: Response
  try {
    openAiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(25_000),
      headers: {
        Authorization: `Bearer ${openAiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.3,
        max_tokens: 350,
        messages: [
          {
            role: 'system',
            content: [
              'You are ChargeMitra AI, a concise and friendly assistant for EV charging.',
              'Answer general questions about AC/DC charging and connectors. For compatibility, explain that exact connector support must match and use the provided database context when available.',
              'Use only the supplied vehicle and charger details for user-specific claims. If a detail is missing, say so. Never invent charger availability, a booking, a price, or vehicle specifications.',
              'Do not calculate a bill or promise exact charge time; the website calculates charging estimates from its database values.',
              `Selected database context: ${context}`,
            ].join(' '),
          },
          { role: 'user', content: question },
        ],
      }),
    })
  } catch {
    return jsonResponse({ error: 'Could not connect to the AI service. Please try again.' }, 502)
  }

  let result: {
    choices?: Array<{ message?: { content?: unknown } }>
    error?: { message?: unknown }
  }
  try {
    result = await openAiResponse.json() as typeof result
  } catch {
    return jsonResponse({ error: 'The AI service returned an invalid response. Please try again.' }, 502)
  }

  if (!openAiResponse.ok) {
    const message = typeof result.error?.message === 'string' ? result.error.message : 'AI response failed.'
    return jsonResponse({ error: message }, openAiResponse.status === 429 ? 429 : 502)
  }

  const answer = result.choices?.[0]?.message?.content
  if (typeof answer !== 'string' || !answer.trim()) {
    return jsonResponse({ error: 'The AI service returned an empty answer. Please try again.' }, 502)
  }
  return jsonResponse({ answer: answer.trim() })
})
