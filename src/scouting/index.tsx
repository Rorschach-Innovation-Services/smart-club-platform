/**
 * Scouting & Talent ID for one client, for the operator portal (ADR 0025). The host page passes
 * the client's slug and the loaders (the platform api); everything shown comes from that
 * client's own data. Navigation is URL query params (?view=, ?pw=, ?ptab= …) on the host route.
 */
import { ScoutingDataProvider, type ScoutingLoaders } from './data';
import { OperatorScoutingPage } from './scouting-page';
import './scouting.css';

export type { ScoutingLoaders, ScoutListsState } from './data';
export { scoutingKeys, useDetectedNames } from './data';
export type { DetectedNames } from './from-platform';

export function ScoutingApp({
  slug,
  loaders,
  onOpenData,
  operatorEmail,
}: {
  slug: string;
  loaders: ScoutingLoaders;
  /** Opens the client's data page (uploads and settings; 'settings' at the settings). */
  onOpenData?: (section?: 'settings') => void;
  /** The signed-in operator, named on exports. */
  operatorEmail?: string;
}) {
  // Keyed by client: switching clients starts afresh (the shared lists are per client).
  return (
    <ScoutingDataProvider
      key={slug}
      slug={slug}
      loaders={loaders}
      onOpenData={onOpenData}
      operatorEmail={operatorEmail}
    >
      <OperatorScoutingPage />
    </ScoutingDataProvider>
  );
}
