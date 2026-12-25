// Classement par score décroissant (à égalité : ordre d'arrivée)
export function sortByScore<T extends { score: number; joined_at: string }>(players: T[]): T[] {
  return [...players].sort((a, b) => b.score - a.score || a.joined_at.localeCompare(b.joined_at))
}

// Place d'un participant (1 = premier), identique à celle affichée sur l'écran de l'hôte :
// une égalité est départagée par l'ordre d'arrivée, partout de la même façon.
export function rankOf<T extends { id: string; score: number; joined_at: string }>(
  players: T[],
  playerId: string,
): number | null {
  const position = sortByScore(players).findIndex((p) => p.id === playerId)
  return position === -1 ? null : position + 1
}

export function ordinal(rank: number): string {
  return rank === 1 ? '1er' : `${rank}e`
}
