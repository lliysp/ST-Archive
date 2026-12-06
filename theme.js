// @ts-nocheck
/* ============================================================
 * ST-档案馆 · 外观配色（theme.js）
 *
 * 三块可调：强调色（暗红那套）/ 纸色 / 墨色。
 * 全部写进 :root 的 CSS 变量，style.css 与 index.js 里的样式
 * 都用 var(--sa-*, 原色) 取值，所以换色即时生效、且解耦。
 *
 * 由 index.js 顶部静态 import：保证在任何界面渲染之前写好变量，
 * 不会出现「先红一下再变绿」的闪烁。
 * ============================================================ */

import { openColorPicker } from './color-picker.js';
import { startMobileSelect, stopMobileSelect } from './mobile-select.js';

const THEME_KEY = 'st_archive_theme';

// 默认值 = 插件原本写死的颜色，一像素都不变
const DEFAULT_THEME = Object.freeze({
    accent: '#a45050',
    paper: '#FDFBF7',
    ink: '#4A4A4A',
    deep: '#8b3a3a',
    bright: '#b24747',
    paperDeep: '#F8F2E9',
    inkStrong: '#333333',
});

const THEME_PRESETS = [
    { name: '暗红', accent: '#a45050', paper: '#FDFBF7', ink: '#4A4A4A' },
    { name: '松绿', accent: '#4E7A5E', paper: '#F7F9F5', ink: '#33453A' },
    { name: '藏青', accent: '#3F5C7A', paper: '#F6F8FA', ink: '#2F3D4A' },
    { name: '墨紫', accent: '#6B4A72', paper: '#F8F5F9', ink: '#413145' },
    { name: '茶褐', accent: '#8A6A45', paper: '#FAF6EF', ink: '#443A2E' },
    { name: '素灰', accent: '#6E6E6E', paper: '#F7F7F6', ink: '#383838' },
];

// ============================================================
// 颜色小工具
// ============================================================

function normalizeHex(value) {
    const raw = String(value || '').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(raw)) {
        return `#${raw.split('').map(ch => ch + ch).join('').toLowerCase()}`;
    }
    if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toLowerCase()}`;
    return '';
}

function hexToRgb(hex) {
    const raw = normalizeHex(hex) || DEFAULT_THEME.accent;
    const value = raw.slice(1);
    return {
        r: parseInt(value.slice(0, 2), 16),
        g: parseInt(value.slice(2, 4), 16),
        b: parseInt(value.slice(4, 6), 16),
    };
}

function rgbTriplet(hex) {
    const { r, g, b } = hexToRgb(hex);
    return `${r}, ${g}, ${b}`;
}

function mixHex(from, to, ratio) {
    const a = hexToRgb(from);
    const b = hexToRgb(to);
    const t = Math.min(1, Math.max(0, ratio));
    const channel = (x, y) => Math.round(x + (y - x) * t).toString(16).padStart(2, '0');
    return `#${channel(a.r, b.r)}${channel(a.g, b.g)}${channel(a.b, b.b)}`;
}

function relativeLuminance(hex) {
    const { r, g, b } = hexToRgb(hex);
    const channel = (value) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(foreground, background) {
    const l1 = relativeLuminance(foreground);
    const l2 = relativeLuminance(background);
    const light = Math.max(l1, l2);
    const dark = Math.min(l1, l2);
    return (light + 0.05) / (dark + 0.05);
}

// ============================================================
// 读写与派生
// ============================================================

function getThemeContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() || null;
    } catch (error) {
        console.warn('[ST-档案馆·外观] 读取酒馆上下文失败', error);
        return null;
    }
}

function readTheme() {
    const ctx = getThemeContext();
    const raw = ctx?.extensionSettings?.[THEME_KEY];
    const accent = normalizeHex(raw?.accent) || DEFAULT_THEME.accent;
    const paper = normalizeHex(raw?.paper) || DEFAULT_THEME.paper;
    const ink = normalizeHex(raw?.ink) || DEFAULT_THEME.ink;
    // 两个自绘手柄的颜色：留空 = 跟随强调色（改了强调色手柄自动跟着变）
    const selStart = normalizeHex(raw?.selStart) || '';
    const selEnd = normalizeHex(raw?.selEnd) || '';
    return { accent, paper, ink, selStart, selEnd };
}

/** 把手柄色里"留空跟随强调色"的规则落成实际颜色。 */
function resolveTheme(theme) {
    const accent = normalizeHex(theme?.accent) || DEFAULT_THEME.accent;
    return {
        accent,
        paper: normalizeHex(theme?.paper) || DEFAULT_THEME.paper,
        ink: normalizeHex(theme?.ink) || DEFAULT_THEME.ink,
        selStart: normalizeHex(theme?.selStart) || accent,
        selEnd: normalizeHex(theme?.selEnd) || accent,
    };
}

function saveTheme(theme) {
    const ctx = getThemeContext();
    if (!ctx?.extensionSettings) return;
    ctx.extensionSettings[THEME_KEY] = { ...theme };
    try {
        ctx.saveSettingsDebounced?.();
    } catch (error) {
        console.warn('[ST-档案馆·外观] 保存配色失败', error);
    }
}

// ============================================================
// 功能开关（首页 / 剧情索引 / 书签收藏 / 手机自绘手柄 / 楼层改字）
// ------------------------------------------------------------
// 配置写在 extension_settings["ST-Archive"]：
//   { homeEnabled: true, plotIndexEnabled: true, bookmarkEnabled: true,
//     mobileSelectionEnabled: true, floorReplaceEnabled: true }
// 老用户的配置里没有这些字段（或值非法）时一律按 true 处理，
// 保证升级后默认体验与之前完全一致。
// ============================================================

const FEATURE_KEY = 'ST-Archive';

const FEATURE_DEFAULTS = Object.freeze({
    homeEnabled: true,
    plotIndexEnabled: true,
    bookmarkEnabled: true,
    mobileSelectionEnabled: true,
    floorReplaceEnabled: true,
});

const FEATURE_KEYS = Object.keys(FEATURE_DEFAULTS);

const featureListeners = new Set();
let featurePanelSync = null;

function readFeatureStore() {
    const ctx = getThemeContext();
    const raw = ctx?.extensionSettings?.[FEATURE_KEY];
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

export function readFeatureSettings() {
    const settings = { ...FEATURE_DEFAULTS };
    const raw = readFeatureStore();
    if (!raw) return settings;

    FEATURE_KEYS.forEach(key => {
        // 只认真正的布尔值；缺失 / null / 字符串等一律回落到默认 true
        if (typeof raw[key] === 'boolean') settings[key] = raw[key];
    });
    return settings;
}

export function saveFeatureSettings(patch) {
    const next = readFeatureSettings();
    if (patch && typeof patch === 'object') {
        FEATURE_KEYS.forEach(key => {
            if (typeof patch[key] === 'boolean') next[key] = patch[key];
        });
    }

    const ctx = getThemeContext();
    if (ctx?.extensionSettings) {
        // 保留同一命名空间下的其它字段，避免覆盖未来版本写入的配置
        const stored = { ...(readFeatureStore() || {}) };
        FEATURE_KEYS.forEach(key => {
            stored[key] = next[key];
        });
        ctx.extensionSettings[FEATURE_KEY] = stored;
        try {
            ctx.saveSettingsDebounced?.();
        } catch (error) {
            console.warn('[ST-档案馆·功能] 保存功能开关失败', error);
        }
    }

    featureListeners.forEach(listener => {
        try {
            listener({ ...next });
        } catch (error) {
            console.warn('[ST-档案馆·功能] 应用功能开关失败', error);
        }
    });

    if (typeof featurePanelSync === 'function') featurePanelSync();

    return next;
}

export function onFeatureSettingsChange(listener) {
    if (typeof listener !== 'function') return () => {};
    featureListeners.add(listener);
    return () => featureListeners.delete(listener);
}

/**
 * 由三个主色派生出全部色阶。
 * 三个主色都等于默认值时，直接返回插件原本的写死色，保证零视觉变化。
 */
function deriveTheme(theme) {
    const accent = normalizeHex(theme.accent) || DEFAULT_THEME.accent;
    const paper = normalizeHex(theme.paper) || DEFAULT_THEME.paper;
    const ink = normalizeHex(theme.ink) || DEFAULT_THEME.ink;
    const isDefault = accent === DEFAULT_THEME.accent
        && paper === DEFAULT_THEME.paper
        && ink === DEFAULT_THEME.ink;

    return {
        accent,
        paper,
        ink,
        selStart: normalizeHex(theme.selStart) || accent,
        selEnd: normalizeHex(theme.selEnd) || accent,
        deep: isDefault ? DEFAULT_THEME.deep : mixHex(accent, '#000000', 0.15),
        bright: isDefault ? DEFAULT_THEME.bright : mixHex(accent, '#ffffff', 0.12),
        paperDeep: isDefault ? DEFAULT_THEME.paperDeep : mixHex(paper, ink, 0.045),
        inkStrong: isDefault ? DEFAULT_THEME.inkStrong : mixHex(ink, '#000000', 0.2),
    };
}

function applyTheme(theme) {
    const derived = deriveTheme(theme);
    const root = document.documentElement;
    if (!root) return derived;

    const set = (name, value) => root.style.setProperty(name, value);
    set('--sa-accent', derived.accent);
    set('--sa-accent-rgb', rgbTriplet(derived.accent));
    set('--sa-accent-deep', derived.deep);
    set('--sa-accent-bright', derived.bright);
    set('--sa-paper', derived.paper);
    set('--sa-paper-deep', derived.paperDeep);
    set('--sa-ink', derived.ink);
    set('--sa-ink-rgb', rgbTriplet(derived.ink));
    set('--sa-ink-strong', derived.inkStrong);
    // 两个自绘手柄的颜色（手机划线时那两个圆点）
    set('--sa-msel-start', derived.selStart);
    set('--sa-msel-start-rgb', rgbTriplet(derived.selStart));
    set('--sa-msel-end', derived.selEnd);
    set('--sa-msel-end-rgb', rgbTriplet(derived.selEnd));

    return derived;
}

/**
 * 纸色 / 墨色的生效范围（重要）：
 * 只作用于「导出」——导出浮层与导出卡片。
 * 拾遗面板、详情弹窗、首页档案馆刻意做成半透明 + 跟随酒馆主题，
 * 这里不接管、不覆盖，避免破坏原设计的通透感。
 */

// ============================================================
// 设置面板
// ============================================================

const SETTINGS_HOST_IDS = ['extensions_settings2', 'extensions_settings'];
let settingsAttempts = 0;

function settingsStyle() {
    if (document.getElementById('sa-theme-style')) return;
    const style = document.createElement('style');
    style.id = 'sa-theme-style';
    style.textContent = `
        /* 配色：正方形色卡，一行两个 */
        #sa-theme-settings .sa-theme-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 10px 12px;
            margin: 8px 0 4px;
        }
        #sa-theme-settings .sa-theme-item {
            display: flex; align-items: center; gap: 8px; min-width: 0;
        }
        #sa-theme-settings .sa-theme-swatch {
            flex: 0 0 auto;
            position: relative;
            width: 30px; height: 30px; padding: 0;
            border-radius: 7px;
            border: 1px solid rgba(0, 0, 0, .18);
            box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .35);
            cursor: pointer;
            background: #a45050;
            transition: transform .15s;
        }
        /* 视觉 30px、可点区域 42px：手机上不至于点空 */
        #sa-theme-settings .sa-theme-swatch::after {
            content: '';
            position: absolute;
            inset: -6px;
        }
        #sa-theme-settings .sa-theme-swatch:hover { transform: scale(1.06); }
        #sa-theme-settings .sa-theme-meta {
            display: flex; flex-direction: column; gap: 2px;
            min-width: 0; line-height: 1.25;
        }
        #sa-theme-settings .sa-theme-name {
            font-size: 12px; opacity: .85; white-space: nowrap;
        }
        #sa-theme-settings .sa-theme-hex {
            font-family: 'Courier New', Courier, monospace;
            font-size: 10px; opacity: .5; letter-spacing: .3px;
            white-space: nowrap;
        }
        #sa-theme-settings .sa-theme-presets {
            display: flex; flex-wrap: wrap; gap: 7px; margin: 10px 0 8px;
        }
        #sa-theme-settings .sa-theme-preset {
            width: 26px; height: 26px; padding: 0; border-radius: 50%;
            border: 1px solid rgba(128, 128, 128, .35);
            cursor: pointer; box-shadow: none;
        }
        #sa-theme-settings .sa-theme-preset:hover {
            transform: scale(1.12);
            border-color: var(--sa-accent, #a45050);
        }
        /* 恢复默认：跟色卡同尺寸的圆形图标按钮 */
        #sa-theme-settings .sa-theme-reset {
            width: 26px; height: 26px; padding: 0;
            display: inline-flex; align-items: center; justify-content: center;
            border-radius: 50%; cursor: pointer; box-shadow: none;
            border: 1px dashed rgba(var(--sa-ink-rgb, 74, 74, 74), 0.45);
            background: transparent;
            color: rgba(var(--sa-ink-rgb, 74, 74, 74), 0.75);
            transition: color 0.2s, border-color 0.2s, transform 0.2s;
        }
        #sa-theme-settings .sa-theme-reset:hover {
            color: var(--sa-accent, #a45050);
            border-color: var(--sa-accent, #a45050);
            transform: rotate(-30deg);
        }
        #sa-theme-settings .sa-theme-reset svg { display: block; pointer-events: none; }
        #sa-theme-settings .sa-theme-preview {
            display: flex; align-items: center; gap: 8px;
            margin: 10px 0 6px; padding: 9px 11px;
            border: 1px solid var(--sa-accent, #a45050);
            border-left-width: 3px;
            border-radius: 6px;
            background: var(--sa-paper, #FDFBF7);
            color: var(--sa-ink, #4A4A4A);
            font-family: 'Noto Serif SC', 'Songti SC', serif;
            font-size: 12px; letter-spacing: 1px;
        }
        #sa-theme-settings .sa-theme-preview em {
            margin-left: auto; font-style: normal; font-size: 10px;
            color: var(--sa-accent, #a45050);
            font-family: 'Courier New', Courier, monospace;
        }
        #sa-theme-settings .sa-theme-warn {
            margin: 6px 0 0; font-size: 11px; line-height: 1.6;
            color: #c0392b;
        }
        #sa-theme-settings .sa-theme-hint {
            margin: 8px 0 0; font-size: 11px; line-height: 1.6;
            opacity: .55;
        }
        #sa-theme-settings .sa-theme-footer {
            display: flex; align-items: center; gap: 8px; margin-top: 10px;
        }
        /* 功能开关：并进同一个外观抽屉，紧跟在配色设置后面 */
        #sa-theme-settings .sa-feature-sep {
            margin: 13px 0 11px;
            border-top: 1px dashed rgba(var(--sa-ink-rgb, 74, 74, 74), 0.25);
        }
        #sa-theme-settings .sa-feature-title {
            margin: 0 0 6px; font-size: 12px; letter-spacing: 1px; opacity: .7;
        }
        #sa-theme-settings .sa-feature-row {
            display: flex; align-items: center; gap: 8px;
            margin: 7px 0; font-size: 13px; cursor: pointer;
        }
        #sa-theme-settings .sa-feature-row input[type="checkbox"] {
            flex: 0 0 auto; width: 15px; height: 15px; margin: 0;
            cursor: pointer; accent-color: var(--sa-accent, #a45050);
        }
        #sa-theme-settings .sa-feature-name { min-width: 34px; opacity: .85; }
        #sa-theme-settings .sa-feature-desc { font-size: 11px; opacity: .5; }
    `;
    document.head.appendChild(style);
}

function buildSettingsPanel() {
    if (document.getElementById('sa-theme-settings')) return;

    const host = SETTINGS_HOST_IDS
        .map(id => document.getElementById(id))
        .find(Boolean);

    if (!host) {
        if (settingsAttempts++ < 40) setTimeout(buildSettingsPanel, 500);
        return;
    }

    settingsStyle();

    const wrap = document.createElement('div');
    wrap.id = 'sa-theme-settings';
    wrap.className = 'sa-theme-settings';
    wrap.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST-档案馆</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="sa-theme-grid">
                    <div class="sa-theme-item">
                        <button type="button" class="sa-theme-swatch" data-slot="accent" data-label="强调色" aria-label="强调色"></button>
                        <div class="sa-theme-meta">
                            <span class="sa-theme-name">强调色</span>
                            <span class="sa-theme-hex" data-hex="accent"></span>
                        </div>
                    </div>
                    <div class="sa-theme-item">
                        <button type="button" class="sa-theme-swatch" data-slot="paper" data-label="纸色" aria-label="纸色"></button>
                        <div class="sa-theme-meta">
                            <span class="sa-theme-name">纸色</span>
                            <span class="sa-theme-hex" data-hex="paper"></span>
                        </div>
                    </div>
                    <div class="sa-theme-item">
                        <button type="button" class="sa-theme-swatch" data-slot="ink" data-label="墨色" aria-label="墨色"></button>
                        <div class="sa-theme-meta">
                            <span class="sa-theme-name">墨色</span>
                            <span class="sa-theme-hex" data-hex="ink"></span>
                        </div>
                    </div>
                    <div class="sa-theme-item">
                        <button type="button" class="sa-theme-swatch" data-slot="selStart" data-label="起点手柄" aria-label="起点手柄"></button>
                        <div class="sa-theme-meta">
                            <span class="sa-theme-name">起点手柄</span>
                            <span class="sa-theme-hex" data-hex="selStart"></span>
                        </div>
                    </div>
                    <div class="sa-theme-item">
                        <button type="button" class="sa-theme-swatch" data-slot="selEnd" data-label="终点手柄" aria-label="终点手柄"></button>
                        <div class="sa-theme-meta">
                            <span class="sa-theme-name">终点手柄</span>
                            <span class="sa-theme-hex" data-hex="selEnd"></span>
                        </div>
                    </div>
                </div>
                <div class="sa-theme-presets"></div>
                <div class="sa-theme-preview">
                    <span>拾遗 · 档案馆</span>
                    <em>CONFIDENTIAL</em>
                </div>
                <div class="sa-theme-warn" hidden></div>
                <p class="sa-theme-hint">强调色作用于所有暗红元素；纸色 / 墨色只作用于导出浮层与导出卡片 —— 拾遗面板、详情弹窗这些半透明的底保持跟随酒馆主题，不受影响。起点 / 终点手柄是手机划线时选段两端那两个圆点，默认跟随强调色。</p>
                <div class="sa-feature-sep"></div>
                <div class="sa-feature-title">功能开关</div>
                <label class="sa-feature-row">
                    <input type="checkbox" data-feature="homeEnabled">
                    <span class="sa-feature-name">首页</span>
                    <span class="sa-feature-desc">接管最近聊天列表</span>
                </label>
                <label class="sa-feature-row">
                    <input type="checkbox" data-feature="plotIndexEnabled">
                    <span class="sa-feature-name">索引</span>
                    <span class="sa-feature-desc">魔杖菜单 · 剧情索引</span>
                </label>
                <label class="sa-feature-row">
                    <input type="checkbox" data-feature="bookmarkEnabled">
                    <span class="sa-feature-name">书签</span>
                    <span class="sa-feature-desc">拾遗 · 收藏 · 导出</span>
                </label>
                <label class="sa-feature-row">
                    <input type="checkbox" data-feature="mobileSelectionEnabled">
                    <span class="sa-feature-name">划词</span>
                    <span class="sa-feature-desc">手机自绘选区手柄</span>
                </label>
                <label class="sa-feature-row">
                    <input type="checkbox" data-feature="floorReplaceEnabled">
                    <span class="sa-feature-name">改字</span>
                    <span class="sa-feature-desc">点击楼层号替换本层文字（需开启「显示消息 ID」）</span>
                </label>
                <p class="sa-theme-hint">关闭后立即生效；已有书签不会删除，重新开启后自动恢复。</p>
            </div>
        </div>
    `;
    host.appendChild(wrap);

    const swatches = {};
    wrap.querySelectorAll('.sa-theme-swatch').forEach(button => {
        const slot = button.dataset.slot;
        swatches[slot] = button;
        button.addEventListener('click', () => {
            openColorPicker({
                title: `${button.dataset.label || slot}`,
                value: resolveTheme(readTheme())[slot],
                onConfirm: (hex) => {
                    const theme = readTheme();
                    theme[slot] = hex;
                    applyTheme(theme);
                    saveTheme(theme);
                    syncPanel();
                },
            });
        });
    });

    const presetBox = wrap.querySelector('.sa-theme-presets');
    THEME_PRESETS.forEach(preset => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sa-theme-preset';
        button.title = preset.name;
        button.setAttribute('aria-label', preset.name);
        button.style.background = `linear-gradient(135deg, ${preset.accent} 0 50%, ${preset.paper} 50% 100%)`;
        button.addEventListener('click', () => {
            const next = { accent: preset.accent, paper: preset.paper, ink: preset.ink };
            applyTheme(next);
            saveTheme(next);
            syncPanel();
        });
        presetBox.appendChild(button);
    });

    // 恢复默认：圆形图标按钮，跟在色卡后面
    const resetButton = document.createElement('button');
    resetButton.type = 'button';
    resetButton.className = 'sa-theme-reset';
    resetButton.title = '恢复默认配色';
    resetButton.setAttribute('aria-label', '恢复默认配色');
    resetButton.innerHTML = `
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.2 12a8.8 8.8 0 1 0 2.9-6.5" />
            <path d="M3 4.2v4.6h4.6" />
        </svg>`;
    presetBox.appendChild(resetButton);

    resetButton.addEventListener('click', () => {
        const next = { ...DEFAULT_THEME };
        applyTheme(next);
        saveTheme({ accent: next.accent, paper: next.paper, ink: next.ink });
        syncPanel();
    });

    function syncPanel() {
        const theme = resolveTheme(readTheme());
        Object.entries(swatches).forEach(([slot, button]) => {
            button.style.background = theme[slot];
        });
        wrap.querySelectorAll('[data-hex]').forEach(label => {
            label.textContent = theme[label.dataset.hex].toUpperCase();
        });

        const ratio = contrastRatio(theme.ink, theme.paper);
        const warn = wrap.querySelector('.sa-theme-warn');
        if (ratio < 3) {
            warn.hidden = false;
            warn.textContent = `墨色与纸色对比度只有 ${ratio.toFixed(1)}:1，字会看不清，建议把墨色调更亮或纸色调更暗。`;
        } else {
            warn.hidden = true;
            warn.textContent = '';
        }
    }

    syncPanel();

    // ---- 功能开关（与外观共用同一个抽屉）----
    const featureInputs = Array.from(wrap.querySelectorAll('input[data-feature]'));

    const syncFeatures = () => {
        const settings = readFeatureSettings();
        featureInputs.forEach(input => {
            const enabled = settings[input.dataset.feature] !== false;
            if (input.checked !== enabled) input.checked = enabled;
        });
    };

    featureInputs.forEach(input => {
        input.addEventListener('change', () => {
            saveFeatureSettings({ [input.dataset.feature]: input.checked });
        });
    });

    featurePanelSync = syncFeatures;
    syncFeatures();
}

// ============================================================
// 启动
// ============================================================

// 先落变量：这一步必须早于 index.js 建界面
applyTheme(readTheme());

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildSettingsPanel, { once: true });
} else {
    buildSettingsPanel();
}

// ============================================================
// 手机自绘选区手柄：跟着功能开关挂载 / 卸载
// ------------------------------------------------------------
// 只有「书签」和「划词」两个开关都开着才接管；具体能不能接管由
// mobile-select.js 自己判断（粗指针 + CSS Highlight API），这里不重复。
// ============================================================

let mobileSelectWanted = false;

function syncMobileSelection() {
    const settings = readFeatureSettings();
    const want = settings.mobileSelectionEnabled !== false && settings.bookmarkEnabled !== false;
    if (want === mobileSelectWanted) return;
    mobileSelectWanted = want;
    try {
        if (want) startMobileSelect();
        else stopMobileSelect();
    } catch (error) {
        console.warn('[ST-档案馆·划词] 切换自绘手柄失败', error);
    }
}

onFeatureSettingsChange(syncMobileSelection);
// 首次挂载要等 DOM 就位（模块要往 body 挂圆点）
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncMobileSelection, { once: true });
} else {
    syncMobileSelection();
}

// 调试用
globalThis.STArchiveTheme = Object.freeze({
    DEFAULT_THEME,
    PRESETS: THEME_PRESETS,
    read: readTheme,
    apply: applyTheme,
    contrast: contrastRatio,
});

globalThis.STArchiveFeatures = Object.freeze({
    DEFAULTS: FEATURE_DEFAULTS,
    read: readFeatureSettings,
    save: saveFeatureSettings,
    onChange: onFeatureSettingsChange,
});
