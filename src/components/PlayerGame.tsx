import { useEffect, useState } from 'react'
import { CheckCircle2, Clock, Home, Loader2, LogOut, Medal, Send, XCircle } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { onPageVisible, playerStorage } from '../lib/gameStorage'
import { ANSWER_STYLES, visibleChoices } from '../lib/answerStyles'
import { isNetworkError } from '../lib/errors'
import { ordinal, rankOf, sortByScore } from '../lib/ranking'
import { mostAdvanced, startSafetyPolling } from '../lib/realtime'
import { useWakeLock } from '../lib/useWakeLock'
import type { Answer, GameSession, Player, Question } from '../types/database'

const RETRY_MS = 2_000 // nouvelle tentative après une lecture échouée (coupure réseau)

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

// Réponse du joueur pour une question d'une partie donnée (filtre strict, jamais celle d'un autre).
// null = aucune réponse enregistrée ; une lecture échouée lève une erreur, pour ne jamais
// confondre « pas de réponse » et « pas de réseau ».
async function fetchOwnAnswer(sessionId: string, playerId: string, questionId: string): Promise<Answer | null> {
  const { data, error } = await supabase
    .from('answers')
    .select('*')
    .eq('session_id', sessionId)
    .eq('player_id', playerId)
    .eq('question_id', questionId)
    .maybeSingle()
  if (error) throw error
  return data
}

// Rappel d'une réponse (forme + couleur) : celle qu'il a choisie, ou la bonne réponse
function AnswerReminder({ label, choiceIndex, testId }: { label: string; choiceIndex: number; testId: string }) {
  const style = ANSWER_STYLES[choiceIndex]
  if (!style) return null
  const Icon = style.icon
  return (
    <p className="flex items-center gap-2 rounded-full bg-black/20 px-4 py-1.5 text-base font-bold" data-testid={testId}>
      {label}
      <span className={`flex h-7 w-7 items-center justify-center rounded-md ${style.bg}`}>
        <Icon className="h-4 w-4 fill-white text-white" />
      </span>
      {style.shape}
    </p>
  )
}

// Le joueur n'a besoin que du nombre de choix : on ne charge ni l'énoncé ni la bonne réponse
type PlayerQuestion = Pick<Question, 'id' | 'position' | 'choices'>

interface PlayerGameProps {
  player: Player
  session: GameSession
  onLeave: () => void
}

export default function PlayerGame({ player, session: initialSession, onLeave }: PlayerGameProps) {
  const [session, setSession] = useState(initialSession)
  const [questions, setQuestions] = useState<PlayerQuestion[] | null>(null)
  const [myAnswers, setMyAnswers] = useState<Record<string, Answer>>({}) // par question_id
  const [ranking, setRanking] = useState<Player[] | null>(null)
  const [sending, setSending] = useState(false)
  // Erreur d'envoi, rattachée à la question concernée (disparaît à la question suivante)
  const [sendError, setSendError] = useState<{ questionId: string; message: string } | null>(null)
  // Bonne réponse de la question affichée en résultats (lue seulement après la clôture)
  const [correctIndex, setCorrectIndex] = useState<number | null>(null)
  useWakeLock(session.status !== 'finished')

  const index = session.current_question_index
  const question = questions?.[index] ?? null
  const myAnswer = question ? myAnswers[question.id] : undefined

  // Questions du quiz (nombre de choix uniquement)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      // Sans les questions, aucun bouton de réponse : on réessaie jusqu'au retour du réseau
      while (!cancelled) {
        const { data } = await supabase
          .from('questions')
          .select('id, position, choices')
          .eq('quiz_id', session.quiz_id)
          .is('archived_at', null)
          .order('position')
        if (cancelled) return
        if (data) return setQuestions(data)
        await wait(RETRY_MS)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [session.quiz_id])

  // Suit la partie en direct (nouvelle question, résultats, fin)
  useEffect(() => {
    let cancelled = false
    let connected = false
    const update = (incoming: GameSession) => setSession((current) => mostAdvanced(current, incoming))
    const channel = supabase
      .channel(`player-game-${session.id}-${crypto.randomUUID()}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'game_sessions', filter: `id=eq.${session.id}` },
        (payload) => update(payload.new as GameSession),
      )
      .subscribe((s) => {
        connected = s === 'SUBSCRIBED'
        if (connected && !cancelled) void refresh()
      })

    // Rattrape l'état réel : après (ré)abonnement et au retour sur l'onglet / déverrouillage du téléphone
    async function refresh() {
      const { data } = await supabase.from('game_sessions').select('*').eq('id', session.id).single()
      if (!cancelled && data) update(data)
    }
    const stopVisible = onPageVisible(() => void refresh())
    const stopPolling = startSafetyPolling(() => void refresh(), () => connected)

    return () => {
      cancelled = true
      stopVisible()
      stopPolling()
      void supabase.removeChannel(channel)
    }
  }, [session.id])

  // Partie terminée : plus de reconnexion automatique à cette partie
  useEffect(() => {
    if (session.status === 'finished') playerStorage.clear()
  }, [session.status])

  // Question en cours : retrouve SA réponse déjà envoyée (ex. après un rafraîchissement de page).
  // Filtre strict : cette partie + ce joueur + cette question.
  const currentQuestionId = question?.id
  useEffect(() => {
    if (session.status !== 'question' || !currentQuestionId) return
    let cancelled = false
    fetchOwnAnswer(session.id, player.id, currentQuestionId)
      .then((answer) => {
        if (!cancelled && answer) setMyAnswers((m) => ({ ...m, [answer.question_id]: answer }))
      })
      .catch(() => {
        // Lecture impossible : les boutons restent affichés, Supabase refuse de toute façon un doublon
      })
    return () => {
      cancelled = true
    }
  }, [session.status, session.id, currentQuestionId, player.id])

  // Passage en résultats / fin : tout est relu dans Supabase (source de vérité), jamais déduit
  // de l'état local. Sa réponse (partie + joueur + question) remplace la valeur locale, et le
  // classement de CETTE partie donne son score total et son rang.
  // Clé « statut:question » des résultats relus : évite d'afficher ceux de la question précédente
  const [loadedResultsKey, setLoadedResultsKey] = useState<string | null>(null)
  const resultsKey = `${session.status}:${currentQuestionId ?? ''}`
  // Sans la liste des questions, on ne sait pas encore de quelle réponse parler : on attend
  const resultsLoaded = questions !== null && loadedResultsKey === resultsKey
  useEffect(() => {
    if (session.status !== 'results' && session.status !== 'finished') return
    let cancelled = false
    setRanking(null)
    setCorrectIndex(null)

    async function loadResults() {
      const questionId = session.status === 'results' ? currentQuestionId : undefined
      const [playersRes, answer, correctRes] = await Promise.all([
        supabase.from('players').select('*').eq('session_id', session.id),
        questionId ? fetchOwnAnswer(session.id, player.id, questionId) : null,
        questionId ? supabase.from('questions').select('correct_index').eq('id', questionId).single() : null,
      ])
      if (playersRes.error) throw playersRes.error
      if (correctRes?.error) throw correctRes.error
      return { players: playersRes.data, answer, correctIndex: correctRes?.data.correct_index ?? null }
    }

    void (async () => {
      // Coupure réseau : on réessaie plutôt que d'annoncer à tort « Temps écoulé ! »
      let results: Awaited<ReturnType<typeof loadResults>> | null = null
      while (!results) {
        results = await loadResults().catch(() => null)
        if (cancelled) return
        if (!results) await wait(RETRY_MS)
        if (cancelled) return
      }
      const { players, answer } = results
      if (session.status === 'results' && currentQuestionId) {
        setMyAnswers((m) => {
          const next = { ...m }
          if (answer) next[currentQuestionId] = answer
          else delete next[currentQuestionId]
          return next
        })
      }
      setCorrectIndex(results.correctIndex)
      setRanking(sortByScore(players))
      setLoadedResultsKey(`${session.status}:${currentQuestionId ?? ''}`)
    })()
    return () => {
      cancelled = true
    }
  }, [session.status, session.id, currentQuestionId, player.id])

  async function sendAnswer(choiceIndex: number) {
    if (!question || myAnswer || sending) return
    setSending(true)
    setSendError(null)
    const { data, error } = await supabase
      .from('answers')
      .insert({ session_id: session.id, player_id: player.id, question_id: question.id, choice_index: choiceIndex })
      .select('*')
      .single()
    if (error?.code === '23505') {
      // Déjà enregistrée (ex. réseau coupé juste après l'envoi) : on affiche celle qui compte
      const recorded = await fetchOwnAnswer(session.id, player.id, question.id).catch(() => null)
      setSending(false)
      if (recorded) setMyAnswers((m) => ({ ...m, [recorded.question_id]: recorded }))
      else setSendError({ questionId: question.id, message: 'Tu as déjà répondu à cette question.' })
      return
    }
    setSending(false)
    if (error) {
      setSendError({
        questionId: question.id,
        message:
          error.message.includes('pas ouvertes') || error.message.includes('question en cours')
            ? 'Trop tard, la question est terminée !'
            : error.message.includes('ne fait pas partie')
              ? 'Tu ne fais plus partie de cette partie.'
              : isNetworkError(error)
                ? 'Connexion perdue : ta réponse n’est pas partie. Réessaie vite !'
                : `Réponse non envoyée : ${error.message}`,
      })
      return
    }
    if (data.player_id === player.id && data.session_id === session.id) {
      setMyAnswers((m) => ({ ...m, [data.question_id]: data }))
    }
  }

  const me = ranking?.find((p) => p.id === player.id)
  const rank = ranking ? rankOf(ranking, player.id) : null

  function handleQuit() {
    if (window.confirm('Quitter la partie ? Tu ne pourras plus y revenir.')) onLeave()
  }

  const header = (
    <header className="flex items-center justify-between gap-3 bg-black/20 px-4 py-3 text-white">
      <span className="min-w-0 truncate font-black">{player.nickname}</span>
      {questions && index >= 0 && session.status !== 'finished' && (
        <span className="shrink-0 rounded-full bg-white/20 px-3 py-1 text-sm font-bold">
          Question {Math.min(index + 1, questions.length)}/{questions.length}
        </span>
      )}
      <span className="flex shrink-0 items-center gap-2 text-sm font-semibold text-white/80">
        PIN {session.pin}
        {session.status !== 'finished' && (
          <button
            type="button"
            onClick={handleQuit}
            title="Quitter la partie"
            aria-label="Quitter la partie"
            className="rounded-lg p-1.5 text-white/60 hover:bg-white/15 hover:text-white"
          >
            <LogOut className="h-4 w-4" />
          </button>
        )}
      </span>
    </header>
  )

  // ------------------------------------------------------------------ Fin de partie
  if (session.status === 'finished') {
    const total = ranking?.length ?? 0
    const onPodium = rank !== null && rank <= 3
    return (
      <main className="flex min-h-dvh flex-col bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600">
        {header}
        <div className="flex flex-1 flex-col items-center justify-center gap-6 p-6 text-center text-white">
          {!ranking ? (
            <Loader2 className="h-12 w-12 animate-spin" />
          ) : (
            <>
              <Medal className={`h-24 w-24 ${onPodium ? 'text-amber-300' : 'text-white/70'}`} />
              <div className="space-y-2">
                <p className="text-xl font-semibold text-white/85">Partie terminée !</p>
                <h1 className="text-5xl font-black">
                  {rank !== null ? `${ordinal(rank)} sur ${total}` : 'Classement indisponible'}
                </h1>
                <p className="text-xl font-bold">
                  {onPodium ? 'Bravo, tu es sur le podium !' : 'Bien joué, la prochaine sera la bonne !'}
                </p>
              </div>
              <p className="rounded-2xl bg-white px-8 py-4 text-3xl font-black text-violet-700">
                {me?.score ?? 0} pts
              </p>
            </>
          )}
          <button
            type="button"
            onClick={onLeave}
            className="flex items-center gap-2 rounded-xl bg-white/15 px-6 py-3 font-bold ring-2 ring-white/40 hover:bg-white/25"
          >
            <Home className="h-5 w-5" />
            Retour à l'accueil
          </button>
        </div>
      </main>
    )
  }

  // ------------------------------------------------------------------ Résultats de la question
  if (session.status === 'results') {
    if (!resultsLoaded) {
      return (
        <main className="flex min-h-dvh flex-col bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600">
          {header}
          <div className="flex flex-1 items-center justify-center text-white">
            <Loader2 className="h-12 w-12 animate-spin" />
          </div>
        </main>
      )
    }
    const correct = myAnswer?.is_correct ?? false
    // Bon choix mais reçu après la fin du temps : 0 point, sans dire à tort que c'était faux
    const tooLate = myAnswer !== undefined && !correct && myAnswer.choice_index === correctIndex
    const bg = !myAnswer || tooLate ? 'from-gray-700 to-gray-800' : correct ? 'from-green-600 to-emerald-700' : 'from-red-600 to-rose-700'
    return (
      <main className={`flex min-h-dvh flex-col bg-gradient-to-br ${bg}`}>
        {header}
        <div className="flex flex-1 flex-col items-center justify-center gap-6 p-6 text-center text-white">
          {!myAnswer || tooLate ? (
            <Clock className="h-24 w-24" />
          ) : correct ? (
            <CheckCircle2 className="h-24 w-24" />
          ) : (
            <XCircle className="h-24 w-24" />
          )}
          <h1 className="text-5xl font-black">
            {!myAnswer ? 'Temps écoulé\u00a0!' : tooLate ? 'Bon choix, mais trop tard\u00a0!' : correct ? 'Bonne réponse\u00a0!' : 'Raté\u00a0!'}
          </h1>
          <p className="rounded-full bg-black/20 px-6 py-2 text-2xl font-black">
            +{myAnswer?.points_awarded ?? 0} points
          </p>
          {myAnswer && (
            <AnswerReminder label="Ta réponse :" choiceIndex={myAnswer.choice_index} testId="chosen-answer" />
          )}
          {!correct && !tooLate && correctIndex !== null && (
            <AnswerReminder label="Bonne réponse :" choiceIndex={correctIndex} testId="correct-answer" />
          )}
          {!ranking ? (
            <Loader2 className="h-8 w-8 animate-spin" />
          ) : (
            <div className="space-y-1">
              <p className="text-xl font-bold">Score total : {me?.score ?? 0} pts</p>
              {rank !== null && (
                <p className="text-lg text-white/90">
                  Tu es <strong>{ordinal(rank)}</strong> sur {ranking.length}
                </p>
              )}
            </div>
          )}
          <p className="text-sm text-white/75">Regarde l'écran principal…</p>
        </div>
      </main>
    )
  }

  // ------------------------------------------------------------------ Question en cours
  return (
    <main className="flex min-h-dvh flex-col bg-gradient-to-br from-violet-800 via-purple-700 to-fuchsia-600">
      {header}
      {!question ? (
        <div className="flex flex-1 items-center justify-center text-white">
          <Loader2 className="h-12 w-12 animate-spin" />
        </div>
      ) : myAnswer ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-6 p-6 text-center text-white">
          {(() => {
            const { bg, icon: Icon } = ANSWER_STYLES[myAnswer.choice_index]
            return (
              <div className={`flex h-28 w-28 items-center justify-center rounded-3xl ${bg} shadow-xl`}>
                <Icon className="h-16 w-16 fill-white text-white" />
              </div>
            )
          })()}
          <h1 className="flex items-center gap-3 text-4xl font-black">
            <Send className="h-9 w-9" /> Réponse envoyée&nbsp;!
          </h1>
          <AnswerReminder label="Ta réponse :" choiceIndex={myAnswer.choice_index} testId="chosen-answer" />
          <p className="flex items-center gap-2 text-xl text-white/85">
            <Loader2 className="h-5 w-5 animate-spin" /> En attente des autres…
          </p>
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-3 p-3">
          {sendError?.questionId === question.id && (
            <p role="alert" className="rounded-xl bg-white px-4 py-3 text-center font-bold text-red-700">
              {sendError.message}
            </p>
          )}
          <div className={`grid flex-1 gap-3 ${visibleChoices(question.choices).length > 2 ? 'grid-cols-2 grid-rows-2' : 'grid-cols-1 grid-rows-2 sm:grid-cols-2 sm:grid-rows-1'}`}>
            {visibleChoices(question.choices).map(({ index: i }) => {
              const { bg, icon: Icon, label } = ANSWER_STYLES[i]
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => void sendAnswer(i)}
                  disabled={sending}
                  aria-label={`Réponse ${label}`}
                  className={`flex min-h-32 items-center justify-center rounded-2xl ${bg} shadow-[0_6px_0_0_rgba(0,0,0,0.25)] transition hover:brightness-110 active:translate-y-1 active:shadow-none disabled:opacity-60`}
                >
                  <Icon className="h-20 w-20 fill-white text-white" />
                </button>
              )
            })}
          </div>
        </div>
      )}
    </main>
  )
}
