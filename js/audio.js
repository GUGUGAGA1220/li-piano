/**
 * 音频引擎：钢琴采样播放 + 延音踏板三档
 *
 * 延迟设计：
 *  - AudioContext 用 latencyHint:'interactive'，让浏览器选最小缓冲；
 *  - 采样在启动时一次性解码成 AudioBuffer，按下即 start()，不做任何网络请求；
 *  - 声音用 Web Audio 输出到 <audio> 媒体元素（MediaStreamSource -> MediaStreamDestination），
 *    这样车机浏览器能识别到"整页持续音频"，可被统一暂停/恢复（车机适配要求）。
 */

import { PIANO_SAMPLES } from './samples.js';

const NOTE_NAMES = ['C', 'Cs', 'D', 'Ds', 'E', 'F', 'Fs', 'G', 'Gs', 'A', 'As', 'B'];

/** 半音 -> 音名，如 60 -> 'C4' */
export function midiToName(midi) {
  const name = NOTE_NAMES[midi % 12];
  const octave = Math.floor(midi / 12) - 1;
  return name + octave;
}

/** 音名 -> 半音，如 'C4' -> 60 */
export function nameToMidi(name) {
  const m = /^([A-G]s?)(-?\d+)$/.exec(name);
  if (!m) return null;
  return NOTE_NAMES.indexOf(m[1]) + (parseInt(m[2], 10) + 1) * 12;
}

/** 延音踏板档位 */
export const PEDAL = { NONE: 'none', HALF: 'half', FULL: 'full' };

export class PianoEngine {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();      // midi -> AudioBuffer
    this.voices = new Map();       // midi -> 正在发声的声部
    this.pedal = PEDAL.NONE;       // 当前踏板档位
    this.pedalHeld = new Set();    // 踏板按下时仍在延音的音
    this.master = null;
    this.mediaEl = null;
    this.ready = false;
    this.loadProgress = 0;
    this.maxVoices = 24;           // 复音上限，超出时抢占最老的声部
    this.onProgress = null;
    this.onError = null;
    this._loading = null;
  }

  /** 初始化 AudioContext 并解码全部采样 */
  async init() {
    if (this.ready) return;
    if (this._loading) return this._loading;
    this._loading = this._init();
    return this._loading;
  }

  async _init() {
    const AC = window.AudioContext || window.webkitAudioContext;
    // latencyHint:'interactive' 让浏览器选最小缓冲；部分内核(如 Chromium)不暴露
    // latencyHint 属性，但对数值 0 会把输出缓冲压到最小(baseLatency 约 2.7ms)，
    // 两者都传，取内核实际生效的最小延迟配置。
    this.ctx = new AC({ latencyHint: 'interactive' });
    try {
      const fast = new AC({ latencyHint: 0 });
      if (fast.baseLatency < this.ctx.baseLatency) {
        this.ctx.close();
        this.ctx = fast;
      } else {
        fast.close();
      }
    } catch (e) {
      // 忽略：保持默认配置即可
    }
    this.baseLatency = this.ctx.baseLatency;

    // 主链路：voice -> master -> 媒体元素
    this.master = this.ctx.createGain();
    this.master.gain.value = 1;

    // 轻微压缩，避免和弦叠加时削顶
    this.comp = this.ctx.createDynamicsCompressor();
    this.comp.threshold.value = -14;
    this.comp.knee.value = 24;
    this.comp.ratio.value = 3.2;
    this.comp.attack.value = 0.003;
    this.comp.release.value = 0.22;

    this.master.connect(this.comp);

    // 输出接到 MediaStreamDestination，再由 <audio> 元素播放，
    // 让车机浏览器把本页面识别为"有整页音频"，可统一暂停/恢复。
    this.dest = this.ctx.createMediaStreamDestination();
    this.comp.connect(this.dest);

    const el = document.createElement('audio');
    el.srcObject = this.dest.stream;
    el.setAttribute('playsinline', '');
    el.setAttribute('aria-hidden', 'true');
    el.style.display = 'none';
    document.body.appendChild(el);
    this.mediaEl = el;
    try {
      await el.play();
    } catch (e) {
      // 浏览器策略拦截时，后续用户手势会再次触发播放
      el.muted = false;
    }

    await this._decodeAll();
    this.ready = true;
  }

  async _decodeAll() {
    const entries = Object.entries(PIANO_SAMPLES);
    const total = entries.length;
    let done = 0;
    // 逐个解码，避免一次性并发解码把车机 CPU 打满
    for (const [name, pack] of entries) {
      const midi = nameToMidi(name);
      try {
        const bin = atob(pack.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        let buf = await this.ctx.decodeAudioData(bytes.buffer);
        // MP3 编码器会带入一小段前导静音（约 20~50ms），直接听是"按下去迟一点"。
        // 这里按构建期记录的偏移精确裁掉，保证触键到出声的延迟只有输出缓冲那几毫秒。
        buf = this._trimLeadSilence(buf, pack.lead || 0);
        this.buffers.set(midi, buf);
      } catch (e) {
        if (this.onError) this.onError(name, e);
      }
      done++;
      this.loadProgress = done / total;
      if (this.onProgress) this.onProgress(this.loadProgress, done, total);
    }
  }

  /** 裁掉 MP3 前导静音，返回新的 AudioBuffer */
  _trimLeadSilence(buf, leadSamples) {
    if (!leadSamples || leadSamples <= 0) return buf;
    // lead 是在构建期的 32kHz 上测得的，浏览器解码后可能是 48kHz，需按比例换算
    const scale = buf.sampleRate / 32000;
    const cut = Math.min(Math.round(leadSamples * scale), buf.length - 1);
    if (cut <= 0) return buf;
    const out = this.ctx.createBuffer(buf.numberOfChannels, buf.length - cut, buf.sampleRate);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      out.copyToChannel(buf.getChannelData(ch).subarray(cut), ch, 0);
    }
    return out;
  }

  /** 预热：车机浏览器需要用户手势后才允许出声 */
  async unlock() {
    if (!this.ctx) await this.init();
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch (e) { /* 忽略 */ }
    }
    if (this.mediaEl && this.mediaEl.paused) {
      try { await this.mediaEl.play(); } catch (e) { /* 忽略 */ }
    }
  }

  /**
   * 触发一个音。
   * @param {number} midi 半音编号
   * @param {number} velocity 力度 0~1
   */
  noteOn(midi, velocity = 0.8) {
    if (!this.ready) return;
    const buf = this.buffers.get(midi);
    if (!buf) return;

    // 同音重复触发：先快速释放旧声部
    if (this.voices.has(midi)) this._releaseVoice(midi, 0.012);

    if (this.voices.size >= this.maxVoices) {
      // 抢占最早且不在踏板延音中的声部
      let victim = null;
      for (const [m, v] of this.voices) {
        if (this.pedalHeld.has(m)) continue;
        if (!victim || v.startedAt < victim.startedAt) victim = v, m;
      }
      if (victim) this._releaseVoice(victim, 0.02);
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;

    const gain = this.ctx.createGain();
    const vel = Math.max(0.12, Math.min(1, velocity));
    gain.gain.setValueAtTime(0, this.ctx.currentTime);
    gain.gain.linearRampToValueAtTime(vel, this.ctx.currentTime + 0.004);

    // 力度影响音色亮度：轻触更暗，重触更亮，接近真实钢琴
    const tone = this.ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.setValueAtTime(2600 + 7200 * vel * vel, this.ctx.currentTime);
    tone.Q.value = 0.6;

    src.connect(tone);
    tone.connect(gain);
    gain.connect(this.master);
    src.start();

    this.voices.set(midi, { src, gain, tone, startedAt: this.ctx.currentTime });
  }

  /** 释放一个音。踏板档位决定它如何收尾。 */
  noteOff(midi) {
    if (!this.ready) return;
    const v = this.voices.get(midi);
    if (!v) return;

    if (this.pedal === PEDAL.FULL) {
      // 全踏板：抬起琴键声音继续（制音器完全抬起），标记为延音中
      this.pedalHeld.add(midi);
      return;
    }
    if (this.pedal === PEDAL.HALF) {
      // 半踏板：制音器半接触——声音继续，但衰减明显加快。
      // 用指数包络逐渐压低音量，模拟制音器半接触时弦仍在振动但快速衰减。
      this.pedalHeld.add(midi);
      this._dampVoice(midi, 0.9, 26);
      return;
    }
    // 无踏板：制音器落下，声音快速收止
    this._releaseVoice(midi, 0.05);
  }

  /**
   * 半踏板阻尼：声音继续存在，但按更快的指数曲线衰减。
   * 与"全踏板"（完全自然衰减）和"无踏板"（立即收止）形成三档听感差异。
   * @param {number} midi
   * @param {number} tau 指数衰减时间常数（秒），越小衰减越快
   * @param {number} ms 观察窗口（毫秒），用于安排清理
   */
  _dampVoice(midi, tau, ms) {
    const v = this.voices.get(midi);
    if (!v) return;
    const t = this.ctx.currentTime;
    const g = v.gain.gain;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      // setTargetAtTime 走指数逼近，正好对应制音器逐渐接触的物理过程
      g.setTargetAtTime(0.0001, t, tau);
    } catch (e) { /* 忽略 */ }
    // 窗口结束后若仍在延音集合中，说明该音已被自然衰减完，移出集合
    setTimeout(() => {
      this.pedalHeld.delete(midi);
      const cur = this.voices.get(midi);
      if (cur && cur.gain.gain.value < 0.004) {
        this._releaseVoice(midi, 0.02);
      }
    }, ms);
  }

  /** 切换延音踏板档位。切到"无"时，把之前被踏板挂住的音收干净。 */
  setPedal(level) {
    this.pedal = level;
    if (level === PEDAL.NONE) {
      // 撤下踏板：所有被踏板挂住的音立即被制音器收止
      for (const midi of Array.from(this.pedalHeld)) {
        this._releaseVoice(midi, 0.05);
      }
      this.pedalHeld.clear();
    } else {
      // 换到有延音的档位：清掉旧的延音集合，由后续 noteOff 重新登记
      this.pedalHeld.clear();
    }
  }

  _releaseVoice(midi, fade) {
    const v = this.voices.get(midi);
    if (!v) return;
    this.voices.delete(midi);
    this.pedalHeld.delete(midi);
    const t = this.ctx.currentTime;
    try {
      v.gain.gain.cancelScheduledValues(t);
      v.gain.gain.setValueAtTime(v.gain.gain.value, t);
      v.gain.gain.linearRampToValueAtTime(0.0001, t + fade);
      v.src.stop(t + fade + 0.03);
    } catch (e) { /* 已停止 */ }
    // 兜底清理
    setTimeout(() => {
      try { v.src.disconnect(); v.gain.disconnect(); v.tone.disconnect(); } catch (e) { /* noop */ }
    }, (fade + 0.2) * 1000);
  }

  /** 全部音符静音（页面隐藏/失焦时用） */
  panic() {
    for (const midi of Array.from(this.voices.keys())) {
      this._releaseVoice(midi, 0.03);
    }
    this.pedalHeld.clear();
  }

  setVolume(v) {
    if (!this.master) return;
    this.master.gain.setTargetAtTime(Math.max(0, Math.min(1, v)), this.ctx.currentTime, 0.02);
  }

  suspend() {
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend();
    if (this.mediaEl && !this.mediaEl.paused) this.mediaEl.pause();
  }

  resume() {
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    if (this.mediaEl && this.mediaEl.paused) this.mediaEl.play().catch(() => {});
  }
}
