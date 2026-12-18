# ==============================================================================
# SECTION 2A: TRAIL NETWORK SNAPPING, JUNCTION SPLITTING & LOCAL DEM ELEVATIONS
# ==============================================================================
# Settings used here (FORCE_REBUILD_3D, SNAP_TOLERANCE_DEG, DEM_TIF_PATH, ...) live in Section 1.

def smooth_array(arr, window=5):
    arr = np.asarray(arr, dtype=float)
    if window <= 1 or len(arr) < window:
        return arr
    pad_left = window // 2
    pad_right = window - 1 - pad_left
    padded = np.pad(arr, (pad_left, pad_right), mode="edge")
    kernel = np.ones(window) / float(window)
    return np.convolve(padded, kernel, mode="valid")

def haversine_meters(c1, c2):
    R = 6371000.0
    lon1, lat1 = c1[0], c1[1]
    lon2, lat2 = c2[0], c2[1]
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    return 2.0 * R * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))

def densify_coords_2d(coords, max_spacing_m=25.0):
    """Densifies a 2D [(lon, lat), ...] list so consecutive points are <= max_spacing_m apart."""
    if len(coords) < 2:
        return coords
    out = [coords[0]]
    for i in range(len(coords) - 1):
        lon1, lat1 = coords[i]
        lon2, lat2 = coords[i + 1]
        d = haversine_meters((lon1, lat1), (lon2, lat2))
        if d > max_spacing_m:
            n_sub = int(math.ceil(d / max_spacing_m))
            for k in range(1, n_sub):
                t = k / n_sub
                out.append((lon1 + t * (lon2 - lon1), lat1 + t * (lat2 - lat1)))
        out.append((lon2, lat2))
    return out


def _deg2num(lat_deg, lon_deg, zoom):
    lat_rad = math.radians(lat_deg)
    n = 2.0 ** zoom
    xtile = int((lon_deg + 180.0) / 360.0 * n)
    ytile = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
    return (xtile, ytile)

def _latlon_to_global_pixel(lat_deg, lon_deg, zoom):
    lat_rad = math.radians(lat_deg)
    n = 2.0 ** zoom
    x = (lon_deg + 180.0) / 360.0 * n * 256.0
    y = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n * 256.0
    return x, y

def sample_elevations_from_dem(points_lon_lat, dem_path=DEM_TIF_PATH):
    """
    Fetches keyless AWS Terrarium 30m DEM tiles covering the trail bounding box,
    caches them locally as a single NumPy elevation grid, and samples all points in < 1 second.
    """
    zoom = DEM_ZOOM
    lons = [p[0] for p in points_lon_lat]
    lats = [p[1] for p in points_lon_lat]
    min_lon, max_lon = min(lons) - 0.01, max(lons) + 0.01
    min_lat, max_lat = min(lats) - 0.01, max(lats) + 0.01

    x_min, y_max = _deg2num(min_lat, min_lon, zoom)
    x_max, y_min = _deg2num(max_lat, max_lon, zoom)

    nx_tiles = x_max - x_min + 1
    ny_tiles = y_max - y_min + 1
    cache_npz = dem_path.replace(".tif", "_terrarium.npz")

    if os.path.exists(cache_npz):
        print(f"  Loading cached local elevation grid from {cache_npz}...")
        loaded = np.load(cache_npz)
        elev_grid = loaded["elev_grid"]
        x_min = int(loaded["x_min"])
        y_min = int(loaded["y_min"])
        zoom = int(loaded["zoom"])
    else:
        print(f"  Downloading {nx_tiles * ny_tiles} keyless AWS DEM tiles for Anchorage...")
        elev_grid = np.zeros((ny_tiles * 256, nx_tiles * 256), dtype=np.float32)

        for tx in range(x_min, x_max + 1):
            for ty in range(y_min, y_max + 1):
                url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{zoom}/{tx}/{ty}.png"
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    img = Image.open(io.BytesIO(resp.read())).convert("RGB")
                    arr = np.asarray(img, dtype=np.float32)
                    # Terrarium elevation decoding formula: (R * 256 + G + B / 256) - 32768
                    tile_elev = (arr[:, :, 0] * 256.0 + arr[:, :, 1] + arr[:, :, 2] / 256.0) - 32768.0

                col0 = (tx - x_min) * 256
                row0 = (ty - y_min) * 256
                elev_grid[row0:row0 + 256, col0:col0 + 256] = tile_elev

        np.savez_compressed(cache_npz, elev_grid=elev_grid, x_min=x_min, y_min=y_min, zoom=zoom)
        print(f"  Cached local DEM grid to {cache_npz}.")

    # Bilinear interpolation across all trail points
    print(f"  Sampling elevations for {len(points_lon_lat)} points from local DEM grid...")
    h, w = elev_grid.shape
    origin_px_x = x_min * 256.0
    origin_px_y = y_min * 256.0

    pts = np.asarray(points_lon_lat, dtype=float)
    lon_arr, lat_arr = pts[:, 0], pts[:, 1]
    n_world = 2.0 ** zoom
    gx = (lon_arr + 180.0) / 360.0 * n_world * 256.0
    gy = (1.0 - np.arcsinh(np.tan(np.radians(lat_arr))) / math.pi) / 2.0 * n_world * 256.0
    lx = np.clip(gx - origin_px_x, 0.0, w - 1.001)
    ly = np.clip(gy - origin_px_y, 0.0, h - 1.001)
    x0 = lx.astype(int)
    y0 = ly.astype(int)
    dx, dy = lx - x0, ly - y0
    elevations = (
        elev_grid[y0, x0] * (1.0 - dx) * (1.0 - dy)
        + elev_grid[y0, x0 + 1] * dx * (1.0 - dy)
        + elev_grid[y0 + 1, x0] * (1.0 - dx) * dy
        + elev_grid[y0 + 1, x0 + 1] * dx * dy
    ).astype(float).tolist()

    print(f"  Sampled {len(elevations)} elevations (min={min(elevations):.1f}m, max={max(elevations):.1f}m).")
    return elevations

def attach_elevations_and_cache(raw_geojson_path, cached_3d_path):
    if os.path.exists(cached_3d_path) and not FORCE_REBUILD_3D:
        print(f"Loading cached 3D trails from {cached_3d_path}...")
        with open(cached_3d_path, "r", encoding="utf-8") as f:
            return json.load(f)

    print(f"Building connected 3D trail network from {raw_geojson_path}...")
    with open(raw_geojson_path, "r", encoding="utf-8") as f:
        raw_data = json.load(f)

    # 1. Extract all 2D LineStrings
    raw_lines = []
    for idx, feat in enumerate(raw_data.get("features", [])):
        geom = feat.get("geometry")
        if not geom:
            continue
        props = feat.get("properties", {})
        name = (
            props.get("TRAIL_NAME")
            or props.get("NAME")
            or props.get("name")
            or f"Trail_{idx}"
        )
        gtype = geom.get("type")
        coords_list = []
        if gtype == "LineString":
            coords_list = [geom["coordinates"]]
        elif gtype == "MultiLineString":
            coords_list = geom["coordinates"]

        for coords in coords_list:
            clean_coords = [(float(c[0]), float(c[1])) for c in coords if len(c) >= 2]
            if len(clean_coords) >= 2:
                ls = LineString(clean_coords)
                if ls.length > 0:
                    raw_lines.append({"name": name, "geom": ls})

    print(f"  Loaded {len(raw_lines)} raw trail geometries.")

    # 2. Snap nearby endpoints so near-misses connect
    all_endpoints = []
    for item in raw_lines:
        c = list(item["geom"].coords)
        all_endpoints.append(Point(c[0]))
        all_endpoints.append(Point(c[-1]))
    endpoints_mp = MultiPoint(all_endpoints)

    snapped_lines = []
    for item in raw_lines:
        snapped_geom = snap(item["geom"], endpoints_mp, SNAP_TOLERANCE_DEG)
        snapped_lines.append({"name": item["name"], "geom": snapped_geom})

    # 3. Find all T-junctions and X-crossings
    junction_points = []
    for i in range(len(snapped_lines)):
        g1 = snapped_lines[i]["geom"]
        c1 = list(g1.coords)
        junction_points.append(Point(c1[0]))
        junction_points.append(Point(c1[-1]))
        for j in range(i + 1, len(snapped_lines)):
            g2 = snapped_lines[j]["geom"]
            if (g1.bounds[2] < g2.bounds[0] or g1.bounds[0] > g2.bounds[2] or
                g1.bounds[3] < g2.bounds[1] or g1.bounds[1] > g2.bounds[3]):
                continue
            inter = g1.intersection(g2)
            if inter.is_empty:
                continue
            if inter.geom_type == "Point":
                junction_points.append(inter)
            elif inter.geom_type == "MultiPoint":
                junction_points.extend(list(inter.geoms))
            elif inter.geom_type == "GeometryCollection":
                for g in inter.geoms:
                    if g.geom_type == "Point":
                        junction_points.append(g)

    junctions_mp = MultiPoint(junction_points)

    # 4. Split lines at all junctions
    split_segments = []
    for item in snapped_lines:
        g = snap(item["geom"], junctions_mp, 1e-7)
        try:
            parts = split(g, junctions_mp)
            geoms = list(parts.geoms) if hasattr(parts, "geoms") else [g]
        except Exception:
            geoms = [g]

        for seg in geoms:
            if seg.geom_type == "LineString" and len(seg.coords) >= 2 and seg.length > 0:
                split_segments.append({
                    "name": item["name"],
                    "coords": list(seg.coords)
                })

    print(f"  Split into {len(split_segments)} segments at trail intersections.")

    # 5. Keep largest connected component
    def snap_node(coord, precision=6):
        return (round(coord[0], precision), round(coord[1], precision))

    G_conn = nx.Graph()
    for idx, seg in enumerate(split_segments):
        u = snap_node(seg["coords"][0])
        v = snap_node(seg["coords"][-1])
        if u != v:
            G_conn.add_edge(u, v, seg_idx=idx)

    components = sorted(nx.connected_components(G_conn), key=len, reverse=True)
    largest_cc = components[0]
    connected_segments = [
        seg for seg in split_segments
        if snap_node(seg["coords"][0]) in largest_cc and snap_node(seg["coords"][-1]) in largest_cc
    ]
    print(f"  Retained {len(connected_segments)} segments in main network ({len(largest_cc)} intersections).")

    # 6. Densify & sample elevations locally from GeoTIFF DEM
    densify_spacing = DENSIFY_SPACING_M
    densified_segments = []
    all_points_to_query = []
    for seg in connected_segments:
        d_coords = densify_coords_2d(seg["coords"], max_spacing_m=densify_spacing)
        densified_segments.append({"name": seg["name"], "coords": d_coords})
        all_points_to_query.extend(d_coords)

    elevations = sample_elevations_from_dem(all_points_to_query, DEM_TIF_PATH)

    features_3d = []
    ptr = 0
    for idx, seg in enumerate(densified_segments):
        n_pts = len(seg["coords"])
        seg_elevs = elevations[ptr:ptr + n_pts]
        ptr += n_pts
        coords_3d = [
            [seg["coords"][i][0], seg["coords"][i][1], float(seg_elevs[i])]
            for i in range(n_pts)
        ]
        features_3d.append({
            "type": "Feature",
            "properties": {"name": seg["name"], "segment_id": idx},
            "geometry": {"type": "LineString", "coordinates": coords_3d}
        })

    geojson_3d = {"type": "FeatureCollection", "features": features_3d}
    with open(cached_3d_path, "w", encoding="utf-8") as f:
        json.dump(geojson_3d, f)

    print(f"  Saved {len(features_3d)} 3D trail segments to {cached_3d_path}.")
    return geojson_3d


# ==============================================================================
# SECTION 2B: BUILD DIRECTED ELEVATION GRAPH (STANDARD DiGraph COMPATIBLE)
# ==============================================================================
def _make_edge_attrs(coords_3d, name, phys_id, step_m, min_length=None):
    """Computes distance, resampled grades, and grade_lengths for a 3D coordinate list."""
    cum_dist = [0.0]
    for i in range(1, len(coords_3d)):
        d = haversine_meters(coords_3d[i - 1], coords_3d[i])
        cum_dist.append(cum_dist[-1] + d)

    total_distance = cum_dist[-1]
    if total_distance < (MIN_EDGE_LENGTH_M if min_length is None else min_length) or total_distance <= 0:
        return None

    elevs = np.array([c[2] for c in coords_3d], dtype=float)
    n_steps = max(1, int(round(total_distance / step_m)))
    sample_dists = np.linspace(0.0, total_distance, n_steps + 1)
    sample_elevs = np.interp(sample_dists, cum_dist, elevs)

    grades = []
    grade_lengths = []
    for i in range(n_steps):
        seg_len = float(sample_dists[i + 1] - sample_dists[i])
        if seg_len > 0:
            g_pct = ((sample_elevs[i + 1] - sample_elevs[i]) / seg_len) * 100.0
            grades.append(float(g_pct))
            grade_lengths.append(seg_len)

    return {
        "physical_id": phys_id,
        "name": name,
        "dist": float(total_distance),
        "coords": coords_3d,
        "grades": np.array(grades, dtype=float),
        "grade_lengths": np.array(grade_lengths, dtype=float),
    }

def _add_bidirectional_edge(DG, u, v, attrs):
    """Adds both forward (u -> v) and reverse (v -> u) edges to a standard DiGraph."""
    DG.add_edge(
        u, v,
        physical_id=attrs["physical_id"],
        name=attrs["name"],
        dist=attrs["dist"],
        coords=attrs["coords"],
        grades=attrs["grades"],
        grade_lengths=attrs["grade_lengths"],
    )
    DG.add_edge(
        v, u,
        physical_id=attrs["physical_id"],
        name=attrs["name"],
        dist=attrs["dist"],
        coords=list(reversed(attrs["coords"])),
        grades=-attrs["grades"][::-1],
        grade_lengths=attrs["grade_lengths"][::-1],
    )

def _orient_attrs(attrs, start_node, u):
    if start_node == u:
        return attrs
    flipped = dict(attrs)
    flipped["coords"] = list(reversed(attrs["coords"]))
    flipped["grades"] = -attrs["grades"][::-1]
    flipped["grade_lengths"] = attrs["grade_lengths"][::-1]
    return flipped

def _split_coords(coords):
    """Split a coordinate list into two halves sharing a middle point (adds a midpoint for 2-point lines)."""
    coords = list(coords)
    if len(coords) == 2:
        (x1, y1, z1), (x2, y2, z2) = coords
        coords = [coords[0], ((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2), coords[1]]
    mid = len(coords) // 2
    return coords[:mid + 1], coords[mid:], (coords[mid][0], coords[mid][1])


def build_directed_elevation_graph(geojson_data, step_m=PROFILE_STEP_M):
    """
    Turns the 3D trail pieces into a directed graph.
    - Pieces shorter than MIN_EDGE_LENGTH_M are MERGED (their two ends become one junction)
      instead of dropped, so tiny connector slivers can't cut the network apart.
    - Loop trails (same start and end junction) and parallel trails between the same two
      junctions are split at their middle so none are lost.
    - Reports anything that is still disconnected from the main network.
    """
    features_3d = geojson_data["features"] if isinstance(geojson_data, dict) else geojson_data
    rnd = lambda c: (round(c[0], 6), round(c[1], 6))

    # ---- 1. smooth each piece and find its ends ----
    pieces = []
    for idx, feat in enumerate(features_3d):
        coords = feat["geometry"]["coordinates"]
        if len(coords) < 2:
            continue
        name = feat.get("properties", {}).get("name", f"Trail_{idx}")
        raw_elevs = np.array([c[2] for c in coords], dtype=float)
        smooth_elevs = smooth_array(raw_elevs, window=EDGE_SMOOTHING_WINDOW)
        sc = [(coords[i][0], coords[i][1], float(smooth_elevs[i])) for i in range(len(coords))]
        length = sum(haversine_meters(sc[i - 1], sc[i]) for i in range(1, len(sc)))
        pieces.append({"name": name, "phys": f"phys_{idx}", "coords": sc,
                       "u": rnd(sc[0]), "v": rnd(sc[-1]), "length": length})

    # ---- 2. merge the ends of very short pieces into one junction (union-find) ----
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    merged = 0
    for p in pieces:
        if p["length"] < MIN_EDGE_LENGTH_M:
            ru, rv = find(p["u"]), find(p["v"])
            if ru != rv:
                parent[rv] = ru
                merged += 1

    # ---- 3. build an undirected multigraph of the remaining pieces ----
    undirected = nx.MultiGraph()
    loops_split = 0
    for p in pieces:
        if p["length"] < MIN_EDGE_LENGTH_M:
            continue
        u, v = find(p["u"]), find(p["v"])
        if u == v:
            # Loop trail: split in two at its middle so it becomes usable
            first, second, mid = _split_coords(p["coords"])
            for part, a, b, suffix in ((first, u, mid, "_a"), (second, mid, v, "_b")):
                attrs = _make_edge_attrs(part, p["name"], p["phys"] + suffix, step_m, min_length=0.0)
                if attrs:
                    undirected.add_edge(a, b, key=attrs["physical_id"], start_node=a, **attrs)
            loops_split += 1
            continue
        attrs = _make_edge_attrs(p["coords"], p["name"], p["phys"], step_m, min_length=0.0)
        if attrs:
            undirected.add_edge(u, v, key=p["phys"], start_node=u, **attrs)

    # ---- 4. keep the largest connected network and report what's left out ----
    components = sorted(nx.connected_components(undirected), key=len, reverse=True)
    largest_nodes = components[0]
    subgraph = undirected.subgraph(largest_nodes).copy()
    kept_km = sum(d["dist"] for _, _, d in subgraph.edges(data=True)) / 1000
    kept_z = [c[2] for _, _, d in subgraph.edges(data=True) for c in d["coords"]]
    print(f"  Merged {merged} short connector pieces (< {MIN_EDGE_LENGTH_M:g} m) into junctions; split {loops_split} loop trails.")
    print(f"  Main network: {len(largest_nodes)} junctions, {kept_km:.0f} km of trail, "
          f"elevation {min(kept_z) * METERS_TO_FEET:.0f}-{max(kept_z) * METERS_TO_FEET:.0f} ft.")
    if len(components) > 1:
        print(f"  {len(components) - 1} pieces of trail network are NOT connected to it and are ignored:")
        for comp in components[1:6]:
            sub = undirected.subgraph(comp)
            km = sum(d["dist"] for _, _, d in sub.edges(data=True)) / 1000
            zz = [c[2] for _, _, d in sub.edges(data=True) for c in d["coords"]]
            lon, lat = next(iter(comp))
            print(f"    {km:6.1f} km near ({lat:.4f}, {lon:.4f}), elevation "
                  f"{min(zz) * METERS_TO_FEET:.0f}-{max(zz) * METERS_TO_FEET:.0f} ft")
        if len(components) > 6:
            print(f"    ... and {len(components) - 6} smaller pieces.")

    # ---- 5. directed graph; split parallel trails so none are overwritten ----
    DG = nx.DiGraph()
    parallels_split = 0
    for u, v, k, data in subgraph.edges(keys=True, data=True):
        data = _orient_attrs(data, data["start_node"], u)
        if not DG.has_edge(u, v):
            _add_bidirectional_edge(DG, u, v, data)
            continue
        first, second, mid = _split_coords(data["coords"])
        if mid in DG:
            mid = (mid[0] + 1e-9, mid[1] + 1e-9)
        attrs1 = _make_edge_attrs(first, data["name"], f"{data['physical_id']}_a", step_m, min_length=0.0)
        attrs2 = _make_edge_attrs(second, data["name"], f"{data['physical_id']}_b", step_m, min_length=0.0)
        if attrs1 and attrs2:
            _add_bidirectional_edge(DG, u, mid, attrs1)
            _add_bidirectional_edge(DG, mid, v, attrs2)
            parallels_split += 1

    print(f"Built DiGraph: {DG.number_of_nodes()} intersections, {DG.number_of_edges()} directed trail edges "
          f"({parallels_split} parallel trails split).")
    return DG


print("Section 2 loaded.")
