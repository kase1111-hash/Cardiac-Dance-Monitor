/**
 * Words for the dance card.
 *
 * The card used to print "64% confidence" and "Runner-up: The Sway (21%)".
 * Those numbers are not probabilities: they are each centroid's share of the
 * summed inverse distances, so five equidistant centroids read "20%" and a
 * point far from every centroid can still read "60%". The centroids
 * themselves were fitted to the app's simulated rhythms, and on real
 * recordings the labels do not reliably match the rhythms they are named
 * after. The card now says what the label is — the nearest of five
 * reference shapes — with no percentage.
 */
import type { DanceMatch } from '../../shared/types';
import { CONFIDENCE_UNCERTAIN, CONFIDENCE_LOW } from '../../shared/constants';

export type MatchTier = 'none' | 'unclear' | 'weak' | 'nearest';

export interface DanceCaption {
  tier: MatchTier;
  /** Dance name, or 'Uncertain' when no shape is clearly nearest. */
  title: string;
  /** One line under the title. */
  detail: string;
  /** The next-nearest shape, when there is a clear nearest one. */
  next: string | null;
}

export function danceCaption(match: DanceMatch | null): DanceCaption {
  if (!match) {
    return { tier: 'none', title: 'Uncertain', detail: 'Waiting for data...', next: null };
  }
  // NaN fails every comparison, so test finiteness explicitly.
  if (!Number.isFinite(match.confidence) || match.confidence < CONFIDENCE_UNCERTAIN) {
    return {
      tier: 'unclear',
      title: 'Uncertain',
      detail: 'No reference shape is clearly nearest',
      next: null,
    };
  }
  const weak = match.confidence < CONFIDENCE_LOW;
  return {
    tier: weak ? 'weak' : 'nearest',
    title: match.name,
    detail: weak
      ? 'Weak match · nearest of 5 reference shapes (unvalidated)'
      : 'Nearest of 5 reference shapes (unvalidated)',
    next: match.runnerUp,
  };
}
