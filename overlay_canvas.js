// overlay_canvas.js — 絵の上に重ねる案内（筆の輪・田んぼの満ち具合の帯・湧き口・水車・手本の輪）
//
// 目的: 水と地形の絵（renderer_*.js）とは別の透明な canvas に、操作の手がかりと、動く小物を描く。
//       絵の描き方（GPU/CPU）に関係なく同じ見た目になる。
// 他ファイルとの関係:
//   - main.js が毎フレーム drawOverlay() を呼ぶ。座標は世界のセル単位で受け取る。
//   - 水車の動き（角度・進み）は water_machines.js の wheelStates / gateStates をそのまま読む。
//   - 舞う花びら・雨・蛍は drifting_things.js が描く。
// 色: 案内は白と灰、強調は夜明けの金（style.css の --accent と同じ）だけ。水車は木の色。

import { WORLD_WIDTH_CELLS, PADDY_FILL_RATIO_REQUIRED, NIGHT_TERRAIN_LIGHT_LEVEL } from "./shared_constants.js";
import { drawDriftingThings } from "./drifting_things.js";

const ACCENT_COLOR = "#e8b04b";
const INK_COLOR = "rgba(242, 240, 234, 0.95)";
const MUTED_COLOR = "rgba(242, 240, 234, 0.35)";
/** 満ち具合の帯：田んぼの上端からの距離・太さ（世界セル） */
const FILL_BAR_OFFSET_CELLS = 7;
const FILL_BAR_THICKNESS_CELLS = 2.2;
/** 水車の羽根（スポーク）の数 */
const WHEEL_PADDLE_COUNT = 8;
/** 手本の輪：続いた筆どうしがこの距離（世界セル）以内なら、1つのまとまりとして札を1つ付ける */
const REFERENCE_GROUP_DISTANCE_CELLS = 24;
const REFERENCE_LABELS = { dig: "掘る", place: "盛る" };

export class GameOverlay {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
  }

  /** 世界セル1つが何画素か */
  get pixelsPerCell() { return this.canvas.width / WORLD_WIDTH_CELLS; }

  /**
   * 重ね描きをする。
   * @param {object} overlayState
   * @param {{x:number,y:number}|null} overlayState.pointerWorldPosition - 筆の位置（画面外なら null）
   * @param {number} overlayState.brushRadiusCells
   * @param {"dig"|"place"} overlayState.activeToolMode - いま使う道具（右ボタン中は反対）
   * @param {Array<{left:number,top:number,right:number,bottom:number}>} overlayState.paddyRectangles
   * @param {number[]} overlayState.paddyFillRatios
   * @param {Array<{x:number,y:number,radius:number}>} overlayState.springs
   * @param {import("./water_machines.js").WaterMachines} overlayState.waterMachines
   * @param {Array<object>} overlayState.shownReferenceStrokes - 見せる手本の筆（見せないときは空）
   * @param {import("./scenery.js").Scenery} overlayState.scenery
   * @param {number} overlayState.dawnProgress - 0〜1
   * @param {number} overlayState.timeSeconds
   */
  drawOverlay({
    pointerWorldPosition, brushRadiusCells, activeToolMode, paddyRectangles, paddyFillRatios, springs,
    waterMachines, shownReferenceStrokes, scenery, dawnProgress, timeSeconds,
  }) {
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    // 手本は、くり抜き（destination-out）を使うので、ほかの物より先に描く
    if (shownReferenceStrokes.length > 0) this.drawReferenceStrokes(shownReferenceStrokes);
    for (const gateState of waterMachines.gateStates) this.drawGateLinks(gateState);
    for (const wheelState of waterMachines.wheelStates) this.drawWaterWheel(wheelState, dawnProgress);
    for (const spring of springs) this.drawSpring(spring, timeSeconds);
    paddyRectangles.forEach((rectangle, paddyIndex) => this.drawFillBar(rectangle, paddyFillRatios[paddyIndex] || 0));
    drawDriftingThings({ context: this.context, scale: this.pixelsPerCell, scenery, dawnProgress, timeSeconds, paddyRectangles });
    if (pointerWorldPosition) this.drawBrushRing(pointerWorldPosition, brushRadiusCells, activeToolMode);
  }

  /** 湧き口（石の口・ゆっくり脈打つ輪） */
  drawSpring(spring, timeSeconds) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const pulse = 0.5 + 0.5 * Math.sin(timeSeconds * 2.4);
    context.fillStyle = "rgba(110, 114, 124, 0.95)";
    context.beginPath();
    context.roundRect((spring.x - 5) * scale, (spring.y - 9) * scale, 10 * scale, 7 * scale, 2 * scale);
    context.fill();
    context.strokeStyle = `rgba(242, 240, 234, ${0.2 + pulse * 0.25})`;
    context.lineWidth = Math.max(1, scale * 0.6);
    context.beginPath();
    context.arc(spring.x * scale, spring.y * scale, (spring.radius + 3 + pulse * 2) * scale, 0, Math.PI * 2);
    context.stroke();
  }

  /** 田んぼの満ち具合の帯 */
  drawFillBar(rectangle, fillRatio) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const progress = Math.min(1, fillRatio / PADDY_FILL_RATIO_REQUIRED);
    const barLeft = (rectangle.left + 4) * scale;
    const barWidth = (rectangle.right - rectangle.left - 8) * scale;
    const barTop = (rectangle.top - FILL_BAR_OFFSET_CELLS) * scale;
    const barHeight = FILL_BAR_THICKNESS_CELLS * scale;
    context.fillStyle = MUTED_COLOR;
    context.beginPath();
    context.roundRect(barLeft, barTop, barWidth, barHeight, barHeight / 2);
    context.fill();
    context.fillStyle = progress >= 1 ? ACCENT_COLOR : INK_COLOR;
    context.beginPath();
    context.roundRect(barLeft, barTop, Math.max(barHeight, barWidth * progress), barHeight, barHeight / 2);
    context.fill();
    if (progress >= 1) this.drawCheckMark(barLeft + barWidth + 3 * scale, barTop + barHeight / 2, 2.6 * scale);
  }

  /** 筆の輪（掘る＝実線、盛る＝点線＋中を土色で薄く） */
  drawBrushRing(worldPosition, brushRadiusCells, activeToolMode) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const centerX = worldPosition.x * scale;
    const centerY = worldPosition.y * scale;
    const radius = brushRadiusCells * scale;
    context.lineWidth = Math.max(1.5, scale * 0.55);
    context.strokeStyle = INK_COLOR;
    context.setLineDash(activeToolMode === "place" ? [radius * 0.35, radius * 0.25] : []);
    if (activeToolMode === "place") {
      context.fillStyle = "rgba(140, 96, 60, 0.35)";
      context.beginPath(); context.arc(centerX, centerY, radius, 0, Math.PI * 2); context.fill();
    }
    context.beginPath(); context.arc(centerX, centerY, radius, 0, Math.PI * 2); context.stroke();
    context.setLineDash([]);
  }

  /** 水車（木の輪・羽根・軸を支える柱） */
  drawWaterWheel(wheelState, dawnProgress) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const radius = wheelState.radiusCells * scale;
    const light = NIGHT_TERRAIN_LIGHT_LEVEL + (1 - NIGHT_TERRAIN_LIGHT_LEVEL) * dawnProgress;
    const woodColor = (brightness) => `rgb(${[168, 116, 66].map((channel) => Math.round(channel * light * brightness)).join(",")})`;
    context.save();
    context.translate(wheelState.centerX * scale, wheelState.centerY * scale);
    context.lineCap = "round";
    context.rotate(wheelState.angleRadians);
    context.strokeStyle = woodColor(1.15);
    for (let paddleIndex = 0; paddleIndex < WHEEL_PADDLE_COUNT; paddleIndex++) {
      const angle = paddleIndex / WHEEL_PADDLE_COUNT * Math.PI * 2;
      const directionX = Math.cos(angle);
      const directionY = Math.sin(angle);
      context.lineWidth = Math.max(1, scale * 0.9);
      context.beginPath(); context.moveTo(0, 0); context.lineTo(directionX * radius, directionY * radius); context.stroke();
      // 羽根：輪の外側に、向きと直角の短い板
      const paddleHalfLength = scale * 2.2;
      context.lineWidth = Math.max(1.5, scale * 1.4);
      context.beginPath();
      context.moveTo(directionX * radius - directionY * paddleHalfLength, directionY * radius + directionX * paddleHalfLength);
      context.lineTo(directionX * radius + directionY * paddleHalfLength, directionY * radius - directionX * paddleHalfLength);
      context.stroke();
    }
    context.lineWidth = Math.max(1.5, scale * 1.3);
    context.strokeStyle = woodColor(0.95);
    context.beginPath(); context.arc(0, 0, radius * 0.8, 0, Math.PI * 2); context.stroke();
    context.fillStyle = woodColor(1.4);
    context.beginPath(); context.arc(0, 0, scale * 1.8, 0, Math.PI * 2); context.fill();
    context.restore();
  }

  /** 水車と水門をつなぐ線。水車が回った分だけ金色になる（どの水車がどの門を開けるか・あとどれだけかを見せる） */
  drawGateLinks(gateState) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const gateX = (gateState.left + gateState.right) / 2 * scale;
    const gateY = gateState.top * scale;
    for (const wheelState of gateState.wheelStates) {
      const wheelX = wheelState.centerX * scale;
      const wheelY = wheelState.centerY * scale;
      const ropeTopY = Math.min(gateY, wheelY - wheelState.radiusCells * scale) - 8 * scale;
      // 水車の軸から上へ、横へ、水門の上へ降りる（ひもが柱を回って門を引き上げる形）
      const cornerPoints = [[wheelX, wheelY], [wheelX, ropeTopY], [gateX, ropeTopY], [gateX, gateY]];
      context.lineWidth = Math.max(1.2, scale * 0.55);
      context.strokeStyle = MUTED_COLOR;
      this.strokePartOfPath(cornerPoints, 1);
      context.strokeStyle = ACCENT_COLOR;
      this.strokePartOfPath(cornerPoints, wheelState.progress);
    }
  }

  /** 折れ線を、始めから割合ぶんだけ描く */
  strokePartOfPath(cornerPoints, amount) {
    if (amount <= 0) return;
    const context = this.context;
    const segmentLengths = cornerPoints.slice(1).map(([pointX, pointY], index) => Math.hypot(pointX - cornerPoints[index][0], pointY - cornerPoints[index][1]));
    let remainingLength = segmentLengths.reduce((sum, length) => sum + length, 0) * amount;
    context.beginPath();
    context.moveTo(...cornerPoints[0]);
    segmentLengths.forEach((segmentLength, index) => {
      if (remainingLength <= 0 || segmentLength === 0) return;
      const drawnRatio = Math.min(1, remainingLength / segmentLength);
      const [startX, startY] = cornerPoints[index];
      const [endX, endY] = cornerPoints[index + 1];
      context.lineTo(startX + (endX - startX) * drawnRatio, startY + (endY - startY) * drawnRatio);
      remainingLength -= segmentLength;
    });
    context.stroke();
  }

  /** 手本の筆：重なった円をひとつながりの形にして見せ、順番と「掘る／盛る」の札を付ける */
  drawReferenceStrokes(referenceStrokes) {
    groupReferenceStrokes(referenceStrokes).forEach((strokeGroup, groupIndex) => {
      const context = this.context;
      const scale = this.pixelsPerCell;
      const shape = new Path2D();
      for (const stroke of strokeGroup) {
        shape.moveTo((stroke.centerX + stroke.radiusCells) * scale, stroke.centerY * scale);
        shape.arc(stroke.centerX * scale, stroke.centerY * scale, stroke.radiusCells * scale, 0, Math.PI * 2);
      }
      const isDig = strokeGroup[0].mode === "dig";
      // 太い線を引いてから内側をくり抜くと、外周だけの線が残る
      context.strokeStyle = isDig ? ACCENT_COLOR : INK_COLOR;
      context.lineWidth = Math.max(3, scale * 1.4);
      context.setLineDash(isDig ? [] : [scale * 2, scale * 1.6]);
      context.stroke(shape);
      context.setLineDash([]);
      context.globalCompositeOperation = "destination-out";
      context.fillStyle = "#000";
      context.fill(shape);
      context.globalCompositeOperation = "source-over";
      context.fillStyle = isDig ? "rgba(232, 176, 75, 0.20)" : "rgba(140, 96, 60, 0.55)";
      context.fill(shape);
      this.drawReferenceLabel(strokeGroup, `${groupIndex + 1} ${REFERENCE_LABELS[strokeGroup[0].mode]}`);
    });
  }

  /** 手本のまとまりの上に、順番つきの札を出す */
  drawReferenceLabel(strokeGroup, labelText) {
    const context = this.context;
    const scale = this.pixelsPerCell;
    const fontPixels = Math.max(13, scale * 6);
    const centerX = strokeGroup.reduce((sum, stroke) => sum + stroke.centerX, 0) / strokeGroup.length * scale;
    const topY = Math.min(...strokeGroup.map((stroke) => stroke.centerY - stroke.radiusCells)) * scale;
    context.font = `700 ${fontPixels}px "Yu Gothic UI", "Meiryo", sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    const boxWidth = context.measureText(labelText).width + fontPixels;
    const boxHeight = fontPixels * 1.5;
    const boxCenterX = Math.max(boxWidth / 2, Math.min(this.canvas.width - boxWidth / 2, centerX));
    const boxCenterY = Math.max(boxHeight / 2, topY - boxHeight * 0.8);
    context.fillStyle = "rgba(12, 13, 18, 0.85)";
    context.beginPath();
    context.roundRect(boxCenterX - boxWidth / 2, boxCenterY - boxHeight / 2, boxWidth, boxHeight, boxHeight * 0.25);
    context.fill();
    context.fillStyle = INK_COLOR;
    context.fillText(labelText, boxCenterX, boxCenterY);
  }

  /** 満ちた印（金のレ点） */
  drawCheckMark(centerX, centerY, sizePixels) {
    const context = this.context;
    context.strokeStyle = ACCENT_COLOR;
    context.lineWidth = sizePixels * 0.45;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();
    context.moveTo(centerX - sizePixels * 0.6, centerY);
    context.lineTo(centerX - sizePixels * 0.1, centerY + sizePixels * 0.5);
    context.lineTo(centerX + sizePixels * 0.8, centerY - sizePixels * 0.6);
    context.stroke();
  }
}

/** 続いた同じ道具の筆を、近いものどうしでまとめる（札を筆の数だけ出さないため） */
function groupReferenceStrokes(referenceStrokes) {
  const strokeGroups = [];
  for (const stroke of referenceStrokes) {
    const currentGroup = strokeGroups[strokeGroups.length - 1];
    const isContinuing = currentGroup && currentGroup[0].mode === stroke.mode
      && currentGroup.some((member) => Math.hypot(member.centerX - stroke.centerX, member.centerY - stroke.centerY) <= REFERENCE_GROUP_DISTANCE_CELLS);
    if (isContinuing) currentGroup.push(stroke); else strokeGroups.push([stroke]);
  }
  return strokeGroups;
}
