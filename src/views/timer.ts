import { playCue, unlockAudio } from '../audio';
import { choose, h, updateData, updateDisabled, updateHidden, updateText } from '../dom';
import { celebrate } from '../fireworks';
import { clock as clockText, duration, movementText, plural, today, wodHeadline } from '../format';
import { navigate, type View } from '../router';
import { isRest } from '../movements';
import { nextHyrox, segmentTargets } from '../race';
import { getGoals, getSession, setSession } from '../store';
import { cuesBetween, elapsedMs, frame, pause, resume, totalMs, type Frame } from '../timer';
import type { Movement } from '../types';
import { screenWake } from '../wake';
import { blockStep, endRun } from './blocks';
import { movementList } from './parts';
import { strengthTimerView } from './strengthTimer';

const TICK_MS = 100;
/** Au-delà de cet écart entre deux rafraîchissements (appli en arrière-plan), les bips manqués sont ignorés. */
const MAX_CUE_GAP_MS = 1500;
const URGENT_SEC = 3;
/** Durée minimale d'un tour ou d'un segment, pour qu'un double appui n'en valide pas deux. */
const MIN_SPLIT_MS = 1000;
/** WOD terminé : les feux d'artifice durent jusqu'à ce que l'on quitte le chrono ou la saisie du score. */
const CELEBRATION_SCREENS = ['/timer', '/score'];
/** Bips avant la fin d'un repos, en secondes. */
const REST_BEEPS = [3, 2, 1];

export function timerView(): View | null {
  const initial = getSession();
  if (!initial || initial.stage !== 'timer') return null;
  // Une séance de force a son propre chrono, série par série.
  if (initial.wod.type === 'strength') return strengthTimerView(initial, initial.wod);
  // Une séance en blocs se chronomètre bloc par bloc : `wod` est alors le bloc en cours.
  if (initial.wod.type === 'session') return null;
  const wod = initial.wod;
  const { wod_id, blocks } = initial;
  let clock = initial.clock;
  let rounds = initial.rounds;
  const marks = [...initial.marks];

  const total = totalMs(wod);
  const counted = wod.type === 'amrap' || (wod.type === 'for_time' && wod.rounds > 1);
  const maxRounds = wod.type === 'for_time' ? wod.rounds - 1 : Infinity;
  const segments = wod.type === 'hyrox' ? wod.segments : [];
  const stepped = wod.type === 'hyrox';
  /** AMRAP et EMOM s'arrêtent avec leur durée ; For Time et Hyrox continuent après le cap. */
  const endsAtTotal = wod.type === 'amrap' || wod.type === 'emom';
  const now = () => elapsedMs(clock, Date.now());
  const save = () => setSession({ stage: 'timer', wod, wod_id, clock, rounds, marks, ...(blocks && { blocks }) });
  /** Segment en cours (le dernier reste affiché une fois tous terminés). */
  const segmentIndex = () => Math.min(marks.length, segments.length - 1);
  // Course Hyrox prévue : l'objectif de chaque segment, d'après le plan de course.
  const race = stepped ? nextHyrox(getGoals(), today()) : undefined;
  const targets = race ? segmentTargets(segments, race.target_sec) : [];
  const planned = targets.some((target) => target !== null);
  /**
   * Repos en cours, sur le temps du chrono : il s'arrête avec la pause. Dans un Hyrox, la fin
   * d'un segment de repos passe d'elle-même au segment suivant.
   */
  let rest: { endMs: number; advance: boolean } | null = null;

  const phaseEl = h('p', { class: 'timer-phase' });
  const clockEl = h('p', { class: 'timer-clock', role: 'timer' });
  const subEl = h('p', { class: 'timer-sub' });
  const paceEl = h('p', { class: 'timer-pace', hidden: true });
  const planEl = h('div', { class: 'timer-plan' });
  const restClock = h('strong', { class: 'rest-clock', role: 'timer' });
  const restBox = h(
    'div',
    { class: 'rest-box', hidden: true },
    h('span', { class: 'rest-label' }, 'Repos'),
    restClock,
    h('button', { class: 'btn', onclick: () => endRest(false) }, 'Fin du repos'),
  );
  const roundLabel = h('span', { class: 'round-label' });
  const minusBtn = h(
    'button',
    {
      class: 'btn',
      'aria-label': stepped ? 'Revenir au segment précédent' : 'Retirer un tour',
      onclick: () => (stepped ? undoSegment() : changeRounds(-1)),
    },
    '−',
  );
  const plusBtn = h(
    'button',
    { class: 'btn grow', onclick: () => changeRounds(1) },
    wod.type === 'amrap' ? '+ 1 tour' : 'Tour suivant',
  );
  const roundBar = h('div', { class: 'round-bar' }, minusBtn, roundLabel, counted && plusBtn);
  const finishBtn = h('button', {
    class: 'btn primary big block',
    onclick: () => (stepped ? nextSegment() : void confirmFinish()),
  });
  const pauseBtn = h('button', { class: 'btn grow', onclick: togglePause });
  const runBar = h(
    'div',
    { class: 'row' },
    pauseBtn,
    h('button', { class: 'btn grow', onclick: () => void stop() }, 'Arrêter'),
  );
  // AMRAP et EMOM, une fois le temps écoulé : le score est déjà acquis, pas besoin de confirmer.
  const lastBlock = !blocks || blocks.index >= blocks.wod.blocks.length - 1;
  const scoreBtn = h('button', { class: 'btn primary big block', onclick: () => finish(true) }, lastBlock ? 'Finish' : 'Bloc suivant');
  const discardBtn = h('button', { class: 'btn ghost block', onclick: discard }, blocks ? 'Abandonner la séance' : 'Ne pas enregistrer');

  const el = h(
    'section',
    { class: 'timer' },
    h('header', { class: 'timer-head' }, h('strong', null, wod.title), h('span', null, blocks ? `${blockStep(blocks)} · ${wodHeadline(wod)}` : wodHeadline(wod))),
    h('div', { class: 'timer-face' }, phaseEl, clockEl, subEl, paceEl),
    restBox,
    planEl,
    h(
      'div',
      { class: 'timer-controls' },
      (counted || stepped) && roundBar,
      (wod.type === 'for_time' || stepped) && finishBtn,
      runBar,
      scoreBtn,
      discardBtn,
    ),
  );

  const slotAt = (interval: number): Movement[] =>
    wod.type === 'emom' ? (wod.slots[interval % wod.slots.length] ?? []) : [];

  function phaseText(f: Frame, paused: boolean): string {
    if (paused) return 'En pause';
    if (f.phase === 'countdown') return 'Prêt ?';
    if (f.phase === 'done') return 'Terminé !';
    if (f.overtime) return 'Hors cap';
    switch (wod.type) {
      case 'amrap':
        return 'Temps restant';
      case 'emom':
        return `Intervalle ${f.interval + 1} / ${wod.intervals}`;
      case 'for_time':
        return 'Temps écoulé';
      case 'hyrox':
        return 'Temps total';
    }
  }

  function subText(f: Frame, ms: number): string {
    if (f.phase === 'done') return '';
    // Temps passé dans le tour ou le segment en cours.
    const lap = clockText(Math.floor((ms - (marks.at(-1) ?? 0)) / 1000));
    switch (wod.type) {
      case 'amrap':
        return f.phase === 'countdown' ? `AMRAP ${duration(wod.duration_sec)}` : `Ce tour : ${lap}`;
      case 'for_time': {
        const cap = clockText(wod.time_cap_sec);
        if (f.overtime) {
          return counted ? `Ce tour : ${lap} · cap ${cap} dépassé` : `Cap ${cap} dépassé de ${clockText(f.seconds - wod.time_cap_sec)}`;
        }
        return counted && f.phase === 'running' ? `Ce tour : ${lap} · cap ${cap}` : `Time cap ${cap}`;
      }
      case 'emom': {
        if (f.phase === 'countdown') return `${wod.intervals} × ${duration(wod.interval_sec)}`;
        if (f.interval >= wod.intervals - 1) return 'Dernier intervalle';
        const next = slotAt(f.interval + 1);
        return `Ensuite : ${next.length > 0 ? next.map((movement) => movementText(movement)).join(' + ') : 'repos'}`;
      }
      case 'hyrox': {
        if (f.phase === 'countdown') return planned && race ? `${plural(segments.length, 'segment')} · plan ${clockText(race.target_sec)}` : plural(segments.length, 'segment');
        const target = targets[segmentIndex()];
        return target === null || target === undefined ? `Ce segment : ${lap}` : `Ce segment : ${lap} · objectif ${clockText(target)}`;
      }
    }
  }

  function planFor(f: Frame): HTMLElement[] {
    // Le bouton de repos n'apparaît que chrono lancé, et pas pendant un repos déjà en cours.
    const onRest = f.phase === 'running' && !rest ? (sec: number) => startRest(sec) : undefined;
    switch (wod.type) {
      case 'amrap':
        return [movementList(wod.movements, { onRest })];
      case 'emom':
        return [movementList(slotAt(f.interval))];
      case 'for_time': {
        const round = Math.min(rounds, wod.rounds - 1);
        const scheme = wod.rep_scheme;
        return [
          ...(scheme
            ? [
                h(
                  'p',
                  { class: 'scheme' },
                  scheme.map((reps, i) => h('span', { class: i === round ? 'current' : i < round ? 'past' : '' }, reps)),
                ),
              ]
            : []),
          movementList(wod.movements, { schemeReps: scheme?.[round], onRest }),
        ];
      }
      case 'hyrox': {
        const index = segmentIndex();
        const next = segments[index + 1];
        return [
          h('div', { class: 'segment-now' }, movementList(segments.slice(index, index + 1), { onRest: onRest && ((sec) => startRest(sec, true)) })),
          h('p', { class: 'segment-next' }, next ? `Ensuite : ${movementText(next)}` : 'Dernier segment'),
        ];
      }
    }
  }

  let planKey = '';
  /** Les feux d'artifice ne partent qu'une fois, quand le temps d'un AMRAP ou d'un EMOM s'achève. */
  let celebrated = frame(wod, now()).phase === 'done';

  function paint(): void {
    const ms = now();
    const f = frame(wod, ms);
    const done = f.phase === 'done';
    const running = f.phase === 'running';
    if (done && !celebrated) {
      celebrated = true;
      celebrate(CELEBRATION_SCREENS);
    }
    const paused = clock.resumedAt === null && !done;
    const countsDown = wod.type === 'amrap' || wod.type === 'emom';
    const left = countsDown ? f.seconds : Math.ceil((total - ms) / 1000);

    // Appelé toutes les 100 ms : chaque élément n'est modifié que si sa valeur change.
    updateData(el, 'phase', paused ? 'paused' : f.overtime ? 'overtime' : f.phase);
    el.toggleAttribute('data-urgent', running && !f.overtime && left <= URGENT_SEC);

    updateText(clockEl, f.phase === 'countdown' ? String(f.seconds) : clockText(f.seconds));
    updateText(phaseEl, phaseText(f, paused));
    updateText(subEl, subText(f, ms));

    const key = `${f.interval}:${rounds}:${marks.length}:${f.phase}:${rest ? 'rest' : ''}`;
    if (key !== planKey) {
      planKey = key;
      planEl.replaceChildren(...planFor(f));
    }

    if (stepped) {
      updateText(roundLabel, `Segment ${segmentIndex() + 1} / ${segments.length}`);
      updateDisabled(minusBtn, marks.length === 0);
      updateText(finishBtn, marks.length < segments.length - 1 ? 'Segment suivant' : 'Finish');
    } else {
      updateText(roundLabel, wod.type === 'for_time' ? `Tour ${Math.min(rounds + 1, wod.rounds)} / ${wod.rounds}` : plural(rounds, 'tour'));
      updateDisabled(minusBtn, rounds === 0);
      updateText(finishBtn, 'Finish');
    }
    paintPace();
    updateHidden(restBox, rest === null);
    el.toggleAttribute('data-resting', rest !== null);
    if (rest) updateText(restClock, clockText(Math.max(0, Math.ceil((rest.endMs - ms) / 1000))));
    updateDisabled(plusBtn, !running || rounds >= maxRounds);
    updateDisabled(finishBtn, !running || paused);
    updateText(pauseBtn, paused ? 'Reprendre' : 'Pause');
    for (const part of [roundBar, finishBtn, runBar]) updateHidden(part, done);
    for (const part of [scoreBtn, discardBtn]) updateHidden(part, !done);
  }

  /** Avance ou retard sur le plan de course, au dernier segment validé. */
  function paintPace(): void {
    const reached = targets.slice(0, marks.length);
    const last = marks.at(-1);
    if (!planned || last === undefined || reached.some((target) => target === null)) {
      updateHidden(paceEl, true);
      return;
    }
    const diff = Math.floor(last / 1000) - reached.reduce<number>((sum, target) => sum + (target ?? 0), 0);
    updateHidden(paceEl, false);
    const tone = `timer-pace ${diff <= 0 ? 'ahead' : 'behind'}`;
    if (paceEl.className !== tone) paceEl.className = tone;
    updateText(paceEl, diff === 0 ? 'Pile dans ton plan' : diff < 0 ? `En avance de ${clockText(-diff)} sur ton plan` : `En retard de ${clockText(diff)} sur ton plan`);
  }

  const wake = screenWake();
  let lastMs = now();

  function tick(): void {
    const ms = now();
    if (ms - lastMs <= MAX_CUE_GAP_MS) {
      cuesBetween(wod, lastMs, ms).forEach(playCue);
      if (rest) {
        const { endMs } = rest;
        if (REST_BEEPS.some((sec) => lastMs < endMs - sec * 1000 && ms >= endMs - sec * 1000)) playCue('tick');
      }
    }
    if (rest && ms >= rest.endMs) endRest(true);
    if (rest && frame(wod, ms).phase === 'done') rest = null;
    lastMs = ms;
    paint();
    if (endsAtTotal && ms >= total) wake.release();
  }

  function togglePause(): void {
    unlockAudio();
    clock = clock.resumedAt === null ? resume(clock, Date.now()) : pause(clock, Date.now());
    save();
    lastMs = now();
    paint();
  }

  /** AMRAP et For Time : valide le tour en cours en notant son temps de passage, ou annule le dernier. */
  function changeRounds(delta: number): void {
    if (delta > 0) {
      const ms = now();
      if (rounds >= maxRounds || ms - (marks.at(-1) ?? 0) < MIN_SPLIT_MS) return;
      marks.push(ms);
    } else {
      marks.pop();
    }
    rounds = Math.max(0, Math.min(rounds + delta, maxRounds));
    save();
    paint();
  }

  /** Lance un repos ; `advance` : c'est le segment en cours d'un Hyrox, validé à la fin du repos. */
  function startRest(sec: number, advance = false): void {
    unlockAudio();
    rest = { endMs: now() + sec * 1000, advance };
    playCue('rest');
    paint();
  }

  /** Fin du repos, à son terme (`onTime`) ou plus tôt à la demande. */
  function endRest(onTime: boolean): void {
    if (!rest) return;
    const { endMs, advance } = rest;
    rest = null;
    playCue('go');
    if (advance && marks.length < segments.length - 1) {
      marks.push(onTime ? endMs : now());
      save();
    }
    paint();
  }

  /** Hyrox : entrer dans un segment de repos lance son compte à rebours. */
  function enterSegment(): void {
    const segment = segments[marks.length];
    if (segment && isRest(segment) && marks.length < segments.length - 1) startRest(segment.duration_sec ?? 0, true);
  }

  /** Hyrox : valide le segment en cours ; le dernier passe par la confirmation du Finish. */
  function nextSegment(): void {
    const ms = now();
    if (ms < 0 || ms - (marks.at(-1) ?? 0) < MIN_SPLIT_MS) return;
    if (marks.length >= segments.length - 1) return void confirmFinish();
    rest = null;
    marks.push(ms);
    playCue('tick');
    save();
    enterSegment();
    paint();
  }

  function undoSegment(): void {
    rest = null;
    marks.pop();
    save();
    paint();
  }

  /**
   * For Time et Hyrox : « Finish » termine la séance après confirmation, pour éviter un arrêt
   * accidentel. Le temps retenu est celui de l'appui, pas celui de la confirmation.
   */
  async function confirmFinish(): Promise<void> {
    const at = now();
    const confirmed = await choose(
      blocks ? 'Terminer ce bloc ?' : 'Terminer la séance ?',
      blocks ? 'Le chrono de ce bloc s’arrête.' : 'Le chrono s’arrête et tu passes à la saisie du score.',
      [
        { label: 'Terminer', value: true, kind: 'primary' },
        { label: 'Continuer', value: false },
      ],
    );
    if (!confirmed) return;
    if (stepped) marks.push(at);
    celebrate(CELEBRATION_SCREENS);
    finish(true, at);
  }

  /** Fige le chrono et passe à la saisie du score (ou au bloc suivant d'une séance). */
  function finish(completed: boolean, at = now()): void {
    // AMRAP et EMOM : le score est celui de la fin du temps. For Time et Hyrox : le temps réel, même hors cap.
    const frozen = Math.max(endsAtTotal ? Math.min(at, total) : at, 0);
    endRun({ wod, wod_id, blocks }, { rounds, marks, elapsedMs: frozen, completed });
  }

  function discard(): void {
    setSession(null);
    navigate(wod_id ? `/wod/${wod_id}` : '/', true);
  }

  async function stop(): Promise<void> {
    const answer = await choose(blocks ? 'Arrêter ce bloc ?' : 'Arrêter le WOD ?', 'Le chrono continue de tourner tant que tu n’as pas choisi.', [
      { label: blocks ? 'Terminer ce bloc' : 'Saisir mon score', value: 'score', kind: 'primary' },
      { label: blocks ? 'Abandonner la séance' : 'Abandonner sans enregistrer', value: 'discard', kind: 'danger' },
      { label: blocks ? 'Continuer le bloc' : 'Continuer le WOD', value: 'continue' },
    ]);
    if (answer === 'score') finish(false);
    else if (answer === 'discard') discard();
  }

  function onVisibility(): void {
    if (document.visibilityState !== 'visible') return;
    unlockAudio();
    if (!endsAtTotal || now() < total) void wake.keep();
    tick();
  }

  const interval = window.setInterval(tick, TICK_MS);
  document.addEventListener('visibilitychange', onVisibility);
  if (!endsAtTotal || now() < total) void wake.keep();
  paint();

  return {
    el,
    destroy() {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
      wake.release();
    },
  };
}
