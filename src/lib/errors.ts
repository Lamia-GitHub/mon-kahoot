import type { PostgrestError } from '@supabase/supabase-js'

// Serveur injoignable : pas d'internet, réseau filtré ou projet Supabase en pause.
// Chaque navigateur a son propre message (Chrome/Edge, Firefox, Safari).
export function isNetworkError(error: { message: string }): boolean {
  return /failed to fetch|networkerror|load failed|fetch failed|network request failed/i.test(error.message)
}

// Transforme une erreur Supabase en lignes lisibles pour l'interface (espace hôte)
export function supabaseErrorDetails(error: PostgrestError): string[] {
  if (isNetworkError(error)) {
    return [
      'Le serveur ne répond pas. Vérifie ta connexion internet.',
      'Si internet fonctionne, le projet Supabase est peut-être en pause (offre gratuite, après environ une semaine sans utilisation) : réactive-le sur supabase.com/dashboard.',
    ]
  }

  const details = [
    error.message && `Message : ${error.message}`,
    error.details && `Détails : ${error.details}`,
    error.hint && `Indice : ${error.hint}`,
    error.code && `Code : ${error.code}`,
  ].filter((d): d is string => Boolean(d))

  if (error.code === '42501') {
    details.push(
      "Supabase refuse l'opération (RLS). Vérifie que les politiques de schema.sql ont bien été créées.",
    )
  }
  return details
}
