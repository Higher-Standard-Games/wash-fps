/**
 * GameServer — Core FPS game server
 *
 * Extracted from headless-netserver-v2.ts to separate game logic
 * from CLI/transport concerns. Owns:
 * - Simulation + subsystems (physics, weapons, combat, projectiles)
 * - GametypeController (match lifecycle, spawn strategy, scoring)
 * - Client management (player join/disconnect/input)
 * - State conversion (WorldState → GameState for network)
 */

import { Simulation } from "@engine/server/core/Simulation";
import { createPlayerEntity } from "@engine/server/ecs/Entity";
import type { EntityId, PlayerId } from "@engine/server/ecs/types";
import { playerId as createPlayerId } from "@engine/server/ecs/types";
import { LAG_COMPENSATION } from "@engine/server/lagcomp/config";
import { LagCompensation } from "@engine/server/lagcomp/LagCompensation";
import { MatchAdmission } from "@engine/server/network/MatchAdmission";
import { type MatchCompletion, type PlayedSeatResult, scorePlacement } from "@engine/server/network/MatchResultReport";
// Transport
import type { ClientConnection, Transport, TransportConfig } from "@engine/server/network/transport/WebSocketTransport";
import { WebSocketServerTransport } from "@engine/server/network/transport/WebSocketTransport";
import { DEFAULT_PHYSICS_TICK_RATE as TICK_RATE } from "@shared/server/simulation/physics/constants";
import type { Vec3 } from "@shared/server/simulation/types";
import { background } from "../../../engine/core/AsyncErrors";
import { log } from "../../../engine/core/Log";
import type { BspEntity, BspModel } from "../../../engine/loader/bsp/BspLoader";
// Protocol (client-compatible)
import { InputButtons } from "../../../engine/network/components/InputComponent";
import { MessageCodec, MessageType } from "../../../engine/network/protocol/MessageCodec";
import type { CollisionWorld } from "../../../engine/network/systems/collision/CollisionWorld";
import { filterChatText, filterPlayerName } from "../../../engine/server/ChatFilter";
// PVS (Potentially Visible Set) for network culling
import { ServerPVS, type ServerPVSData } from "../../../engine/server/ServerPVS";
import { extractLocations, locationName, type MapLocation } from "../../../shared/bsp/LocationTable";
import type { TriggerVolume } from "../../../shared/bsp/TriggerTable";
import { MatchPhase, normalizeTeamId } from "../../../shared/server/gametype/GametypeTypes";
// Match phase tracking (for auto-recording)
import { botLoadout, describeLoadout, parseLoadout } from "../../../shared/server/gametype/Loadout";
import { sanitizeCommand } from "../../../shared/server/simulation/InputSanitizer";
import { toClientKey } from "../ClientEntityKey";
import { type PickupEntry, spawnsIn } from "../shared/bsp/PickupTable";
import type { ItemSolids } from "../shared/items/ItemPhysics";
import { PlayerLooks } from "../shared/players/PlayerLook";
import { cleanClientText, nextAckedTick, rateLimited } from "./AuthorityGuards";
// Bot names
import { getNextBotName } from "./BotNames";
import { chatVisibleTo, type PendingChatEvent } from "./ChatRouting";
// Client types (shared with SnapshotBuilder, SnapshotBroadcaster)
import type { ClientInfo, GameServerConfig } from "./Client";
import { ClientSilenceMonitor } from "./ClientSilenceMonitor";
import { debugEnabled, debugLog } from "./DebugLog";
// Demo recording
import { DemoRecorder } from "./DemoRecorder";
import { FairPlayLedger } from "./FairPlayLedger";
import type { AwardEvent } from "./gametypes/AwardTracker";
import type { BaseGametype } from "./gametypes/BaseGametype";
import { Deathmatch } from "./gametypes/Deathmatch";
// Gametype
import { GametypeController } from "./gametypes/GametypeController";
// Anti-cheat
import { MatchPause } from "./MatchPause";
import { MovementValidator } from "./MovementValidator";
import { createServerTiming, type ServerTiming } from "./ServerTiming";
import { SnapshotBroadcaster } from "./SnapshotBroadcaster";
// Snapshot building (extracted from this file)
import { buildSnapshot, type SnapshotContext } from "./SnapshotBuilder";
import { SuspendedSessions } from "./SuspendedSessions";
import { CombatSystem } from "./systems/CombatSystem";
import { DroppedWeaponSystem } from "./systems/DroppedWeaponSystem";
// Subsystems
import { FPSMovementSubsystem } from "./systems/FPSMovementSubsystem";
import { bodySpeedFactor } from "./systems/HitScale";
import { PickupSystem } from "./systems/PickupSystem";
import { ProjectileSystem } from "./systems/ProjectileSystem";
import { WeaponSystem } from "./systems/WeaponSystem";
import { Telemetry } from "./Telemetry";

export type { ClientInfo, GameServerConfig };

/** How long a lobby-spawned server waits for its first player before exiting. */
const NO_SHOW_SHUTDOWN_MS = 2 * 60_000;
/**
 * How long a lobby-spawned server keeps running once no human is playing, only
 * watching. Spectating out of a bot match froze its warmup (no opposition left)
 * while the watcher kept the server alive: a match that could never start or end.
 */
export const NO_PLAYERS_SHUTDOWN_MS = 2 * 60_000;
export const INITIAL_LOAD_GRACE_MS = 15 * 60_000;
/** Countdown before an empty lobby-spawned server stops. */
const EMPTY_SHUTDOWN_MS = 5_000;
/**
 * How long a connection that has not joined yet holds an empty server open: a
 * player arriving joins within a second or two. One that never joins — a
 * refused resume, a stalled client — must not keep a finished server alive.
 */
const HANDSHAKE_GRACE_MS = 15_000;
/**
 * How far behind the match a lobby match's spectators watch. Long enough that
 * a second connection relaying positions to a player is useless (ghosting),
 * short enough that a spectator still follows the match.
 */
export const SPECTATOR_DELAY_SECONDS = 10;
/** Ticks a command's view may trail the newest snapshot its client acked (64 ms). */
export const VIEW_TICK_SLACK = 8;
/**
 * A client acks every snapshot it takes (about 60 a second). One whose newest
 * ack is older than this has stopped acking; its claimed view is not trusted.
 */
export const ACK_STALE_MS = 500;

/** Commands a paused match queues per player: about a tenth of a second's worth. */
const PAUSED_INPUT_LIMIT = 16;

/**
 * Whether a 5 s tick-rate sample means the server fell behind: under 95% of the target rate, or a
 * single tick whose work took longer than two ticks (one tick over budget is an ordinary GC pause).
 */
export function isBehind(measuredHz: number, targetHz: number, maxTickWorkMs: number): boolean {
  return measuredHz < targetHz * 0.95 || maxTickWorkMs > 2000 / targetHz;
}

/**
 * Whether a socket address is loopback. Used to only trust a client's self-
 * declared bot flag from localhost — the bot server always runs locally, so a
 * remote client cannot claim bot status (which would let it dodge the human-
 * presence accounting that gates demo recording and auto-shutdown).
 */
function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "localhost" ||
    address.startsWith("::ffff:127.") ||
    address.startsWith("127.")
  );
}

// ============================================================================
// Game Server
// ============================================================================

export class GameServer {
  /** Track projectile entity IDs we've already sent projectile_spawn events for */
  private knownProjectileIds: Set<number> = new Set();
  private config: GameServerConfig;
  private readonly matchAdmission: MatchAdmission | null;
  /** This match's fair-play counters per account, sent to the lobby with the result. */
  private readonly fairPlay = new FairPlayLedger();
  private fairPlayReported = false;
  private readonly playedSeats = new Map<
    string,
    Omit<PlayedSeatResult, "placement"> & { playerId: PlayerId; playerName: string; accountId: number | null }
  >();
  private resultStartedAt: number | null = null;
  private resultStartedAtTick = 0;
  private finalResultReported = false;
  private simulation: Simulation;
  private transport: Transport;
  private clients: Map<string, ClientInfo> = new Map();
  /** Per-tick rewind history behind lag-compensated hit registration. */
  private lagCompensation: LagCompensation;
  /** When each recent snapshot went out, so an ack for it measures a round trip. */
  private snapshotSentAtMs = new Map<number, number>();
  /** Matches the broadcaster's snapshot history, the oldest tick a client can ack. */
  private static readonly SENT_AT_HISTORY = 64;
  /** Shortest gap between answered pings: a quarter of the client's burst spacing, so ordinary jitter does not cost a sample. */
  private static readonly PING_MIN_GAP_MS = 25;
  /** Weight of a fresh sample. Low enough that one stalled frame is not "your ping". */
  private static readonly PING_SMOOTHING = 0.25;
  private nextPlayerId: number = 1;
  private nextBotId: number = 900; // Bot IDs start high to avoid collisions
  private running: boolean = false;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  /** Absolute wall-clock deadline (performance.now ms) for the next tick. The
   * scheduler targets this so the simulation stays aligned to real time
   * regardless of setTimeout jitter or tick work duration. */
  private nextTickAt: number = 0;
  /** Tick-rate diagnostic accumulators (wall-clock). */
  private diagLastLog: number = 0;
  private diagTickCount: number = 0;
  private diagMaxTickMs: number = 0;
  /** Names playing clients whose messages stop while their connection stays open. */
  private readonly silenceMonitor = new ClientSilenceMonitor();
  private silenceCheckedAt = 0;
  /** Seats kept for clients whose connection dropped, until their grace runs out. */
  private readonly suspended = new SuspendedSessions<ClientInfo>(60000);
  /** Clients that need initial pickup state sync (pickups deactivated before they joined) */
  private needsPickupSync: Set<string> = new Set();
  /** Bot player ID → display name */
  private botNames: Map<PlayerId, string> = new Map();
  /** Campaign bots bigger than a player, by name (`--campaign-rules` scales). */
  private readonly campaignScales = new Map<string, number>();
  /** Timeouts: while paused the loop stands still; see MatchPause. */
  private readonly pause = new MatchPause();
  /** A timeout called for a dropped player ran out: their seat goes when play resumes. */
  private dropTimeoutRanOut = false;
  /** The newest tick whose snapshot went out, so a pause sends the one it interrupted. */
  private lastBroadcastTick = -1;
  private frozenSnapshotAt = 0;
  /** Free-for-all bodies and colours; see SnapshotBuilder. */
  private readonly playerLooks = new PlayerLooks();
  /** Set of bot names currently in use (for dedup) */
  private usedBotNames: Set<string> = new Set();

  // Subsystems
  private physicsSystem: FPSMovementSubsystem;
  private projectileSystem: ProjectileSystem;
  private weaponSystem: WeaponSystem;
  private combatSystem: CombatSystem;
  private pickupSystem: PickupSystem;
  private droppedWeaponSystem: DroppedWeaponSystem;

  // Gametype
  private gametypeController: GametypeController;

  // Anti-warp: rate-limit client inputs to prevent speed hacking
  private movementValidator: MovementValidator;

  // Per-client telemetry (WO-12): uplink jitter/loss + aim-flick signal. Derived
  // from the usercmd stream the server already receives; no sim-state coupling.
  private telemetry = new Telemetry();

  // Snapshot throttling: only broadcast every N ticks
  private snapshotTickCounter: number = 0;
  private ticksPerSnapshot: number = 1;

  // Kill events cached for snapshot broadcast (postTick drains them from CombatSystem)
  private pendingKillEvents: import("./systems/CombatSystem").KillEvent[] = [];
  // Chat messages queued for snapshot broadcast (handleChat sanitizes + rate-limits)
  private pendingChatEvents: PendingChatEvent[] = [];

  // Chat limits (server-authoritative; over-limit messages dropped, log-only)
  private static readonly CHAT_MAX_LENGTH = 128;
  /**
   * Longest name the server keeps for a player who names themselves (a lobby
   * seat's name comes from the lobby). The profile allows 16 and bot names are
   * shorter; the cap matters because every name is re-sent to every client in
   * every snapshot's standings.
   */
  private static readonly NAME_MAX_LENGTH = 32;
  private static readonly CHAT_MIN_INTERVAL_MS = 600;
  /** The map's place names (target_location), for %L in team chat. */
  private locations: MapLocation[] = [];
  private static readonly CHAT_BURST_WINDOW_MS = 5000;
  private static readonly CHAT_BURST_MAX = 5;
  // Award events cached for snapshot broadcast (postTick generates them via AwardTracker)
  private pendingAwards: AwardEvent[] = [];

  // Snapshot broadcaster (owns snapshot history, PVS, delta baselines)
  private broadcaster: SnapshotBroadcaster;

  // Auto-shutdown: track if any client has ever connected
  private hasHadClients = false;
  private shutdownTimer: ReturnType<typeof setTimeout> | null = null;
  /** A demo save in progress; stopping the server waits for it. */
  private demoSave: Promise<string | null> | null = null;
  /** Lobby-spawned servers exit if nobody ever joins (see `NO_SHOW_SHUTDOWN_MS`). */
  private noShowTimer: ReturnType<typeof setTimeout> | null = null;
  /** Checks for humans who only watch (see `NO_PLAYERS_SHUTDOWN_MS`). */
  private noPlayersTimer: ReturnType<typeof setInterval> | null = null;
  /** When a human was last seen playing (or holding a seat); null before anyone connected. */
  private humanPlayedAtMs: number | null = null;

  // Demo recording (optional)
  private demoRecorder: DemoRecorder | null = null;
  private _lastMatchPhase: MatchPhase = MatchPhase.Warmup;

  // Single-match post-game lifecycle (see docs/research/single_game_server_lobby.md)
  /** Tick at which the current PostGame began (null outside PostGame). */
  private _postGameEnterTick: number | null = null;
  /** One-shot latch for the +10s bot release. */
  private _postGameBotsKicked = false;

  /** The one timing contract every time-based value derives from (QA-24). */
  readonly timing: ServerTiming;

  // Challengers queue: spectators waiting to join (FIFO by conn.id)
  private challengersQueue: string[] = [];

  constructor(config: GameServerConfig, gametype?: BaseGametype) {
    this.config = config;
    this.matchAdmission = config.matchAdmission ? new MatchAdmission(config.matchAdmission) : null;

    // The game runs at one fixed tick rate. Gameplay timers, the shared simulation, the
    // bomb model and lag compensation all count in 125 Hz ticks, so any other rate would
    // quietly stretch or shrink every delay. Refuse it here rather than run wrong.
    if (config.tickRate !== TICK_RATE) {
      throw new Error(
        `[GameServer] tickRate must be ${TICK_RATE} Hz (got ${config.tickRate}): gameplay timers and the shared simulation assume it`,
      );
    }

    // One immutable timing contract: tick, snapshot cadence, lifecycle timers.
    // Validates the config up front (rejects unrepresentable rates) and owns
    // the requested-vs-effective snapshot distinction (QA-24).
    this.timing = createServerTiming(config);

    // Create simulation
    this.simulation = new Simulation({
      tickMs: this.timing.tickMs,
      // Nothing here reads an earlier tick's world: snapshots, delta baselines
      // and lag compensation all copy the values they keep. Cloning every
      // player on its first write each tick bought no isolation, only garbage.
      copyOnWrite: false,
    });

    this.ticksPerSnapshot = this.timing.ticksPerSnapshot;
    console.log(
      `[GameServer] Tick rate: ${this.timing.tickRate}Hz, Snapshot rate: ${this.timing.effectiveSnapshotRate}Hz (every ${this.timing.ticksPerSnapshot} ticks)`,
    );

    // Create subsystems
    this.physicsSystem = new FPSMovementSubsystem();
    this.projectileSystem = new ProjectileSystem();
    this.weaponSystem = new WeaponSystem();
    // Rewind history must run at the real tick rate, or the tick/ms conversion
    // inside it rewinds by the wrong amount.
    this.lagCompensation = new LagCompensation({ ...LAG_COMPENSATION, tickRate: config.tickRate });
    this.weaponSystem.setLagCompensation(this.lagCompensation, this.timing.ticksPerSnapshot);
    // A campaign boss is bigger to hit as well as to see
    const hitScale = (entityId: EntityId) => this.campaignScaleOf(entityId);
    this.lagCompensation.setCapsuleScale(hitScale);
    this.weaponSystem.setHitScale(hitScale);
    this.projectileSystem.setHitScale(hitScale);
    this.physicsSystem.setSpeedFactor((entityId) => bodySpeedFactor(this.campaignScaleOf(entityId)));
    this.combatSystem = new CombatSystem();
    this.pickupSystem = new PickupSystem();
    this.droppedWeaponSystem = new DroppedWeaponSystem();

    // Add subsystems to simulation
    this.simulation.addSubsystem(this.physicsSystem);
    this.simulation.addSubsystem(this.projectileSystem);
    this.simulation.addSubsystem(this.weaponSystem);
    this.simulation.addSubsystem(this.combatSystem);
    this.simulation.addSubsystem(this.pickupSystem);
    this.simulation.addSubsystem(this.droppedWeaponSystem);

    // Wire weapon → projectile system for type tracking
    this.weaponSystem.setProjectileSystem(this.projectileSystem);
    this.weaponSystem.setAutoSwitchPreference((entityId) => {
      for (const client of this.clients.values()) {
        if (client.entityId === entityId) return client.autoSwitch !== false;
      }
      return true;
    });

    // Wire weapon → dropped weapon system for physical drops
    this.weaponSystem.setDroppedWeaponSystem(this.droppedWeaponSystem);

    // Wire pickup → weapon system for inventory management
    this.pickupSystem.setWeaponSystem(this.weaponSystem);

    // Wire pickup → dropped weapon system for picking up dropped weapons
    this.pickupSystem.setDroppedWeaponSystem(this.droppedWeaponSystem);

    // Wire combat → movement system for KB grounded state reset
    this.combatSystem.setMovementSubsystem(this.physicsSystem);
    this.physicsSystem.setCombatSystem(this.combatSystem);

    // Wire weapon → movement system for weapon speed bonuses (e.g., blade +25)
    this.weaponSystem.setMovementSubsystem(this.physicsSystem);

    // Create gametype controller
    const gt = gametype || new Deathmatch();
    this.gametypeController = new GametypeController(gt);
    gt.setPersonCheck((entityId) => {
      for (const client of this.clients.values()) if (client.entityId === entityId) return !client.isBot;
      return false;
    });
    this.gametypeController.setSubsystems(this.combatSystem, this.weaponSystem);
    this.pickupSystem.setPickupFilter((entityId) => gt.mayPickUp(entityId));
    this.gametypeController.setMatchStartReset((state, tickNum) => this.resetWorldForMatch(state, tickNum));
    // Per-match server mode: post-game is terminal (lobby return flow).
    this.gametypeController.setMatchFlow(this.config.singleMatch ? "single" : "continuous");
    if (this.config.campaign) {
      // One seat per person: a seat's ticket and recovery ticket are two grants with one seat id
      const grants = this.config.matchAdmission?.grants ?? [];
      const people = new Set(grants.filter((grant) => !grant.isBot).map((grant) => grant.seatId ?? grant.tokenHash))
        .size;
      this.gametypeController.setCampaignStart(people);
      const rules = this.config.campaignRules ?? {};
      // The players' side, from their seats: who attacks, or who survives
      const side = normalizeTeamId(grants.find((grant) => !grant.isBot)?.team);
      const playersSide = side === "udon" || side === "soba" ? side : null;
      if (rules.attack && playersSide) this.gametypeController.setCampaignAttackers(playersSide);
      if (rules.survival && playersSide) this.gametypeController.setSurvivors(playersSide, rules.survival.lives ?? 1);
      if (rules.scoreLimit !== undefined || rules.timeLimit !== undefined) {
        this.gametypeController.setCampaignLimits({ scoreLimit: rules.scoreLimit, timeLimit: rules.timeLimit });
      }
      for (const [name, scale] of Object.entries(rules.scales ?? {})) {
        if (Number.isFinite(scale) && scale > 0) this.campaignScales.set(name, scale);
      }
      const spawnStats = new Map(Object.entries(rules.spawnStats ?? {}));
      if (spawnStats.size) {
        this.gametypeController.setSpawnStats((playerId) => {
          const bot = this.campaignBot((client) => client.playerId === playerId);
          return bot ? spawnStats.get(bot) : undefined;
        });
      }
      const slimeImmune = new Set(rules.slimeImmune ?? []);
      if (slimeImmune.size) {
        this.physicsSystem.setLiquidImmune((entityId) => {
          const bot = this.campaignBot((client) => client.entityId === entityId);
          return bot !== null && slimeImmune.has(bot);
        });
      }
      const randomKits = new Set(rules.randomKits ?? []);
      if (randomKits.size) {
        this.gametypeController.setRandomKits((playerId) => {
          const bot = this.campaignBot((client) => client.playerId === playerId);
          return bot !== null && randomKits.has(bot);
        });
      }
    }

    // Wire name resolver for awards (resolves PlayerId → display name)
    this.gametypeController.setNameResolver((playerId) => {
      // Check bot names first, then connected clients
      const botName = this.botNames.get(playerId);
      if (botName) return botName;
      for (const client of this.clients.values()) {
        if (client.playerId === playerId) return client.playerName;
      }
      return `Player ${playerId}`;
    });

    // Item rules come from the gametype — a round mode restores the map per
    // round instead of per item timer.
    const itemRules = this.gametypeController.getGametype().getItemSpawnRules();
    this.pickupSystem.setRespawnTime(itemRules.weaponRespawnTime);
    this.pickupSystem.setRespawnMode(itemRules.respawnMode ?? "timed");

    // Wire gametype self-damage config into projectile + weapon systems
    const matchConfig = this.gametypeController.getMatchState().getConfig();
    this.projectileSystem.selfDamageMultiplier = matchConfig.selfDamage;

    // Create transport
    // Allow extra connection slots for spectators beyond the player limit.
    // Player enforcement happens in handleJoinGame(), not at WS level.
    const maxSpectators = config.maxSpectators ?? 8;
    const transportConfig: TransportConfig = {
      port: config.port,
      maxClients: config.maxClients + maxSpectators,
      certPath: config.certPath,
      keyPath: config.keyPath,
    };

    this.transport = new WebSocketServerTransport(transportConfig, {
      onConnect: (conn) => this.handleConnect(conn),
      onDisconnect: (conn, reason) => this.handleDisconnect(conn, reason),
      onDatagram: (conn, data) => this.handleDatagram(conn, data),
      // One router for BOTH channels. The old separate handleReliable router was
      // an armed trap: unreachable over WebSocket (the WS transport delivers
      // everything via onDatagram), so a message wired only there died silently
      // — that's exactly how chat shipped broken (QA-7). A future WebTransport
      // reliable channel flows through the same complete router.
      onReliable: (conn, data) => this.handleDatagram(conn, data),
      onError: (conn, error) => this.handleError(conn, error),
    });

    debugLog("setup", () => `[GameServer] Created with ${this.simulation.getSubsystems().length} subsystems`);
    console.log(`[GameServer] Gametype: ${gt.name}`);
    // Anti-warp: init with expected client rate and server tick rate
    this.movementValidator = new MovementValidator(144, config.tickRate);

    // Snapshot broadcaster
    this.broadcaster = new SnapshotBroadcaster(this.simulation);
    // Lobby matches show spectators the match a few seconds late (anti-ghosting)
    const spectatorDelay = config.spectatorDelaySeconds ?? (config.matchAdmission ? SPECTATOR_DELAY_SECONDS : 0);
    this.broadcaster.setSpectatorDelay(Math.round(spectatorDelay * config.tickRate));
  }

  /** Register only a verified seat that actually occupies a started match. */
  private capturePlayingSeat(client: ClientInfo, connected = true): void {
    if (
      this.resultStartedAt === null ||
      this.finalResultReported ||
      client.isSpectator ||
      !client.playedSeatTokenHash ||
      !client.playedSeatId ||
      client.accountId === undefined
    )
      return;
    const match = this.gametypeController.getMatchState();
    const team = this.gametypeController.getGametype().teamBased ? match.getPlayerTeam(client.playerId) : "ffa";
    if (team !== "ffa" && team !== "udon" && team !== "soba") return;
    let seat = this.playedSeats.get(client.playedSeatId);
    if (!seat) {
      const joinedAtTick = Math.max(this.resultStartedAtTick, this.simulation.currentTick as number);
      seat = {
        seatId: client.playedSeatId,
        tokenHash: client.playedSeatTokenHash,
        accountId: client.accountId,
        playerId: client.playerId,
        playerName: client.playerName,
        team,
        teamsPlayed: [team],
        joinedAtTick,
        leftAtTick: null,
        disconnected: !connected,
        forfeited: false,
        lateJoin: joinedAtTick > this.resultStartedAtTick,
        participationInterrupted: false,
        ...(client.botReference === undefined ? {} : { botReference: client.botReference }),
      };
      this.playedSeats.set(seat.seatId, seat);
    }
    if (!seat.teamsPlayed.includes(team)) seat.teamsPlayed.push(team);
    seat.team = team;
    seat.disconnected = !connected;
    seat.leftAtTick = null;
  }

  /** Snapshot played identities independently of socket lifetime, before cleanup. */
  private reportFinalMatch(completionOverride?: MatchCompletion): void {
    const admission = this.matchAdmission?.manifest;
    if (
      !admission ||
      !this.config.singleMatch ||
      !this.config.matchGametype ||
      !this.config.onFinalResult ||
      this.finalResultReported ||
      this.resultStartedAt === null
    )
      return;
    const match = this.gametypeController.getMatchState();
    const completion = completionOverride ?? match.completion;
    if (completion !== "aborted" && !match.winner) return;
    for (const client of this.clients.values()) this.capturePlayingSeat(client);
    for (const client of this.suspended.clients()) this.capturePlayingSeat(client, false);
    const teamBased = this.gametypeController.getGametype().teamBased;
    const scores = [...this.playedSeats.values()].map((seat) =>
      teamBased
        ? (match.teamScores.get(seat.team as "udon" | "soba") ?? 0)
        : (match.resultScores.get(seat.playerId) ?? 0),
    );
    const teams = teamBased
      ? (["udon", "soba"] as const).map((id) => {
          const score = match.teamScores.get(id) ?? 0;
          return {
            id,
            score,
            placement:
              completion === "aborted"
                ? null
                : completion === "forfeit"
                  ? match.winner?.id === id
                    ? 1
                    : 2
                  : scorePlacement(score, [...match.teamScores.values()]),
          };
        })
      : [];
    const seats = [...this.playedSeats.values()].map(
      ({ playerId: _playerId, playerName: _playerName, accountId: _accountId, ...seat }, index) => ({
        ...seat,
        stats: match.getResultStats(_playerId),
        teamsPlayed: [...seat.teamsPlayed],
        placement:
          completion === "aborted"
            ? null
            : teamBased
              ? teams.find((team) => team.id === seat.team)!.placement
              : scorePlacement(scores[index], scores),
      }),
    );
    const tiedTop = teamBased
      ? teams.every((team) => team.placement === 1)
      : scores.filter((score) => score === Math.max(...scores)).length > 1;
    const participants = [...this.playedSeats.values()].map((seat, index) => ({
      tokenHash: seat.tokenHash,
      accountId: seat.accountId,
      score: scores[index],
      outcome:
        completion === "aborted"
          ? null
          : seats[index].placement === 1
            ? tiedTop
              ? ("draw" as const)
              : ("win" as const)
            : ("loss" as const),
    }));
    if (!participants.length || (completion !== "aborted" && participants.length < 2)) return;
    this.finalResultReported = true;
    try {
      this.config.onFinalResult({
        matchId: admission.matchId,
        gametype: this.config.matchGametype,
        map: this.config.mapName,
        endedAt: Date.now(),
        participants,
        details: {
          version: 2,
          ...(this.config.matchMapDigest ? { mapDigest: this.config.matchMapDigest } : {}),
          startedAt: this.resultStartedAt,
          startedAtTick: this.resultStartedAtTick,
          endedAtTick: this.simulation.currentTick as number,
          completion,
          teams,
          seats,
        },
      });
    } catch (error) {
      console.error("[GameServer] Could not deliver final result:", error);
    }
    this.reportFairPlay(admission.matchId);
  }

  /**
   * Send the lobby this match's fair-play counters, once, beside its result.
   * Folds in everyone still here, and freezes the ledger so a departure after
   * the report counts nothing twice.
   */
  private reportFairPlay(matchId: string): void {
    if (this.fairPlayReported || !this.config.onFairPlay || !this.config.matchGametype) return;
    for (const client of this.clients.values()) {
      if (client.isSpectator) continue;
      this.foldFairPlayConnection(client);
      this.foldFairPlayEntity(client);
    }
    for (const client of this.suspended.clients()) this.foldFairPlayEntity(client);
    this.fairPlayReported = true;
    const accounts = this.fairPlay.report();
    if (!accounts.length) return;
    try {
      this.config.onFairPlay({ matchId, gametype: this.config.matchGametype, endedAt: Date.now(), accounts });
    } catch (error) {
      console.error("[GameServer] Could not deliver fair-play report:", error);
    }
  }

  /** Fold a connection's Telemetry and warp strikes into the fair-play ledger before they go. */
  private foldFairPlayConnection(client: ClientInfo): void {
    if (this.fairPlayReported || client.isBot || typeof client.accountId !== "number") return;
    this.fairPlay.foldTelemetry(client.accountId, this.telemetry.get(client.playerId));
    this.fairPlay.noteStrikes(
      client.accountId,
      client.playerId as number,
      this.movementValidator.getStrikes(client.playerId),
    );
  }

  /** Fold an entity's accuracy and tripwire count into the fair-play ledger before it is forgotten. */
  private foldFairPlayEntity(client: ClientInfo): void {
    if (this.fairPlayReported || client.isBot || typeof client.accountId !== "number") return;
    this.fairPlay.foldEntity(
      client.accountId,
      this.weaponSystem.getAccuracy(client.entityId),
      this.physicsSystem.getTripwireHits(client.entityId as number),
    );
  }

  /** Reset all authoritative/transient warmup state before match-start respawns. */
  private resetWorldForMatch(state: import("@engine/server/core/WorldState").WorldState, tickNum: number): void {
    this.combatSystem.resetForMatch();
    this.weaponSystem.resetForMatch();
    this.physicsSystem.resetForMatch();
    this.projectileSystem.resetForMatch(state);
    this.droppedWeaponSystem.resetForMatch(state);
    // Round modes restore the map per ROUND, which is also where the
    // alternating-scarcity rule is applied.
    if (this.gametypeController.getMatchState().roundBased) {
      this.pickupSystem.resetForRound(tickNum);
    } else {
      this.pickupSystem.resetForMatch(tickNum);
    }

    this.knownProjectileIds.clear();
    this.pendingKillEvents = [];
    this.pendingAwards = [];
    console.log("[GameServer] Match start — reset warmup world state");
  }

  // ========================================================================
  // Setup
  // ========================================================================

  setCollisionWorld(collision: CollisionWorld): void {
    this.physicsSystem.setCollisionWorld(collision);
    this.projectileSystem.setCollisionWorld(collision);
    this.weaponSystem.setCollisionWorld(collision);
    this.droppedWeaponSystem.setCollisionWorld(collision);
    this.gametypeController.setCollisionWorld(collision);
    this.lagCompensation.setCollisionWorld(collision);
    debugLog("setup", () => `[GameServer] Collision world configured`);
  }

  /**
   * The map's solids for Havok: dropped weapons fly, tumble and lie as rigid
   * bodies, their pose replicated. Without them a drop is stepped as a small
   * box through the collision world and has no orientation.
   */
  setItemSolids(solids: ItemSolids | null): void {
    this.droppedWeaponSystem.setItemSolids(solids);
  }

  /** Note when a snapshot left, so the ack for it can be timed. */
  private markSnapshotSent(tick: number): void {
    this.snapshotSentAtMs.set(tick, performance.now());
    if (this.snapshotSentAtMs.size > GameServer.SENT_AT_HISTORY) {
      for (const key of this.snapshotSentAtMs.keys()) {
        if (this.snapshotSentAtMs.size <= GameServer.SENT_AT_HISTORY) break;
        this.snapshotSentAtMs.delete(key);
      }
    }
  }

  /**
   * Time an ack against the snapshot it acknowledges. That interval is the real
   * round trip of the game loop, measured entirely from the server's own clock —
   * no client-reported number, and nothing for a client to overstate about itself.
   *
   * An ack for a snapshot old enough to have been pruned is ignored rather than
   * recorded as an enormous ping.
   */
  private recordAckRoundTrip(client: ClientInfo, ackedTick: number): void {
    const sentAt = this.snapshotSentAtMs.get(ackedTick);
    if (sentAt === undefined) return;
    const rtt = performance.now() - sentAt;
    if (!Number.isFinite(rtt) || rtt < 0) return;
    client.ping = client.ping > 0 ? client.ping + (rtt - client.ping) * GameServer.PING_SMOOTHING : rtt;
  }

  setSpawnPoints(points: Vec3[], teamPoints?: ReadonlyMap<string, Vec3[]>): void {
    this.gametypeController.setSpawnPoints(points, teamPoints);
  }

  /**
   * Hand the raw BSP lumps to the gametype so it can read its own map
   * authoring — bombsites, flag stands, whatever a future mode needs.
   *
   * Call after `setCollisionWorld` and `setSpawnPoints`: the gametype sees all
   * three together and most modes ignore all of it.
   */
  setMapData(entities: readonly BspEntity[], models: readonly BspModel[] = []): void {
    this.locations = extractLocations(entities as never);
    this.gametypeController.setMapData(entities, models, this.config.mapName);
  }

  /**
   * Set weapon/armor/health pickup locations from the shared pickup table
   * (extractPickups — ids are authoritative and shared with the client).
   */
  setPickupItems(entries: PickupEntry[]): void {
    const gametype = this.gametypeController.getGametype();
    const excluded = new Set(gametype.getItemSpawnRules().excludeClassnames ?? []);
    const count = entries.filter((e) => excluded.has(e.classname) || !spawnsIn(e.modes, gametype.mapMode)).length;
    if (count > 0) debugLog("setup", () => `[GameServer] ${count} pickups excluded by gametype`);
    this.pickupSystem.setPickupItems(entries, excluded, gametype.mapMode);
  }

  /**
   * Set the map's trigger volumes (teleporters/jumppads) from the shared
   * TriggerTable (extractTriggerVolumes — same ids and evaluation as client
   * prediction). Applied to every player MovementProfile.
   */
  setTriggerVolumes(volumes: TriggerVolume[]): void {
    this.physicsSystem.setTriggerVolumes(volumes);
    debugLog("setup", () => `[GameServer] ${volumes.length} trigger volumes configured`);
  }

  /**
   * Set pickup respawn time (in seconds), typically called by gametype
   */
  setPickupRespawnTime(seconds: number): void {
    this.pickupSystem.setRespawnTime(seconds);
  }

  /**
   * Set PVS data for server-side network visibility culling.
   * When set, broadcastSnapshot() will filter entities per-client,
   * only sending entities that are in the client's potentially visible set.
   */
  setPVSData(data: ServerPVSData): void {
    const pvs = new ServerPVS(data);
    this.broadcaster.setPVS(pvs);
    debugLog("setup", () => `[GameServer] PVS configured: ${pvs.numClusters} clusters, enabled: ${pvs.enabled}`);
  }

  /** How many times a player's size this entity is: a campaign boss by its name, everyone else 1. */
  private campaignScaleOf(entityId: EntityId): number {
    if (this.campaignScales.size === 0) return 1;
    const bot = this.campaignBot((client) => client.entityId === entityId);
    return bot === null ? 1 : (this.campaignScales.get(bot) ?? 1);
  }

  /**
   * The name of the client `which` picks, when it is a bot: a campaign gives
   * its bots their rules by name, and a person with a bot's name gets none.
   */
  private campaignBot(which: (client: ClientInfo) => boolean): string | null {
    for (const client of this.clients.values()) {
      if (which(client)) return client.isBot ? client.playerName : null;
    }
    return null;
  }

  getGametypeController(): GametypeController {
    return this.gametypeController;
  }

  // ========================================================================
  // Bot Spawning
  // ========================================================================

  /**
   * Spawn a single bot at a spawn point.
   * Bots are server entities with physics and health but no input.
   */
  spawnBot(): EntityId | null {
    const state = this.simulation.getStateMut();
    const pid = createPlayerId(this.nextBotId++);
    const eid = state.generateEntityId();

    // Use the full player join flow (spawn point, weapon loadout, match registration)
    const spawnPoint = this.gametypeController.onPlayerJoin(pid, eid, state);
    if (!spawnPoint) {
      console.log(`[GameServer] Bot spawn rejected (spectator)`);
      return null;
    }

    // Create entity (same as a real player — full physics, health, etc.)
    const entity = createPlayerEntity(eid, pid, spawnPoint);
    entity.spawnTick = this.simulation.currentTick as number;
    state.addEntity(entity);

    // Track as bot for auto-ready
    this.gametypeController.registerBot(pid);

    // Assign a themed bot name
    const botName = getNextBotName(this.usedBotNames);
    this.botNames.set(pid, botName);
    this.usedBotNames.add(botName);

    console.log(
      `[GameServer] Bot "${botName}" (${pid}, entity ${eid}) spawned at (${spawnPoint.x.toFixed(1)}, ${spawnPoint.y.toFixed(1)}, ${spawnPoint.z.toFixed(1)})`,
    );
    return eid;
  }

  /**
   * Take a drop-in seat the lobby issued while the match runs. False when this
   * server admits nobody, the match is over, or the grants are refused.
   */
  admitSeat(grants: readonly unknown[]): boolean {
    if (!this.matchAdmission || this.gametypeController.getPhase() === MatchPhase.PostGame) return false;
    // A campaign match is its own players' alone
    if (this.config.campaign) return false;
    return this.matchAdmission.admit(grants);
  }

  /**
   * Spawn N bots at random spawn points.
   */
  spawnBots(count: number): EntityId[] {
    const spawned: EntityId[] = [];

    for (let i = 0; i < count; i++) {
      const eid = this.spawnBot();
      if (eid !== null) spawned.push(eid);
    }

    console.log(`[GameServer] Spawned ${spawned.length} bots`);
    return spawned;
  }

  getPhysicsSystem(): FPSMovementSubsystem {
    return this.physicsSystem;
  }

  // ========================================================================
  // Demo Recording
  // ========================================================================

  /**
   * Start recording the match to a .shagdemo file.
   */
  startRecording(): void {
    if (this.demoRecorder?.isRecording) {
      console.log("[GameServer] Already recording");
      return;
    }

    // A shared server class can implement more than one lobby mode (for example
    // Duel and FFA). The lobby's declared mode is the identity used by results;
    // fall back to the class name only for standalone/dev servers.
    const gametypeName =
      this.config.matchGametype ||
      this.gametypeController.getGametype()?.constructor?.name?.toLowerCase() ||
      "deathmatch";

    const training = this.config.trainingDemo;
    this.demoRecorder = new DemoRecorder({
      outputDir: process.env.SHAG_DEMO_DIR,
      map: this.config.mapName,
      gametype: gametypeName,
      ...(training
        ? {
            subdirectory: "training",
            fileName: `${this.config.mapName}_${training}`,
            // A training run is one trick, often a few seconds long.
            minDurationMs: 0,
          }
        : {}),
      matchId: this.matchAdmission?.manifest.matchId,
      private: this.config.privateMatch === true,
      ...(this.config.campaign ? { campaign: this.config.campaign } : {}),
      tickRate: this.timing.tickRate,
      // Record the EFFECTIVE cadence, never the requested one: at 125/60 the
      // server broadcasts every 2 ticks = 62.5Hz, and recording "60" made
      // nominal demo playback ~4.17% slow (QA-24). Rounded because the header
      // field is a uint8; playback itself is driven by recorded frame ticks
      // (WO-DP1), so the header rate is informational.
      snapshotRate: Math.round(this.timing.effectiveSnapshotRate),
    });

    // Add existing players to roster
    for (const client of this.clients.values()) {
      if (!client.isSpectator) {
        this.demoRecorder.addPlayer(
          String(client.playerId),
          client.playerName,
          "",
          client.playedSeatTokenHash ? (client.accountId ?? undefined) : undefined,
        );
      }
    }

    console.log(`[GameServer] 🔴 Demo recording started`);
  }

  /**
   * Stop recording and save the demo file.
   * Returns the filepath of the saved demo, or null if not recording.
   */
  async stopRecording(): Promise<string | null> {
    if (!this.demoRecorder?.isRecording) {
      console.log("[GameServer] Not recording");
      return null;
    }

    // The save compresses in the background while the match ticks on; a
    // server stopping meanwhile waits for it rather than exit mid-write.
    const save = this.saveRecording(this.demoRecorder);
    this.demoSave = save;
    void save.then(() => {
      if (this.demoSave === save) this.demoSave = null;
    });
    return save;
  }

  private async saveRecording(recorder: DemoRecorder): Promise<string | null> {
    try {
      const filepath = await recorder.stop();
      console.log(`[GameServer] 🟢 Demo saved: ${filepath}`);
      return filepath;
    } catch (err) {
      console.error("[GameServer] Failed to save demo:", err);
      return null;
    } finally {
      if (this.demoRecorder === recorder) this.demoRecorder = null;
    }
  }

  // ========================================================================
  // Lifecycle
  // ========================================================================

  /**
   * Actual bound port. Resolves the OS-assigned ephemeral port when the server
   * was constructed with `port: 0` (used by the protocol smoke tests to connect
   * a real client). Valid only after {@link start}.
   */
  getPort(): number {
    return this.transport.getPort();
  }

  /** Number of registered clients (spectators + players). Used by smoke tests. */
  getClientCount(): number {
    return this.clients.size;
  }

  async start(): Promise<void> {
    if (this.running) return;

    this.simulation.initialize();
    await this.transport.start();

    this.running = true;
    const now = performance.now();
    this.nextTickAt = now + 1000 / this.config.tickRate;
    this.diagLastLog = now;
    this.diagTickCount = 0;
    this.diagMaxTickMs = 0;
    this.scheduleNextTick();

    debugLog("setup", () => `[GameServer] Tick loop started at ${this.config.tickRate}Hz`);

    // A lobby-spawned server whose player never arrives (the client gave up
    // waiting for it, or the browser closed) would otherwise run forever:
    // empty-server shutdown only counts once someone has joined.
    if (this.config.shutdownOnEmpty) {
      this.noShowTimer = setTimeout(() => {
        this.noShowTimer = null;
        if (this.hasHadClients) return;
        console.log("[GameServer] Auto-shutdown: nobody joined");
        void this.stop().then(() => process.exit(0));
      }, NO_SHOW_SHUTDOWN_MS);
      this.noPlayersTimer = setInterval(() => this.checkNoPlayers(Date.now()), 5000);
    }
  }

  /**
   * Lobby-spawned servers close once humans have only been watching for
   * `NO_PLAYERS_SHUTDOWN_MS`. The empty-server countdown counts a spectator as
   * a human, so a player who spectated out of a bot match kept the server alive
   * indefinitely, its warmup frozen for want of an opponent. A finished match
   * already has its own post-game lifecycle and is left alone.
   */
  private checkNoPlayers(nowMs: number): void {
    if (!this.config.shutdownOnEmpty || !this.running || !this.hasHadClients) return;
    const playing =
      [...this.clients.values()].some((c) => !c.isSpectator && !c.isBot) ||
      this.suspended.clients().some((c) => !c.isBot);
    const loading = [...this.clients.values()].some(
      (client) => !client.isBot && client.isSpectator && (client.initialLoadUntilMs ?? 0) > nowMs,
    );
    if (
      loading ||
      playing ||
      this.humanPlayedAtMs === null ||
      this.gametypeController.getPhase() === MatchPhase.PostGame
    ) {
      this.humanPlayedAtMs = nowMs;
      return;
    }
    if (nowMs - this.humanPlayedAtMs < NO_PLAYERS_SHUTDOWN_MS) return;
    console.log("[GameServer] Auto-shutdown: nobody has been playing, only watching");
    const notice = MessageCodec.encodeServerMessage("Nobody is playing, so this match is closing.", "info");
    for (const client of this.clients.values()) if (!client.isBot) client.connection.sendReliable(notice);
    if (this.noPlayersTimer) clearInterval(this.noPlayersTimer);
    this.noPlayersTimer = null;
    void this.stop().then(() => process.exit(0));
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    // A graceful stop has no invented winner. Crash delivery/recovery is separate work.
    this.reportFinalMatch("aborted");

    if (this.noShowTimer) {
      clearTimeout(this.noShowTimer);
      this.noShowTimer = null;
    }
    if (this.noPlayersTimer) {
      clearInterval(this.noPlayersTimer);
      this.noPlayersTimer = null;
    }
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }

    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }

    await this.transport.stop();
    this.running = false;
    this.simulation.cleanup();
    this.playedSeats.clear();
    this.suspended.clear();

    // A save already under way finishes before the process may exit.
    if (this.demoSave) await this.demoSave;

    // Finalize demo recording if active
    if (this.demoRecorder?.isRecording) {
      try {
        const filepath = await this.demoRecorder.stop();
        console.log(`[GameServer] Demo saved: ${filepath}`);
      } catch (err) {
        console.error(`[GameServer] Failed to save demo:`, err);
      }
      this.demoRecorder = null;
    }

    console.log(`[GameServer] Stopped`);
  }

  // ========================================================================
  // Tick Loop
  // ========================================================================

  /**
   * Schedule the next tick against an absolute wall-clock deadline (nextTickAt),
   * so the simulation tracks real time regardless of setTimeout jitter or tick
   * work duration.
   *
   * (Previously this measured `elapsed = now - lastTickTime` AFTER tick() ran,
   * where lastTickTime was the current tick's start — so `elapsed` was the tick
   * work time (~1ms), and the drift compensation scheduled ~16ms start-to-start
   * at 125Hz, running the whole server at ~62.5Hz / half real-time.)
   */
  private scheduleNextTick(): void {
    if (!this.running) return;

    const tickMs = 1000 / this.config.tickRate;
    const delay = Math.max(0, this.nextTickAt - performance.now());

    this.tickTimer = setTimeout(() => {
      if (!this.running) return;

      try {
        // Run every tick whose deadline has passed (catch up after jitter/stalls),
        // capped to avoid a spiral of death if the event loop fell far behind.
        const MAX_CATCHUP = 5;
        let ran = 0;
        // A paused match runs no ticks; the deadline moves along with the
        // clock, so play resumes without a burst of catch-up ticks
        if (this.pause.paused) {
          this.updatePause();
          this.nextTickAt = performance.now() + tickMs;
        }
        while (!this.pause.paused && performance.now() >= this.nextTickAt && ran < MAX_CATCHUP) {
          const t0 = performance.now();
          this.tick();
          this.diagMaxTickMs = Math.max(this.diagMaxTickMs, performance.now() - t0);
          this.diagTickCount++;
          this.nextTickAt += tickMs;
          ran++;
        }

        // If still behind after the catch-up cap, we hit a real stall — resync the
        // deadline to now (drop the lost game time) rather than spiral.
        if (performance.now() - this.nextTickAt > tickMs) {
          this.nextTickAt = performance.now() + tickMs;
        }

        this.logTickRateDiagnostic();
        // A held seat's time does not run while the match stands still, and a
        // paused client has nothing to send
        if (!this.pause.paused) {
          this.checkClientSilence();
          this.expireSuspendedSessions();
        }
      } catch (err) {
        // Anything thrown here would otherwise take the timer with it: no next
        // tick is ever scheduled, so the server stops simulating while its
        // sockets stay open — players hang in a world frozen where it stood,
        // with nothing further logged. Say what happened and keep ticking.
        log.errorRateLimited("GameServer", "Tick failed, the loop continues:", err);
        // A tick that threw never advanced its deadline, which is still in the
        // past, so the next callback would run at once and retry it: back to back
        // at setTimeout(0) speed for as long as the fault lasts. Skip to the next
        // deadline instead, so a persistent fault costs ticks, not a core.
        if (this.nextTickAt <= performance.now()) this.nextTickAt = performance.now() + tickMs;
      } finally {
        this.scheduleNextTick();
      }
    }, delay);
  }

  /**
   * Release seats whose owner never came back. Only now does the drop become a
   * real departure: the entity leaves the world, the gametype is told, and the
   * challengers queue may promote someone into the slot.
   */
  private expireSuspendedSessions(): void {
    for (const client of this.suspended.expired(Date.now())) {
      console.log(
        `[GameServer] Player ${client.playerId} "${client.playerName}" did not return within ${(this.suspended.graceMs / 1000).toFixed(0)}s`,
      );
      this.clients.set(client.id, client);
      this.capturePlayingSeat(client, false);
      // A started head-to-head game is forfeited only after grace, with its
      // original opponent still playing. Simultaneous departures award nobody.
      if (
        !this.finalResultReported &&
        this.config.singleMatch &&
        this.matchAdmission &&
        (this.config.matchGametype === "duel" || this.config.matchGametype === "amphi") &&
        this.resultStartedAt !== null &&
        this.playedSeats.size === 2 &&
        this.gametypeController.getPhase() !== MatchPhase.PostGame
      ) {
        const loser = client.playedSeatId ? this.playedSeats.get(client.playedSeatId) : undefined;
        const opponent = [...this.clients.values()].find(
          (other) =>
            other !== client && !other.isSpectator && other.playedSeatId && this.playedSeats.has(other.playedSeatId),
        );
        const winner = opponent?.playedSeatId ? this.playedSeats.get(opponent.playedSeatId) : undefined;
        if (
          loser &&
          winner &&
          !loser.lateJoin &&
          !winner.lateJoin &&
          loser.teamsPlayed.length === 1 &&
          winner.teamsPlayed.length === 1 &&
          loser.team !== winner.team
        ) {
          loser.forfeited = true;
          const match = this.gametypeController.getMatchState();
          match.forfeit({ kind: "team", id: winner.team, name: match.getTeamName(winner.team as "udon" | "soba") });
        }
      }
      this.handleDisconnect(client.connection, "did not resume", false);
    }
  }

  /**
   * Name a playing client whose messages have stopped arriving while its
   * connection stays open, and say when it is heard from again. Spectators are
   * left out: a client that has just connected sends nothing while it builds the map.
   */
  private checkClientSilence(): void {
    const now = Date.now();
    if (now - this.silenceCheckedAt < 500) return;
    this.silenceCheckedAt = now;

    // Only a client with a live connection has traffic to miss.
    const connections = [...this.clients.values()]
      .filter((client) => !client.isSpectator)
      .map((client) => client.connection)
      .filter((conn) => conn !== undefined);
    const { stalled, resumed } = this.silenceMonitor.check(connections, now);
    const describe = (id: string) => {
      const client = this.clients.get(id);
      if (!client) return id;
      return `player ${client.playerId} "${client.playerName}"${client.isBot ? " (bot)" : ""} on ${id}`;
    };
    for (const { id, silentMs } of stalled) {
      console.warn(
        `[GameServer] No messages from ${describe(id)} for ${(silentMs / 1000).toFixed(1)}s: its inputs and acks are not arriving, though its connection is open`,
      );
    }
    for (const { id, silentMs } of resumed) {
      console.warn(`[GameServer] Messages from ${describe(id)} resumed after ${(silentMs / 1000).toFixed(1)}s`);
    }
  }

  /**
   * Measure the wall-clock tick rate every ~5s. It prints on its own only when the server fell
   * behind (under 95% of the target rate, or one tick's work took longer than two ticks), so a timing
   * regression still shows; an on-target line every 5s is `SHAG_DEBUG=tickrate`.
   */
  private logTickRateDiagnostic(): void {
    const now = performance.now();
    const elapsed = now - this.diagLastLog;
    if (elapsed < 5000) return;
    const hz = (this.diagTickCount * 1000) / elapsed;
    const line = () =>
      `[GameServer] tickrate: ${hz.toFixed(1)}Hz actual (target ${this.config.tickRate}Hz), ` +
      `${this.diagTickCount} ticks / ${(elapsed / 1000).toFixed(1)}s, maxTickWork ${this.diagMaxTickMs.toFixed(1)}ms`;
    if (isBehind(hz, this.config.tickRate, this.diagMaxTickMs)) console.warn(`${line()} (behind)`);
    else debugLog("tickrate", line);
    if (debugEnabled("telemetry")) this.logClientTelemetry();
    this.diagLastLog = now;
    this.diagTickCount = 0;
    this.diagMaxTickMs = 0;
  }

  /**
   * Emit one structured [Telemetry] line per playing client (~every 5s, on the
   * tick-rate diagnostic cadence, with `SHAG_DEBUG=telemetry`): uplink jitter/loss, the view-angular-speed
   * aim-flick signal, and the anti-warp strike count composed from
   * MovementValidator. Shape is stable for a future admin view / WO-13 to parse.
   */
  private logClientTelemetry(): void {
    for (const client of this.clients.values()) {
      if (client.isSpectator) continue;
      const m = this.telemetry.get(client.playerId);
      if (!m || m.inputs === 0) continue;
      const strikes = this.movementValidator.getStrikes(client.playerId);
      // Accuracy (WO-AC1) lives in WeaponSystem (keyed by entity); compose here.
      // Min-sample gated — small samples are noise (see ANTICHEAT_FEATURES.md §0.3).
      const acc = this.weaponSystem.getAccuracy(client.entityId);
      const accStr = acc.shots >= 30 ? `${((acc.hits / acc.shots) * 100).toFixed(1)}%` : "n/a";
      const hsStr = acc.hits >= 10 ? `${((acc.headshots / acc.hits) * 100).toFixed(1)}%` : "n/a";
      // Impossible-input counters: near-zero for honest clients. rejected/
      // clamped from the sanitizer (Telemetry), tripwire from the physics subsystem.
      const tripwire = this.physicsSystem.getTripwireHits(client.entityId as number);
      console.log(
        `[Telemetry] player=${client.playerId} inputs=${m.inputs} loss=${(m.inputLoss * 100).toFixed(1)}% ` +
          `jitter=${m.jitterMs.toFixed(1)}ms viewSpeed=${m.viewSpeedDps.toFixed(0)}dps ` +
          `peakFlick=${m.peakViewSpeedDps.toFixed(0)}dps flickHist=${m.flickHistogram.join(",")} ` +
          `warpStrikes=${strikes} ` +
          `acc=${accStr} hs=${hsStr} shots=${acc.shots} ` +
          `rejected=${m.rejectedCmds} clamped=${m.clampedCmds} backtrack=${m.backtrackCmds} tripwire=${tripwire} ` +
          `assisted=${(m.assistedShare * 100).toFixed(0)}% assistSwitches=${m.assistedSwitches}`,
      );
    }
  }

  private tick(): void {
    const dt = 1 / this.config.tickRate;

    // 0. Reset anti-warp per-tick counters
    this.movementValidator.onTick();

    // 0.7. Post-game input freeze — zero movement/actions (keep look) while the
    // scoreboard screen is up, so the fight visibly ends when the match does.
    this.gametypeController.applyPostGameInputFreeze(this.simulation.getStateMut());

    // 0.8. Refresh per-client latency so this tick's shots rewind by the right
    // amount. Cheap: one map read per connected client.
    for (const client of this.clients.values()) this.lagCompensation.updateClientLatency(client.playerId, client.ping);

    // 1. Run simulation (physics, weapons, combat)
    this.simulation.tick();

    // 1.5. Record where the bodies and movers ended this tick. Shots arriving on
    // later ticks rewind into this history. Recorded after the tick so history
    // holds settled positions, and never includes the tick being fired on.
    this.lagCompensation.recordPositions(this.simulation.getState());

    // 2. Forward weapon & projectile damage → combat system
    for (const dmg of this.weaponSystem.getPendingDamage()) {
      this.combatSystem.queueDamage(dmg);
    }
    for (const dmg of this.projectileSystem.getPendingDamage()) {
      this.combatSystem.queueDamage(dmg);
    }

    // 2b. Accumulate kills (snapshots only send every N ticks, so we must not overwrite)
    const recentKills = this.combatSystem.getRecentKills();
    if (recentKills.length > 0) {
      this.pendingKillEvents.push(...recentKills);
    }

    // 3. Run gametype controller post-tick (kills, respawns, match state)
    const state = this.simulation.getStateMut();
    this.gametypeController.postTick(state, dt, this.simulation.currentTick);

    // 3a. Accumulate awards from AwardTracker
    const awards = this.gametypeController.drainAwards();
    if (awards.length > 0) {
      this.pendingAwards.push(...awards);
    }

    // 3b. Auto-record on match phase transition (skip warmup)
    const currentPhase = this.gametypeController.getPhase();
    if (currentPhase !== this._lastMatchPhase) {
      // Match started → begin recording
      if (currentPhase === MatchPhase.Active) {
        if (this.resultStartedAt === null && this.config.singleMatch && this.matchAdmission) {
          this.resultStartedAt = Date.now();
          this.resultStartedAtTick = this.simulation.currentTick as number;
          for (const client of this.clients.values()) this.capturePlayingSeat(client);
          for (const client of this.suspended.clients()) this.capturePlayingSeat(client, false);
        }
        if (!this.demoRecorder?.isRecording) this.startRecording();
      }
      // Match ended → stop recording
      if (currentPhase === MatchPhase.PostGame && this.demoRecorder?.isRecording) {
        background(this.stopRecording(), "GameServer");
      }
      if (currentPhase === MatchPhase.PostGame) this.reportFinalMatch();
      // Single-match mode: remember when post-game began (drives bot kick +
      // grace close below). Reset if the phase ever leaves PostGame.
      this._postGameEnterTick = currentPhase === MatchPhase.PostGame ? (this.simulation.currentTick as number) : null;
      this._postGameBotsKicked = false;
      if (currentPhase === MatchPhase.Warmup) this.pause.reset();
      this._lastMatchPhase = currentPhase;
    }

    // 3c. Single-match post-game lifecycle: bots leave at +10s (they never
    // hold a server open); any stragglers are closed out at +120s so the
    // process ALWAYS exits (shutdownOnEmpty reaps it once empty).
    if (this.config.singleMatch && this._postGameEnterTick !== null) {
      const ticksInPostGame = (this.simulation.currentTick as number) - this._postGameEnterTick;
      if (!this._postGameBotsKicked && ticksInPostGame >= this.timing.postGameBotKickTicks) {
        this._postGameBotsKicked = true;
        for (const client of this.clients.values()) {
          if (client.isBot) {
            console.log(`[GameServer] Post-game: releasing bot ${client.playerName}`);
            client.connection.close("match over");
          }
        }
      }
      if (ticksInPostGame === this.timing.postGameGraceTicks) {
        console.log(`[GameServer] Post-game grace elapsed — closing remaining connections`);
        for (const client of this.clients.values()) {
          client.connection.close("match over — returning to lobby");
        }
      }
    }

    // 4. Broadcast snapshot to clients (throttled to snapshot rate)
    this.snapshotTickCounter++;
    if (this.snapshotTickCounter >= this.ticksPerSnapshot) {
      this.snapshotTickCounter = 0;

      const recording = !!this.demoRecorder?.isRecording;
      if (this.clients.size > 0 || recording) {
        // Build the snapshot ONCE and share it between broadcast + recording.
        // buildSnapshot() drains one-shot events (weapon_fire, projectile_*,
        // damage, death, …) from the subsystems as a side effect. The old code
        // built it twice — the broadcaster's build drained those events, so the
        // recorder's second build only captured persistent state (combat/weapon/
        // match), and demos never contained any shooting/impact events.
        const snapshotCtx = this.getSnapshotContext();
        const gameState = buildSnapshot(snapshotCtx);
        // Per-player orders, collected once and delivered only to the addressed
        // client. Empty for every gametype that does not opt in.
        const directives = this.gametypeController.collectAgentDirectives(
          this.simulation.getStateMut(),
          gameState.tick,
        );
        this.broadcaster.broadcast(this.clients, gameState, directives);
        this.markSnapshotSent(gameState.tick);
        this.lastBroadcastTick = gameState.tick;
        if (recording) {
          this.demoRecorder?.recordFrame(gameState);
        }
      }
    }
  }

  // ========================================================================
  // Client Handlers
  // ========================================================================

  /** Human clients connected, spectators included. Drives the ready gate. */
  private refreshHumanClientCount(): void {
    let humans = 0;
    for (const client of this.clients.values()) {
      if (!client.isBot) humans++;
    }
    this.gametypeController.setHumanClientCount(humans);
  }

  private handleConnect(conn: ClientConnection): void {
    // A connection may be a player arriving, so an empty server waits for it to
    // join. It only waits: if the connection never joins, the countdown still
    // ends the server.
    if (this.shutdownTimer) {
      this.armEmptyShutdown(HANDSHAKE_GRACE_MS);
      console.log("[GameServer] Shutdown deferred — a client is connecting");
    }
    debugLog("setup", () => `[GameServer] WebSocket connected: ${conn.id}`);
    // Each open connection takes one of maxClients; one that never joins (a
    // stalled client, or someone holding sockets open) gives its place back
    const joinDeadline = setTimeout(() => {
      if (!this.running || this.clients.has(conn.id)) return;
      debugLog("setup", () => `[GameServer] ${conn.id} did not join in time`);
      conn.close("join timeout");
    }, HANDSHAKE_GRACE_MS);
    joinDeadline.unref?.();
  }

  /** A human playing, spectating, or holding a seat to resume into. */
  private hasHumanPresent(): boolean {
    return [...this.clients.values(), ...this.suspended.clients()].some((c) => !c.isBot);
  }

  /**
   * Start (or restart) the empty-server countdown of a lobby-spawned server.
   * One countdown at a time. Connections that have not joined do not count when
   * it ends; held seats do, because a player mid-resume needs the server.
   */
  private armEmptyShutdown(delayMs = EMPTY_SHUTDOWN_MS): void {
    if (!this.config.shutdownOnEmpty || !this.hasHadClients || this.hasHumanPresent()) return;
    if (this.shutdownTimer) clearTimeout(this.shutdownTimer);
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      if (this.hasHumanPresent()) return;
      console.log("[GameServer] Auto-shutdown: no human clients remaining");
      void this.stop().then(() => process.exit(0));
    }, delayMs);
  }

  /** @param holdSeat False once the grace has passed: the drop is now a departure. */
  private handleDisconnect(conn: ClientConnection, reason: string, holdSeat = true): void {
    const client = this.clients.get(conn.id);
    if (!client) return;

    if (client.preGameAdmissionGrant) {
      this.matchAdmission?.releaseUnplayed(client.preGameAdmissionGrant);
      client.preGameAdmissionGrant = undefined;
    }

    // A playing human's seat is held rather than cleared: most drops are a
    // stalled link the client reopens within seconds, and clearing it would cost
    // them their entity, score and slot for a hiccup. The entity stays in the
    // world, standing still, until they resume or the grace runs out. Bots have
    // nothing to come back to, and a spectator holds nothing worth keeping.
    // Once the match is over the server closes connections on purpose and players
    // go back to the lobby. Holding seats then would keep a finished server alive
    // and delay the demo it owes them.
    const matchOver = this.gametypeController.getPhase() === MatchPhase.PostGame;
    const seatHeld = holdSeat && !matchOver && !client.isSpectator && !client.isBot;
    this.capturePlayingSeat(client, false);
    const playedSeat = client.playedSeatId ? this.playedSeats.get(client.playedSeatId) : undefined;
    if (playedSeat && !this.finalResultReported) {
      playedSeat.disconnected = true;
      if (!seatHeld) {
        playedSeat.leftAtTick = this.simulation.currentTick as number;
        if (!playedSeat.forfeited) playedSeat.participationInterrupted = true;
      }
    }

    if (seatHeld) {
      // The player is not gone, only unreachable: the entity stays in the world
      // and the gametype keeps their score and slot until they resume or the
      // grace runs out. Only what belongs to the dead connection is released.
      this.suspended.suspend(client, Date.now());
      this.foldFairPlayConnection(client);
      this.movementValidator.removeClient(client.playerId);
      this.telemetry.remove(client.playerId);
      this.timeoutForDrop(client);
      console.log(
        `[GameServer] Player ${client.playerId} "${client.playerName}" dropped (${reason}) — seat held for ${(this.suspended.graceMs / 1000).toFixed(0)}s`,
      );
    } else if (!client.isSpectator) {
      this.foldFairPlayConnection(client);
      this.foldFairPlayEntity(client);
      // Remove player entity
      const state = this.simulation.getStateMut();
      state.removeEntity(client.entityId);

      // Notify gametype
      this.gametypeController.onPlayerDisconnect(client.playerId, client.entityId);
      this.weaponSystem.forget(client.entityId);

      // Remove from anti-warp tracker
      this.movementValidator.forgetClient(client.playerId);
      this.lagCompensation.forgetClient(client.playerId);
      this.telemetry.remove(client.playerId);
    } else {
      // Spectating preserves session state; a real disconnect must release it.
      this.foldFairPlayConnection(client);
      this.gametypeController.onPlayerDisconnect(client.playerId);
      this.movementValidator.forgetClient(client.playerId);
      this.lagCompensation.forgetClient(client.playerId);
    }

    this.clients.delete(conn.id);
    this.refreshHumanClientCount();

    // Remove from challengers queue if queued
    this.removeFromQueue(conn.id);

    console.log(
      `[GameServer] Player ${client.playerId} disconnected (${client.isSpectator ? "spectator" : "player"}): ${reason} (${this.clients.size}/${this.config.maxClients})`,
    );

    // If a playing client disconnected, try to promote from queue. A held seat is
    // not free: giving it away would leave its owner nothing to resume into.
    if (!client.isSpectator && !seatHeld) {
      this.processQueue();
    }

    // Count remaining human (non-bot) players. Bots left alone must not keep a
    // match — or its demo recording — alive, which was flooding the demo archive
    // with 10-minute bot-only recordings.
    // Held seats are deliberately NOT counted here. Recording a demo is "play,
    // then leave": the file is owed as soon as the last player's connection goes,
    // rather than a grace period later. Auto-shutdown below does count them — a
    // server whose player is mid-resume must still be there to come back to.
    const humansPlaying = [...this.clients.values()].some((c) => !c.isSpectator && !c.isBot);

    // Save-on-leave: finalize any active demo recording as soon as the last
    // HUMAN playing client leaves, instead of waiting for the match to formally
    // end (frag/time limit). Makes recording a demo as easy as "play, then leave".
    if (!client.isSpectator && this.demoRecorder?.isRecording && !humansPlaying) {
      console.log("[GameServer] Last human left — finalizing demo recording");
      this.stopRecording().catch((err) => console.error("[GameServer] Save-on-leave failed:", err));
    }

    // Auto-shutdown (lobby-spawned mode) when no humans remain — even if bots are
    // still connected — so a lone/bot-only match tears down instead of idling.
    if (this.config.shutdownOnEmpty && this.hasHadClients && !this.hasHumanPresent()) {
      console.log("[GameServer] No human clients remaining — shutting down in 5 seconds...");
      this.armEmptyShutdown();
    }
  }

  /**
   * Process the challengers queue — promote the next spectator to player.
   * Called when a playing client disconnects and a slot opens.
   */
  private processQueue(): void {
    while (this.challengersQueue.length > 0) {
      const nextConnId = this.challengersQueue.shift()!;
      const nextClient = this.clients.get(nextConnId);
      if (!nextClient?.isSpectator) continue; // disconnected or already playing

      // Find the connection object
      const nextConn = nextClient.connection;
      console.log(`[GameServer] Promoting queued player ${nextClient.playerId} (${nextClient.playerName}) from queue`);

      // Auto-join them (same flow as handleJoinGame), bypassing the
      // client-initiated team-switch gate for server queue promotion.
      this.handleJoinGame(nextConn, undefined, true);

      // Notify them
      const msg = "You have been promoted from the challengers queue!";
      const data = MessageCodec.encodeServerMessage(msg, "info");
      nextConn.sendDatagram(data);
      return; // Only promote one at a time
    }
  }

  /**
   * Remove a connection from the challengers queue.
   */
  private removeFromQueue(connId: string): void {
    const idx = this.challengersQueue.indexOf(connId);
    if (idx !== -1) {
      this.challengersQueue.splice(idx, 1);
    }
  }

  // Debug counters for message type tracking
  private msgCounts = { input: 0, ack: 0, join: 0, ready: 0, joinGame: 0, spectate: 0, other: 0, error: 0 };

  private handleDatagram(conn: ClientConnection, data: Uint8Array): void {
    if (data.length === 0) return;

    try {
      const msgType = MessageCodec.peekMessageType(data);

      // Handle Join message (initial connect — registers as spectator)
      if (msgType === MessageType.Join) {
        this.msgCounts.join++;
        this.handleJoin(conn, data);
        return;
      }

      // A client whose connection dropped claims the seat still held for it.
      if (msgType === MessageType.Resume) {
        this.msgCounts.join++;
        this.handleResume(conn, data);
        return;
      }

      // Handle Ready message
      if (msgType === MessageType.Ready) {
        this.msgCounts.ready++;
        this.handleReady(conn);
        return;
      }

      // Handle JoinGame message (spectator → player)
      if (msgType === MessageType.JoinGame) {
        this.msgCounts.joinGame++;
        const { teamId, manualPick, admissionTicket } = MessageCodec.decodeJoinGame(data);
        this.handleJoinGame(conn, teamId, false, manualPick, admissionTicket);
        return;
      }

      // Handle Spectate message (player → spectator)
      if (msgType === MessageType.Spectate) {
        this.msgCounts.spectate++;
        this.handleSpectate(conn);
        return;
      }

      // Handle RequestSpawn message (dead player requests respawn)
      if (msgType === MessageType.RequestSpawn) {
        this.handleRequestSpawn(conn);
        return;
      }

      // In-game chat. This is the ONE router for both channels (onDatagram and
      // onReliable both land here) — the old separate handleReliable router was
      // where chat silently died over WS, and it has been removed (QA-7).
      if (msgType === MessageType.Chat) {
        this.handleChat(conn, data);
        return;
      }

      if (msgType === MessageType.SetLoadout) {
        this.handleSetLoadout(conn, data);
        return;
      }

      if (msgType === MessageType.CallPause) {
        this.handleCallPause(conn, MessageCodec.decodeCallPause(data).timeout);
        return;
      }

      if (msgType === MessageType.ClientPrefs) {
        const client = this.clients.get(conn.id);
        if (client) client.autoSwitch = MessageCodec.decodeClientPrefs(data).autoSwitch;
        return;
      }

      const client = this.clients.get(conn.id);
      if (!client) return;

      if (msgType === MessageType.Input) {
        this.msgCounts.input++;
        this.handleInput(client, data);
      } else if (msgType === MessageType.Ack) {
        this.msgCounts.ack++;
        const { tick } = MessageCodec.decodeAck(data);
        this.recordAckRoundTrip(client, tick);
        const acked = nextAckedTick(client.lastAckedTick, tick, Number(this.simulation.currentTick));
        if (acked !== client.lastAckedTick) client.lastAckAtMs = performance.now();
        client.lastAckedTick = acked;
      } else if (msgType === MessageType.Ping) {
        // ClockSync: reply with Pong containing client's send time + server time.
        // An honest client pings at most every 100 ms (a sync burst), then every
        // 30 s; anything faster is a flood that would make us send a pong for each.
        const now = performance.now();
        if (rateLimited(client.lastPingReplyMs, now, GameServer.PING_MIN_GAP_MS)) return;
        client.lastPingReplyMs = now;
        const { clientSendTime } = MessageCodec.decodePing(data);
        const pong = MessageCodec.encodePong(clientSendTime, Date.now());
        client.connection.sendDatagram(pong);
      } else {
        this.msgCounts.other++;
      }
    } catch (err) {
      this.msgCounts.error++;
      // Log first 5 errors then every 100th
      if (this.msgCounts.error <= 5 || this.msgCounts.error % 100 === 0) {
        console.error(
          `[GameServer] Datagram error #${this.msgCounts.error}: ${err}, data[0]=0x${data[0]?.toString(16)}, len=${data.length}`,
        );
      }
    }
  }

  /**
   * A player chose a spawn kit.
   *
   * Server-authoritative in both directions: unknown weapon names are rejected
   * rather than defaulted, and the gametype decides when the choice takes
   * effect at the next spawn without changing the live inventory.
   */
  private handleSetLoadout(conn: ClientConnection, data: Uint8Array): void {
    const client = this.clients.get(conn.id);
    if (!client) return;

    const { primary, secondary } = MessageCodec.decodeSetLoadout(data);
    const choice = parseLoadout(primary, secondary);
    if (!choice) {
      log.warnRateLimited(
        "GameServer:client",
        `Player ${client.playerId} sent an unknown loadout: ${String(primary).slice(0, 32)}/${String(secondary).slice(0, 32)}`,
      );
      return;
    }

    const gametype = this.gametypeController.getGametype();
    if (!gametype.setPlayerLoadout(client.playerId, choice)) return;
    const described = describeLoadout(choice);
    if (described === client.loggedLoadout) return;
    client.loggedLoadout = described;
    const when = gametype.getMatchConfig().loadouts === "respawn" ? "next spawn" : "next round";
    console.log(`[GameServer] Player ${client.playerId} loadout → ${described} (from ${when})`);
  }

  /**
   * In-game chat. Server-authoritative: sanitize, rate
   * limit, then queue for the next snapshot as a one-shot `chat` event —
   * which also lands in demo recordings for free (post-D16 the recorder gets
   * the same snapshot instance as the broadcaster).
   */
  /** The place name nearest a player, or null. */
  private locationOf(entityId: EntityId): string | null {
    const position = this.simulation.getState().getEntity(entityId)?.transform?.position;
    return position ? locationName(this.locations, position) : null;
  }

  private handleChat(conn: ClientConnection, data: Uint8Array): void {
    const client = this.clients.get(conn.id);
    if (!client) return;

    // Sanitize: strip control chars/newlines, collapse whitespace, cap length.
    const raw = MessageCodec.decodeChat(data).text.trim();
    const teamOnly = /^\/say_team(?:\s|$)/i.test(raw);
    const text = cleanClientText(teamOnly ? raw.replace(/^\/say_team\s*/i, "") : raw, GameServer.CHAT_MAX_LENGTH);
    if (!text) return;

    const team = client.isSpectator
      ? "spectator"
      : (this.gametypeController.getMatchState().getPlayerTeam(client.playerId) ?? "");

    // Rate limit (log-only drop, consistent with authority conventions):
    // min interval between messages + burst cap over a sliding window.
    const now = performance.now();
    if (rateLimited(client.lastChatMs, now, GameServer.CHAT_MIN_INTERVAL_MS)) return;
    const stamps = (client.chatStamps ?? []).filter((t) => now - t < GameServer.CHAT_BURST_WINDOW_MS);
    if (stamps.length >= GameServer.CHAT_BURST_MAX) {
      console.log(`[Chat] rate-limited ${client.playerName} (burst)`);
      return;
    }
    stamps.push(now);
    client.chatStamps = stamps;
    client.lastChatMs = now;
    // A lobby match's chat is for its seats: a watcher without a ticket has no
    // account, so nothing could mute or ban what it says
    if (this.matchAdmission && client.accountId === undefined) {
      conn.sendReliable(MessageCodec.encodeServerMessage("Only the match's players can chat here.", "error"));
      return;
    }

    // Invalid team-chat attempts share the chat budget too, bounding notice spam.
    if (teamOnly && (!this.gametypeController.getGametype().teamBased || (team !== "udon" && team !== "soba"))) {
      conn.sendReliable(MessageCodec.encodeServerMessage("Team chat is only available to players on a team.", "info"));
      return;
    }

    // %L: where the sender is, by the map's place names (Warsow team chat).
    const located = text.includes("%L") ? text.split("%L").join(this.locationOf(client.entityId) ?? "") : text;
    const filteredText = filterChatText(located, GameServer.CHAT_MAX_LENGTH);
    if (teamOnly) this.gametypeController.getGametype().onTeamChat(client.entityId as number, team, filteredText);
    debugLog("chat", () => `[Chat] ${client.playerName}${teamOnly ? " (team)" : ""}: ${filteredText}`);
    this.pendingChatEvents.push({
      senderId: toClientKey(client.entityId),
      senderName: client.playerName,
      team,
      text: teamOnly ? `[TEAM] ${filteredText}` : filteredText,
      ...(teamOnly
        ? {
            recipientIds: [...this.clients.values()]
              .filter(
                (peer) =>
                  !peer.isSpectator && this.gametypeController.getMatchState().getPlayerTeam(peer.playerId) === team,
              )
              .map((peer) => toClientKey(peer.entityId)),
          }
        : {}),
    });
  }

  private handleReady(conn: ClientConnection): void {
    const client = this.clients.get(conn.id);
    if (!client) return;

    console.log(`[GameServer] Player ${client.playerId} pressed Ready`);
    this.gametypeController.onPlayerReady(client.playerId);
  }

  private handleRequestSpawn(conn: ClientConnection): void {
    const client = this.clients.get(conn.id);
    if (!client) return;

    // Set wantsRespawn flag on the entity — GametypeController.processRespawns() will check it
    const state = this.simulation.getStateMut();
    const entity = state.getEntityMut(client.entityId);
    if (!entity?.input || !entity.health?.dead) {
      // Not dead or no entity — ignore
      return;
    }

    const now = performance.now();
    if (rateLimited(client.lastRespawnReqMs, now, 500)) return;
    client.lastRespawnReqMs = now;

    entity.input.wantsRespawn = true;
    debugLog("spawn", () => `[GameServer] RequestSpawn from player ${client.playerId}`);
  }

  // ========================================================================
  // Timeouts
  // ========================================================================

  /** The clock held seats run on: it stands still while the match is paused. */
  private holdClock(): number {
    const now = Date.now();
    return now - this.pause.heldFor(now);
  }

  /** The match phases a timeout can hold: live play, and a round's result. */
  private pausable(): boolean {
    const phase = this.gametypeController.getPhase();
    return phase === MatchPhase.Active || phase === MatchPhase.RoundEnd;
  }

  /** A player calls a timeout or time in, from the `timeout` and `timein` commands. */
  private handleCallPause(conn: ClientConnection, timeout: boolean): void {
    const client = this.clients.get(conn.id);
    if (!client) return;
    const now = performance.now();
    if (rateLimited(client.lastPauseCallMs, now, 1000)) return;
    client.lastPauseCallMs = now;
    const say = (text: string) => conn.sendReliable(MessageCodec.encodeServerMessage(text, "info"));
    if (client.isSpectator) {
      say(timeout ? "Only players can call a timeout." : "Only players can call time in.");
      return;
    }
    if (!timeout) {
      if (!this.pause.callTimein(Date.now())) {
        say("There is no timeout to end.");
        return;
      }
      console.log(`[GameServer] ${client.playerName} called time in`);
      this.announcePause();
      return;
    }
    const gametype = this.gametypeController.getGametype();
    if (!gametype.timeouts) {
      say(`${gametype.name} has no timeouts.`);
      return;
    }
    if (!this.pausable()) {
      say("A timeout can only be called while the match is being played.");
      return;
    }
    const refused = this.pause.callTimeout(client.playerId, client.playerName, Date.now());
    if (refused === "used") say("You have already used your timeout this match.");
    else if (refused === "paused") say("The match is already paused.");
    else {
      console.log(`[GameServer] ${client.playerName} called a timeout`);
      this.flushPausedTick();
      this.announcePause();
    }
  }

  /** A player dropped out of a live head-to-head match: hold it until they are back. */
  private timeoutForDrop(client: ClientInfo): void {
    if (!this.gametypeController.getGametype().timeoutOnDrop || !this.pausable()) return;
    if (!this.pause.callForDrop(client.playerName, Date.now())) return;
    console.log(`[GameServer] Timeout: ${client.playerName} dropped`);
    this.flushPausedTick();
    this.announcePause();
  }

  private announcePause(): void {
    const notice = MessageCodec.encodePause(this.pause.notice(Date.now()));
    for (const client of this.clients.values()) client.connection.sendReliable(notice);
  }

  /**
   * Run while paused, in place of ticks: move the pause on when its time is
   * up, deliver chat, and give a client that arrived during it the world it
   * missed.
   */
  private updatePause(): void {
    const now = Date.now();
    const heldFor = this.pause.heldFor(now);
    const wasDropTimeout = this.pause.state === "timeout" && this.pause.notice(now).forDrop;
    const changed = this.pause.update(now);
    if (changed === "timein" && wasDropTimeout) this.dropTimeoutRanOut = true;
    if (changed === "running") {
      // The held seats' time stood still with the match; but a seat whose own
      // timeout ran out is given up, and the match goes on without it
      this.suspended.delay(heldFor);
      if (this.dropTimeoutRanOut) this.suspended.expireAll();
      this.dropTimeoutRanOut = false;
      console.log(`[GameServer] Play resumes after ${(heldFor / 1000).toFixed(1)}s`);
    }
    if (changed) this.announcePause();
    if (!this.pause.paused) return;

    for (const chat of this.pendingChatEvents) {
      const line = MessageCodec.encodePausedChat(chat);
      for (const client of this.clients.values())
        if (chatVisibleTo({ type: "chat", ...chat }, toClientKey(client.entityId)))
          client.connection.sendReliable(line);
    }
    this.pendingChatEvents.length = 0;

    if (now - this.frozenSnapshotAt < 250) return;
    this.frozenSnapshotAt = now;
    const tick = this.simulation.currentTick as number;
    const missing = new Map([...this.clients].filter(([, client]) => !client.sentSnapshots?.has(tick)));
    if (missing.size > 0) this.broadcaster.broadcast(missing, buildSnapshot(this.getSnapshotContext()));
  }

  /**
   * Send everyone the snapshot of the tick the pause interrupted, when the
   * snapshot rate had skipped it: what happened on it reaches every client and
   * the demo, rather than only those who arrive during the pause.
   */
  private flushPausedTick(): void {
    const tick = this.simulation.currentTick as number;
    if (this.lastBroadcastTick === tick) return;
    const recording = !!this.demoRecorder?.isRecording;
    if (this.clients.size === 0 && !recording) return;
    const gameState = buildSnapshot(this.getSnapshotContext());
    this.broadcaster.broadcast(this.clients, gameState);
    this.markSnapshotSent(gameState.tick);
    this.lastBroadcastTick = gameState.tick;
    if (recording) this.demoRecorder?.recordFrame(gameState);
    this.snapshotTickCounter = 0;
  }

  private handleError(conn: ClientConnection, error: Error): void {
    console.error(`[GameServer] Client ${conn.id} error:`, error.message);
  }

  // ========================================================================
  // Player Management
  // ========================================================================

  /**
   * handleJoin — initial connect handshake.
   * Registers the client as a SPECTATOR (no entity created).
   * The client must send JoinGame to enter the match.
   */
  private handleJoin(conn: ClientConnection, data: Uint8Array): void {
    if (this.clients.has(conn.id)) return;
    const decoded = MessageCodec.decodeJoin(data);
    const { isBot: claimedBot, admissionTicket } = decoded;
    const playerName = cleanClientText(decoded.playerName, GameServer.NAME_MAX_LENGTH);
    let grant = this.matchAdmission?.consume(admissionTicket) ?? null;
    if (admissionTicket && this.matchAdmission && !grant) {
      if (this.reclaimSeat(conn, admissionTicket, playerName)) return;
      // A claim held by a connection that never played was just released
      grant = this.matchAdmission.consume(admissionTicket);
    }
    if (admissionTicket && this.matchAdmission && !grant) {
      conn.close("invalid match ticket");
      return;
    }
    // Nobody watches or wanders into a campaign match: its seats are all there is
    if (this.config.campaign && !grant) {
      conn.close("campaign match");
      return;
    }
    // Only trust the bot flag from loopback (bots always connect locally).
    const isBot = this.matchAdmission ? grant?.isBot === true : claimedBot && isLoopbackAddress(conn.address);
    console.log(`[GameServer] Join request from: ${playerName}${isBot ? " (bot)" : ""}`);

    let client = this.clients.get(conn.id);
    if (!client) {
      // Register client as spectator — NO entity created yet
      const pid = createPlayerId(this.nextPlayerId++);
      // Reserve an entity ID for when they join the game
      const eid = this.simulation.getStateMut().generateEntityId();

      client = {
        id: conn.id,
        connection: conn,
        playerId: pid,
        entityId: eid,
        // In a lobby match only a ticket names a player: a watcher without one
        // could otherwise pose as anyone, and no account answers for it
        playerName: filterPlayerName(
          grant?.name ?? (this.matchAdmission ? `Spectator ${pid}` : playerName || `Player ${pid}`),
        ),
        accountId: grant?.accountId,
        seatTeam: grant?.team,
        preGameAdmissionGrant: grant ?? undefined,
        initialLoadUntilMs: grant && !isBot ? Date.now() + INITIAL_LOAD_GRACE_MS : undefined,
        ...(grant?.botReference === undefined ? {} : { botReference: grant.botReference }),
        // The seat this client can take back after a drop. Unguessable, so only
        // the client it was handed to can claim the session.
        resumeToken: crypto.randomUUID(),
        lastInputSeq: 0,
        lastAckedTick: 0,
        ping: 0, // until the first ack is timed
        isSpectator: true, // Start as spectator
        isBot,
      };
      this.clients.set(conn.id, client);
      this.hasHadClients = true;
      this.refreshHumanClientCount();

      console.log(`[GameServer] Player ${pid} connected as spectator`);
      debugLog("setup", () => `[GameServer] Connected clients: ${this.clients.size}/${this.config.maxClients}`);
    }

    this.sendWelcome(client);
    this.sendJoinAccept(client);
    // The seat to come back to if this connection drops, and how long it is held.
    client.connection.sendReliable(MessageCodec.encodeResumeToken(client.resumeToken, this.suspended.graceMs));

    // Mark client for initial pickup state sync
    this.needsPickupSync.add(client.id);
  }

  /**
   * handleResume — a dropped client takes back the seat held for it.
   *
   * Everything that belonged to the old socket is reset: the snapshot history and
   * its acknowledged tick (so the next snapshot is a full one), and the input
   * sequence, because a reconnected client counts its commands from the start
   * again. Everything that belongs to the player — entity, score, weapons, team —
   * is exactly as they left it.
   */
  private handleResume(conn: ClientConnection, data: Uint8Array): void {
    const { token } = MessageCodec.decodeResume(data);
    const client = this.suspended.take(token, this.holdClock());
    if (!client) {
      console.log(`[GameServer] Resume refused: no seat is held for that token`);
      conn.sendReliable(MessageCodec.encodeServerMessage("Your session has expired — rejoin from the lobby.", "error"));
      return;
    }
    this.resumeSession(conn, client);
  }

  /**
   * A player coming back into their own seat on a new connection with the
   * lobby's recovery ticket, which outlives the resume token a reload loses.
   * A connection still open on the seat is the one they left, so it is dropped
   * first. While the seat is held they take back the same player, exactly as a
   * resume would; once it was released they play again under their old player
   * id, so their score carries on. False when the ticket takes back nothing.
   */
  private reclaimSeat(conn: ClientConnection, ticket: string, playerName: string): boolean {
    const grant = this.matchAdmission?.reclaim(ticket);
    if (!grant || this.gametypeController.getPhase() === MatchPhase.PostGame) return false;
    const seatId = grant.seatId ?? grant.tokenHash;
    const left = [...this.clients.values()].find(
      (c) =>
        c.playedSeatId === seatId || (c.preGameAdmissionGrant?.seatId ?? c.preGameAdmissionGrant?.tokenHash) === seatId,
    );
    if (left) {
      this.handleDisconnect(left.connection, "rejoined on another connection");
      left.connection.close("rejoined on another connection");
    }
    const held = this.suspended.clients().find((c) => c.playedSeatId === seatId);
    if (held && this.suspended.take(held.resumeToken, this.holdClock())) {
      console.log(`[GameServer] Player ${held.playerId} "${held.playerName}" rejoined their held seat`);
      this.resumeSession(conn, held);
      return true;
    }
    const seat = this.playedSeats.get(seatId);
    if (
      !seat ||
      seat.accountId !== grant.accountId ||
      [...this.clients.values()].some((c) => c.playerId === seat.playerId)
    )
      return false;
    console.log(`[GameServer] ${playerName || grant.name} rejoined as player ${seat.playerId} "${seat.playerName}"`);
    const client: ClientInfo = {
      id: conn.id,
      connection: conn,
      playerId: seat.playerId,
      entityId: this.simulation.getStateMut().generateEntityId(),
      playerName: grant.name,
      accountId: grant.accountId,
      seatTeam: grant.team,
      playedSeatTokenHash: seat.tokenHash,
      playedSeatId: seatId,
      resumeToken: crypto.randomUUID(),
      lastInputSeq: 0,
      lastAckedTick: 0,
      ping: 0,
      isSpectator: true,
      isBot: false,
    };
    this.clients.set(conn.id, client);
    this.hasHadClients = true;
    this.refreshHumanClientCount();
    this.sendWelcome(client);
    this.sendJoinAccept(client);
    conn.sendReliable(MessageCodec.encodeResumeToken(client.resumeToken, this.suspended.graceMs));
    this.needsPickupSync.add(client.id);
    return true;
  }

  /** Hand a held seat to the connection its owner came back on. */
  private resumeSession(conn: ClientConnection, client: ClientInfo): void {
    client.connection.close("resumed on another connection");
    client.id = conn.id;
    client.connection = conn;
    client.sentSnapshots?.clear();
    client.lastAckedTick = 0;
    client.lastAckAtMs = undefined;
    client.snapshotsSinceFull = 0;
    // The new connection holds nothing yet: send every lasting value again.
    client.sentState?.clear();
    client.snapshotsSinceRefresh = undefined;
    client.lastInputSeq = 0;
    this.clients.set(conn.id, client);
    this.hasHadClients = true;
    this.capturePlayingSeat(client);
    this.refreshHumanClientCount();

    if (!client.isSpectator) {
      this.movementValidator.addClient(client.playerId);
      this.telemetry.add(client.playerId);
    }

    console.log(`[GameServer] Player ${client.playerId} "${client.playerName}" resumed on ${conn.id}`);
    this.sendWelcome(client);
    this.sendJoinAccept(client);
    conn.sendReliable(MessageCodec.encodeResumeToken(client.resumeToken, this.suspended.graceMs));
    this.needsPickupSync.add(client.id);
  }

  /**
   * handleJoinGame — spectator → player transition.
   * Creates the player entity and spawns them into the match.
   */
  private handleJoinGame(
    conn: ClientConnection,
    teamId?: string,
    fromQueue = false,
    manualPick = false,
    admissionTicket?: string,
  ): void {
    const client = this.clients.get(conn.id);
    if (!client) return;
    client.initialLoadUntilMs = undefined;
    if (this.matchAdmission && this.gametypeController.getPhase() === MatchPhase.PostGame) {
      conn.sendReliable(MessageCodec.encodeServerMessage("This match has ended.", "error"));
      return;
    }
    // A spectator taking a seat the lobby handed out while the match runs:
    // the same claim the connect handshake makes, on the connection they have.
    if (this.matchAdmission && client.accountId === undefined && admissionTicket) {
      const grant = this.matchAdmission.consume(admissionTicket);
      if (!grant || grant.isBot || grant.accountId === null) {
        conn.sendReliable(MessageCodec.encodeServerMessage("That seat is no longer available.", "error"));
        return;
      }
      client.accountId = grant.accountId;
      client.playerName = grant.name;
      client.seatTeam = grant.team;
      client.preGameAdmissionGrant = grant;
      console.log(`[GameServer] Player ${client.playerId} took a drop-in seat as ${grant.name}`);
    }
    if (this.matchAdmission && client.accountId === undefined) {
      conn.sendReliable(MessageCodec.encodeServerMessage("A match ticket is required to play.", "error"));
      return;
    }
    if (this.matchAdmission && client.seatTeam) {
      teamId = client.seatTeam;
      manualPick = false;
    }
    if (!client.isSpectator) {
      // Client-sent and repeatable: one line per 5 s however often it comes
      log.warnRateLimited("GameServer:client", `Player ${client.playerId} tried to JoinGame but is already playing`);
      return;
    }
    // S&D and Amphi must not create a live entity until the reliable loadout
    // choice has arrived (Deathmatch spawns a player who never chose with the
    // default kit). Keep this before the rate gate so a rejected click can be
    // retried immediately after choosing.
    const gametype = this.gametypeController.getGametype();
    // Bots choose no kit of their own; in a mode with kits each gets one picked by its id.
    if (client.isBot && gametype.getMatchConfig().loadouts) {
      gametype.setPlayerLoadout(client.playerId, botLoadout(client.playerId as number));
    }
    if (!client.isBot && !gametype.hasChosenLoadout(client.playerId)) {
      conn.sendDatagram(MessageCodec.encodeServerMessage("Choose a loadout before joining.", "info"));
      return;
    }

    // Rate-gate client-initiated joins/switches (server queue promotion bypasses).
    // The timestamp is stamped on the accepted *attempt*, not on a successful
    // spawn: a join that then falls through to the challengers queue (server full)
    // must still count, or a client could spam JoinGame against a full server.
    if (!fromQueue) {
      const now = performance.now();
      if (rateLimited(client.lastTeamSwitchMs, now, 3000)) {
        // Said, not silent: unanswered, the client's Join looks like a dead key.
        conn.sendReliable(MessageCodec.encodeServerMessage("Wait a moment before joining again.", "error"));
        return;
      }
      client.lastTeamSwitchMs = now;
    }

    // Guard: count active (non-spectator) players — reject if full
    let activePlayers = 0;
    for (const c of this.clients.values()) {
      if (!c.isSpectator) activePlayers++;
    }
    if (activePlayers >= this.config.maxClients) {
      // Add to challengers queue if not already queued
      if (!this.challengersQueue.includes(conn.id)) {
        this.challengersQueue.push(conn.id);
      }
      const queuePos = this.challengersQueue.indexOf(conn.id) + 1;
      const msg = `Teams are full. You are #${queuePos} in the challengers queue.`;
      console.log(`[GameServer] Player ${client.playerId} queued (position ${queuePos})`);

      // Send rejection message to client
      const data = MessageCodec.encodeServerMessage(msg, "queue");
      conn.sendDatagram(data);
      return;
    }

    const state = this.simulation.getStateMut();

    // Get spawn point from gametype controller (uses spawn strategy)
    const spawnPoint = this.gametypeController.onPlayerJoin(
      client.playerId,
      client.entityId,
      state,
      teamId,
      client.playerName,
      manualPick,
    );
    if (!spawnPoint) {
      console.log(`[GameServer] Player ${client.playerId} assigned to spectator, skipped physical spawn.`);
      // Both duel sides are taken, by players here or by a seat held for one
      // who dropped. Queue the player, so the side is theirs when it frees,
      // and tell them; a silent refusal reads as a Join key that does nothing.
      if (!fromQueue && !client.isBot) {
        if (!this.challengersQueue.includes(conn.id)) this.challengersQueue.push(conn.id);
        const queuePos = this.challengersQueue.indexOf(conn.id) + 1;
        const msg = `Both sides are taken. You are #${queuePos} in the challengers queue.`;
        conn.sendDatagram(MessageCodec.encodeServerMessage(msg, "queue"));
      }
      return;
    }

    // Create entity
    const entity = createPlayerEntity(client.entityId, client.playerId, spawnPoint);
    entity.spawnTick = this.simulation.currentTick as number;

    // A round mode has no respawn, so appearing mid-round means arriving from
    // nowhere into a fight the others have been having since the freeze — and
    // spawn points belong to a side, so possibly inside the enemy's half.
    //
    // Join DEAD rather than not at all: the entity has to exist for the freeze
    // to revive it, and being dead already means the death screen, the
    // teammate spectate camera and the round-start respawn all do the right
    // thing with no new machinery.
    if (this.gametypeController.joinMustWaitForNextRound && entity.health) {
      entity.health.dead = true;
      console.log(`[GameServer] Player ${client.playerId} joined mid-round — dead until the next one`);
      const notice = MessageCodec.encodeServerMessage("Round in progress — you are in from the next one.", "info");
      conn.sendDatagram(notice);
    }

    state.addEntity(entity);

    // Register with anti-warp validator
    this.movementValidator.addClient(client.playerId);
    this.telemetry.add(client.playerId);

    // Mark as playing
    client.isSpectator = false;
    client.playedSeatTokenHash = client.preGameAdmissionGrant?.tokenHash ?? client.playedSeatTokenHash;
    client.playedSeatId =
      client.preGameAdmissionGrant?.seatId ?? client.preGameAdmissionGrant?.tokenHash ?? client.playedSeatId;
    // From this point only the server-issued resume token can restore the seat.
    client.preGameAdmissionGrant = undefined;
    this.capturePlayingSeat(client);

    // Lobby/network bots enter through this normal join flow — register them
    // for auto-ready (spawnBot() only covers server-spawned entity bots, so
    // invited bots previously never readied and warmup always timed out).
    if (client.isBot) {
      this.gametypeController.registerBot(client.playerId);
    }

    // A training server records from the first human to join; it never leaves warmup.
    if (this.config.trainingDemo && !client.isBot && !this.demoRecorder?.isRecording) {
      this.startRecording();
    }

    // Record player in demo roster
    if (this.demoRecorder?.isRecording) {
      this.demoRecorder.addPlayer(
        String(client.playerId),
        client.playerName,
        "", // team assigned by gametype
        client.playedSeatTokenHash ? (client.accountId ?? undefined) : undefined,
      );
    }

    console.log(
      `[GameServer] Player ${client.playerId} joined game at (${spawnPoint.x.toFixed(1)}, ${spawnPoint.y.toFixed(1)}, ${spawnPoint.z.toFixed(1)})`,
    );

    // Re-send JoinAccept so client gets the entity ID confirmation
    this.sendJoinAccept(client);
  }

  /**
   * handleSpectate — player → spectator transition.
   * Removes the player entity while preserving match stats and mode session state.
   */
  private handleSpectate(conn: ClientConnection): void {
    const client = this.clients.get(conn.id);
    if (!client) return;
    client.initialLoadUntilMs = undefined;
    if (client.isSpectator) {
      log.warnRateLimited("GameServer:client", `Player ${client.playerId} tried to Spectate but is already spectating`);
      return;
    }
    // Never rate-limited: the client switches to the spectator camera as soon as
    // it asks, so a dropped request left it watching while its player stayed in
    // the match. Leaving play is always safe; the stamp still keeps an instant
    // rejoin (a free respawn) behind the join rate gate.
    client.lastTeamSwitchMs = performance.now();

    this.foldFairPlayConnection(client);
    this.foldFairPlayEntity(client);
    // Remove player entity from simulation
    this.capturePlayingSeat(client);
    const playedSeat = client.playedSeatId ? this.playedSeats.get(client.playedSeatId) : undefined;
    if (playedSeat && !this.finalResultReported) {
      playedSeat.leftAtTick = this.simulation.currentTick as number;
      playedSeat.participationInterrupted = true;
    }
    const state = this.simulation.getStateMut();
    state.removeEntity(client.entityId);

    // Leave the active roster, but keep stats and S&D loadout for rejoin.
    this.gametypeController.onPlayerSpectate(client.playerId, client.entityId);
    this.weaponSystem.forget(client.entityId);

    // Remove from anti-warp tracker
    this.movementValidator.removeClient(client.playerId);
    this.telemetry.remove(client.playerId);

    // Mark as spectator and reserve a fresh entity ID for potential rejoin
    client.isSpectator = true;
    client.entityId = state.generateEntityId();
    client.lastInputSeq = 0;

    console.log(`[GameServer] Player ${client.playerId} is now spectating`);
  }

  /**
   * The view tick a command may claim. The client says which snapshot it was
   * looking at when it aimed. Never the future: a tick past ours would rewind
   * the wrong way. Nor much older than the newest snapshot it has already
   * acked: it held that one when it sent this command, so claiming an older
   * view only buys a deeper rewind to pick the best of (backtracking). The
   * slack covers a client that acks on its network thread before its game loop
   * takes the snapshot, at 20 FPS. A client whose acks have stopped (none for
   * ACK_STALE_MS, or none yet) gets no rewind for a past view: the floor rests on its acks, so
   * withholding them would otherwise buy the whole budget while its measured
   * ping stays low. To rewind further a client must look laggier, in the ping
   * everyone sees. Each refusal is counted: an honest client only trips one
   * across a long hitch.
   */
  private boundViewTick(client: ClientInfo, viewTick: number): number {
    const now = Number(this.simulation.currentTick);
    const rewinds = viewTick > 0 && viewTick < now;
    if (rewinds && (client.lastAckAtMs === undefined || performance.now() - client.lastAckAtMs > ACK_STALE_MS)) {
      this.telemetry.recordViolation(client.playerId, "backtrack");
      return 0;
    }
    const floor = client.lastAckedTick > 0 ? client.lastAckedTick - VIEW_TICK_SLACK : 0;
    if (viewTick > 0 && viewTick < floor) {
      this.telemetry.recordViolation(client.playerId, "backtrack");
      return Math.min(floor, now);
    }
    return Math.min(viewTick, now);
  }

  private handleInput(client: ClientInfo, data: Uint8Array): void {
    // Spectators don't send input — skip silently
    if (client.isSpectator) return;

    // Deduplicate: reject commands already processed (from command redundancy)
    // Client sends last 3 commands per tick for packet loss resilience.
    // Without this guard, each command would be applied 3x → triple movement speed.
    // The sequence is peeked first so the redundant copies skip the full decode.
    const peeked = MessageCodec.peekCommandSeq(data);
    if (peeked !== null && (peeked || 0) <= client.lastInputSeq) return;

    const { command } = MessageCodec.decodeCommand(data);
    const seq = command.seq || 0;
    if (seq <= client.lastInputSeq) {
      return; // Already processed this or an older command
    }

    // Anti-warp: over the per-tick rate cap the command is dropped, silently so
    // a cheater learns nothing. Running past the time budget only counts a strike.
    // After the de-dup above, so a redundant copy never spends anything, and
    // before the sanitiser, so a malformed flood is still rate-capped.
    if (!this.movementValidator.validateInput(client.playerId)) {
      return;
    }

    const clean = sanitizeCommand(command);
    if (!clean) {
      // Non-finite usercmd — a hard contract violation. Count + drop.
      this.telemetry.recordViolation(client.playerId, "rejected");
      client.lastInputSeq = seq;
      return;
    }
    // Accepted but the sanitizer had to clamp an out-of-range field (pitch beyond
    // ±90° or |wishdir|>1) — also a contract violation an honest client never sends.
    const rawDx = command.direction?.x ?? 0;
    const rawDz = command.direction?.z ?? 0;
    if (Math.abs(command.pitch ?? 0) > Math.PI / 2 + 1e-4 || Math.hypot(rawDx, rawDz) > 1 + 1e-4) {
      this.telemetry.recordViolation(client.playerId, "clamped");
    }

    const state = this.simulation.getStateMut();
    const mutEntity = state.getEntityMut(client.entityId);
    // A paused match keeps the commands already on their way when it stopped,
    // which the client predicted; more would play out as a burst on resume
    if (this.pause.paused && (mutEntity?.input?.inputQueue.length ?? 0) >= PAUSED_INPUT_LIMIT) return;
    if (mutEntity?.input) {
      const buttons = clean.buttons;
      if (seq % 200 === 0) {
        debugLog(
          "input",
          () =>
            `[GameServer.handleInput] Player ${client.playerId}: buttons=${buttons} (raw command.buttons=${command.buttons}), seq=${seq}`,
        );
      }
      // A demo records what a person did, not only what the server simulated:
      // the command is written alongside the state it produced, so training on
      // a recording does not have to guess which buttons caused the motion.
      this.demoRecorder?.recordInput(String(client.playerId), {
        buttons,
        yaw: clean.yaw,
        pitch: clean.pitch,
        forward: clean.direction.z,
        right: clean.direction.x,
        weaponSlot: clean.weaponSlot,
      });

      mutEntity.input.inputQueue.push({
        forward: clean.direction.z,
        right: clean.direction.x,
        pitch: clean.pitch,
        yaw: clean.yaw,
        buttons,
        sequence: seq,
        weaponSlot: clean.weaponSlot,
        viewTick: this.boundViewTick(client, clean.viewTick),
      });
      client.lastInputSeq = seq;
      // Telemetry (WO-12): sample this accepted usercmd — arrival time for jitter,
      // seq for loss, sanitized view angles for the aim-flick signal, and the
      // claim of touch or a controller that aim assist explains.
      this.telemetry.recordInput(
        client.playerId,
        performance.now(),
        seq,
        clean.pitch,
        clean.yaw,
        (buttons & InputButtons.ASSISTED_AIM) !== 0,
      );
    }
  }

  // ========================================================================
  // Snapshot Context
  // ========================================================================

  /** Lazily provide the snapshot context (avoids creating a new object each tick) */
  private _snapshotCtx: SnapshotContext | null = null;

  private getSnapshotContext(): SnapshotContext {
    if (!this._snapshotCtx) {
      this._snapshotCtx = {
        simulation: this.simulation,
        collisionWorld: this.physicsSystem.getCollisionWorld(),
        movementSystem: this.physicsSystem,
        weaponSystem: this.weaponSystem,
        projectileSystem: this.projectileSystem,
        combatSystem: this.combatSystem,
        pickupSystem: this.pickupSystem,
        droppedWeaponSystem: this.droppedWeaponSystem,
        gametypeController: this.gametypeController,
        clients: this.clients,
        botNames: this.botNames,
        playerLooks: this.playerLooks,
        knownProjectileIds: this.knownProjectileIds,
        pendingKillEvents: this.pendingKillEvents,
        pendingChatEvents: this.pendingChatEvents,
        pendingAwards: this.pendingAwards,
        needsPickupSync: this.needsPickupSync,
      };
    }
    this._snapshotCtx.pendingKillEvents = this.pendingKillEvents;
    this._snapshotCtx.collisionWorld = this.physicsSystem.getCollisionWorld();
    this._snapshotCtx.pendingChatEvents = this.pendingChatEvents;
    this._snapshotCtx.pendingAwards = this.pendingAwards;
    return this._snapshotCtx;
  }

  // ========================================================================
  // Network Messages
  // ========================================================================

  private sendWelcome(client: ClientInfo): void {
    const welcomeBytes = MessageCodec.encodeWelcome(
      "server-v2",
      this.config.serverName,
      this.config.mapName,
      this.config.tickRate,
      this.config.maxClients,
      this.clients.size,
    );
    client.connection.sendReliable(welcomeBytes);
  }

  private sendJoinAccept(client: ClientInfo): void {
    const playerId = toClientKey(client.playerId);
    const entityId = toClientKey(client.entityId);

    const acceptBytes = MessageCodec.encodeJoinAccept(client.id, playerId, entityId);
    client.connection.sendReliable(acceptBytes);
    debugLog("setup", () => `[GameServer] Sent JoinAccept: playerId=${playerId}, entityId=${entityId}`);
    // A paused match sends no snapshots, so a client arriving now is told why
    if (this.pause.paused) client.connection.sendReliable(MessageCodec.encodePause(this.pause.notice(Date.now())));
  }

  // ========================================================================
  // Stats
  // ========================================================================

  getStats() {
    return {
      players: this.clients.size,
      maxPlayers: this.config.maxClients,
      tick: Number(this.simulation.currentTick),
      matchPhase: this.gametypeController.getPhase(),
    };
  }
}
