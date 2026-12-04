# addon-sim Workspace Rules

## Simulation Scan Caching & Update Safety
- **Persist long-running scan progress:** Any tab or view that runs multi-map simulation scans (`Score`, `Genes`, `#1s`, `Target`, etc.) must persist intermediate progress to `localStorage` or IndexedDB after each batch/milestone so reloading, stopping, or updating the addon resumes where it left off.
- **Key caches only on simulation-invalidating invariants:**
  - Use whole play levels (`currentLevels(state)`), `character.id`, and parameters that actually change the simulated plays (`memorized`, `runs`, `slower`, `loved`, `boost`).
  - **Never** include raw `xp` / `lifetime_xp` (which tick up in the background) or display/post-filter settings (like `maxFailPct`, search query, or sort order) in the cache key.
- **Migrate old cache keys on updates:** Whenever a cache key format or schema changes in a new version, fall back to and migrate the previous version's cached data automatically so users never lose hours of scan progress when updating.
- **Expose an explicit `Clear` button:** Let users reset cached scan results manually instead of silently invalidating them.
