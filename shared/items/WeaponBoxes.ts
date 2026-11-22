/**
 * Each weapon's collision box as its model is drawn on the ground: the union
 * of its meshes' POSITION bounds in the GLB times the weapon's scale (the
 * models carry no node transforms, and world weapons draw their meshes
 * unparented from the glTF root). The barrel points along +x.
 *
 * `centre` is the box's centre in the model's own space: a body at pose P
 * draws its model at P.position − P.rotation · centre.
 */

import type { Vec3 } from "../../../../shared/server/simulation/types";
import type { ItemBox } from "./ItemPhysics";

export interface WeaponBox extends ItemBox {
  centre: Vec3;
}

const box = (size: [number, number, number], centre: [number, number, number]): WeaponBox => ({
  size: { x: size[0], y: size[1], z: size[2] },
  centre: { x: centre[0], y: centre[1], z: centre[2] },
});

const WEAPON_BOXES: Readonly<Record<string, WeaponBox>> = {
  machinegun: box([99.2, 31.8, 9.4], [21.8, 3.3, 0]),
  riotgun: box([82, 27.1, 10], [21, 7, 0]),
  glauncher: box([67.6, 26.9, 13.5], [31.6, 7.6, 0]),
  rlauncher: box([85.6, 24.3, 14], [29, 6.9, 0]),
  plasmagun: box([79, 28.6, 17.2], [20.5, 7.7, 0]),
  voltaic: box([71.2, 26, 10.1], [23.2, 7, 0]),
  lasergun: box([71.2, 26, 10.1], [23.2, 7, 0]),
  electrobolt: box([95.9, 27.7, 14.2], [27.9, 7.2, 0]),
};

/** A gun of middling size, for a weapon without a measured box. */
const DEFAULT_BOX = box([80, 27, 12], [24, 6, 0]);

export function weaponBox(weaponId: string): WeaponBox {
  return WEAPON_BOXES[weaponId] ?? DEFAULT_BOX;
}
