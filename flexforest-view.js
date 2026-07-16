// flexforest-view -- the retained-mode forest view. Owns the SVG node/edge DOM, height
// measurement, the reconcile (keep / move / create / destroy), the camera, and pointer
// interaction. It knows nothing about posts, quotes, or clades: the app hands it a forest
// description plus, per key, a builder for the finished card element and a class string;
// the library builds each card once, measures it, adopts it, and packs (via flexforest),
// draws, and animates the diff.
//
// Two timelines, exactly as the page always did them -- only the scheduling moved into CSS:
//   - position (node transform + edge `d`) is written in one synchronous pass and glides
//     in one shot (no delay) -- survivors and their lines flow to their final places
//     together, anchored on a chosen survivor so unchanged subtrees don't move at all;
//   - presence (opacity) ripples outward from the wave origin -- each node/edge carries a
//     per-element --ff-d (its scene-px distance from the origin) and CSS turns that into
//     its opacity delay. Entry is declarative (@starting-style fades a fresh element in by
//     itself); exit is .leave, and a leaver removes itself when its fade's transitionend
//     lands. The library never schedules the ripple with timers; the cascade does.
//     Durations/easing/rate live in flexforest.css and are the source of truth.
import { packForest } from "./flexforest.js";

const SVGNS = "http://www.w3.org/2000/svg";

export class FlexForest {
	// svg: the <svg> element. opts:
	//   config:     {nodeW, hGap, vGap, sideGap, sideVGap}
	//   renderNode: key -> {content, className, contentKey, dbl?, downFold?, upFold?}
	//               content = () => Element, the finished card (it carries its own class, so
	//               the measurer and the foreignObject style it identically); called once per
	//               card life -- the element is measured offscreen, then adopted into the
	//               node. className = classes for the node <g>; contentKey = measure/skip-
	//               rebuild cache key; downFold/upFold = fold-tag label strings (omit for no tag).
	//   nodeClass:  key -> string   (the node <g> class only; used by refresh() to restyle
	//               on focus/search changes without rebuilding content)
	//   edgeClass:  ({from,to,kind}) -> string   (kind: "child"|"cross"|"sidecar")
	//   onActivate: (key, ev)        a node was tapped (ev may be {longPress:true})
	//   onFold:     (key, dir)       a fold tag was clicked (dir: "down"|"up")
	constructor(svg, opts) {
		this.svg = svg;
		this.opts = opts;
		this.config = opts.config;
		svg.classList.add("ff-graph");
		this.scene = this._el("g", {class: "ff-scene"}, svg);
		this.edgeLayer = this._el("g", {}, this.scene);
		this.nodeLayer = this._el("g", {}, this.scene);
		this.nodeEls = {};
		this.edgeItems = [];
		this._settleUntil = 0;   // when the in-flight ripple lands; gates the resize refit
		this._lastScene = null;
		this.lastPos = null; this.lastH = null; this.lastBounds = null;

		// camera
		this.tx = 0; this.ty = 0; this.scale = 1;
		this.userMoved = false;
		this.applyTransform();   // resting pose, so stopCam's matrix read-back always parses

		// offscreen staging ground: unknown-height cards are parked here (all writes), read
		// in one flush (all reads), then adopted into their nodes -- built once, never rebuilt
		this.measurer = document.createElement("div");
		this.measurer.style.cssText = `position:absolute;left:-9999px;top:0;width:${this.config.nodeW}px;visibility:hidden`;
		document.body.appendChild(this.measurer);
		this._hcache = {};

		// content height can change after layout (a card expands); reflow when it does.
		// Dormant where content is immutable -- the observed size simply never changes.
		this._ro = new ResizeObserver((entries) => {
			for (const e of entries) {
				const key = e.target.__ffkey;
				if (key != null) this._onResize(key);
			}
		});

		this._bindPointers();
	}

	// ---------- small helpers ----------
	_el(tag, attrs, parent) {
		const n = document.createElementNS(SVGNS, tag);
		for (const k in attrs) n.setAttribute(k, attrs[k]);
		if (parent) parent.appendChild(n);
		return n;
	}
	_css(name) { return getComputedStyle(this.svg).getPropertyValue(name).trim(); }
	_cssNum(name) { return parseFloat(this._css(name)); }
	_cssTime(name) { const v = this._css(name); return v.endsWith("ms") ? parseFloat(v) : parseFloat(v) * 1000; }

	getElement(key) { return this.nodeEls[key]; }

	// ---------- the one entry point ----------
	// scene = { nodes:Set, children:key->[key], roots:[key], crossEdges:[{from,to}],
	//           sidecars:[{key,anchor,side}], sidecarEdges:[{anchor,key,side}],
	//           origin, anchorKeys:[key], fit?:bool (default true), collapseFirst?:bool,
	//           fitKeys?:[key] (when autofit is engaged, frame just these -- e.g. an opened node
	//           plus its new children -- instead of the whole forest) }
	// Returns a Promise that settles when the animation is done.
	update(scene) {
		this._finalizeAnim();
		this._lastScene = scene;
		const {nodes, sidecars, origin, anchorKeys, fit = true, collapseFirst} = scene;

		// Per-key spec (only the keys actually shown). Cards with unknown heights are built
		// now and parked in the measurer -- all writes first, then one flush serves every
		// offsetHeight read. Each built element rides its spec (spec.el) and is adopted by
		// _fillNode, so a card is constructed exactly once.
		this.measurer.replaceChildren();   // orphans from an interrupted collapse cycle
		const specs = {}, H = {};
		const spec = (k) => {
			if (k in specs) return;
			const s = specs[k] = this.opts.renderNode(k);
			if (!(s.contentKey in this._hcache)) this.measurer.appendChild(s.el = s.content());
		};
		for (const k of nodes) spec(k);
		for (const s of sidecars) spec(s.key);
		for (const k in specs) {
			const s = specs[k];
			H[k] = s.el ? (this._hcache[s.contentKey] = s.el.offsetHeight) : this._hcache[s.contentKey];
		}

		// pack, then fold node + sidecar positions into one geometry map
		const {pos, sidecarPos, bounds} = packForest(
			{nodes, children: scene.children, roots: scene.roots, crossEdges: scene.crossEdges, sidecars},
			(k) => H[k], this.config);
		const geo = {};
		for (const k of nodes) geo[k] = pos[k];
		for (const s of sidecars) geo[s.key] = sidecarPos[s.key];

		// anchor: shift the whole layout so a chosen survivor keeps its scene pose, so
		// unchanged subtrees don't move and the view stays nailed to what the user acted on
		const ref = (anchorKeys || []).find(k => this.nodeEls[k] && geo[k]);
		if (ref) {
			const g = this.nodeEls[ref], dx = g.__x - geo[ref].x, dy = g.__y - geo[ref].y;
			if (dx || dy) {
				for (const k in geo) { geo[k].x += dx; geo[k].y += dy; }
				bounds[0] += dx; bounds[1] += dy; bounds[2] += dx; bounds[3] += dy;
			}
		}

		// collapse choreography: fade the leavers out as a wave FIRST, then close the gap
		// in one reflow -- survivors never glide through still-visible fading nodes. The
		// sweep resolves when the last leaver's fade lands (each removes itself).
		if (collapseFirst) {
			const leavers = Object.keys(this.nodeEls).filter(k => !geo[k]);
			if (leavers.length) {
				this._settleUntil = Infinity;   // hold the refit gate through the sweep; _settle re-arms it
				return this._leaveSweep(leavers, origin).then(() =>
					this._settle(this._applyReconcile(scene, specs, H, geo, bounds)));
			}
		}
		return this._settle(this._applyReconcile(scene, specs, H, geo, bounds));
	}

	// The settle notification: when the slowest delayed fade + glide lands. Derived from
	// the same cascade constants that scheduled it (the sanctioned read-back); nothing
	// destructive hangs on it -- leavers remove themselves on their own transitionend.
	_settle(ms) {
		this._settleUntil = performance.now() + ms;
		return new Promise((res) => setTimeout(res, ms));
	}

	// Recompute the class string for every painted node -- focus/search highlight changes --
	// with no relayout, no measure, no content rebuild. Uses the cheap nodeClass callback
	// rather than renderNode (whose card builder we don't need here).
	refresh() {
		for (const k in this.nodeEls)
			this.nodeEls[k].setAttribute("class", "node " + (this.opts.nodeClass(k) || ""));
	}

	fit() { if (this.lastBounds) this.fitTo(this.lastBounds, this._cssTime("--ff-glide")); }

	// Bounding box (top-left .. bottom-right, scene coords) of a subset of keys.
	_boundsOf(keys, geo, H) {
		const nodeW = this.config.nodeW;
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const k of keys) {
			const p = geo[k];
			minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
			maxX = Math.max(maxX, p.x + nodeW); maxY = Math.max(maxY, p.y + H[k]);
		}
		return [minX, minY, maxX, maxY];
	}

	// ---------- reconcile (the draw pass) ----------
	_applyReconcile(scene, specs, H, geo, bounds) {
		// Cascade constants, read before any insertion: getComputedStyle flushes style, and
		// a flush between a fresh node's insertion and its --ff-d write would start its
		// @starting-style fade with zero delay. One read here, then hands off the cascade
		// until _stagger has written every delay.
		const css = {inset: this._cssNum("--ff-edge-inset"), rate: this._cssNum("--ff-rate"),
			chase: this._cssNum("--ff-chase"), glide: this._cssTime("--ff-glide")};
		const {nodes, sidecars, origin, fit = true} = scene;
		const items = [];
		for (const k of nodes) items.push({k, x: geo[k].x, y: geo[k].y, h: H[k], spec: specs[k]});
		for (const s of sidecars) items.push({k: s.key, x: geo[s.key].x, y: geo[s.key].y, h: H[s.key], spec: specs[s.key]});
		const want = new Set(items.map(i => i.k));
		const added = [], removed = [];
		for (const i of items) if (!this.nodeEls[i.k]) added.push(i.k);
		for (const k in this.nodeEls) if (!want.has(k)) removed.push(k);

		// keep / move / create -- every transform is written here, one shot
		for (const i of items) {
			let g = this.nodeEls[i.k];
			if (!g) { g = this._makeNode(i.k); this.nodeLayer.appendChild(g); this.nodeEls[i.k] = g; }
			this._fillNode(g, i.k, i.h, i.spec);
			g.style.transform = `translate(${i.x}px,${i.y}px)`;
			g.__x = i.x; g.__y = i.y; g.__h = i.h;
		}

		this._reconcileEdges(scene, geo, H, specs, css.inset);
		this.lastPos = geo; this.lastH = H; this.lastBounds = bounds;
		// when the app names a subset to frame (an expand: the opened node + its new descendants),
		// autofit targets that region instead of the whole tree
		const fitBounds = scene.fitKeys && scene.fitKeys.length ? this._boundsOf(scene.fitKeys, geo, H) : null;

		// A wholly-unrelated swap (everything new) has no framing worth preserving; re-arm
		// autofit and just build the new map, clearing the old at once.
		const replace = added.length > 0 && removed.length > 0;
		if (replace && added.length === items.length) {
			this.userMoved = false;
			this._dropLeavers(removed);
			return this._stagger(added, [], origin, false, bounds, fit, fitBounds, css);
		}
		return this._stagger(added, removed, origin, replace, bounds, fit, fitBounds, css);
	}

	_reconcileEdges(scene, geo, H, specs, inset) {
		const {children, crossEdges, sidecarEdges} = scene;
		const nodeW = this.config.nodeW;
		const old = {};
		for (const it of this.edgeItems) old[`${it.a}|${it.b}`] = it.el;
		const seen = new Set();
		this.edgeItems = [];
		const setEdge = (a, b, d, cls) => {
			const key = `${a}|${b}`;
			seen.add(key);
			let p = old[key];
			const fresh = !p;
			if (p) { p.setAttribute("d", d); p.setAttribute("class", cls); }
			else p = this._el("path", {d, class: cls}, this.edgeLayer);
			this.edgeItems.push({el: p, a, b, fresh});
		};
		// structural parent -> child edges, clearing each node's fold tag by --ff-edge-inset
		for (const k in children) for (const c of children[k]) {
			const pa = geo[k], pb = geo[c];
			const y0 = pa.y + H[k] + (specs[k].downFold != null ? inset : 0);
			const y1 = pb.y - (specs[c].upFold != null ? inset : 0);
			const x1 = pa.x + nodeW / 2, x2 = pb.x + nodeW / 2;
			const dy = y1 - y0, co = Math.max(20, Math.abs(dy) * 0.4);
			setEdge(k, c, `M ${x1} ${y0} C ${x1} ${y0 + co}, ${x2} ${y1 - co}, ${x2} ${y1}`, this._edgeClass(k, c, "child"));
		}
		for (const {from, to} of crossEdges)
			setEdge(from, to, this._quoteCurve(geo[from], geo[to], H[from], H[to]), this._edgeClass(from, to, "cross"));
		for (const e of sidecarEdges) {
			const d = e.side === "right" ? this._quoteCurve(geo[e.anchor], geo[e.key], H[e.anchor], H[e.key])
				: this._quoteCurve(geo[e.key], geo[e.anchor], H[e.key], H[e.anchor]);
			setEdge(e.anchor, e.key, d, this._edgeClass(e.anchor, e.key, "sidecar"));
		}
		for (const key in old) if (!seen.has(key)) old[key].remove();
	}
	_edgeClass(from, to, kind) { return this.opts.edgeClass ? this.opts.edgeClass({from, to, kind}) : "edge"; }

	// ---------- the presence ripple (CSS-scheduled) ----------
	// Writes a per-node --ff-d (effective scene distance from the origin); the cascade turns
	// it into each element's opacity delay -- fresh elements fade in via @starting-style,
	// leavers fade out via .leave and remove themselves when the fade lands. Removals
	// retract leaves-first, builds grow outward trailing the destroy by --ff-chase; a full
	// swap clears centre-first. Returns the settle time for the caller's notification.
	_stagger(added, removed, originKey, replace, bounds, fit, fitBounds, css) {
		const nodeW = this.config.nodeW;
		const origin = this.nodeEls[originKey] || this.nodeEls[added[0]] || this.nodeEls[removed[0]];
		const ffd = {};
		if (origin) {
			const cx = origin.__x + nodeW / 2, cy = origin.__y + origin.__h / 2;
			const dist = (k) => { const g = this.nodeEls[k]; return Math.hypot(g.__x + nodeW / 2 - cx, g.__y + g.__h / 2 - cy); };
			const maxRem = removed.reduce((m, k) => Math.max(m, dist(k)), 0);
			for (const k of removed) ffd[k] = replace ? dist(k) : (maxRem - dist(k));
			const buildBase = removed.length ? css.chase / css.rate : 0;   // chase, expressed in distance units
			for (const k of added) ffd[k] = buildBase + dist(k);
			const vals = Object.values(ffd);
			if (vals.length) { const m = vals.reduce((a, b) => Math.min(a, b), Infinity); for (const k in ffd) ffd[k] -= m; }   // earliest starts now
		}
		const addedSet = new Set(added);
		for (const k of added) this.nodeEls[k].style.setProperty("--ff-d", ffd[k] || 0);
		// new edges fade in after whichever endpoint they wait on
		for (const it of this.edgeItems) if (it.fresh) {
			const en = addedSet.has(it.a) ? it.a : (addedSet.has(it.b) ? it.b : null);
			it.el.style.setProperty("--ff-d", en ? (ffd[en] || 0) : 0);
		}
		for (const k of removed) {
			const g = this.nodeEls[k];
			g.style.setProperty("--ff-d", ffd[k] || 0);
			g.classList.add("leave");
			this._fadeOut(g, k);
		}
		const maxDelay = Object.values(ffd).reduce((m, v) => Math.max(m, v), 0) * css.rate;
		const settle = maxDelay + css.glide;
		if (fit && !this.userMoved) {
			if (fitBounds) this.frameRegion(fitBounds, settle);   // frame just the opened subset
			else if (bounds) this.fitTo(bounds, settle);          // frame the whole forest
		}
		return settle;
	}

	// Fade a set of nodes (and the edges touching them) out as a wave, outer-first around
	// an origin. Resolves when every leaver's fade has landed (each removes itself); the
	// caller then reflows the survivors. The faded edges sit at opacity 0 until the
	// reconcile's edge diff drops them.
	_leaveSweep(leavers, originKey) {
		const set = new Set(leavers), nodeW = this.config.nodeW;
		const origin = this.nodeEls[originKey];
		const cx = origin.__x + nodeW / 2, cy = origin.__y + origin.__h / 2;
		const dist = (k) => { const g = this.nodeEls[k]; return Math.hypot(g.__x + nodeW / 2 - cx, g.__y + g.__h / 2 - cy); };
		const maxD = leavers.reduce((m, k) => Math.max(m, dist(k)), 0);
		for (const it of this.edgeItems) if (set.has(it.a) || set.has(it.b)) {
			const lk = set.has(it.a) ? it.a : it.b;
			it.el.style.setProperty("--ff-d", maxD - dist(lk));
			it.el.classList.add("leave");
		}
		return Promise.all(leavers.map(k => {
			const g = this.nodeEls[k];
			g.style.setProperty("--ff-d", maxD - dist(k));
			g.classList.add("leave");
			return this._fadeOut(g, k);
		}));
	}

	// A leaver owns its own exit: it removes itself the moment its opacity fade lands. The
	// cascade is the schedule; no timer re-derives it. An already-invisible leaver (still
	// waiting out its own entry delay) exits at once -- a 0 -> 0 opacity change creates no
	// transition, so there would be no transitionend to wait for.
	_fadeOut(g, key) {
		if (getComputedStyle(g).opacity === "0") { this._unobserve(g); g.remove(); delete this.nodeEls[key]; return Promise.resolve(); }
		return new Promise((res) => g.addEventListener("transitionend", (e) => {
			if (e.target !== g || e.propertyName !== "opacity") return;
			this._unobserve(g); g.remove(); delete this.nodeEls[key];
			res();
		}));
	}

	_dropLeavers(list) { for (const k of list) { const g = this.nodeEls[k]; if (g) { this._unobserve(g); g.remove(); delete this.nodeEls[k]; } } }

	// Settle any in-flight animation before a new reconcile: in-flight leavers exit now
	// (removal cancels their transitions, so the pending transitionend removals die with
	// them). Entering elements need nothing -- an interrupted fade-in just keeps fading on
	// the surviving element.
	_finalizeAnim() {
		for (const k in this.nodeEls) {
			const g = this.nodeEls[k];
			if (g.classList.contains("leave")) { this._unobserve(g); g.remove(); delete this.nodeEls[k]; }
		}
	}

	// ---------- node + edge drawing ----------
	// A node's <g> persists across renders (so survivors glide and adds/removes ripple), so
	// creation (the click handler, once) is split from fill (innards + class, every render).
	_makeNode(key) {
		const g = this._el("g", {"data-key": key});
		g.addEventListener("click", (ev) => {
			if (this._didDrag) return;
			this.opts.onActivate(key, ev);
		});
		return g;
	}

	_fillNode(g, key, h, spec) {
		g.setAttribute("class", "node " + (spec.className || ""));
		// A survivor whose card is unchanged keeps its painted DOM -- the DOM is the store
		// (a playing video survives relayout; the ResizeObserver stays attached). Identity
		// is contentKey -- the same key the measure cache already trusts -- plus the parts
		// built outside the card: height, fold labels, the double box.
		const o = g.__spec;
		if (o && o.contentKey === spec.contentKey && g.__h === h && o.downFold === spec.downFold
			&& o.upFold === spec.upFold && o.dbl === spec.dbl) return;
		g.__spec = spec;
		if (g.__content) this._ro.unobserve(g.__content);            // stop watching the card we're about to discard
		g.replaceChildren();                                          // wipe innards (keeps the click handler on g)
		this._el("rect", {width: this.config.nodeW, height: h}, g);   // box border/fill (CSS colours + rx)
		if (spec.dbl) this._el("rect", {x: 3, y: 3, width: this.config.nodeW - 6, height: h - 6, class: "dbl"}, g);
		const fo = this._el("foreignObject", {x: 0, y: 0, width: this.config.nodeW, height: h}, g);
		const art = spec.el || spec.content();   // adopt the measured card; build only if the height was already cached
		fo.appendChild(art);
		art.__ffkey = key;
		this._ro.observe(art);
		g.__content = art;
		if (spec.downFold != null) this._foldTag(g, key, "down", h, spec.downFold);
		if (spec.upFold != null) this._foldTag(g, key, "up", 0, spec.upFold);
	}

	_unobserve(g) { if (g.__content) this._ro.unobserve(g.__content); }

	// A fold tag: an HTML pill in a 1x1 foreignObject pinned to the midpoint of the node's
	// top/bottom edge; the tail points the way the fold eats the tree (down = subtree below
	// hidden, up = ancestors above). The browser sizes the label and the cascade centres it
	// and draws the tail (see .ctoggle in flexforest.css) -- no JS text metrics. Clicking
	// reports to the app, which decides what to hide and re-issues update().
	_foldTag(g, key, dir, y, label) {
		const fo = this._el("foreignObject", {x: this.config.nodeW / 2, y, width: 1, height: 1, class: "ctfo"}, g);
		const t = document.createElement("div");
		t.className = "ctoggle " + dir;
		t.textContent = label;
		fo.appendChild(t);
		t.addEventListener("click", (ev) => { ev.stopPropagation(); this.opts.onFold(key, dir); });
	}

	// Quote/cross/sidecar edge from box s to box d. Leaves s in any direction, arrives within
	// 30 deg of perpendicular to the face it lands on so the arrowhead reads as aimed.
	_quoteCurve(s, d, hs, hd) {
		const nodeW = this.config.nodeW, EDGE_OFF = 14, STAGGER = 16;
		const scx = s.x + nodeW / 2, scy = s.y + hs / 2;
		const dcx = d.x + nodeW / 2, dcy = d.y + hd / 2;
		const dist = Math.hypot(dcx - scx, dcy - scy) || 1;
		const onFace = (c, half, base, dir) => { const lim = half - 6; return c + Math.max(-lim, Math.min(lim, base + dir)); };
		let p1, p2, into;
		if (Math.abs(dcx - scx) >= Math.abs(dcy - scy)) {
			const o = STAGGER * (dcy - scy) / dist;
			p1 = {x: dcx >= scx ? s.x + nodeW : s.x, y: onFace(scy, hs / 2, EDGE_OFF, o)};
			p2 = {x: dcx >= scx ? d.x : d.x + nodeW, y: onFace(dcy, hd / 2, -EDGE_OFF, -o)};
			into = {x: dcx >= scx ? 1 : -1, y: 0};
		} else {
			const o = STAGGER * (dcx - scx) / dist;
			p1 = {x: onFace(scx, nodeW / 2, EDGE_OFF, o), y: dcy >= scy ? s.y + hs : s.y};
			p2 = {x: onFace(dcx, nodeW / 2, -EDGE_OFF, -o), y: dcy >= scy ? d.y : d.y + hd};
			into = {x: 0, y: dcy >= scy ? 1 : -1};
		}
		const span = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
		const k = Math.min(span * 0.4, 60);
		const intoA = Math.atan2(into.y, into.x);
		let dev = Math.atan2(p2.y - p1.y, p2.x - p1.x) - intoA;
		dev = Math.atan2(Math.sin(dev), Math.cos(dev));
		const depA = intoA + dev * 0.7;
		const c1 = {x: p1.x + Math.cos(depA) * k, y: p1.y + Math.sin(depA) * k};
		const arrA = intoA + Math.max(-Math.PI / 6, Math.min(Math.PI / 6, dev));
		const c2 = {x: p2.x - Math.cos(arrA) * k, y: p2.y - Math.sin(arrA) * k};
		return `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p2.x} ${p2.y}`;
	}

	// ---------- in-place resize ----------
	// A node's content grew/shrank (a card expanded): re-measure it, re-pack the retained
	// scene, and glide everything to the new positions in one shot, rippling nothing.
	_onResize(key) {
		const g = this.nodeEls[key];
		if (!g || !this._lastScene || g.classList.contains("leave")) return;
		const fresh = g.__content.offsetHeight;
		if (Math.abs(fresh - g.__h) < 1) return;
		this._hcache[g.__spec.contentKey] = fresh;
		this.update({...this._lastScene, origin: key, anchorKeys: [key], fit: true, collapseFirst: false});
	}

	// ---------- camera ----------
	// The scene transform is a CSS transition (.ff-scene in flexforest.css): JS writes the
	// target pose plus a per-move duration (--ff-cam, ms) and the cascade glides. Duration
	// 0 tracks the pointer; programmatic moves pass the glide/settle time, so the camera
	// and the node reflow start in the same style pass and land together. Freezing a glide
	// mid-flight is the one thing CSS can't hand back declaratively, so stopCam reads the
	// animated matrix and re-writes it as the resting pose (the --lock read-back pattern).
	applyTransform(ms = 0) {
		this.scene.style.setProperty("--ff-cam", ms);
		this.scene.style.transform = `translate(${this.tx}px,${this.ty}px) scale(${this.scale})`;
	}
	stopCam() {
		const m = new DOMMatrix(getComputedStyle(this.scene).transform);
		this.tx = m.e; this.ty = m.f; this.scale = m.a;
		this.applyTransform();
	}
	animateTo(nx, ny, ns, ms = this._cssTime("--ff-glide")) {
		this.tx = nx; this.ty = ny; this.scale = ns;
		this.applyTransform(ms);
	}
	fitTo(bounds, ms) {
		const [minX, minY, maxX, maxY] = bounds;
		this.userMoved = false;
		const rect = this.svg.getBoundingClientRect();
		const w = maxX - minX, h = maxY - minY, margin = 40;
		const ns = Math.max(0.05, Math.min((rect.width - margin) / w, (rect.height - margin) / h, 1.4));
		const nx = (rect.width - w * ns) / 2 - minX * ns;
		const ny = Math.max(margin / 2, (rect.height - h * ns) / 2) - minY * ns;
		this.animateTo(nx, ny, ns, ms);
	}
	// Bring a region (a subset's bounds) into view without refitting the whole forest: zoom out
	// only if it doesn't fit at the current scale (never zoom in), then pan the minimum to seat
	// it inside the margins -- so expanding a node scrolls down to its new children. Leaves
	// userMoved untouched (only called while autofit is engaged).
	frameRegion(bounds, ms) {
		const [minX, minY, maxX, maxY] = bounds;
		const rect = this.svg.getBoundingClientRect(), m = 40;
		const w = maxX - minX, h = maxY - minY;
		const ns = Math.min(this.scale, Math.min((rect.width - 2 * m) / w, (rect.height - 2 * m) / h, 1.4));
		if (ns < this.scale) {                            // too big at the current zoom: zoom out and centre it
			const nx = (rect.width - w * ns) / 2 - minX * ns;
			const ny = (rect.height - h * ns) / 2 - minY * ns;
			this.animateTo(nx, ny, ns, ms);
			return;
		}
		const x1 = minX * ns + this.tx, y1 = minY * ns + this.ty;   // fits at the current scale: pan minimally
		const x2 = maxX * ns + this.tx, y2 = maxY * ns + this.ty;
		let dx = 0, dy = 0;
		if (x1 < m) dx = m - x1; else if (x2 > rect.width - m) dx = rect.width - m - x2;
		if (y1 < m) dy = m - y1; else if (y2 > rect.height - m) dy = rect.height - m - y2;
		if (dx || dy) this.animateTo(this.tx + dx, this.ty + dy, ns, ms);
	}
	// Pan just enough to bring a node fully into view; if already visible, do nothing.
	panIntoView(key) {
		const p = this.lastPos && this.lastPos[key];
		if (!p) return;
		const h = this.lastH[key], m = 40, rect = this.svg.getBoundingClientRect(), nodeW = this.config.nodeW;
		const x1 = p.x * this.scale + this.tx, y1 = p.y * this.scale + this.ty;
		const x2 = x1 + nodeW * this.scale, y2 = y1 + h * this.scale;
		let dx = 0, dy = 0;
		if (x1 < m) dx = m - x1; else if (x2 > rect.width - m) dx = rect.width - m - x2;
		if (y1 < m) dy = m - y1; else if (y2 > rect.height - m) dy = rect.height - m - y2;
		if (dx || dy) this.animateTo(this.tx + dx, this.ty + dy, this.scale);
	}
	zoomAt(factor, px, py) {
		this.stopCam();
		const ns = Math.max(0.05, Math.min(3, this.scale * factor));
		this.tx = px - (px - this.tx) * (ns / this.scale);
		this.ty = py - (py - this.ty) * (ns / this.scale);
		this.scale = ns;
		this.applyTransform();
		this.userMoved = true;
	}

	// ---------- pointer interaction (mouse / touch / pen) ----------
	_bindPointers() {
		const svg = this.svg;
		this._panning = false; this._didDrag = false;
		this._startX = 0; this._startY = 0; this._startTx = 0; this._startTy = 0;
		this._longPress = null;
		this._pointers = new Map();
		this._pinchDist = 0; this._pinchMx = 0; this._pinchMy = 0;
		const cancelLong = () => { if (this._longPress) { clearTimeout(this._longPress); this._longPress = null; } };
		const startPinch = () => {
			const [a, b] = [...this._pointers.values()];
			const rect = svg.getBoundingClientRect();
			this._pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
			this._pinchMx = (a.x + b.x) / 2 - rect.left;
			this._pinchMy = (a.y + b.y) / 2 - rect.top;
		};

		svg.addEventListener("pointerdown", (e) => {
			this.stopCam();
			cancelLong();
			this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
			if (this._pointers.size >= 2) { this._panning = false; startPinch(); return; }
			this._didDrag = false;
			this._startX = e.clientX; this._startY = e.clientY; this._startTx = this.tx; this._startTy = this.ty;
			const node = e.target.closest(".node");
			this._panning = !node;
			if (this._panning) svg.classList.add("grabbing");
			else if (!(e.ctrlKey || e.metaKey || e.shiftKey) && !e.target.closest("a, button, .ctoggle")) {
				const key = node.dataset.key;
				this._longPress = setTimeout(() => { this._longPress = null; this._didDrag = true; this.opts.onActivate(key, {longPress: true}); }, 500);
			}
		});
		window.addEventListener("pointermove", (e) => {
			if (!this._pointers.has(e.pointerId)) return;
			this._pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
			if (this._pointers.size >= 2) {
				const [a, b] = [...this._pointers.values()];
				const rect = svg.getBoundingClientRect();
				const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
				const mx = (a.x + b.x) / 2 - rect.left, my = (a.y + b.y) / 2 - rect.top;
				this.zoomAt(dist / this._pinchDist, mx, my);
				this.tx += mx - this._pinchMx; this.ty += my - this._pinchMy;
				this.applyTransform();
				this._pinchDist = dist; this._pinchMx = mx; this._pinchMy = my;
				this._didDrag = true;
			} else {
				const dx = e.clientX - this._startX, dy = e.clientY - this._startY;
				if (Math.abs(dx) + Math.abs(dy) > 3) { this._didDrag = true; cancelLong(); }
				if (this._panning) { this.tx = this._startTx + dx; this.ty = this._startTy + dy; this.applyTransform(); this.userMoved = true; }
			}
		});
		const endPointer = (e) => {
			cancelLong();
			this._pointers.delete(e.pointerId);
			if (this._pointers.size === 1) {
				const [p] = [...this._pointers.values()];
				this._panning = true; this._didDrag = true;
				this._startX = p.x; this._startY = p.y; this._startTx = this.tx; this._startTy = this.ty;
			} else if (this._pointers.size === 0) {
				this._panning = false; svg.classList.remove("grabbing");
			}
		};
		window.addEventListener("pointerup", endPointer);
		window.addEventListener("pointercancel", endPointer);
		svg.addEventListener("wheel", (e) => {
			e.preventDefault();
			const rect = svg.getBoundingClientRect();
			this.zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - rect.left, e.clientY - rect.top);
		}, {passive: false});

		// SVG box changed (resize, sidebar toggle): refit unless the user framed something or
		// the ripple is still landing (a snap would cut across the animation).
		new ResizeObserver(() => { if (!this.userMoved && performance.now() >= this._settleUntil && this.lastBounds) this.fitTo(this.lastBounds, 0); }).observe(svg);
	}
}
