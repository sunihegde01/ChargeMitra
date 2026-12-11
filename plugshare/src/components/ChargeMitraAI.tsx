import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Bot, ChevronLeft, MessageCircle, Send, Sparkles, X, Zap } from 'lucide-react'
import { Link } from 'react-router-dom'
import { clearSelectedChargerId, getSelectedChargerId, setSelectedChargerId } from '../chargerPreference'
import { useAuth } from '../context/AuthContext'
import { getDefaultVehicleId } from '../vehiclePreference'
import { supabase } from '../supabase'

type Vehicle = {
  id: string
  brand: string
  model: string
  usable_battery_kwh: number
  max_ac_kw: number
  max_dc_kw: number
  connector_types: string[]
}

type Charger = {
  id: string
  provider_id: string
  name: string
  charger_type: string
  rated_power_kw: number
  site_power_limit_kw: number | null
  connector_type: string
  price_per_kwh: number
}

type Provider = { id: string; business_name: string }
type ChatMessage = { id: number; role: 'user' | 'assistant'; content: string }
type Mode = 'menu' | 'prediction' | 'chat'

const welcomeMessage = "Hello! I'm ChargeMitra AI. How can I help you?"
const fieldClass = 'w-full rounded-[var(--radius-input)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-text)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]'

function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  if (!hours) return `${remainingMinutes} min`
  return remainingMinutes ? `${hours} hr ${remainingMinutes} min` : `${hours} hr`
}

function normalizeConnector(connector: string): string {
  return connector.toLowerCase().replace(/[\s_-]/g, '')
}

export default function ChargeMitraAI() {
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<Mode>('menu')
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [chargers, setChargers] = useState<Charger[]>([])
  const [providers, setProviders] = useState<Record<string, Provider>>({})
  const [vehicleId, setVehicleId] = useState('')
  const [chargerId, setChargerId] = useState('')
  const [currentPercent, setCurrentPercent] = useState('20')
  const [targetPercent, setTargetPercent] = useState('80')
  const [prediction, setPrediction] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [question, setQuestion] = useState('')
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')
  const nextMessageId = useRef(0)
  const messagesEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    if (!user) return

    const activeUser = user
    let active = true
    async function loadCatalog() {
      setCatalogLoading(true)
      setCatalogError('')
      const [vehicleResult, chargerResult] = await Promise.all([
        supabase
          .from('vehicles')
          .select('id,brand,model,usable_battery_kwh,max_ac_kw,max_dc_kw,connector_types')
          .eq('owner_id', activeUser.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('chargers')
          .select('id,provider_id,name,charger_type,rated_power_kw,site_power_limit_kw,connector_type,price_per_kwh')
          .eq('is_active', true)
          .order('name')
          .limit(200),
      ])
      if (!active) return
      if (vehicleResult.error || chargerResult.error) {
        setCatalogError(vehicleResult.error?.message ?? chargerResult.error?.message ?? 'Could not load your vehicle and charger options.')
        setCatalogLoading(false)
        return
      }

      const vehicleRows = (vehicleResult.data ?? []) as Vehicle[]
      const chargerRows = (chargerResult.data ?? []) as Charger[]
      setVehicles(vehicleRows)
      setChargers(chargerRows)
      setVehicleId((current) => vehicleRows.some((vehicle) => vehicle.id === current)
        ? current
        : vehicleRows.some((vehicle) => vehicle.id === getDefaultVehicleId(activeUser.id))
          ? getDefaultVehicleId(activeUser.id)
          : vehicleRows[0]?.id ?? '')

      const savedChargerId = getSelectedChargerId(activeUser.id)
      const nextChargerId = chargerRows.some((charger) => charger.id === savedChargerId)
        ? savedChargerId
        : chargerRows[0]?.id ?? ''
      setChargerId(nextChargerId)
      if (nextChargerId) setSelectedChargerId(activeUser.id, nextChargerId)

      const providerIds = [...new Set(chargerRows.map((charger) => charger.provider_id))]
      if (providerIds.length) {
        const { data: providerRows, error } = await supabase
          .from('providers')
          .select('id,business_name')
          .in('id', providerIds)
        if (!active) return
        if (error) setCatalogError(error.message)
        else {
          setProviders(Object.fromEntries(
            ((providerRows ?? []) as Provider[]).map((provider) => [provider.id, provider]),
          ))
        }
      } else {
        setProviders({})
      }
      setCatalogLoading(false)
    }

    void loadCatalog().catch((error: unknown) => {
      if (!active) return
      setCatalogError(error instanceof Error ? error.message : 'Could not load your vehicle and charger options.')
      setCatalogLoading(false)
    })
    return () => {
      active = false
    }
  }, [open, user])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, sending])

  const selectedVehicle = vehicles.find((vehicle) => vehicle.id === vehicleId)
  const selectedCharger = chargers.find((charger) => charger.id === chargerId)

  function changeCharger(nextChargerId: string) {
    setChargerId(nextChargerId)
    if (!user) return
    if (nextChargerId) setSelectedChargerId(user.id, nextChargerId)
    else clearSelectedChargerId(user.id)
  }

  function addMessage(role: ChatMessage['role'], content: string) {
    nextMessageId.current += 1
    setMessages((current) => [...current, { id: nextMessageId.current, role, content }])
  }

  function openMode(nextMode: Exclude<Mode, 'menu'>) {
    setMode(nextMode)
    setChatError('')
    setPrediction('')
    if (nextMode === 'chat' && !messages.length) addMessage('assistant', welcomeMessage)
  }

  function predictCharging(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPrediction('')
    if (!selectedVehicle || !selectedCharger) {
      setPrediction('Select both your EV and a charger to see an estimate.')
      return
    }

    const current = Number(currentPercent)
    const target = Number(targetPercent)
    const capacityKwh = Number(selectedVehicle.usable_battery_kwh)
    const chargerPowerKw = Number(selectedCharger.rated_power_kw)
    const vehiclePowerKw = Number(
      selectedCharger.charger_type.toUpperCase() === 'DC'
        ? selectedVehicle.max_dc_kw
        : selectedVehicle.max_ac_kw,
    )
    const sitePowerKw = Number(selectedCharger.site_power_limit_kw) || chargerPowerKw
    const pricePerKwh = Number(selectedCharger.price_per_kwh)

    if (!Number.isFinite(current) || !Number.isFinite(target) || current < 0 || current > 100 || target > 100 || target <= current) {
      setPrediction('Enter a current battery level from 0% and a higher target level up to 100%.')
      return
    }
    if ([capacityKwh, chargerPowerKw, vehiclePowerKw, pricePerKwh].some((value) => !Number.isFinite(value) || value <= 0)) {
      setPrediction('There is not enough valid vehicle or charger information to calculate an estimate.')
      return
    }

    const connectorMatches = selectedVehicle.connector_types.some((connector) =>
      normalizeConnector(connector) === normalizeConnector(selectedCharger.connector_type),
    )
    if (!connectorMatches) {
      setPrediction(`The selected EV connector (${selectedVehicle.connector_types.join(', ') || 'not listed'}) does not match this charger's ${selectedCharger.connector_type} connector.`)
      return
    }

    const compatiblePowerKw = Math.min(chargerPowerKw, vehiclePowerKw, sitePowerKw)
    const energyKwh = capacityKwh * ((target - current) / 100)
    const durationMinutes = Math.ceil((energyKwh / compatiblePowerKw) * 60)
    const cost = energyKwh * pricePerKwh
    const providerName = providers[selectedCharger.provider_id]?.business_name
    setPrediction(
      `Estimated charging time: ${formatDuration(durationMinutes)}\n`
      + `Energy needed: ${energyKwh.toFixed(2)} kWh at up to ${compatiblePowerKw.toFixed(1)} kW\n`
      + `Estimated cost: ₹${cost.toFixed(2)} at ₹${pricePerKwh.toFixed(2)}/kWh`
      + (providerName ? ` (${providerName})` : '')
      + '\n\nThis is an ideal estimate. Actual charging time and energy can vary with the vehicle, battery, and power supply.',
    )
  }

  async function sendQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const message = question.trim()
    if (!message || sending) return
    if (!user) {
      setChatError('Sign in to use ChargeMitra AI chat.')
      return
    }

    setQuestion('')
    setChatError('')
    addMessage('user', message)
    setSending(true)
    try {
      const { data, error } = await supabase.functions.invoke<{ answer: string }>('chargemitra-ai', {
        body: { question: message, vehicle_id: vehicleId || null, charger_id: chargerId || null },
      })
      if (error) throw new Error(error.message)
      if (!data || typeof data.answer !== 'string' || !data.answer.trim()) {
        throw new Error('ChargeMitra AI returned an empty answer. Please try again.')
      }
      addMessage('assistant', data.answer)
    } catch (error) {
      setChatError(error instanceof Error ? error.message : 'Could not get an AI response. Please try again.')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="fixed bottom-4 right-4 z-50">
      {open && (
        <section
          aria-labelledby="chargemitra-ai-title"
          aria-modal="false"
          className="mb-3 flex h-[min(680px,calc(100dvh-6rem))] w-[calc(100vw-2rem)] max-w-sm flex-col overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] shadow-2xl shadow-[var(--color-brand)]/20"
          id="chargemitra-ai-panel"
          role="dialog"
        >
          <header className="flex items-center justify-between bg-[var(--color-brand)] px-4 py-3 text-white">
            <div className="flex items-center gap-2">
              <span className="grid size-9 place-items-center rounded-full bg-white/10">
                <Bot aria-hidden="true" className="size-5 text-[var(--color-accent)]" />
              </span>
              <div>
                <h2 className="font-display font-semibold" id="chargemitra-ai-title">ChargeMitra AI</h2>
                <p className="text-xs text-white/75">EV charging assistant</p>
              </div>
            </div>
            <button aria-label="Close ChargeMitra AI" className="rounded-lg p-2 text-white hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white" onClick={() => setOpen(false)} type="button">
              <X aria-hidden="true" className="size-5" />
            </button>
          </header>

          {mode === 'menu' ? (
            <div className="flex-1 overflow-y-auto p-4">
              <div className="max-w-[90%] rounded-2xl rounded-tl-sm bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text)]">{welcomeMessage}</div>
              <p className="mt-5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Choose an option</p>
              <div className="mt-2 grid gap-2">
                <button className="flex items-center gap-3 rounded-xl border border-[var(--color-border)] p-3 text-left text-sm font-medium text-[var(--color-text)] hover:border-[var(--color-brand)] hover:bg-[var(--color-bg)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]" onClick={() => openMode('prediction')} type="button">
                  <Zap aria-hidden="true" className="size-5 shrink-0 text-[var(--color-brand)]" />
                  Charging Time &amp; Cost Prediction
                </button>
                <button className="flex items-center gap-3 rounded-xl border border-[var(--color-border)] p-3 text-left text-sm font-medium text-[var(--color-text)] hover:border-[var(--color-brand)] hover:bg-[var(--color-bg)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]" onClick={() => openMode('chat')} type="button">
                  <Sparkles aria-hidden="true" className="size-5 shrink-0 text-[var(--color-brand)]" />
                  Chat &amp; Charger Compatibility
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b border-[var(--color-border)] px-3 py-2">
                <button aria-label="Back to ChargeMitra AI options" className="rounded-lg p-2 text-[var(--color-brand)] hover:bg-[var(--color-surface-muted)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]" onClick={() => setMode('menu')} type="button">
                  <ChevronLeft aria-hidden="true" className="size-5" />
                </button>
                <p className="text-sm font-semibold text-[var(--color-text)]">{mode === 'prediction' ? 'Charging estimate' : 'EV charging chat'}</p>
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                {!user ? (
                  <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg)] p-4 text-sm">
                    <p className="text-[var(--color-text)]">Sign in to use your saved EV and charger data with ChargeMitra AI.</p>
                    <Link className="mt-3 inline-flex font-semibold text-[var(--color-brand)] underline" to="/login" onClick={() => setOpen(false)}>Sign in</Link>
                  </div>
                ) : (
                  <>
                    {catalogLoading && <p className="text-sm text-[var(--color-text-muted)]" role="status">Loading your EVs and chargers…</p>}
                    {catalogError && <p className="rounded-xl bg-red-50 p-3 text-sm text-red-800" role="alert">{catalogError}</p>}
                    {!catalogLoading && !catalogError && (
                      <div className="grid gap-3">
                        <label className="grid gap-1 text-xs font-medium text-[var(--color-text)]">
                          Your EV
                          <select className={fieldClass} onChange={(event) => setVehicleId(event.target.value)} value={vehicleId}>
                            <option value="">Select an EV</option>
                            {vehicles.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.brand} {vehicle.model}</option>)}
                          </select>
                        </label>
                        <label className="grid gap-1 text-xs font-medium text-[var(--color-text)]">
                          Charger
                          <select className={fieldClass} onChange={(event) => changeCharger(event.target.value)} value={chargerId}>
                            <option value="">Select a charger</option>
                            {chargers.map((charger) => (
                              <option key={charger.id} value={charger.id}>
                                {charger.name} · {providers[charger.provider_id]?.business_name ?? 'Host'} · ₹{charger.price_per_kwh}/kWh
                              </option>
                            ))}
                          </select>
                        </label>
                        {!vehicles.length && <p className="text-xs text-[var(--color-text-muted)]">Add an EV on your dashboard to personalize estimates and compatibility answers.</p>}
                        {!chargers.length && <p className="text-xs text-[var(--color-text-muted)]">No active chargers are listed right now.</p>}
                      </div>
                    )}

                    {mode === 'prediction' && (
                      <form className="grid gap-3" onSubmit={predictCharging}>
                        <div className="grid grid-cols-2 gap-3">
                          <label className="grid gap-1 text-xs font-medium text-[var(--color-text)]">
                            Current battery (%)
                            <input className={fieldClass} max="100" min="0" onChange={(event) => setCurrentPercent(event.target.value)} required type="number" value={currentPercent} />
                          </label>
                          <label className="grid gap-1 text-xs font-medium text-[var(--color-text)]">
                            Target battery (%)
                            <input className={fieldClass} max="100" min="1" onChange={(event) => setTargetPercent(event.target.value)} required type="number" value={targetPercent} />
                          </label>
                        </div>
                        <button className="min-h-10 rounded-[var(--radius-btn)] bg-[var(--color-brand)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--color-brand-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)] focus-visible:outline-offset-2 disabled:opacity-50" disabled={catalogLoading || !selectedVehicle || !selectedCharger} type="submit">
                          Calculate estimate
                        </button>
                        {prediction && <p className="whitespace-pre-line rounded-xl border border-[var(--color-border)] bg-[var(--color-bg)] p-3 text-sm text-[var(--color-text)]" role="status">{prediction}</p>}
                      </form>
                    )}

                    {mode === 'chat' && (
                      <>
                        <div className="space-y-3">
                          {messages.map((message) => (
                            <div className={`max-w-[90%] whitespace-pre-line rounded-2xl p-3 text-sm ${message.role === 'user' ? 'ml-auto rounded-tr-sm bg-[var(--color-brand)] text-white' : 'rounded-tl-sm bg-[var(--color-surface-muted)] text-[var(--color-text)]'}`} key={message.id}>
                              {message.content}
                            </div>
                          ))}
                          {sending && <p className="max-w-[90%] rounded-2xl rounded-tl-sm bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-muted)]" role="status">ChargeMitra AI is thinking…</p>}
                          <div ref={messagesEndRef} />
                        </div>
                        {chatError && <p className="rounded-xl bg-red-50 p-3 text-xs text-red-800" role="alert">{chatError}</p>}
                      </>
                    )}
                  </>
                )}
              </div>

              {mode === 'chat' && user && (
                <form className="flex items-end gap-2 border-t border-[var(--color-border)] p-3" onSubmit={(event) => void sendQuestion(event)}>
                  <textarea aria-label="Ask ChargeMitra AI about EV charging" className={`${fieldClass} max-h-24 min-h-11 resize-y`} maxLength={1200} onChange={(event) => setQuestion(event.target.value)} placeholder="Ask about charging or compatibility…" required rows={2} value={question} />
                  <button aria-label="Send message" className="grid size-11 shrink-0 place-items-center rounded-[var(--radius-btn)] bg-[var(--color-brand)] text-white hover:bg-[var(--color-brand-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)] focus-visible:outline-offset-2 disabled:opacity-50" disabled={sending || !question.trim()} type="submit">
                    <Send aria-hidden="true" className="size-4" />
                  </button>
                </form>
              )}
            </>
          )}
        </section>
      )}

      <button aria-controls={open ? 'chargemitra-ai-panel' : undefined} aria-expanded={open} aria-label={open ? 'Close ChargeMitra AI' : 'Open ChargeMitra AI'} className="ml-auto flex min-h-12 items-center gap-2 rounded-full bg-[var(--color-brand)] px-5 py-3 text-sm font-semibold text-white shadow-lg shadow-[var(--color-brand)]/20 transition hover:bg-[var(--color-brand-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-focus)] focus-visible:outline-offset-2 motion-reduce:transition-none" onClick={() => setOpen((current) => !current)} type="button">
        {open ? <X aria-hidden="true" className="size-5" /> : <MessageCircle aria-hidden="true" className="size-5" />}
        <span>ChargeMitra AI</span>
      </button>
    </div>
  )
}
