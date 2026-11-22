/**
 * DroppedWeaponRenderer — dropped weapons drawn where the server has them.
 *
 * Architecture:
 *   Lifecycle : Server-authoritative via entity snapshots (spawn/despawn)
 *   Motion    : The server throws each drop as a Havok body and replicates its
 *               position and rotation; drawn here between snapshots on the
 *               server's tick clock, so a paused demo holds still
 *   Materials : Cloned from AssetPreloader cache or fresh ModelLoader load
 *
 * Flow:
 *   1. syncServerEntities() sees new item_ entity → spawn model at its pose
 *   2. Each snapshot adds a pose sample; each frame draws the pose at the
 *      render tick, a snapshot interval behind the newest
 *   3. A recording from before rotations were sent lies on its side
 *   4. Entity gone from snapshot → dispose visual
 */

import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { Observer } from "@babylonjs/core/Misc/observable";
import type { Scene } from "@babylonjs/core/scene";
import { background } from "../../../engine/core/AsyncErrors";
import { presentationNow } from "../../../engine/core/PresentationTime";
import { inPlay } from "../../../engine/input/PlayCapture";
import { applySafeMaxSimultaneousLights } from "../../../engine/lighting/DynamicLightSafety";
import { BspManager } from "../../../engine/loader/bsp/BspManager";
import { ModelInstanceCache } from "../../../engine/loader/model/ModelInstanceCache";
import type { ModelLoadResult } from "../../../engine/loader/model/ModelLoader";
import { bindLoaderLeftovers, disposeModelResources } from "../../../engine/loader/model/ModelSourceCache";
import {
  attachWorldBarrels,
  loadBarrelSource,
  prepareWorldWeaponMaterials,
} from "../../../engine/weapon/WeaponBarrels";
import { dropDistantWeaponDetail } from "../../../engine/weapon/WeaponDetail";
import { describeModelRender } from "../../../engine/world/ModelRenderAudit";
import { EntityRegistry } from "../../../shared/entities/EntityRegistry";
import type { WeaponDef } from "../../../shared/entities/WeaponDef";
import type { FPSController } from "../camera/FPSController";
import { ITEM_STEP_SECONDS, type Quat } from "../shared/items/ItemPhysics";
import { type WeaponBox, weaponBox } from "../shared/items/WeaponBoxes";
import { hidePickupPrompt, showPickupPrompt } from "../world/PickupPrompt";
import { FPS, getActionKeyLabel } from "./FPSActions";

/** Permanent default melee weapon (slot 0) — always free to drop, never prompts. */
function isDefaultWeapon(w: string | null): boolean {
  return w === "blade";
}

/** Data passed from GameEvents per item_ entity in snapshot */
export interface DroppedWeaponInfo {
  /** Centre of its box when it has a rotation, else where it is */
  x: number;
  y: number;
  z: number;
  weaponId?: string;
  settled?: boolean;
  /** How it lies, from the server; absent in recordings made before rotations were sent */
  rotation?: Quat;
}

const activeDroppedWeaponVisuals = new Set<DroppedWeaponVisual>();

/** Parked drop models kept per weapon. */
const MAX_IDLE_DROPS_PER_KIND = 4;

interface DroppedModelSources {
  main(path: string, scale: number): Promise<ModelLoadResult | null>;
  barrel(path: string): Promise<ModelLoadResult | null>;
  /** An assembled weapon of this kind left by an earlier drop, or null. */
  take(weaponId: string): Mesh | null;
  /** Keep an assembled weapon for the next drop of its kind; false means dispose it. */
  park(weaponId: string, mesh: Mesh): boolean;
}

/** Server ticks per second: what snapshot ticks count. */
const TICK_RATE = 1 / ITEM_STEP_SECONDS;
/** Pose samples kept per weapon. */
const MAX_SAMPLES = 6;
/** Most the render tick trails the newest snapshot before it catches up (snapshot intervals). */
const MAX_LAG_INTERVALS = 3;

/** On its side (a quarter roll about the barrel), turned to a heading of its own. */
function lyingRotation(entityId: string): Quaternion {
  let hash = 0;
  for (let i = 0; i < entityId.length; i++) hash = (hash * 31 + entityId.charCodeAt(i)) | 0;
  const yaw = ((hash >>> 0) % 628) / 100;
  return Quaternion.RotationYawPitchRoll(yaw, 0, 0).multiply(Quaternion.RotationAxis(Vector3.Right(), Math.PI / 2));
}

interface PoseSample {
  tick: number;
  position: Vector3;
  rotation: Quaternion | null;
}

/** Visual representation of a single dropped weapon */
class DroppedWeaponVisual {
  readonly entityId: string;
  readonly weaponId: string;
  mesh: Mesh | null = null;
  private scene: Scene;
  private disposed: boolean = false;
  private loadSource: "pending" | "cache-flat" | "cached-fallback" = "pending";
  private readonly box: WeaponBox;
  /** Recent server poses, oldest first */
  private readonly samples: PoseSample[] = [];
  /** Where it is drawn this frame: the box centre, or the server position without a rotation */
  private readonly drawnPosition = new Vector3();
  private readonly drawnRotation = new Quaternion();
  private readonly lying: Quaternion;
  private readonly offset = new Vector3();
  /** Whether the camera can see it (set by the renderer, applied once the model is in). */
  private visible = true;
  /** The model is whole (barrels attached), so it can be parked for the next drop. */
  private assembled = false;

  constructor(
    entityId: string,
    weaponId: string,
    scene: Scene,
    info: DroppedWeaponInfo,
    tick: number,
    private readonly sources: DroppedModelSources,
  ) {
    this.entityId = entityId;
    this.weaponId = weaponId;
    this.scene = scene;
    this.box = weaponBox(weaponId);
    this.lying = lyingRotation(entityId);
    this.addSample(tick, info);
    this.drawAt(tick);
    activeDroppedWeaponVisuals.add(this);
    background(this.loadModel(this.drawnPosition.clone()), "DroppedWeaponRenderer");
  }

  private async loadModel(position: Vector3): Promise<void> {
    if (this.disposed) return;

    try {
      // Look up model path from EntityRegistry
      const registry = EntityRegistry.getInstance();
      const def = registry.get<WeaponDef>(this.weaponId);
      const modelPath = def?.modelPath || `models/weapons/${this.weaponId}/${this.weaponId}.md3`;
      const defScale = def?.scale ?? 1.5;

      // An earlier drop's model, assembled: cloning one took 2–10 ms
      const parked = this.sources.take(this.weaponId);
      if (parked) {
        this.place(parked, position, defScale);
        this.assembled = true;
        return;
      }

      // Try AssetPreloader cache first for instant spawn
      let result: ModelLoadResult | null = null;
      try {
        const { AssetPreloader } = await import("../../../engine/loader/AssetPreloader");
        const preloader = AssetPreloader.getInstance();
        if (preloader.hasModel(modelPath)) {
          result = preloader.cloneCachedModel(modelPath, this.scene);
          if (result) this.loadSource = "cache-flat";
        }
      } catch {
        // Preloader not available
      }

      // Models absent from the BSP preloader get one shared source per renderer.
      if (!result) {
        result = await this.sources.main(modelPath, defScale);
        if (result) this.loadSource = "cached-fallback";
      }

      // If disposed during async load, clean up and bail
      if (this.disposed) {
        if (result?.root) disposeModelResources([result.root], result);
        return;
      }

      if (result?.root) {
        // Find leader mesh (first mesh with geometry) — same pattern as Pickup.loadModel
        let leaderMesh: Mesh | null = null;
        const otherMeshes: Mesh[] = [];

        prepareWorldWeaponMaterials(result.meshes);
        for (const m of result.meshes) {
          if (m instanceof Mesh && m.getTotalVertices() > 0) {
            // Cap lights to prevent shader uniform block overflow
            if (m.material && "maxSimultaneousLights" in m.material) {
              applySafeMaxSimultaneousLights(m.material);
            }
            if (!leaderMesh) {
              leaderMesh = m;
            } else {
              otherMeshes.push(m);
            }
          }
        }

        if (leaderMesh) {
          // Parent other meshes under leader (they move with it)
          for (const m of otherMeshes) {
            m.parent = leaderMesh;
            m.position.setAll(0);
            m.rotationQuaternion = null;
            m.rotation.setAll(0);
            m.isVisible = true;
          }

          this.place(leaderMesh, position, defScale);
          // Bind before awaiting barrels: a pickup/map disposal during that
          // await must also release the main model's detached rig and clips.
          result.root.parent = null;
          result.root.setEnabled(false);
          bindLoaderLeftovers(leaderMesh, result.root, result.animationGroups);

          // === BARREL SUB-MODELS === (e.g. the plasmagun's dual chambers)
          await attachWorldBarrels({
            leader: leaderMesh,
            barrels: def?.barrels ?? [],
            attachmentPoints: result.attachmentPoints,
            scene: this.scene,
            load: (path) => this.sources.barrel(path),
            adopt: (barrel) => bindLoaderLeftovers(leaderMesh, barrel.root, barrel.animationGroups),
            stale: () => this.disposed,
            label: "DroppedWeapon",
          });
          this.assembled = !this.disposed;
        }

        if (!leaderMesh) disposeModelResources([result.root], result);
      }
    } catch (e) {
      console.error(`[DroppedWeaponVisual] Failed to load model for ${this.weaponId}:`, e);
    }
  }

  /** A root-level mesh, placed and turned in world space by drawAt(). */
  private place(leader: Mesh, _position: Vector3, scale: number): void {
    leader.parent = null;
    leader.name = `droppedWeapon_${this.entityId}`;
    leader.rotationQuaternion = new Quaternion();
    leader.isVisible = true;
    leader.scaling.setAll(scale);
    this.mesh = leader;
    this.applyPose();
    leader.setEnabled(this.visible);
  }

  /** Draw it or not. A hidden weapon keeps its model: out of view is not gone. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.mesh?.setEnabled(visible);
  }

  /** Where it is: the centre of its box as drawn. */
  get position(): Vector3 {
    return this.drawnPosition;
  }

  /**
   * A server pose at a snapshot tick. A tick earlier than the newest (a
   * demo seek back) starts the samples again from it.
   */
  addSample(tick: number, info: DroppedWeaponInfo): void {
    const last = this.samples[this.samples.length - 1];
    if (last && tick === last.tick) return;
    if (last && tick < last.tick) this.samples.length = 0;
    const rotation = info.rotation
      ? new Quaternion(info.rotation.x, info.rotation.y, info.rotation.z, info.rotation.w)
      : null;
    const position = new Vector3(info.x, info.y, info.z);
    // A recording without rotations has the point it was stepped as, just off
    // the floor: the box lying on its side sits half its thickness up
    if (!rotation) position.y += this.box.size.z / 2 - 4;
    this.samples.push({ tick, position, rotation });
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
  }

  /** Place the model at its pose at this (fractional) server tick. */
  drawAt(tick: number): void {
    const samples = this.samples;
    if (samples.length === 0) return;
    let to = samples.findIndex((sample) => sample.tick >= tick);
    if (to < 0) to = samples.length - 1;
    const from = Math.max(0, to - 1);
    const a = samples[from];
    const b = samples[to];
    const t = b.tick > a.tick ? Math.max(0, Math.min(1, (tick - a.tick) / (b.tick - a.tick))) : 1;
    Vector3.LerpToRef(a.position, b.position, t, this.drawnPosition);
    const ra = a.rotation ?? this.lying;
    const rb = b.rotation ?? this.lying;
    Quaternion.SlerpToRef(ra, rb, t, this.drawnRotation);
    this.applyPose();
  }

  /** The model's origin sits off its box centre by the turned centre offset. */
  private applyPose(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const c = this.box.centre;
    this.offset.set(c.x, c.y, c.z).rotateByQuaternionToRef(this.drawnRotation, this.offset);
    mesh.position.copyFrom(this.drawnPosition).subtractInPlace(this.offset);
    mesh.rotationQuaternion!.copyFrom(this.drawnRotation);
  }

  dispose(): void {
    this.disposed = true;
    activeDroppedWeaponVisuals.delete(this);
    if (this.mesh) {
      if (!this.mesh.isDisposed()) {
        // Parked whole for the next drop of this weapon, or else: the weapon,
        // its parts and barrels, and the loader leftovers bound to it. Materials
        // shared with the AssetPreloader cache and other clones are still drawn
        // by them, so they stay; ones only this weapon used go.
        if (!this.assembled || !this.sources.park(this.weaponId, this.mesh)) disposeModelResources([this.mesh]);
      }
      this.mesh = null;
    }
  }

  describeModelForAudit(): string {
    if (!this.mesh) return `${this.entityId}:${this.weaponId} source=${this.loadSource} model=NONE`;
    return `${this.entityId}:${this.weaponId} source=${this.loadSource},${describeModelRender(this.mesh, this.scene)}`;
  }
}

/** A dropped weapon's small parts stop drawing at range, as held weapons' do. */
function withDistantDetailDropped(result: ModelLoadResult | null): ModelLoadResult | null {
  if (result) dropDistantWeaponDetail(result.meshes);
  return result;
}

export class DroppedWeaponRenderer {
  private scene: Scene;
  private disposed = false;
  private weapons: Map<string, DroppedWeaponVisual> = new Map();
  private fallbackCache?: ModelInstanceCache;
  private barrelCache?: ModelInstanceCache;
  private readonly sources: DroppedModelSources = {
    main: (path, scale) => this.loadFallbackModel(path, scale),
    barrel: (path) => this.loadBarrelModel(path),
    take: (weaponId) => {
      const idle = this.idle.get(weaponId);
      for (let mesh = idle?.pop(); mesh; mesh = idle?.pop()) if (!mesh.isDisposed()) return mesh;
      return null;
    },
    park: (weaponId, mesh) => {
      if (this.disposed || this.scene.isDisposed) return false;
      let idle = this.idle.get(weaponId);
      if (!idle) {
        idle = [];
        this.idle.set(weaponId, idle);
      }
      if (idle.length >= MAX_IDLE_DROPS_PER_KIND) return false;
      mesh.setEnabled(false);
      idle.push(mesh);
      return true;
    },
  };
  /** Assembled models of picked-up or expired drops, by weapon id. */
  private readonly idle = new Map<string, Mesh[]>();

  private async loadFallbackModel(path: string, scale: number): Promise<ModelLoadResult | null> {
    if (this.disposed || this.scene.isDisposed) return null;
    const { ModelLoader } = await import("../../../engine/loader/model/ModelLoader");
    if (this.disposed || this.scene.isDisposed) return null;
    this.fallbackCache ??= new ModelInstanceCache(
      this.scene,
      async (modelPath, modelScale) => {
        const loader = ModelLoader.getInstance();
        if (!loader.isInitialized()) loader.init(this.scene);
        return loader.loadModel(modelPath, {
          position: Vector3.Zero(),
          scale: modelScale,
          hasCollision: false,
          applyLighting: false,
        });
      },
      // A drop only moves and fades its meshes; its read-only PBR materials are
      // shared, so a death in a fight builds no new material. WebGPU keeps
      // clones, as remote held weapons do.
      { shareStaticMaterials: !this.scene.getEngine().isWebGPU },
    );
    return withDistantDetailDropped(await this.fallbackCache.createInstance(path, scale));
  }

  private async loadBarrelModel(path: string): Promise<ModelLoadResult | null> {
    if (this.disposed || this.scene.isDisposed) return null;
    this.barrelCache ??= new ModelInstanceCache(
      this.scene,
      async (modelPath) => {
        if (this.disposed || this.scene.isDisposed) return null;
        const source = await loadBarrelSource(modelPath, this.scene, "droppedBarrelSource");
        if (this.disposed || this.scene.isDisposed) {
          disposeModelResources([source.root], source);
          return null;
        }
        return source;
      },
      { shareStaticMaterials: !this.scene.getEngine().isWebGPU },
    );
    return withDistantDetailDropped(await this.barrelCache.createInstance(path, 1));
  }

  /** Currently tracked nearby dropped weapon for F prompt */
  private static nearbyDroppedWeapon: DroppedWeaponVisual | null = null;

  static auditModelState(): string {
    const entries = [...activeDroppedWeaponVisuals].map((visual) => visual.describeModelForAudit());
    return `pickup_audit: dropped weapons: ${entries.length > 0 ? entries.join("; ") : "none"}`;
  }

  /** Moves and turns every dropped weapon each frame, between server updates */
  private readonly frameObserver: Observer<Scene> | null;

  /** The newest snapshot tick, and the server tick drawn this frame (fractional). */
  private latestTick = -1;
  private renderTick = 0;
  /** Ticks between snapshots, smoothed: how far behind the newest the render tick runs. */
  private snapshotTicks = 1;
  private lastFrameMs = presentationNow();

  /**
   * @param presentationOnly - demo playback: draw only, never prompt a swap
   */
  constructor(
    scene: Scene,
    private readonly presentationOnly = false,
  ) {
    this.scene = scene;
    this.frameObserver = scene.onBeforeRenderObservable?.add(() => this.updateVisuals()) ?? null;
  }

  /**
   * Advance the render tick on the presentation clock (a demo export steps it
   * frame by frame) and place every weapon at it. It runs up to the newest
   * snapshot and no further, so between snapshots a weapon moves from the
   * last pose to the newest, and with no new snapshots — a paused demo — it
   * holds still.
   */
  updateVisuals(): void {
    const now = presentationNow();
    const dt = Math.min(0.25, Math.max(0, (now - this.lastFrameMs) / 1000));
    this.lastFrameMs = now;
    this.renderTick += dt * TICK_RATE;
    const lag = this.latestTick - this.renderTick;
    if (lag > MAX_LAG_INTERVALS * this.snapshotTicks) this.renderTick = this.latestTick - this.snapshotTicks;
    if (this.renderTick > this.latestTick) this.renderTick = this.latestTick;
    for (const visual of this.weapons.values()) visual.drawAt(this.renderTick);
  }

  /**
   * Sync with server entity state — the ONLY entry point for lifecycle management.
   * Called each frame with all item_ entities from the server snapshot.
   *
   * - New entity → spawn visual at its pose
   * - Existing entity → a new pose sample at this snapshot's tick
   * - Missing entity → dispose visual (the server sends every
   *   dropped weapon regardless of PVS, so missing means picked up or expired)
   * - Out of the camera's PVS → hidden, kept
   */
  syncServerEntities(entities: Map<string, DroppedWeaponInfo>, tick?: number): void {
    if (this.disposed) return;
    const snapshotTick = tick ?? this.latestTick + 1;
    if (snapshotTick !== this.latestTick) {
      if (this.latestTick < 0 || snapshotTick < this.latestTick) {
        // First snapshot, or a demo seek back: start drawing from here
        this.renderTick = snapshotTick;
      } else {
        this.snapshotTicks = this.snapshotTicks * 0.8 + (snapshotTick - this.latestTick) * 0.2;
      }
      this.latestTick = snapshotTick;
    }
    // 1. Remove visuals for entities that server no longer sends
    const toRemove: string[] = [];
    for (const entityId of this.weapons.keys()) {
      if (!entities.has(entityId)) {
        toRemove.push(entityId);
      }
    }
    for (const entityId of toRemove) {
      const visual = this.weapons.get(entityId);
      if (visual) {
        // Clear prompt if this weapon was the nearby one
        if (DroppedWeaponRenderer.nearbyDroppedWeapon === visual) {
          DroppedWeaponRenderer.nearbyDroppedWeapon = null;
          hidePickupPrompt("dropped");
        }
        visual.dispose();
        this.weapons.delete(entityId);
      }
    }

    // 2. Update existing or spawn new visuals
    for (const [entityId, info] of entities) {
      const existing = this.weapons.get(entityId);
      if (existing) {
        existing.addSample(snapshotTick, info);
      } else if (info.weaponId) {
        this.weapons.set(
          entityId,
          new DroppedWeaponVisual(entityId, info.weaponId, this.scene, info, snapshotTick, this.sources),
        );
      }
    }

    // 3. Hide what the camera cannot see. The server sends every dropped weapon
    // (a missing one is gone), so PVS here only decides what is drawn, the same
    // check remote players use.
    const culler = BspManager.getInstance().getPvsCuller();
    for (const visual of this.weapons.values()) {
      visual.setVisible(!culler || culler.isPositionVisible(visual.position));
    }

    // 4. Check pickup proximity for live play only. Demo snapshot mode is
    // presentation-only and must never expose an interactive swap prompt.
    if (!this.presentationOnly) this.checkPickupProximity();
  }

  /**
   * Check player proximity to dropped weapons and show/hide swap prompt.
   * Same cylindrical distance check as Pickup.checkPickup().
   */
  private checkPickupProximity(): void {
    // Lazy-import to avoid circular dependencies
    background(this._checkPickupProximityAsync(), "DroppedWeaponRenderer");
  }

  private _cachedCameraModule: typeof import("../../../engine/camera/CameraSystem") | null = null;
  private _cachedInventoryModule: typeof import("../world/InventoryManager") | null = null;
  private _pickupModulesLoading = false;

  private async _checkPickupProximityAsync(): Promise<void> {
    if (this.disposed || this._pickupModulesLoading) return;
    if (!this._cachedCameraModule || !this._cachedInventoryModule) {
      this._pickupModulesLoading = true;
      try {
        // Publish both modules together. A snapshot arriving between sequential
        // imports must not mistake the camera cache for complete initialization.
        [this._cachedCameraModule, this._cachedInventoryModule] = await Promise.all([
          import("../../../engine/camera/CameraSystem"),
          import("../world/InventoryManager"),
        ]);
      } catch {
        return;
      } finally {
        this._pickupModulesLoading = false;
      }
    }
    if (this.disposed) return;

    const { CameraSystem } = this._cachedCameraModule;
    const { InventoryManager } = this._cachedInventoryModule;

    const camera = CameraSystem.getInstance().getCamera();
    if (!camera) return;

    const activeController = CameraSystem.getInstance().getActiveController();
    if (activeController?.type === "freefly" || !inPlay()) {
      if (DroppedWeaponRenderer.nearbyDroppedWeapon) {
        DroppedWeaponRenderer.nearbyDroppedWeapon = null;
        hidePickupPrompt("dropped");
      }
      return;
    }

    // Get player position
    let playerPos = camera.position;
    if (activeController && typeof activeController.getPlayerPosition === "function") {
      playerPos = activeController.getPlayerPosition();
    }

    // Get inventory
    const inventory = activeController?.type === "fps" ? (activeController as FPSController).inventory : null;

    // Find nearest dropped weapon in range
    let nearest: DroppedWeaponVisual | null = null;
    let nearestDistSq = Infinity;

    const pickupRadius = 96;
    const pickupRadiusSq = pickupRadius * pickupRadius;
    const verticalRangeMin = -24;
    const verticalRangeMax = 88;

    for (const visual of this.weapons.values()) {
      if (!visual.mesh) continue;
      const meshPos = visual.position;

      const dx = playerPos.x - meshPos.x;
      const dz = playerPos.z - meshPos.z;
      const dy = playerPos.y - meshPos.y;
      const horizDistSq = dx * dx + dz * dz;

      if (horizDistSq < pickupRadiusSq && dy > verticalRangeMin && dy < verticalRangeMax) {
        if (horizDistSq < nearestDistSq) {
          nearestDistSq = horizDistSq;
          nearest = visual;
        }
      }
    }

    if (nearest) {
      // Check if player needs to swap (at capacity + doesn't have weapon + not
      // holding the default weapon — which is always free to drop).
      const alreadyHas = inventory ? inventory.hasWeapon(nearest.weaponId) : false;
      const hasRoom = inventory ? inventory.getSlotCount() < InventoryManager.MAX_WEAPONS : false;

      if (alreadyHas || hasRoom) {
        // Auto-pickup by server, no prompt needed
        if (DroppedWeaponRenderer.nearbyDroppedWeapon) {
          DroppedWeaponRenderer.nearbyDroppedWeapon = null;
          hidePickupPrompt("dropped");
        }
      } else {
        const currentWeapon = inventory ? inventory.getCurrentWeaponId() : null;
        // Holding the default melee (blade) → server auto-swaps silently, so
        // never show the swap prompt.
        if (isDefaultWeapon(currentWeapon)) {
          if (DroppedWeaponRenderer.nearbyDroppedWeapon) {
            DroppedWeaponRenderer.nearbyDroppedWeapon = null;
            hidePickupPrompt("dropped");
          }
        } else {
          // Show swap prompt
          if (DroppedWeaponRenderer.nearbyDroppedWeapon !== nearest) {
            DroppedWeaponRenderer.nearbyDroppedWeapon = nearest;
            const weaponName = nearest.weaponId.replace(/_/g, " ").toUpperCase();
            showPickupPrompt("dropped", `PRESS [${getActionKeyLabel(FPS.USE)}] TO SWAP TO ${weaponName}`);
          }
        }
      }
    } else {
      if (DroppedWeaponRenderer.nearbyDroppedWeapon) {
        DroppedWeaponRenderer.nearbyDroppedWeapon = null;
        hidePickupPrompt("dropped");
      }
    }
  }

  /** Get count of active dropped weapons (for debug). */
  get count(): number {
    return this.weapons.size;
  }

  /** Dispose all weapons. */
  dispose(): void {
    this.disposed = true;
    if (this.frameObserver) this.scene.onBeforeRenderObservable.remove(this.frameObserver);
    DroppedWeaponRenderer.nearbyDroppedWeapon = null;
    hidePickupPrompt("dropped");
    for (const visual of this.weapons.values()) {
      visual.dispose();
    }
    this.weapons.clear();
    for (const idle of this.idle.values()) disposeModelResources(idle);
    this.idle.clear();
    this.fallbackCache?.dispose();
    this.barrelCache?.dispose();
  }
}
