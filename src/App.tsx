import { lazy, Suspense } from 'react'
import ErrorBoundary from './components/ErrorBoundary'
import { useHashRoute } from './lib/route'
import ParticipantApp from './pages/ParticipantApp'

// Chargé à part : les téléphones des participants ne téléchargent pas l'espace hôte
const AdminApp = lazy(() => import('./pages/AdminApp'))

// Deux interfaces séparées par l'URL :
//   /          → Participant (rejoindre une partie avec un PIN, aucun accès hôte)
//   /#/admin   → Hôte (code secret VITE_ADMIN_PIN demandé une fois par onglet)
export default function App() {
  const route = useHashRoute()
  return (
    <ErrorBoundary>
      {route === 'admin' ? (
        <Suspense fallback={<div className="min-h-dvh bg-violet-800" />}>
          <AdminApp />
        </Suspense>
      ) : (
        <ParticipantApp />
      )}
    </ErrorBoundary>
  )
}
