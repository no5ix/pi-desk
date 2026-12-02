// The commit graph's lanes. This suite exists for one shape: several branch tips
// over the same base commit, ordered by date, each ending its lane on a merge
// into that base. A merge line used to run vertical down its own lane to the row
// above its target and only bend across there, while the layout hands a finished
// lane to the next branch at once — so the panel painted one branch's rail
// straight through another branch's node and drew `wt/2fe-memory-optmz →
// wt/2-scroll-up-no-load` as parent and child, two tips that share one parent.
//
// The graph is drawn in `components/git/log/LogPanel.tsx`, so the geometry tests
// here do not model it: they read the panel's own pitch, its `colX`/`rowY`, and
// its `linePath` out of the source, evaluate them, and measure the polylines
// against the nodes. A rail painted through a node implies a parent/child link the
// history does not have, which is the whole defect.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computeGraphLayout } from "./graph-layout.ts";

const LOG_PANEL = new URL(
  "../../components/git/log/LogPanel.tsx",
  import.meta.url,
);

/** The panel's own geometry, read from its source so this file cannot drift. */
function readPanelGeometry() {
  const source = readFileSync(LOG_PANEL, "utf8");
  const number = (name) => {
    const matched = source.match(new RegExp(`const ${name} = (\\d+);`));
    assert.ok(matched, `the panel declares const ${name} = <number>`);
    return Number(matched[1]);
  };
  const ROW_HEIGHT = number("ROW_HEIGHT");
  const COLUMN_WIDTH = number("COLUMN_WIDTH");
  const GRAPH_PADDING = number("GRAPH_PADDING");

  const start = source.indexOf("function linePath");
  assert.ok(start !== -1, "the panel draws its lane lines in linePath");
  const end = source.indexOf("\n}", start);
  const declaration = source.slice(start, end + 2);
  // Strip the annotations: the function is pure arithmetic on numbers.
  const linePath = new Function(
    "ROW_HEIGHT",
    `${declaration.replace(/:\s*number/g, "").replace(/\)\s*:\s*string\s*\{/, ") {")}
return linePath;`,
  )(ROW_HEIGHT);
  assert.equal(typeof linePath, "function", "linePath evaluates");
  assert.ok(
    /M \$\{fromX\} \$\{fromY\} L \$\{toX\} \$\{diagonalEndY\} L \$\{toX\} \$\{toY\}/.test(declaration),
    "linePath leaves its lane in one row of diagonal, then runs vertical in the lane it lands in",
  );

  return {
    ROW_HEIGHT,
    COLUMN_WIDTH,
    GRAPH_PADDING,
    colX: (column) => GRAPH_PADDING + column * COLUMN_WIDTH + COLUMN_WIDTH / 2,
    rowY: (row) => row * ROW_HEIGHT + ROW_HEIGHT / 2,
    linePath,
  };
}

const panel = readPanelGeometry();

/** A commit shaped the way the log read hands it to the layout. */
function commit(hash, parents) {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    authorName: "Test",
    authorEmail: "test@example.com",
    authorDate: "2026-01-01T00:00:00Z",
    subject: `commit ${hash}`,
    body: "",
    refs: [],
  };
}

function laneOf(lanes, hash) {
  const lane = lanes[hash];
  assert.ok(lane, `no lane for ${hash}`);
  return lane;
}

/** Every node the panel's own paths paint on a rail. */
function nodesOnRails(commits, lanes) {
  const { colX, rowY, linePath } = panel;
  const pointOf = (hash) => {
    const row = commits.findIndex((c) => c.hash === hash);
    const lane = lanes[hash];
    return row === -1 || !lane ? null : [colX(lane.column), rowY(row)];
  };

  const hits = [];
  for (const node of commits) {
    const lane = lanes[node.hash];
    if (!lane) continue;
    for (const line of lane.lines) {
      const from = pointOf(node.hash);
      const knownTarget = pointOf(line.toCommit);
      // A target the page does not carry is drawn as a stub: `buildGeometry`
      // shortens the line and, when it is slanted, ends it at a column midpoint.
      const isStraight = lane.column === line.toColumn;
      const delta = colX(line.toColumn) - colX(lane.column);
      const to = knownTarget ?? (isStraight
        ? [colX(lane.column), from[1] + panel.ROW_HEIGHT * 0.6]
        : [
            colX(lane.column) + Math.sign(delta) * Math.min(Math.abs(delta), panel.COLUMN_WIDTH * 0.5),
            from[1] + panel.ROW_HEIGHT,
          ]);
      const points = linePath(from[0], from[1], to[0], to[1], knownTarget ? false : true)
        .replace(/^M\s+/, "")
        .split(/\s+L\s+/)
        .map((part) => part.trim().split(/\s+/).map(Number));
      for (const other of commits) {
        if (other.hash === node.hash || other.hash === line.toCommit) continue;
        const centre = pointOf(other.hash);
        if (!centre) continue;
        for (let k = 0; k < points.length - 1; k++) {
          const [ax, ay] = points[k];
          const [bx, by] = points[k + 1];
          const [cx, cy] = centre;
          const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          const inside =
            cx >= Math.min(ax, bx) && cx <= Math.max(ax, bx) &&
            cy >= Math.min(ay, by) && cy <= Math.max(ay, by);
          if (cross === 0 && inside) {
            hits.push(
              `${node.hash} → ${line.toCommit} [${line.type}] paints through the node ${other.hash}`,
            );
            break;
          }
        }
      }
    }
  }
  return hits;
}

test("no branch's rail is painted through another branch's node", () => {
  // The reported history, in the order a date-ordered log reads it: four tips,
  // then the base commit they all share, then its parent.
  const commits = [
    commit("tip-one", ["base"]),
    commit("tip-two", ["base"]),
    commit("tip-three", ["base"]),
    commit("tip-four", ["base"]),
    commit("base", ["root"]),
    commit("root", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, false);

  assert.deepEqual(
    nodesOnRails(commits, graphData.lanes),
    [],
    "the drawn graph must not imply a parent/child link the history does not have",
  );
});

test("a merge rail runs down the lane it lands in, not the lane it starts in", () => {
  const commits = [
    commit("tip-one", ["base"]),
    commit("tip-two", ["base"]),
    commit("base", ["root"]),
    commit("root", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, false);
  const tipTwo = laneOf(graphData.lanes, "tip-two");
  const merge = tipTwo.lines.find((line) => line.toCommit === "base");
  assert.ok(merge, "tip-two merges into base");
  assert.notEqual(merge.type, "straight");
  assert.equal(merge.toColumn, laneOf(graphData.lanes, "base").column);

  // The rail leaves the tip's lane in one row and descends the base's lane: its
  // vertical is at the base's column, not at the tip's.
  const { colX, rowY, linePath } = panel;
  const path = linePath(
    colX(tipTwo.column),
    rowY(1),
    colX(laneOf(graphData.lanes, "base").column),
    rowY(2),
  );
  const xs = path.replace(/^M\s+/, "").split(/\s+L\s+/).map((p) => Number(p.trim().split(/\s+/)[0]));
  assert.equal(xs[0], colX(tipTwo.column), "the line starts at the tip's node");
  assert.equal(xs[1], colX(laneOf(graphData.lanes, "base").column), "one row of diagonal reaches the base's lane");
  assert.deepEqual(nodesOnRails(commits, graphData.lanes), []);
});

test("sibling tips over one base share the lane the rails leave, so the graph stays narrow", () => {
  const commits = [
    commit("tip-one", ["base"]),
    commit("tip-two", ["base"]),
    commit("tip-three", ["base"]),
    commit("tip-four", ["base"]),
    commit("base", ["root"]),
    commit("root", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, false);

  const used = new Set(
    commits.map((c) => laneOf(graphData.lanes, c.hash).column),
  );
  assert.equal(
    used.size,
    2,
    "one lane for the base and its chain, one for the tips that merge into it",
  );
  assert.deepEqual(nodesOnRails(commits, graphData.lanes), []);
});

test("keeps a straight first-parent chain in one lane", () => {
  const commits = [
    commit("c3", ["c2"]),
    commit("c2", ["c1"]),
    commit("c1", ["c0"]),
    commit("c0", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, false);

  for (const c of commits) {
    assert.equal(laneOf(graphData.lanes, c.hash).column, 0);
  }
  assert.deepEqual(nodesOnRails(commits, graphData.lanes), []);
});

test("keeps a merge's rails off the commits between it and its parents", () => {
  // `m` is a merge whose second parent `q` is tracked below, whose lane then ends
  // on a merge into that same `q`, and whose lane the next tip is allocated into.
  const commits = [
    commit("t", ["q"]),
    commit("m", ["p", "q"]),
    commit("p", ["q"]),
    commit("n", ["q"]),
    commit("q", ["root"]),
    commit("root", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, false);

  assert.deepEqual(nodesOnRails(commits, graphData.lanes), []);
  assert.equal(
    laneOf(graphData.lanes, "p").column,
    laneOf(graphData.lanes, "m").column,
    "a merge's second parent must not move the lane its first parent continues in",
  );
});

test("ends a lane on a hidden parent, drawn as a stub", () => {
  // A search-filtered page: the middle commit is not in the list, so its rail is
  // a one-row stub and the lane is free again on the next row.
  const commits = [
    commit("tip", ["hidden"]),
    commit("kept", ["root"]),
    commit("root", []),
  ];

  const { graphData } = computeGraphLayout(commits, undefined, true);

  assert.equal(laneOf(graphData.lanes, "tip").column, 0);
  assert.equal(laneOf(graphData.lanes, "kept").column, 0);
  assert.deepEqual(laneOf(graphData.lanes, "tip").lines, [
    {
      fromColumn: 0,
      toColumn: 0,
      toCommit: "hidden",
      type: "straight",
      hiddenParent: true,
    },
  ]);
  assert.deepEqual(nodesOnRails(commits, graphData.lanes), []);
});

test("carries a lane across a page boundary and keeps the joined graph clean", () => {
  const pageOne = [
    commit("tip-a", ["base"]),
    commit("tip-b", ["base"]),
    commit("tip-c", ["beyond"]),
  ];
  const pageTwo = [
    commit("beyond", ["base"]),
    commit("base", ["root"]),
    commit("root", []),
  ];

  const first = computeGraphLayout(pageOne, undefined, false);
  const second = computeGraphLayout(pageTwo, first.snapshot, false);

  // The lane page one left waiting for `beyond` keeps its column and colour, so
  // the page-two rows join page one without moving a lane.
  assert.equal(
    laneOf(second.graphData.lanes, "beyond").column,
    laneOf(first.graphData.lanes, "tip-c").column,
  );
  assert.equal(
    laneOf(second.graphData.lanes, "beyond").color,
    laneOf(first.graphData.lanes, "tip-c").color,
  );

  const joined = [...pageOne, ...pageTwo];
  const lanes = { ...first.graphData.lanes, ...second.graphData.lanes };
  assert.deepEqual(
    nodesOnRails(joined, lanes),
    [],
    "the graph the panel draws from both pages must put no node on a rail",
  );
});

test("handles the root commit and an empty page", () => {
  const single = computeGraphLayout([commit("root", [])], undefined, false);
  assert.equal(laneOf(single.graphData.lanes, "root").column, 0);
  assert.deepEqual(laneOf(single.graphData.lanes, "root").lines, []);

  const empty = computeGraphLayout([], undefined, false);
  assert.deepEqual(empty.graphData.lanes, {});
  assert.deepEqual(empty.snapshot.activeLanes, []);
});

test("the line shape is not split by direction", () => {
  const source = readFileSync(LOG_PANEL, "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    assert.ok(start !== -1, `${from} is in the log panel`);
    const end = source.indexOf(to, start);
    assert.ok(end !== -1, `${to} follows ${from}`);
    return source.slice(start, end);
  };
  const line = slice("function linePath", "function resolveVisibleTarget");

  // A branch that runs vertical down the lane it leaves and bends at the bottom
  // is the bug this suite pins: that rail is painted through the node of the
  // branch the layout has already handed the lane to.
  assert.doesNotMatch(
    line,
    /toX > fromX|const diagonalStartY = toY - diagonalHeight/,
    "one shape for every direction: diagonal out of the lane in one row, then vertical",
  );

  const geometry = slice("function buildGeometry", "export interface LogCommitFilter");
  assert.match(
    geometry,
    /toY = isStraight \? fromY \+ ROW_HEIGHT \* 0\.6 : fromY \+ ROW_HEIGHT;/,
    "a stub ends short of the next row, so a hidden parent reads as unfinished, not as a link",
  );
});
