// sc: /api/search?format=json carries the search-by-meaning similarity as `score`.
import { afterEach, describe, expect, it } from 'bun:test';
import express from 'express';
import { SessionStore } from '../../../src/services/sqlite/SessionStore.js';
import { SessionSearch } from '../../../src/services/sqlite/SessionSearch.js';
import { fixedVectorSearch, rankedHits } from '../../helpers/vector-search.js';
import { SearchManager } from '../../../src/services/worker/SearchManager.js';
import { FormattingService } from '../../../src/services/worker/FormattingService.js';
import { TimelineService } from '../../../src/services/worker/TimelineService.js';
import { SearchRoutes } from '../../../src/services/worker/http/routes/SearchRoutes.js';
import { semanticScore } from '../../../src/services/worker/search/SearchOrchestrator.js';
import { ModeManager } from '../../../src/services/domain/ModeManager.js';

let store: SessionStore;
afterEach(() => store?.close());

// Observations 1-3 share the keyword "Authentication"; 4 only matches by keyword ("Lonely").
function fixture(hits: ReturnType<typeof rankedHits>) {
  ModeManager.getInstance().loadMode('code');
  store = new SessionStore(':memory:');
  const sessionId = store.createSDKSession('content', 'auth-service', 'Authentication');
  store.ensureMemorySessionIdRegistered(sessionId, 'memory');
  const epoch = Date.now();
  for (let n = 1; n <= 4; n++) {
    store.storeObservation('memory', 'auth-service', {
      type: 'discovery', title: n === 4 ? 'Lonely keyword note' : `Authentication note ${n}`, subtitle: null,
      narrative: n === 4 ? 'Lonely' : 'Token renewal', facts: [], concepts: [], files_read: [], files_modified: [],
    }, n, 0, epoch - n * 1000);
  }
  return new SearchManager(new SessionSearch(store.db), store, fixedVectorSearch(hits), new FormattingService(), new TimelineService());
}

async function searchJson(manager: SearchManager, params: Record<string, string>) {
  const app = express();
  new SearchRoutes(manager).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No owned HTTP address');
  try {
    const query = new URLSearchParams({ type: 'observations', format: 'json', project: 'auth-service', ...params });
    const response = await fetch(`http://127.0.0.1:${address.port}/api/search?${query}`);
    expect(response.status).toBe(200);
    return await response.json() as { observations: Array<{ id: number; score?: number; title: string }> };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('semantic score on /api/search (sc)', () => {
  const distances = [0.05, 0.2, 0.4];
  const hits = () => rankedHits('observation', [1, 2, 3], i => distances[i]);

  for (const orderBy of ['relevance', 'date_desc']) {
    it(`returns score = 1 - distance for rows ranked by meaning (${orderBy})`, async () => {
      const result = await searchJson(fixture(hits()), { query: 'Authentication', orderBy });
      const scores = new Map(result.observations.map(row => [row.id, row.score]));
      expect(scores.get(1)).toBeCloseTo(0.95, 10);
      expect(scores.get(2)).toBeCloseTo(0.8, 10);
      expect(scores.get(3)).toBeCloseTo(0.6, 10);
    });
  }

  it('leaves score absent on a row only the keyword leg found', async () => {
    const result = await searchJson(fixture(hits()), { query: 'Lonely', orderBy: 'relevance' });
    const lonely = result.observations.find(row => row.id === 4);
    expect(lonely).toBeDefined();
    expect(lonely).not.toHaveProperty('score');
  });

  it('leaves score absent when search by meaning is off', async () => {
    ModeManager.getInstance().loadMode('code');
    fixture([]);
    const keywordOnly = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
    const result = await searchJson(keywordOnly, { query: 'Authentication' });
    expect(result.observations.length).toBeGreaterThan(0);
    for (const row of result.observations) expect(row).not.toHaveProperty('score');
  });

  it('clamps the similarity into 0-1 and drops a non-finite one', () => {
    expect(semanticScore(1.0004)).toBe(1);
    expect(semanticScore(-0.2)).toBe(0);
    expect(semanticScore(0.7)).toBe(0.7);
    expect(semanticScore(-Infinity)).toBeUndefined();
    expect(semanticScore(Number.NaN)).toBeUndefined();
  });
});
