import assert from "node:assert/strict";
import {
  Client,
  SceneBatch,
  type NodeChanges,
  type Capability,
  type NodeHandle,
  type PathSegment,
  type PathPaint,
  type StrokeStyle,
  type StrokeJoin,
} from "../src/index.js";

function circle(r: number): PathSegment[] {
  const k = r * 0.5522848;
  return [
    { op: "move", to: [r, 0] },
    { op: "cubic", c1: [r, k], c2: [k, r], to: [0, r] },
    { op: "cubic", c1: [-k, r], c2: [-r, k], to: [-r, 0] },
    { op: "cubic", c1: [-r, -k], c2: [-k, -r], to: [0, -r] },
    { op: "cubic", c1: [k, -r], c2: [r, -k], to: [r, 0] },
    { op: "close" },
  ];
}

async function checkOverlaps(client: Client, ring: NodeHandle, curve: NodeHandle): Promise<void> {
  async function pair(a: NodeHandle, b: NodeHandle, expected: boolean) {
    assert.equal((await client.getOverlaps(a)).includes(b), expected, `overlap ${a} → ${b}`);
    assert.equal((await client.getOverlaps(b)).includes(a), expected, `overlap ${b} → ${a}`);
  }
  const move = (node: NodeHandle, x: number, y: number) =>
    client.setNode(node, { properties: { x, y } });
  const layer = { layer: "overlay" } as const;
  for (const node of [ring, curve])
    await client.setNode(node, { properties: { overlapEnabled: true } });
  const { node: rect } = await client.createNode(
    {
      kind: "rectangle",
      properties: { x: 139, y: 139, width: 2, height: 2, overlapEnabled: true },
      color: [255, 255, 255, 255],
    },
    layer,
  );
  assert.equal(await client.isOverlapping(rect), false);
  await move(rect, 205, 139);
  await pair(ring, rect, false); // Only the outer edge touches.
  await move(rect, 190, 139);
  await pair(ring, rect, true);
  const image = await client.uploadImage({
    kind: "rgba8",
    width: 2,
    height: 1,
    pixels: Uint8Array.of(255, 255, 255, 128, 255, 255, 255, 127),
  });
  const { node: mask } = await client.createNode(
    {
      kind: "image",
      properties: { x: 140, y: 139, width: 60, height: 2, overlapEnabled: true },
      image,
      opacity: 1,
      contactShape: { kind: "alpha", threshold: 128 },
    },
    layer,
  );
  // Only the below-threshold texel covers the band.
  await pair(ring, mask, false);
  await pair(rect, mask, false);
  await move(mask, 170, 139);
  await pair(ring, mask, true);
  await pair(rect, mask, true);
  await move(rect, 324, 159);
  await pair(curve, rect, false);
  await move(rect, 324, 139);
  await pair(curve, rect, true);
  await move(mask, 280, 139);
  await pair(curve, mask, false);
  await move(mask, 310, 139);
  await pair(curve, mask, true);
  await client.removeNode(mask);
  await client.removeImage(image);
  await client.removeNode(rect);
  await client.setNode(curve, {
    properties: { x: 140, y: 140 },
    visual: {
      kind: "path",
      segments: [
        { op: "move", to: [-12, 0] },
        { op: "cubic", c1: [-6, -8], c2: [6, 8], to: [12, 0] },
      ],
      paint: { kind: "stroke", width: 4, color: [255, 177, 65, 255] },
    },
  });
  await pair(ring, curve, false);
  await move(curve, 183, 140);
  await pair(ring, curve, true);
  assert.equal(await client.isOverlapping(curve), true);
  await move(curve, 140, 140);
  await pair(ring, curve, false);
  assert.equal(await client.isOverlapping(curve), false);

  let entered = false;
  for (;;) {
    const n = await client.nextNotification();
    if (n.kind === "closed" || n.kind === "closing")
      throw new Error("Session closed before overlap transitions");
    if (n.kind !== "event" || n.event.kind !== "scene") continue;
    const e = n.event.event;
    if (e.kind !== "overlap_enter" && e.kind !== "overlap_leave") continue;
    if ((e.first === ring && e.second === curve) || (e.first === curve && e.second === ring)) {
      const enter = e.kind === "overlap_enter";
      assert.notEqual(entered, enter, "unexpected ring/curve transition");
      if (!enter) return;
      entered = true;
    }
  }
}

function openCurve(): PathSegment[] {
  return [
    { op: "move", to: [0, 0] },
    { op: "cubic", c1: [45, -110], c2: [95, 110], to: [150, 0] },
  ];
}

async function checkStrokeStyles(client: Client): Promise<void> {
  const layer = { layer: "overlay" } as const;
  const stroke = (style: StrokeStyle): PathPaint => ({
    kind: "stroke",
    width: 20,
    color: [255, 177, 65, 255],
    style,
  });
  const restyle = (node: NodeHandle, style: StrokeStyle) =>
    client.setNode(node, { visual: { kind: "path", paint: stroke(style) } });
  const { node: curve } = await client.createNode(
    {
      kind: "path",
      properties: { x: 250, y: 140, overlapEnabled: true },
      segments: openCurve(),
      paint: stroke({ startCap: "square", endCap: "butt" }),
    },
    layer,
  );
  const { node: marker } = await client.createNode(
    {
      kind: "rectangle",
      properties: {
        x: 0,
        y: 0,
        width: 0.5,
        height: 0.5,
        overlapEnabled: true,
        inputPassthrough: true,
      },
      color: [255, 255, 255, 255],
    },
    layer,
  );
  type Sample = readonly [number, number, boolean];
  async function sample(path: NodeHandle, points: Sample[]) {
    for (const [x, y, expected] of points) {
      await client.setNode(marker, { properties: { x: x - 0.25, y: y - 0.25 } });
      assert.equal(
        (await client.getOverlaps(marker)).includes(path),
        expected,
        `stroke sample at (${x}, ${y})`,
      );
    }
  }
  // Each end has an axial sample and a diagonal one that only a square cap covers.
  const caps = (a: boolean, b: boolean, c: boolean, d: boolean): Sample[] => [
    [247, 147, a],
    [254, 151, b],
    [403, 133, c],
    [411, 136, d],
  ];
  await sample(curve, caps(true, true, false, false));
  await restyle(curve, { startCap: "round", endCap: "square" });
  await sample(curve, caps(true, false, true, true));
  await restyle(curve, { startCap: "butt", endCap: "round" });
  await sample(curve, caps(false, false, true, false));

  const { node: corner } = await client.createNode(
    {
      kind: "path",
      properties: { x: 100, y: 140, overlapEnabled: true },
      segments: [
        { op: "move", to: [0, 80] },
        { op: "line", to: [20, 0] },
        { op: "line", to: [40, 80] },
      ],
      paint: stroke({}),
    },
    layer,
  );
  // The outer tip lies about 41.2 units from the corner on a 20-unit stroke.
  const tip = (near: boolean, far: boolean): Sample[] => [
    [120, 133, near],
    [120, 110, far],
  ];
  await sample(corner, tip(true, true));
  const joins: [StrokeJoin, number, boolean, boolean][] = [
    ["miter", 2, false, false],
    ["miter", 2.1, true, true],
    ["round", 4, true, false],
    ["bevel", 4, false, false],
  ];
  for (const [join, miterLimit, near, far] of joins) {
    await restyle(corner, { join, miterLimit });
    await sample(corner, tip(near, far));
  }
}

async function main() {
  if (process.argv.includes("--stroke-styles")) {
    const client = await Client.connectFromEnv(["scene", "vector_path", "overlap"]);
    try {
      await checkStrokeStyles(client);
    } finally {
      await client.close();
    }
    console.log("Open curve caps, corner joins and miter cutoff passed");
    return;
  }
  const batched = process.argv.includes("--scene-batch");
  const overlap = process.argv.includes("--overlap");
  const capabilities: Capability[] = ["scene", "input", "vector_path"];
  if (batched) capabilities.push("scene_batch");
  if (overlap) capabilities.push("overlap", "images");
  const client = await Client.connectFromEnv(capabilities);
  try {
    await client.subscribe(["raw_input"]);
    const layer = { layer: "overlay" } as const;
    const back = await client.createNode(
      {
        kind: "rectangle",
        properties: { x: 40, y: 40, width: 420, height: 200 },
        color: [32, 42, 58, 255],
      },
      layer,
    );
    const ring = await client.createNode(
      {
        kind: "path",
        properties: { x: 140, y: 140 },
        segments: [...circle(65), ...circle(35)],
        paint: { kind: "fill", color: [38, 211, 176, 255] },
      },
      layer,
    );
    const curve = await client.createNode(
      {
        kind: "path",
        properties: { x: 250, y: 140 },
        segments: openCurve(),
        paint: { kind: "stroke", width: 12, color: [255, 177, 65, 255] },
      },
      layer,
    );
    if (overlap) {
      await checkOverlaps(client, ring.node, curve.node);
      console.log("Precise path, rectangle and alpha-image overlaps passed");
      return;
    }
    console.log(
      "Click inside the hole, then on the ring to reshape and recolor both paths. Click the updated blue curve to finish.",
    );
    for (;;) {
      const n = await client.nextNotification();
      if (n.kind === "closing" || n.kind === "closed") break;
      if (n.kind !== "event" || n.event.kind !== "scene" || n.event.event.kind !== "pointer_press")
        continue;
      const target = n.event.event.target;
      if (target === back.node) console.log("Background received the click");
      if (target === ring.node) {
        const properties = { x: 165 };
        const segments = [...circle(75), ...circle(18)];
        const paint: PathPaint = { kind: "fill", color: [223, 80, 108, 255] };
        const curveChange: NodeChanges = {
          visual: {
            kind: "path",
            segments: [
              { op: "move", to: [0, 35] },
              { op: "cubic", c1: [45, -75], c2: [95, 145], to: [150, 35] },
            ],
            paint: { kind: "stroke", width: 24, color: [85, 160, 255, 255] },
          },
        };
        if (batched) {
          const batch = new SceneBatch()
            .setNode(ring.node, { properties, visual: { kind: "path", segments, paint } })
            .setNode(curve.node, curveChange);
          await client.applySceneBatch(batch);
        } else {
          await client.setNode(ring.node, { properties });
          await client.setNode(ring.node, { visual: { kind: "path", segments } });
          await client.setNode(ring.node, { visual: { kind: "path", paint } });
          await client.setNode(curve.node, curveChange);
        }
        console.log("Updated the ring and curve");
      }
      if (target === curve.node) {
        console.log("Curve received the click");
        break;
      }
    }
  } finally {
    await client.close();
  }
}

await main();
