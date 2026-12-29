// hud.js — 画面のボタン・数字・札（クリア／面の一覧／待ち）の表示と、押されたときの知らせ
//
// 目的: index.html の要素に、アイコンを差し込み、表示を更新し、押されたら main.js へ知らせる。
// 他ファイルとの関係:
//   - アイコンは icons.js（Lucide の SVG）。emoji は使わない。
//   - 遊びの決まり（何が起きるか）は持たない。main.js から渡された「表示する内容」を出すだけ。

import { createIconSvgText } from "./icons.js";

const ICON_SIZE_PIXELS = 20;
const STAR_SIZE_PIXELS = 30;
const SMALL_STAR_SIZE_PIXELS = 18;

/** id から要素を得る（見つからなければ、どの id かが分かる形で止める） */
function requireElement(elementIdentifier) {
  const element = document.getElementById(elementIdentifier);
  if (!element) throw new Error(`画面の部品 #${elementIdentifier} が見つかりません（index.html を確認）`);
  return element;
}

/** 星を n 個（取った数だけ色付き）並べた HTML */
function createStarRowHtml(earnedStarCount, sizePixels) {
  let html = "";
  for (let starIndex = 0; starIndex < 3; starIndex++) {
    html += `<span class="${starIndex < earnedStarCount ? "is-earned" : ""}">${createIconSvgText("star", sizePixels)}</span>`;
  }
  return html;
}

export class GameHud {
  /**
   * @param {object} actionHandlers - 押されたときに呼ぶ関数の束
   * @param {(mode:"dig"|"place")=>void} actionHandlers.onToolSelected
   * @param {()=>void} actionHandlers.onUndoStroke
   * @param {()=>void} actionHandlers.onToggleReference
   * @param {()=>void} actionHandlers.onRefillWater
   * @param {()=>void} actionHandlers.onRestartLevel
   * @param {()=>void} actionHandlers.onOpenLevelList
   * @param {()=>void} actionHandlers.onToggleSound
   * @param {()=>void} actionHandlers.onNextLevel
   * @param {(levelIndex:number)=>void} actionHandlers.onSelectHandmadeLevel
   * @param {()=>void} actionHandlers.onStartGeneratedLevels
   */
  constructor(actionHandlers) {
    this.actionHandlers = actionHandlers;
    // data-icon の付いたボタンの先頭にアイコンを差し込む
    for (const element of document.querySelectorAll("[data-icon]")) {
      element.insertAdjacentHTML("afterbegin", createIconSvgText(element.dataset.icon, ICON_SIZE_PIXELS));
    }
    this.levelNameText = requireElement("level-name-text");
    this.hintText = requireElement("hint-text");
    this.soilBagText = requireElement("soil-bag-text");
    this.dugCellsText = requireElement("dug-cells-text");
    this.digToolButton = requireElement("tool-dig-button");
    this.placeToolButton = requireElement("tool-place-button");
    this.undoStrokeButton = requireElement("undo-stroke-button");
    this.showReferenceButton = requireElement("show-reference-button");
    this.soundToggleButton = requireElement("sound-toggle-button");
    this.engineBadgeText = requireElement("engine-badge-text");
    this.clearCard = requireElement("clear-card");
    this.levelListCard = requireElement("level-list-card");
    this.waitingCard = requireElement("waiting-card");
    this.generatedStatusText = requireElement("generated-status-text");
    this.startGeneratedButton = requireElement("start-generated-button");

    this.digToolButton.addEventListener("click", () => actionHandlers.onToolSelected("dig"));
    this.placeToolButton.addEventListener("click", () => actionHandlers.onToolSelected("place"));
    this.undoStrokeButton.addEventListener("click", () => actionHandlers.onUndoStroke());
    this.showReferenceButton.addEventListener("click", () => actionHandlers.onToggleReference());
    requireElement("refill-water-button").addEventListener("click", () => actionHandlers.onRefillWater());
    requireElement("restart-level-button").addEventListener("click", () => actionHandlers.onRestartLevel());
    requireElement("open-level-list-button").addEventListener("click", () => actionHandlers.onOpenLevelList());
    requireElement("close-level-list-button").addEventListener("click", () => this.hideLevelList());
    this.soundToggleButton.addEventListener("click", () => actionHandlers.onToggleSound());
    requireElement("next-level-button").addEventListener("click", () => actionHandlers.onNextLevel());
    requireElement("replay-level-button").addEventListener("click", () => actionHandlers.onRestartLevel());
    this.startGeneratedButton.addEventListener("click", () => actionHandlers.onStartGeneratedLevels());
  }

  /** 面の名前とヒント */
  setLevelInfo(levelName, hintText) {
    this.levelNameText.textContent = levelName;
    this.hintText.textContent = hintText;
  }

  /** 土袋と動かした土の数 */
  setSoilCounts(soilBagCells, dugCellCount) {
    this.soilBagText.textContent = String(soilBagCells);
    this.dugCellsText.textContent = String(dugCellCount);
  }

  /** いまの道具の表示 */
  setToolMode(toolMode) {
    this.digToolButton.setAttribute("aria-checked", String(toolMode === "dig"));
    this.placeToolButton.setAttribute("aria-checked", String(toolMode === "place"));
  }

  /** 「一手戻す」を押せるかどうか（戻すものが無いときは薄くする） */
  setUndoAvailable(canUndo) { this.undoStrokeButton.disabled = !canUndo; }

  /** 「手本を見る」が入っているかどうか */
  setReferenceShown(isShown) { this.showReferenceButton.setAttribute("aria-pressed", String(isShown)); }

  /** 音のボタンの表示（消音中は「音を出す」） */
  setSoundMuted(isMuted) {
    this.soundToggleButton.innerHTML = createIconSvgText(isMuted ? "volume-x" : "volume-2", ICON_SIZE_PIXELS);
    this.soundToggleButton.setAttribute("aria-label", isMuted ? "音を出す" : "音を消す");
  }

  /** 下の帯の「GPU で動いているか」の表示 */
  setEngineBadge(text) { this.engineBadgeText.textContent = text; }

  /**
   * クリアの札を絵の下側に出す。同じ場所にあるヒントは消す（次に面を始めると setLevelInfo で戻る）。
   * @param {object} result
   * @param {string} result.levelName
   * @param {1|2|3} result.starCount
   * @param {number} result.dugCellCount
   * @param {number} result.referenceDugCellCount
   * @param {number} result.elapsedSeconds
   */
  showClearCard({ levelName, starCount, dugCellCount, referenceDugCellCount, elapsedSeconds }) {
    requireElement("clear-title").textContent = levelName;
    requireElement("clear-star-row").innerHTML = createStarRowHtml(starCount, STAR_SIZE_PIXELS);
    requireElement("clear-detail-text").textContent =
      `動かした土 ${dugCellCount}（手本 ${referenceDugCellCount}）・かかった時間 ${Math.round(elapsedSeconds)} 秒。`
      + (starCount < 3 ? "土をもっと少なくできると、星が増えます。" : "見事な水さばきです。");
    this.hintText.textContent = "";
    this.clearCard.hidden = false;
  }
  hideClearCard() { this.clearCard.hidden = true; }

  /**
   * 面の一覧を出す。
   * @param {Array<{levelName:string, bestStarCount:number}>} handmadeLevelSummaries
   */
  showLevelList(handmadeLevelSummaries) {
    const listElement = requireElement("level-list");
    listElement.innerHTML = "";
    handmadeLevelSummaries.forEach((summary, levelIndex) => {
      const itemElement = document.createElement("li");
      const buttonElement = document.createElement("button");
      buttonElement.innerHTML = `<span></span><span class="level-stars">${createStarRowHtml(summary.bestStarCount, SMALL_STAR_SIZE_PIXELS)}</span>`;
      buttonElement.firstElementChild.textContent = summary.levelName;
      buttonElement.addEventListener("click", () => { this.hideLevelList(); this.actionHandlers.onSelectHandmadeLevel(levelIndex); });
      itemElement.append(buttonElement);
      listElement.append(itemElement);
    });
    this.levelListCard.hidden = false;
  }
  hideLevelList() { this.levelListCard.hidden = true; }

  /** 自動でつくる面の準備状況（ボットの確認待ちの数など） */
  setGeneratedStatus(statusText) { this.generatedStatusText.textContent = statusText; }

  /** 「次の田を確かめています」の札 */
  setWaitingCardVisible(isVisible) { this.waitingCard.hidden = !isVisible; }
}
