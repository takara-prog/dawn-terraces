// simulation_gpu.js — 水の計算（GPU 版・WebGPU の計算シェーダー・MLS-MPM 法）
//
// 目的: 数万〜十数万の粒の水を、GPU で毎フレーム計算する。
// 他ファイルとの関係:
//   - 式は simulation_cpu.js と同じ（そちらのコメントに方法の説明がある）。
//     片方だけ直すと、ボット確認（CPU）と本番（GPU）の動きがずれるので、必ず両方を揃える。
//   - 数値は shared_constants.js が正本。
//   - renderer_gpu.js が、ここで作った格子の質量・速度・地形のバッファを読んで絵を描く。
//   - main.js が毎フレーム advanceFrame() を呼び、readPaddyCounts() の結果で田んぼを判定する。
// バグになりやすい点:
//   - 粒→格子は多数の粒が同じ格子点へ同時に足すため、整数の原子加算（atomicAdd）を使う。
//     小数は FIXED_POINT_SCALE 倍して整数にしている。桁あふれしないよう、速さの上限で抑えている。
//   - GPU からの読み戻し（田んぼの粒の数）は非同期。数フレーム遅れて届く前提で使う。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, WATER_PHYSICS,
  computeStableTimeStepSeconds, MAXIMUM_SUBSTEPS_PER_FRAME,
  MAXIMUM_PADDY_COUNT, MAXIMUM_WATER_WHEEL_COUNT, MAXIMUM_SPRING_COUNT,
} from "./shared_constants.js";

/** 1スレッド組あたりの数（WebGPU の既定上限 256 以内） */
const WORKGROUP_SIZE = 256;
/** 固定小数点の倍率。格子点1つの運動量は最大でも約 300（粒16個×質量0.0625×速さ250）→ 3e8 < 2^31 */
const FIXED_POINT_SCALE = 1e6;
/** 粒1つのバイト数（位置8・速度8・C行列16・J 4・有効 4・余白8） */
const PARTICLE_STRIDE_BYTES = 48;
/** 粒を数える枠の数：田んぼ（前半）と水車（後半） */
const MAXIMUM_ZONE_COUNT = MAXIMUM_PADDY_COUNT + MAXIMUM_WATER_WHEEL_COUNT;
/** 数え上げの欄：[0]=動いている粒の数, 続いて枠ごとの粒の数, 続いて枠ごとの「粒の速さの合計」 */
const COUNTER_SLOT_COUNT = 1 + MAXIMUM_ZONE_COUNT * 2;
/** 湧き口1つぶんのバイト数（位置8・速さ8・半径4・出す数の累計4・余白8）と、湧き水の定数全体 */
const SPRING_STRIDE_BYTES = 32;
const EMIT_PARAMETER_BYTES = 16 + SPRING_STRIDE_BYTES * MAXIMUM_SPRING_COUNT;

const SIMULATION_SHADER_CODE = /* wgsl */ `
struct SimulationParameters {
  gridSpacing: f32, inverseGridSpacing: f32, timeStep: f32, gravity: f32,
  bulkModulus: f32, particleVolume: f32, particleMass: f32, velocityLimit: f32,
  restDensity: f32, unusedParameter: f32, worldWidth: f32, worldHeight: f32,
  nodeCountX: u32, nodeCountY: u32, particleCapacity: u32, terrainWidth: u32,
}
struct SpringParameters {
  position: vec2f, velocity: vec2f,
  radius: f32,
  emitEndIndex: u32,      // この湧き口までに出す粒の数の累計（何番目の粒が、どの湧き口のものかを決める）
  padding: vec2f,
}
struct EmitParameters {
  cursorIndex: u32, emitCount: u32, randomSeed: u32, padding0: u32,
  springs: array<SpringParameters, ${MAXIMUM_SPRING_COUNT}>,
}
struct ZoneParameters {
  rectangles: array<vec4f, ${MAXIMUM_ZONE_COUNT}>,   // 使わない枠は幅 0（どの粒も入らない）
}
struct Particle {
  position: vec2f, velocity: vec2f,
  affine: vec4f,          // C 行列 (c00, c01, c10, c11)
  density: f32,           // 直近に測った密度（描画・確認用）
  isActive: f32, padding: vec2f,
}

@group(0) @binding(0) var<uniform> parameters: SimulationParameters;
@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(2) var<storage, read_write> gridAtomic: array<atomic<i32>>;   // 格子点ごとに [運動量x, 運動量y, 質量]
@group(0) @binding(3) var<storage, read_write> gridVelocity: array<vec2f>;
@group(0) @binding(4) var<storage, read> terrainCells: array<u32>;
@group(0) @binding(5) var<storage, read_write> counters: array<atomic<u32>>;
@group(0) @binding(6) var<uniform> emitParameters: EmitParameters;
@group(0) @binding(7) var<uniform> zoneParameters: ZoneParameters;

const FIXED_POINT_SCALE: f32 = ${FIXED_POINT_SCALE.toExponential()};

fn readMaterial(cellX: i32, cellY: i32) -> u32 {
  if (cellX < 0 || cellY < 0 || cellX >= i32(parameters.worldWidth) || cellY >= i32(parameters.worldHeight)) { return 0u; }
  return terrainCells[u32(cellY) * parameters.terrainWidth + u32(cellX)];
}
fn isSolidAtWorld(worldPosition: vec2f) -> bool {
  return readMaterial(i32(floor(worldPosition.x)), i32(floor(worldPosition.y))) != 0u;
}
// 格子点を中心とする格子幅の四角に入るセルの半分以上が固ければ固い（CPU 版の refreshTerrainIfChanged と同じ）
fn readNodeSolid(nodeX: i32, nodeY: i32) -> f32 {
  if (nodeX < 0 || nodeY < 0 || nodeX >= i32(parameters.nodeCountX) || nodeY >= i32(parameters.nodeCountY)) { return 0.0; }
  let worldPosition = vec2f(f32(nodeX), f32(nodeY)) * parameters.gridSpacing;
  let halfSpacing = parameters.gridSpacing * 0.5;
  let firstCell = vec2i(floor(worldPosition - vec2f(halfSpacing)));
  let lastCell = vec2i(floor(worldPosition + vec2f(halfSpacing - 1e-4)));
  var solidCellCount = 0;
  var coveredCellCount = 0;
  for (var cellY = firstCell.y; cellY <= lastCell.y; cellY++) {
    for (var cellX = firstCell.x; cellX <= lastCell.x; cellX++) {
      coveredCellCount++;
      if (readMaterial(cellX, cellY) != 0u) { solidCellCount++; }
    }
  }
  return select(0.0, 1.0, solidCellCount * 2 >= coveredCellCount);
}
fn quadraticWeights(fraction: f32) -> vec3f {
  return vec3f(0.5 * (1.5 - fraction) * (1.5 - fraction), 0.75 - (fraction - 1.0) * (fraction - 1.0), 0.5 * (fraction - 0.5) * (fraction - 0.5));
}
fn hashUnsigned(inputValue: u32) -> u32 {
  var state = inputValue * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
fn hashToUnit(inputValue: u32) -> f32 { return f32(hashUnsigned(inputValue)) / 4294967296.0; }

@compute @workgroup_size(${WORKGROUP_SIZE})
fn clearGrid(@builtin(global_invocation_id) invocation: vec3u) {
  let slotIndex = invocation.x;
  if (slotIndex >= parameters.nodeCountX * parameters.nodeCountY * 3u) { return; }
  atomicStore(&gridAtomic[slotIndex], 0);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn emitParticles(@builtin(global_invocation_id) invocation: vec3u) {
  if (invocation.x >= emitParameters.emitCount) { return; }
  let particleIndex = (emitParameters.cursorIndex + invocation.x) % parameters.particleCapacity;
  if (particles[particleIndex].isActive > 0.5) { return; }  // 使用中なら出さない（水の上限）
  let randomBase = emitParameters.randomSeed * 1664525u + invocation.x * 2u;
  var springIndex = 0u;
  while (springIndex + 1u < ${MAXIMUM_SPRING_COUNT}u && invocation.x >= emitParameters.springs[springIndex].emitEndIndex) { springIndex++; }
  let spring = emitParameters.springs[springIndex];
  let angle = hashToUnit(randomBase) * 6.2831853;
  let distance = sqrt(hashToUnit(randomBase + 1u)) * spring.radius;
  var particle: Particle;
  particle.position = spring.position + vec2f(cos(angle), sin(angle)) * distance;
  particle.velocity = spring.velocity;
  particle.affine = vec4f(0.0);
  particle.density = parameters.restDensity;
  particle.isActive = 1.0;
  particle.padding = vec2f(0.0);
  particles[particleIndex] = particle;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn particlesToGrid(@builtin(global_invocation_id) invocation: vec3u) {
  let particleIndex = invocation.x;
  if (particleIndex >= parameters.particleCapacity) { return; }
  let particle = particles[particleIndex];
  if (particle.isActive < 0.5) { return; }
  let scaledPosition = particle.position * parameters.inverseGridSpacing;
  let baseNode = vec2i(floor(scaledPosition - vec2f(0.5)));
  let fraction = scaledPosition - vec2f(baseNode);
  let weightsX = quadraticWeights(fraction.x);
  let weightsY = quadraticWeights(fraction.y);
  let affine = particle.affine;
  for (var offsetX = 0; offsetX < 3; offsetX++) {
    for (var offsetY = 0; offsetY < 3; offsetY++) {
      let weight = weightsX[offsetX] * weightsY[offsetY];
      let delta = (vec2f(f32(offsetX), f32(offsetY)) - fraction) * parameters.gridSpacing;
      let nodeIndex = u32(baseNode.y + offsetY) * parameters.nodeCountX + u32(baseNode.x + offsetX);
      let weightedMass = weight * parameters.particleMass;
      let nodeMomentumX = weightedMass * (particle.velocity.x + affine.x * delta.x + affine.y * delta.y);
      let nodeMomentumY = weightedMass * (particle.velocity.y + affine.z * delta.x + affine.w * delta.y);
      atomicAdd(&gridAtomic[nodeIndex * 3u], i32(round(nodeMomentumX * FIXED_POINT_SCALE)));
      atomicAdd(&gridAtomic[nodeIndex * 3u + 1u], i32(round(nodeMomentumY * FIXED_POINT_SCALE)));
      atomicAdd(&gridAtomic[nodeIndex * 3u + 2u], i32(round(weightedMass * FIXED_POINT_SCALE)));
    }
  }
}

// 圧力：周りの格子の質量から密度を測り、押し返す運動量を足す（CPU 版の 1b と同じ）
@compute @workgroup_size(${WORKGROUP_SIZE})
fn particlesToGridPressure(@builtin(global_invocation_id) invocation: vec3u) {
  let particleIndex = invocation.x;
  if (particleIndex >= parameters.particleCapacity) { return; }
  let particle = particles[particleIndex];
  if (particle.isActive < 0.5) { return; }
  let scaledPosition = particle.position * parameters.inverseGridSpacing;
  let baseNode = vec2i(floor(scaledPosition - vec2f(0.5)));
  let fraction = scaledPosition - vec2f(baseNode);
  let weightsX = quadraticWeights(fraction.x);
  let weightsY = quadraticWeights(fraction.y);
  var density = 0.0;
  for (var offsetX = 0; offsetX < 3; offsetX++) {
    for (var offsetY = 0; offsetY < 3; offsetY++) {
      let nodeIndex = u32(baseNode.y + offsetY) * parameters.nodeCountX + u32(baseNode.x + offsetX);
      density += weightsX[offsetX] * weightsY[offsetY] * f32(atomicLoad(&gridAtomic[nodeIndex * 3u + 2u])) / FIXED_POINT_SCALE;
    }
  }
  density *= parameters.inverseGridSpacing * parameters.inverseGridSpacing;
  particles[particleIndex].density = density;
  if (density <= parameters.restDensity) { return; }  // 圧力 0（引っぱらない）
  let pressure = parameters.bulkModulus * (density - parameters.restDensity);
  let particleVolumeNow = parameters.particleMass / density;
  let pressureTerm = particleVolumeNow * 4.0 * parameters.inverseGridSpacing * parameters.inverseGridSpacing * pressure * parameters.timeStep;
  for (var offsetX = 0; offsetX < 3; offsetX++) {
    for (var offsetY = 0; offsetY < 3; offsetY++) {
      let weight = weightsX[offsetX] * weightsY[offsetY];
      let delta = (vec2f(f32(offsetX), f32(offsetY)) - fraction) * parameters.gridSpacing;
      let nodeIndex = u32(baseNode.y + offsetY) * parameters.nodeCountX + u32(baseNode.x + offsetX);
      atomicAdd(&gridAtomic[nodeIndex * 3u], i32(round(weight * pressureTerm * delta.x * FIXED_POINT_SCALE)));
      atomicAdd(&gridAtomic[nodeIndex * 3u + 1u], i32(round(weight * pressureTerm * delta.y * FIXED_POINT_SCALE)));
    }
  }
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn updateGrid(@builtin(global_invocation_id) invocation: vec3u) {
  let nodeIndex = invocation.x;
  if (nodeIndex >= parameters.nodeCountX * parameters.nodeCountY) { return; }
  let nodeMass = f32(atomicLoad(&gridAtomic[nodeIndex * 3u + 2u])) / FIXED_POINT_SCALE;
  if (nodeMass <= 1e-9) { gridVelocity[nodeIndex] = vec2f(0.0); return; }
  var velocity = vec2f(f32(atomicLoad(&gridAtomic[nodeIndex * 3u])), f32(atomicLoad(&gridAtomic[nodeIndex * 3u + 1u]))) / FIXED_POINT_SCALE / nodeMass;
  velocity.y += parameters.timeStep * parameters.gravity;
  let nodeX = i32(nodeIndex % parameters.nodeCountX);
  let nodeY = i32(nodeIndex / parameters.nodeCountX);
  if (readNodeSolid(nodeX, nodeY) > 0.5) {
    var normal = vec2f(readNodeSolid(nodeX - 1, nodeY) - readNodeSolid(nodeX + 1, nodeY),
                       readNodeSolid(nodeX, nodeY - 1) - readNodeSolid(nodeX, nodeY + 1));
    let normalLength = length(normal);
    if (normalLength == 0.0) {
      velocity = vec2f(0.0);
    } else {
      normal = normal / normalLength;
      let normalComponent = dot(velocity, normal);
      if (normalComponent < 0.0) { velocity = velocity - normalComponent * normal; }
    }
  }
  if (nodeY < 2 && velocity.y < 0.0) { velocity.y = 0.0; }
  gridVelocity[nodeIndex] = velocity;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn gridToParticles(@builtin(global_invocation_id) invocation: vec3u) {
  let particleIndex = invocation.x;
  if (particleIndex >= parameters.particleCapacity) { return; }
  var particle = particles[particleIndex];
  if (particle.isActive < 0.5) { return; }
  let scaledPosition = particle.position * parameters.inverseGridSpacing;
  let baseNode = vec2i(floor(scaledPosition - vec2f(0.5)));
  let fraction = scaledPosition - vec2f(baseNode);
  let weightsX = quadraticWeights(fraction.x);
  let weightsY = quadraticWeights(fraction.y);
  var newVelocity = vec2f(0.0);
  var newAffine = vec4f(0.0);
  for (var offsetX = 0; offsetX < 3; offsetX++) {
    for (var offsetY = 0; offsetY < 3; offsetY++) {
      let weight = weightsX[offsetX] * weightsY[offsetY];
      let delta = (vec2f(f32(offsetX), f32(offsetY)) - fraction) * parameters.gridSpacing;
      let nodeIndex = u32(baseNode.y + offsetY) * parameters.nodeCountX + u32(baseNode.x + offsetX);
      let nodeVelocity = gridVelocity[nodeIndex];
      newVelocity += weight * nodeVelocity;
      let affineScale = 4.0 * weight * parameters.inverseGridSpacing * parameters.inverseGridSpacing;
      newAffine += affineScale * vec4f(nodeVelocity.x * delta.x, nodeVelocity.x * delta.y, nodeVelocity.y * delta.x, nodeVelocity.y * delta.y);
    }
  }
  let speed = length(newVelocity);
  if (speed > parameters.velocityLimit) { newVelocity = newVelocity * (parameters.velocityLimit / speed); }

  let oldPosition = particle.position;
  var newPosition = oldPosition + parameters.timeStep * newVelocity;
  if (isSolidAtWorld(newPosition)) {
    if (!isSolidAtWorld(oldPosition)) {
      newPosition = oldPosition;
      newVelocity = vec2f(0.0);
    } else {
      // 土を盛って埋まった：真上へ最大40セル探して逃がす。見つからなければ消す
      var escaped = false;
      let cellX = i32(floor(oldPosition.x));
      for (var stepUp = 1; stepUp <= 40; stepUp++) {
        let cellY = i32(floor(oldPosition.y)) - stepUp;
        if (cellY < 0) { break; }
        if (readMaterial(cellX, cellY) == 0u) { newPosition = vec2f(oldPosition.x, f32(cellY) + 0.5); escaped = true; break; }
      }
      if (!escaped) { particles[particleIndex].isActive = 0.0; return; }
      newVelocity = vec2f(0.0);
    }
  }
  let marginCells = parameters.gridSpacing * 2.0;
  if (newPosition.x < marginCells || newPosition.x > parameters.worldWidth - marginCells || newPosition.y > parameters.worldHeight - marginCells) {
    particles[particleIndex].isActive = 0.0;
    return;
  }
  if (newPosition.y < marginCells) { newPosition.y = marginCells; newVelocity.y = max(0.0, newVelocity.y); }

  particle.position = newPosition;
  particle.velocity = newVelocity;
  particle.affine = newAffine;
  particles[particleIndex] = particle;
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn countParticlesInZones(@builtin(global_invocation_id) invocation: vec3u) {
  let particleIndex = invocation.x;
  if (particleIndex >= parameters.particleCapacity) { return; }
  let particle = particles[particleIndex];
  if (particle.isActive < 0.5) { return; }
  atomicAdd(&counters[0], 1u);
  for (var zoneIndex = 0u; zoneIndex < ${MAXIMUM_ZONE_COUNT}u; zoneIndex++) {
    let rectangle = zoneParameters.rectangles[zoneIndex];
    if (particle.position.x >= rectangle.x && particle.position.x < rectangle.z
        && particle.position.y >= rectangle.y && particle.position.y < rectangle.w) {
      atomicAdd(&counters[1u + zoneIndex], 1u);
      atomicAdd(&counters[1u + ${MAXIMUM_ZONE_COUNT}u + zoneIndex], u32(length(particle.velocity)));
    }
  }
}
`;

export class GpuWaterSimulation {
  /**
   * @param {object} options
   * @param {GPUDevice} options.device
   * @param {import("./terrain.js").TerrainGrid} options.terrain - 地形（読むだけ）
   * @param {number} options.gridSpacingCells
   * @param {number} options.maximumParticleCount
   */
  constructor({ device, terrain, gridSpacingCells, maximumParticleCount }) {
    this.device = device;
    this.terrain = terrain;
    this.gridSpacing = gridSpacingCells;
    this.gridNodeCountX = Math.ceil(WORLD_WIDTH_CELLS / gridSpacingCells) + 1;
    this.gridNodeCountY = Math.ceil(WORLD_HEIGHT_CELLS / gridSpacingCells) + 1;
    this.gridNodeTotal = this.gridNodeCountX * this.gridNodeCountY;
    this.maximumParticleCount = maximumParticleCount;
    this.particleAreaCells = (gridSpacingCells * gridSpacingCells) / WATER_PHYSICS.particlesPerGridCellArea;
    this.timeStepSeconds = computeStableTimeStepSeconds(gridSpacingCells);

    /** @type {Array<{x:number,y:number,radius:number,velocityX:number,velocityY:number,flowAreaPerSecond:number}>} */
    this.springs = [];
    this.spawnCursorIndex = 0;
    this.pendingSpawnParticles = []; // 湧き口ごとの、端数の持ち越し
    this.frameCounter = 0;
    this.knownTerrainRevision = -1;
    this.paddyRectangles = [];
    this.wheelRectangles = [];
    this.isReadbackPending = false;
    /** 数え上げの世代。面や水を入れ替えたら進め、古い世代の読み戻し結果は捨てる
     * （読み戻しは数フレーム遅れて届くため、前の面の「満ちた」が新しい面に混ざるのを防ぐ） */
    this.countGeneration = 0;
    this.resetCounts(); // 最後に GPU から届いた数え上げ（latestCounts・非同期で更新）を用意する

    this.createBuffers();
    this.createPipelines();
  }

  /** GPU のバッファを作る */
  createBuffers() {
    const device = this.device;
    const STORAGE = GPUBufferUsage.STORAGE;
    const COPY_DESTINATION = GPUBufferUsage.COPY_DST;
    const COPY_SOURCE = GPUBufferUsage.COPY_SRC;

    this.simulationParameterBuffer = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | COPY_DESTINATION });
    this.emitParameterBuffer = device.createBuffer({ size: EMIT_PARAMETER_BYTES, usage: GPUBufferUsage.UNIFORM | COPY_DESTINATION });
    this.zoneParameterBuffer = device.createBuffer({ size: 16 * MAXIMUM_ZONE_COUNT, usage: GPUBufferUsage.UNIFORM | COPY_DESTINATION });
    this.particleBuffer = device.createBuffer({ size: this.maximumParticleCount * PARTICLE_STRIDE_BYTES, usage: STORAGE | COPY_DESTINATION });
    this.gridAtomicBuffer = device.createBuffer({ size: this.gridNodeTotal * 3 * 4, usage: STORAGE });
    this.gridVelocityBuffer = device.createBuffer({ size: this.gridNodeTotal * 8, usage: STORAGE });
    this.terrainBuffer = device.createBuffer({ size: WORLD_WIDTH_CELLS * WORLD_HEIGHT_CELLS * 4, usage: STORAGE | COPY_DESTINATION });
    this.counterBuffer = device.createBuffer({ size: COUNTER_SLOT_COUNT * 4, usage: STORAGE | COPY_DESTINATION | COPY_SOURCE });
    this.counterReadbackBuffer = device.createBuffer({ size: COUNTER_SLOT_COUNT * 4, usage: GPUBufferUsage.MAP_READ | COPY_DESTINATION });

    // 計算の定数（固定。刻みや格子の大きさはゲーム中に変わらない）
    const parameterBytes = new ArrayBuffer(64);
    const parameterFloats = new Float32Array(parameterBytes);
    const parameterUnsigned = new Uint32Array(parameterBytes);
    parameterFloats.set([
      this.gridSpacing, 1 / this.gridSpacing, this.timeStepSeconds, WATER_PHYSICS.gravityCellsPerSecondSquared,
      WATER_PHYSICS.bulkModulus, this.particleAreaCells, this.particleAreaCells, WATER_PHYSICS.velocityLimitCellsPerSecond,
      WATER_PHYSICS.restDensity, 0, WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS,
    ]);
    parameterUnsigned.set([this.gridNodeCountX, this.gridNodeCountY, this.maximumParticleCount, WORLD_WIDTH_CELLS], 12);
    device.queue.writeBuffer(this.simulationParameterBuffer, 0, parameterBytes);
  }

  /** 計算シェーダーのパイプラインを作る（全部の入口で同じ束ね方を使う） */
  createPipelines() {
    const device = this.device;
    const shaderModule = device.createShaderModule({ code: SIMULATION_SHADER_CODE, label: "棚田の水の計算" });
    const COMPUTE = GPUShaderStage.COMPUTE;
    this.bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 7, visibility: COMPUTE, buffer: { type: "uniform" } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] });
    const createComputePipeline = (entryPointName) => device.createComputePipeline({
      layout: pipelineLayout, compute: { module: shaderModule, entryPoint: entryPointName }, label: entryPointName,
    });
    this.clearGridPipeline = createComputePipeline("clearGrid");
    this.emitPipeline = createComputePipeline("emitParticles");
    this.particlesToGridPipeline = createComputePipeline("particlesToGrid");
    this.particlesToGridPressurePipeline = createComputePipeline("particlesToGridPressure");
    this.updateGridPipeline = createComputePipeline("updateGrid");
    this.gridToParticlesPipeline = createComputePipeline("gridToParticles");
    this.countPipeline = createComputePipeline("countParticlesInZones");
    this.bindGroup = device.createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.simulationParameterBuffer } },
        { binding: 1, resource: { buffer: this.particleBuffer } },
        { binding: 2, resource: { buffer: this.gridAtomicBuffer } },
        { binding: 3, resource: { buffer: this.gridVelocityBuffer } },
        { binding: 4, resource: { buffer: this.terrainBuffer } },
        { binding: 5, resource: { buffer: this.counterBuffer } },
        { binding: 6, resource: { buffer: this.emitParameterBuffer } },
        { binding: 7, resource: { buffer: this.zoneParameterBuffer } },
      ],
    });
  }

  /** 湧き口を設定する（最大 MAXIMUM_SPRING_COUNT。空の配列で止める） */
  setSprings(springList) {
    this.springs = springList.slice(0, MAXIMUM_SPRING_COUNT);
    this.pendingSpawnParticles = this.springs.map(() => 0);
  }

  /** 粒を数える枠（田んぼと水車の四角）を設定する */
  setCountingZones(paddyRectangles, wheelRectangles) {
    this.resetCounts();
    this.paddyRectangles = paddyRectangles.slice(0, MAXIMUM_PADDY_COUNT);
    this.wheelRectangles = wheelRectangles.slice(0, MAXIMUM_WATER_WHEEL_COUNT);
    const zoneFloats = new Float32Array(MAXIMUM_ZONE_COUNT * 4); // 使わない枠は 0 のまま＝幅 0
    const writeZone = (rectangle, zoneIndex) => zoneFloats.set([rectangle.left, rectangle.top, rectangle.right, rectangle.bottom], zoneIndex * 4);
    this.paddyRectangles.forEach((rectangle, paddyIndex) => writeZone(rectangle, paddyIndex));
    this.wheelRectangles.forEach((rectangle, wheelIndex) => writeZone(rectangle, MAXIMUM_PADDY_COUNT + wheelIndex));
    this.device.queue.writeBuffer(this.zoneParameterBuffer, 0, zoneFloats);
  }

  /** 水を全部消す（粒のバッファを 0 で埋める＝全部「使っていない」） */
  removeAllWater() {
    this.resetCounts();
    this.device.queue.writeBuffer(this.particleBuffer, 0, new Uint8Array(this.maximumParticleCount * PARTICLE_STRIDE_BYTES));
    this.spawnCursorIndex = 0;
    this.pendingSpawnParticles = this.springs.map(() => 0);
  }

  /** 地形が変わっていたら GPU へ送り直す */
  uploadTerrainIfChanged() {
    if (this.knownTerrainRevision === this.terrain.revisionNumber) return;
    this.knownTerrainRevision = this.terrain.revisionNumber;
    this.device.queue.writeBuffer(this.terrainBuffer, 0, Uint32Array.from(this.terrain.materialCells));
  }

  /**
   * 1フレームぶん水を進める（命令を GPU に送るだけで、完了は待たない）。
   * @param {number} frameSeconds - 進める水の時間（秒）
   * @returns {number} 回した計算刻みの数
   */
  advanceFrame(frameSeconds) {
    const device = this.device;
    this.uploadTerrainIfChanged();
    this.frameCounter += 1;
    const substepCount = Math.min(MAXIMUM_SUBSTEPS_PER_FRAME, Math.max(1, Math.ceil(frameSeconds / this.timeStepSeconds)));

    const emitCount = this.prepareEmission(substepCount * this.timeStepSeconds);
    device.queue.writeBuffer(this.counterBuffer, 0, new Uint32Array(COUNTER_SLOT_COUNT));

    const particleWorkgroupCount = Math.ceil(this.maximumParticleCount / WORKGROUP_SIZE);
    const nodeWorkgroupCount = Math.ceil(this.gridNodeTotal / WORKGROUP_SIZE);
    const gridSlotWorkgroupCount = Math.ceil(this.gridNodeTotal * 3 / WORKGROUP_SIZE);

    const commandEncoder = device.createCommandEncoder();
    const computePass = commandEncoder.beginComputePass();
    computePass.setBindGroup(0, this.bindGroup);
    if (emitCount > 0) {
      computePass.setPipeline(this.emitPipeline);
      computePass.dispatchWorkgroups(Math.ceil(emitCount / WORKGROUP_SIZE));
    }
    // WebGPU では、同じ計算パス内でも dispatch ごとに書き込みが次の dispatch に見える（順に実行される）
    for (let substepIndex = 0; substepIndex < substepCount; substepIndex++) {
      computePass.setPipeline(this.clearGridPipeline);
      computePass.dispatchWorkgroups(gridSlotWorkgroupCount);
      computePass.setPipeline(this.particlesToGridPipeline);
      computePass.dispatchWorkgroups(particleWorkgroupCount);
      computePass.setPipeline(this.particlesToGridPressurePipeline);
      computePass.dispatchWorkgroups(particleWorkgroupCount);
      computePass.setPipeline(this.updateGridPipeline);
      computePass.dispatchWorkgroups(nodeWorkgroupCount);
      computePass.setPipeline(this.gridToParticlesPipeline);
      computePass.dispatchWorkgroups(particleWorkgroupCount);
    }
    computePass.setPipeline(this.countPipeline);
    computePass.dispatchWorkgroups(particleWorkgroupCount);
    computePass.end();

    const shouldReadBack = !this.isReadbackPending;
    if (shouldReadBack) commandEncoder.copyBufferToBuffer(this.counterBuffer, 0, this.counterReadbackBuffer, 0, COUNTER_SLOT_COUNT * 4);
    device.queue.submit([commandEncoder.finish()]);
    if (shouldReadBack) this.startCounterReadback(this.frameCounter);
    return substepCount;
  }

  /**
   * 湧き口ごとに、この間に出す粒の数を決めて GPU へ送る。
   * @param {number} durationSeconds - 進める水の時間（秒）
   * @returns {number} 出す粒の合計
   */
  prepareEmission(durationSeconds) {
    if (this.springs.length === 0) return 0;
    const emitBytes = new ArrayBuffer(EMIT_PARAMETER_BYTES);
    const emitUnsigned = new Uint32Array(emitBytes);
    const emitFloats = new Float32Array(emitBytes);
    let emitCount = 0;
    this.springs.forEach((spring, springIndex) => {
      this.pendingSpawnParticles[springIndex] += spring.flowAreaPerSecond * durationSeconds / this.particleAreaCells;
      const springEmitCount = Math.floor(this.pendingSpawnParticles[springIndex]);
      this.pendingSpawnParticles[springIndex] -= springEmitCount;
      emitCount += springEmitCount;
      const wordOffset = (16 + SPRING_STRIDE_BYTES * springIndex) / 4;
      emitFloats.set([spring.x, spring.y, spring.velocityX, spring.velocityY, spring.radius], wordOffset);
      emitUnsigned[wordOffset + 5] = emitCount;
    });
    emitUnsigned.set([this.spawnCursorIndex, emitCount, this.frameCounter, 0]);
    this.device.queue.writeBuffer(this.emitParameterBuffer, 0, emitBytes);
    this.spawnCursorIndex = (this.spawnCursorIndex + emitCount) % this.maximumParticleCount;
    return emitCount;
  }

  /** 数え上げを 0 に戻し、世代を進める（いま届く途中の読み戻しは捨てられる） */
  resetCounts() {
    this.countGeneration += 1;
    this.latestCounts = {
      activeParticleCount: 0,
      zoneParticleCounts: new Array(MAXIMUM_ZONE_COUNT).fill(0),
      zoneSpeedSums: new Array(MAXIMUM_ZONE_COUNT).fill(0),
      frameNumber: -1,
    };
  }

  /** 数え上げを非同期で読み戻す（届いたら latestCounts を更新） */
  startCounterReadback(frameNumber) {
    this.isReadbackPending = true;
    const generationAtStart = this.countGeneration;
    this.counterReadbackBuffer.mapAsync(GPUMapMode.READ).then(() => {
      const countValues = new Uint32Array(this.counterReadbackBuffer.getMappedRange().slice(0));
      this.counterReadbackBuffer.unmap();
      this.isReadbackPending = false;
      if (generationAtStart !== this.countGeneration) return; // 面や水を入れ替える前の数字なので捨てる
      this.latestCounts = {
        activeParticleCount: countValues[0],
        zoneParticleCounts: Array.from(countValues.subarray(1, 1 + MAXIMUM_ZONE_COUNT)),
        zoneSpeedSums: Array.from(countValues.subarray(1 + MAXIMUM_ZONE_COUNT, 1 + MAXIMUM_ZONE_COUNT * 2)),
        frameNumber,
      };
    }).catch((error) => {
      // 端末が失われた等。判定は止まるが、描画は続けられるようにする
      console.error("[棚田] 数え上げの読み戻しに失敗:", error);
      this.isReadbackPending = false;
    });
  }

  /** 田んぼの粒の数（最新の読み戻し値）。CPU 版と同じ形で返す */
  readPaddyCounts() {
    return this.latestCounts.zoneParticleCounts.slice(0, this.paddyRectangles.length);
  }

  /** 水車ごとの「水の面積 × 速さ」の合計（最新の読み戻し値）。CPU 版の measureMovingWaterInRectangles と同じ量 */
  readWheelMovingWater() {
    return this.latestCounts.zoneSpeedSums
      .slice(MAXIMUM_PADDY_COUNT, MAXIMUM_PADDY_COUNT + this.wheelRectangles.length)
      .map((speedSum) => speedSum * this.particleAreaCells);
  }

  get activeParticleCount() { return this.latestCounts.activeParticleCount; }
}

export { FIXED_POINT_SCALE };
