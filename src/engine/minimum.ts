/**
 * The least levels a goal on a map takes: pass it, reach an accuracy, full combo it
 * or give a play worth some pp.
 *
 * The sim API plays any character it is described, so a character with other
 * levels is only another request. From the player's levels, it raises whichever
 * skill helps most for the XP it costs until the goal is met, then lowers each
 * skill again to the least that still meets it. Several skills can trade off (more
 * speed and less jack speed, or the other way round), and the skill lowered first
 * ends up lowest, so the lowering is done once per raised skill going first (and
 * once costliest first), and the mix that takes the least XP is kept. Last, levels are traded:
 * each skill that helped gets a few levels more and the rest are lowered again, kept when that
 * takes less XP, so a skill the way up never raised can still stand in for others. The least
 * levels are the ones that take the least XP, not the fewest level ups. A goal already met is lowered from where it stands,
 * to show how much to spare there is.
 *
 * Plays are random, so a level is judged over several of them, and a goal is met
 * only when {@link PASS_SHARE} of them pass.
 */

import type { ApiSimulateRequest, ApiSimulation } from '@oss-idle/shared/apiV2';
import type { Mod } from '@oss-idle/shared/mods';
import { playLevelOf, xpToLevel } from '@oss-idle/shared/xp';
import type { CharacterState } from './samples.js';
import { danCredit } from '../farm/dan.js';
import { paced } from './sweep.js';

/** Pass the map, pass it at this accuracy (0 to 1), pass it without a miss, pass with this much pp, or reach this credited Dan. */
export type Goal =
	| { kind: 'pass' }
	| { kind: 'accuracy'; accuracy: number }
	| { kind: 'fc' }
	| { kind: 'pp'; pp: number }
	| { kind: 'dan'; dan: number; chartDan: number; ln?: boolean };

/** Whether one play meets `goal`. A failed play never reaches the board, so it never counts. */
export const meets = (play: Pick<ApiSimulation, 'passed' | 'accuracy' | 'pp' | 'statistics'>, goal: Goal): boolean => {
	if (!play.passed) return false;
	switch (goal.kind) {
		case 'fc': return (play.statistics?.miss ?? 0) === 0;
		case 'accuracy': return play.accuracy >= goal.accuracy;
		case 'pp': return (play.pp ?? 0) >= goal.pp;
		case 'dan': return danCredit(goal.chartDan, play.accuracy, 0, goal.ln) >= goal.dan;
		default: return true;
	}
};

/** The share of a level's plays that have to pass (or full combo, for that goal) for it to count: one lucky play is not a level. */
export const PASS_SHARE = 0.9;
/** The highest level tried: past it, a goal counts as out of reach. */
export const MAX_LEVEL = 500;
/** Levels a skill goes up by while looking for the goal; lowering it again finds the exact level. */
const STEP = 10;
/** Levels a skill is given more of when trading levels, to see whether the others can come down by more. */
const TRADE_STEPS = [3, 6];
/** Checks the trading may use at most, on top of the search's own; what it has found stands when they run out. */
const TRADE_CHECKS = 60;
/** Sim calls one search makes at most, or enough for this many checks if that is more: what it has found stands when they run out. */
const MAX_CALLS = 3000;
const MAX_CHECKS = 150;

export type MinimumJob = {
	state: CharacterState;
	beatmapId: number;
	rate: number;
	mods: Mod[];
	/** Strained minutes it is played at: the warm-up peak, unless asked otherwise. */
	minutes: number;
	/** The character's plays of the map, for memory. */
	mapPlays: number;
	goal: Goal;
	/** Plays each set of levels is judged over. */
	runs: number;
	/** Share of those plays (0 to 1) that have to succeed; {@link PASS_SHARE} unless set. */
	share?: number;
	/** Levels to start from instead of the character's, by skill: a skill's prestige is the least it can be. */
	startLevels?: Readonly<Record<string, number>>;
};

/** What a set of levels did. */
export type Trial = {
	/** Share of the plays that passed. */
	passShare: number;
	/** Their mean accuracy, 0 to 1. */
	accuracy: number;
	/** Share of the plays that passed without a miss. */
	fcShare: number;
	met: boolean;
};

export type MinimumResult = {
	/** False when even every skill at {@link MAX_LEVEL} does not meet the goal. */
	reachable: boolean;
	/** The goal was already met at the character's levels. */
	alreadyMet: boolean;
	/** The search was stopped or ran out of calls: `levels` is as far as it got, and may not be the least. */
	partial: boolean;
	/** The level each skill started from: the character's, or as set. */
	current: Record<string, number>;
	/** The least found to meet the goal. */
	levels: Record<string, number>;
	trial?: Trial;
	calls: number;
};

export type MinimumOptions = {
	onProgress?: (progress: { label: string; calls: number }) => void;
	cancelled?: () => boolean;
	/** How a call is spaced: under the rate limit, unless a test says otherwise. */
	pace?: <T>(call: () => Promise<T>) => Promise<T>;
};

/** `state` with `levels`: a skill at another level has only that level, with its prestige and upgrades kept, so any reading of it plays alike. */
export const stateWith = (state: CharacterState, levels: Record<string, number>, current: Record<string, number>): ApiSimulateRequest['skills'] =>
	Object.fromEntries(Object.entries(state.skills).map(([skill, s]) => [skill, levels[skill] === current[skill]
		? s
		: { ...s, level: Math.max(0, levels[skill]! - s.prestige), xp: 0, lifetime_xp: 0 }]));

/** A skill's level as the character plays it, whole. */
export const currentLevels = (state: CharacterState): Record<string, number> =>
	Object.fromEntries(Object.entries(state.skills).map(([skill, s]) =>
		[skill, Math.floor(playLevelOf(s.level, s.xp, s.lifetime_xp, s.prestige))]));

/** The levels a job starts from: the character's, or as set, a skill's prestige the least it can be. */
export const startOf = (job: Pick<MinimumJob, 'state' | 'startLevels'>): Record<string, number> =>
	Object.fromEntries(Object.entries(currentLevels(job.state)).map(([skill, level]) => {
		const set = job.startLevels?.[skill];
		return [skill, set === undefined ? level : Math.max(job.state.skills[skill as keyof CharacterState['skills']].prestige, Math.round(set))];
	}));

/**
 * How close `plays` come to `goal`, to tell apart levels that all fall short:
 * how far through the map they get, their accuracy and, for a full combo, how
 * few misses they make; for pp, how much of it they are worth.
 */
export const closeness = (plays: readonly ApiSimulation[], goal: Goal): number => {
	if (!plays.length) return 0;
	const mean = (of: (play: ApiSimulation) => number) => plays.reduce((sum, play) => sum + of(play), 0) / plays.length;
	return mean(play => (play.passed ? 1 : play.fail_progress ?? 0)) + mean(play => play.accuracy)
		+ (goal.kind === 'fc' ? 1 / (1 + mean(play => play.statistics?.miss ?? 0)) : 0)
		+ (goal.kind === 'pp' && goal.pp > 0 ? mean(play => Math.min(1, (play.passed ? play.pp ?? 0 : 0) / goal.pp)) : 0)
		+ (goal.kind === 'dan' && goal.dan > 0 ? mean(play => Math.min(1, (play.passed ? danCredit(goal.chartDan, play.accuracy, 0, goal.ln) : 0) / goal.dan)) : 0);
};

/** How often the starting levels meet each goal, over plays of the map. */
export type Chance = {
	/** Plays actually made: fewer than asked when stopped. */
	plays: number;
	/** Share of them that passed, full combo'd, and met the goal asked. */
	passShare: number;
	fcShare: number;
	goalShare: number;
	accuracy: number;
	/** Mean seconds an attempt takes, a failed one ending where it failed; the gap after it not included. */
	seconds: number;
};

/** The chance one attempt meets the goal at the starting levels: `job.runs` plays, each its own attempt. */
export const findChance = async (
	job: MinimumJob,
	lengthSec: number,
	simulate: (body: ApiSimulateRequest) => Promise<ApiSimulation>,
	{ onProgress, cancelled = () => false, pace = paced }: MinimumOptions = {},
): Promise<Chance> => {
	const real = currentLevels(job.state);
	const levels = startOf(job);
	let calls = 0;
	const plays = (await Promise.all(Array.from({ length: job.runs }, () => pace(async () => {
		if (cancelled()) return undefined;
		calls++;
		onProgress?.({ label: `Playing it ${job.runs} times`, calls });
		return simulate({
			beatmap_id: job.beatmapId,
			rate: job.rate,
			mods: job.mods,
			generation: job.state.generation,
			strain_minutes: job.minutes,
			map_plays: job.mapPlays,
			skills: stateWith(job.state, levels, real),
		});
	})))).filter((play): play is ApiSimulation => !!play);
	const mean = (of: (play: ApiSimulation) => number) => (plays.length ? plays.reduce((sum, play) => sum + of(play), 0) / plays.length : 0);
	const fc = (play: ApiSimulation) => play.passed && (play.statistics?.miss ?? 0) === 0;
	const { goal } = job;
	return {
		plays: plays.length,
		passShare: mean(play => (play.passed ? 1 : 0)),
		fcShare: mean(play => (fc(play) ? 1 : 0)),
		goalShare: mean(play => (meets(play, goal) ? 1 : 0)),
		accuracy: mean(play => play.accuracy),
		seconds: mean(play => (play.passed ? lengthSec / job.rate : play.fail_seconds ?? lengthSec / job.rate)),
	};
};

export const findMinimum = async (
	job: MinimumJob,
	simulate: (body: ApiSimulateRequest) => Promise<ApiSimulation>,
	{ onProgress, cancelled = () => false, pace = paced }: MinimumOptions = {},
): Promise<MinimumResult> => {
	const real = currentLevels(job.state);
	const current = startOf(job);
	const skills = Object.keys(current);
	let calls = 0;
	let label = '';
	const needed = job.share ?? PASS_SHARE;
	const spent = () => cancelled() || calls >= Math.max(MAX_CALLS, job.runs * MAX_CHECKS);

	/** What each set of levels did, and how well, to compare sets that all fail. */
	const seen = new Map<string, Trial & { measure: number }>();
	const check = async (levels: Record<string, number>) => {
		const key = skills.map(skill => levels[skill]).join();
		const known = seen.get(key);
		if (known) return known;
		const plays = await Promise.all(Array.from({ length: job.runs }, () => pace(() => {
			calls++;
			onProgress?.({ label, calls });
			return simulate({
				beatmap_id: job.beatmapId,
				rate: job.rate,
				mods: job.mods,
				generation: job.state.generation,
				strain_minutes: job.minutes,
				map_plays: job.mapPlays,
				skills: stateWith(job.state, levels, real),
			});
		})));
		const mean = (of: (play: ApiSimulation) => number) => plays.reduce((sum, play) => sum + of(play), 0) / plays.length;
		const passShare = mean(play => (play.passed ? 1 : 0));
		const accuracy = mean(play => play.accuracy);
		// not the API's `perfect`, which a GOOD or BAD also loses
		const misses = (play: ApiSimulation) => play.statistics?.miss ?? 0;
		const fcShare = mean(play => (play.passed && misses(play) === 0 ? 1 : 0));
			const { goal } = job;
		const trial = {
			passShare,
			accuracy,
			fcShare,
			met: mean(play => (meets(play, goal) ? 1 : 0)) >= needed,
			// while all of them fall short, how close they come tells levels apart
			measure: closeness(plays, job.goal),
		};
		seen.set(key, trial);
		return trial;
	};

	/** XP a skill takes from one play level to another: late levels cost far more than early ones. */
	const xpBetween = (skill: string, from: number, to: number): number => {
		const prestige = job.state.skills[skill as keyof CharacterState['skills']].prestige;
		return Math.max(0, xpToLevel(Math.max(0, to - prestige)) - xpToLevel(Math.max(0, from - prestige)));
	};

	label = 'Trying your levels';
	const start = await check(current);
	const alreadyMet = start.met;
	let levels = { ...current };
	/** Skills that ever brought the goal closer on the way up: the ones worth trading levels into. */
	const helped = new Set<string>();
	/** How low lowering a skill may go: your own level, or its prestige once you already meet the goal. */
	const floor: Record<string, number> = alreadyMet
		? Object.fromEntries(skills.map(skill => [skill, job.state.skills[skill as keyof CharacterState['skills']].prestige]))
		: { ...current };

	if (!alreadyMet) {
		label = 'Checking it can be done';
		const top = Object.fromEntries(skills.map(skill => [skill, Math.max(current[skill]!, MAX_LEVEL)]));
		if (!(await check(top)).met) {
			return { reachable: false, alreadyMet, partial: false, current, levels: top, calls };
		}

		// up: the skill that helps most, a step at a time
		label = 'Raising the skills that help most';
		let at = start;
		let helping = skills;
		while (!at.met && !spent()) {
			const tried = await Promise.all(helping
				.filter(skill => levels[skill]! < MAX_LEVEL)
				.map(async skill => ({ skill, trial: await check({ ...levels, [skill]: Math.min(MAX_LEVEL, levels[skill]! + STEP) }) })));
			// the most help for the XP: a cheap skill that helps a little beats a costly one that helps a bit more
			const worth = (one: (typeof tried)[number]) =>
				(one.trial.met ? 1e9 : 0) + (one.trial.measure - at.measure) / Math.max(1, xpBetween(one.skill, levels[one.skill]!, Math.min(MAX_LEVEL, levels[one.skill]! + STEP)));
			const improving = tried.filter(one => one.trial.measure > at.measure);
			const best = improving.length
				? improving.reduce((top, one) => (worth(one) > worth(top) ? one : top))
				: tried.reduce<(typeof tried)[number] | undefined>((top, one) => (!top || one.trial.measure > top.trial.measure ? one : top), undefined);
			if (!best) break;
			if (best.trial.measure > at.measure) {
				levels = { ...levels, [best.skill]: Math.min(MAX_LEVEL, levels[best.skill]! + STEP) };
				at = best.trial;
				// a skill that did nothing this round is skipped until nothing else helps
				const useful = tried.filter(one => one.trial.measure > start.measure).map(one => one.skill);
				for (const skill of useful) helped.add(skill);
				helping = useful.length ? useful : skills;
			} else {
				// no one skill helps: some goals only give way to several at once
				for (const { skill } of tried) levels[skill] = Math.min(MAX_LEVEL, levels[skill]! + STEP);
				levels = { ...levels };
				at = await check(levels);
				helping = skills;
			}
		}
		if (!at.met) return { reachable: true, alreadyMet, partial: true, current, levels, calls };
	}

	// down: each skill to the least that still meets the goal, the others as they stand. The skill
	// lowered first ends up lowest, so each order gives its own mix: costliest first, then each
	// raised skill first; the mix that takes the least XP is kept
	const lowerFrom = async (top: Record<string, number>, order: readonly string[]) => {
		let lv = { ...top };
		for (const skill of order) {
			const low = floor[skill]!;
			if (lv[skill]! <= low || spent()) continue;
			label = `Finding the least ${skill}`;
			if ((await check({ ...lv, [skill]: low })).met) {
				lv = { ...lv, [skill]: low };
				continue;
			}
			let lo = low;
			let hi = lv[skill]!;
			while (hi - lo > 1 && !spent()) {
				const mid = Math.floor((lo + hi) / 2);
				if ((await check({ ...lv, [skill]: mid })).met) hi = mid;
				else lo = mid;
			}
			lv = { ...lv, [skill]: hi };
		}
		return lv;
	};
	const xpOf = (lv: Record<string, number>) => skills.reduce((sum, skill) => sum + xpBetween(skill, floor[skill]!, lv[skill]!), 0);
	const top = levels;
	const costliest = [...skills].sort((a, b) =>
		xpBetween(b, floor[b]!, top[b]!) - xpBetween(a, floor[a]!, top[a]!));
	const raised = costliest.filter(skill => top[skill]! > floor[skill]!);
	const orders = [costliest, ...raised.slice(1).map(first => [first, ...costliest.filter(skill => skill !== first)])];
	let best: Record<string, number> | undefined;
	for (const order of orders) {
		if (best && spent()) break;
		const lv = await lowerFrom(top, order);
		if (!(await check(lv)).met) continue;
		if (!best || xpOf(lv) < xpOf(best)) best = lv;
	}
	levels = best ?? levels;

	// trade: a skill that helps gets a few levels more, and the others are lowered again from there;
	// kept when the goal is still met for less XP. Repeated while it keeps finding a cheaper mix
	if (best) {
		const tradeLimit = calls + job.runs * TRADE_CHECKS;
		const tradeSpent = () => spent() || calls >= tradeLimit;
		// the skills that helped first; then any other, while the checks last: one the way up never
		// raised (it helped less than another for its XP) may still take the place of several
		const into = [...new Set([...helped, ...raised, ...skills])];
		for (let round = 0, better = true; better && round < 3 && !tradeSpent(); round++) {
			better = false;
			for (const skill of into) {
				for (const more of TRADE_STEPS) {
					if (tradeSpent()) break;
					const from = levels;
					const up = { ...from, [skill]: Math.min(MAX_LEVEL, from[skill]! + more) };
					if (up[skill] === from[skill]) continue;
					label = `Trading levels into ${skill}`;
					// the others first, costliest first; the skill given levels last
					const order = [...costliest.filter(other => other !== skill), skill];
					const lv = await lowerFrom(up, order);
					if (!(await check(lv)).met) continue;
					if (xpOf(lv) < xpOf(levels) - 1e-6) { levels = lv; better = true; }
				}
			}
		}
	}

	const { passShare, accuracy, fcShare, met } = await check(levels);
	return { reachable: true, alreadyMet, partial: spent(), current, levels, trial: { passShare, accuracy, fcShare, met }, calls };
};
