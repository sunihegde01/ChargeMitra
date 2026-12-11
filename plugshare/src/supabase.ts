// plugshare/src/lib/supabase.ts
import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

export const supabase = createClient(supabaseUrl, supabaseAnonKey)

export function formatDatabaseError(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const message = error.message
    if (/permission denied|row-level security|RLS/i.test(message)) {
      return 'Database access is not configured yet. Run supabase-fix.sql once in the Supabase SQL Editor, then try again.'
    }
    if (/relation .* does not exist|could not find the .* table/i.test(message)) {
      return 'A required database table is missing. Run supabase-fix.sql and the host onboarding migrations in the Supabase SQL Editor.'
    }
    return message
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return formatDatabaseError(new Error(String((error as { message: unknown }).message)), fallback)
  }
  return fallback
}