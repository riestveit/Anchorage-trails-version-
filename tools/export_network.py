"""Export a trail network for the browser optimizer.

Uses the notebook's own graph builder (Sections 1, 2A of the Anchorage optimizer).
Run from the folder that holds cell1.py / cell3.py (the notebook code) and the GeoJSON files:
    python export_network.py <trails_3d.geojson> <trails_raw.geojson> <out.json> "<Network name>"
The raw GeoJSON supplies Trail_Type / Trail_System / Label for every piece (matched by Trail_<index>).
"""
import json, sys, numpy as np
import matplotlib; matplotlib.use("Agg")
G = {"__name__": "nb"}
exec(compile(open("cell1.py").read(), "cell1", "exec"), G)
exec(compile(open("cell3.py").read(), "cell3", "exec"), G)

geo3d, rawp, out, title = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
geo = json.load(open(geo3d))
raw = json.load(open(rawp))["features"]
DG = G["build_directed_elevation_graph"](geo, step_m=G["PROFILE_STEP_M"])

nodes = list(DG.nodes); idx = {n: i for i, n in enumerate(nodes)}
types, labels = [""], [""]
def tid(lst, v):
    v = v or ""
    if v not in lst: lst.append(v)
    return lst.index(v)
phys, pmap, edges = [], {}, []
for u, v, d in DG.edges(data=True):
    if len(d["grade_lengths"]) == 0: continue
    c = d["coords"]
    key = d["physical_id"]
    if key not in pmap:
        p = raw[int(d["name"].split("_")[1])]["properties"] or {}
        pmap[key] = len(phys)
        flat = []
        for x in c: flat += [round(x[0], 6), round(x[1], 6), round(x[2], 1)]
        phys.append({"c": flat, "t": tid(types, p.get("Trail_Type")), "l": tid(labels, p.get("Trail_System") or p.get("Label")),
                     "n": d["name"]})
    pi = pmap[key]; f = phys[pi]["c"]
    rev = 0 if (abs(f[0] - c[0][0]) < 1e-6 and abs(f[1] - c[0][1]) < 1e-6) else 1
    L = np.cumsum(np.asarray(d["grade_lengths"], float)); Z = np.cumsum(np.asarray(d["grades"], float) * np.asarray(d["grade_lengths"], float) / 100.0)
    edges.append([idx[u], idx[v], pi, rev, round(float(d["dist"]), 3), round(float(c[0][2]), 3),
                  [round(float(x), 3) for x in L], [round(float(x), 4) for x in Z]])
net = {"name": title, "nodes": [[round(n[0], 6), round(n[1], 6)] for n in nodes], "types": types, "labels": labels,
       "phys": phys, "edges": edges}
json.dump(net, open(out, "w"), separators=(",", ":"))
km = sum(e[4] for e in edges) / 2000
print(f"{title}: {len(nodes)} junctions, {len(edges)} directed edges, {len(phys)} trails, {km:.0f} km; types {types}")
