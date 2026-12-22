from array import array
from collections import defaultdict, deque
import heapq
import math
import threading
import numpy as np

EARTH_RADIUS_M = 6371000.0
GRID_CELL_DEG = 0.005  # ~550m grid for fast nearest-node lookup


class FloodRouter:
    """
    Memory-compact CSR typed-array road graph and elevation/flood-aware A* router.
    Replaces NetworkX dict-of-dicts (~258 MB) with flat arrays (~10-15 MB).
    """

    def __init__(self, geojson_data):
        self.node_lat = array("d")
        self.node_lon = array("d")
        self.head = array("I")
        self.adj_to = array("I")
        self.adj_dist = array("f")
        self.adj_fid = array("i")

        self.num_nodes = 0
        self.num_roads = len(geojson_data.get("features", []))
        self._road_depths = array("f", [0.0]) * max(1, self.num_roads)
        self._road_penalties = array("f", [1.0]) * max(1, self.num_roads)
        self._profile_penalty_cache = {}

        self._main_nodes = []
        self._main_grid = defaultdict(list)

        self._build_and_connect(geojson_data)

        self._astar_lock = threading.Lock()
        self._astar_gen = 0
        self._astar_seen_gen = array("I", [0]) * self.num_nodes
        self._astar_closed_gen = array("I", [0]) * self.num_nodes
        self._astar_g = array("d", [0.0]) * self.num_nodes
        self._astar_parent = array("I", [0]) * self.num_nodes
        self._astar_pedge = array("I", [0]) * self.num_nodes

    def __getstate__(self):
        state = self.__dict__.copy()
        state.pop("_astar_lock", None)
        return state

    def __setstate__(self, state):
        self.__dict__.update(state)
        self._astar_lock = threading.Lock()

    @staticmethod
    def haversine(lat1, lon1, lat2, lon2):
        phi1 = math.radians(lat1)
        phi2 = math.radians(lat2)
        dphi = phi2 - phi1
        dlambda = math.radians(lon2 - lon1)
        sin_dphi = math.sin(dphi * 0.5)
        sin_dl = math.sin(dlambda * 0.5)
        a = sin_dphi * sin_dphi + math.cos(phi1) * math.cos(phi2) * sin_dl * sin_dl
        if a >= 1.0:
            return EARTH_RADIUS_M * math.pi
        return 2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))

    def _build_csr(self, n, edges_u, edges_v, edges_dist, edges_fid):
        deg = array("I", [0]) * n
        m = len(edges_u)
        for i in range(m):
            deg[edges_u[i]] += 1
            deg[edges_v[i]] += 1

        head = array("I", [0]) * (n + 1)
        running = 0
        for u in range(n):
            head[u] = running
            running += deg[u]
        head[n] = running

        adj_to = array("I", [0]) * running
        adj_dist = array("f", [0.0]) * running
        adj_fid = array("i", [0]) * running
        cursor = array("I", head[:-1])

        for i in range(m):
            u = edges_u[i]
            v = edges_v[i]
            d = edges_dist[i]
            fid = edges_fid[i]

            pu = cursor[u]
            adj_to[pu] = v
            adj_dist[pu] = d
            adj_fid[pu] = fid
            cursor[u] = pu + 1

            pv = cursor[v]
            adj_to[pv] = u
            adj_dist[pv] = d
            adj_fid[pv] = fid
            cursor[v] = pv + 1

        return head, adj_to, adj_dist, adj_fid

    def _find_components(self, n, head, adj_to):
        visited = bytearray(n)
        components = []
        for start in range(n):
            if visited[start]:
                continue
            visited[start] = 1
            comp = [start]
            q = deque([start])
            while q:
                u = q.popleft()
                for k in range(head[u], head[u + 1]):
                    v = adj_to[k]
                    if not visited[v]:
                        visited[v] = 1
                        comp.append(v)
                        q.append(v)
            components.append(comp)
        components.sort(key=len, reverse=True)
        return components

    def _build_and_connect(self, data):
        coord_to_id = {}
        node_lat = self.node_lat
        node_lon = self.node_lon

        # Deduplicate undirected edges using packed 20-bit node indices
        edge_map = {}
        edges_u = array("I")
        edges_v = array("I")
        edges_dist = array("f")
        edges_fid = array("i")

        haversine = self.haversine
        features = data.get("features", [])
        if len(features) > self.num_roads:
            self.num_roads = len(features)

        for idx, feat in enumerate(features):
            coords = feat.get("geometry", {}).get("coordinates", [])
            if len(coords) < 2:
                continue
            fid = feat.get("id")
            if fid is None:
                fid = idx
            if fid >= self.num_roads:
                self.num_roads = fid + 1

            for i in range(len(coords) - 1):
                c0 = coords[i]
                c1 = coords[i + 1]
                u_key = (round(c0[1], 5), round(c0[0], 5))
                v_key = (round(c1[1], 5), round(c1[0], 5))

                u_id = coord_to_id.get(u_key)
                if u_id is None:
                    u_id = len(node_lat)
                    coord_to_id[u_key] = u_id
                    node_lat.append(u_key[0])
                    node_lon.append(u_key[1])

                v_id = coord_to_id.get(v_key)
                if v_id is None:
                    v_id = len(node_lat)
                    coord_to_id[v_key] = v_id
                    node_lat.append(v_key[0])
                    node_lon.append(v_key[1])

                if u_id == v_id:
                    continue

                a, b = (u_id, v_id) if u_id < v_id else (v_id, u_id)
                ekey = (a << 21) | b
                dist = max(1.0, haversine(u_key[0], u_key[1], v_key[0], v_key[1]))

                existing_pos = edge_map.get(ekey)
                if existing_pos is not None:
                    edges_dist[existing_pos] = dist
                    edges_fid[existing_pos] = fid
                else:
                    edge_map[ekey] = len(edges_u)
                    edges_u.append(a)
                    edges_v.append(b)
                    edges_dist.append(dist)
                    edges_fid.append(fid)

        del coord_to_id, edge_map

        n = len(node_lat)
        self.num_nodes = n
        if n == 0:
            return

        if len(self._road_depths) < self.num_roads:
            self._road_depths = array("f", [0.0]) * self.num_roads
            self._road_penalties = array("f", [1.0]) * self.num_roads

        # Initial CSR to detect connected components
        head, adj_to, adj_dist, adj_fid = self._build_csr(n, edges_u, edges_v, edges_dist, edges_fid)
        components = self._find_components(n, head, adj_to)

        main_comp = components[0]
        main_grid = defaultdict(list)
        for u in main_comp:
            cell = (
                math.floor(node_lat[u] / GRID_CELL_DEG),
                math.floor(node_lon[u] / GRID_CELL_DEG),
            )
            main_grid[cell].append(u)

        # Snap top disconnected subgraphs within 500m to main network
        added_bridge = False
        if len(components) > 1:
            for comp in components[1:30]:
                sample_u = comp[0]
                s_lat = node_lat[sample_u]
                s_lon = node_lon[sample_u]
                nearest_v, d = self._nearest_in_grid(s_lat, s_lon, main_grid, main_comp, max_rings=2)
                if nearest_v is not None and d < 500.0:
                    edges_u.append(sample_u)
                    edges_v.append(nearest_v)
                    edges_dist.append(max(1.0, d))
                    edges_fid.append(-1)
                    added_bridge = True
                    # Merge connected nodes into main_comp / main_grid
                    main_comp.extend(comp)
                    for node in comp:
                        cell = (
                            math.floor(node_lat[node] / GRID_CELL_DEG),
                            math.floor(node_lon[node] / GRID_CELL_DEG),
                        )
                        main_grid[cell].append(node)

        if added_bridge:
            self.head, self.adj_to, self.adj_dist, self.adj_fid = self._build_csr(
                n, edges_u, edges_v, edges_dist, edges_fid
            )
        else:
            self.head, self.adj_to, self.adj_dist, self.adj_fid = head, adj_to, adj_dist, adj_fid

        self._main_nodes = main_comp
        self._main_grid = main_grid

    def _nearest_in_grid(self, lat, lon, grid, fallback_nodes, max_rings=12):
        node_lat = self.node_lat
        node_lon = self.node_lon
        haversine = self.haversine

        r0 = math.floor(lat / GRID_CELL_DEG)
        c0 = math.floor(lon / GRID_CELL_DEG)

        best_node = None
        best_dist = float("inf")

        for ring in range(max_rings + 1):
            for r in range(r0 - ring, r0 + ring + 1):
                for c in range(c0 - ring, c0 + ring + 1):
                    if ring > 0 and abs(r - r0) < ring and abs(c - c0) < ring:
                        continue
                    bucket = grid.get((r, c))
                    if not bucket:
                        continue
                    for u in bucket:
                        d = haversine(lat, lon, node_lat[u], node_lon[u])
                        if d < best_dist:
                            best_dist = d
                            best_node = u
            if best_node is not None and ring >= 1:
                return best_node, best_dist

        if best_node is not None:
            return best_node, best_dist

        # Fallback scan if outside grid rings
        for u in fallback_nodes:
            d = haversine(lat, lon, node_lat[u], node_lon[u])
            if d < best_dist:
                best_dist = d
                best_node = u
        return best_node, best_dist

    @staticmethod
    def _depth_to_penalty(depth, caution=7.0, impassable=25.0):
        if depth > impassable:
            return 120.0 + (depth - impassable) * 40.0
        if depth > caution:
            return 1.8 + (depth - caution) * 1.8
        if depth > 2.5:
            return 1.0 + (depth - 2.5) * 0.1
        return 1.0

    @staticmethod
    def _vectorized_penalties(depths_np: np.ndarray, caution: float = 7.0, impassable: float = 25.0):
        p = np.ones(depths_np.shape[0], dtype=np.float32)
        m_low = (depths_np > 2.5) & (depths_np <= caution)
        if np.any(m_low):
            p[m_low] = np.float32(1.0) + (depths_np[m_low] - np.float32(2.5)) * np.float32(0.1)
        m_med = (depths_np > caution) & (depths_np <= impassable)
        if np.any(m_med):
            p[m_med] = np.float32(1.8) + (depths_np[m_med] - np.float32(caution)) * np.float32(1.8)
        m_high = depths_np > impassable
        if np.any(m_high):
            p[m_high] = np.float32(120.0) + (depths_np[m_high] - np.float32(impassable)) * np.float32(40.0)
        out = array("f")
        out.frombytes(p.tobytes())
        return out

    def update_flood_weights(self, flood_depths_dict):
        n_roads = self.num_roads
        depths = array("f", [0.0]) * n_roads
        penalties = array("f", [1.0]) * n_roads
        depth_to_penalty = self._depth_to_penalty

        for fid, depth in flood_depths_dict.items():
            if 0 <= fid < n_roads:
                depths[fid] = depth
                penalties[fid] = depth_to_penalty(depth)

        self._road_depths = depths
        self._road_penalties = penalties
        self._profile_penalty_cache = {}

    def update_flood_depths_array(self, depths_arr):
        n_roads = min(self.num_roads, len(depths_arr))
        if isinstance(depths_arr, array) and depths_arr.typecode == "f" and len(depths_arr) == self.num_roads:
            depths = depths_arr
            depths_np = np.frombuffer(depths_arr, dtype=np.float32)
        else:
            depths_np = np.zeros(self.num_roads, dtype=np.float32)
            depths_np[:n_roads] = np.asarray(depths_arr[:n_roads], dtype=np.float32)
            depths = array("f")
            depths.frombytes(depths_np.tobytes())

        self._road_depths = depths
        self._road_penalties = self._vectorized_penalties(depths_np, caution=7.0, impassable=25.0)
        self._profile_penalty_cache = {"ambulance": self._road_penalties}

    def _astar(self, start_idx, end_idx, road_penalties=None):
        if start_idx == end_idx:
            return [start_idx], []

        head = self.head
        adj_to = self.adj_to
        adj_dist = self.adj_dist
        adj_fid = self.adj_fid
        node_lat = self.node_lat
        node_lon = self.node_lon

        end_lat = node_lat[end_idx]
        end_lon = node_lon[end_idx]
        hypot = math.hypot
        lon_scale = math.cos(math.radians(end_lat)) * 0.995
        deg_to_m = 110900.0 * (2.2 if road_penalties is not None else 1.0)

        heappop = heapq.heappop
        heappush = heapq.heappush

        with self._astar_lock:
            self._astar_gen += 1
            if self._astar_gen >= 0xFFFFFFFF:
                self._astar_gen = 1
                self._astar_seen_gen = array("I", [0]) * self.num_nodes
                self._astar_closed_gen = array("I", [0]) * self.num_nodes
            gen = self._astar_gen
            seen_gen = self._astar_seen_gen
            closed_gen = self._astar_closed_gen
            g_arr = self._astar_g
            parent = self._astar_parent
            pedge = self._astar_pedge

            seen_gen[start_idx] = gen
            g_arr[start_idx] = 0.0
            start_h = deg_to_m * hypot(node_lat[start_idx] - end_lat, (node_lon[start_idx] - end_lon) * lon_scale)
            pq = [(start_h, 0.0, start_idx)]

            while pq:
                _, cur_g, u = heappop(pq)
                if u == end_idx:
                    path_nodes = [u]
                    path_edges = []
                    while u != start_idx:
                        path_edges.append(pedge[u])
                        u = parent[u]
                        path_nodes.append(u)
                    path_nodes.reverse()
                    path_edges.reverse()
                    return path_nodes, path_edges

                if closed_gen[u] == gen:
                    continue
                closed_gen[u] = gen

                for e in range(head[u], head[u + 1]):
                    v = adj_to[e]
                    if closed_gen[v] == gen:
                        continue
                    step_w = adj_dist[e]
                    if road_penalties is not None:
                        fid = adj_fid[e]
                        if fid >= 0:
                            step_w *= road_penalties[fid]
                    tentative_g = cur_g + step_w
                    if seen_gen[v] != gen or tentative_g < g_arr[v]:
                        seen_gen[v] = gen
                        g_arr[v] = tentative_g
                        parent[v] = u
                        pedge[v] = e
                        h = deg_to_m * hypot(node_lat[v] - end_lat, (node_lon[v] - end_lon) * lon_scale)
                        heappush(pq, (tentative_g + h, tentative_g, v))

        raise ValueError("No path found between selected points")

    def extract_path_geometry(self, path_nodes, path_edges, road_depths):
        node_lat = self.node_lat
        node_lon = self.node_lon
        adj_dist = self.adj_dist
        adj_fid = self.adj_fid

        coords = []
        total_dist = 0.0
        flooded_segments = 0
        max_depth_cm = 0.0

        for i, e in enumerate(path_edges):
            u = path_nodes[i]
            v = path_nodes[i + 1]
            coords.append([node_lon[u], node_lat[u]])
            coords.append([node_lon[v], node_lat[v]])
            total_dist += adj_dist[e]
            fid = adj_fid[e]
            if fid >= 0:
                d = road_depths[fid]
                if d > max_depth_cm:
                    max_depth_cm = d
                if d > 7.0:
                    flooded_segments += 1

        dist_km = round(total_dist / 1000.0, 2)
        # Flooded segments severely slow emergency vehicles (~2.5 min stall/detour per flooded segment)
        base_min = max(1.0, (total_dist / 1000.0) * 2.2)
        effective_min = round(base_min + (flooded_segments * 1.4))
        return coords, dist_km, max(1, round(base_min)), flooded_segments, round(max_depth_cm, 1), effective_min

    @staticmethod
    def _profile_thresholds(vehicle_profile):
        profile = (vehicle_profile or "ambulance").lower()
        if profile == "passenger_car":
            return 4.5, 12.0
        if profile == "rescue_truck":
            return 12.0, 35.0
        return 7.0, 25.0

    def _profile_penalties(self, depths, vehicle_profile):
        profile = (vehicle_profile or "ambulance").lower()
        if profile == "ambulance":
            return None
        cached = self._profile_penalty_cache.get(profile)
        if cached is not None:
            return cached
        caution, impassable = self._profile_thresholds(profile)
        depths_np = np.frombuffer(depths, dtype=np.float32) if isinstance(depths, array) else np.asarray(depths, dtype=np.float32)
        penalties = self._vectorized_penalties(depths_np, caution=caution, impassable=impassable)
        self._profile_penalty_cache[profile] = penalties
        return penalties

    def find_safe_path(self, start_lat, start_lon, end_lat, end_lon, vehicle_profile="ambulance", avoid_fids=None):
        if not self._main_nodes:
            return {"status": "error", "message": "Road network is empty"}

        start_node, _ = self._nearest_in_grid(
            start_lat, start_lon, self._main_grid, self._main_nodes
        )
        end_node, _ = self._nearest_in_grid(
            end_lat, end_lon, self._main_grid, self._main_nodes
        )

        # Snapshot array references for thread-safe lock-free read
        depths = self._road_depths
        penalties = self._profile_penalties(depths, vehicle_profile) or self._road_penalties
        if avoid_fids:
            penalties = array("f", penalties)
            n_pen = len(penalties)
            for fid in avoid_fids:
                if 0 <= fid < n_pen and penalties[fid] < 1500.0:
                    penalties[fid] = 1500.0

        try:
            # 1. NORMAL / FASTEST ROUTE (Shortest distance, ignores flood)
            normal_nodes, normal_edges = self._astar(start_node, end_node, road_penalties=None)
            n_coords, n_dist, n_time, n_flooded, n_max_d, n_eff_min = self.extract_path_geometry(
                normal_nodes, normal_edges, depths
            )

            # 2. FLOOD-AWARE SAFE ROUTE (Penalized flooded roads)
            safe_nodes, safe_edges = self._astar(start_node, end_node, road_penalties=penalties)
            s_coords, s_dist, s_time, s_flooded, s_max_d, s_eff_min = self.extract_path_geometry(
                safe_nodes, safe_edges, depths
            )

            saved_min = max(0, n_eff_min - s_eff_min)
            saved_pct = round((saved_min / n_eff_min) * 100.0, 1) if n_eff_min > 0 and n_flooded > s_flooded else 0.0

            return {
                "status": "success",
                "vehicle_profile": (vehicle_profile or "ambulance").lower(),
                "ambulance_latency_saved_min": saved_min,
                "ambulance_latency_saved_pct": saved_pct,
                "normal_route": {
                    "coordinates": n_coords,
                    "distance_km": n_dist,
                    "est_time_min": n_time,
                    "effective_flood_time_min": n_eff_min,
                    "flooded_segments": n_flooded,
                    "max_depth_cm": n_max_d,
                },
                "safe_route": {
                    "coordinates": s_coords,
                    "distance_km": s_dist,
                    "est_time_min": s_time,
                    "effective_flood_time_min": s_eff_min,
                    "flooded_segments": s_flooded,
                    "max_depth_cm": s_max_d,
                },
            }
        except Exception as e:
            return {"status": "error", "message": str(e)}