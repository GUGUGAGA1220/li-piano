/**
 * Li Piano 主控
 * 车机适配要点：横屏优先、纯触屏可玩、跟随系统深浅模式、页面隐藏暂停声音、
 * 设置本地持久化、整页音频由 <audio> 媒体元素承载。
 */

import { PianoEngine, PEDAL, midiToName } from './audio.js';
import { Keyboard, KEY_START_MIDI, KEY_COUNT, KEY_END_MIDI } from './keyboard.js';

const STORE_KEY = 'li-piano-settings-v1';

const DEFAULT_SETTINGS = {
  pedal: PEDAL.NONE,
  volume: 0.85,
  showLabels: true,
  octave: 0,          // 移调八度
  theme: 'auto',      // auto | light | dark
  // 创作者信息：默认写死在代码里，保证任何评审打开网址都能看到作者身份；
  // 用户在设置页里的临时修改只保存在本机 localStorage，不影响线上默认值。
  creatorName: 'David与Livis',
  creatorNote: '为理想车机打造的 60 键真实钢琴',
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
    if (!merged.creatorName) merged.creatorName = DEFAULT_SETTINGS.creatorName;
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
      octaveDown: document.getElementById('octave-down'),
      octaveUp: document.getElementById('octave-up'),
      octaveLabel: document.getElementById('octave-label'),
      currentNote: document.getElementById('current-note'),
      fullscreen: document.getElementById('fullscreen-btn'),
      settingsBtn: document.getElementById('settings-btn'),
      settings: document.getElementById('settings'),
      settingsClose: document.getElementById('settings-close'),
      settingsCloseBtn: document.getElementById('settings-close-btn'),
      settingsReset: document.getElementById('settings-reset'),
      settingsSaved: document.getElementById('settings-saved'),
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

    await this.engine.init();
    this.dom.loading.classList.add('is-hidden');
    this.dom.app.classList.add('is-ready');
    this.showToast('钢琴音色已就绪，开始弹奏吧');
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

    // 移调
    this.dom.octaveDown.addEventListener('click', () => this.shiftOctave(-1));
    this.dom.octaveUp.addEventListener('click', () => this.shiftOctave(1));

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

    // 触屏上双击缩放会打断演奏，禁用
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    let lastTouch = 0;
    document.addEventListener('touchend', (e) => {
      const now = Date.now();
      if (now - lastTouch < 300) e.preventDefault();
      lastTouch = now;
    }, { passive: false });
  }

  shiftOctave(delta) {
    const next = this.settings.octave + delta;
    if (next < -2 || next > 2) {
      this.showToast('移调范围为 -2 ~ +2 个八度');
      return;
    }
    this.settings.octave = next;
    this.octaveShift = next * 12;
    this.applySettings();
    saveSettings(this.settings);
  }

  applySettings() {
    this.engine.setPedal(this.settings.pedal);
    this.engine.setVolume(this.settings.volume);
    this.applyPedalUI();
    this.dom.volume.value = String(this.settings.volume);
    this.dom.labelsToggle.classList.toggle('is-on', this.settings.showLabels);
    this.dom.labelsToggle.setAttribute('aria-pressed', String(this.settings.showLabels));
    this.dom.keyboard.classList.toggle('hide-labels', !this.settings.showLabels);
    const oct = this.settings.octave;
    this.dom.octaveLabel.textContent = oct === 0 ? '原调' : (oct > 0 ? '+' + oct + '八度' : oct + '八度');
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

    // 昵称与介绍：输入即存，刷新后保留
    const onField = () => {
      this.settings.creatorName = d.creatorName.value.trim();
      this.settings.creatorNote = d.creatorNote.value.trim();
      saveSettings(this.settings);
      this.showSettingsSaved();
    };
    d.creatorName.addEventListener('input', onField);
    d.creatorNote.addEventListener('input', onField);
    d.creatorName.addEventListener('blur', onField);
    d.creatorNote.addEventListener('blur', onField);

    d.settingsReset.addEventListener('click', () => {
      this.settings = { ...DEFAULT_SETTINGS };
      saveSettings(this.settings);
      this.applySettings();
      this.applyTheme();
      this.fillSettingsFields();
      this.showToast('已恢复默认设置');
    });

    // Esc 关闭
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !d.settings.hidden) this.closeSettings();
    });
  }

  fillSettingsFields() {
    this.dom.creatorName.value = this.settings.creatorName || '';
    this.dom.creatorNote.value = this.settings.creatorNote || '';
    // 同步作品信息区的署名展示
    if (this.dom.authorName) this.dom.authorName.textContent = this.settings.creatorName || '—';
    if (this.dom.authorNote) this.dom.authorNote.textContent = this.settings.creatorNote || '—';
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

  showSettingsSaved() {
    const el = this.dom.settingsSaved;
    el.textContent = '已保存';
    el.classList.add('is-on');
    clearTimeout(this._savedTimer);
    this._savedTimer = setTimeout(() => el.classList.remove('is-on'), 1600);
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

// 首屏遮罩：车机浏览器需要一次用户手势才能出声
window.addEventListener('DOMContentLoaded', () => {
  const gate = document.getElementById('start-gate');
  if (!gate) return;
  const dismiss = () => {
    gate.classList.add('is-hidden');
    app.engine.unlock();
    window.removeEventListener('pointerdown', dismiss);
  };
  window.addEventListener('pointerdown', dismiss, { once: false });
});
