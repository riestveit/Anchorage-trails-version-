# Race profile trail finder

Upload a race GPX, choose how long to search and which trail types to allow, and the page finds an
Anchorage trail loop whose climbs and descents line up with the race. Everything runs in the
visitor's browser on all CPU cores (Web Workers). There is no server and nothing is uploaded.

## Put it on GitHub Pages

1. Create a new repository (for example `race-trail-finder`).
2. Upload everything in this folder (`index.html`, `app.js`, `engine.js`, `networks/`, this README).
3. In the repository, go to **Settings → Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`.
4. After a minute the site is live at `https://<your-username>.github.io/race-trail-finder/`.

To try it on your own computer first, run `python -m http.server` in this folder and open
http://localhost:8000. Opening `index.html` straight from disk won't work: browsers block workers
and data loading from `file://` pages.

## How the time budget is used

The finder splits the time you give it into three phases, sized from the budget:

| Phase | Share of time | What it does |
|---|---|---|
| Candidate loops | about 12% (20 s to 90 min) | Look-ahead beam search from the most promising start junctions (beam width 200 / 400 / 600 for short / medium / long budgets) |
| Broad search | about 25% (20 s to 3 h) | Annealing plus exhaustive local search on the 30 / 70 / 120 most distinct candidates |
| Polishing | the rest | Repeated annealing and exhaustive descent on the 4–8 best distinct loops, in rounds of up to an hour; every third round focuses all cores on the top two loops; half the cores may rebuild sections up to 12 km long |

The best loop is saved in the browser as the search runs ("Show last result" after a reload).
Keep the tab open and the computer awake and plugged in for long searches.

## Score

The score is the Anchorage notebook optimizer's, unchanged: weighted elevation RMSE (extra weight on
high ground, near peaks/valleys and on the main climb), grade RMSE over 400 m, peak/valley heights,
main-climb summit and gain, total climb and descent, distance, and repeated trail. `engine.js` is a
JavaScript port of `trail_search.py` plus the C engine used for the overnight runs. It was checked
against the Python: identical race profile and features, the same scores to within 0.0003, and the
same beam-search results.

## Trail types

`Ski_trails`, `Dog_mushing` and `Winter_singletracks` can be switched on and off on the page. All other
types (summer single/double track, `Summer_Dog`, and trails with no type) are always included.

## Adding or updating a trail network

`tools/export_network.py` builds `networks/anchorage.json` from the notebook's 3D trail GeoJSON (with
DEM elevations already attached) and the raw GeoJSON (for `Trail_Type`, `Trail_System`, `Label`):

```
cd tools
python export_network.py Anc_trails_3d.geojson Anc_trails_2.geojson ../networks/anchorage.json "Anchorage"
```

It uses the notebook's own Section 1 settings and Section 2A graph builder (`cell1.py`, `cell3.py`, copied
here), so the network is built exactly as in the notebook. Needs Python with numpy, networkx, shapely,
scipy and matplotlib. A different city works the same way: build its 3D GeoJSON with the notebook,
export it, and point `NET_URL` at the top of `app.js` to the new file.
