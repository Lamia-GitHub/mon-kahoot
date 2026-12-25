import { useEffect } from 'react'
import { onPageVisible } from './gameStorage'

// Empêche l'écran de se mettre en veille pendant une partie (téléphones et PC de l'hôte).
// Sans effet si le navigateur ne le permet pas : le jeu fonctionne quand même.
export function useWakeLock(active = true) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let cancelled = false

    async function request() {
      if (lock && !lock.released) return
      try {
        const acquired = await navigator.wakeLock.request('screen')
        if (cancelled) void acquired.release()
        else lock = acquired
      } catch {
        // refusé (batterie faible, onglet masqué…)
      }
    }

    void request()
    // Le navigateur relâche le verrou quand l'onglet est masqué : on le redemande au retour
    const stopVisible = onPageVisible(() => void request())
    return () => {
      cancelled = true
      stopVisible()
      void lock?.release()
    }
  }, [active])
}
