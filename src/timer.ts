import type { SingleWod } from './types';

export const COUNTDOWN_MS = 10_000;

/**
 * Chrono calculé sur l'horloge système : il reste juste même si l'onglet est gelé
 * ou l'appli relancée. Le temps écoulé est négatif pendant le décompte de départ.
 */
export interface Clock {
  accumMs: number;
  /** Date.now() de la dernière reprise, ou null en pause. */
  resumedAt: number | null;
}

export type Cue = 'tick' | 'go' | 'rest' | 'end';

export interface Frame {
  phase: 'countdown' | 'running' | 'done';
  /** Valeur affichée : compte à rebours (décompte, AMRAP, EMOM) ou temps écoulé (For Time, Hyrox). */
  seconds: number;
  /** Intervalle EMOM en cours, à partir de 0. */
  interval: number;
  /** For Time et Hyrox : le time cap est passé, le chrono continue jusqu'au « Finish ». */
  overtime: boolean;
}

export const newClock = (now: number): Clock => ({ accumMs: -COUNTDOWN_MS, resumedAt: now });

export const elapsedMs = (clock: Clock, now: number): number =>
  clock.accumMs + (clock.resumedAt === null ? 0 : now - clock.resumedAt);

export const pause = (clock: Clock, now: number): Clock => ({ accumMs: elapsedMs(clock, now), resumedAt: null });

export const resume = (clock: Clock, now: number): Clock =>
  clock.resumedAt === null ? { ...clock, resumedAt: now } : clock;

export function totalMs(wod: SingleWod): number {
  switch (wod.type) {
    case 'amrap':
      return wod.duration_sec * 1000;
    case 'emom':
      return wod.interval_sec * wod.intervals * 1000;
    case 'for_time':
      return wod.time_cap_sec * 1000;
    case 'hyrox':
      // Sans time cap, le chrono tourne jusqu'au dernier segment.
      return wod.time_cap_sec === undefined ? Infinity : wod.time_cap_sec * 1000;
    case 'strength':
      // Une séance de force dure le temps de ses séries : le chrono ne fait que compter.
      return Infinity;
  }
}

/**
 * État du chrono à un instant. Un AMRAP ou un EMOM se termine avec sa durée ; un For Time ou un
 * Hyrox ne se termine jamais tout seul : passé le cap, il continue en « hors cap » jusqu'au Finish.
 */
export function frame(wod: SingleWod, ms: number): Frame {
  const total = totalMs(wod);
  if (ms < 0) return { phase: 'countdown', seconds: Math.ceil(-ms / 1000), interval: 0, overtime: false };
  if (wod.type === 'for_time' || wod.type === 'hyrox' || wod.type === 'strength') {
    return { phase: 'running', seconds: Math.floor(ms / 1000), interval: 0, overtime: ms >= total };
  }
  if (ms >= total) {
    return { phase: 'done', seconds: 0, interval: wod.type === 'emom' ? wod.intervals - 1 : 0, overtime: false };
  }
  if (wod.type === 'amrap') {
    return { phase: 'running', seconds: Math.ceil((total - ms) / 1000), interval: 0, overtime: false };
  }
  const span = wod.interval_sec * 1000;
  return {
    phase: 'running',
    seconds: Math.ceil((span - (ms % span)) / 1000),
    interval: Math.floor(ms / span),
    overtime: false,
  };
}

/** Durée de chaque segment en secondes entières, à partir des temps de passage cumulés. */
export function splitsFromMarks(marksMs: number[]): number[] {
  const cumulative = marksMs.map((ms) => Math.floor(ms / 1000));
  return cumulative.map((sec, i) => sec - (cumulative[i - 1] ?? 0));
}

/**
 * Temps par tour (ou par segment) d'un WOD fini en `timeSec`, sur `count` tours. Le dernier tour
 * prend l'écart avec le temps final : un temps corrigé à la saisie, ou un WOD arrêté sans valider
 * le dernier tour. Rien s'il manque un temps intermédiaire ou si le dernier tour tomberait sous 1 s.
 */
export function finishedSplits(splits: readonly number[], count: number, timeSec: number): number[] | undefined {
  if (splits.length === 0 || splits.length < count - 1 || splits.length > count) return undefined;
  const before = splits.slice(0, count - 1);
  const last = timeSec - before.reduce((sum, sec) => sum + sec, 0);
  return last >= 1 ? [...before, last] : undefined;
}

/** Temps des `done` premiers tours (ou segments), terminés avant l'arrêt, s'ils ont tous été relevés. */
export function stoppedSplits(splits: readonly number[], done: number): number[] | undefined {
  return done > 0 && splits.length >= done ? splits.slice(0, done) : undefined;
}

/**
 * Signaux sonores dus dans la fenêtre ]fromMs, toMs]. `boundaryAt` donne le signal d'une borne
 * (départ, changement d'intervalle, fin) ; un 3-2-1 est ajouté dans les trois secondes qui la précèdent.
 */
export function cuesIn(boundaryAt: (ms: number) => Cue | null, fromMs: number, toMs: number): Cue[] {
  const cues: Cue[] = [];
  for (let s = Math.floor(fromMs / 1000) + 1; s * 1000 <= toMs; s++) {
    const t = s * 1000;
    const cue = boundaryAt(t);
    if (cue) cues.push(cue);
    else if (boundaryAt(t + 1000) || boundaryAt(t + 2000) || boundaryAt(t + 3000)) cues.push('tick');
  }
  return cues;
}

/** Signaux d'un WOD : bip long au départ et à chaque changement d'intervalle, signal de fin. */
export function cuesBetween(wod: SingleWod, fromMs: number, toMs: number): Cue[] {
  const total = totalMs(wod);
  const span = wod.type === 'emom' ? wod.interval_sec * 1000 : total;
  return cuesIn(
    (t) => {
      if (t === total) return 'end';
      return t === 0 || (t > 0 && t < total && t % span === 0) ? 'go' : null;
    },
    fromMs,
    toMs,
  );
}
