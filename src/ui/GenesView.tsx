import { useEffect, useMemo, useRef, useState } from 'react';
import { playCountsSince, type CharacterRow } from '@oss-idle/addon-sdk';
import { rateSteps } from '@oss-idle/shared/rate';
import type { SkillName } from '@oss-idle/shared/rulesets/mania/4k/skills';
import { boardTop, liveCatalog, rateUnlocksOf, type Simulate } from '../engine/client.js';
import { findCrowns, type CrownRow } from '../engine/crown.js';
import { currentLevels } from '../engine/minimum.js';
import { LEARNED_PLAYS, stateOf, type CharacterState } from '../engine/samples.js';
import { peakMinutes } from '../farm/session.js';
import { NumberField, skillLabel } from './parts.js';

/** 4K gene ring order (clockwise around the Genetics wheel). */
const RING_4K: readonly SkillName[] = [
	'accuracy',
	'release',
	'coordination',
	'speed',
	'stamina',
	'consistency',
	'jackspeed',
	'reading',
	'speedjam',
	'memory',
	'concentration',
];

const TRIPLETS: readonly [SkillName, SkillName, SkillName][] = RING_4K.map((_, i) => [
	RING_4K[(i + RING_4K.length - 1) % RING_4K.length]!,
	RING_4K[i]!,
	RING_4K[(i + 1) % RING_4K.length]!,
]);

const winsOf = (row: CrownRow) => row.wins || row.slow?.wins || 0;

type TripletResult = {
	key: string;
	skills: [SkillName, SkillName, SkillName];
	wins: number;
	sure: number;
	gained: number;
	gainedSure: number;
	tested: number;
};

type SavedScan = {
	baseline?: { wins: number; sure: number; yours: number; needIds: number[] };
	triplets: Record<string, TripletResult>;
};

const boostState = (base: CharacterState, skills: readonly SkillName[], boost: number): CharacterState => {
	const levels = currentLevels(base);
	const nextSkills = { ...base.skills };
	for (const skill of skills) {
		const s = nextSkills[skill];
		const target = (levels[skill] ?? 0) + boost;
		nextSkills[skill] = { ...s, level: Math.max(0, target - s.prestige), xp: 0, lifetime_xp: 0 };
	}
	return { generation: base.generation, skills: nextSkills };
};

export default function GenesView({
	character,
	simulate,
	busy,
	memorized = false,
}: {
	character?: CharacterRow;
	simulate: Simulate;
	busy: boolean;
	memorized?: boolean;
}) {
	const [boost, setBoost] = useState(10);
	const [runs, setRuns] = useState(2);
	const [slower, setSlower] = useState(true);
	const [loved, setLoved] = useState(false);
	const [running, setRunning] = useState<{ label: string; done: number; total: number; calls: number }>();
	const [error, setError] = useState('');
	const stop = useRef(false);

	const cacheKey = useMemo(() => {
		if (!character) return '';
		const st = stateOf(character as unknown as Record<string, unknown>);
		return `addon-sim:gene-crowns:v2:${character.id}:${boost}:${runs}:${slower ? 1 : 0}:${loved ? 1 : 0}:${memorized ? 1 : 0}:${JSON.stringify(currentLevels(st))}`;
	}, [character, boost, runs, slower, loved, memorized]);

	const [data, setData] = useState<SavedScan>({ triplets: {} });

	useEffect(() => {
		if (!cacheKey) { setData({ triplets: {} }); return; }
		try {
			let raw = localStorage.getItem(cacheKey);
			if (!raw && character) {
				const st = stateOf(character as unknown as Record<string, unknown>);
				const legacy = `addon-sim:gene-crowns:v1:${character.id}:${boost}:${runs}:${slower ? 1 : 0}:${loved ? 1 : 0}:${memorized ? 1 : 0}:${JSON.stringify(st.skills)}`;
				raw = localStorage.getItem(legacy);
			}
			setData(raw ? (JSON.parse(raw) as SavedScan) : { triplets: {} });
		} catch {
			setData({ triplets: {} });
		}
	}, [cacheKey]);

	const persist = (next: SavedScan) => {
		setData(next);
		if (!cacheKey) return;
		try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch { /* ignore quota */ }
	};

	const scan = async () => {
		if (!character || running || busy) return;
		stop.current = false;
		setError('');
		try {
			const row = character as unknown as Record<string, unknown>;
			const baseState = stateOf(row);
			const minutes = peakMinutes(Number(character.staminaUpgrades) || 0);
			const slowRates = slower ? rateSteps(rateUnlocksOf(character)).filter(r => r < 1).reverse() : [];
			const [plays, catalog] = await Promise.all([
				playCountsSince(Number(character.id), Number(row.memoryResetAt) || 0),
				liveCatalog(),
			]);
			if (!catalog) throw new Error('Could not read the live maps from the server.');
			const listed = catalog.filter(info => loved || !info.loved);
			const mapPlays = (id: number) => (memorized ? LEARNED_PLAYS : plays[id] ?? 0);

			let current: SavedScan = { ...data, triplets: { ...data.triplets } };

			if (!current.baseline) {
				setRunning({ label: 'Baseline', done: 0, total: listed.length, calls: 0 });
				const base = await findCrowns({
					state: baseState,
					characterId: Number(character.id),
					beatmapIds: listed.map(i => i.beatmapId),
					runs,
					minutes,
					mapPlays,
					slowRates,
				}, simulate, boardTop, {
					onProgress: p => setRunning({ label: 'Baseline', done: p.done, total: p.total, calls: p.calls }),
					cancelled: () => stop.current,
				});
				if (stop.current) { setRunning(undefined); return; }
				const wins = base.rows.filter(r => !r.yours && winsOf(r) > 0).length;
				const sure = base.rows.filter(r => !r.yours && winsOf(r) === r.runs).length;
				const yours = base.rows.filter(r => r.yours).length;
				const needIds = base.rows.filter(r => !r.yours && winsOf(r) < r.runs).map(r => r.beatmapId);
				current = { ...current, baseline: { wins, sure, yours, needIds } };
				persist(current);
			}

			const baseline = current.baseline!;
			const todoIds = baseline.needIds;
			for (const triplet of TRIPLETS) {
				if (stop.current) break;
				const key = triplet.join('+');
				if (current.triplets[key]) continue;
				const label = triplet.map(skillLabel).join(' + ');
				setRunning({ label, done: 0, total: todoIds.length, calls: 0 });
				const res = await findCrowns({
					state: boostState(baseState, triplet, boost),
					characterId: Number(character.id),
					beatmapIds: todoIds,
					runs,
					minutes,
					mapPlays,
					slowRates,
				}, simulate, boardTop, {
					onProgress: p => setRunning({ label, done: p.done, total: p.total, calls: p.calls }),
					cancelled: () => stop.current,
				});
				if (stop.current) break;
				const extraWins = res.rows.filter(r => !r.yours && winsOf(r) > 0).length;
				const extraSure = res.rows.filter(r => !r.yours && winsOf(r) === r.runs).length;
				const totalWins = baseline.sure + extraWins;
				const totalSure = baseline.sure + extraSure;
				const entry: TripletResult = {
					key,
					skills: triplet,
					wins: totalWins,
					sure: totalSure,
					gained: totalWins - baseline.wins,
					gainedSure: totalSure - baseline.sure,
					tested: todoIds.length,
				};
				current = { ...current, triplets: { ...current.triplets, [key]: entry } };
				persist(current);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setRunning(undefined);
		}
	};

	const rows = useMemo(() => {
		const list = TRIPLETS.map(triplet => {
			const key = triplet.join('+');
			return data.triplets[key] ?? {
				key,
				skills: triplet,
				wins: 0,
				sure: 0,
				gained: -Infinity,
				gainedSure: -Infinity,
				tested: 0,
			};
		});
		return list.sort((a, b) => b.gained - a.gained || b.gainedSure - a.gainedSure);
	}, [data]);

	return (
		<section className="maps">
			<div className="maps-tools">
				<label className="strain-filter" title="Play levels added to each of the 3 adjacent skills">
					Level +
					<NumberField aria-label="Levels to add" min={1} max={100} integer value={boost} onChange={setBoost} />
				</label>
				<label className="strain-filter" title="Simulated plays per map">
					Runs
					<NumberField aria-label="Runs per map" min={1} max={10} integer value={runs} onChange={setRuns} />
				</label>
				<label className="strain-filter">
					<input type="checkbox" checked={slower} onChange={e => setSlower(e.target.checked)} />
					Slower rates
				</label>
				<label className="strain-filter">
					<input type="checkbox" checked={loved} onChange={e => setLoved(e.target.checked)} />
					Loved
				</label>
				<span className="hint">
					{running
						? `${running.label}: ${running.done} / ${running.total} (${running.calls} sims)`
						: data.baseline
							? `Baseline: ${data.baseline.wins} #1s (${data.baseline.sure} sure, ${data.baseline.yours} yours)`
							: 'Tests all 11 adjacent 3-skill gene sets'}
				</span>
				<span className="spacer" />
				{running
					? <button onClick={() => { stop.current = true; }}>Stop</button>
					: <button className="primary" disabled={!character || busy} onClick={() => void scan()}>
						{data.baseline ? 'Resume' : 'Scan'}
					</button>}
				{(data.baseline || Object.keys(data.triplets).length > 0) && !running && (
					<button onClick={() => persist({ triplets: {} })} title="Clear cached gene comparison results">Clear</button>
				)}
			</div>
			{error && <div className="error">{error}</div>}
			<div className="rows">
				<div className="row head" style={{ gridTemplateColumns: '36px minmax(0, 1fr) 84px 84px 84px 84px' }}>
					<span className="num">#</span><span>3-Skill Gene Set</span><span className="num">#1s</span><span className="num">+Gain</span><span className="num">Sure #1s</span><span className="num">+Sure</span>
				</div>
				{rows.map((r, i) => {
					const done = r.tested > 0;
					return (
						<div className="row" key={r.key} style={{ gridTemplateColumns: '36px minmax(0, 1fr) 84px 84px 84px 84px' }}>
							<span className="num muted">{i + 1}</span>
							<div className="map">
								<div className="title">{r.skills.map(skillLabel).join(' · ')}</div>
								<div className="sub">Main: {skillLabel(r.skills[1])} (+{boost} levels to all 3)</div>
							</div>
							<span className="num">{done ? r.wins : '–'}</span>
							<span className="num strong" style={{ color: done && r.gained > 0 ? '#4ade80' : undefined }}>
								{done ? `${r.gained >= 0 ? '+' : ''}${r.gained}` : '–'}
							</span>
							<span className="num">{done ? r.sure : '–'}</span>
							<span className="num" style={{ color: done && r.gainedSure > 0 ? '#4ade80' : undefined }}>
								{done ? `${r.gainedSure >= 0 ? '+' : ''}${r.gainedSure}` : '–'}
							</span>
						</div>
					);
				})}
			</div>
		</section>
	);
}
