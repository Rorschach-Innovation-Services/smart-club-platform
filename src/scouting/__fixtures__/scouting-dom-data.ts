/**
 * Tests only: the invented samples as one client's data — the franchise matches and the results
 * export as uploaded files (through the fake loaders), and the scouting events, pool and player
 * journeys (which a client can't load yet) layered on top.
 */
import * as SCOUTING_SAMPLE from './scouting-sample';
import * as PRO_SAMPLE from './pro-sample';
import { SAMPLE_RESULTS_CSV } from './pathways-sample';
import { samplePlayers } from './journeys-sample';
import { asClients, type Extras, type FakeSource } from './scouting-test-kit';

export { SCOUTING_SAMPLE, PRO_SAMPLE };

export const SOURCE: FakeSource = {
  files: [
    {
      kind: 'pro',
      name: 'franchise-matches.json',
      text: JSON.stringify(PRO_SAMPLE.SAMPLE_PRO_MATCHES),
    },
    { kind: 'results', name: 'results.csv', text: SAMPLE_RESULTS_CSV },
  ],
  settings: { franchise: 'hawks', unions: ['Highveld', 'Coastal', 'Inland', 'Western'] },
};

export const EXTRAS: Extras = {
  events: asClients([SCOUTING_SAMPLE.SAMPLE_TOURNAMENT, SCOUTING_SAMPLE.SAMPLE_CLUB_MATCH]),
  pools: [PRO_SAMPLE.SAMPLE_POOL],
  journeys: samplePlayers(),
};
