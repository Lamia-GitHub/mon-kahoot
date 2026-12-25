import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Loader2, Play, Radio, Square } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { supabaseErrorDetails } from '../lib/errors'
import type { GameSession } from '../types/database'

interface ActiveGame {
  session: GameSession
  quizTitle: string
  playerCount: number
}

interface ActiveGamesProps {
  onResume: (session: GameSession, quizTitle: string) => void
}

function statusLabel({ session }: ActiveGame): string {
  return session.status === 'lobby' ? "Salle d'attente" : `Question ${session.current_question_index + 1}`
}

// Parties lancées mais jamais terminées (onglet fermé, PC éteint…). Sans cette liste, elles
// resteraient ouvertes pour toujours et bloqueraient la modification de leur quiz.
export default function ActiveGames({ onResume }: ActiveGamesProps) {
  const [games, setGames] = useState<ActiveGame[]>([])
  const [error, setError] = useState<string[] | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('game_sessions')
      .select('*, quizzes(title), players(count)')
      .neq('status', 'finished')
      .order('created_at', { ascending: false })
    // Serveur injoignable : « Mes Quiz », juste en dessous, affiche déjà l'erreur
    if (error) return
    setGames(
      data.map(({ quizzes, players, ...session }) => ({
        session,
        quizTitle: quizzes?.title ?? 'Quiz',
        playerCount: players[0]?.count ?? 0,
      })),
    )
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function handleFinish(game: ActiveGame) {
    const ok = window.confirm(
      `Terminer la partie « ${game.quizTitle} » (PIN ${game.session.pin}) ?\nLes participants encore connectés verront la fin de partie. Les réponses déjà données restent dans les statistiques.`,
    )
    if (!ok) return
    setBusyId(game.session.id)
    setError(null)
    const { error } = await supabase
      .from('game_sessions')
      .update({ status: 'finished', ended_at: new Date().toISOString() })
      .eq('id', game.session.id)
    setBusyId(null)
    if (error) {
      setError(['Impossible de terminer la partie.', ...supabaseErrorDetails(error)])
      return
    }
    setGames((gs) => gs.filter((g) => g.session.id !== game.session.id))
  }

  if (games.length === 0) return null

  return (
    <section className="w-full space-y-3 rounded-3xl bg-white/10 p-5 ring-1 ring-white/20 backdrop-blur">
      <h2 className="flex items-center gap-2 text-xl font-extrabold text-white">
        <Radio className="h-6 w-6 text-amber-300" />
        Parties en cours
      </h2>

      {error && (
        <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">
          <p className="flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4" />
            {error[0]}
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-6">
            {error.slice(1).map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </div>
      )}

      <ul className="space-y-3">
        {games.map((game) => (
          <li key={game.session.id} className="space-y-3 rounded-2xl bg-white p-3 pl-4 shadow-lg">
            <div className="min-w-0">
              <p className="truncate font-bold text-gray-900" title={game.quizTitle}>
                {game.quizTitle}
              </p>
              <p className="text-sm text-gray-500">
                PIN {game.session.pin} · {statusLabel(game)} · {game.playerCount} participant
                {game.playerCount > 1 ? 's' : ''} ·{' '}
                {new Date(game.session.created_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onResume(game.session, game.quizTitle)}
                disabled={busyId !== null}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3 py-2 font-extrabold text-white hover:bg-violet-700 disabled:opacity-50"
              >
                <Play className="h-4 w-4 fill-white" />
                Reprendre
              </button>
              <button
                type="button"
                onClick={() => void handleFinish(game)}
                disabled={busyId !== null}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border-2 border-gray-200 px-3 py-1.5 font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                {busyId === game.session.id ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Square className="h-4 w-4" />
                )}
                Terminer
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
