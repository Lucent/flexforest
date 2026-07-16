# flexforest — agent & style guide

`flexforest` is a retained-mode **forest view** plus a pure **tidy packer**, extending d3-flextree. It draws and animates a forest of keyed nodes — variable-height (threads) or layered (clades) — and knows nothing about what the nodes *mean*. It is consumed as a git submodule by `bluesky-tools` and `clade-viewer`.

## Craft doctrine (shared across all three repos)

Single-developer craft, not a product built to spec. Lean, modern, no frameworks. The browser and its cascade are powerful engines we **leverage, never steamroll**.

- **CSS is a logic/compute engine, not a paint layer.** Anything the cascade can read and act on — selection, mode, motion — lives in CSS (classes, custom properties); JS writes it. Durations, easings, rates, and geometric constants are CSS custom properties and are the **source of truth**. If `0.3s` lives in `var(--ff-glide)`, JS does not also hold it; JS reads it back only when it must compute something CSS can't (an SVG path `d`), per the `--lock`/`--percent` bidirectional pattern. Never move into JS what CSS can own.
- **The DOM is the state store.** Reconcile retained nodes by stable **key**; never build a parallel JS structure restating what the DOM already knows. The painted SVG is the truth for what's on screen.
- **No speculative error handling. No fallbacks. No feature detection.** Trust invariants; let impossible states crash loudly — a visible crash beats a hidden fallback masking a real bug. Validate only at true boundaries (user input, network, external data). Use the newest JS/CSS available; write no compat shims for cases that can't occur here.
- **Minimal, root-cause, no exceptions.** Do exactly the thing; add no code, counter-hacks, or guards. Fix the underlying cause, never the symptom. If the correct implementation needs a special case, the abstraction is wrong — find the cut where design and code are both simple. Kill dead code; don't fix it.
- **Separate compute from apply.** Pure functions compute and return; they don't also mutate the DOM. The packer is pure and runs under Node; the view does the DOM/animation/IO.
- **Comments explain why, not what.** Dense, load-bearing, recording the non-obvious decision or invariant. Don't annotate the obvious.
- **Conventions.** Tabs, not spaces. Single-statement `if`/`else` without braces; multi-line bodies get braces. Named declarations use `function`; arrows for callbacks and one-liners.  ESM only. **Served `.js`/`.css` stay ASCII** (no charset header ⇒ no browser encoding guessing); non-ASCII lives only in charset-declared HTML or as `\u`/CSS escapes.
- **Runtime is no-build; build-time tooling is fine.** Apps serve static files as-is. A dev-time step (esbuild here) is allowed when it emits a plain static artifact built before serving — never a runtime bundler or framework. The one such artifact, `flextree.js`, is gitignored and regenerated from the npm dependency.

## Library boundary — the one rule that keeps it reusable

The library owns **geometry, the SVG node/edge DOM, measurement, the reconcile, the two motion timelines, the camera, and pointer interaction**. It must never learn app vocabulary (posts, quotes, taxa) or touch app state, the URL, or data fetching.

The app supplies, per node key: a **content builder** (`content()` returns the finished card element, built once — measured offscreen, then adopted into the node; never markup strings), a **class** string, and intent via callbacks — `renderNode` / `nodeClass` / `edgeClass` / `onActivate` / `onFold` — and hands over a forest **description** (`nodes, children, roots, crossEdges, sidecars, sidecarEdges`) plus hints (`origin`, `anchorKeys`, `fit`, `collapseFirst`). The app owns data, state, hash, and routing; the library reports user intent and otherwise stays a black box. The app reaches into library DOM only via `getElement(key)`.

## Two-timeline animation — the heart of the view

Two independent timelines per render; do not conflate them:

- **Position (reflow): one synchronized shot, no delay.** Every survivor's `transform` and every edge's `d` are written in one pass and glide together via the CSS transitions, anchored on a chosen survivor so unchanged subtrees don't move. This is the continuity. The camera is on this timeline too: the scene transform is a CSS transition (`--ff-cam` carries each move's duration, 0 while a pointer drags), and JS reads the computed matrix back only to freeze a glide mid-flight.
- **Presence (create/destroy): a ripple.** Only opacity is staggered — JS writes a per-node `--ff-d` (scene-px distance from the wave origin) and CSS turns it into the opacity delay. Entry is declarative (`@starting-style`); exit is `.leave`, and each leaver removes itself when its fade's `transitionend` lands.

**The delay lands on opacity only, never on transform.** That split is structural, not stylistic — it's what makes reflow instant-and-together while appearance ripples. All timing (`--ff-glide`, `--ff-fade`, `--ff-rate`, `--ff-chase`, `--ff-edge-inset`) lives in `flexforest.css`. The library never schedules the ripple with timers; the cascade does, and reports back (`transitionend`) when it's done.

## Files

- `flexforest.js` — the pure packer. DOM-free, deterministic, Node-testable. Per-tree flextree, sidecar gutters folded into the footprint, y-binned skyline tuck, bridge alignment. `layered` config flag: off = each child a gap below its parent's actual bottom (threads); on = global per-depth rows, top-aligned (clades). Same flextree, different `nodeSize`.
- `flexforest-view.js` — the browser view (class `FlexForest`): measure, reconcile, the two timelines, camera, pointers, fold tags, a dormant ResizeObserver for in-place resize.
- `flexforest.css` — the separable default stylesheet: motion + structure only, timing as the source of truth. Colours are the app's.
- `flextree.js` — **build artifact, gitignored.** `npm run build` bundles the d3-flextree npm dependency into it; apps import it directly. A fresh clone must `npm install && npm run build` before serving.

## d3-flextree via npm

Upstream ships ESM *source only* (extensionless imports + a bare `d3-hierarchy` dep; only a UMD `build/` is published), so the browser can't import it unbuilt. We take it as a normal npm dependency and bundle it to one self-contained ESM module:

```
npm install            # d3-flextree (dep) + esbuild (devDep); d3-hierarchy comes transitively
npm run build          # esbuild node_modules/d3-flextree/index.js -> flextree.js (ESM, deps inlined)
```

To update: `npm update d3-flextree` (the lockfile pins the version), then `npm run build`. `flextree.js` is a build artifact, not committed — so consuming apps and the deploy must run the build to materialise it. npm, not a submodule: d3-flextree is a published, versioned package, and `npm update` beats a SHA-pinned source tree.
