// renderer_gpu.js — GPU 版の絵（空・月・霧・遠山・水・地形・水門・田んぼの映り込み・苗）
//
// 目的: simulation_gpu.js の格子（質量・速度）と地形バッファを直接読み、全画面を1枚の
//       フラグメントシェーダーで描く。粒を1つずつ描かず、格子の質量から水面を作るので軽い。
// 他ファイルとの関係:
//   - simulation_gpu.js のバッファ（gridAtomicBuffer / gridVelocityBuffer / terrainBuffer）を読むだけ。
//   - 空の色・月・天の川・霧の強さは scenery.js の表から受け取る。
//   - 色の考え方は renderer_canvas.js（CPU 版）と揃えている（完全一致ではない）。
//   - main.js が毎フレーム renderFrame() を呼ぶ。
// 注意: 格子の質量は固定小数点の整数（simulation_gpu.js の FIXED_POINT_SCALE 倍）で入っている。

import {
  WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, NIGHT_TERRAIN_LIGHT_LEVEL, MAXIMUM_PADDY_COUNT, MATERIAL_STONE, MATERIAL_GATE,
} from "./shared_constants.js";
import { FIXED_POINT_SCALE } from "./simulation_gpu.js";

/** 洞（暗く描く細い空間）とみなす、左右の固いマスまでの距離。renderer_canvas.js と同じ値 */
export const CAVE_REACH_CELLS = 8;
/** 描画の定数のバイト数（WGSL の RenderParameters と一致させる） */
const RENDER_PARAMETER_BYTES = 240;

const RENDER_SHADER_CODE = /* wgsl */ `
struct RenderParameters {
  worldSize: vec2f, resolution: vec2f,
  gridSpacing: f32, timeSeconds: f32, dawnProgress: f32, paddyCount: f32,
  nodeCount: vec2f, springPosition: vec2f,
  paddyRectangles: array<vec4f, ${MAXIMUM_PADDY_COUNT}>,
  paddyGrowth: vec4f,
  paddyFill: vec4f,
  nightZenithColor: vec4f, nightHorizonColor: vec4f,   // 景色の色（w は使わない）
  dawnZenithColor: vec4f, dawnHorizonColor: vec4f,
  grassColor: vec4f,
  skyEffects: vec4f,                                   // x=星の多さ y=月 z=天の川 w=霧
}
@group(0) @binding(0) var<uniform> renderParameters: RenderParameters;
@group(0) @binding(1) var<storage, read> gridValues: array<i32>;
@group(0) @binding(2) var<storage, read> gridVelocity: array<vec2f>;
@group(0) @binding(3) var<storage, read> terrainCells: array<u32>;

const FIXED_POINT_SCALE: f32 = ${FIXED_POINT_SCALE.toExponential()};
// 左右この距離以内に固いマスがあれば「洞」（穴の幅 12 と、筆の直径 10 の掘り跡が入る）
const CAVE_REACH_CELLS: i32 = ${CAVE_REACH_CELLS};
const MOON_COLOR = vec3f(0.98, 0.96, 0.86);
const MIST_COLOR = vec3f(0.56, 0.60, 0.70);

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vertexIndex], 0.0, 1.0);
}

fn readMaterial(cellX: i32, cellY: i32) -> u32 {
  if (cellX < 0 || cellY < 0 || cellX >= i32(renderParameters.worldSize.x) || cellY >= i32(renderParameters.worldSize.y)) { return 0u; }
  return terrainCells[u32(cellY) * u32(renderParameters.worldSize.x) + u32(cellX)];
}
fn solidValue(cellX: i32, cellY: i32) -> f32 { return select(0.0, 1.0, readMaterial(cellX, cellY) != 0u); }
fn hashTwoToOne(point: vec2f) -> f32 { return fract(sin(dot(point, vec2f(127.1, 311.7))) * 43758.5453); }
fn valueNoise(point: vec2f) -> f32 {
  let cell = floor(point);
  let fraction = fract(point);
  let smoothFraction = fraction * fraction * (3.0 - 2.0 * fraction);
  return mix(mix(hashTwoToOne(cell), hashTwoToOne(cell + vec2f(1.0, 0.0)), smoothFraction.x),
             mix(hashTwoToOne(cell + vec2f(0.0, 1.0)), hashTwoToOne(cell + vec2f(1.0, 1.0)), smoothFraction.x), smoothFraction.y);
}
fn nodeMass(nodeX: i32, nodeY: i32) -> f32 {
  if (nodeX < 0 || nodeY < 0 || nodeX >= i32(renderParameters.nodeCount.x) || nodeY >= i32(renderParameters.nodeCount.y)) { return 0.0; }
  return f32(gridValues[(u32(nodeY) * u32(renderParameters.nodeCount.x) + u32(nodeX)) * 3u + 2u]) / FIXED_POINT_SCALE;
}
// 世界座標での水の密度（静かな水 ≈ 1）
fn waterDensityAt(worldPosition: vec2f) -> f32 {
  let gridPosition = worldPosition / renderParameters.gridSpacing;
  let baseNode = vec2i(floor(gridPosition));
  let fraction = fract(gridPosition);
  let mass = mix(mix(nodeMass(baseNode.x, baseNode.y), nodeMass(baseNode.x + 1, baseNode.y), fraction.x),
                 mix(nodeMass(baseNode.x, baseNode.y + 1), nodeMass(baseNode.x + 1, baseNode.y + 1), fraction.x), fraction.y);
  return mass / (renderParameters.gridSpacing * renderParameters.gridSpacing);
}
fn waterSpeedAt(worldPosition: vec2f) -> f32 {
  let node = vec2i(round(worldPosition / renderParameters.gridSpacing));
  if (node.x < 0 || node.y < 0 || node.x >= i32(renderParameters.nodeCount.x) || node.y >= i32(renderParameters.nodeCount.y)) { return 0.0; }
  return length(gridVelocity[u32(node.y) * u32(renderParameters.nodeCount.x) + u32(node.x)]);
}

// 夜明けの空：進み具合（田んぼが満ちた割合）で、藍色→朝焼け→朝の青へ
fn skyColor(worldPosition: vec2f) -> vec3f {
  let progress = renderParameters.dawnProgress;
  let heightRatio = clamp(worldPosition.y / (renderParameters.worldSize.y * 0.8), 0.0, 1.0);
  let zenithColor = mix(renderParameters.nightZenithColor.rgb, renderParameters.dawnZenithColor.rgb, progress);
  let horizonColor = mix(renderParameters.nightHorizonColor.rgb, renderParameters.dawnHorizonColor.rgb, progress);
  var color = mix(zenithColor, horizonColor, pow(heightRatio, 1.5));
  let sunCenter = vec2f(renderParameters.worldSize.x * 0.80, mix(renderParameters.worldSize.y * 0.66, renderParameters.worldSize.y * 0.20, progress));
  let sunDistance = distance(worldPosition, sunCenter);
  color += vec3f(1.0, 0.72, 0.42) * exp(-sunDistance * 0.028) * (0.25 + 0.55 * progress);
  color = mix(color, vec3f(1.0, 0.94, 0.80), smoothstep(8.5, 7.0, sunDistance) * (0.35 + 0.65 * progress));
  let nightSkyAmount = (1.0 - progress) * (1.0 - heightRatio);
  color += vec3f(starLight(worldPosition, 0.75, 0.0035 * renderParameters.skyEffects.x) * nightSkyAmount);
  if (renderParameters.skyEffects.z > 0.0) { color += milkyWayColor(worldPosition) * nightSkyAmount * renderParameters.skyEffects.z; }
  let moonStrength = renderParameters.skyEffects.y;
  if (moonStrength > 0.0) {
    let moonDistance = distance(worldPosition, vec2f(renderParameters.worldSize.x * 0.24, mix(26.0, 60.0, progress)));
    let moonLight = moonStrength * (1.0 - 0.7 * progress);
    color += vec3f(0.42, 0.46, 0.58) * exp(-moonDistance * 0.05) * moonLight * 0.6;
    color = mix(color, MOON_COLOR, smoothstep(9.5, 8.5, moonDistance) * moonLight);
  }
  return color;
}

// 星：マス目ごとに、決まった割合（starRatio）で丸い光を1つ置く。
// 光がマス目の端で切れないよう、中心はマス目の真ん中寄りに、半径はマス目の 0.36 までにする
fn starLight(worldPosition: vec2f, cellsPerUnit: f32, starRatio: f32) -> f32 {
  let starPosition = worldPosition * cellsPerUnit;
  let starCell = floor(starPosition);
  if (hashTwoToOne(starCell) < 1.0 - starRatio) { return 0.0; }
  let sizeNoise = hashTwoToOne(starCell + vec2f(17.0, 59.0));
  let starCenter = vec2f(0.38) + 0.24 * vec2f(hashTwoToOne(starCell + vec2f(31.0, 7.0)), hashTwoToOne(starCell + vec2f(5.0, 83.0)));
  let starRadius = mix(0.24, 0.36, sizeNoise);
  return smoothstep(starRadius, starRadius * 0.35, distance(fract(starPosition), starCenter)) * mix(0.65, 1.2, sizeNoise);
}

// 雲の模様：細かさを変えながら4枚重ねる。1枚ごとに向きを回さないと、マス目の縦横がそろって四角いむらに見える
fn cloudNoise(point: vec2f) -> f32 {
  let turnAndRefine = mat2x2f(1.62, 1.22, -1.22, 1.62);
  var layerPoint = point;
  var layerStrength = 0.5;
  var total = 0.0;
  for (var layerIndex = 0; layerIndex < 4; layerIndex++) {
    total += valueNoise(layerPoint) * layerStrength;
    layerPoint = turnAndRefine * layerPoint + vec2f(19.7, 7.3);
    layerStrength *= 0.5;
  }
  return total / 0.9375; // 重ねた強さの合計（0.5+0.25+0.125+0.0625）で割って 0〜1 に戻す
}

// 天の川：空を斜めに横切る淡い帯。帯に沿って伸びた雲・中央の暗い筋・細かな星くずからなる
fn milkyWayColor(worldPosition: vec2f) -> vec3f {
  let offset = worldPosition - vec2f(renderParameters.worldSize.x * 0.42, 24.0);
  let along = dot(offset, vec2f(0.907, -0.42));
  let across = dot(offset, vec2f(0.42, 0.907)) + (cloudNoise(vec2f(along * 0.02, 3.0)) - 0.5) * 22.0;
  let band = exp(-across * across / 700.0);
  let cloud = cloudNoise(vec2f(along * 0.028, across * 0.055));
  let darkLane = exp(-pow((across - 3.0) / 6.0, 2.0)) * smoothstep(0.42, 0.68, cloudNoise(vec2f(along * 0.035 + 40.0, across * 0.09)));
  let glow = band * mix(0.25, 1.0, smoothstep(0.30, 0.72, cloud)) * (1.0 - 0.6 * darkLane);
  let glowColor = mix(vec3f(0.22, 0.27, 0.50), vec3f(0.46, 0.42, 0.56), band * band);
  return glowColor * glow * 0.8 + vec3f(0.75, 0.80, 1.0) * starLight(worldPosition + vec2f(3.1, 1.7), 1.3, 0.05 * band) * 0.45;
}

fn mountainLayers(worldPosition: vec2f, baseColor: vec3f) -> vec3f {
  let progress = renderParameters.dawnProgress;
  let farRidge = renderParameters.worldSize.y * 0.40 + sin(worldPosition.x * 0.021) * 11.0 + sin(worldPosition.x * 0.057 + 1.3) * 5.0;
  let nearRidge = renderParameters.worldSize.y * 0.52 + sin(worldPosition.x * 0.034 + 2.0) * 9.0 + sin(worldPosition.x * 0.091) * 3.0;
  var color = baseColor;
  if (worldPosition.y > farRidge) { color = mix(color, mix(vec3f(0.16, 0.15, 0.27), vec3f(0.55, 0.58, 0.72), progress), 0.6); }
  if (worldPosition.y > nearRidge) { color = mix(color, mix(vec3f(0.10, 0.10, 0.18), vec3f(0.38, 0.45, 0.52), progress), 0.75); }
  return color;
}

// 田毎の月：月の夜は、水を張った田の1枚ずつに月が映る（夜明けとともに薄れる）
fn moonInPaddy(worldPosition: vec2f, rectangle: vec4f, rippleOffset: f32) -> f32 {
  let center = vec2f((rectangle.x + rectangle.z) * 0.5, mix(rectangle.y, rectangle.w, 0.42));
  let offset = (worldPosition + vec2f(rippleOffset * 0.7, 0.0) - center) / vec2f(8.0, 4.5);
  return smoothstep(1.1, 0.85, length(offset)) * renderParameters.skyEffects.y * (1.0 - 0.8 * renderParameters.dawnProgress) * 0.85;
}

// 霧：谷に横たわり、ゆっくり流れる。夜が明けると消える
fn mistAmountAt(worldPosition: vec2f) -> f32 {
  let time = renderParameters.timeSeconds;
  let drift = valueNoise(vec2f(worldPosition.x * 0.016 + time * 0.05, worldPosition.y * 0.045)) * 0.6
            + valueNoise(vec2f(worldPosition.x * 0.041 - time * 0.04, worldPosition.y * 0.09)) * 0.4;
  let height = renderParameters.worldSize.y;
  let valley = smoothstep(height * 0.18, height * 0.55, worldPosition.y) * (1.0 - smoothstep(height * 0.88, height, worldPosition.y));
  return renderParameters.skyEffects.w * (1.0 - renderParameters.dawnProgress) * smoothstep(0.30, 0.80, drift) * valley * 0.5;
}

fn terrainColor(worldPosition: vec2f, material: u32, occupancy: f32) -> vec3f {
  let progress = renderParameters.dawnProgress;
  let lightLevel = mix(${NIGHT_TERRAIN_LIGHT_LEVEL}, 1.0, progress);
  let grainNoise = valueNoise(worldPosition * 0.9) * 0.6 + valueNoise(worldPosition * 3.1) * 0.4;
  var color: vec3f;
  if (material == ${MATERIAL_GATE}u) {
    // 水門：横に並んだ木の板
    let plankPhase = fract(worldPosition.y / 3.0);
    color = vec3f(0.62, 0.41, 0.22) * (0.82 + 0.3 * grainNoise) * mix(0.5, 1.0, smoothstep(0.0, 0.22, plankPhase));
  } else if (material == ${MATERIAL_STONE}u) {
    let crack = smoothstep(0.03, 0.0, abs(valueNoise(worldPosition * 0.35) - 0.5));
    color = vec3f(0.43, 0.45, 0.50) * (0.78 + 0.35 * grainNoise) * (1.0 - crack * 0.35);
  } else {
    let strata = sin(worldPosition.y * 0.7 + grainNoise * 3.0) * 0.04;
    color = vec3f(0.44, 0.30, 0.19) * (0.82 + 0.3 * grainNoise) + vec3f(strata);
    // 地表（すぐ上が空気）は草
    let cellX = i32(floor(worldPosition.x));
    let isSurface = readMaterial(cellX, i32(floor(worldPosition.y - 1.4))) == 0u;
    if (isSurface) { color = renderParameters.grassColor.rgb * (0.85 + 0.3 * grainNoise); }
  }
  color *= lightLevel;
  // 輪郭を少し濃く（土の形を読みやすくする）
  color *= mix(0.7, 1.0, smoothstep(0.5, 0.72, occupancy));
  return color;
}

@fragment
fn fragmentMain(@builtin(position) fragmentPosition: vec4f) -> @location(0) vec4f {
  let worldPosition = fragmentPosition.xy / renderParameters.resolution * renderParameters.worldSize;
  let progress = renderParameters.dawnProgress;
  var color = mountainLayers(worldPosition, skyColor(worldPosition));
  // 両側を土や石に挟まれた細い空間（穴・掘ったトンネル）は、空ではなく暗い洞にする
  let cellX = i32(floor(worldPosition.x));
  let cellY = i32(floor(worldPosition.y));
  var hasSolidLeft = false;
  var hasSolidRight = false;
  for (var reach = 1; reach <= CAVE_REACH_CELLS; reach++) {
    hasSolidLeft = hasSolidLeft || readMaterial(cellX - reach, cellY) != 0u;
    hasSolidRight = hasSolidRight || readMaterial(cellX + reach, cellY) != 0u;
  }
  if (hasSolidLeft && hasSolidRight) { color = mix(color, vec3f(0.07, 0.05, 0.05), 0.82); }

  // ---- 水 ----
  let density = waterDensityAt(worldPosition);
  let waterAlpha = smoothstep(0.22, 0.5, density);
  if (waterAlpha > 0.0) {
    let deepColor = mix(vec3f(0.05, 0.13, 0.24), vec3f(0.12, 0.40, 0.55), progress);
    let shallowColor = mix(vec3f(0.17, 0.30, 0.45), vec3f(0.48, 0.74, 0.82), progress);
    var waterColor = mix(shallowColor, deepColor, clamp((density - 0.6) * 1.6, 0.0, 1.0));
    // 水面のきらめき（すぐ上に水が無い所）
    let densityAbove = waterDensityAt(worldPosition - vec2f(0.0, 1.6));
    waterColor += vec3f(0.30, 0.28, 0.22) * (1.0 - smoothstep(0.22, 0.5, densityAbove)) * (0.4 + 0.6 * progress);
    // 田んぼの中は空が映る
    for (var paddyIndex = 0; paddyIndex < i32(renderParameters.paddyCount); paddyIndex++) {
      let rectangle = renderParameters.paddyRectangles[paddyIndex];
      if (worldPosition.x >= rectangle.x && worldPosition.x < rectangle.z && worldPosition.y >= rectangle.y - 3.0 && worldPosition.y < rectangle.w) {
        let rippleOffset = sin(worldPosition.y * 1.7 + renderParameters.timeSeconds * 2.2) * 0.8;
        let mirroredPosition = vec2f(worldPosition.x + rippleOffset, rectangle.y - (worldPosition.y - rectangle.y) * 1.8 - 40.0);
        waterColor = mix(waterColor, skyColor(mirroredPosition) * 0.92, 0.55);
        waterColor = mix(waterColor, MOON_COLOR, moonInPaddy(worldPosition, rectangle, rippleOffset));
      }
    }
    let foam = smoothstep(70.0, 170.0, waterSpeedAt(worldPosition));
    waterColor = mix(waterColor, vec3f(0.90, 0.95, 0.97) * mix(0.6, 1.0, progress), foam * 0.7);
    color = mix(color, waterColor, waterAlpha * 0.94);
  }

  // ---- 苗（満ちた田んぼに育つ） ----
  for (var paddyIndex = 0; paddyIndex < i32(renderParameters.paddyCount); paddyIndex++) {
    let rectangle = renderParameters.paddyRectangles[paddyIndex];
    let growth = renderParameters.paddyGrowth[paddyIndex];
    if (growth <= 0.0) { continue; }
    if (worldPosition.x >= rectangle.x + 2.0 && worldPosition.x < rectangle.z - 2.0 && worldPosition.y < rectangle.w) {
      let stalkTopY = rectangle.w - growth * ((rectangle.w - rectangle.y) * 0.85 + 4.0);
      let sway = sin(renderParameters.timeSeconds * 1.3 + worldPosition.x * 0.4) * (rectangle.w - worldPosition.y) * 0.03;
      let rowPhase = fract((worldPosition.x - rectangle.x + sway) / 4.5);
      if (worldPosition.y > stalkTopY && rowPhase < 0.2) {
        color = mix(color, vec3f(0.40, 0.70, 0.30) * mix(0.55, 1.05, progress), 0.9);
      }
    }
  }

  // ---- 地形（なめらかな輪郭） ----
  let samplePosition = worldPosition - vec2f(0.5);
  let baseCell = vec2i(floor(samplePosition));
  let cellFraction = fract(samplePosition);
  let occupancy = mix(mix(solidValue(baseCell.x, baseCell.y), solidValue(baseCell.x + 1, baseCell.y), cellFraction.x),
                      mix(solidValue(baseCell.x, baseCell.y + 1), solidValue(baseCell.x + 1, baseCell.y + 1), cellFraction.x), cellFraction.y);
  if (occupancy >= 0.5) {
    var material = readMaterial(i32(floor(worldPosition.x)), i32(floor(worldPosition.y)));
    if (material == 0u) {
      material = max(max(readMaterial(baseCell.x, baseCell.y), readMaterial(baseCell.x + 1, baseCell.y)),
                     max(readMaterial(baseCell.x, baseCell.y + 1), readMaterial(baseCell.x + 1, baseCell.y + 1)));
    }
    color = terrainColor(worldPosition, material, occupancy);
  }

  color = mix(color, MIST_COLOR, mistAmountAt(worldPosition));

  // 四隅を少し暗く
  let centered = fragmentPosition.xy / renderParameters.resolution - vec2f(0.5);
  color *= 1.0 - dot(centered, centered) * 0.35;
  return vec4f(color, 1.0);
}
`;

export class GpuTerrainWaterRenderer {
  /**
   * @param {object} options
   * @param {GPUDevice} options.device
   * @param {HTMLCanvasElement} options.canvas - 描く先
   * @param {import("./simulation_gpu.js").GpuWaterSimulation} options.simulation - 読むバッファの持ち主
   */
  constructor({ device, canvas, simulation }) {
    this.device = device;
    this.canvas = canvas;
    this.simulation = simulation;
    this.context = canvas.getContext("webgpu");
    this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device, format: this.canvasFormat, alphaMode: "opaque" });

    this.renderParameterBuffer = device.createBuffer({ size: RENDER_PARAMETER_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const shaderModule = device.createShaderModule({ code: RENDER_SHADER_CODE, label: "棚田の絵" });
    const FRAGMENT = GPUShaderStage.FRAGMENT;
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: FRAGMENT, buffer: { type: "read-only-storage" } },
      ],
    });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
      vertex: { module: shaderModule, entryPoint: "vertexMain" },
      fragment: { module: shaderModule, entryPoint: "fragmentMain", targets: [{ format: this.canvasFormat }] },
      primitive: { topology: "triangle-list" },
      label: "棚田の絵",
    });
    this.bindGroup = device.createBindGroup({
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.renderParameterBuffer } },
        { binding: 1, resource: { buffer: simulation.gridAtomicBuffer } },
        { binding: 2, resource: { buffer: simulation.gridVelocityBuffer } },
        { binding: 3, resource: { buffer: simulation.terrainBuffer } },
      ],
    });
  }

  /**
   * 1枚描く。
   * @param {object} frameState
   * @param {number} frameState.timeSeconds - 経過時間（波・苗のゆれ）
   * @param {number} frameState.dawnProgress - 0〜1（夜→朝）
   * @param {Array<{left:number,top:number,right:number,bottom:number}>} frameState.paddyRectangles
   * @param {number[]} frameState.paddyGrowthValues - 田んぼごとの苗の育ち 0〜1
   * @param {number[]} frameState.paddyFillValues - 田んぼごとの満ち具合 0〜1
   * @param {import("./scenery.js").Scenery} frameState.scenery - 景色（空の色・星・月・霧）
   */
  renderFrame({ timeSeconds, dawnProgress, paddyRectangles, paddyGrowthValues, paddyFillValues, scenery }) {
    const parameterFloats = new Float32Array(RENDER_PARAMETER_BYTES / 4);
    parameterFloats.set([
      WORLD_WIDTH_CELLS, WORLD_HEIGHT_CELLS, this.canvas.width, this.canvas.height,
      this.simulation.gridSpacing, timeSeconds, dawnProgress, Math.min(paddyRectangles.length, MAXIMUM_PADDY_COUNT),
      this.simulation.gridNodeCountX, this.simulation.gridNodeCountY, 0, 0,
    ]);
    paddyRectangles.slice(0, MAXIMUM_PADDY_COUNT).forEach((rectangle, rectangleIndex) => {
      parameterFloats.set([rectangle.left, rectangle.top, rectangle.right, rectangle.bottom], 12 + rectangleIndex * 4);
    });
    parameterFloats.set(paddyGrowthValues.slice(0, MAXIMUM_PADDY_COUNT), 28);
    parameterFloats.set(paddyFillValues.slice(0, MAXIMUM_PADDY_COUNT), 32);
    // ここから景色。色は vec4 ごとに並べる（WGSL の RenderParameters と同じ順）
    [scenery.nightZenith, scenery.nightHorizon, scenery.dawnZenith, scenery.dawnHorizon, scenery.grassColor]
      .forEach((color, colorIndex) => parameterFloats.set(color, 36 + colorIndex * 4));
    parameterFloats.set([scenery.starAmount, scenery.moonStrength, scenery.milkyWayStrength, scenery.mistStrength], 56);
    this.device.queue.writeBuffer(this.renderParameterBuffer, 0, parameterFloats);

    const commandEncoder = this.device.createCommandEncoder();
    const renderPass = commandEncoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 },
      }],
    });
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(3);
    renderPass.end();
    this.device.queue.submit([commandEncoder.finish()]);
  }
}
