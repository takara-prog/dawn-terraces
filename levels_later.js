// levels_later.js — 手作りの面の後半（六〜十二）
//
// 目的: 前半（levels.js）で覚えた「掘る・盛る・くぐる・塞ぐ」に、新しい仕掛けを1面に1つずつ足す。
//   六=土を落とす／七=水車と水門／八=水を貸して、戻す／九=二つの泉／十=田毎の月（休む面）／十一=からくり／十二=全部
// 他ファイルとの関係: levels.js が一覧の後ろにつなぐ。返す形は levels.js の先頭に書いた「面の状態」と同じ。
// 面づくりの決まり（2026-12-25 に調べた、ほかのゲームの作り方から）:
//   - 新しいことは1面に1つ。出した次の面でもう一度使う。難しい面の後に軽い面を置く。
//   - ぴったりの量や細かい操作を求めない（しぶきや小さなずれで解けなくなるのを防ぐ）。

import { TerrainGrid, MATERIAL_AIR, MATERIAL_SOIL, MATERIAL_STONE } from "./terrain.js";
import { laySoilGround, buildStonePaddy, buildSinkhole, buildSoilMound, buildWaterGate, digAt, placeAt } from "./level_building_kit.js";

/** ふつうの湧き口（下向きに静かに出る） */
const springAt = (x, y, flowAreaPerSecond) => ({ x, y, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond });
/** 水門が開いた後に当てる手本の筆 */
const afterGate = (gateIndex, strokes) => strokes.map((stroke) => ({ ...stroke, afterGateIndex: gateIndex }));

/** 六の面：土を落とす（柱に付いた大きな土の、付け根を掘る。落ちた土が水の抜け穴を塞ぐ） */
function buildLevelFallingSoil() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 120], [52, 104], [60, 104], [140, 104], [150, 106], [214, 150], [334, 150], [334, 144], [384, 144]]);
  terrain.fillRectangle(68, 0, 135, 139, MATERIAL_AIR);          // 大きな窪み（しぶきが右の縁を越えない広さにする）
  terrain.fillRectangle(60, 48, 67, 144, MATERIAL_STONE);        // 左の石の柱（高い）
  terrain.fillRectangle(136, 104, 139, 144, MATERIAL_STONE);     // 右の縁（ここからあふれて田へ）
  terrain.fillRectangle(68, 140, 135, 144, MATERIAL_STONE);      // 窪みの底
  buildSinkhole(terrain, { centerX: 96, topY: 140, innerWidth: 12 });
  terrain.fillRectangle(80, 64, 111, 85, MATERIAL_SOIL);         // 落とす土
  terrain.fillRectangle(68, 69, 79, 80, MATERIAL_SOIL);          // 柱との付け根
  const paddy = buildStonePaddy(terrain, { interiorLeft: 220, interiorRight: 330, floorY: 176, leftWallTopY: 150, rightWallTopY: 144 });
  return {
    levelIdentifier: "hand-6",
    sceneryName: "fireflies",
    levelName: "六の田　土を落とす",
    hintText: "支えをなくした土は、かたまりのまま落ちます。柱に付いた土の、付け根を掘ってみましょう。",
    terrain,
    springs: [springAt(110, 96, 220)],                            // 落とす土の下。しぶき（左右に約14マス）が右の縁を越えない所
    paddyRectangles: [paddy],
    referenceStrokes: [digAt(74, 71), digAt(74, 78)],
  };
}

/** 七の面：水車と水門（土手を掘って水を水車に当てると、石の壁の水門が上がる） */
function buildLevelWaterWheel() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 160], [25, 152], [25, 106], [124, 106], [160, 130], [206, 132], [214, 132], [246, 152], [346, 152], [346, 146], [384, 146]]);
  terrain.fillRectangle(26, 100, 109, 105, MATERIAL_STONE);      // 池の底
  terrain.fillRectangle(26, 86, 29, 99, MATERIAL_STONE);         // 池の左の縁（低い）
  terrain.fillPolygon([[110, 78], [123, 78], [127, 106], [110, 106]], MATERIAL_SOIL);
  terrain.fillRectangle(206, 66, 213, 150, MATERIAL_STONE);      // 石の壁
  const gate = buildWaterGate(terrain, { left: 206, right: 214, topY: 116, bottomY: 132 });
  const paddy = buildStonePaddy(terrain, { interiorLeft: 250, interiorRight: 342, floorY: 178, leftWallTopY: 152, rightWallTopY: 146 });
  return {
    levelIdentifier: "hand-7",
    sceneryName: "clear",
    levelName: "七の田　水車と水門",
    hintText: "水車に水を当てると、線でつながった水門が上がります。まず、水を水車まで連れていきましょう。",
    terrain,
    springs: [springAt(70, 40, 190)],
    waterWheels: [{ centerX: 166, centerY: 117, radiusCells: 12, turnDirection: 1, gateIndex: 0 }],
    gates: [gate],
    paddyRectangles: [paddy],
    // 上の段から掘る（下から掘ると上の土が崩れて、手本の土が、人がなぞったときよりずっと少なくなる）
    referenceStrokes: [digAt(116, 88), digAt(122, 88), digAt(112, 94), digAt(118, 94), digAt(124, 96)],
  };
}

/** 八の面：水を貸して、戻す（左の土手を切って水車を回し、門が開いたら土手を直して、水を右へ戻す） */
function buildLevelBorrowedWater() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [[0, 182], [16, 178], [58, 156], [92, 153], [130, 90], [212, 90], [226, 146], [326, 152], [372, 152], [384, 156]]);
  terrain.fillRectangle(150, 84, 212, 89, MATERIAL_STONE);       // 池の底
  terrain.fillPolygon([[126, 92], [132, 66], [149, 66], [149, 92]], MATERIAL_SOIL); // 池の左の土手（高い）
  terrain.fillPolygon([[206, 78], [334, 92], [334, 98], [206, 86]], MATERIAL_STONE); // 田の上を渡る石の樋
  const paddy = buildStonePaddy(terrain, { interiorLeft: 232, interiorRight: 322, floorY: 178, leftWallTopY: 146, rightWallTopY: 152 });
  terrain.fillPolygon([[206, 78], [334, 92], [334, 98], [206, 86]], MATERIAL_STONE); // 田を作るときに空けた所を戻す
  terrain.fillRectangle(334, 60, 367, 149, MATERIAL_AIR);        // 樋の先の、石の溜まり
  terrain.fillRectangle(334, 150, 371, 155, MATERIAL_STONE);
  terrain.fillRectangle(368, 118, 371, 155, MATERIAL_STONE);     // 溜まりの右の縁（あふれた水は右へ捨てる）
  terrain.fillRectangle(326, 94, 333, 155, MATERIAL_STONE);      // 溜まりと田の間の石の壁
  const gate = buildWaterGate(terrain, { left: 326, right: 334, topY: 136, bottomY: 150 });
  return {
    levelIdentifier: "hand-8",
    sceneryName: "fireflies",
    levelName: "八の田　水を貸して、戻す",
    hintText: "水車は左、田んぼは右。先に水車へ水を回し、門が開いたら、掘った所に土を戻しましょう。",
    terrain,
    springs: [springAt(182, 28, 210)],
    waterWheels: [{ centerX: 74, centerY: 142, radiusCells: 12, turnDirection: -1, gateIndex: 0 }],
    gates: [gate],
    paddyRectangles: [paddy],
    referenceStrokes: [
      digAt(148, 78), digAt(143, 78), digAt(138, 78), digAt(133, 79), digAt(146, 72), digAt(140, 71), digAt(134, 72),
      ...afterGate(0, [placeAt(146, 79), placeAt(139, 79), placeAt(146, 72), placeAt(139, 72)]),
    ],
  };
}

/** 九の面：二つの泉（右の土手を掘って右の田へ。掘った土で左の穴を塞いで左の田へ） */
function buildLevelTwoSprings() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [
    [0, 82], [48, 82], [100, 106], [112, 106], [120, 98], [196, 104], [212, 104], [220, 108], [292, 104], [312, 84], [384, 84],
  ]);
  terrain.fillRectangle(0, 58, 6, 82, MATERIAL_STONE);           // 左の石の背
  buildSinkhole(terrain, { centerX: 107, topY: 106, innerWidth: 12 });
  const leftPaddy = buildStonePaddy(terrain, { interiorLeft: 122, interiorRight: 192, floorY: 126, leftWallTopY: 98, rightWallTopY: 104 });
  buildSinkhole(terrain, { centerX: 204, topY: 104, innerWidth: 12 });
  const rightPaddy = buildStonePaddy(terrain, { interiorLeft: 218, interiorRight: 288, floorY: 130, leftWallTopY: 108, rightWallTopY: 104 });
  terrain.fillRectangle(330, 80, 379, 84, MATERIAL_STONE);       // 右の池の底
  terrain.fillRectangle(376, 68, 379, 84, MATERIAL_STONE);       // 右の池の右の縁（低い）
  terrain.fillPolygon([[308, 86], [314, 56], [329, 56], [329, 86]], MATERIAL_SOIL); // 右の池の左の土手（高い）
  return {
    levelIdentifier: "hand-9",
    sceneryName: "rain",
    levelName: "九の田　二つの泉",
    hintText: "左の泉の水は穴へ、右の泉の水は外へ逃げています。片方で掘った土が、もう片方の役に立ちます。",
    terrain,
    springs: [springAt(26, 36, 150), springAt(352, 26, 170)],
    paddyRectangles: [leftPaddy, rightPaddy],
    referenceStrokes: [
      // 上の段から掘る（理由は七の面と同じ）
      digAt(326, 68), digAt(319, 68), digAt(313, 69), digAt(328, 76), digAt(322, 76), digAt(316, 77), digAt(311, 78),
      placeAt(104, 110), placeAt(110, 110), placeAt(107, 105),
    ],
  };
}

/** 十の面：田毎の月（休む面。1か所切れば、あふれた水が田から田へ4枚つづく） */
function buildLevelMoonTerraces() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [
    [0, 118], [8, 114], [8, 76], [62, 76], [80, 90], [148, 94], [164, 112], [232, 116], [248, 134], [316, 138], [326, 156], [384, 158],
  ]);
  terrain.fillRectangle(9, 70, 55, 75, MATERIAL_STONE);          // 池の底
  terrain.fillRectangle(9, 58, 12, 75, MATERIAL_STONE);          // 池の左の縁（低い）
  terrain.fillPolygon([[54, 44], [64, 44], [68, 78], [54, 78]], MATERIAL_SOIL); // 池の右の土手（高い）
  const paddyRectangles = [
    buildStonePaddy(terrain, { interiorLeft: 84, interiorRight: 144, floorY: 109, leftWallTopY: 90, rightWallTopY: 94 }),
    buildStonePaddy(terrain, { interiorLeft: 168, interiorRight: 228, floorY: 131, leftWallTopY: 112, rightWallTopY: 116 }),
    buildStonePaddy(terrain, { interiorLeft: 252, interiorRight: 312, floorY: 153, leftWallTopY: 134, rightWallTopY: 138 }),
    buildStonePaddy(terrain, { interiorLeft: 330, interiorRight: 376, floorY: 173, leftWallTopY: 156, rightWallTopY: 158 }),
  ];
  return {
    levelIdentifier: "hand-10",
    sceneryName: "moon",
    levelName: "十の田　田毎の月",
    hintText: "ひと休みの田です。切るのは一か所だけ。あとは、田からあふれた水が次の田を満たします。",
    terrain,
    springs: [springAt(31, 40, 270)],
    paddyRectangles,
    // 上の段から掘る（理由は七の面と同じ）
    referenceStrokes: [digAt(56, 57), digAt(62, 57), digAt(57, 64), digAt(62, 65), digAt(66, 68)],
  };
}

/** 十一の面：からくり（石の下をくぐった水が水車を回し、水門の板が抜けて、上の土が穴に落ちる） */
function buildLevelMachinery() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [
    [0, 126], [16, 120], [16, 92], [96, 92], [106, 94], [128, 112], [172, 116], [232, 120], [260, 150], [356, 150], [356, 144], [384, 144],
  ]);
  terrain.fillRectangle(18, 86, 82, 91, MATERIAL_STONE);         // 池の底
  terrain.fillRectangle(18, 66, 21, 91, MATERIAL_STONE);         // 池の左の縁（低い）
  terrain.fillRectangle(83, 52, 95, 92, MATERIAL_SOIL);          // 池の右の土
  terrain.fillRectangle(96, 30, 105, 98, MATERIAL_STONE);        // 石の壁（下は土）
  terrain.fillRectangle(176, 0, 227, 145, MATERIAL_AIR);         // 大きな窪み
  terrain.fillRectangle(172, 116, 175, 150, MATERIAL_STONE);
  terrain.fillRectangle(228, 120, 231, 150, MATERIAL_STONE);
  terrain.fillRectangle(176, 146, 227, 150, MATERIAL_STONE);
  buildSinkhole(terrain, { centerX: 202, topY: 146, innerWidth: 12 });
  terrain.fillRectangle(178, 86, 183, 91, MATERIAL_STONE);       // 板を受ける石（左右）
  terrain.fillRectangle(220, 86, 225, 91, MATERIAL_STONE);
  const trapdoor = buildWaterGate(terrain, { left: 184, right: 220, topY: 86, bottomY: 92 });
  terrain.fillRectangle(186, 62, 217, 85, MATERIAL_SOIL);        // 板に載った土
  const paddy = buildStonePaddy(terrain, { interiorLeft: 264, interiorRight: 352, floorY: 174, leftWallTopY: 150, rightWallTopY: 144 });
  return {
    levelIdentifier: "hand-11",
    sceneryName: "mist",
    levelName: "十一の田　からくり",
    hintText: "水車につながっているのは、土を載せた板です。水車が回ると、何が起こるでしょう。",
    terrain,
    springs: [springAt(50, 40, 250)],
    waterWheels: [{ centerX: 146, centerY: 102, radiusCells: 11, turnDirection: 1, gateIndex: 0 }],
    gates: [trapdoor],
    paddyRectangles: [paddy],
    referenceStrokes: [
      digAt(87, 82), digAt(88, 87), digAt(89, 92), digAt(91, 97), digAt(94, 101), digAt(98, 104),
      digAt(102, 105), digAt(106, 105), digAt(110, 104), digAt(114, 103), digAt(118, 104),
    ],
  };
}

/** 十二の面：夜明けの棚田（田四枚。右の泉で水車を回して門を開け、掘った土で左の穴を塞ぐ） */
function buildLevelGrandTerraces() {
  const terrain = new TerrainGrid();
  laySoilGround(terrain, [
    [0, 84], [16, 66], [80, 70], [98, 88], [110, 88], [116, 80], [180, 92], [188, 118], [240, 124], [256, 126], [308, 120], [330, 118], [332, 92], [384, 92],
  ]);
  const firstPaddy = buildStonePaddy(terrain, { interiorLeft: 20, interiorRight: 76, floorY: 88, leftWallTopY: 64, rightWallTopY: 70 });
  buildSinkhole(terrain, { centerX: 104, topY: 88, innerWidth: 12 });
  const secondPaddy = buildStonePaddy(terrain, { interiorLeft: 117, interiorRight: 173, floorY: 110, leftWallTopY: 80, rightWallTopY: 92 });
  terrain.fillRectangle(173, 40, 180, 114, MATERIAL_STONE);      // 二枚目と三枚目の間の石の壁
  const gate = buildWaterGate(terrain, { left: 173, right: 181, topY: 76, bottomY: 92 });
  const thirdPaddy = buildStonePaddy(terrain, { interiorLeft: 190, interiorRight: 238, floorY: 142, leftWallTopY: 118, rightWallTopY: 124 });
  buildSinkhole(terrain, { centerX: 248, topY: 120, innerWidth: 12, wallThickness: 2 }); // 三枚目と四枚目の、あふれた水の落とし口
  const fourthPaddy = buildStonePaddy(terrain, { interiorLeft: 260, interiorRight: 306, floorY: 146, leftWallTopY: 126, rightWallTopY: 120 });
  terrain.fillRectangle(348, 88, 380, 92, MATERIAL_STONE);       // 右の池の底
  terrain.fillRectangle(377, 74, 380, 92, MATERIAL_STONE);       // 右の池の右の縁（低い）
  terrain.fillPolygon([[328, 94], [333, 58], [347, 58], [347, 94]], MATERIAL_SOIL); // 右の池の左の土手（高い）
  return {
    levelIdentifier: "hand-12",
    sceneryName: "milkyWay",
    levelName: "十二の田　夜明けの棚田",
    hintText: "最後の棚田です。水車、水門、逃げる穴。水の通り道を、順にたどってみましょう。",
    terrain,
    springs: [springAt(48, 22, 200), springAt(363, 50, 180)],
    waterWheels: [{ centerX: 319, centerY: 106, radiusCells: 11, turnDirection: -1, gateIndex: 0 }],
    gates: [gate],
    paddyRectangles: [firstPaddy, secondPaddy, thirdPaddy, fourthPaddy],
    referenceStrokes: [
      digAt(344, 60), digAt(338, 60), digAt(344, 67), digAt(338, 67), digAt(333, 68), digAt(345, 74), digAt(339, 74), digAt(333, 75), digAt(345, 80), digAt(338, 80), digAt(332, 82),
      placeAt(101, 92), placeAt(107, 92), placeAt(104, 87),
    ],
  };
}

/** 後半の面（順番がそのまま面の順） */
export const LATER_LEVEL_BUILDERS = [
  buildLevelFallingSoil, buildLevelWaterWheel, buildLevelBorrowedWater, buildLevelTwoSprings,
  buildLevelMoonTerraces, buildLevelMachinery, buildLevelGrandTerraces,
];
