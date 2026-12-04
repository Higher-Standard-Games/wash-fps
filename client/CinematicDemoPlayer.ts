/**
 * CinematicDemoPlayer — Phase 4 cinematic demo playback engine
 *
 * Orchestrates DemoViewer + CameraSystem to play a CinematicReel:
 *   1. Calls DemoAnalyzer + SequenceBuilder to build the reel
 *   2. Advances through segments as demo ticks pass
 *   3. Switches camera controller per segment (spectator chase-cam or scripted freefly)
 *   4. Interpolates freefly camera keyframes each frame
 *   5. Plays each segment at its planned speeds, its freeze frame and its
 *      cut on the beat, and reports the transitions and comic effects over it
 *
 * Usage:
 *   const player = new CinematicDemoPlayer(demoViewer, CameraSystem.getInstance());
 *   await player.loadAndPlay(rawData, 2);   // 2-minute highlight reel
 *   // call player.update(deltaMs) each render frame
 */

import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { CameraSystem } from "../../../engine/camera/CameraSystem";
import type { FreeflyController } from "../../../engine/camera/controllers/FreeflyController";
import type { SpectatorController } from "../../../engine/camera/controllers/SpectatorController";
import { PLAYER_ORIGIN_HEIGHT } from "../../../shared/bsp/SpawnPointTable";
import { type CameraPathResult, generateCameraPath, interpolatePath } from "../../../shared/demo/CinematicCameraPaths";
import type {
  DemoAnalysis,
  GroundClearance,
  HighlightCandidate,
  HighlightTag,
} from "../../../shared/demo/DemoAnalyzer";
import { DemoAnalyzer } from "../../../shared/demo/DemoAnalyzer";
import { type DemoHeader, DemoReader } from "../../../shared/demo/DemoReader";
import {
  alignSceneCutsToBeats,
  type CinematicReel,
  type CinematicSegment,
  plannedSpeedAt,
  SequenceBuilder,
} from "../../../shared/demo/SequenceBuilder";
import type { DemoViewer } from "./DemoViewer";
import type { ReelEffects } from "./ReelEffects";

// ── Public types ──────────────────────────────────────────────────────────────

export type CinematicPlayerState = "idle" | "analyzing" | "playing" | "paused" | "ended";

/** Serializable shot/camera choices retained across the export's two traversals. */
export interface CinematicRecipe {
  header: DemoHeader;
  analysis: DemoAnalysis;
  reel: CinematicReel;
  cameraPaths: CameraPathResult[];
  titleHoldMs: number;
}

const WEAPON_NAMES: Record<string, string> = {
  rlauncher: "Rocket",
  glauncher: "Grenade",
  electrobolt: "Electrobolt",
  lasergun: "Laser",
  plasmagun: "Plasma",
  riotgun: "Riotgun",
  machinegun: "Machinegun",
  voltaic: "Voltaic",
  blade: "Blade",
};

const MULTI_KILL_NAMES = ["", "Frag", "Double kill", "Triple kill", "Quad kill"];

/** What a scene's tag says: whose play it is, and what they did. */
export interface SceneTag {
  who: string;
  what: string;
}

/** The scene's tag: the player, and the one trick that names the play. */
export function sceneTag(h: HighlightCandidate): SceneTag {
  return { who: h.primaryPlayerName, what: trickName(h) };
}

function trickName(h: HighlightCandidate): string {
  const kills = h.killCount ?? 1;
  const has = (tag: HighlightTag) => h.tags.includes(tag);
  if (h.type === "frag_sequence") return `${kills}-frag run`;
  if (kills >= 2) return MULTI_KILL_NAMES[kills] ?? `${kills} kills`;
  if (h.type === "movement") {
    if (has("wall_jump") && has("height_gain")) return "Wall climb";
    if (has("bunny_hop")) return "Bunny hops";
    if (has("wall_jump")) return "Wall jump";
    if (has("slide") && !has("trick_jump")) return "Slide";
    return "Trick jump";
  }
  if (has("air_rocket")) return "Air rocket";
  if (has("blade")) return "Blade frag";
  if (has("rocket_jump")) return "Rocket jump frag";
  if (has("airborne")) return "Mid-air frag";
  if (has("long_range")) return "Long shot";
  if (has("low_hp")) return "Clutch frag";
  if (has("revenge")) return "Revenge";
  if (has("first_blood")) return "First blood";
  const weapon = h.weaponId ? WEAPON_NAMES[h.weaponId] : undefined;
  return weapon ? `${weapon} frag` : "Frag";
}

export interface ReelInfo {
  state: CinematicPlayerState;
  currentSegment: number;
  totalSegments: number;
  /** The scene (highlight) the current shot belongs to, 0-based. */
  currentScene: number;
  /** Highlights in the reel; each is a scene of several shots. */
  totalScenes: number;
  reelElapsedMs: number;
  reelTotalMs: number;
  /** 0.0 – 1.0 */
  reelProgress: number;
  currentHighlight: HighlightCandidate | null;
  isReplay: boolean;
  currentSpeed: number;
}

/** How long a frag counter stays on the picture. */
const STAMP_MS = 900;
/** A scene's tag comes up this far into the scene, once its cut has landed, and stays this long. */
const TAG_DELAY_MS = 250;
const TAG_MS = 3200;
/** The light flash at the middle of a speed-line cut. */
const WIPE_FLASH_PEAK = 0.3;

/**
 * The reel opens on the game's logo over its first shot's run-up, blurred,
 * and closes on it over its last shot. Logo and blur clear over the last
 * BRAND_CLEAR_MS of the opening; at the end they come back over the last
 * BRAND_RETURN_MS of the last shot.
 */
const BRAND_CLEAR_MS = 1200;
const BRAND_RETURN_MS = 2000;

/**
 * The logo and blur over the picture at the reel's two ends, each 0 – 1.
 * `muffle` is how far the game's sound is muffled; `ageMs` is reel time, for
 * the logo's movement.
 */
export interface ReelBrand {
  blur: number;
  logo: number;
  muffle: number;
  ageMs: number;
}

/** How strongly a crossfade between two shots dips through black at its deepest. */
const CROSSFADE_DIP = 0.6;
/** A white flash's brightest, so the frame under it still reads. */
const FLASH_PEAK = 0.9;

/** A full-screen veil over the picture, for the reel's transitions. */
export interface ReelVeil {
  color: "black" | "white";
  /** 0 clear – 1 covered. */
  opacity: number;
}

type Vec3 = { x: number; y: number; z: number };

/** What the reel reads from the scene it plays in. */
export interface ReelWorld {
  /** Where a player is drawn at the playhead, or null while they are not in the recording. */
  positionOf(entityId: string): Vec3 | null;
  /** Where the line from `from` to `to` first meets the map, or null if it is clear. */
  blockedAt(from: Vec3, to: Vec3): Vec3 | null;
}

const NO_WORLD: ReelWorld = { positionOf: () => null, blockedAt: () => null };

/** How far below a player the ground is looked for when scoring airborne frags. */
const GROUND_PROBE_DEPTH = 1024;

/** Feet height above the map below a player origin, measured in `world`; null where it cannot tell. */
export function groundClearanceIn(world: ReelWorld): GroundClearance {
  return (origin) => {
    const floor = world.blockedAt(origin, { x: origin.x, y: origin.y - GROUND_PROBE_DEPTH, z: origin.z });
    return floor ? Math.max(0, origin.y - floor.y - PLAYER_ORIGIN_HEIGHT) : null;
  };
}

/** How fast the fly-by camera turns toward the players and settles on its spot, per second. */
const FLYBY_FOLLOW_RATE = 8;
/** How far in front of a wall a pulled-in fly-by camera stops. */
const WALL_MARGIN = 24;
/** Aim at a player's chest rather than their origin. */
const CHEST_HEIGHT = 12;
/** Players further apart than this don't fit one fly-by shot; it keeps to the killer. */
const FRAME_BOTH_WITHIN = 300;

// ── CinematicDemoPlayer ───────────────────────────────────────────────────────

export class CinematicDemoPlayer {
  private readonly demoViewer: DemoViewer;
  private readonly cameraSystem: CameraSystem;

  private reel: CinematicReel | null = null;
  private cameraPaths: CameraPathResult[] = [];
  private tickRate = 60;
  /** Real time the current shot has been playing, for its way in. */
  private shotPlayedMs = 0;
  /** The fly-by camera's eased spot and aim; null until a shot's first frame. */
  private flybyPos: Vec3 | null = null;
  private flybyLook: Vec3 | null = null;

  private currentSegmentIndex = 0;
  private state: CinematicPlayerState = "idle";
  /** The playback speed, as the segment's plan gives it at the playhead. */
  private speed = 1;
  /** Real time the reel has played, its title card and freeze frames included. */
  private reelClockMs = 0;
  /** What is left of the current freeze frame; 0 while the shot plays. */
  private freezeLeftMs = 0;
  /** The current shot's freeze frame has been held. */
  private frozeThisShot = false;
  /** When each of the shot's frag counters came up, in shot time. */
  private readonly stampShownAt = new Map<number, number>();
  /** Real time the current scene has played, freezes left out, for its tag. */
  private scenePlayedMs = 0;
  /** The scene the last shot belonged to: a new one starts its tag again. */
  private tagScene = -1;
  /** Where the fly-by's victim was last seen in this shot: they leave the recording when they die. */
  private lastVictimPos: Vec3 | null = null;
  /** Whose eyes the chase camera is behind in this segment. */
  private chaseTarget: string | null = null;
  /** The fly-by camera's own field of view, from before the reel first changed it. */
  private baseFov: number | null = null;
  /** How long the reel holds on black under its title card before the first shot. */
  private readonly titleHoldTotalMs: number;
  /** What is left of that hold; 0 once the first shot plays. */
  private titleHoldMs = 0;
  private header: DemoHeader | null = null;
  private analysis: DemoAnalysis | null = null;

  // Callbacks
  private onSegmentChangeCb: ((segment: CinematicSegment, index: number) => void) | null = null;
  private beforeSegmentCb: ((segment: CinematicSegment) => void) | null = null;
  private onReelEndCb: (() => void) | null = null;
  private onStateChangeCb: ((state: CinematicPlayerState) => void) | null = null;

  constructor(
    demoViewer: DemoViewer,
    cameraSystem: CameraSystem,
    private readonly world: ReelWorld = NO_WORLD,
    options: { titleHoldMs?: number } = {},
  ) {
    this.demoViewer = demoViewer;
    this.cameraSystem = cameraSystem;
    this.titleHoldTotalMs = options.titleHoldMs ?? 0;
  }

  // ── Callback registration ─────────────────────────────────────────────────

  onSegmentChange(cb: (segment: CinematicSegment, index: number) => void): void {
    this.onSegmentChangeCb = cb;
  }

  onBeforeSegment(cb: (segment: CinematicSegment) => void): void {
    this.beforeSegmentCb = cb;
  }

  onReelEnd(cb: () => void): void {
    this.onReelEndCb = cb;
  }

  onStateChange(cb: (state: CinematicPlayerState) => void): void {
    this.onStateChangeCb = cb;
  }

  // ── Orchestration ─────────────────────────────────────────────────────────

  /**
   * Full pipeline: parse → analyze → build reel → start playback.
   */
  async loadAndPlay(data: Uint8Array, durationMinutes: number, recipe?: CinematicRecipe): Promise<void> {
    this._setState("analyzing");

    const reader = await DemoReader.fromFile(data);
    const header = reader.readHeader();
    const index = reader.readIndex();

    await this.demoViewer.load(data);

    if (recipe) {
      if (
        recipe.header.map !== header.map ||
        recipe.header.tickRate !== header.tickRate ||
        recipe.titleHoldMs !== this.titleHoldTotalMs
      )
        throw new Error("The frozen reel does not match this demo or title timing");
      const copy = structuredClone(recipe);
      this.tickRate = header.tickRate;
      this.header = header;
      this.analysis = copy.analysis;
      this.reel = copy.reel;
      this.cameraPaths = copy.cameraPaths;
      this._startPlayback();
      return;
    }

    const frames = reader.readAllFrames();
    const analysis: DemoAnalysis = new DemoAnalyzer(groundClearanceIn(this.world)).analyze(
      frames,
      header,
      index.durationMs,
    );

    this.tickRate = header.tickRate;
    this.header = header;
    this.analysis = analysis;
    this.reel = new SequenceBuilder().build(analysis, durationMinutes, header.tickRate, header);

    // Pre-generate camera paths for every segment
    this.cameraPaths = this.reel.segments.map((seg) =>
      generateCameraPath(seg.cameraPreset, seg.highlight, seg.startTick, seg.endTick, header.tickRate),
    );

    this._startPlayback();
  }

  snapshotRecipe(): CinematicRecipe {
    if (!this.header || !this.analysis || !this.reel) throw new Error("No prepared cinematic reel");
    return structuredClone({
      header: this.header,
      analysis: this.analysis,
      reel: this.reel,
      cameraPaths: this.cameraPaths,
      titleHoldMs: this.titleHoldTotalMs,
    });
  }

  getShotElapsedMs(): number {
    return this.shotPlayedMs;
  }

  // ── Update loop ───────────────────────────────────────────────────────────

  /**
   * Call this once per render frame. Drives segment advancement, speed
   * keyframes, and freefly camera path interpolation.
   *
   * DemoViewer.update() is expected to be driven separately by the Game render
   * loop — CinematicDemoPlayer does not call it.
   */
  update(deltaMs: number): void {
    if (this.state !== "playing" || !this.reel) return;

    this.reelClockMs += deltaMs;

    const segment = this.reel.segments[this.currentSegmentIndex];
    if (!segment) return;

    // The opening: the first shot's run-up plays under the logo, its camera
    // already on the shot, and runs on into it. A run-up the recording cuts
    // short waits at the shot's start.
    if (this.titleHoldMs > 0) {
      this.titleHoldMs = Math.max(0, this.titleHoldMs - deltaMs);
      const playheadTick = this.demoViewer.getInfo().playheadTick;
      if (this.titleHoldMs === 0) {
        this.speed = plannedSpeedAt(segment, playheadTick);
        this.demoViewer.setSpeed(this.speed);
        this.demoViewer.play();
      } else if (playheadTick >= segment.startTick) this.demoViewer.pause();
      this._driveCamera(segment, playheadTick, deltaMs);
      return;
    }

    // A freeze frame: the picture holds still, the camera with it
    if (this.freezeLeftMs > 0) {
      this.shotPlayedMs += deltaMs;
      this.freezeLeftMs = Math.max(0, this.freezeLeftMs - deltaMs);
      if (this.freezeLeftMs === 0) this.demoViewer.play();
      return;
    }

    // The playhead, not the last delivered frame: in slow motion a frame stays
    // current for several screen frames, and a camera keyed to it steps.
    const playheadTick = this.demoViewer.getInfo().playheadTick;

    // ── Segment end check: its last tick, or its beat ─────────────
    const beatDue = segment.cutAtMs !== undefined && this.reelClockMs >= segment.cutAtMs;
    if (playheadTick >= segment.endTick || beatDue) {
      this._advanceSegment();
      return;
    }

    if (segment.freeze && !this.frozeThisShot && playheadTick >= segment.freeze.tick) {
      this.frozeThisShot = true;
      this.freezeLeftMs = segment.freeze.ms;
      this.demoViewer.pause();
      return;
    }

    // ── Speed: the plan at the playhead, its ramps and all ────────
    this.shotPlayedMs += deltaMs;
    this.scenePlayedMs += deltaMs;
    this.speed = plannedSpeedAt(segment, playheadTick);
    this.demoViewer.setSpeed(this.speed);

    for (const stamp of segment.stamps ?? []) {
      if (playheadTick >= stamp.tick && !this.stampShownAt.has(stamp.tick))
        this.stampShownAt.set(stamp.tick, this.shotPlayedMs);
    }

    this._driveCamera(segment, playheadTick, deltaMs);
  }

  /** Point the shot's camera for the playhead: its chase target, or its fly-by's spot and aim. */
  private _driveCamera(segment: CinematicSegment, playheadTick: number, deltaMs: number): void {
    // ── Chase target ──────────────────────────────────────────────
    const path = this.cameraPaths[segment.segmentIndex];
    if (path?.type === "chase") this._followChaseTarget(segment);

    // ── Freefly camera path interpolation ─────────────────────────
    if (path?.type === "freefly" && path.keyframes?.length) {
      const planned = interpolatePath(path.keyframes, playheadTick, path.interpolation);
      const { position, lookAt } = this._frameFlyby(segment, planned.position, planned.lookAt, deltaMs);
      // A path that sets its own field of view (the zoom) uses it; every other
      // shot gets the camera's own back, so a zoom never carries into later shots
      const fov = path.keyframes.some((kf) => kf.fov !== undefined) ? planned.fov * (Math.PI / 180) : this.baseFov;

      const freeflyCtrl = this.cameraSystem.getController("freefly") as FreeflyController | undefined;
      freeflyCtrl?.setPosition(new Vector3(position.x, position.y, position.z));

      // The fly-by camera is the controller's own: the camera system's is an
      // ArcRotateCamera, so getFreeCamera() is null and shots never aimed (D2).
      const cam = freeflyCtrl?.getCamera() ?? this.cameraSystem.getFreeCamera();
      if (cam) {
        const { pitch, yaw } = this._lookAtRotation(position, lookAt);
        cam.rotation.set(pitch, yaw, 0);
        this.baseFov ??= cam.fov;
        cam.fov = fov ?? cam.fov;
      }
    }
  }

  // ── Transport controls ────────────────────────────────────────────────────

  pause(): void {
    if (this.state !== "playing") return;
    this._setState("paused");
    this.demoViewer.pause();
  }

  resume(): void {
    if (this.state !== "paused") return;
    this._setState("playing");
    if (this.titleHoldMs === 0 && this.freezeLeftMs === 0) this.demoViewer.play();
  }

  togglePlayPause(): void {
    if (this.state === "playing") this.pause();
    else if (this.state === "paused") this.resume();
  }

  skipToSegment(index: number): void {
    if (!this.reel) return;
    const clamped = Math.max(0, Math.min(index, this.reel.segments.length - 1));
    this.currentSegmentIndex = clamped;
    this.titleHoldMs = 0;
    this.reelClockMs = this._shotStartMs(clamped);
    // A jump shows the scene's tag again
    this.tagScene = -1;
    this._applySegment(this.reel.segments[clamped]);
    if (this.state === "paused" || this.state === "ended") this._setState("playing");
  }

  /** Play the reel again from its first shot, its opening and all. */
  replay(): void {
    this.skipToSegment(0);
    this._holdForTitle();
  }

  /** The reel is in its opening, before the first shot. */
  isShowingTitle(): boolean {
    return this.titleHoldMs > 0 && this.state !== "ended";
  }

  /**
   * The logo and blur at the reel's two ends: over the opening, clearing as
   * the first shot comes in, and back over the end of the last shot, staying
   * once the reel has ended. Null in between.
   */
  getBrand(): ReelBrand | null {
    const segments = this.reel?.segments ?? [];
    let amount = 0;
    if (this.state === "ended") amount = segments.length ? 1 : 0;
    else if (this.titleHoldMs > 0) amount = Math.min(1, this.titleHoldMs / BRAND_CLEAR_MS);
    else if (this.currentSegmentIndex === segments.length - 1 && segments.length) {
      const left = Math.max(0, this._shotMsLeft(segments[this.currentSegmentIndex]));
      amount = 1 - Math.min(1, left / BRAND_RETURN_MS);
    }
    if (amount <= 0) return null;
    // Eased, so the picture sharpens quickly once it starts and the logo lingers a little
    const eased = amount * amount * (3 - 2 * amount);
    return { blur: eased, logo: eased, muffle: eased, ageMs: this.reelClockMs };
  }

  /** Start on the opening: the first shot's run-up, at normal speed, under the logo. */
  private _holdForTitle(): void {
    this.reelClockMs = 0;
    if (this.titleHoldTotalMs <= 0) return;
    this.titleHoldMs = this.titleHoldTotalMs;
    const first = this.reel?.segments[0];
    if (!first) return;
    const runUpTicks = (this.titleHoldTotalMs / 1000) * this.tickRate;
    this.demoViewer.seekToTick(Math.max(0, first.startTick - runUpTicks));
    this.speed = 1;
    this.demoViewer.setSpeed(1);
    this.demoViewer.play();
  }

  /** Reel time a shot starts at: the opening and the shots before it, each to its beat if it has one. */
  private _shotStartMs(index: number): number {
    let at = this.titleHoldTotalMs;
    for (const segment of (this.reel?.segments ?? []).slice(0, index)) at = segment.cutAtMs ?? at + segment.durationMs;
    return at;
  }

  /**
   * Put the cuts between scenes on the beats of the music the reel is set
   * to (`beatsMs` in reel time, from the start of the opening), then play
   * it again from the start.
   */
  alignCutsToBeats(beatsMs: readonly number[]): void {
    if (!this.reel || !this.header) return;
    const tickRate = this.header.tickRate;
    this.reel = alignSceneCutsToBeats(this.reel, beatsMs, this.titleHoldTotalMs);
    this.cameraPaths = this.reel.segments.map((seg) =>
      generateCameraPath(seg.cameraPreset, seg.highlight, seg.startTick, seg.endTick, tickRate),
    );
    this._startPlayback();
  }

  nextSegment(): void {
    this.skipToSegment(this.currentSegmentIndex + 1);
  }

  prevSegment(): void {
    this.skipToSegment(Math.max(0, this.currentSegmentIndex - 1));
  }

  stop(): void {
    this._restoreFov();
    this._setState("idle");
    this.reel = null;
    this.cameraPaths = [];
    this.currentSegmentIndex = 0;
  }

  dispose(): void {
    this.stop();
    this.onSegmentChangeCb = null;
    this.onReelEndCb = null;
    this.onStateChangeCb = null;
  }

  /** Jump to the shot that holds this point (0 – 1) of the reel. */
  skipToProgress(progress: number): void {
    if (!this.reel) return;
    const starts = this.getShotStarts();
    let index = 0;
    for (let i = 0; i < starts.length; i++) if (progress >= starts[i]) index = i;
    this.skipToSegment(index);
  }

  // ── Info ──────────────────────────────────────────────────────────────────

  /** Where each shot starts, as fractions of the reel. */
  getShotStarts(): number[] {
    const total = this.totalShotMs();
    let at = 0;
    return (this.reel?.segments ?? []).map((segment) => {
      const start = total > 0 ? at / total : 0;
      at += segment.durationMs;
      return start;
    });
  }

  /**
   * Where the reel is: the shots before this one, and how far the playhead is
   * through this one. Read from the playhead rather than counted from time,
   * so a skip or a pause leaves it right.
   */
  getReelInfo(): ReelInfo {
    const segments = this.reel?.segments ?? [];
    const segment = segments[this.currentSegmentIndex] ?? null;
    const totalMs = this.totalShotMs();
    let elapsedMs = 0;
    for (let i = 0; i < this.currentSegmentIndex && i < segments.length; i++) elapsedMs += segments[i].durationMs;
    if (segment) {
      const span = segment.endTick - segment.startTick;
      const through = span > 0 ? (this.demoViewer.getInfo().playheadTick - segment.startTick) / span : 0;
      const freezeMs = segment.freeze?.ms ?? 0;
      const frozenMs = this.frozeThisShot ? freezeMs - this.freezeLeftMs : 0;
      elapsedMs += frozenMs + (segment.durationMs - freezeMs) * Math.max(0, Math.min(1, through));
    }
    if (this.state === "ended") elapsedMs = totalMs;
    return {
      state: this.state,
      currentSegment: this.currentSegmentIndex,
      currentScene: segment?.scene ?? 0,
      totalSegments: this.reel?.totalSegments ?? 0,
      totalScenes: this.reel?.totalScenes ?? 0,
      reelElapsedMs: elapsedMs,
      reelTotalMs: totalMs,
      reelProgress: totalMs > 0 ? Math.min(1, elapsedMs / totalMs) : 0,
      currentHighlight: segment?.highlight ?? null,
      isReplay: segment?.isReplay ?? false,
      currentSpeed: this.demoViewer.getInfo().playbackSpeed,
    };
  }

  /** The reel's running time: its shots end to end. */
  private totalShotMs(): number {
    return (this.reel?.segments ?? []).reduce((sum, segment) => sum + segment.durationMs, 0);
  }

  getState(): CinematicPlayerState {
    return this.state;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /** Give the fly-by camera back the field of view it had before the reel. */
  private _restoreFov(): void {
    if (this.baseFov === null) return;
    const freeflyCtrl = this.cameraSystem.getController("freefly") as FreeflyController | undefined;
    const cam = freeflyCtrl?.getCamera() ?? this.cameraSystem.getFreeCamera();
    if (cam) cam.fov = this.baseFov;
    this.baseFov = null;
  }

  private _startPlayback(): void {
    if (!this.reel || this.reel.segments.length === 0) {
      this._endReel();
      return;
    }

    this.currentSegmentIndex = 0;
    this.tagScene = -1;
    this._applySegment(this.reel.segments[0]);
    this._setState("playing");
    this._holdForTitle();
  }

  /**
   * The veil over the picture now: a shot's way in (a white flash into a
   * replay, a dip through black between two players' shots) and its way out
   * (the flash rising into a replay). A cut is clear. The reel's two ends
   * have the logo and blur instead (`getBrand`).
   */
  getVeil(): ReelVeil {
    const clear: ReelVeil = { color: "black", opacity: 0 };
    if (this.state === "ended" || this.titleHoldMs > 0) return clear;
    const segment = this.reel?.segments[this.currentSegmentIndex];
    if (!segment) return clear;
    const span = Math.max(1, segment.transitionDurationMs);
    const first = this.currentSegmentIndex === 0;
    const last = this.currentSegmentIndex === (this.reel?.segments.length ?? 0) - 1;
    // The first shot comes in from the opening's blur and the last goes out into the closing's
    const into = first ? 0 : 1 - Math.min(1, this.shotPlayedMs / span);
    const out = last ? 0 : 1 - Math.min(1, Math.max(0, this._shotMsLeft(segment)) / span);

    let veil: ReelVeil = clear;
    const take = (color: ReelVeil["color"], opacity: number) => {
      if (opacity > veil.opacity) veil = { color, opacity };
    };
    if (segment.transitionIn === "fade_to_black") take("black", into);
    if (segment.transitionIn === "white_flash") take("white", FLASH_PEAK * into * into);
    if (segment.transitionIn === "crossfade") take("black", CROSSFADE_DIP * into);
    if (segment.transitionOut === "fade_to_black") take("black", out);
    if (segment.transitionOut === "white_flash") take("white", FLASH_PEAK * out * out);
    if (segment.transitionIn === "speed_wipe") take("white", WIPE_FLASH_PEAK * into * into);
    if (segment.transitionOut === "speed_wipe") take("white", WIPE_FLASH_PEAK * out * out);
    const next = this.reel?.segments[this.currentSegmentIndex + 1];
    if (next?.transitionIn === "crossfade") take("black", CROSSFADE_DIP * out);
    return veil;
  }

  /** Real time left in the shot: to its beat, or through its ticks at its speed now, and its freeze. */
  private _shotMsLeft(segment: CinematicSegment): number {
    if (segment.cutAtMs !== undefined) return segment.cutAtMs - this.reelClockMs;
    const ticksLeft = segment.endTick - this.demoViewer.getInfo().playheadTick;
    const freeze = segment.freeze && !this.frozeThisShot ? segment.freeze.ms : this.freezeLeftMs;
    return ((ticksLeft / this.tickRate) * 1000) / Math.max(0.05, this.speed) + freeze;
  }

  /**
   * The comic effects over the picture now: speed lines across a cut that
   * jumps ahead, the freeze frame's panel and caption, and a frag counter.
   */
  getEffects(): ReelEffects {
    const effects: ReelEffects = { wipe: null, freeze: null, stamp: null, tag: null };
    const segments = this.reel?.segments ?? [];
    const segment = segments[this.currentSegmentIndex];
    if (!segment || this.state === "ended" || this.titleHoldMs > 0) return effects;
    const span = Math.max(1, segment.transitionDurationMs);
    // Each wipe sweeps one way, the next the other
    const wipeAngle = (index: number) => (index % 2 === 0 ? -8 : 172);
    if (segment.transitionIn === "speed_wipe" && this.shotPlayedMs < span) {
      effects.wipe = {
        progress: 0.5 + 0.5 * (this.shotPlayedMs / span),
        angle: wipeAngle(this.currentSegmentIndex - 1),
        seed: this.currentSegmentIndex - 1,
      };
    } else if (segment.transitionOut === "speed_wipe") {
      const left = this._shotMsLeft(segment);
      if (left < span)
        effects.wipe = {
          progress: 0.5 * (1 - Math.max(0, left) / span),
          angle: wipeAngle(this.currentSegmentIndex),
          seed: this.currentSegmentIndex,
        };
    }
    if (segment.freeze && this.frozeThisShot && this.freezeLeftMs > 0) {
      effects.freeze = {
        elapsedMs: segment.freeze.ms - this.freezeLeftMs,
        totalMs: segment.freeze.ms,
        caption: segment.freeze.caption,
        seed: this.currentSegmentIndex,
      };
    }
    for (const stamp of segment.stamps ?? []) {
      const at = this.stampShownAt.get(stamp.tick);
      if (at === undefined) continue;
      const ageMs = this.shotPlayedMs - at;
      if (ageMs < STAMP_MS && (!effects.stamp || ageMs < effects.stamp.ageMs))
        effects.stamp = { text: stamp.text, ageMs, totalMs: STAMP_MS };
    }
    // The scene's tag, while it is new; a freeze frame has its own caption
    const tagAgeMs = this.scenePlayedMs - TAG_DELAY_MS;
    if (!effects.freeze && tagAgeMs >= 0 && tagAgeMs < TAG_MS)
      effects.tag = { ...sceneTag(segment.highlight), ageMs: tagAgeMs, totalMs: TAG_MS };
    return effects;
  }

  private _applySegment(segment: CinematicSegment): void {
    this.beforeSegmentCb?.(segment);
    this.shotPlayedMs = 0;
    if (segment.scene !== this.tagScene) {
      this.tagScene = segment.scene;
      this.scenePlayedMs = 0;
    }
    this.flybyPos = null;
    this.flybyLook = null;
    this.freezeLeftMs = 0;
    this.frozeThisShot = false;
    this.stampShownAt.clear();
    this.lastVictimPos = null;
    this.demoViewer.seekToTick(segment.startTick);
    this.speed = plannedSpeedAt(segment, segment.startTick);
    this.demoViewer.setSpeed(this.speed);
    this.demoViewer.play();

    const path = this.cameraPaths[segment.segmentIndex];

    if (path?.type === "chase") {
      this.cameraSystem.setController("spectator");
      this.chaseTarget = null;
      this._followChaseTarget(segment);
    } else {
      this.cameraSystem.setController("freefly");
      // Snap to first keyframe position immediately
      if (path?.keyframes?.length) {
        const first = path.keyframes[0];
        const freeflyCtrl = this.cameraSystem.getController("freefly") as FreeflyController | undefined;
        freeflyCtrl?.setPosition(new Vector3(first.position.x, first.position.y, first.position.z));
      }
    }

    this.onSegmentChangeCb?.(segment, segment.segmentIndex);
  }

  /**
   * Point the chase camera at the player the shot is about. A victim's shot
   * ends on the frag, so the camera never has to leave their eyes for the
   * killer's. Whoever the shot wants gives way to the other player while they
   * are not in the recording.
   */
  private _followChaseTarget(segment: CinematicSegment): void {
    const path = this.cameraPaths[segment.segmentIndex];
    const killer = segment.highlight.primaryPlayer;
    const victim = segment.highlight.victimPlayer;
    let wanted = path?.targetEntityId ?? segment.cameraTarget ?? killer;
    const other = wanted === killer ? victim : killer;
    const present = (id: string) => this.world.positionOf(id) !== null;
    if (!present(wanted) && other && present(other)) wanted = other;
    if (!wanted || wanted === this.chaseTarget) return;
    this.chaseTarget = wanted;
    const spectator = this.cameraSystem.getController("spectator") as SpectatorController | undefined;
    spectator?.setSpectateTarget(wanted);
  }

  /**
   * Aim a fly-by at the players the shot is about, as they are drawn, and keep
   * a wall from coming between the camera and them. The path gives the
   * camera's way round; the players give where it looks. Both ease, so a
   * player leaving the recording or a wall cutting in never snaps the shot.
   */
  private _frameFlyby(
    segment: CinematicSegment,
    plannedPos: Vec3,
    plannedLook: Vec3,
    deltaMs: number,
  ): { position: Vec3; lookAt: Vec3 } {
    // The shot is the killer's play: look at them, and at the victim too only
    // while the two fit one frame. Aiming between two players across a room
    // shows neither. A scene's ending orbits the frag itself, so when the two
    // are apart it watches the victim take the hit, and keeps watching where
    // they died once they have left the recording.
    const h = segment.highlight;
    const killer = this.world.positionOf(h.primaryPlayer);
    const victimId = segment.victimTarget ?? h.victimPlayer;
    const seen = victimId ? this.world.positionOf(victimId) : null;
    if (seen) this.lastVictimPos = seen;
    const fragDone = this.demoViewer.getInfo().playheadTick >= h.peakTick;
    const deathSpot = segment.cameraPreset === "replay_orbit" && fragDone ? (h.victimPos ?? null) : null;
    const victim = seen ?? this.lastVictimPos ?? deathSpot;
    const together =
      killer &&
      victim &&
      Math.hypot(killer.x - victim.x, killer.y - victim.y, killer.z - victim.z) <= FRAME_BOTH_WITHIN;
    const lead = segment.cameraPreset === "replay_orbit" ? (victim ?? killer) : (killer ?? victim);
    const subjects = together ? [killer, victim] : [lead].filter((p): p is Vec3 => p !== null);
    const focus = subjects.length
      ? {
          x: subjects.reduce((sum, p) => sum + p.x, 0) / subjects.length,
          y: subjects.reduce((sum, p) => sum + p.y, 0) / subjects.length + CHEST_HEIGHT,
          z: subjects.reduce((sum, p) => sum + p.z, 0) / subjects.length,
        }
      : plannedLook;

    let target = plannedPos;
    const wall = this.world.blockedAt(focus, plannedPos);
    if (wall) {
      const dx = focus.x - wall.x;
      const dy = focus.y - wall.y;
      const dz = focus.z - wall.z;
      const length = Math.hypot(dx, dy, dz) || 1;
      const margin = Math.min(WALL_MARGIN, length / 2) / length;
      target = { x: wall.x + dx * margin, y: wall.y + dy * margin, z: wall.z + dz * margin };
    }

    const k = 1 - Math.exp((-FLYBY_FOLLOW_RATE * deltaMs) / 1000);
    const ease = (from: Vec3 | null, to: Vec3): Vec3 =>
      from ? { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k } : to;
    this.flybyPos = ease(this.flybyPos, target);
    this.flybyLook = ease(this.flybyLook, focus);
    return { position: this.flybyPos, lookAt: this.flybyLook };
  }

  private _advanceSegment(): void {
    this.currentSegmentIndex++;
    if (!this.reel || this.currentSegmentIndex >= this.reel.segments.length) {
      this._endReel();
      return;
    }
    this._applySegment(this.reel.segments[this.currentSegmentIndex]);
  }

  /** The reel is the whole show: stop on its last shot, not run on into unedited footage (D6). */
  private _endReel(): void {
    this.demoViewer.pause();
    this._setState("ended");
    this.onReelEndCb?.();
  }

  private _setState(newState: CinematicPlayerState): void {
    this.state = newState;
    this.onStateChangeCb?.(newState);
  }

  /**
   * Convert position + lookAt target to Babylon camera rotation (pitch, yaw).
   */
  private _lookAtRotation(
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ): { pitch: number; yaw: number } {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const horizDist = Math.sqrt(dx * dx + dz * dz);
    return {
      yaw: Math.atan2(dx, dz),
      pitch: -Math.atan2(dy, horizDist),
    };
  }
}
