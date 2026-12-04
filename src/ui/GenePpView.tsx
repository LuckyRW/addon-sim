import { useEffect, useMemo, useRef, useState } from 'react';
import { playCountsSince, type CharacterRow } from '@oss-idle/addon-sdk';
import { rateSteps } from '@oss-idle/shared/rate';
import type { SkillName } from '@oss-idle/shared/rulesets/mania/4k/skills';
import { liveCatalog, rateUnlocksOf, type MapInfo, type Simulate } from '../engine/client.js';
import { currentLevels } from '../engine/minimum.js';
import { LEARNED_PLAYS, stateOf, type CharacterState } from '../engine/samples.js';
import { peakMinutes } from '../farm/session.js';
import { NumberField, skillLabel } from './parts.js';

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

const totalWeightedPp = (pps: number[]): number => {
	const sorted = [...pps].sort((a, b) => b - a);
	let sum = 0;
	for (let i = 0; i < sorted.length; i++) sum += sorted[i]! * 0.95 ** i;
	return sum;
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

type PpEntry = {
	key: string;
	skills: [SkillName, SkillName, SkillName];
	totalPp: number;
	topPp: number;
	gainedPp: number;
	tested: number;
};

type SavedPpScan = {
	baseline?: { totalPp: number; topPp: number; pps: Record<number, number> };
	triplets: Record<string, PpEntry>;
};

export default function GenePpView({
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
	const [topN, setTopN] = useState(100);
	const [selected, setSelected] = useState<Set<string>>(() => new Set([
		TRIPLETS[0]!.join('+'),
		TRIPLETS[1]!.join('+'),
	]));
	const [running, setRunning] = useState<{ label: string; done: number; total: number; calls: number }>();
	const [error, setError] = useState('');
	const stop = useRef(false);

	const cacheKey = useMemo(() => {
		if (!character) return '';
		const st = stateOf(character as unknown as Record<string, unknown>);
		return `addon-sim:gene-pp:v1:${character.id}:${boost}:${runs}:${topN}:${memorized ? 1 : 0}:${JSON.stringify(currentLevels(st))}`;
	}, [character, boost, runs, topN, memorized]);

	const [data, setData] = useState<SavedPpScan>({ triplets: {} });

	useEffect(() => {
		if (!cacheKey) { setData({ triplets: {} }); return; }
		try {
			const raw = localStorage.getItem(cacheKey);
			setData(raw ? (JSON.parse(raw) as SavedPpScan) : { triplets: {} });
		} catch {
			setData({ triplets: {} });
		}
	}, [cacheKey]);

	const persist = (next: SavedPpScan) => {
		setData(next);
		if (!cacheKey) return;
		try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch { /* ignore quota */ }
	};

	const toggleTree = (key: string) => {
		setSelected(prev => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const scan = async () => {
		if (!character || running || busy) return;
		stop.current = false;
		setError('');
		try {
			const row = character as unknown as Record<string, unknown>;
			const baseState = stateOf(row);
			const minutes = peakMinutes(Number(character.staminaUpgrades) || 0);
			const rates = rateSteps(rateUnlocksOf(character)).sort((a, b) => b - a);
			const [plays, catalog] = await Promise.all([
				playCountsSince(Number(character.id), Number(row.memoryResetAt) || 0),
				liveCatalog(),
			]);
			if (!catalog) throw new Error('Could not read the live maps from the server.');
			const rankedMaps: MapInfo[] = catalog
				.filter(m => !m.loved)
				.sort((a, b) => b.difficulty - a.difficulty)
				.slice(0, Math.max(1, topN));
			const mapPlays = (id: number) => (memorized ? LEARNED_PLAYS : plays[id] ?? 0);

			let calls = 0;
			const bestPpForState = async (st: CharacterState, label: string, existing?: Record<number, number>) => {
				const pps: Record<number, number> = existing ? { ...existing } : {};
				for (let i = 0; i < rankedMaps.length; i++) {
					if (stop.current) break;
					const m = rankedMaps[i]!;
					if (pps[m.beatmapId] !== undefined) continue;
					let best = 0;
					let declining = 0;
					for (const rate of rates) {
						if (stop.current) break;
						let rateBest = 0;
						let passedAny = false;
						for (let r = 0; r < runs; r++) {
							calls++;
							const sim = await simulate({
								beatmap_id: m.beatmapId,
								rate,
								mods: [],
								generation: st.generation,
								strain_minutes: minutes,
								map_plays: mapPlays(m.beatmapId),
								skills: st.skills,
							});
							if (sim.passed) {
								passedAny = true;
								if ((sim.pp ?? 0) > rateBest) rateBest = sim.pp ?? 0;
							}
						}
						if (rateBest > best) {
							best = rateBest;
							declining = 0;
						} else if (passedAny && best > 0) {
							declining++;
							if (declining >= 2) break; // pp peaked at a faster passing rate
						}
					}
					pps[m.beatmapId] = best;
					if (i % 3 === 0 || i === rankedMaps.length - 1) {
						setRunning({ label, done: i + 1, total: rankedMaps.length, calls });
					}
				}
				return pps;
			};

			let current: SavedPpScan = { ...data, triplets: { ...data.triplets } };
			if (!current.baseline || Object.keys(current.baseline.pps).length < rankedMaps.length) {
				setRunning({ label: 'Baseline', done: 0, total: rankedMaps.length, calls: 0 });
				const pps = await bestPpForState(baseState, 'Baseline', current.baseline?.pps);
				const vals = Object.values(pps);
				current = {
					...current,
					baseline: {
						totalPp: totalWeightedPp(vals),
						topPp: vals.length ? Math.max(...vals) : 0,
						pps,
					},
				};
				persist(current);
				if (stop.current) { setRunning(undefined); return; }
			}

			const baseTotal = current.baseline!.totalPp;
			for (const triplet of TRIPLETS) {
				if (stop.current) break;
				const key = triplet.join('+');
				if (!selected.has(key) || current.triplets[key]) continue;
				const label = triplet.map(skillLabel).join(' + ');
				setRunning({ label, done: 0, total: rankedMaps.length, calls });
				const pps = await bestPpForState(boostState(baseState, triplet, boost), label);
				if (stop.current) break;
				const vals = Object.values(pps);
				const totalPp = totalWeightedPp(vals);
				const topPp = vals.length ? Math.max(...vals) : 0;
				current = {
					...current,
					triplets: {
						...current.triplets,
						[key]: {
							key,
							skills: triplet,
							totalPp,
							topPp,
							gainedPp: totalPp - baseTotal,
							tested: vals.length,
						},
					},
				};
				persist(current);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setRunning(undefined);
		}
	};

	const rows = useMemo(() => {
		return TRIPLETS.map(triplet => {
			const key = triplet.join('+');
			return data.triplets[key] ?? {
				key,
				skills: triplet,
				totalPp: 0,
				topPp: 0,
				gainedPp: -Infinity,
				tested: 0,
			};
		}).sort((a, b) => Number(selected.has(b.key)) - Number(selected.has(a.key)) || b.gainedPp - a.gainedPp);
	}, [data, selected]);

	return (
		<section className="maps">
			<div className="maps-tools">
				<label className="strain-filter" title="Play levels added to each of the 3 adjacent skills">
					Level +
					<NumberField aria-label="Levels to add" min={1} max={100} integer value={boost} onChange={setBoost} />
				</label>
				<label className="strain-filter" title="Simulated plays per (map, rate)">
					Runs
					<NumberField aria-label="Runs per rate" min={1} max={10} integer value={runs} onChange={setRuns} />
				</label>
				<label className="strain-filter" title="Top N hardest non-loved maps to test (saves sim calls)">
					Top maps
					<NumberField aria-label="Top maps to test" min={10} max={500} integer value={topN} onChange={setTopN} />
				</label>
				<button onClick={() => setSelected(new Set(TRIPLETS.map(t => t.join('+'))))}>All</button>
				<button onClick={() => setSelected(new Set())}>None</button>
				<span className="hint">
					{running
						? `${running.label}: ${running.done} / ${running.total} (${running.calls} sims)`
						: data.baseline
							? `Baseline: ${Math.round(data.baseline.totalPp).toLocaleString()}pp (top ${Math.round(data.baseline.topPp).toLocaleString()}pp)`
							: `Select trees to compare (${selected.size} selected)`}
				</span>
				<span className="spacer" />
				{running
					? <button onClick={() => { stop.current = true; }}>Stop</button>
					: <button className="primary" disabled={!character || busy || !selected.size} onClick={() => void scan()}>
						{data.baseline ? 'Resume' : 'Scan'}
					</button>}
				{(data.baseline || Object.keys(data.triplets).length > 0) && !running && (
					<button onClick={() => persist({ triplets: {} })} title="Clear cached Gene pp results">Clear</button>
				)}
			</div>
			{error && <div className="error">{error}</div>}
			<div className="rows">
				<div className="row head" style={{ gridTemplateColumns: '32px minmax(0, 1fr) 92px 84px 84px' }}>
					<span /><span>3-Skill Gene Set</span><span className="num">Total pp</span><span className="num">+pp</span><span className="num">Top play</span>
				</div>
				{rows.map(r => {
					const done = r.tested > 0;
					const checked = selected.has(r.key);
					return (
						<div className="row" key={r.key} style={{ gridTemplateColumns: '32px minmax(0, 1fr) 92px 84px 84px', opacity: checked || done ? 1 : 0.55 }}>
							<input type="checkbox" checked={checked} onChange={() => toggleTree(r.key)} aria-label={`Select ${r.skills.map(skillLabel).join(' + ')}`} />
							<div className="map">
								<div className="title">{r.skills.map(skillLabel).join(' · ')}</div>
								<div className="sub">Main: {skillLabel(r.skills[1])} (+{boost} levels to all 3)</div>
							</div>
							<span className="num">{done ? `${Math.round(r.totalPp).toLocaleString()}pp` : '–'}</span>
							<span className="num strong" style={{ color: done && r.gainedPp > 0 ? '#4ade80' : undefined }}>
								{done ? `${r.gainedPp >= 0 ? '+' : ''}${Math.round(r.gainedPp).toLocaleString()}` : '–'}
							</span>
							<span className="num">{done ? `${Math.round(r.topPp).toLocaleString()}pp` : '–'}</span>
						</div>
					);
				})}
			</div>
		</section>
	);
}
