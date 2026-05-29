// flexforest -- pure forest packer, extending flextree. No DOM, no app vocabulary:
// keys are opaque, heights are handed in, gaps come from config. Deterministic given
// (description, heights, config), so it runs and tests under Node.
//
// It packs a forest of variable-height tidy trees:
//   - each tree is laid out upright by flextree (van der Ploeg non-layered tidy tree);
//   - "sidecars" sit beside a node (left/right gutter) and are folded into that node's
//     reserved footprint (allocW), so flextree's own contour separation keeps neighbouring
//     subtrees clear of them -- collision avoidance falls out, with no separate pass;
//   - trees are tucked side by side against a y-binned skyline so a short tree nestles
//     into a tall neighbour's vertical gap instead of reserving a bounding-box column;
//   - a cross-link between two trees shifts the newcomer in y so the link runs straight
//     across (bridge alignment), and picks the tuck side from the partner's x.
import { flextree } from "./flextree.js";

// desc = { nodes:Set<key>, children:key->[key], roots:[key] (ordered),
//          crossEdges:[{from,to}], sidecars:[{key,anchor,side:"left"|"right"}] }
// heightOf(key) -> px. config = { nodeW, hGap, vGap, sideGap, sideVGap, layered? }.
// layered (default off): pack every node at a depth into one row sized to the tallest node
// at that depth (globally), top-aligned -- depth reads as rows. Off = variable-height: each
// child sits a gap below its parent's actual bottom (van der Ploeg non-layered tidy tree).
// Returns { pos:key->{x,y} (top-left), sidecarPos:key->{x,y}, bounds:[minX,minY,maxX,maxY] }.
export function packForest(desc, heightOf, config) {
	const {nodes, children, roots, crossEdges, sidecars} = desc;
	const {nodeW, hGap, vGap, sideGap, sideVGap, layered} = config;
	const H = heightOf;

	// Sidecars split by side so a node can use both gutters: a gutter is reserved per
	// populated side, and the node's footprint widens to hold it.
	const sideL = {}, sideR = {};
	for (const s of sidecars) {
		const m = s.side === "left" ? sideL : sideR;
		(m[s.anchor] || (m[s.anchor] = [])).push(s);
	}
	const stackH = (list) => list && list.length ? list.reduce((a, s) => a + H(s.key), 0) + sideVGap * (list.length - 1) : 0;
	const gutterW = (list) => list && list.length ? sideGap + nodeW : 0;
	const leftG = (k) => gutterW(sideL[k]);
	const allocW = (k) => leftG(k) + nodeW + gutterW(sideR[k]);
	const rowH = (k) => Math.max(H(k), stackH(sideL[k]), stackH(sideR[k]));

	// rowUsed is the row height layout consumes. Variable-height: the node's own. Layered:
	// the tallest node at that depth, taken globally across every tree so all trees share row
	// lines. flextree places a child at parent.y + parent.height, so feeding every depth-d
	// node the same height lands them all on one row -- layered packing falls out, no separate
	// algorithm; the horizontal tidy-tree machinery is untouched.
	let rowUsed = rowH;
	if (layered) {
		const depthOf = {}, rowMax = [];
		for (const root of roots) (function walk(k, d) {
			depthOf[k] = d;
			rowMax[d] = Math.max(rowMax[d] ?? 0, rowH(k));
			for (const c of children[k]) walk(c, d + 1);
		})(root, 0);
		rowUsed = (k) => rowMax[depthOf[k]];
	}

	const fl = flextree()
		.nodeSize(d => [allocW(d.data.k), rowUsed(d.data.k) + vGap])
		.spacing(() => hGap);
	const toData = (k) => ({k, children: children[k].map(toData)});

	// Contour tuck, bidirectional: rightOf / leftOf track the outer edges of everything
	// placed so far, per y-bin. A new tree tucks to the side its bridge partner sits on
	// (partner.x >= 0 -> right, < 0 -> left), then slides only as far as its own contour
	// needs to clear that side's profile by hGap -- so it slips into vertical gaps.
	const BIN = 8;
	const rightOf = new Map(), leftOf = new Map();
	const span = (y, k) => [y, y + rowUsed(k) + vGap];
	const cxy = {};
	roots.forEach((root, i) => {
		const t = fl.hierarchy(toData(root));
		fl(t);
		const local = {};
		t.each(n => { local[n.data.k] = {x: n.x, y: n.y}; });

		// vertical: line this tree's bridge node up with its already-placed partner, and
		// use the partner's global x to pick which side to tuck on.
		let dy = 0, side = "right";
		if (i > 0) {
			const link = crossEdges.find(e =>
				(local[e.from] && cxy[e.to]) || (local[e.to] && cxy[e.from]));
			if (link) {
				const mine = local[link.from] ? link.from : link.to;
				const partner = cxy[mine === link.from ? link.to : link.from];
				if (!layered) dy = partner.y - local[mine].y;   // layered keeps every root at y=0 so rows line up across trees
				side = partner.x >= 0 ? "right" : "left";
			}
		}

		// horizontal: smallest shift on the chosen side that clears the placed contour
		let dx = 0;
		if (i > 0) {
			if (side === "right") {
				dx = -Infinity;
				for (const k in local) {
					const [lo, hi] = span(local[k].y + dy, k), left = local[k].x - allocW(k) / 2;
					for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++)
						if (rightOf.has(b)) dx = Math.max(dx, rightOf.get(b) + hGap - left);
				}
				if (dx === -Infinity) dx = 0;
			} else {
				dx = Infinity;
				for (const k in local) {
					const [lo, hi] = span(local[k].y + dy, k), right = local[k].x + allocW(k) / 2;
					for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++)
						if (leftOf.has(b)) dx = Math.min(dx, leftOf.get(b) - hGap - right);
				}
				if (dx === Infinity) dx = 0;
			}
		}

		for (const k in local) {
			const x = local[k].x + dx, y = local[k].y + dy;
			cxy[k] = {x, y};
			const [lo, hi] = span(y, k), left = x - allocW(k) / 2, right = x + allocW(k) / 2;
			for (let b = Math.floor(lo / BIN); b <= Math.ceil(hi / BIN); b++) {
				rightOf.set(b, Math.max(rightOf.get(b) ?? -Infinity, right));
				leftOf.set(b, Math.min(leftOf.get(b) ?? Infinity, left));
			}
		}
	});

	// Centres -> top-left boxes; drop each sidecar stack into its gutter, vertically
	// centred on the node (left side left, right side right).
	const pos = {}, sidecarPos = {};
	const stackInto = (list, x, topY) => {
		if (!list) return;
		let y = topY;
		for (const s of list) { sidecarPos[s.key] = {x, y}; y += H(s.key) + sideVGap; }
	};
	for (const k of nodes) {
		const c = cxy[k], boxLeft = c.x - allocW(k) / 2, nodeLeft = boxLeft + leftG(k);
		// flextree's y is the cell top. Layered: sit the node at the row top (aligned rows).
		// Variable-height: centre the content in its row+gap cell, as threads do.
		const top = layered ? c.y : c.y + (rowUsed(k) + vGap) / 2 - H(k) / 2;
		const cy = top + H(k) / 2;                                 // node content centre
		pos[k] = {x: nodeLeft, y: top};
		// Sidecar stacks: top-align to the post in a layered row (a tall stack fills the row
		// downward instead of rising into the row above); centre on the post otherwise.
		const stackTop = (list) => layered ? top : cy - stackH(list) / 2;
		stackInto(sideL[k], boxLeft, stackTop(sideL[k]));          // left gutter
		stackInto(sideR[k], nodeLeft + nodeW + sideGap, stackTop(sideR[k]));   // right gutter
	}

	// Bounding box over every placed box (nodes + sidecars, which may sit left or below).
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const k of nodes) {
		minX = Math.min(minX, pos[k].x); minY = Math.min(minY, pos[k].y);
		maxX = Math.max(maxX, pos[k].x + nodeW); maxY = Math.max(maxY, pos[k].y + H(k));
	}
	for (const s of sidecars) {
		const p = sidecarPos[s.key];
		minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
		maxX = Math.max(maxX, p.x + nodeW); maxY = Math.max(maxY, p.y + H(s.key));
	}

	return {pos, sidecarPos, bounds: [minX, minY, maxX, maxY]};
}
