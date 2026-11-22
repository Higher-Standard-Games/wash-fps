/**
 * A synthetic BSP of solid boxes over the real SweepCollisionBackend.
 *
 * WORLD (Q3 coords, z up; the collision API is Babylon, y up):
 *   floor     z <= 0 everywhere
 *   platform  x <= 0, top at z = 128, so there is a ledge at x = 0
 */

import type { BspBrushSide, BspFile, BspPlane } from "../../../../../../engine/loader/bsp/BspLoader";
import { ContentFlags } from "../../../../../../engine/physics/ContentFlags";
import { SweepBackendAdapter } from "../../../../../../engine/physics/SweepBackendAdapter";
import { SweepCollisionBackend } from "../../../../../../engine/physics/SweepCollisionBackend";
import type { CollisionWorld } from "../../../../../../shared/collision/CollisionWorld";
import { SharedCollisionWorld } from "../../../../../../shared/collision/SharedCollisionWorld";

export type Triple = [number, number, number];

export interface BoxSpec {
  min: Triple;
  max: Triple;
  name: string;
  contentFlags: number;
}

function boxPlanes(min: Triple, max: Triple): BspPlane[] {
  return [
    { normal: [1, 0, 0], dist: max[0] },
    { normal: [-1, 0, 0], dist: -min[0] },
    { normal: [0, 1, 0], dist: max[1] },
    { normal: [0, -1, 0], dist: -min[1] },
    { normal: [0, 0, 1], dist: max[2] },
    { normal: [0, 0, -1], dist: -min[2] },
  ];
}

export function buildBsp(boxes: BoxSpec[]): BspFile {
  const planes: BspPlane[] = [];
  const brushSides: BspBrushSide[] = [];
  const brushes: BspFile["brushes"] = [];
  const textures: BspFile["textures"] = [];
  const leafBrushes: number[] = [];

  boxes.forEach((box, i) => {
    textures.push({ name: box.name, contentFlags: box.contentFlags, surfaceFlags: 0 });
    const firstSide = brushSides.length;
    for (const p of boxPlanes(box.min, box.max)) {
      brushSides.push({ planeIndex: planes.length, shaderIndex: i });
      planes.push(p);
    }
    brushes.push({ firstSide, numSides: 6, shaderIndex: i });
    leafBrushes.push(i);
  });

  const big: Triple = [1e6, 1e6, 1e6];
  const negBig: Triple = [-1e6, -1e6, -1e6];
  return {
    header: { isFBSP: false },
    lumps: [],
    entities: [],
    textures,
    planes,
    nodes: [{ planeIndex: 0, children: [-1, -1] as [number, number], mins: negBig, maxs: big }],
    leafs: [
      {
        cluster: 0,
        area: 0,
        mins: negBig,
        maxs: big,
        firstLeafFace: 0,
        numLeafFaces: 0,
        firstLeafBrush: 0,
        numLeafBrushes: leafBrushes.length,
      },
    ],
    leafFaces: [],
    leafBrushes,
    models: [],
    brushes,
    brushSides,
    vertices: [],
    meshVerts: [],
    effects: [],
    faces: [],
    lightmaps: [],
    lightVols: [],
    visData: null,
    lightmapSize: 128,
  } as unknown as BspFile;
}

export async function world(boxes: BoxSpec[]): Promise<CollisionWorld> {
  const backend = new SweepCollisionBackend();
  await backend.init(buildBsp(boxes));
  return new SharedCollisionWorld(new SweepBackendAdapter(backend));
}

export const FLOOR: BoxSpec = {
  min: [-4000, -4000, -4000],
  max: [4000, 4000, 0],
  name: "floor",
  contentFlags: ContentFlags.SOLID,
};
export const PLATFORM: BoxSpec = {
  min: [-4000, -4000, 0],
  max: [0, 4000, 128],
  name: "platform",
  contentFlags: ContentFlags.SOLID,
};
export const level = () => world([FLOOR, PLATFORM]);
