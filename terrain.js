// terrain.js — 地形（土・石・空気のマス目）と、掘る・盛る操作
//
// 目的: 世界の地形を Uint8Array のマス目で持ち、面作りの描画道具（四角・円・多角形）と、
//       遊びの操作（掘る→土袋に入る／盛る→土袋から出す）を提供する。
// 他ファイルとの関係:
//   - levels.js / level_generator.js が面を描くときに使う
//   - simulation_gpu.js / simulation_cpu.js が「その場所は固いか」を読む
//   - main.js がマウス操作を applyBrushStroke に渡す
// 前提: ブラウザでも Node（ボット確認）でも動くよう、DOM を使わない。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS,
  MATERIAL_AIR, MATERIAL_SOIL, MATERIAL_STONE,
} from "./shared_constants.js";

export class TerrainGrid {
  constructor() {
    /** @type {Uint8Array} 地形の種類。添字 = y * WORLD_WIDTH_CELLS + x */
    this.materialCells = new Uint8Array(WORLD_WIDTH_CELLS * WORLD_HEIGHT_CELLS);
    /** @type {number} 地形が変わるたびに増える番号（描画・計算側が作り直しを判断する） */
    this.revisionNumber = 0;
  }

  /** 複製を作る（ボット確認で元の面を壊さないため） */
  cloneTerrain() {
    const copiedTerrain = new TerrainGrid();
    copiedTerrain.materialCells.set(this.materialCells);
    copiedTerrain.revisionNumber = this.revisionNumber;
    return copiedTerrain;
  }

  /** 範囲内か */
  isInsideWorld(cellX, cellY) {
    return cellX >= 0 && cellY >= 0 && cellX < WORLD_WIDTH_CELLS && cellY < WORLD_HEIGHT_CELLS;
  }

  /** マスの種類を読む（範囲外は空気＝水が外へ抜けられる） */
  readMaterial(cellX, cellY) {
    if (!this.isInsideWorld(cellX, cellY)) return MATERIAL_AIR;
    return this.materialCells[cellY * WORLD_WIDTH_CELLS + cellX];
  }

  /** マスの種類を書く（範囲外は無視） */
  writeMaterial(cellX, cellY, materialValue) {
    if (!this.isInsideWorld(cellX, cellY)) return;
    this.materialCells[cellY * WORLD_WIDTH_CELLS + cellX] = materialValue;
  }

  /** 世界座標（小数）の場所が固いか（土または石） */
  isSolidAtWorldPosition(worldX, worldY) {
    return this.readMaterial(Math.floor(worldX), Math.floor(worldY)) !== MATERIAL_AIR;
  }

  /** 書き換えたことを知らせる */
  markChanged() { this.revisionNumber += 1; }

  // ---- 面作りの描画道具（levels.js / level_generator.js 用） ----

  /** 四角を塗る（両端を含む） */
  fillRectangle(leftX, topY, rightX, bottomY, materialValue) {
    for (let cellY = Math.max(0, Math.floor(topY)); cellY <= Math.min(WORLD_HEIGHT_CELLS - 1, Math.floor(bottomY)); cellY++) {
      for (let cellX = Math.max(0, Math.floor(leftX)); cellX <= Math.min(WORLD_WIDTH_CELLS - 1, Math.floor(rightX)); cellX++) {
        this.materialCells[cellY * WORLD_WIDTH_CELLS + cellX] = materialValue;
      }
    }
    this.markChanged();
  }

  /** 円を塗る */
  fillCircle(centerX, centerY, radiusCells, materialValue) {
    const radiusSquared = radiusCells * radiusCells;
    for (let cellY = Math.floor(centerY - radiusCells); cellY <= Math.ceil(centerY + radiusCells); cellY++) {
      for (let cellX = Math.floor(centerX - radiusCells); cellX <= Math.ceil(centerX + radiusCells); cellX++) {
        const offsetX = cellX + 0.5 - centerX;
        const offsetY = cellY + 0.5 - centerY;
        if (offsetX * offsetX + offsetY * offsetY <= radiusSquared) this.writeMaterial(cellX, cellY, materialValue);
      }
    }
    this.markChanged();
  }

  /**
   * 多角形を塗る（偶奇規則）。
   * @param {Array<[number, number]>} vertexList - 頂点の並び（世界座標）
   * @param {number} materialValue
   */
  fillPolygon(vertexList, materialValue) {
    const vertexYValues = vertexList.map((vertex) => vertex[1]);
    const topY = Math.max(0, Math.floor(Math.min(...vertexYValues)));
    const bottomY = Math.min(WORLD_HEIGHT_CELLS - 1, Math.ceil(Math.max(...vertexYValues)));
    for (let cellY = topY; cellY <= bottomY; cellY++) {
      const sampleY = cellY + 0.5;
      const crossingXValues = [];
      for (let vertexIndex = 0; vertexIndex < vertexList.length; vertexIndex++) {
        const [startX, startY] = vertexList[vertexIndex];
        const [endX, endY] = vertexList[(vertexIndex + 1) % vertexList.length];
        if ((startY <= sampleY && endY > sampleY) || (endY <= sampleY && startY > sampleY)) {
          crossingXValues.push(startX + (sampleY - startY) / (endY - startY) * (endX - startX));
        }
      }
      crossingXValues.sort((first, second) => first - second);
      for (let pairIndex = 0; pairIndex + 1 < crossingXValues.length; pairIndex += 2) {
        const startCellX = Math.max(0, Math.ceil(crossingXValues[pairIndex] - 0.5));
        const endCellX = Math.min(WORLD_WIDTH_CELLS - 1, Math.floor(crossingXValues[pairIndex + 1] - 0.5));
        for (let cellX = startCellX; cellX <= endCellX; cellX++) {
          this.materialCells[cellY * WORLD_WIDTH_CELLS + cellX] = materialValue;
        }
      }
    }
    this.markChanged();
  }

  /**
   * 地面の線（折れ線）より下を塗る。棚田の段々の地面を作るのに使う。
   * @param {Array<[number, number]>} surfacePointList - 左から右へ並んだ地表の点
   * @param {number} materialValue
   */
  fillBelowSurfaceLine(surfacePointList, materialValue) {
    const closedPolygon = [
      ...surfacePointList,
      [surfacePointList[surfacePointList.length - 1][0], WORLD_HEIGHT_CELLS + 1],
      [surfacePointList[0][0], WORLD_HEIGHT_CELLS + 1],
    ];
    this.fillPolygon(closedPolygon, materialValue);
  }

  // ---- 遊びの操作 ----

  /**
   * 筆で掘る・盛る。掘った土は土袋に入り、盛ると土袋から出る（土の量は増えも減りもしない）。
   * 石は掘れない。盛るのは空気のマスだけで、湧き水の口は埋めない。
   * @param {object} stroke
   * @param {"dig"|"place"} stroke.mode - 掘る or 盛る
   * @param {number} stroke.centerX - 筆の中心（世界座標）
   * @param {number} stroke.centerY
   * @param {number} stroke.radiusCells - 筆の半径
   * @param {number} stroke.soilBagCells - いま土袋に入っているセル数
   * @param {Array<{x:number,y:number,radius:number}>} stroke.protectedCircles - 盛ってはいけない円（湧き口・水車。paddy_rules.js が作る）
   * @returns {{changedCellCount:number, soilBagCells:number}} 変わったセル数と、操作後の土袋
   * 副作用: 地形を書き換え、revisionNumber を進める（変化があったときのみ）。
   */
  applyBrushStroke({ mode, centerX, centerY, radiusCells, soilBagCells, protectedCircles }) {
    let remainingSoilBagCells = soilBagCells;
    let changedCellCount = 0;
    const radiusSquared = radiusCells * radiusCells;
    // 盛るときは下から詰める（土が宙に浮いて見えにくくするため）
    const rowOrder = [];
    for (let cellY = Math.floor(centerY - radiusCells); cellY <= Math.ceil(centerY + radiusCells); cellY++) rowOrder.push(cellY);
    if (mode === "place") rowOrder.reverse();

    for (const cellY of rowOrder) {
      for (let cellX = Math.floor(centerX - radiusCells); cellX <= Math.ceil(centerX + radiusCells); cellX++) {
        if (!this.isInsideWorld(cellX, cellY)) continue;
        const offsetX = cellX + 0.5 - centerX;
        const offsetY = cellY + 0.5 - centerY;
        if (offsetX * offsetX + offsetY * offsetY > radiusSquared) continue;
        const cellIndex = cellY * WORLD_WIDTH_CELLS + cellX;
        if (mode === "dig") {
          if (this.materialCells[cellIndex] === MATERIAL_SOIL) {
            this.materialCells[cellIndex] = MATERIAL_AIR;
            remainingSoilBagCells += 1;
            changedCellCount += 1;
          }
        } else {
          if (remainingSoilBagCells <= 0) break;
          if (this.materialCells[cellIndex] !== MATERIAL_AIR) continue;
          if (protectedCircles.some((circle) => Math.hypot(cellX + 0.5 - circle.x, cellY + 0.5 - circle.y) < circle.radius)) continue;
          this.materialCells[cellIndex] = MATERIAL_SOIL;
          remainingSoilBagCells -= 1;
          changedCellCount += 1;
        }
      }
    }
    if (changedCellCount > 0) this.markChanged();
    return { changedCellCount, soilBagCells: remainingSoilBagCells };
  }

  /** 指定の種類のマスを数える（確認用） */
  countMaterial(materialValue) {
    let matchingCellCount = 0;
    for (const value of this.materialCells) if (value === materialValue) matchingCellCount++;
    return matchingCellCount;
  }
}

export { MATERIAL_AIR, MATERIAL_SOIL, MATERIAL_STONE };
