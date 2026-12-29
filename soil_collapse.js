// soil_collapse.js — 支えのない土が崩れて落ち、下に積もる動き
//
// 目的: 掘ったり盛ったりした後に、宙に浮いた土と、見えないほど薄い土の板を崩す。
//       （2026-12-24 追加。浮いた土が不自然で、幅1マスの板が水を止めていたため）
// 崩れ方:
//   1) かたまり: 石に触れず、地面ともつながらない土は、形を保ったまま落ちる。
//                何かに触れた列から順に着地し、残りの列は落ち続ける（坂や山の形に沿って積もる）。
//                狭い隙間を端から端まで覆った列は、橋のように着地する＝穴の上に土を落とすと塞がる
//   2) ほぐれ:   着地した土は、急な端から粒になる
//   3) 粒:       下か斜め下が空いていれば動く（傾き45度までの山になる）
//   4) 静止:     どの土も動かなくなった刻みで、まとめて「止まった土」に戻す
//                （1粒ずつ止めると、通りすがりの粒にさえぎられただけで崖の途中に止まる＝2026-12-24 テストで発見）
// 他ファイルとの関係:
//   - terrain.js の地形を直接書き換える。動いている土も地形では「土」なので、水はぶつかる。
//   - main.js が毎フレーム advance() を、level_verifier.js（ボット）が settleCompletely() を呼ぶ。
//   - 数値は shared_constants.js の SOIL_COLLAPSE_RULES。
// 前提: DOM を使わない（Node のボットでも動かす）。乱数を使わない（同じ操作なら同じ崩れ方になる）。
//   - water_machines.js（水門が開いた）と main.js（一手戻した）は noteSupportRemoved() で調べ直しを頼む。
// 注意: 筆が触れていない場所は調べない。面の最初の地形が勝手に崩れないようにするため。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, MATERIAL_AIR, MATERIAL_SOIL, MATERIAL_STONE, MATERIAL_GATE, SOIL_COLLAPSE_RULES,
} from "./shared_constants.js";

/** 土のマスごとの動きの状態 */
const MOTION_FIXED = 0;      // 止まっている（空気・石のマスもこの値）
const MOTION_GRAIN = 1;      // 粒になって落ちている
const MOTION_FALLING = 2;    // かたまりのまま落ちている
const MOTION_CRUMBLING = 3;  // 着地して、端からほぐれている

/** settleCompletely() の刻みの上限（決まりの誤りで終わらなくなったときの歯止め。世界の高さの数十倍） */
const SETTLE_STEP_LIMIT = 10000;

/** 土を支えられる固いものか（石と、閉じている水門） */
const isRigidMaterial = (materialValue) => materialValue === MATERIAL_STONE || materialValue === MATERIAL_GATE;

/** 2つの四角を合わせて囲む四角（片方が null ならもう片方） */
function mergeRegions(firstRegion, secondRegion) {
  if (!firstRegion) return secondRegion;
  if (!secondRegion) return firstRegion;
  return {
    left: Math.min(firstRegion.left, secondRegion.left), top: Math.min(firstRegion.top, secondRegion.top),
    right: Math.max(firstRegion.right, secondRegion.right), bottom: Math.max(firstRegion.bottom, secondRegion.bottom),
  };
}

export class SoilCollapse {
  /** @param {import("./terrain.js").TerrainGrid} terrain - 崩す地形（書き換える） */
  constructor(terrain) {
    this.terrain = terrain;
    const cellTotal = WORLD_WIDTH_CELLS * WORLD_HEIGHT_CELLS;
    /** マスごとの動きの状態（MOTION_*） */
    this.motionStates = new Uint8Array(cellTotal);
    /** 落ちているかたまりの番号（0 = どれでもない） */
    this.chunkIdentifiers = new Int32Array(cellTotal);
    /** つながりを調べた印 */
    this.connectionMarks = new Int32Array(cellTotal);
    this.reset();
  }

  /** 動きをすべて忘れる（面を始めるとき）。地形は変えない */
  reset() {
    this.motionStates.fill(MOTION_FIXED);
    this.chunkIdentifiers.fill(0);
    this.connectionMarks.fill(0);
    this.lastConnectionMark = 0;
    this.lastChunkIdentifier = 0;
    /** @type {Array<{identifier:number, cellIndexes:number[]}>} cellIndexes は下の行から順 */
    this.fallingChunks = [];
    this.grainCellIndexes = [];
    this.crumblingCellIndexes = [];
    /** 支えを調べ直す範囲 / 薄い土を探す範囲（どちらも無ければ null） */
    this.uncheckedSupportRegion = null;
    this.uncheckedThinSoilRegion = null;
    this.fallSpeedCellsPerSecond = 0;
    this.pendingFallCells = 0;
    /** 世界の下へ落ちて消えた土の数（土の量の確認用） */
    this.lostCellCount = 0;
    this.landedCellCount = 0;
  }

  /** 動いている土があるか */
  get isMoving() {
    return this.fallingChunks.length > 0 || this.grainCellIndexes.length > 0 || this.crumblingCellIndexes.length > 0;
  }

  /** 筆で地形を変えたことを知らせる（次の advance で、その周りの支えを調べる） */
  noteBrushStroke(centerX, centerY, radiusCells) {
    const reach = radiusCells + SOIL_COLLAPSE_RULES.thinSoilSearchMarginCells;
    const strokeRegion = {
      left: Math.floor(centerX - reach), top: Math.floor(centerY - reach),
      right: Math.ceil(centerX + reach), bottom: Math.ceil(centerY + reach),
    };
    this.uncheckedSupportRegion = mergeRegions(this.uncheckedSupportRegion, strokeRegion);
    // 写しを渡す（同じ物を渡すと、崩れで広がる「支え」の範囲につられて「薄い土」の範囲まで広がる）
    this.uncheckedThinSoilRegion = mergeRegions(this.uncheckedThinSoilRegion, { ...strokeRegion });
  }

  /**
   * 筆のほかの理由で支えが無くなったことを知らせる（水門が開いた・一手戻した）。周り1マスまで調べ直す。
   * 薄い土は探さない（面の最初からある薄い土が、触れてもいないのに崩れるのを防ぐ）。
   * @param {{left:number, top:number, right:number, bottom:number}} region
   */
  noteSupportRemoved({ left, top, right, bottom }) {
    this.uncheckedSupportRegion = mergeRegions(this.uncheckedSupportRegion, { left: left - 1, top: top - 1, right: right + 1, bottom: bottom + 1 });
  }

  /**
   * 時間を進めて、土を崩す（遊びで毎フレーム呼ぶ）。
   * @param {number} elapsedSeconds - 進める時間（秒）
   * @param {boolean} isSoilHeld - 盛っている途中か。真の間は新しく崩し始めない
   *   （描きかけの土が1筆ごとに落ちると、穴をまたぐ形を作れないため）
   * @returns {{landedCellCount:number}} この間に着地したかたまりのマス数（音を鳴らす判断に使う）
   */
  advance(elapsedSeconds, isSoilHeld) {
    this.landedCellCount = 0;
    if (!isSoilHeld) this.startUnsupportedSoil();
    if (!this.isMoving) {
      this.fallSpeedCellsPerSecond = 0;
      this.pendingFallCells = 0;
      return { landedCellCount: 0 };
    }
    this.fallSpeedCellsPerSecond = Math.min(
      SOIL_COLLAPSE_RULES.maximumFallSpeedCellsPerSecond,
      this.fallSpeedCellsPerSecond + SOIL_COLLAPSE_RULES.fallAccelerationCellsPerSecondSquared * elapsedSeconds,
    );
    this.pendingFallCells += this.fallSpeedCellsPerSecond * elapsedSeconds;
    while (this.pendingFallCells >= 1) {
      this.pendingFallCells -= 1;
      this.runOneStep();
    }
    return { landedCellCount: this.landedCellCount };
  }

  /** 崩れ終わるまで一気に進める（ボットと手本用） */
  settleCompletely() {
    for (let stepIndex = 0; stepIndex < SETTLE_STEP_LIMIT; stepIndex++) {
      this.startUnsupportedSoil();
      if (!this.isMoving) return;
      this.runOneStep();
    }
    throw new Error(`土の崩れが ${SETTLE_STEP_LIMIT} 刻みで終わりません（soil_collapse.js の決まりの誤り）`);
  }

  // ---------------- 崩れ始める土を見つける ----------------

  /** 調べ残しの範囲から、薄い土を粒に、支えのない土をかたまりにする */
  startUnsupportedSoil() {
    if (this.uncheckedThinSoilRegion) {
      this.loosenThinSoil(this.uncheckedThinSoilRegion);
      this.uncheckedThinSoilRegion = null;
    }
    const region = this.uncheckedSupportRegion;
    if (!region) return;
    this.uncheckedSupportRegion = null;
    const cells = this.terrain.materialCells;
    this.supportedMark = ++this.lastConnectionMark;
    // 下の行から調べる（岩盤に近いほど、支えが早く見つかる）
    for (let cellY = Math.min(WORLD_HEIGHT_CELLS - 1, region.bottom); cellY >= Math.max(0, region.top); cellY--) {
      for (let cellX = Math.max(0, region.left); cellX <= Math.min(WORLD_WIDTH_CELLS - 1, region.right); cellX++) {
        const cellIndex = cellY * WORLD_WIDTH_CELLS + cellX;
        if (cells[cellIndex] !== MATERIAL_SOIL || this.motionStates[cellIndex] !== MOTION_FIXED) continue;
        if (this.connectionMarks[cellIndex] >= this.supportedMark) continue; // この回で調べ済み
        const unsupportedCellIndexes = this.collectIfUnsupported(cellIndex);
        if (unsupportedCellIndexes) this.startFallingChunk(unsupportedCellIndexes);
      }
    }
  }

  /**
   * つながった土をたどり、支えが無ければその全マスを返す（支えがあれば null）。
   * 支え = 世界の底、または、下か横で石か閉じた水門に触れていること。
   * 横も支えに数えるのは、穴の石の壁に土がくっつき、穴を塞げるようにするため。
   */
  collectIfUnsupported(startCellIndex) {
    const cells = this.terrain.materialCells;
    const currentMark = ++this.lastConnectionMark;
    const visitedCellIndexes = [startCellIndex];
    const cellIndexStack = [startCellIndex];
    this.connectionMarks[startCellIndex] = currentMark;
    let isSupported = false;
    while (cellIndexStack.length > 0 && !isSupported) {
      const cellIndex = cellIndexStack.pop();
      const cellX = cellIndex % WORLD_WIDTH_CELLS;
      const cellY = Math.floor(cellIndex / WORLD_WIDTH_CELLS);
      if (cellY === WORLD_HEIGHT_CELLS - 1) { isSupported = true; break; }
      // 後に積んだものから調べるので、下を最後に積む（岩盤へ早く着く）
      const neighborCellIndexes = [];
      if (cellY > 0) neighborCellIndexes.push(cellIndex - WORLD_WIDTH_CELLS);
      if (cellX > 0) neighborCellIndexes.push(cellIndex - 1);
      if (cellX < WORLD_WIDTH_CELLS - 1) neighborCellIndexes.push(cellIndex + 1);
      neighborCellIndexes.push(cellIndex + WORLD_WIDTH_CELLS);
      for (const neighborCellIndex of neighborCellIndexes) {
        const isAbove = neighborCellIndex === cellIndex - WORLD_WIDTH_CELLS;
        if (isRigidMaterial(cells[neighborCellIndex]) && !isAbove) { isSupported = true; break; }
        if (cells[neighborCellIndex] !== MATERIAL_SOIL || this.motionStates[neighborCellIndex] !== MOTION_FIXED) continue;
        if (this.connectionMarks[neighborCellIndex] === this.supportedMark) { isSupported = true; break; }
        if (this.connectionMarks[neighborCellIndex] === currentMark) continue;
        this.connectionMarks[neighborCellIndex] = currentMark;
        visitedCellIndexes.push(neighborCellIndex);
        cellIndexStack.push(neighborCellIndex);
      }
    }
    if (!isSupported) return visitedCellIndexes;
    for (const cellIndex of visitedCellIndexes) this.connectionMarks[cellIndex] = this.supportedMark;
    return null;
  }

  startFallingChunk(cellIndexes) {
    const identifier = ++this.lastChunkIdentifier;
    cellIndexes.sort((first, second) => second - first); // 下の行から（動かすとき自分に重ならない順）
    for (const cellIndex of cellIndexes) {
      this.motionStates[cellIndex] = MOTION_FALLING;
      this.chunkIdentifiers[cellIndex] = identifier;
    }
    this.fallingChunks.push({ identifier, cellIndexes });
  }

  /** 両側が空気の薄い土（縦の板・横の板）を粒にする */
  loosenThinSoil(region) {
    const cells = this.terrain.materialCells;
    const thinCellIndexes = [];
    for (let cellY = Math.max(0, region.top); cellY <= Math.min(WORLD_HEIGHT_CELLS - 1, region.bottom); cellY++) {
      for (let cellX = Math.max(0, region.left); cellX <= Math.min(WORLD_WIDTH_CELLS - 1, region.right); cellX++) {
        const cellIndex = cellY * WORLD_WIDTH_CELLS + cellX;
        if (cells[cellIndex] !== MATERIAL_SOIL || this.motionStates[cellIndex] !== MOTION_FIXED) continue;
        if (this.isThinAlong(cellX, cellY, 1, 0) || this.isThinAlong(cellX, cellY, 0, 1)) thinCellIndexes.push(cellIndex);
      }
    }
    // 調べ終わってからまとめて変える（途中で変えると、隣の厚さの判定がずれる）
    for (const cellIndex of thinCellIndexes) this.turnIntoGrain(cellIndex);
  }

  /** (directionX, directionY) の向きに、厚さが上限以下で両端が空気か */
  isThinAlong(cellX, cellY, directionX, directionY) {
    let thicknessCells = 1;
    for (const sign of [-1, 1]) {
      let reach = 1;
      while (this.terrain.readMaterial(cellX + directionX * sign * reach, cellY + directionY * sign * reach) === MATERIAL_SOIL) {
        reach += 1;
        thicknessCells += 1;
        if (thicknessCells > SOIL_COLLAPSE_RULES.thinSoilThicknessCells) return false;
      }
      const endX = cellX + directionX * sign * reach;
      const endY = cellY + directionY * sign * reach;
      // 端が石や世界の外なら、支えがあるので薄い板とみなさない
      if (!this.terrain.isInsideWorld(endX, endY) || this.terrain.readMaterial(endX, endY) !== MATERIAL_AIR) return false;
    }
    return true;
  }

  // ---------------- 1刻み（最大1マス）動かす ----------------

  runOneStep() {
    this.hasProgressInStep = false;
    this.stepGrains();
    this.stepFallingChunks();
    this.stepCrumbling();
    if (!this.hasProgressInStep) this.settleRestingSoil();
  }

  /** どの土も動けなかった刻みの後始末：粒とほぐれを「止まった土」に戻す */
  settleRestingSoil() {
    if (this.grainCellIndexes.length === 0 && this.crumblingCellIndexes.length === 0) {
      // かたまりどうしが互いを待って止まっている。着地したことにする（宙に浮いたままにしない）
      for (const chunk of this.fallingChunks) this.landCells(chunk.cellIndexes);
      this.fallingChunks = [];
      return;
    }
    for (const cellIndex of [...this.grainCellIndexes, ...this.crumblingCellIndexes]) {
      this.motionStates[cellIndex] = MOTION_FIXED;
      this.includeInUncheckedRegion(cellIndex); // 止まった後に、宙に残った部分がないか調べ直す
    }
    this.grainCellIndexes = [];
    this.crumblingCellIndexes = [];
  }

  stepGrains() {
    const cells = this.terrain.materialCells;
    const remainingCellIndexes = [];
    this.grainCellIndexes.sort((first, second) => second - first); // 下の行から
    for (const cellIndex of this.grainCellIndexes) {
      if (cells[cellIndex] !== MATERIAL_SOIL) { this.motionStates[cellIndex] = MOTION_FIXED; this.hasProgressInStep = true; continue; } // 掘り取られた
      const destinationCellIndex = this.findGrainDestination(cellIndex);
      if (destinationCellIndex !== null) {
        this.moveSoilCell(cellIndex, destinationCellIndex, MOTION_GRAIN);
        if (destinationCellIndex < cells.length) remainingCellIndexes.push(destinationCellIndex);
      } else {
        remainingCellIndexes.push(cellIndex); // 今は動けない。止めるのは settleRestingSoil()
      }
    }
    this.grainCellIndexes = remainingCellIndexes;
  }

  /** 粒の行き先（真下、なければ斜め下）。動けなければ null。世界の下へ出るときは範囲外の添字を返す */
  findGrainDestination(cellIndex) {
    const cells = this.terrain.materialCells;
    const belowCellIndex = cellIndex + WORLD_WIDTH_CELLS;
    if (belowCellIndex >= cells.length || cells[belowCellIndex] === MATERIAL_AIR) return belowCellIndex;
    const cellX = cellIndex % WORLD_WIDTH_CELLS;
    const cellY = Math.floor(cellIndex / WORLD_WIDTH_CELLS);
    const firstDirection = (cellX + cellY) % 2 === 0 ? 1 : -1; // 片側へ寄らないよう、場所ごとに向きを変える
    for (const direction of [firstDirection, -firstDirection]) {
      if (this.canSlideToward(cellX, cellY, direction)) return belowCellIndex + direction;
    }
    return null;
  }

  /** 横と斜め下が空いていて、滑り落ちられるか（世界の端の外へは滑らない） */
  canSlideToward(cellX, cellY, direction) {
    return this.terrain.isInsideWorld(cellX + direction, cellY + 1)
      && this.terrain.readMaterial(cellX + direction, cellY) === MATERIAL_AIR
      && this.terrain.readMaterial(cellX + direction, cellY + 1) === MATERIAL_AIR;
  }

  stepFallingChunks() {
    const cells = this.terrain.materialCells;
    // 低いかたまりから動かす（上のかたまりが、下のかたまりの動いた後の場所を使えるように）
    this.fallingChunks.sort((first, second) => (second.cellIndexes[0] ?? 0) - (first.cellIndexes[0] ?? 0));
    const remainingChunks = [];
    for (const chunk of this.fallingChunks) {
      chunk.cellIndexes = chunk.cellIndexes.filter((cellIndex) => {
        if (cells[cellIndex] === MATERIAL_SOIL) return true;
        this.motionStates[cellIndex] = MOTION_FIXED; // 落ちる途中で掘り取られた
        this.chunkIdentifiers[cellIndex] = 0;
        return false;
      });
      if (chunk.cellIndexes.length === 0) { this.hasProgressInStep = true; continue; }
      const landingCellIndexes = [];
      const airborneCellIndexes = [];
      const landingCellSet = new Set();
      let mustWait = false;
      // 下の行から順に調べるので、着地した列の上のマスは「下が着地したか」を見るだけでよい
      for (const cellIndex of chunk.cellIndexes) {
        const belowCellIndex = cellIndex + WORLD_WIDTH_CELLS;
        let isLanding = false;
        if (belowCellIndex < cells.length) {
          if (cells[belowCellIndex] === MATERIAL_AIR) isLanding = this.isBridgingGap(cellIndex);
          else if (this.chunkIdentifiers[belowCellIndex] === chunk.identifier) isLanding = landingCellSet.has(belowCellIndex);
          else {
            const belowMotionState = this.motionStates[belowCellIndex];
            isLanding = belowMotionState === MOTION_FIXED || belowMotionState === MOTION_CRUMBLING;
            if (!isLanding) mustWait = true; // 下の粒かかたまりがまだ動いている
          }
        }
        if (isLanding) { landingCellSet.add(cellIndex); landingCellIndexes.push(cellIndex); }
        else airborneCellIndexes.push(cellIndex);
      }
      if (landingCellIndexes.length > 0) this.landCells(landingCellIndexes);
      chunk.cellIndexes = airborneCellIndexes;
      if (!mustWait) {
        for (const cellIndex of chunk.cellIndexes) {
          this.chunkIdentifiers[cellIndex] = 0;
          const belowCellIndex = cellIndex + WORLD_WIDTH_CELLS;
          this.moveSoilCell(cellIndex, belowCellIndex, MOTION_FALLING);
          if (belowCellIndex < cells.length) this.chunkIdentifiers[belowCellIndex] = chunk.identifier;
        }
        chunk.cellIndexes = chunk.cellIndexes
          .map((cellIndex) => cellIndex + WORLD_WIDTH_CELLS)
          .filter((cellIndex) => cellIndex < cells.length);
      }
      if (chunk.cellIndexes.length > 0) remainingChunks.push(chunk);
    }
    this.fallingChunks = remainingChunks;
  }

  /** 落ちていた土を着地させる（この後、急な端がほぐれる） */
  landCells(cellIndexes) {
    for (const cellIndex of cellIndexes) {
      this.motionStates[cellIndex] = MOTION_CRUMBLING;
      this.chunkIdentifiers[cellIndex] = 0;
      this.crumblingCellIndexes.push(cellIndex);
    }
    this.landedCellCount += cellIndexes.length;
    this.hasProgressInStep = true;
  }

  /** 着地した土を、急な端からほぐす（支えていた土が動いて、下が空いた所もほぐす） */
  stepCrumbling() {
    if (this.crumblingCellIndexes.length === 0) return;
    const cells = this.terrain.materialCells;
    const remainingCellIndexes = [];
    const loosenedCellIndexes = [];
    for (const cellIndex of this.crumblingCellIndexes) {
      if (cells[cellIndex] !== MATERIAL_SOIL) { this.motionStates[cellIndex] = MOTION_FIXED; continue; }
      if (this.shouldCrumbleAt(cellIndex)) loosenedCellIndexes.push(cellIndex);
      else remainingCellIndexes.push(cellIndex);
    }
    for (const cellIndex of loosenedCellIndexes) this.turnIntoGrain(cellIndex);
    if (loosenedCellIndexes.length > 0) this.hasProgressInStep = true;
    this.crumblingCellIndexes = remainingCellIndexes;
  }

  shouldCrumbleAt(cellIndex) {
    const cellX = cellIndex % WORLD_WIDTH_CELLS;
    const cellY = Math.floor(cellIndex / WORLD_WIDTH_CELLS);
    if (cellY === WORLD_HEIGHT_CELLS - 1) return false;
    if (this.terrain.readMaterial(cellX, cellY + 1) === MATERIAL_AIR) return !this.isBridgingGap(cellIndex);
    // 上に土が載っていない端だけが滑る（下の段から抜くと、上が浮いてしまう）
    if (this.terrain.readMaterial(cellX, cellY - 1) !== MATERIAL_AIR) return false;
    return this.canSlideToward(cellX, cellY, 1) || this.canSlideToward(cellX, cellY, -1);
  }

  /**
   * そのマスが、真下の狭い隙間を渡る「橋」の一部か。
   * 橋 = 真下の隙間が上限の幅以下で、左右を固いもので囲まれ、このマスの行の土が隙間を端から端まで覆っていること。
   * （覆っていることを条件にしないと、穴より狭い土が穴の途中で宙に止まる）
   */
  isBridgingGap(cellIndex) {
    const cellX = cellIndex % WORLD_WIDTH_CELLS;
    const cellY = Math.floor(cellIndex / WORLD_WIDTH_CELLS);
    let gapWidthCells = 1;
    for (const direction of [-1, 1]) {
      let reachedX = cellX + direction;
      for (; ; reachedX += direction) {
        if (!this.terrain.isInsideWorld(reachedX, cellY)) return false;
        if (this.terrain.readMaterial(reachedX, cellY) === MATERIAL_AIR) return false; // 覆いが途切れている
        if (this.terrain.readMaterial(reachedX, cellY + 1) !== MATERIAL_AIR) break;    // 隙間の縁に着いた
        gapWidthCells += 1;
        if (gapWidthCells > SOIL_COLLAPSE_RULES.maximumBridgeSpanCells) return false;
      }
    }
    return true;
  }

  // ---------------- 部品 ----------------

  turnIntoGrain(cellIndex) {
    this.motionStates[cellIndex] = MOTION_GRAIN;
    this.grainCellIndexes.push(cellIndex);
    this.includeInUncheckedRegion(cellIndex);
  }

  /** 土を1マス移す。行き先が世界の下なら消える */
  moveSoilCell(fromCellIndex, toCellIndex, motionState) {
    const cells = this.terrain.materialCells;
    cells[fromCellIndex] = MATERIAL_AIR;
    this.motionStates[fromCellIndex] = MOTION_FIXED;
    if (toCellIndex < cells.length) {
      cells[toCellIndex] = MATERIAL_SOIL;
      this.motionStates[toCellIndex] = motionState;
    } else {
      this.lostCellCount += 1;
    }
    this.includeInUncheckedRegion(fromCellIndex); // ここに載っていた土の支えが無くなったかもしれない
    this.terrain.markChanged();
    this.hasProgressInStep = true;
  }

  /** そのマスと周り1マスを、支えを調べ直す範囲に入れる */
  includeInUncheckedRegion(cellIndex) {
    const cellX = cellIndex % WORLD_WIDTH_CELLS;
    const cellY = Math.floor(cellIndex / WORLD_WIDTH_CELLS);
    const region = this.uncheckedSupportRegion;
    if (!region) {
      this.uncheckedSupportRegion = { left: cellX - 1, top: cellY - 1, right: cellX + 1, bottom: cellY + 1 };
      return;
    }
    region.left = Math.min(region.left, cellX - 1);
    region.top = Math.min(region.top, cellY - 1);
    region.right = Math.max(region.right, cellX + 1);
    region.bottom = Math.max(region.bottom, cellY + 1);
  }
}
