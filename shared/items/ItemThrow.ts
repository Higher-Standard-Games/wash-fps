/**
 * ItemThrow — where loose items come to rest.
 *
 * Map items come to rest when a map loads, identically on the server, the
 * client and in bot map knowledge, so an item's resting spot — and with it the
 * pickup trigger and bot item goals — agrees everywhere without being
 * replicated. Weapons are tossed as Havok bodies (ItemPhysics) over the map's
 * solids and lie where they land; everything else drops straight down as a
 * small box swept through the shared collision world. Without Havok solids a
 * weapon takes the small box too, and a dropped weapon on a server without
 * them is stepped the same way.
 */

import type { AABB, CollisionWorld } from "../../../../shared/collision/CollisionWorld";
import type { Vec3 } from "../../../../shared/server/simulation/types";
import type { PickupEntry } from "../bsp/PickupTable";
import {
  ITEM_GRAVITY,
  ITEM_STEP_SECONDS,
  type ItemSolids,
  type ItemThrowStart,
  landItem,
  type Quat,
} from "./ItemPhysics";
import { weaponBox } from "./WeaponBoxes";

export { ITEM_GRAVITY, ITEM_STEP_SECONDS };

/** Collision box of a thrown item. */
export const ITEM_BOUNDS: AABB = { min: { x: -4, y: -4, z: -4 }, max: { x: 4, y: 4, z: 4 } };

/** Horizontal velocity kept per grounded step. */
const GROUND_FRICTION = 0.82;

/** Speed below which a grounded item has come to rest (units/s). */
const SETTLE_SPEED = 5;

/** How long a map weapon's throw is followed before it is treated as never landing. */
const MAX_LANDING_STEPS = 5 * 125;

/**
 * Share of its falling speed a dropped weapon keeps as it bounces off the
 * floor. Map items land without bouncing, so where they rest is unchanged.
 */
export const DROPPED_WEAPON_BOUNCE = 0.35;

/** Falling speed below which a landing is a stop rather than a bounce (units/s). */
const BOUNCE_MIN_SPEED = 90;

/** Horizontal velocity kept through a bounce. */
const BOUNCE_KEEP_HORIZONTAL = 0.7;

/** Upward pop given to a map-spawned weapon. */
const MAP_TOSS_UP = 95;

/** Horizontal scatter of that pop, kept small so a weapon lands beside its authored spot. */
const MAP_TOSS_SPREAD = 22;

export interface ThrownItem {
  position: Vec3;
  velocity: Vec3;
  settled: boolean;
  /** Share of falling speed kept on hitting the floor; none when absent */
  bounce?: number;
}

/** Advance a thrown item one step: gravity, collision, then ground friction and settling. */
export function stepThrownItem(item: ThrownItem, collision: CollisionWorld, dt: number = ITEM_STEP_SECONDS): void {
  if (item.settled) return;
  const { position, velocity } = item;
  velocity.y -= ITEM_GRAVITY * dt;
  const fallSpeed = -velocity.y;

  const result = collision.stepSlideMove(
    { x: position.x, y: position.y, z: position.z },
    { x: velocity.x, y: velocity.y, z: velocity.z },
    dt,
    ITEM_BOUNDS,
  );
  position.x = result.endPos.x;
  position.y = result.endPos.y;
  position.z = result.endPos.z;
  velocity.x = result.velocity.x;
  velocity.y = result.velocity.y;
  velocity.z = result.velocity.z;

  if (!result.grounded) return;
  if (item.bounce && fallSpeed * item.bounce > BOUNCE_MIN_SPEED) {
    // Off the floor again, with what the landing left it
    velocity.y = fallSpeed * item.bounce;
    velocity.x *= BOUNCE_KEEP_HORIZONTAL;
    velocity.z *= BOUNCE_KEEP_HORIZONTAL;
    return;
  }
  velocity.x *= GROUND_FRICTION;
  velocity.z *= GROUND_FRICTION;
  const horizontalSpeed = Math.sqrt(velocity.x * velocity.x + velocity.z * velocity.z);
  if (horizontalSpeed < SETTLE_SPEED && Math.abs(velocity.y) < SETTLE_SPEED) {
    velocity.x = 0;
    velocity.y = 0;
    velocity.z = 0;
    item.settled = true;
  }
}

/**
 * Throw an item until it comes to rest. Returns where it settled, or null when
 * it never does within the step budget — falling into a void, or wedged.
 */
export function landThrownItem(
  start: Vec3,
  velocity: Vec3,
  collision: CollisionWorld,
  maxSteps: number = MAX_LANDING_STEPS,
): Vec3 | null {
  const item: ThrownItem = { position: { ...start }, velocity: { ...velocity }, settled: false };
  for (let step = 0; step < maxSteps && !item.settled; step++) {
    stepThrownItem(item, collision);
  }
  return item.settled ? item.position : null;
}

/** A map weapon's spawn toss, derived from its pickup id so every side throws it the same way. */
export function mapWeaponTossVelocity(pickupId: number): Vec3 {
  const angle = ((pickupId * 2.399963) % (Math.PI * 2)) + 0.5;
  const spread = MAP_TOSS_SPREAD * (0.35 + ((pickupId * 0.618) % 1) * 0.65);
  return { x: Math.cos(angle) * spread, y: MAP_TOSS_UP, z: Math.sin(angle) * spread };
}

/** Fractional part of `id × k`: a draw in [0, 1) from a pickup id. */
function draw(id: number, k: number): number {
  const v = (id + 1) * k;
  return v - Math.floor(v);
}

/** A unit direction in the horizontal plane from `u` in [-1, 1], without trigonometry. */
function flatDirection(u: number): { x: number; z: number } {
  const d = 1 + u * u;
  return { x: (1 - u * u) / d, z: (2 * u) / d };
}

/** Lift of a map weapon's start above its authored origin, clear of the floor (units). */
const MAP_TOSS_LIFT = 16;
/** Spin a map weapon is tossed with, at most, about each axis (rad/s). */
const MAP_TOSS_SPIN = 5;

/**
 * A map weapon's spawn toss as a Havok throw, derived from its pickup id: a
 * pop up with a little scatter, a heading and a tumble. Built from arithmetic
 * alone — no trigonometry, whose last bit may differ between JavaScript
 * engines — so the server, every browser and the bots throw it the same way.
 */
export function mapWeaponThrow(pickupId: number, weaponId: string, origin: Vec3): ItemThrowStart {
  // Half-angle heading: (0, s, 0, c) with c² + s² = 1 for any u, a whole turn as u runs -∞..∞
  const heading = flatDirection(draw(pickupId, 0.618034) * 2 - 1);
  const rotation: Quat = { x: 0, y: heading.z, z: 0, w: heading.x };
  const toss = flatDirection(draw(pickupId, 0.414214) * 2 - 1);
  const spread = MAP_TOSS_SPREAD * (0.35 + draw(pickupId, 0.732051) * 0.65);
  const sign = draw(pickupId, 0.302776) < 0.5 ? -1 : 1;
  return {
    box: weaponBox(weaponId),
    pose: { position: { x: origin.x, y: origin.y + MAP_TOSS_LIFT, z: origin.z }, rotation },
    velocity: { x: toss.x * spread * sign, y: MAP_TOSS_UP, z: toss.z * spread * sign },
    spin: {
      x: (draw(pickupId, 0.236068) * 2 - 1) * MAP_TOSS_SPIN,
      y: (draw(pickupId, 0.645751) * 2 - 1) * MAP_TOSS_SPIN * 0.5,
      z: (draw(pickupId, 0.162278) * 2 - 1) * MAP_TOSS_SPIN,
    },
  };
}

/**
 * The pickup table with every map item where it comes to rest: a weapon where
 * its spawn toss lands, anything else dropped straight onto the floor beneath
 * it. Maps often put armor or health some way above the floor for the game to
 * drop, and a trigger left up there cannot be reached from where the item is
 * drawn. An item the map marks suspended keeps its spot, as does one that never
 * settles. Without a collision world the table is returned unchanged.
 *
 * With the map's Havok solids a weapon is tossed as a body the size of its
 * model and comes to rest with a `rotation`; its `position` is then the centre
 * of its box. One that leaves the map keeps its authored spot.
 */
export function landMapPickups(
  entries: readonly PickupEntry[],
  collision: CollisionWorld | null,
  solids: ItemSolids | null = null,
): PickupEntry[] {
  return entries.map((entry) => {
    if (!collision) return entry;
    if (entry.type !== "weapon" && entry.suspended) return entry;
    if (entry.type === "weapon" && solids) {
      const rest = landItem(solids, mapWeaponThrow(entry.id, entry.kind, entry.position));
      if (rest.position.y < solids.lowestY) return entry;
      return { ...entry, position: rest.position, rotation: rest.rotation };
    }
    const velocity = entry.type === "weapon" ? mapWeaponTossVelocity(entry.id) : { x: 0, y: 0, z: 0 };
    const rest = landThrownItem(entry.position, velocity, collision);
    return rest ? { ...entry, position: rest } : entry;
  });
}
