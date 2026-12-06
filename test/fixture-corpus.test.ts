import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ALL_CAPABILITIES,
  Client,
  CommandError,
  SceneBatch,
  type Capability,
  type NodeHandle,
  type NodeInput,
  type NodeVisual,
  type PathSegment,
  CapabilityNotGrantedError,
} from "../src/index.js";
import { FakeClpHost } from "./clp-host.js";

const FIXTURE_TOKEN = "fixture-token-not-a-secret";
const FIXTURE_V2_0_DIRECTORY = fileURLToPath(new URL("../fixtures/clp/v2.0/", import.meta.url));
const FIXTURE_V2_1_DIRECTORY = fileURLToPath(new URL("../fixtures/clp/v2.1/", import.meta.url));
const FIXTURE_V2_4_DIRECTORY = fileURLToPath(new URL("../fixtures/clp/v2.4/", import.meta.url));
const V2_1_CAPABILITIES: readonly Capability[] = ALL_CAPABILITIES.filter(
  (capability) => capability !== "scene_batch" && capability !== "vector_path",
);

type FixtureDirection = "client_to_host" | "host_to_client";
type FixtureKind = "json" | "binary";
type JsonObject = Record<string, unknown>;

interface FixtureFrame {
  readonly direction: FixtureDirection;
  readonly kind: FixtureKind;
  readonly message?: JsonObject;
  readonly bytes_hex?: string;
}

interface FixtureVector {
  readonly id: string;
  readonly frames: readonly FixtureFrame[];
}

interface FixtureCorpus {
  readonly format: string;
  readonly fixture_version: number;
  readonly protocol: { readonly major: number; readonly minor: number };
  readonly transport: {
    readonly maximum_frame_bytes: number;
    readonly json_discriminator: string;
    readonly binary_discriminator: string;
  };
  readonly vectors: readonly FixtureVector[];
}

class FixtureTranscript {
  private frameIndex = 0;
  private readonly requestIds = new Map<string, string>();

  public constructor(private readonly frames: readonly FixtureFrame[]) {}

  public async expectClientJson(host: FakeClpHost): Promise<void> {
    const expected = this.message(this.next("client_to_host", "json"));
    const actual = await host.nextJson();
    const expectedRequestId = requestId(expected);
    const actualRequestId = requestId(actual);

    if (expectedRequestId === undefined) {
      assert.equal(actualRequestId, undefined, "unexpected client request identifier");
    } else {
      assert.equal(expected.type, "command", "only commands may carry request identifiers");
      if (actualRequestId === undefined) {
        throw new Error("client command is missing its request identifier");
      }
      this.requestIds.set(expectedRequestId, actualRequestId);
      expected.request_id = actualRequestId;
    }

    assert.deepEqual(actual, expected);
  }

  public async expectClientBinary(host: FakeClpHost): Promise<void> {
    const frame = this.next("client_to_host", "binary");
    const actual = await host.nextFrame();
    assert.equal(actual.kind, "binary");
    assert.deepEqual(actual.payload, Buffer.from(this.bytes(frame), "hex"));
  }

  public async sendHostJson(host: FakeClpHost): Promise<void> {
    const message = this.message(this.next("host_to_client", "json"));
    const fixtureRequestId = requestId(message);
    if (fixtureRequestId !== undefined) {
      const clientRequestId = this.requestIds.get(fixtureRequestId);
      assert.notEqual(
        clientRequestId,
        undefined,
        `host response references unknown fixture request ${fixtureRequestId}`,
      );
      message.request_id = clientRequestId;
    }
    await host.sendJson(message);
  }

  public assertComplete(): void {
    assert.equal(this.frameIndex, this.frames.length, "fixture transcript was not fully replayed");
  }

  private next(direction: FixtureDirection, kind: FixtureKind): FixtureFrame {
    const frame = this.frames[this.frameIndex];
    if (frame === undefined) {
      throw new Error(`fixture ended before ${direction}/${kind} frame`);
    }
    this.frameIndex += 1;
    assert.equal(frame.direction, direction);
    assert.equal(frame.kind, kind);
    return frame;
  }

  private message(frame: FixtureFrame): JsonObject {
    if (frame.message === undefined) {
      throw new Error("fixture JSON frame is missing its message");
    }
    return cloneJson(frame.message);
  }

  private bytes(frame: FixtureFrame): string {
    if (frame.bytes_hex === undefined) {
      throw new Error("fixture binary frame is missing bytes_hex");
    }
    return frame.bytes_hex;
  }
}

test("replays the vendored canonical CLP v2.0 fixture corpus through the public client", async (context) => {
  const corpus = await loadFixtureCorpus(FIXTURE_V2_0_DIRECTORY, { major: 2, minor: 0 });
  await replayLifecycle(corpus, context);
  await replaySceneAndOverlap(corpus, context);
  await replayImages(corpus, context);
  await replayDeliveryErrorsAndFaultClose(corpus, context);
});

test("replays the vendored canonical CLP v2.1 fixture corpus through the public client", async (context) => {
  const corpus = await loadFixtureCorpus(FIXTURE_V2_1_DIRECTORY, { major: 2, minor: 1 });
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(
    withClientProtocolMinor(vector(corpus, "frame-presentation").frames, 5),
  );
  const client = await connectV21FixtureClient(host, transcript);

  assert.deepEqual(client.session.protocolVersion, { major: 2, minor: 1 });
  assert.equal(client.hasCapability("presentation"), true);

  client.presentSceneWithId("fixture-presentation-1", [
    { node: "node-1" as NodeHandle, properties: { x: 96, y: 64 } },
    { node: "node-2" as NodeHandle, properties: { width: 48, height: 24 } },
  ]);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await client.nextNotification(), {
    kind: "presentation_status",
    presentation: {
      presentationId: "fixture-presentation-1",
      status: "presented",
    },
  });

  client.presentSceneWithId("fixture-presentation-2", [
    { node: "node-3" as NodeHandle, properties: { width: 88 } },
  ]);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await client.nextNotification(), {
    kind: "presentation_status",
    presentation: {
      presentationId: "fixture-presentation-2",
      status: "rejected",
      code: "invalid_node_change",
      message: "node-3 has intrinsic text bounds that cannot be set directly",
    },
  });

  const close = client.close();
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await close, { kind: "client_requested" });
  transcript.assertComplete();

  await replayWindowMetadata(corpus, context);
});

test("replays the vendored CLP v2.4 scene-batch fixture through the public client", async (context) => {
  const corpus = await loadFixtureCorpus(FIXTURE_V2_4_DIRECTORY, { major: 2, minor: 4 });
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(vector(corpus, "atomic-scene-batch").frames);
  const caps: Capability[] = ["scene", "text", "scene_batch", "vector_path"];
  const connecting = Client.connect(host.endpoint, FIXTURE_TOKEN, caps);
  assert.deepEqual(await host.nextJson(), {
    type: "hello",
    protocol: { major: 2, minor: 5 },
    token: FIXTURE_TOKEN,
    capabilities: caps,
  });
  await host.sendJson({
    type: "error",
    code: "invalid_message",
    message: "unknown capability vector_path",
  });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  const client = await connecting;

  assert.equal(client.session.protocolVersion.minor, 4);
  assert.equal(client.hasCapability("vector_path"), false);
  const batch = client.applySceneBatch(
    new SceneBatch()
      .createNode(
        "panel",
        {
          kind: "rectangle",
          properties: { x: 8, y: 12, width: 240, height: 120, zIndex: 3 },
          color: [36, 88, 216, 255],
        },
        { layer: "overlay" },
      )
      .createNode(
        "label",
        { kind: "text", properties: { x: 16, y: 24 }, text: "Ready" },
        { parent: SceneBatch.alias("panel") },
      )
      .setNode(SceneBatch.alias("panel"), {
        properties: { x: 20, clipChildren: true },
      })
      .createNode(
        "temporary",
        {
          kind: "empty",
          properties: { x: 0, y: 0, width: 1, height: 1, visible: false },
        },
        { layer: "overlay" },
      )
      .removeNode(SceneBatch.alias("temporary")),
  );
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await batch, {
    nodes: {
      label: {
        node: "node-2",
        textMetrics: { columns: 5, rows: 1, width: 48, height: 20 },
      },
      panel: { node: "node-1" },
    },
    operations: [
      { kind: "created", alias: "panel" },
      { kind: "created", alias: "label" },
      { kind: "updated" },
      { kind: "created", alias: "temporary" },
      { kind: "removed" },
    ],
  });

  const close = client.close();
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await close, { kind: "client_requested" });
  transcript.assertComplete();
});

const overlay = { layer: "overlay" } as const;
const amber = [255, 177, 65, 255] as const;

function circle(radius: number, k: number): PathSegment[] {
  const r = radius;
  return [
    { op: "move", to: [r, 0] },
    { op: "cubic", c1: [r, k], c2: [k, r], to: [0, r] },
    { op: "cubic", c1: [-k, r], c2: [-r, k], to: [-r, 0] },
    { op: "cubic", c1: [-r, -k], c2: [-k, -r], to: [0, -r] },
    { op: "cubic", c1: [k, -r], c2: [r, -k], to: [r, 0] },
    { op: "close" },
  ];
}

function curve(x: number): PathSegment[] {
  return [
    { op: "move", to: [x - 3, 0] },
    { op: "cubic", c1: [x - 1, -2], c2: [x + 1, 2], to: [x + 3, 0] },
  ];
}

function rectangle(x: number, overlapEnabled: boolean): NodeInput {
  return {
    kind: "rectangle",
    properties: { x, y: 0, width: 1, height: 1, overlapEnabled },
    color: [255, 255, 255, 255],
  };
}

async function expectOverlapEvent(
  client: Client,
  kind: "overlap_enter" | "overlap_leave",
  first: NodeHandle,
  second: NodeHandle,
) {
  assert.deepEqual(await client.nextNotification(), {
    kind: "event",
    event: { kind: "scene", event: { kind, first, second } },
  });
}

async function ringAndOpenCurve(client: Client) {
  const properties = { x: 0, y: 0, overlapEnabled: true };
  const ring = (
    await client.createNode(
      {
        kind: "path",
        properties,
        segments: [...circle(24, 13), ...circle(12, 7)],
        paint: { kind: "fill", color: [38, 211, 176, 255] },
      },
      overlay,
    )
  ).node;
  const open = (
    await client.createNode(
      {
        kind: "path",
        properties,
        segments: curve(0),
        paint: { kind: "stroke", width: 2, color: amber },
      },
      overlay,
    )
  ).node;
  assert.deepEqual(await client.getOverlaps(ring), []);
  await client.setNode(open, { properties: { x: 18 } });
  await expectOverlapEvent(client, "overlap_enter", ring, open);
  assert.deepEqual(await client.getOverlaps(ring), [open]);
  await client.setNode(open, { visual: { kind: "path", segments: curve(-18) } });
  await expectOverlapEvent(client, "overlap_leave", ring, open);
  await client.setNode(open, {
    visual: {
      kind: "path",
      paint: {
        kind: "stroke",
        color: amber,
        width: 3,
        style: { startCap: "round", endCap: "square", join: "bevel", miterLimit: 4 },
      },
    },
  });
  assert.deepEqual(await client.getOverlaps(open), []);
  const sample = (await client.createNode(rectangle(18, true), overlay)).node;
  await expectOverlapEvent(client, "overlap_enter", ring, sample);
  assert.deepEqual(await client.getOverlaps(sample), [ring]);
}

async function cornerAlphaBatch(client: Client) {
  const image = await client.uploadImage({
    kind: "rgba8",
    width: 2,
    height: 1,
    pixels: Uint8Array.of(255, 255, 255, 127, 255, 255, 255, 128),
  });
  const miter = (miterLimit: number): NodeVisual => ({
    kind: "path",
    paint: {
      kind: "stroke",
      width: 20,
      color: amber,
      style: { startCap: "butt", endCap: "butt", join: "miter", miterLimit },
    },
  });
  const created = await client.applySceneBatch(
    new SceneBatch()
      .createNode(
        "corner",
        {
          kind: "path",
          properties: { x: 100, y: 100, overlapEnabled: true },
          segments: [
            { op: "move", to: [0, 80] },
            { op: "line", to: [20, 0] },
            { op: "line", to: [40, 80] },
          ],
          paint: {
            kind: "stroke",
            width: 20,
            color: amber,
            style: { startCap: "square", endCap: "round", join: "round", miterLimit: 4 },
          },
        },
        overlay,
      )
      .setNode(SceneBatch.alias("corner"), { visual: miter(2.25) }),
  );
  assert.deepEqual(created.operations, [{ kind: "created", alias: "corner" }, { kind: "updated" }]);
  const corner = created.nodes.corner?.node;
  assert.ok(corner);
  const mask = (
    await client.createNode(
      {
        kind: "image",
        properties: { x: 118, y: 70, width: 16, height: 1, overlapEnabled: true },
        image,
        opacity: 1,
        contactShape: { kind: "alpha", threshold: 128 },
      },
      overlay,
    )
  ).node;
  assert.deepEqual(await client.getOverlaps(mask), []);
  await client.setNode(mask, { properties: { x: 110 } });
  await expectOverlapEvent(client, "overlap_enter", corner, mask);
  assert.deepEqual(await client.getOverlaps(mask), [corner]);
  const invalid = new SceneBatch()
    .setNode(corner, { visual: miter(2) })
    .setNode(corner, { visual: { kind: "path", segments: [] } });
  await assert.rejects(
    client.applySceneBatch(invalid),
    (e: unknown) =>
      e instanceof CommandError &&
      e.code === "invalid_node_change" &&
      e.message.endsWith(": scene batch operation 1 failed: path needs 1 to 32 segments"),
  );
  assert.deepEqual(await client.getOverlaps(mask), [corner]);
  await client.setNode(corner, { visual: miter(2) });
  await expectOverlapEvent(client, "overlap_leave", corner, mask);
  assert.deepEqual(await client.getOverlaps(mask), []);
}

async function vectorCapabilityUnavailable(client: Client) {
  assert.equal(client.hasCapability("vector_path"), false);
  const paint = { kind: "stroke", width: 2, color: amber } as const;
  const probe: NodeInput = { kind: "path", properties: { x: 0, y: 0 }, segments: curve(0), paint };
  const denied = (e: unknown) =>
    e instanceof CapabilityNotGrantedError && e.capability === "vector_path";
  await assert.rejects(client.createNode(probe, overlay), denied);
  await assert.rejects(
    client.applySceneBatch(new SceneBatch().createNode("probe", probe, overlay)),
    denied,
  );
  const { node } = await client.createNode(rectangle(0, false), overlay);
  await assert.rejects(client.setNode(node, { visual: { kind: "path", paint } }), denied);
}

test("replays the frozen CLP v2.5 vector path corpus", { timeout: 15000 }, async (context) => {
  const directory = fileURLToPath(new URL("../fixtures/clp/v2.5/", import.meta.url));
  const corpus = await loadFixtureCorpus(directory, { major: 2, minor: 5 });
  const cases: [string, Capability[], (client: Client) => Promise<void>][] = [
    ["ring-and-open-curve", ["scene", "overlap", "vector_path"], ringAndOpenCurve],
    [
      "corner-alpha-batch",
      ["scene", "images", "overlap", "scene_batch", "vector_path"],
      cornerAlphaBatch,
    ],
    [
      "vector-capability-unavailable",
      ["scene", "scene_batch", "vector_path"],
      vectorCapabilityUnavailable,
    ],
  ];
  assert.equal(cases.length, corpus.vectors.length);
  for (const [id, capabilities, exercise] of cases) {
    await context.test(id, async (t) => {
      const host = await FakeClpHost.start();
      t.after(() => host.close());
      const frames = vector(corpus, id).frames;
      const transcript = new FixtureTranscript(frames);
      async function replayHost() {
        for (const frame of frames) {
          if (frame.direction === "host_to_client") await transcript.sendHostJson(host);
          else if (frame.kind === "binary") await transcript.expectClientBinary(host);
          else await transcript.expectClientJson(host);
        }
        transcript.assertComplete();
      }
      async function replayClient() {
        const client = await Client.connect(host.endpoint, FIXTURE_TOKEN, capabilities);
        await exercise(client);
        assert.deepEqual(await client.close(), { kind: "client_requested" });
      }
      await Promise.all([replayHost(), replayClient()]);
    });
  }
});

async function replayWindowMetadata(
  corpus: FixtureCorpus,
  context: test.TestContext,
): Promise<void> {
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(
    withClientProtocolMinor(vector(corpus, "application-window-metadata").frames, 5),
  );
  const client = await connectV21FixtureClient(host, transcript, ["images", "window_metadata"]);

  assert.equal(client.hasCapability("window_metadata"), true);
  assert.deepEqual(client.session.context.windowMetadata, { iconSupported: true });

  const imageUpload = client.uploadImage({
    kind: "rgba8",
    width: 1,
    height: 1,
    pixels: new Uint8Array([0xff, 0x7f, 0x00, 0xff]),
  });
  await transcript.expectClientJson(host);
  await transcript.expectClientBinary(host);
  await transcript.sendHostJson(host);
  const image = await imageUpload;

  const initial = client.setWindowMetadata({ title: "Fixture metadata", icon: image });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await initial, { iconSupported: true });

  const titleOnly = client.setWindowMetadata({ title: "Refreshed fixture metadata" });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await titleOnly, { iconSupported: true });

  const clear = client.setWindowMetadata({ title: null, icon: null });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await clear, { iconSupported: true });

  const close = client.close();
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await close, { kind: "client_requested" });
  transcript.assertComplete();
}

async function replayLifecycle(corpus: FixtureCorpus, context: test.TestContext): Promise<void> {
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(vector(corpus, "lifecycle-and-subscriptions").frames);
  const client = await connectFixtureClient(host, transcript);

  assert.deepEqual(client.session, {
    protocolVersion: { major: 2, minor: 0 },
    sessionId: "session-1",
    capabilities: new Set([
      "scene",
      "images",
      "input",
      "timing",
      "overlap",
      "external_drop",
      "text",
    ]),
    context: {
      arguments: ["--fixture"],
      initialCommands: [{ name: "open", arguments: ["fixture"] }],
    },
  });

  const subscriptions = client.subscribe(["raw_input", "terminal", "timing"]);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await subscriptions, ["raw_input", "terminal", "timing"]);

  await transcript.sendHostJson(host);
  await transcript.sendHostJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await client.nextNotification(), {
    kind: "resize",
    resize: {
      physicalWidth: 1600,
      physicalHeight: 900,
      logicalWidth: 800,
      logicalHeight: 450,
      scaleFactor: 2,
    },
  });
  assert.deepEqual(await client.nextNotification(), { kind: "tick", dtNs: 16_666_667n });
  assert.deepEqual(await client.nextNotification(), { kind: "frame", dtNs: 16_666_667n });

  const close = client.close();
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await close, { kind: "client_requested" });
  transcript.assertComplete();
}

async function replaySceneAndOverlap(
  corpus: FixtureCorpus,
  context: test.TestContext,
): Promise<void> {
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(runningSessionFrames(corpus, "scene-text-and-overlap"));
  const client = await connectFixtureClient(host, transcript);

  const rectanglePromise = client.createNode(
    {
      kind: "rectangle",
      properties: {
        x: 24,
        y: 32,
        width: 160,
        height: 72,
        visible: true,
        clipChildren: false,
        zIndex: 2,
        overlapEnabled: true,
        externalDropEnabled: false,
        inputPassthrough: false,
      },
      color: [37, 99, 235, 230],
    },
    { layer: "overlay" },
  );
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  const rectangle = await rectanglePromise;
  assert.deepEqual(await rectangle, { node: "node-1" });

  const textPromise = client.createNode(
    {
      kind: "text",
      properties: {
        x: 48,
        y: 56,
        visible: true,
        clipChildren: false,
        zIndex: 3,
        overlapEnabled: true,
        externalDropEnabled: false,
        inputPassthrough: false,
      },
      text: "Status:\tready\n界",
      style: { weight: "bold", align: "start", color: [220, 230, 255, 255] },
    },
    { layer: "overlay" },
  );
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  const text = await textPromise;
  assert.deepEqual(text, {
    node: "node-2",
    textMetrics: { columns: 13, rows: 2, width: 104, height: 36 },
  });

  await transcript.sendHostJson(host);
  assert.deepEqual(await client.nextNotification(), {
    kind: "event",
    event: {
      kind: "scene",
      event: { kind: "overlap_enter", first: "node-1", second: "node-2" },
    },
  });

  const update = client.setNode(rectangleNode(rectangle), {
    properties: { x: 64, inputPassthrough: true },
  });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.equal(await update, undefined);

  const overlapping = client.isOverlapping(rectangleNode(rectangle));
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.equal(await overlapping, true);

  const overlaps = client.getOverlaps(rectangleNode(rectangle));
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await overlaps, ["node-2"]);

  const removeText = client.removeNode(text.node);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await removeText;

  const removeRectangle = client.removeNode(rectangleNode(rectangle));
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await removeRectangle;
  transcript.assertComplete();
}

async function replayImages(corpus: FixtureCorpus, context: test.TestContext): Promise<void> {
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(
    runningSessionFrames(corpus, "image-upload-and-cleanup"),
  );
  const client = await connectFixtureClient(host, transcript);

  const rgba8 = client.uploadImage({
    kind: "rgba8",
    width: 1,
    height: 1,
    pixels: Buffer.from("ff8000ff", "hex"),
  });
  await transcript.expectClientJson(host);
  await transcript.expectClientBinary(host);
  await transcript.sendHostJson(host);
  const image = await rgba8;
  assert.equal(image, "image-1");

  const imageNode = client.createNode(
    {
      kind: "image",
      properties: {
        x: 96,
        y: 64,
        width: 48,
        height: 48,
        visible: true,
        clipChildren: false,
        zIndex: 1,
        overlapEnabled: true,
        externalDropEnabled: true,
        inputPassthrough: false,
      },
      image,
      opacity: 0.75,
      contactShape: { kind: "alpha", threshold: 1 },
    },
    { layer: "overlay" },
  );
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await imageNode, { node: "node-3" });

  const removeNode = client.removeNode("node-3" as NodeHandle);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await removeNode;

  const removeRgba8 = client.removeImage(image);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await removeRgba8;

  const gif = client.uploadImage({
    kind: "gif",
    bytes: Buffer.from(
      "47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024c01003b",
      "hex",
    ),
  });
  await transcript.expectClientJson(host);
  await transcript.expectClientBinary(host);
  await transcript.sendHostJson(host);
  const gifImage = await gif;
  assert.equal(gifImage, "image-2");

  const removeGif = client.removeImage(gifImage);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await removeGif;
  transcript.assertComplete();
}

async function replayDeliveryErrorsAndFaultClose(
  corpus: FixtureCorpus,
  context: test.TestContext,
): Promise<void> {
  const host = await FakeClpHost.start();
  context.after(() => host.close());
  const transcript = new FixtureTranscript(
    runningSessionFrames(corpus, "delivery-errors-and-fault-close"),
  );
  const client = await connectFixtureClient(host, transcript);

  await transcript.sendHostJson(host);
  await transcript.sendHostJson(host);
  const rejected = client.isOverlapping("node-99" as NodeHandle);
  const rejectedAssertion = assert.rejects(
    rejected,
    (error: unknown) =>
      error instanceof CommandError &&
      error.code === "not_owner" &&
      error.message.endsWith(": node-99 is not owned by this session"),
  );
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await rejectedAssertion;

  assert.deepEqual(await client.nextNotification(), {
    kind: "event",
    event: {
      kind: "scene",
      event: {
        kind: "external_drop",
        target: "node-5",
        position: { x: 120, y: 80 },
        files: [{ uri: "file:///tmp/fixture.txt" }],
      },
    },
  });
  assert.deepEqual(await client.nextNotification(), {
    kind: "delivery_gap",
    categories: ["scene", "timing"],
  });

  const fault = client.reportFault("event", "fixture program fault");
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  assert.deepEqual(await fault, {
    kind: "program_fault",
    phase: "event",
    message: "fixture program fault",
  });
  transcript.assertComplete();
}

async function connectFixtureClient(
  host: FakeClpHost,
  transcript: FixtureTranscript,
): Promise<Client> {
  const connecting = Client.connect(host.endpoint, FIXTURE_TOKEN);
  assert.deepEqual(await host.nextJson(), {
    type: "hello",
    protocol: { major: 2, minor: 5 },
    token: FIXTURE_TOKEN,
    capabilities: [...ALL_CAPABILITIES],
  });
  await host.sendJson({
    type: "error",
    code: "unsupported_version",
    message: "fixture CLP v2.0 host",
  });
  assert.deepEqual(await host.nextJson(), {
    type: "hello",
    protocol: { major: 2, minor: 4 },
    token: FIXTURE_TOKEN,
    capabilities: ALL_CAPABILITIES.filter((cap) => cap !== "vector_path"),
  });
  await host.sendJson({
    type: "error",
    code: "unsupported_version",
    message: "fixture CLP v2.0 host",
  });
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  return connecting;
}

async function connectV21FixtureClient(
  host: FakeClpHost,
  transcript: FixtureTranscript,
  capabilities: Iterable<Capability> = V2_1_CAPABILITIES,
): Promise<Client> {
  const connecting = Client.connect(host.endpoint, FIXTURE_TOKEN, capabilities);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  await transcript.sendHostJson(host);
  await transcript.expectClientJson(host);
  return connecting;
}

async function loadFixtureCorpus(
  directory: string,
  protocol: FixtureCorpus["protocol"],
): Promise<FixtureCorpus> {
  const [fixtureBytes, checksumBytes] = await Promise.all([
    readFile(`${directory}fixtures.json`),
    readFile(`${directory}SHA256SUMS`),
  ]);
  const expectedHash = checksumBytes.toString("utf8").trim().split(/\s+/)[0];
  if (expectedHash === undefined || expectedHash.length === 0) {
    throw new Error("fixture SHA256SUMS does not contain a checksum");
  }
  assert.equal(createHash("sha256").update(fixtureBytes).digest("hex"), expectedHash);

  const corpus = JSON.parse(fixtureBytes.toString("utf8")) as FixtureCorpus;
  assert.equal(corpus.format, "chymeral-clp-fixture-corpus");
  assert.equal(corpus.fixture_version, 1);
  assert.deepEqual(corpus.protocol, protocol);
  assert.equal(corpus.transport.maximum_frame_bytes, 1024 * 1024);
  assert.equal(corpus.transport.json_discriminator, "J");
  assert.equal(corpus.transport.binary_discriminator, "B");
  return corpus;
}

function runningSessionFrames(corpus: FixtureCorpus, vectorId: string): readonly FixtureFrame[] {
  return [
    ...vector(corpus, "lifecycle-and-subscriptions").frames.slice(0, 5),
    ...vector(corpus, vectorId).frames,
  ];
}

function vector(corpus: FixtureCorpus, id: string): FixtureVector {
  const found = corpus.vectors.find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`fixture corpus does not contain vector ${id}`);
  }
  return found;
}

function withClientProtocolMinor(
  frames: readonly FixtureFrame[],
  minor: number,
): readonly FixtureFrame[] {
  const copied = frames.map((frame) => ({
    ...frame,
    ...(frame.message === undefined ? {} : { message: cloneJson(frame.message) }),
  }));
  const hello = copied[0]?.message;
  if (hello === undefined || hello.type !== "hello") {
    throw new Error("fixture vector must begin with a JSON hello");
  }
  const protocol = hello.protocol;
  if (protocol === null || typeof protocol !== "object" || Array.isArray(protocol)) {
    throw new Error("fixture hello must contain a protocol object");
  }
  (protocol as JsonObject).minor = minor;
  return copied;
}

function requestId(message: JsonObject): string | undefined {
  const value = message.request_id;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("fixture request_id must be a string");
  }
  return value;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function rectangleNode(node: { readonly node: NodeHandle }): NodeHandle {
  return node.node;
}
