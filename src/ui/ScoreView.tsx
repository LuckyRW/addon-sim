import { useEffect, useMemo, useRef, useState } from 'react';
import { playCountsSince, type CharacterRow } from '@oss-idle/addon-sdk';
import { rateSteps, scoreMultiplier } from '@oss-idle/shared/rate';
import { libraryIndex, liveCatalog, rateUnlocksOf, type MapInfo, type Simulate } from '../engine/client.js';
import { replacePlaylist } from '../engine/playlist.js';
import { LEARNED_PLAYS, stateOf } from '../engine/samples.js';
import { peakMinutes } from '../farm/session.js';
import { formatTime, NumberField } from './parts.js';

type ScoreCandidate = {
	beatmapId: number;
	map: MapInfo;
	rate: number;
	score: number;
	accuracy?: number;
	failRate?: number;
	status: 'unscanned' | 'fast' | '1x' | 'slower' | 'failed';
};

export default function ScoreView({
	character,
	index,
	simulate,
	busy,
	noPp,
	memorized = false,
}: {
	character?: CharacterRow;
	index: Map<number, MapInfo>;
	simulate: Simulate;
	busy: boolean;
	noPp?: ReadonlySet<number>;
	memorized?: boolean;
}) {
	const [counts, setCounts] = useState<Record<number, number>>({});
	const [localIndex, setLocalIndex] = useState<Map<number, MapInfo>>(new Map());
	const [localLoved, setLocalLoved] = useState<Set<number>>(new Set());
	const [query, setQuery] = useState('');
	const [maxFailPct, setMaxFailPctState] = useState<number>(() => {
		try {
			const v = localStorage.getItem('addon-sim:score-max-fail:v1');
			return v !== null ? Number(v) : 0;
		} catch {
			return 0;
		}
	});
	const setMaxFailPct = (v: number) => {
		setMaxFailPctState(v);
		try { localStorage.setItem('addon-sim:score-max-fail:v1', String(v)); } catch { /* ignore */ }
	};
	const [saved, setSaved] = useState('');
	const statsKey = useMemo(() => {
		if (!character) return '';
		const st = stateOf(character as unknown as Record<string, unknown>);
		return `addon-sim:score-scan:v2:${character.id}:${memorized ? 1 : 0}:${JSON.stringify(st.skills)}`;
	}, [character, memorized]);
	const [scanned, setScanned] = useState<Map<number, Omit<ScoreCandidate, 'beatmapId' | 'map'>>>(new Map());
	const [running, setRunning] = useState<{ done: number; total: number }>();
	const [error, setError] = useState('');
	const stop = useRef(false);

	useEffect(() => {
		if (!statsKey) { setScanned(new Map()); return; }
		try {
			let raw = localStorage.getItem(statsKey);
			if (!raw && character) {
				const st = stateOf(character as unknown as Record<string, unknown>);
				const legacy = `addon-sim:score-scan:v1:${character.id}:${memorized ? 1 : 0}:50:${JSON.stringify(st.skills)}`;
				raw = localStorage.getItem(legacy);
			}
			if (!raw) { setScanned(new Map()); return; }
			const entries = JSON.parse(raw) as [number, Omit<ScoreCandidate, 'beatmapId' | 'map'>][];
			setScanned(new Map(entries));
		} catch {
			setScanned(new Map());
		}
	}, [statsKey]);

	const keepScanned = (map: Map<number, Omit<ScoreCandidate, 'beatmapId' | 'map'>>) => {
		setScanned(map);
		if (!statsKey) return;
		try { localStorage.setItem(statsKey, JSON.stringify([...map.entries()])); } catch { /* ignore quota */ }
	};

	useEffect(() => {
		if (index.size) return;
		let cancelled = false;
		void Promise.all([libraryIndex(), liveCatalog().catch(() => undefined)]).then(([lib, cat]) => {
			if (cancelled) return;
			setLocalIndex(lib);
			if (cat) setLocalLoved(new Set(cat.filter(m => m.loved).map(m => m.beatmapId)));
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [index.size]);

	const activeIndex = index.size ? index : localIndex;
	const activeLoved = noPp?.size ? noPp : localLoved;

	useEffect(() => {
		if (!character) return;
		let cancelled = false;
		void playCountsSince(character.id, 0).then(c => {
			if (!cancelled) setCounts(c);
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [character?.id, activeIndex.size]);

	const unplayed = useMemo(() => {
		const out: MapInfo[] = [];
		for (const [id, map] of activeIndex) {
			if (activeLoved.has(id) || (counts[id] ?? 0) > 0) continue;
			out.push(map);
		}
		return out.sort((a, b) => a.difficulty - b.difficulty);
	}, [activeIndex, counts, activeLoved]);

	const scan = async () => {
		if (!character || !unplayed.length || running || busy) return;
		stop.current = false;
		setError('');
		setSaved('');
		const state = stateOf(character as unknown as Record<string, unknown>);
		const gear = Number(character.staminaUpgrades) || 0;
		const minutes = peakMinutes(gear);
		const rates = rateSteps(rateUnlocksOf(character));
		const fasterRates = rates.filter(r => r > 1).sort((a, b) => b - a);
		const slowerRates = rates.filter(r => r < 1).sort((a, b) => b - a);
		const maxFail = maxFailPct / 100;
		const next = new Map(scanned);

		setRunning({ done: 0, total: unplayed.length });
		try {
			for (let i = 0; i < unplayed.length; i++) {
				if (stop.current) break;
				const map = unplayed[i]!;
				if (next.has(map.beatmapId)) continue;
				const mapPlays = memorized ? LEARNED_PLAYS : 0;

				const runAt = async (rate: number) => {
					try {
						const req = {
							beatmap_id: map.beatmapId,
							rate,
							mods: [],
							generation: state.generation,
							strain_minutes: minutes,
							map_plays: mapPlays,
							skills: state.skills,
						};
						const [r1, r2] = await Promise.all([simulate(req), simulate(req)]);
						const res = [r1, r2];
						const passed = res.filter(r => r.passed);
						const failRate = 1 - passed.length / res.length;
						const accuracy = passed.length
							? passed.reduce((s, r) => s + r.accuracy, 0) / passed.length
							: res.reduce((s, r) => s + r.accuracy, 0) / res.length;
						const xpTotals = (passed.length ? passed : res).map(r => {
							const vals = Object.values(r.xp);
							const tot = vals.reduce((a, b) => a + b, 0);
							return { tot, acc: r.xp.accuracy ?? 0 };
						});
						const zeroStrain = xpTotals.every(x => x.tot === 0 || x.acc / x.tot >= 0.9);
						return { failRate, accuracy, zeroStrain };
					} catch {
						return undefined;
					}
				};

				const oneX = await runAt(1);
				if (stop.current) break;

				if (oneX && oneX.failRate <= maxFail) {
					let chosenRate = 1;
					let chosen = oneX;
					let status: ScoreCandidate['status'] = '1x';
					if (fasterRates.length) {
						for (const r of fasterRates) {
							if (stop.current) break;
							const fast = await runAt(r);
							if (fast && fast.failRate <= maxFail && (fast.zeroStrain || fast.accuracy >= oneX.accuracy - 0.001)) {
								chosenRate = r;
								chosen = fast;
								status = 'fast';
								break;
							}
						}
					}
					next.set(map.beatmapId, {
						rate: chosenRate,
						score: Math.round(1_000_000 * chosen.accuracy),
						accuracy: chosen.accuracy,
						failRate: chosen.failRate,
						status,
					});
				} else {
					let bestSlow: { rate: number; score: number; accuracy: number; failRate: number } | undefined;
					for (const r of slowerRates) {
						if (stop.current) break;
						const slow = await runAt(r);
						if (!slow || slow.failRate > maxFail) continue;
						const sc = Math.round(1_000_000 * scoreMultiplier(r) * slow.accuracy);
						if (!bestSlow || sc > bestSlow.score) {
							bestSlow = { rate: r, score: sc, accuracy: slow.accuracy, failRate: slow.failRate };
						}
						if (slow.accuracy >= 0.99 && scoreMultiplier(r) >= (bestSlow ? bestSlow.score / 1_000_000 : 0)) break;
					}
					if (bestSlow) {
						next.set(map.beatmapId, { ...bestSlow, status: 'slower' });
					} else if (oneX) {
						next.set(map.beatmapId, { rate: 1, score: 0, accuracy: oneX.accuracy, failRate: oneX.failRate, status: 'failed' });
					}
				}
				if (i % 5 === 0 || i === unplayed.length - 1) {
					keepScanned(new Map(next));
					setRunning({ done: i + 1, total: unplayed.length });
				}
			}
			keepScanned(new Map(next));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setRunning(undefined);
		}
	};

	const candidates = useMemo<ScoreCandidate[]>(() => {
		const q = query.trim().toLowerCase();
		const out: ScoreCandidate[] = [];
		for (const map of unplayed) {
			if (q && !`${map.artist} ${map.title} ${map.version}`.toLowerCase().includes(q)) continue;
			const s = scanned.get(map.beatmapId);
			if (s?.status === 'failed') continue;
			out.push(s
				? { beatmapId: map.beatmapId, map, ...s }
				: { beatmapId: map.beatmapId, map, rate: 1, score: 1_000_000, status: 'unscanned' });
		}
		return out.sort((a, b) => b.score - a.score || b.rate - a.rate || a.map.difficulty - b.map.difficulty);
	}, [unplayed, scanned, query]);

	const save = async () => {
		if (!candidates.length) return;
		setSaved('saving');
		try {
			const entries = candidates.map(c => ({ beatmapId: c.beatmapId, rate: c.rate, mods: [], repeat: 1 }));
			const { created } = await replacePlaylist('Score farm', entries);
			setSaved(`${created ? 'Created' : 'Updated'} "Score farm" with ${entries.length} unplayed maps.`);
		} catch (e) {
			setSaved(e instanceof Error ? e.message : String(e));
		}
	};

	return (
		<section className="maps">
			<div className="maps-tools">
				<input type="search" aria-label="Search unplayed maps" placeholder="Search title, artist, difficulty" value={query} onChange={e => setQuery(e.target.value)} />
				<label className="strain-filter" title="Maximum fail rate % to consider a rate passing">
					Max fail
					<NumberField aria-label="Max fail percent" min={0} max={100} integer value={maxFailPct} onChange={setMaxFailPct} />%
				</label>
				<span className="hint">
					{running ? `Scanning ${running.done} / ${running.total}` : `${candidates.length} unplayed maps`}
				</span>
				<span className="spacer" />
				{running
					? <button onClick={() => { stop.current = true; }}>Stop</button>
					: <button disabled={!character || !unplayed.length || busy} onClick={() => void scan()} title="Simulate unplayed maps at 1x (faster if zero-strain, slower if 1x fails)">Scan</button>}
				{scanned.size > 0 && !running && (
					<button onClick={() => keepScanned(new Map())} title="Clear cached scan results">Clear</button>
				)}
				<button className="primary" disabled={!candidates.length || saved === 'saving'} onClick={() => void save()}>
					{saved === 'saving' ? 'Saving...' : 'Save playlist'}
				</button>
			</div>
			{error && <div className="error">{error}</div>}
			{saved && saved !== 'saving' && <div className="saved">{saved}</div>}
			<div className="rows">
				<div className="row head" style={{ gridTemplateColumns: '44px minmax(0, 1fr) 64px 64px 72px 72px 86px' }}>
					<span className="num">#</span><span>Map</span><span>Rate</span><span className="num">Len</span><span className="num">Acc</span><span className="num">Fail</span><span className="num">Est Score</span>
				</div>
				{candidates.map((c, i) => (
					<div className="row" key={c.beatmapId} style={{ gridTemplateColumns: '44px minmax(0, 1fr) 64px 64px 72px 72px 86px' }}>
						<span className="num muted">{i + 1}</span>
						<div className="map">
							<div className="title">{c.map.artist} - {c.map.title}</div>
							<div className="sub">{c.map.version} · {c.map.difficulty.toFixed(2)}★</div>
						</div>
						<span className="chips"><span className="chip">x{c.rate}</span></span>
						<span className="num">{formatTime(c.map.lengthSec / c.rate)}</span>
						<span className="num">{c.accuracy !== undefined ? `${(c.accuracy * 100).toFixed(2)}%` : '–'}</span>
						<span className="num muted">{c.failRate !== undefined ? `${Math.round(c.failRate * 100)}%` : 'unscanned'}</span>
						<span className="num strong">{c.score.toLocaleString()}</span>
					</div>
				))}
				{!candidates.length && <p className="empty">No unplayed passing maps found.</p>}
			</div>
		</section>
	);
}
