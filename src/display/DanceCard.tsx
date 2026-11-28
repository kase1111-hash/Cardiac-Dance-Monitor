/**
 * Dance card — central display showing the identified dance.
 *
 * Shows: emoji (48px), dance name in bold, one line saying what the label
 * is (the nearest of five unvalidated reference shapes), and the next
 * nearest. No percentage: the match score is a relative closeness share,
 * not a confidence — see dance-caption.ts.
 *
 * Per SPEC Section 4.1 and CLAUDE.md Architecture Principle #5:
 * No clinical condition names. Dance names only.
 */
import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import type { DanceMatch } from '../../shared/types';
import { getDanceColor, getDanceEmoji } from '../../shared/dance-colors';
import { danceCaption } from './dance-caption';

interface Props {
  match: DanceMatch | null;
}

function DanceCardComponent({ match }: Props) {
  const caption = danceCaption(match);
  const isUncertain = caption.tier === 'none' || caption.tier === 'unclear';
  const isLow = caption.tier === 'weak';
  const color = isUncertain ? '#64748b' : getDanceColor(caption.title);
  const emoji = isUncertain ? '\u{2753}' : getDanceEmoji(caption.title);

  return (
    <View style={[styles.container, { borderColor: color + '40' }]}>
      <Text style={[styles.emoji, isLow && styles.dimmed]}>{emoji}</Text>
      <Text style={[styles.name, { color }, isLow && styles.dimmed]}>{caption.title}</Text>
      <Text style={caption.tier === 'none' ? styles.waiting : styles.detail}>{caption.detail}</Text>
      {caption.next && (
        <Text style={styles.runnerUp}>Next nearest: {caption.next}</Text>
      )}
    </View>
  );
}

export const DanceCard = React.memo(DanceCardComponent);

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#0a0a1a',
    borderRadius: 12,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
    marginVertical: 8,
  },
  emoji: {
    fontSize: 48,
    marginBottom: 8,
  },
  name: {
    fontSize: 24,
    fontWeight: '700',
  },
  dimmed: {
    opacity: 0.6,
  },
  detail: {
    color: '#94a3b8',
    fontSize: 13,
    marginTop: 4,
    textAlign: 'center',
  },
  runnerUp: {
    color: '#64748b',
    fontSize: 12,
    marginTop: 6,
  },
  waiting: {
    color: '#64748b',
    fontSize: 14,
    fontStyle: 'italic',
    marginTop: 4,
  },
});
