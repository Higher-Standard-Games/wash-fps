/**
 * Weapons as Havok bodies over a synthetic BSP's solids (fixtures/boxLevel),
 * with the real Havok build the game server loads.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brushCorners } from "../../../../../engine/physics/BrushCorners";
import { loadNodeHavok } from "../../../server/HavokNode";
import type { PickupEntry } from "../../bsp/PickupTable";
import { type ItemPose, ItemSolids, ItemWorld, landItem, mulQuat, rotateVec, yawQuat } from "../ItemPhysics";
import { landMapPickups, mapWeaponThrow } from "../ItemThrow";
import { weaponBox } from "../WeaponBoxes";
import { level } from "./fixtures/boxLevel";

let solids: ItemSolids;

beforeAll(async () => {
  const collision = await level();
  solids = new ItemSolids(await loadNodeHavok(), collision.solidGeometry!());
});
afterAll(() => solids.dispose());

const rocket = weaponBox("rlauncher");
const upright = { x: 0, y: 0, z: 0, w: 1 };

/** The box's lowest point at this pose. */
function lowestPoint(pose: ItemPose, size = rocket.size): number {
  let lowest = Number.POSITIVE_INFINITY;
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const corner = rotateVec(pose.rotation, { x: (sx * size.x) / 2, y: (sy * size.y) / 2, z: (sz * size.z) / 2 });
        lowest = Math.min(lowest, pose.position.y + corner.y);
      }
  return lowest;
}

describe("brushCorners", () => {
  it("finds a box brush's eight corners and turns them Y up", () => {
    // x 0..10, y 0..20, z 0..30 in Q3 space
    const planes = [1, 0, 0, 10, -1, 0, 0, 0, 0, 1, 0, 20, 0, -1, 0, 0, 0, 0, 1, 30, 0, 0, -1, 0];
    const corners = brushCorners(planes)!;
    expect(corners).toHaveLength(24);
    const ys = new Set<number>();
    const zs = new Set<number>();
    for (let i = 0; i < corners.length; i += 3) {
      ys.add(corners[i + 1]);
      zs.add(corners[i + 2]);
    }
    // Q3 z (0..30) is Babylon y; Q3 y (0..20) is Babylon z
    expect([...ys].sort((a, b) => a - b)).toEqual([0, 30]);
    expect([...zs].sort((a, b) => a - b)).toEqual([0, 20]);
  });

  it("keeps only corners inside every plane, and none for a brush with no volume", () => {
    // A wedge: the box cut by a slope through two of its edges
    const s = Math.SQRT1_2;
    const wedge = [1, 0, 0, 10, -1, 0, 0, 0, 0, 1, 0, 10, 0, -1, 0, 0, 0, 0, 1, 10, 0, 0, -1, 0, s, 0, s, 10 * s];
    expect(brushCorners(wedge)!.length / 3).toBe(6);
    const flat = [0, 0, 1, 0, 0, 0, -1, 0, 1, 0, 0, 10, -1, 0, 0, 0, 0, 1, 0, 10, 0, -1, 0, 0];
    expect(brushCorners(flat)).toBeNull();
  });
});

describe("ItemWorld", () => {
  it("throws a gun that tumbles, lands on the floor and comes to rest", () => {
    const world = new ItemWorld(solids);
    try {
      const handle = world.add({
        box: rocket,
        pose: { position: { x: 400, y: 64, z: 0 }, rotation: upright },
        velocity: { x: 120, y: 220, z: 40 },
        spin: { x: 2, y: 1, z: 8 },
      });
      const pose: ItemPose = { position: { x: 0, y: 0, z: 0 }, rotation: { ...upright } };
      let turned = false;
      let peak = 0;
      while (!world.settled(handle)) {
        world.step();
        world.pose(handle, pose);
        peak = Math.max(peak, pose.position.y);
        if (Math.abs(pose.rotation.w) < 0.9) turned = true;
      }
      expect(peak).toBeGreaterThan(80);
      expect(turned).toBe(true);
      // At rest on the floor (y = 0), not in it, and moved along its throw
      expect(lowestPoint(pose)).toBeGreaterThan(-1);
      expect(lowestPoint(pose)).toBeLessThan(1.5);
      expect(pose.position.x).toBeGreaterThan(420);
      expect(Math.hypot(pose.rotation.x, pose.rotation.y, pose.rotation.z, pose.rotation.w)).toBeCloseTo(1, 4);
      expect(world.moving).toBe(false);
    } finally {
      world.dispose();
    }
  });

  it("holds a landed gun still under the next one that lands on it", () => {
    const world = new ItemWorld(solids);
    try {
      const first = world.add({
        box: rocket,
        pose: { position: { x: 600, y: 20, z: 0 }, rotation: upright },
        velocity: { x: 0, y: 0, z: 0 },
        spin: { x: 0, y: 0, z: 0 },
      });
      while (!world.settled(first)) world.step();
      const rest: ItemPose = { position: { x: 0, y: 0, z: 0 }, rotation: { ...upright } };
      world.pose(first, rest);
      const second = world.add({
        box: rocket,
        pose: { position: { x: 600, y: 120, z: 0 }, rotation: upright },
        velocity: { x: 0, y: -100, z: 0 },
        spin: { x: 1, y: 0, z: 0 },
      });
      while (!world.settled(second)) world.step();
      // It came down on the first, which stayed where it lay
      const after: ItemPose = { position: { x: 0, y: 0, z: 0 }, rotation: { ...upright } };
      world.pose(first, after);
      expect(after.position).toEqual(rest.position);
    } finally {
      world.dispose();
    }
  });

  it("tells a start inside the map from one in the open, and turns or lifts it clear", () => {
    const world = new ItemWorld(solids);
    try {
      // Against the platform's side (x = 0): the barrel would reach into it
      const pose = { position: { x: 30, y: 20, z: 0 }, rotation: yawQuat(Math.PI) };
      expect(world.overlapsSolids(rocket, pose)).toBe(true);
      expect(world.overlapsSolids(rocket, { position: { x: 400, y: 30, z: 0 }, rotation: upright })).toBe(false);
      const clear = world.clearStart(rocket, pose);
      expect(world.overlapsSolids(rocket, clear)).toBe(false);
    } finally {
      world.dispose();
    }
  });

  it("removes an item's body with it", () => {
    const world = new ItemWorld(solids);
    try {
      const handle = world.add({
        box: rocket,
        pose: { position: { x: 400, y: 64, z: 0 }, rotation: upright },
        velocity: { x: 0, y: 0, z: 0 },
        spin: { x: 0, y: 0, z: 0 },
      });
      world.remove(handle);
      expect(world.count).toBe(0);
      expect(world.settled(handle)).toBe(true);
    } finally {
      world.dispose();
    }
  });
});

describe("map weapons landed with Havok", () => {
  const weapon = (id: number, position: { x: number; y: number; z: number }): PickupEntry => ({
    id,
    classname: "weapon_rocketlauncher",
    type: "weapon",
    kind: "rlauncher",
    position,
  });

  it("lie on the floor near their authored spot, with a rotation", async () => {
    const [landed] = landMapPickups([weapon(7, { x: -400, y: 152, z: 0 })], await level(), solids);
    expect(landed.rotation).toBeDefined();
    const lowest = lowestPoint({ position: landed.position, rotation: landed.rotation! });
    expect(lowest).toBeGreaterThan(127);
    expect(lowest).toBeLessThan(129.5);
    expect(Math.hypot(landed.position.x + 400, landed.position.z)).toBeLessThan(64);
  });

  it("land the same in two worlds built separately, as the server, the client and bots do", async () => {
    const entries = [
      weapon(0, { x: -400, y: 152, z: 0 }),
      weapon(7, { x: -12, y: 136, z: 300 }),
      weapon(13, { x: 40, y: 152, z: 0 }),
    ];
    const other = new ItemSolids(solids.hk, (await level()).solidGeometry!());
    try {
      const server = landMapPickups(entries, await level(), solids);
      const client = landMapPickups(entries, await level(), other);
      expect(client).toStrictEqual(server);
    } finally {
      other.dispose();
    }
  });

  it("are tossed from a heading and spin of their own, without trigonometry's last bit", () => {
    const a = mapWeaponThrow(3, "rlauncher", { x: 0, y: 0, z: 0 });
    const b = mapWeaponThrow(4, "rlauncher", { x: 0, y: 0, z: 0 });
    expect(a.pose.rotation).not.toEqual(b.pose.rotation);
    const q = a.pose.rotation;
    expect(Math.hypot(q.x, q.y, q.z, q.w)).toBeCloseTo(1, 12);
    expect(mapWeaponThrow(3, "rlauncher", { x: 0, y: 0, z: 0 })).toEqual(a);
  });

  it("land the same whichever order items before them took", () => {
    const start = mapWeaponThrow(9, "rlauncher", { x: 300, y: 40, z: 100 });
    const alone = landItem(solids, start);
    landItem(solids, mapWeaponThrow(2, "plasmagun", { x: -300, y: 200, z: 0 }));
    expect(landItem(solids, start)).toEqual(alone);
  });

  it("compose quarter turns into a half turn", () => {
    const quarter = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 };
    const half = mulQuat(quarter, quarter);
    expect(half.y).toBeCloseTo(1, 12);
    expect(half.w).toBeCloseTo(0, 12);
  });
});
