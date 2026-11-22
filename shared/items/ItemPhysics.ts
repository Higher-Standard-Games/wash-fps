/**
 * ItemPhysics — loose weapons as Havok rigid bodies against the map's solids.
 *
 * The map's SOLID and PLAYERCLIP brushes (convex in a BSP, so each is an exact
 * convex hull) and its solid patches (triangle meshes) form one static body.
 * A weapon is a box the size of its model. The server throws dropped weapons
 * in a live world and replicates where they are; map weapons land once at map
 * load, each in a world of its own, which gives every side — server, client,
 * bots — the same resting pose from the same map without replicating it.
 *
 * Havok works in metres here: 32 map units to the metre, so a gun is about a
 * metre long and a throw a few metres a second, inside the tolerances Havok is
 * tuned for. Positions and velocities cross this module's boundary in map units.
 */

import type { HavokPhysicsWithBindings, HP_BodyId, HP_ShapeId, HP_WorldId } from "@babylonjs/havok";
import type { SolidGeometry } from "../../../../shared/collision/CollisionWorld";
import type { Vec3 } from "../../../../shared/server/simulation/types";

/** Map units per Havok metre. */
const UNITS_PER_METRE = 32;
const TO_METRES = 1 / UNITS_PER_METRE;

/** Gravity on a thrown item (units/s²). */
export const ITEM_GRAVITY = 800;

/** Simulation step items are thrown at: the server's base tick. */
export const ITEM_STEP_SECONDS = 1 / 125;

/** Longest a throw is followed before the item is held where it is (s). */
export const ITEM_MAX_FLIGHT_SECONDS = 6;

/** Steps a map weapon's landing may take before it is held where it is. */
const MAX_LANDING_STEPS = Math.round(ITEM_MAX_FLIGHT_SECONDS / ITEM_STEP_SECONDS);

/** Below these speeds for {@link REST_STEPS} steps an item has come to rest. */
const REST_LINEAR = 4 * TO_METRES; // 4 units/s
const REST_ANGULAR = 0.4; // rad/s
const REST_STEPS = 12;

/** Solids per sub-container of the map shape. */
const SOLIDS_PER_GROUP = 64;

/** A gun on stone: grips, and bounces a little. */
const ITEM_FRICTION = 0.55;
const ITEM_RESTITUTION = 0.3;
/** Kg per cubic metre of the box; only the ratio between guns matters. */
const ITEM_DENSITY = 400;
/** Spin lost per second in flight, so a gun does not roll on forever. */
const ITEM_ANGULAR_DAMPING = 0.4;

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface ItemPose {
  position: Vec3;
  rotation: Quat;
}

/** An item's collision box: full size in map units, centred on the body. */
export interface ItemBox {
  size: Vec3;
}

export interface ItemThrowStart {
  box: ItemBox;
  pose: ItemPose;
  /** Units/s */
  velocity: Vec3;
  /** Radians/s, world axes */
  spin: Vec3;
}

type Havok = HavokPhysicsWithBindings;

const IDENTITY: [number, number, number, number] = [0, 0, 0, 1];

function check(hk: Havok, result: unknown, what: string): void {
  if (result !== hk.Result.RESULT_OK) throw new Error(`[ItemPhysics] ${what} failed (${String(result)})`);
}

/** Copy floats into Havok's memory; the caller frees the pointer. */
function heapFloats(hk: Havok, values: Float32Array): number {
  const ptr = hk._malloc(values.length * 4);
  hk.HEAPF32.set(values, ptr / 4);
  return ptr;
}

/**
 * The map's static solids as Havok shapes, built once per map and shared by
 * every item world on that map: containers of up to {@link SOLIDS_PER_GROUP} solids each,
 * one static body apiece in a world.
 */
export class ItemSolids {
  /** One container per static body, in map order */
  readonly groups: HP_ShapeId[] = [];
  private readonly children: HP_ShapeId[] = [];
  private released = false;
  /** The lowest point of any solid (units): an item below it has left the map. */
  readonly lowestY: number;

  constructor(
    readonly hk: Havok,
    geometry: SolidGeometry,
  ) {
    const material: [number, number, number, number, number] = [
      ITEM_FRICTION,
      ITEM_FRICTION,
      ITEM_RESTITUTION,
      hk.MaterialCombine.GEOMETRIC_MEAN,
      hk.MaterialCombine.MAXIMUM,
    ];
    // Solids go in groups: one container of thousands rebuilds itself on every
    // add, which grows with the square of the map. Havok cannot nest
    // containers, so each group is a body of its own.
    let group: HP_ShapeId | null = null;
    let inGroup = 0;
    const add = (child: HP_ShapeId) => {
      hk.HP_Shape_SetMaterial(child, material);
      if (!group || inGroup === SOLIDS_PER_GROUP) {
        const [groupResult, next] = hk.HP_Shape_CreateContainer();
        check(hk, groupResult, "solid group");
        this.groups.push(next);
        group = next;
        inGroup = 0;
      }
      check(hk, hk.HP_Shape_AddChild(group, child, [[0, 0, 0], IDENTITY, [1, 1, 1]]), "add solid");
      inGroup++;
      this.children.push(child);
    };
    let lowest = Number.POSITIVE_INFINITY;
    for (const hull of geometry.hulls) {
      const scaled = new Float32Array(hull.length);
      for (let i = 0; i < hull.length; i++) scaled[i] = hull[i] * TO_METRES;
      for (let i = 1; i < hull.length; i += 3) lowest = Math.min(lowest, hull[i]);
      const ptr = heapFloats(hk, scaled);
      try {
        const [hullResult, shape] = hk.HP_Shape_CreateConvexHull(ptr, scaled.length / 3);
        if (hullResult === hk.Result.RESULT_OK) add(shape);
      } finally {
        hk._free(ptr);
      }
    }
    for (const mesh of geometry.meshes) {
      const scaled = new Float32Array(mesh.vertices.length);
      for (let i = 0; i < mesh.vertices.length; i++) scaled[i] = mesh.vertices[i] * TO_METRES;
      for (let i = 1; i < mesh.vertices.length; i += 3) lowest = Math.min(lowest, mesh.vertices[i]);
      const vertices = heapFloats(hk, scaled);
      const triangles = hk._malloc(mesh.triangles.length * 4);
      try {
        hk.HEAP32.set(Int32Array.from(mesh.triangles), triangles / 4);
        const [meshResult, shape] = hk.HP_Shape_CreateMesh(
          vertices,
          scaled.length / 3,
          triangles,
          mesh.triangles.length / 3,
        );
        if (meshResult === hk.Result.RESULT_OK) add(shape);
      } finally {
        hk._free(vertices);
        hk._free(triangles);
      }
    }
    this.lowestY = Number.isFinite(lowest) ? lowest : -8192;
  }

  get solidCount(): number {
    return this.children.length;
  }

  dispose(): void {
    if (this.released) return;
    this.released = true;
    for (const group of this.groups) this.hk.HP_Shape_Release(group);
    for (const child of this.children) this.hk.HP_Shape_Release(child);
    this.groups.length = 0;
    this.children.length = 0;
  }
}

interface LiveItem {
  body: HP_BodyId;
  shape: HP_ShapeId;
  restSteps: number;
  steps: number;
  settled: boolean;
}

/**
 * One Havok world over a map's solids: items added to it fly, collide with the
 * map and with each other, and come to rest. Handles are small integers.
 */
export class ItemWorld {
  private readonly hk: Havok;
  private readonly world: HP_WorldId;
  private readonly ground: HP_BodyId[] = [];
  private readonly items = new Map<number, LiveItem>();
  private nextHandle = 1;
  private disposed = false;

  constructor(readonly solids: ItemSolids) {
    const hk = solids.hk;
    this.hk = hk;
    const [worldResult, world] = hk.HP_World_Create();
    check(hk, worldResult, "world");
    this.world = world;
    hk.HP_World_SetGravity(world, [0, -ITEM_GRAVITY * TO_METRES, 0]);
    hk.HP_World_SetIdealStepTime(world, ITEM_STEP_SECONDS);
    hk.HP_World_SetSpeedLimit(world, 200, 60);
    for (const group of solids.groups) {
      const [bodyResult, ground] = hk.HP_Body_Create();
      check(hk, bodyResult, "ground");
      this.ground.push(ground);
      hk.HP_Body_SetShape(ground, group);
      hk.HP_Body_SetMotionType(ground, hk.MotionType.STATIC);
      hk.HP_Body_SetQTransform(ground, [[0, 0, 0], IDENTITY]);
      check(hk, hk.HP_World_AddBody(world, ground, false), "add ground");
    }
  }

  get count(): number {
    return this.items.size;
  }

  /** Whether anything is still in flight. */
  get moving(): boolean {
    for (const item of this.items.values()) if (!item.settled) return true;
    return false;
  }

  /** Throw an item; returns its handle. */
  add(start: ItemThrowStart): number {
    const hk = this.hk;
    const { size } = start.box;
    const [shapeResult, shape] = hk.HP_Shape_CreateBox([0, 0, 0], IDENTITY, [
      size.x * TO_METRES,
      size.y * TO_METRES,
      size.z * TO_METRES,
    ]);
    check(hk, shapeResult, "item box");
    hk.HP_Shape_SetMaterial(shape, [
      ITEM_FRICTION,
      ITEM_FRICTION,
      ITEM_RESTITUTION,
      hk.MaterialCombine.GEOMETRIC_MEAN,
      hk.MaterialCombine.MAXIMUM,
    ]);
    hk.HP_Shape_SetDensity(shape, ITEM_DENSITY);
    const [bodyResult, body] = hk.HP_Body_Create();
    check(hk, bodyResult, "item body");
    hk.HP_Body_SetShape(body, shape);
    hk.HP_Body_SetMotionType(body, hk.MotionType.DYNAMIC);
    const [massResult, mass] = hk.HP_Shape_BuildMassProperties(shape);
    if (massResult === hk.Result.RESULT_OK) hk.HP_Body_SetMassProperties(body, mass);
    hk.HP_Body_SetAngularDamping(body, ITEM_ANGULAR_DAMPING);
    hk.HP_Body_SetLinearDamping(body, 0);
    const { position: p, rotation: q } = start.pose;
    hk.HP_Body_SetQTransform(body, [
      [p.x * TO_METRES, p.y * TO_METRES, p.z * TO_METRES],
      [q.x, q.y, q.z, q.w],
    ]);
    check(hk, hk.HP_World_AddBody(this.world, body, false), "add item");
    hk.HP_Body_SetLinearVelocity(body, [
      start.velocity.x * TO_METRES,
      start.velocity.y * TO_METRES,
      start.velocity.z * TO_METRES,
    ]);
    hk.HP_Body_SetAngularVelocity(body, [start.spin.x, start.spin.y, start.spin.z]);
    const handle = this.nextHandle++;
    this.items.set(handle, { body, shape, restSteps: 0, steps: 0, settled: false });
    return handle;
  }

  /**
   * Whether a box at this pose overlaps the map's solids. A throw that would
   * start inside a wall is turned or moved before it is added: Havok pushes an
   * overlapping body out the shortest way, which for a thin wall is through it.
   */
  overlapsSolids(box: ItemBox, pose: ItemPose): boolean {
    const hk = this.hk;
    const [shapeResult, shape] = hk.HP_Shape_CreateBox([0, 0, 0], IDENTITY, [
      box.size.x * TO_METRES,
      box.size.y * TO_METRES,
      box.size.z * TO_METRES,
    ]);
    if (shapeResult !== hk.Result.RESULT_OK) return false;
    const [collectorResult, collector] = hk.HP_QueryCollector_Create(1);
    try {
      if (collectorResult !== hk.Result.RESULT_OK) return false;
      const { position: p, rotation: q } = pose;
      hk.HP_World_ShapeProximityWithCollector(this.world, collector, [
        shape,
        [p.x * TO_METRES, p.y * TO_METRES, p.z * TO_METRES],
        [q.x, q.y, q.z, q.w],
        0,
        false,
        [BigInt(0)],
      ]);
      const [, hits] = hk.HP_QueryCollector_GetNumHits(collector);
      return hits > 0;
    } finally {
      if (collectorResult === hk.Result.RESULT_OK) hk.HP_QueryCollector_Release(collector);
      hk.HP_Shape_Release(shape);
    }
  }

  /**
   * The first of these poses whose box is clear of the map: the pose itself,
   * then turned a quarter at a time about the up axis, then each of those
   * lifted {@link CLEAR_LIFT} units at a time, up to {@link CLEAR_LIFTS} times.
   * The pose itself when none is.
   */
  clearStart(box: ItemBox, pose: ItemPose): ItemPose {
    for (let lift = 0; lift <= CLEAR_LIFTS; lift++) {
      for (const turn of QUARTER_TURNS) {
        const candidate: ItemPose = {
          position: { x: pose.position.x, y: pose.position.y + lift * CLEAR_LIFT, z: pose.position.z },
          rotation: mulQuat(turn, pose.rotation),
        };
        if (!this.overlapsSolids(box, candidate)) return candidate;
      }
    }
    return pose;
  }

  /** Advance every item in flight one step. */
  step(dt: number = ITEM_STEP_SECONDS): void {
    if (!this.moving) return;
    const hk = this.hk;
    hk.HP_World_Step(this.world, dt);
    for (const item of this.items.values()) {
      if (item.settled) continue;
      item.steps++;
      const [, linear] = hk.HP_Body_GetLinearVelocity(item.body);
      const [, angular] = hk.HP_Body_GetAngularVelocity(item.body);
      const [, activation] = hk.HP_Body_GetActivationState(item.body);
      const still =
        Math.hypot(linear[0], linear[1], linear[2]) < REST_LINEAR &&
        Math.hypot(angular[0], angular[1], angular[2]) < REST_ANGULAR;
      item.restSteps = still ? item.restSteps + 1 : 0;
      if (
        activation === hk.ActivationState.INACTIVE ||
        item.restSteps >= REST_STEPS ||
        item.steps >= MAX_LANDING_STEPS
      ) {
        this.hold(item);
      }
    }
  }

  /** Where an item is, written into `out`. */
  pose(handle: number, out: ItemPose): boolean {
    const item = this.items.get(handle);
    if (!item) return false;
    const [, [t, r]] = this.hk.HP_Body_GetQTransform(item.body);
    out.position.x = t[0] * UNITS_PER_METRE;
    out.position.y = t[1] * UNITS_PER_METRE;
    out.position.z = t[2] * UNITS_PER_METRE;
    out.rotation.x = r[0];
    out.rotation.y = r[1];
    out.rotation.z = r[2];
    out.rotation.w = r[3];
    return true;
  }

  /** Its velocity in units/s, written into `out`. */
  velocity(handle: number, out: Vec3): boolean {
    const item = this.items.get(handle);
    if (!item) return false;
    const [, v] = this.hk.HP_Body_GetLinearVelocity(item.body);
    out.x = v[0] * UNITS_PER_METRE;
    out.y = v[1] * UNITS_PER_METRE;
    out.z = v[2] * UNITS_PER_METRE;
    return true;
  }

  settled(handle: number): boolean {
    return this.items.get(handle)?.settled ?? true;
  }

  /** Steps the item has flown. */
  flightSteps(handle: number): number {
    return this.items.get(handle)?.steps ?? 0;
  }

  /** At rest it stays put: later throws land on it without moving it. */
  private hold(item: LiveItem): void {
    item.settled = true;
    const hk = this.hk;
    hk.HP_Body_SetLinearVelocity(item.body, [0, 0, 0]);
    hk.HP_Body_SetAngularVelocity(item.body, [0, 0, 0]);
    hk.HP_Body_SetMotionType(item.body, hk.MotionType.STATIC);
  }

  remove(handle: number): void {
    const item = this.items.get(handle);
    if (!item) return;
    this.items.delete(handle);
    const hk = this.hk;
    hk.HP_World_RemoveBody(this.world, item.body);
    hk.HP_Body_Release(item.body);
    hk.HP_Shape_Release(item.shape);
  }

  /** Removes every item; the world and the map's solids stay. */
  clear(): void {
    for (const handle of [...this.items.keys()]) this.remove(handle);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    const hk = this.hk;
    for (const ground of this.ground) {
      hk.HP_World_RemoveBody(this.world, ground);
      hk.HP_Body_Release(ground);
    }
    hk.HP_World_Release(this.world);
  }
}

/**
 * Throw one item in a world of its own over these solids and return where it
 * comes to rest. The same solids, start and Havok build give the same pose on
 * every side, which is what lets map weapons land without replication.
 */
export function landItem(solids: ItemSolids, start: ItemThrowStart): ItemPose {
  const world = new ItemWorld(solids);
  try {
    const handle = world.add({ ...start, pose: world.clearStart(start.box, start.pose) });
    while (!world.settled(handle)) world.step();
    const pose: ItemPose = { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } };
    world.pose(handle, pose);
    return pose;
  } finally {
    world.dispose();
  }
}

/** A rotation of `angle` radians about the up axis. */
export function yawQuat(angle: number): Quat {
  return { x: 0, y: Math.sin(angle / 2), z: 0, w: Math.cos(angle / 2) };
}

/** The rotation `b` followed by `a` (Hamilton product a·b). */
export function mulQuat(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

/** No turn, then a quarter, half and three quarters about the up axis. */
const QUARTER_TURNS: readonly Quat[] = [
  { x: 0, y: 0, z: 0, w: 1 },
  { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
  { x: 0, y: 1, z: 0, w: 0 },
  { x: 0, y: Math.SQRT1_2, z: 0, w: -Math.SQRT1_2 },
];

/** How far a start inside the map is lifted per try, and how many tries (units). */
const CLEAR_LIFT = 8;
const CLEAR_LIFTS = 4;

/** Rotate `v` by `q`. */
export function rotateVec(q: Quat, v: Vec3): Vec3 {
  // t = 2 * cross(q.xyz, v); v' = v + w * t + cross(q.xyz, t)
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}
