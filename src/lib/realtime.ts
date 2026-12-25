import type { GameSession } from '../types/database'

const DISCONNECTED_MS = 3_000 // temps réel coupé ou bloqué (pare-feu d'entreprise…)
const CONNECTED_MS = 12_000 // simple filet de sécurité si un événement s'est perdu

// Relit régulièrement l'état réel : la partie continue même sans temps réel.
// `isConnected` indique si le canal temps réel est actif (relecture alors plus espacée).
export function startSafetyPolling(refresh: () => void, isConnected: () => boolean): () => void {
  let last = Date.now()
  const timer = window.setInterval(() => {
    if (Date.now() - last < (isConnected() ? CONNECTED_MS : DISCONNECTED_MS)) return
    last = Date.now()
    refresh()
  }, 1_000)
  return () => window.clearInterval(timer)
}

const STATUS_ORDER = { lobby: 0, question: 1, results: 2, finished: 3 } as const

// Avancement d'une partie : ne fait qu'augmenter (question 1, résultats 1, question 2…)
function progress(s: GameSession): number {
  return s.status === 'finished' ? Infinity : (s.current_question_index + 1) * 10 + STATUS_ORDER[s.status]
}

// Garde l'état le plus avancé : une lecture partie avant un événement temps réel mais
// reçue après lui ne fait pas revenir l'écran en arrière.
export function mostAdvanced(current: GameSession, incoming: GameSession): GameSession {
  return progress(incoming) > progress(current) ? incoming : current
}
