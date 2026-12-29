/**
 * 键盘模块：60 键（C2–B6，5 个八度）真实钢琴几何 + 多点触控
 *
 * 几何依据真实钢琴比例：
 *  - 白键宽 23.5mm、高 150mm
 *  - 黑键宽 13.7mm（≈0.583 白键宽）、高 95mm（≈0.633 白键高）
 *  - 黑键在每个 C-D-E 组与 F-G-A 组中的横向偏移按真实琴键排布
 * 采用百分比定位，随容器尺寸自适应，不写死像素。
 */

import { midiToName } from './audio.js';

export const KEY_START_MIDI = 36;   // C2
export const KEY_COUNT = 60;        // 5 个八度 -> C2..B6
export const KEY_END_MIDI = KEY_START_MIDI + KEY_COUNT - 1;

const BLACK_SEMIS = [1, 3, 6, 8, 10];
const WHITE_SEMIS = [0, 2, 4, 5, 7, 9, 11];
// 黑键中心相对"该八度首个白键左边缘"的绝对位置（单位=白键宽）。
// 真实钢琴（白键 23.5mm、黑键 13.7mm）上黑键落在相邻白键的分界处：
// C#=0.90、D#=1.90（两键相距 1 个白键宽，紧邻成组），
// F#=3.90、G#=4.90、A#=5.90（D# 到 F# 跨过 E 键形成 3+2 分组）。
const BLACK_POS = { 1: 0.90, 3: 1.90, 6: 3.90, 8: 4.90, 10: 5.90 };
// 黑键宽度 / 白键宽度 = 13.7 / 23.5
const BLACK_W_RATIO = 0.583;
// 黑键高度 / 白键高度 = 95 / 150
export const BLACK_H_RATIO = 0.633;

/** 计算 60 个键的布局信息 */
export function buildLayout() {
  const keys = [];
  const whiteTotal = KEY_COUNT / 12 * 7;   // 35 个白键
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

export class Keyboard {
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
   * 60 键铺满全宽时单个白键约 20mm 物理宽度，已接近真实钢琴的 23.5mm。
   *
   * 尺寸策略（宽度优先，键宽直接决定手感与物理尺寸感）：
   *   - 宽度铺满琴体，60 键一屏可见、无需横向拖动
   *   - 键长按真实钢琴的 6.4:1（150mm / 23.5mm）计算
   *   - 琴体里放不下时，按可用高度等比缩小宽度（键区居中）
   *   - 放得下的富余高度全部交给键床铭牌带，琴体下方不留空白木纹
   */
  layout() {
    const body = document.querySelector('.piano-body');
    const host = this.root;
    if (!body || !host) return;

    const WHITE_TOTAL = 35;    // 白键总数
    const REAL_RATIO = 6.4;    // 真实钢琴白键高/宽

    // 琴体内容区可用宽高（去掉内边距）
    const cs = getComputedStyle(body);
    const availW = body.clientWidth
      - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = body.clientHeight
      - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (availW <= 0 || availH <= 0) return;

    // 宽度优先：铺满可用宽度，键长按真实比例
    let w = availW;
    let h = (w / WHITE_TOTAL) * REAL_RATIO;

    // 键床铭牌带的"内容高度"：只按 logo 实际渲染高度算，
    // 不能用 scrollHeight（keybed 会被 flex 拉伸，导致反馈循环）。
    const bed = document.querySelector('.keybed');
    const logoEl = document.querySelector('.keybed__name');
    let bedContent = 0;
    if (bed && logoEl) {
      const logoH = logoEl.getBoundingClientRect().height;
      const padY = parseFloat(getComputedStyle(bed).paddingTop) || 0;
      bedContent = logoH + padY * 2;
    }

    if (h > availH - bedContent - 12) {
      // 高度不足：按可用高度等比缩小宽度，保持真实比例
      h = Math.max(120, availH - bedContent - 12);
      w = (h / REAL_RATIO) * WHITE_TOTAL;
    }

    // 键区容器占满琴体剩余高度，键区在其内部按真实比例定位
    host.style.height = (availH - bedContent - 12) + 'px';
    this.keysBox.style.width = w + 'px';
    this.keysBox.style.height = h + 'px';
    this.keysBox.style.left = (availW - w) / 2 + 'px';
    // 键区贴在容器底部，紧贴底座前沿，消除琴体下方空白
    this.keysBox.style.top = (availH - bedContent - 12 - h) + 'px';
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
