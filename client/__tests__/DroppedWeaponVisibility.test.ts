import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Scene } from "@babylonjs/core/scene";
import { afterEach, describe, expect, it, vi } from "vitest";
import { weaponBox } from "../../shared/items/WeaponBoxes";
import type { DroppedWeaponInfo } from "../DroppedWeaponRenderer";

/**
 * A dropped weapon out of view is hidden and kept, not thrown away.
 *
 * The server sends every dropped weapon whatever the PVS, so a weapon missing
 * from a snapshot is gone. One that is merely behind a wall stays: rebuilding it
 * on the way back into view loaded the model again.
 */
const pvs = vi.hoisted(() => ({ visible: new Set<number>() }));

vi.mock("../../../../engine/loader/bsp/BspManager", () => ({
  BspManager: {
    getInstance: () => ({
      getPvsCuller: () => ({ isPositionVisible: (at: { x: number }) => pvs.visible.has(at.x) }),
    }),
  },
}));
// No model: the visual's load finds nothing and leaves `mesh` empty.
vi.mock("../../../../engine/loader/AssetPreloader", () => ({
  AssetPreloader: { getInstance: () => ({ hasModel: () => false }) },
}));
vi.mock("../../../../engine/loader/model/ModelLoader", () => ({
  ModelLoader: { getInstance: () => ({ isInitialized: () => true, loadModel: async () => null }) },
}));
vi.mock("../../../../engine/physics/PhysicsSystem", () => ({
  PhysicsSystem: { getInstance: () => ({ removeBody: vi.fn(() => true) }) },
}));
vi.mock("../../world/PickupPrompt", () => ({ hidePickupPrompt: vi.fn(), showPickupPrompt: vi.fn() }));

const { DroppedWeaponRenderer } = await import("../DroppedWeaponRenderer");

interface Visual {
  mesh: { setEnabled(on: boolean): void; position: Vector3 } | null;
  setVisible(on: boolean): void;
  dispose(): void;
}

function renderer(presentationOnly = true) {
  // Demo-style (presentation only) by default, so no pickup prompt is involved.
  const r = new DroppedWeaponRenderer({} as Scene, presentationOnly);
  const weapons = (r as unknown as { weapons: Map<string, Visual> }).weapons;
  const sync = (ids: Record<string, number>) => {
    const entities = new Map<string, DroppedWeaponInfo>();
    for (const [id, x] of Object.entries(ids)) entities.set(id, { x, y: 0, z: 0, weaponId: "rlauncher" });
    r.syncServerEntities(entities);
  };
  return { r, weapons, sync };
}

afterEach(() => pvs.visible.clear());

describe("dropped weapons and the camera's PVS", () => {
  it("hides a weapon out of view and shows the same one again, with no rebuild", () => {
    const { r, weapons, sync } = renderer();
    pvs.visible.add(100);
    sync({ item_1: 100 });
    const visual = weapons.get("item_1") as Visual;
    const setEnabled = vi.fn();
    visual.mesh = { setEnabled, position: new Vector3(100, 0, 0) };

    pvs.visible.clear();
    sync({ item_1: 100 });
    expect(weapons.get("item_1")).toBe(visual);
    expect(setEnabled).toHaveBeenLastCalledWith(false);

    pvs.visible.add(100);
    sync({ item_1: 100 });
    expect(weapons.get("item_1")).toBe(visual);
    expect(setEnabled).toHaveBeenLastCalledWith(true);
    visual.mesh = null;
    r.dispose();
  });

  it("disposes a weapon the server stopped sending", () => {
    const { r, weapons, sync } = renderer();
    sync({ item_1: 100, item_2: 200 });
    const gone = weapons.get("item_2") as Visual;
    const dispose = vi.spyOn(gone, "dispose");

    sync({ item_1: 100 });

    expect(dispose).toHaveBeenCalled();
    expect(weapons.has("item_2")).toBe(false);
    expect(weapons.has("item_1")).toBe(true);
    r.dispose();
  });

  it("draws between the server's poses on its tick clock, and holds still without new ones", () => {
    const { r, weapons } = renderer(false);
    let clock = 1000;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const sample = (tick: number, x: number) =>
      r.syncServerEntities(
        new Map([["item_1", { x, y: 50, z: 0, weaponId: "rlauncher", rotation: { x: 0, y: 0, z: 0, w: 1 } }]]),
        tick,
      );
    try {
      sample(100, 0);
      const visual = weapons.get("item_1") as unknown as Visual & { position: Vector3 };
      const mesh = { position: new Vector3(), rotationQuaternion: new Quaternion(), setEnabled: vi.fn() };
      visual.mesh = mesh;
      sample(102, 20);
      r.updateVisuals();
      // Two ticks behind the newest at first, then half way after one tick of time
      clock += 8;
      r.updateVisuals();
      expect(visual.position.x).toBeCloseTo(10, 0);
      // The model's origin sits off the box centre by the turned centre offset
      const centre = weaponBox("rlauncher").centre;
      expect(mesh.position.x).toBeCloseTo(visual.position.x - centre.x, 3);
      expect(mesh.position.y).toBeCloseTo(50 - centre.y, 3);

      // No new snapshot (a paused demo): it reaches the newest pose and stays
      for (let i = 0; i < 30; i++) {
        clock += 16;
        r.updateVisuals();
      }
      expect(visual.position.x).toBeCloseTo(20, 5);

      // A seek back starts again from the earlier pose
      sample(50, -40);
      r.updateVisuals();
      expect(visual.position.x).toBeCloseTo(-40, 5);
      visual.mesh = null;
    } finally {
      now.mockRestore();
      r.dispose();
    }
  });

  it("turns the model to the server's rotation", () => {
    const { r, weapons } = renderer(false);
    const quarter = Quaternion.RotationAxis(Vector3.Up(), Math.PI / 2);
    const rotation = { x: quarter.x, y: quarter.y, z: quarter.z, w: quarter.w };
    try {
      r.syncServerEntities(new Map([["item_1", { x: 0, y: 0, z: 0, weaponId: "rlauncher", rotation }]]), 10);
      const visual = weapons.get("item_1") as unknown as Visual;
      const mesh = { position: new Vector3(), rotationQuaternion: new Quaternion(), setEnabled: vi.fn() };
      visual.mesh = mesh;
      r.updateVisuals();
      expect(mesh.rotationQuaternion.y).toBeCloseTo(quarter.y, 5);
      expect(mesh.rotationQuaternion.w).toBeCloseTo(quarter.w, 5);
      visual.mesh = null;
    } finally {
      r.dispose();
    }
  });
});
