import { Component, type ReactNode } from 'react'

interface ErrorBoundaryProps {
  children: ReactNode
}

// Dernier recours : une erreur imprévue affiche ce message au lieu d'une page blanche.
// La partie en cours est mémorisée dans l'onglet : recharger la page y ramène.
export default class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-violet-800 p-6 text-center text-white">
        <h1 className="text-3xl font-black">Oups, un problème est survenu</h1>
        <p className="text-lg font-medium text-white/85">Recharge la page : si une partie est en cours, tu y reviendras.</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-xl bg-white px-6 py-3 text-lg font-black text-violet-700 hover:bg-violet-50"
        >
          Recharger la page
        </button>
      </main>
    )
  }
}
