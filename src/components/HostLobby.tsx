import { useEffect, useState } from 'react'
import { AlertTriangle, Loader2, Play, Users, Wifi, WifiOff, X } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { supabaseErrorDetails } from '../lib/errors'
import { startSafetyPolling } from '../lib/realtime'
import { participantUrl } from '../lib/route'
import { useWakeLock } from '../lib/useWakeLock'
import { QRCodeSVG } from 'qrcode.react'
import type { GameSession, Player } from '../types/database'

const CHIP_COLORS = ['bg-red-600', 'bg-blue-600', 'bg-amber-500', 'bg-green-600']

// Couleur stable pour un joueur (ne change pas quand un autre joueur part)
function chipColor(playerId: string): string {
  let hash = 0
  for (const char of playerId) hash = (hash * 31 + char.charCodeAt(0)) | 0
  return CHIP_COLORS[Math.abs(hash) % CHIP_COLORS.length]
}

type RealtimeState = 'connecting' | 'connected' | 'error'

interface HostLobbyProps {
  session: GameSession
  quizTitle: string
  onExit: () => void
  onStarted: (session: GameSession) => void
}

// Ajoute/remplace des joueurs dans la liste, triée par ordre d'arrivée
function mergePlayers(current: Player[], incoming: Player[]): Player[] {
  const byId = new Map(current.map((p) => [p.id, p]))
  incoming.forEach((p) => byId.set(p.id, p))
  return [...byId.values()].sort((a, b) => a.joined_at.localeCompare(b.joined_at))
}

export default function HostLobby({ session, quizTitle, onExit, onStarted }: HostLobbyProps) {
  const [players, setPlayers] = useState<Player[]>([])
  const [realtime, setRealtime] = useState<RealtimeState>('connecting')
  const [error, setError] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  useWakeLock()

  useEffect(() => {
    let cancelled = false
    let connected = false

    // Relit la liste réelle : ajoute les arrivées manquées et retire les départs manqués
    async function refresh() {
      const { data, error } = await supabase.from('players').select('*').eq('session_id', session.id)
      if (cancelled) return
      if (error) {
        setError(['Impossible de charger les participants.', ...supabaseErrorDetails(error)])
        return
      }
      setError(null)
      const ids = new Set(data.map((p) => p.id))
      const latest = data.reduce((max, p) => (p.joined_at > max ? p.joined_at : max), '')
      // Un participant arrivé pendant la lecture (plus récent que tous ceux lus) est conservé
      setPlayers((ps) => mergePlayers(ps.filter((p) => ids.has(p.id) || p.joined_at > latest), data))
    }

    // Nom de canal unique : évite les conflits si le composant est monté deux fois (StrictMode)
    const channel = supabase
      .channel(`host-lobby-${session.id}-${crypto.randomUUID()}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'players', filter: `session_id=eq.${session.id}` },
        (payload) => setPlayers((ps) => mergePlayers(ps, [payload.new as Player])),
      )
      .on(
        // Les événements DELETE ne peuvent pas être filtrés par Supabase : on filtre par id côté client
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'players' },
        (payload) => {
          const removedId = (payload.old as Partial<Player>).id
          setPlayers((ps) => ps.filter((p) => p.id !== removedId))
        },
      )
      .subscribe((status) => {
        if (cancelled) return
        connected = status === 'SUBSCRIBED'
        if (connected) {
          setRealtime('connected')
          void refresh() // participants arrivés avant l'abonnement
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setRealtime('error')
        }
      })

    const stopPolling = startSafetyPolling(() => void refresh(), () => connected)

    return () => {
      cancelled = true
      stopPolling()
      void supabase.removeChannel(channel)
    }
  }, [session.id])

  async function handleStart() {
    setBusy(true)
    setError(null)
    // Supabase fixe lui-même l'heure de début de la question (trigger)
    const { data, error } = await supabase
      .from('game_sessions')
      .update({ status: 'question', current_question_index: 0 })
      .eq('id', session.id)
      .select('*')
      .single()
    setBusy(false)
    if (error) {
      setError(['Impossible de démarrer la partie.', ...supabaseErrorDetails(error)])
      return
    }
    onStarted(data)
  }

  // Retire un joueur (doublon, pseudo inapproprié…) : il est prévenu sur son écran
  async function handleKick(player: Player) {
    if (!window.confirm(`Retirer « ${player.nickname} » de la salle d'attente ?`)) return
    setError(null)
    const { error } = await supabase.from('players').delete().eq('id', player.id)
    if (error) {
      setError([`Impossible de retirer « ${player.nickname} ».`, ...supabaseErrorDetails(error)])
      return
    }
    setPlayers((ps) => ps.filter((p) => p.id !== player.id))
  }

  async function handleCancel() {
    if (players.length > 0 && !window.confirm('Fermer la partie ? Les participants seront déconnectés.')) {
      return
    }
    setBusy(true)
    // Libère le PIN : une partie "finished" n'est plus joignable
    const { error } = await supabase
      .from('game_sessions')
      .update({ status: 'finished', ended_at: new Date().toISOString() })
      .eq('id', session.id)
    setBusy(false)
    if (error) {
      setError(['Impossible de fermer la partie.', ...supabaseErrorDetails(error)])
      return
    }
    onExit()
  }

  // Adresse publique des participants (sans #/admin) : encodée dans le QR code
  const joinUrl = participantUrl()
  const joinUrlLabel = joinUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
  // Le QR code pré-remplit le PIN chez le participant ; l'adresse affichée reste propre
  const qrValue = `${joinUrl}?pin=${session.pin}`

  return (
    <main className="flex min-h-screen flex-col bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600 text-white">
      {/* Bandeau PIN + QR code d'accès rapide */}
      <header className="bg-white text-gray-900 shadow-xl">
        <div className="mx-auto flex max-w-5xl flex-col items-center gap-6 px-4 py-6 sm:flex-row sm:justify-between">
          <div className="text-center sm:text-left">
            <p className="text-lg font-bold text-gray-700">{quizTitle}</p>
            <p className="mt-3 text-sm font-bold uppercase tracking-wider text-gray-500">Code PIN</p>
            <p
              className="font-black leading-none tracking-[0.12em] text-gray-900 text-7xl sm:text-8xl"
              data-testid="game-pin"
            >
              {session.pin}
            </p>
            <p className="mt-3 text-sm font-semibold text-gray-500">
              Scanne le QR code ou va sur l'adresse indiquée, puis entre le code PIN.
            </p>
          </div>
          <figure className="flex flex-col items-center gap-2">
            <div className="rounded-2xl border-4 border-violet-600 bg-white p-3 shadow-lg" data-qr-value={qrValue}>
              {/* Généré dans le navigateur : fonctionne sans service externe */}
              <QRCodeSVG
                value={qrValue}
                size={176}
                level="M"
                marginSize={0}
                title={`QR code vers ${joinUrlLabel}`}
                data-testid="join-qr"
              />
            </div>
            <figcaption className="max-w-60 break-all text-center text-base font-black text-violet-700" data-testid="join-url">
              {joinUrlLabel}
            </figcaption>
          </figure>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-6">
        {/* Barre d'actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 rounded-full bg-black/25 px-4 py-2 text-lg font-extrabold">
              <Users className="h-5 w-5" />
              {players.length} participant{players.length > 1 ? 's' : ''}
            </span>
            <span
              className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-semibold ${
                realtime === 'connected'
                  ? 'bg-green-500/25 text-green-100'
                  : realtime === 'error'
                    ? 'bg-amber-500/30 text-amber-100'
                    : 'bg-white/15 text-white/80'
              }`}
            >
              {realtime === 'error' ? <WifiOff className="h-4 w-4" /> : <Wifi className="h-4 w-4" />}
              {realtime === 'connected' ? 'En direct' : realtime === 'error' ? 'Actualisation toutes les 3 s' : 'Connexion…'}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-xl px-4 py-3 font-bold text-white/85 hover:bg-white/15 disabled:opacity-50"
            >
              <X className="h-5 w-5" />
              Fermer
            </button>
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={busy || players.length === 0}
              title={players.length === 0 ? 'Attends qu’au moins un participant rejoigne' : undefined}
              className="flex items-center gap-2 rounded-xl bg-white px-6 py-3 text-lg font-black text-violet-700 shadow-[0_5px_0_0_rgba(0,0,0,0.25)] hover:bg-violet-50 active:translate-y-1 active:shadow-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Play className="h-5 w-5 fill-violet-700" />}
              Démarrer la partie
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">
            <p className="flex items-center gap-2 font-bold">
              <AlertTriangle className="h-4 w-4" />
              {error[0]}
            </p>
            {error.length > 1 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-6">
                {error.slice(1).map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Joueurs */}
        {players.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-white/80">
            <Loader2 className="h-10 w-10 animate-spin" />
            <p className="text-xl font-bold">En attente des participants…</p>
          </div>
        ) : (
          <ul className="flex flex-wrap justify-center gap-3" aria-label="Participants connectés">
            {players.map((p) => (
              <li
                key={p.id}
                className={`flex animate-[pop_0.3s_ease-out] items-center gap-3 rounded-xl ${chipColor(p.id)} py-3 pl-5 pr-3 text-xl font-extrabold shadow-[0_4px_0_0_rgba(0,0,0,0.25)]`}
              >
                {p.nickname}
                <button
                  type="button"
                  onClick={() => void handleKick(p)}
                  title="Retirer ce participant de la partie"
                  aria-label={`Retirer ${p.nickname}`}
                  className="rounded-full bg-black/20 p-1 text-white/90 transition hover:bg-black/50 hover:text-white"
                >
                  <X className="h-4 w-4" strokeWidth={3} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  )
}
