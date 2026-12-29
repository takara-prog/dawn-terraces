// level_verifier.js — ボットによる面の確認（解けるか・手本なしで解けてしまわないか）
//
// 目的: 面ごとに CPU 版の水を画面なしで速く回し、次の2つを確かめる。
//   ①手本（referenceStrokes）どおりに掘る・盛ると、制限時間内に全部の田んぼが満ちる
//   ②何もしないと、同じ時間内に満ちない（＝遊ぶ意味がある）
//   あわせて、手本の掘ったセル数（星の基準）を返す。
// 他ファイルとの関係:
//   - Node のボット（_work/terraces/bot_check.mjs）と、ブラウザの裏方（level_verifier_worker.js）から使う。
//   - 判定は paddy_rules.js、土の崩れ方は soil_collapse.js、水車と水門は water_machines.js（どれもゲーム本体と同じ）。
// 注意: CPU 版は格子が粗い（GPU 版の 1/4）。細い隙間の通り方が本番とわずかに違うことがある。
//       そのため、手作りの面は GPU 版でも別途確かめる（_work/terraces の確認ページ）。

import { CpuWaterSimulation } from "./simulation_cpu.js";
import { CPU_GRID_SPACING_CELLS, CPU_MAXIMUM_PARTICLE_COUNT, CLEAR_HOLD_SECONDS } from "./shared_constants.js";
import { computePaddyFillRatios, areAllPaddiesFilled, listProtectedCircles } from "./paddy_rules.js";
import { SoilCollapse } from "./soil_collapse.js";
import { WaterMachines } from "./water_machines.js";

/** 判定を見る間隔（秒） */
const CHECK_INTERVAL_SECONDS = 0.25;

/**
 * 手本のうち、いま当てる筆を選ぶ。
 * 手本の筆は、ふつうは最初に全部当てる。afterGateIndex の付いた筆だけは、その番号の水門が開き切ってから当てる。
 * @param {object} levelState - 面の状態（levels.js の形）
 * @param {number|null} openedGateIndex - 開き切った水門の番号（まだ開いていなければ null）
 */
export function listReferenceStrokesFor(levelState, openedGateIndex) {
  return levelState.referenceStrokes.filter((stroke) => (stroke.afterGateIndex ?? null) === openedGateIndex);
}

/**
 * 筆を順に地形へ当てる（土袋の決まりも守る）。1筆ごとに、支えのない土が崩れ終わるのを待つ。
 * @param {Array<{mode:"dig"|"place", centerX:number, centerY:number, radiusCells:number}>} strokeList
 * @param {object} context
 * @param {import("./terrain.js").TerrainGrid} context.terrain - 書き換える地形
 * @param {SoilCollapse} context.soilCollapse
 * @param {Array<{x:number, y:number, radius:number}>} context.protectedCircles - 土を盛れない円
 * @param {number} context.startingSoilBagCells - 始める前の土袋
 * @returns {{soilBagCells:number, dugCellCount:number, placedCellCount:number, placeShortfallCount:number}}
 *   placeShortfallCount = 盛る前から、または盛る途中で土袋が空になった筆の数（手本の土不足の発見用）
 */
function applyStrokeList(strokeList, { terrain, soilCollapse, protectedCircles, startingSoilBagCells }) {
  let soilBagCells = startingSoilBagCells;
  let dugCellCount = 0;
  let placedCellCount = 0;
  let placeShortfallCount = 0;
  for (const stroke of strokeList) {
    const bagBefore = soilBagCells;
    const outcome = terrain.applyBrushStroke({ ...stroke, soilBagCells, protectedCircles });
    soilBagCells = outcome.soilBagCells;
    soilCollapse.noteBrushStroke(stroke.centerX, stroke.centerY, stroke.radiusCells);
    soilCollapse.settleCompletely();
    if (stroke.mode === "dig") dugCellCount += outcome.changedCellCount;
    else {
      placedCellCount += outcome.changedCellCount;
      // 盛る前から空、または盛っている途中で尽きた＝手本の土が足りない
      // （途中で尽きる場合を見逃して、穴が半分しか塞がらない手本を合格させかけた＝2026-12-08 種3）
      if (bagBefore === 0 || soilBagCells === 0) placeShortfallCount++;
    }
  }
  return { soilBagCells, dugCellCount, placedCellCount, placeShortfallCount };
}

/**
 * 手本の筆を、待たずに全部当てる（水は流さない）。手本の土の数と、土が足りるかを調べるために使う。
 * @param {import("./terrain.js").TerrainGrid} terrain - 書き換える地形（面の地形の写し）
 * @param {object} levelState - 面の状態（levels.js の形）
 */
export function applyReferenceStrokes(terrain, levelState) {
  return applyStrokeList(levelState.referenceStrokes, {
    terrain, soilCollapse: new SoilCollapse(terrain), protectedCircles: listProtectedCircles(levelState), startingSoilBagCells: 0,
  });
}

/** 面を1つ、CPU 版の水で通しで動かす（ボットの確認と、_work/terraces の画像づくりで使う） */
export class LevelRehearsal {
  /**
   * @param {object} levelState - 面の状態（地形は書き換えず、写しを使う）
   * @param {object} options
   * @param {boolean} options.usesReference - 手本どおりに掘る・盛るか（偽なら何もしない）
   * @param {number} [options.randomSeed=1]
   */
  constructor(levelState, { usesReference, randomSeed = 1 }) {
    this.levelState = levelState;
    this.usesReference = usesReference;
    this.terrain = levelState.terrain.cloneTerrain();
    this.simulation = new CpuWaterSimulation({
      terrain: this.terrain, gridSpacingCells: CPU_GRID_SPACING_CELLS, maximumParticleCount: CPU_MAXIMUM_PARTICLE_COUNT, randomSeed,
    });
    this.simulation.setSprings(levelState.springs);
    this.soilCollapse = new SoilCollapse(this.terrain);
    this.waterMachines = new WaterMachines({
      terrain: this.terrain, soilCollapse: this.soilCollapse, waterWheels: levelState.waterWheels, gates: levelState.gates,
    });
    this.protectedCircles = listProtectedCircles(levelState);
    this.soilBagCells = 0;
    this.elapsedSeconds = 0;
    /** まだ開き切っていない水門の番号（開いたら、その後の手本を当てる） */
    this.closedGateIndexes = levelState.gates.map((gate, gateIndex) => gateIndex);
    if (usesReference) this.playReferenceStrokes(null);
  }

  playReferenceStrokes(openedGateIndex) {
    this.soilBagCells = applyStrokeList(listReferenceStrokesFor(this.levelState, openedGateIndex), {
      terrain: this.terrain, soilCollapse: this.soilCollapse, protectedCircles: this.protectedCircles, startingSoilBagCells: this.soilBagCells,
    }).soilBagCells;
  }

  /**
   * 判定1回ぶん（CHECK_INTERVAL_SECONDS）進める。
   * @returns {number[]} 田んぼごとの満ち具合
   */
  advanceOneCheck() {
    const advancedSeconds = this.simulation.advanceSimulatedSeconds(CHECK_INTERVAL_SECONDS);
    this.elapsedSeconds += advancedSeconds;
    this.waterMachines.advance(advancedSeconds, this.simulation.measureMovingWaterInRectangles(this.waterMachines.wheelRectangles));
    this.soilCollapse.settleCompletely(); // 水門が開いて支えを失った土
    for (const gateIndex of this.closedGateIndexes.filter((index) => this.waterMachines.isGateOpen(index))) {
      this.closedGateIndexes.splice(this.closedGateIndexes.indexOf(gateIndex), 1);
      if (this.usesReference) this.playReferenceStrokes(gateIndex);
    }
    const counts = this.simulation.countParticlesInRectangles(this.levelState.paddyRectangles);
    return computePaddyFillRatios(this.terrain, this.levelState.paddyRectangles, counts, this.simulation.particleAreaCells);
  }
}

/**
 * 水を流して、全部の田んぼが CLEAR_HOLD_SECONDS 続けて満ちた時刻を返す。
 * @returns {{clearTimeSeconds:number|null, finalFillRatios:number[]}}
 */
export function simulateUntilCleared(levelState, maximumSeconds, rehearsalOptions) {
  const rehearsal = new LevelRehearsal(levelState, rehearsalOptions);
  let filledSinceSeconds = null;
  let fillRatios = levelState.paddyRectangles.map(() => 0);
  while (rehearsal.elapsedSeconds < maximumSeconds) {
    fillRatios = rehearsal.advanceOneCheck();
    if (areAllPaddiesFilled(fillRatios)) {
      if (filledSinceSeconds === null) filledSinceSeconds = rehearsal.elapsedSeconds;
      if (rehearsal.elapsedSeconds - filledSinceSeconds >= CLEAR_HOLD_SECONDS) return { clearTimeSeconds: rehearsal.elapsedSeconds, finalFillRatios: fillRatios };
    } else {
      filledSinceSeconds = null;
    }
  }
  return { clearTimeSeconds: null, finalFillRatios: fillRatios };
}

/**
 * 面を確かめる。
 * @param {object} levelState - levels.js / level_generator.js の面の状態（地形は書き換えない）
 * @param {object} [options]
 * @param {number} [options.solvedTimeLimitSeconds=90] - 手本ありで満ちるまでの制限
 * @param {number} [options.unsolvedTimeLimitSeconds=90] - 手本なしで満ちてはいけない時間
 * @returns {{isPlayable:boolean, reasonText:string, referenceDugCellCount:number, solvedClearTimeSeconds:number|null,
 *            unsolvedFillRatios:number[], solvedFillRatios:number[], placeShortfallCount:number}}
 */
export function verifyLevel(levelState, { solvedTimeLimitSeconds = 90, unsolvedTimeLimitSeconds = 90 } = {}) {
  const unsolvedRun = simulateUntilCleared(levelState, unsolvedTimeLimitSeconds, { usesReference: false });
  const solvedRun = simulateUntilCleared(levelState, solvedTimeLimitSeconds, { usesReference: true });
  const strokeOutcome = applyReferenceStrokes(levelState.terrain.cloneTerrain(), levelState);

  let reasonText = "解ける・手本なしでは解けない";
  let isPlayable = true;
  if (unsolvedRun.clearTimeSeconds !== null) { isPlayable = false; reasonText = `何もしなくても ${unsolvedRun.clearTimeSeconds}s で満ちる`; }
  else if (solvedRun.clearTimeSeconds === null) { isPlayable = false; reasonText = "手本どおりでも満ちない"; }
  else if (strokeOutcome.placeShortfallCount > 0) { isPlayable = false; reasonText = "手本の土が足りない"; }

  return {
    isPlayable, reasonText,
    referenceDugCellCount: strokeOutcome.dugCellCount,
    solvedClearTimeSeconds: solvedRun.clearTimeSeconds,
    unsolvedFillRatios: unsolvedRun.finalFillRatios.map((ratio) => Number(ratio.toFixed(2))),
    solvedFillRatios: solvedRun.finalFillRatios.map((ratio) => Number(ratio.toFixed(2))),
    placeShortfallCount: strokeOutcome.placeShortfallCount,
  };
}
