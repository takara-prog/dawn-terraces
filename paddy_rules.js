// paddy_rules.js — 田んぼの判定・星・土を盛れない所の決まり（ゲーム本体とボット確認で共通）
//
// 目的: 「田んぼが満ちたか」「星はいくつか」「どこに土を盛れないか」を一か所で決める。
// 他ファイルとの関係: main.js（遊び）と level_verifier.js（ボット）が同じ関数を使う。
//                     こうしないと、ボットが「解ける」と言った面が遊ぶと解けない、というずれが起きる。

import {
  PADDY_FILL_RATIO_REQUIRED, STAR_THREE_RATIO_OF_REFERENCE, STAR_TWO_RATIO_OF_REFERENCE,
  SPRING_PROTECTION_MARGIN_CELLS, WHEEL_PROTECTION_MARGIN_CELLS,
} from "./shared_constants.js";

/**
 * 田んぼごとの満ち具合を求める。
 * 枠の中の「空気のマス」の面積に対する、粒が表す水の面積の割合（1 を超えることもある）。
 * 枠の中に土が詰まっていれば、その分だけ必要な水も減る。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {Array<{left:number,top:number,right:number,bottom:number}>} paddyRectangles
 * @param {number[]} particleCountList - 枠ごとの粒の数
 * @param {number} particleAreaCells - 粒1つの面積
 * @returns {number[]} 満ち具合（0〜）
 */
export function computePaddyFillRatios(terrain, paddyRectangles, particleCountList, particleAreaCells) {
  return paddyRectangles.map((rectangle, rectangleIndex) => {
    let openAreaCells = 0;
    for (let cellY = Math.floor(rectangle.top); cellY < Math.ceil(rectangle.bottom); cellY++) {
      for (let cellX = Math.floor(rectangle.left); cellX < Math.ceil(rectangle.right); cellX++) {
        if (terrain.readMaterial(cellX, cellY) === 0) openAreaCells++;
      }
    }
    if (openAreaCells === 0) return 0;
    return ((particleCountList[rectangleIndex] || 0) * particleAreaCells) / openAreaCells;
  });
}

/**
 * 土を盛れない円の一覧（湧き口＝水が止まるのを防ぐ、水車＝土に埋まって回らなくなるのを防ぐ）。
 * @param {object} levelState - 面の状態（levels.js の形）
 * @returns {Array<{x:number, y:number, radius:number}>}
 */
export function listProtectedCircles({ springs, waterWheels }) {
  return [
    ...springs.map((spring) => ({ x: spring.x, y: spring.y, radius: spring.radius + SPRING_PROTECTION_MARGIN_CELLS })),
    ...waterWheels.map((waterWheel) => ({ x: waterWheel.centerX, y: waterWheel.centerY, radius: waterWheel.radiusCells + WHEEL_PROTECTION_MARGIN_CELLS })),
  ];
}

/** 全部の田んぼが満ちているか */
export function areAllPaddiesFilled(fillRatioList) {
  return fillRatioList.length > 0 && fillRatioList.every((fillRatio) => fillRatio >= PADDY_FILL_RATIO_REQUIRED);
}

/**
 * 星の数（1〜3）。動かした土が少ないほど多い。
 * @param {number} dugCellCount - 遊んだ人が掘ったセルの合計
 * @param {number} referenceDugCellCount - 手本の掘ったセル数
 * @returns {1|2|3}
 */
export function computeStarCount(dugCellCount, referenceDugCellCount) {
  const safeReference = Math.max(1, referenceDugCellCount);
  if (dugCellCount <= safeReference * STAR_THREE_RATIO_OF_REFERENCE) return 3;
  if (dugCellCount <= safeReference * STAR_TWO_RATIO_OF_REFERENCE) return 2;
  return 1;
}
