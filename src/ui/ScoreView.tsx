import { useEffect, useMemo, useState } from 'react';
import { playCountsSince, type CharacterRow } from '@oss-idle/addon-sdk';
import { scoreMultiplier } from '@oss-idle/shared/rate';
import { replacePlaylist } from '../engine/playlist.js';
import type { MapInfo } from '../engine/client.js';
import type { Mod } from '@oss-idle/shared/mods';

type SimRow = {
	beatmapId: number;
	rate: number;
	mods: readonly Mod[];
	accuracy: number;
	failRate: number;
	skillsPerSecond?: Readonly<Record<string, number>>;
};
import { formatTime, NumberField } from './parts.js';

type ScoreCandidate = {
	beatmapId: number;
	map: MapInfo;
	rate: number;
	score: number;
	accuracy?: number;
	failRate?: number;
	unscanned: boolean;
};

export default function ScoreView({
	character,
	index,
	rows,
	noPp,
}: {
	character?: CharacterRow;
	index: Map<number, MapInfo>;
	rows: readonly SimRow[];
	noPp?: ReadonlySet<number>;
}) {
	const [counts, setCounts] = useState<Record<number, number>>({});
	const [query, setQuery] = useState('');
	const [maxFailPct, setMaxFailPct] = useState(50);
	const [saved, setSaved] = useState('');

	useEffect(() => {
		if (!character) return;
		let cancelled = false;
		void playCountsSince(character.id, 0).then(c => {
			if (!cancelled) setCounts(c);
		}).catch(() => {});
		return () => { cancelled = true; };
	}, [character?.id, rows.length]);

	const candidates = useMemo<ScoreCandidate[]>(() => {
		const maxFail = maxFailPct / 100;
		const byMap = new Map<number, SimRow[]>();
		for (const r of rows) {
			if (r.mods.length) continue;
			const list = byMap.get(r.beatmapId) ?? [];
			list.push(r);
			byMap.set(r.beatmapId, list);
		}
		const q = query.trim().toLowerCase();
		const out: ScoreCandidate[] = [];
		for (const [id, map] of index) {
			if (noPp?.has(id) || (counts[id] ?? 0) > 0) continue;
			if (q && !`${map.artist} ${map.title} ${map.version}`.toLowerCase().includes(q)) continue;
			const sims = byMap.get(id) ?? [];
			const passing = sims.filter(r => r.failRate <= maxFail);
			const zeroStrainFast = passing
				.filter(r => {
					if (r.rate <= 1) return false;
					const skills = Object.values(r.skillsPerSecond ?? {});
					const tot = skills.reduce((s, v) => s + v, 0);
					return tot === 0 || ((r.skillsPerSecond?.accuracy ?? 0) / tot) >= 0.9;
				})
				.sort((a, b) => b.rate - a.rate)[0];
			const oneX = passing.find(r => Math.abs(r.rate - 1) < 0.005);
			const slower = passing
				.filter(r => r.rate < 1)
				.sort((a, b) => (scoreMultiplier(b.rate) * b.accuracy - scoreMultiplier(a.rate) * a.accuracy) || (b.rate - a.rate))[0];
			const best = zeroStrainFast ?? oneX ?? slower;
			if (best) {
				out.push({
					beatmapId: id,
					map,
					rate: best.rate,
					score: Math.round(1_000_000 * scoreMultiplier(best.rate) * best.accuracy),
					accuracy: best.accuracy,
					failRate: best.failRate,
					unscanned: false,
				});
			} else if (!sims.length) {
				out.push({
					beatmapId: id,
					map,
					rate: 1,
					score: 1_000_000,
					unscanned: true,
				});
			}
		}
		return out.sort((a, b) => b.score - a.score || a.map.difficulty - b.map.difficulty);
	}, [index, counts, rows, noPp, query, maxFailPct]);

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
				<span className="hint">{candidates.length} unplayed maps</span>
				<span className="spacer" />
				<button className="primary" disabled={!candidates.length || saved === 'saving'} onClick={() => void save()}>
					{saved === 'saving' ? 'Saving...' : 'Save playlist'}
				</button>
			</div>
			{saved && saved !== 'saving' && <div className="saved">{saved}</div>}
			<div className="rows">
				<div className="row head" style={{ gridTemplateColumns: '36px minmax(0, 1fr) 64px 64px 72px 64px 86px' }}>
					<span className="num">#</span><span>Map</span><span>Rate</span><span className="num">Len</span><span className="num">Acc</span><span className="num">Fail</span><span className="num">Est Score</span>
				</div>
				{candidates.slice(0, 200).map((c, i) => (
					<div className="row" key={c.beatmapId} style={{ gridTemplateColumns: '36px minmax(0, 1fr) 64px 64px 72px 64px 86px' }}>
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
