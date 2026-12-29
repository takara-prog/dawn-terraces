// simulation_cpu.js — 水の計算（CPU 版・MLS-MPM 法）
//
// 目的: WebGPU が使えない環境の予備として、粒を減らして同じ決まりで水を動かす。
//       また、ボット確認（level_verifier.js）が Node 上でこの計算を使う。
// 他ファイルとの関係:
//   - 数値は shared_constants.js が正本。GPU 版（simulation_gpu.js の WGSL）と同じ式を書いている。
//     式を変えるときは両方を必ず揃えること（片方だけ直すと、ボットの確認と本番の動きがずれる）。
//   - 地形は terrain.js の TerrainGrid を読むだけ（書き換えない）。
//   - 描画は renderer_canvas.js が gridMassValues / gridVelocityValues を読む。
// 方法（MLS-MPM・Hu ら 2018。流体は「格子から密度を測って圧力を出す」形）:
//   1a) 粒→格子：粒の運動量と質量を周り 3×3 の格子点へ配る（2次 B スプライン重み）
//   1b) 粒→格子：周りの格子の質量から密度を測り、圧力で押し返す運動量を足す
//   2) 格子：速度 = 運動量 / 質量、重力を足す、地形に食い込む向きの速度を消す
//   3) 格子→粒：周りの格子速度を集め、粒を動かし、体積変化 J を更新する
// 前提: DOM を使わない（Node でも動く）。乱数は種つきで、同じ種なら同じ結果になる。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, WATER_PHYSICS,
  computeStableTimeStepSeconds, MAXIMUM_SUBSTEPS_PER_FRAME, MAXIMUM_SPRING_COUNT,
} from "./shared_constants.js";

/** 種つき乱数（mulberry32）。同じ種で同じ並びを返す */
export function createSeededRandom(seedNumber) {
  let state = seedNumber >>> 0;
  return function nextRandomUnit() {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export class CpuWaterSimulation {
  /**
   * @param {object} options
   * @param {import("./terrain.js").TerrainGrid} options.terrain - 地形（読むだけ）
   * @param {number} options.gridSpacingCells - 格子幅（世界セル）
   * @param {number} options.maximumParticleCount - 粒の上限
   * @param {number} [options.randomSeed=1] - 湧き水の位置のばらつきの種
   */
  constructor({ terrain, gridSpacingCells, maximumParticleCount, randomSeed = 1 }) {
    this.terrain = terrain;
    this.gridSpacing = gridSpacingCells;
    this.inverseGridSpacing = 1 / gridSpacingCells;
    this.gridNodeCountX = Math.ceil(WORLD_WIDTH_CELLS / gridSpacingCells) + 1;
    this.gridNodeCountY = Math.ceil(WORLD_HEIGHT_CELLS / gridSpacingCells) + 1;
    const gridNodeTotal = this.gridNodeCountX * this.gridNodeCountY;

    this.maximumParticleCount = maximumParticleCount;
    /** 粒1つが表す水の面積（世界セル²）。田んぼの水量の計算に使う */
    this.particleAreaCells = (gridSpacingCells * gridSpacingCells) / WATER_PHYSICS.particlesPerGridCellArea;
    this.particleMass = this.particleAreaCells; // 密度 1

    // 粒の状態（構造体の配列ではなく、種類ごとの配列にして速くする）
    this.particlePositionX = new Float32Array(maximumParticleCount);
    this.particlePositionY = new Float32Array(maximumParticleCount);
    this.particleVelocityX = new Float32Array(maximumParticleCount);
    this.particleVelocityY = new Float32Array(maximumParticleCount);
    this.particleAffine00 = new Float32Array(maximumParticleCount); // 粒の周りの速度の傾き（APIC の C 行列）
    this.particleAffine01 = new Float32Array(maximumParticleCount);
    this.particleAffine10 = new Float32Array(maximumParticleCount);
    this.particleAffine11 = new Float32Array(maximumParticleCount);
    this.particleIsActive = new Uint8Array(maximumParticleCount);

    // 格子
    this.gridMassValues = new Float32Array(gridNodeTotal);
    this.gridMomentumX = new Float32Array(gridNodeTotal);
    this.gridMomentumY = new Float32Array(gridNodeTotal);
    this.gridVelocityValues = new Float32Array(gridNodeTotal * 2); // 描画（しぶき）用に x,y を交互に
    this.gridNodeIsSolid = new Uint8Array(gridNodeTotal);
    this.gridNodeNormalX = new Float32Array(gridNodeTotal); // 固い格子点から空気へ向かう向き
    this.gridNodeNormalY = new Float32Array(gridNodeTotal);
    this.knownTerrainRevision = -1;

    this.timeStepSeconds = computeStableTimeStepSeconds(gridSpacingCells);
    this.spawnCursorIndex = 0;
    /** @type {Array<{x:number,y:number,radius:number,velocityX:number,velocityY:number,flowAreaPerSecond:number}>} */
    this.springs = [];
    this.pendingSpawnParticles = []; // 湧き口ごとの、端数の持ち越し
    this.nextRandomUnit = createSeededRandom(randomSeed);
    this.activeParticleCount = 0;
  }

  /** 湧き口を設定する（最大 MAXIMUM_SPRING_COUNT。空の配列で止める） */
  setSprings(springList) {
    this.springs = springList.slice(0, MAXIMUM_SPRING_COUNT);
    this.pendingSpawnParticles = this.springs.map(() => 0);
  }

  /** 水を全部消す（「水を入れ直す」） */
  removeAllWater() {
    this.particleIsActive.fill(0);
    this.activeParticleCount = 0;
    this.spawnCursorIndex = 0;
  }

  /**
   * 地形が変わっていたら、格子点の「固い」「面の向き」を作り直す。
   * 格子点は、その点を中心とする格子幅の四角に入るセルの半分以上が固ければ固いとみなす。
   * 経緯: 最初は「1つでも固ければ固い」だったが、粗い CPU 版で掘ったトンネルのつなぎ目が塞がり、
   *       四の田が解けなくなった（2026-12-08）。畦・穴の壁は3セル以上あるので半分の決まりで漏れない。
   */
  refreshTerrainIfChanged() {
    if (this.knownTerrainRevision === this.terrain.revisionNumber) return;
    this.knownTerrainRevision = this.terrain.revisionNumber;
    const halfSpacing = this.gridSpacing / 2;
    for (let nodeY = 0; nodeY < this.gridNodeCountY; nodeY++) {
      for (let nodeX = 0; nodeX < this.gridNodeCountX; nodeX++) {
        const worldX = nodeX * this.gridSpacing;
        const worldY = nodeY * this.gridSpacing;
        let solidCellCount = 0;
        let coveredCellCount = 0;
        for (let cellY = Math.floor(worldY - halfSpacing); cellY <= Math.floor(worldY + halfSpacing - 1e-4); cellY++) {
          for (let cellX = Math.floor(worldX - halfSpacing); cellX <= Math.floor(worldX + halfSpacing - 1e-4); cellX++) {
            coveredCellCount++;
            if (this.terrain.readMaterial(cellX, cellY) !== 0) solidCellCount++;
          }
        }
        this.gridNodeIsSolid[nodeY * this.gridNodeCountX + nodeX] = solidCellCount * 2 >= coveredCellCount ? 1 : 0;
      }
    }
    for (let nodeY = 0; nodeY < this.gridNodeCountY; nodeY++) {
      for (let nodeX = 0; nodeX < this.gridNodeCountX; nodeX++) {
        const nodeIndex = nodeY * this.gridNodeCountX + nodeX;
        const solidLeft = this.readNodeSolid(nodeX - 1, nodeY);
        const solidRight = this.readNodeSolid(nodeX + 1, nodeY);
        const solidUp = this.readNodeSolid(nodeX, nodeY - 1);
        const solidDown = this.readNodeSolid(nodeX, nodeY + 1);
        let normalX = solidLeft - solidRight;
        let normalY = solidUp - solidDown;
        const normalLength = Math.hypot(normalX, normalY);
        if (normalLength > 0) { normalX /= normalLength; normalY /= normalLength; }
        this.gridNodeNormalX[nodeIndex] = normalX;
        this.gridNodeNormalY[nodeIndex] = normalY;
      }
    }
  }

  /** 格子点が固いか（範囲外は空気） */
  readNodeSolid(nodeX, nodeY) {
    if (nodeX < 0 || nodeY < 0 || nodeX >= this.gridNodeCountX || nodeY >= this.gridNodeCountY) return 0;
    return this.gridNodeIsSolid[nodeY * this.gridNodeCountX + nodeX];
  }

  /** 湧き水から粒を出す（空いている粒だけを使う。全部使用中なら出ない＝水の上限） */
  spawnParticlesForDuration(durationSeconds) {
    this.springs.forEach((spring, springIndex) => {
      this.pendingSpawnParticles[springIndex] += spring.flowAreaPerSecond * durationSeconds / this.particleAreaCells;
      const particlesToSpawn = Math.floor(this.pendingSpawnParticles[springIndex]);
      this.pendingSpawnParticles[springIndex] -= particlesToSpawn;
      this.spawnParticlesAt(spring, particlesToSpawn);
    });
  }

  /** 1つの湧き口から、決まった数の粒を出す */
  spawnParticlesAt(spring, requestedParticleCount) {
    let particlesToSpawn = requestedParticleCount;
    let attemptsLeft = particlesToSpawn * 2;
    while (particlesToSpawn > 0 && attemptsLeft-- > 0) {
      const particleIndex = this.spawnCursorIndex;
      this.spawnCursorIndex = (this.spawnCursorIndex + 1) % this.maximumParticleCount;
      if (this.particleIsActive[particleIndex]) continue;
      const angle = this.nextRandomUnit() * Math.PI * 2;
      const distance = Math.sqrt(this.nextRandomUnit()) * spring.radius;
      this.particlePositionX[particleIndex] = spring.x + Math.cos(angle) * distance;
      this.particlePositionY[particleIndex] = spring.y + Math.sin(angle) * distance;
      this.particleVelocityX[particleIndex] = spring.velocityX;
      this.particleVelocityY[particleIndex] = spring.velocityY;
      this.particleAffine00[particleIndex] = 0; this.particleAffine01[particleIndex] = 0;
      this.particleAffine10[particleIndex] = 0; this.particleAffine11[particleIndex] = 0;
      this.particleIsActive[particleIndex] = 1;
      particlesToSpawn--;
    }
  }

  /**
   * 1フレームぶん水を進める。
   * @param {number} frameSeconds - 進める水の時間（秒）
   * @returns {number} 実際に回した計算刻みの数
   */
  advanceFrame(frameSeconds) {
    this.refreshTerrainIfChanged();
    const substepCount = Math.min(MAXIMUM_SUBSTEPS_PER_FRAME, Math.max(1, Math.ceil(frameSeconds / this.timeStepSeconds)));
    this.spawnParticlesForDuration(substepCount * this.timeStepSeconds);
    for (let substepIndex = 0; substepIndex < substepCount; substepIndex++) this.runOneSubstep();
    return substepCount;
  }

  /**
   * 画面なしのボット用：指定した水の時間ぶん、刻みの上限なしで正確に進める。
   * （advanceFrame は画面が固まらないよう1フレーム最大 MAXIMUM_SUBSTEPS_PER_FRAME 刻みで打ち切るため、
   *   長い時間を渡すと実際の水の時間が足りなくなる。2026-12-08 これでボットの時計がずれた）
   * @param {number} simulatedSeconds - 進める水の時間（秒）
   * @returns {number} 実際に進めた水の時間（刻みの整数倍）
   */
  advanceSimulatedSeconds(simulatedSeconds) {
    this.refreshTerrainIfChanged();
    const substepCount = Math.max(1, Math.round(simulatedSeconds / this.timeStepSeconds));
    this.spawnParticlesForDuration(substepCount * this.timeStepSeconds);
    for (let substepIndex = 0; substepIndex < substepCount; substepIndex++) this.runOneSubstep();
    return substepCount * this.timeStepSeconds;
  }

  /** 計算1刻み（粒→格子→粒） */
  runOneSubstep() {
    const timeStep = this.timeStepSeconds;
    const spacing = this.gridSpacing;
    const inverseSpacing = this.inverseGridSpacing;
    const nodeCountX = this.gridNodeCountX;
    const nodeCountY = this.gridNodeCountY;
    const gridMass = this.gridMassValues;
    const gridMomentumX = this.gridMomentumX;
    const gridMomentumY = this.gridMomentumY;
    gridMass.fill(0); gridMomentumX.fill(0); gridMomentumY.fill(0);

    const particleMass = this.particleMass;
    const bulkModulus = WATER_PHYSICS.bulkModulus;
    const restDensity = WATER_PHYSICS.restDensity;
    const inverseSpacingSquared = inverseSpacing * inverseSpacing;
    const weightsX = [0, 0, 0];
    const weightsY = [0, 0, 0];

    // ---- 1a) 粒 → 格子：質量と運動量（速度の傾き C を含む） ----
    for (let particleIndex = 0; particleIndex < this.maximumParticleCount; particleIndex++) {
      if (!this.particleIsActive[particleIndex]) continue;
      const scaledX = this.particlePositionX[particleIndex] * inverseSpacing;
      const scaledY = this.particlePositionY[particleIndex] * inverseSpacing;
      const baseNodeX = Math.floor(scaledX - 0.5);
      const baseNodeY = Math.floor(scaledY - 0.5);
      const fractionX = scaledX - baseNodeX;
      const fractionY = scaledY - baseNodeY;
      fillQuadraticWeights(fractionX, weightsX);
      fillQuadraticWeights(fractionY, weightsY);
      const velocityX = this.particleVelocityX[particleIndex];
      const velocityY = this.particleVelocityY[particleIndex];
      const affine00 = this.particleAffine00[particleIndex], affine01 = this.particleAffine01[particleIndex];
      const affine10 = this.particleAffine10[particleIndex], affine11 = this.particleAffine11[particleIndex];
      for (let offsetX = 0; offsetX < 3; offsetX++) {
        for (let offsetY = 0; offsetY < 3; offsetY++) {
          const weight = weightsX[offsetX] * weightsY[offsetY];
          const deltaX = (offsetX - fractionX) * spacing;
          const deltaY = (offsetY - fractionY) * spacing;
          const nodeIndex = (baseNodeY + offsetY) * nodeCountX + (baseNodeX + offsetX);
          const weightedMass = weight * particleMass;
          gridMomentumX[nodeIndex] += weightedMass * (velocityX + affine00 * deltaX + affine01 * deltaY);
          gridMomentumY[nodeIndex] += weightedMass * (velocityY + affine10 * deltaX + affine11 * deltaY);
          gridMass[nodeIndex] += weightedMass;
        }
      }
    }

    // ---- 1b) 粒 → 格子：圧力（周りの格子の質量から、その場の密度を測る） ----
    for (let particleIndex = 0; particleIndex < this.maximumParticleCount; particleIndex++) {
      if (!this.particleIsActive[particleIndex]) continue;
      const scaledX = this.particlePositionX[particleIndex] * inverseSpacing;
      const scaledY = this.particlePositionY[particleIndex] * inverseSpacing;
      const baseNodeX = Math.floor(scaledX - 0.5);
      const baseNodeY = Math.floor(scaledY - 0.5);
      const fractionX = scaledX - baseNodeX;
      const fractionY = scaledY - baseNodeY;
      fillQuadraticWeights(fractionX, weightsX);
      fillQuadraticWeights(fractionY, weightsY);
      let density = 0;
      for (let offsetX = 0; offsetX < 3; offsetX++) {
        for (let offsetY = 0; offsetY < 3; offsetY++) {
          density += weightsX[offsetX] * weightsY[offsetY] * gridMass[(baseNodeY + offsetY) * nodeCountX + (baseNodeX + offsetX)];
        }
      }
      density *= inverseSpacingSquared;
      if (density <= restDensity) continue; // 圧力 0（引っぱらない）
      const pressure = bulkModulus * (density - restDensity);
      const particleVolumeNow = particleMass / density;
      // MLS-MPM の式 16：応力 = −圧力×単位行列 → 格子点へ「粒から離れる向き」の運動量を足す
      const pressureTerm = particleVolumeNow * 4 * inverseSpacingSquared * pressure * timeStep;
      for (let offsetX = 0; offsetX < 3; offsetX++) {
        for (let offsetY = 0; offsetY < 3; offsetY++) {
          const weight = weightsX[offsetX] * weightsY[offsetY];
          const nodeIndex = (baseNodeY + offsetY) * nodeCountX + (baseNodeX + offsetX);
          gridMomentumX[nodeIndex] += weight * pressureTerm * (offsetX - fractionX) * spacing;
          gridMomentumY[nodeIndex] += weight * pressureTerm * (offsetY - fractionY) * spacing;
        }
      }
    }

    // ---- 2) 格子：速度・重力・地形 ----
    const gravityStep = timeStep * WATER_PHYSICS.gravityCellsPerSecondSquared;
    const gridVelocity = this.gridVelocityValues;
    for (let nodeY = 0; nodeY < nodeCountY; nodeY++) {
      for (let nodeX = 0; nodeX < nodeCountX; nodeX++) {
        const nodeIndex = nodeY * nodeCountX + nodeX;
        const nodeMass = gridMass[nodeIndex];
        if (nodeMass <= 0) { gridVelocity[nodeIndex * 2] = 0; gridVelocity[nodeIndex * 2 + 1] = 0; continue; }
        let velocityX = gridMomentumX[nodeIndex] / nodeMass;
        let velocityY = gridMomentumY[nodeIndex] / nodeMass + gravityStep;
        const resolved = resolveBoundaryVelocity(
          velocityX, velocityY,
          this.gridNodeIsSolid[nodeIndex], this.gridNodeNormalX[nodeIndex], this.gridNodeNormalY[nodeIndex],
          nodeY,
        );
        gridVelocity[nodeIndex * 2] = resolved[0];
        gridVelocity[nodeIndex * 2 + 1] = resolved[1];
      }
    }

    // ---- 3) 格子 → 粒 ----
    const velocityLimit = WATER_PHYSICS.velocityLimitCellsPerSecond;
    const worldMarginCells = spacing * 2;
    let activeCount = 0;
    for (let particleIndex = 0; particleIndex < this.maximumParticleCount; particleIndex++) {
      if (!this.particleIsActive[particleIndex]) continue;
      const oldPositionX = this.particlePositionX[particleIndex];
      const oldPositionY = this.particlePositionY[particleIndex];
      const scaledX = oldPositionX * inverseSpacing;
      const scaledY = oldPositionY * inverseSpacing;
      const baseNodeX = Math.floor(scaledX - 0.5);
      const baseNodeY = Math.floor(scaledY - 0.5);
      const fractionX = scaledX - baseNodeX;
      const fractionY = scaledY - baseNodeY;
      fillQuadraticWeights(fractionX, weightsX);
      fillQuadraticWeights(fractionY, weightsY);
      let newVelocityX = 0, newVelocityY = 0;
      let newAffine00 = 0, newAffine01 = 0, newAffine10 = 0, newAffine11 = 0;
      for (let offsetX = 0; offsetX < 3; offsetX++) {
        for (let offsetY = 0; offsetY < 3; offsetY++) {
          const weight = weightsX[offsetX] * weightsY[offsetY];
          const deltaX = (offsetX - fractionX) * spacing;
          const deltaY = (offsetY - fractionY) * spacing;
          const nodeIndex = (baseNodeY + offsetY) * nodeCountX + (baseNodeX + offsetX);
          const nodeVelocityX = gridVelocity[nodeIndex * 2];
          const nodeVelocityY = gridVelocity[nodeIndex * 2 + 1];
          newVelocityX += weight * nodeVelocityX;
          newVelocityY += weight * nodeVelocityY;
          const affineScale = 4 * weight * inverseSpacing * inverseSpacing;
          newAffine00 += affineScale * nodeVelocityX * deltaX;
          newAffine01 += affineScale * nodeVelocityX * deltaY;
          newAffine10 += affineScale * nodeVelocityY * deltaX;
          newAffine11 += affineScale * nodeVelocityY * deltaY;
        }
      }
      const speed = Math.hypot(newVelocityX, newVelocityY);
      if (speed > velocityLimit) { newVelocityX *= velocityLimit / speed; newVelocityY *= velocityLimit / speed; }

      let newPositionX = oldPositionX + timeStep * newVelocityX;
      let newPositionY = oldPositionY + timeStep * newVelocityY;

      // 地形に入り込んだ粒：元の場所が空いていれば戻す。土を盛って埋まったときは上へ逃がす
      if (this.terrain.isSolidAtWorldPosition(newPositionX, newPositionY)) {
        if (!this.terrain.isSolidAtWorldPosition(oldPositionX, oldPositionY)) {
          newPositionX = oldPositionX; newPositionY = oldPositionY;
          newVelocityX = 0; newVelocityY = 0;
        } else {
          const escapedY = findFreeCellAbove(this.terrain, oldPositionX, oldPositionY);
          if (escapedY === null) { this.particleIsActive[particleIndex] = 0; continue; }
          newPositionX = oldPositionX; newPositionY = escapedY;
          newVelocityX = 0; newVelocityY = 0;
        }
      }
      // 世界の外へ出た粒は消す（川・海へ流れ去った扱い）。上だけは天井
      if (newPositionX < worldMarginCells || newPositionX > WORLD_WIDTH_CELLS - worldMarginCells
        || newPositionY > WORLD_HEIGHT_CELLS - worldMarginCells) {
        this.particleIsActive[particleIndex] = 0;
        continue;
      }
      if (newPositionY < worldMarginCells) { newPositionY = worldMarginCells; newVelocityY = Math.max(0, newVelocityY); }

      this.particlePositionX[particleIndex] = newPositionX;
      this.particlePositionY[particleIndex] = newPositionY;
      this.particleVelocityX[particleIndex] = newVelocityX;
      this.particleVelocityY[particleIndex] = newVelocityY;
      this.particleAffine00[particleIndex] = newAffine00; this.particleAffine01[particleIndex] = newAffine01;
      this.particleAffine10[particleIndex] = newAffine10; this.particleAffine11[particleIndex] = newAffine11;
      activeCount++;
    }
    this.activeParticleCount = activeCount;
  }

  /**
   * 四角の中にある粒を数える（田んぼの水量）。
   * @param {Array<{left:number,top:number,right:number,bottom:number}>} rectangleList
   * @returns {number[]} 四角ごとの粒の数
   */
  countParticlesInRectangles(rectangleList) {
    const countList = rectangleList.map(() => 0);
    for (let particleIndex = 0; particleIndex < this.maximumParticleCount; particleIndex++) {
      if (!this.particleIsActive[particleIndex]) continue;
      const positionX = this.particlePositionX[particleIndex];
      const positionY = this.particlePositionY[particleIndex];
      for (let rectangleIndex = 0; rectangleIndex < rectangleList.length; rectangleIndex++) {
        const rectangle = rectangleList[rectangleIndex];
        if (positionX >= rectangle.left && positionX < rectangle.right && positionY >= rectangle.top && positionY < rectangle.bottom) {
          countList[rectangleIndex]++;
        }
      }
    }
    return countList;
  }

  /**
   * 四角ごとに「水の面積 × 速さ」の合計を測る（水車を回す流れの強さ。GPU 版の countParticlesInZones と同じ量）。
   * @param {Array<{left:number,top:number,right:number,bottom:number}>} rectangleList
   * @returns {number[]} 四角ごとの合計（世界セル² × 世界セル/秒）
   */
  measureMovingWaterInRectangles(rectangleList) {
    const movingWaterList = rectangleList.map(() => 0);
    if (rectangleList.length === 0) return movingWaterList;
    for (let particleIndex = 0; particleIndex < this.maximumParticleCount; particleIndex++) {
      if (!this.particleIsActive[particleIndex]) continue;
      const positionX = this.particlePositionX[particleIndex];
      const positionY = this.particlePositionY[particleIndex];
      for (let rectangleIndex = 0; rectangleIndex < rectangleList.length; rectangleIndex++) {
        const rectangle = rectangleList[rectangleIndex];
        if (positionX >= rectangle.left && positionX < rectangle.right && positionY >= rectangle.top && positionY < rectangle.bottom) {
          const speed = Math.hypot(this.particleVelocityX[particleIndex], this.particleVelocityY[particleIndex]);
          movingWaterList[rectangleIndex] += Math.floor(speed) * this.particleAreaCells; // GPU 版と同じく整数に切り捨てて足す
        }
      }
    }
    return movingWaterList;
  }
}

/** 2次 B スプラインの重み（格子点 base, base+1, base+2 への配分） */
function fillQuadraticWeights(fraction, outputWeights) {
  outputWeights[0] = 0.5 * (1.5 - fraction) * (1.5 - fraction);
  outputWeights[1] = 0.75 - (fraction - 1) * (fraction - 1);
  outputWeights[2] = 0.5 * (fraction - 0.5) * (fraction - 0.5);
}

/**
 * 格子点の速度を地形と天井に合わせて直す。GPU 版の WGSL と同じ決まり。
 * - 固い格子点で、面の向きが分かる：地形へ食い込む向きの成分だけ消す（面に沿っては滑る）
 * - 固い格子点で、周りが全部固い（地中）：止める
 * - 天井（上端2点）：上向きの速度を消す
 * @returns {[number, number]}
 */
export function resolveBoundaryVelocity(velocityX, velocityY, nodeIsSolid, normalX, normalY, nodeY) {
  if (nodeIsSolid) {
    if (normalX === 0 && normalY === 0) return [0, 0];
    const normalComponent = velocityX * normalX + velocityY * normalY;
    if (normalComponent < 0) { velocityX -= normalComponent * normalX; velocityY -= normalComponent * normalY; }
  }
  if (nodeY < 2 && velocityY < 0) velocityY = 0;
  return [velocityX, velocityY];
}

/** 埋まった粒を逃がす先：真上へ最大 40 セル探して、最初の空気のセルの中ほどの y を返す */
function findFreeCellAbove(terrain, worldX, worldY) {
  const MAXIMUM_SEARCH_CELLS = 40;
  const cellX = Math.floor(worldX);
  for (let stepUp = 1; stepUp <= MAXIMUM_SEARCH_CELLS; stepUp++) {
    const cellY = Math.floor(worldY) - stepUp;
    if (cellY < 0) return null;
    if (terrain.readMaterial(cellX, cellY) === 0) return cellY + 0.5;
  }
  return null;
}
