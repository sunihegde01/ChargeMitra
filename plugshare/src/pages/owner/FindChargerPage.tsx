import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { MapPinOff } from 'lucide-react'
import { Link } from 'react-router-dom'
import { ChargerMap } from '../../components/ChargerMap'
import { SarvamSearch, type ChargerSearchFilters } from '../../components/SarvamSearch'
import { EmptyState, Skeleton, Spinner, StatusPill } from '../../components/ui'
import { clearSelectedChargerId, getSelectedChargerId, setSelectedChargerId as saveSelectedChargerId } from '../../chargerPreference'
import { useAuth } from '../../context/AuthContext'
import { parsePoint, type Point } from '../../location'
import { getDefaultVehicleId, setDefaultVehicleId } from '../../vehiclePreference'
import { formatDatabaseError, supabase } from '../../supabase'

type Provider = {
  id: string
  business_name: string
  business_type: string | null
  address: string | null
  location: unknown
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

type Vehicle = { id: string; brand: string; model: string; max_ac_kw: number; max_dc_kw: number }
type RoadDistanceResponse = {
  code?: string
  distances?: Array<Array<number | null>>
}
const fieldClass = 'rounded-xl border border-slate-300 bg-white px-4 py-3 outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15'
const businessTypes = [
  { value: 'HOTEL', label: 'Hotel' },
  { value: 'PUBLIC_PARKING', label: 'Public parking slot' },
  { value: 'PRIVATE_HOME', label: 'Private home' },
]

function toLocalInput(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
}

function getMinimumStartTime(): Date {
  const now = new Date()
  now.setSeconds(0, 0)
  now.setMinutes(now.getMinutes() + 5)
  return now
}

function formatRoadDistance(distanceMeters: number): string {
  return distanceMeters < 1000
    ? `${Math.round(distanceMeters)} m`
    : `${(distanceMeters / 1000).toFixed(1)} km`
}

export default function FindChargerPage() {
  const { user } = useAuth()
  const [chargers, setChargers] = useState<Charger[]>([])
  const [providers, setProviders] = useState<Provider[]>([])
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [search, setSearch] = useState('')
  const [businessTypeFilters, setBusinessTypeFilters] = useState<string[]>([])
  const [searchCenter, setSearchCenter] = useState<Point>({ lat: 20.5937, lng: 78.9629 })
  const [distanceOrigin, setDistanceOrigin] = useState<Point | null>(null)
  const [userLocation, setUserLocation] = useState<Point | null>(null)
  const [roadDistances, setRoadDistances] = useState<Record<string, number | null>>({})
  const [roadDistanceStatus, setRoadDistanceStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [pickingLocation, setPickingLocation] = useState(false)
  const [locating, setLocating] = useState(false)
  const [searchFilters, setSearchFilters] = useState<ChargerSearchFilters | null>(null)
  const [selectedChargerId, setSelectedChargerId] = useState(() => user ? getSelectedChargerId(user.id) : '')
  const [vehicleId, setVehicleId] = useState('')
  const [startsAt, setStartsAt] = useState('')
  const [endsAt, setEndsAt] = useState('')
  const [minimumStartAt, setMinimumStartAt] = useState(() => toLocalInput(getMinimumStartTime()))
  const [chargersLoading, setChargersLoading] = useState(true)
  const [chargerLoadError, setChargerLoadError] = useState('')
  const [savingId, setSavingId] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const [successMessage, setSuccessMessage] = useState('')

  const loadChargers = useCallback(async () => {
    if (!user) {
      setChargersLoading(false)
      return
    }
    setChargersLoading(true)
    setChargerLoadError('')
    setErrorMessage('')
    try {
      const [chargerResult, providerResult, vehicleResult] = await Promise.all([
        supabase.from('chargers').select('id,provider_id,name,charger_type,rated_power_kw,site_power_limit_kw,connector_type,price_per_kwh').eq('is_active', true),
        supabase.from('providers').select('id,business_name,business_type,address,location'),
        supabase.from('vehicles').select('id,brand,model,max_ac_kw,max_dc_kw').eq('owner_id', user.id),
      ])

      const firstError = chargerResult.error ?? providerResult.error ?? vehicleResult.error
      if (firstError) {
        const message = formatDatabaseError(firstError, 'Could not load charging points.')
        setChargerLoadError(message)
        setErrorMessage(message)
        return
      }
      setChargers(chargerResult.data ?? [])
      setProviders((providerResult.data ?? []) as Provider[])
      const vehicleRows = vehicleResult.data ?? []
      setVehicles(vehicleRows)
      const savedVehicleId = getDefaultVehicleId(user.id)
      const nextDefaultVehicleId = vehicleRows.some((vehicle) => vehicle.id === savedVehicleId)
        ? savedVehicleId
        : vehicleRows[0]?.id ?? ''
      setVehicleId(nextDefaultVehicleId)
      if (nextDefaultVehicleId && savedVehicleId !== nextDefaultVehicleId) {
        setDefaultVehicleId(user.id, nextDefaultVehicleId)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load charging points.'
      setChargerLoadError(message)
      setErrorMessage(message)
    } finally {
      setChargersLoading(false)
    }
  }, [user])

  useEffect(() => {
    void loadChargers()
  }, [loadChargers])

  useEffect(() => {
    if (!distanceOrigin) {
      setRoadDistances({})
      setRoadDistanceStatus('idle')
      return
    }
    const origin = distanceOrigin

    const destinationsByProvider = new Map<string, Point>()
    for (const provider of providers) {
      const point = parsePoint(provider.location)
      if (point) destinationsByProvider.set(provider.id, point)
    }
    const destinations = [...destinationsByProvider.entries()]
    if (!destinations.length) {
      setRoadDistances({})
      setRoadDistanceStatus('ready')
      return
    }

    const controller = new AbortController()
    async function loadRoadDistances() {
      setRoadDistances({})
      setRoadDistanceStatus('loading')
      setErrorMessage('')
      const nextDistances: Record<string, number | null> = {}

      try {
        for (let start = 0; start < destinations.length; start += 50) {
          const batch = destinations.slice(start, start + 50)
          const coordinates = [
            `${origin.lng},${origin.lat}`,
            ...batch.map(([, point]) => `${point.lng},${point.lat}`),
          ].join(';')
          const destinationIndexes = batch.map((_, index) => index + 1).join(';')
          const response = await fetch(
            `https://router.project-osrm.org/table/v1/driving/${coordinates}?sources=0&destinations=${destinationIndexes}&annotations=distance`,
            { signal: controller.signal },
          )
          if (!response.ok) throw new Error(`Driving-distance lookup failed (${response.status}).`)
          const result = await response.json() as RoadDistanceResponse
          const row = result.distances?.[0]
          if (result.code !== 'Ok' || !row || row.length !== batch.length) {
            throw new Error('Could not calculate driving distances for the charging points.')
          }
          batch.forEach(([providerId], index) => {
            nextDistances[providerId] = row[index]
          })
        }

        if (!controller.signal.aborted) {
          setRoadDistances(nextDistances)
          setRoadDistanceStatus('ready')
        }
      } catch (error) {
        if (controller.signal.aborted) return
        setRoadDistanceStatus('error')
        setErrorMessage(error instanceof Error ? error.message : 'Could not calculate driving distances.')
      }
    }

    void loadRoadDistances()
    return () => controller.abort()
  }, [distanceOrigin, providers])

  const visibleChargers = useMemo(() => {
    const hasStructuredFilters = Boolean(searchFilters && Object.values(searchFilters).some((value) => value !== null))
    const term = hasStructuredFilters ? '' : search.trim().toLowerCase()
    const matchesSearch = term ? chargers.filter((charger) => {
      const provider = providers.find((item) => item.id === charger.provider_id)
      return [charger.name, charger.charger_type, charger.connector_type, provider?.business_name, provider?.business_type, provider?.address]
        .some((value) => value?.toLowerCase().includes(term))
    }) : chargers
    const filteredChargers = matchesSearch.filter((charger) => {
      const provider = providers.find((item) => item.id === charger.provider_id)
      const businessTypeMatches = !businessTypeFilters.length || businessTypeFilters.includes(provider?.business_type ?? '')
      const locationMatches = !searchFilters?.location
        || [provider?.business_name, provider?.address]
          .some((value) => value?.toLowerCase().includes(searchFilters.location!.toLowerCase()))
      const connectorMatches = !searchFilters?.connector_type
        || charger.connector_type.toLowerCase().includes(searchFilters.connector_type.toLowerCase())
      const powerMatches = searchFilters?.minimum_power_kw == null
        || Number(charger.rated_power_kw) >= searchFilters.minimum_power_kw
      const priceMatches = searchFilters?.maximum_price_per_unit == null
        || Number(charger.price_per_kwh) <= searchFilters.maximum_price_per_unit
      return businessTypeMatches && locationMatches && connectorMatches && powerMatches && priceMatches
    })
    return filteredChargers.map((charger) => {
      const provider = providers.find((item) => item.id === charger.provider_id)
      const point = provider ? parsePoint(provider.location) : null
      return {
        charger,
        point,
        distance: provider && roadDistanceStatus === 'ready' ? roadDistances[provider.id] ?? null : null,
      }
    }).sort((first, second) => distanceOrigin
      ? (first.distance ?? Number.POSITIVE_INFINITY) - (second.distance ?? Number.POSITIVE_INFINITY)
      : 0)
  }, [chargers, providers, search, searchFilters, businessTypeFilters, distanceOrigin, roadDistances, roadDistanceStatus])

  const mappedChargers = useMemo(() => visibleChargers.flatMap(({ charger, point, distance }) => point ? [{
    charger,
    point,
    distance,
  }] : []), [visibleChargers])
  const nearbyChargers = useMemo(() => mappedChargers.slice(0, 10), [mappedChargers])
  const pins = useMemo(() => nearbyChargers.map(({ charger, point, distance }) => ({
      id: charger.id,
      lat: point.lat,
      lng: point.lng,
      name: charger.name,
      pricePerKwh: Number(charger.price_per_kwh),
      distanceLabel: distance === null ? null : `${formatRoadDistance(distance)} drive`,
    })), [nearbyChargers])
  const nearestMappedChargerId = roadDistanceStatus === 'ready'
    ? nearbyChargers.find(({ distance }) => distance !== null)?.charger.id
    : undefined
  const selectedCharger = nearbyChargers.find(({ charger }) => charger.id === selectedChargerId)

  useEffect(() => {
    if (!chargersLoading && selectedChargerId && !nearbyChargers.some(({ charger }) => charger.id === selectedChargerId)) {
      setSelectedChargerId('')
    }
  }, [chargersLoading, nearbyChargers, selectedChargerId])

  useEffect(() => {
    if (!user) return
    if (selectedChargerId) saveSelectedChargerId(user.id, selectedChargerId)
    else clearSelectedChargerId(user.id)
  }, [selectedChargerId, user])

  function applySearch(query: string, filters: ChargerSearchFilters) {
    setSearch(query)
    setSearchFilters(filters)
    if (filters.date) {
      let start = new Date(`${filters.date}T${filters.time || '09:00'}`)
      if (!Number.isNaN(start.getTime())) {
        const minimumStart = getMinimumStartTime()
        if (start.getTime() < minimumStart.getTime()) {
          start = minimumStart
        }
        const end = new Date(start.getTime() + 60 * 60 * 1000)
        setMinimumStartAt(toLocalInput(minimumStart))
        setStartsAt(toLocalInput(start))
        setEndsAt(toLocalInput(end))
      }
    }
  }

  function selectMapLocation(point: Point) {
    setErrorMessage('')
    setSuccessMessage('Map location selected. Nearby charging points are sorted by driving distance.')
    setDistanceOrigin(point)
    setUserLocation(point)
    setSearchCenter(point)
    setPickingLocation(false)
  }

  function handleMapLocationSelect(point: Point) {
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)
      || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
      setErrorMessage('The selected map location is invalid. Please select another point.')
      return
    }
    selectMapLocation(point)
  }

  function useMyLocation() {
    setErrorMessage('')
    setSuccessMessage('')
    if (!navigator.geolocation) {
      setErrorMessage('Location access is not supported by this browser.')
      return
    }
    if (!window.isSecureContext) {
      setErrorMessage('Location access requires a secure connection. Open this site on localhost or HTTPS.')
      return
    }

    setLocating(true)
    try {
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => {
          const point = { lat: coords.latitude, lng: coords.longitude }
          if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)
            || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
            setErrorMessage('Your browser returned an invalid location. Try again or search for an address.')
            setLocating(false)
            return
          }
          setSearchCenter(point)
          setDistanceOrigin(point)
          setUserLocation(point)
          setPickingLocation(false)
          setSearch('')
          setSuccessMessage('Your location is selected. Nearby charging points are sorted by distance.')
          setLocating(false)
        },
        (error) => {
          const message = error.code === error.PERMISSION_DENIED
            ? 'Location permission was denied. Allow location access for this site in your browser settings, then try again.'
            : error.code === error.TIMEOUT
              ? 'Finding your location timed out. Check device location services and try again.'
              : 'Your location is unavailable. Check device location services or search for an address.'
          setErrorMessage(message)
          setLocating(false)
        },
        { enableHighAccuracy: false, timeout: 30000, maximumAge: 120000 },
      )
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not start location access. Check this site's browser permissions.")
      setLocating(false)
    }
  }

  async function bookCharger(event: FormEvent<HTMLFormElement>, charger: Charger) {
    event.preventDefault()
    if (!user || !vehicleId) {
      setErrorMessage('Add a vehicle on your dashboard before booking.')
      return
    }
    setMinimumStartAt(toLocalInput(getMinimumStartTime()))
    const start = new Date(startsAt)
    const end = new Date(endsAt)
    if (!startsAt || !endsAt || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      setErrorMessage('Choose both a start time and an end time.')
      return
    }
    if (start.getTime() <= getMinimumStartTime().getTime()) {
      setErrorMessage('Choose a start time at least 5 minutes in the future.')
      return
    }
    if (end.getTime() <= start.getTime()) {
      setErrorMessage('Choose an end time that is after the start time.')
      return
    }
    const vehicle = vehicles.find((item) => item.id === vehicleId)
    if (!vehicle) {
      setErrorMessage('Your selected vehicle could not be found. Choose a vehicle on your dashboard and try again.')
      return
    }
    const vehiclePower = charger.charger_type.toUpperCase() === 'DC'
      ? Number(vehicle.max_dc_kw)
      : Number(vehicle.max_ac_kw)
    if (vehiclePower <= 0) {
      setErrorMessage(`Your selected vehicle does not support this ${charger.charger_type} charger.`)
      return
    }
    const compatiblePower = Math.min(
      Number(charger.rated_power_kw),
      vehiclePower,
      Number(charger.site_power_limit_kw) || Number(charger.rated_power_kw),
    )
    const durationHours = (end.getTime() - start.getTime()) / (60 * 60 * 1000)
    const estimatedTotalMinSnapshot = Number((
      compatiblePower * 0.70 * durationHours * Number(charger.price_per_kwh)
    ).toFixed(2))
    const estimatedTotalMaxSnapshot = Number((
      compatiblePower * 0.85
      * durationHours
      * Number(charger.price_per_kwh)
    ).toFixed(2))

    setSavingId(charger.id)
    setErrorMessage('')
    setSuccessMessage('')
    try {
      const { error } = await supabase.from('bookings').insert({
        owner_id: user.id,
        vehicle_id: vehicleId,
        charger_id: charger.id,
        provider_id: charger.provider_id,
        scheduled_start: start.toISOString(),
        scheduled_end: end.toISOString(),
        price_per_kwh_snapshot: charger.price_per_kwh,
        payment_method: 'PAY_AT_STATION',
        estimated_total_snapshot: estimatedTotalMaxSnapshot,
        estimated_total_min_snapshot: estimatedTotalMinSnapshot,
        estimated_total_max_snapshot: estimatedTotalMaxSnapshot,
      })

      if (error?.code === '23P01' || error?.message.includes('no_overlap')) {
        setErrorMessage('This charger is already booked for part or all of that time. Choose another time slot or charger.')
      } else if (error) {
        setErrorMessage(formatDatabaseError(error, 'Could not request this booking.'))
      } else {
        setSuccessMessage(`Booking request sent to ${charger.name}.`)
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Could not request this booking.')
    } finally {
      setSavingId('')
    }
  }

  const selectedChargerDetails = selectedCharger
    ? {
        ...selectedCharger,
        provider: providers.find((item) => item.id === selectedCharger.charger.provider_id),
      }
    : null
  const bookingDurationHours = startsAt && endsAt
    ? (new Date(endsAt).getTime() - new Date(startsAt).getTime()) / (60 * 60 * 1000)
    : 0
  const bookingStart = startsAt ? new Date(startsAt) : null
  const bookingEnd = endsAt ? new Date(endsAt) : null
  const bookingTimeIsValid = Boolean(
    bookingStart
    && bookingEnd
    && !Number.isNaN(bookingStart.getTime())
    && !Number.isNaN(bookingEnd.getTime())
    && bookingStart.getTime() > getMinimumStartTime().getTime()
    && bookingEnd.getTime() > bookingStart.getTime(),
  )
  const selectedVehicle = vehicles.find((vehicle) => vehicle.id === vehicleId)
  const vehiclePowerLimit = selectedChargerDetails && selectedVehicle
    ? selectedChargerDetails.charger.charger_type.toUpperCase() === 'DC'
      ? Number(selectedVehicle.max_dc_kw)
      : Number(selectedVehicle.max_ac_kw)
    : null
  const compatiblePowerKw = selectedChargerDetails && vehiclePowerLimit !== null
    ? Math.min(
      Number(selectedChargerDetails.charger.rated_power_kw),
      vehiclePowerLimit,
      Number(selectedChargerDetails.charger.site_power_limit_kw) || Number(selectedChargerDetails.charger.rated_power_kw),
    )
    : null
  const estimatedEnergyMinKwh = bookingTimeIsValid && compatiblePowerKw !== null && Number.isFinite(bookingDurationHours) && bookingDurationHours > 0
    ? compatiblePowerKw * 0.70 * bookingDurationHours
    : null
  const estimatedEnergyMaxKwh = bookingTimeIsValid && compatiblePowerKw !== null && Number.isFinite(bookingDurationHours) && bookingDurationHours > 0
    ? compatiblePowerKw * 0.85 * bookingDurationHours
    : null
  const estimatedTotalMin = estimatedEnergyMinKwh === null || !selectedChargerDetails
    ? null
    : estimatedEnergyMinKwh * Number(selectedChargerDetails.charger.price_per_kwh)
  const estimatedTotalMax = estimatedEnergyMaxKwh === null || !selectedChargerDetails
    ? null
    : estimatedEnergyMaxKwh * Number(selectedChargerDetails.charger.price_per_kwh)

  return (
    <main className="min-h-screen bg-[#f7f9f6] px-6 py-8 text-slate-900">
      <div className="mx-auto max-w-6xl">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <Link className="text-sm font-semibold text-emerald-700" to="/owner/dashboard">← User dashboard</Link>
            <h1 className="mt-3 text-3xl font-semibold">Find a charger</h1>
            <p className="mt-1 text-slate-600">Search stations, compare rates, and request a booking.</p>
          </div>
        </header>

        <div className="mt-7 grid gap-3">
          <label className="grid gap-2 text-sm font-medium text-slate-700 sm:max-w-sm">
            Search chargers
            <input
              className={fieldClass}
              onChange={(event) => {
                setSearchFilters(null)
                setSearch(event.target.value)
              }}
              placeholder="Search by name, connector, or location"
              type="search"
              value={search}
            />
          </label>
          <fieldset className="grid gap-2 text-sm font-medium text-slate-700">
            <legend>Host business type</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {businessTypes.map((type) => (
                <label className="flex items-center gap-2" key={type.value}>
                  <input
                    checked={businessTypeFilters.includes(type.value)}
                    onChange={(event) => setBusinessTypeFilters((current) => event.target.checked
                      ? [...current, type.value]
                      : current.filter((value) => value !== type.value))}
                    type="checkbox"
                  />
                  {type.label}
                </label>
              ))}
            </div>
          </fieldset>
          <SarvamSearch onApply={applySearch} />
          <div className="flex flex-col gap-3 sm:flex-row">
            <button
              className={`rounded-full px-6 py-3 font-semibold text-white ${pickingLocation ? 'bg-fuchsia-700' : 'bg-slate-900'}`}
              onClick={() => setPickingLocation((picking) => !picking)}
              type="button"
            >
              {pickingLocation ? 'Cancel map selection' : 'Choose location on map'}
            </button>
            <button className="rounded-full border border-emerald-700 px-6 py-3 font-semibold text-emerald-800 disabled:cursor-wait disabled:opacity-60" disabled={locating} onClick={useMyLocation} type="button">
              {locating ? 'Finding you...' : 'Use my location'}
            </button>
          </div>
        </div>

        {pickingLocation && (
          <p className="mt-4 rounded-xl bg-fuchsia-50 p-3 text-sm font-medium text-fuchsia-900" role="status">
            Click anywhere on the map to set your location and find the nearest charging points.
          </p>
        )}
        {errorMessage && !chargerLoadError && <p className="mt-5 rounded-xl bg-red-50 p-4 text-red-800" role="alert">{errorMessage}</p>}
        {successMessage && <p className="mt-5 rounded-xl bg-emerald-50 p-4 text-emerald-800" role="status">{successMessage}</p>}

        <section className="mt-6 grid items-start gap-5 lg:grid-cols-[2fr_3fr]">
          <div className="order-2 min-w-0 lg:order-1">
            <h2 className="mb-3 text-lg font-semibold">Nearby chargers</h2>
            <div className="min-h-28 max-h-[calc(100vh-360px)] overflow-y-auto lg:max-h-[500px]">
              {chargersLoading ? (
                <div aria-label="Loading chargers" className="space-y-3" role="status">
                  {[0, 1, 2].map((item) => (
                    <div className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4" key={item}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <Skeleton className="max-w-40" height={18} />
                          <Skeleton className="mt-2 max-w-56" height={14} />
                          <Skeleton className="mt-2 max-w-48" height={12} />
                        </div>
                        <Skeleton className="shrink-0 rounded-full" height={24} width={84} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : chargerLoadError ? (
                <p className="rounded-xl bg-red-50 p-4 text-sm text-red-800" role="alert">{chargerLoadError}</p>
              ) : nearbyChargers.length ? (
                <ul className="space-y-3">
                  {nearbyChargers.map(({ charger, distance }) => {
                    const provider = providers.find((item) => item.id === charger.provider_id)
                    const selected = charger.id === selectedChargerId
                    return (
                      <li key={charger.id}>
                        <button
                          aria-pressed={selected}
                          className={`w-full rounded-2xl border p-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)] ${selected ? 'border-[var(--color-brand)] bg-[var(--color-brand)]/5' : 'border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-brand)]'}`}
                          onClick={() => setSelectedChargerId(charger.id)}
                          type="button"
                        >
                          <span className="flex min-w-0 items-start justify-between gap-3">
                            <span className="min-w-0">
                              <span className="block break-words font-display text-[15px] font-semibold text-[var(--color-text)]">
                                {provider?.business_name ?? 'Charging provider'}
                              </span>
                              <span className="mt-1 block break-words text-[13px] text-[var(--color-text-muted)]">
                                {charger.name}
                              </span>
                              <span className="mt-1 block text-xs text-[var(--color-text-muted)]">
                                {Number(charger.rated_power_kw)} kW · {charger.connector_type} · ₹{charger.price_per_kwh}/kWh
                              </span>
                              {distance !== null ? (
                                <span className="mt-2 block text-xs font-medium text-[var(--color-text-muted)]">
                                  {formatRoadDistance(distance)} by road
                                </span>
                              ) : distanceOrigin && roadDistanceStatus === 'loading' ? (
                                <span className="mt-2 block text-xs text-[var(--color-text-muted)]">Calculating distance...</span>
                              ) : null}
                            </span>
                            <StatusPill className="shrink-0" label="Available" variant="success" />
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <EmptyState
                  description="Try expanding your search radius or changing filters."
                  icon={MapPinOff}
                  title="No chargers found nearby"
                />
              )}
            </div>
          </div>

          <div className="order-1 min-w-0 lg:order-2">
            <section className="relative overflow-hidden rounded-3xl border border-slate-200 bg-white p-2">
              <div className="h-[320px] lg:h-[500px]">
                <ChargerMap
                  chargers={pins}
                  center={searchCenter}
                  nearestChargerId={nearestMappedChargerId}
                  onChargerSelect={setSelectedChargerId}
                  selectedChargerId={selectedChargerId}
                  userLocation={userLocation}
                  pickingLocation={pickingLocation}
                  onMapLocationSelect={handleMapLocationSelect}
                  key={`${searchCenter.lat},${searchCenter.lng}`}
                />
              </div>
              {chargersLoading && (
                <div className="absolute inset-2 z-10 grid place-items-center rounded-2xl bg-white/80">
                  <Spinner size="lg" />
                </div>
              )}
            </section>
          </div>
        </section>

        {selectedChargerDetails && (
          <section className="mt-8">
            <article className="rounded-3xl border border-emerald-500 bg-white p-6 ring-2 ring-emerald-100">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  {selectedChargerDetails.charger.id === nearestMappedChargerId && <p className="text-xs font-bold uppercase tracking-wide text-emerald-700">Nearest charging point</p>}
                  <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">{selectedChargerDetails.charger.charger_type} charger · {selectedChargerDetails.charger.rated_power_kw} kW</p>
                  <h3 className="mt-2 text-xl font-semibold">{selectedChargerDetails.charger.name}</h3>
                  <p className="mt-1 text-slate-600">{selectedChargerDetails.provider?.business_name ?? 'Charging provider'}{selectedChargerDetails.provider?.address ? ` · ${selectedChargerDetails.provider.address}` : ''}</p>
                  {selectedChargerDetails.provider?.business_type && (
                    <p className="mt-1 text-sm font-medium text-slate-700">
                      {businessTypes.find((type) => type.value === selectedChargerDetails.provider?.business_type)?.label ?? selectedChargerDetails.provider.business_type}
                    </p>
                  )}
                  {selectedChargerDetails.provider?.business_type === 'PRIVATE_HOME' && (
                    <p className="mt-2 text-sm text-slate-600">
                      Approximate area only. The exact address and entry instructions are shared after the host accepts your booking.
                    </p>
                  )}
                  <p className="mt-2 text-sm font-medium text-emerald-800">
                    {selectedChargerDetails.distance === null
                      ? roadDistanceStatus === 'loading'
                        ? 'Calculating driving distance...'
                        : roadDistanceStatus === 'error'
                          ? 'Driving distance unavailable'
                          : roadDistanceStatus === 'ready' && distanceOrigin
                            ? 'No driving route found'
                          : 'Choose your location to calculate distance'
                      : `${formatRoadDistance(selectedChargerDetails.distance)} by road`}
                  </p>
                  <p className="mt-2 text-sm text-slate-600">Connector: {selectedChargerDetails.charger.connector_type}</p>
                </div>
                <p className="rounded-full bg-emerald-50 px-4 py-2 font-semibold text-emerald-800">₹{selectedChargerDetails.charger.price_per_kwh}/kWh</p>
              </div>
              <button className="mt-4 text-sm font-semibold text-emerald-700 underline" onClick={() => setSelectedChargerId('')} type="button">Choose a different map pin</button>
              <form className="mt-5 grid gap-3 border-t border-slate-100 pt-5 sm:grid-cols-2" onSubmit={(event) => void bookCharger(event, selectedChargerDetails.charger)}>
                <label className="grid gap-1 text-sm font-medium text-slate-700">
                  Start date and time
                  <span className="text-xs font-normal text-slate-500">When you want the charging session to begin.</span>
                  <input
                    aria-label="Start date and time"
                    className={fieldClass}
                    min={minimumStartAt}
                    onChange={(event) => {
                      const nextStart = event.target.value
                      setStartsAt(nextStart)
                      setMinimumStartAt(toLocalInput(getMinimumStartTime()))
                      if (nextStart) {
                        const start = new Date(nextStart)
                        if (!Number.isNaN(start.getTime())) {
                          const currentEnd = endsAt ? new Date(endsAt) : null
                          if (!currentEnd || currentEnd.getTime() <= start.getTime()) {
                            setEndsAt(toLocalInput(new Date(start.getTime() + 60 * 60 * 1000)))
                          }
                        }
                      }
                    }}
                    required
                    type="datetime-local"
                    value={startsAt}
                  />
                </label>
                <label className="grid gap-1 text-sm font-medium text-slate-700">
                  End date and time
                  <span className="text-xs font-normal text-slate-500">When you expect the charging session to finish.</span>
                  <input
                    aria-label="End date and time"
                    className={fieldClass}
                    min={startsAt || minimumStartAt}
                    onChange={(event) => setEndsAt(event.target.value)}
                    required
                    type="datetime-local"
                    value={endsAt}
                  />
                </label>
                <fieldset className="rounded-2xl border border-slate-200 p-4 sm:col-span-2">
                  <legend className="px-1 text-sm font-semibold text-slate-700">Payment option</legend>
                  <label className="flex items-start gap-3">
                    <input checked readOnly className="mt-1 accent-emerald-700" name="payment-method" type="radio" value="PAY_AT_STATION" />
                    <span>
                      <span className="block font-semibold text-slate-900">Pay at the station</span>
                      <span className="mt-1 block text-sm text-slate-600">Pay the host by cash or UPI after charging. Online payment is not available.</span>
                    </span>
                  </label>
                </fieldset>
                <div className="rounded-2xl bg-emerald-50 p-4 sm:col-span-2">
                  <p className="text-sm font-semibold text-emerald-900">Estimated amount range</p>
                  {compatiblePowerKw !== null && compatiblePowerKw <= 0 ? (
                    <p className="mt-1 text-sm text-red-800">Your selected vehicle does not support this charger type.</p>
                  ) : estimatedTotalMin === null || estimatedTotalMax === null ? (
                    <p className="mt-1 text-sm text-emerald-800">Choose a valid start and end time to see the estimate.</p>
                  ) : (
                    <>
                      <p className="mt-1 text-2xl font-bold text-emerald-900">₹{estimatedTotalMin.toFixed(2)} – ₹{estimatedTotalMax.toFixed(2)}</p>
                      <p className="mt-1 text-sm text-emerald-800">
                        Based on about {estimatedEnergyMinKwh?.toFixed(2)}–{estimatedEnergyMaxKwh?.toFixed(2)} kWh at ₹{selectedChargerDetails.charger.price_per_kwh}/kWh (70%–85% of compatible power). This is an estimate; the amount due at the station is based on energy actually delivered.
                      </p>
                    </>
                  )}
                </div>
                <button className="rounded-full bg-emerald-700 px-5 py-3 font-semibold text-white disabled:opacity-60 sm:col-span-2" disabled={!vehicles.length || savingId === selectedChargerDetails.charger.id || estimatedTotalMin === null || estimatedTotalMin <= 0 || !Number.isFinite(estimatedTotalMax ?? NaN)} type="submit">
                  {savingId === selectedChargerDetails.charger.id ? 'Requesting...' : 'Request booking'}
                </button>
              </form>
            </article>
          </section>
        )}
      </div>
    </main>
  )
}
