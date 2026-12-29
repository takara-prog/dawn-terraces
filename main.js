// main.js — 12「夜明けの棚田」の起動と遊びの流れ
//
// 目的: 水の計算（GPU か CPU）と絵を用意し、面を読み込み、操作（掘る・盛る）を地形へ渡し、
//       田んぼの満ち具合からクリアを判定し、音・星・記録を扱う。
// 他ファイルとの関係（このファイルは「つなぐ役」だけを持つ）:
//   - 水: simulation_gpu.js / simulation_cpu.js   絵: renderer_gpu.js / renderer_canvas.js / overlay_canvas.js
//   - 面: levels.js（手作り）/ level_generator.js（自動）＋ verified_level_seeds.js（確かめ済みの種）
//         ＋ level_verifier_worker.js（使い切ったあと、裏でボット確認）
//   - 判定: paddy_rules.js   土の崩れ: soil_collapse.js   水車と水門: water_machines.js
//   - 一手戻す: stroke_history.js   景色: scenery.js   画面の部品: hud.js   音: audio.js
// 確認用の入口: window.__DAWN_TERRACES__（手本を当てる・状態を読む。画面なしの確認で使う）
// URL の指定（確認用）: ?engine=cpu で予備の CPU 版を強制、?speed=4 で水を4倍速に。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, GPU_GRID_SPACING_CELLS, CPU_GRID_SPACING_CELLS,
  GPU_MAXIMUM_PARTICLE_COUNT, CPU_MAXIMUM_PARTICLE_COUNT, SIMULATION_SECONDS_PER_FRAME,
  CLEAR_HOLD_SECONDS, PADDY_FILL_RATIO_REQUIRED, BRUSH_RADIUS_CELLS,
} from "./shared_constants.js";
import { TerrainGrid } from "./terrain.js";
import { SoilCollapse } from "./soil_collapse.js";
import { WaterMachines } from "./water_machines.js";
import { StrokeHistory } from "./stroke_history.js";
import { readScenery } from "./scenery.js";
import { createHandmadeLevel, HANDMADE_LEVEL_COUNT } from "./levels.js";
import { generateLevel } from "./level_generator.js";
import { VERIFIED_LEVEL_SEEDS, LAST_CHECKED_SEED } from "./verified_level_seeds.js";
import { applyReferenceStrokes, listReferenceStrokesFor } from "./level_verifier.js";
import { computePaddyFillRatios, areAllPaddiesFilled, computeStarCount, listProtectedCircles } from "./paddy_rules.js";
import { GameHud } from "./hud.js";
import { GameOverlay } from "./overlay_canvas.js";
import { WaterAudio } from "./audio.js";

/** 記録の保存場所（このブラウザの中だけ。外には出ない） */
const PROGRESS_STORAGE_KEY = "dawn_terraces_progress_v1";
/** CPU 版で田んぼと水車の粒を数える間隔（フレーム）。毎フレームだと重い */
const CPU_COUNT_INTERVAL_FRAMES = 6;
/** 苗の育つ速さ（1秒あたり） */
const SEEDLING_GROWTH_PER_SECOND = 0.5;
/** 空の明るさが追いつく速さ（1秒あたり） */
const DAWN_EASING_PER_SECOND = 1.2;
/** 描画1回で進める時間の上限（秒）。重くて描画が遅れたとき、遅れを取り戻そうとしてさらに重くなるのを防ぐ */
const MAXIMUM_SECONDS_PER_RENDER = SIMULATION_SECONDS_PER_FRAME * 1.1;
/** 夜明けの景色だけを見せてから、クリアの札を出すまでの時間（秒） */
const CLEAR_CARD_DELAY_SECONDS = 2.5;
/** ドラッグ中に筆を置く間隔（世界セル） */
const STROKE_SPACING_CELLS = 2;
/** ボットに前もって確かめておいてもらう自動の面の数（同梱の一覧の残りがこれ以下になったら、裏の確認を始める） */
const GENERATED_LEVEL_BUFFER_COUNT = 2;

const urlParameters = new URLSearchParams(location.search);
const simulationFramesPerRender = Math.max(1, Math.min(8, Number(urlParameters.get("speed")) || 1));

// ---------------- 状態 ----------------
/** 遊びで書き換える地形（面を変えるたびに中身だけ入れ替える。GPU のバッファを作り直さないため） */
const playTerrain = new TerrainGrid();
/** 掘った・盛った後の、支えのない土の崩れ */
const soilCollapse = new SoilCollapse(playTerrain);
/** なぞり1回ごとの控え（一手戻す） */
const strokeHistory = new StrokeHistory(playTerrain);
const gameState = {
  levelKind: "handmade",          // "handmade" | "generated"
  handmadeLevelIndex: 0,
  generatedSeed: null,
  levelState: null,               // levels.js / level_generator.js の面の状態
  scenery: null,                  // scenery.js の景色
  waterMachines: null,            // water_machines.js の水車と水門（無い面では空）
  wheelMovingWater: [],           // 水車ごとの、最後に計った流れの強さ
  protectedCircles: [],           // 土を盛れない円（湧き口・水車）
  isReferenceShown: false,        // 手本の輪を見せているか
  referenceDugCellCount: 1,
  soilBagCells: 0,
  dugCellCount: 0,
  toolMode: "dig",
  isCleared: false,
  filledSinceSeconds: null,
  elapsedSeconds: 0,
  paddyFillRatios: [],
  paddyGrowthValues: [],
  paddyWasFilled: [],
  dawnProgress: 0,
  frameNumber: 0,
  waitingClearResult: null,       // クリアの札に出す内容（札を出すのを待っている間だけ入る）
  clearCardWaitSeconds: 0,        // 札を出すまでの残り時間（秒）
};
const pointerState = {
  worldPosition: null, dragToolMode: "dig", lastStrokePosition: null, warnedEmptyBag: false,
  activePointerIdentifier: null,  // なぞっている最中の指（マウス）の番号。null なら、なぞっていない
  hasStrokeChangedTerrain: false, // このなぞりで土が動いたか（一手戻すに覚えるかどうか）
  get isDragging() { return this.activePointerIdentifier !== null; },
};

const hud = new GameHud({
  onToolSelected: (toolMode) => setToolMode(toolMode),
  onUndoStroke: () => undoLastStroke(),
  onToggleReference: () => setReferenceShown(!gameState.isReferenceShown),
  onRefillWater: () => refillWater(),
  onRestartLevel: () => restartLevel(),
  onOpenLevelList: () => hud.showLevelList(buildHandmadeSummaries()),
  onToggleSound: () => toggleSound(),
  onNextLevel: () => goToNextLevel(),
  onSelectHandmadeLevel: (levelIndex) => loadHandmadeLevel(levelIndex),
  onStartGeneratedLevels: () => startGeneratedLevel(),
});
const overlay = new GameOverlay(document.getElementById("overlay-canvas"));
const worldCanvas = document.getElementById("world-canvas");
const overlayCanvas = document.getElementById("overlay-canvas");
const waterAudio = new WaterAudio();
let waterEngine = null; // { simulation, renderer, isGpu }

// ---------------- 記録 ----------------
function readProgress() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(PROGRESS_STORAGE_KEY) || "null"); }
  catch (error) { console.warn("[棚田] 記録を読めませんでした。新しく始めます:", error); }
  // 面の数が増えた（5 → 12）ので、足りない分は「まだ」の 0 で埋める
  const storedStars = Array.isArray(stored?.handmadeBestStars) ? stored.handmadeBestStars : [];
  return {
    handmadeBestStars: Array.from({ length: HANDMADE_LEVEL_COUNT }, (_, levelIndex) => Number(storedStars[levelIndex]) || 0),
    generatedClearedCount: Number(stored?.generatedClearedCount) || 0,
    nextGeneratedSeed: Number(stored?.nextGeneratedSeed) || 1,
    isMuted: stored?.isMuted === true,
  };
}
function writeProgress(progress) {
  try { localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(progress)); }
  catch (error) { console.warn("[棚田] 記録を保存できませんでした（遊びは続けられます）:", error); }
}
const progress = readProgress();

function buildHandmadeSummaries() {
  return [...Array(HANDMADE_LEVEL_COUNT).keys()].map((levelIndex) => ({
    levelName: createHandmadeLevel(levelIndex).levelName,
    bestStarCount: progress.handmadeBestStars[levelIndex] || 0,
  }));
}

// ---------------- 水の計算と絵の用意 ----------------
/**
 * WebGPU が使えれば GPU 版、使えなければ予備の CPU 版を用意する。
 * 失敗の理由はコンソールに残し、画面の下の帯にどちらで動いているかを出す。
 */
/**
 * 【アーティファクト版の追加】軽い版（CPU 版）を使うかどうか。
 * アーティファクトのリンクには ?engine=cpu を付けられないため、
 * 「#light」の印か、このブラウザに覚えた選択（下の帯の切り替えボタンで保存）でも決められるようにする。
 * 保存できないブラウザでも、#light の印だけで動く。
 */
const ENGINE_PREFERENCE_STORAGE_KEY = "dawn_terraces_engine_preference_v1";
function readLightEnginePreference() {
  if (urlParameters.get("engine") === "cpu" || location.hash === "#light") return true;
  // 覚えた選択があればそれに従う。なければ、指で操作する端末（スマホ・タブレット）は軽い版で始める
  const isTouchDevice = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  try {
    const saved = localStorage.getItem(ENGINE_PREFERENCE_STORAGE_KEY);
    if (saved === "cpu") return true;
    if (saved === "gpu") return false;
  } catch (error) { /* 保存できないブラウザでは端末の種類で決める */ }
  return isTouchDevice;
}
/** 切り替えボタン: 選択を覚えて、ページを読み込み直す（水の計算は途中で差し替えられないため） */
function switchEngineAndReload(useLightEngine) {
  try { localStorage.setItem(ENGINE_PREFERENCE_STORAGE_KEY, useLightEngine ? "cpu" : "gpu"); }
  catch (error) { console.warn("[棚田] 選択を保存できませんでした。#light の印で切り替えます:", error); }
  if (useLightEngine) location.hash = "light";
  else if (location.hash === "#light") history.replaceState(null, "", location.pathname + location.search);
  location.reload();
}

async function createWaterEngine() {
  const forceCpu = readLightEnginePreference();
  if (!forceCpu && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("GPU アダプターが見つからない");
      const device = await adapter.requestDevice();
      device.lost.then((lostInfo) => {
        console.error("[棚田] GPU が失われました:", lostInfo.message);
        hud.setEngineBadge("GPU が止まりました。ページを読み込み直してください。");
      });
      const { GpuWaterSimulation } = await import("./simulation_gpu.js");
      const { GpuTerrainWaterRenderer } = await import("./renderer_gpu.js");
      const simulation = new GpuWaterSimulation({ device, terrain: playTerrain, gridSpacingCells: GPU_GRID_SPACING_CELLS, maximumParticleCount: GPU_MAXIMUM_PARTICLE_COUNT });
      const renderer = new GpuTerrainWaterRenderer({ device, canvas: worldCanvas, simulation });
      return { simulation, renderer, isGpu: true };
    } catch (error) {
      console.warn("[棚田] WebGPU を使えないため、予備の CPU 版で動かします:", error);
    }
  }
  const { CpuWaterSimulation } = await import("./simulation_cpu.js");
  const { CanvasTerrainWaterRenderer } = await import("./renderer_canvas.js");
  const simulation = new CpuWaterSimulation({ terrain: playTerrain, gridSpacingCells: CPU_GRID_SPACING_CELLS, maximumParticleCount: CPU_MAXIMUM_PARTICLE_COUNT });
  const renderer = new CanvasTerrainWaterRenderer({ canvas: worldCanvas, simulation, terrain: playTerrain });
  return { simulation, renderer, isGpu: false };
}

/** canvas の画素数を、表示の大きさに合わせる（GPU 版は細かく、CPU 版は軽く） */
function resizeCanvases() {
  const frameElement = document.getElementById("canvas-frame");
  const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
  const cssWidth = frameElement.clientWidth;
  const cssHeight = frameElement.clientHeight;
  overlayCanvas.width = Math.round(cssWidth * pixelRatio);
  overlayCanvas.height = Math.round(cssHeight * pixelRatio);
  const worldPixelRatio = waterEngine && !waterEngine.isGpu ? 1 : pixelRatio;
  worldCanvas.width = Math.max(1, Math.round(cssWidth * worldPixelRatio));
  worldCanvas.height = Math.max(1, Math.round(cssHeight * worldPixelRatio));
}

// ---------------- 面の読み込み ----------------
/** 面の状態を遊びに入れる（地形を写し、水を消し、数字を戻す） */
function startLevel(levelState) {
  gameState.levelState = levelState;
  playTerrain.materialCells.set(levelState.terrain.materialCells);
  playTerrain.markChanged();
  soilCollapse.reset();
  const referenceTerrain = levelState.terrain.cloneTerrain();
  gameState.referenceDugCellCount = applyReferenceStrokes(referenceTerrain, levelState).dugCellCount;

  const simulation = waterEngine.simulation;
  simulation.removeAllWater();
  simulation.setSprings(levelState.springs);
  const waterMachines = new WaterMachines({ terrain: playTerrain, soilCollapse, waterWheels: levelState.waterWheels, gates: levelState.gates });
  // GPU 版は、数える枠を先に渡しておく（CPU 版は、数えるときに渡す）
  if (waterEngine.isGpu) simulation.setCountingZones(levelState.paddyRectangles, waterMachines.wheelRectangles);

  const paddyCount = levelState.paddyRectangles.length;
  Object.assign(gameState, {
    soilBagCells: 0, dugCellCount: 0, isCleared: false, filledSinceSeconds: null, elapsedSeconds: 0,
    paddyFillRatios: new Array(paddyCount).fill(0), paddyGrowthValues: new Array(paddyCount).fill(0),
    paddyWasFilled: new Array(paddyCount).fill(false), dawnProgress: 0,
    waitingClearResult: null, clearCardWaitSeconds: 0,
    waterMachines, wheelMovingWater: [], scenery: readScenery(levelState.sceneryName), protectedCircles: listProtectedCircles(levelState),
  });
  strokeHistory.clear();
  hud.setUndoAvailable(false);
  setReferenceShown(false);
  pointerState.warnedEmptyBag = false;
  pointerState.activePointerIdentifier = null; // なぞっている途中で面が変わったら、そのなぞりは終わりにする
  hud.setLevelInfo(levelState.levelName, levelState.hintText);
  hud.setSoilCounts(0, 0);
  hud.hideClearCard();
  hud.setWaitingCardVisible(false);
  console.info(`[棚田] 面を開始: ${levelState.levelName}（手本の土 ${gameState.referenceDugCellCount}）`);
}

function loadHandmadeLevel(levelIndex) {
  // 自動の面を待っている途中で手作りの面を選んだら、待つのをやめる（やめないと、確認が終わった瞬間に勝手に切り替わる）
  isWaitingForGeneratedLevel = false;
  gameState.levelKind = "handmade";
  gameState.handmadeLevelIndex = levelIndex;
  startLevel(createHandmadeLevel(levelIndex));
}

function restartLevel() {
  if (gameState.levelKind === "generated" && gameState.generatedSeed !== null) startLevel(generateLevel(gameState.generatedSeed));
  else loadHandmadeLevel(gameState.handmadeLevelIndex);
}

function refillWater() {
  waterEngine.simulation.removeAllWater();
  gameState.filledSinceSeconds = null;
}

// ---------------- 自動でつくる面 ----------------
// はじめは、前もって確かめて同梱した種（verified_level_seeds.js）を順に出すので、待ち時間がない。
// 使い切りそうになったら、その続きの種を裏でボットに確かめてもらう。
const verifiedGeneratedSeeds = [];
let isWaitingForGeneratedLevel = false;
let nextSeedToVerify = Math.max(progress.nextGeneratedSeed, LAST_CHECKED_SEED + 1);
let verificationWorker = null;
let isWorkerBusy = false;

/** まだ遊んでいない、同梱の種 */
function listRemainingBundledSeeds() {
  return VERIFIED_LEVEL_SEEDS.filter((seed) => seed >= progress.nextGeneratedSeed);
}

/** 次に遊ぶ種を1つ取り出す。無ければ null */
function takeNextGeneratedSeed() {
  return listRemainingBundledSeeds()[0] ?? verifiedGeneratedSeeds.shift() ?? null;
}

/** 同梱の種が残り少なければ、裏の確認を始める（すでに始めていれば何もしない） */
function startVerificationWorkerIfNeeded() {
  if (verificationWorker || listRemainingBundledSeeds().length > GENERATED_LEVEL_BUFFER_COUNT) return;
  try {
    verificationWorker = new Worker(new URL("./level_verifier_worker.js", import.meta.url), { type: "module" });
  } catch (error) {
    console.error("[棚田] 裏方（ボット）を起動できません:", error);
    hud.setGeneratedStatus("このブラウザでは自動の面を確かめられません。");
    return;
  }
  verificationWorker.addEventListener("message", (messageEvent) => {
    const message = messageEvent.data;
    isWorkerBusy = false;
    if (message.type === "verified") {
      verifiedGeneratedSeeds.push(message.seed);
      console.info(`[棚田] ボット: 種 ${message.seed} は合格（${message.reasonText}）`);
    } else if (message.type === "rejected") {
      console.info(`[棚田] ボット: 種 ${message.seed} は不合格（${message.reasonText}）→ 次の種へ`);
    } else if (message.type === "failed") {
      console.error("[棚田] ボットが失敗:", message.errorText);
    }
    updateGeneratedStatus();
    if (isWaitingForGeneratedLevel && verifiedGeneratedSeeds.length > 0) { isWaitingForGeneratedLevel = false; startGeneratedLevel(); }
    requestMoreVerification();
  });
  requestMoreVerification();
}

function requestMoreVerification() {
  if (!verificationWorker || isWorkerBusy || verifiedGeneratedSeeds.length >= GENERATED_LEVEL_BUFFER_COUNT) return;
  isWorkerBusy = true;
  verificationWorker.postMessage({ type: "verify", seed: nextSeedToVerify });
  nextSeedToVerify += 1;
}

function updateGeneratedStatus() {
  const waitingLevelCount = listRemainingBundledSeeds().length + verifiedGeneratedSeeds.length;
  hud.setGeneratedStatus(waitingLevelCount > 0
    ? `ボットが確かめた面が ${waitingLevelCount} つ待っています。これまでに ${progress.generatedClearedCount} 枚ひらきました。`
    : "ボットが面を確かめています…");
}

function startGeneratedLevel() {
  hud.hideLevelList();
  const seed = takeNextGeneratedSeed();
  if (seed === null) {
    isWaitingForGeneratedLevel = true;
    hud.setWaitingCardVisible(true);
    hud.hideClearCard();
    startVerificationWorkerIfNeeded();
    requestMoreVerification();
    return;
  }
  gameState.levelKind = "generated";
  gameState.generatedSeed = seed;
  progress.nextGeneratedSeed = Math.max(progress.nextGeneratedSeed, seed + 1);
  writeProgress(progress);
  startLevel(generateLevel(seed));
  startVerificationWorkerIfNeeded();
  updateGeneratedStatus();
  requestMoreVerification();
}

function goToNextLevel() {
  if (gameState.levelKind === "handmade" && gameState.handmadeLevelIndex + 1 < HANDMADE_LEVEL_COUNT) loadHandmadeLevel(gameState.handmadeLevelIndex + 1);
  else startGeneratedLevel();
}

// ---------------- 操作 ----------------
function setToolMode(toolMode) {
  gameState.toolMode = toolMode;
  hud.setToolMode(toolMode);
}

/** 手本の輪を見せる・隠す（星は減らさない。詰まったままより、見て次へ進めるほうがよい） */
function setReferenceShown(isShown) {
  gameState.isReferenceShown = isShown;
  hud.setReferenceShown(isShown);
}

/** いま見せる手本の筆：水門が開いた後の手本がある面では、開いたら続きの手本に切り替える */
function listCurrentReferenceStrokes() {
  const { levelState, waterMachines } = gameState;
  for (let gateIndex = levelState.gates.length - 1; gateIndex >= 0; gateIndex--) {
    if (!waterMachines.isGateOpen(gateIndex)) continue;
    const strokesAfterGate = listReferenceStrokesFor(levelState, gateIndex);
    if (strokesAfterGate.length > 0) return strokesAfterGate;
  }
  return listReferenceStrokesFor(levelState, null);
}

/** 最後のひとなぞりを取り消す（水と、開いた水門はそのまま） */
function undoLastStroke() {
  if (gameState.isCleared || pointerState.isDragging) return;
  const restoredCounts = strokeHistory.undoLastStroke();
  if (!restoredCounts) return;
  Object.assign(gameState, restoredCounts);
  hud.setSoilCounts(gameState.soilBagCells, gameState.dugCellCount);
  hud.setUndoAvailable(strokeHistory.canUndo);
  // 崩れている途中の土も控えの形に戻ったので、数え直してから、支えの無い土を探し直す
  soilCollapse.reset();
  soilCollapse.noteSupportRemoved({ left: 0, top: 0, right: WORLD_WIDTH_CELLS, bottom: WORLD_HEIGHT_CELLS });
}

function toggleSound() {
  waterAudio.startAudio();
  progress.isMuted = !progress.isMuted;
  waterAudio.setMuted(progress.isMuted);
  hud.setSoundMuted(progress.isMuted);
  writeProgress(progress);
}

/** 画面の座標 → 世界のセル座標 */
function toWorldPosition(pointerEvent) {
  const bounds = overlayCanvas.getBoundingClientRect();
  return {
    x: (pointerEvent.clientX - bounds.left) / bounds.width * WORLD_WIDTH_CELLS,
    y: (pointerEvent.clientY - bounds.top) / bounds.height * WORLD_HEIGHT_CELLS,
  };
}

/** 筆を1回置く（掘る・盛る） */
function applyStrokeAt(worldPosition, toolMode) {
  if (gameState.isCleared || !gameState.levelState) return;
  const outcome = playTerrain.applyBrushStroke({
    mode: toolMode, centerX: worldPosition.x, centerY: worldPosition.y, radiusCells: BRUSH_RADIUS_CELLS,
    soilBagCells: gameState.soilBagCells, protectedCircles: gameState.protectedCircles,
  });
  gameState.soilBagCells = outcome.soilBagCells;
  if (outcome.changedCellCount > 0) {
    pointerState.hasStrokeChangedTerrain = true;
    soilCollapse.noteBrushStroke(worldPosition.x, worldPosition.y, BRUSH_RADIUS_CELLS);
    if (toolMode === "dig") {
      gameState.dugCellCount += outcome.changedCellCount;
      waterAudio.playDig();
      restoreHintAfterEmptyBagWarning();
    } else {
      waterAudio.playPlace();
    }
    hud.setSoilCounts(gameState.soilBagCells, gameState.dugCellCount);
  } else if (toolMode === "place" && gameState.soilBagCells === 0 && !pointerState.warnedEmptyBag) {
    pointerState.warnedEmptyBag = true;
    hud.setLevelInfo(gameState.levelState.levelName, "土袋が空です。先にどこかを掘ると、その土を盛れます。");
  }
}

/** 「土袋が空です」の知らせを、土が手に入ったら元のヒントに戻す */
function restoreHintAfterEmptyBagWarning() {
  if (!pointerState.warnedEmptyBag) return;
  pointerState.warnedEmptyBag = false;
  hud.setLevelInfo(gameState.levelState.levelName, gameState.levelState.hintText);
}

overlayCanvas.addEventListener("contextmenu", (event) => event.preventDefault());
overlayCanvas.addEventListener("pointerdown", (event) => {
  // 2本目の指は使わない（混ぜると、2本の指の間を行き来する線になってしまう）
  if (pointerState.isDragging || !gameState.levelState) return;
  waterAudio.startAudio();
  overlayCanvas.setPointerCapture(event.pointerId);
  pointerState.activePointerIdentifier = event.pointerId;
  pointerState.hasStrokeChangedTerrain = false;
  strokeHistory.beginStroke(gameState);
  pointerState.dragToolMode = event.button === 2 ? (gameState.toolMode === "dig" ? "place" : "dig") : gameState.toolMode;
  pointerState.worldPosition = toWorldPosition(event);
  pointerState.lastStrokePosition = pointerState.worldPosition;
  applyStrokeAt(pointerState.worldPosition, pointerState.dragToolMode);
});
overlayCanvas.addEventListener("pointermove", (event) => {
  if (pointerState.isDragging && event.pointerId !== pointerState.activePointerIdentifier) return;
  pointerState.worldPosition = toWorldPosition(event);
  if (!pointerState.isDragging) return;
  // 速く動かしても筆が途切れないよう、前の位置から間を埋める
  const from = pointerState.lastStrokePosition;
  const to = pointerState.worldPosition;
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const stepCount = Math.floor(distance / STROKE_SPACING_CELLS);
  for (let stepIndex = 1; stepIndex <= stepCount; stepIndex++) {
    const amount = stepIndex / stepCount;
    applyStrokeAt({ x: from.x + (to.x - from.x) * amount, y: from.y + (to.y - from.y) * amount }, pointerState.dragToolMode);
  }
  if (stepCount > 0) pointerState.lastStrokePosition = to;
});
/** なぞり終わり。土が動いていれば、一手として覚える */
function endDrag(event) {
  if (event.pointerId !== pointerState.activePointerIdentifier) return;
  pointerState.activePointerIdentifier = null;
  strokeHistory.endStroke(pointerState.hasStrokeChangedTerrain);
  hud.setUndoAvailable(strokeHistory.canUndo && !gameState.isCleared);
  if (event.pointerType === "touch") pointerState.worldPosition = null; // 指を離したら、筆の輪も消す
}
overlayCanvas.addEventListener("pointerup", endDrag);
overlayCanvas.addEventListener("pointercancel", endDrag);
overlayCanvas.addEventListener("pointerleave", () => { if (!pointerState.isDragging) pointerState.worldPosition = null; });

window.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const pressedKey = event.key.toLowerCase();
  if (pressedKey === "z" && !event.altKey) { undoLastStroke(); return; } // Ctrl+Z でも戻せる
  if (event.ctrlKey || event.metaKey || event.altKey) return;            // ブラウザの操作（Ctrl+R など）は邪魔しない
  if (pressedKey === "1") setToolMode("dig");
  else if (pressedKey === "2") setToolMode("place");
  else if (pressedKey === "h") setReferenceShown(!gameState.isReferenceShown);
  else if (pressedKey === "r") restartLevel();
  else if (pressedKey === "w") refillWater();
});

// ---------------- 毎フレーム ----------------
function updateJudgement(frameSeconds) {
  const levelState = gameState.levelState;
  const simulation = waterEngine.simulation;
  let particleCountList = null;
  if (waterEngine.isGpu) particleCountList = simulation.readPaddyCounts();
  else if (gameState.frameNumber % CPU_COUNT_INTERVAL_FRAMES === 0) particleCountList = simulation.countParticlesInRectangles(levelState.paddyRectangles);
  if (particleCountList) {
    gameState.paddyFillRatios = computePaddyFillRatios(playTerrain, levelState.paddyRectangles, particleCountList, simulation.particleAreaCells);
  }

  // 田んぼが満ちた瞬間に鈴、満ちている間は苗が育つ
  gameState.paddyFillRatios.forEach((fillRatio, paddyIndex) => {
    const isFilled = fillRatio >= PADDY_FILL_RATIO_REQUIRED;
    if (isFilled && !gameState.paddyWasFilled[paddyIndex]) waterAudio.playPaddyFilled(paddyIndex);
    gameState.paddyWasFilled[paddyIndex] = isFilled || gameState.paddyWasFilled[paddyIndex];
    const growthDirection = isFilled ? 1 : -0.3;
    gameState.paddyGrowthValues[paddyIndex] = Math.max(0, Math.min(1, gameState.paddyGrowthValues[paddyIndex] + growthDirection * SEEDLING_GROWTH_PER_SECOND * frameSeconds));
  });

  // 空：満ちた割合で夜明けに近づく
  const averageProgress = gameState.paddyFillRatios.reduce((sum, fillRatio) => sum + Math.min(1, fillRatio / PADDY_FILL_RATIO_REQUIRED), 0)
    / Math.max(1, gameState.paddyFillRatios.length);
  const dawnTarget = gameState.isCleared ? 1 : averageProgress * 0.8;
  gameState.dawnProgress += (dawnTarget - gameState.dawnProgress) * Math.min(1, DAWN_EASING_PER_SECOND * frameSeconds);

  // クリア：全部の田んぼが続けて満ちている
  if (!gameState.isCleared) {
    if (areAllPaddiesFilled(gameState.paddyFillRatios)) {
      if (gameState.filledSinceSeconds === null) gameState.filledSinceSeconds = gameState.elapsedSeconds;
      if (gameState.elapsedSeconds - gameState.filledSinceSeconds >= CLEAR_HOLD_SECONDS) onLevelCleared();
    } else {
      gameState.filledSinceSeconds = null;
    }
  }
  waterAudio.setFlowIntensity(Math.min(1, 0.25 + (simulation.activeParticleCount * simulation.particleAreaCells) / 6000));
}

/** 水車を回し、水門を開ける。音も鳴らす */
function advanceWaterMachines(elapsedSeconds) {
  const { waterMachines } = gameState;
  if (waterMachines.wheelStates.length === 0) return;
  const simulation = waterEngine.simulation;
  if (waterEngine.isGpu) gameState.wheelMovingWater = simulation.readWheelMovingWater();
  else if (gameState.frameNumber % CPU_COUNT_INTERVAL_FRAMES === 0) {
    gameState.wheelMovingWater = simulation.measureMovingWaterInRectangles(waterMachines.wheelRectangles);
  }
  const { fullyOpenedGateCount, finishedHalfTurnCount } = waterMachines.advance(elapsedSeconds, gameState.wheelMovingWater);
  if (finishedHalfTurnCount > 0) waterAudio.playWheelKnock();
  if (fullyOpenedGateCount > 0) waterAudio.playGateOpened();
}

function onLevelCleared() {
  gameState.isCleared = true;
  hud.setUndoAvailable(false);
  const starCount = computeStarCount(gameState.dugCellCount, gameState.referenceDugCellCount);
  if (gameState.levelKind === "handmade") {
    progress.handmadeBestStars[gameState.handmadeLevelIndex] = Math.max(progress.handmadeBestStars[gameState.handmadeLevelIndex] || 0, starCount);
  } else {
    progress.generatedClearedCount += 1;
  }
  writeProgress(progress);
  waterAudio.playDawn();
  gameState.waitingClearResult = {
    levelName: gameState.levelState.levelName, starCount,
    dugCellCount: gameState.dugCellCount, referenceDugCellCount: gameState.referenceDugCellCount, elapsedSeconds: gameState.elapsedSeconds,
  };
  gameState.clearCardWaitSeconds = CLEAR_CARD_DELAY_SECONDS;
  console.info(`[棚田] クリア: ${gameState.levelState.levelName} 星 ${starCount}（土 ${gameState.dugCellCount} / 手本 ${gameState.referenceDugCellCount}・${gameState.elapsedSeconds.toFixed(1)}s）`);
}

/** 夜明けの景色を見せ終わったら、クリアの札を出す */
function updateClearCard(frameSeconds) {
  if (!gameState.waitingClearResult) return;
  gameState.clearCardWaitSeconds -= frameSeconds;
  if (gameState.clearCardWaitSeconds > 0) return;
  hud.showClearCard(gameState.waitingClearResult);
  gameState.waitingClearResult = null;
}

/** まだ水に使っていない時間（計算1刻みに満たない端数を、次の描画へ持ち越す） */
let pendingWaterSeconds = 0;

/**
 * 水を、渡された時間ぶん進める。
 * 計算は「1刻み」の整数倍でしか進まず、advanceFrame() は端数を切り上げる。そのまま渡すと
 * 画面の更新が速いほど水が速くなるので、整数倍だけを頼み、端数は持ち越す。
 */
function advanceWater(elapsedSeconds) {
  const simulation = waterEngine.simulation;
  pendingWaterSeconds += elapsedSeconds;
  const requestedStepCount = Math.floor(pendingWaterSeconds / simulation.timeStepSeconds);
  if (requestedStepCount < 1) return;
  // 半刻み短く頼む（小数の誤差で1刻み多く切り上がるのを防ぐ。切り上げの結果は requestedStepCount になる）
  const finishedStepCount = simulation.advanceFrame((requestedStepCount - 0.5) * simulation.timeStepSeconds);
  pendingWaterSeconds = Math.max(0, pendingWaterSeconds - finishedStepCount * simulation.timeStepSeconds);
}

/** 崩れる土を進め、着地したら音を鳴らす */
function advanceSoil(elapsedSeconds) {
  const isSoilHeld = pointerState.isDragging && pointerState.dragToolMode === "place";
  const { landedCellCount } = soilCollapse.advance(elapsedSeconds, isSoilHeld);
  if (landedCellCount > 0) waterAudio.playPlace();
}

let animationStartTime = performance.now();
let previousFrameTimestamp = null;
/** @param {number} frameTimestamp - ブラウザが渡す、この描画の時刻（ミリ秒） */
function runFrame(frameTimestamp) {
  // 前の描画からの実際の時間で進める（1回ごとに決まった時間を進めると、240Hz の画面で水が4倍速になる）
  const renderSeconds = previousFrameTimestamp === null
    ? SIMULATION_SECONDS_PER_FRAME
    : Math.min(MAXIMUM_SECONDS_PER_RENDER, Math.max(0, (frameTimestamp - previousFrameTimestamp) / 1000));
  previousFrameTimestamp = frameTimestamp;
  if (gameState.levelState) {
    for (let repeatIndex = 0; repeatIndex < simulationFramesPerRender; repeatIndex++) {
      advanceSoil(renderSeconds);
      advanceWater(renderSeconds);
      gameState.elapsedSeconds += renderSeconds;
    }
    gameState.frameNumber += 1;
    advanceWaterMachines(renderSeconds * simulationFramesPerRender);
    updateJudgement(renderSeconds * simulationFramesPerRender);
    updateClearCard(renderSeconds);
    const timeSeconds = (performance.now() - animationStartTime) / 1000;
    waterEngine.renderer.renderFrame({
      timeSeconds, dawnProgress: gameState.dawnProgress,
      paddyRectangles: gameState.levelState.paddyRectangles,
      paddyGrowthValues: gameState.paddyGrowthValues, paddyFillValues: gameState.paddyFillRatios,
      scenery: gameState.scenery,
    });
    overlay.drawOverlay({
      pointerWorldPosition: pointerState.worldPosition, brushRadiusCells: BRUSH_RADIUS_CELLS,
      activeToolMode: pointerState.isDragging ? pointerState.dragToolMode : gameState.toolMode,
      paddyRectangles: gameState.levelState.paddyRectangles, paddyFillRatios: gameState.paddyFillRatios,
      springs: gameState.levelState.springs, waterMachines: gameState.waterMachines,
      shownReferenceStrokes: gameState.isReferenceShown ? listCurrentReferenceStrokes() : [],
      scenery: gameState.scenery, dawnProgress: gameState.dawnProgress, timeSeconds,
    });
  }
  requestAnimationFrame(runFrame);
}

// ---------------- 確認用の入口（画面なしの確認・ボット用） ----------------
window.__DAWN_TERRACES__ = {
  /** いまの面に手本の筆を順に当てる（掘った数も数える）。水門が開いた後の手本がある面では、開いてからもう一度呼ぶ */
  applyReferenceSolution() {
    for (const stroke of listCurrentReferenceStrokes()) {
      applyStrokeAt({ x: stroke.centerX, y: stroke.centerY }, stroke.mode);
      soilCollapse.settleCompletely(); // ボット（level_verifier.js）と同じく、1筆ごとに崩れ終わるのを待つ
    }
    return { dugCellCount: gameState.dugCellCount, soilBagCells: gameState.soilBagCells };
  },
  /** 状態を読む */
  readStatus() {
    return {
      levelName: gameState.levelState?.levelName, isGpu: waterEngine?.isGpu, isCleared: gameState.isCleared,
      elapsedSeconds: Number(gameState.elapsedSeconds.toFixed(1)), fillRatios: gameState.paddyFillRatios.map((ratio) => Number(ratio.toFixed(2))),
      activeParticleCount: waterEngine?.simulation.activeParticleCount, dugCellCount: gameState.dugCellCount,
      soilBagCells: gameState.soilBagCells, wheelProgress: gameState.waterMachines?.wheelStates.map((wheelState) => Number(wheelState.progress.toFixed(2))),
      wheelMovingWater: gameState.wheelMovingWater, canUndo: strokeHistory.canUndo, isReferenceShown: gameState.isReferenceShown,
      referenceDugCellCount: gameState.referenceDugCellCount, verifiedGeneratedSeeds: [...verifiedGeneratedSeeds],
    };
  },
  loadHandmadeLevel, startGeneratedLevel, goToNextLevel,
};

// ---------------- 起動 ----------------
async function bootGame() {
  waterEngine = await createWaterEngine();
  hud.setEngineBadge(waterEngine.isGpu
    ? `GPU（WebGPU）で水を計算中・粒の上限 ${(GPU_MAXIMUM_PARTICLE_COUNT / 10000).toFixed(1)} 万`
    : `軽い版（CPU）で水を計算中（粒を減らしています）`);
  // 【アーティファクト版の追加】GPU 版が重いときに軽い版へ、軽い版から GPU 版へ戻す切り替え
  const engineSwitchButton = document.getElementById("engine-switch-button");
  if (engineSwitchButton) {
    const canOfferGpu = Boolean(navigator.gpu);
    engineSwitchButton.textContent = waterEngine.isGpu ? "重いときは軽い版にする" : "GPU 版に戻す";
    engineSwitchButton.hidden = !waterEngine.isGpu && !canOfferGpu;
    engineSwitchButton.addEventListener("click", () => switchEngineAndReload(waterEngine.isGpu));
  }
  resizeCanvases();
  new ResizeObserver(resizeCanvases).observe(document.getElementById("canvas-frame"));
  hud.setSoundMuted(progress.isMuted);
  waterAudio.setMuted(progress.isMuted);
  setToolMode("dig");
  const firstUnclearedIndex = progress.handmadeBestStars.findIndex((stars) => !stars);
  loadHandmadeLevel(firstUnclearedIndex === -1 ? 0 : firstUnclearedIndex);
  updateGeneratedStatus();
  startVerificationWorkerIfNeeded();
  requestAnimationFrame(runFrame);
}

bootGame().catch((error) => {
  console.error("[棚田] 起動に失敗:", error);
  hud.setEngineBadge(`起動に失敗しました: ${error.message}`);
});
