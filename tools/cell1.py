# ==============================================================================
# SECTION 1: IMPORTS AND ALL SETTINGS
# Every tunable parameter for the whole notebook lives in this cell.
# Change values here, re-run this cell, then re-run the RUN cell at the bottom.
# ==============================================================================

import os
import io
import json
import math
import time
import heapq
import random
import urllib.request

import gpxpy
import networkx as nx
import numpy as np
import matplotlib.pyplot as plt
import matplotlib.colors as mcolors

from matplotlib.collections import LineCollection
from PIL import Image
from scipy.signal import find_peaks
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra as csgraph_dijkstra
from shapely.geometry import LineString, Point, MultiPoint
from shapely.ops import split, snap


# ==============================================================================
# 1. FILE PATHS
# ==============================================================================

GPX_PATH = (                                    # Target course GPX (the Moab Marathon) whose elevation profile the loop should copy
    r"C:\Users\ratveit\Downloads"
    r"\Hot_damn_Moab_Trail_Marathon_and_Nat_Champs_This_seems_to_be_the_year_of_2nds_but_I_ll_take_it_when_I_can_be_under_the_old_course_record_and_push_Adam_to_a_6min_PR_on_this_course_.gpx"
)
RAW_GEOJSON = r"C:\Users\ratveit\Downloads\Anc_trails_2.geojson"         # Raw 2D Anchorage trail lines; only read when the 3D cache is (re)built
CACHED_3D_GEOJSON = r"C:\Users\ratveit\Downloads\Anc_trails_3d.geojson"  # Trails split at junctions with DEM elevations attached; reused on later runs
DEM_TIF_PATH = "anchorage_dem.tif"              # Name the DEM cache is based on; the elevation grid is saved/loaded as anchorage_dem_terrarium.npz next to it


# ==============================================================================
# 2. TRAIL NETWORK BUILD
# ==============================================================================

FORCE_REBUILD_3D = False        # True = rebuild CACHED_3D_GEOJSON from RAW_GEOJSON (needed after editing trails or the settings below); False = load the cache
SNAP_TOLERANCE_DEG = 0.00018    # Trail ends closer than this (degrees, ~12–15 m here) are snapped together so near-misses become junctions; larger joins more gaps
DENSIFY_SPACING_M = 25.0        # Max spacing (m) between points along each trail before DEM sampling; smaller = more elevation detail, bigger cache
DEM_ZOOM = 12                   # Zoom level of the downloaded Terrarium elevation tiles (12 ≈ 18 m pixels at 61°N); only used when the DEM cache is built
EDGE_SMOOTHING_WINDOW = 5       # Points in the moving average that smooths DEM noise along each trail; larger = smoother profile, less fake climbing
MIN_EDGE_LENGTH_M = 10.0        # Trail pieces shorter than this (m) are treated as connectors: their two ends are merged into one junction (never dropped)


# ==============================================================================
# 3. PROFILE RESOLUTION
# ==============================================================================

PROFILE_STEP_M = 100.0          # Spacing (m) at which the target and the trails are sampled and compared; smaller = sharper climbs matched, slower search
GRADE_STEP_M = 400.0            # Length (m) over which grades are compared in the score; longer = less sensitive to DEM noise
ELEVATION_SMOOTHING_WINDOW = 7  # Points in the moving average that smooths the target GPX elevations (removes GPS jitter); also used for the plotted profiles
ALIGNMENT_MODE = "stretch"      # "stretch" = route is scaled to the target's length before comparing (a 2% longer loop doesn't shift later climbs);
                                # "absolute" = compare mile-for-mile


# ==============================================================================
# 4. ROUTE RULES
# ==============================================================================

MIN_DISTANCE_RATIO = 0.95       # Shortest allowed loop as a fraction of the target distance (0.95 = 5% shorter); loops shorter than this are rejected
MAX_DISTANCE_RATIO = 1.06       # Longest allowed loop as a fraction of the target distance (1.06 = 6% longer); loops longer than this are rejected
MAX_REPEAT_M = 1000              # Total meters of trail the loop may cover more than once (each extra pass counts); hard limit, 0 = never repeat trail
REPEAT_PENALTY_PER_KM = 5.0    # Score added per km of repeated trail, so allowed repeats still count against a loop; only matters when MAX_REPEAT_M > 0
FORCED_START_LATLON = None      # (lat, lon) to force the loop to start/finish at the nearest junction, e.g. (61.1880, -149.7590); None = optimizer chooses


# ==============================================================================
# 5. TARGET FEATURES (climbs and valleys the score pays special attention to)
# ==============================================================================

FEATURE_MIN_PROMINENCE_FT = 200     # A target peak or valley must stand out by at least this many feet to be detected as a feature; lower = more features
FEATURE_WINDOW_MI = 0.6             # A route high/low point within ± this many miles of a target feature counts as matching it; also the width of feature weighting
MANUAL_FEATURES = None              # List of (mile, "peak"/"valley") to use instead of automatic detection, e.g. [(10.0, "valley"), (15.0, "peak")]; None = automatic
MAIN_CLIMB_MILE = None              # Mile of the main climb's summit (e.g. 15.0); None = the highest peak in the target is used


# ==============================================================================
# 6. SCORE WEIGHTS (score is roughly "meters of mismatch"; lower is better)
# ==============================================================================

W_ELEVATION = 1.0               # Weight on the weighted RMSE (m) between route and target relative elevation; the main shape-matching term
HIGH_GROUND_WEIGHT = 2.0        # Extra elevation-error weight where the target is high (up to +2x at the top); 0 = every sample counts equally
FEATURE_WINDOW_WEIGHT = 1.5     # Extra elevation-error weight on samples within FEATURE_WINDOW_MI of any detected peak or valley
MAIN_CLIMB_WINDOW_WEIGHT = 4.0  # Extra elevation-error weight from the main climb's base to its summit; raise to push harder on the mile-15 climb
W_GRADE = 2.0                   # Score added per 1% of grade RMSE (over GRADE_STEP_M); raise to favor matching steepness over exact heights
W_FEATURES = 0.25               # Score added per meter of average height error at the detected peaks/valleys
W_MAIN_CLIMB = 0.6              # Score added per meter of main-climb error (half summit height, half base-to-summit gain); raise if the big climb comes up short
W_GAIN = 40.0                   # Score added per 100% error in total climb (10% off adds 4)
W_LOSS = 20.0                   # Score added per 100% error in total descent (10% off adds 2)
W_DISTANCE = 300.0              # Score added per 100% distance error (2% off adds 6); raise to keep the loop closer to marathon length


# ==============================================================================
# 7. START SELECTION
# ==============================================================================

START_NODES_TO_SEARCH = None     # How many of the best-ranked junctions get a full beam search as the start/finish; more = better coverage, longer run; None = all ~1,370
START_MIN_SPACING_M = 400.0     # Chosen start junctions must be at least this far apart (m) by trail, so the search isn't spent on near-identical starts
REACH_STEP_M = 50.0            # Distance resolution (m) of the table of elevations reachable from each junction; smaller = more precise look-ahead, more memory


# ==============================================================================
# 8. BEAM SEARCH (builds candidate loops from each start)
# ==============================================================================

BEAM_WIDTH = 2000                 # Partial routes kept at each step of the search; larger = explores more options per start, slower (roughly linear)
BEAM_PER_NODE = 10               # Max partial routes ending at the same junction per step; keeps the beam from filling up with tiny variations of one route
BEAM_BUCKET_M = 200.0           # Partial routes only compete with others that have covered about the same distance (within this many m); smaller = fairer, slower
BEAM_CLOSE_SEARCHES = 40         # Near the end of the distance budget, how many of the best partial routes per step search for a way home that reuses no trail
BEAM_COMPLETIONS_PER_START = 30  # Finished loops kept from each start and fully scored; more = more candidates reach the pool
LOOKAHEAD_WEIGHT = 1.0          # How strongly the search penalizes partial routes that can no longer reach the target's upcoming climbs; 0 = old greedy search
LOOKAHEAD_STEP_M = 100.0        # Spacing (m) of the future target points checked by the look-ahead; smaller = more precise, slower
BEAM_REPEAT_EQUIV_ERROR_M = 50.0  # During the beam, each repeated sample is penalized like this many meters of elevation error; only when MAX_REPEAT_M > 0
MAX_BEAM_MINUTES = 180         # Stop starting new beam searches after this many minutes and move on to refinement; None = search all chosen starts


# ==============================================================================
# 9. CANDIDATE POOL
# ==============================================================================

CANDIDATE_POOL_SIZE = 60        # Number of distinct good loops kept from the beam search (only the best REFINE_TOP_CANDIDATES get refined)
CANDIDATE_SIMILARITY_LIMIT = 0.70  # Two loops sharing at least this fraction of their trail count as duplicates (only the better is kept); lower = more variety


# ==============================================================================
# 10. REFINEMENT (simulated annealing with elevation-guided detours)
# ==============================================================================

REFINE_TOP_CANDIDATES = 120      # How many of the best pool loops are refined; more = better chance of a great final loop, longer run
REFINE_ITERATIONS = 400000      # Moves tried per loop per restart (each ~0.2–0.3 ms on this network); more = more thorough polishing
REFINE_RESTARTS = 30              # Independent annealing runs per loop with different random seeds; the best result is kept
ANNEAL_INITIAL_TEMPERATURE = 4.0  # Starting temperature: how much worse (in score) a move can be and still be accepted early on, so it can escape local optima
ANNEAL_FINAL_TEMPERATURE = 0.05   # Ending temperature: near the end almost only improvements are accepted (cools geometrically from initial to final)
REROUTE_MAX_SEGMENT_M = 6000.0  # Longest stretch (m) of the loop that a single detour/shortcut move can replace
DETOUR_LENGTH_RANGE = (0.5, 1.8)  # Allowed length of a new stretch as a multiple of the stretch it replaces (min, max)
GUIDED_VIA_SIGMA_M = 30.0       # How closely (m) guided detours aim for the elevation the target wants at that point; smaller = pickier aiming
MOVE_PROBABILITIES = {          # Relative chance each refinement move is tried (don't need to sum to 1; set one to 0 to disable it)
    "guided_detour": 0.50,      # Reroute a stretch through a junction at the elevation the target wants there
    "random_detour": 0.15,      # Reroute a stretch through a random junction that gives a suitable length
    "shortcut": 0.15,           # Replace a stretch with the shortest path that uses no trail already in the loop
    "rotate_start": 0.15,       # Start the same loop at a different junction (ignored when FORCED_START_LATLON is set)
    "reverse": 0.05,            # Run the whole loop in the opposite direction
}


# ==============================================================================
# 11. RANDOMNESS AND LOGGING
# ==============================================================================

RANDOM_SEED = 69                # Seed for all random choices; same seed + same settings = same result; change it to get a different run
PRINT_EVERY_STARTS = 10         # Print a progress line after every this many beam-search starts
PRINT_TRAIL_BREAKDOWN = True    # Print the turn-by-turn list of trails (distance, grade, climb) for the winning loop
MERGE_BREAKDOWN_BY_NAME = True  # In that list, combine consecutive pieces of the same trail into one line


# ==============================================================================
# 12. VISUALIZATION
# ==============================================================================

METERS_TO_FEET = 3.28084        # Unit conversion used in printouts and plots (leave as is)
METERS_TO_MILES = 1 / 1609.344  # Unit conversion used in printouts and plots (leave as is)
MAP_TRAIL_COLOR = "#B8B8B8"     # Color of the background trail network on the map
MAP_TRAIL_WIDTH = 0.65          # Line width of the background trails on the map
ROUTE_WIDTH = 3.5               # Line width of the winning loop on the map
ROUTE_COLORMAP = "RdYlGn_r"     # Matplotlib colormap for coloring the loop by grade (red = climbing, green = descending)
FIGURE_SIZE = (16, 12)          # Figure size in inches (width, height)
FIGURE_DPI = 120                # Figure resolution in dots per inch


# ==============================================================================
# 13. PARALLEL PROCESSING
# ==============================================================================

PARALLEL = True                 # True = run beam searches and refinements on several CPU cores at once (needs trail_search.py next to this notebook)
N_WORKERS = None                # Number of worker processes; None = all CPU cores minus one (keeps the computer responsive); 1 = same as PARALLEL = False


random.seed(RANDOM_SEED)
np.random.seed(RANDOM_SEED)
print("Configuration loaded.")
