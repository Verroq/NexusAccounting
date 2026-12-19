# Changelog

All notable changes to the Nexus Accounting Firefox addon.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [3.0.5] - 2026-12-19

### Fixed
- **Xeno survey stuck on a moon on cooldown**: the scan now asks the game
  for each candidate moon's cooldown (the one its own survey dialog shows)
  and skips moons still cooling down, surveys by other players included,
  then keeps looking for the next nearest. Skipped moons appear in the
  cooldown table. A launch refused for a cooldown also puts the moon there,
  so the next scan won't offer it again.
- **Xeno survey on a system that already gave a clue**: moons whose survey
  the game says would give nothing new ("This system already gave your
  channel a clue") are skipped as well. Once a survey is sent to a system,
  the whole system is left out of later scans while that survey is in
  flight and through its 48h cooldown, since its other moons give no clue.

## [3.0.4] - 2026-12-19

### Added
- **Xeno site type**: the Xeno tab has a Site type picker (Any, Ruins,
  Spire, Observatory, Necropolis). Ruins surveys then go to the nearest
  unowned Ancient moon of that type, and the confirmation shows the type.
  The type is computed from the moon id exactly as the game does.

### Fixed
- **Combat simulator, defender side**: "Use my own research and bonuses"
  made the game refuse the run ("Your bonuses and Leadership can only be
  used by the attacking Player fleet"). On the defender it is now "Fill
  with my own research and bonuses": it copies your current bonuses (from
  the game's Command Center stats) into the defender's manual fields, which
  you can still edit, and the run sends them as manual bonuses. Leadership
  can no longer be attached to the defender. Planetary attack is now among
  the manual bonuses.

## [3.0.3] - 2026-10-31

### Fixed
- **"Send failed: Unable to establish a secure connection" on New
  Frontier**: a fleet sent from Live Search (or any addon window) could
  fail this way when the game tab had been open since before the addon was
  updated. The addon now sends it the way the game does in that case too.

## [3.0.1] - 2026-10-30

### Fixed
- **Ship names on New Frontier**: the mining fleet window (live search ⛏)
  could list ships as "#29", "#23" instead of their names, until the page
  was reloaded. It happened when the ship list was asked for while Season 0
  data was being updated in the background.
- **The addon no longer sends fleets through your Jump Gates.** With the
  Galactic Highway research, the game routes any fleet through your moons'
  Jump Gates unless told not to, which put the gates on cooldown. Mining
  (live search and Asteroids), debris collection, station withdraw and
  supply, Quartermaster moves and every other fleet the addon sends now fly
  normally. Ticking **Use Jump Gate** in the Quartermaster still jumps.

## [3.0.0] - 2026-10-28

### Added
- **Patrol tab** (Operations): system patrol reports (hunt/guard), laid out
  like the Mining tab: loot per resource, patrols, fuel, ship losses and net
  gain, a loot chart, patrols per period and a sortable report list.
  "Pirate Base Located" notices from hunt patrols are not counted as
  patrols. Patrols are part of the Global tab's combined totals. Reports are
  read on every scrape and as soon as the game loads them.
- **📡 Next Survey on the galaxy page**: a button in the game's search bar
  opens the nearest system you can survey (not on cooldown, no survey already
  flying there), measured from the colony in the planet switcher. Zone chips
  beside it limit the pick to Sentinel / Open / Dead systems, and a counter
  shows the surveys started today. When the game's Survey button is greyed
  out (system on cooldown, or a scout already on its way) it is replaced by
  the same Next Survey shortcut, with a live cooldown countdown below. Works
  in any game language. It only opens
  the system; you still click the game's Survey button.
- **New Frontier: Second Dawn support** for the galaxy features. That
  universe only lets the game page itself reach the galaxy and fleet
  endpoints, so they failed with "Error: API /api/galaxy/arms". The addon now
  sends those calls through the open game tab the same way the game does.
  Keep a Second Dawn game tab open while using the Finder, Asteroids,
  Scouting or other galaxy tabs. If the game asks for a human check, solve it
  in the game tab and try again.
- **One live search per universe.** Season 0 and New Frontier can each run
  their own live search at the same time, with their own planet, filters
  and results. The Asteroids tab edits the search of the universe picked in
  the dashboard, and the in-game results window the one of its own tab.
  Notifications name their universe and open that universe's game tab. An
  existing live search carries over to the universe it was started in.

### Fixed
- **Template and planet picks are kept per universe.** Picking a template
  (or planet) in one universe changed it in the other, so the in-game live
  search window could open with the other universe's template. Existing
  picks carry over to each universe the first time.
- **Fleet templates on Second Dawn used the wrong ships** (e.g. an ore
  template opened gas collectors): templates saved ships by the game's ship
  number, and Second Dawn numbers its ships differently from Season 0. They
  are now saved by ship type and work in every universe. Existing templates
  are read as Season 0 templates.
- **Live search on two universes at once**: a Second Dawn scan could make
  Season 0 calls wait for no reason (one API budget counter was shared by
  every universe), so the Season 0 window took ages to open. Each universe
  now has its own counter.
- **Live search no longer reports 0 matches when its scan failed.** A failed
  scan keeps the previous results and shows why in the results window and
  the Asteroids tab (not logged in, saved planet not found in this
  universe, API errors). Scans of the same universe no longer overlap.
- **"Attach leader" in the in-game windows** checked the leader of the
  universe picked in the dashboard instead of the game tab's own universe,
  so it could be greyed out (or offered) because of the other universe's
  leader.
- **Quartermaster on Second Dawn** now lists your moons, and fuel estimates
  work there: both use endpoints that universe only answers through the
  game's own protocol.
- **Quartermaster resource moves to or from a moon** now offer the
  Deliver / Transfer choice, like planet-to-planet moves (moon → planet was
  always sent as Transfer, planet → moon had no mission).
- **Quartermaster no longer jumps fleets through a moon's Jump Gate.**
  Moves from a moon to a planet now fly normally, as when sent from the
  game's fleet page. Tick the new **Use Jump Gate** box (shown for
  moons with a Jump Gate) to jump instead.
- **Universe picker**: choosing Season 0 or New Frontier now switches
  everything to that universe — planet lists, fleets, resources, market and
  every other live lookup — instead of only the stored stats. Before, live
  lookups followed whichever universe you had logged into last. The
  dashboard reloads on the same tab when you switch. The in-game sidebar
  keeps working on its own tab's universe.

### Changed
- **Asteroids Fields tab and live search** now read the game's galaxy-wide
  field index first. Systems without asteroid fields are no longer scanned,
  and the sector lookups are gone. "Nearest field systems" now counts only
  systems that have fields, so the same number covers a wider area.
- **Live search** skips systems whose fields can't match the filter (type,
  zone, minimum multiplier, minimum quantity) without fetching them. Strict
  filters make each 5-minute scan much lighter on the game API.
- **Planet Finder**: searches for unowned planets read the game's planet
  index first and skip systems with no unowned planet of the wanted type and
  size. A terra search over a whole arm now fetches about 900 systems
  instead of 2350. Results are unchanged; other ownership modes scan as before.
- **Combat simulator** uses the game's new calculation jobs, like the
  official client: it starts a job and checks back every 2 seconds until the
  result is ready, giving up after 2 minutes.

## [2.3.2] - 2026-09-29

The live search results window catches up with the Asteroids Fields tab:
sortable columns, and the same send dialog.

### Added
- **Live search window**: click a column header (Fuel, Type, Mult, Left %,
  Recommended) to sort; click again to reverse. The choice is remembered.
  
- A show row of resource icons (ore, gas, ice,
  plasma, quantum, dark) to pick which field types the table lists. None
  selected shows all. It only filters the window; the live search keeps
  its own filters and notifications.

### Changed
- **Live search window**: the ⛏ button opens the same send dialog as the
  Asteroids Fields tab. The fleet is edited there (Optimise Mining Fleet,
  Excavator +20%, zone escort buttons, mine until full, attach leader)
  instead of in an editor inside the window.
- **Live search window**: the Fleet picker leaves out escort-tagged
  templates, as the Asteroids tab does. They show up as the send dialog's
  escort buttons for the field's zone.
- Excavator and Attach leader in the live search window now share the send
  dialog's saved settings, so they start unticked once.

### Fixed
- **Live search window**: the refresh every 10 s no longer asks the game for
  a fresh fuel estimate for every row, which could run into the game's rate
  limit.

## [2.3.1] - 2026-09-28

A fix release, mostly for ship skins: skinned cards in the ship planner and
sends from players with a skin equipped both work again. Spy reports in the
game's new espionage format are read too.

### Added
- **Companion**: a Quit button in the top bar, so the companion can be
  stopped from any screen, not only the Companion screen.

### Fixed
- **Spy reports** sent since the game's espionage update (2026-09-25) were
  stored empty: no fleet, buildings, defences or resources in Intel, the
  Combat Simulator import or Discord sharing. They are read from the new
  format now; lower-tier scans that only give a range count ships and
  levels at the top of it and resources at the bottom.
- **Ship planner**: ships with a cosmetic skin got no build button.
- Mine sends failed with "Cannot find context with specified id" for players
  with a ship skin equipped. Investigate and xeno-survey sends now send the
  same field the game does, so they can't hit it either.
- **Companion**: sends could fail with the same error once a skin or
  cosmetic iframe had loaded and gone away.
- The companion exe build no longer fails on Windows.

## [2.3.0] - 2026-09-23

The big one here is the **Steam companion**: the Steam client can't load
extensions, so a small Windows exe now attaches to it and runs the addon
unchanged next to the game. Also in this one: leader attach on sends, a
transport picker in the Quartermaster, and zones that stop reading "unknown".

### Added
- **Steam companion** (`nexus-companion.exe`): launch the game with
  `--remote-debugging-port=9222` and the companion attaches to it, runs the
  addon's scraper and serves the dashboard in your browser.
  - A **Companion** screen in its dashboard replaces the console window:
    attach state, session, scrape timing, today's counts and a live log, plus
    copy launch option, open data folder, backup and quit.
  - Updates itself from that screen: checks GitHub releases at start and every
    24 h, shows a Windows toast when a new version is out, and installs it in
    one click (restart to finish).
  - Asteroid live-search alerts show up as Windows toasts too.
  - Built and attached to each GitHub release automatically.
- **Attach leader** checkbox on mine, expedition and investigate sends, greyed
  out with a reason when the leader isn't available on the source planet.
- **Quartermaster**: pick which hauler types carry a move, so bulk carriers
  can stay home. Applies to resource moves and outpost collection.
- **Stations**: per-resource storage columns (fold out from the Storage
  header), holding filters (Any/All) and click-to-sort on every column.

### Fixed
- Expedition, pirate and wormhole reports no longer land in zone `unknown`
  once the camp is raided or the wormhole collapsed — zones now come from the
  sector and from missions seen in flight.
- Scouting debris zones come straight from the API instead of a name lookup.
- Scouting's Refresh and 30 s poll fetch debris live instead of re-reading a
  snapshot that could be 15+ minutes old; a failed fetch keeps the last known
  fields, and the scrape alarm survives a Firefox restart.
- With two universes open, a queued job could write its reports under the
  other universe. Each job now keeps the universe it was queued for.

### Removed
- The Ratio Calculator.

## [2.2.0] - 2026-09-09

Two things in this one: a **Stations** screen for everything the alliance is
holding out there, and the scraper finally covering every universe you play in
instead of only the last one you logged into — which is also what makes the new
Beta universe show up at all.

### Added
- A **Stations** screen, in a new **Alliance** sidebar group:
  - Alliance-wide stock against storage caps, per resource, for whatever the
    filters currently select.
  - Alerts raised from live data: a resource sitting at 90%+ of its cap (named,
    with the station, and honest about what overall storage is at), and any
    station someone has started capturing.
  - Every controlled station as a sortable table or a card grid, filtered by
    sector, withdraw rights, capture state, near-full and a name/coordinate
    search. Picking a station scopes the ledger below to it.
  - A **who took what** leaderboard — withdrawn weighted value per member — and
    the full deposit/withdrawal ledger, newest first, with CSV export.
  - **Withdraw** and **Deposit**: several resources in one mission, each with
    its own amount, limit and Max. Haulers are picked the way Scouting picks
    them for debris — choose the ship types, and the fleet is planned from the
    cargo and trimmed to what is actually parked on the source planet, telling
    you when that falls short.
  - **Defend**: sends a garrison fleet, the pool a station's orbital defence is
    rostered from. Promoting garrisoned ships into that defence stays in the
    game's own UI — it needs the ships to have arrived first.
- The fleet editor now carries a **template picker**, so a dispatch can be
  seeded from any saved template and edited before it flies.
- A **Yesterday** option in the View picker, next to Daily — same one-day
  window, shifted back a day.

### Fixed
- The universe picker is now built from the game's own universe list
  (`GET /api/universes`) instead of a hardcoded S0/New Frontier pair, so a new
  universe — Beta — is selectable without an addon update.
- A game session token that carries no `universeKey` claim now takes its
  universe from the host its cookie came from instead of defaulting to `s0`,
  so a new universe's reports can no longer land in the S0 namespace.

### Changed
- A scrape cycle now covers **every universe you are logged into**, one pass
  each, instead of only whichever universe you logged into last. Ship
  definitions, research and the home planet are stored per universe as a
  result (schema 13 copies the existing ones to S0).
- Re-fetches triggered by the game itself now use the session of the universe
  that made the call, so two universes open in two tabs no longer cross.

## [2.1.0] - 2026-08-31

Since the Combat Simulator is now available ingame I was able to discard the old Combat Sim
of the addon for a Sim with API call to the game. 

I added the possibility to handle multiple attacker/defender. It's not perfect since the game
is not build for that (The API can't handle multiples player in the sim yet, so everything is
aggregated as if there is only one attacker on the call)
But enough babbling, I let you read the changelog for the new stuff (if you are motivated enough to read it)

There is now the possibility to share spy reports with your alliance, you just have to setup a webhook on your discord.
Check the "Discord Setup" tab to see how to do it.

### Added
- A **Buy Me a Coffee** button if you want to support me because you enjoy the addon.
- **Shared Intel**: a new tab pooling spy reports with your alliance through a
  private Discord channel. The channel's membership is the access control —
  there is no bot account and no bot token, only a channel webhook URL plus the
  id of one index message the alliance keeps (Discord gives a webhook no way to
  list what it has posted, so that message holds the ids of every intel post,
  capped at the 90 most recent). Reports are grouped by target, newest scan
  first, with loot, fleet, defences and buildings per scan, a per-report Share
  button and an "from allies only" filter.
- **Discord Setup tab**: webhook URL, index message id, Share and Create index
  message, with the setup steps and what Share/Sync actually do. Sync lives on
  the Shared Intel tab, beside the reports it pulls in.
- **FAQ tab**: where the numbers come from, the 15-minute scrape, what the
  universe selector does and does not steer, what backups contain, the records
  cap, when to press Rebuild stats, why Firefox re-asks for discord.com.
- **Combat Simulator now runs on the game's own calculator**. The local engine
  is gone (see Removed); the tab calls
  `GET /api/combat-simulator/bootstrap` for ship lists, your research profile,
  pirate zones and planetary-defence keys, and
  `POST /api/combat-simulator/simulate` for the battle. Ship rows carry real
  combat stats, and results are the server's own report: outcome, per-round
  damage, kills and HP, losses split into destroyed vs damaged, explicit
  survivors, debris including rares, and the leadership vessel's fate.
- **Multiple fleets per side in the simulator**, behind a pill tab strip on each
  panel. Fleets on a side fight as one coalition — the game's calculator is
  strictly one side versus one side, so quantities are summed and any setting
  the fleets disagree on (type, own-research toggle, leadership, manual bonuses,
  pirate zone) is reported by name instead of being silently taken from the
  first fleet.
- **Simulate Battle button on every spy report**, opening the simulator with
  that scan loaded as the defender: ships, planetary defence levels, target
  system and distance.
- **"Mine until full" for asteroid mining**: `/api/fleet/mine` takes an optional
  flag to keep mining past the usual 10 cycles until the hold is full or the
  field is depleted. Offered as a checkbox on the fleet confirmation dialog of
  both the dashboard and the in-game overlay, remembered between missions
  (separately per surface).

### Fixed
- **Travel-time estimates were wildly wrong** because `fuelEstimate()` never
  sent a `missionType` in its POST body. Confirmed live on the same route and
  ships: without it the server answers 898s, with it 170s — any value works,
  the server just switches to a different formula once the field is present at
  all. `fuelCost` was never affected, which is why this only ever looked like a
  clock bug.
- **Estimates that did not match the fleet actually sent**: Scouting's
  Investigate estimated from the template's uncapped ship list while the send
  capped every type to the source planet's stock, and debris/salvage collection
  did the same with its hauler plan. Since fleet speed follows the slowest ship,
  a template short on one type produced a consistently wrong time. The capping
  now happens in one shared place used by both the estimate and the send.
- **Shared intel could leak across alliances or universes.** The payload guards
  were of the form "if the field is present and differs", so a payload that
  simply omitted the alliance tag passed unchecked. A missing tag is now a
  mismatch. A missing universe stamp is not: builds before that field was wired
  to the session token post `universe_key: null` on every share, and the
  alliance tag already pins the universe.
- **Sync silently dropped most of an alliance's intel.** Discord rate-limits
  webhook reads and a full index is 90+ sequential requests, but a 429 was
  treated exactly like a deleted message — while the run still reported
  success. 429s are retried honouring `retry-after`, and a partial or refused
  sync now reports how many payloads it skipped and why.
- **The Discord webhook URL shipped in every backup.** It is a write credential
  for the alliance channel; it is now stripped from both the manual export and
  the automatic Downloads backup.
- **Sharing the same report twice.** A report already posted, or one a Sync
  pulled in from an ally, is no longer re-posted — the mark rides on the report
  itself, so it survives an export/import.
- **Simulator results showed every ship on both sides alive**: the POST
  transport wraps a success as `{ok, data}`, so the report was being read off
  the envelope. A reply carrying no report is now refused rather than drawn as a
  battle where nothing died.
- Fleet Templates ship rows now match the Combat Simulator's styling, and the
  native number-input spinner is suppressed there — Chrome rendered it wider
  than the input, overflowing the box.

### Changed
- Failure paths in the Discord flows use the in-page dialog instead of
  `alert()`. Firefox lets a user permanently suppress native dialogs, which made
  those failures completely silent.
- `gamePost()`'s "no ships selected" guard applies only to bodies that carry a
  fleet, so non-fleet POSTs can use the same routing.

### Removed
- **`engine.js` and its test suite.** The game shipped its own combat
  simulator, so a second engine here could only drift from the server's balance
  patches. Gone with it: simulation count, damage variance, max rounds,
  shield-regen, the debris-rate slider, the research-level grids and "fill my
  levels" (the server applies your real research now), and the loss-cost and
  fuel panels that depended on the local stat table.

### Docs
- `docs/api` regenerated from a live read-only sweep of s0: 43 endpoint docs
  rebuilt from real captured responses, each with a Live Verification section,
  52 new endpoint docs from mapping the game client bundle, and the docs split
  into `get/` and `post/` folders.

## [2.0.0] - 2026-08-20

### A little word
- After a long overdue holiday, here is the version 2.0 with a strong design overhaul
  (the 90's design was funny but it was an eye sore, let's be honest).
  For what is to come for the next few weeks :
    - Spy report sharing (via a discord bot)
    - Long overdue combat simulator overhaul, so we will have something more precise
    - To respect the ToS i'll have to make you use the InGame window to launch fleet,
      I'm currently checking different options to make it as easy and seamless as possible.
    - Station synchronisation to check what resources are available and who take what 
      within the alliance
    

### Added
- **Multi-universe support**: the addon detects which universe (S0 or New
  Frontier) the active game session belongs to and namespaces every scraped/
  aggregated data key per universe, so a second universe's records never mix
  into the first's. A Universe selector in the dashboard lets you view either
  one's stored data independently of whichever universe the background
  scraper is actively following.
- **Dashboard redesign**: the flat 15-tab row is replaced by a
  grouped sidebar (Overview / Operations / Explore / Market & R&D) and a
  sticky top bar (scrape status, View/Zone/Days filters, Scrape Now). The 6
  primary screens (Global, Surveys, Asteroid Fields, Tech Tree, Market,
  Scouting) got a full visual pass to the new dark blue-grey palette; every
  other tab inherits the same shared card/table/badge styling.
- **Combat Simulator is now a dashboard tab** (under Market & R&D) instead of
  a standalone page, restyled to match the rest of the redesign — fleet builder,
  research levels, and results all live in the same shell as everything
  else. Fleet result cards and the Attacker/Defender Losses rows now show
  each ship's real image; each Combat Rounds entry shows which ship types
  were lost, not just a total count.
- **User-configurable Total-net resource weights**: every "Total net" figure
  across the dashboard used hardcoded weights (ore×1, silicates×2, …) —
  these are now editable from the top bar's ⚙ menu and persist across
  sessions.
- Fleet templates can be tagged as escort for specific security zones
  (sentinel/open/dead/rift); the fleet editor shows per-template
  colour-coded buttons for escort selection.

### Changed
- Battles tab: its own local View/Days controls (duplicating the top bar's)
  are gone — the top bar's global View and Days now drive Battles' stats and
  table, and the Source filter switched from a dropdown to toggle buttons
  (matching Scouting's zone-toggle style).
- Combat Simulator: Max rounds default bumped 10 → 15; number-input spinner
  arrows removed; Attacker/Defender Fleet panel titles are static instead of
  editable (nothing used a custom name); the weapon-vs-armor estimate
  disclaimer and the Validate-against-recorded-raids feature were removed.
- Top bar: the ⚙ overflow-menu glyph swapped from ⋯ to a settings gear, and
  the Days date-range picker moved out of that menu into the top bar
  (between View and Zone).
- The Excavator +20% toggle moved from a separate dashboard button into the
  shared fleet-selection dialog used by Mining/Asteroids.
- Galaxy Scout live search: background scans use a more conservative
  rate-limit buffer and cache per-system asteroid-field results, reducing
  429s during long scans.

### Fixed
- Firefox refused to load the extension at all ("background.service_worker
  is currently disabled. Add background.scripts.") on builds where
  Firefox's MV3 service-worker support is pref-gated — added a
  `background.scripts` fallback alongside `service_worker`.
- Records cap of `0` ("unlimited") silently fell back to the 5000 default —
  `0` round-trips to `null` through JSON storage, which every read site's
  `?? 5000` fallback then re-imposed.
- `getToken()` could pick a stale duplicate `nexus_token` cookie over a
  fresh one after re-login (401 `SESSION_REVOKED` despite being logged in);
  separately, once the server moved the per-universe game session to a
  `__Host-nexus-game` cookie, `nexus_token` alone could carry an
  account/lobby session the game API rejects — `getToken()` now checks both
  cookie names and filters out lobby-kind tokens that would otherwise shadow
  a usable game token.
- Storage keys added to `SCOPED_KEYS` (zone/coords caches, spy/camp-scout
  reports, fuel log) after the multi-universe migration had already shipped
  never got backfilled for installs that had already migrated — a new
  schema version re-runs the backfill for any key still missing its
  per-universe copy.
- Several content scripts (guide-view, logistics-view, upgrade-queue,
  building-upgrade, tech-upgrade, ship-upgrade) were missing the
  `browser-polyfill.js` include every other content script already had.
- `renderAsteroids()` called an `applyMissionMarkers()` function that was
  never implemented anywhere in the codebase.
- The Global tab's weighted-value caption (under the Total net hero figure)
  was a static string that never reflected the weights actually in use.

## [1.7.6] - 2026-07-22

### Fixed
- **Collect-debris under-recording**: debris collection now runs in
  repeating ticks under the same mission id, with cargo growing each
  tick. The addon's commit gate still treated `returnDepartsAt` (set
  from the first tick on) as "cargo is final," so it recorded only the
  first tick's partial haul instead of the full amount. Now gated on
  `raidParams.collectionComplete`, falling back to `status: 'returning'`
  for the older non-ticked mission shape.

## [1.7.5] - 2026-07-21

### Fixed
- **Fuel-estimate throttling**: `gamePost` now gates fuel-estimate calls to
  the endpoint's own rate-limit scope (40/10s, 120/min) instead of relying
  solely on the global budget `apiFetch` tracks.
- **429 retry on `gamePost`**: game actions sent through the game tab (mine,
  survey, investigate, fuel-estimate, etc.) now retry on 429, honouring
  `Retry-After` then falling back to exponential backoff — matching
  `apiFetch`'s existing policy. Previously only GET requests retried.

## [1.7.4] - 2026-07-20

### Added
- **Xeno tab**: automatic ancient-moon ruins surveys — picks the nearest
  unowned Ancient moon not already targeted (reusing Finder's shared scan
  cache) and launches a xeno-survey there. Includes a transit list, a
  "Moons on cooldown" table (48h per moon), and loot/loss graphs wired into
  the Global tab.
- **Expeditions** split out into its own tab: a launch panel with known-
  working fleet/zone/depth presets or a Fleet Template, zone/depth
  constrained to valid ranges, an editable fleet dialog before send, and a
  transit list mirroring Scouting.
- **Wormhole** is now its own tab too; Global's source-share breakdown
  splits Expedition vs. Wormhole gains/losses instead of folding them
  together.
- **Outpost column** on the Asteroids tab: fields with a built outpost now
  show the controlling player and their alliance tag (`player [ALLIANCE]`),
  resolved via the leaderboard search endpoint and cached per player.
- **"Already mining" row highlight**: the Asteroids tab and the live-search
  results panel both turn a field's row green when you already control it
  or have an active mine mission en route, updated optimistically the
  instant a send succeeds instead of waiting on the next missions poll.
- GitHub issue templates (bug report / feature request).

### Fixed
- Techtree/building upgrade cost formula: `costDoubleAfter` was compounding
  per level instead of a flat 2x once past the threshold, undercounting
  cost for the Research Lab and other buildings past that point.
- `xeno_survey` results actually arrive as a system message, not a fleet
  report — `/api/fleet/cyber-reports` was the wrong endpoint and was
  always empty.
- Expeditions/Wormhole/Xeno's "Ships lost (build cost)" card ignored the
  View/Window/Zone filters (read the all-time aggregate instead of the
  filtered records); same gap fixed in the Global tab's filtered view.
- Build/upgrade buttons on ship/tech/building cards no longer overlap the
  entity image — moved to the card's bottom row, pinned to the left edge,
  enlarged 20%.

## [1.7.3] - 2026-07-19

### Added
- **Shipyard build planner** (`ship-upgrade.js`): a 🚀 button on each ship card
  computes the flat per-unit build cost (ore/silicates/hydrogen/alloys +
  rare) for a chosen quantity, then hands the deficit off to the
  Quartermaster or the shared to-do queue — same UX as the building/tech
  planners, but ships are per-planet.
- **Multi-select resource summary** in the upgrade to-do list: left-click
  toggles an item into a selection instead of delivering it immediately; the
  panel sums resource need across every selected item and subtracts the
  destination planet's stock once, then offers a single Send via
  Quartermaster. Restricted to one planet at a time.
- **Storage caps + outpost mining indicator** in the Quartermaster: each
  resource on a colony card now shows its storage cap; outposts are badged
  with what they're currently mining (icon + rate/h).
- **Server-side capacity check** before Quartermaster dispatch: cross-checks
  the intended resource total against the game's own bonus-adjusted fleet
  capacity (from `/fleet/fuel-estimate`) and disables Send with an explicit
  message if it's over, instead of surfacing a dispatch error after the fact.
- **Optimise Mining Fleet**: the live-search matches window and the
  Asteroids-tab fleet dialog both seed a mining send from the user's chosen
  template by default now. A new "Optimise Mining Fleet" button (next to the
  live-search Start/Stop toggle, and inside the Asteroids-tab dialog) swaps
  just the mining ships (Mining Vessel/Gas Collector/Ice Drill/Excavator) to
  the recommended count, leaving escort/combat ships untouched. Adds an
  Excavator when the +20% checkbox is checked.

### Removed
- The "Send non-optimised fleet" escape-hatch button from both fleet-confirm
  dialogs — redundant now that templates are the default.

## [1.7.2] - 2026-07-12

### Added
- **Tech upgrade planner**: a 🔬 button on each research card computes the
  cumulative research cost (ore/silicates/hydrogen/alloys + rare) to a target
  level and hands the deficit to the Quartermaster. Research is account-global,
  so a destination-planet picker chooses where it will run.
- **Upgrade to-do list**: a queue beside either upgrade planner. Queue building
  and tech steps with ➕ To-do; drag to reorder (labels recompute in order,
  per-planet for buildings, global for tech); each card shows its planet and,
  when clicked, stages that step's resource deficit in the Quartermaster.
- **Deliver/Transfer switch**: planet→planet resource dispatches in the
  Quartermaster can now be sent as a transfer (haulers stay) instead of a
  delivery (haulers return).

### Fixed
- Date-flaky `purgeOldData` test (records fell in the same month early in the
  month, colliding archive keys and double-counting).
- Removed an unused variable flagged by lint.

### Changed
- CI: bumped `actions/checkout` and `actions/setup-node` to v5 (Node 20
  deprecation).

## [1.7.1] - 2026-07-09

### Fixed
- **Quartermaster**: editing a resource amount now re-plans the transport fleet
  to match, instead of leaving the ship counts on the first auto-plan.
- **Excavator**: the +20% toggle now actually adds an Excavator to the launched
  fleet (it previously only inflated the recommended capacity but never sent the
  ship) — in both the live-search matches window and the Asteroids-tab dialog.

## [1.7.0] - 2026-07-09

### Added
- **Quartermaster** (in-game fleet & resource overview): a new panel giving a
  fleet + stored-resource overview across all your colonies with drag-and-drop
  transfers. Cards are grouped by kind in a 3-column layout (moons left, planets
  centre, outposts right) with drag edge-autoscroll and boxed drag chips.
  - **Per-resource cargo allocation** when planning a transfer, plus moon support.
  - **Moon transfers** and correct moon-ownership id handling.
  - **Outpost supply / deploy / collect** actions.
  - **In-flight ships** shown from active missions.
- **Scouting — nearest-planet debris collection**: a "Nearest planet" toggle in
  the Live debris fields header. When on, each field's collection fleet launches
  from your nearest owned planet (per-field, by galaxy-map distance) instead of
  the single selected planet — driving both the Fuel Cost / Travel Time columns
  and the actual launch. Persists across tabs/sessions.
- **Battles — PvP combat**: ingest player-vs-player combat reports, show PvP rows
  in the Battles table, and a CSV export button (fleets + rounds included; Excel
  encoding fixed).
- **Simulator**: defense buildings can now field multiple units; simulations
  default to 100 runs.
- **In-game User Guide** overlay.
- **Object Finder — moon column**: shows moon types with slot counts,
  colour-coded.
- **API — proactive rate-limit throttle** to avoid hitting the game's limits.

### Fixed
- **Scrape**: tolerate a shipyard `403` (ships out on patrol) instead of failing
  the whole scrape.
- **Mining**: false `mining.deliveries` drift sourced from raid records.
- Lint: removed unused params (`processPvpReports` ships, `numInput` max) and a
  dead `missions` assignment.

## [1.6.9] - 2026-07-05

### Added
- **Scouting — fleet progress bars**: in-transit fleets now show a phase-coloured
  progress bar (En route → working → Returning) with ETA. Scanning fleets get a
  dedicated panel; the investigation, debris and salvage tables each get a
  Progress column after the action button. Bars advance every second; the mission
  list is refetched right after a launch so the bar appears promptly.
- **Galaxy — mining toggle**: a persisted "⛏ Mining" switch in the galaxy
  breadcrumb hides or shows the injected per-field mining picker + optimal-ships
  line across all cards at once (green on, grey-red off).
- **Mining — Fuel cost + ROI columns**: the Recent Deliveries table drops Ships
  lost and Stolen for a Fuel cost column (POST fuel-estimate for the stored fleet,
  source planet → mined system) and an ROI column (weighted: mined − breakdown −
  fuel − ship loss − stolen).
- **Scouting — investigation return tracked**: the row now persists with a
  "Returning…" bar until the investigate fleet is home, instead of vanishing when
  the investigation completes.
- **Fleet Templates — mining ship colours**: each mining ship's name is coloured
  by what it mines (Mining Vessel, Gas Collector, Ice Drill, Excavator, Freighter),
  with a "Mines: …" tooltip and a legend.
- **Empire View — hero banner** image at the top of the overlay.

### Fixed
- **Galaxy mining picker**: the cycle number sometimes rendered blank. When the
  game re-rendered a field card and reconciled away part of the injected picker,
  `paint()` threw before setting the value. Rebuild the picker when it's
  incomplete and populate the cycle value at build time.
- **Galaxy mining picker**: dark-matter fields ("Dark Matter Rift") showed "No
  mining ship" — the ship map keyed the field by `dark_matter` instead of the
  actual field type `dark`. Now recommends the Ice Drill.
- **Mining reports**: only `delivery` reports count toward totals/cycles/table;
  `pirate_raid` reports are kept for the battles tab but no longer inflate them.
  Cycles come from `resourcesDelivered._cyclesDone` (default 10 when absent).
- **Cryo-ice captured**: the game delivers `cryo_ice` but the addon used `ice`,
  so cryo-ice was dropped from all report processing and rendered as zero. Renamed
  the internal key across processing, series and the report tables.
- **Loot doughnut**: rare resources (cryo-ice, plasma core, quantum dust, …) were
  missing in windowed modes; now read whether stored flat or in the rare map.

## [1.6.8] - 2026-07-04

### Added
- **Empire View**: a new "Empire View" link in the game sidebar opens a
  game-styled overlay with a columnar per-planet summary (one column per planet
  plus a Total column):
  - **Workforce**: population (cur/max), growth/h, assigned workers, free
    workers, energy (net).
  - **Available resources**: stored / storage capacity per resource, red near
    full; Total summed.
  - **Resource buildings**: level and production/h for ore / silicates /
    hydrogen / alloys (+ rares when produced).
  - **Infrastructure** with live countdowns: building slots (used/max), build
    queue, researching tech, buildings in construction, and ships in production
    across both the Shipyard and Orbital Shipyard queues.
  Data is fetched same-origin from the game APIs; the overlay lives in `<body>`
  so game re-renders never wipe it.

## [1.6.7] - 2026-07-04

### Added
- **Scouting → Uncollected salvage**: after a partial-recovery investigation,
  leftover loot sits in-system (survey report `uncollectedLoot`, live until
  `salvageExpiresAt`). A new table under *Live debris fields* lists these with
  resource breakdown, total, planned haulers, fuel, travel time and an expiry
  countdown. Collect launches the same cargo ships as debris via
  `POST /api/fleet/collect-salvage`. Populated from the survey-reports fetch
  already made — no extra API call.

### Fixed
- **Galaxy field cards**: the optimal-ships line stopped rendering. `galaxy-fields.js`
  used top-level `const`s, and Firefox re-injecting the content script into the
  same isolated world (extension reload) threw "redeclaration of const", aborting
  the whole script. Wrapped the body in an IIFE + re-run guard. Also buffer relayed
  field stats in the MAIN-world hook and replay them on init, so data fetched
  before the isolated-world listener attaches isn't lost.

## [1.6.6] - 2026-07-03

### Added
- **Galaxy mining calculator**: on the in-game `/galaxy` page, each asteroid
  `field-card` now shows the optimal number of mining ships to clear it —
  `ceil(remaining / (extraction_capacity × cycles × richness))`. A floating
  picker (image tiles) selects the mining ship (Mining Vessel / Gas Collector /
  Ice Drill / Excavator) and a −/+ stepper sets the target cycle count (1–10);
  both persist. Field data (resources, richness, type) is read from the game's
  own `/planets` response via a page-world fetch/XHR hook.
- **Battles tab**: one place aggregating every combat across sources — pirate
  camp raids, pirate ambushes while mining, survey ambushes and
  expedition/wormhole encounters. Summary cards (battles, ships lost/damaged,
  enemies destroyed), a source filter, a sortable table (date, source, location,
  zone, outcome, losses, debris) and click-a-row to expand the attacker/enemy
  fleets and per-ship losses. Reads the recent records already in memory.

### Fixed
- Live-search matches window now refreshes its "as of" time, match count and
  rows live when a background scan completes, instead of freezing at open time.

## [1.6.5] - 2026-07-01

### Added
- **Asteroid belt live search**: a second filter row on the Asteroids tab scans
  the nearest systems in the background every 5 minutes — even when the tab or
  browser isn't focused — and fires a notification when a new field matches your
  filter (type/zone/mult/qty/left%).
- **In-game matches window**: clicking the notification (or the new "Live Search
  Belts" sidebar link) opens a floating, draggable window listing the matches,
  with per-row fuel cost, an editable fleet (one ship per line), and a one-click
  ⛏ to send a mining mission. Start/stop the search from the window.
- **Ratio Calculator** in the game sidebar: a floating, draggable calculator —
  enter any two of offer / pay / ratio and it infers the third.
- **Market** "Ratio wanted ≥" filter on the open-offers table.
- **Asteroids** "Left % ≥" filter.
- **Scouting**: independent, persisted debris zone filter; an "Investigated only"
  switch backed by a 2-hour investigation history (a system drops once its debris
  is collected). The survey zone filter is now persisted too.
- **Mining**: drill-breakdown maintenance (75 alloy per breakdown) is now charged
  in the Net total.

### Changed
- **Market** tab: removed the Trade Hub filter and the mini-map.

### Fixed
- Scouting/Asteroids availability strip no longer blinks each poll, and no longer
  disappears.

## [1.6.4] - 2026-06-26

### Added
- **Travel Time** columns on the Scouting debris and investigation tables.
- **Date-range "Days" picker** with **Last 3 days / Last 7 days / Last month**
  view presets. The selected range drives the stat cards, net, doughnuts and
  charts, and overrides "All time" when a range is set.
- **Loot composition** doughnut on the Mining tab; Mining net now shows in every
  view, not just All-time.
- A labelled legend (source — %) on Global's "Share by source" chart.
- Scouting/Asteroids remember the selected planet, fleet template, and cargo
  ship types across tab switches and restarts.

### Changed
- Per-mission fuel uses the game's exact fuel-estimate (real fleet + route),
  falling back to the fitted formula only when no game tab is open.

### Fixed
- Graphs bucket data by **local** day/hour instead of the raw UTC timestamp, so
  reports near midnight no longer fall in the wrong day/hour.

## [1.6.3] - 2026-06-26

### Added
- **Debris collection from Scouting**: the live debris fields table moved here
  with a one-click **Collect** button per row.
  - Pick cargo ship types (icon toggles) and the addon auto-plans the fewest
    ships to collect 100% of a field, shown in **Number of Ships** and **Fuel
    Cost** columns and capped to what's on the planet.
  - Effective cargo accounts for cargo research and the commander cargo bonus.
  - Sortable columns, per-row hide/unhide, and a guard against double-collecting.
- **"On this planet" ship strips**: live counts (icon + qty) above the
  investigation table (all ship types), the debris table (cargo ships), and the
  Asteroids fields table (all ship types) — refreshed every 10s and after each
  launch, so you can see fleets free up without reloading.

### Changed
- Debris fields show a **Total** column (ore + silicates + alloys) instead of an
  always-zero hydrogen column.

## [1.6.2] - 2026-06-25

### Changed
- **Asteroids tab** now scans the *N nearest explored systems* to the chosen
  planet (set the count) instead of an arm + sector region.
- Asteroid scans refetch system data after 15 minutes (was 24h) so drained
  fields and miner presence stay current; Planet Finder keeps the 24h cache.
- Dashboard now opens on the **Global** tab.

### Added
- **Fuel Cost** column on the Asteroids tab: per-field hydrogen estimate for the
  selected fleet template from the Mining-From planet (out-of-range in red).
- **What's-new modal**: after an update, the latest changelog entry is shown
  once in the dashboard, formatted (headings, bullets, bold/italic/code).

### Fixed
- Rate-limited (429) API calls now retry with backoff instead of erroring out.
- Fuel estimates are cached per source/destination/template, so known routes no
  longer re-hit the API on re-render, paging or template reselection.

## [1.6.1] - 2026-06-25

### Fixed
- Fleet/research launches no longer silently cancel: native `confirm()` is
  replaced by an in-page modal, so Firefox's "prevent additional dialogs"
  checkbox can't suppress launch confirmations anymore.
- Scouting no longer re-targets a system that was just surveyed/investigated
  while the missions API lags; the source system is now a valid survey target.

### Added
- Launch confirmations show each ship's image + name instead of `#<id>`.
- Used/max fleet slots shown on the Scouting and Asteroids tabs.

## [1.6.0] - 2026-06-25

### Added
- **Asteroids Fields tab**: scan a region (arm + sectors) for asteroid fields
  via the galaxy sector endpoints, listing type, content, richness multiplier,
  remaining %, security zone, distance to a chosen planet and miner presence.
  - Resource-icon type filter, colour-coded zone toggles, mult/qty floors,
    sortable columns and pagination.
  - **🚀 per row** dispatches a fleet template to mine the field, capped to the
    ships actually on the source planet.
- **Fleet Templates tab**: named, reusable ship templates (planet-agnostic),
  styled like the simulator's attacker fleet and built from the full shipyard
  catalog. Shared by the mining and scouting actions.
- **Scouting tab**: probe surveys and anomaly investigations.
  - **Launch Scan** sends a probe template to the nearest system (in the
    selected security zones) that isn't on cooldown or already being surveyed.
  - **Active surveys** lists anomalies awaiting investigation, auto-refreshing
    with a live countdown, sorted by soonest expiry, with a Fuel Cost column
    (`/api/fleet/fuel-estimate`) for the chosen investigate template.
  - **Launch Investigation** dispatches the fleet and greys out when an
    investigate mission to that system is already in flight.

### Fixed
- Fleet-action POSTs (mine, survey, investigate, fuel-estimate) route through
  the game tab's content script so they run same-origin with the session
  cookie — a Bearer POST from the extension carries an `Origin` header the
  server rejects with a 500.

## [1.5.7] - 2026-06-19

### Added
- **Tech Tree research planner**: queue research targets and launch them
  straight from the dashboard.
  - Real lab level read from each planet's Research Lab building (highest
    across planets) — replaces the previous estimate.
  - Lab-upgrade steps are inserted automatically when a planned tech needs
    a higher lab level, and gate the techs that depend on them.
  - **Launch** button on each researchable step posts the research to the
    game (with a confirm dialog) on a planet of your choice — a "Launch on"
    picker lists every planet, with busy ones disabled.

### Fixed
- Fuel formula recalibrated against real data: `rate × (0.0496 × distance + 3.48)`
  (~6% mean error; the previous formula was ~2× too high due to a mislabeled
  distance scale).
- Fuel is now counted once per **launched** mission (stored in `fuel_log` by
  type/date/zone). A survey's heavy investigation/collection fleet is counted
  rather than the lighter scout probe; `investigate` and `anomaly` mission
  types are both mapped to the survey zone.
- Schema v7 clears `fuel_log` and stale coordinate/home/owned-system caches
  so fuel rebuilds cleanly from launch records.

### Changed
- Fuel cards appear on every tab (Surveys, Pirates, Mining, Debris,
  Expeditions, Global) and the net-gain totals now label themselves
  "− fuel". All fuel reads go through `fuelForMode` so they honour the
  View and Zone selectors.
- Removed the dead report-join fuel path and the `mission_origins`,
  coordinate, home-system, and owned-system caches (superseded by the
  launch-log approach).
- Research time estimates are now accurate: they use the game's own
  per-level time scaled by each planet's research-speed multiplier, and the
  schedule models one research slot per planet (parallel) plus a
  time-aware affordability check that accrues income over the queue.

## [1.5.6] - 2026-06-18

### Added
- New **Global** tab: collected resources, net gain, operations count, a
  per-period chart, a collected-composition doughnut and a weighted
  "share by source" doughnut — all honouring the View/Window/Zone selectors.
- Alloys and exotic resources (ice, quantum dust, plasma core, dark matter,
  antimatter) tracked everywhere: collected cards, recent-report tables,
  resource line charts and the "resources by event type" chart, across
  surveys, pirates, mining, debris and expeditions.
- Per-period charts gained a report-count line (missions/raids/deliveries/
  runs) on a secondary axis; debris and expeditions got per-period charts.

### Changed
- Net gain now includes exotic resources, weighted ×10 in the total
  (ore×1, silicates×2, hydrogen×3, alloys×5, exotics×10).
- Survey table drops the wormholes column; expeditions split the Loot
  column into per-resource columns; debris cards/graph honour view + zone.

## [1.5.5] - 2026-06-18

### Added
- Sidebar launcher: an "Addon → Nexus Tracker" entry is injected into the
  game's sidebar (using its own styling) to open the dashboard.
- Graph time-window selector (last 5/7/14/30/all days; default 5), and the
  View/Window/Zone controls now sit directly above each tab's graphs.

### Changed
- Fuel is now computed precisely from each mission's real fleet and real
  distance, captured live from /api/fleet/missions by mission id (including
  the actual launch system, not an assumed home). The earlier estimate is
  removed — missions the addon didn't observe contribute no fuel rather
  than a guess.
- Date graphs fill empty days/hours so the time axis is continuous.

## [1.5.4] - 2026-06-17

### Added
- Fuel cost estimate folded into net gain. Each survey, pirate, and mining
  report now estimates the round-trip hydrogen burned
  (`Σ(fuelRate×qty) × (0.0517×galaxyDist + 9.24)`, fitted to real send-fleet
  costs) and subtracts it from the Hydrogen and Total net. Survey shows a
  "Fuel spent est." card too.
- Galaxy map caches system coordinates; pirate-camps cache coordinates; the
  home system id is cached — all to measure travel distance.

### Notes
- Fuel needs a fresh Scrape Now to populate the new ship/coordinate fields,
  and only applies to newly scraped reports. Survey fuel uses an assumed
  fleet by zone (the report omits the fleet sent). Reports whose target
  system is unexplored show no fuel.

## [1.5.3] - 2026-06-16

### Added
- Combat simulator now shows a round-by-round "sample battle" (one
  representative run): ships and HP% per side each round, kills, and the
  sample outcome — alongside the Monte-Carlo averages.
- Fuel estimate for the attacking fleet: enter a distance (AU), optional
  round-trip, and get total hydrogen from each ship's fuel rate.

### Changed
- Rapid-fire table rebuilt from the exact in-game ship screens (fighter
  and carrier entries added; cruiser, battleship, bomber, interceptor
  values corrected).
- Rapid fire and ship stats now resolve pirate/NPC ships (e.g.
  "Pirate Fighter") to their base class, so the engine can simulate
  wormhole/pirate fleets and the validator can replay those reports.
- Ship catalog now stores fuel rate and cargo capacity.

## [1.5.2] - 2026-06-15

### Fixed
- Widened host permissions to `*://*.nexuslegacy.space/*` so a single grant
  covers the `s0` (and any future universe) subdomain. Previously only the
  apex was granted on Firefox, leaving the API host unauthorized — every
  request was CORS-blocked and the addon reported "not logged in" with no
  data.
- `getToken` now searches every cookie store (Firefox containers, private
  windows) and domain-wide, not just the default store with two exact URLs.
- API errors now name the failing endpoint (network/CORS failures included).

### Added
- Planet Finder: Max size, temperature range, security-zone, and
  "exclude mine" filters; Zone and Distance-from-home columns (sortable).
- A flaky system during a scan is now skipped and counted instead of
  aborting the whole scan.
- Galaxy map is now interactive: drag to pan, wheel to zoom toward the
  cursor; clicking a results row centers and rings that system. Matches
  table moved above the map.
- Map markers: your planets show a light-green aura; alliance-owned
  systems found while scanning get the same aura with the player's name;
  market hubs are drawn as yellow diamonds.
- Owner-only galaxy export/import: share scanned-planet knowledge as a
  JSON file, merged by freshest scan per system. Imported systems become
  searchable even if you haven't explored them.

## [1.5.1] - 2026-06-15

### Changed
- Tech Tree depth now factors in the required laboratory level as a
  tiebreak: depth = max(prerequisite-chain depth, lab-level floor), so
  lab-gated techs sink to their lab tier instead of bunching at the top
  when they have no research prerequisites.

## [1.5.0] - 2026-06-15

### Added
- Tech Tree tab: renders `/api/research` as a top-to-bottom dependency
  graph (OGame style). Rows are prerequisite depth; prerequisites sit
  above their dependents.
- Long edges route through invisible waypoints merged per source into
  vertical buses, so dependencies weave around nodes instead of crossing
  them. Crossing reduction uses barycenter (mean + median) with
  adjacent-transpose refinement, keeping the lowest-crossing ordering.
- Rounded orthogonal edges coloured by prerequisite branch, dashed/faded
  when the prereq is unmet, arrowheads into dependents.
- Nodes show branch accent + status; researchable-now techs glow, locked
  techs recede. Tier labels, row bands, and a legend aid orientation.
- Interaction: hover/click-pin chain highlight, drag-pan, wheel zoom,
  fit-to-width, branch filter, and search-to-highlight.

## [1.4.0] - 2026-06-15

### Changed
- Migrated to Manifest V3 and made the addon work on both Firefox and Chrome
  from one codebase (webextension-polyfill, MV3 service worker / event page,
  `action`, split host permissions).
- Realtime updates now use an observe-and-re-fetch trigger
  (`webRequest.onCompleted`) instead of Firefox-only response-body reading,
  which MV3 removed. Still near-realtime; costs one extra request per change.
- `build.py` emits both the `.xpi` (Firefox) and a `.zip` (Chrome Web Store).
- Auto-backups download from a data URL (service workers have no
  `URL.createObjectURL`).

## [1.3.4] - 2026-06-15

### Changed
- Net gain and resources-lost now include the repair cost of damaged ships
  (50% of build cost), not just destroyed ones. Surveys and pirate raids
  track damage per ship type for this.

## [1.3.3] - 2026-06-15

### Fixed
- Combat simulator rapid fire was dumping all of a unit's shots into one
  target, wasting most on overkill — rapid-fire swarms (e.g. interceptors)
  badly underperformed. Each shot now picks its own target and skips ships
  already lethally hit that round, validated against a third real battle.

## [1.3.2] - 2026-06-13

### Changed
- Published on addons.mozilla.org (listed channel). AMO now signs,
  distributes and auto-updates the addon; the short-lived self-hosted
  `update_url`/`updates.json` channel from 1.3.1 is removed.
- `build.py --sign` submits to the listed channel.

## [1.3.1] - 2026-06-13

### Added
- **Automatic backups** to `Downloads/NexusAccounting/`: weekly while
  scraping, and before every destructive operation — reset, import,
  schema-fallback wipe and version updates. Requires the new `downloads`
  permission.
- **Rebuild stats**: recomputes every aggregate losslessly from uncapped
  report archives (sharded by month so a scrape only rewrites the current
  month). The records cap now only bounds the UI tables.
- **Drift detection**: archive-derived sums are checked against stored
  totals after each scrape; mismatches surface a warning in the status bar.
- **Import validation**: backups are shape-checked before anything is
  replaced.
- Storage footer: archived report count, storage size, last backup date.
- Node test suite (`npm test`): combat-engine calibration regression tests
  and processor tests (dedupe, shards, migration, drift/rebuild).

### Changed
- Schema changes now migrate data in place (`MIGRATIONS` map); a wipe is the
  last resort and preserves the records cap, which only the user changes.
- Combat engine extracted to `engine.js`; dashboard split into `common.js`,
  `tabs/*.js` and an orchestrator; simulator split into core, intel and
  validation files.

## [1.3.0] - 2026-06-13

### Added
- **Mining tab**: deliveries, mining cycles, drill breakdowns, ambush ship
  losses (valued at build cost) and cargo stolen, with per-period chart.
- **Debris tab**: live debris fields snapshotted from `system-debris`,
  estimated collected amounts inferred from snapshot diffs, plus debris
  generated by your own pirate raids.
- **Expeditions tab**: expedition reports and wormhole runs merged — loot,
  losses, per-period chart (shape-tolerant parsing, endpoints unobserved yet).
- **Planet Finder tab**: full-galaxy map with region highlight; filters by
  arm, sector (single or range), planet type, min size, min moons and
  ownership; scans explored systems with a 24h cache; sortable results and
  hover tooltips on matches.
- Simulator: **Load my fleet** fills the attacker from your stationed ships.
- Simulator: **intel auto-fill** — defender fleet and turret/shield/EW levels
  load from spy or camp-scout reports; target resources shown with an
  estimated cargo requirement for ~50% loot.
- Simulator: **planetary defenses** — turret structure, always-regenerating
  shield generator and EW damage reduction (estimates); bombers keep their
  exact ×5 rapid fire vs defense buildings.
- Simulator: **engine validation** — replays recorded pirate raids and
  reports outcome accuracy and average loss error against real results.
- `build.py` builds the versioned xpi from the manifest.

### Changed
- Home planet is discovered via `/api/planets` and cached (no hardcoded id);
  recolonization self-heals on 404.
- Mining and Expeditions tabs honor the All time / Daily / Hourly view mode.
- Intel report retention raised to 200; spy, camp-scout, mining, expedition,
  wormhole and system-debris endpoints added to realtime interception.
- View mode and records cap controls hidden on tabs where they are
  meaningless (Planet Finder, Debris).

## [1.2.1] - 2026-06-10

### Added
- **Realtime updates**: the addon now intercepts the game's own API responses
  (survey reports, pirate reports, shipyard) via `webRequest.filterResponseData`
  and processes them immediately — the dashboard updates seconds after you open
  a report in game. The 15-minute scrape remains as fallback for when no game
  tab is open.
- **JSON export/import** on the dashboard: full backup of all aggregated data
  to a dated file, restore with confirmation. Protects history the game API no
  longer returns.
- Simulator: **research levels** (0–5) per side with exact in-game rates —
  weapon damage techs, hull techs, shield HP, and damage reduction
  (Shield Theory / Adaptive Shields / Advanced Shielding, stacks to 35%).
- Simulator: ship stat lines update live as research levels change.
- Simulator: average survivors shown next to each ship input after a run;
  auto-scroll to results.

### Changed
- Simulator targeting calibrated against real battle reports (partial
  focus-fire); default round cap raised to 10; options moved above the fleets.
- Dreadnought and Titan rapid-fire values are now exact (from in-game ship
  screens).
- "Resources collected" cards ordered Ore / Silicates / Hydrogen to match
  the resources-lost cards.
- Background page is persistent and requires the `webRequest` /
  `webRequestBlocking` permissions (needed for response interception).

### Fixed
- `package.json` license said MIT while the project is MPL-2.0.

## [1.2.0] - 2026-06-10

### Added
- **Combat simulator** (`simulator.html`, linked from the dashboard):
  Monte Carlo battle engine modeled on the official combat guide — round-based
  simultaneous fire, weapon-vs-armor matchups, rapid fire, plasma/ion shield
  burn, win/hold/mutual-destruction rates, expected losses and debris value.
  Debris rate (30% of destroyed ship cost) verified against real pirate
  reports.
- Ship catalog now stores combat stats (HP, shield, attack, weapon/armor type)
  for the simulator.

## [1.1.0] - 2026-06-10

### Added
- **Pirates tab**: aggregates pirate camp raids from
  `/api/fleet/pirate-reports` — loot collected, attacker ships destroyed and
  damaged (build-cost valuation of losses), pirates destroyed, outcome
  breakdown, debris fields generated, daily/hourly views and raid history
  table.

## [1.0.1] - 2026-06-10

### Fixed
- Skip uninvestigated anomalies and uncollected loot until fully resolved —
  reports are counted once, with their final loot.
- `ships_lost` counted array entries instead of summing quantities.
- Pagination buttons (CSP-safe event listeners instead of inline `onclick`).

## [1.0.0] - 2026-06-09

### Added
- Initial release: tracks Nexus Legacy survey reports — resources collected
  (ore, silicates, hydrogen), missions, ships lost with build-cost valuation,
  event type breakdown, daily/hourly charts, report history with configurable
  records cap, 15-minute background scrape with manual "Scrape Now".
