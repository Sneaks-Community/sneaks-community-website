import type { QueryResult } from 'gamedig';

type Counted = Pick<QueryResult, 'numplayers' | 'players' | 'bots' | 'raw'>;

// Humans and bots from the player list. A server that withholds the list leaves both empty,
// so its reported totals stand in: numplayers includes bots, and only Valve servers report numbots.
export const playerCounts = (state: Counted): { players: number; bots: number } => {
    if (state.players.length > 0 || state.bots.length > 0 || !(state.numplayers > 0)) {
        return { players: state.players.length, bots: state.bots.length };
    }
    const reportedBots = Number((state.raw as { numbots?: unknown } | undefined)?.numbots) || 0;
    const bots = Math.min(reportedBots, state.numplayers);
    return { players: state.numplayers - bots, bots };
};
