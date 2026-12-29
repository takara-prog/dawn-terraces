// levels.js — 手作りの面の一覧と、前半の5面（教えるための面）
//
// 目的: 遊び方を1つずつ教える5面を定義する。1=掘る／2=盛る／3=段々の田んぼ／4=石の下をくぐる／5=合わせ技。
//       後半の7面（六〜十二）は levels_later.js。ここで1つの一覧にまとめる。
// 他ファイルとの関係:
//   - 部品は level_building_kit.js、地形は terrain.js、景色の名前は scenery.js。
//   - main.js が createHandmadeLevel(番号) で面の状態を作る（やり直しのたびに作り直す）。
//   - level_verifier.js が referenceStrokes（手本）で「解ける」「手本なしでは解けない」を確かめる。
// 面の状態の形（level_generator.js も同じ形を返す）:
//   { levelIdentifier, sceneryName, levelName, hintText, terrain, springs, waterWheels, gates, paddyRectangles, referenceStrokes }
//   springs = [{ x, y, radius, velocityX, velocityY, flowAreaPerSecond }]（1〜2個）
//   waterWheels = [{ centerX, centerY, radiusCells, turnDirection: 1|-1, gateIndex }]（gateIndex = 開ける水門の番号）
//   gates = [{ left, top, right, bottom }]（buildWaterGate が返す）
//   referenceStrokes = [{ mode: "dig"|"place", centerX, centerY, radiusCells, afterGateIndex? }]（この順で実行すると解ける。
//                      afterGateIndex があれば、その水門が開き切ってから実行する）

import { TerrainGrid, MATERIAL_SOIL, MATERIAL_STONE } from "./terrain.js";
import { laySoilGround, buildStonePaddy, buildSinkhole, buildSoilMound, digAt, placeAt } from "./level_building_kit.js";
import { LATER_LEVEL_BUILDERS } from "./levels_later.js";

/** 一の面：はじめの一掘り（池の右の土手を掘って、水の出口を変える） */
function buildLevelFirstDig() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 160], [25, 152], [25, 106], [124, 106], [226, 152], [336, 152], [336, 146], [384, 146]]);
  terrain.fillRectangle(26, 100, 109, 105, MATERIAL_STONE);   // 池の底
  terrain.fillRectangle(26, 86, 29, 99, MATERIAL_STONE);      // 池の左の縁（低い＝ここから水が逃げる）
  terrain.fillPolygon([[110, 78], [123, 78], [127, 106], [110, 106]], MATERIAL_SOIL); // 池の右の土手（高い）
  const paddy = buildStonePaddy(terrain, { interiorLeft: 232, interiorRight: 332, floorY: 178, leftWallTopY: 152, rightWallTopY: 146 });
  return {
    levelIdentifier: "hand-1",
    sceneryName: "cherry",
    levelName: "一の田　はじめの一掘り",
    hintText: "池の水は左へ逃げています。右の土手を、池の縁より低く掘ってみましょう。",
    terrain,
    springs: [{ x: 70, y: 40, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 180 }],
    paddyRectangles: [paddy],
    referenceStrokes: [digAt(112, 94), digAt(118, 94), digAt(124, 96), digAt(116, 88), digAt(122, 88)],
  };
}

/** 二の面：土を盛る（右の山を掘って土を集め、棚の左端に堰を作る） */
function buildLevelPlaceSoil() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 176], [38, 168], [38, 106], [160, 96], [166, 104], [226, 152], [336, 152], [336, 146], [384, 146]]);
  terrain.fillPolygon([[40, 96], [160, 86], [160, 94], [40, 104]], MATERIAL_STONE); // 左へ傾いた石の棚
  terrain.fillRectangle(156, 76, 160, 89, MATERIAL_STONE);                          // 棚の右の縁（高い）
  buildSoilMound(terrain, { baseLeft: 340, baseRight: 384, baseY: 146, topY: 112, topWidth: 20 });
  const paddy = buildStonePaddy(terrain, { interiorLeft: 232, interiorRight: 332, floorY: 178, leftWallTopY: 152, rightWallTopY: 146 });
  return {
    levelIdentifier: "hand-2",
    sceneryName: "cherry",
    levelName: "二の田　土を盛る",
    hintText: "掘った土は袋に入ります。右の山を掘り、棚の左端に土を盛って堰にしましょう（右クリックか「盛る」）。",
    terrain,
    springs: [{ x: 110, y: 30, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 180 }],
    paddyRectangles: [paddy],
    referenceStrokes: [
      digAt(362, 118), digAt(362, 126), digAt(352, 132), digAt(372, 132), digAt(362, 136),
      placeAt(44, 92), placeAt(44, 83), placeAt(44, 74), placeAt(50, 88),
    ],
  };
}

/** 三の面：二枚の棚田（上の田の右の水口に詰まった土を掘り、あふれた水で下の田を満たす） */
function buildLevelTwoTerraces() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 170], [34, 162], [34, 118], [146, 118], [196, 150], [324, 150], [324, 144], [384, 144]]);
  const upperPaddy = buildStonePaddy(terrain, { interiorLeft: 40, interiorRight: 140, floorY: 112, leftWallTopY: 84, rightWallTopY: 96 });
  terrain.fillRectangle(136, 76, 147, 95, MATERIAL_SOIL); // 水口に詰まった土（これがあると左へあふれる）
  const lowerPaddy = buildStonePaddy(terrain, { interiorLeft: 200, interiorRight: 320, floorY: 178, leftWallTopY: 150, rightWallTopY: 144 });
  return {
    levelIdentifier: "hand-3",
    sceneryName: "mist",
    levelName: "三の田　二枚の棚田",
    hintText: "上の田んぼからあふれた水で、下の田んぼを満たします。水口に詰まった土はどこでしょう。",
    terrain,
    springs: [{ x: 70, y: 30, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 200 }],
    paddyRectangles: [upperPaddy, lowerPaddy],
    referenceStrokes: [digAt(138, 80), digAt(143, 80), digAt(138, 88), digAt(143, 88), digAt(140, 93), digAt(146, 85)],
  };
}

/** 四の面：石の下をくぐる（掘れない石の壁の下に、土のトンネルを掘る） */
function buildLevelTunnel() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 58], [150, 128], [160, 129], [172, 140], [236, 160], [344, 160], [344, 154], [384, 154]]);
  terrain.fillRectangle(160, 36, 171, 150, MATERIAL_STONE); // 掘れない石の壁
  const paddy = buildStonePaddy(terrain, { interiorLeft: 240, interiorRight: 340, floorY: 182, leftWallTopY: 160, rightWallTopY: 154 });
  return {
    levelIdentifier: "hand-4",
    sceneryName: "rain",
    levelName: "四の田　石の下をくぐる",
    hintText: "石は掘れません。でも、石の下は土です。水は低い出口があれば、くぐって出てきます。",
    terrain,
    springs: [{ x: 90, y: 20, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 200 }],
    paddyRectangles: [paddy],
    // 筆は4セルおきに重ねる（間をあけるとつなぎ目が細くなり、水が通りにくい）
    referenceStrokes: [
      digAt(152, 132), digAt(154, 137), digAt(156, 142), digAt(158, 147), digAt(160, 152),
      digAt(164, 156), digAt(168, 157), digAt(172, 156), digAt(176, 153), digAt(179, 149), digAt(181, 144),
    ],
  };
}

/** 五の面：三枚の棚田（吸い込み穴を土で塞ぎ、土手を掘って、三枚を満たす） */
function buildLevelThreeTerraces() {
  const terrain = new TerrainGrid();
  // 上の田からあふれた水は斜面を下り、窪みの底の吸い込み穴へ全部落ちる（穴は一番低い所に置く。
  // 斜面の途中に置くと、勢いのある水が穴を飛び越えてしまう＝2026-12-08 ボットで発見）
  laySoilGround(terrain, [
    [0, 120], [24, 120], [24, 90], [104, 90], [124, 108], [138, 108], [162, 104], [172, 116],
    [262, 124], [276, 164], [376, 164], [376, 158], [384, 158],
  ]);
  const upperPaddy = buildStonePaddy(terrain, { interiorLeft: 30, interiorRight: 100, floorY: 84, leftWallTopY: 60, rightWallTopY: 66 });
  buildSinkhole(terrain, { centerX: 131, topY: 108, innerWidth: 10 });
  buildSoilMound(terrain, { baseLeft: 140, baseRight: 164, baseY: 106, topY: 78, topWidth: 8 });
  const middlePaddy = buildStonePaddy(terrain, { interiorLeft: 176, interiorRight: 256, floorY: 140, leftWallTopY: 116, rightWallTopY: 122 });
  const lowerPaddy = buildStonePaddy(terrain, { interiorLeft: 280, interiorRight: 370, floorY: 184, leftWallTopY: 164, rightWallTopY: 158 });
  return {
    levelIdentifier: "hand-5",
    sceneryName: "clear",
    levelName: "五の田　三枚の棚田",
    hintText: "水を吸い込む穴があります。土手を掘って土を集め、穴を塞ぎましょう。",
    terrain,
    springs: [{ x: 60, y: 20, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 220 }],
    paddyRectangles: [upperPaddy, middlePaddy, lowerPaddy],
    referenceStrokes: [
      digAt(152, 96), digAt(152, 88), digAt(146, 100), digAt(158, 100), digAt(152, 82),
      placeAt(131, 112), placeAt(131, 106),
    ],
  };
}

/** 手作りの面の一覧（順番がそのまま面の順） */
const HANDMADE_LEVEL_BUILDERS = [
  buildLevelFirstDig, buildLevelPlaceSoil, buildLevelTwoTerraces, buildLevelTunnel, buildLevelThreeTerraces,
  ...LATER_LEVEL_BUILDERS,
];

/** 手作りの面の数 */
export const HANDMADE_LEVEL_COUNT = HANDMADE_LEVEL_BUILDERS.length;

/**
 * 手作りの面を作る（呼ぶたびに新しい地形を作る＝やり直しに使える）。
 * @param {number} levelIndex - 0 始まり
 * @returns {object} 面の状態（ファイル先頭の形）
 */
export function createHandmadeLevel(levelIndex) {
  const builder = HANDMADE_LEVEL_BUILDERS[levelIndex];
  if (!builder) throw new Error(`手作りの面 ${levelIndex} はありません（0〜${HANDMADE_LEVEL_COUNT - 1}）`);
  return { waterWheels: [], gates: [], ...builder() }; // 水車と水門が無い面は、空の一覧にそろえる
}
