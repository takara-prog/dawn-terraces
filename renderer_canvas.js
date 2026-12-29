// renderer_canvas.js — 予備（CPU 版）の絵。WebGPU が無い環境で使う
//
// 目的: simulation_cpu.js の格子の質量と地形から、世界1セル=1画素の小さな絵を作り、
//       画面いっぱいに拡大して描く（拡大はブラウザのなめらか拡大に任せる）。
// 他ファイルとの関係: GPU 版の renderer_gpu.js と同じ考え方の色（夜→朝・田んぼに空が映る・苗）。
//                     空の色は scenery.js の表から。月・天の川・霧は描かない（予備なので軽さを優先）。
// 前提: 地形の色は地形が変わったときだけ作り直す（毎フレームは水と空だけ）。

import { WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, NIGHT_TERRAIN_LIGHT_LEVEL, MATERIAL_STONE, MATERIAL_GATE } from "./shared_constants.js";

/** 洞（暗く描く細い空間）とみなす、左右の固いマスまでの距離（renderer_gpu.js の CAVE_REACH_CELLS と同じ値） */
const CAVE_REACH_CELLS = 8;

/** 0〜1 の線形補間（色の配列用） */
const mixColor = (fromColor, toColor, amount) => [
  fromColor[0] + (toColor[0] - fromColor[0]) * amount,
  fromColor[1] + (toColor[1] - fromColor[1]) * amount,
  fromColor[2] + (toColor[2] - fromColor[2]) * amount,
];
/** 0〜1 の数字で書いた色を 0〜255 にする */
const toByte = (value) => Math.max(0, Math.min(255, Math.round(value * 255)));

export class CanvasTerrainWaterRenderer {
  /**
   * @param {object} options
   * @param {HTMLCanvasElement} options.canvas - 描く先
   * @param {import("./simulation_cpu.js").CpuWaterSimulation} options.simulation
   * @param {import("./terrain.js").TerrainGrid} options.terrain
   */
  constructor({ canvas, simulation, terrain }) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.simulation = simulation;
    this.terrain = terrain;
    this.offscreenCanvas = document.createElement("canvas");
    this.offscreenCanvas.width = WORLD_WIDTH_CELLS;
    this.offscreenCanvas.height = WORLD_HEIGHT_CELLS;
    this.offscreenContext = this.offscreenCanvas.getContext("2d");
    this.worldImage = this.offscreenContext.createImageData(WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS);
    /** 地形の色（0〜1・明るさ調整前）。空気のセルは使わない */
    this.terrainBaseColors = new Float32Array(WORLD_WIDTH_CELLS * WORLD_HEIGHT_CELLS * 3);
    this.knownTerrainRevision = -1;
    this.knownGrassColor = null;
  }

  /** 地形の色を作り直す（地形か、景色の草の色が変わったときだけ） */
  rebuildTerrainColorsIfChanged(grassColor) {
    if (this.knownTerrainRevision === this.terrain.revisionNumber && this.knownGrassColor === grassColor) return;
    this.knownTerrainRevision = this.terrain.revisionNumber;
    this.knownGrassColor = grassColor;
    for (let cellY = 0; cellY < WORLD_HEIGHT_CELLS; cellY++) {
      for (let cellX = 0; cellX < WORLD_WIDTH_CELLS; cellX++) {
        const material = this.terrain.readMaterial(cellX, cellY);
        if (material === 0) continue;
        const grain = 0.85 + 0.3 * pseudoRandom(cellX, cellY);
        let color;
        if (material === MATERIAL_GATE) color = [0.62, 0.41, 0.22].map((channel) => channel * (cellY % 3 === 0 ? 0.6 : grain));
        else if (material === MATERIAL_STONE) color = [0.43 * grain, 0.45 * grain, 0.50 * grain];
        else if (this.terrain.readMaterial(cellX, cellY - 1) === 0) color = grassColor.map((channel) => channel * grain);
        else color = [0.44 * grain, 0.30 * grain, 0.19 * grain];
        this.terrainBaseColors.set(color, (cellY * WORLD_WIDTH_CELLS + cellX) * 3);
      }
    }
  }

  /** 左右 CAVE_REACH_CELLS 以内の両方に固いマスがあるか */
  isEnclosedSideways(cellX, cellY) {
    let hasSolidLeft = false;
    let hasSolidRight = false;
    for (let reach = 1; reach <= CAVE_REACH_CELLS; reach++) {
      hasSolidLeft = hasSolidLeft || this.terrain.readMaterial(cellX - reach, cellY) !== 0;
      hasSolidRight = hasSolidRight || this.terrain.readMaterial(cellX + reach, cellY) !== 0;
    }
    return hasSolidLeft && hasSolidRight;
  }

  /** GPU 版と同じ引数で1枚描く（paddyFillValues は使わない） */
  renderFrame({ timeSeconds, dawnProgress, paddyRectangles, paddyGrowthValues, scenery }) {
    this.rebuildTerrainColorsIfChanged(scenery.grassColor);
    const pixelBytes = this.worldImage.data;
    const simulation = this.simulation;
    const spacing = simulation.gridSpacing;
    const nodeCountX = simulation.gridNodeCountX;
    const gridMass = simulation.gridMassValues;
    const lightLevel = NIGHT_TERRAIN_LIGHT_LEVEL + (1 - NIGHT_TERRAIN_LIGHT_LEVEL) * dawnProgress;

    // 空の色は行ごとに同じなので先に作る
    const zenithColor = mixColor(scenery.nightZenith, scenery.dawnZenith, dawnProgress);
    const horizonColor = mixColor(scenery.nightHorizon, scenery.dawnHorizon, dawnProgress);
    const skyRowColors = [];
    for (let cellY = 0; cellY < WORLD_HEIGHT_CELLS; cellY++) {
      skyRowColors.push(mixColor(zenithColor, horizonColor, Math.pow(Math.min(1, cellY / (WORLD_HEIGHT_CELLS * 0.8)), 1.5)));
    }
    const deepWater = mixColor([0.05, 0.13, 0.24], [0.12, 0.40, 0.55], dawnProgress);
    const shallowWater = mixColor([0.17, 0.30, 0.45], [0.48, 0.74, 0.82], dawnProgress);

    for (let cellY = 0; cellY < WORLD_HEIGHT_CELLS; cellY++) {
      for (let cellX = 0; cellX < WORLD_WIDTH_CELLS; cellX++) {
        const pixelOffset = (cellY * WORLD_WIDTH_CELLS + cellX) * 4;
        const cellIndex = cellY * WORLD_WIDTH_CELLS + cellX;
        let color;
        if (this.terrain.materialCells[cellIndex] !== 0) {
          const baseOffset = cellIndex * 3;
          color = [this.terrainBaseColors[baseOffset] * lightLevel, this.terrainBaseColors[baseOffset + 1] * lightLevel, this.terrainBaseColors[baseOffset + 2] * lightLevel];
        } else {
          color = skyRowColors[cellY];
          const farRidge = WORLD_HEIGHT_CELLS * 0.40 + Math.sin(cellX * 0.021) * 11 + Math.sin(cellX * 0.057 + 1.3) * 5;
          if (cellY > farRidge) color = mixColor(color, mixColor([0.16, 0.15, 0.27], [0.55, 0.58, 0.72], dawnProgress), 0.6);
          // 両側を土や石に挟まれた細い空間（穴・掘ったトンネル）は暗い洞（renderer_gpu.js と同じ決まり）
          if (this.isEnclosedSideways(cellX, cellY)) color = mixColor(color, [0.07, 0.05, 0.05], 0.82);
          // 水（格子の質量を双線形で読む）
          const gridX = (cellX + 0.5) / spacing;
          const gridY = (cellY + 0.5) / spacing;
          const baseX = Math.floor(gridX), baseY = Math.floor(gridY);
          const fractionX = gridX - baseX, fractionY = gridY - baseY;
          const nodeIndex = baseY * nodeCountX + baseX;
          const mass = (gridMass[nodeIndex] * (1 - fractionX) + gridMass[nodeIndex + 1] * fractionX) * (1 - fractionY)
            + (gridMass[nodeIndex + nodeCountX] * (1 - fractionX) + gridMass[nodeIndex + nodeCountX + 1] * fractionX) * fractionY;
          const density = mass / (spacing * spacing);
          const waterAlpha = smoothStep(0.22, 0.5, density);
          if (waterAlpha > 0) {
            let waterColor = mixColor(shallowWater, deepWater, Math.max(0, Math.min(1, (density - 0.6) * 1.6)));
            if (isInsidePaddy(paddyRectangles, cellX, cellY)) {
              const ripple = Math.sin(cellY * 1.7 + timeSeconds * 2.2) * 0.05;
              waterColor = mixColor(waterColor, mixColor(horizonColor, zenithColor, 0.3 + ripple), 0.5);
            }
            color = mixColor(color, waterColor, waterAlpha * 0.94);
          }
          // 苗
          for (let paddyIndex = 0; paddyIndex < paddyRectangles.length; paddyIndex++) {
            const rectangle = paddyRectangles[paddyIndex];
            const growth = paddyGrowthValues[paddyIndex] || 0;
            if (growth <= 0 || cellX < rectangle.left + 2 || cellX >= rectangle.right - 2 || cellY >= rectangle.bottom) continue;
            const stalkTopY = rectangle.bottom - growth * ((rectangle.bottom - rectangle.top) * 0.85 + 4);
            if (cellY > stalkTopY && ((cellX - rectangle.left) % 5) === 0) color = [0.40 * lightLevel, 0.70 * lightLevel, 0.30 * lightLevel];
          }
        }
        pixelBytes[pixelOffset] = toByte(color[0]);
        pixelBytes[pixelOffset + 1] = toByte(color[1]);
        pixelBytes[pixelOffset + 2] = toByte(color[2]);
        pixelBytes[pixelOffset + 3] = 255;
      }
    }
    this.offscreenContext.putImageData(this.worldImage, 0, 0);
    this.context.imageSmoothingEnabled = true;
    this.context.drawImage(this.offscreenCanvas, 0, 0, this.canvas.width, this.canvas.height);
  }
}

function smoothStep(edgeLow, edgeHigh, value) {
  const amount = Math.max(0, Math.min(1, (value - edgeLow) / (edgeHigh - edgeLow)));
  return amount * amount * (3 - 2 * amount);
}
function isInsidePaddy(paddyRectangles, cellX, cellY) {
  return paddyRectangles.some((rectangle) => cellX >= rectangle.left && cellX < rectangle.right && cellY >= rectangle.top - 3 && cellY < rectangle.bottom);
}
/** セル位置から決まる 0〜1 の値（土の粒々の模様用） */
function pseudoRandom(cellX, cellY) {
  const mixed = Math.sin(cellX * 127.1 + cellY * 311.7) * 43758.5453;
  return mixed - Math.floor(mixed);
}
