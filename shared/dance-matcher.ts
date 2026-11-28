/**
 * Dance matcher — finds which of five reference rhythm shapes ("dances") is
 * nearest to the current torus features, by weighted centroid distance. The
 * centroids were fitted to simulated rhythms and are not validated on people
 * (see shared/constants.ts).
 *
 * Source: Cardiac Torus Paper IV, Section 5
 */
import { DANCE_CENTROIDS, KAPPA_SCALE, GINI_SCALE, SPREAD_SCALE } from './constants';
import type { DanceMatch } from './types';

/**
 * Matches current torus features (κ median, Gini, spread) against the five
 * dance centroids. Returns the nearest with its match share and runner-up.
 * `confidence` is the nearest centroid's share of the summed inverse
 * distances — a relative closeness, not a probability of being right.
 *
 * Source: Cardiac Torus Paper IV, Section 5.2
 */
export function matchDance(kappaMedian: number, giniVal: number, spread: number): DanceMatch {
  const distances = DANCE_CENTROIDS.map(d => ({
    dance: d,
    dist: Math.sqrt(
      Math.pow((kappaMedian - d.kappa) / KAPPA_SCALE, 2) +
      Math.pow((giniVal - d.gini) / GINI_SCALE, 2) +
      Math.pow((spread - d.spread) / SPREAD_SCALE, 2)
    ),
  }));
  distances.sort((a, b) => a.dist - b.dist);
  const totalInvDist = distances.reduce((s, d) => s + 1 / (d.dist + 0.01), 0);
  const confidence = (1 / (distances[0].dist + 0.01)) / totalInvDist;
  return {
    name: distances[0].dance.name,
    confidence,
    runnerUp: distances[1].dance.name,
    runnerUpConfidence: (1 / (distances[1].dist + 0.01)) / totalInvDist,
    kappaMedian, gini: giniVal, spread, bpm: 0,
  };
}
