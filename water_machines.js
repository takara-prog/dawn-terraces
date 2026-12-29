// water_machines.js — 水車と水門（水が当たると水車が回り、つながった水門が上がる）
//
// 目的: 「水をどこへ先に通すか」を考える仕掛けを、遊びとボットで同じ決まりで動かす。
// 決まり:
//   - 水車は、周りの四角を通る水の流れの強さで回る。水の流れは変えない（計るだけ）。
//   - 水車を通った水の量が決まった分に達すると、つながった水門が開き切る。途中までなら、その分だけ上がる。
//   - 1つの水門に2つの水車がつながっていれば、両方が回らないと開かない（遅い方に合わせる）。
//   - 上がった水門は下がらない（失敗を作らない・粒が門に埋まらない）。
// 他ファイルとの関係:
//   - 流れの強さは simulation_gpu.js の readWheelMovingWater() か simulation_cpu.js の measureMovingWaterInRectangles()。
//   - 水門は terrain.js のマス（MATERIAL_GATE）を、下の段から空気に変えるだけ。水の計算の式には触れない。
//   - 水門に寄りかかっていた土の支えは soil_collapse.js が調べ直す。
//   - 面の書き方は level_building_kit.js の buildWaterWheel / buildWaterGate。数値は shared_constants.js の WATER_MACHINE_RULES。
// 前提: DOM を使わない（Node のボットでも動かす）。乱数を使わない。

import { WORLD_WIDTH_CELLS, MATERIAL_AIR, MATERIAL_GATE, WATER_MACHINE_RULES } from "./shared_constants.js";

/**
 * 水車が流れを計る四角（水車を囲む正方形）。
 * @param {{centerX:number, centerY:number, radiusCells:number}} waterWheel
 * @returns {{left:number, top:number, right:number, bottom:number}}
 */
export function computeWheelRectangle({ centerX, centerY, radiusCells }) {
  return { left: centerX - radiusCells, top: centerY - radiusCells, right: centerX + radiusCells, bottom: centerY + radiusCells };
}

export class WaterMachines {
  /**
   * @param {object} options
   * @param {import("./terrain.js").TerrainGrid} options.terrain - 水門のある地形（書き換える）
   * @param {import("./soil_collapse.js").SoilCollapse} options.soilCollapse - 水門が開いたことを知らせる先
   * @param {Array<{centerX:number, centerY:number, radiusCells:number, turnDirection:1|-1, gateIndex:number}>} options.waterWheels
   * @param {Array<{left:number, top:number, right:number, bottom:number}>} options.gates - right と bottom は含まない
   */
  constructor({ terrain, soilCollapse, waterWheels, gates }) {
    this.terrain = terrain;
    this.soilCollapse = soilCollapse;
    /** 水車ごとの状態。progress = 必要な水の量のうち、もう通った割合（0〜1） */
    this.wheelStates = waterWheels.map((waterWheel) => ({
      ...waterWheel, rectangle: computeWheelRectangle(waterWheel), angleRadians: 0, turnSpeed: 0, progress: 0,
    }));
    /** 水門ごとの状態。openedRowCount = 下から何段ぶん開いたか */
    this.gateStates = gates.map((gate, gateIndex) => ({
      ...gate, openedRowCount: 0, wheelStates: this.wheelStates.filter((wheelState) => wheelState.gateIndex === gateIndex),
    }));
  }

  /** 流れを計る四角の一覧（水の計算へ渡す） */
  get wheelRectangles() { return this.wheelStates.map((wheelState) => wheelState.rectangle); }

  /**
   * 時間を進める。
   * @param {number} elapsedSeconds
   * @param {number[]} movingWaterList - 水車ごとの「水の面積 × 速さ」の合計
   * @returns {{hasGateMoved:boolean, fullyOpenedGateCount:number, finishedHalfTurnCount:number}} この間の変化（音を鳴らす判断に使う）
   */
  advance(elapsedSeconds, movingWaterList) {
    let finishedHalfTurnCount = 0;
    this.wheelStates.forEach((wheelState, wheelIndex) => {
      const halfTurnNumberBefore = Math.floor(wheelState.angleRadians / Math.PI);
      this.turnWheel(wheelState, movingWaterList[wheelIndex] || 0, elapsedSeconds);
      finishedHalfTurnCount += Math.abs(Math.floor(wheelState.angleRadians / Math.PI) - halfTurnNumberBefore);
    });
    let hasGateMoved = false;
    let fullyOpenedGateCount = 0;
    for (const gateState of this.gateStates) {
      const totalRowCount = gateState.bottom - gateState.top;
      const targetRowCount = Math.floor(this.readGateOpenRatio(gateState) * totalRowCount);
      if (targetRowCount <= gateState.openedRowCount) continue;
      this.liftGate(gateState, targetRowCount);
      hasGateMoved = true;
      if (targetRowCount === totalRowCount) fullyOpenedGateCount += 1;
    }
    return { hasGateMoved, fullyOpenedGateCount, finishedHalfTurnCount };
  }

  /** 水車を1つ回す。弱い流れ（しぶき）では回らない */
  turnWheel(wheelState, movingWater, elapsedSeconds) {
    const rules = WATER_MACHINE_RULES;
    // 「水の面積 × 速さ」を水車の幅で割ると、1秒に通る水の面積（湧き水の量と同じ単位）になる
    const flow = movingWater / (wheelState.radiusCells * 2);
    const usefulFlow = flow < rules.minimumTurningFlow ? 0 : Math.min(flow, rules.fullSpeedFlow);
    const targetSpeed = rules.maximumTurnRadiansPerSecond * usefulFlow / rules.fullSpeedFlow;
    wheelState.turnSpeed += (targetSpeed - wheelState.turnSpeed) * Math.min(1, rules.turnEasingPerSecond * elapsedSeconds);
    wheelState.angleRadians += wheelState.turnSpeed * wheelState.turnDirection * elapsedSeconds;
    wheelState.progress = Math.min(1, wheelState.progress + usefulFlow * elapsedSeconds / rules.flowAreaToOpenGate);
  }

  /** 水門が開き切っているか */
  isGateOpen(gateIndex) {
    const gateState = this.gateStates[gateIndex];
    return gateState.openedRowCount === gateState.bottom - gateState.top;
  }

  /** 水門の開き具合（つながった水車のうち、いちばん遅いものに合わせる。水車が無い門は開かない） */
  readGateOpenRatio(gateState) {
    if (gateState.wheelStates.length === 0) return 0;
    return Math.min(...gateState.wheelStates.map((wheelState) => wheelState.progress));
  }

  /** 水門の下の段から空気に変える */
  liftGate(gateState, targetRowCount) {
    const cells = this.terrain.materialCells;
    for (let rowFromBottom = gateState.openedRowCount; rowFromBottom < targetRowCount; rowFromBottom++) {
      const cellY = gateState.bottom - 1 - rowFromBottom;
      for (let cellX = gateState.left; cellX < gateState.right; cellX++) {
        const cellIndex = cellY * WORLD_WIDTH_CELLS + cellX;
        if (cells[cellIndex] === MATERIAL_GATE) cells[cellIndex] = MATERIAL_AIR;
      }
    }
    gateState.openedRowCount = targetRowCount;
    this.terrain.markChanged();
    this.soilCollapse.noteSupportRemoved(gateState);
  }
}
