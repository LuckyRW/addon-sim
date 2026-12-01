import { useEffect, useMemo, useRef, useState } from 'react';
import { beatmapStore, playCountsSince, type CharacterRow } from '@oss-idle/addon-sdk';
import { rateLabel, rateSteps } from '@oss-idle/shared/rate';
import type { Mod } from '@oss-idle/shared/mods';
import { libraryIndex, liveDifficulties, starsAtRate, type MapInfo, type Simulate, rateUnlocksOf } from '../engine/client.js';
import { candidatesOf, everyRate, huntEasiest, type EveryRate, type Hunt } from '../engine/hunt.js';
import { currentLevels, findChance, findMinimum, PASS_SHARE, type Chance, type Goal, type MinimumResult } from '../engine/minimum.js';
import { LEARNED_PLAYS, stateOf } from '../engine/samples.js';
import { chartDan, formatDan, parseOsuNotes, sunnyChartDan, type ParsedChart } from '../farm/dan.js';
import { peakMinutes } from '../farm/session.js';
import { formatTime, formatXp, NumberField, skillLabel } from './parts.js';

/** Maps the search box lists. */
const LISTED = 8;

/** The least levels a goal on a map takes, from the character's own. */
export default function TargetView({ character, simulate, busy, delaySec, memorized = false }: {
	character?: CharacterRow;
	simulate: Simulate;
	/** A scan is running: both would share one rate limit. */
	busy: boolean;
	/** Every map simulated as fully memorized, unless plays of the map are set here. */
	memorized?: boolean;
	/** Seconds autopilot waits between maps, which a run of attempts counts. */
	delaySec: number;
}) {
	const [library, setLibrary] = useState<Map<number, MapInfo>>(new Map());
	const [query, setQuery] = useState('');
	const [map, setMap] = useState<MapInfo>();
	const [rate, setRate] = useState(1);
	const [hardRock, setHardRock] = useState(false);
	const [kind, setKind] = useState<Goal['kind']>('pass');
	const [accuracy, setAccuracy] = useState(95);
	const [pp, setPp] = useState(300);
	const [dan, setDan] = useState(14);
	const [parsedChart, setParsedChart] = useState<ParsedChart | null>(null);

	useEffect(() => {
		setParsedChart(null);
		if (!map) return;
		let cancelled = false;
		void beatmapStore.chart(map.setId, map.beatmapId).then(text => {
			if (!cancelled && text) setParsedChart(parseOsuNotes(text));
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [map?.setId, map?.beatmapId]);

	const mapDan = useMemo(() => {
		if (!map) return undefined;
		return (parsedChart ? sunnyChartDan(parsedChart, rate, map.title, map.version) : undefined)
			?? chartDan(map.difficulty * rate, map.title);
	}, [map, rate, parsedChart]);
	const [runs, setRuns] = useState(6);
	/** Percent of a level's plays that have to succeed. */
	const [share, setShare] = useState(PASS_SHARE * 100);
	/** The share the last result was searched for. */
	const [usedShare, setUsedShare] = useState(share);
	const [running, setRunning] = useState<{ label: string; calls: number }>();
	const [result, setResult] = useState<MinimumResult>();
	const [error, setError] = useState('');
	/** Starting levels set by hand, by skill; the rest start at the character's. */
	const [start, setStart] = useState<Record<string, number>>({});
	/** Plays of the map to simulate with, for memory; undefined for the character's own. */
	const [mapPlays, setMapPlays] = useState<number>();
	const yours = useMemo(() => (character ? currentLevels(stateOf(character as unknown as Record<string, unknown>)) : {}), [character]);
	const stop = useRef(false);
	const [chance, setChance] = useState<Chance>();
	/** The easiest map search: the least stars a map has to be played at, plays to screen each with, and how many to search in full. */
	const [minStars, setMinStars] = useState(9);
	const [screenRuns, setScreenRuns] = useState(10);
	const [finalists, setFinalists] = useState(5);
	const [hunt, setHunt] = useState<Hunt>();
	/** The least levels at each rate the character can play. */
	const [rates, setRates] = useState<EveryRate>();

	useEffect(() => { void libraryIndex().then(setLibrary); }, []);

	const steps = rateSteps(rateUnlocksOf(character));
	const found = useMemo(() => {
		const words = query.toLowerCase().split(/\s+/).filter(Boolean);
		if (!words.length) return [];
		const matches: MapInfo[] = [];
		for (const info of library.values()) {
			const text = `${info.artist} ${info.title} ${info.creator} ${info.version}`.toLowerCase();
			if (words.every(word => text.includes(word))) matches.push(info);
			if (matches.length >= LISTED) break;
		}
		return matches;
	}, [library, query]);

	const goalOf = (): Goal => (
		kind === 'accuracy' ? { kind, accuracy: accuracy / 100 }
		: kind === 'pp' ? { kind, pp }
		: kind === 'dan' ? { kind, dan, chartDan: mapDan ?? dan, ln: parsedChart ? parsedChart.lnRatio >= 0.45 : false }
		: { kind }
	);
	/** What the goal is, in words. */
	const goalLabel = kind === 'fc' ? 'full combo' : kind === 'pass' ? 'pass' : kind === 'pp' ? `${pp.toLocaleString()}pp play` : kind === 'dan' ? `${formatDan(dan)} (${dan.toFixed(1)}) Dan` : `${accuracy}% accuracy`;
	/** What a play has to do to count, in words. */
	const counts = kind === 'fc' ? 'full combo' : kind === 'accuracy' ? `pass at ${accuracy}% or better` : kind === 'pp' ? `pass worth ${pp.toLocaleString()}pp or more` : kind === 'dan' ? `pass worth ${formatDan(dan)} (${dan.toFixed(1)}) Dan or more` : 'pass';

	/** Clears every result, for a new search. */
	const clear = () => {
		stop.current = false;
		setError('');
		setResult(undefined);
		setChance(undefined);
		setRates(undefined);
	};

	const find = async () => {
		if (!map || !character) return;
		clear();
		setUsedShare(share);
		setRunning({ label: 'Starting', calls: 0 });
		try {
			const row = character as unknown as Record<string, unknown>;
			const plays = await playCountsSince(Number(character.id), Number(row.memoryResetAt) || 0);
			setResult(await findMinimum({
				state: stateOf(row),
				beatmapId: map.beatmapId,
				share: share / 100,
				rate,
				mods: (hardRock ? ['HR'] : []) as Mod[],
				minutes: peakMinutes(Number(character.staminaUpgrades) || 0),
				mapPlays: mapPlays ?? (memorized ? LEARNED_PLAYS : undefined) ?? plays[map.beatmapId] ?? 0,
				startLevels: start,
				goal: goalOf(),
				runs,
			}, simulate, { onProgress: setRunning, cancelled: () => stop.current }));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setRunning(undefined);
	};

	/** The plays both buttons ask about. */
	const jobOf = async () => {
		const row = character as unknown as Record<string, unknown>;
		const plays = await playCountsSince(Number(character!.id), Number(row.memoryResetAt) || 0);
		return {
			state: stateOf(row),
			share: share / 100,
			beatmapId: map!.beatmapId,
			rate,
			mods: (hardRock ? ['HR'] : []) as Mod[],
			minutes: peakMinutes(Number(character!.staminaUpgrades) || 0),
			mapPlays: mapPlays ?? (memorized ? LEARNED_PLAYS : undefined) ?? plays[map!.beatmapId] ?? 0,
			startLevels: start,
			goal: goalOf(),
			runs,
		};
	};

	const findTheChance = async () => {
		if (!map || !character) return;
		clear();
		setRunning({ label: 'Starting', calls: 0 });
		try {
			setChance(await findChance(await jobOf(), map.lengthSec, simulate, { onProgress: setRunning, cancelled: () => stop.current }));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setRunning(undefined);
	};

	/** Every ranked map at the least rate it reaches `minStars` at, screened, and the closest searched in full. */
	const findEasiest = async () => {
		if (!character) return;
		clear();
		setHunt(undefined);
		setUsedShare(share);
		setRunning({ label: 'Reading the ranked maps and their stars', calls: 0 });
		try {
			const row = character as unknown as Record<string, unknown>;
			const [plays, catalog, rated] = await Promise.all([
				playCountsSince(Number(character.id), Number(row.memoryResetAt) || 0),
				liveDifficulties(),
				Promise.all(steps.filter(step => step !== 1).map(async step => [step, await starsAtRate(step)] as const)),
			]);
			if (!catalog) throw new Error('Could not read which maps are ranked from the server.');
			// the medals count ranked maps only, not loved ones
			const ranked = [...library.values()].filter(info => catalog.live.has(info.beatmapId) && !catalog.loved.has(info.beatmapId));
			const candidates = candidatesOf(ranked.map(info => ({ beatmapId: info.beatmapId, stars: info.difficulty })), steps, new Map(rated), minStars);
			if (!candidates.length) throw new Error(`None of your downloaded ranked maps reach ${minStars}★ at a rate you can play.`);
			setHunt(await huntEasiest({
				state: stateOf(row),
				share: share / 100,
				mods: (hardRock ? ['HR'] : []) as Mod[],
				minutes: peakMinutes(Number(character.staminaUpgrades) || 0),
				startLevels: start,
				goal: goalOf(),
				runs,
				candidates,
				mapPlays: id => mapPlays ?? (memorized ? LEARNED_PLAYS : undefined) ?? plays[id] ?? 0,
				screenRuns,
				finalists,
			}, simulate, { onProgress: setRunning, cancelled: () => stop.current }));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setRunning(undefined);
	};

	/** The least levels for the goal at every rate the character can play, least XP first. */
	const findEveryRate = async () => {
		if (!map || !character) return;
		clear();
		setHunt(undefined);
		setUsedShare(share);
		setRunning({ label: 'Starting', calls: 0 });
		try {
			const { rate: _, ...job } = await jobOf();
			setRates(await everyRate(job, steps, simulate, { onProgress: setRunning, cancelled: () => stop.current }));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setRunning(undefined);
	};

	const total = (levels: Record<string, number>) => Object.values(levels).reduce((sum, level) => sum + level, 0);

	return (
		<section className="maps target">
			<div className="target-form">
				<input
					type="search" aria-label="Search maps" placeholder="Search title, artist, mapper"
					value={query} onChange={e => setQuery(e.target.value)}
				/>
				{found.length > 0 && (
					<ul className="target-found">
						{found.map(info => (
							<li key={info.beatmapId}>
								<button onClick={() => { setMap(info); setQuery(''); setResult(undefined); }}>
									{info.artist} - {info.title} <span className="hint">[{info.version}]</span>
								</button>
							</li>
						))}
					</ul>
				)}
				<div className="target-map">
					{map ? <>{map.artist} - {map.title} <span className="hint">[{map.version}]</span></> : <span className="hint">Search for a map above</span>}
				</div>
				<div className="target-row">
					<select aria-label="Rate" className="rate-filter" value={rate} onChange={e => setRate(Number(e.target.value))}>
						{steps.map(step => <option key={step} value={step}>{rateLabel(step)}</option>)}
					</select>
					<label className="check">
						<input type="checkbox" checked={hardRock} onChange={e => setHardRock(e.target.checked)} />
						<span>Hard Rock</span>
					</label>
					<div className="seg" role="group" aria-label="Goal">
						<button className={kind === 'pass' ? 'on' : ''} onClick={() => setKind('pass')}>Pass</button>
						<button className={kind === 'accuracy' ? 'on' : ''} onClick={() => setKind('accuracy')}>Accuracy</button>
						<button className={kind === 'fc' ? 'on' : ''} onClick={() => setKind('fc')} title="Pass without a miss">Full combo</button>
						<button className={kind === 'pp' ? 'on' : ''} onClick={() => setKind('pp')} title="Pass with a play worth this much pp. Loved maps give none.">pp</button>
						<button className={kind === 'dan' ? 'on' : ''} onClick={() => setKind('dan')} title="Pass with a play worth this credited Dan level">Dan</button>
					</div>
					{kind === 'dan' && (
						<label className="strain-filter" title="Target credited Dan level (1..21.5, e.g. 14 = Delta)">
							<NumberField aria-label="Dan level" min={1} max={21.5} step={0.2} value={dan} onChange={setDan} />
							<span className="muted">{formatDan(dan)}{mapDan !== undefined ? ` · map: ${formatDan(mapDan)} (${mapDan.toFixed(2)})` : ''}</span>
						</label>
					)}
					{kind === 'pp' && (
						<label className="strain-filter">
							<NumberField aria-label="pp per play" min={1} max={100000} value={pp} onChange={setPp} />pp
						</label>
					)}
					{kind === 'accuracy' && (
						<label className="strain-filter">
							<NumberField aria-label="Accuracy, percent" min={1} max={100} value={accuracy} onChange={setAccuracy} />%
						</label>
					)}
					<label className="strain-filter" title="Plays each set of levels is judged over: more is steadier, and asks the sim API more often">
						Plays each
						<NumberField aria-label="Plays per check" min={1} integer value={runs} onChange={setRuns} />
					</label>
					<label className="strain-filter" title="How many of a level's plays have to succeed for it to count. With few plays each, a high share means all of them.">
						Success
						<NumberField aria-label="Percent of plays that have to succeed" min={0.1} max={100} value={share} onChange={setShare} />%
					</label>
					<span className="spacer" />
					{running
						? <button onClick={() => { stop.current = true; }}>Stop</button>
						: (
							<button className="primary" disabled={!map || !character || busy} onClick={() => void find()}
								title={busy ? 'Waits for the scan to finish' : undefined}
							>Find the least levels</button>
						)}
					{!running && (
						<button disabled={!map || !character || busy} onClick={() => void findTheChance()}
							title={"One attempt's chance at these levels, over 'Plays each' plays: use hundreds for a rare full combo"}
						>Current chance</button>
					)}
					{!running && (
						<button disabled={!map || !character || busy} onClick={() => void findEveryRate()}
							title={busy ? 'Waits for the scan to finish' : 'The least levels at every rate you can play, least XP first: a full search per rate, so it takes a while'}
						>Every rate</button>
					)}
				</div>
				<div className="target-row">
					<span className="hint">Or find the easiest map for this goal:</span>
					<label className="strain-filter" title="The least stars a map has to be played at: a rate counts, as the medals count it">
						Stars at least
						<NumberField aria-label="Least stars" min={1} max={20} value={minStars} onChange={setMinStars} />
					</label>
					<label className="strain-filter" title="Plays each map is screened with at your levels: the closest are searched in full">
						Screen with
						<NumberField aria-label="Screening plays per map" min={1} max={100} integer value={screenRuns} onChange={setScreenRuns} />
						plays
					</label>
					<label className="strain-filter" title="How many of the closest maps get a full search, at Plays each: each can take thousands of sim calls">
						Search
						<NumberField aria-label="Maps searched in full" min={1} max={50} integer value={finalists} onChange={setFinalists} />
						in full
					</label>
					<span className="spacer" />
					{!running && (
						<button disabled={!character || busy || !library.size} onClick={() => void findEasiest()}
							title={busy ? 'Waits for the scan to finish' : 'Every downloaded ranked map, each at the slowest rate it reaches these stars'}
						>Find the easiest</button>
					)}
				</div>
				<details className="target-start">
					<summary>Starting levels and plays of the map{Object.keys(start).length > 0 || mapPlays !== undefined ? ' (changed)' : ''}</summary>
					<div className="target-levels">
						{Object.keys(yours).map(skill => (
							<label key={skill} className="strain-filter">
								{skillLabel(skill)}
								<NumberField
									aria-label={`Starting ${skill}`} min={0} max={1000} integer value={start[skill] ?? yours[skill]!}
									onChange={value => setStart({ ...start, [skill]: value })}
								/>
							</label>
						))}
					</div>
					<div className="target-row">
						<label className="strain-filter" title="How often the character has played this map: memory uses it to remember speed jam's SV changes away">
							Plays of the map
							<NumberField
								aria-label="Plays of the map" min={0} integer value={mapPlays ?? 0}
								onChange={setMapPlays}
							/>
						</label>
						<button onClick={() => setMapPlays(undefined)} disabled={mapPlays === undefined}>Use my plays</button>
						<button onClick={() => setMapPlays(60)} title="60 plays is the most any memory level needs">Fully memorized</button>
						<button onClick={() => setStart({})} disabled={!Object.keys(start).length}>Use my levels</button>
					</div>
				</details>
				{running && <p className="hint"><span className="spinner" aria-hidden />{running.label} · {running.calls} sim calls</p>}
				{error && <p className="empty error">{error}</p>}
			</div>

			{hunt && (
				<>
					<p className="why">
						{hunt.error ? `Stopped by the sim API (${hunt.error}), after a few minutes of asking again. What it finished is below. ` : hunt.partial ? 'Stopped early: ' : ''}
						{`Screened ${hunt.screened.toLocaleString()} maps at your levels, searched the closest ${hunt.rows.length} in full: easiest first, by the XP their levels cost. Show one to see its levels. ${hunt.calls.toLocaleString()} sim calls.`}
					</p>
					<div className="rows target-hunt-rows">
						<div className="row target-hunt head">
							<span>Map</span><span className="num">Rate</span><span className="num">Stars</span><span className="num">XP needed</span><span className="num">Levels</span><span />
						</div>
						{hunt.rows.map(row => {
							const info = library.get(row.beatmapId);
							const ups = row.result?.reachable ? total(row.result.levels) - total(row.result.current) : undefined;
							return (
								<div className="row target-hunt" key={`${row.beatmapId}@${row.rate}`}>
									<span className="name">{info ? <>{info.artist} - {info.title} <span className="hint">[{info.version}]</span></> : row.beatmapId}</span>
									<span className="num">{rateLabel(row.rate)}</span>
									<span className="num">{row.stars.toFixed(2)}</span>
									<span className="num strong">
										{!row.result?.reachable ? 'out of reach' : row.result.alreadyMet ? 'already met' : formatXp(row.xp ?? 0)}
										{row.result?.partial ? ' *' : ''}
									</span>
									<span className="num">{ups === undefined ? '' : ups > 0 ? `+${ups}` : ups}</span>
									<button disabled={!info} onClick={() => {
										if (!info) return;
										setMap(info);
										setRate(row.rate);
										setChance(undefined);
										setResult(row.result);
									}}>Show</button>
								</div>
							);
						})}
					</div>
					{hunt.rows.some(row => row.result?.partial) && <p className="hint">* stopped early or ran out of sim calls: may not be the least.</p>}
				</>
			)}
			{rates && (
				<>
					<p className="why">
						{rates.error ? `Stopped by the sim API (${rates.error}). What it finished is below. ` : rates.partial ? 'Stopped early: ' : ''}
						{`The least levels for a ${goalLabel} at each rate, least XP first. A rate's levels count when ${usedShare}% of its plays ${counts}: raise Success for a surer one. Show one to see its levels. ${rates.calls.toLocaleString()} sim calls.`}
					</p>
					<div className="rows target-hunt-rows">
						<div className="row target-rate head">
							<span className="num">Rate</span><span className="num">Level ups</span><span className="num">XP needed</span><span className="num">At those levels</span><span />
						</div>
						{rates.rows.map(row => (
							<div className="row target-rate" key={row.rate}>
								<span className="num">{rateLabel(row.rate)}</span>
								<span className="num strong">
									{!row.result.reachable ? 'out of reach' : row.ups > 0 ? `+${row.ups}` : `met, ${-row.ups} spare`}
									{row.result.partial ? ' *' : ''}
								</span>
								<span className="num">{row.result.reachable && row.xp > 0 ? formatXp(row.xp) : ''}</span>
								<span className="num muted">
									{row.result.trial ? `${Math.round(row.result.trial.passShare * 100)}% pass, ${(row.result.trial.accuracy * 100).toFixed(2)}%` : ''}
								</span>
								<button disabled={!row.result.reachable} onClick={() => {
									setRate(row.rate);
									setChance(undefined);
									setResult(row.result);
								}}>Show</button>
							</div>
						))}
					</div>
					{rates.rows.some(row => row.result.partial) && <p className="hint">* stopped early or ran out of sim calls: may not be the least.</p>}
				</>
			)}
			{chance && (() => {
				const label = goalLabel;
				const attempts = chance.goalShare > 0 ? 1 / chance.goalShare : undefined;
				const each = chance.seconds + delaySec;
				return (
					<p className="why">
						{attempts
							? `${(chance.goalShare * 100).toFixed(chance.goalShare < 0.1 ? 2 : 1)}% chance of a ${label} per attempt: about 1 in ${Math.round(attempts).toLocaleString()}, around ${formatTime(attempts * each / 60)} (h:mm) of attempts on average. Half the time it takes about ${Math.round(Math.log(0.5) / Math.log(Math.max(1e-9, 1 - chance.goalShare))).toLocaleString()} attempts or fewer.`
							: `No ${label} in ${chance.plays.toLocaleString()} plays: under about 1 in ${chance.plays.toLocaleString()} per attempt. Try more plays, or find the least levels.`}
						{` Over ${chance.plays.toLocaleString()} plays: ${(chance.passShare * 100).toFixed(1)}% pass, ${(chance.fcShare * 100).toFixed(1)}% full combo, ${(chance.accuracy * 100).toFixed(2)}% accuracy on average. Each attempt at peak warm-up and these plays of the map; memory growing with practice and fatigue are not counted.`}
					</p>
				);
			})()}
			{result && !result.reachable && (
				<p className="why">Even every skill at level 500 does not meet this goal, at this rate.</p>
			)}
			{result?.reachable && (
				<>
					<p className="why">
						{result.partial
							? 'Stopped early: these levels are as far as it got, and may not be the least.'
							: result.alreadyMet
							? 'You can already do this. Below is the least it takes, each skill lowered with the others as they end up.'
							: 'What it takes from your levels. Other mixes of skills may meet the goal too; this one raises what helps most.'}
						{result.trial && ` At these levels: ${Math.round(result.trial.passShare * 100)}% of plays pass, ${(result.trial.accuracy * 100).toFixed(2)}% accuracy on average${kind === 'fc' ? `, ${Math.round(result.trial.fcShare * 100)}% full combo` : ''}.`}
						{` A goal counts as met when ${usedShare}% of plays ${counts}. ${result.calls} sim calls.`}
					</p>
					<div className="rows">
						<div className="row target-row-levels head">
							<span>Skill</span><span className="num">Start</span><span className="num">Needed</span><span className="num">Change</span>
						</div>
						{Object.keys(result.current).map(skill => {
							const change = result.levels[skill]! - result.current[skill]!;
							return (
								<div className="row target-row-levels" key={skill}>
									<span>{skillLabel(skill)}</span>
									<span className="num muted">{result.current[skill]}</span>
									<span className="num strong">{result.levels[skill]}</span>
									<span className="num" style={{ color: change > 0 ? '#f43f5e' : change < 0 ? '#4ade80' : '#888' }}>
										{change > 0 ? `+${change}` : change || ''}
									</span>
								</div>
							);
						})}
						<div className="row target-row-levels">
							<span className="strong">Total</span>
							<span className="num muted">{total(result.current)}</span>
							<span className="num strong">{total(result.levels)}</span>
							<span className="num">{total(result.levels) - total(result.current) || ''}</span>
						</div>
					</div>
				</>
			)}
		</section>
	);
}
