/* ===== js/audio.js ===== */
/**
 * 音频引擎：钢琴采样播放 + 延音踏板三档
 *
 * 延迟设计：
 *  - AudioContext 用 latencyHint:'interactive'，让浏览器选最小缓冲；
 *  - 采样在启动时一次性解码成 AudioBuffer，按下即 start()，不做任何网络请求；
 *  - 声音用 Web Audio 输出到 <audio> 媒体元素（MediaStreamSource -> MediaStreamDestination），
 *    这样车机浏览器能识别到"整页持续音频"，可被统一暂停/恢复（车机适配要求）。
 */

/**
 * 采样按八度分片，运行时按「中音区优先」的顺序逐个拉取、拉到一片就解码一片：
 * 页面和琴键先出现，中音区几百 KB 到位就能开弹，弱网下不会整页白屏。
 * 每片各自带 ?r= 重试，某一片卡住不影响其它片。
 * 单文件版（豆包托管）把全部采样内联成 window.__PIANO_SAMPLES__，此处一次性命中。
 */
const OCTAVE_URLS = [
  './samples/oct4.js',
  './samples/oct3.js',
  './samples/oct2.js',
  './samples/top.js',
];

async function importOctave(url, tries = 4) {
  let lastErr = null;
  for (let i = 1; i <= tries; i++) {
    try {
      return await import(url + (i > 1 ? '?r=' + i : ''));
    } catch (e) {
      lastErr = e;
      if (i < tries) await new Promise((r) => setTimeout(r, 600 * i));
    }
  }
  throw lastErr;
}

/** 从模块里取出采样对象（每个分片模块导出一个 SAMPLES_N） */
function pickPack(mod) {
  if (!mod || typeof mod !== 'object') return null;
  for (const v of Object.values(mod)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const first = Object.values(v)[0];
      if (first && typeof first === 'object' && typeof first.b64 === 'string') return v;
    }
  }
  return null;
}

const NOTE_NAMES = ['C', 'Cs', 'D', 'Ds', 'E', 'F', 'Fs', 'G', 'Gs', 'A', 'As', 'B'];

/** 半音 -> 音名，如 60 -> 'C4' */
function midiToName(midi) {
  const name = NOTE_NAMES[midi % 12];
  const octave = Math.floor(midi / 12) - 1;
  return name + octave;
}

/** 音名 -> 半音，如 'C4' -> 60 */
function nameToMidi(name) {
  const m = /^([A-G]s?)(-?\d+)$/.exec(name);
  if (!m) return null;
  return NOTE_NAMES.indexOf(m[1]) + (parseInt(m[2], 10) + 1) * 12;
}

/** 延音踏板档位 */
const PEDAL = { NONE: 'none', HALF: 'half', FULL: 'full' };

class PianoEngine {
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
    this.onFatal = null;
    this.onChunkError = null;
    this._loading = null;
  }

  /** 初始化 AudioContext 并解码全部采样 */
  async init() {
    if (this.ready) return;
    if (this._loading) return this._loading;
    // 失败时清掉缓存的 promise，用户再次触键/点重试可以重新拉采样
    this._loading = this._init().catch((e) => { this._loading = null; throw e; });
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

    // 主链路：voice -> master -> 压缩 -> 输出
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

    // 输出分两路：
    // 1) 直接接 AudioContext.destination —— 延迟最低的一条路（弹奏的手感全靠它）；
    // 2) 另接一个 MediaStreamDestination，交给页面里的 <audio> 元素（音量置 0）播放，
    //    这样车机浏览器仍把本页识别为「有整页音频」，可被统一暂停/恢复，但不会再被
    //    媒体元素的缓冲链路拖慢出声时间。
    // 低延迟主路：comp -> gate -> ctx.destination（直连，不再经媒体元素缓冲）
    this.gate = this.ctx.createGain();
    this.gate.gain.value = 1;
    this.comp.connect(this.gate);
    this.gate.connect(this.ctx.destination);

    // 旁路：同一声源交给一个静音的 <audio> 元素做「整页音频」锚点
    this.dest = this.ctx.createMediaStreamDestination();
    this.comp.connect(this.dest);

    const el = document.createElement('audio');
    el.volume = 0;
    el.srcObject = this.dest.stream;
    el.setAttribute('playsinline', '');
    el.setAttribute('aria-hidden', 'true');
    el.style.display = 'none';
    document.body.appendChild(el);
    this.mediaEl = el;
    // 车机/系统对「整页音频」的暂停、恢复、来电接管都作用在这个元素上，
    // 声音本身走直连，所以这里用 gate 跟随元素的播放状态，保证被接管时钢琴真的静下来。
    el.addEventListener('pause', () => {
      if (this.gate) this.gate.gain.setTargetAtTime(0, this.ctx.currentTime, 0.01);
    });
    el.addEventListener('play', () => {
      if (this.gate) this.gate.gain.setTargetAtTime(1, this.ctx.currentTime, 0.01);
    });
    try {
      await el.play();
    } catch (e) {
      // 浏览器策略拦截时，后续用户手势会再次触发播放
      el.muted = false;
    }

    await this._loadAndDecode();
  }

  async _loadAndDecode() {
    const total = 41;   // 真实采样数：C2–E5 音域内 41 个音全部有录音
    let done = 0;

    const decodePack = async (pack) => {
      for (const [name, entry] of Object.entries(pack)) {
        const midi = nameToMidi(name);
        try {
          const bin = atob(entry.b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          let buf = await this.ctx.decodeAudioData(bytes.buffer);
          // MP3 编码器会带入一小段前导静音（约 20~50ms），按构建期记录的偏移精确裁掉
          buf = this._trimLeadSilence(buf, entry.lead || 0);
          buf = this._fadeIn(buf, 3);
          this.buffers.set(midi, buf);
        } catch (e) {
          if (this.onError) this.onError(name, e);
        }
        done++;
        this.loadProgress = Math.min(1, done / total);
        if (this.onProgress) this.onProgress(this.loadProgress, done, total);
      }
    };

    // 单文件版：采样已内联，直接解码
    if (window.__PIANO_SAMPLES__) {
      await decodePack(window.__PIANO_SAMPLES__);
      this.ready = true;
      return;
    }

    let failed = 0;
    for (const url of OCTAVE_URLS) {
      let pack = null;
      try {
        pack = pickPack(await importOctave(url));
      } catch (e) {
        failed++;
        if (this.onChunkError) this.onChunkError(url, e);
      }
      if (pack) {
        await decodePack(pack);
      } else {
        done = Math.min(total, done + 12);
        this.loadProgress = done / total;
      }
      // 只要有任意一片到位就先允许发声，未到位的音会临时借用邻近采样
      if (this.buffers.size > 0) this.ready = true;
      if (this.onProgress) this.onProgress(this.loadProgress, done, total);
    }

    if (this.buffers.size === 0) {
      if (this.onFatal) this.onFatal(new Error('samples unavailable'));
      throw new Error('samples unavailable');
    }
  }

  /**
   * 给每个采样的开头加 3ms 余弦淡入。
   * 裁掉起音前底噪后，波形第一帧就是满幅，直接播放会有一声「咔」；
   * 3ms 淡入既保留钢琴的颗粒感，又不会出现与音色无关的爆音。
   */
  _fadeIn(buf, ms = 3) {
    const n = Math.min(buf.length, Math.round(buf.sampleRate * ms / 1000));
    if (n < 8) return buf;
    const ramp = new Float32Array(n);
    for (let i = 0; i < n; i++) ramp[i] = 0.5 - 0.5 * Math.cos((Math.PI * i) / (n - 1));
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < n; i++) d[i] *= ramp[i];
    }
    return buf;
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
    let buf = this.buffers.get(midi);
    let rate = 1;
    if (!buf) {
      // 该八度的分片还没到、或该音本身没有采样（C1–B1 没有录音）：
      // 优先用正上方一个八度的同音名采样降八度演奏（音色最接近），再退到 ±5 个半音内最近的采样
      if (this.buffers.has(midi + 12)) {
        buf = this.buffers.get(midi + 12);
        rate = 0.5;
      } else if (this.buffers.has(midi - 12)) {
        buf = this.buffers.get(midi - 12);
        rate = 2;
      } else {
        let best = null;
        for (const [m, b] of this.buffers) {
          const d = Math.abs(m - midi);
          if (d <= 5 && (!best || d < best.d)) best = { m, b, d };
        }
        if (!best) return;
        buf = best.b;
        rate = Math.pow(2, (midi - best.m) / 12);
      }
    }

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
    if (rate !== 1) src.playbackRate.value = rate;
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

/* ===== js/keyboard.js ===== */
/**
 * 键盘模块：41 键（C2–E5）真实钢琴几何 + 多点触控
 *
 * 几何依据真实钢琴比例：
 *  - 白键宽 23.5mm、高 150mm
 *  - 黑键宽 13.7mm（≈0.583 白键宽）、高 95mm（≈0.633 白键高）
 *  - 黑键在每个 C-D-E 组与 F-G-A 组中的横向偏移按真实琴键排布
 * 采用百分比定位，随容器尺寸自适应，不写死像素。
 */


const KEY_START_MIDI = 36;   // C2
const KEY_COUNT = 41;        // C2..E5（3 个完整八度 + C5/D5/E5 三个收尾音）
const KEY_END_MIDI = KEY_START_MIDI + KEY_COUNT - 1;

const BLACK_SEMIS = [1, 3, 6, 8, 10];
const WHITE_SEMIS = [0, 2, 4, 5, 7, 9, 11];

/** 白键总数（41 键 = 3 个八度的 21 个白键 + 收尾的 C5/D5/E5，共 24 个） */
const WHITE_KEY_COUNT = (() => {
  let n = 0;
  for (let i = 0; i < KEY_COUNT; i++) {
    if (!BLACK_SEMIS.includes((KEY_START_MIDI + i) % 12)) n++;
  }
  return n;
})();
// 黑键中心相对"该八度首个白键左边缘"的绝对位置（单位=白键宽）。
// 真实钢琴（白键 23.5mm、黑键 13.7mm）上黑键落在相邻白键的分界处：
// C#=0.90、D#=1.90（两键相距 1 个白键宽，紧邻成组），
// F#=3.90、G#=4.90、A#=5.90（D# 到 F# 跨过 E 键形成 3+2 分组）。
const BLACK_POS = { 1: 0.90, 3: 1.90, 6: 3.90, 8: 4.90, 10: 5.90 };
// 黑键宽度 / 白键宽度 = 13.7 / 23.5
const BLACK_W_RATIO = 0.583;
// 黑键高度 / 白键高度 = 95 / 150
const BLACK_H_RATIO = 0.633;

/** 计算 41 个键的布局信息 */
function buildLayout() {
  const keys = [];
  const whiteTotal = WHITE_KEY_COUNT;      // 24 个白键（C2–B4 共 21 个 + 收尾 C5/D5/E5）
  let whiteIndex = 0;

  for (let i = 0; i < KEY_COUNT; i++) {
    const midi = KEY_START_MIDI + i;
    const semi = midi % 12;
    const isBlack = BLACK_SEMIS.includes(semi);

    if (!isBlack) {
      keys.push({
        midi,
        name: midiToName(midi),
        black: false,
        leftPct: (whiteIndex / whiteTotal) * 100,
        widthPct: (1 / whiteTotal) * 100,
        label: semi === 0 ? midiToName(midi) : '',
      });
      whiteIndex++;
    } else {
      const octaveIdx = Math.floor(i / 12);
      // 黑键中心：八度内绝对位置 + 该八度白键起点
      const center = octaveIdx * 7 + BLACK_POS[semi];
      // leftPct 是键的左边缘，需减去半个黑键宽
      const left = center - BLACK_W_RATIO / 2;
      keys.push({
        midi,
        name: midiToName(midi),
        black: true,
        leftPct: (left / whiteTotal) * 100,
        widthPct: (BLACK_W_RATIO / whiteTotal) * 100,
        label: '',
      });
    }
  }
  return keys;
}

class Keyboard {
  /**
   * @param {HTMLElement} root 键盘容器
   * @param {object} handlers { onDown, onUp }
   */
  constructor(root, handlers) {
    this.root = root;
    this.handlers = handlers;
    this.keys = buildLayout();
    this.activePointers = new Map();  // pointerId -> midi
    this.keyEls = new Map();          // midi -> element
    this._build();
    this._bind();
  }

  /**
   * 按容器可用空间计算键区尺寸。
   *
   * 理想 i6 2026 款前排是 29 英寸 6K 超宽全景屏，视口比例约 32:9，横向很宽裕：
   * 37 键铺满 29 英寸屏时单个白键约 27mm，比真实钢琴的 23.5mm 更宽松，远看更好按。
   *
   * 尺寸策略（宽度优先，键宽直接决定手感与物理尺寸感）：
   *   - 宽度铺满琴体，37 键一屏可见、无需横向拖动
   *   - 键长按真实钢琴的 6.4:1（150mm / 23.5mm）计算
   *   - 琴体里放不下时，按可用高度等比缩小宽度（键区居中）
   *   - 放得下的富余高度全部交给键床铭牌带，琴体下方不留空白木纹
   */
  layout() {
    const body = document.querySelector('.piano-body');
    const host = this.root;
    if (!body || !host) return;
    const stage = body.parentElement;
    if (!stage) return;

    const WHITE_TOTAL = WHITE_KEY_COUNT;    // 白键总数
    const REAL_RATIO = 6.4;    // 真实钢琴白键高/宽（150mm / 23.5mm）

    // 可用空间取「琴台」的内容盒
    const scs = getComputedStyle(stage);
    const SW = stage.clientWidth - parseFloat(scs.paddingLeft) - parseFloat(scs.paddingRight);
    const SH = stage.clientHeight - parseFloat(scs.paddingTop) - parseFloat(scs.paddingBottom)
      - (parseFloat(scs.gap) || 0);
    if (SW <= 0 || SH <= 0) return;

    const bcs = getComputedStyle(body);
    const padX = (parseFloat(bcs.paddingLeft) || 0) + (parseFloat(bcs.paddingRight) || 0);
    const padY = (parseFloat(bcs.paddingTop) || 0) + (parseFloat(bcs.paddingBottom) || 0);

    // 键床铭牌带的内容高度（按 logo 实际渲染高度算，避免 flex 拉伸导致的反馈循环）
    const bed = document.querySelector('.keybed');
    const logoEl = document.querySelector('.keybed__name');
    let bedContent = 0;
    if (bed && logoEl) {
      const kcs = getComputedStyle(bed);
      bedContent = logoEl.getBoundingClientRect().height
        + (parseFloat(kcs.paddingTop) || 0) * 2
        + (parseFloat(kcs.marginBottom) || 0);
    }

    const maxKeysH = Math.max(120, SH - padY - bedContent - 10);
    const availableW = Math.max(240, SW - padX);
    const ratio = SW / SH;

    // 超宽车机屏（≥2:1）：键区横向铺满整块屏，两侧只留腮板，
    // 高度吃掉剩余空间——先满足"琴键够宽、两边不留空"，比例随屏幕走。
    if (ratio >= 2) {
      body.style.width = '';
      body.style.alignSelf = '';
      host.style.height = maxKeysH + 'px';
      this.keysBox.style.width = Math.round(availableW) + 'px';
      this.keysBox.style.height = Math.round(maxKeysH) + 'px';
      this.keysBox.style.left = '0px';
      this.keysBox.style.top = '0px';
      return;
    }

    // 常规比例屏：保持真钢琴长宽比，居中摆放，琴体宽度随键区走
    let keysH = Math.min(maxKeysH, (availableW / WHITE_TOTAL) * REAL_RATIO);
    let keysW = (keysH / REAL_RATIO) * WHITE_TOTAL;
    keysW = Math.round(keysW);
    keysH = Math.round(keysH);
    body.style.width = Math.round(keysW + padX) + 'px';
    body.style.alignSelf = 'center';
    host.style.height = keysH + 'px';
    this.keysBox.style.width = keysW + 'px';
    this.keysBox.style.height = keysH + 'px';
    this.keysBox.style.left = '0px';
    this.keysBox.style.top = '0px';
  }

  /** 窗口尺寸/形态变化后重新适配 */
  relayout() {
    this.layout();
  }

  _build() {
    // 外层 .keyboard__inner 负责居中，内层 .keyboard__keys 按真实钢琴比例固定宽高比
    const inner = document.createElement('div');
    inner.className = 'keyboard__inner';
    const keysBox = document.createElement('div');
    keysBox.className = 'keyboard__keys';
    inner.appendChild(keysBox);

    const frag = document.createDocumentFragment();
    // 白键先铺底，黑键在上层
    for (const k of this.keys.filter(k => !k.black)) {
      const el = document.createElement('div');
      el.className = 'key key--white';
      el.dataset.midi = String(k.midi);
      el.style.left = k.leftPct + '%';
      el.style.width = k.widthPct + '%';
      if (k.label) {
        const lb = document.createElement('span');
        lb.className = 'key__label';
        lb.textContent = k.label;
        el.appendChild(lb);
      }
      frag.appendChild(el);
      this.keyEls.set(k.midi, el);
    }
    for (const k of this.keys.filter(k => k.black)) {
      const el = document.createElement('div');
      el.className = 'key key--black';
      el.dataset.midi = String(k.midi);
      el.style.left = k.leftPct + '%';
      el.style.width = k.widthPct + '%';
      frag.appendChild(el);
      this.keyEls.set(k.midi, el);
    }
    keysBox.appendChild(frag);
    this.root.appendChild(inner);
    this.keysBox = keysBox;
  }

  _bind() {
    const opts = { passive: false };
    const target = this.keysBox;

    target.addEventListener('pointerdown', (e) => {
      const el = e.target.closest('.key');
      if (!el) return;
      // 不拦截三指下滑等系统手势：只处理落在琴键上的单指/双指
      e.preventDefault();
      const midi = parseInt(el.dataset.midi, 10);
      this.activePointers.set(e.pointerId, midi);
      try { target.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      this.press(midi, e);
    }, opts);

    const release = (e) => {
      const midi = this.activePointers.get(e.pointerId);
      if (midi === undefined) return;
      this.activePointers.delete(e.pointerId);
      try { target.releasePointerCapture(e.pointerId); } catch (err) { /* noop */ }
      // 若同一音仍被其它手指按住则保持发声
      for (const m of this.activePointers.values()) {
        if (m === midi) return;
      }
      this.release(midi);
    };
    target.addEventListener('pointerup', release);
    target.addEventListener('pointercancel', release);
    target.addEventListener('lostpointercapture', release);

    // 滑奏：手指在琴键上横向移动时连续触发
    target.addEventListener('pointermove', (e) => {
      if (!this.activePointers.has(e.pointerId)) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const keyEl = el && el.closest ? el.closest('.key') : null;
      const prev = this.activePointers.get(e.pointerId);
      if (!keyEl) return;
      const midi = parseInt(keyEl.dataset.midi, 10);
      if (midi === prev) return;
      this.activePointers.set(e.pointerId, midi);
      // 释放旧音，触发新音
      let stillHeld = false;
      for (const m of this.activePointers.values()) if (m === prev) stillHeld = true;
      if (!stillHeld) this.release(prev);
      this.press(midi, e);
    });

    // 阻止长按选中文本 / 放大镜，提升车机手感
    target.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** 根据点击位置换算力度：越靠琴键下方（靠近演奏者）力度越大 */
  _velocity(e, midi) {
    const el = this.keyEls.get(midi);
    if (!el) return 0.8;
    const rect = el.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    const clamped = Math.max(0, Math.min(1, y));
    // 触屏没有压感时，用位置模拟力度，范围 0.45~1.0
    return 0.45 + clamped * 0.55;
  }

  press(midi, e) {
    const el = this.keyEls.get(midi);
    if (el) el.classList.add('is-down');
    const vel = e && e.clientY !== undefined ? this._velocity(e, midi) : 0.8;
    if (this.handlers.onDown) this.handlers.onDown(midi, vel);
  }

  release(midi) {
    const el = this.keyEls.get(midi);
    if (el) el.classList.remove('is-down');
    if (this.handlers.onUp) this.handlers.onUp(midi);
  }

  /** 外部（如物理键盘）触发时同步视觉 */
  lightKey(midi, down) {
    const el = this.keyEls.get(midi);
    if (el) el.classList.toggle('is-down', down);
  }

  releaseAll() {
    for (const [pid, midi] of Array.from(this.activePointers)) {
      this.activePointers.delete(pid);
      this.release(midi);
    }
    for (const el of this.keyEls.values()) el.classList.remove('is-down');
  }
}

/* ===== js/main.js ===== */
/**
 * Li Piano 主控
 * 车机适配要点：横屏优先、纯触屏可玩、跟随系统深浅模式、页面隐藏暂停声音、
 * 设置本地持久化、整页音频由 <audio> 媒体元素承载。
 */


const STORE_KEY = 'li-piano-settings-v1';

const DEFAULT_SETTINGS = {
  pedal: PEDAL.NONE,
  volume: 0.85,
  showLabels: true,
  octave: 0,          // 移调八度
  theme: 'auto',      // auto | light | dark
  // 创作者信息：默认写死在代码里，保证任何评审打开网址都能看到作者身份；
  // 用户在设置页里的临时修改只保存在本机 localStorage，不影响线上默认值。
  creatorName: '今夜有所思',
  creatorNote: '为理想车机打造专属车载钢琴',
};

const NOTE_TABLE = [
  ['C', 'C'], ['Cs', 'C♯'], ['D', 'D'], ['Ds', 'D♯'], ['E', 'E'], ['F', 'F'],
  ['Fs', 'F♯'], ['G', 'G'], ['Gs', 'G♯'], ['A', 'A'], ['As', 'A♯'], ['B', 'B'],
];

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    // 创作者昵称若本地存的是空值（早期版本遗留），回落到默认值，
    // 保证设置页始终能展示作者身份
    if (!merged.creatorName || merged.creatorName === 'David与Livis') {
      merged.creatorName = DEFAULT_SETTINGS.creatorName;
    }
    // 旧版默认介绍文案（早期版本遗留）自动迁移到新文案
    if (!merged.creatorNote || merged.creatorNote === '为理想车机打造的 60 键真实钢琴') {
      merged.creatorNote = DEFAULT_SETTINGS.creatorNote;
    }
    return merged;
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(s) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* 忽略 */ }
}

class App {
  constructor() {
    this.settings = loadSettings();
    this.engine = new PianoEngine();
    this.octaveShift = this.settings.octave * 12;
    this.physicalKeys = new Set();
    this._bindPhysicalKeyboard();
  }

  async start() {
    this.dom = {
      app: document.getElementById('app'),
      keyboard: document.getElementById('keyboard'),
      loading: document.getElementById('loading'),
      loadingBar: document.getElementById('loading-bar'),
      loadingText: document.getElementById('loading-text'),
      pedalBtns: Array.from(document.querySelectorAll('[data-pedal]')),
      volume: document.getElementById('volume'),
      labelsToggle: document.getElementById('toggle-labels'),
      currentNote: document.getElementById('current-note'),
      fullscreen: document.getElementById('fullscreen-btn'),
      settingsBtn: document.getElementById('settings-btn'),
      settings: document.getElementById('settings'),
      settingsClose: document.getElementById('settings-close'),
      settingsCloseBtn: document.getElementById('settings-close-btn'),
      creatorName: document.getElementById('creator-name'),
      creatorNote: document.getElementById('creator-note'),
      authorName: document.getElementById('author-name'),
      authorNote: document.getElementById('author-note'),
      toast: document.getElementById('toast'),
      pedalLed: document.getElementById('pedal-led'),
      startGate: document.getElementById('start-gate'),
    };

    this.keyboard = new Keyboard(this.dom.keyboard, {
      onDown: (midi, vel) => this.play(midi, vel),
      onUp: (midi) => this.engine.noteOff(this.mapMidi(midi)),
    });

    this.applySettings();
    this.bindUI();
    this.bindTheme();
    this.bindSettings();
    this.bindLifecycle();
    // 设置页的作品信息（创作者署名）需要一开始就填好
    this.fillSettingsFields();

    // 采样解码进度
    this.engine.onProgress = (p, done, total) => {
      this.dom.loadingBar.style.width = Math.round(p * 100) + '%';
      this.dom.loadingText.textContent = `正在准备钢琴音色 ${done}/${total}`;
    };
    this.engine.onError = (name) => {
      this.showToast(`音色 ${name} 加载失败`);
    };
    this.engine.onFatal = () => {
      this.dom.loadingText.textContent = '音色加载失败，点任一琴键重试';
    };

    // 琴键先上屏：采样体积大，弱网下不该让整屏遮罩挡住操作
    this.dom.app.classList.add('is-ready');
    this.dom.loading.classList.add('is-compact');
    this.dom.loadingText.textContent = '正在载入钢琴音色';

    try {
      await this.engine.init();
      this.dom.loading.classList.add('is-hidden');
    } catch (e) {
      // 拉采样失败：遮罩保持小卡片形态，用户触键时再次 init 重试
      this.pendingInitRetry = true;
    }
  }

  /** 键盘显示的音 -> 实际发声音（含移调） */
  mapMidi(midi) {
    return midi + this.octaveShift;
  }

  play(midi, vel) {
    this.engine.unlock();
    const real = this.mapMidi(midi);
    this.engine.noteOn(real, vel);
    this.dom.currentNote.textContent = midiToName(real);
  }

  /* ---------------- UI 绑定 ---------------- */

  bindUI() {
    // 延音踏板三档
    for (const btn of this.dom.pedalBtns) {
      btn.addEventListener('click', () => {
        this.settings.pedal = btn.dataset.pedal;
        this.engine.setPedal(this.settings.pedal);
        this.applyPedalUI();
        saveSettings(this.settings);
        const label = { none: '无', half: '中', full: '高' }[this.settings.pedal];
        this.showToast(`延音踏板：${label}`);
      });
    }

    // 音量
    this.dom.volume.addEventListener('input', (e) => {
      this.settings.volume = parseFloat(e.target.value);
      this.engine.setVolume(this.settings.volume);
      saveSettings(this.settings);
    });

    // 音名显示
    this.dom.labelsToggle.addEventListener('click', () => {
      this.settings.showLabels = !this.settings.showLabels;
      this.applySettings();
      saveSettings(this.settings);
    });

    // 全屏：失败时给出明确提示且当前区域继续可玩
    this.dom.fullscreen.addEventListener('click', async () => {
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
        } else {
          await document.exitFullscreen();
        }
      } catch (e) {
        this.showToast('全屏不可用，已在当前窗口继续演奏');
      }
    });
    document.addEventListener('fullscreenchange', () => {
      const on = !!document.fullscreenElement;
      this.dom.fullscreen.classList.toggle('is-active', on);
      this.dom.fullscreen.setAttribute('aria-pressed', String(on));
      this.dom.fullscreen.title = on ? '退出全屏' : '进入全屏';
    });

    // 车机屏幕尺寸/形态变化后自动重新适配，不丢状态
    const onResize = () => {
      document.documentElement.style.setProperty('--vh', window.innerHeight * 0.01 + 'px');
      if (this.keyboard) this.keyboard.relayout();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', () => setTimeout(onResize, 120));
    if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
    onResize();
    // 字体加载完成后尺寸可能变化，重新排一次
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => this.keyboard && this.keyboard.relayout());
    }

    // 样式表晚到（弱网下 CSS 可能比脚本后到）会让首次排布量到错误尺寸，
    // 这里监听琴体尺寸变化 + 整页 load，尺寸一稳就重排一次。
    const relayoutSoon = () => {
      if (this._relayoutRaf) return;
      this._relayoutRaf = requestAnimationFrame(() => {
        this._relayoutRaf = 0;
        if (this.keyboard) this.keyboard.relayout();
      });
    };
    if (window.ResizeObserver) {
      const bodyEl = document.querySelector('.piano-body');
      if (bodyEl) new ResizeObserver(relayoutSoon).observe(bodyEl);
    }
    if (document.readyState === 'complete') relayoutSoon();
    else window.addEventListener('load', relayoutSoon, { once: true });

    // 触屏上双击缩放会打断演奏，禁用
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    let lastTouch = 0;
    document.addEventListener('touchend', (e) => {
      const now = Date.now();
      if (now - lastTouch < 300) e.preventDefault();
      lastTouch = now;
    }, { passive: false });
  }

  applySettings() {
    this.engine.setPedal(this.settings.pedal);
    this.engine.setVolume(this.settings.volume);
    this.applyPedalUI();
    this.dom.volume.value = String(this.settings.volume);
    this.dom.labelsToggle.classList.toggle('is-on', this.settings.showLabels);
    this.dom.labelsToggle.setAttribute('aria-pressed', String(this.settings.showLabels));
    this.dom.keyboard.classList.toggle('hide-labels', !this.settings.showLabels);
  }

  applyPedalUI() {
    for (const btn of this.dom.pedalBtns) {
      const on = btn.dataset.pedal === this.settings.pedal;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    this.dom.pedalLed.classList.toggle('is-lit', this.settings.pedal !== PEDAL.NONE);
  }

  /* ---------------- 设置面板（作品信息与创作者信息） ---------------- */

  bindSettings() {
    const d = this.dom;
    const open = () => this.openSettings();
    d.settingsBtn.addEventListener('click', open);
    d.settingsClose.addEventListener('click', () => this.closeSettings());
    d.settingsCloseBtn.addEventListener('click', () => this.closeSettings());

    // 创作者与作品信息为只读展示，不提供编辑入口

    // Esc 关闭
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !d.settings.hidden) this.closeSettings();
    });
  }

  fillSettingsFields() {
    // 只读展示：昵称与作品介绍直接用默认值渲染成文本
    if (this.dom.creatorName) {
      this.dom.creatorName.textContent = this.settings.creatorName || DEFAULT_SETTINGS.creatorName || '—';
    }
    if (this.dom.creatorNote) {
      this.dom.creatorNote.textContent = this.settings.creatorNote || DEFAULT_SETTINGS.creatorNote || '—';
    }
  }

  openSettings() {
    this.fillSettingsFields();
    this.dom.settings.hidden = false;
    this.dom.settingsCloseBtn.focus();
  }

  closeSettings() {
    this.dom.settings.hidden = true;
    this.dom.settingsBtn.focus();
  }

  /* ---------------- 深浅色主题 ---------------- */

  /**
   * 应用主题。
   * 'auto' 跟随车机系统的深浅模式；'light' / 'dark' 由用户锁定。
   * 统一把结果写到 <html data-theme="...">，CSS 只认这一个属性，
   * 避免媒体查询与手动设置互相覆盖。
   */
  applyTheme() {
    const pref = this.settings.theme || 'auto';
    let resolved;
    if (pref === 'light' || pref === 'dark') {
      resolved = pref;
    } else {
      resolved = this.systemPrefersDark() ? 'dark' : 'light';
    }
    document.documentElement.setAttribute('data-theme', resolved);
    // 同步浏览器原生 UI（滚动条、表单控件）的配色
    document.documentElement.style.colorScheme = resolved;
    this.dom.themeBtns.forEach((btn) => {
      const on = btn.dataset.themeOpt === pref;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    this.activeTheme = resolved;
  }

  systemPrefersDark() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  bindTheme() {
    this.dom.themeBtns = Array.from(document.querySelectorAll('[data-theme-opt]'));
    for (const btn of this.dom.themeBtns) {
      btn.addEventListener('click', () => {
        this.settings.theme = btn.dataset.themeOpt;
        this.applyTheme();
        saveSettings(this.settings);
        const label = { auto: '跟随系统', light: '浅色', dark: '深色' }[this.settings.theme];
        this.showToast('外观：' + label);
      });
    }
    // 处于"自动"时，系统深浅模式变化需实时响应
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => {
        if ((this.settings.theme || 'auto') === 'auto') this.applyTheme();
      };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
  }

  /* ---------------- 物理键盘（桌面调试/备用，车机触屏同样可用） ---------------- */

  _bindPhysicalKeyboard() {
    const MAP = 'zsxdcvgbhnjm,l.;/q2w3er5t6y7ui9o0p';
    window.addEventListener('keydown', (e) => {
      if (e.repeat || e.metaKey || e.ctrlKey) return;
      const idx = MAP.indexOf(e.key.toLowerCase());
      if (idx < 0) return;
      const midi = KEY_START_MIDI + 12 * 2 + idx;   // 从 C4 起
      if (midi > KEY_END_MIDI) return;
      if (this.physicalKeys.has(midi)) return;
      this.physicalKeys.add(midi);
      this.keyboard.lightKey(midi, true);
      this.play(midi, 0.8);
      e.preventDefault();
    });
    window.addEventListener('keyup', (e) => {
      const idx = MAP.indexOf(e.key.toLowerCase());
      if (idx < 0) return;
      const midi = KEY_START_MIDI + 12 * 2 + idx;
      if (!this.physicalKeys.has(midi)) return;
      this.physicalKeys.delete(midi);
      this.keyboard.lightKey(midi, false);
      this.engine.noteOff(this.mapMidi(midi));
    });
  }

  /* ---------------- 生命周期 / 车机系统适配 ---------------- */

  bindLifecycle() {
    // 页面隐藏：暂停声音与所有发声（车机切后台/熄屏由浏览器统一处理，
    // 这里保证本页自身不会残留长音）
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.engine.panic();
        this.engine.suspend();
        this.keyboard.releaseAll();
      } else {
        this.engine.resume();
      }
    });

    window.addEventListener('blur', () => {
      this.engine.panic();
      this.keyboard.releaseAll();
    });

    window.addEventListener('pagehide', () => {
      this.engine.panic();
      this.engine.suspend();
    });

    // 阻止页面整体滚动/回弹，保证琴键滑动不被打断（不拦截三指下滑手势）
    document.body.addEventListener('touchmove', (e) => {
      if (e.touches.length > 2) return;   // 多指手势交给系统
      e.preventDefault();
    }, { passive: false });
  }

  showToast(msg) {
    const t = this.dom.toast;
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => t.classList.remove('is-show'), 2200);
  }
}

const app = new App();
window.__liPiano = app;
app.start().catch((e) => {
  console.error(e);
  const el = document.getElementById('loading-text');
  if (el) el.textContent = '初始化失败：' + (e && e.message ? e.message : e);
});

// 首屏手势：车机浏览器需要一次用户手势才能出声。
// 提示文案已移除，首次触摸（含首次触键）即在捕获阶段解锁音频，不影响该次触键发声。
// 不再依赖 DOMContentLoaded：模块被延迟注入时该事件可能已经触发。
function unlockByGesture() {
  try { app.engine.unlock(); } catch (e) { console.warn(e); }
  // 采样没拉到（弱网 503 等）：每次触键顺带重试一次，成功后收起加载提示
  if (app.pendingInitRetry && app.engine) {
    app.pendingInitRetry = false;
    app.engine.init().then(() => {
      const l = document.getElementById('loading');
      if (l) l.classList.add('is-hidden');
    }).catch(() => { app.pendingInitRetry = true; });
  }
}
window.addEventListener('pointerdown', unlockByGesture, { capture: true });
window.addEventListener('touchstart', unlockByGesture, { capture: true, passive: true });