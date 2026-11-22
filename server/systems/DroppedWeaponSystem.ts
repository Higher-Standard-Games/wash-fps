/**
 * Dropped Weapon System
 *
 * Manages weapons dropped by players (on swap or death).
 * Dropped weapons are EntityType.Item entities with position + metadata.
 * They can be picked up by other players and despawn after a timeout.
 *
 * Physics: with the map's Havok solids (setItemSolids) each drop is a rigid
 * box the size of its model in one live item world: it flies, tumbles,
 * bounces off the map and the other drops, and comes to rest, after which it
 * is held still. Its position and rotation go out in snapshots and clients
 * draw them. Without solids a drop is stepped as a small box through the
 * collision world (shared/items/ItemThrow) and has no rotation.
 */

import type { SubsystemConfig } from "@engine/server/core/Subsystem";
import { Subsystem } from "@engine/server/core/Subsystem";
import type { WorldState } from "@engine/server/core/WorldState";
import { createDroppedWeaponEntity } from "@engine/server/ecs/Entity";
import { DEFAULT_PHYSICS_TICK_RATE as TICK_RATE } from "@shared/server/simulation/physics/constants";
import type { EntityId, TickNumber } from "@shared/server/simulation/types";
import { entityId } from "@shared/server/simulation/types";
import type { CollisionWorld } from "../../../../engine/network/systems/collision/CollisionWorld";
import { type ItemPose, type ItemSolids, ItemWorld, type Quat, yawQuat } from "../../shared/items/ItemPhysics";
import { DROPPED_WEAPON_BOUNCE, ITEM_GRAVITY, stepThrownItem } from "../../shared/items/ItemThrow";
import { weaponBox } from "../../shared/items/WeaponBoxes";

// ═══════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════

/** Metadata for a dropped weapon entity */
interface DroppedWeaponMeta {
  entityId: EntityId;
  weaponId: string;
  ammo: number;
  spawnTick: number;
  /** Current velocity (zeroed once settled) */
  velocity: { x: number; y: number; z: number };
  /** Whether the weapon has landed and stopped moving */
  settled: boolean;
  /** Floor Y for this weapon (derived from spawn position) */
  floorY: number;
  /** Its body in the item world, or null when it is stepped as a point */
  body: number | null;
  /** How it lies, for a Havok body; null for a point */
  rotation: Quat | null;
}

/** Request to spawn a dropped weapon */
export interface WeaponDropRequest {
  weaponId: string;
  ammo: number;
  position: { x: number; y: number; z: number };
  velocity?: { x: number; y: number; z: number };
  /** Tumble it leaves the hand with, radians/s about world axes */
  spin?: { x: number; y: number; z: number };
}

/** Event emitted when a weapon is dropped (for client broadcast) */
export interface WeaponDropEvent {
  entityId: string; // Network entity ID (e.g. 'item_50001')
  weaponId: string;
  x: number;
  y: number;
  z: number;
  velX: number;
  velY: number;
  velZ: number;
}

const CONFIG: SubsystemConfig = {
  name: "DroppedWeapon",
  priority: 12, // Before PickupSystem (15) so drops are visible for pickup same tick
  tickRate: 0, // every base tick — the rate comes from ServerTiming, not a per-subsystem literal (QA-24)
};

/** Despawn time in seconds */
const DESPAWN_TIME = 15;

/**
 * Simulation base tick rate (Hz). Subsystems run every base tick (`CONFIG.tickRate`
 * is 0, QA-24), so time-derived values must use the base rate, NOT the per-subsystem
 * rate — otherwise `1 / CONFIG.tickRate` is Infinity and `DESPAWN_TIME * CONFIG.tickRate`
 * is 0 (weapons get NaN physics and despawn the same tick they drop).
 */
const BASE_TICK_RATE = TICK_RATE;

/** Offset from player origin Y to estimate the floor Y (Q3: origin is 24 above feet) */
const PLAYER_ORIGIN_HEIGHT = 24;

/** Velocity magnitude below which the no-collision fallback considers a drop settled */
const SETTLE_SPEED = 5;

/** Bounce coefficient (energy retained per bounce) */
const BOUNCE_COEFF = 0.3;

/** How far below the map's lowest solid a falling drop is gone (units). */
const OUT_OF_MAP = 256;

/** Tumble given to a drop that asks for none (rad/s). */
const DEFAULT_SPIN = { x: 0, y: 2, z: 6 };

// ═══════════════════════════════════════════════════════════════════
// DROPPED WEAPON SYSTEM
// ═══════════════════════════════════════════════════════════════════

export class DroppedWeaponSystem extends Subsystem {
  /** Metadata for each dropped weapon entity */
  private droppedWeapons: Map<EntityId, DroppedWeaponMeta> = new Map();

  /** Pending drop requests (queued by WeaponSystem, consumed on tick) */
  private pendingDrops: WeaponDropRequest[] = [];

  /** Pending events for client broadcast */
  private pendingDropEvents: WeaponDropEvent[] = [];

  /** Next entity ID for dropped weapons */
  private nextDropId: number = 50001;

  /** Despawn time in ticks (computed from tick rate) */
  private despawnTicks: number;

  /** Seconds per tick */
  private dt: number;

  /** Collision world for floor detection (optional) */
  private collisionWorld: CollisionWorld | null = null;

  /** Havok world the drops fly in, when the map's solids are set */
  private items: ItemWorld | null = null;
  private readonly scratchPose: ItemPose = { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } };

  constructor() {
    super(CONFIG);
    this.despawnTicks = DESPAWN_TIME * BASE_TICK_RATE;
    this.dt = 1 / BASE_TICK_RATE;
  }

  /**
   * Set the collision world for accurate floor detection.
   * When set, dropped weapons trace downward to find the real BSP floor
   * instead of estimating from the dropper's Y position.
   */
  setCollisionWorld(collision: CollisionWorld): void {
    this.collisionWorld = collision;
  }

  /** Throw drops as Havok bodies over these solids; null steps them as points. */
  setItemSolids(solids: ItemSolids | null): void {
    this.items?.dispose();
    this.items = solids ? new ItemWorld(solids) : null;
    for (const meta of this.droppedWeapons.values()) meta.body = null;
  }

  // ────────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────────

  /**
   * Queue a weapon drop (called by WeaponSystem when a weapon is swapped out or on death)
   */
  queueDrop(request: WeaponDropRequest): void {
    this.pendingDrops.push(request);
  }

  /**
   * Get pending drop events (consumed by GameServer for broadcast)
   */
  getPendingDropEvents(): WeaponDropEvent[] {
    const events = this.pendingDropEvents;
    this.pendingDropEvents = [];
    return events;
  }

  /**
   * Get metadata for a dropped weapon entity (used by PickupSystem)
   */
  getDroppedWeaponMeta(eId: EntityId): DroppedWeaponMeta | undefined {
    return this.droppedWeapons.get(eId);
  }

  /**
   * Remove a dropped weapon after it's been picked up
   */
  removeDroppedWeapon(eId: EntityId): void {
    const meta = this.droppedWeapons.get(eId);
    if (meta?.body != null) this.items?.remove(meta.body);
    this.droppedWeapons.delete(eId);
  }

  /** Remove all warmup drops and queued drop work from the authoritative world. */
  resetForMatch(state: WorldState): void {
    for (const eId of this.droppedWeapons.keys()) {
      state.removeEntity(eId);
    }
    this.items?.clear();
    this.droppedWeapons.clear();
    this.pendingDrops = [];
    this.pendingDropEvents = [];
  }

  // ────────────────────────────────────────────────────────────────
  // Subsystem update
  // ────────────────────────────────────────────────────────────────

  update(state: WorldState, _dt: number, tick: TickNumber): void {
    const tickNum = tick as number;

    // 1. Process pending drops → spawn entities
    for (const drop of this.pendingDrops) this.spawn(state, drop, tickNum);
    this.pendingDrops = [];

    // 2. Move the drops still in flight
    if (this.items) this.stepBodies(state);
    else this.stepPoints(state);

    // 3. Despawn expired drops
    const entitiesToRemove: EntityId[] = [];
    for (const [eId, meta] of this.droppedWeapons) {
      if (tickNum - meta.spawnTick >= this.despawnTicks) {
        entitiesToRemove.push(eId);
      }
    }
    for (const eId of entitiesToRemove) {
      state.removeEntity(eId);
      this.removeDroppedWeapon(eId);
    }
  }

  private spawn(state: WorldState, drop: WeaponDropRequest, tickNum: number): void {
    const vel = drop.velocity || { x: 0, y: 150, z: 0 };
    const id = entityId(this.nextDropId++);
    let start = drop.position;
    let body: number | null = null;
    let rotation: Quat | null = null;
    if (this.items) {
      // Barrel (+x) along the throw; turned or lifted where that starts inside a wall
      const box = weaponBox(drop.weaponId);
      const heading = Math.atan2(-vel.z, vel.x);
      const pose = this.items.clearStart(box, { position: { ...drop.position }, rotation: yawQuat(heading) });
      body = this.items.add({ box, pose, velocity: vel, spin: drop.spin ?? DEFAULT_SPIN });
      start = pose.position;
      rotation = { ...pose.rotation };
    }
    const entity = createDroppedWeaponEntity(id, start, vel, drop.weaponId);
    state.addEntity(entity);

    // Find real floor Y using BSP collision trace (if available)
    let floorY = start.y - PLAYER_ORIGIN_HEIGHT; // Fallback estimate
    if (this.collisionWorld) {
      const traceStart = { x: start.x, y: start.y, z: start.z };
      const traceEnd = { x: start.x, y: start.y - 2000, z: start.z };
      const result = this.collisionWorld.trace(traceStart, traceEnd);
      if (result.hit && result.hitPoint) {
        floorY = result.hitPoint.y;
      }
    }
    this.droppedWeapons.set(id, {
      entityId: id,
      weaponId: drop.weaponId,
      ammo: drop.ammo,
      spawnTick: tickNum,
      velocity: { ...vel },
      settled: false,
      floorY,
      body,
      rotation,
    });

    this.pendingDropEvents.push({
      entityId: `item_${id}`,
      weaponId: drop.weaponId,
      x: start.x,
      y: start.y,
      z: start.z,
      velX: vel.x,
      velY: vel.y,
      velZ: vel.z,
    });
  }

  /** One Havok step for every body in flight; their poses onto their entities. */
  private stepBodies(state: WorldState): void {
    const items = this.items!;
    if (!items.moving) return;
    items.step(this.dt);
    const pose = this.scratchPose;
    const lost: EntityId[] = [];
    for (const [eId, meta] of this.droppedWeapons) {
      if (meta.settled || meta.body === null) continue;
      const entity = state.getEntity(eId);
      if (!entity?.transform || !items.pose(meta.body, pose)) continue;
      const pos = entity.transform.position;
      pos.x = pose.position.x;
      pos.y = pose.position.y;
      pos.z = pose.position.z;
      meta.rotation = { ...pose.rotation };
      meta.settled = items.settled(meta.body);
      if (meta.settled) {
        meta.velocity = { x: 0, y: 0, z: 0 };
      } else {
        items.velocity(meta.body, meta.velocity);
      }
      if (entity.physics) entity.physics.velocity = { ...meta.velocity };
      if (pos.y < items.solids.lowestY - OUT_OF_MAP) lost.push(eId);
    }
    for (const eId of lost) {
      state.removeEntity(eId);
      this.removeDroppedWeapon(eId);
    }
  }

  /** Drops without Havok: a small box stepped through the collision world. */
  private stepPoints(state: WorldState): void {
    for (const [eId, meta] of this.droppedWeapons) {
      if (meta.settled) continue;

      const entity = state.getEntity(eId);
      if (!entity?.transform) continue;

      const pos = entity.transform.position;
      const vel = meta.velocity;

      if (this.collisionWorld) {
        // The shared item throw: step-slide through BSP collision, ground friction, settling.
        const item = { position: pos, velocity: vel, settled: false, bounce: DROPPED_WEAPON_BOUNCE };
        stepThrownItem(item, this.collisionWorld, this.dt);
        meta.settled = item.settled;
      } else {
        // Fallback: simple gravity with estimated floor (no BSP)
        vel.y -= ITEM_GRAVITY * this.dt;
        pos.x += vel.x * this.dt;
        pos.y += vel.y * this.dt;
        pos.z += vel.z * this.dt;

        if (pos.y <= meta.floorY) {
          pos.y = meta.floorY;
          if (Math.abs(vel.y) < SETTLE_SPEED * 3) {
            vel.x = 0;
            vel.y = 0;
            vel.z = 0;
            meta.settled = true;
          } else {
            vel.y = -vel.y * BOUNCE_COEFF;
            vel.x *= BOUNCE_COEFF;
            vel.z *= BOUNCE_COEFF;
          }
        }

        const speed = Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z);
        if (speed < SETTLE_SPEED && pos.y <= meta.floorY + 1) {
          vel.x = 0;
          vel.y = 0;
          vel.z = 0;
          meta.settled = true;
        }
      }

      // Update entity physics velocity for serialization
      if (entity.physics) {
        entity.physics.velocity = { ...vel };
      }
    }
  }
}
