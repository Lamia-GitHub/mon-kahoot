import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Crown,
  Home,
  Lightbulb,
  Loader2,
  MessageSquareText,
  SkipForward,
  Square,
  Trophy,
  Users,
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { supabaseErrorDetails } from '../lib/errors'
import { ANSWER_STYLES, visibleChoices } from '../lib/answerStyles'
import { sortByScore } from '../lib/ranking'
import { hostStorage } from '../lib/gameStorage'
import { startSafetyPolling } from '../lib/realtime'
import { useWakeLock } from '../lib/useWakeLock'
import type { Answer, GameSession, Player, Question } from '../types/database'

interface HostGameProps {
  session: GameSession
  quizTitle: string
  resumed?: boolean // partie reprise après un rafraîchissement de la page
  onExit: () => void
}

const MAX_OFFSET_MS = 10 * 60 * 1000
const CLOSE_RETRY_MS = 2_000 // nouvelle tentative si la clôture d'une question échoue

// Les images d'explication (jusqu'à 450 Ko chacune) sont chargées à part : la première
// question s'affiche tout de suite, sans attendre pendant que son chrono tourne déjà.
type HostQuestion = Pick<
  Question,
  'id' | 'position' | 'text' | 'choices' | 'correct_index' | 'time_limit' | 'explanation_text'
>

// Mémorise l'écart entre l'heure locale de réception et l'heure de début fixée par Supabase
// (décalage d'horloge PC ↔ serveur + latence), pour recaler le chrono après un rafraîchissement.
function recordClockOffset(session: GameSession) {
  if (session.status !== 'question' || !session.question_started_at) return
  const started = Date.parse(session.question_started_at)
  if (Number.isNaN(started)) return
  const offset = Date.now() - started
  if (Math.abs(offset) <= MAX_OFFSET_MS) hostStorage.setClockOffset(offset)
}

// Début de la question pour le chrono. Partie reprise : heure de début fixée par Supabase,
// convertie en heure locale grâce au décalage mémorisé (pour ne pas redonner tout le temps).
function initialShownAt(session: GameSession, resumed: boolean): number {
  const now = Date.now()
  if (!resumed || session.status !== 'question' || !session.question_started_at) return now
  const started = Date.parse(session.question_started_at)
  if (Number.isNaN(started)) return now
  const local = started + (hostStorage.load()?.clockOffsetMs ?? 0)
  if (local < now - MAX_OFFSET_MS) return now
  return Math.min(local, now)
}

export default function HostGame({ session: initialSession, quizTitle, resumed = false, onExit }: HostGameProps) {
  const [session, setSession] = useState(initialSession)
  const [questions, setQuestions] = useState<HostQuestion[] | null>(null)
  const [explanationImages, setExplanationImages] = useState<Record<string, string>>({}) // par question_id
  const [players, setPlayers] = useState<Player[]>([])
  const [answers, setAnswers] = useState<Answer[]>([])
  // Heure locale d'affichage de la question : le chrono ne dépend pas du décalage d'horloge
  // avec le serveur (Supabase fixe sa propre heure de début pour le calcul des points).
  const [shownAt, setShownAt] = useState(() => initialShownAt(initialSession, resumed))
  const [now, setNow] = useState(() => Date.now())
  const [error, setError] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const closingIndexRef = useRef<number | null>(null)
  const [closeAttempt, setCloseAttempt] = useState(0) // incrémenté pour relancer une clôture échouée
  useWakeLock()

  const index = session.current_question_index
  const question = questions?.[index] ?? null
  const isLast = questions !== null && index >= questions.length - 1

  const currentAnswers = useMemo(
    () => (question ? answers.filter((a) => a.question_id === question.id) : []),
    [answers, question],
  )
  const ranking = useMemo(() => sortByScore(players), [players])

  const refreshPlayers = useCallback(async () => {
    const { data, error } = await supabase.from('players').select('*').eq('session_id', session.id)
    if (error) setError(['Impossible de charger les scores.', ...supabaseErrorDetails(error)])
    else setPlayers(data)
  }, [session.id])

  // Chargement des questions et des joueurs
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const { data, error } = await supabase
        .from('questions')
        .select('id, position, text, choices, correct_index, time_limit, explanation_text')
        .eq('quiz_id', session.quiz_id)
        .is('archived_at', null)
        .order('position')
      if (cancelled) return
      if (error) {
        setError(['Impossible de charger les questions.', ...supabaseErrorDetails(error)])
        return
      }
      setQuestions(data)

      const { data: images } = await supabase
        .from('questions')
        .select('id, explanation_image')
        .eq('quiz_id', session.quiz_id)
        .is('archived_at', null)
        .not('explanation_image', 'is', null)
      if (cancelled || !images) return
      setExplanationImages(Object.fromEntries(images.map((q) => [q.id, q.explanation_image ?? ''])))
    })()
    void refreshPlayers()
    return () => {
      cancelled = true
    }
  }, [session.quiz_id, refreshPlayers])

  const addAnswers = useCallback((incoming: Answer[]) => {
    setAnswers((as) => {
      const known = new Set(as.map((a) => a.id))
      const added = incoming.filter((a) => !known.has(a.id))
      return added.length > 0 ? [...as, ...added] : as
    })
  }, [])

  // Relit les réponses de la question affichée (rattrape celles que le temps réel aurait manquées)
  const questionId = question?.id
  const refreshAnswers = useCallback(async () => {
    if (!questionId) return
    const { data } = await supabase
      .from('answers')
      .select('*')
      .eq('session_id', session.id)
      .eq('question_id', questionId)
    if (data) addAnswers(data)
  }, [session.id, questionId, addAnswers])
  const refreshAnswersRef = useRef(refreshAnswers)
  useEffect(() => {
    refreshAnswersRef.current = refreshAnswers
    void refreshAnswers() // réponses déjà données à cette question (partie reprise)
  }, [refreshAnswers])

  // Réponses reçues en direct
  useEffect(() => {
    let connected = false
    const channel = supabase
      .channel(`host-game-${session.id}-${crypto.randomUUID()}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'answers', filter: `session_id=eq.${session.id}` },
        (payload) => addAnswers([payload.new as Answer]),
      )
      .subscribe((status) => {
        connected = status === 'SUBSCRIBED'
        // Rattrape les réponses arrivées avant l'abonnement
        if (connected) void refreshAnswersRef.current()
      })
    const stopPolling = startSafetyPolling(
      () => void refreshAnswersRef.current(),
      () => connected,
    )

    return () => {
      stopPolling()
      void supabase.removeChannel(channel)
    }
  }, [session.id, addAnswers])

  // Première question (partie non reprise) : mesure du décalage d'horloge
  useEffect(() => {
    if (!resumed) recordClockOffset(initialSession)
  }, [resumed, initialSession])

  // Partie terminée : un rafraîchissement ramènera à l'espace animateur
  useEffect(() => {
    if (session.status === 'finished') hostStorage.clear()
  }, [session.status])

  // Tic-tac du chronomètre
  useEffect(() => {
    if (session.status !== 'question') return
    const timer = window.setInterval(() => setNow(Date.now()), 200)
    return () => window.clearInterval(timer)
  }, [session.status])

  const remainingMs = question ? Math.max(0, shownAt + question.time_limit * 1000 - now) : 0
  const secondsLeft = Math.ceil(remainingMs / 1000)

  const closeQuestion = useCallback(async () => {
    // Une seule clôture par question, même si plusieurs conditions se déclenchent
    if (closingIndexRef.current === index) return
    closingIndexRef.current = index
    setBusy(true)
    const { data, error } = await supabase
      .from('game_sessions')
      .update({ status: 'results' })
      .eq('id', session.id)
      .select('*')
      .single()
    if (error) {
      closingIndexRef.current = null
      setError(['Impossible d’afficher les résultats. Nouvelle tentative…', ...supabaseErrorDetails(error)])
      window.setTimeout(() => setCloseAttempt((n) => n + 1), CLOSE_RETRY_MS)
    } else {
      setError(null)
      // Scores et réponses relus avant l'affichage : pas d'ancien classement ni d'histogramme incomplet
      await Promise.all([refreshPlayers(), refreshAnswers()])
      setSession(data)
    }
    setBusy(false)
  }, [index, session.id, refreshPlayers, refreshAnswers])

  // Passage automatique aux résultats : chrono à zéro OU tout le monde a répondu
  useEffect(() => {
    if (session.status !== 'question' || !question) return
    const allAnswered = players.length > 0 && currentAnswers.length >= players.length
    if (remainingMs <= 0 || allAnswered) void closeQuestion()
  }, [session.status, question, remainingMs, players.length, currentAnswers.length, closeQuestion, closeAttempt])

  async function goToNextQuestion() {
    setBusy(true)
    setError(null)
    // Le trigger Supabase enregistre l'heure exacte de début de la nouvelle question
    const { data, error } = await supabase
      .from('game_sessions')
      .update({ status: 'question', current_question_index: index + 1 })
      .eq('id', session.id)
      .select('*')
      .single()
    setBusy(false)
    if (error) {
      setError(['Impossible de passer à la question suivante.', ...supabaseErrorDetails(error)])
      return
    }
    setShownAt(Date.now())
    setNow(Date.now())
    recordClockOffset(data)
    setSession(data)
  }

  async function finishGame() {
    // Bloque la clôture automatique : elle rouvrirait la partie si le chrono finit pendant l'envoi
    closingIndexRef.current = index
    setBusy(true)
    setError(null)
    const { data, error } = await supabase
      .from('game_sessions')
      .update({ status: 'finished', ended_at: new Date().toISOString() })
      .eq('id', session.id)
      .select('*')
      .single()
    if (error) {
      closingIndexRef.current = null
      setError(['Impossible de terminer la partie.', ...supabaseErrorDetails(error)])
    } else {
      await refreshPlayers()
      setSession(data)
    }
    setBusy(false)
  }

  // Fin anticipée (manque de temps, erreur de quiz…) : libère le PIN et rend le quiz modifiable
  function handleStop() {
    if (!window.confirm('Terminer la partie maintenant ? Le podium sera affiché avec les scores actuels.')) return
    void finishGame()
  }

  const errorBox = error && (
    <div role="alert" className="mx-auto w-full max-w-5xl rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">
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
  )

  if (!questions) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600 p-6 text-white">
        {errorBox ?? <Loader2 className="h-12 w-12 animate-spin" />}
      </main>
    )
  }

  // ------------------------------------------------------------------ Podium final
  if (session.status === 'finished') {
    const podium = ranking.slice(0, 3)
    // Ordre d'affichage : 2e, 1er, 3e
    const slots = [
      { player: podium[1], place: 2, height: 'h-40', color: 'bg-slate-300 text-slate-800' },
      { player: podium[0], place: 1, height: 'h-56', color: 'bg-amber-400 text-amber-950' },
      { player: podium[2], place: 3, height: 'h-28', color: 'bg-orange-400 text-orange-950' },
    ]
    return (
      <main className="flex min-h-screen flex-col items-center gap-8 bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600 px-4 py-10 text-white">
        <div className="text-center">
          <p className="text-lg font-semibold text-white/80">{quizTitle}</p>
          <h1 className="flex items-center gap-3 text-5xl font-black">
            <Trophy className="h-12 w-12 text-amber-300" />
            Podium
          </h1>
        </div>

        <div className="flex w-full max-w-3xl items-end justify-center gap-3 sm:gap-6">
          {slots.map(({ player, place, height, color }) => (
            <div key={place} className="flex w-1/3 max-w-52 flex-col items-center gap-2">
              {player ? (
                <>
                  {place === 1 && <Crown className="h-10 w-10 text-amber-300" />}
                  <p className="w-full truncate text-center text-xl font-black sm:text-2xl">{player.nickname}</p>
                  <p className="font-bold text-white/85">{player.score} pts</p>
                </>
              ) : (
                <p className="text-white/50">—</p>
              )}
              <div
                className={`flex w-full ${height} items-start justify-center rounded-t-2xl pt-3 text-5xl font-black shadow-[0_-4px_0_0_rgba(255,255,255,0.3)_inset] ${color}`}
              >
                {place}
              </div>
            </div>
          ))}
        </div>

        {ranking.length > 3 && (
          <ol start={4} className="w-full max-w-md space-y-2">
            {ranking.slice(3).map((p, i) => (
              <li key={p.id} className="flex justify-between rounded-xl bg-white/15 px-4 py-2 font-bold">
                <span>
                  {i + 4}. {p.nickname}
                </span>
                <span>{p.score} pts</span>
              </li>
            ))}
          </ol>
        )}

        {errorBox}
        {/* Retour volontairement discret, tout en bas : l'écran est projeté aux participants */}
        <div className="mt-auto pt-24">
          <button
            type="button"
            onClick={onExit}
            className="flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-xs text-white/60 transition hover:bg-white/20 hover:text-white"
          >
            <Home className="h-3.5 w-3.5" />
            Retour à l'espace hôte
          </button>
        </div>
      </main>
    )
  }

  if (!question) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-violet-800 p-6 text-white">
        <p>Question introuvable.</p>
      </main>
    )
  }

  const showResults = session.status === 'results'
  const explanationImage = explanationImages[question.id]
  const choices = visibleChoices(question.choices)
  const counts = question.choices.map((_, i) => currentAnswers.filter((a) => a.choice_index === i).length)
  const maxCount = Math.max(1, ...counts)
  const pointsThisRound = new Map(currentAnswers.map((a) => [a.player_id, a.points_awarded]))

  // ------------------------------------------------------------------ Question / résultats
  return (
    <main className="flex min-h-screen flex-col bg-gray-100">
      {/* Énoncé */}
      <header className="bg-white px-4 py-5 shadow">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4">
          <span className="shrink-0 rounded-full bg-violet-100 px-4 py-1.5 font-black text-violet-700">
            Question {index + 1}/{questions.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleStop}
              disabled={busy}
              title="Terminer la partie et afficher le podium"
              className="flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-50"
            >
              <Square className="h-3 w-3" />
              Terminer
            </button>
            <span className="flex items-center gap-1.5 rounded-full bg-gray-100 px-3 py-1 text-sm font-bold text-gray-600">
              PIN {session.pin}
            </span>
          </div>
        </div>
        <h1 className="mx-auto mt-4 max-w-5xl text-center text-3xl font-black text-gray-900 sm:text-4xl">
          {question.text}
        </h1>
      </header>

      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-6">
        {errorBox}

        {/* Chrono + compteur, ou histogramme des réponses */}
        {!showResults ? (
          <div className="flex items-center justify-between">
            <div
              className={`flex h-28 w-28 items-center justify-center rounded-full text-5xl font-black text-white shadow-lg transition-colors ${
                secondsLeft <= 5 ? 'bg-red-600' : 'bg-violet-600'
              }`}
              aria-label={`${secondsLeft} secondes restantes`}
            >
              {secondsLeft}
            </div>
            <button
              type="button"
              onClick={() => void closeQuestion()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-xl px-4 py-2 font-bold text-gray-500 hover:bg-gray-200 disabled:opacity-50"
            >
              <SkipForward className="h-5 w-5" />
              Passer
            </button>
            <div className="flex flex-col items-center rounded-2xl bg-white px-6 py-3 shadow">
              <span className="text-4xl font-black text-gray-900" data-testid="answer-count">
                {currentAnswers.length}/{players.length}
              </span>
              <span className="flex items-center gap-1 text-sm font-bold text-gray-500">
                <MessageSquareText className="h-4 w-4" /> réponses
              </span>
            </div>
          </div>
        ) : (
          <div className="flex h-40 items-end justify-center gap-4">
            {choices.map(({ index: i }) => {
              const { bg, icon: Icon } = ANSWER_STYLES[i]
              const correct = i === question.correct_index
              return (
                <div key={i} className={`flex w-20 flex-col items-center gap-1 ${correct ? '' : 'opacity-40'}`}>
                  <span className="flex items-center gap-1 text-xl font-black text-gray-800">
                    {correct && <Check className="h-5 w-5 text-green-600" strokeWidth={4} />}
                    {counts[i]}
                  </span>
                  <div
                    className={`w-full rounded-t-lg ${bg}`}
                    style={{ height: `${Math.max(8, (counts[i] / maxCount) * 100)}px` }}
                  />
                  <Icon className="h-6 w-6 fill-gray-700 text-gray-700" />
                </div>
              )
            })}
          </div>
        )}

        {/* Choix de réponse */}
        <div className="grid gap-3 sm:grid-cols-2">
          {choices.map(({ text: choice, index: i }) => {
            const { bg, icon: Icon } = ANSWER_STYLES[i]
            const correct = i === question.correct_index
            return (
              <div
                key={i}
                className={`flex min-h-20 items-center gap-4 rounded-xl ${bg} px-5 py-4 text-2xl font-extrabold text-white shadow-[0_5px_0_0_rgba(0,0,0,0.2)] transition-opacity ${
                  showResults && !correct ? 'opacity-30' : ''
                }`}
              >
                <Icon className="h-8 w-8 shrink-0 fill-white" />
                <span className="flex-1">{choice}</span>
                {showResults && correct && <Check className="h-9 w-9 shrink-0" strokeWidth={4} />}
              </div>
            )
          })}
        </div>

        {/* Explication pédagogique (après la révélation de la bonne réponse) */}
        {showResults && (question.explanation_text || explanationImage) && (
          <section
            aria-label="Explication"
            className="overflow-hidden rounded-2xl border-4 border-amber-300 bg-amber-50 shadow-lg"
          >
            <h2 className="flex items-center gap-2 bg-amber-300 px-5 py-2 text-lg font-black text-amber-950">
              <Lightbulb className="h-5 w-5" /> Explication
            </h2>
            <div
              className={`flex flex-col gap-5 p-5 ${
                question.explanation_text && explanationImage ? 'md:flex-row md:items-start' : 'items-center'
              }`}
            >
              {explanationImage && (
                <img
                  src={explanationImage}
                  alt="Illustration de l'explication"
                  className="max-h-80 w-auto max-w-full self-center rounded-xl bg-white object-contain shadow md:max-w-[50%]"
                />
              )}
              {question.explanation_text && (
                <p className="flex-1 whitespace-pre-line text-xl font-medium leading-relaxed text-gray-900">
                  {question.explanation_text}
                </p>
              )}
            </div>
          </section>
        )}

        {/* Classement intermédiaire */}
        {showResults && (
          <section className="mx-auto w-full max-w-xl space-y-3 rounded-2xl bg-white p-5 shadow">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-xl font-black text-gray-900">
                <Users className="h-5 w-5 text-violet-600" /> Classement
              </h2>
              <span className="text-sm font-semibold text-gray-500">Top 5</span>
            </div>
            <ol className="space-y-2">
              {ranking.slice(0, 5).map((p, i) => {
                const gained = pointsThisRound.get(p.id) ?? 0
                return (
                  <li
                    key={p.id}
                    className="flex items-center gap-3 rounded-xl bg-gray-50 px-4 py-2 text-lg font-bold text-gray-800"
                  >
                    <span className="w-6 text-violet-700">{i + 1}</span>
                    <span className="flex-1 truncate">{p.nickname}</span>
                    {gained > 0 && <span className="text-sm text-green-600">+{gained}</span>}
                    <span className="tabular-nums">{p.score}</span>
                  </li>
                )
              })}
            </ol>
          </section>
        )}
      </div>

      {/* Toujours visible, sans faire défiler l'écran projeté */}
      {showResults && (
        <footer className="sticky bottom-0 border-t border-gray-200 bg-white/95 px-4 py-3 shadow-[0_-4px_12px_rgba(0,0,0,0.08)] backdrop-blur">
          <div className="mx-auto flex max-w-5xl justify-end">
            <button
              type="button"
              onClick={() => void (isLast ? finishGame() : goToNextQuestion())}
              disabled={busy}
              className="flex items-center justify-center gap-2 rounded-xl bg-violet-600 px-6 py-3 text-lg font-black text-white shadow-[0_4px_0_0_rgba(0,0,0,0.25)] hover:bg-violet-700 active:translate-y-0.5 active:shadow-none disabled:opacity-50"
            >
              {isLast ? 'Voir le podium final' : 'Question suivante'}
              {busy ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : isLast ? (
                <Trophy className="h-5 w-5" />
              ) : (
                <ChevronRight className="h-5 w-5" />
              )}
            </button>
          </div>
        </footer>
      )}
    </main>
  )
}
