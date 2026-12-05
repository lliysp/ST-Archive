// @ts-nocheck
/* ============================================================
 * ST-档案馆 · 划线模式自绘选区手柄（mobile-select.js）
 *
 * 独立模块：不 import index.js / theme.js 里的任何东西，也不碰收藏数据。
 * 由 theme.js 的功能开关驱动 start() / stop()。
 *
 * 解决什么：
 *   Blink（Android Chrome/Edge）在「选区一端滚出滚动容器、再拖另一端」时，
 *   会在 touchstart 把出屏端重新解析成元素节点甚至文档起点，选区暴涨到
 *   十几万字符。根因是原生选择手柄，CSS 修不掉。
 *
 * 做法（基于 v15 真机验证方案）：
 *   1. 选区两端画自绘圆点（accent 色，空心=起点 / 实心=终点），
 *      按下后 preventDefault 接管；
 *   2. 固定端锁在 JS 的 {node, offset} 里，每次移动只用 caretRangeFromPoint
 *      + 水平探针 + 元素兜底 + Selection.modify 行兜底求新端点；
 *   3. 拖动期间把原生选区收起（removeAllRanges），视觉高亮改由
 *      CSS.highlights 自绘 —— 拖动期间不存在「两个手柄互相抢控制权」；
 *   4. 松手时把我们的 Range 交还给原生选区，收藏按钮 / 复制 / 其它
 *      getSelection() 消费者行为完全不变。
 *
 * 实测边界（Edge 158 / Chromium，2026-12-05，_dev/msel-probe.html 与 msel-test.html）：
 *   · Web 平台没有任何「隐藏手柄」接口：Selection.setIsHandleVisible 为
 *     undefined。所以「原生选区还在、但手柄不显示」做不到。
 *   · 唯一确定有效的杠杆是让原生选区为空：实测 removeAllRanges() 之后
 *     rangeCount=0，而 CSS.highlights 里注册的高亮仍然照常绘制。
 *   · 原生手柄是 Android 浏览器进程的 UI，不属于 DOM。本机是 Win32/Aura，
 *     没有安卓那套手柄，因此「手指落在手柄上会不会把触摸派发给页面」
 *     这一点无法在本机验证；但即便能派发，preventDefault 也撤销不掉
 *     已经画出来的手柄。可靠做法只有「拖动期间先让原生选区消失」。
 *   · 两次拖动之间原生选区是存在的（收藏按钮/复制依赖它），
 *     因此那段时间原生手柄仍会出现，会和自绘圆点同时在场。
 *   · Selection.toString() 与 Range.toString() 长度不等价（前者带块分隔符，
 *     实测 5012 vs 4972，端点完全一致）。所以一致性只按端点判断，
 *     绝不拿字符串长度做比较。
 *   · 不支持 CSS Highlight API 的浏览器上本模块直接不启用，
 *     行为退回现状（不接管、不新增 UI）。
 * ============================================================ */

const HL_NAME = 'sa-mobile-selection';
const STYLE_ID = 'sa-msel-style';
const DOT_START_ID = 'sa-msel-dot-start';
const DOT_END_ID = 'sa-msel-dot-end';

const DOT_SIZE = 18;
const HIT_RADIUS = 48;   // 手指落点距离圆点多少像素内算抓住手柄
const DRAG_START_SLOP = 10;  // 从手柄上移动超过这么多像素才算“真的要拖”，否则按轻点处理
const EDGE_BAND = 48;    // 贴近聊天区上下边缘多少像素触发自动滚动
const EDGE_DELAY = 200;  // 停留在边缘多久后开始自动滚动
const LINE_STEP = 24;    // 每移动多少像素顶一行
const LINE_MAX = 3;      // 单次最多顶几行
const LOG_LIMIT = 400;

const CHAT_IGNORE = [
    '#quote-selection-btn',
    '#quote-fab',
    '#quote-overlay',
    '#quote-panel',
    '#quote-detail-overlay',
    '.mes_buttons',
    '.mes_avatar',
    'input',
    'textarea',
    'select',
    '[contenteditable="true"]',
    '#send_form',
].join(', ');

let started = false;
let abort = null;
let styleEl = null;
let dotStart = null;
let dotEnd = null;
let dotPos = { start: null, end: null };

/** 当前划线范围：模块唯一的真相。拖动期间它不依赖原生选区。 */
let activeRange = null;
/** 自绘高亮实例（CSS Highlight API），每次更新 clear + add 同一个 Range。 */
let highlight = null;

let drag = null;
/** 手指按在手柄上、但还没移动够 —— 先不动它，等它证明自己是要拖。 */
let pending = null;
let fixedPt = null;
let lastPt = null;
let lastExt = null;
let stallY = null;
let raf = 0;
let moved = false;
let edgeSince = 0;
let scrolling = false;

let touchMoveAbort = null;
let chatScrollBound = null;
let log = [];

// ============================================================
// 小工具
// ============================================================

function now() {
    return (performance.now() / 1000).toFixed(2);
}

function note(message) {
    log.push(`${now()} ${message}`);
    if (log.length > LOG_LIMIT) log.shift();
}

function supportsOwnHighlight() {
    try {
        return typeof Highlight === 'function'
            && typeof CSS !== 'undefined'
            && !!CSS.highlights;
    } catch (error) {
        return false;
    }
}

function elOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
}

function mesTextOf(node) {
    const el = elOf(node);
    if (!el) return null;
    try {
        return el.closest('.mes_text');
    } catch (error) {
        return null;
    }
}

function isConnected(node) {
    return !!node && node.isConnected;
}

/** 选区内两端都落在同一个已连接的 .mes 正文里，才算我们要接管的目标。 */
function isChatTextNode(node) {
    if (!isConnected(node)) return false;
    const text = mesTextOf(node);
    if (!text) return false;
    const mes = text.closest('.mes');
    if (!mes || !mes.isConnected) return false;
    if (mes.closest('.template_element') || mes.closest('#message_template')) return false;
    try {
        if (elOf(node)?.closest(CHAT_IGNORE)) return false;
    } catch (error) {
        return false;
    }
    return true;
}

function firstTextNode(root) {
    if (!root) return null;
    if (root.nodeType === 3) return root.length ? root : null;
    if (root.nodeType !== 1) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    return walker.nextNode();
}

function lastTextNode(root) {
    if (!root) return null;
    if (root.nodeType === 3) return root.length ? root : null;
    if (root.nodeType !== 1) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let found = null;
    let next;
    while ((next = walker.nextNode())) found = next;
    return found;
}

/** a 在 b 之前（文档顺序）返回 true；异常时保守返回 true。 */
function isBefore(a, b) {
    try {
        const r1 = document.createRange();
        const r2 = document.createRange();
        r1.setStart(a.n, a.o);
        r2.setStart(b.n, b.o);
        return r1.compareBoundaryPoints(Range.START_TO_START, r2) <= 0;
    } catch (error) {
        return true;
    }
}

function samePoint(a, b) {
    return !!a && !!b && a.n === b.n && a.o === b.o;
}

// ============================================================
// 样式（只作用于本模块自己的两个圆点与自绘高亮）
// ============================================================

function ensureStyle() {
    if (styleEl && styleEl.isConnected) return;
    styleEl = document.getElementById(STYLE_ID);
    if (styleEl) return;

    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    // 注意：这里没有任何 user-select / pointer-events 作用于正文，
    // 只有我们自己那两个圆点是 pointer-events:none + user-select:none。
    styleEl.textContent = `
        ::highlight(${HL_NAME}) {
            background-color: rgba(var(--sa-accent-rgb, 164, 80, 80), 0.24);
            color: inherit;
        }
        .sa-msel-dot {
            position: fixed;
            box-sizing: border-box;
            width: ${DOT_SIZE}px;
            height: ${DOT_SIZE}px;
            margin: ${-DOT_SIZE / 2}px 0 0 ${-DOT_SIZE / 2}px;
            border-radius: 50%;
            z-index: 2147483000;
            pointer-events: none;
            user-select: none;
            -webkit-user-select: none;
            -webkit-tap-highlight-color: transparent;
            display: none;
        }
        /* 两端颜色可以在面板里单独调（起点手柄 / 终点手柄），
           没调过就跟随强调色 */
        .sa-msel-dot.sa-msel-start {
            border: 2px solid var(--sa-msel-start, var(--sa-accent, #a45050));
            background: rgba(var(--sa-msel-start-rgb, var(--sa-accent-rgb, 164, 80, 80)), 0.34);
            box-shadow: 0 0 0 3px rgba(var(--sa-msel-start-rgb, var(--sa-accent-rgb, 164, 80, 80)), 0.16);
        }
        .sa-msel-dot.sa-msel-end {
            border: 2px solid var(--sa-msel-end, var(--sa-accent, #a45050));
            background: var(--sa-msel-end, var(--sa-accent, #a45050));
            box-shadow: 0 0 0 3px rgba(var(--sa-msel-end-rgb, var(--sa-accent-rgb, 164, 80, 80)), 0.16);
        }
        body.sa-bookmark-off .sa-msel-dot { display: none !important; }
    `;
    document.head.appendChild(styleEl);
}

function createDot(id, sideClass) {
    let dot = document.getElementById(id);
    if (dot) return dot;
    dot = document.createElement('div');
    dot.id = id;
    dot.className = `sa-msel-dot ${sideClass}`;
    dot.setAttribute('aria-hidden', 'true');
    document.body.appendChild(dot);
    return dot;
}

// ============================================================
// 自绘高亮
// ============================================================

function paintHighlight() {
    if (!highlight) return;
    try {
        highlight.clear();
        if (activeRange && !activeRange.collapsed) highlight.add(activeRange);
    } catch (error) {
        // Range 已失效：放弃这一帧，等下一次 selectionchange 重新同步
    }
}

function clearHighlight() {
    try {
        highlight?.clear();
    } catch (error) { /* 忽略 */ }
}

// ============================================================
// 圆点定位
// ============================================================

/**
 * 圆点该不该显示。
 *
 * 只认两种"看不见"：
 *   · 出屏 —— elementFromPoint 返回 null，本来也画不出来；
 *   · 被我们自己的浮层（拾遗面板 / 详情弹窗 / 原生 dialog）明确盖住。
 *
 * 其它情况一律显示。早期版本要求"命中元素必须在 #chat 里"，太严：
 * 端点贴着聊天区边缘、或者长按后布局还没稳时就会误判成遮挡，
 * 于是圆点要等下一次事件才出现（表现就是延迟半秒到一秒）。
 */
const OCCLUDER_SELECTOR = '#quote-overlay, #quote-panel, #quote-detail-overlay, dialog[open]';

function isOccluded(x, y) {
    let hit = null;
    try {
        hit = document.elementFromPoint(x, y);
    } catch (error) {
        return false;               // 查不了就当没被挡
    }
    if (!hit) return true;          // 出屏
    try {
        return Boolean(hit.closest(OCCLUDER_SELECTOR));
    } catch (error) {
        return false;
    }
}

function place(dot, pos) {
    if (!dot) return;
    if (!pos || isOccluded(pos.x, pos.y)) {
        dot.style.display = 'none';
        return;
    }
    dot.style.left = `${Math.round(pos.x)}px`;
    dot.style.top = `${Math.round(pos.y)}px`;
    dot.style.display = 'block';
}

// ---- 算不出圆点时的补算（最多两次，只在失败时挂定时器） ----
const DOTS_RETRY_DELAYS = [150, 400];
let dotsRetryTimer = 0;
let dotsRetryStep = 0;

function anyDotVisible() {
    return (dotStart && dotStart.style.display !== 'none')
        || (dotEnd && dotEnd.style.display !== 'none');
}

function clearDotsRetry() {
    if (dotsRetryTimer) {
        clearTimeout(dotsRetryTimer);
        dotsRetryTimer = 0;
    }
    dotsRetryStep = 0;
}

function scheduleDotsRetry() {
    if (dotsRetryTimer) return;
    if (dotsRetryStep >= DOTS_RETRY_DELAYS.length) return;
    const delay = DOTS_RETRY_DELAYS[dotsRetryStep];
    dotsRetryTimer = setTimeout(() => {
        dotsRetryTimer = 0;
        dotsRetryStep += 1;
        if (!started || drag || !activeRange) return;
        updateDots();
        if (!anyDotVisible()) scheduleDotsRetry();
    }, delay);
}

function updateDots() {
    if (!started || !activeRange) {
        hideDots();
        return;
    }

    // 只取首尾两个 rect：不把整份 DOMRectList 物化成数组，
    // 跨几十层的大选区也就省下上百个对象的分配。
    let first = null;
    let last = null;
    try {
        const list = activeRange.getClientRects();
        for (let i = 0; i < list.length; i++) {
            const rect = list[i];
            if (!(rect.height > 0)) continue;
            if (!first) first = rect;
            last = rect;
        }
    } catch (error) {
        first = null;
        last = null;
    }

    if (!first || !last) {
        dotPos = { start: null, end: null };
        hideDots();
        // 选区刚建立时布局可能还没更新，过一会儿再算一次
        if (!drag) scheduleDotsRetry();
        return;
    }

    dotPos = {
        start: { x: first.left + 8, y: first.top + first.height / 2 },
        end: { x: last.right - 8, y: last.bottom - last.height / 2 },
    };

    place(dotStart, dotPos.start);
    place(dotEnd, dotPos.end);

    // 看不见的圆点必须退出命中判定：以前 place() 只是把 display 设成 none，
    // dotPos 还留着，于是"被遮挡/出屏"的圆点照样会在 48px 内吃掉点击。
    if (dotStart && dotStart.style.display === 'none') dotPos.start = null;
    if (dotEnd && dotEnd.style.display === 'none') dotPos.end = null;

    if (anyDotVisible()) clearDotsRetry();
    else if (!drag) scheduleDotsRetry();
}

function hideDots() {
    dotPos = { start: null, end: null };
    if (dotStart) dotStart.style.display = 'none';
    if (dotEnd) dotEnd.style.display = 'none';
}

// ============================================================
// 原生选区 <-> 我们的 Range
// ============================================================

function readNativeTarget() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!isChatTextNode(range.startContainer) || !isChatTextNode(range.endContainer)) return null;
    return range.cloneRange();
}

/**
 * 拖动期间收起原生选区。
 * 这是「让原生手柄消失」唯一可靠的杠杆：手柄依附于非空原生选区，
 * 选区一空，浏览器就把手柄撤掉了。preventDefault 做不到这件事。
 */
function suspendNativeSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return false;
    try {
        selection.removeAllRanges();
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * 松手时把当前 Range 交还原生选区，收藏按钮 / 复制等旧行为原样可用。
 * 只用端点交还，不拿字符串长度做判定 —— Chromium 里 Selection.toString()
 * 和 Range.toString() 对块边界的处理不同（前者会带换行），长度天然不等价。
 */
function restoreNativeSelection() {
    if (!activeRange || activeRange.collapsed) return;
    const selection = window.getSelection();
    if (!selection) return;
    try {
        selection.setBaseAndExtent(
            activeRange.startContainer, activeRange.startOffset,
            activeRange.endContainer, activeRange.endOffset,
        );
    } catch (error) {
        note(`交还原生选区失败 ${error.message}`);
    }
}

/**
 * 上一次同步到的选区长度，只用于在日志里发现"突然暴涨"——
 * 那是出屏端被内核重新解析（跳到最后/文档开头）的典型征兆。
 * 纯记录，不纠正、不打断任何操作。
 */
let lastSyncedLen = -1;

function syncFromNative() {
    if (drag) return;              // 拖动期间原生选区是（故意）空的，不能拿它同步
    const range = readNativeTarget();
    if (!range) {
        if (activeRange) {
            // 端点落到元素节点 / 聊天区外时这里读不到东西。留个痕，方便事后对日志。
            note(`选区失效 prev len=${activeRange.toString().length}`);
            activeRange = null;
            clearHighlight();
            hideDots();
        }
        lastSyncedLen = -1;
        return;
    }

    // 判断"选区变没变"只比端点（O(1)），不要为了一句日志去 toString() ——
    // 大选区下每次都会构造几 KB 的字符串，而滚动时这个函数是高频调用的。
    const prev = activeRange;
    const changed = !prev
        || prev.startContainer !== range.startContainer
        || prev.startOffset !== range.startOffset
        || prev.endContainer !== range.endContainer
        || prev.endOffset !== range.endOffset;

    activeRange = range;
    if (changed) {
        const len = range.toString().length;
        // 只在"手指正按在手柄上"时怀疑跳变：
        // 用户正常重新长按出一段更长的选区也会让长度变大，那种不该报。
        if (pending && lastSyncedLen >= 0 && len - lastSyncedLen > 200) {
            note(`疑似跳变 ${lastSyncedLen}->${len}（按住手柄时发生 → 内核抢先接管了手势）`);
        }
        lastSyncedLen = len;
        note(`同步原生 len=${len}`);
    }

    paintHighlight();
    updateDots();
}

// ============================================================
// 手指坐标 -> 文字位置（沿用 v15：直取 + 水平探针 + 元素兜底）
// ============================================================

function caretAt(x, y) {
    if (typeof document.caretRangeFromPoint !== 'function') return null;
    let caret = null;
    try {
        caret = document.caretRangeFromPoint(x, y);
    } catch (error) {
        return null;
    }
    if (!caret || !caret.startContainer) return null;
    // 落在我们自己的圆点上：当作没取到
    if (elOf(caret.startContainer)?.closest?.('.sa-msel-dot')) return null;
    return caret;
}

function textAt(x, y) {
    const caret = caretAt(x, y);
    if (!caret) return null;
    const node = caret.startContainer;
    if (!node) return null;
    if (node.nodeType === 3) return { n: node, o: caret.startOffset, src: 'text' };
    return null;
}

function pointFromXY(x, y) {
    const chat = document.getElementById('chat');
    const bounds = chat ? chat.getBoundingClientRect() : {
        left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight,
    };
    const xx = Math.min(Math.max(x, bounds.left + 2), bounds.right - 2);
    const yy = Math.min(Math.max(y, bounds.top + 2), bounds.bottom - 2);

    const direct = textAt(xx, yy);
    if (direct) return direct;

    // 手指落在行首左侧空白时，caretRangeFromPoint 会返回元素容器；
    // 在同一行左右探一探，找真正的文字节点（v14/v15 的做法）。
    for (const dx of [20, -20, 40, -40, 60, -60, 80, -80]) {
        const nx = xx + dx;
        if (nx < bounds.left + 2 || nx > bounds.right - 2) continue;
        const probe = textAt(nx, yy);
        if (probe) {
            probe.src = `probe${dx}`;
            return probe;
        }
    }

    const caret = caretAt(xx, yy);
    if (!caret) return null;
    const node = caret.startContainer;
    const offset = caret.startOffset;
    if (!node) return null;
    if (node.nodeType === 3) return { n: node, o: offset, src: 'text' };
    if (node.nodeType !== 1) return null;

    // 元素容器兜底：优先取最近子节点的首/尾文字，实在不行取容器首文字
    const kids = node.childNodes;
    if (kids[offset]) {
        const text = firstTextNode(kids[offset]);
        if (text) return { n: text, o: 0, src: 'elem+' };
        return null;
    }
    if (offset > 0 && kids[offset - 1]) {
        const text = lastTextNode(kids[offset - 1]);
        if (text) return { n: text, o: text.length, src: 'elem-' };
        return null;
    }
    const text = firstTextNode(node);
    return text ? { n: text, o: 0, src: 'elem' } : null;
}

// ============================================================
// 拖动
// ============================================================

function buildRange(from, to) {
    const range = document.createRange();
    try {
        if (isBefore(from, to)) {
            range.setStart(from.n, from.o);
            range.setEnd(to.n, to.o);
        } else {
            range.setStart(to.n, to.o);
            range.setEnd(from.n, from.o);
        }
    } catch (error) {
        return null;
    }
    if (range.collapsed) return null;
    return range;
}

function setExtent(point) {
    const next = buildRange(fixedPt, point);
    if (!next) return false;
    activeRange = next;
    paintHighlight();
    updateDots();
    return true;
}

/**
 * 行兜底：手指在动但解析结果不变时，用 Selection.modify('line') 一行行顶。
 * modify 只能作用于原生选区，所以这里临时把选区设上，做完立刻收起 ——
 * 全程在同一个任务里，浏览器来不及渲染手柄。
 *
 * 关键：modify('extend') 移动的是 focus，不是 anchor。
 * 所以必须把「固定端」当 anchor、「被拖的那一端」当 focus，
 * 否则顶的是不动的那条边，选区会反向缩水。
 */
function extendByLine(up, steps) {
    if (!activeRange || !drag || !fixedPt) return false;
    const selection = window.getSelection();
    if (!selection || typeof selection.modify !== 'function') return false;

    const dragged = drag.side === 'start'
        ? { n: activeRange.startContainer, o: activeRange.startOffset }
        : { n: activeRange.endContainer, o: activeRange.endOffset };

    try {
        selection.setBaseAndExtent(
            fixedPt.n, fixedPt.o,
            dragged.n, dragged.o,
        );
        for (let i = 0; i < steps; i++) {
            selection.modify('extend', up ? 'backward' : 'forward', 'line');
        }
        const modified = selection.getRangeAt(0);
        const next = document.createRange();
        next.setStart(modified.startContainer, modified.startOffset);
        next.setEnd(modified.endContainer, modified.endOffset);
        if (next.collapsed) return false;
        activeRange = next;
        paintHighlight();
        updateDots();
        note(`行兜底 ${up ? '上' : '下'}${steps} len=${next.toString().length}`);
        return true;
    } catch (error) {
        note(`行兜底失败 ${error.message}`);
        return false;
    } finally {
        // 关键：立刻收起，拖动期间原生选区必须保持为空
        try { selection.removeAllRanges(); } catch (error) { /* 忽略 */ }
    }
}

function applyPoint(x, y) {
    if (!drag || !fixedPt) return;
    const point = pointFromXY(x, y);

    if (point && !samePoint(point, lastExt)) {
        const prevLen = activeRange ? activeRange.toString().length : 0;
        if (setExtent(point)) {
            const nextLen = activeRange ? activeRange.toString().length : 0;
            // 前几次移动留痕，真机排障时能直接看出落点是从哪来的
            if (drag.moves < 4) note(`移动 src=${point.src || '-'} ${prevLen}->${nextLen}`);
            // 一次移动跳掉一大段，是这类 bug 的典型征兆
            else if (Math.abs(nextLen - prevLen) > 200) {
                note(`大跳变 src=${point.src || '-'} ${prevLen}->${nextLen}`);
            }
            drag.moves += 1;
            lastExt = { n: point.n, o: point.o };
            stallY = y;
        }
        return;
    }

    if (stallY == null) stallY = y;
    const dy = y - stallY;
    if (Math.abs(dy) < LINE_STEP) return;

    const steps = Math.min(LINE_MAX, Math.floor(Math.abs(dy) / LINE_STEP));
    if (steps < 1) return;
    if (extendByLine(dy < 0, steps)) stallY = y;
}

/** 贴近上下边缘时自动滚动（v15 参数：48px 边缘、200ms 停留、1~7px/帧）。 */
function tick() {
    if (!drag) return;
    raf = 0;
    const chat = document.getElementById('chat');
    if (!chat) return;

    if (!moved) {
        raf = requestAnimationFrame(tick);
        return;
    }

    const bounds = chat.getBoundingClientRect();
    let over = 0;
    let dir = 0;
    if (lastPt.y < bounds.top + EDGE_BAND) {
        over = (bounds.top + EDGE_BAND) - lastPt.y;
        dir = -1;
    } else if (lastPt.y > bounds.bottom - EDGE_BAND) {
        over = lastPt.y - (bounds.bottom - EDGE_BAND);
        dir = 1;
    }

    if (over > 0) {
        if (!edgeSince) edgeSince = performance.now();
        if (performance.now() - edgeSince > EDGE_DELAY) {
            if (!scrolling) {
                scrolling = true;
                note('自动滚动 开');
            }
            const step = Math.min(7, 1 + Math.floor(over / 10));
            chat.scrollTop += step * dir;
            applyPoint(lastPt.x, lastPt.y);
        }
    } else {
        edgeSince = 0;
        if (scrolling) {
            scrolling = false;
            note('自动滚动 停');
        }
    }

    raf = requestAnimationFrame(tick);
}

function onDragMove(event) {
    if (!drag) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    // 接管手势：既不让页面滚，也不让浏览器把这一下当成选区调整
    event.preventDefault();
    moved = true;
    lastPt = { x: touch.clientX, y: touch.clientY };
    applyPoint(lastPt.x, lastPt.y);
}

/**
 * 交还之后与原生选区对齐。
 * 内核要跑过一次布局才会把选区端点最终定下来（行吸附等），
 * 所以先逼一次布局，再以原生选区为准刷新高亮 —— 保证
 * 「看到的高亮」和「最终会被收藏的文字」始终是同一段。
 */
function alignWithSettledSelection() {
    try {
        updateDots();
    } catch (error) {
        return;
    }
    const settled = window.getSelection();
    if (!settled || settled.rangeCount === 0 || settled.isCollapsed) return;

    let finalRange = null;
    try {
        finalRange = settled.getRangeAt(0).cloneRange();
    } catch (error) {
        return;
    }
    if (!finalRange || finalRange.collapsed) return;

    const finalLen = finalRange.toString().length;
    if (activeRange && finalLen !== activeRange.toString().length) {
        note(`交还后对齐 ${activeRange.toString().length}->${finalLen}`);
        activeRange = finalRange;
        paintHighlight();
        updateDots();
    }
}

function endDrag() {
    if (!drag) return;

    if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
    }
    if (touchMoveAbort) {
        touchMoveAbort.abort();
        touchMoveAbort = null;
    }

    const side = drag.side;
    drag = null;
    fixedPt = null;
    moved = false;
    edgeSince = 0;
    scrolling = false;
    lastExt = null;
    stallY = null;

    // 把选区交还浏览器：收藏按钮 / 复制 / 其它消费者照旧
    restoreNativeSelection();
    alignWithSettledSelection();

    updateDots();
    const nativeLen = window.getSelection()?.toString().length ?? -1;
    note(`拖动结束 侧=${side} 自绘=${activeRange ? activeRange.toString().length : 0} 原生=${nativeLen}`);
}

function startDrag(side, touch) {
    const range = activeRange;
    if (!range) return;

    fixedPt = side === 'start'
        ? { n: range.endContainer, o: range.endOffset }
        : { n: range.startContainer, o: range.startOffset };

    drag = { side, moves: 0 };
    moved = false;
    edgeSince = 0;
    scrolling = false;
    stallY = touch.clientY;
    lastPt = { x: touch.clientX, y: touch.clientY };
    // lastExt 记录「被拖的那一端」当前的位置，第一次移动才能正确判断“有没有变”
    lastExt = side === 'start'
        ? { n: range.startContainer, o: range.startOffset }
        : { n: range.endContainer, o: range.endOffset };

    // 先收起原生选区：原生手柄随之消失，拖动期间不存在第二个手柄
    suspendNativeSelection();

    touchMoveAbort = new AbortController();
    document.addEventListener('touchmove', onDragMove, {
        capture: true, passive: false, signal: touchMoveAbort.signal,
    });
    document.addEventListener('touchend', endDrag, {
        capture: true, passive: true, signal: touchMoveAbort.signal,
    });
    document.addEventListener('touchcancel', endDrag, {
        capture: true, passive: true, signal: touchMoveAbort.signal,
    });

    raf = requestAnimationFrame(tick);
    note(`自绘拖拽=${side} 固定端=${fixedPt.n.nodeType} 原生选区=${window.getSelection()?.isCollapsed ? '已收起' : '未能收起'}`);
}

function onTouchStart(event) {
    if (!started || drag || pending) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    if (document.body.classList.contains('sa-bookmark-off')) return;
    if (!activeRange) return;

    // 落点判定前先按当前滚动位置重算圆点：滚动事件不保证及时送达，
    // 而按下的这一刻位置必须准，否则命中判定和后续取点都会偏一段。
    updateDots();

    const ds = dotPos.start
        ? Math.hypot(touch.clientX - dotPos.start.x, touch.clientY - dotPos.start.y)
        : Infinity;
    const de = dotPos.end
        ? Math.hypot(touch.clientX - dotPos.end.x, touch.clientY - dotPos.end.y)
        : Infinity;
    const side = ds <= de ? 'start' : 'end';
    const distance = Math.min(ds, de);

    if (!Number.isFinite(distance) || distance > HIT_RADIUS) return;

    // 这一下必须拦。
    // 落在手柄附近却放行的话，内核会自己开始拖选择手柄 —— 而出屏的那一端
    // 就是在这一下被重新解析成元素节点 / 文档末尾的，现象是「手指刚点上去
    // 还没移动，选区就跳到最后一楼末尾」。拦掉之后手势归我们，固定端不会丢。
    //
    // 代价：手柄 48px 内轻点不会再触发浏览器自带的复制菜单。这是已知的、
    // 已接受的取舍 —— 相比"选区突然暴涨到最后"，宁可少一个菜单。
    event.preventDefault();

    // 但先不收起原生选区：等手指真的移动了再收，轻点不会把选区毁掉。
    pending = { side, x: touch.clientX, y: touch.clientY, abort: new AbortController() };
    const { signal } = pending.abort;
    document.addEventListener('touchmove', onPendingMove, { capture: true, passive: false, signal });
    document.addEventListener('touchend', onPendingEnd, { capture: true, passive: true, signal });
    document.addEventListener('touchcancel', onPendingEnd, { capture: true, passive: true, signal });
}

function clearPending() {
    if (!pending) return;
    try {
        pending.abort.abort();
    } catch (error) { /* 忽略 */ }
    pending = null;
}

/**
 * 手指压在手柄上开始移动：只有超过阈值才算真的要拖，这时才接管手势。
 * 阈值以下一律不拦，这样"按一下又抬起"（轻点）能完整留给浏览器。
 */
function onPendingMove(event) {
    if (!pending || drag) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;

    const travelled = Math.hypot(touch.clientX - pending.x, touch.clientY - pending.y);
    if (travelled < DRAG_START_SLOP) return;

    event.preventDefault();          // 从这一刻起由我们接管：页面不滚、内核不调选区

    const side = pending.side;
    const origin = { clientX: pending.x, clientY: pending.y };
    clearPending();
    startDrag(side, origin);
    moved = true;
    applyPoint(touch.clientX, touch.clientY);
}

/** 没到阈值就抬手 = 轻点：什么都不做，把这一下完整留给浏览器。 */
function onPendingEnd() {
    clearPending();
}

// ============================================================
// 生命周期
// ============================================================

function onSelectionChange() {
    if (!started) return;
    ensureChatScrollBound();
    if (drag) return;               // 拖动期间的 selectionchange 是我们自己收起原生选区引起的
    syncFromNative();
}

function onScrollOrResize() {
    if (!started || drag) return;
    // 滚动/重排后原生选区可能被内核重算（端点被吸附到行边界），
    // 这里顺手重新对齐一次，让高亮、圆点、最终收藏的文字始终是同一段。
    syncFromNative();
}

function attach() {
    abort = new AbortController();
    const { signal } = abort;

    ensureStyle();
    dotStart = createDot(DOT_START_ID, 'sa-msel-start');
    dotEnd = createDot(DOT_END_ID, 'sa-msel-end');

    if (supportsOwnHighlight()) {
        try {
            highlight = highlight || new Highlight();
            CSS.highlights.set(HL_NAME, highlight);
        } catch (error) {
            highlight = null;
            note(`自绘高亮注册失败 ${error.message}`);
        }
    }

    document.addEventListener('selectionchange', onSelectionChange, { capture: true, signal });
    document.addEventListener('touchstart', onTouchStart, { capture: true, passive: false, signal });
    document.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true, signal });
    window.addEventListener('resize', onScrollOrResize, { signal });
    window.addEventListener('orientationchange', onScrollOrResize, { signal });
    // #chat 可能还没渲染出来，滚动监听在第一次用到时补上（幂等）
    ensureChatScrollBound();

    syncFromNative();
}

/** 滚动事件不冒泡，挂在滚动容器本身上最可靠；#chat 晚出现时补挂一次。 */
function ensureChatScrollBound() {
    if (!abort) return;
    const chat = document.getElementById('chat');
    if (!chat || chat === chatScrollBound) return;
    chat.addEventListener('scroll', onScrollOrResize, { passive: true, signal: abort.signal });
    chatScrollBound = chat;
}

function detach() {
    if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
    }
    if (touchMoveAbort) {
        touchMoveAbort.abort();
        touchMoveAbort = null;
    }
    clearPending();
    clearDotsRetry();
    if (abort) {
        abort.abort();
        abort = null;
    }

    try { clearHighlight(); } catch (error) { /* 忽略 */ }
    try { CSS?.highlights?.delete(HL_NAME); } catch (error) { /* 忽略 */ }
    highlight = null;

    dotStart?.remove();
    dotEnd?.remove();
    dotStart = null;
    dotEnd = null;
    styleEl?.remove();
    styleEl = null;

    activeRange = null;
    drag = null;
    fixedPt = null;
    lastExt = null;
    lastPt = null;
    chatScrollBound = null;
    hideDots();
}

/**
 * 启动。options.force 用于自动化测试/桌面调试时跳过「粗指针」判定。
 * 返回是否真正启用。
 */
export function startMobileSelect(options = {}) {
    if (started) return true;
    if (!document.body) return false;   // 文档还没就位，等调用方在 DOMReady 后再来
    if (!options.force) {
        const coarse = (() => {
            try {
                return window.matchMedia('(pointer: coarse)').matches;
            } catch (error) {
                return false;
            }
        })();
        if (!coarse) return false;
    }
    if (!supportsOwnHighlight()) {
        note('浏览器不支持 CSS Highlight API，本模块不启用');
        return false;
    }

    started = true;
    attach();
    note('v1 已开启');
    return true;
}

export function stopMobileSelect() {
    if (!started) return;
    started = false;
    note('已关闭');
    detach();
}

export function isMobileSelectActive() {
    return started;
}

export function getMobileSelectLog() {
    return log.slice();
}

export function getMobileSelectRange() {
    return activeRange ? activeRange.cloneRange() : null;
}

/** 调试/自动化用：返回按当前滚动位置重算后的圆点坐标。 */
export function getMobileSelectDots() {
    updateDots();
    const copy = pos => (pos ? { x: pos.x, y: pos.y } : null);
    return { start: copy(dotPos.start), end: copy(dotPos.end) };
}

// 真机排障入口：手机控制台里直接 STMobileSelect.log() 就能贴日志
globalThis.STMobileSelect = Object.freeze({
    start: startMobileSelect,
    stop: stopMobileSelect,
    isActive: isMobileSelectActive,
    log: getMobileSelectLog,
    range: getMobileSelectRange,
    dots: getMobileSelectDots,
});
