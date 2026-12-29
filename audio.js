// audio.js — 水音と効果音（すべてその場で合成・音のファイルは使わない）
//
// 目的: せせらぎ（帯域を絞ったノイズ）・しずく（音程の落ちる短い正弦波）・土を掘る音・盛る音・
//       水車と水門の木の音・田んぼが満ちた鈴・夜明けの和音を WebAudio で鳴らす。
// 他ファイルとの関係: main.js が操作やできごとに合わせて呼ぶ。画面や水の計算には触れない。
// 前提: ブラウザは利用者の操作の後でないと音を出せない。最初のクリックで startAudio() を呼ぶ。
// 音量の決め方: 2026-12-25 に、スピーカー直前の信号を数値で測って決めた（掘る音が水音に埋もれない・
//       全部重ねても割れない・小さなスピーカーでも「盛る」が聞こえる高さを含む）。
// 未検証: 実際の聞こえ方（Claude は音を聞けない）。

/** 全体の音量 */
const MASTER_VOLUME = 0.9;
/** せせらぎの素になるノイズの長さ（秒）。短いと、同じ波形の繰り返しに気づきやすい */
const STREAM_NOISE_SECONDS = 8;
/** せせらぎの最大音量 */
const STREAM_MAXIMUM_VOLUME = 0.22;
/** しずくを鳴らす判定の間隔（ミリ秒） */
const DROPLET_TICK_MILLISECONDS = 90;
/** 田んぼが満ちたときの鈴の音程（五音音階・ヘルツ） */
const PENTATONIC_FREQUENCIES = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];

export class WaterAudio {
  constructor() {
    this.audioContext = null;
    this.isMuted = false;
    this.flowIntensity = 0;
    this.lastDigSoundTime = 0;
  }

  /** 最初の操作で呼ぶ。2回目以降は何もしない */
  startAudio() {
    if (this.audioContext) { this.audioContext.resume(); return; }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return; // 音の無い環境でも遊びは続ける
    this.audioContext = new AudioContextClass();
    const context = this.audioContext;
    this.masterGain = context.createGain();
    this.masterGain.gain.value = this.isMuted ? 0 : MASTER_VOLUME;
    this.masterGain.connect(context.destination);

    // 別のタブを見ている間は音を止める（止めないと、裏でせせらぎが鳴り続ける）
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) context.suspend(); else context.resume();
    });

    // せせらぎ：ノイズを繰り返し、帯域を絞る
    const noiseBuffer = context.createBuffer(1, context.sampleRate * STREAM_NOISE_SECONDS, context.sampleRate);
    const noiseSamples = noiseBuffer.getChannelData(0);
    for (let sampleIndex = 0; sampleIndex < noiseSamples.length; sampleIndex++) noiseSamples[sampleIndex] = Math.random() * 2 - 1;
    this.noiseBuffer = noiseBuffer;
    const noiseSource = context.createBufferSource();
    noiseSource.buffer = noiseBuffer;
    noiseSource.loop = true;
    const streamFilter = context.createBiquadFilter();
    streamFilter.type = "bandpass";
    streamFilter.frequency.value = 750;
    streamFilter.Q.value = 0.7;
    this.streamGain = context.createGain();
    this.streamGain.gain.value = 0;
    noiseSource.connect(streamFilter).connect(this.streamGain).connect(this.masterGain);
    noiseSource.start();

    this.dropletTimer = setInterval(() => this.maybePlayDroplet(), DROPLET_TICK_MILLISECONDS);
  }

  /** 消音の切り替え */
  setMuted(shouldMute) {
    this.isMuted = shouldMute;
    if (this.masterGain) this.masterGain.gain.setTargetAtTime(shouldMute ? 0 : MASTER_VOLUME, this.audioContext.currentTime, 0.05);
  }

  /**
   * 水の流れの強さ（0〜1）。せせらぎの音量としずくの頻度に使う。
   * @param {number} intensity
   */
  setFlowIntensity(intensity) {
    this.flowIntensity = Math.max(0, Math.min(1, intensity));
    if (this.streamGain) this.streamGain.gain.setTargetAtTime(this.flowIntensity * STREAM_MAXIMUM_VOLUME, this.audioContext.currentTime, 0.4);
  }

  /** しずく：流れが強いほど鳴りやすい */
  maybePlayDroplet() {
    if (!this.audioContext || this.isMuted || Math.random() > this.flowIntensity * 0.55) return;
    const context = this.audioContext;
    const startTime = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const startFrequency = 900 + Math.random() * 900;
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(startFrequency, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(startFrequency * 0.55, startTime + 0.07);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.05, startTime + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.12);
    oscillator.connect(gain).connect(this.masterGain);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.14);
  }

  /** ノイズを短く鳴らす（掘る音の部品） */
  playNoiseBurst({ filterType, filterFrequency, peakVolume, durationSeconds }) {
    const context = this.audioContext;
    const startTime = context.currentTime;
    const source = context.createBufferSource();
    source.buffer = this.noiseBuffer;
    const filter = context.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = filterFrequency;
    const gain = context.createGain();
    gain.gain.setValueAtTime(peakVolume, startTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSeconds);
    source.connect(filter).connect(gain).connect(this.masterGain);
    source.start(startTime, Math.random() * 1.5);
    source.stop(startTime + durationSeconds + 0.02);
  }

  /** 土を掘る音（ざくっ）。続けて掘っても鳴りすぎないよう間引く */
  playDig() {
    if (!this.audioContext || this.isMuted) return;
    const now = performance.now();
    if (now - this.lastDigSoundTime < 110) return;
    this.lastDigSoundTime = now;
    this.playNoiseBurst({ filterType: "lowpass", filterFrequency: 1400 + Math.random() * 600, peakVolume: 0.5, durationSeconds: 0.09 });
  }

  /** 土を盛る音（とすっ）：低い正弦波＋こもったノイズ */
  playPlace() {
    if (!this.audioContext || this.isMuted) return;
    const now = performance.now();
    if (now - this.lastDigSoundTime < 120) return;
    this.lastDigSoundTime = now;
    const context = this.audioContext;
    const startTime = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(150, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(70, startTime + 0.12);
    gain.gain.setValueAtTime(0.25, startTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.16);
    oscillator.connect(gain).connect(this.masterGain);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.18);
    this.playNoiseBurst({ filterType: "lowpass", filterFrequency: 900, peakVolume: 0.35, durationSeconds: 0.08 });
  }

  /** 水車が半回転した音（コトン）：木を軽く打つような、短い2つの音 */
  playWheelKnock() {
    if (!this.audioContext || this.isMuted) return;
    this.playWoodKnock(380 + Math.random() * 60, 0, 0.07);
  }

  /** 水門が開き切った音（ゴトン・コトン）と、水が通る合図の鈴 */
  playGateOpened() {
    if (!this.audioContext || this.isMuted) return;
    this.playWoodKnock(150, 0, 0.3);
    this.playWoodKnock(210, 0.16, 0.2);
    this.playBell(PENTATONIC_FREQUENCIES[3], 0.3, 0.08);
  }

  /** 木を打つ音を1つ（音程がすぐ下がる三角波） */
  playWoodKnock(frequency, startOffsetSeconds, peakVolume) {
    const context = this.audioContext;
    const startTime = context.currentTime + startOffsetSeconds;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(frequency * 1.6, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(frequency, startTime + 0.02);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakVolume, startTime + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.13);
    oscillator.connect(gain).connect(this.masterGain);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.15);
  }

  /** 鈴のような音を1つ（倍音をずらした正弦波） */
  playBell(frequency, startOffsetSeconds, volume) {
    const context = this.audioContext;
    const startTime = context.currentTime + startOffsetSeconds;
    for (const [harmonicRatio, harmonicVolume] of [[1, 1], [2.76, 0.35], [5.4, 0.12]]) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency * harmonicRatio;
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.exponentialRampToValueAtTime(volume * harmonicVolume, startTime + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 1.6 / harmonicRatio + 0.3);
      oscillator.connect(gain).connect(this.masterGain);
      oscillator.start(startTime);
      oscillator.stop(startTime + 2.0);
    }
  }

  /** 田んぼが1枚満ちた（何枚目かで音程を変える） */
  playPaddyFilled(paddyIndex) {
    if (!this.audioContext || this.isMuted) return;
    const baseIndex = paddyIndex % (PENTATONIC_FREQUENCIES.length - 1);
    this.playBell(PENTATONIC_FREQUENCIES[baseIndex], 0, 0.12);
    this.playBell(PENTATONIC_FREQUENCIES[baseIndex + 1], 0.14, 0.09);
  }

  /** 夜明け（クリア）：五音の上り＋小鳥のさえずり */
  playDawn() {
    if (!this.audioContext || this.isMuted) return;
    PENTATONIC_FREQUENCIES.forEach((frequency, noteIndex) => this.playBell(frequency, noteIndex * 0.16, 0.1));
    const context = this.audioContext;
    for (let chirpIndex = 0; chirpIndex < 5; chirpIndex++) {
      const startTime = context.currentTime + 1.1 + chirpIndex * 0.13 + Math.random() * 0.05;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(2600 + Math.random() * 600, startTime);
      oscillator.frequency.exponentialRampToValueAtTime(4200 + Math.random() * 500, startTime + 0.06);
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.exponentialRampToValueAtTime(0.04, startTime + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.09);
      oscillator.connect(gain).connect(this.masterGain);
      oscillator.start(startTime);
      oscillator.stop(startTime + 0.1);
    }
  }
}
