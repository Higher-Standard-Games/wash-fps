/**
 * DemoViewerHUD — the playback controls, for a demo and for a highlight reel.
 *
 * A timeline, play/pause, the game HUD switch, the time, a minimize switch and
 * an exit plate, in the HUD's own look. A demo adds speed and whose eyes the
 * view is behind; a reel adds previous/next shot and a tick on the timeline per
 * shot. While playback runs untouched the controls fade away, so what is on
 * screen is the player's own screen; moving the mouse, pausing or pointing at
 * them brings them back. Minimized, the bar is a
 * thin strip along the bottom, for recording a reel.
 */

import { resolvePublicUrl } from "../../../engine/core/PublicUrls";
import { createRaisedKey, injectRaisedKeyStyles, setRaisedKeyText } from "../../../engine/ui/components/RaisedKey";
import { UIStyles } from "../../../engine/ui/UIStyles";
import type { ReelBrand } from "./CinematicDemoPlayer";
import type { DemoViewerInfo } from "./DemoViewer";
import type { EndCard, ReelTitle } from "./ReelCards";
import { drawReelEffects, hasReelEffects, type ReelEffects } from "./ReelEffects";
import { REEL_BLUR_PX, REEL_LOGO_URL, reelLogoPose, reelLogoSize } from "./ReelLogo";
import demoViewerHudCss from "./styles/DemoViewerHUD.css?raw";

/** How long the controls stay up after the mouse or a key last moved. */
const IDLE_AFTER_MS = 2500;
const STATUS: Record<string, string> = {
  idle: "Demo",
  loaded: "Ready",
  playing: "Playing",
  paused: "Paused",
  ended: "Ended",
  analyzing: "Cutting",
};

/** Where a reel is, as the bar shows it. */
export interface ReelProgress {
  state: string;
  /** 0 – 1 through the whole reel. */
  progress: number;
  elapsedMs: number;
  totalMs: number;
  /** The highlight (scene) on screen, 0-based, and how many the reel has. */
  segment: number;
  segments: number;
  isReplay: boolean;
  speed: number;
}

/**
 * A frag or death on a demo's timeline, coloured from the followed player's
 * side: their frags, their deaths, and everyone else's frags.
 */
export interface DemoTimelineEvent {
  /** Where it sits on the timeline (0–1). */
  progress: number;
  /** Where a click seeks to (0–1): a little before it, to see it coming. */
  seekTo: number;
  kind: "frag" | "death" | "other";
  label: string;
}

/**
 * A key on the bar: the menu's raised 3D key at the bar's one height. `classes`
 * keep the key's own hooks (dvh-play, dvh-chip, …).
 */
function barKey(label: string, classes: string): HTMLButtonElement {
  const key = createRaisedKey({ label, variants: ["bar", "inline"] });
  key.classList.add(...classes.split(" ").filter(Boolean));
  return key;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function formatTime(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}:${(totalSeconds % 60).toString().padStart(2, "0")}`;
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function isTextEntry(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element?.tagName) return false;
  return element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.isContentEditable;
}

export class DemoViewerHUD {
  private container: HTMLDivElement | null = null;
  /** What render() last wrote, so a frame that changes nothing writes nothing. */
  private lastPercent = "";
  private lastElapsedSec = -1;
  private lastTotalMs = -1;
  private readonly keyLabels = new WeakMap<HTMLElement, string>();
  private exitPlate: HTMLButtonElement | null = null;
  /** A reel's transitions over the picture; part of the picture, so H leaves it. */
  private veil: HTMLDivElement | null = null;
  /** A reel's comic effects over the picture, under the veil: speed lines, freeze frames, frag counters. */
  private effects: HTMLCanvasElement | null = null;
  private effectsShown = false;
  /** A reel's two ends: the picture blurred under the game's logo. */
  private brand: HTMLDivElement | null = null;
  private brandLogo: HTMLImageElement | null = null;
  private brandShown = false;
  /** A finished reel's way on: watch it again, or back to the demos. */
  private endKeys: HTMLDivElement | null = null;
  /** How the match went, over the end keys. */
  private endCard: HTMLDivElement | null = null;
  /** The reel's opening card, over its first black. */
  private titleCard: HTMLDivElement | null = null;
  private timeline: HTMLDivElement | null = null;
  private timelineFill: HTMLDivElement | null = null;
  private timelineHandle: HTMLDivElement | null = null;
  private marks: HTMLDivElement | null = null;
  private eventsLane: HTMLDivElement | null = null;
  private playPauseBtn: HTMLButtonElement | null = null;
  private prevBtn: HTMLButtonElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;
  private speedBtn: HTMLButtonElement | null = null;
  private hudBtn: HTMLButtonElement | null = null;
  private minimizeBtn: HTMLButtonElement | null = null;
  private timeNow: HTMLSpanElement | null = null;
  private timeTotal: HTMLSpanElement | null = null;
  private playerList: HTMLDivElement | null = null;
  private shotLabel: HTMLSpanElement | null = null;
  private statusLabel: HTMLSpanElement | null = null;

  /** Signature of the last-rendered player list: rebuilding every frame eats clicks. */
  private _playerListSig = "";

  private _onSeek: ((progress: number) => void) | null = null;
  private _onPlayPause: (() => void) | null = null;
  private _onSpeedChange: (() => void) | null = null;
  private _onPlayerSelect: ((entityId: string) => void) | null = null;
  private _onHudToggle: (() => void) | null = null;
  private _onExit: (() => void) | null = null;
  private _onPrev: (() => void) | null = null;
  private _onNext: (() => void) | null = null;
  private _onReplay: (() => void) | null = null;

  private reel = false;
  private minimized = false;
  private isDragging = false;
  private hovered = false;
  private lastActivity = performance.now();
  private readonly listeners = new AbortController();

  /**
   * `movie` builds only what a video shows: the veil, the opening names and
   * the end card, without controls, keys or listeners.
   */
  constructor(private readonly options: { movie?: boolean } = {}) {
    // The key styles first, so this sheet's bar variant comes after them and wins
    injectRaisedKeyStyles();
    UIStyles.injectCSS("demo-viewer-hud", demoViewerHudCss);
    this.build();
  }

  // ── DOM ─────────────────────────────────────────────────────────

  private build(): void {
    this.container = el("div", "");
    this.lastPercent = "";
    this.lastElapsedSec = -1;
    this.lastTotalMs = -1;
    this.container.id = "demo-viewer-hud";

    this.timeline = el("div", "dvh-timeline");
    this.timelineFill = el("div", "dvh-timeline-fill");
    this.marks = el("div", "dvh-marks");
    this.timelineHandle = el("div", "dvh-timeline-handle");
    this.timeline.append(this.timelineFill, this.marks, this.timelineHandle);

    const controls = el("div", "dvh-controls");
    this.playPauseBtn = barKey("▶", "dvh-play");
    this.playPauseBtn.title = "Play or pause (Space)";
    this.prevBtn = barKey("◀◀", "dvh-chip dvh-reel-only");
    this.prevBtn.title = "Previous shot (←)";
    this.nextBtn = barKey("▶▶", "dvh-chip dvh-reel-only");
    this.nextBtn.title = "Next shot (→)";
    this.speedBtn = barKey("1x", "dvh-chip dvh-speed dvh-demo-only");
    this.speedBtn.title = "Playback speed (↑ ↓)";
    // The game HUD over playback: the followed player's own screen
    this.hudBtn = barKey("HUD", "dvh-chip");
    this.hudBtn.title = "Show or hide the game HUD, seen from a player's eyes";
    const time = el("span", "dvh-time");
    this.timeNow = el("span", "", "0:00");
    this.timeTotal = el("span", "dvh-time-total", " / 0:00");
    time.append(this.timeNow, this.timeTotal);
    this.playerList = el("div", "dvh-players dvh-demo-only");
    this.shotLabel = el("span", "dvh-shot dvh-reel-only");
    this.statusLabel = el("span", "dvh-status", STATUS.idle);
    this.minimizeBtn = barKey("▾", "dvh-chip dvh-minimize");
    this.minimizeBtn.title = "Minimize the controls to a strip";
    controls.append(
      this.playPauseBtn,
      this.prevBtn,
      this.nextBtn,
      this.speedBtn,
      this.hudBtn,
      time,
      el("div", "dvh-spacer"),
      this.playerList,
      this.shotLabel,
      this.statusLabel,
      this.minimizeBtn,
    );
    // The demo's frags and deaths, in a lane of their own under the seek bar
    this.eventsLane = el("div", "dvh-events dvh-demo-only");
    this.eventsLane.setAttribute("aria-label", "Frags and deaths");
    this.container.append(this.timeline, this.eventsLane, controls);

    this.exitPlate = el("button", "dvh-exit", "✕");
    this.exitPlate.id = "demo-viewer-exit";
    this.exitPlate.title = "Leave playback (Esc)";
    this.exitPlate.setAttribute("aria-label", "Leave playback");

    this.veil = el("div", "dvh-veil");
    this.veil.id = "demo-viewer-veil";
    this.effects = document.createElement("canvas");
    this.effects.className = "dvh-effects";
    this.effects.setAttribute("aria-hidden", "true");

    this.brand = el("div", "dvh-brand");
    this.brand.setAttribute("aria-hidden", "true");
    this.brandLogo = document.createElement("img");
    this.brandLogo.className = "dvh-brand-logo";
    this.brandLogo.alt = "";
    this.brandLogo.src = resolvePublicUrl(REEL_LOGO_URL);
    // Media that may not be installed: the blur stands alone without it
    this.brandLogo.addEventListener("error", () => this.brandLogo?.remove(), { once: true });
    this.brand.append(this.brandLogo);

    this.titleCard = el("div", "dvh-title");
    this.titleCard.id = "demo-viewer-title";
    this.titleCard.setAttribute("aria-live", "polite");

    this.endKeys = el("div", "dvh-end");
    this.endKeys.id = "demo-viewer-end";
    this.endCard = el("div", "dvh-end-card");
    const replay = createRaisedKey({ label: "Replay", variants: ["cta"] });
    replay.classList.add("dvh-end-replay");
    replay.addEventListener("click", () => this._onReplay?.());
    const exit = createRaisedKey({ label: "Exit", variants: ["cta"] });
    exit.classList.add("dvh-end-exit");
    exit.addEventListener("click", () => this._onExit?.());
    const keys = el("div", "dvh-end-keys");
    keys.append(replay, exit);
    this.endKeys.append(this.endCard);

    if (this.options.movie) {
      this.titleCard.classList.add("is-over-play");
      this.endKeys.classList.add("is-movie");
      document.body.append(this.effects, this.veil, this.brand, this.titleCard, this.endKeys);
      return;
    }
    this.endKeys.append(keys);
    this.setGameHudVisible(true);
    this.setupEvents();
    document.body.append(
      this.effects,
      this.veil,
      this.brand,
      this.titleCard,
      this.container,
      this.exitPlate,
      this.endKeys,
    );
  }

  private setupEvents(): void {
    const signal = this.listeners.signal;
    this.timeline?.addEventListener(
      "mousedown",
      (e) => {
        this.isDragging = true;
        this.timeline?.classList.add("is-dragging");
        this.handleSeek(e);
      },
      { signal },
    );
    document.addEventListener(
      "mousemove",
      (e) => {
        this.lastActivity = performance.now();
        if (this.isDragging) this.handleSeek(e);
      },
      { signal },
    );
    document.addEventListener(
      "mouseup",
      () => {
        this.isDragging = false;
        this.timeline?.classList.remove("is-dragging");
      },
      { signal },
    );
    document.addEventListener(
      "keydown",
      (e) => {
        this.lastActivity = performance.now();
        if (e.code !== "Escape" || e.repeat || isTextEntry(e.target) || !this._onExit) return;
        e.preventDefault();
        this._onExit();
      },
      { signal },
    );
    for (const area of [this.container, this.exitPlate]) {
      area?.addEventListener("mouseenter", () => (this.hovered = true), { signal });
      area?.addEventListener("mouseleave", () => (this.hovered = false), { signal });
    }
    this.playPauseBtn?.addEventListener("click", () => this._onPlayPause?.(), { signal });
    this.prevBtn?.addEventListener("click", () => this._onPrev?.(), { signal });
    this.nextBtn?.addEventListener("click", () => this._onNext?.(), { signal });
    this.speedBtn?.addEventListener("click", () => this._onSpeedChange?.(), { signal });
    this.hudBtn?.addEventListener("click", () => this._onHudToggle?.(), { signal });
    this.minimizeBtn?.addEventListener("click", () => this.setMinimized(!this.minimized), { signal });
    this.exitPlate?.addEventListener("click", () => this._onExit?.(), { signal });
  }

  private handleSeek(e: MouseEvent): void {
    if (!this.timeline) return;
    const rect = this.timeline.getBoundingClientRect();
    const progress = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    this._onSeek?.(progress);
  }

  // ── Modes ───────────────────────────────────────────────────────

  /**
   * A reel: the timeline is the reel's, with a tick where each shot starts
   * (fractions of the reel), and the controls step between shots. Null for a
   * plain demo.
   */
  setReel(shotStarts: number[] | null): void {
    this.reel = shotStarts !== null;
    this.container?.classList.toggle("is-reel", this.reel);
    // A reel's title is over black; a demo's over its first seconds of play
    this.titleCard?.classList.toggle("is-over-play", !this.reel);
    this.marks?.replaceChildren(
      ...(shotStarts ?? []).map((at) => {
        const mark = el("span", "dvh-mark");
        mark.style.left = `${at * 100}%`;
        return mark;
      }),
    );
  }

  /** Down to a strip along the bottom, or back up. */
  setMinimized(minimized: boolean): void {
    this.minimized = minimized;
    this.container?.classList.toggle("is-min", minimized);
    if (this.minimizeBtn) {
      setRaisedKeyText(this.minimizeBtn, minimized ? "▴" : "▾");
      this.minimizeBtn.title = minimized ? "Bring the controls back" : "Minimize the controls to a strip";
    }
  }

  /** setRaisedKeyText, skipped when the key already shows this label. */
  private setKey(key: HTMLElement, label: string): void {
    if (this.keyLabels.get(key) === label) return;
    this.keyLabels.set(key, label);
    setRaisedKeyText(key, label);
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  // ── Update ──────────────────────────────────────────────────────

  /** Bring a demo's display up to date with the viewer, once a frame. */
  update(info: DemoViewerInfo): void {
    if (!this.container || this.reel) return;
    const progress = info.totalFrames > 1 ? info.currentFrame / (info.totalFrames - 1) : 0;
    this.render(progress, info.elapsedMs, info.durationMs, info.state);
    if (this.speedBtn) this.setKey(this.speedBtn, `${info.playbackSpeed}x`);
  }

  /** Bring a reel's display up to date with the reel, once a frame. */
  updateReel(info: ReelProgress): void {
    if (!this.container || !this.reel) return;
    this.render(info.progress, info.elapsedMs, info.totalMs, info.state);
    if (this.shotLabel) {
      const speed = info.speed < 0.99 ? ` · ${Math.round(info.speed * 100) / 100}x` : "";
      setText(this.shotLabel, `${info.isReplay ? "Replay" : "Highlight"} ${info.segment + 1}/${info.segments}${speed}`);
      this.shotLabel.classList.toggle("is-replay", info.isReplay);
    }
  }

  private render(progress: number, elapsedMs: number, totalMs: number, state: string): void {
    if (!this.container) return;
    // Runs every frame, paused or not, so each field is written only when it
    // changes: the clock moves once a second, the rest rarely.
    const percent = `${Math.max(0, Math.min(1, progress)) * 100}%`;
    if (percent !== this.lastPercent) {
      this.lastPercent = percent;
      if (this.timelineFill) this.timelineFill.style.width = percent;
      if (this.timelineHandle) this.timelineHandle.style.left = percent;
    }
    const playing = state === "playing";
    if (this.playPauseBtn) this.setKey(this.playPauseBtn, playing ? "❚❚" : "▶");
    const elapsedSec = Math.floor(elapsedMs / 1000);
    if (this.timeNow && elapsedSec !== this.lastElapsedSec) {
      this.lastElapsedSec = elapsedSec;
      this.timeNow.textContent = formatTime(elapsedMs);
    }
    if (this.timeTotal && totalMs !== this.lastTotalMs) {
      this.lastTotalMs = totalMs;
      this.timeTotal.textContent = ` / ${formatTime(totalMs)}`;
    }
    if (this.statusLabel) {
      setText(this.statusLabel, STATUS[state] ?? STATUS.idle);
      this.statusLabel.classList.toggle("is-playing", playing);
      this.statusLabel.classList.toggle("is-paused", state === "paused");
    }
    const idle = playing && !this.hovered && !this.isDragging && performance.now() - this.lastActivity > IDLE_AFTER_MS;
    this.container.classList.toggle("is-idle", idle);
    this.exitPlate?.classList.toggle("is-idle", idle);
  }

  /** Whose eyes the view can be behind; the followed one is gold. */
  setPlayerList(players: Array<{ entityId: string; name: string; isTarget: boolean }>): void {
    if (!this.playerList) return;
    const sig = players.map((p) => `${p.entityId}:${p.isTarget ? 1 : 0}:${p.name}`).join("|");
    if (sig === this._playerListSig) return;
    this._playerListSig = sig;

    this.playerList.replaceChildren();
    if (players.length === 0) return;
    this.playerList.append(el("span", "dvh-players-label", "POV"));
    for (const player of players) {
      const btn = barKey(player.name, `dvh-chip dvh-player${player.isTarget ? " is-target" : ""}`);
      btn.title = `Watch from ${player.name}`;
      btn.addEventListener("click", () => this._onPlayerSelect?.(player.entityId));
      this.playerList.appendChild(btn);
    }
  }

  /** Reflect whether the game HUD is switched on. */
  setGameHudVisible(visible: boolean): void {
    if (!this.hudBtn) return;
    this.hudBtn.classList.toggle("is-on", visible);
    this.hudBtn.setAttribute("aria-pressed", String(visible));
  }

  /** The HUD shows only from a player's eyes; the switch dims during other shots. */
  setGameHudAvailable(available: boolean): void {
    this.hudBtn?.classList.toggle("is-unavailable", !available);
  }

  /** Cover the picture for a transition: black or white, 0 clear – 1 covered. */
  setVeil(color: "black" | "white", opacity: number): void {
    if (!this.veil) return;
    const shown = Math.max(0, Math.min(1, opacity));
    this.veil.style.opacity = String(shown);
    this.veil.classList.toggle("is-white", color === "white");
  }

  /**
   * Blur the picture and show the game's logo over it, as a reel's two ends
   * have them; none clears both. The video export draws the same from
   * `ReelLogo`.
   */
  setBrand(brand: ReelBrand | null): void {
    const layer = this.brand;
    if (!layer) return;
    if (!brand) {
      if (!this.brandShown) return;
      this.brandShown = false;
      layer.style.display = "none";
      return;
    }
    this.brandShown = true;
    layer.style.display = "block";
    const blur = REEL_BLUR_PX * (window.innerHeight / 1080) * brand.blur;
    layer.style.setProperty("backdrop-filter", `blur(${blur.toFixed(2)}px)`);
    const logo = this.brandLogo;
    if (!logo) return;
    const pose = reelLogoPose(brand);
    const size = reelLogoSize(
      window.innerWidth,
      window.innerHeight,
      logo.naturalWidth && logo.naturalHeight ? logo.naturalWidth / logo.naturalHeight : 2,
    );
    logo.style.width = `${size.width}px`;
    logo.style.opacity = String(pose.opacity);
    logo.style.transform = `translate(-50%, -50%) rotate(${pose.rotateDeg}deg) skewX(${pose.skewDeg}deg) scale(${pose.scale})`;
  }

  /** Draw a reel's comic effects over the picture; none clears them. */
  setEffects(effects: ReelEffects | null): void {
    const canvas = this.effects;
    if (!canvas) return;
    const shown = effects !== null && hasReelEffects(effects);
    if (!shown && !this.effectsShown) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    // The canvas follows the window, at up to 1.5 device pixels per pixel
    const scale = Math.min(1.5, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(window.innerWidth * scale));
    const height = Math.max(1, Math.round(window.innerHeight * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    } else context.clearRect(0, 0, width, height);
    this.effectsShown = shown;
    if (shown) drawReelEffects(context, effects, width, height);
  }

  // ── Callbacks ───────────────────────────────────────────────────

  /** Mark the demo's frags and deaths under the seek bar; a click seeks to one. */
  setEvents(events: readonly DemoTimelineEvent[]): void {
    const lane = this.eventsLane;
    if (!lane) return;
    lane.replaceChildren(
      ...events.map((event) => {
        const mark = el("button", `dvh-event dvh-event--${event.kind}`);
        mark.type = "button";
        mark.style.left = `${Math.max(0, Math.min(1, event.progress)) * 100}%`;
        mark.title = event.label;
        mark.setAttribute("aria-label", event.label);
        mark.addEventListener("click", () => this._onSeek?.(event.seekTo));
        return mark;
      }),
    );
  }

  onSeek(callback: (progress: number) => void): void {
    this._onSeek = callback;
  }

  onPlayPause(callback: () => void): void {
    this._onPlayPause = callback;
  }

  onSpeedChange(callback: () => void): void {
    this._onSpeedChange = callback;
  }

  onHudToggle(callback: () => void): void {
    this._onHudToggle = callback;
  }

  onPlayerSelect(callback: (entityId: string) => void): void {
    this._onPlayerSelect = callback;
  }

  onExit(callback: () => void): void {
    this._onExit = callback;
  }

  onPrev(callback: () => void): void {
    this._onPrev = callback;
  }

  onNext(callback: () => void): void {
    this._onNext = callback;
  }

  onReplay(callback: () => void): void {
    this._onReplay = callback;
  }

  /**
   * After the closing fade to black of a reel or a demo, fade in its two keys:
   * Replay and Exit. They go again as soon as playback moves on.
   */
  setReelEnded(ended: boolean): void {
    this.endKeys?.classList.toggle("is-shown", ended);
  }

  /**
   * The reel's opening card: who against whom, cut like the scoreboard. Each
   * team is a slab under its plate; a duel's players are a slab each; a
   * free-for-all is one slab of everyone.
   */
  setTitle(title: ReelTitle | null): void {
    const card = this.titleCard;
    if (!card) return;
    card.replaceChildren();
    if (!title) return;
    const kind = title.sides.length === 1 ? "everyone" : title.sides.some((s) => s.label) ? "teams" : "duel";
    const sides = el("div", `dvh-title-sides is-${kind}`);
    title.sides.forEach((side, i) => {
      if (i > 0) sides.append(el("span", "dvh-title-vs", "vs"));
      const slab = el("div", "dvh-title-slab");
      if (side.team) slab.dataset.team = side.team;
      if (side.label) slab.append(el("div", "dvh-title-team", side.label));
      const rows = el("div", "dvh-title-rows");
      for (const name of side.names) rows.append(el("div", "dvh-title-name", name));
      if (title.more > 0 && kind === "everyone")
        rows.append(el("div", "dvh-title-name is-more", `+${title.more} more`));
      rows.style.setProperty("--dvh-rows", String(Math.ceil(rows.childElementCount / 2)));
      slab.append(rows);
      sides.append(slab);
    });
    card.append(sides);
  }

  /** Show the opening card: over a reel's opening black, or a demo's first seconds; it fades as it goes. */
  setTitleVisible(visible: boolean): void {
    this.titleCard?.classList.toggle("is-shown", visible);
  }

  /** How the match went, shown with the end keys. */
  setEndCard(summary: EndCard | null): void {
    const card = this.endCard;
    if (!card) return;
    card.replaceChildren();
    if (!summary) return;
    for (const { label, value } of summary.chips) {
      const line = el("div", "dvh-end-chip");
      line.append(el("span", "dvh-end-label", label), el("span", "dvh-end-value", value));
      card.append(line);
    }
    card.append(el("div", "dvh-end-counts", summary.counts));
  }

  // ── Visibility ──────────────────────────────────────────────────

  show(): void {
    document.body.classList.remove("dvh-clean");
    if (this.container) this.container.style.display = "flex";
    if (this.exitPlate) this.exitPlate.style.display = "";
  }

  /**
   * The clean view (H): nothing over the picture but the picture, for
   * recording. The controls, the exit plate and the mouse pointer go; a
   * reel's title and end cards and its comic effects are part of the video and
   * stay.
   */
  hide(): void {
    document.body.classList.add("dvh-clean");
    if (this.container) this.container.style.display = "none";
    if (this.exitPlate) this.exitPlate.style.display = "none";
  }

  dispose(): void {
    document.body.classList.remove("dvh-clean");
    this.listeners.abort();
    this.container?.remove();
    this.exitPlate?.remove();
    this.veil?.remove();
    this.veil = null;
    this.effects?.remove();
    this.effects = null;
    this.brand?.remove();
    this.brand = null;
    this.brandLogo = null;
    this.endKeys?.remove();
    this.endKeys = null;
    this.endCard = null;
    this.titleCard?.remove();
    this.titleCard = null;
    this.container = null;
    this.exitPlate = null;
    this.timeline = null;
    this.timelineFill = null;
    this.timelineHandle = null;
    this.marks = null;
    this.playPauseBtn = null;
    this.prevBtn = null;
    this.nextBtn = null;
    this.speedBtn = null;
    this.hudBtn = null;
    this.minimizeBtn = null;
    this.timeNow = null;
    this.timeTotal = null;
    this.playerList = null;
    this.shotLabel = null;
    this.statusLabel = null;
    this._onSeek = null;
    this._onPlayPause = null;
    this._onSpeedChange = null;
    this._onPlayerSelect = null;
    this._onHudToggle = null;
    this._onExit = null;
    this._onPrev = null;
    this._onNext = null;
    this._onReplay = null;
    UIStyles.removeCSS("demo-viewer-hud");
  }
}
