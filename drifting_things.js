// drifting_things.js — 舞う花びら・雨・蛍を描く
//
// 目的: 景色（scenery.js の driftKind）に合わせて、絵の上に小さく動くものを足す。遊びの決まりには関わらない。
// 他ファイルとの関係: overlay_canvas.js が毎フレーム drawDriftingThings() を呼ぶ。
// 作り方: 位置は「番号と時刻」だけから決まる（前の状態を覚えない）。面を変えても後始末がいらない。
// 前提: 「動きを減らす」設定の人には描かない（目が疲れる・酔うのを防ぐ）。

import { WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS } from "./shared_constants.js";

const PETAL_COUNT = 26;
const RAIN_STREAK_COUNT = 70;
const FIREFLY_COUNT = 24;
/** 雨の落ちる速さ（世界セル/秒）と、しずくの線の長さ */
const RAIN_FALL_SPEED = 190;
const RAIN_STREAK_LENGTH = 7;
/** 蛍が飛ぶ、田の上の高さの幅（世界セル） */
const FIREFLY_FLIGHT_HEIGHT = 34;

const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

/** 番号から決まる 0〜1 の値（同じ番号と項目なら、いつも同じ） */
function fixedRandom(thingIndex, itemIndex) {
  const mixed = Math.sin(thingIndex * 127.1 + itemIndex * 311.7 + 17.3) * 43758.5453;
  return mixed - Math.floor(mixed);
}

/** 0〜limit の範囲をくり返す（負の数でも範囲に入る） */
const wrapWithin = (value, limit) => ((value % limit) + limit) % limit;

/**
 * 舞うものを描く。
 * @param {object} driftState
 * @param {CanvasRenderingContext2D} driftState.context
 * @param {number} driftState.scale - 世界セル1つの画素数
 * @param {import("./scenery.js").Scenery} driftState.scenery
 * @param {number} driftState.dawnProgress - 0〜1（全部の田が満ちると 0.8、クリアで 1）
 * @param {number} driftState.timeSeconds
 * @param {Array<{left:number,top:number,right:number,bottom:number}>} driftState.paddyRectangles
 */
export function drawDriftingThings({ context, scale, scenery, dawnProgress, timeSeconds, paddyRectangles }) {
  if (scenery.driftKind === "none" || reducedMotionQuery.matches) return;
  context.save();
  if (scenery.driftKind === "petals") drawPetals(context, scale, dawnProgress, timeSeconds);
  else if (scenery.driftKind === "rain") drawRain(context, scale, dawnProgress, timeSeconds);
  else if (scenery.driftKind === "fireflies") drawFireflies(context, scale, dawnProgress, timeSeconds, paddyRectangles);
  context.restore();
}

/** 桜の花びら：風に流されながら、ひらひら落ちる */
function drawPetals(context, scale, dawnProgress, timeSeconds) {
  context.fillStyle = `rgba(250, 214, 224, ${0.45 + 0.35 * dawnProgress})`;
  for (let petalIndex = 0; petalIndex < PETAL_COUNT; petalIndex++) {
    const swayPhase = timeSeconds * (0.6 + fixedRandom(petalIndex, 0) * 0.6) + petalIndex;
    const positionX = wrapWithin(fixedRandom(petalIndex, 1) * WORLD_WIDTH_CELLS + timeSeconds * (5 + 4 * fixedRandom(petalIndex, 2)) + Math.sin(swayPhase) * 7, WORLD_WIDTH_CELLS);
    const positionY = wrapWithin(fixedRandom(petalIndex, 3) * WORLD_HEIGHT_CELLS + timeSeconds * (6 + 5 * fixedRandom(petalIndex, 4)), WORLD_HEIGHT_CELLS);
    context.beginPath();
    context.ellipse(positionX * scale, positionY * scale, scale * 1.2, scale * (0.35 + 0.45 * Math.abs(Math.cos(swayPhase * 1.7))), swayPhase, 0, Math.PI * 2);
    context.fill();
  }
}

/** 雨：夜明けとともに上がる */
function drawRain(context, scale, dawnProgress, timeSeconds) {
  const strength = 1 - dawnProgress;
  if (strength <= 0.02) return;
  context.strokeStyle = `rgba(196, 210, 230, ${0.30 * strength})`;
  context.lineWidth = Math.max(1, scale * 0.35);
  context.beginPath();
  for (let streakIndex = 0; streakIndex < RAIN_STREAK_COUNT; streakIndex++) {
    const fallenDistance = timeSeconds * RAIN_FALL_SPEED * (0.85 + 0.3 * fixedRandom(streakIndex, 0));
    const positionY = wrapWithin(fixedRandom(streakIndex, 1) * WORLD_HEIGHT_CELLS + fallenDistance, WORLD_HEIGHT_CELLS);
    const positionX = wrapWithin(fixedRandom(streakIndex, 2) * WORLD_WIDTH_CELLS - positionY * 0.12, WORLD_WIDTH_CELLS);
    context.moveTo(positionX * scale, positionY * scale);
    context.lineTo((positionX + RAIN_STREAK_LENGTH * 0.12) * scale, (positionY - RAIN_STREAK_LENGTH) * scale);
  }
  context.stroke();
}

/** 蛍：田の上を漂い、ゆっくり明滅する。田が満ちるほど集まり、夜が明けると消える */
function drawFireflies(context, scale, dawnProgress, timeSeconds, paddyRectangles) {
  const nightAmount = 1 - Math.max(0, Math.min(1, (dawnProgress - 0.8) / 0.2));
  if (nightAmount <= 0) return;
  const gatheredCount = Math.round(FIREFLY_COUNT * Math.min(1, 0.35 + dawnProgress));
  for (let fireflyIndex = 0; fireflyIndex < gatheredCount; fireflyIndex++) {
    const rectangle = paddyRectangles[fireflyIndex % paddyRectangles.length];
    const wanderPhase = timeSeconds * (0.25 + 0.2 * fixedRandom(fireflyIndex, 0)) + fireflyIndex * 1.7;
    const positionX = rectangle.left + fixedRandom(fireflyIndex, 1) * (rectangle.right - rectangle.left) + Math.sin(wanderPhase) * 12;
    const positionY = rectangle.top - 4 - fixedRandom(fireflyIndex, 2) * FIREFLY_FLIGHT_HEIGHT + Math.sin(wanderPhase * 1.6) * 5;
    const blink = Math.max(0, Math.sin(timeSeconds * 1.5 + fixedRandom(fireflyIndex, 3) * Math.PI * 2)) ** 2;
    const brightness = blink * nightAmount;
    if (brightness < 0.03) continue;
    // にじんだ光（大きく薄い円）と、芯
    for (const [glowRadius, glowAlpha] of [[4.2, 0.10], [2.2, 0.22], [0.8, 0.95]]) {
      context.fillStyle = `rgba(214, 246, 130, ${glowAlpha * brightness})`;
      context.beginPath();
      context.arc(positionX * scale, positionY * scale, glowRadius * scale, 0, Math.PI * 2);
      context.fill();
    }
  }
}
