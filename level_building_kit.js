// level_building_kit.js — 面を組み立てる部品（石の田んぼ・吸い込み穴・水門・土の山・岩盤）
//
// 目的: 手作りの面（levels.js）と自動生成の面（level_generator.js）が同じ部品で面を作れるようにする。
// 他ファイルとの関係: terrain.js の描画道具を組み合わせるだけ。水や画面には触れない。
// 面の決まり（このファイルの部品が守る前提）:
//   - 田んぼは石の器。畦（左右の壁）の低い方の高さまで水が溜まる。
//   - 吸い込み穴は石で囲った縦穴で、世界の下端まで抜けている（落ちた水は消える）。
//   - 水門は石の壁の切れ目をふさぐ板。水車（water_machines.js）が回ると下から開く。
//   - 一番下は掘れない岩盤。

import { WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, MATERIAL_AIR, MATERIAL_SOIL, MATERIAL_STONE, MATERIAL_GATE, BRUSH_RADIUS_CELLS } from "./shared_constants.js";

/** 手本の筆の半径（遊びの筆と同じ） */
const REFERENCE_BRUSH_RADIUS = BRUSH_RADIUS_CELLS;
/** 手本の筆を短く書くための道具 */
export const digAt = (centerX, centerY) => ({ mode: "dig", centerX, centerY, radiusCells: REFERENCE_BRUSH_RADIUS });
export const placeAt = (centerX, centerY) => ({ mode: "place", centerX, centerY, radiusCells: REFERENCE_BRUSH_RADIUS });

/** 岩盤の上端（ここから下は石） */
export const BEDROCK_TOP_Y = 198;

/** 岩盤を敷く */
export function laySolidBedrock(terrain) {
  terrain.fillRectangle(0, BEDROCK_TOP_Y, WORLD_WIDTH_CELLS - 1, WORLD_HEIGHT_CELLS - 1, MATERIAL_STONE);
}

/**
 * 地表の折れ線より下を土で埋める（岩盤より上だけ）。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {Array<[number, number]>} surfacePointList - 左→右の地表の点
 */
export function laySoilGround(terrain, surfacePointList) {
  terrain.fillBelowSurfaceLine(surfacePointList, MATERIAL_SOIL);
  laySolidBedrock(terrain); // 岩盤を上書きで戻す
}

/**
 * 石の田んぼ（器）を作る。中は空気にする。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {object} shape
 * @param {number} shape.interiorLeft - 内側の左端 x
 * @param {number} shape.interiorRight - 内側の右端 x（含まない）
 * @param {number} shape.floorY - 床の上面 y（水はこれより上）
 * @param {number} shape.leftWallTopY - 左の畦の上端 y
 * @param {number} shape.rightWallTopY - 右の畦の上端 y
 * @param {number} [shape.wallThickness=4]
 * @param {number} [shape.floorThickness=5]
 * @returns {{left:number, top:number, right:number, bottom:number}} 水を数える枠（床〜低い方の畦の高さ）
 */
export function buildStonePaddy(terrain, { interiorLeft, interiorRight, floorY, leftWallTopY, rightWallTopY, wallThickness = 4, floorThickness = 5 }) {
  const highestWallTopY = Math.min(leftWallTopY, rightWallTopY);
  // 中を空ける（地面の土が入り込んでいるため）
  terrain.fillRectangle(interiorLeft, highestWallTopY - 30, interiorRight - 1, floorY - 1, MATERIAL_AIR);
  terrain.fillRectangle(interiorLeft - wallThickness, floorY, interiorRight - 1 + wallThickness, floorY + floorThickness - 1, MATERIAL_STONE);
  terrain.fillRectangle(interiorLeft - wallThickness, leftWallTopY, interiorLeft - 1, floorY - 1, MATERIAL_STONE);
  terrain.fillRectangle(interiorRight, rightWallTopY, interiorRight - 1 + wallThickness, floorY - 1, MATERIAL_STONE);
  const lowerRimY = Math.max(leftWallTopY, rightWallTopY);
  return { left: interiorLeft, top: lowerRimY, right: interiorRight, bottom: floorY };
}

/**
 * 吸い込み穴（石で囲った縦穴・世界の下端まで抜ける）を作る。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {object} shape
 * @param {number} shape.centerX - 穴の中心 x
 * @param {number} shape.topY - 穴の口の y（地表の高さに合わせる）
 * @param {number} [shape.innerWidth=8] - 穴の内幅
 * @param {number} [shape.wallThickness=3]
 * @returns {{left:number, right:number, topY:number}} 穴の内側
 */
export function buildSinkhole(terrain, { centerX, topY, innerWidth = 8, wallThickness = 3 }) {
  const innerLeft = Math.round(centerX - innerWidth / 2);
  const innerRight = innerLeft + innerWidth; // 含まない
  terrain.fillRectangle(innerLeft - wallThickness, topY + 2, innerLeft - 1, WORLD_HEIGHT_CELLS - 1, MATERIAL_STONE);
  terrain.fillRectangle(innerRight, topY + 2, innerRight - 1 + wallThickness, WORLD_HEIGHT_CELLS - 1, MATERIAL_STONE);
  terrain.fillRectangle(innerLeft, topY, innerRight - 1, WORLD_HEIGHT_CELLS - 1, MATERIAL_AIR);
  return { left: innerLeft, right: innerRight, topY };
}

/**
 * 閉じた水門を作る（四角いマスを水門の板にする）。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {object} shape
 * @param {number} shape.left - 左端 x
 * @param {number} shape.right - 右端 x（含まない）
 * @param {number} shape.topY - 上端 y
 * @param {number} shape.bottomY - 下端 y（含まない。ここから上へ開いていく）
 * @returns {{left:number, top:number, right:number, bottom:number}} water_machines.js に渡す水門の枠
 */
export function buildWaterGate(terrain, { left, right, topY, bottomY }) {
  terrain.fillRectangle(left, topY, right - 1, bottomY - 1, MATERIAL_GATE);
  return { left, top: topY, right, bottom: bottomY };
}

/**
 * 土の山（台形）を盛る。掘れば土袋の材料になる。
 * @param {import("./terrain.js").TerrainGrid} terrain
 * @param {object} shape
 * @param {number} shape.baseLeft - 裾の左 x
 * @param {number} shape.baseRight - 裾の右 x
 * @param {number} shape.baseY - 裾の y（地表）
 * @param {number} shape.topY - 頂上の y
 * @param {number} [shape.topWidth=8] - 頂上の幅
 */
export function buildSoilMound(terrain, { baseLeft, baseRight, baseY, topY, topWidth = 8 }) {
  const centerX = (baseLeft + baseRight) / 2;
  terrain.fillPolygon([
    [baseLeft, baseY + 2], [centerX - topWidth / 2, topY], [centerX + topWidth / 2, topY], [baseRight, baseY + 2],
  ], MATERIAL_SOIL);
}
