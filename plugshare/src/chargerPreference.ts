function storageKey(userId: string): string {
  return `chargemitra:selected-charger:${userId}`
}

export function getSelectedChargerId(userId: string): string {
  return localStorage.getItem(storageKey(userId)) ?? ''
}

export function setSelectedChargerId(userId: string, chargerId: string): void {
  localStorage.setItem(storageKey(userId), chargerId)
}

export function clearSelectedChargerId(userId: string): void {
  localStorage.removeItem(storageKey(userId))
}
