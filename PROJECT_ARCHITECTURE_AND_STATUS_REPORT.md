# FloodForge (`chennai-flood-ops`) — Technical Architecture & Verified Status Report

> **Audit Date:** 16 Dec 2026 (23:45 IST)  
> **Problem Statement:** SIH 2026 (`SIH26085`) — Urban Flood Nowcasting System (Drainage & Rainfall Coupling)  
> **Codebase Audited:** `d:\elevation tracker`  
> **Verification Baseline:** Direct inspection of Python backend, frontend templates/ES modules, JSON stores, live `uvicorn` runtime (`PID 77476`, port `8000`), and `pytest tests/test_e2e_objectives.py -v` (**8 passed in 16.22s**).

---

## 1. Executive Summary & Real Implementation Audit

**FloodForge** is a 100% software-first, zero-IoT-hardware urban flood nowcasting and emergency routing platform piloted on Chennai. It couples live multi-point atmospheric telemetry (Open-Meteo 6×6 spatial grid + pressure-level steering winds, ISRO MOSDAC INSAT-3DR/3DS AMV/IR1 interface, and RMC Chennai / IMD bulletins) with digital elevation models (DEM) and Greater Chennai Corporation (GCC) drainage asset inventories (**74,425 road corridors**, **223,275 base manholes + 2 custom inlets**, and **1,224 healthcare facilities**) inside a memory-compact Python/FastAPI backend.

### Feature Verification Matrix

| # | Capability / Subsystem | Implementation Status | Verified Evidence & Audit Notes |
|---|---|---|---|
| 1 | **Live Meteorological Ingestion** (Open-Meteo 6×6 Spatial Grid, MOSDAC INSAT-3DR/3DS, IMD Chennai, Clear-Sky Handling) | **`[VERIFIED & WORKING]`** *(MOSDAC live granules depend on external credentials; RainViewer active only during rain)* | `OpenMeteoClient.fetch_spatial_grid` queries 36 points in one batch HTTP call (`TTL = 600s`) with `fetched_at_ist` and `data_source`. `MosdacClient` parses real HDF5/NetCDF via `h5py`/`xarray` when `MOSDAC_USERNAME`/`MOSDAC_PASSWORD` are set and returns empty `cells=[]` when unavailable—zero fake ocean clouds. `NowcastFusionEngine` returns `cloud_cells: []` and `"Clear Sky"` when `cloud_cover < 15%` and `precip == 0`. `IMDChennaiClient` scrapes RMC Chennai PDF/station tables with 15-min TTL cache and automatic fallback (`< 200 ms`). |
| 2 | **Vectorized Drainage-Hydraulic Coupling Engine** (`NumPy` runoff & surcharge across 74,425 corridors) | **`[VERIFIED & WORKING]`** | `HydraulicsIndex` (`hydraulics.py`) stores `float32` typed arrays (`_np_runoff`, `_np_drain_bases`, `_np_pooling_mults`) and a `cKDTree` over all 74,425 road midpoints. `update_choked_roads` flags roads within `220 m` of blocked manholes; `compute_depths` computes vectorized `cm` surface water depth on CPU in ~365–813 ms. |
| 3 | **Spatial Indexing** (`SciPy cKDTree` 2 km geofencing for 223k+ manholes & 1,224 healthcare facilities) | **`[VERIFIED & WORKING]`** | `SpatialAssetIndex` (`engine/spatial_index.py`) indexes `223,275` manholes + custom/removed overrides and `1,224` healthcare facilities. Enforces a 48-sector land-only Chennai service boundary (`is_in_service_area`), caps returned manholes (default `800`) while guaranteeing **all** blocked manholes in radius are included, and executes `query_nearby_assets` in ~14–34 ms. |
| 4 | **Elevation-Aware A* Safe Evacuation & Hospital Routing** | **`[VERIFIED & WORKING]`** | `FloodRouter` (`router.py`) builds a compact CSR graph (`269,536` nodes, `303,812` undirected edges) bridging small disconnected subgraphs (`< 500 m`). `find_safe_path` runs both shortest-distance and flood-penalized A* using vehicle-specific thresholds (`passenger_car`, `ambulance`, `rescue_truck`) plus user-avoided street FIDs/points, returning route geometry, depth, and ambulance latency saved in ~32–93 ms. |
| 5 | **Interactive Citizen Map & Civic Light UI/UX** (Driver.js tour, continuous Canvas clouds, zoom fade, Re-center, logo) | **`[VERIFIED & WORKING]`** | `static/index.html` + `style.css` implement a crisp Civic Light palette (`#FFFFFF`, `#1D4ED8`, `#047857`, `#B45309`, `#B91C1C`) with dark-charcoal theme support, `36×36` `/img/floodforge-logo.png`, bottom-right `RelocateControl` above zoom controls, `Real Map` / `Satellite` / `Street View`, `tourController.js` (Driver.js 1.3.1 7-step tour), and `cloudCanvasLayer.js` (offscreen bilinear metaball field, `156543.03392` `metersPerPixel` projection, zoom `13.5–15.5` descent fade, hover telemetry + IST timestamp). |
| 6 | **Anti-Fraud Crowdsourcing & Field Verification** (`<= 50 m` GPS geofence + live camera for Citizen & Admin "After-Fix") | **`[VERIFIED & WORKING]`** | Static `<input type="file">` removed from `index.html` and `admin.html`. `cameraProof.js` drives rear `getUserMedia` (camera-only `capture="environment"` fallback on error) and stamps JPEG watermarks (`Timestamp IST • Lat/Lon • MH ID • Distance`). `app.py` (`_validate_geofence_50m`) rejects gallery mode and `> 50 m` Haversine distances (`HTTP 400`) unless `demo_override=True`. Admin **Mark Cleared** opens `#admin-resolve-modal` showing side-by-side Before/After photos and `Verified Field Resolutions` audits. |
| 7 | **Verified Citizen Login, Civic Credits Wallet & 2 km Reward Store** (`/api/rewards`, `/api/rewards/store`, `/api/rewards/redeem`) | **`[VERIFIED & WORKING]`** *(Simulated 4-digit OTP)* | Maps/routing stay open without login; login gates only reporting & redemption. Header pill (`Sign In to Earn` $\leftrightarrow$ `✓ Arjun K. • 100 Credits`) opens `#citizen-auth-modal` (manual OTP or 1-Tap Demo login as `Arjun K.`). `RewardsStore` (`services/rewards_store.py`, `data/civic_rewards.json`) seeds 5 T. Nagar/Central Chennai partners (`50–100` Credits), tracks `+50` Pending $\rightarrow$ Credited upon Admin verify/resolve, and supports single-use `FF-XXXX-2026` coupon redemption + `POST /api/rewards/use-voucher` (`409` on double use). |
| 8 | **Municipal Command Center (`Admin Panel`), Storm/Silt Sliders & 0–180m Drainage Coupling Chart** | **`[VERIFIED & WORKING]`** | `static/admin.html` + `admin.js` provide viewport manhole clustering (`/api/manholes/viewport`), Rainfall/Duration/Drain-Capacity simulation sliders, interactive 0–180m Canvas `Drainage Coupling Curve`, `Next Critical Alert` fly-to, reporter name + `+50 Civic Credits on Verify` triage badges, before/after resolution audits, and A* emergency dispatch routing. |
| 9 | **Multi-City Full GIS Switch (`Chennai` vs `Indore`)** | **`[PARTIAL / NEEDS WIRING]`** | Selecting `Indore` in `#select-city` switches `/api/nowcast` weather & cloud advection to `(22.7196, 75.8577)`, but roads, hospitals, manholes, and service geofence remain hardcoded to Chennai GeoJSON files. |
| 10 | **Ward / Marking GIS Editor Backend Cleanup** | **`[PARTIAL / NEEDS WIRING]`** | UI polygon drawing tools were cleanly removed from `admin.html`/`admin.js`, yet `app.py` (lines 714–924), `services/admin_gis_store.py`, and `services/road_ward_index.py` still mount unused ward/marking CRUD routes and load ward spatial indices at startup. |

---

## 2. Complete Repository & File-by-File Map

### Core Backend & Engines
- **`app.py`** (`32,229` bytes): FastAPI application orchestrating startup geo-data loading (`HydraulicsIndex`, `RoadSpatialIndex`, `FloodRouter`, `ManholeManager`, `SpatialAssetIndex`, `NowcastOrchestrator`, `AdminGisStore`, `RewardsStore`), pre-compressing the gzip roads cache, exposing 36 HTTP API routes + static file serving, and configuring `PORT` (`8000` default locally, `8080` in Docker).
- **`hydraulics.py`** (`6,191` bytes): Rate-balance stormwater runoff & drainage surcharge physics engine (`calculate_road_depth`, `HydraulicsIndex`) using `NumPy` `float32` buffers and a `cKDTree` for 220 m choked-manhole coupling.
- **`router.py`** (`20,431` bytes): Memory-compact CSR typed-array road network (`FloodRouter`, replacing NetworkX dicts) supporting component bridging, vectorized road flood penalties, vehicle depth thresholds, and dual-pass A* routing (`normal_route` vs `safe_route`).
- **`drainage_manager.py`** (`29,857` bytes): Manages `223,275` synthetic/municipal manhole positions stored in `array('d'/'f'/'I')` spatial grid buckets, custom/removed overrides (`manhole_overrides.json`), incident persistence (`manhole_incidents.json`), proof JPEG saving (`static/uploads/proofs/`), and resolved audit history.
- **`engine/spatial_index.py`** (`21,839` bytes): Builds `cKDTree` spatial indices over manholes and `1,224` healthcare facilities (`SpatialAssetIndex`), generates the 48-sector land-only Chennai service geofence (`is_in_service_area`), serves `< 35 ms` 2 km radius queries (`query_nearby_assets`), and computes 500 m A* route corridor buffers (`query_route_corridor`).
- **`engine/nowcast_fusion.py`** (`19,729` bytes): Correlates satellite/spatial-grid clouds with `850 hPa`/`500 hPa` steering winds (`correlate_steering_wind`), applies time-decayed vector blending (`compute_time_decay_weights`), projects cloud positions via Lagrangian advection from `+15m` to `+180m`, and emits `cloud_cells: []` on clear skies.

### Ingestion, GIS & Rewards Services (`services/`)
- **`services/open_meteo_client.py`** (`19,484` bytes): Asynchronous `httpx` client fetching single-point 15-minute steering telemetry plus 36-point (`6×6`) multi-coordinate spatial cloud/wind grids (`TTL = 600s` cache), IST fetch timestamps, and optional RainViewer radar metadata checks when rain > 0.
- **`services/mosdac_client.py`** (`15,620` bytes): Async wrapper for ISRO MOSDAC `INSAT-3DR` / `INSAT-3DS` AMV & IR1 Level-2 granules (`h5py` & `xarray` NetCDF parsing with bounding-box filtering); returns an empty cell list (`cells=[]`) rather than fake ocean cells when credentials/granules are unavailable.
- **`services/imd_chennai_client.py`** (`9,391` bytes): Async 15-minute cached scraper/parser (`pypdf`, `BeautifulSoup`) for RMC Chennai 3-hour `nowcast.pdf`, Nungambakkam/Meenambakkam station tables, and `api.imd.gov.in` (`IMD_API_KEY` optional), producing `runoff_multiplier` and `warning_floor_mm_hr`.
- **`services/nowcast_orchestrator.py`** (`4,557` bytes): Runs Open-Meteo, MOSDAC, and regional IMD ingestion concurrently with a shared module-level SSL context (`_SHARED_SSL_CONTEXT`), applies IMD calibration to forecast rainfall curves, and caches fused responses (`60s` orchestrator TTL).
- **`services/rewards_store.py`** (`18,311` bytes): Thread-safe JSON persistence for Verified Citizen profiles, `+50 Civic Credits` pending/credited activity ledger, 5 seeded Chennai partner shops (`2 km` filter), and single-use `FF-XXXX-2026` coupon issuance & redemption (`ACTIVE` $\rightarrow$ `USED`).
- **`services/admin_gis_store.py`** (`13,751` bytes): JSON CRUD store for custom wards & map markings (`admin_gis_data.json`), currently retained for backward API compatibility.
- **`services/road_ward_index.py`** (`7,389` bytes): Compact midpoint spatial index (`RoadSpatialIndex`) providing `nearest_road` names and polygon road aggregation for wards.

### Frontend Portals (`static/`)
- **`static/index.html`** (`20,759` bytes) & **`static/style.css`** (`38,245` bytes): Citizen Safe Map template and Civic Light/Charcoal stylesheet featuring header status pill, `Sign In to Earn` / Credits pill, collapsible left route/hospital sidebar, floating Layers popover, Street View modal, Citizen Sign-In modal, Tabbed Civic Wallet & Store modal, live camera Report modal, and bottom forecast dock.
- **`static/js/app.js`** (`9,117` bytes): Citizen portal bootstrapper wiring `RoleManager`, `MapController`, `TimelineController`, `RoutingController`, `TelemetryDrawer`, `TourController`, debounced simulation recalculation, clear-sky header status text, and Google Street View embed modal.
- **`static/js/mapController.js`** (`39,147` bytes): Leaflet Canvas map manager (`Google Maps` `roadmap` & `hybrid` tiles, Street View coverage layer), `RelocateControl` + zoom controls, 48-point Chennai geofence boundary, keyboard/arrow test walk, `2 km` radius fetching (`/api/nearby-assets`), clustered/street-zoomed manholes, and debounced `/api/simulate` rendering.
- **`static/js/cloudCanvasLayer.js`** (`22,924` bytes): Custom `L.Layer` rasterizing 36-point spatial cloud decks into an offscreen field buffer (`_fieldCanvas`) with bilinear smoothing, Web Mercator geographic scaling (`156543.03392`), zoom `13.5–15.5` atmospheric descent fade, wind streamline wisps, hover telemetry tooltip, and live IST source HUD pill.
- **`static/js/routingController.js`** (`13,422` bytes): Citizen Safe Routing controller supporting Nominatim autocomplete, map click-to-pick Origin/Destination, nearest clear hospital quick-routing, avoided-street management, and `Flood-Safe` vs `Regular Shortest` polyline comparison.
- **`static/js/timelineController.js`** (`4,814` bytes): Drives the Citizen `Right Now` to `In 3 hrs` forecast scrubber, playback timer, city weather preset switch, and syncs horizon state into `FloodForgeCloudLayer`.
- **`static/js/telemetryDrawer.js`** (`36,610` bytes): Handles plain-language street inspection cards, `2 km` Nearby Hospitals cards, Verified Citizen authentication gate (`localStorage.floodforge_citizen_session`), 50 m geofence + live camera drain reporting, and the 2-tab Civic Credits Wallet & Store (`2 km Reward Store` and `My Vouchers & Activity`).
- **`static/js/cameraProof.js`** (`4,507` bytes): Shared UMD helper (`window.FloodForgeCameraProof`) for both portals providing `haversineMeters`, `formatIstTimestamp`, `startLiveCamera` (`getUserMedia` + JS-only `capture="environment"` fallback), and `stampWatermark`.
- **`static/js/roleManager.js`** (`921` bytes): Citizen light/dark theme toggle (`localStorage.ff_citizen_theme`).
- **`static/js/tourController.js`** (`13,354` bytes): Driver.js (`v1.3.1` CDN) 7-step interactive walkthrough for both Citizen Map and Municipal Admin portals, auto-launching once (`floodforge_tour_completed`) or on `? Tour` click.
- **`static/admin.html`** (`17,262` bytes), **`static/admin.css`** (`32,402` bytes), & **`static/admin.js`** (`62,797` bytes): Municipal Command Center featuring viewport manhole streaming, Rainfall/Duration/Drain-Silt simulation sliders, `0–180m Drainage Coupling Curve` Canvas chart, `Next Critical Alert` jump, Citizen Alerts triage feed (with photo evidence & `+50 Civic Credits on Verify` cue), **Field Resolution Proof** Before/After modal with 50 m geofence (`#admin-resolve-modal`), resolved audit history, and multi-profile emergency dispatch router.

### Data, Legacy Scripts & Tests
- **Active Datasets & State Stores:** `chennai_roads_elevated.geojson` (`39.6 MB`), `cache/roads_elevated.geojson.gz` (`3.15 MB`), `chennai_hospitals.geojson` (`220.6 KB`), `manhole_incidents.json` (`463.4 KB`), `manhole_overrides.json` (`504` bytes), `data/civic_rewards.json` (`2,432` bytes), `static/img/floodforge-logo.png` (`1.45 MB`).
- **Tests:** `tests/test_e2e_objectives.py` (`30,271` bytes, 8 pytest tests + latency report), `tests/verify_nowcast.py` (`8,040` bytes), `tests/verify_spatial_assets.py` (`4,108` bytes).
- **Offline Data Prep Archive (`legacy_scripts_and_data/`):** Contains historical preprocessing scripts (`enrich_roads.py`, `setup_full_chennai.py`, `download_hospitals.py`, `tracker.py`, etc.) and raw PBF (`557 MB`), properly excluded from Docker builds via [`.dockerignore`](file:///d:/elevation%20tracker/.dockerignore).

---

## 3. End-to-End System Architecture & Data Flow

```mermaid
flowchart TB
    subgraph External["External Live & Static Data Sources"]
        OM["Open-Meteo API<br/>(15-min Wind + 6x6 Spatial Grid)"]
        MOS["ISRO MOSDAC API<br/>(INSAT-3DR/3DS AMV HDF5/NetCDF)"]
        IMD["RMC Chennai / IMD<br/>(nowcast.pdf + Station Table + API)"]
        GEO["Chennai GeoJSONs<br/>(74,425 Roads DEM + 1,224 Hospitals)"]
    end

    subgraph Backend["FastAPI Backend (app.py)"]
        NO["NowcastOrchestrator<br/>& NowcastFusionEngine"]
        HY["HydraulicsIndex<br/>(NumPy float32 + Road KDTree)"]
        FR["FloodRouter<br/>(CSR Graph 269k Nodes + Dual A*)"]
        SI["SpatialAssetIndex<br/>(cKDTree 223k Manholes + Geofence)"]
        MM["ManholeManager<br/>(Incidents + Proof JPEGs)"]
        RS["RewardsStore<br/>(+50 Credits Ledger + 2km Store)"]
    end

    subgraph Frontend["Dual Web Portals (Leaflet + HTML5 Canvas)"]
        CIT["Citizen Safe Map (/index.html)<br/>2km Zone, A* Routes, Auth/Camera, Wallet"]
        ADM["Municipal Command (/admin)<br/>Viewport Manholes, Sliders, Chart, Triage"]
        CC["FloodForgeCloudLayer<br/>(Bilinear Metaball Cloud Deck)"]
    end

    OM & MOS & IMD --> NO
    GEO --> HY & FR & SI & MM
    NO -->|"/api/nowcast"| CIT & ADM & CC
    MM <-->|"choked coords"| HY
    HY -->|"road_depths"| FR & SI
    SI -->|"/api/nearby-assets & /api/service-area"| CIT
    FR -->|"/api/route"| CIT & ADM
    HY -->|"/api/simulate"| CIT & ADM
    MM <-->|"/api/manhole/report, verify, resolve"| CIT & ADM
    RS <-->|"/api/citizen/session, /api/rewards/*"| CIT & ADM
```

### Flow A — Live Nowcast & Organic Cloud Layer (`0m` to `+180m`)
1. Browser loads `/` (`app.js`) or `/admin` (`admin.js`) $\rightarrow$ `TimelineController.init()` calls `GET /api/nowcast?lat=...&lon=...`.
2. `NowcastOrchestrator.get_nowcast()` executes `OpenMeteoClient.fetch_steering_winds(..., include_spatial_grid=True)`, `MosdacClient.fetch_cloud_motion(...)`, and `IMDChennaiClient.fetch_all(...)` concurrently via a shared `httpx.AsyncClient`.
3. `NowcastFusionEngine.fuse_and_advect()` filters the 36-point spatial grid to active points (`cloud_cover >= 15%` or `precip > 0`), blends wind vectors, advects cells forward at `15..180` min, and scales rainfall by `imd_runoff_multiplier` (returning `cloud_cells: []` and `"Clear Sky"` if clear).
4. Frontend passes payload to `FloodForgeCloudLayer.setNowcastData()` & `setHorizonMinutes()`, rendering bilinear smoothed metaball cloud decks (`0` clouds if `cloud_cells` is empty), while `recalculateSimulation()` calls `POST /api/simulate` (`sparse: true`) to color roads (`#047857` / `#D97706` / `#DC2626`).

### Flow B — 2 km Geofence & A* Safe Routing
1. `MapController` loads `/api/service-area` (48-sector land boundary) and sets the user pin (`13.0418, 80.2341` default or Geolocation).
2. Debounced `fetchNearbyAssets()` calls `GET /api/nearby-assets?lat=...&lon=...&radius_m=2000`. `SpatialAssetIndex.query_nearby_assets()` queries both `cKDTree` indices (`_h_tree`, `_mh_tree`), computes exact Haversine distances, evaluates hospital road flood access (`Clear`/`Caution`/`Blocked`), and returns `< 800` local manholes + all blocked manholes within `2 km`.
3. User clicks **Find Safest Route** or a hospital **Go** button $\rightarrow$ `RoutingController.requestSafeRoute()` calls `POST /api/route`.
4. `app.get_safe_route()` checks geofence bounds, syncs simulation depths, applies `avoid_fids`/`avoid_points`, calls `FloodRouter.find_safe_path()` (running unweighted shortest A* and flood-penalized A*), attaches 500 m `corridor_assets`, and renders solid `#1D4ED8` Safe vs dashed `#B91C1C` Regular polylines on Leaflet Canvas.

### Flow C — On-Site Crowdsourcing & Hydraulic Recalibration
1. Visitor clicks **+ Report Flooding or Blocked Drain** $\rightarrow$ `TelemetryDrawer.openReportModal()` checks `this.citizenSession`. If logged out, `#citizen-auth-modal` prompts Name + Mobile + OTP (or **1-Tap Demo Login (Arjun K.)**), calling `POST /api/citizen/session` and persisting `floodforge_citizen_session`.
2. Modal starts rear live camera via `FloodForgeCameraProof.startLiveCamera()`, calculates Haversine distance (`haversineMeters`) to the nearest/selected manhole, and locks Capture/Submit unless `distance_m <= 50` (or `#chk-citizen-demo-gps` is toggled).
3. Capturing stamps the watermark JPEG (`stampWatermark`) and submits `POST /api/manhole/report`. `app.py` verifies `citizen_id` & `citizen_name` (`401` if missing) and `_validate_geofence_50m` (`400` if gallery or `> 50 m` without override).
4. `ManholeManager.report_blockage()` persists the incident & proof JPEG, `RewardsStore.record_report_credits()` logs `+50 Civic Credits (PENDING)` (or `CREDITED` on `demo_override=True`), and `_sync_choked_manholes_and_recalibrate()` updates `HydraulicsIndex.choked_roads` (`220 m` radius) + recalculates `router._road_depths` for immediate A* detouring.

### Flow D — Municipal Proof-of-Resolution & 2 km Credits Store
1. Admin opens `/admin`, views incoming alerts in `#list-citizen-reports` (showing `👤 <citizen_name> · Verified Citizen` and `🪙 +50 Civic Credits on Verify`), and clicks **Verify & Recalibrate** (`POST /api/admin/manholes/{id}/verify`) or **Mark Cleared** (`openAdminResolveModal`).
2. `openAdminResolveModal` fetches `GET /api/manholes/{id}` to show the citizen's **Before** photo alongside live **After** camera capture, enforces `<= 50 m` GPS proximity (or `#chk-adm-demo-gps`), and posts `POST /api/manhole/resolve`.
3. `app.py` saves the **After** proof JPEG, restores drainage capacity via `_sync_choked_manholes_and_recalibrate()`, and `RewardsStore.award_credits_for_manhole()` moves `+50` credits from `pending_credits` to `available_credits`.
4. Citizen opens the header pill (`✓ Arjun K. • 100 Credits`) $\rightarrow$ `GET /api/rewards/store` loads local 2 km shops $\rightarrow$ clicking **Redeem for X Credits** (`POST /api/rewards/redeem`) deducts credits and issues a named active coupon (`FF-XXXX-2026`), which can be tapped to reveal and marked `USED` via `POST /api/rewards/use-voucher` (`409` on double use).

---

## 4. Complete API Endpoint Reference Table

All 36 FastAPI routes registered in `app.py` were cross-checked against all `fetch(...)` calls across `static/admin.js` and `static/js/*.js`. **Zero active frontend `fetch()` calls hit a missing or `404` route.**

| Method | Path | Query / Body Parameters | Response Schema (Key Fields) | Frontend Caller(s) |
|---|---|---|---|---|
| `GET` | `/api/roads` | — | Streamed GeoJSON (`gzip` cached `3.15 MB`) of 74,425 corridors | `mapController.js`, `admin.js` |
| `GET` | `/api/hospitals` | — | GeoJSON of 1,224 Chennai healthcare nodes | `mapController.js`, `admin.js` |
| `GET` | `/api/nowcast` | `lat?`, `lon?` | `data_source`, `fetched_at_ist`, `cloud_cover_pct`, `fused_vector`, `sources`, `summary`, `cloud_cells`, `active_cells`, `trajectory`, `imd_chennai` | `timelineController.js`, `admin.js` |
| `GET` | `/api/live-weather` | `lat?`, `lon?` | Legacy adapter (`status`, `temp`, `rain_mm`, `wind_speed`, `imd_warning_level`) | *(External / Legacy compat)* |
| `POST` | `/api/simulate` | `SimRequest` (`rain_intensity`, `duration_min`, `drain_factor`, `use_nowcast`, `horizon_min`, `sparse`, `lat`, `lon`) | `{ depths: { fid: cm }, sparse?, nowcast? }` | `mapController.js`, `admin.js` (`admin.js` computes client-side via `recalculateAdminSimulation`; `mapController` calls `/api/simulate`) |
| `POST` | `/api/route` | `RouteRequest` (`start_lat/lon`, `end_lat/lon`, `rain_intensity`, `duration_min`, `drain_factor`, `use_nowcast`, `horizon_min`, `vehicle_profile`, `avoid_road_ids`, `avoid_points`) | `status`, `ambulance_latency_saved_min`, `normal_route`, `safe_route`, `corridor_assets` | `routingController.js`, `admin.js` |
| `GET` | `/api/service-area` | — | `{ city, polygon, bounds }` (48-sector land boundary) | `mapController.js` |
| `GET` | `/api/nearby-assets` | `lat`, `lon`, `radius_m=2000`, `limit=800` | `{ center, radius_m, in_service_area, query_ms, manholes, hospitals, counts }` | `mapController.js`, `telemetryDrawer.js` |
| `GET` | `/api/manholes/viewport` | `min_lat`, `min_lon`, `max_lat`, `max_lon`, `zoom`, `limit` | `{ mode: "clusters"|"points", clusters?, manholes?, blocked? }` | `mapController.js`, `admin.js` |
| `GET` | `/api/manholes/{mh_id}` | Path: `mh_id` | Detailed manhole JSON (`before_photo_url`, `before_meta`, `status`, etc.) | `admin.js` |
| `GET` | `/api/manholes` | — | Full city GeoJSON (`ManholeManager.get_manholes_geojson`) | *(External / Debug)* |
| `GET` | `/api/road-depth` | `lat`, `lon` | `{ road_idx, name, depth_cm, choked }` | *(Verified in pytest)* |
| `POST` | `/api/manhole/report` | `ReportRequest` (`id`, `notes`, `citizen_id`, `citizen_name`, `reporter_lat/lon`, `distance_m`, `capture_mode`, `demo_override`, `proof_image_base64`) | `status`, `before_photo_url`, `credits_awarded`, `credits_status`, `available_credits`, `pending_credits`, `affected_roads` (`401`/`400` on gates) | `telemetryDrawer.js` |
| `POST` | `/api/manhole/verify` | `VerifyManholeRequest` (`id`) | `status`, `verified`, `affected_roads`, `awarded_credits` | *(Verified in pytest)* |
| `POST` | `/api/manhole/resolve` | `ResolveRequest` (`id`, `notes`, `proof_image_base64`, `reporter_lat/lon`, `distance_m`, `capture_mode`, `demo_override`) | `status`, `before_photo_url`, `after_photo_url`, `affected_roads`, `awarded_credits` (`400` on `>50m`) | `admin.js` |
| `POST` | `/api/citizen/session` | `CitizenSessionRequest` (`citizen_id?`, `citizen_name`, `mobile`, `otp_code`) | `{ status, citizen }` | `telemetryDrawer.js` |
| `GET` | `/api/rewards/store` | `lat?`, `lon?`, `citizen_id`, `citizen_name` | `{ status, citizen, available_credits, pending_credits, partners, nearby_partners, vouchers, ledger }` | `telemetryDrawer.js` |
| `GET` | `/api/rewards` | `lat?`, `lon?`, `citizen_id`, `citizen_name` | Alias of `/api/rewards/store` returning identical payload | *(Verified live `200 OK` + pytest)* |
| `POST` | `/api/rewards/redeem` | `RedeemStoreRequest` (`citizen_id`, `citizen_name`, `partner_id`, `lat`, `lon`) | `{ status, message, voucher, citizen }` (`400` insufficient credits, `401` unauth) | `telemetryDrawer.js` |
| `POST` | `/api/rewards/use-voucher` | `UseVoucherRequest` (`voucher_code`, `citizen_id?`) | `{ status, message, voucher }` (`409` already used) | `telemetryDrawer.js` |
| `GET` | `/admin` | — | Serves `static/admin.html` | Top bar link (`index.html`) |
| `GET` | `/api/admin/overview` | — | `{ roads_count, manholes, wards, markings, categories }` | `mapController.js`, `admin.js` |
| `POST` | `/api/admin/manholes/{mh_id}/verify` | Path: `mh_id` | Same as `/api/manhole/verify` (`awarded_credits` included) | `admin.js` |
| `POST/PATCH/DELETE` | `/api/admin/manholes*` | `ManholeCreateRequest`, `ManholeUpdateRequest`, `/restore` | Custom manhole CRUD & restoration | *(Legacy Admin CRUD; unused by current UI)* |
| `GET/POST/PUT/DELETE` | `/api/wards`, `/api/markings`, `/api/admin/wards*`, `/api/admin/markings*`, `/api/admin/*-geojson` | Ward/Marking/GeoJSON models | Ward polygon & custom marking persistence (`admin_gis_store.py`) | *(Legacy GIS Editor routes; unused by UI)* |

*(Note: Nominatim geocoding requests in `routingController.js` and `admin.js` call external `https://nominatim.openstreetmap.org/search` directly from the browser.)*

---

## 5. Performance Benchmarks & Deployment Readiness

### Live Process Footprint & Verified Latencies
- **Memory Usage (`python app.py`, PID `77476`, observed via `Get-Process`):**
  - **Working Set (Physical RSS): `412.1 MB`** (meets `< 500 MB` target cleanly thanks to `array('f'/'d'/'I')` compact CSR storage and releasing the `170+ MB` parsed roads dict right after index construction).
  - **Private Commit (`PrivateMemorySize64`): `1,897.2 MB`** (Windows virtual commit reserved by NumPy/SciPy/OpenBLAS + heaps).
- **Latest `pytest tests/test_e2e_objectives.py -v -s` Results (Run after final edits):**
  - **8 / 8 Passed in 16.22s** (`test_drainage_rainfall_coupling`, `test_nowcast_timeline_and_fallback`, `test_astar_dynamic_flood_rerouting`, `test_manhole_report_recalibration`, `test_citizen_2km_radius_filtering`, `test_50m_geofence_and_live_camera_proof`, `test_civic_rewards_2km_unlock_and_redeem`, `test_frontend_routes_and_ui_contracts`).
  - **Observed Latency Benchmarks (prior benchmark run with `-s` output on same codebase):**
    - `Nowcast Fusion + IMD Fallback`: `p50 = 1.02 ms` (`< 200 ms` requirement met)
    - `Spatial 2km Radius Query (/api/nearby-assets)`: `p50 = 14.64–33.44 ms` (`< 250 KB` payload)
    - `74k-Road Hydraulic Simulation (/api/simulate)`: `p50 = 365.66–813.79 ms`
    - `A* Safe Rerouting (/api/route)`: `p50 = 32.48–75.07 ms` (`< 150 ms` requirement met)

### Container & CI/CD Readiness
- **`Dockerfile` (`[VERIFIED & READY]`):** Uses `python:3.11-slim`, installs `git` + `requirements.txt`, copies workspace, pins `OPENBLAS_NUM_THREADS=1` and `OMP_NUM_THREADS=1`, exposes `8080`, and starts `uvicorn app:app --host 0.0.0.0 --port ${PORT}`.
- **Azure Container Apps Workflow (`.github/workflows/floodforge-app-AutoDeployTrigger-9cbecfc6-c1c9-44eb-8e3a-1bcd392b96c3.yml`):** Triggers on push to `main` or manual dispatch, checks out with `lfs: true` (for >37 MB GeoJSON datasets), logs into Azure, and deploys to `floodforge-app` (`floodforge.azurecr.io`, resource group `floodforge-rg`).
- **`render.yaml`:** Alternative Render deployment blueprint (`uvicorn app:app --host 0.0.0.0 --port $PORT`, Python 3.12).

---

## 6. Honest Gaps, Edge Cases & Remaining Fixes

1. **Duplicate & Conflicting GitHub Actions Workflow ([`.github/workflows/deploy.yml`](file:///d:/elevation%20tracker/.github/workflows/deploy.yml#L30-L38)):** Attempts to deploy `static/` as a static GitHub Pages site on every push to `main`, where `/api/*` endpoints would `404` alongside the live Azure Container Apps workflow.
2. **Legacy GIS Editor Backend Routes & Indices Retained (`app.py` lines 714–924, [`services/admin_gis_store.py`](file:///d:/elevation%20tracker/services/admin_gis_store.py), [`services/road_ward_index.py`](file:///d:/elevation%20tracker/services/road_ward_index.py)):** Ward polygon drawing and custom pin editors were removed from the Admin UI, but these routes and startup indices still run and return unused `wards`/`markings`/`categories` keys inside `/api/admin/overview` (`app.py` line 732).
3. **Simulated Citizen OTP (`static/js/telemetryDrawer.js`):** `#auth-otp` validates any 4 digits (`/^\d{4}$/`) client-side via `POST /api/citizen/session` without SMS/DigiLocker backend verification—ideal for live demos, needs real SMS OTP for production hardening.
4. **Indore Multi-City Partial Support ([`static/index.html`](file:///d:/elevation%20tracker/static/index.html#L40-L43), [`static/js/timelineController.js`](file:///d:/elevation%20tracker/static/js/timelineController.js#L14-L51)):** Selecting `Indore` switches `/api/nowcast` weather and cloud advection cleanly, but road corridors, hospitals, manholes, and routing geofence remain Chennai-only (`chennai_roads_elevated.geojson`).
5. **Client-Side Simulation vs Server `/api/simulate` Divergence in Admin Mode (`static/admin.js` vs `static/js/mapController.js`):** In Citizen view (`mapController.js`), `/api/simulate` is called on the server, whereas `admin.js` computes visual road colors client-side and only syncs simulation params on `/api/route`.
6. **File Extension Mismatch in `_save_proof_image` ([`drainage_manager.py`](file:///d:/elevation%20tracker/drainage_manager.py#L449-L462)):** Saves decoded base64 image bytes unconditionally with a `.jpg` filename even when an upstream client/test sends PNG base64 bytes (`data:image/png;base64,...`).
7. **Historical Large Embedded Image in `manhole_incidents.json`:** Entry `GCC-MH-141235` (`14 Sep 2026`) still carries a `~454 KB` inline base64 PNG string directly inside `manhole_incidents.json`, unlike newer uploads stored under `static/uploads/proofs/`.
8. **Config & Test Script Polish:**
   - [`requirements.txt`](file:///d:/elevation%20tracker/requirements.txt#L16-L18) lists `httpx`, `beautifulsoup4`, and `pypdf` twice.
   - [`.env.example`](file:///d:/elevation%20tracker/.env.example) omits `IMD_API_KEY` (read by [`services/imd_chennai_client.py`](file:///d:/elevation%20tracker/services/imd_chennai_client.py#L147)).
   - [`tests/verify_nowcast.py`](file:///d:/elevation%20tracker/tests/verify_nowcast.py) and [`tests/verify_spatial_assets.py`](file:///d:/elevation%20tracker/tests/verify_spatial_assets.py) are standalone scripts (not executed in the latest `pytest` run; `verify_nowcast.py` still tests legacy `_build_simulated_hdf5` directly).
   - *(Confirmed clean: [`.dockerignore`](file:///d:/elevation%20tracker/.dockerignore) properly excludes `legacy_scripts_and_data/`, `cache/`, `screenshots/`, `.git/`, and `.venv/` from container image builds.)*

---

## 7. Team & SIH 2026 Presentation Cheat Sheet

| Team Track | Owned Files / Modules | Core Technical Talking Points for Judges |
|---|---|---|
| **1. Atmospheric & Nowcasting Engineer** | `services/open_meteo_client.py`, `services/mosdac_client.py`, `services/imd_chennai_client.py`, `services/nowcast_orchestrator.py`, `engine/nowcast_fusion.py` | *"Instead of hardcoding mock storm clouds, we ingest a live 36-point (`6×6`) spatial grid from Open-Meteo in one batch call, fuse pressure-level steering winds (`850 hPa` / `500 hPa`) with ISRO INSAT AMV (`h5py`/`xarray`), calibrate runoff against official RMC Chennai bulletins, and return zero phantom clouds on clear skies with sub-200 ms timeout fallback."* |
| **2. Hydraulics & A* Routing Engineer** | `hydraulics.py`, `router.py`, `engine/spatial_index.py`, `services/road_ward_index.py` | *"We replaced a ~258 MB NetworkX graph with typed `array('f'/'I'/'d')` CSR arrays (`269,536` nodes, `303,812` edges), cutting physical RAM to `412 MB` Working Set. Vectorized `NumPy` physics couples rainfall rate, DEM slope, pipe diameter, and 220 m choked-manhole zones across 74,425 roads, letting dual-pass A* detour ambulances around submerged streets in ~32–75 ms."* |
| **3. Citizen UX, Canvas GIS & Visualization Lead** | `static/index.html`, `static/style.css`, `static/js/app.js`, `mapController.js`, `cloudCanvasLayer.js`, `routingController.js`, `timelineController.js`, `tourController.js` | *"Citizens need calm Google-Maps clarity, not sensor noise. `SciPy cKDTree` filters 223k manholes and 1,224 hospitals strictly to a `2 km` zone (`< 35 ms`), emergency routing requires zero login, clouds render via a zoom-attenuated bilinear Canvas field that clears when zoomed to street level, and Driver.js guides first-time visitors in 7 steps."* |
| **4. Anti-Fraud Crowdsourcing, Admin Ops & Rewards Lead** | `drainage_manager.py`, `services/rewards_store.py`, `static/js/cameraProof.js`, `telemetryDrawer.js`, `static/admin.html`, `admin.js`, `app.py` | *"To stop fake flood reports, Citizen reports and Municipal resolutions block gallery uploads (`getUserMedia` live capture + watermarked frames) and enforce a server-side `<= 50 m` Haversine GPS geofence. Verified reports credit `+50 Civic Credits` redeemable for single-use `FF-XXXX-2026` coupons at partner shops within `2 km`—creating a closed-loop accountability cycle."* |
