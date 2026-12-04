/**
 * CinematicDemoPlayer.test.ts — Unit tests for Phase 4 playback engine
 *
 * Babylon.js is mocked so tests run in Node without a canvas.
 * DemoReader.fromFile and DemoAnalyzer are mocked with minimal stubs so we
 * can test the state machine without real demo data.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Mock Babylon.js Vector3 ───────────────────────────────────────────────────

vi.mock("@babylonjs/core/Maths/math.vector", () => ({
  Vector3: class MockVector3 {
    x: number;
    y: number;
    z: number;
    constructor(x = 0, y = 0, z = 0) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
    set(x: number, y: number, z: number) {
      this.x = x;
      this.y = y;
      this.z = z;
      return this;
    }
    copyFrom(v: { x: number; y: number; z: number }) {
      this.x = v.x;
      this.y = v.y;
      this.z = v.z;
      return this;
    }
  },
}));

// ── Mock DemoReader ───────────────────────────────────────────────────────────

vi.mock("../../../../shared/demo/DemoReader", () => {
  return {
    DemoReader: {
      fromFile: vi.fn().mockResolvedValue({
        readHeader: () => ({
          version: 1,
          map: "q3dm1",
          gametype: "ffa",
          tickRate: 60,
          snapshotRate: 20,
          startTime: 0,
          players: [],
        }),
        readIndex: () => ({
          frameCount: 100,
          durationMs: 5000,
          entries: Array.from({ length: 100 }, (_, i) => ({ tick: i * 3 })),
        }),
        readAllFrames: () => [],
        findFrameByTick: () => 0,
        getSummary: () => "mock demo",
      }),
    },
  };
});

// ── Mock DemoAnalyzer ─────────────────────────────────────────────────────────

vi.mock("../../../../shared/demo/DemoAnalyzer", () => {
  return {
    DemoAnalyzer: vi.fn().mockImplementation(() => ({
      analyze: vi.fn().mockReturnValue({
        highlights: [
          {
            startTick: 10,
            peakTick: 15,
            endTick: 30,
            score: 20,
            type: "frag",
            primaryPlayer: "player_1",
            primaryPlayerName: "Alice",
            victimPlayer: "player_2",
            victimPlayerName: "Bob",
            tags: [],
            killCount: 1,
            killerPos: { x: 0, y: 0, z: 0 },
            victimPos: { x: 100, y: 0, z: 0 },
            killerVelocity: { x: 0, y: 0, z: 0 },
            weaponId: "rocket_launcher",
          },
        ],
        totalTicks: 300,
        totalDurationMs: 15000,
        playerNames: new Map([["player_1", "Alice"]]),
      }),
    })),
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeMockDemoViewer() {
  return {
    load: vi.fn().mockResolvedValue(undefined),
    play: vi.fn(),
    pause: vi.fn(),
    seekToTick: vi.fn(),
    seekToFrame: vi.fn(),
    setSpeed: vi.fn(),
    getInfo: vi.fn().mockReturnValue({
      state: "playing" as const,
      header: null,
      currentFrame: 0,
      totalFrames: 100,
      currentTick: 0,
      playheadTick: 0,
      durationMs: 5000,
      elapsedMs: 0,
      playbackSpeed: 1.0,
    }),
    getState: vi.fn().mockReturnValue("playing"),
    isLoaded: vi.fn().mockReturnValue(true),
    onFrame: vi.fn(),
    onStateChange: vi.fn(),
  };
}

function makeMockFreeCamera() {
  return {
    rotation: { set: vi.fn() },
    fov: 1.0,
  };
}

function makeMockCameraSystem(freeCamera = makeMockFreeCamera()) {
  const controllers = new Map<
    string,
    { setSpectateTarget?: (id: string) => void; setPosition?: (v: unknown) => void; getCamera?: () => unknown }
  >();
  controllers.set("spectator", { setSpectateTarget: vi.fn() });
  controllers.set("freefly", { setPosition: vi.fn(), getCamera: () => null });

  return {
    setController: vi.fn(),
    getController: vi.fn((type: string) => controllers.get(type)),
    getFreeCamera: vi.fn().mockReturnValue(freeCamera),
  };
}

// ── Import SUT after mocks ────────────────────────────────────────────────────
// Vitest hoists vi.mock() calls before imports, so this import sees the mocks.

import { CinematicDemoPlayer, type CinematicPlayerState, sceneTag } from "../CinematicDemoPlayer";
import { assertReelMovieFrame, collectReelMovieSchedule } from "../video/ReelMovieSchedule";

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("CinematicDemoPlayer", () => {
  let viewer: ReturnType<typeof makeMockDemoViewer>;
  let cameraSystem: ReturnType<typeof makeMockCameraSystem>;
  let player: CinematicDemoPlayer;

  beforeEach(() => {
    viewer = makeMockDemoViewer();
    cameraSystem = makeMockCameraSystem();
    player = new CinematicDemoPlayer(
      viewer as unknown as import("../DemoViewer").DemoViewer,
      cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
    );
  });

  // 1. Initial state is 'idle'
  it("starts in idle state", () => {
    expect(player.getState()).toBe("idle");
  });

  it("replays a frozen recipe with the same frame schedule, title hold and cuts", async () => {
    let tick = 0,
      speed = 1,
      playing = false;
    viewer.seekToTick.mockImplementation((value: number) => {
      tick = value;
    });
    viewer.setSpeed.mockImplementation((value: number) => {
      speed = value;
    });
    viewer.play.mockImplementation(() => {
      playing = true;
    });
    viewer.pause.mockImplementation(() => {
      playing = false;
    });
    const info = viewer.getInfo();
    viewer.getInfo.mockImplementation(() => ({ ...info, playheadTick: tick, playbackSpeed: speed }));
    const makePlayer = () =>
      new CinematicDemoPlayer(
        viewer as unknown as import("../DemoViewer").DemoViewer,
        cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
        undefined,
        { titleHoldMs: 2800 },
      );
    let current = makePlayer();
    await current.loadAndPlay(new Uint8Array(), 1);
    const recipe = current.snapshotRecipe();
    const advance = (dt: number) => {
      if (playing) tick += (dt / 1000) * 60 * speed;
      current.update(dt);
      return {
        sourceTick: tick,
        segment: current.getReelInfo().currentSegment,
        speed,
        title: current.isShowingTitle(),
        ended: current.getState() === "ended",
      };
    };
    const schedule = await collectReelMovieSchedule(advance, new AbortController().signal);
    expect(schedule.filter((frame) => frame.title).length).toBeGreaterThan(160);
    expect(schedule.filter((frame) => frame.ended)).toHaveLength(180);
    expect(schedule.some((frame, index) => index > 0 && frame.sourceTick < schedule[index - 1].sourceTick)).toBe(true);
    current = makePlayer();
    await current.loadAndPlay(new Uint8Array(), 1, recipe);
    recipe.reel.segments[0].startTick = 99999;
    for (let index = 0; index < schedule.length; index++)
      assertReelMovieFrame(schedule[index], advance(index === 0 ? 0 : 1000 / 60), index);
  });

  // 2. loadAndPlay transitions through analyzing → playing
  it("transitions to playing after loadAndPlay", async () => {
    const states: CinematicPlayerState[] = [];
    player.onStateChange((s) => states.push(s));

    await player.loadAndPlay(new Uint8Array(8), 2);

    expect(states).toContain("analyzing");
    expect(player.getState()).toBe("playing");
  });

  // 3. loadAndPlay calls DemoViewer.load
  it("calls demoViewer.load with the raw data", async () => {
    const data = new Uint8Array([1, 2, 3]);
    await player.loadAndPlay(data, 2);
    expect(viewer.load).toHaveBeenCalledWith(data);
  });

  // 4. loadAndPlay calls seekToTick + setSpeed + play for the first segment
  it("seeks and plays the first segment on loadAndPlay", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    expect(viewer.seekToTick).toHaveBeenCalled();
    expect(viewer.setSpeed).toHaveBeenCalled();
    expect(viewer.play).toHaveBeenCalled();
  });

  // 5. pause() changes state to paused and calls demoViewer.pause
  it("pause() changes state to paused", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.pause();
    expect(player.getState()).toBe("paused");
    expect(viewer.pause).toHaveBeenCalled();
  });

  // 6. resume() changes state back to playing and calls demoViewer.play
  it("resume() changes state back to playing", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.pause();
    player.resume();
    expect(player.getState()).toBe("playing");
    expect(viewer.play).toHaveBeenCalledTimes(2); // once on load, once on resume
  });

  // 7. pause() is a no-op when not playing
  it("pause() is a no-op when already paused", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.pause();
    const pauseCount = (viewer.pause as ReturnType<typeof vi.fn>).mock.calls.length;
    player.pause(); // second call — should be ignored
    expect((viewer.pause as ReturnType<typeof vi.fn>).mock.calls.length).toBe(pauseCount);
  });

  // 8. togglePlayPause toggles correctly
  it("togglePlayPause transitions between playing and paused", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    expect(player.getState()).toBe("playing");
    player.togglePlayPause();
    expect(player.getState()).toBe("paused");
    player.togglePlayPause();
    expect(player.getState()).toBe("playing");
  });

  // 9. update() triggers segment advance when the playhead reaches endTick
  it("advances segment when the playhead reaches endTick", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);

    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const firstEndTick = reel.segments[0].endTick;

    // Simulate tick reaching end of first segment
    viewer.getInfo.mockReturnValue({
      state: "playing",
      header: null,
      currentFrame: 0,
      totalFrames: 100,
      playheadTick: firstEndTick,
      durationMs: 5000,
      elapsedMs: 0,
      playbackSpeed: 1.0,
    });

    const segChanges: number[] = [];
    player.onSegmentChange((_seg, idx) => segChanges.push(idx));

    player.update(16);

    // If there's a second segment, onSegmentChange fires; otherwise we end
    if (reel.segments.length > 1) {
      expect(segChanges.length).toBeGreaterThan(0);
    } else {
      expect(player.getState()).toBe("ended");
    }
  });

  // 10. reel end fires onReelEnd callback and sets state to ended
  it("fires onReelEnd and sets state to ended when reel is exhausted", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);

    let reelEnded = false;
    player.onReelEnd(() => {
      reelEnded = true;
    });

    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;

    // Simulate each segment ending in turn
    for (let i = 0; i < reel.segments.length * 2; i++) {
      const lastSeg = reel.segments[reel.segments.length - 1];
      viewer.getInfo.mockReturnValue({
        state: "playing",
        header: null,
        currentFrame: 0,
        totalFrames: 100,
        playheadTick: lastSeg.endTick + 1,
        durationMs: 5000,
        elapsedMs: 0,
        playbackSpeed: 1.0,
      });
      player.update(16);
    }

    expect(player.getState()).toBe("ended");
    expect(reelEnded).toBe(true);
  });

  // 11. nextSegment / prevSegment boundary conditions
  it("prevSegment does not go below segment 0", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.prevSegment();
    const info = player.getReelInfo();
    expect(info.currentSegment).toBe(0);
  });

  it("nextSegment clamps to last segment", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const lastIdx = reel.segments.length - 1;

    // Jump well past the end
    for (let i = 0; i <= lastIdx + 5; i++) {
      player.nextSegment();
    }
    const info = player.getReelInfo();
    expect(info.currentSegment).toBeLessThanOrEqual(lastIdx);
  });

  // 12. stop() resets state to idle and clears reel
  it("stop() resets to idle and clears reel", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.stop();
    expect(player.getState()).toBe("idle");
    const info = player.getReelInfo();
    expect(info.totalSegments).toBe(0);
    expect(info.reelElapsedMs).toBe(0);
  });

  // 13. getReelInfo reads the reel's position from the playhead
  it("places the reel by the playhead within its shots, and a skip lands on the shot's start", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    const first = reel.segments[0];
    const middle = (first.startTick + first.endTick) / 2;
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: middle });
    expect(player.getReelInfo().reelElapsedMs).toBeCloseTo(first.durationMs / 2);
    expect(player.getShotStarts()[0]).toBe(0);
    if (reel.segments.length < 2) return;
    player.skipToProgress(player.getShotStarts()[1]);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: reel.segments[1].startTick });
    expect(player.getReelInfo()).toMatchObject({ currentSegment: 1, reelElapsedMs: first.durationMs });
  });

  // 14. getReelInfo.reelProgress is between 0 and 1
  it("getReelInfo.reelProgress is clamped to [0, 1]", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.update(999999); // huge delta
    const info = player.getReelInfo();
    expect(info.reelProgress).toBeGreaterThanOrEqual(0);
    expect(info.reelProgress).toBeLessThanOrEqual(1);
  });

  // 15. setController called with 'spectator' or 'freefly' during segment apply
  it("sets camera controller when applying a segment", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    expect(cameraSystem.setController).toHaveBeenCalled();
    const calls = (cameraSystem.setController as ReturnType<typeof vi.fn>).mock.calls;
    const controllerTypes = calls.map((c: string[]) => c[0]);
    const validTypes = ["spectator", "freefly"];
    for (const t of controllerTypes) {
      expect(validTypes).toContain(t);
    }
  });

  // 16. onSegmentChange fires with correct segment index on loadAndPlay
  it("fires onSegmentChange with index 0 on initial playback start", async () => {
    const changes: number[] = [];
    player.onSegmentChange((_seg, idx) => changes.push(idx));
    await player.loadAndPlay(new Uint8Array(8), 2);
    expect(changes[0]).toBe(0);
  });

  // 17. update() is a no-op when paused
  it("update() does not advance elapsed time when paused", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    player.pause();
    player.update(1000);
    const info = player.getReelInfo();
    expect(info.reelElapsedMs).toBe(0);
  });

  // 18. skipToSegment with valid index re-seeks DemoViewer
  it("skipToSegment re-seeks the DemoViewer to the target segment's startTick", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const seekCallsBefore = (viewer.seekToTick as ReturnType<typeof vi.fn>).mock.calls.length;
    player.skipToSegment(0);
    const seekCallsAfter = (viewer.seekToTick as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(seekCallsAfter).toBeGreaterThan(seekCallsBefore);
  });

  it("stays in the victim's eyes through their shot, giving way only while they are not in the recording", async () => {
    const present = new Set(["player_1", "player_2"]);
    player = new CinematicDemoPlayer(
      viewer as unknown as import("../DemoViewer").DemoViewer,
      cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
      { positionOf: (id) => (present.has(id) ? { x: 0, y: 0, z: 0 } : null), blockedAt: () => null },
    );
    await player.loadAndPlay(new Uint8Array(8), 2);
    const internals = player as unknown as {
      reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel;
      cameraPaths: Array<{ type: string; targetEntityId?: string }>;
    };
    const seg = internals.reel.segments[0];
    seg.cameraPreset = "victim_pov";
    seg.cameraTarget = "player_2";
    internals.cameraPaths[seg.segmentIndex] = { type: "chase", targetEntityId: "player_2" };
    seg.endTick = seg.highlight.peakTick + 10;
    const spectator = cameraSystem.getController("spectator") as { setSpectateTarget: ReturnType<typeof vi.fn> };
    const at = (playheadTick: number) => {
      viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick });
      player.update(16);
      return spectator.setSpectateTarget.mock.calls.at(-1)?.[0];
    };
    expect(at(seg.highlight.peakTick - 1)).toBe("player_2");
    // No jump into the killer's eyes at the frag
    expect(at(seg.highlight.peakTick)).toBe("player_2");
    present.delete("player_2");
    expect(at(seg.highlight.peakTick + 1)).toBe("player_1");
  });

  it("keeps an ending orbit on where the victim died once they leave the recording", async () => {
    const present = new Map<string, { x: number; y: number; z: number }>([
      ["player_1", { x: 0, y: 0, z: 0 }],
      ["player_2", { x: 1000, y: 0, z: 0 }],
    ]);
    const freeCamera = makeMockFreeCamera();
    cameraSystem = makeMockCameraSystem(freeCamera);
    player = new CinematicDemoPlayer(
      viewer as unknown as import("../DemoViewer").DemoViewer,
      cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
      { positionOf: (id) => present.get(id) ?? null, blockedAt: () => null },
    );
    await player.loadAndPlay(new Uint8Array(8), 2);
    const internals = player as unknown as {
      reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel;
      flybyLook: { x: number } | null;
    };
    const ending = internals.reel.segments.find((s) => s.role === "ending")!;
    ending.freeze = undefined;
    player.skipToSegment(ending.segmentIndex);
    const look = (playheadTick: number) => {
      viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick });
      player.update(16);
      return internals.flybyLook?.x ?? Number.NaN;
    };
    look(ending.startTick);
    // The victim gone: the look settles on where they were, not on the killer at 0
    present.delete("player_2");
    let x = 0;
    for (let i = 0; i < 60; i++) x = look(Math.min(ending.endTick - 1, ending.startTick + 1));
    expect(x).toBeGreaterThan(900);
  });

  it("holds a freeze frame: the demo pauses, the effects show its caption, and the shot then plays on", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    const ending = reel.segments.find((s) => s.freeze)!;
    expect(ending).toBeDefined();
    player.skipToSegment(ending.segmentIndex);
    viewer.pause.mockClear();
    viewer.play.mockClear();
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: ending.freeze!.tick });
    player.update(16);
    expect(viewer.pause).toHaveBeenCalled();
    player.update(500);
    expect(player.getEffects().freeze).toMatchObject({ caption: ending.freeze!.caption, elapsedMs: 500 });
    // Unpausing the reel during the freeze keeps the picture still
    player.pause();
    player.resume();
    expect(viewer.play).not.toHaveBeenCalled();
    player.update(ending.freeze!.ms);
    expect(viewer.play).toHaveBeenCalled();
    expect(player.getEffects().freeze).toBeNull();
    // Held once only
    viewer.pause.mockClear();
    player.update(16);
    expect(viewer.pause).not.toHaveBeenCalled();
  });

  it("counts frags on the picture as each lands, and sweeps speed lines across a cut that jumps ahead", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    const shot = reel.segments[0];
    shot.stamps = [{ tick: shot.startTick + 2, text: "2" }];
    shot.transitionOut = "speed_wipe";
    shot.transitionDurationMs = 400;
    shot.speedKeyframes = undefined;
    shot.playbackSpeed = 1;
    shot.endTick = shot.startTick + 120;
    player.skipToSegment(0);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: shot.startTick + 2 });
    player.update(16);
    expect(player.getEffects().stamp).toMatchObject({ text: "2", ageMs: 0 });
    player.update(1000);
    expect(player.getEffects().stamp).toBeNull();
    // 0.2 s of a 60 Hz shot left: halfway into the wipe's way out
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: shot.endTick - 12 });
    expect(player.getEffects().wipe?.progress).toBeCloseTo(0.25, 1);
  });

  it("tags a scene once as it starts, across its shots, with whose play it is and what it was", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    for (const segment of reel.segments) segment.freeze = undefined;
    const [first, second] = reel.segments;
    expect(second.scene).toBe(first.scene);
    player.skipToSegment(0);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: first.startTick });
    player.update(100);
    // Not over the cut: it comes up once the scene has landed
    expect(player.getEffects().tag).toBeNull();
    player.update(200);
    expect(player.getEffects().tag).toMatchObject({ who: "Alice", what: "Frag", ageMs: 50 });
    // The scene's next shot keeps the same tag going rather than starting it again
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: first.endTick });
    player.update(16);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: second.startTick });
    player.update(100);
    expect(player.getEffects().tag?.ageMs).toBe(150);
    player.update(4000);
    expect(player.getEffects().tag).toBeNull();
  });

  it("cuts a shot on its beat by the reel's clock, before its last tick", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    reel.segments[0].cutAtMs = 1000;
    reel.segments[0].endTick = reel.segments[0].startTick + 100_000;
    player.skipToSegment(0);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: reel.segments[0].startTick + 1 });
    player.update(990);
    expect(player.getReelInfo().currentSegment).toBe(0);
    player.update(16);
    player.update(16);
    expect(player.getReelInfo().currentSegment).toBe(1);
  });

  it("aims a fly-by at the players and keeps it in front of a wall between them", async () => {
    let wall: { x: number; y: number; z: number } | null = null;
    player = new CinematicDemoPlayer(
      viewer as unknown as import("../DemoViewer").DemoViewer,
      cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
      {
        positionOf: (id) =>
          id === "player_1" ? { x: 0, y: 0, z: 0 } : id === "player_2" ? { x: 100, y: 0, z: 0 } : null,
        blockedAt: () => wall,
      },
    );
    await player.loadAndPlay(new Uint8Array(8), 2);
    const internals = player as unknown as {
      reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel;
      _frameFlyby(
        segment: import("../../../../shared/demo/SequenceBuilder").CinematicSegment,
        pos: { x: number; y: number; z: number },
        look: { x: number; y: number; z: number },
        deltaMs: number,
      ): { position: { x: number; y: number; z: number }; lookAt: { x: number; y: number; z: number } };
    };
    const shot = internals.reel.segments[0];
    // First frame: straight to the plan's spot, looking between the two at chest height.
    const first = internals._frameFlyby(shot, { x: 50, y: 0, z: 400 }, { x: 999, y: 999, z: 999 }, 16);
    expect(first.lookAt).toEqual({ x: 50, y: 12, z: 0 });
    expect(first.position).toEqual({ x: 50, y: 0, z: 400 });
    // A wall at z 200 comes between: the camera eases in toward its near side.
    wall = { x: 50, y: 6, z: 200 };
    let framed = first;
    for (let i = 0; i < 120; i++) framed = internals._frameFlyby(shot, { x: 50, y: 0, z: 400 }, first.lookAt, 16);
    expect(framed.position.z).toBeLessThan(200);
    expect(framed.position.z).toBeGreaterThan(150);
  });

  it("draws a shot's way in and way out as a veil over the picture", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    const shot = reel.segments[0];
    shot.transitionIn = "fade_to_black";
    shot.transitionOut = "cut";
    shot.speedKeyframes = undefined;
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: shot.startTick });
    // The first shot comes in from the opening's blur, not from black
    expect(player.getVeil()).toEqual({ color: "black", opacity: 0 });
    // A later shot fades in from black over its transition
    const next = reel.segments[1];
    next.transitionIn = "fade_to_black";
    next.transitionDurationMs = 400;
    player.skipToSegment(1);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: next.startTick });
    expect(player.getVeil()).toEqual({ color: "black", opacity: 1 });
    player.update(200);
    expect(player.getVeil().opacity).toBeCloseTo(0.5);
    player.skipToSegment(0);
    // The flash rises over the shot's last moments, into the replay after it.
    shot.transitionOut = "white_flash";
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: shot.endTick - 0.001 });
    expect(player.getVeil()).toMatchObject({ color: "white" });
    expect(player.getVeil().opacity).toBeGreaterThan(0.8);
  });

  it("closes the reel on its logo: the last shot blurs out under it, and stays there once it ends", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    const last = reel.segments.at(-1)!;
    expect(last.transitionOut).toBe("fade_to_black");
    last.freeze = undefined;
    player.skipToSegment(last.segmentIndex);
    player.update(2000);
    // Half a second of footage left, at the shot's own speed: mostly blurred, no black
    const halfSecond = (0.5 * 60 * last.playbackSpeed) / 1;
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: last.endTick - halfSecond });
    expect(player.getVeil().opacity).toBe(0);
    const closing = player.getBrand()!;
    expect(closing.blur).toBeGreaterThan(0.5);
    expect(closing.blur).toBeLessThan(1);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: last.endTick });
    player.update(16);
    expect(player.getReelInfo().state).toBe("ended");
    expect(player.getVeil()).toEqual({ color: "black", opacity: 0 });
    expect(player.getBrand()).toMatchObject({ blur: 1, logo: 1, muffle: 1 });
  });

  it("replays a finished reel from its first shot", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const states: CinematicPlayerState[] = [];
    player.onStateChange((state) => states.push(state));
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel;
    player.skipToSegment(reel.segments.length - 1);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: reel.segments.at(-1)!.endTick });
    player.update(16);
    expect(player.getState()).toBe("ended");

    viewer.seekToTick.mockClear();
    player.replay();
    expect(player.getState()).toBe("playing");
    expect(viewer.seekToTick).toHaveBeenCalledWith(reel.segments[0].startTick);
    expect(player.getReelInfo().currentSegment).toBe(0);
    expect(states).toEqual(["ended", "playing"]);
    // The first shot opens out of the logo's blur, not out of black
    expect(player.getVeil()).not.toEqual({ color: "black", opacity: 1 });
  });

  it("opens on the first shot's run-up under the logo and blur, clearing into the shot, and again on a replay", async () => {
    player = new CinematicDemoPlayer(
      viewer as unknown as import("../DemoViewer").DemoViewer,
      cameraSystem as unknown as import("../../../../engine/camera/CameraSystem").CameraSystem,
      undefined,
      { titleHoldMs: 2000 },
    );
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const first = reel.segments[0];
    expect(player.isShowingTitle()).toBe(true);
    // The run-up plays, at normal speed, from two seconds before the shot
    expect(viewer.seekToTick).toHaveBeenLastCalledWith(Math.max(0, first.startTick - 2 * 60));
    expect(viewer.setSpeed).toHaveBeenLastCalledWith(1);
    expect(viewer.play).toHaveBeenCalled();
    // No black: the logo and the blur, at full
    expect(player.getVeil()).toEqual({ color: "black", opacity: 0 });
    expect(player.getBrand()).toMatchObject({ blur: 1, logo: 1, muffle: 1 });

    player.update(1500);
    expect(player.isShowingTitle()).toBe(true);
    const clearing = player.getBrand()!;
    expect(clearing.blur).toBeGreaterThan(0);
    expect(clearing.blur).toBeLessThan(1);
    player.update(600);
    expect(player.isShowingTitle()).toBe(false);
    expect(player.getBrand()).toBeNull();

    // Skipping on drops the opening; a replay brings it back
    player.replay();
    expect(player.isShowingTitle()).toBe(true);
    player.nextSegment();
    expect(player.isShowingTitle()).toBe(false);
  });

  it("plays a shot at its planned speed for the playhead, easing over a keyframe's ramp", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const seg = reel.segments[0];
    seg.startTick = 0;
    seg.endTick = 200;
    seg.playbackSpeed = 1;
    seg.speedKeyframes = [{ tick: 100, speed: 0.4, ramp: 20 }];
    player.skipToSegment(0);
    const speedAt = (playheadTick: number) => {
      viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick });
      player.update(16);
      return viewer.setSpeed.mock.calls.at(-1)?.[0] as number;
    };
    expect(speedAt(50)).toBe(1);
    expect(speedAt(90)).toBeCloseTo(0.7);
    expect(speedAt(100)).toBe(0.4);
    expect(speedAt(150)).toBe(0.4);
  });
  it("stops on the reel's last shot instead of playing on unedited", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const lastSeg = reel.segments[reel.segments.length - 1];
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: lastSeg.endTick + 1 });
    for (let i = 0; i < reel.segments.length; i++) player.update(16);

    expect(player.getState()).toBe("ended");
    // The viewer kept running from wherever the last highlight ended, under a
    // camera nothing drove any more (D6).
    expect(viewer.pause).toHaveBeenCalled();
    expect(viewer.pause.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(viewer.play.mock.invocationCallOrder.at(-1)!);
  });

  it("aims and zooms a flyby through the free-fly controller's own camera", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const seg = reel.segments[0];
    const paths = (
      player as unknown as { cameraPaths: import("../../../../shared/demo/CinematicCameraPaths").CameraPathResult[] }
    ).cameraPaths;
    paths[seg.segmentIndex] = {
      type: "freefly",
      keyframes: [{ tick: seg.startTick, position: { x: 0, y: 0, z: 0 }, lookAt: { x: 100, y: 0, z: 0 }, fov: 60 }],
    } as import("../../../../shared/demo/CinematicCameraPaths").CameraPathResult;
    // In the game the camera system's camera is an ArcRotateCamera: no free camera.
    cameraSystem.getFreeCamera.mockReturnValue(null);
    const flyCam = makeMockFreeCamera();
    const freefly = cameraSystem.getController("freefly") as Record<string, unknown>;
    freefly.getCamera = () => flyCam;
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: seg.startTick });

    player.update(16);

    expect(flyCam.rotation.set).toHaveBeenCalledWith(-0, Math.PI / 2, 0);
    expect(flyCam.fov).toBeCloseTo(Math.PI / 3);
  });

  it("gives later shots and the free camera back their own field of view after a zoom", async () => {
    await player.loadAndPlay(new Uint8Array(8), 2);
    const reel = (player as unknown as { reel: import("../../../../shared/demo/SequenceBuilder").CinematicReel }).reel!;
    const [zoom, next] = reel.segments;
    const paths = (
      player as unknown as { cameraPaths: import("../../../../shared/demo/CinematicCameraPaths").CameraPathResult[] }
    ).cameraPaths;
    const at = (tick: number, fov?: number) => ({
      tick,
      position: { x: 0, y: 0, z: 0 },
      lookAt: { x: 100, y: 0, z: 0 },
      ...(fov !== undefined ? { fov } : {}),
    });
    paths[zoom.segmentIndex] = { type: "freefly", keyframes: [at(zoom.startTick, 50)] } as never;
    paths[next.segmentIndex] = { type: "freefly", keyframes: [at(next.startTick)] } as never;
    const flyCam = makeMockFreeCamera();
    cameraSystem.getFreeCamera.mockReturnValue(flyCam);

    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: zoom.startTick });
    player.update(16);
    expect(flyCam.fov).toBeCloseTo((50 * Math.PI) / 180);

    player.skipToSegment(next.segmentIndex);
    viewer.getInfo.mockReturnValue({ ...viewer.getInfo(), playheadTick: next.startTick });
    player.update(16);
    expect(flyCam.fov).toBe(1.0);

    paths[next.segmentIndex] = { type: "freefly", keyframes: [at(next.startTick, 50)] } as never;
    player.update(16);
    player.stop();
    expect(flyCam.fov).toBe(1.0);
  });
});

describe("sceneTag", () => {
  const frag = {
    startTick: 0,
    peakTick: 10,
    endTick: 20,
    score: 10,
    type: "frag" as const,
    primaryPlayer: "player_1",
    primaryPlayerName: "Alice",
    tags: [] as import("../../../../shared/demo/DemoAnalyzer").HighlightTag[],
  };

  it("names the player and the one play that stands out", () => {
    expect(sceneTag({ ...frag, tags: ["air_rocket", "long_range"] })).toEqual({ who: "Alice", what: "Air rocket" });
    expect(sceneTag({ ...frag, tags: ["blade"] }).what).toBe("Blade frag");
    expect(sceneTag({ ...frag, type: "multi_kill", killCount: 3 }).what).toBe("Triple kill");
    expect(sceneTag({ ...frag, type: "frag_sequence", killCount: 4 }).what).toBe("4-frag run");
    expect(sceneTag({ ...frag, type: "movement", tags: ["wall_jump", "height_gain"] }).what).toBe("Wall climb");
  });

  it("falls back on the weapon, then on a plain frag", () => {
    expect(sceneTag({ ...frag, weaponId: "electrobolt" }).what).toBe("Electrobolt frag");
    expect(sceneTag({ ...frag, weaponId: "explosion" }).what).toBe("Frag");
  });
});
