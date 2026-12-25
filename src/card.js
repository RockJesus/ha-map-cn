/* ---- HaCnMapCard：Lovelace 卡片主类 ---- */

import {
  GCJ, OFFLINE_STATES, RUNTIME_KEYS, LEGACY_FALSE_RESET_KEYS, storageKey,
  loadRuntime, saveRuntime, CARD_VERSION, ZONE_DEFAULT_ON_VERSION, versionLess,
  LAYOUT, ICONS, BASEMAPS, escapeHtml, escapeAttr,
} from "./shared.js";
import { CnTileEngine } from "./engine.js";

// 编辑器/选择器/卡片编辑包裹层标签：命中即处于编辑上下文，必须收敛为紧凑布局、退出 bleed。
// `hui-card-options` 为 HA 2026.11 卡片编辑覆层包裹（panel 视图进编辑态时插入卡片父链）。
const EDIT_CONTEXT_TAGS = new Set([
  "hui-dialog-add-card", "hui-dialog-create-card", "hui-card-picker", "ha-dialog",
  "hui-dialog-edit-lovelace", "hui-dialog-select-view",
  "hui-edit-view", "hui-editor", "ha-editor", "hui-card-editor",
  "hui-edit-dashboard-view", "hui-dialog-edit-card", "hui-card-options",
]);
const EDIT_CONTEXT_SELECTOR = [
  "hui-edit-view", "hui-editor", "hui-card-editor", "hui-dialog-edit-card",
  "hui-dialog-add-card", "hui-dialog-create-card", "hui-card-picker", "hui-card-options",
].join(",");
// 预览缩略卡（选择器 / 弹窗内静态示意）：祖先链命中才算预览，豁免实体收集 / 轨迹订阅 / 注册表拉取
const PREVIEW_TAGS = new Set([
  "hui-card-picker", "hui-dialog-add-card", "hui-dialog-create-card",
  "hui-dialog-edit-card", "hui-card-editor", "ha-editor",
]);
// 仪表盘编辑视图里的真实卡片：即使官方回写 preview=true，也照常画地图，只做紧凑 / 退 bleed
const EDIT_VIEW_TAGS = new Set([
  "hui-card-edit-mode", "hui-section-edit-mode", "hui-edit-view",
  "hui-edit-dashboard-view",
]);
// 取点模式的临时预览标记（未创建前的橙色虚线针），不是实体，别和真实 entityId 撞
const DRAFT_ID = "__pick_draft__";
const DRAFT_COLOR = "#ff9800";
const SNAP_COLOR = "#00a86b";
// 吸附目标的高亮环（只在吸附时画）
const SNAP_HL_ID = "__pick_snap_hl__";
// 「预览吸附范围」的临时圈（每个可吸附对象一圈）
const SNAP_PREV_ID = "__snap_preview__";
class HaCnMapCard extends HTMLElement {
  static getStubConfig() {
    return { show_all: true, show_zones: true, show_zone_radius: true };
  }
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._preview = false;    // 官方 preview 属性：卡片选择器/编辑器预览态
    this._trackPoints = {};   // entityId -> [{lat,lng}]
    this._trackUnsub = null;  // history 订阅取消函数
    this._trackSig = "";      // 订阅参数签名，避免重复订阅
    this._hiddenIds = null;   // 实体注册表里 hidden_by 非空的实体集合；null = 尚未拉取
    this._registryTried = false; // 注册表只拉一次，失败（权限/旧版本 HA）不重试
    this._onboardDismissed = false; // 新用户引导条本会话是否被手动关闭
    this._homeAutoSynced = false;   // 首次自动定位写回 zone.home 本会话是否已执行
    // 官方交互：首次点标记 = 聚焦飞行 + 选中；设 false 恢复"直接弹 more-info"
    this._focusOnMarkerClick = true;
    this._bleedUser = undefined; // 用户点全屏按钮的选择：true 铺满 / false 不铺满 / undefined 自动
    this._isBleed = false;
    this._layout = LAYOUT.COMPACT; // 布局初值，_render 时由 _resolveLayout 重算
    this._picking = false;    // 取点模式：点地图选定新建地点的坐标
    this._detailEntity = "";  // 当前打开详情的实体（未打开为空串，避免 undefined.startsWith 崩）
    this._pickDraft = null;   // {lat,lng}：已选定的 WGS84 坐标（等用户填名称/半径）
    this._geoCands = [];      // 最近一次地址查询的候选（按高德返回顺序，最多 5 条）
    this._geoTimer = null;    // 地址输入防抖
    this._geoLastQ = "";      // 上次自动查询过的地址，避免同一串重复打接口
    this._regeoCache = new Map();  // 逆地理编码结果缓存：key=lat,lng(3 位) → {addr,poi,t}
    this._keyTipShown = false;     // 「没填 Key」气泡只弹一次
    // 找车罗盘：模式（sensor=跟随手机朝向 / north=北向朝上）、最近一次设备朝向角、朝向监听回调
    this._cmpMode = "sensor";
    this._cmpHeading = null;
    this._cmpAbsSeen = false;
    this._cmpPermTried = false;
    this._cmpPermDenied = false;
    this._onOrientation = null;
    // Esc 退出全屏（事件从 shadow 里冒泡上来，composed 事件才有）
    this.addEventListener("keydown", this._onKeyBleed = (e) => {
      if (e.key === "Escape" && this.classList.contains("cmc-bleed")) {
        this._bleedUser = false;
        this._applyBleed(false);
      }
    });
  }

  /* hui-card 在 panel 视图里会直接给卡片元素赋 layout="panel"（官方卡片同样读这个属性） */
  get layout() { return this._hLayout; }
  set layout(v) {
    const old = this._hLayout;
    this._hLayout = v;
    if (old !== v && this._config && this.isConnected) {
      Promise.resolve().then(() => this._syncLayout());
    }
  }
  get isPanel() { return this._hLayout === "panel"; }
  // hui-card 还会顺手写 element.isPanel；只读会抛错（它有 try/catch，抛了就把卡片换成错误卡），给个空 setter
  set isPanel(_v) {}

  /* 官方卡片 API：preview=true 表示这张卡正被渲染在卡片选择器/编辑器里。
     预览态不该真的去订阅历史轨迹（那是一次 WebSocket 请求），也不该铺满全屏 */
  get preview() { return this._preview; }
  set preview(v) {
    const on = !!v;
    if (on === this._preview) return;
    this._preview = on;
    if (!on) return;
    // 仅选择器 / 弹窗缩略卡收敛；仪表盘编辑视图虽也回写 preview=true，仍是真实卡片，不动轨迹与视野
    if (!this._isPreviewCard()) return;
    if (this._trackUnsub) { this._trackUnsub(); this._trackUnsub = null; }
    this._trackSig = "";
    this._trackPoints = {};
    // 官方回写 preview 往往晚于首帧 _render()：此刻引擎可能已按真实分支 fit 到用户家附近，
    // 必须再收敛一次到静态示意底图（北京中心、清空标记/圈层/轨迹、只读）。
    this._applyPreviewState();
  }

  /* 官方 hui-map-card 的字段名与我们的内部字段对齐（2026.11 MapCardConfig）。
     同名概念优先用户写的内部字段；只做单向别名，不改写用户原始 YAML。 */
  _applyAliases(raw) {
    const c = { ...raw };
    // auto_fit: true → 自动适配实体；"zones" → 只适配区域
    if (c.auto_fit !== undefined && c.fit_entities === undefined) {
      c.fit_entities = c.auto_fit !== "zones" && c.auto_fit !== false;
      if (c.fit_zones === undefined) c.fit_zones = c.auto_fit === "zones" || c.auto_fit === "all";
    }
    // cluster → 标记聚合
    if (c.cluster !== undefined && c.show_cluster === undefined) c.show_cluster = !!c.cluster;
    // scale_ruler → 比例尺（官方默认关，我们保留常显，显式 false 才关）
    if (c.scale_ruler !== undefined && c.show_scale === undefined) c.show_scale = !!c.scale_ruler;
    // map_style: auto|light|dark 映射主题；streets|satellite 映射底图
    const ms = typeof c.map_style === "string" ? c.map_style.trim().toLowerCase() : "";
    if (ms) {
      if (c.theme_mode === undefined && (ms === "auto" || ms === "light" || ms === "dark")) c.theme_mode = ms;
      if (c.basemap === undefined) {
        if (ms === "satellite") c.basemap = "amap-satellite";
        else if (ms === "streets") c.basemap = "amap";
        // auto/light/dark 只映射主题，不强制底图，保留默认 auto 按位置选图
      }
    }
    // dark_mode: true/false → 主题
    if (c.dark_mode !== undefined && c.theme_mode === undefined) c.theme_mode = c.dark_mode ? "dark" : "light";
    return c;
  }

  setConfig(config) {
    if (!config || typeof config !== "object") throw new Error("ha-cn-map-card: 配置无效");
    this._rawConfig = config;
    // height 是否由用户显式给出：未给时在可拉伸容器（sections/grid/panel）里填 100%，列布局才走兜底高
    this._heightExplicit = config.height !== undefined && config.height !== null && config.height !== "";
    this._config = {
      basemap: "amap",           // amap（默认高德）| amap-satellite | tianditu | tianditu-satellite | osm | esri；auto 为兼容旧配置的别名，等同高德
      tianditu_key: "",
      default_zoom: 12,
      hours_to_show: 0,          // >0 时绘制轨迹线
      track_width: 3,
      track_opacity: 0.85,
      show_traffic: false,       // 高德实时路况叠加
      show_all: true,            // 全部可定位实体（对齐官方地图卡：默认全显示）
      show_zones: true,          // 默认显示区域（家）
      hidden_entities: [],       // 设置里逐个取消勾选的实体（永远不上图）
      home_lat: undefined,       // 家的坐标/半径覆盖（留空则用 zone.home 自身属性）
      home_lng: undefined,
      home_radius: undefined,
      home_address: "",
      show_zone_radius: true,    // zone 半径圈（官方把半径当 zone 的核心属性）
      dedupe_trackers: true,     // person 已覆盖的 device_tracker 不再单独画点
      respect_hidden: true,      // 实体注册表里被用户隐藏（hidden_by）的实体不再上地图
      fit_zones: true,           // 自动适配视野时把区域半径圈也算进去（默认开启）
      show_labels: true,
      label_mode: "name",        // name | state | attribute | none（可在 entities 里逐实体覆盖）
      show_status: true,         // 标记下方状态行（在家 / 离线 / 速度 / 电量 / 相对时间）
      show_accuracy: true,       // GPS 精度圈（gps_accuracy，对齐官方）
      show_cluster: true,        // 标记聚合
      fit_entities: true,
      height: 360,
      aspect_ratio: "",          // 如 "16:9"，填了就忽略 height（官方 aspect_ratio 语义）
      entities: [],
      conditions: [],            // 条件显示：每条都满足才渲染，否则整卡隐藏（官方条件卡片语义）
      geo_location_sources: [],
      self_entity: "",           // 罗盘定位「我」的实体；留空自动取第一个有坐标的人/设备，兜底家
      title: "",
      theme_mode: "auto",        // auto（跟随 HA 主题）| light | dark
      show_scale: true,          // 比例尺（官方字段 scale_ruler，显式 false 才关）
      ...this._applyAliases(config),
    };
    // 本地保存的运行时设置（设置抽屉/快捷按钮改过的）优先于 YAML
    this._lsKey = storageKey(config);
    if (config.persist !== false) this._applyRuntime(loadRuntime(this._lsKey));

    if (BASEMAPS[this._config.basemap]?.requireKey && !this._config.tianditu_key) {
      console.warn("[ha-cn-map-card] 天地图需要 tianditu_key，已回退到高德");
      this._config.basemap = "amap";
    }
    this._render();
  }

  set hass(hass) {
    const prevEditCtx = this._inEditState ?? this._inEditContext();
    this._hass = hass;
    // 写回内置 zone.home：HA 2024.10+ 没有 zone.edit 服务，改用 WS config/core/update
    // （实测 2026.11 可写 latitude/longitude/radius 并直接驱动 zone.home 实体）
    // 主题可能是 auto：hass.themes.darkMode 变了要立刻切（不必重建整张卡片）
    const dark = this._resolveDark();
    if (dark !== this._dark) {
      this._dark = dark;
      this.shadowRoot?.querySelector(".cmc-card")?.classList.toggle("is-dark", dark);
    }
    // 编辑模式切换时立即重算布局 + 退出 bleed（position:fixed 元素不会因 HA 顶栏出现而触发 ResizeObserver）
    this._syncEditContext(prevEditCtx);
    if (this._engine) {
      // auto 模式：hass 坐标到达后境内外判定可能变化，底图/纠偏要跟着重建
      const resolved = this._resolvedBasemap();
      if (resolved !== this._renderedBasemap) this._render();
      else this._update();
    }
    // 用户在 HA 设置里隐藏的实体不该出现在地图上（官方 hui-map-card 同样查注册表）。
    // 注册表是一次异步请求，回来自动触发一次重绘
    this._ensureEntityRegistry();
  }

  /* 拉一次实体注册表，缓存 hidden_by 非空的实体集合。
     只在 show_all / geo_location_sources 自动收集时生效；
     用户显式写进 entities: 的实体永远照画——点名了就不替他做决定。
     HA 2023.4+ 才有 hidden_by；拿不到（权限/版本）就置空集合并永不重试 */
  _ensureEntityRegistry() {
    if (this._registryTried || this._isPreviewCard()) return;
    const conn = this._hass?.connection;
    if (!conn?.sendMessagePromise) return;
    this._registryTried = true;
    Promise.resolve()
      .then(() => conn.sendMessagePromise({ type: "config/entity_registry/list" }))
      .then((entries) => {
        this._hiddenIds = new Set(
          (entries || []).filter((e) => e?.hidden_by).map((e) => e.entity_id)
        );
        if (this._hiddenIds.size && this._config?.respect_hidden !== false && this._engine) this._update();
      })
      .catch(() => { this._hiddenIds = new Set(); });
  }

  /* 解析 "16:9" / "4/3" / "21x9" 这类宽高比；非法值返回 null */
  _parseAspect(v) {
    if (!v || typeof v !== "string") return null;
    const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*[:/xX]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    const w = Number(m[1]), h = Number(m[2]);
    return w > 0 && h > 0 ? { w, h } : null;
  }

  /* 当前所属视图容器类型：sections/grid/panel 父容器会给确定高度或参与 flex 拉伸，
     masonry/未知为列布局、父无显式高度，需要 px 兜底，不能填 100%。 */
  _viewKind() {
    if (typeof window === "undefined" || !this.isConnected) return "unknown";
    for (const el of this._ancestors(10)) {
      const tag = (el.localName || "").toLowerCase();
      if (/^(hui-grid-section|hui-sections-view)$/.test(tag)) return "sections";
      if (tag === "hui-grid-view") return "grid";
      if (tag === "hui-masonry-view") return "masonry";
      if (tag === "hui-panel-view") return "panel";
    }
    return "unknown";
  }

  /* host 高度策略（render 与 _applyAspect 共用，避免两处分叉）：
     - 全屏/panel：100%，由 flex 拉伸或 bleed 接管
     - aspect_ratio：auto，按比例撑高
     - 用户显式 height：固定 px
     - 未显式：可拉伸容器填 100%；列布局/未知兜底 360px */
  _hostHeight() {
    const cfg = this._config || {};
    if (this._layout === LAYOUT.FULL) return "100%";
    if (this._parseAspect(cfg.aspect_ratio)) return "auto";
    if (this._heightExplicit && Number.isFinite(Number(cfg.height))) return `${cfg.height}px`;
    const kind = this._viewKind();
    if (kind === "sections" || kind === "grid" || kind === "panel") return "100%";
    return "360px";
  }

  /* 宽高比：卡片按比例撑高，全屏态忽略（铺满是第一优先级） */
  _applyAspect() {
    const card = this.shadowRoot?.querySelector(".cmc-card");
    if (!card || typeof this.style === "undefined") return;
    const r = this._isFull ? null : this._parseAspect(this._config?.aspect_ratio);
    card.classList.toggle("is-aspect", !!r);
    card.style.aspectRatio = r ? `${r.w} / ${r.h}` : "";
    this.style.height = this._hostHeight();
  }

  /* 暗色判定：显式 theme_mode 优先，auto 跟随 HA 主题，再兜底系统偏好 */
  _resolveDark() {
    const mode = this._config?.theme_mode || "auto";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    const t = this._hass?.themes?.darkMode;
    if (typeof t === "boolean") return t;
    return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
  }

  /* 把 localStorage 里的运行时设置合并进当前配置（YAML 里的显式值仍可通过 persist:false 关闭） */
  _applyRuntime(opts) {
    if (!opts || typeof opts !== "object") return;
    // 旧版本（默认策略翻向之前）写入的本地快照：show_zones / show_zone_radius 的 false
    // 属旧默认遗留，升级后回退新默认 true；快照带版本且不早于翻向版本时，用户主动关的 false 才尊重。
    const legacy = !opts._rt_version || versionLess(opts._rt_version, ZONE_DEFAULT_ON_VERSION);
    const cfg = { ...this._config };
    RUNTIME_KEYS.forEach((k) => {
      if (opts[k] === undefined) return;
      if (legacy && LEGACY_FALSE_RESET_KEYS.includes(k) && opts[k] === false) return;
      cfg[k] = opts[k];
    });
    // 清理之前 NaN/异常的 home 覆盖值（老版本拖动半径写脏过）
    for (const k of ["home_lat", "home_lng", "home_radius"]) {
      const v = cfg[k];
      if (v !== undefined && v !== null && v !== "" && !Number.isFinite(Number(v))) delete cfg[k];
    }
    this._config = cfg;
  }

  /* 把当前配置里"运行时可变"的键落盘，下次刷新/切视图仍生效 */
  _saveRuntime() {
    if (this._rawConfig?.persist === false) return;
    const out = {};
    RUNTIME_KEYS.forEach((k) => {
      // 注意：false / 0 都是有效状态，不能被当成"未设置"过滤掉
      if (this._config[k] !== undefined && this._config[k] !== "") out[k] = this._config[k];
    });
    saveRuntime(this._lsKey || storageKey(this._rawConfig), out, CARD_VERSION);
  }

  /* 解析布局：官方 panel 视图 / sections 紧凑 / 自定义全屏 */
  _resolveLayout() {
    const cfg = this._config;
    // HA 编辑/选择器上下文里：强制 compact，否则 position:fixed bleed 会盖住"完成"按钮和二级编辑器
    if (this._inEditContext()) return LAYOUT.COMPACT;
    // 用户显式指定 compact 时永远尊重（哪怕在 panel 视图里）
    if (cfg.layout === "compact" || cfg.fullscreen === false) return LAYOUT.COMPACT;
    if (cfg.fullscreen === true || cfg.layout === "full" || cfg.layout === "panel" || cfg.fill === true) return LAYOUT.FULL;
    // 关键：hui-card 在 panel 视图里会直接给卡片元素赋 layout="panel"（官方 hui-map-card 也读这个信号）。
    // 这比爬 DOM 祖先可靠得多——隔壁 shadow root 里的 hui-panel-view 用 parentElement 根本爬不到。
    if (this.layout === "panel" || this.isPanel === true) return LAYOUT.FULL;
    return this._autoLayout();
  }

  /* 祖先遍历：必须穿透 shadow root，否则 panel 视图里 parentElement 直接是 null
     （卡片挂在 hui-card 的 light DOM 里，再往上是 hui-panel-view 的 shadowRoot） */
  _ancestors(max = 10) {
    const out = [];
    let cur = this;
    let el = cur.parentElement;
    for (let i = 0; i < max && el; i++) {
      out.push(el);
      const root = el.getRootNode?.();
      if (root && root.host) {
        cur = root.host;          // 跨过 shadow 边界，继续从宿主往上爬
        el = cur.parentElement;
        // 宿主本身也算一层（它就是 hui-panel-view / hui-grid-section 之类）
        out.push(cur);
      } else {
        el = el.parentElement;
      }
    }
    return out;
  }

  /* 自动判定：往上看几层，找真正给我分配高度的那个祖先。
     HA 的嵌套关系不固定（panel 视图 shadowRoot > hui-card > 卡片；
     sections 视图 hui-grid-section shadowRoot > grid > 格子 > hui-card > 卡片），所以逐层试。 */
  /* 是否在 HA 编辑器/选择器上下文中（仪表盘编辑、卡片选择器、卡片编辑器弹窗等）。
     在这些上下文里卡片必须 compact + 不 bleed，否则 position:fixed 会盖住"完成"按钮和二级编辑面板。 */
  _inEditContext() {
    for (const el of this._ancestors(10)) {
      const tag = (el.localName || "").toLowerCase();
      if (EDIT_CONTEXT_TAGS.has(tag)) return true;
    }
    // 兜底：body 下存在编辑器/选择器/卡片配置弹窗（这些 overlay 不挂在卡片祖先链上）
    try {
      if (document.querySelector(EDIT_CONTEXT_SELECTOR)) return true;
    } catch (_) { /* noop */ }
    // URL 兜底：视图内编辑模式给地址加 ?edit=1（不换 DOM 标签，祖先链/body 都读不到）
    try {
      const edit = new URLSearchParams(window.location.search).get("edit");
      if (edit === "1" || edit === "true") return true;
    } catch (_) { /* noop */ }
    return false;
  }

  /* 编辑/选择器上下文发生变化时：退出 bleed、隐藏多余面板控件、重算紧凑布局。
     set hass、MutationObserver、location-changed 三路复用同一套收敛逻辑。 */
  _syncEditContext(prev) {
    const now = this._inEditContext();
    const prevCtx = prev ?? this._inEditState;
    if (now === prevCtx) return;
    this._inEditState = now;
    this._bleedUser = now ? false : undefined;
    if (this.classList.contains("cmc-bleed")) this._applyBleed(false);
    this.classList.toggle("cmc-preview", now);
    const layoutNow = this._resolveLayout();
    if (layoutNow !== this._layout) this._syncLayout();
    // 兜底：引擎被异常清理后，退出编辑上下文时重建一次正常卡片
    if (!now && !this._engine) this._render();
  }

  /* 卡片选择器 / 添加弹窗 / 卡片配置弹窗里的预览缩略卡。
     区别于仪表盘编辑视图（hui-edit-view 等）：那里是真实卡片，要正常渲染地图；
     预览卡只画静态底图，不收集实体、不订阅历史轨迹、不拉注册表、禁用地图手势。 */
  _isPreviewCard() {
    for (const el of this._ancestors(10)) {
      const tag = (el.localName || "").toLowerCase();
      // 编辑视图优先：这里仍是真实卡片，不能被收敛成静态示意
      if (EDIT_VIEW_TAGS.has(tag)) return false;
      if (PREVIEW_TAGS.has(tag)) return true;
    }
    // 注意：不能拿 this._preview 当充分条件——HA 2026.11 在仪表盘编辑视图的真实卡片上
    // 也会回写 preview=true；只认祖先链上的选择器 / 弹窗包裹层。
    return false;
  }

  /* 预览占位：清空地图容器，写一个不请求任何图片的纯 CSS 示意骨架。 */
  _fillPreviewPlaceholder(mapEl) {
    const host = mapEl || this.shadowRoot?.querySelector(".cmc-map");
    if (!host) return;
    host.innerHTML = `
      <div class="cmc-preview-badge">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="${ICONS.focus}"/></svg>
        <div class="cmc-pb-title">中国地图</div>
      </div>`;
  }

  /* 收敛到预览静态态：只读、不挂瓦片/不拉位图，清空标记/精度圈/轨迹，退订历史。
     首帧 _render() 时卡片往往还没挂进 DOM、preview 也未置位，会先按真实分支建引擎；
     后置进入预览（挂载后祖先链就位）时再跑一次本方法兜底，把瓦片层清掉换成静态占位。 */
  _applyPreviewState() {
    if (!this._isPreviewCard()) return;
    const eng = this._engine;
    if (eng) {
      eng.setReadOnly(true);
      // 预览不挂瓦片源、不渲染底图：清掉瓦片层与标记/轨迹，容器换成静态占位，避免残留位图占内存
      eng.removeTileSets();
      eng.setMarkers([], { cluster: false });
      eng.setAccuracyCircles([]);
      eng.clearPaths();
    }
    this._fillPreviewPlaceholder();
    if (this._trackUnsub) { this._trackUnsub(); this._trackUnsub = null; }
    this._trackSig = "";
    this._trackPoints = {};
    this.classList.add("cmc-preview");
  }

  _autoLayout() {
    if (typeof window === "undefined" || !this.isConnected) return LAYOUT.COMPACT;
    const viewH = window.innerHeight || document.documentElement.clientHeight || 800;
    const selfH = this.getBoundingClientRect().height;
    // 第一遍：优先识别已知视图标签（从内向外走）
    for (const el of this._ancestors(10)) {
      const tag = el.localName || "";
      if (/^(hui-grid-section|hui-sections-view)$/.test(tag)) return LAYOUT.COMPACT;
      if (tag === "hui-masonry-view") return LAYOUT.COMPACT;
      if (tag === "hui-panel-view") {
        const r = el.getBoundingClientRect();
        return r.height > viewH * 0.7 ? LAYOUT.FULL : LAYOUT.COMPACT;
      }
      if (tag === "hui-grid-view") {
        const r = el.getBoundingClientRect();
        return r.height > viewH * 0.7 ? LAYOUT.FULL : LAYOUT.COMPACT;
      }
    }
    // 第二遍：没认出已知视图标签时，再用高度启发式判断是否铺满
    for (const el of this._ancestors(10)) {
      const r = el.getBoundingClientRect();
      if (r.height > viewH * 0.8 && r.height > selfH * 1.5) return LAYOUT.FULL;
    }
    return LAYOUT.COMPACT;
  }

  /* ---- 真·全屏（bleed）----
     为什么需要它：sections 视图的格子高度是 JS 定死的 410px 左右，panel 视图里
     hui-card 也可能不给卡片高度——这两种情况 height:100% 都不可能铺满。
     所以只要"该全屏但实际没占满"，就把宿主改成 position:fixed 直接跳出容器。 */
  _parentTooSmall() {
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const p = this.parentElement;
    if (!p) return true;
    const r = p.getBoundingClientRect();
    // 父容器高度不足以容纳整屏 → 说明它不会给我铺满的空间
    return r.height < vh * 0.85;
  }

  _wantBleed() {
    // 编辑器/选择器上下文里永远不 bleed，否则盖住 HA 的"完成"按钮和二级编辑面板
    if (this._inEditContext()) return false;
    // 用户手动点过全屏按钮：以手动选择为准（哪怕当前布局判定为紧凑）
    if (this._bleedUser === true) return true;
    if (this._layout !== LAYOUT.FULL) return false;
    if (this._bleedUser === false) return false;
    // 显式 fill:true → 无条件铺满
    if (this._config?.fill === true) return true;
    return this._parentTooSmall();
  }

  _applyBleed(on, initial) {
    const has = this.classList.contains("cmc-bleed");
    if (on && !has) {
      // 清掉 compact 模式下写死的内联高度，否则会压过 :host(.cmc-bleed)
      this.style.height = "";
      this.classList.add("cmc-bleed");
    } else if (!on && has) {
      this.classList.remove("cmc-bleed");
      this.style.height = this._hostHeight();
    }
    const btn = this.shadowRoot?.querySelector("[data-fs]");
    if (btn) {
      const icon = on ? ICONS.fullscreenExit : ICONS.fullscreen;
      btn.querySelector("path")?.setAttribute("d", icon);
      btn.setAttribute("aria-label", on ? "退出全屏" : "全屏");
      btn.setAttribute("title", on ? "退出全屏" : "全屏");
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
    if (!initial) {
      this._isBleed = on;
      // 尺寸变了，瓦片要重铺；等浏览器完成布局再算
      requestAnimationFrame(() => this._engine?.render());
    }
    this._isBleed = on;
  }

  /* 外部尺寸变化后自愈：该全屏却没铺满就自动升级成 fixed */
  _syncBleed() {
    if (this._layout !== LAYOUT.FULL) return;
    if (this._bleedUser !== undefined) return;
    const want = this._wantBleed();
    if (want !== this.classList.contains("cmc-bleed")) this._applyBleed(want);
  }

  _toggleBleed() {
    const on = !this.classList.contains("cmc-bleed");
    this._bleedUser = on;
    this._applyBleed(on);
  }

  /* HA 全新安装、用户没改位置时，zone.home 仍是出厂的阿姆斯特丹默认坐标，视为“未设置” */
  static get _DEFAULT_HOME() { return { lat: 52.3731339, lng: 4.8907717 }; }

  _isDefaultHome(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    const d = this.constructor._DEFAULT_HOME;
    return Math.abs(lat - d.lat) < 0.05 && Math.abs(lng - d.lng) < 0.05;
  }

  /* 取家的 WGS84 坐标（回退链：卡片覆盖 → zone.home → HA 全局 config → 卡片 center）。
     zone.home 是出厂默认坐标时跳过，继续往下找，避免把镜头钉在阿姆斯特丹。 */
  _homeWgs84() {
    const cfg = this._config || {};
    const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
    let lat = num(cfg.home_lat), lng = num(cfg.home_lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    const home = this._hass?.states?.["zone.home"]?.attributes;
    lat = Number(home?.latitude); lng = Number(home?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !this._isDefaultHome(lat, lng)) return { lat, lng };
    const conf = this._hass?.config;
    lat = Number(conf?.latitude); lng = Number(conf?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !this._isDefaultHome(lat, lng)) return { lat, lng };
    lat = num(cfg.center?.latitude); lng = num(cfg.center?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    return null;
  }

  /* 接入的追踪实体（人 / 设备 / 地理定位）里任意一个有效坐标，连同实体 id 返回 */
  _trackingPointRef() {
    const hass = this._hass;
    if (!hass) return null;
    for (const st of Object.values(hass.states)) {
      const id = st.entity_id || "";
      if (!(id.startsWith("person.") || id.startsWith("device_tracker.") || id.startsWith("geo_location."))) continue;
      const la = Number(st.attributes?.latitude), lo = Number(st.attributes?.longitude);
      if (Number.isFinite(la) && Number.isFinite(lo)) return { lat: la, lng: lo, entityId: id };
    }
    return null;
  }

  _trackingPoint() {
    const r = this._trackingPointRef();
    return r ? { lat: r.lat, lng: r.lng } : null;
  }

  /* 主位置点：始终以静态家为准（卡片覆盖 → zone.home → HA 全局 config → 卡片 center）。
     人员 / 设备追踪只作为叠加标记，不再把家房子顶到追踪点；家房子永远可拖拽、可写回 zone.home。 */
  _primaryWgs84() {
    const home = this._homeWgs84();
    if (home) return { point: home, source: "home", entityId: "zone.home" };
    return null;
  }

  /* 任意一个有效定位点（家 → 追踪实体兜底），仅供底图/境内外纠偏判定取点，不参与家标记落点。 */
  _anyWgs84Point() {
    return this._homeWgs84() || this._trackingPoint() || null;
  }

  /* 默认高德；auto 为兼容旧配置的别名，等同高德。OSM / Esri 仅在用户手动指定时作为全球图源使用 */
  _resolvedBasemap() {
    const cfg = this._config || {};
    const bm = cfg.basemap || "amap";
    if (bm !== "auto") return BASEMAPS[bm] ? bm : "amap";
    return "amap";
  }

  /* 重置焦点：跳回 home 区域中心 + default_zoom，并暂停自动适配，避免下一帧又被 fit 走 */
  _resetFocus() {
    const cfg = this._config || {};
    const primary = this._primaryWgs84();
    if (!primary) return;
    let lat = primary.point.lat, lng = primary.point.lng;
    if (this._basemapShift) [lat, lng] = GCJ.wgs2gcj(lat, lng);
    this._didFit = true;
    this._engine._userMoved = false;
    this._engine.flyTo(lat, lng, Number(cfg.default_zoom) || 12);
  }

  /* HA 全局 config 的有效非默认坐标（服务器安装时记录的网络位置）；出厂默认坐标视为未设置 */
  _configHomePoint() {
    const conf = this._hass?.config;
    const lat = Number(conf?.latitude), lng = Number(conf?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !this._isDefaultHome(lat, lng)) {
      return { lat, lng };
    }
    return null;
  }

  /* 首次且家仍是出厂默认、用户还没在卡片里手填/拖拽过时，允许自动把家落到网络位置。
     预览/编辑态不写 HA 配置；本会话只自动同步一次，不反复弹权限或重复写回。 */
  _shouldAutoHome() {
    if (this._homeAutoSynced) return false;
    if (this._isPreviewCard() || this._inEditContext()) return false;
    const cfg = this._config || {};
    if (cfg.home_lat != null && cfg.home_lat !== "" && cfg.home_lng != null && cfg.home_lng !== "") return false;
    const home = this._hass?.states?.["zone.home"]?.attributes;
    const lat = Number(home?.latitude), lng = Number(home?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !this._isDefaultHome(lat, lng)) return false;
    return true;
  }

  /* 首次进入自动定位：优先 HA 服务器网络位置；服务器位置也缺时再退设备浏览器定位。
     写回 zone.home 后家房子落到该点，之后仍可拖拽 / 调半径。 */
  _autoLocateHome() {
    if (!this._shouldAutoHome()) return;
    const cfgPoint = this._configHomePoint();
    if (cfgPoint) {
      this._homeAutoSynced = true;
      this._syncHomeToZone(
        { latitude: cfgPoint.lat, longitude: cfgPoint.lng },
        "已按服务器位置定位到家"
      );
      return;
    }
    // 服务器位置也缺：退设备浏览器定位（需位置权限）；标记已尝试，避免每帧重复请求权限
    this._homeAutoSynced = true;
    this._locateHome();
  }

  /* 是否需要展示新用户引导：没有有效静态家坐标时提示手动设置家位置；
     预览/编辑态、本轮已手动关闭时不展示。 */
  _needsOnboard() {
    if (this._onboardDismissed) return false;
    if (this._isPreviewCard() || this._inEditContext()) return false;
    if (this._homeWgs84()) return false;
    return true;
  }

  _syncOnboard() {
    const bar = this.shadowRoot?.querySelector("[data-onboard]");
    if (!bar) return;
    bar.hidden = !this._needsOnboard();
  }

  /* 定位反馈文案：同时写到设置抽屉提示与引导条副文案（抽屉可能未打开） */
  _setLocationHint(t) {
    const hint = this.shadowRoot?.querySelector("[data-geo-hint]");
    if (hint) hint.textContent = t;
    const onboardMsg = this.shadowRoot?.querySelector("[data-onboard-msg]");
    if (onboardMsg) onboardMsg.textContent = t;
  }

  _render() {
    // 重建 DOM 会换掉引擎和弹层节点：取点状态一并复位，免得按钮亮着却点不动
    this._picking = false;
    this._pickDraft = null;
    // 重建会把引擎换掉：先记住旧视野，切底图/主题时不该把人踢回北京
    const prevView = this._engine
      ? {
          c: { ...this._engine.center },
          z: this._engine.zoom,
          moved: this._engine._userMoved,
          sel: this._engine._selectedEntity || null, // 重建后要恢复选中光环，否则详情页"选中却无光环"
        }
      : null;
    const cfg = this._config;
    const resolvedKey = this._resolvedBasemap();
    this._renderedBasemap = resolvedKey;
    const base = BASEMAPS[resolvedKey] || BASEMAPS.amap;
    const layout = this._layout = this._resolveLayout();
    const isFull = layout === LAYOUT.FULL;
    // 工具栏统一放右缘（对齐官方地图 UX；小卡片/手机窄屏不再换到左缘）
    const zoomSide = "right";
    // fill：sections 视图里也铺满（bleed 会接管实际铺满）
    const fill = cfg.fill === true;
    // host 高度策略统一走 _hostHeight()：全屏 100% / aspect auto / 显式 height px /
    // sections·grid·panel 填 100% / masonry·未知兜底 360px
    const h = this._hostHeight();
    // 内联压过外部对宿主的 height：仅在有明确值时设置，空串 = 让父级/网格决定
    if (typeof this.style !== "undefined") this.style.height = h || "";
    this._isFull = isFull;
    this._zoomSide = zoomSide;

    const titleHtml = cfg.title
      ? `<div class="cmc-title">${escapeHtml(cfg.title)}</div>` : "";
    const overlayOpen = this._panelOpen === true;
    // 手机（<=600px）走官方同款 ha-snap-bottom-sheet；宽屏保持左侧浮层
    const phone = this._isPhone();
    this._phone = phone;
    // 组件缺失时退回旧抽屉，避免整块内容失去定位掉到卡片底部
    let sheetOk;
    try { sheetOk = phone && !!window.customElements.get("ha-snap-bottom-sheet"); } catch { sheetOk = false; }
    this._sheetOk = sheetOk;
    // 该组件属于按需加载块：本卡片单独渲染时往往还没注册。
    // 先退回旧抽屉，等它被前端加载（如打开官方地图）后再自动升级成官方三档抽屉。
    if (phone && !sheetOk && !this._sheetWait) {
      this._sheetWait = true;
      try {
        window.customElements.whenDefined("ha-snap-bottom-sheet")
          .then(() => {
            this._sheetWait = false;
            if (this.isConnected && this._isPhone()) { this._render(); this._update(); }
          })
          .catch(() => { this._sheetWait = false; });
      } catch { this._sheetWait = false; }
    }
    // RTL：HA 的 dir 在文档根上，shadow 里用计算样式判断，给卡片加类做镜像
    let rtl;
    try { rtl = getComputedStyle(this).direction === "rtl"; } catch { rtl = false; }
    this._rtl = rtl;

    this.classList.toggle("cmc-preview", this._inEditContext());
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display:block;
          position:relative;
          height:${h};
          min-height:${isFull ? "0" : (cfg.height ? "0" : "300px")};
          ${(isFull || fill) ? "flex:1 1 0%; align-self:stretch; width:100%; min-height:0;" : ""}
          --cmc-radius: var(--ha-card-border-radius, 12px);
          --cmc-surface: var(--card-background-color, #fff);
          --cmc-text: var(--primary-text-color, #111);
          --cmc-sub: var(--secondary-text-color, #666);
          --cmc-divider: var(--divider-color, rgba(128,128,128,.22));
          --cmc-fill: var(--ha-color-fill-neutral-quiet-resting, rgba(128,128,128,.12));
          --cmc-shadow: var(--ha-box-shadow-m, 0 2px 8px rgba(0,0,0,.22));
        }
        /* ---- 真·全屏：脱离文档流铺满视口 ----
           sections 视图的 grid 格子是固定高度，panel 视图也可能不给卡片高度，
           靠 height:100% 永远突破不了。此处 position:fixed 直接跳出容器。 */
        :host(.cmc-bleed) {
          position:fixed !important;
          top:var(--header-height, 0px) !important;
          left:0 !important; right:0 !important; bottom:0 !important;
          width:auto !important; height:auto !important;
          min-height:0 !important; max-height:none !important;
          margin:0 !important; padding:0 !important;
          border-radius:0 !important;
          /* 必须高于 HA 侧栏（展开态会盖住面板）；同时保持低于全局弹层层级 */
          z-index:1200;
          background:var(--map-background-color, #121212);
        }
        :host(.cmc-bleed) .cmc-card {
          border-radius:0; border:none;
          height:100%; width:100%;
          background:var(--map-background-color, var(--cmc-map-bg));
        }
        /* 轨迹点悬停提示（v1.0.8）：跟随鼠标的极小浮层 */
        .cmc-tip {
          position:absolute; z-index:30; pointer-events:none; white-space:nowrap;
          padding:3px 7px; border-radius:6px; font-size:11.5px; line-height:1.3;
          font-variant-numeric:tabular-nums;
          background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121);
          box-shadow:0 2px 8px rgba(0,0,0,.28);
          transform:translate(-50%, -100%); transition:opacity .1s;
        }
        .cmc-tip[hidden] { display:none; }
        /* 操作结果提示（新建地点等）：底部居中、自动消失 */
        .cmc-tip.is-toast {
          left:50%; top:auto; bottom:44px; transform:translateX(-50%);
          max-width:80%; white-space:normal; padding:6px 12px; font-size:12.5px; z-index:40;
        }
        .cmc-card.is-aspect { height:auto; position:relative; }
        /* 地图外露基底（超宽屏两侧、极地上下、世界矩形之外）：用与海洋接近的中性海色，
           不再用近黑 #121212 露出黑边；暗/亮分档，卫星影像瓦片覆盖处不受影响。 */
        .cmc-card { --cmc-map-bg: #dbe7f1; }
        .cmc-card.is-dark { --cmc-map-bg: #182634; }
        .cmc-card {
          position:absolute; inset:0; overflow:hidden;
          border-radius:var(--cmc-radius);
          background:${isFull ? "var(--map-background-color, var(--cmc-map-bg))" : "var(--cmc-surface)"};
          ${isFull ? "border:none;" : "border:1px solid var(--ha-card-border-color, rgba(0,0,0,.12));"}
          box-sizing:border-box;
        }
        .cmc-map { position:absolute; inset:0; overflow:hidden; cursor:grab; }
        /* 选择器/编辑器预览缩略卡：不挂瓦片源、不拉任何底图位图，纯 CSS 静态占位，
           避免选择器网格里多张缩略图并发加载瓦片位图，把移动端 WebView 内存顶高 */
        .cmc-preview-badge {
          position:absolute; inset:0; display:flex; flex-direction:column;
          align-items:center; justify-content:center; gap:10px;
          background:
            linear-gradient(135deg, rgba(3,169,244,.10), rgba(88,166,240,.05)),
            var(--map-background-color, var(--cmc-map-bg));
          color:var(--cmc-sub, var(--primary-text-color, #888));
        }
        .cmc-preview-badge svg { width:40px; height:40px; opacity:.55; }
        .cmc-preview-badge .cmc-pb-title { font-size:13px; font-weight:500; opacity:.8; }
        /* ---- 暗色底图：高德/天地图没有暗色瓦片，用 CSS filter 近似（官方矢量图是双配色，
           栅格图只能这么来）。卫星影像与路况叠加带 .cmc-nofilter，不参与反色 ---- */
        .cmc-card.is-dark .cmc-layer:not(.cmc-nofilter) {
          filter: invert(1) hue-rotate(180deg) brightness(.88) contrast(.92) saturate(.75);
        }
        .cmc-map:active { cursor:grabbing; }
        .cmc-title {
          position:absolute; top:0; left:0; right:0; height:44px; z-index:12;
          display:flex; align-items:center; padding:0 16px; font-weight:500;
          font-size:18px; background:var(--cmc-surface); color:var(--cmc-text);
          box-shadow:var(--cmc-shadow);
        }
        /* ---- 控件：半透明黑底 + 白描边，深色地图上也清晰 ---- */
        .cmc-ctrl {
          position:absolute; z-index:14; display:flex; flex-direction:column; gap:6px;
          top:${cfg.title ? 56 : 8}px;
          ${zoomSide}:8px;
        }
        /* 官方：缩放组在最上，其余图标依次向下 */
        .cmc-ctrl > .cmc-ctrl-group + button { margin-top:2px; }
        .cmc-ctrl-group {
          display:flex; flex-direction:column;
          background:rgba(0,0,0,.55); border-radius:24px;
          box-shadow:0 1px 4px rgba(0,0,0,.4), inset 0 0 0 1px rgba(255,255,255,.12); overflow:hidden;
        }
        .cmc-ctrl-group > button + button { border-top:1px solid rgba(255,255,255,.15); border-radius:0; }
        .cmc-ctrl button {
          width:40px; height:40px; border:none; background:rgba(0,0,0,.55);
          color:#fff; cursor:pointer; display:flex; align-items:center;
          justify-content:center; padding:0; border-radius:20px;
          box-shadow:0 1px 4px rgba(0,0,0,.4), inset 0 0 0 1px rgba(255,255,255,.12);
          transition:background .15s;
          -webkit-tap-highlight-color:transparent;
        }
        .cmc-ctrl-group button { box-shadow:none; border-radius:0; background:transparent; }
        .cmc-ctrl button:hover { background:rgba(0,0,0,.75); }
        .cmc-ctrl button[aria-pressed="true"] { color:var(--primary-color, #03a9f4); }
        .cmc-ctrl svg { width:22px; height:22px; fill:currentColor; pointer-events:none; }
        /* ---- 比例尺：官方左下角白底小块 ---- */
        .cmc-scale {
          position:absolute; left:8px; bottom:8px; z-index:9;
          font-size:11px; color:#111; line-height:1;
          background:rgba(255,255,255,.9); padding:4px 6px; border-radius:3px;
          pointer-events:none; font-variant-numeric:tabular-nums;
          box-shadow:0 0 0 1px rgba(0,0,0,.12);
        }
        .cmc-scale .bar { height:5px; margin-top:3px; border:1px solid #111; border-top:none; }
        /* 新用户引导条：未设家且无追踪/定位结果时，引导点按钮定位到当前位置 */
        .cmc-onboard {
          position:absolute; top:12px; left:50%; transform:translateX(-50%); z-index:20;
          display:flex; align-items:center; gap:10px; max-width:calc(100% - 24px);
          padding:10px 12px; border-radius:12px;
          background:var(--card-background-color,#fff); color:var(--primary-text-color,#212121);
          border:1px solid var(--cmc-divider, rgba(0,0,0,.08));
          box-shadow:0 2px 10px rgba(0,0,0,.28);
        }
        .cmc-onboard[hidden] { display:none; }
        .cmc-onboard-tx { display:flex; flex-direction:column; gap:2px; min-width:0; }
        .cmc-onboard-title { font-size:13px; font-weight:600; }
        .cmc-onboard-msg { font-size:11.5px; color:var(--cmc-sub,#666); }
        .cmc-onboard-btn {
          flex:none; border:none; background:var(--primary-color,#03a9f4); color:#fff;
          border-radius:8px; padding:7px 12px; font-size:12.5px; font-family:inherit;
          cursor:pointer; white-space:nowrap;
        }
        .cmc-onboard-close {
          flex:none; border:none; background:none; color:var(--cmc-sub,#666);
          font-size:16px; line-height:1; cursor:pointer; padding:4px;
        }
        @media (max-width:600px) { .cmc-onboard { flex-wrap:wrap; top:8px; } }
        /* 选择器/编辑器预览模式：隐藏底部面板、浮钮、缩放控件、比例尺——只留地图本体 */
        :host(.cmc-preview) .cmc-panel,
        :host(.cmc-preview) .cmc-panel-btn,
        :host(.cmc-preview) .cmc-ctrl,
        :host(.cmc-preview) .cmc-scale,
        :host(.cmc-preview) .cmc-onboard,
        :host(.cmc-preview) [data-fs] { display:none !important; }
        /* 桌面左侧面板展开时把比例尺顶上去，别被压住；手机端见顶部居中规则，不受此影响 */
        .cmc-card:has(.cmc-panel.open.dock-bottom) .cmc-scale { bottom:45%; transition:bottom .28s ease; }
        /* ---- 标记：官方 48px 圆角方块 + 白边 ---- */
        .cmc-marker img { width:44px; height:44px; border-radius:50%; border:3px solid #fff; box-shadow:0 1px 4px rgba(0,0,0,.4); object-fit:cover; display:block; }
        .cmc-marker.is-offline img,
        .cmc-marker.is-offline .cmc-fallback { filter:grayscale(1); opacity:.6; }
        /* 选中高亮：官方聚焦实体时标记带主题色光环 */
        .cmc-marker.is-selected img,
        .cmc-marker.is-selected .cmc-fallback {
          border-color:var(--primary-color, #03a9f4);
          box-shadow:0 0 0 5px color-mix(in srgb, var(--primary-color, #03a9f4) 30%, transparent), 0 1px 4px rgba(0,0,0,.4);
        }
        /* 长按进入可拖状态（防误触）：给 home 标记一个明确的高亮反馈 */
        .cmc-marker.cmc-armed img,
        .cmc-marker.cmc-armed .cmc-fallback {
          border-color:var(--accent-color, #ffb300);
          box-shadow:0 0 0 6px color-mix(in srgb, var(--accent-color, #ffb300) 35%, transparent), 0 1px 6px rgba(0,0,0,.5);
        }
        /* 半径手柄被长按 arm 时同步高亮（SVG 圆） */
        svg .cmc-radius-handle.cmc-armed,
        .cmc-radius-handle.cmc-armed { filter:drop-shadow(0 0 4px var(--accent-color, #ffb300)); }
        /* 图标内部禁止 flex 拉伸：ha-icon / img 都会被父级叠加居中，压到文字行上 */
        .cmc-marker > *:first-child { flex:0 0 auto; }
        .cmc-marker .cmc-fallback {
          width:44px; height:44px; margin:0 auto; border-radius:50%; border:3px solid #fff;
          --mdc-icon-size:22px; box-sizing:border-box;
          box-shadow:0 1px 4px rgba(0,0,0,.4); display:flex; align-items:center; justify-content:center;
          font-size:18px; background:#58a6f0; color:#fff;
        }
        .cmc-marker .cmc-label {
          margin-top:3px; font-size:11px; color:#fff; display:inline-block;
          background:rgba(0,0,0,.55); padding:1px 6px; border-radius:8px;
          white-space:nowrap; max-width:120px; overflow:hidden; text-overflow:ellipsis;
        }
        /* 名称与状态各自成行：inline-block 会让两段文字并排，垂直居中的 padding 叠加后
           下层被地图瓦片盖住（父级只有 44px 图标的视觉空间，靠容器自动高度撑开） */
        .cmc-marker .cmc-label-sub {
          display:block; width:fit-content; max-width:120px; margin:1px auto 0;
          font-size:10px; line-height:1.35; padding:0 5px; border-radius:7px;
          white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
          background:rgba(0,0,0,.42); opacity:.9;
        }
        .cmc-marker .cmc-label-sub:empty { display:none; }
        .cmc-home { font-size:30px; --mdc-icon-size:30px; color:#ff9800; filter:drop-shadow(0 1px 2px rgba(0,0,0,.5)); }
        .cmc-cluster-avatar {
          width:34px; height:34px; border-radius:50%; border:3px solid #58a6f0;
          box-sizing:border-box; background:var(--cmc-surface);
          display:flex; align-items:center; justify-content:center;
          font-size:13px; font-weight:600; color:var(--cmc-text);
          box-shadow:0 1px 4px rgba(0,0,0,.4); overflow:hidden;
        }
        .cmc-cluster-count {
          min-width:34px; height:34px; padding:0 7px; box-sizing:border-box; border-radius:17px;
          background:var(--cmc-surface); color:var(--cmc-text); font-size:13px; font-weight:600;
          display:flex; align-items:center; justify-content:center;
          box-shadow:0 1px 4px rgba(0,0,0,.4); border:2px solid var(--cmc-surface);
        }
        .cmc-panel-btn {
          position:absolute; z-index:19; top:12px; left:12px;
          width:44px; height:44px; border-radius:22px; border:none;
          background:rgba(0,0,0,.55); color:#fff;
          box-shadow:0 1px 4px rgba(0,0,0,.4), inset 0 0 0 1px rgba(255,255,255,.12); cursor:pointer;
          display:flex; align-items:center; justify-content:center;
          padding:0; transition:opacity .2s ease, transform .28s ease;
        }
        .cmc-panel-btn svg { width:22px; height:22px; fill:currentColor; }
        .cmc-panel-btn.hide { opacity:0; pointer-events:none; transform:scale(.6); }
        .cmc-panel-btn:hover { filter:brightness(1.08); }
        /* 手机：抽屉完全隐藏，只留左下角圆形按钮（对齐官方）；
           比例尺固定顶部居中（顶部标题栏不占位置，左右缩放控件不冲突） */
        @media (max-width: 600px) {
          .cmc-panel-btn { top:auto; bottom:16px; left:10px; }
          .cmc-scale { left:50%; transform:translateX(-50%); top:10px; bottom:auto; }
        }

        .cmc-attribution { color:var(--cmc-sub); }

        /* ================= 概览面板（对齐官方 底部抽屉 / 左侧浮层） ================= */
        .cmc-panel {
          position:absolute; z-index:20; box-sizing:border-box;
          background:var(--cmc-surface); color:var(--cmc-text);
          box-shadow:var(--cmc-shadow);
          display:flex; flex-direction:column;
          transition:transform .28s ease, max-height .28s ease;
        }
        /* 桌面/面板视图：左侧浮层卡片 */
        .cmc-panel.dock-auto {
          top:12px; left:12px; width:min(340px, calc(100% - 24px));
          max-height:calc(100% - 24px); border-radius:16px; overflow:hidden;
          transform:translateX(calc(-100% - 16px));
        }
        .cmc-panel.dock-auto.open { transform:none; }
        /* 官方：窄屏（手机）改成底部抽屉 */
        @media (max-width: 600px) {
          .cmc-panel.dock-auto {
            top:auto; left:0; right:0; bottom:0; width:auto;
            border-radius:16px 16px 0 0;
            height:max(120px, min(280px, 62%));
            transform:translateY(100%);
          }
          .cmc-panel.dock-auto.open { transform:none; top:45%; height:auto; }
        }
        /* 底部抽屉（紧凑卡片 / 手机全屏共用）：高度不超过卡片 70% */
        .cmc-panel.dock-bottom {
          left:0; right:0; bottom:0; top:auto; border-radius:16px 16px 0 0;
          height:max(120px, min(280px, 62%));
        }
        .cmc-panel.dock-bottom.open { top:45%; height:auto; }
        /* 详情页（最近活动）内容更高：紧凑卡片里也把抽屉抬高一点，别只剩两行 */
        .cmc-panel.dock-bottom.open.is-detail { top:18%; }
        .cmc-panel.dock-bottom:not(.open) { transform:translateY(100%); }
        /* 手机：内容交给官方 ha-snap-bottom-sheet 定位/拖拽，容器只负责排版 */
        .cmc-panel.in-sheet {
          position:static; width:auto; max-height:none; height:auto;
          border-radius:0; box-shadow:none; background:var(--cmc-surface);
          transform:none; transition:none;
        }
        .cmc-panel.in-sheet .cmc-panel-handle { display:none; }
        /* 桌面非抽屉模式：不需要拖拽把手 */
        .cmc-panel:not(.in-sheet) .cmc-panel-handle { display:none; }
        /* RTL：左侧浮层镜像到右侧（官方面板同样按 dir 镜像） */
        .cmc-card.is-rtl .cmc-panel.dock-auto {
          left:auto; right:12px; transform:translateX(calc(100% + 16px));
        }
        .cmc-card.is-rtl .cmc-panel.dock-auto.open { transform:none; }
        .cmc-card.is-rtl .cmc-panel-btn { left:auto; right:12px; }
        .cmc-card.is-rtl .cmc-item, .cmc-card.is-rtl .cmc-det-name,
        .cmc-card.is-rtl .cmc-det-sub, .cmc-card.is-rtl .cmc-act-hl { text-align:right; }
        .cmc-panel-handle {
          flex:none; height:20px; display:flex; align-items:center; justify-content:center;
          cursor:pointer; touch-action:none;
        }
        .cmc-panel-handle::before {
          content:""; width:32px; height:4px; border-radius:2px; background:var(--cmc-divider);
        }
        .cmc-panel-h {
          flex:none; display:flex; align-items:center; gap:8px;
          padding:0 12px 8px;
        }
        /* 面板内的每个子视图自己撑满并滚动（列表 / 详情 / 设置） */
        .cmc-panel > [data-view]:not([hidden]) {
          display:flex; flex-direction:column; flex:1; min-height:0;
        }
        .cmc-tabs {
          position:relative; flex:1; display:flex; gap:4px; padding:4px;
          border-radius:12px; background:var(--cmc-fill);
        }
        .cmc-tabs .pill {
          position:absolute; top:4px; bottom:4px; border-radius:9px;
          background:var(--cmc-surface); box-shadow:0 1px 3px rgba(0,0,0,.18);
          transition:left .2s ease, width .2s ease;
        }
        .cmc-tabs button {
          position:relative; flex:1; min-width:0; border:none; margin:0; padding:8px 6px;
          border-radius:9px; background:none; cursor:pointer; font-family:inherit;
          font-size:14px; font-weight:500; color:var(--cmc-sub);
          transition:color .18s; -webkit-tap-highlight-color:transparent;
        }
        .cmc-tabs button[aria-selected="true"] { color:var(--cmc-text); }
        .cmc-tabs button:disabled { opacity:.4; cursor:default; }
        .cmc-panel-close {
          flex:none; width:36px; height:36px; border:none; background:none;
          color:var(--cmc-sub); cursor:pointer; border-radius:18px; display:flex;
          align-items:center; justify-content:center;
        }
        .cmc-panel-close[hidden] { display:none; }   /* 覆盖上面的 display:flex，否则 hidden 不生效 */
        .cmc-panel-close:hover { background:var(--cmc-fill); }
        .cmc-panel-close svg { width:20px; height:20px; fill:currentColor; }
        .cmc-list { flex:1; min-height:0; overflow-y:auto; padding:0 8px 12px; -webkit-overflow-scrolling:touch; }
        .cmc-item { color:var(--cmc-text); }
        .cmc-item-av {
          flex:none; width:40px; height:40px; border-radius:50%; overflow:hidden;
          display:flex; align-items:center; justify-content:center;
          background:var(--cmc-fill); color:var(--cmc-sub);
          font-size:16px; font-weight:600;
        }
        .cmc-item-av img { width:100%; height:100%; object-fit:cover; display:block; }
        .cmc-item-av ha-icon { --mdc-icon-size:22px; }
        .cmc-empty {
          padding:28px 12px; text-align:center; font-size:13px; color:var(--cmc-sub);
        }

        /* ================= 实体详情 + 最近活动（对齐官方 hui-map-overview） ================= */
        .cmc-det-hd { flex:1; min-width:0; display:flex; flex-direction:column; gap:1px; }
        .cmc-det-name { font-size:15px; font-weight:600; color:var(--cmc-text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .cmc-det-sub { font-size:12px; color:var(--cmc-sub); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .cmc-act { flex:1; min-height:0; padding:0 14px 12px; overflow-y:auto; -webkit-overflow-scrolling:touch; }
        .cmc-act-h {
          display:flex; align-items:center; gap:8px; padding:10px 0 6px;
          font-size:13px; font-weight:600; color:var(--cmc-sub);
        }
        .cmc-act-h svg { width:16px; height:16px; fill:currentColor; }
        .cmc-act-body { display:flex; flex-direction:column; }
        .cmc-act-empty { font-size:12.5px; color:var(--cmc-sub); padding:4px 0 8px; }
        .cmc-act-row {
          display:flex; align-items:center; gap:10px; padding:8px 0;
        }
        .cmc-act-row + .cmc-act-row { border-top:1px solid var(--cmc-divider); }
        .cmc-act-av {
          flex:none; width:32px; height:32px; border-radius:50%; overflow:hidden;
          display:flex; align-items:center; justify-content:center;
          background:var(--cmc-fill); color:var(--cmc-sub); font-size:13px; font-weight:600;
        }
        .cmc-act-av img { width:100%; height:100%; object-fit:cover; display:block; }
        .cmc-act-tx { min-width:0; display:flex; flex-direction:column; gap:1px; }
        .cmc-act-hl { font-size:13.5px; color:var(--cmc-text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .cmc-act-when { font-size:11.5px; color:var(--cmc-sub); font-variant-numeric:tabular-nums; }
        .cmc-act-more {
          border:none; background:none; cursor:pointer; font-family:inherit;
          color:var(--primary-color, #03a9f4); font-size:13px; padding:8px 0 4px; text-align:left;
        }

        /* ================= 找车 / 找人罗盘 ================= */
        .cmc-compass { flex:none; display:flex; flex-direction:column; align-items:center; gap:10px; padding:10px 14px 12px; border-top:1px solid var(--cmc-divider); }
        .cmc-cmp-top { display:flex; align-items:center; gap:10px; min-height:28px; }
        .cmc-cmp-dist { font-size:26px; font-weight:700; color:var(--cmc-text); font-variant-numeric:tabular-nums; }
        .cmc-cmp-badge { font-size:12px; color:var(--cmc-sub); border:1px solid var(--cmc-divider); border-radius:999px; padding:3px 10px; }
        .cmc-cmp-dial { position:relative; width:176px; height:176px; }
        .cmc-cmp-ring { position:absolute; inset:0; border:1.5px dashed var(--cmc-divider); border-radius:50%; transition:transform .18s linear; }
        .cmc-cmp-n { position:absolute; top:6px; left:50%; transform:translateX(-50%); font-size:12px; font-weight:700; color:var(--cmc-sub); }
        .cmc-cmp-tgt { position:absolute; left:50%; top:50%; width:34px; height:34px; margin:-17px 0 0 -17px; display:flex; align-items:center; justify-content:center; background:var(--cmc-surface); border:1px solid var(--cmc-divider); border-radius:50%; color:var(--primary-color,#03a9f4); }
        .cmc-cmp-tgt svg { width:18px; height:18px; fill:currentColor; }
        .cmc-cmp-arrow { position:absolute; inset:18px; width:calc(100% - 36px); height:calc(100% - 36px); fill:var(--primary-color,#03a9f4); transition:transform .18s linear; filter:drop-shadow(0 2px 4px rgba(0,0,0,.25)); }
        .cmc-cmp-modes { display:flex; gap:8px; }
        .cmc-cmp-mode { border:1px solid var(--cmc-divider); background:var(--cmc-surface); color:var(--cmc-sub); border-radius:999px; padding:6px 14px; font-size:12.5px; cursor:pointer; font-family:inherit; }
        .cmc-cmp-mode.is-on { border-color:var(--primary-color,#03a9f4); color:var(--primary-color,#03a9f4); }
        .cmc-cmp-note { font-size:11.5px; color:var(--cmc-sub); text-align:center; line-height:1.5; min-height:16px; }
        .cmc-compass.is-empty .cmc-cmp-top,
        .cmc-compass.is-empty .cmc-cmp-dial,
        .cmc-compass.is-empty .cmc-cmp-modes { display:none; }
        .cmc-cmp-empty { display:flex; align-items:center; justify-content:center; gap:8px; font-size:12.5px; color:var(--cmc-sub); text-align:center; padding:6px 0; }
        .cmc-cmp-empty svg { width:18px; height:18px; fill:currentColor; flex:0 0 auto; }

        /* ================= 设置面板（复用同一容器） ================= */
        .cmc-set-b { flex:1; min-height:0; overflow-y:auto; padding:4px 14px 14px; display:flex; flex-direction:column; gap:12px; }
        .cmc-set-b label { display:flex; flex-direction:column; gap:5px; font-size:12px; color:var(--cmc-sub); }
        .cmc-set-b label.chk { flex-direction:row; align-items:center; justify-content:space-between; gap:8px; font-size:14px; color:var(--cmc-text); }
        .cmc-set-b label.chk input { width:18px; height:18px; accent-color:var(--primary-color,#03a9f4); }
        .cmc-set-b select, .cmc-set-b input[type=text] {
          width:100%; box-sizing:border-box; padding:9px 10px; border-radius:10px;
          border:1px solid var(--cmc-divider); font-size:14px; font-family:inherit;
          background:var(--cmc-surface); color:var(--cmc-text);
        }
        .cmc-set-f {
          flex:none; padding:10px 14px; border-top:1px solid var(--cmc-divider);
          display:flex; align-items:center; justify-content:space-between; gap:8px;
          font-size:11px; color:var(--cmc-sub);
        }
        .cmc-set-sec { border:1px solid var(--cmc-divider); border-radius:12px; padding:10px 12px; display:flex; flex-direction:column; gap:10px; }
        .cmc-set-sec-h { font-size:13px; font-weight:600; color:var(--cmc-text); display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .cmc-set-count { font-size:11px; font-weight:400; color:var(--cmc-sub); }
        .cmc-set-row { display:flex; gap:10px; }
        .cmc-set-row label { flex:1; min-width:0; }
        .cmc-set-actions { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
        .cmc-set-actions button { border:1px solid var(--cmc-divider); background:none; color:var(--cmc-text); border-radius:8px; padding:6px 10px; font-size:12px; font-family:inherit; cursor:pointer; }
        .cmc-set-hint { font-size:11.5px; color:var(--cmc-sub); }
        .cmc-set-b input[type=number] {
          width:100%; box-sizing:border-box; padding:9px 10px; border-radius:10px;
          border:1px solid var(--cmc-divider); font-size:14px; font-family:inherit;
          background:var(--cmc-surface); color:var(--cmc-text);
        }
        .cmc-ent-list { display:flex; flex-direction:column; gap:2px; max-height:260px; overflow-y:auto; }
        .cmc-ent-group { font-size:11px; font-weight:600; color:var(--cmc-sub); padding:8px 0 2px; }
        .cmc-set-b .cmc-ent {
          display:flex; flex-direction:row; align-items:center; gap:8px; padding:6px 0;
          font-size:13px; color:var(--cmc-text); cursor:pointer;
        }
        .cmc-ent input { width:17px; height:17px; flex:none; accent-color:var(--primary-color,#03a9f4); }
        .cmc-ent-n { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .cmc-ent-id { flex:none; max-width:46%; font-size:11px; color:var(--cmc-sub); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .cmc-set-f button {
          border:1px solid var(--cmc-divider); background:none; cursor:pointer;
          border-radius:8px; padding:5px 10px; font-size:12px; font-family:inherit;
          color:var(--cmc-text);
        }
        /* 取点模式（卡片内添加地点）：十字光标 + 顶部提示条 + 居中表单 */
        .cmc-card.is-picking .cmc-map { cursor: crosshair; }
        /* 矮卡片：竖排工具条整体收窄；极矮时藏掉「锁定家位置」，避免最后一个按钮被 overflow 裁掉 */
        .cmc-card.is-short .cmc-ctrl { gap:4px; }
        .cmc-card.is-short .cmc-ctrl button { width:34px; height:34px; border-radius:17px; }
        .cmc-card.is-short .cmc-ctrl button svg { width:18px; height:18px; }
        .cmc-card.is-tiny .cmc-ctrl button { width:30px; height:30px; border-radius:15px; }
        .cmc-card.is-tiny .cmc-ctrl button svg { width:16px; height:16px; }
        .cmc-card.is-tiny .cmc-ctrl [data-lock] { display:none; }
        .cmc-pick-hint {
          position:absolute; top:10px; left:50%; transform:translateX(-50%); z-index:6;
          display:flex; align-items:center; gap:8px; padding:6px 8px 6px 14px;
          background:var(--cmc-surface); color:var(--cmc-text);
          border-radius:999px; box-shadow:var(--cmc-shadow); font-size:13px;
        }
        .cmc-pick-hint[hidden] { display:none; }
        .cmc-pick-hint button {
          border:0; background:var(--cmc-fill); color:var(--cmc-text); font:inherit;
          font-size:12px; border-radius:999px; padding:4px 10px; cursor:pointer;
        }
        .cmc-place {
          position:absolute; inset:0; z-index:9; display:flex; align-items:flex-end; justify-content:center;
          padding:10px; pointer-events:none;   /* 表单不挡地图：点地图可以直接换位置 */
        }
        .cmc-place[hidden] { display:none; }
        .cmc-place-b {
          pointer-events:auto;
          width:min(340px,100%); max-height:calc(100% - 4px); overflow:auto;
          padding:12px 14px; display:flex; flex-direction:column; gap:7px;
          background:var(--cmc-surface); color:var(--cmc-text);
          border-radius:var(--cmc-radius); box-shadow:0 6px 22px rgba(0,0,0,.3); font-size:13px;
        }
        .cmc-place-check { display:flex; align-items:center; gap:6px; color:var(--cmc-text); font-size:12.5px; }
        .cmc-place-check i { font-style:normal; color:var(--cmc-sub); font-size:11.5px; }
        .cmc-place-tip { font-size:11.5px; color:var(--cmc-sub); }
        .cmc-place-h { font-size:14px; font-weight:600; }
        .cmc-place-row { display:flex; align-items:center; gap:8px; }
        .cmc-place-row > span { width:32px; flex:none; color:var(--cmc-sub); }
        .cmc-place-row input {
          flex:1; min-width:0; padding:6px 8px; font:inherit;
          color:var(--cmc-text); background:var(--cmc-surface);
          border:1px solid var(--cmc-divider); border-radius:8px;
        }
        .cmc-place-row i { font-style:normal; color:var(--cmc-sub); }
        .cmc-place-coord { font-size:12px; color:var(--cmc-sub); font-variant-numeric:tabular-nums; }
        .cmc-place-dist { font-size:12px; color:var(--cmc-sub); }
        .cmc-place-dist[hidden] { display:none; }
        /* 地址候选：一次查回多条同名/多门牌时让人自己挑 */
        .cmc-geo-list {
          display:flex; flex-direction:column; gap:4px; max-height:132px; overflow:auto;
          padding:4px; border-radius:10px; background:var(--cmc-fill);
        }
        .cmc-geo-list[hidden] { display:none; }
        .cmc-geo-item {
          display:flex; flex-direction:column; gap:2px; text-align:left; cursor:pointer;
          padding:6px 8px; font:inherit; color:var(--cmc-text);
          background:var(--cmc-surface); border:1px solid var(--cmc-divider); border-radius:8px;
        }
        .cmc-geo-item i { font-style:normal; font-size:11.5px; color:var(--cmc-sub); }
        .cmc-geo-item[aria-current="true"] { border-color:var(--primary-color,#03a9f4); }
        /* 未配置 Key 的一次性提示（可关闭，关闭后不再弹） */
        .cmc-place-keytip {
          display:flex; align-items:flex-start; gap:8px; font-size:12px; line-height:1.5;
          padding:8px 10px; border-radius:10px; color:var(--cmc-text);
          background:var(--cmc-fill); border:1px solid var(--cmc-divider);
        }
        .cmc-place-keytip[hidden] { display:none; }
        .cmc-place-keytip span { flex:1; min-width:0; }
        .cmc-place-keytip button {
          flex:0 0 auto; padding:2px 8px; font:inherit; font-size:12px; cursor:pointer;
          border-radius:6px; border:1px solid var(--cmc-divider);
          background:transparent; color:var(--primary-color,#03a9f4);
        }
        .cmc-place-snap { font-size:12px; color:var(--primary-color,#03a9f4); }
        .cmc-place-snap[hidden] { display:none; }
        /* 删除地点的确认条（详情页内联，不弹独立窗口） */
        .cmc-delbar {
          display:flex; flex-direction:column; gap:8px; margin:0 12px 8px;
          padding:10px 12px; border-radius:10px; font-size:12.5px;
          background:var(--cmc-fill); color:var(--cmc-text);
        }
        .cmc-delbar[hidden] { display:none; }
        .cmc-det-occ {
          margin:0 12px 8px; padding:8px 10px; border-radius:10px; font-size:12.5px;
          background:var(--cmc-fill); color:var(--cmc-text);
        }
        .cmc-det-occ[hidden] { display:none; }
        .cmc-det-occ b { font-weight:500; }
        .cmc-set-btn {
          margin-top:6px; padding:6px 12px; font:inherit; font-size:13px; cursor:pointer;
          border-radius:8px; color:var(--primary-color,#03a9f4);
          background:transparent; border:1px solid var(--cmc-divider);
        }
        .cmc-editbar {
          display:flex; flex-direction:column; gap:6px; margin:0 12px 8px;
          padding:10px 12px; border-radius:10px; background:var(--cmc-fill);
        }
        .cmc-editbar[hidden] { display:none; }
        .cmc-editbar .cmc-place-row { display:flex; align-items:center; gap:8px; font-size:12.5px; }
        .cmc-editbar .cmc-place-row span { width:34px; color:var(--cmc-sub); flex:none; }
        .cmc-editbar .cmc-place-row input {
          flex:1; min-width:0; padding:5px 8px; font:inherit; border-radius:8px;
          color:var(--cmc-text); background:var(--cmc-card,#fff); border:1px solid var(--cmc-divider);
        }
        .cmc-editbar .cmc-place-row i { color:var(--cmc-sub); font-style:normal; flex:none; }
        .cmc-editbar .cmc-place-err { color:var(--error-color,#db4437); font-size:12px; }
        .cmc-editbar .cmc-place-err[hidden] { display:none; }
        .cmc-editbar .cmc-place-ok { color:#fff; background:var(--primary-color,#03a9f4); border-color:transparent; }
        .cmc-delbar-f { display:flex; justify-content:flex-end; gap:8px; }
        .cmc-delbar-occ { color:#e8a33d; }
        .cmc-delbar-occ[hidden] { display:none; }
        .cmc-delbar-f button {
          padding:5px 12px; font:inherit; cursor:pointer; border-radius:8px;
          color:var(--cmc-text); background:transparent; border:1px solid var(--cmc-divider);
        }
        .cmc-delbar-f .cmc-delbar-yes {
          color:#fff; background:var(--error-color,#db4437); border-color:transparent;
        }
        .cmc-place-err { font-size:12px; color:var(--error-color,#db4437); }
        .cmc-place-err[hidden] { display:none; }
        .cmc-place-f { display:flex; justify-content:flex-end; gap:8px; margin-top:2px; }
        .cmc-place-f button {
          padding:6px 14px; font:inherit; cursor:pointer; border-radius:8px;
          color:var(--cmc-text); background:transparent; border:1px solid var(--cmc-divider);
        }
        .cmc-place-f .cmc-place-ok {
          color:var(--text-primary-color,#fff); background:var(--primary-color,#03a9f4); border-color:transparent;
        }
      </style>
      <div class="cmc-card${rtl ? " is-rtl" : ""}">
        <div class="cmc-tip" hidden></div>
        ${titleHtml}
        <div class="cmc-map"></div>

        <div class="cmc-onboard" data-onboard hidden>
          <div class="cmc-onboard-tx">
            <div class="cmc-onboard-title">还没有设置家位置</div>
            <div class="cmc-onboard-msg" data-onboard-msg>点按钮用浏览器定位，把家标到这里；也可在设置里手动填经纬度</div>
          </div>
          <button class="cmc-onboard-btn" data-onboard-locate>定位到我的位置</button>
          <button class="cmc-onboard-close" data-onboard-close aria-label="关闭引导">×</button>
        </div>

        <div class="cmc-ctrl">
          <div class="cmc-ctrl-group">
            <button data-z="1" aria-label="放大"><svg viewBox="0 0 24 24"><path d="${ICONS.plus}"/></svg></button>
            <button data-z="-1" aria-label="缩小"><svg viewBox="0 0 24 24"><path d="${ICONS.minus}"/></svg></button>
          </div>
          <button data-fit aria-label="显示全部" title="显示全部"><svg viewBox="0 0 24 24"><path d="${ICONS.focus}"/></svg></button>
          <button data-cluster aria-label="切换分组" title="切换分组" aria-pressed="${cfg.show_cluster !== false}"><svg viewBox="0 0 24 24"><path d="${cfg.show_cluster !== false ? ICONS.cluster : ICONS.clusterOff}"/></svg></button>
          <button data-reset-focus aria-label="重置焦点" title="重置焦点"><svg viewBox="0 0 24 24"><path d="${ICONS.resetFocus}"/></svg></button>
          ${this._isPreviewCard() ? "" : `<button data-add-place aria-label="添加地点" title="添加地点" aria-pressed="false"><svg viewBox="0 0 24 24"><path d="${ICONS.addPlace}"/></svg></button>`}
          <button data-gear aria-label="地图设置" title="地图设置"><svg viewBox="0 0 24 24"><path d="${ICONS.cog}"/></svg></button>
          <button data-lock aria-label="解锁家位置" title="解锁家位置" aria-pressed="true"><svg viewBox="0 0 24 24"><path d="${ICONS.lock}"/></svg></button>
          <button data-fs aria-label="全屏" title="全屏" aria-pressed="false"><svg viewBox="0 0 24 24"><path d="${ICONS.fullscreen}"/></svg></button>
        </div>

        <div class="cmc-pick-hint" data-pick-hint hidden>
          <span>轻点地图选择位置，长按可反查地址</span>
          <button data-pick-cancel type="button">取消</button>
        </div>

        <div class="cmc-place" data-place hidden>
          <div class="cmc-place-b" role="dialog" aria-label="添加地点">
            <div class="cmc-place-h">添加地点</div>
            <label class="cmc-place-row"><span>名称</span><input data-place-name type="text" maxlength="50" placeholder="例如：公司"></label>
            <label class="cmc-place-row"><span>图标</span><input data-place-icon type="text" placeholder="mdi:map-marker（可留空）"></label>
            <label class="cmc-place-row"><span>地址</span><input data-place-addr type="text" placeholder="输入地址后回车或点「查」"></label>
            <label class="cmc-place-row"><span></span><button type="button" class="cmc-set-btn" data-place-geo>查地址坐标</button></label>
            <div class="cmc-geo-list" data-place-geo-list hidden></div>
            <div class="cmc-place-keytip" data-place-keytip hidden>
              <span>还没填高德「Web 服务」Key：地图设置 → 取点。填好后可直接敲地址回车，或长按地图反查。</span>
              <button type="button" data-place-keytip-x>知道了</button>
            </div>
            <label class="cmc-place-row"><span>坐标</span><input data-place-ll type="text" inputmode="decimal" placeholder="lat,lng 可直接粘贴"></label>
            <label class="cmc-place-row"><span>半径</span><input data-place-radius type="number" min="20" max="100000" step="10" value="100"><i>米</i></label>
            <label class="cmc-place-check"><input data-place-home type="checkbox"><span>设为家位置</span><i>只移动「我的家」，不新建区域</i></label>
            <div class="cmc-place-coord" data-place-coord></div>
            <div class="cmc-place-dist" data-place-dist></div>
            <div class="cmc-place-snap" data-place-snap hidden></div>
            <div class="cmc-place-tip">想换位置？直接再点地图即可</div>
            <div class="cmc-place-err" data-place-err hidden></div>
            <div class="cmc-place-f">
              <button data-place-cancel type="button">取消</button>
              <button class="cmc-place-ok" data-place-ok type="button">创建</button>
            </div>
          </div>
        </div>

        <div class="cmc-scale" aria-hidden="true"></div>

        <button class="cmc-panel-btn${overlayOpen ? " hide" : ""}" data-panel-btn aria-label="打开面板" title="打开面板">
          <svg viewBox="0 0 24 24"><path d="${ICONS.people}"/></svg>
        </button>
        ${sheetOk ? `<ha-snap-bottom-sheet data-sheet min-height="56" label="地图概览">` : ""}
        <div class="cmc-panel ${sheetOk ? "in-sheet" : `dock-${isFull ? "auto" : "bottom"}${overlayOpen ? " open" : ""}`}" data-panel>          <div class="cmc-panel-handle" data-handle></div>
          <div data-view="list">
            <div class="cmc-panel-h">
              <div class="cmc-tabs" role="tablist" aria-label="地图概览分组">
                <span class="pill" aria-hidden="true"></span>
                <button type="button" role="tab" id="cmc-tab-people" aria-controls="cmc-tabpanel" aria-selected="true" tabindex="0" data-tab="people">人</button>
                <button type="button" role="tab" id="cmc-tab-devices" aria-controls="cmc-tabpanel" aria-selected="false" tabindex="-1" data-tab="devices">设备</button>
                <button type="button" role="tab" id="cmc-tab-zones" aria-controls="cmc-tabpanel" aria-selected="false" tabindex="-1" data-tab="zones">区域</button>
              </div>
              <button class="cmc-panel-close" data-panel-close aria-label="收起">
                <svg viewBox="0 0 24 24"><path d="${ICONS.minus}"/></svg>
              </button>
            </div>
            <div class="cmc-list" id="cmc-tabpanel" role="tabpanel" aria-labelledby="cmc-tab-people" data-list></div>
          </div>
          <div data-view="detail" hidden>
            <div class="cmc-panel-h">
              <button class="cmc-panel-close" data-detail-back aria-label="返回列表">
                <svg viewBox="0 0 24 24"><path d="${ICONS.chevronLeft}"/></svg>
              </button>
              <span class="cmc-det-hd">
                <span class="cmc-det-name" data-det-name></span>
                <span class="cmc-det-sub" data-det-sub></span>
              </span>
              <button class="cmc-panel-close" data-det-nav aria-label="导航" title="导航" hidden>
                <svg viewBox="0 0 24 24"><path d="${ICONS.nav}"/></svg>
              </button>
              <button class="cmc-panel-close" data-det-set aria-label="实体设置" title="实体设置" hidden>
                <svg viewBox="0 0 24 24"><path d="${ICONS.cog}"/></svg>
              </button>
              <button class="cmc-panel-close" data-det-edit aria-label="编辑这个地点" title="编辑这个地点" hidden>
                <svg viewBox="0 0 24 24"><path d="${ICONS.pencil}"/></svg>
              </button>
              <button class="cmc-panel-close" data-det-del aria-label="删除这个地点" title="删除这个地点" hidden>
                <svg viewBox="0 0 24 24"><path d="${ICONS.trash}"/></svg>
              </button>
              <button class="cmc-panel-close" data-det-close aria-label="收起">
                <svg viewBox="0 0 24 24"><path d="${ICONS.minus}"/></svg>
              </button>
            </div>
            <div class="cmc-editbar" data-det-editbar hidden>
              <label class="cmc-place-row"><span>名称</span><input data-det-ename type="text" maxlength="50"></label>
              <label class="cmc-place-row"><span>图标</span><input data-det-eicon type="text" placeholder="mdi:map-marker（可留空）"></label>
              <label class="cmc-place-row"><span>半径</span><input data-det-eradius type="number" min="20" max="100000" step="10"><i>米</i></label>
              <div class="cmc-place-err" data-det-eerr hidden></div>
              <div class="cmc-delbar-f">
                <button type="button" data-det-edit-no>取消</button>
                <button type="button" class="cmc-place-ok" data-det-edit-yes>保存</button>
              </div>
            </div>
            <div class="cmc-delbar" data-det-delbar hidden>
              <span>删除「<b data-det-delname></b>」？新建的区域可以随时再建</span>
              <span class="cmc-delbar-occ" data-det-occ hidden></span>
              <div class="cmc-delbar-f">
                <button type="button" data-det-del-no>取消</button>
                <button type="button" class="cmc-delbar-yes" data-det-del-yes>删除</button>
              </div>
            </div>
            <div class="cmc-det-occ" data-det-occ-list hidden></div>
            <div class="cmc-compass" data-compass hidden>
              <div class="cmc-cmp-top">
                <span class="cmc-cmp-dist" data-cmp-dist></span>
                <span class="cmc-cmp-badge" data-cmp-badge hidden></span>
              </div>
              <div class="cmc-cmp-dial">
                <div class="cmc-cmp-ring" data-cmp-ring>
                  <span class="cmc-cmp-n">N</span>
                  <span class="cmc-cmp-tgt" data-cmp-tgt><svg viewBox="0 0 24 24"><path d="${ICONS.nav}"/></svg></span>
                </div>
                <svg class="cmc-cmp-arrow" data-cmp-arrow viewBox="0 0 100 100"><path d="M50 16 L67 68 L50 57 L33 68 Z"/></svg>
              </div>
              <div class="cmc-cmp-modes">
                <button type="button" class="cmc-cmp-mode" data-cmp-mode="sensor">指南针</button>
                <button type="button" class="cmc-cmp-mode" data-cmp-mode="north">北向朝上</button>
              </div>
              <div class="cmc-cmp-note" data-cmp-note></div>
              <div class="cmc-cmp-empty" data-cmp-empty hidden><svg viewBox="0 0 24 24"><path d="${ICONS.alert}"/></svg><span></span></div>
            </div>
            <div class="cmc-act">
              <div class="cmc-act-h">
                <svg viewBox="0 0 24 24"><path d="${ICONS.history}"/></svg>
                <span>最近活动</span>
              </div>
              <div class="cmc-act-body" data-activity></div>
            </div>
          </div>
          <div data-view="settings" hidden>
            <div class="cmc-panel-h">
              <span style="flex:1;font-size:16px;font-weight:500">地图设置</span>
              <button class="cmc-panel-close" data-set-close aria-label="返回">
                <svg viewBox="0 0 24 24"><path d="${ICONS.minus}"/></svg>
              </button>
            </div>
            <div class="cmc-set-b">
              <label>底图
                <select data-d="basemap">
                  <option value="auto">自动（兼容旧配置，等同高德）</option>
                  <option value="amap">高德地图（默认，国内）</option>
                  <option value="amap-satellite">高德卫星（国内）</option>
                  <option value="tianditu">天地图（国内，需 Key）</option>
                  <option value="tianditu-satellite">天地图卫星（国内，需 Key）</option>
                  <option value="osm">OpenStreetMap（全球）</option>
                  <option value="esri">Esri 全球影像</option>
                </select>
              </label>
              <label>主题
                <select data-d="theme_mode">
                  <option value="auto">跟随 Home Assistant</option>
                  <option value="light">始终浅色</option>
                  <option value="dark">始终深色</option>
                </select>
              </label>
              <label data-d-row="tianditu tianditu-satellite">天地图 Key
                <input type="text" data-d="tianditu_key" placeholder="粘贴 tk">
              </label>
              <label class="chk"><span>标记聚合</span><input type="checkbox" data-d="show_cluster"></label>
              <label class="chk"><span>显示名称</span><input type="checkbox" data-d="show_labels"></label>
              <label>标签内容
                <select data-d="label_mode">
                  <option value="name">实体名称</option>
                  <option value="state">状态（在家 / 45 km/h）</option>
                  <option value="none">不显示</option>
                </select>
              </label>
              <label class="chk"><span>标记显示状态</span><input type="checkbox" data-d="show_status"></label>
              <label class="chk"><span>GPS 精度圈</span><input type="checkbox" data-d="show_accuracy"></label>
              <label class="chk"><span>跳过已隐藏实体</span><input type="checkbox" data-d="respect_hidden"></label>
              <label class="chk"><span>实时路况（仅高德）</span><input type="checkbox" data-d="show_traffic"></label>
              <label class="chk"><span>显示比例尺</span><input type="checkbox" data-d="show_scale"></label>
              <label>轨迹时长
                <select data-d="hours_to_show">
                  <option value="0">关闭</option>
                  <option value="1">1 小时</option>
                  <option value="6">6 小时</option>
                  <option value="12">12 小时</option>
                  <option value="24">24 小时</option>
                  <option value="48">48 小时</option>
                  <option value="168">7 天</option>
                </select>
              </label>

              <div class="cmc-set-sec">
                <div class="cmc-set-sec-h">取点</div>
                <label class="chk"><span>吸附到人/设备</span><input type="checkbox" data-d="snap_place"></label>
                <label>吸附半径（像素，10–120）
                  <input type="number" min="10" max="120" step="1" data-d="snap_px" placeholder="44">
                </label>
                <button type="button" class="cmc-set-btn" data-snap-preview>预览吸附范围</button>
                <label>高德 Web 服务 Key（用于地址查坐标）
                  <input type="text" data-d="amap_web_key" placeholder="在高德开放平台申请「Web 服务」类型 Key">
                </label>
              </div>

              <div class="cmc-set-sec">
                <div class="cmc-set-sec-h">家的区域</div>
                <label class="chk"><span>显示区域（家）</span><input type="checkbox" data-d="show_zones"></label>
                <label class="chk"><span>区域半径圈</span><input type="checkbox" data-d="show_zone_radius"></label>
                <label>家庭地址 <input type="text" data-lazy data-d="home_address" placeholder="填地址后点下方按钮解析（需高德 Key）"></label>
                <div class="cmc-set-row">
                  <label>纬度 <input type="number" step="any" data-d="home_lat" placeholder=""></label>
                  <label>经度 <input type="number" step="any" data-d="home_lng" placeholder=""></label>
                </div>
                <label>半径（米） <input type="number" min="0" step="10" data-d="home_radius" placeholder="留空则用 HA 区域自身半径"></label>
                <div class="cmc-set-actions">
                  <button data-geocode>解析地址并填入坐标</button>
                  <button data-locate>定位到我的位置</button>
                  <span class="cmc-set-hint" data-geo-hint></span>
                </div>
                <span class="cmc-set-hint">地图上可直接拖家里的图标改位置，拖半径圈右侧白点改半径</span>
                <label>高德 Web 服务 Key <input type="text" data-lazy data-d="amap_key" placeholder="可选，仅用于地址解析"></label>
              </div>

              <div class="cmc-set-sec">
                <div class="cmc-set-sec-h">地图实体 <span class="cmc-set-count" data-ent-count></span></div>
                <label class="chk"><span>全部可定位</span><input type="checkbox" data-d="show_all"></label>
                <div class="cmc-ent-list" data-ent-list></div>
              </div>
            </div>
            <div class="cmc-set-f">
              <span>设置保存在本浏览器</span>
              <button data-reset type="button">恢复默认</button>
            </div>
          </div>
        </div>
        ${sheetOk ? "</ha-snap-bottom-sheet>" : ""}
      </div>
    `;

    // 先决定"要不要真正铺满"再建引擎：容器的最终尺寸直接影响首帧视野
    this._applyBleed(this._wantBleed(), true);

    const mapEl = this.shadowRoot.querySelector(".cmc-map");
    const previewCard = this._isPreviewCard();
    // 引擎是纯 DOM 瓦片（无 WebGL、无 WS）。只有真实卡片挂瓦片源；预览缩略卡不挂底图、
    // 不拉瓦片位图，只用纯 CSS 静态占位，避免选择器网格里多张缩略图并发加载瓦片把移动端
    // WebView 内存顶高（App 添加卡片时崩溃）。
    this._engine = new CnTileEngine(mapEl);
    this._engine.scaleEl = this.shadowRoot.querySelector(".cmc-scale");
    if (previewCard) {
      this._engine.setReadOnly(true);
      this._fillPreviewPlaceholder(mapEl);
    } else {
      this._engine.removeTileSets();
      base.layers.forEach((l, i) => {
        // 国内图源（高德/天地图）在境外取不到瓦片时，回退到全球 OSM 同层瓦片，避免整图空白
        const fbTpl = base.global ? null : BASEMAPS.osm.layers[0].template;
        this._engine.addTileSet({
          url: (x, y, z) => l.template(x, y, z, cfg.tianditu_key),
          fallbackUrl: fbTpl ? (x, y, z) => fbTpl(x, y, z) : null,
          maxZoom: base.maxZoom,
          minZoom: base.minZoom ?? 3,
          opacity: l.opacity ?? 1,
          zIndex: i + 1,
          nofilter: !!base.noFilter,
        });
      });
      this._engine.attribution.textContent = base.attribution;
    this._homeLocked = true; // 默认锁定，防止误触拖动
    this._engine._homeLocked = true;
    this._engine.onTrackHover = (info) => this._showTrackTip(info);
    // 取点：底图坐标系 → WGS84 后回填表单（与拖动家标记同一套 GCJ 纠偏）
    this._engine.onPlacePick = (p) => this._onPlacePick(p);
    this._engine.onPlaceLongPress = (p) => this._onPlaceLongPress(p);
    this._engine.addEventListener("marker-click", (e) => {
      const id = e.detail.entityId;
      if (this._picking) return; // 取点模式下点标记不弹详情，免得误触
      const ent = this._hass?.states?.[id];
      if (!ent || !this._hass) return;
      // 官方交互：第一次点击=聚焦飞行+选中（打开最近活动详情），第二次点同一标记才打开 more-info
      if (this._focusOnMarkerClick) {
        const wasSelected = this._engine._selectedEntity === id;
        if (wasSelected) {
          this._openMoreInfo(id);
        } else {
          this.focusEntity(id);
        }
      } else {
        this._openMoreInfo(id);
      }
    });
    // 点空白处/Esc 取消选中时：详情页退回列表（官方行为），同时把地址栏里的 entity_id 清掉
    // 家的图标/半径圈拖动：拖动中只改内存并回填设置，松手才落盘（避免每帧写 localStorage）
    this._engine.addEventListener("marker-drag", (e) => {
      const d = e.detail;
      if (d && d.entityId === DRAFT_ID) this._onDraftDrag(d);
      else this._onHomeDrag(d);
    });
    this._engine.addEventListener("circle-radius", (e) => this._onHomeRadius(e.detail));
    this._engine.addEventListener("selection-cleared", () => {
      this._writeSelection(null);
      if (this._panelView === "detail") {
        this._setPanelView?.("list");
        this._renderList();
      }
    });
    }
    // 卡片里的按钮默认是 type=submit 语义，放在宿主表单/链接里会触发跳转
    this.shadowRoot.querySelectorAll("button").forEach((btn) => btn.setAttribute("type", "button"));

    /* ---- 概览面板（人 / 设备 / 区域）与设置面板共用一个容器 ---- */
    const panel = this.shadowRoot.querySelector("[data-panel]");
    const listView = panel.querySelector('[data-view="list"]');
    const setView = panel.querySelector('[data-view="settings"]');
    const detView = panel.querySelector('[data-view="detail"]');
    this._panelEl = panel;
    this._panelView = this._panelView || "list";

    const showView = (v) => {
      this._panelView = v;
      listView.hidden = v !== "list";
      setView.hidden = v !== "settings";
      detView.hidden = v !== "detail";
      panel.classList.toggle("is-detail", v === "detail");
      if (v === "settings") this._syncDrawer();
    };
    const setOpen = (open) => {
      this._panelOpen = open;
      panel.classList.toggle("open", open);
      // 折叠后没有可点的东西会再也打不开（桌面 dock-auto 整个滑出屏幕），用悬浮按钮兜底
      this.shadowRoot.querySelector("[data-panel-btn]")?.classList.toggle("hide", open);
      if (open) showView(this._panelView || "list");
      // 手机：位置与拖拽交给官方 ha-snap-bottom-sheet
      const sheet = this.shadowRoot.querySelector("[data-sheet]");
      if (sheet) {
        try { sheet.snapTo(open ? "half" : "collapsed"); } catch { /* 组件未升级时忽略 */ }
      }
    };
    this._setPanelOpen = setOpen;
    this._setPanelView = showView;

    // 手机底部抽屉：peek 高度按真实页头量，抽屉高度变化再喂给 fitPadding（实测尺寸驱动）
    const sheet = this.shadowRoot.querySelector("[data-sheet]");
    if (sheet) {
      this._sheet = sheet;
      const head = panel.querySelector(".cmc-panel-h");
      const peek = head ? Math.round(head.getBoundingClientRect().height) : 0;
      if (peek > 0) sheet.minHeight = peek + 10;
      sheet.addEventListener("bottom-sheet-resized", (e) => {
        const d = e.detail || {};
        this._sheetH = Math.round(Number(d.height) || 0);
        this._sheetHalf = Math.round(Number(d.halfHeight) || 0);
        // 抽屉拖拽过程中会高频触发；只做轻量重绘，等拖拽停了再重新 fit 一次
        this._engine?.render();
        if (this._fitRefitTimer) clearTimeout(this._fitRefitTimer);
        this._fitRefitTimer = setTimeout(() => {
          this._fitRefitTimer = null;
          // 用户刚点过实体（flyTo 已飞过去）就不要自动 refit 把视角抢走
          if (this._engine && !this._engine._userMoved && !this._userSelected) {
            this._didFit = false;
            this._update();
          }
        }, 250);
      });
    } else {
      this._sheet = null;
      this._sheetH = 0;
    }

    // 默认：全屏布局展开列表，紧凑布局收起
    setOpen(overlayOpen || (this._isFull && this._panelView !== "settings" && this._panelUserClosed !== true));

    panel.querySelectorAll("[data-tab]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this._tab = b.dataset.tab;
        this._renderList();
      });
    });
    // 键盘无障碍：方向键在可见 Tab 间移动（RTL 下左右语义反转），Home/End 到两端
    panel.querySelector(".cmc-tabs")?.addEventListener("keydown", (e) => {
      const key = e.key;
      const dir = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
      if (!dir && key !== "Home" && key !== "End") return;
      const btns = [...panel.querySelectorAll("[data-tab]")].filter((b) => !b.hidden && !b.disabled);
      if (!btns.length) return;
      const cur = btns.findIndex((b) => b.dataset.tab === this._tab);
      let idx;
      if (key === "Home") idx = 0;
      else if (key === "End") idx = btns.length - 1;
      else {
        const step = this._rtl ? -dir : dir;
        idx = ((cur < 0 ? 0 : cur) + step + btns.length) % btns.length;
      }
      const next = btns[idx];
      e.preventDefault();
      e.stopPropagation();
      this._tab = next.dataset.tab;
      this._renderList();
      next.focus();
    });
    panel.querySelector("[data-handle]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(!this._panelOpen);
      if (!this._panelOpen) this._panelUserClosed = true;
    });
    // 折叠后的悬浮弹出按钮（桌面全屏面板折叠后会整体滑出屏幕）
    this.shadowRoot.querySelector("[data-panel-btn]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._panelUserClosed = false;
      setOpen(true);
    });
    panel.querySelector("[data-back]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(false);
      this._panelUserClosed = true;
    });
    // 详情页返回列表
    panel.querySelector("[data-detail-back]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      showView("list");
      this._renderList();
    });
    // 罗盘模式切换：手机朝向跟随 / 北向朝上
    panel.querySelectorAll("[data-cmp-mode]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this._pickCompassMode(b.dataset.cmpMode);
      });
    });
    // 编辑地点：标题栏铅笔 → 内联表单 → zone/update
    panel.querySelector("[data-det-edit]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const delbar = panel.querySelector("[data-det-delbar]");
      if (delbar) delbar.hidden = true;
      this._openZoneEdit();
    });
    panel.querySelector("[data-det-edit-no]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const bar = panel.querySelector("[data-det-editbar]");
      if (bar) bar.hidden = true;
    });
    panel.querySelector("[data-det-edit-yes]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._saveZoneEdit();
    });

    // 删除地点：先弹内联确认条，确认后才发 zone/delete（不弹独立窗口）
    panel.querySelector("[data-det-del]")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const id = this._detailEntity;
      const bar = panel.querySelector("[data-det-delbar]");
      const nameEl = panel.querySelector("[data-det-delname]");
      const st = this._hass?.states?.[id];
      if (nameEl) nameEl.textContent = st?.attributes?.friendly_name || id;
      // 占用提示：当前 state 指向这个区域的实体（人在此区域时 HA 直接把 state 写成 zone id）
      const occ = Object.values(this._hass?.states || {}).filter((x) => x && x.state === id).length;
      const occEl = panel.querySelector("[data-det-occ]");
      const lines = [];
      if (occ > 0) lines.push(`注意：当前有 ${occ} 个对象在这个区域里，删除后它们会显示为「离家」以外的普通状态`);
      if (occEl) {
        occEl.textContent = lines.join(" ");
        occEl.hidden = lines.length === 0;
      }
      if (bar) { bar.dataset.for = id; bar.hidden = false; }
      // 引用扫描：search/related 会列出用到这个实体的自动化/脚本，删掉后它们会失效
      let refs = 0;
      let names = [];
      try {
        const rel = await this._hass.callWS({ type: "search/related", item_type: "entity", item_id: id });
        const ids = [...(rel?.automation || []), ...(rel?.script || [])];
        refs = ids.length;
        names = ids.map((eid) => this._hass?.states?.[eid]?.attributes?.friendly_name || eid);
      } catch { /* 老版本或不支持就不提示 */ }
      if (refs > 0 && this._detailEntity === id && occEl) {
        const shown = names.slice(0, 3).join("、");
        const more = names.length > 3 ? ` 等 ${names.length} 个` : "";
        occEl.textContent = `${lines.length ? lines.join(" ") + " " : ""}另有 ${refs} 个自动化/脚本引用了这个区域（${shown}${more}），删除后相关触发会失效`;
        occEl.hidden = false;
      }
    });
    panel.querySelector("[data-det-del-no]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const bar = panel.querySelector("[data-det-delbar]");
      if (bar) bar.hidden = true;
    });
    panel.querySelector("[data-det-del-yes]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._deleteZone();
    });
    panel.querySelector("[data-det-close]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(false);
      this._panelUserClosed = true;
    });
    // 详情页「导航」：与官方 hui-map-overview 一致，手机走原生地图应用，桌面走网页地图
    panel.querySelector("[data-det-nav]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._openDirections();
    });
    // 详情页「实体设置」：官方仅管理员可见，打开 more-info 的设置页
    panel.querySelector("[data-det-set]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._detailEntity) this._openMoreInfo(this._detailEntity, true);
    });
    panel.querySelector("[data-panel-close]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(false);
      this._panelUserClosed = true;
    });
    panel.querySelector("[data-set-close]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      showView("list");
      this._renderList();
    });

    this.shadowRoot.querySelector("[data-gear]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._isFull && this._panelOpen && this._panelView === "settings") {
        showView("list");
        this._renderList();
      } else {
        showView("settings");
        setOpen(true);
      }
    });

    panel.querySelector("[data-geocode]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._geocodeHome();
    });
    panel.querySelector("[data-locate]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._locateHome();
    });
    this.shadowRoot.querySelector("[data-onboard-locate]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._locateHome();
    });
    this.shadowRoot.querySelector("[data-onboard-close]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._onboardDismissed = true;
      this._syncOnboard();
    });
    panel.querySelector("[data-ent-list]")?.addEventListener("change", (e) => {
      const id = e.target?.dataset?.ent;
      if (id) this._toggleEntity(id, !!e.target.checked);
    });

    panel.querySelectorAll("[data-d]").forEach((el) => {
      const evt = el.type === "checkbox" || el.tagName === "SELECT" || el.dataset.lazy !== undefined ? "change" : "input";
      el.addEventListener(evt, () => this._onDrawerChange(el));
    });
    panel.querySelector("[data-snap-preview]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      this._toggleSnapPreview();
    });
    // 恢复为 YAML 配置（清掉本浏览器存的设置）
    this.shadowRoot.querySelector("[data-reset]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (this._resetting) return;
      this._resetting = true;
      try {
        const raw = { ...this._rawConfig };
        delete raw.persist;
        try { window.localStorage.removeItem(this._lsKey || storageKey(raw)); } catch { /* 忽略 */ }
        this.setConfig(raw);
      } finally {
        this._resetting = false;
      }
      this._didFit = false;
      if (this._hass) this._update();
    });

    // 聚合快捷开关
    const clusterBtn = this.shadowRoot.querySelector("[data-cluster]");
    if (clusterBtn) {
      clusterBtn.setAttribute("aria-pressed", String(cfg.show_cluster !== false));
      clusterBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = !(this._config.show_cluster !== false);
        this._config = { ...this._config, show_cluster: next };
        this._saveRuntime();
        clusterBtn.setAttribute("aria-pressed", String(next));
        clusterBtn.querySelector("path")?.setAttribute("d", next ? ICONS.cluster : ICONS.clusterOff);
        this._update();
        this._persistConfig(this._config);
      });
    }

    // 路况快捷开关
    const trafficBtn = this.shadowRoot.querySelector("[data-traffic]");
    if (trafficBtn) {
      trafficBtn.setAttribute(
        "aria-pressed",
        String(!!(cfg.show_traffic && String(cfg.basemap).startsWith("amap")))
      );
    }
    trafficBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      const next = !this._config.show_traffic;
      this._config = { ...this._config, show_traffic: next };
      this._saveRuntime();
      trafficBtn.setAttribute("aria-pressed", String(next && String(this._config.basemap).startsWith("amap")));
      // 路况是叠加层，不必重建整个卡片
      const traffic = BASEMAPS.traffic;
      const want = next && String(this._config.basemap).startsWith("amap");
      this._engine.setOverlay(
        "traffic",
        want ? { maxZoom: traffic.maxZoom, minZoom: traffic.minZoom ?? 3, layers: traffic.layers.map((l) => ({ template: l.template, opacity: l.opacity })) } : null
      );
      this._syncDrawer();
      this._persistConfig(this._config);
    });

    // 重置焦点：回到「家」的位置与默认缩放（区别于「显示全部」的全实体适配）
    this.shadowRoot.querySelector("[data-reset-focus]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._resetFocus();
    });
    this.shadowRoot.querySelector("[data-fit]")?.addEventListener("click", () => {
      this._didFit = false;
      this._engine._userMoved = false;
      this._update();
    });
    // 添加地点：进入取点模式 → 点地图 → 弹表单 → WS zone/create
    this.shadowRoot.querySelector("[data-add-place]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._picking) this._exitPick();
      else this._enterPick();
    });
    this.shadowRoot.querySelector("[data-pick-cancel]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._exitPick();
    });
    this.shadowRoot.querySelector("[data-place-cancel]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._closePlaceDialog(); // 退回取点，方便重选位置
    });
    this.shadowRoot.querySelector("[data-place-ok]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._createZone();
    });
    // 名称/半径改动后刷新预览针与半径圈（用 change，避免每个按键都重建标记）
    this.shadowRoot.querySelector("[data-place-name]")?.addEventListener("change", () => {
      if (this._pickDraft) Promise.resolve().then(() => this._update());
    });
    const addrEl = this.shadowRoot.querySelector("[data-place-addr]");
    this.shadowRoot.querySelector("[data-place-geo]")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._geocodeAddress(addrEl?.value);
    });
    addrEl?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();   // 别冒泡给 [data-place] 的 Enter=创建，否则查地址会顺手建区域
      this._geocodeAddress(addrEl.value);
    });
    // 边打边查：停手 400ms 自动查一次（同一个词不重复打接口，最短 4 个字才查）
    addrEl?.addEventListener("input", () => {
      clearTimeout(this._geoTimer);
      const v = String(addrEl.value || "").trim();
      if (v.length < 4) return;
      this._geoTimer = setTimeout(() => {
        if (v === this._geoLastQ) return;
        this._geoLastQ = v;
        this._geocodeAddress(v, { silent: true, auto: true });
      }, 400);
    });
    this.shadowRoot.querySelector("[data-place-keytip-x]")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tip = this.shadowRoot.querySelector("[data-place-keytip]");
      if (tip) tip.hidden = true;
    });
    const llEl = this.shadowRoot.querySelector("[data-place-ll]");
    llEl?.addEventListener("change", () => { this._applyPlaceLL(llEl.value); });
    llEl?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      if (this._applyPlaceLL(llEl.value)) llEl.blur();
    });
    this.shadowRoot.querySelector("[data-place-radius]")?.addEventListener("change", () => {
      if (this._pickDraft) Promise.resolve().then(() => this._update());
    });
    // 表单按键：回车提交、Esc 取消（shadow 内自行处理，不冒泡到 HA）
    this.shadowRoot.querySelector("[data-place]")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target?.tagName === "INPUT") {
        e.preventDefault();
        this._createZone();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this._closePlaceDialog();
      }
    });
    this.shadowRoot.querySelectorAll("[data-z]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this._engine.setZoom(this._engine.zoom + Number(b.dataset.z));
      });
    });
    this.shadowRoot.querySelector("[data-fs]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      // 浏览器原生 fullscreen 在 HA App 的 WebView 里基本无效（只对 <video> 生效），
      // 所以这里用 CSS 的 position:fixed 铺满视口 —— 任何视图类型都能用。
      this._toggleBleed();
    });
    // 锁定/解锁 home：锁定后 home 标记和半径手柄不再响应拖动，防止误触
    const lockBtn = this.shadowRoot.querySelector("[data-lock]");
    if (lockBtn) {
      lockBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._homeLocked = !this._homeLocked;
        lockBtn.setAttribute("aria-pressed", this._homeLocked ? "true" : "false");
        lockBtn.setAttribute("aria-label", this._homeLocked ? "解锁家位置" : "锁定家位置");
        lockBtn.querySelector("path")?.setAttribute("d", this._homeLocked ? ICONS.lock : ICONS.lockOpen);
        if (this._engine) this._engine._homeLocked = this._homeLocked;
      });
    }
    // 全屏时点地图空白处不收起面板（官方行为），只在面板外点按才收起
    document.addEventListener("fullscreenchange", this._onFsChange = () => {
      if (document.fullscreenElement === this) this._engine?.render();
    });

    if (!previewCard) {
      // 实时路况：仅高德底图支持（路况瓦片与底图同属 GCJ-02 坐标系）
      const traffic = BASEMAPS.traffic;
      const wantTraffic = !!cfg.show_traffic && String(cfg.basemap).startsWith("amap");
      this._engine.setOverlay(
        "traffic",
        wantTraffic
          ? { maxZoom: traffic.maxZoom, minZoom: traffic.minZoom ?? 3, layers: traffic.layers.map((l) => ({ template: l.template, opacity: l.opacity })) }
          : null
      );

      this._basemapShift = base.needsShift;
      // 主题：重建 DOM 后要把暗色类补回来（_render 会换掉整个 shadowRoot）
      this._dark = this._resolveDark();
      this.shadowRoot.querySelector(".cmc-card")?.classList.toggle("is-dark", !!this._dark);
      if (prevView) {
        this._engine.center = prevView.c;
        this._engine.zoom = prevView.z;
        this._engine._userMoved = prevView.moved;
        if (prevView.sel && this._hass?.states?.[prevView.sel]) {
          this._engine.setSelected(prevView.sel);
        }
      }
      if (this._hass) this._update(); else this._engine.render();
      // 必须补一帧：_didFit 已为 true 时 _update 走不到 render()，
      // 换底图后地图会是一片空白（v1.0.3 修）
      this._engine.render();
    } else {
      this._basemapShift = base.needsShift;
      this._dark = this._resolveDark();
      this.shadowRoot.querySelector(".cmc-card")?.classList.toggle("is-dark", !!this._dark);
    }
    this._applyAspect();
    this._applyConditions();   // 换配置后立即评估（不满足时连渲染都省掉）
    this._renderList();
    // 竖排工具条按卡片高度收窄（矮卡片里 8 个按钮会超出 overflow:hidden 被裁掉）
    requestAnimationFrame(() => this._syncCtrlDensity());
  }

  /* 工具栏密度：卡片矮时缩小按钮、极矮时藏掉「锁定家位置」，保证最后一个按钮可见 */
  _syncCtrlDensity() {
    const card = this.shadowRoot?.querySelector(".cmc-card");
    if (!card) return;
    const h = card.clientHeight;
    if (!h) return;
    card.classList.toggle("is-short", h < 430);
    card.classList.toggle("is-tiny", h < 330);
  }

  _collectEntities() {
    const hass = this._hass;
    if (!hass) return [];
    const cfg = this._config;
    // 去重：person 的 attributes.source 指向它的位置来源 device_tracker，
    // 两者坐标完全重合，自动模式下只画 person（官方 hui-map-card 的 _getAllEntities 同样处理）。
    // 用户显式写在 entities: 里的保持原样，不替他做决定。
    const personSources = new Set();
    if (cfg.dedupe_trackers !== false) {
      Object.values(hass.states).forEach((st) => {
        if (st?.entity_id?.startsWith("person.") && st.attributes?.source) {
          personSources.add(st.attributes.source);
        }
      });
    }
    let ids = [];
    if (cfg.entities?.length) {
      // entities 支持字符串与对象两种写法（对象：{entity, color, name, label_mode, attribute, unit}）。
      // 之前直接 [...cfg.entities] 原样拷贝，对象条目会被 hass.states[id] 查成 undefined 滤掉——
      // 只写 entities 不开 show_all 时对象实体根本不上地图（v1.1.3 顺带修）
      ids = cfg.entities.map((e) => (typeof e === "object" ? e.entity : e)).filter(Boolean);
      // 对象条目的 source 写法：{source: "nmap"} 纳入该来源的全部 geo_location 实体（v1.1.5）
      const skipHiddenSrc = cfg.respect_hidden !== false && this._hiddenIds;
      cfg.entities.forEach((e) => {
        if (typeof e !== "object" || !e.source) return;
        Object.keys(hass.states).forEach((id) => {
          const d = hass.states[id];
          if (skipHiddenSrc && this._hiddenIds.has(id)) return;
          if (id.startsWith("geo_location.") && d.attributes?.source === e.source) ids.push(id);
        });
      });
    }
    if (cfg.show_all) {
      const skipHidden = cfg.respect_hidden !== false && this._hiddenIds;
      ids = Object.keys(hass.states).filter((id) => {
        const d = hass.states[id];
        if (skipHidden && this._hiddenIds.has(id)) return false;
        if (personSources.has(id)) return false;
        return d?.attributes?.latitude != null && (id.startsWith("person.") || id.startsWith("device_tracker.") || id.startsWith("geo_location."));
      });
    }
    if (cfg.geo_location_sources?.length) {
      const skipHiddenGeo = cfg.respect_hidden !== false && this._hiddenIds;
      ids.push(...Object.keys(hass.states).filter((id) => {
        const d = hass.states[id];
        if (skipHiddenGeo && this._hiddenIds.has(id)) return false;
        return id.startsWith("geo_location.") && cfg.geo_location_sources.includes(d.attributes?.source);
      }));
    }
    const hidden = new Set(cfg.hidden_entities || []);
    return [...new Set(ids)].filter((id) => !hidden.has(id)).map((id) => hass.states[id]).filter(Boolean);
  }

  /* ---- 轨迹：订阅 history/stream，按实体画折线 ---- */
  _syncTracks(states) {
    if (this._isPreviewCard()) return; // 预览缩略卡不订阅轨迹，省一次 WS 请求
    const cfg = this._config;
    const hours = Number(cfg.hours_to_show) || 0;
    if (hours <= 0) {
      if (this._trackUnsub) { this._trackUnsub(); this._trackUnsub = null; }
      this._trackSig = "";
      this._trackPoints = {};
      this._engine.clearPaths();
      return;
    }
    const ids = states.map((s) => s.entity_id).sort();
    const sig = `${hours}|${ids.join(",")}`;
    if (sig === this._trackSig) {
      this._paintTracks();
      return;
    }
    this._trackSig = sig;
    if (this._trackUnsub) { this._trackUnsub(); this._trackUnsub = null; }

    const conn = this._hass?.connection;
    if (!conn || !conn.subscribeMessage) return;

    const start = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    this._trackPoints = {};
    Promise.resolve(
      conn.subscribeMessage(
        (msg) => {
          if (!msg?.states) return;
          Object.entries(msg.states).forEach(([id, arr]) => {
            const pts = (arr || [])
              .map((st) => {
                const lat = st.a?.latitude, lng = st.a?.longitude;
                if (typeof lat !== "number" || typeof lng !== "number") return null;
                // history/stream 的时间字段：minimal_response 下是 lc(秒)，否则可能是 ISO
                const raw = st.lc ?? st.last_changed ?? st.lu ?? st.last_updated ?? null;
                let t = null;
                if (typeof raw === "number") t = raw < 1e12 ? raw * 1000 : raw;
                else if (typeof raw === "string") { const ms = Date.parse(raw); t = Number.isFinite(ms) ? ms : null; }
                return { lat, lng, t };
              })
              .filter(Boolean);
            this._trackPoints[id] = pts;
          });
          this._paintTracks();
        },
        {
          type: "history/stream",
          entity_ids: ids,
          start_time: start,
          minimal_response: false,
          significant_changes_only: false,
          no_attributes: false,
        }
      )
    )
      .then((unsub) => { this._trackUnsub = unsub; })
      .catch(() => { this._trackUnsub = null; });
  }

  _paintTracks() {
    const cfg = this._config;
    const shift = this._basemapShift;
    const paths = [];
    Object.entries(this._trackPoints).forEach(([id, pts]) => {
      if (!pts || pts.length < 2) return;
      const color =
        this._entityConf(id)?.color ||
        this._hass?.states?.[id]?.attributes?.color ||
        "#03a9f4";
      paths.push({
        entityId: id,
        color,
        width: Number(cfg.track_width) || 3,
        opacity: cfg.track_opacity ?? 0.85,
        points: pts.map((p) => {
          if (!shift) return p;
          const [gl, gn] = GCJ.wgs2gcj(p.lat, p.lng);
          return { lat: gl, lng: gn, t: p.t };
        }),
      });
    });
    this._engine.setPaths(paths);
  }

  /* 轨迹点悬停：显示该点的 HH:MM 与相对时间（官方轨迹 tooltip 语义） */
  _showTrackTip(info) {
    const tip = this.shadowRoot?.querySelector(".cmc-tip");
    if (!tip) return;
    if (!info || !info.t) { tip.hidden = true; return; }
    const d = new Date(info.t);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    tip.textContent = `${hh}:${mm} · ${this._relTime(d.toISOString())}`;
    const host = this.shadowRoot.querySelector(".cmc-card").getBoundingClientRect();
    tip.style.left = `${Math.round(info.x - host.left)}px`;
    tip.style.top = `${Math.round(info.y - host.top - 8)}px`;
    tip.hidden = false;
  }

  /* ---- 卡片内添加地点：取点 → 填表 → WS zone/create ---- */
  _toast(msg, ms = 2600) {
    const tip = this.shadowRoot?.querySelector(".cmc-tip");
    if (!tip) return;
    clearTimeout(this._toastTimer);
    tip.classList.add("is-toast");
    tip.textContent = msg;
    tip.hidden = false;
    this._toastTimer = setTimeout(() => {
      tip.classList.remove("is-toast");
      tip.textContent = "";
      tip.hidden = true;
    }, ms);
  }

  _enterPick() {
    if (!this._hass) { this._toast("HA 尚未连接"); return; }
    this._picking = true;
    this._pickDraft = null;
    this.shadowRoot.querySelector(".cmc-card")?.classList.add("is-picking");
    this._setPickHint("轻点地图选择位置，长按可反查地址", false);
    this._geoCands = [];
    this._renderGeoCands([]);
    this.shadowRoot.querySelector("[data-add-place]")?.setAttribute("aria-pressed", "true");
    const dlg = this.shadowRoot.querySelector("[data-place]");
    if (dlg) dlg.hidden = true;
    if (this._engine) { this._engine._picking = true; this._engine._lastTap = {}; }
    this._setPlaceErr("");
  }

  _exitPick() {
    this._picking = false;
    this._pickDraft = null;
    this.shadowRoot.querySelector(".cmc-card")?.classList.remove("is-picking");
    this._setPickHint("轻点地图选择位置", true);
    this.shadowRoot.querySelector("[data-add-place]")?.setAttribute("aria-pressed", "false");
    const dlg = this.shadowRoot.querySelector("[data-place]");
    if (dlg) dlg.hidden = true;
    const homeBox = this.shadowRoot.querySelector("[data-place-home]");
    if (homeBox) homeBox.checked = false;
    const distEl = this.shadowRoot.querySelector("[data-place-dist]");
    if (distEl) { distEl.textContent = ""; distEl.hidden = true; }
    const llIn2 = this.shadowRoot.querySelector("[data-place-ll]");
    if (llIn2) llIn2.value = "";
    const addrIn = this.shadowRoot.querySelector("[data-place-addr]");
    if (addrIn) addrIn.value = "";
    this._geoCands = [];
    this._renderGeoCands([]);
    this._syncPlaceSnap(null);
    this._setPlaceErr("");
    if (this._engine) this._engine._picking = false;
    // 退出时必须重画一次：否则橙色预览针会留在图上（它只存在于 _update 生成的标记里）
    Promise.resolve().then(() => this._update());
  }

  /* 地图上点到的位置：底图坐标系 → WGS84，再弹表单（与拖动家标记同一套 GCJ 纠偏） */
  _onPlacePick(p) {
    if (!this._picking || !p) return;
    let lat = p.lat, lng = p.lng;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (this._basemapShift) [lat, lng] = GCJ.gcj2wgs(lat, lng);
    const snapped = this._snapPlacePoint(lat, lng);
    this._pickDraft = { lat: Number(snapped.lat.toFixed(6)), lng: Number(snapped.lng.toFixed(6)) };
    this._syncPlaceSnap(snapped.hit);
    const hint = this.shadowRoot.querySelector("[data-pick-hint]");
    if (hint) hint.hidden = true;
    const coord = this.shadowRoot.querySelector("[data-place-coord]");
    if (coord) coord.textContent = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    const llIn = this.shadowRoot.querySelector("[data-place-ll]");
    if (llIn) llIn.value = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    this._syncPlaceDist();
    this._setPlaceErr("");
    const dlg = this.shadowRoot.querySelector("[data-place]");
    if (dlg) dlg.hidden = false;
    const nameEl = this.shadowRoot.querySelector("[data-place-name]");
    if (nameEl) {
      if (!String(nameEl.value || "").trim()) nameEl.value = this._nextZoneName();
      nameEl.focus(); nameEl.select?.();
    }
    const rEl = this.shadowRoot.querySelector("[data-place-radius]");
    if (rEl && !(Number(rEl.value) > 0)) rEl.value = "100";
    Promise.resolve().then(() => this._update());   // 画出/移动橙色预览针与半径圈
  }

  /* 顶部提示条：文案 + 按钮文字（连续添加时按钮变成「完成」）/ 显隐 */
  _setPickHint(text, hidden) {
    const hint = this.shadowRoot.querySelector("[data-pick-hint]");
    if (!hint) return;
    hint.hidden = !!hidden;
    const sp = hint.querySelector("span");
    if (sp && text) sp.textContent = text;
    const btn = hint.querySelector("button");
    if (btn) btn.textContent = hidden || text === "轻点地图选择位置" ? "取消" : "完成";
  }

  /* 长按拖动橙色预览针：只更新草稿坐标，松手才重画半径圈 */
  _onDraftDrag(d) {
    if (!d || d.entityId !== DRAFT_ID || !this._pickDraft) return;
    if (d.phase === "start") { this._engine._userMoved = true; return; }
    let lat = d.lat, lng = d.lng;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (this._basemapShift) [lat, lng] = GCJ.gcj2wgs(lat, lng);
    const snapped = this._snapPlacePoint(lat, lng);
    this._pickDraft = { lat: Number(snapped.lat.toFixed(6)), lng: Number(snapped.lng.toFixed(6)) };
    this._syncPlaceSnap(snapped.hit);
    const coord = this.shadowRoot.querySelector("[data-place-coord]");
    if (coord) coord.textContent = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    const llIn = this.shadowRoot.querySelector("[data-place-ll]");
    if (llIn) llIn.value = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    this._syncPlaceDist();
    if (d.phase === "end") Promise.resolve().then(() => this._update());
  }

  /* 地址 → 坐标：调高德 Web 服务地理编码（GCJ-02），一次可能回多条，
     多于一条就列候选让人自己挑（同名路、多个门牌很常见） */
  async _geocodeAddress(raw, opts = {}) {
    const addr = String(raw || "").trim();
    if (!addr) { this._setPlaceErr("先输入地址"); return false; }
    const key = String(this._config?.amap_web_key || "").trim();
    if (!key) { this._noKeyTip(); return false; }
    const btn = this.shadowRoot.querySelector("[data-place-geo]");
    if (btn && !opts.silent) { btn.disabled = true; btn.textContent = "查询中…"; }
    try {
      const url = `https://restapi.amap.com/v3/geocode/geo?key=${encodeURIComponent(key)}&address=${encodeURIComponent(addr)}&output=JSON`;
      const res = await fetch(url, { mode: "cors", credentials: "omit" });
      const data = await res.json();
      if (String(data?.status) !== "1") {
        const info = data?.info || `HTTP ${res.status}`;
        this._setPlaceErr(`地址查询失败：${info}${info === "INVALID_USER_KEY" ? "（Key 类型要选「Web 服务」）" : ""}`);
        return false;
      }
      const list = (Array.isArray(data.geocodes) ? data.geocodes : [])
        .map((g) => {
          const loc = String(g?.location || "").split(",");
          const gLat = Number(loc[1]), gLng = Number(loc[0]);
          if (!Number.isFinite(gLat) || !Number.isFinite(gLng)) return null;
          // 高德返回 GCJ-02，统一转成 WGS84 再存（和取点、拖动走同一套坐标口径）
          const [lat, lng] = GCJ.gcj2wgs(gLat, gLng);
          return {
            lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)),
            gLat, gLng,
            name: String(g?.formatted_address || ""),
            level: String(g?.level || ""),
          };
        })
        .filter(Boolean)
        .slice(0, 5);
      if (!list.length) { this._setPlaceErr("地址没查到坐标，换个更具体的写法试试"); this._renderGeoCands([]); return false; }
      this._geoCands = list;
      this._renderGeoCands(list);
      this._setPlaceErr("");
      if (list.length === 1) {
        // 唯一结果直接落地：边打边查时这一步就是「输完就到位」的收益
        this._applyGeoPoint(list[0], { fly: true, fillName: true });
      } else if (!opts.auto) {
        // 手动查询多条：先落第一条给个预览，但不改地址行里用户打的字
        this._applyGeoPoint(list[0], { fly: false, fillName: false, fillAddr: false });
      }
      if (list.length > 1 && !opts.auto) this._toast(`查到 ${list.length} 个结果，点下面任意一条定位`, 3000);
      return true;
    } catch (err) {
      console.warn("[ha-map-cn] geocode failed:", err);
      this._setPlaceErr(`地址查询失败：${err?.message || err}`);
      return false;
    } finally {
      if (btn && !opts.silent) { btn.disabled = false; btn.textContent = "查地址坐标"; }
    }
  }

  /* 没配 Key：第一次弹可关闭气泡，之后只留一行小字，不再重复打扰 */
  _noKeyTip() {
    const tip = this.shadowRoot.querySelector("[data-place-keytip]");
    if (!this._keyTipShown) {
      this._keyTipShown = true;
      if (tip) tip.hidden = false;
      this._setPlaceErr("");
      return;
    }
    this._setPlaceErr("还没填高德 Web 服务 Key（地图设置 → 取点）");
  }

  /* 把一条查询结果落到草稿上：写坐标/距家/视野，名称空着才回填，不覆盖用户已经打的字 */
  _applyGeoPoint(item, opts = {}) {
    if (!item) return;
    this._pickDraft = { lat: Number(item.lat.toFixed(6)), lng: Number(item.lng.toFixed(6)) };
    this._syncPlaceSnap(null);
    const coord = this.shadowRoot.querySelector("[data-place-coord]");
    if (coord) coord.textContent = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    const ll = this.shadowRoot.querySelector("[data-place-ll]");
    if (ll) ll.value = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    const nm = this.shadowRoot.querySelector("[data-place-name]");
    if (nm && !String(nm.value || "").trim() && item.name) nm.value = String(item.name).slice(0, 50);
    const ad = this.shadowRoot.querySelector("[data-place-addr]");
    if (ad && item.name && opts.fillAddr !== false) ad.value = String(item.name);
    this._syncPlaceDist();
    if (opts.fly !== false) {
      let vLat = item.gLat ?? item.lat, vLng = item.gLng ?? item.lng;
      if (item.gLat == null && this._basemapShift) [vLat, vLng] = GCJ.wgs2gcj(this._pickDraft.lat, this._pickDraft.lng);
      this._engine?.flyTo?.(vLat, vLng, Math.max(this._engine.zoom || 12, 15), 420);
    }
    Promise.resolve().then(() => this._update());
  }

  /* 渲染候选列表；点一条就定位到那一条（标题取地址，副标题带行政区/级别） */
  _renderGeoCands(list) {
    const box = this.shadowRoot.querySelector("[data-place-geo-list]");
    if (!box) return;
    box.textContent = "";
    if (!list || list.length <= 1) { box.hidden = true; return; }
    list.forEach((it, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cmc-geo-item";
      btn.dataset.geoCand = String(i);
      const main = document.createElement("span");
      main.textContent = it.name || `${it.lat}, ${it.lng}`;
      const sub = document.createElement("i");
      const dist = this._fmtPlaceDist(it);
      sub.textContent = [
        dist,
        it.level ? `精度：${it.level}` : "",
        `${it.lat}, ${it.lng}`,
      ].filter(Boolean).join(" · ");
      btn.append(main, sub);
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.geoCand) || 0;
        const pick = this._geoCands[idx];
        if (!pick) return;
        this._applyGeoPoint(pick, { fly: true });
        box.querySelectorAll(".cmc-geo-item").forEach((b) => b.setAttribute("aria-current", b === btn ? "true" : "false"));
      });
      box.append(btn);
    });
    box.hidden = false;
  }

  /* 长按地图：就地取点 + 逆地理编码反查地址，名称空着就填进去 */
  async _onPlaceLongPress(p) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return;
    const nm = this.shadowRoot.querySelector("[data-place-name]");
    const typed = String(nm?.value || "").trim();   // 用户已经打了名字就不动它
    this._onPlacePick(p);                          // 先把针落到长按的位置（含吸附）
    const addr = await this._reverseGeocode(p.lat, p.lng, { replaceName: !typed });
    if (addr) this._toast(`已反查地址：${addr.slice(0, 24)}`, 3000);
  }

  /* 把反查结果写进表单：名称空着（或明确要求替换）才写，地址行总是补全 */
  _fillPlaceAddr(rec, opts = {}) {
    if (!rec) return;
    const nm = this.shadowRoot.querySelector("[data-place-name]");
    const blank = !String(nm?.value || "").trim();
    if (nm && (blank || opts.replaceName) && (rec.poi || rec.addr)) nm.value = String(rec.poi || rec.addr).slice(0, 50);
    const ad = this.shadowRoot.querySelector("[data-place-addr]");
    if (ad && rec.addr && opts.keepAddr !== true) ad.value = String(rec.addr).slice(0, 120);
  }

  /* 坐标 → 地址：高德逆地理编码，只做「顺带补个名字」，失败不打扰用户 */
  async _reverseGeocode(lat, lng, opts = {}) {
    const key = String(this._config?.amap_web_key || "").trim();
    if (!key) { this._noKeyTip(); return ""; }
    // 缓存 5 分钟：同一个位置反复长按/拖动时不重复打接口（约 110m 精度，够用）
    const ck = `${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;
    const hit = this._regeoCache?.get(ck);
    if (hit && Date.now() - hit.t < 5 * 60 * 1000) {
      this._fillPlaceAddr(hit, opts);
      return hit.addr || hit.poi || "";
    }
    try {
      let gLat = lat, gLng = lng;
      if (this._basemapShift) [gLat, gLng] = GCJ.wgs2gcj(lat, lng);
      const url = `https://restapi.amap.com/v3/geocode/regeo?key=${encodeURIComponent(key)}&location=${encodeURIComponent(`${gLng.toFixed(6)},${gLat.toFixed(6)}`)}&output=JSON`;
      const res = await fetch(url, { mode: "cors", credentials: "omit" });
      const data = await res.json();
      if (String(data?.status) !== "1") {
        const info = data?.info || `HTTP ${res.status}`;
        this._setPlaceErr(`反查地址失败：${info}`);
        return "";
      }
      const rg = data.regeocode || {};
      const full = String(rg.formatted_address || "").trim();
      const poi = String(rg?.pois?.[0]?.name || "").trim();
      const rec = { addr: full.slice(0, 120), poi: poi.slice(0, 50), t: Date.now() };
      this._regeoCache?.set(ck, rec);
      if (this._regeoCache && this._regeoCache.size > 60) {
        // 只留最近 60 条，别让长时间开的卡片无限长
        const first = this._regeoCache.keys().next().value;
        this._regeoCache.delete(first);
      }
      this._fillPlaceAddr(rec, opts);
      this._renderGeoCands([]);
      this._setPlaceErr("");
      Promise.resolve().then(() => this._update());
      return rec.addr || rec.poi;
    } catch (err) {
      console.warn("[ha-map-cn] regeo failed:", err);
      this._setPlaceErr(`反查地址失败：${err?.message || err}`);
      return "";
    }
  }

  /* 粘贴「lat,lng」直接定位：支持逗号/空格/中文逗号分隔，前后可以有括号和空格 */
  _applyPlaceLL(raw) {
    const txt = String(raw || "").trim();
    if (!txt) return false;
    const m = txt.replace(/[（）()]/g, " ").match(/(-?\d{1,3}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)/);
    if (!m) { this._setPlaceErr("坐标格式应为 lat,lng，例如 39.9042,116.4074"); return false; }
    const lat = Number(m[1]), lng = Number(m[2]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) { this._setPlaceErr("坐标超出范围，纬度 -90~90、经度 -180~180"); return false; }
    this._pickDraft = { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
    this._syncPlaceSnap(null);   // 手填坐标以输入的为准，不再保留吸附标记
    this._setPlaceErr("");
    const coord = this.shadowRoot.querySelector("[data-place-coord]");
    if (coord) coord.textContent = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    const ll = this.shadowRoot.querySelector("[data-place-ll]");
    if (ll) ll.value = `${this._pickDraft.lat}, ${this._pickDraft.lng}`;
    this._syncPlaceDist();
    // 视野跟过去，否则粘一个远处的坐标针会跑到屏幕外
    let vLat = this._pickDraft.lat, vLng = this._pickDraft.lng;
    if (this._basemapShift) [vLat, vLng] = GCJ.wgs2gcj(vLat, vLng);
    this._engine?.flyTo?.(vLat, vLng, Math.max(this._engine.zoom || 12, 15), 420);
    Promise.resolve().then(() => this._update());
    return true;
  }

  /* 表单里显示「距家 1.2 km · 东北」，帮用户确认点到了想点的地方 */
  _syncPlaceDist() {
    const el = this.shadowRoot.querySelector("[data-place-dist]");
    if (!el) return;
    const txt = this._fmtPlaceDist(this._pickDraft);
    el.textContent = txt;
    el.hidden = !txt;
  }

  /* 两点间球面距离（米），全部用 WGS84 坐标算，跟底图偏移无关 */
  _haversine(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /* 取点吸附：指针附近（约 44 屏幕像素）有人/设备就落到它的坐标上，
     缩得很远时像素对应米数大，阈值同步放大，手感始终是「贴到那个头像上」 */
  _snapPlacePoint(lat, lng) {
    if (this._config?.snap_place === false) return { lat, lng, hit: null };
    const zoom = Number(this._engine?.zoom) || 12;
    const mpp = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
    if (!Number.isFinite(mpp) || mpp <= 0) return { lat, lng, hit: null };
    const px = Math.min(120, Math.max(10, Number(this._config?.snap_px) || 44));
    const thresh = mpp * px;
    const g = this._listEntries();
    let best = null;
    for (const st of [...g.people, ...g.devices]) {
      const a = st.attributes || {};
      const la = Number(a.latitude), ln = Number(a.longitude);
      if (!Number.isFinite(la) || !Number.isFinite(ln)) continue;
      const d = this._haversine({ lat, lng }, { lat: la, lng: ln });
      if (d <= thresh && (!best || d < best.d)) best = { d, lat: la, lng: ln, name: a.friendly_name || st.entity_id };
    }
    if (!best) return { lat, lng, hit: null };
    return { lat: Number(best.lat.toFixed(6)), lng: Number(best.lng.toFixed(6)), hit: best.name };
  }

  /* 预览吸附范围：给每个可吸附的人/设备画一圈「落进去就会被吸」的范围，6 秒后自动收 */
  _toggleSnapPreview() {
    const on = !this._snapPrev;
    this._snapPrev = on;
    clearTimeout(this._snapPrevTimer);
    if (on) {
      this._snapPrevTimer = setTimeout(() => {
        this._snapPrev = false;
        Promise.resolve().then(() => this._update());
      }, 6000);
      this._toast("灰色圈内落点会被吸附（6 秒后自动隐藏）", 3200);
    }
    Promise.resolve().then(() => this._update());
  }

  /* 显示/清掉「已吸附到 X」的提示 */
  _syncPlaceSnap(name) {
    this._pickSnapName = name || "";
    const el = this.shadowRoot.querySelector("[data-place-snap]");
    if (!el) return;
    el.textContent = name ? `已吸附到「${name}」的坐标` : "";
    el.hidden = !name;
  }

  _fmtPlaceDist(pt) {
    if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) return "";
    const home = this._homeWgs84();
    if (!home || !Number.isFinite(home.lat) || !Number.isFinite(home.lng)) return "";
    const m = this._haversine({ lat: home.lat, lng: home.lng }, pt);
    const dist = m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m / 10) * 10} m`;
    // 方位角（0=正北，顺时针）→ 八方向中文
    const rad = Math.PI / 180;
    const dLng = (pt.lng - home.lng) * rad;
    const y = Math.sin(dLng) * Math.cos(pt.lat * rad);
    const x = Math.cos(home.lat * rad) * Math.sin(pt.lat * rad) - Math.sin(home.lat * rad) * Math.cos(pt.lat * rad) * Math.cos(dLng);
    const deg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
    const dir = dirs[Math.round(deg / 45) % 8];
    return m < 15 ? "就在家附近" : `距家 ${dist} · ${dir}`;
  }

  /* ---- 找车 / 找人罗盘 ---- */
  /* 实体状态里的有效 WGS84 坐标；缺坐标返回 null */
  _coordOf(st) {
    const a = st?.attributes || {};
    const la = Number(a.latitude), ln = Number(a.longitude);
    return Number.isFinite(la) && Number.isFinite(ln) ? { lat: la, lng: ln } : null;
  }

  /* 罗盘原点（"我"）：配置 self_entity → 第一个有坐标的人 → 设备/地理定位 → 家；排除目标自身 */
  _selfPointRef(excludeId) {
    const states = this._hass?.states || {};
    const pick = (id) => {
      const st = states[id];
      if (!st || id === excludeId) return null;
      const p = this._coordOf(st);
      return p ? { ...p, entityId: id } : null;
    };
    if (this._config?.self_entity) {
      const p = pick(this._config.self_entity);
      if (p) return p;
    }
    const refs = Object.values(states).filter((s) => s && s.entity_id && s.entity_id !== excludeId &&
      /^(person|device_tracker|geo_location)\./.test(s.entity_id));
    for (const st of refs) {
      const p = this._coordOf(st);
      if (p) return { ...p, entityId: st.entity_id };
    }
    const home = this._homeWgs84();
    return home ? { ...home, entityId: "zone.home" } : null;
  }

  /* 从 a 到 b 的方位角（度，0=正北，顺时针） */
  _bearingDeg(a, b) {
    const rad = Math.PI / 180;
    const dLng = (b.lng - a.lng) * rad;
    const y = Math.sin(dLng) * Math.cos(b.lat * rad);
    const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
      Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos(dLng);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  _fmtCompassDist(m) {
    return m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m / 10) * 10} m`;
  }

  _renderCompass() {
    const box = this.shadowRoot?.querySelector("[data-compass]");
    if (!box) return;
    const st = this._hass?.states?.[this._detailEntity];
    const target = this._coordOf(st);
    const isZone = this._detailEntity.startsWith("zone.");
    const emptyEl = box.querySelector("[data-cmp-empty]");
    const showEmpty = (msg) => {
      box.hidden = false;
      box.classList.add("is-empty");
      if (emptyEl) {
        emptyEl.hidden = false;
        const span = emptyEl.querySelector("span");
        if (span) span.textContent = msg;
        else emptyEl.textContent = msg;
      }
      this._detachOrientation();
    };
    if (isZone) { box.hidden = true; this._detachOrientation(); return; }
    if (OFFLINE_STATES.has(String(st?.state || "").toLowerCase())) { showEmpty("实体离线，暂时无法显示罗盘"); return; }
    if (!target) { showEmpty("该实体当前没有位置坐标，无法显示罗盘"); return; }
    const self = this._selfPointRef(this._detailEntity);
    if (!self) { showEmpty("未找到可作为原点的人/设备位置"); return; }
    box.classList.remove("is-empty");
    if (emptyEl) emptyEl.hidden = true;
    box.hidden = false;
    const m = this._haversine(self, target);
    const theta = this._bearingDeg(self, target);
    // 朝向角：sensor 模式用设备朝向；拿不到朝向时退回北向朝上
    const useSensor = this._cmpMode === "sensor";
    let heading = useSensor ? this._cmpHeading : null;
    if (useSensor && !Number.isFinite(heading)) heading = null;
    const rel = heading == null ? theta : (theta - heading + 360) % 360;
    const ringRot = heading == null ? 0 : -heading;
    this.shadowRoot.querySelector("[data-cmp-dist]").textContent = this._fmtCompassDist(m);
    const badge = this.shadowRoot.querySelector("[data-cmp-badge]");
    const zone = this._zoneForState(st, this._listEntries().zones);
    if (zone) { badge.hidden = false; badge.textContent = `在 ${zone.attributes?.friendly_name || "区域"}`; }
    else { badge.hidden = true; badge.textContent = ""; }
    const ring = this.shadowRoot.querySelector("[data-cmp-ring]");
    const tgt = this.shadowRoot.querySelector("[data-cmp-tgt]");
    const arrow = this.shadowRoot.querySelector("[data-cmp-arrow]");
    if (ring) ring.style.transform = `rotate(${ringRot}deg)`;
    if (tgt) tgt.style.transform = `rotate(${theta}deg) translateY(-70px) rotate(${-theta}deg)`;
    if (arrow) arrow.style.transform = `rotate(${rel}deg)`;
    this.shadowRoot.querySelectorAll("[data-cmp-mode]").forEach((b) => {
      b.classList.toggle("is-on", b.dataset.cmpMode === this._cmpMode);
    });
    const note = this.shadowRoot.querySelector("[data-cmp-note]");
    if (this._cmpPermDenied) note.textContent = "朝向权限被拒绝，已按北向朝上显示";
    else if (useSensor && heading == null) note.textContent = "未取到手机朝向，已按北向朝上显示";
    else note.textContent = heading == null ? "连线是直线距离；北向朝上，箭头指向目标" : "箭头跟随手机朝向转动，指向目标";
    if (useSensor) { this._attachOrientation(); this._ensureOrientationPermission(); }
    else this._detachOrientation();
  }

  /* iOS 等需要显式授权朝向传感器的环境：进入传感器模式时自动发起一次权限请求；
     已询问过或浏览器无需请求（Android/桌面）则直接返回。拒绝/异常退回北向朝上。 */
  async _ensureOrientationPermission() {
    if (this._cmpPermTried) return true;
    if (typeof DeviceOrientationEvent === "undefined" ||
      typeof DeviceOrientationEvent.requestPermission !== "function") return true;
    this._cmpPermTried = true;
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== "granted") {
        this._cmpPermDenied = true;
        this._cmpMode = "north"; this._renderCompass(); return false;
      }
      this._cmpPermDenied = false;
      return true;
    } catch {
      this._cmpPermDenied = true;
      this._cmpMode = "north"; this._renderCompass(); return false;
    }
  }

  /* 从朝向事件取绝对方位角（0=正北顺时针）；相对参考系的 alpha 随姿态漂移，不采用 */
  _headingFromOrientation(e) {
    if (typeof e.webkitCompassHeading === "number") return e.webkitCompassHeading;
    if (typeof e.alpha !== "number") return null;
    if (e.absolute === true || e.type === "deviceorientationabsolute") return (360 - e.alpha) % 360;
    return null;
  }

  /* 环形平滑：绕开 0/360 接缝；大跳变（丢包/翻转）直接采用，不拖尾 */
  _smoothHeading(h) {
    const prev = this._cmpHeading;
    if (prev == null || !Number.isFinite(prev)) return h;
    const delta = ((h - prev + 540) % 360) - 180;
    if (Math.abs(delta) > 45) return h;
    return (prev + delta * 0.4 + 360) % 360;
  }

  _attachOrientation() {
    if (this._onOrientation || typeof window === "undefined" || !window.addEventListener) return;
    this._onOrientation = (e) => {
      const h = this._headingFromOrientation(e);
      if (h == null) return;
      // 绝对方向事件到达后，忽略相对事件，避免两套源互相打架造成指针乱跳
      if (e.type === "deviceorientationabsolute") this._cmpAbsSeen = true;
      else if (this._cmpAbsSeen) return;
      this._cmpHeading = this._smoothHeading(h);
      this._renderCompass();
    };
    window.addEventListener("deviceorientationabsolute", this._onOrientation, true);
    window.addEventListener("deviceorientation", this._onOrientation, true);
  }

  _detachOrientation() {
    if (this._onOrientation && typeof window !== "undefined" && window.removeEventListener) {
      window.removeEventListener("deviceorientationabsolute", this._onOrientation, true);
      window.removeEventListener("deviceorientation", this._onOrientation, true);
    }
    this._onOrientation = null;
    this._cmpAbsSeen = false;
  }

  async _pickCompassMode(mode) {
    if (mode === this._cmpMode) return;
    if (mode === "sensor") {
      const ok = await this._ensureOrientationPermission();
      if (!ok) return; // 授权被拒或异常，已退回北向
    }
    this._cmpMode = mode;
    this._cmpHeading = null;
    this._cmpAbsSeen = false;
    this._renderCompass();
  }

  /* 关掉表单但仍在取点模式：可以换个位置重点 */
  _closePlaceDialog() {
    const dlg = this.shadowRoot.querySelector("[data-place]");
    if (dlg) dlg.hidden = true;
    this._pickDraft = null;
    const hint = this.shadowRoot.querySelector("[data-pick-hint]");
    if (hint && this._picking) hint.hidden = false;
  }

  _setPlaceErr(msg) {
    const el = this.shadowRoot.querySelector("[data-place-err]");
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  /* 名称默认值：避开已有区域名（HA 用 name 生成 entity_id，重名会撞 id） */
  _nextZoneName() {
    const used = new Set(
      Object.values(this._hass?.states || {})
        .filter((s) => s.entity_id.startsWith("zone."))
        .map((s) => String(s.attributes?.friendly_name || ""))
    );
    if (!used.has("新地点")) return "新地点";
    for (let i = 2; i < 1000; i += 1) {
      const n = `新地点 ${i}`;
      if (!used.has(n)) return n;
    }
    return "新地点";
  }

  async _createZone() {
    const d = this._pickDraft;
    if (!d) return;
    const nameEl = this.shadowRoot.querySelector("[data-place-name]");
    const iconEl = this.shadowRoot.querySelector("[data-place-icon]");
    const radEl = this.shadowRoot.querySelector("[data-place-radius]");
    const okBtn = this.shadowRoot.querySelector("[data-place-ok]");
    const homeEl = this.shadowRoot.querySelector("[data-place-home]");
    const asHome = !!homeEl?.checked;
    const name = String(nameEl?.value || "").trim();
    const icon = String(iconEl?.value || "").trim();
    let radius = Math.round(Number(radEl?.value));
    // 设为家：不需要名称/图标，只把「我的家」挪过来
    if (!asHome && !name) { this._setPlaceErr("名称不能为空"); nameEl?.focus(); return; }
    if (name.length > 50) { this._setPlaceErr("名称最多 50 个字符"); return; }
    if (icon && !/^[a-z0-9_]+:[a-z0-9_-]+$/i.test(icon)) { this._setPlaceErr("图标格式应为 mdi:xxx"); return; }
    if (!Number.isFinite(radius)) radius = 100;
    radius = Math.min(100000, Math.max(20, radius));
    if (radEl) radEl.value = String(radius);
    if (!this._hass?.callWS) { this._setPlaceErr("HA 连接不可用"); return; }
    if (okBtn) { okBtn.disabled = true; okBtn.textContent = asHome ? "移动中…" : "创建中…"; }
    try {
      if (asHome) {
        // 「设为家」不会新建区域：直接复用拖动家图标那条写回链路（config/core/update）
        const okHome = await this._syncHomeToZone({ latitude: d.lat, longitude: d.lng }, `家已挪到：${d.lat}, ${d.lng}`);
        if (okHome) {
          this._exitPick();
          this._toast("已把「我的家」移到该位置");
        } else {
          this._setPlaceErr("移动家失败，详情看卡片设置里的提示");
        }
        return;
      }
      // HA 2024.10+ 区域已迁到 storage collection，没有 zone.create 服务；
      // 建新区域走 WS zone/create（返回 {id,name,icon,latitude,longitude,radius,passive}）
      const payload = { type: "zone/create", name, latitude: d.lat, longitude: d.lng, radius, passive: false };
      if (icon) payload.icon = icon;
      const zone = await this._hass.callWS(payload);
      // zone/create 返回的 id 是裸 slug（如 "qia_pian_ce_shi_di_dian"），状态机里的实体是
      // "zone.<slug>"；隐藏名单用的是 entity_id，必须按 zone. 前缀归一化，否则删不掉旧隐藏项
      const bare = String(zone?.id || zone?.entity_id || "");
      const zid = !bare ? "" : bare.startsWith("zone.") ? bare : `zone.${bare}`;
      // 新建的区域默认就要看得见：打开区域开关，并从隐藏名单里拿掉
      const cfg = { ...this._config, show_zones: true };
      const hidden = new Set(cfg.hidden_entities || []);
      if (zid) hidden.delete(zid);
      cfg.hidden_entities = [...hidden];
      this._config = cfg;
      this._saveRuntime();
      this._persistConfig(cfg);
      // 连续添加：建完不退出取点模式，提示条变成「已添加…继续点地图」，按钮换成「完成」
      this._pickDraft = null;
      const dlg = this.shadowRoot.querySelector("[data-place]");
      if (dlg) dlg.hidden = true;
      const nameInput = this.shadowRoot.querySelector("[data-place-name]");
      if (nameInput) nameInput.value = "";
      const homeBox = this.shadowRoot.querySelector("[data-place-home]");
      if (homeBox) homeBox.checked = false;
      this._setPlaceErr("");
      this._setPickHint(`已添加「${name}」· 继续点地图加下一个`, false);
      this._toast(`已添加地点：${name}`);
      Promise.resolve().then(() => { this._update(); this._renderEntityPicker(); });
    } catch (err) {
      console.warn("[ha-cn-map-card] zone/create failed:", err);
      this._setPlaceErr(`创建失败：${err?.message || err}`);
    } finally {
      if (okBtn) { okBtn.disabled = false; okBtn.textContent = "创建"; }
    }
  }

  /* 抽屉：值同步 */
  _syncDrawer() {
    const d = this.shadowRoot.querySelector('[data-view="settings"]');
    if (!d) return;
    const c = this._config;
    d.querySelectorAll("[data-d]").forEach((el) => {
      const k = el.dataset.d;
      // 默认开启的开关：值缺省时按 true 显示
      if (el.type === "checkbox") el.checked = c[k] === undefined ? ["show_cluster", "show_labels", "show_status", "show_accuracy", "show_zone_radius", "show_zones", "show_all", "respect_hidden", "show_scale", "snap_place"].includes(k) : !!c[k];
      else if (k === "hours_to_show") el.value = String(Number(c[k]) || 0);
      else if (k === "snap_px") el.value = c[k] == null ? "" : String(Number(c[k]) || "");
      else if (k === "theme_mode") el.value = c[k] || "auto";
      else if (k === "label_mode") el.value = c[k] || "name";
      else el.value = c[k] === undefined ? "" : c[k];
    });
    const bm = c.basemap || "amap";
    d.querySelectorAll("[data-d-row]").forEach((el) => {
      el.style.display = el.dataset.dRow.split(" ").includes(bm) ? "" : "none";
    });
    // 家的坐标/半径留空时，用当前有效家坐标做占位提示（不写进配置）
    const homePt = this._homeWgs84();
    const homeZone = this._hass?.states?.["zone.home"]?.attributes || {};
    const ph = (k, v) => {
      const el = d.querySelector(`[data-d="${k}"]`);
      if (el && c[k] == null) el.placeholder = v == null ? "" : String(v);
    };
    ph("home_lat", homePt ? homePt.lat.toFixed(6) : "");
    ph("home_lng", homePt ? homePt.lng.toFixed(6) : "");
    ph("home_radius", typeof homeZone.radius === "number" ? homeZone.radius : "");
    this._renderEntityPicker();
  }

  /* 设置里的实体清单：人 / 设备 / 区域，逐个勾选是否上图 */
  _renderEntityPicker() {
    const box = this.shadowRoot?.querySelector("[data-ent-list]");
    if (!box) return;
    const hass = this._hass, cfg = this._config;
    const cnt = this.shadowRoot.querySelector("[data-ent-count]");
    if (!hass) { box.innerHTML = ""; if (cnt) cnt.textContent = ""; return; }
    const hidden = new Set(cfg.hidden_entities || []);
    const explicit = (cfg.entities || []).map((e) => (typeof e === "object" ? e.entity : e)).filter(Boolean);
    const showAll = cfg.show_all !== false;
    const nameOf = (st) => st.attributes?.friendly_name || st.entity_id;
    const groups = [["person.", "人员"], ["device_tracker.", "设备"], ["geo_location.", "地理定位"], ["zone.", "区域"]];
    let html = "", total = 0;
    groups.forEach(([pre, label]) => {
      const rows = Object.values(hass.states)
        .filter((st) => st.entity_id.startsWith(pre) && st.attributes?.latitude != null)
        .sort((a, b) => String(nameOf(a)).localeCompare(String(nameOf(b)), "zh"));
      if (!rows.length) return;
      total += rows.length;
      html += `<div class="cmc-ent-group">${label}（${rows.length}）</div>`;
      rows.forEach((st) => {
        const id = st.entity_id;
        const on = id.startsWith("zone.")
          ? cfg.show_zones !== false && !hidden.has(id)
          : !hidden.has(id) && (showAll || explicit.includes(id));
        html += `<label class="cmc-ent"><input type="checkbox" data-ent="${escapeAttr(id)}"${on ? " checked" : ""}>`
          + `<span class="cmc-ent-n">${escapeHtml(nameOf(st))}</span>`
          + `<span class="cmc-ent-id">${escapeHtml(id)}</span></label>`;
      });
    });
    box.innerHTML = html || '<div class="cmc-empty">没有可定位实体</div>';
    if (cnt) cnt.textContent = total ? `共 ${total} 个` : "";
  }

  /* 勾选/取消一个实体：写 entities（自定义模式）或 hidden_entities（全部模式） */
  _toggleEntity(id, on) {
    const cfg = { ...this._config };
    const hidden = new Set(cfg.hidden_entities || []);
    const eid = (e) => (typeof e === "object" ? e.entity : e);
    if (id.startsWith("zone.")) {
      if (on) { hidden.delete(id); cfg.show_zones = true; }
      else hidden.add(id);
    } else if (cfg.show_all === false) {
      const ents = (cfg.entities || []).slice();
      if (on) {
        hidden.delete(id);
        if (!ents.some((e) => eid(e) === id)) ents.push(id);
      } else {
        hidden.add(id);
        cfg.entities = ents.filter((e) => eid(e) !== id);
      }
      cfg.entities = ents;
    } else if (on) hidden.delete(id); else hidden.add(id);
    cfg.hidden_entities = [...hidden];
    this._config = cfg;
    this._saveRuntime();
    this._persistConfig(cfg);
    Promise.resolve().then(() => { this._update(); this._renderEntityPicker(); });
  }

  /* 家庭地址解析：支持 “纬度,经度” 直填，或高德 Web 服务 Key 地理编码 */
  async _geocodeHome() {
    const cfg = { ...this._config };
    const hint = this.shadowRoot?.querySelector("[data-geo-hint]");
    const addr = String(cfg.home_address || "").trim();
    const setHint = (t) => { if (hint) hint.textContent = t; };
    if (!addr) { setHint("先填地址，或直接填“纬度,经度”"); return; }
    const m = addr.match(/^(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)$/);
    let lat, lng;
    if (m) {
      lat = Number(m[1]); lng = Number(m[2]);
      if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) [lat, lng] = [lng, lat];
    } else {
      const key = String(cfg.amap_key || "").trim();
      if (!key) { setHint("地址解析需要高德 Web 服务 Key；也可直接填“纬度,经度”"); return; }
      try {
        const r = await fetch(`https://restapi.amap.com/v3/geocode/geo?key=${encodeURIComponent(key)}&address=${encodeURIComponent(addr)}`);
        const j = await r.json();
        const loc = j?.geocodes?.[0]?.location;
        if (!loc) { setHint(`解析失败：${j?.info || "无结果"}`); return; }
        [lng, lat] = String(loc).split(",").map(Number);
      } catch {
        setHint("地址服务不可达，请直接填经纬度");
        return;
      }
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      setHint("坐标不合法"); return;
    }
    cfg.home_lat = Number(lat.toFixed(6));
    cfg.home_lng = Number(lng.toFixed(6));
    this._config = cfg;
    this._saveRuntime();
    this._persistConfig(cfg);
    const d = this.shadowRoot.querySelector('[data-view="settings"]');
    if (d) {
      const a = d.querySelector('[data-d="home_lat"]'), b = d.querySelector('[data-d="home_lng"]');
      if (a) a.value = String(cfg.home_lat);
      if (b) b.value = String(cfg.home_lng);
    }
    setHint(`已定位：${cfg.home_lat}, ${cfg.home_lng}`);
    Promise.resolve().then(() => this._update());
  }

  /* 浏览器定位：取当前设备 WGS84 坐标，填到家并同步到 zone.home。
     需用户在浏览器弹窗里授权；拒绝/不可用时给出提示，不静默回退到 IP 定位。 */
  /* 浏览器位置权限状态：granted / denied / prompt / unsupported；
     Permissions API 不可用时按 prompt 处理（调用定位时浏览器再询问）。 */
  async _geoPermissionState() {
    if (typeof navigator === "undefined" || !navigator.geolocation) return "unsupported";
    if (navigator.permissions && typeof navigator.permissions.query === "function") {
      try {
        const p = await navigator.permissions.query({ name: "geolocation" });
        return p.state || "prompt";
      } catch { return "prompt"; }
    }
    return "prompt";
  }

  async _locateHome() {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      this._setLocationHint("当前环境不支持浏览器定位，请手动填经纬度");
      return;
    }
    const state = await this._geoPermissionState();
    if (state === "denied") {
      this._setLocationHint("定位被拒绝，请在浏览器站点设置里允许位置权限后重试");
      return;
    }
    this._setLocationHint("正在获取位置…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos?.coords?.latitude, lng = pos?.coords?.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) { this._setLocationHint("定位结果无效，请手动填经纬度"); return; }
        const rLat = Number(lat.toFixed(6)), rLng = Number(lng.toFixed(6));
        this._config = { ...this._config, home_lat: rLat, home_lng: rLng };
        this._syncHomeFields();
        this._syncHomeToZone({ latitude: rLat, longitude: rLng }, `已定位到：${rLat}, ${rLng}`);
      },
      (err) => {
        const msg = err?.code === 1 ? "定位被拒绝，请在浏览器允许位置权限后重试"
          : err?.code === 2 ? "暂时取不到位置，请检查定位开关后重试"
          : err?.code === 3 ? "定位超时，请重试或手动填经纬度"
          : "定位失败，请手动填经纬度";
        this._setLocationHint(msg);
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
    );
  }

  _syncHomeFields() {
    const d = this.shadowRoot?.querySelector('[data-view="settings"]');
    if (!d) return;
    const cfg = this._config || {};
    const a = d.querySelector('[data-d="home_lat"]');
    const b = d.querySelector('[data-d="home_lng"]');
    const r = d.querySelector('[data-d="home_radius"]');
    if (a) a.value = cfg.home_lat ?? "";
    if (b) b.value = cfg.home_lng ?? "";
    if (r) r.value = cfg.home_radius ?? "";
  }

  _setGeoHint(t) {
    const h = this.shadowRoot?.querySelector("[data-geo-hint]");
    if (h) h.textContent = t;
  }

  /* 同步到 HA 核心「我的家」（设置 → 区域与地点 → 我的家）。
     HA 2024.10+ 移除了 zone.edit 服务；实测 WS config/core/update 可以直接写
     latitude/longitude/radius 并落到 zone.home 实体，不需要 config entry。 */
  async _syncHomeToZone(patch, done) {
    this._saveRuntime();
    this._persistConfig(this._config);
    this._setGeoHint(done);
    try {
      await this._hass.callWS({ type: "config/core/update", ...patch });
      // 同步成功：清掉本卡覆盖，让卡片直接用 HA zone.home 的最新值
      const next = { ...this._config };
      delete next.home_lat; delete next.home_lng; delete next.home_radius;
      this._config = next;
      this._saveRuntime();
      this._persistConfig(next);
      this._setGeoHint(`${done}（已同步到家区域）`);
      Promise.resolve().then(() => this._update());
      return true;
    } catch (err) {
      console.warn("[ha-cn-map-card] config/core/update failed:", err);
      this._setGeoHint(`${done}（同步到 HA 失败：${err?.message || err}）`);
      Promise.resolve().then(() => this._update());
      return false;
    }
  }

  /* 地图上拖动家里的小房子：高德底图坐标 → WGS84 后写进 home_lat/home_lng */
  _onHomeDrag(d) {
    if (!d || d.entityId !== "zone.home") return;
    if (d.phase === "start") {
      this._engine._userMoved = true;
      return;
    }
    let lat = d.lat, lng = d.lng;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (this._basemapShift) [lat, lng] = GCJ.gcj2wgs(lat, lng);
    lat = Number(lat.toFixed(6)); lng = Number(lng.toFixed(6));
    this._config = { ...this._config, home_lat: lat, home_lng: lng };
    this._syncHomeFields();
    if (d.phase === "end") {
      this._syncHomeToZone({ latitude: lat, longitude: lng }, `家已挪到：${lat}, ${lng}`);
    }
  }

  /* 拖动半径圈手柄：米数直接写 home_radius */
  _onHomeRadius(d) {
    if (!d || d.entityId !== "zone.home") return;
    if (d.phase !== "start" && Number.isFinite(d.radius)) {
      const r = Math.round(d.radius);
      if (!Number.isFinite(r) || r < 20 || r > 100000) return;
      this._config = { ...this._config, home_radius: r };
      this._syncHomeFields();
    }
    if (d.phase === "end") {
      this._engine._userMoved = true;
      const r = Math.round(d.radius);
      if (!Number.isFinite(r) || r < 20 || r > 100000) return;
      this._syncHomeToZone({ radius: r }, `家半径已设为：${r} 米`);
    }
  }

  /* 抽屉：改配置 → 立即重绘 + 存到本浏览器 + 通知外部 */
  _onDrawerChange(el) {
    const k = el.dataset.d;
    let v;
    if (el.type === "checkbox") v = el.checked;
    else if (k === "hours_to_show") v = Number(el.value) || 0;
    else v = el.value;

    const cfg = { ...this._config };
    if (k === "show_all" && v === false) {
      // 关闭“全部可定位”时，把当前可见实体固化成自定义清单，避免瞬间空图
      const keep = (cfg.entities || []).filter((e) => typeof e === "object");
      const objs = new Map(keep.map((o) => [o.entity, o]));
      cfg.entities = this._collectEntities().map((st) => objs.get(st.entity_id) || st.entity_id);
    }
    if (el.type === "checkbox") {
      cfg[k] = v;               // false 也是有效状态，不能当"未设置"删掉
    } else if (k === "hours_to_show") {
      cfg[k] = Number(v) || 0;
    } else if (["home_lat", "home_lng", "home_radius", "snap_px"].includes(k)) {
      if (v === "" || v == null) delete cfg[k];
      else cfg[k] = Number(v);
    } else if (v === "") {
      delete cfg[k];
    } else {
      cfg[k] = v;
    }
    this._config = cfg;
    this._saveRuntime();
    // 注意：_render() 会把 shadow DOM 整个换掉，而此刻事件还在往当前元素冒泡，
    // 直接重建会让监听器执行到一半节点就没了。放到微任务里再重建。
    // theme_mode 也要重建：暗色类是挂在 .cmc-card 上的，_update 不会改它
    const rebuild = ["basemap", "theme_mode", "tianditu_key", "show_traffic", "hours_to_show", "height"].includes(k);
    if (rebuild) {
      Promise.resolve().then(() => {
        this._render();
        // 重建后把面板恢复到"设置"页并保持展开，用户视角不跳
        this._panelOpen = true;
        this._panelUserClosed = false;
        this._setPanelOpen?.(true);
        this._setPanelView?.("settings");
      });
    } else {
      Promise.resolve().then(() => this._update());
    }
    this._persistConfig(cfg);
  }

  /* 卡片内改配置：如果 HA 给了 setConfig 能力就回写，否则只影响本次显示 */
  _persistConfig(cfg) {
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: cfg },
        bubbles: true,
        composed: true,
      })
    );
  }

  disconnectedCallback() {
    if (this._trackUnsub) { this._trackUnsub(); this._trackUnsub = null; }
    if (this._onFsChange) document.removeEventListener("fullscreenchange", this._onFsChange);
    if (this._onKeyBleed) this.removeEventListener("keydown", this._onKeyBleed);
    if (this._onDocKey) { document.removeEventListener("keydown", this._onDocKey); this._onDocKey = null; }
    if (this._onPop) { window.removeEventListener("popstate", this._onPop); this._onPop = null; }
    if (this._onLoc) { window.removeEventListener("location-changed", this._onLoc); this._onLoc = null; }
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    if (this._mq && this._onMq) { this._mq.removeEventListener?.("change", this._onMq); this._mq = null; this._onMq = null; }
    if (this._editObserver) { this._editObserver.disconnect(); this._editObserver = null; }
    this._detachOrientation();
  }

  connectedCallback() {
    // 地址栏变化时回填选中（官方 _syncSelection 同款监听）
    const onUrl = () => {
      // 视图内编辑模式进出只改地址 ?edit=1，不换标签；先据此重算布局收敛，再回填选中
      this._syncEditContext();
      this._syncUrlSelection();
    };
    if (!this._onPop) {
      this._onPop = onUrl;
      window.addEventListener("popstate", this._onPop);
    }
    if (!this._onLoc) {
      this._onLoc = onUrl;
      window.addEventListener("location-changed", this._onLoc);
    }
    // 全局 Esc：详情页退回列表（点标记后焦点不在引擎容器上，引擎那层键盘处理接不到）
    if (!this._onDocKey) {
      this._onDocKey = (e) => {
        if (e.key !== "Escape") return;
        if (this._panelView === "detail") {
          this._engine?.setSelected(null);
          this._writeSelection(null);
          this._setPanelView?.("list");
          this._renderList?.();
          e.preventDefault();
        } else if (this.classList.contains("cmc-bleed") && this._bleedUser !== false) {
          this._bleedUser = false;
          this._applyBleed(false);
        }
      };
      document.addEventListener("keydown", this._onDocKey);
    }
    // panel 视图撑满容器后尺寸会变，重新算布局 + 重绘瓦片。
    // 加 rAF 防抖 + 布局冷却：sections/masonry 视图下卡片高度固定，
    // 不应因每次像素变化就重走祖先判定（弹窗/滚动时祖先链瞬变会导致 COMPACT↔FULL 抖动闪烁）。
    if (typeof ResizeObserver === "function" && !this._ro) {
      this._ro = new ResizeObserver(() => {
        if (this._roScheduled) return;
        this._roScheduled = true;
        requestAnimationFrame(() => {
          this._roScheduled = false;
          // 布局判定冷却：上一次布局切换后 800ms 内不再重判，防止弹窗/动画期间祖先链瞬变导致抖动
          const now = performance.now();
          if (this._lastLayoutSwitch && now - this._lastLayoutSwitch < 800) {
            this._engine?.render();
            this._syncCtrlDensity();
            return;
          }
          const layoutNow = this._resolveLayout();
          if (layoutNow !== this._layout) {
            this._lastLayoutSwitch = now;
            this._syncLayout();
          } else {
            this._syncBleed();
            // 首帧未挂载时祖先链不在、视图类型只能兜底；挂载后/尺寸变化时重算一次 host 高度
            this.style.height = this._hostHeight();
            this._engine?.render();
            this._syncCtrlDensity();
          }
        });
      });
      this._ro.observe(this);
    }
    // 监听编辑模式切换：进入/退出编辑模式时 set hass 不一定触发（lovelace 状态变化），
    // 必须靠 MutationObserver 捕获 hui-edit-view / hui-card-editor / 弹窗的挂载与卸载
    if (typeof MutationObserver === "function" && !this._editObserver) {
      this._editObserver = new MutationObserver(() => this._syncEditContext());
      // body light DOM 捕获弹窗/选择器；祖先 shadowRoot 捕获 panel 视图内 hui-card-options 的挂载/卸载
      const seen = new Set([document.body]);
      this._editObserver.observe(document.body, { childList: true, subtree: true });
      for (const el of this._ancestors(12)) {
        const r = el.getRootNode?.();
        if (r && r.host && !seen.has(r)) {
          seen.add(r);
          try { this._editObserver.observe(r, { childList: true, subtree: true }); } catch (_) { /* noop */ }
        }
      }
      this._inEditState = this._inEditContext();
    }
    // 手机/宽屏切换：抽屉形态要换（ha-snap-bottom-sheet ↔ 左侧浮层），整卡重建一次
    if (typeof window.matchMedia === "function" && !this._mq) {
      this._mq = window.matchMedia("(max-width: 600px)");
      this._onMq = () => {
        if (this._mq.matches === this._phone) return;
        this._render();
        if (this._hass) this._update();
      };
      this._mq.addEventListener?.("change", this._onMq);
    }
    // 首帧后再判一次：刚挂上时祖先尺寸可能还没稳定
    Promise.resolve().then(() => this._syncBleed());
    // 挂载后祖先链才就位：若处于选择器/编辑器预览，收敛到静态示意底图（首帧可能按真实分支 fit 过）
    if (this._isPreviewCard()) this._applyPreviewState();
  }

  /* 布局变了（panel 视图赋值 / 尺寸变化）时重建，并保住当前视野 */
  _syncLayout() {
    const view = this._engine ? { c: this._engine.center, z: this._engine.zoom } : null;
    this._layout = this._resolveLayout();
    this._isFull = this._layout === LAYOUT.FULL;
    this._render();
    if (view && this._engine) {
      this._engine.center = view.c;
      this._engine.zoom = view.z;
      this._engine.render();
    }
    if (this._hass) this._update();
  }

  /* 打开实体详情弹窗。
     HA 没有 homeassistant.more_info 这个服务（已对实例实测：该域只有 turn_on /
     toggle / restart 等），旧代码 callService 属于静默失败。正确做法与官方一致：
     发 hass-more-info 事件，composed 才能穿出 shadow root 被 lovelace 接住。 */
  _openMoreInfo(entityId, settings) {
    if (!entityId) return;
    const ev = new Event("hass-more-info", { bubbles: true, composed: true });
    ev.detail = settings ? { entityId, view: "settings" } : { entityId };
    this.dispatchEvent(ev);
  }

  /* 详情页「导航」：官方 navigationUrl 同款语义，桌面端换成国内可达的高德网页版 */
  _openDirections() {
    const st = this._hass?.states?.[this._detailEntity];
    const lat = st?.attributes?.latitude;
    const lng = st?.attributes?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") return;
    const point = `${lat},${lng}`;
    const ua = String(navigator.userAgent || "");
    let url;
    if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
      url = `https://maps.apple.com/?daddr=${point}`;
    } else if (/Android/i.test(ua)) {
      url = `geo:${point}?q=${point}`;
    } else {
      // 桌面：OSM 官方链接在国内不一定可达，优先高德（坐标按 WGS84 传入，由高德自行转换）
      url = `https://uri.amap.com/marker?position=${lng},${lat}&name=${encodeURIComponent(
        st.attributes?.friendly_name || this._detailEntity
      )}&coordinate=wgs84&callnative=1&src=ha-map-cn`;
    }
    window.open(url, "_blank", "noreferrer");
  }

  /* 聚焦缩放：只放大到"和最近的其它标记拉开 80px"为止（官方 FOCUS_CLEARANCE_PX），
     上限 17 级。人多且挨得近时不会一杆戳到街景级；单独一个实体才允许明显拉近。 */
  _focusZoom(lat, lng, base) {
    const n = 2 ** base;
    const c = CnTileEngine.project(lat, lng);
    let nearest = Infinity;
    (this._lastMarkers || []).forEach((m) => {
      const p = CnTileEngine.project(m.lat, m.lng);
      const d = Math.hypot((p.x - c.x) * n * 256, (p.y - c.y) * n * 256);
      if (d > 0.5) nearest = Math.min(nearest, d); // 跳过自己（同一坐标）
    });
    if (!Number.isFinite(nearest)) return Math.min(17, base + 2);
    return Math.max(base, Math.min(17, base + Math.log2(80 / nearest)));
  }

  /* 聚焦实体：官方点击标记 / 点击列表项的"选中 + 飞行"语义。
     全屏且面板展开时，把目标点放在让开面板后的可视区域中心 */
  /* URL 深链：?entity_id=person.zhangsan / ?entity=… / #person.zhangsan 都可。
     用途是把「某人现在在哪」做成可分享的链接；只读不写回，免得污染用户地址栏 */
  _applyUrlSelection() {
    if (this._urlApplied || !this._hass) return;
    let raw = "";
    try {
      const q = new URLSearchParams(window.location.search);
      raw = q.get("entity_id") || q.get("entity") || "";
    } catch (_) { /* 某些内嵌 WebView 没有 URLSearchParams */ }
    const hash = String(window.location.hash || "").replace(/^#/, "");
    if (!raw && hash) {
      if (hash.includes("=")) {
        try {
          const hp = new URLSearchParams(hash);
          raw = hp.get("entity_id") || hp.get("entity") || "";
        } catch (_) {}
      } else if (/^(person|device_tracker|zone|geo_location)\./.test(hash)) {
        raw = hash;
      }
    }
    if (!raw) return;
    let id = raw;
    try { id = decodeURIComponent(raw); } catch (_) {}
    const st = this._hass.states[id];
    if (!st || typeof st.attributes?.latitude !== "number") return;
    this._urlApplied = true;
    this.focusEntity(id);
  }

  /* 选中态写回地址栏（对齐官方 SELECTED_ENTITY_PARAM = "entity_id"）。
     v1.0.6 起这里只读不写；v1.1.9 改成双向：选中即写，刷新/分享/后退都能还原。
     用 replaceState 而不是 pushState——自定义卡片不在 HA 的导航链路里，
     推历史会让「后退」落到卡片不认识的中间态；替换当前记录已足够。 */
  _writeSelection(entityId) {
    if (!this._isFull || this._preview) return;
    try {
      const u = new URL(window.location.href);
      if (entityId) u.searchParams.set("entity_id", entityId);
      else u.searchParams.delete("entity_id");
      const next = u.pathname + u.search + u.hash;
      const cur = window.location.pathname + window.location.search + window.location.hash;
      if (next !== cur) window.history.replaceState(window.history.state, "", next);
    } catch (_) { /* 少数内嵌 WebView 没有 history API，忽略即可 */ }
  }

  /* 地址栏变化（浏览器后退/前进、别的组件改参数）时回填选中态 */
  _syncUrlSelection() {
    if (!this._isFull || !this._hass) return;
    let raw = "";
    try { raw = new URLSearchParams(window.location.search).get("entity_id") || ""; } catch (_) {}
    let id = raw;
    try { id = decodeURIComponent(raw); } catch (_) {}
    if (!id || !/^(person|device_tracker|zone|geo_location)\./.test(id)) {
      // 参数被清掉：和官方一样取消选中、详情退回列表
      if (this._engine?._selectedEntity) {
        this._engine.setSelected(null);
        if (this._panelView === "detail") this._setPanelView?.("list");
        this._renderList?.();
      }
      return;
    }
    if (this._engine?._selectedEntity === id) return;
    if (this._hass.states[id]) this.focusEntity(id);
  }

  focusEntity(entityId, zoom) {
    const st = this._hass?.states?.[entityId];
    if (!st || typeof st.attributes?.latitude !== "number") return;
    const fa = st.attributes || {};
    let lat = fa.latitude, lng = fa.longitude;
    // 标记是按底图坐标系画的（高德要 GCJ-02 纠偏），聚焦必须用同一套坐标，
    // 否则飞过去会差 300~500m（v1.0.1 修）
    if (this._basemapShift) [lat, lng] = GCJ.wgs2gcj(lat, lng);
    this._engine.setSelected(entityId);
    this._writeSelection(entityId);
    // 选中即打开详情（最近活动），对齐官方 hui-map-overview 的聚焦语义
    this._showDetail(entityId);
    this._userSelected = true; // 阻止抽屉展开后的自动 refit 把视角抢走
    this._engine._userMoved = true; // 用户主动选了实体，后续 fitBounds 不再抢视角
    // 聚焦人员时直接缩到街道级（z=16），不要按最近标记距离算——
    // 否则一个人员在家、另一个在外地，最近标记相距数百公里，算法会把 zoom 拉回全国视图
    const z = Math.max(Number(zoom ?? 0) || 16, 16);
    let offX = 0, offY = 0; // 像素偏移：面板 dock 在哪侧就把中心往对侧挪
    if (this._isFull && this._panelOpen) {
      const dockBottom = window.innerWidth <= 600;
      const pad = this._fitPadding();
      // 屏幕 y 向下、世界 y 也向下：想让目标出现在中心"上方"（避开底部抽屉），
      // 中心就得往南挪（lat 减）；想让目标出现在中心"右侧"（避开左侧浮层），
      // 中心就得往西挪（lng 减）。符号错了目标会被推到面板底下（v1.0.1 修）
      if (dockBottom) offY = -pad * 0.35;
      else offX = -pad * 0.35;
    }
    // 像素偏移 → 经纬度偏移（当前 zoom 下）
    const mPerLng = 360 / (2 ** z * 256);
    const mPerLat = mPerLng / Math.cos((lat * Math.PI) / 180);
    this._engine.flyTo(lat + offY * mPerLat, lng + offX * mPerLng, z, 550, { forceZoom: true });
  }

  /* ---- 实体详情（最近活动）---- */
  _showDetail(entityId) {
    if (!this._hass?.states?.[entityId]) return;
    const changed = this._detailEntity !== entityId;
    this._detailEntity = entityId;
    this._setPanelView?.("detail");
    this._setPanelOpen?.(true);
    this._panelUserClosed = false;
    this._renderDetailHeader();
    this._renderCompass();
    // 同一实体只拉一次历史；切到别的实体重新拉
    if (changed || !this._actEntries) this._loadActivity(entityId);
  }

  _renderDetailHeader() {
    const st = this._hass?.states?.[this._detailEntity];
    if (!st) {
      // 实体不存在/已清空：头部操作按钮一律收起，避免上一轮的高亮按钮留在空详情里
      ["[data-det-nav]", "[data-det-set]", "[data-det-del]", "[data-det-edit]"].forEach((sel) => {
        const b = this.shadowRoot.querySelector(sel);
        if (b) b.hidden = true;
      });
      ["[data-det-delbar]", "[data-det-editbar]"].forEach((sel) => {
        const b = this.shadowRoot.querySelector(sel);
        if (b) b.hidden = true;
      });
      this._detachOrientation();
      return;
    }
    const nameEl = this.shadowRoot.querySelector("[data-det-name]");
    const subEl = this.shadowRoot.querySelector("[data-det-sub]");
    if (!nameEl || !subEl) return;
    nameEl.textContent = st.attributes?.friendly_name || this._detailEntity;
    // zone 详情：谁正在这个区域里（人员/设备 state 直接等于 zone 实体 id）
    const occEl2 = this.shadowRoot.querySelector("[data-det-occ-list]");
    if (occEl2) {
      if (this._detailEntity && this._detailEntity.startsWith("zone.")) {
        const names = Object.values(this._hass?.states || {})
          .filter((x) => x && x.state === this._detailEntity)
          .map((x) => x.attributes?.friendly_name || x.entity_id);
        occEl2.innerHTML = names.length
          ? `当前在区域内：<b>${names.map((n) => escapeHtml(n)).join("、")}</b>`
          : "当前区域里没有人";
        occEl2.hidden = false;
      } else {
        occEl2.hidden = true;
      }
    }
    const rel = this._relTime(st.last_updated || st.last_changed);
    let state;
    if (this._detailEntity && this._detailEntity.startsWith("zone.")) {
      const n = Number(st.state);
      state = Number.isNaN(n) ? "" : `${n} 人在此`;
    } else if (OFFLINE_STATES.has(String(st.state).toLowerCase())) {
      state = "离线";
    } else {
      const z = this._zoneForState(st, this._listEntries().zones);
      state = z ? `在 ${z.attributes?.friendly_name || "区域"}` : st.state === "not_home" ? "离家" : st.state === "home" ? "在家" : st.state;
    }
    subEl.textContent = rel && state ? `${state} · ${rel}` : state || rel;
    // 导航：官方只在实体有坐标时显示；设置：官方仅管理员可见
    const navEl = this.shadowRoot.querySelector("[data-det-nav]");
    const setEl = this.shadowRoot.querySelector("[data-det-set]");
    if (navEl) {
      navEl.hidden = !(typeof st.attributes?.latitude === "number" && typeof st.attributes?.longitude === "number");
    }
    if (setEl) setEl.hidden = !this._hass?.user?.is_admin;
    // 删除地点：只对「非家的 zone」显示（zone.home 是核心区域，不能删）
    const delEl = this.shadowRoot.querySelector("[data-det-del]");
    const isZoneEnt = this._detailEntity && this._detailEntity.startsWith("zone.") && this._detailEntity !== "zone.home";
    if (delEl) delEl.hidden = !(isZoneEnt && this._hass?.user?.is_admin);
    const editEl = this.shadowRoot.querySelector("[data-det-edit]");
    if (editEl) editEl.hidden = !(isZoneEnt && this._hass?.user?.is_admin);
    const ebar = this.shadowRoot.querySelector("[data-det-editbar]");
    if (ebar && ebar.dataset.for !== this._detailEntity) { ebar.hidden = true; ebar.dataset.for = this._detailEntity; }
    const bar = this.shadowRoot.querySelector("[data-det-delbar]");
    if (bar && bar.dataset.for !== this._detailEntity) { bar.hidden = true; bar.dataset.for = this._detailEntity; }
    this._renderCompass();
  }

  /* 打开编辑条并回填当前值 */
  _openZoneEdit() {
    const id = this._detailEntity;
    const st = this._hass?.states?.[id];
    if (!st || !id.startsWith("zone.")) return;
    const bar = this.shadowRoot.querySelector("[data-det-editbar]");
    if (!bar) return;
    const set = (sel, v) => { const el = this.shadowRoot.querySelector(sel); if (el) el.value = v; };
    const ea = st.attributes || {};
    set("[data-det-ename]", ea.friendly_name || "");
    set("[data-det-eicon]", ea.icon || "");
    set("[data-det-eradius]", String(Math.round(Number(ea.radius) || 100)));
    const err = this.shadowRoot.querySelector("[data-det-eerr]");
    if (err) { err.hidden = true; err.textContent = ""; }
    bar.dataset.for = id;
    bar.hidden = false;
  }

  /* 保存地点改动：名称/图标/半径走 zone/update，改完刷新标题与地图 */
  async _saveZoneEdit() {
    const id = this._detailEntity;
    if (!id || !id.startsWith("zone.")) return;
    const val = (sel) => String(this.shadowRoot.querySelector(sel)?.value || "").trim();
    const name = val("[data-det-ename]");
    const icon = val("[data-det-eicon]");
    const radius = Math.round(Number(val("[data-det-eradius]")) || 0);
    const err = this.shadowRoot.querySelector("[data-det-eerr]");
    const fail = (m) => { if (err) { err.textContent = m; err.hidden = false; } };
    if (!name) return fail("名称不能为空");
    if (!(radius >= 20 && radius <= 100000)) return fail("半径需在 20–100000 米之间");
    const yes = this.shadowRoot.querySelector("[data-det-edit-yes]");
    if (yes) { yes.disabled = true; yes.textContent = "保存中…"; }
    try {
      await this._hass.callWS({
        type: "zone/update", zone_id: id.slice(5), name, radius,
        ...(icon ? { icon } : {}),
      });
      const bar = this.shadowRoot.querySelector("[data-det-editbar]");
      if (bar) bar.hidden = true;
      this._toast("已保存地点改动");
      this._renderDetailHeader();
      Promise.resolve().then(() => { this._update(); this._renderList(); });
    } catch (e2) {
      console.warn("[ha-map-cn] zone/update failed:", e2);
      fail(`保存失败：${e2?.message || e2}`);
    } finally {
      if (yes) { yes.disabled = false; yes.textContent = "保存"; }
    }
  }

  /* 删除一个地点（zone 走 storage collection 的 zone/delete，实体 id 去掉 zone. 前缀） */
  async _deleteZone() {
    const id = this._detailEntity;
    if (!id || !id.startsWith("zone.") || id === "zone.home") return;
    const yes = this.shadowRoot.querySelector("[data-det-del-yes]");
    if (yes) { yes.disabled = true; yes.textContent = "删除中…"; }
    try {
      await this._hass.callWS({ type: "zone/delete", zone_id: id.slice(5) });
      this._detailEntity = "";
      this._panelView = "list";
      const bar = this.shadowRoot.querySelector("[data-det-delbar]");
      if (bar) bar.hidden = true;
      const back = this.shadowRoot.querySelector("[data-detail-back]");
      if (back) back.click();   // 复用「返回列表」的视图切换逻辑
      this._toast("已删除该地点");
      Promise.resolve().then(() => { this._update(); this._renderList(); this._renderEntityPicker(); });
    } catch (err) {
      console.warn("[ha-map-cn] zone/delete failed:", err);
      this._toast(`删除失败：${err?.message || err}`, 3600);
    } finally {
      if (yes) { yes.disabled = false; yes.textContent = "删除"; }
    }
  }

  /* 最近 24h 活动时间线：官方 ACTIVITY_HOURS=24 / 最多 20 条 / 默认显示 5 条 */
  static ACTIVITY_MAX = 20;
  async _loadActivity(entityId) {
    const req = (this._actReq = (this._actReq || 0) + 1);
    const bodyEl = this.shadowRoot.querySelector("[data-activity]");
    if (!bodyEl) return;
    this._actFailed = false;
    this._actEntries = null;
    this._actExpanded = false;
    bodyEl.innerHTML = `<div class="cmc-act-empty">加载中…</div>`;
    const isZone = entityId.startsWith("zone.");
    // zone 详情 = 全部人员进出该区域；实体详情 = 自己的状态变化
    const ids = isZone ? this._listEntries().people.map((s) => s.entity_id) : [entityId];
    if (!ids.length) {
      this._actEntries = [];
      this._renderActivity();
      return;
    }
    let history;
    try {
      // 与官方 fetchDateWS 同一条 WebSocket 消息
      history = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
        end_time: new Date().toISOString(),
        entity_ids: ids,
        minimal_response: false,
        no_attributes: false,
      });
    } catch {
      history = null;
    }
    if (req !== this._actReq) return; // 加载期间用户切到了别的实体
    this._actFailed = history === null;
    this._actEntries = this._computeActivity(entityId, history, isZone, ids);
    this._renderActivity();
  }

  _computeActivity(entityId, history, isZone, personIds) {
    const NO_LOC = ["unavailable", "unknown"];
    const since = Date.now() - 24 * 3600 * 1000;
    const out = [];
    if (isZone) {
      for (const pid of personIds) {
        const person = this._hass?.states?.[pid];
        let wasIn;
        for (const e of history?.[pid] || []) {
          if (NO_LOC.includes(e.s)) continue;
          const inZone = Array.isArray(e.a?.in_zones) ? e.a.in_zones.includes(entityId) : false;
          // 窗口开始时的第一帧不算事件；只有进/出的变化才算
          const isEvent = wasIn === undefined ? inZone : inZone !== wasIn;
          if (isEvent && e.lu * 1000 >= since) {
            out.push({ entityId: pid, name: person?.attributes?.friendly_name || pid, picture: person?.attributes?.entity_picture, when: e.lu * 1000, arrived: inZone });
          }
          wasIn = inZone;
        }
      }
      out.sort((a, b) => b.when - a.when);
    } else {
      let prev;
      for (const e of history?.[entityId] || []) {
        if (NO_LOC.includes(e.s)) continue;
        if (e.s === prev) continue; // 只留状态变化
        prev = e.s;
        if (e.lu * 1000 < since) continue;
        out.push({ entityId, state: e.s, when: e.lu * 1000 });
      }
      out.reverse(); // 最新在前
    }
    return out.slice(0, HaCnMapCard.ACTIVITY_MAX);
  }

  _renderActivity() {
    const bodyEl = this.shadowRoot.querySelector("[data-activity]");
    if (!bodyEl) return;
    if (this._actFailed) {
      bodyEl.innerHTML = `<div class="cmc-act-empty">活动记录不可用</div>`;
      return;
    }
    const list = this._actEntries;
    if (!list || !list.length) {
      bodyEl.innerHTML = `<div class="cmc-act-empty">最近 24 小时没有活动</div>`;
      return;
    }
    const shown = this._actExpanded ? list : list.slice(0, 5);
    const hhmm = (t) => {
      const d = new Date(t);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const rows = shown.map((en) => {
      let hl, prefix = "";
      if (en.arrived !== undefined) {
        // 区域详情：谁进入 / 离开
        hl = escapeHtml(en.name);
        prefix = en.arrived ? "进入" : "离开";
      } else {
        hl = escapeHtml(this._activityHeadline(en.state));
      }
      const ent = this._hass?.states?.[en.entityId];
      const nm = en.name || ent?.attributes?.friendly_name || en.entityId;
      const pic = en.picture || ent?.attributes?.entity_picture;
      const av = pic
        ? `<img src="${escapeAttr(pic)}" referrerpolicy="no-referrer" alt="">`
        : escapeHtml(this._initial(nm));
      return `<div class="cmc-act-row">
        <span class="cmc-act-av" data-i="${escapeAttr(this._initial(nm))}">${av}</span>
        <span class="cmc-act-tx">
          <span class="cmc-act-hl">${hl}</span>
          <span class="cmc-act-when">${prefix ? `${prefix} · ` : ""}${hhmm(en.when)} · ${escapeHtml(this._relTime(en.when) || "刚刚")}</span>
        </span>
      </div>`;
    });
    bodyEl.innerHTML = `<div class="cmc-act-body-inner">${rows.join("")}</div>${
      list.length > shown.length
        ? `<button class="cmc-act-more" data-act-more type="button">显示全部 ${list.length} 条</button>`
        : ""
    }`;
    bodyEl.querySelector("[data-act-more]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._actExpanded = true;
      this._renderActivity();
    });
    // 头像加载失败（离线/失效的 entity_picture）→ 回落到首字母
    bodyEl.querySelectorAll(".cmc-act-av img").forEach((img) => {
      img.addEventListener("error", () => {
        const box = img.parentElement;
        box.textContent = box.dataset.i || "?";
      });
    });
  }

  /* 状态值 → 人话：zone object_id / home / not_home / 其它 */
  _activityHeadline(state) {
    const s = String(state);
    if (s === "home") return "在家";
    if (s === "not_home") return "离家";
    const z = this._hass?.states?.[`zone.${s}`];
    if (z) return `在 ${z.attributes?.friendly_name || s}`;
    return s;
  }

  /* ---- 条件显示（官方条件卡片语义）----
     conditions: [{entity, state?, state_not?, attribute?}]，全部满足才显示。
     entity 不存在视为不满足；空/缺省永远显示。attribute 存在时比较属性值而非状态 */
  _meetsConditions() {
    const cs = this._config?.conditions;
    const hass = this._hass;
    if (!Array.isArray(cs) || !cs.length || !hass) return true;
    return cs.every((c) => {
      const st = c?.entity ? hass.states[c.entity] : null;
      if (!st) return false;
      const val = c.attribute != null
        ? String(st.attributes?.[c.attribute])
        : String(st.state);
      if (c.state != null && val !== String(c.state)) return false;
      if (c.state_not != null && val === String(c.state_not)) return false;
      return true;
    });
  }

  /* 评估条件并切换整卡可见性；返回 true = 当前隐藏，_update 不必再走渲染 */
  _applyConditions() {
    const ok = this._meetsConditions();
    if (typeof this.style !== "undefined") this.style.display = ok ? "" : "none";
    return !ok;
  }

  /* 查某实体的逐实体配置：entities 条目既可按 entity 精确点名，
     也可用 {source: "xxx"} 匹配指定来源的 geo_location 实体（v1.1.5） */
  _entityConf(entityId) {
    const st = this._hass?.states?.[entityId];
    return (this._config?.entities || []).find((e) =>
      typeof e !== "object" ? e === entityId
        : e.entity ? e.entity === entityId
        : e.source ? entityId.startsWith("geo_location.") && st?.attributes?.source === e.source
        : false
    );
  }

  _update() {
    if (this._applyConditions()) return;   // conditions 不满足：整卡隐藏，布局不留空白
    if (this._isPreviewCard()) {
      // 预览缩略卡：收敛到静态示意底图，清空标记/圈层/轨迹，不收集实体、不自动适配、不渲染列表
      this._applyPreviewState();
      return;
    }
    this._autoLocateHome();
    const hass = this._hass, cfg = this._config;
    // 比例尺开关（官方字段 scale_ruler；默认保留常显）
    const scaleEl = this.shadowRoot.querySelector(".cmc-scale");
    if (scaleEl) scaleEl.style.display = cfg.show_scale === false ? "none" : "";
    const states = this._collectEntities();
    const markers = [];
    const pts = [];

    states.forEach((s) => {
      if (!s || !s.entity_id) return;
      const sa = s.attributes || {};
      const { latitude, longitude, friendly_name } = sa;
      if (latitude == null) return;
      let lat = latitude, lng = longitude;
      if (this._basemapShift) [lat, lng] = GCJ.wgs2gcj(lat, lng);
      const pic = sa.entity_picture;
      // 按域给默认图标，避免实体自带的地图类 icon（如 map-marker-radius）显示成放大镜
      const domain = s.entity_id.split(".")[0];
      const domainIcon =
        domain === "person" ? "mdi:account"
        : domain === "device_tracker" ? "mdi:cellphone-marker"
        : "mdi:map-marker";
      const icon = sa.icon || domainIcon;
      // 每实体配置：{ entity, color, name, label_mode, attribute, unit, focus }（source 写法见 _entityConf）
      const conf = this._entityConf(s.entity_id);
      const name = conf?.name || friendly_name || s.entity_id;
      const color =
        conf?.color ||
        sa.color ||
        (domain === "person" ? "#58a6f0" : "#8bc34a");
      markers.push({
        lat, lng, entityId: s.entity_id,
        picture: pic || "",
        color,
        short: name,
        clusterable: true,
        icon,
        label: cfg.show_labels === false ? "" : this._markerLabel(s, conf, cfg, name),
        sub: cfg.show_status === false ? "" : this._markerSub(s, states),
        offline: OFFLINE_STATES.has(String(s.state).toLowerCase()),
      });
      pts.push({ lat, lng }); // fitBounds 必须用底图坐标系（已纠偏），否则自动适配中心偏 500m
    });

    const zoneCircles = [];
    if (cfg.show_zones) {
      Object.values(hass.states).filter((z) => z && z.entity_id?.startsWith("zone.")).forEach((z) => {
        const za = z.attributes || {};
        const { latitude, longitude, friendly_name, passive, radius } = za;
        if (latitude == null || passive) return;
        if ((cfg.hidden_entities || []).includes(z.entity_id)) return;
        let lat = latitude, lng = longitude, radiusAttr = radius;
        // 家：用户在设置里自定义了坐标/半径就覆盖 HA zone.home 的属性（只影响卡片，不改 HA 配置）
        if (z.entity_id === "zone.home") {
          if (cfg.home_lat != null && cfg.home_lat !== "" && cfg.home_lng != null && cfg.home_lng !== "") {
            lat = Number(cfg.home_lat); lng = Number(cfg.home_lng);
          }
          if (cfg.home_radius != null && cfg.home_radius !== "" && Number(cfg.home_radius) > 0) {
            radiusAttr = Number(cfg.home_radius);
          }
        }
        if (this._basemapShift) [lat, lng] = GCJ.wgs2gcj(lat, lng);
        const name = friendly_name || z.entity_id;
        markers.push({
          lat, lng,
          entityId: z.entity_id,
          short: name,
          label: cfg.show_labels === false ? "" : name,
          clusterable: false,   // 家/区域不参与聚合，永远单独显示
          home: true,
          draggable: z.entity_id === "zone.home",   // 只能拖家（其他区域没有对应的覆盖配置）
          icon: za.icon || "mdi:home",
        });
        pts.push({ lat, lng });
        // 区域半径圈：radius 才是 zone 的核心属性（官方把 zone 画成带半径的圆）。
        // 旧版本只画小房子图标，半径信息完全丢失（v1.0.2 补）
        const r = Number(radiusAttr);
        if (cfg.show_zone_radius !== false && Number.isFinite(r) && r > 0) {
          zoneCircles.push({
            entityId: z.entity_id,
            lat, lng,
            radius: r,
            color: this._zoneColor(z),
            dashed: true,
            fillOpacity: 0.12,
            strokeOpacity: 0.55,
            strokeWidth: 2,
            handle: z.entity_id === "zone.home",   // 家半径圈带一个可拖动的小手柄
          });
          if (cfg.fit_zones) {
            // 半径圈的四极值点也纳入自动适配，否则大区域会被裁掉半圈
            const dLat = r / 111320;
            const dLng = r / (111320 * Math.cos((lat * Math.PI) / 180));
            pts.push({ lat: lat + dLat, lng }, { lat: lat - dLat, lng });
            pts.push({ lat, lng: lng + dLng }, { lat, lng: lng - dLng });
          }
        }
      });
    }

    // 取点预览：选了位置还没创建时，在图上放一根橙色虚线针 + 当前半径圈，
    // 用户可以边看图边改半径、或再点地图换位置（不进 pts，避免触发自动适配跳视野）
    if (this._picking && this._pickDraft) {
      let dLat = this._pickDraft.lat, dLng = this._pickDraft.lng;
      if (this._basemapShift) [dLat, dLng] = GCJ.wgs2gcj(dLat, dLng);
      const nameEl = this.shadowRoot.querySelector("[data-place-name]");
      const radEl = this.shadowRoot.querySelector("[data-place-radius]");
      const dName = String(nameEl?.value || "").trim() || "新地点";
      const dRadius = Math.min(100000, Math.max(20, Math.round(Number(radEl?.value)) || 100));
      const snappedName = this._pickSnapName || "";
      const draftColor = snappedName ? SNAP_COLOR : DRAFT_COLOR;
      markers.push({
        lat: dLat, lng: dLng, entityId: DRAFT_ID,
        short: dName,
        label: cfg.show_labels === false ? "" : (snappedName ? `${dName} · 已吸附` : dName),
        clusterable: false,
        draggable: true,   // 长按可拖动微调位置（engine 侧 180ms arm）
        icon: snappedName ? "mdi:map-marker-check" : "mdi:map-marker-plus",
        color: draftColor,
      });
      zoneCircles.push({
        entityId: DRAFT_ID, lat: dLat, lng: dLng, radius: dRadius,
        color: draftColor, dashed: !snappedName, fillOpacity: snappedName ? 0.16 : 0.1, strokeOpacity: snappedName ? 0.85 : 0.6, strokeWidth: 2,
      });
      if (snappedName) {
        // 吸附目标上加一圈「聚光」环，人多时也能一眼看出吸到了谁
        const z = Number(this._engine?.zoom) || 12;
        const mpp = (156543.03392 * Math.cos((dLat * Math.PI) / 180)) / 2 ** z;
        zoneCircles.push({
          entityId: SNAP_HL_ID, lat: dLat, lng: dLng, radius: Math.max(15, Math.round(mpp * 22)),
          color: SNAP_COLOR, dashed: false, fillOpacity: 0.1, strokeOpacity: 0.95, strokeWidth: 2,
        });
      }
    }

    // 「预览吸附范围」：不依赖取点模式，独立画在每个人/设备周围
    if (this._snapPrev) {
      const refPt = this._homeWgs84() || { lat: 39.9, lng: 116.4 };
      const zz = Number(this._engine?.zoom) || 12;
      const mppP = (156543.03392 * Math.cos((refPt.lat * Math.PI) / 180)) / 2 ** zz;
      const pxP = Math.min(120, Math.max(10, Number(cfg.snap_px) || 44));
      const gg = this._listEntries();
      [...gg.people, ...gg.devices].forEach((st, i) => {
        const a = st.attributes || {};
        const la = Number(a.latitude), ln = Number(a.longitude);
        if (!Number.isFinite(la) || !Number.isFinite(ln)) return;
        let pLat = la, pLng = ln;
        if (this._basemapShift) [pLat, pLng] = GCJ.wgs2gcj(pLat, pLng);
        zoneCircles.push({
          entityId: `${SNAP_PREV_ID}_${i}`, lat: pLat, lng: pLng, radius: Math.max(15, Math.round(mppP * pxP)),
          color: "#90a4ae", dashed: true, fillOpacity: 0.06, strokeOpacity: 0.5, strokeWidth: 1,
        });
      });
    }

    this._lastMarkers = markers; // 聚焦缩放要用显示坐标（已按底图纠偏）算最近标记
    this._engine.setMarkers(markers, { cluster: cfg.show_cluster !== false });
    this._syncTracks(states);
    // 圈层：区域半径圈在下、GPS 精度圈在上（都在轨迹层，标记之下）
    const circles = [...zoneCircles];
    if (cfg.show_accuracy !== false) {
      states.forEach((s) => {
        const sa = s.attributes || {};
        const acc = Number(sa.gps_accuracy);
        const { latitude, longitude } = sa;
        if (!Number.isFinite(acc) || acc <= 0 || latitude == null) return;
        if (s.entity_id.startsWith("zone.")) return;
        let clat = latitude, clng = longitude;
        if (this._basemapShift) [clat, clng] = GCJ.wgs2gcj(clat, clng);
        const color =
          this._entityConf(s.entity_id)?.color ||
          sa.color ||
          (s.entity_id.split(".")[0] === "person" ? "#58a6f0" : "#8bc34a");
        circles.push({ entityId: s.entity_id, lat: clat, lng: clng, radius: acc, color });
      });
    }
    this._engine.setAccuracyCircles(circles);
    // 只在首次、且用户还没手动拖动/缩放时自动适配视野
    if (cfg.fit_entities && pts.length && !this._didFit && !this._engine._userMoved) {
      // 全屏时给概览面板留出空间，免得标记被面板盖住
      this._engine.fitBounds(pts, this._fitPadding());
      this._didFit = true;
    } else if (!this._didFit) {
      this._engine.render();
    }
    // URL 深链：链接里带 ?entity_id=… 时首次渲染后直接定位到该实体
    this._applyUrlSelection();
    // entities 对象里的 focus: true：首次渲染后把视野聚焦到该实体（URL 深链优先，v1.1.5）
    if (!this._urlApplied && !this._focusApplied) {
      const fe = (cfg.entities || []).find((e) => typeof e === "object" && e.focus && e.entity);
      if (fe && this._hass.states[fe.entity]?.attributes?.latitude != null) {
        this._focusApplied = true;
        this.focusEntity(fe.entity);
      }
    }
    // 详情页开着时保证标记仍处于选中态：setMarkers 重建 DOM 时若找不到会把它清空
    if (this._panelView === "detail" && this._detailEntity &&
        this._engine._selectedEntity !== this._detailEntity) {
      this._engine.setSelected(this._detailEntity);
    }
    // 列表里的状态文字（"离家 · 4 分钟前"）需要跟着 hass 刷新
    if (this._panelView === "detail") { this._renderDetailHeader(); this._renderCompass(); }
    else if (this._panelView !== "settings") this._renderList();
    // 新用户引导条：未设置有效家坐标时提示手动定位到家里
    this._syncOnboard();
  }

  /* 自动适配时的内边距：全屏 + 面板展开时避开面板覆盖区
     （padding 会从可用宽高里扣两次，所以必须 clamp，否则会算出负数把缩放压到 3 级） */
  _isPhone() {
    try { return window.matchMedia("(max-width: 600px)").matches; } catch { return false; }
  }

  _fitPadding() {
    const w = this._engine?.container.clientWidth || 400;
    const h = this._engine?.container.clientHeight || 300;
    const base = Math.round(Math.min(w, h) * 0.08);
    // 手机上底部抽屉（peek / 半屏 / 全屏）会盖在地图下面，不管面板当前开没开，
    // 首次自动适配视野时都要给底部留一块，否则 home 标记被抽屉挡住
    if (this._phone) {
      const sheetH = Number(this._sheetH) || Number(this._sheetHalf) || 0;
      // 目标：把地理中心放到「可视地图区（屏幕高 - 抽屉高）的中点」，
      // 即 bottom-padding ≈ 抽屉高 + 可视区高/2 ≈ 抽屉高/2 + 屏高/2
      const pad = sheetH ? Math.round(sheetH * 0.95) : Math.round(h * 0.45);
      const bottom = Math.max(base, Math.min(pad, Math.floor(h * 0.75)));
      return { top: base, right: base, bottom, left: base };
    }
    if (!this._isFull || !this._panelOpen) return base;
    const pad = Math.round(w * 0.28) + 12;    // 左侧浮层
    return Math.max(base, Math.min(pad, Math.floor(Math.min(w, h) * 0.35)));
  }

  _cfgHidden() {
    return Array.isArray(this._config?.hidden_entities) ? this._config.hidden_entities : [];
  }

  /* ---- 概览列表（对齐官方 hui-map-overview 的分组与文案） ---- */
  _listEntries() {
    const hass = this._hass;
    if (!hass) return { people: [], devices: [], zones: [] };
    const ids = new Set(this._collectEntities().map((e) => e.entity_id));
    const people = [], devices = [], zones = [];
    // 人员：按 HA 里全部 person 实体列出，不看它当前有没有坐标。
    // 否则某人定位掉线（person 状态没有 latitude）时「人员」Tab 会整组消失，像被删掉一样。
    const hiddenIds = this._cfgHidden();
    Object.values(hass.states).forEach((st) => {
      if (!st.entity_id.startsWith("person.")) return;
      if (hiddenIds.includes(st.entity_id)) return;
      if (this._config.respect_hidden !== false && this._hiddenIds?.has(st.entity_id)) return;
      people.push(st);
    });
    ids.forEach((id) => {
      const st = hass.states[id];
      if (!st) return;
      if (id.startsWith("device_tracker.") || id.startsWith("geo_location.")) devices.push(st);
    });
    // 区域：该区域里有人时计数才有意义
    Object.values(hass.states).forEach((st) => {
      if (st && st.entity_id.startsWith("zone.") && !st.attributes?.passive) zones.push(st);
    });
    const hasLoc = (st) => st?.attributes?.latitude != null;
    people.sort((a, b) => (hasLoc(b) ? 1 : 0) - (hasLoc(a) ? 1 : 0));
    devices.sort((a, b) => (hasLoc(b) ? 1 : 0) - (hasLoc(a) ? 1 : 0));
    return { people, devices, zones };
  }

  /* 标记下方的短状态行：对齐官方 hui-map-marker 的副标题语义
     优先级：离线 > 区域名（在家/在公司）> 速度 > 电量 > 离家 > 相对时间 */
  /* 官方 label_mode 语义：name（默认）| state | attribute | none。
     每实体配置（entities 里的对象）优先于全局；attribute 模式取 conf.attribute */
  _markerLabel(st, conf, cfg, name) {
    const mode = conf?.label_mode || cfg.label_mode || "name";
    if (mode === "none") return "";
    if (mode === "state") {
      const sa = st.attributes || {};
      const raw = String(st.state ?? "");
      if (!raw || raw === "unknown" || raw === "unavailable") return name;
      // 官方规范要求用 hass.formatEntityState 而不是原始状态（能拿到"在家"/"45 km/h"这类本地化文本）
      let v = raw, formatted = false;
      try {
        if (typeof this._hass?.formatEntityState === "function") {
          v = this._hass.formatEntityState(st);
          formatted = v !== raw;
        }
      } catch (_) {}
      const unit = conf?.unit || sa.unit_of_measurement || "";
      return !formatted && unit && /^[\d.,+-]+$/.test(v) ? `${v} ${unit}` : v;
    }
    if (mode === "attribute") {
      const attr = conf?.attribute;
      const raw = attr ? (st.attributes || {})[attr] : null;
      if (raw == null || raw === "") return name;
      const unit = conf?.unit || (attr === "battery" ? "%" : "");
      return unit ? `${raw} ${unit}` : String(raw);
    }
    return name;
  }

  _markerSub(st, all) {
    if (!st || !st.entity_id) return "";
    const state = String(st.state ?? "").toLowerCase();
    if (OFFLINE_STATES.has(state)) return "离线";
    const a = st.attributes || {};
    if (st.entity_id.startsWith("zone.")) return "";
    // 区域：person 的 state 就是 zone 的 object_id
    if (state && state !== "not_home" && state !== "home") {
      const z = all.find((s) => s.entity_id === `zone.${state}`);
      if (z) return z.attributes?.friendly_name || state;
    }
    if (state === "home") return "在家";
    const kmh = Number(a.speed);
    if (Number.isFinite(kmh) && kmh > 0) {
      const v = a.speed_unit === "mph" ? `${Math.round(kmh)} mph` : `${Math.round(kmh * 3.6)} km/h`;
      return v;
    }
    const bat = Number(a.battery_level ?? a.battery);
    if (Number.isFinite(bat) && bat >= 0 && bat <= 100 && a.battery_level != null) return `电量 ${Math.round(bat)}%`;
    if (state === "not_home") {
      // zone 详情：谁正在这个区域里（人员/设备 state 直接等于 zone 实体 id）
    const occEl2 = this.shadowRoot.querySelector("[data-det-occ-list]");
    if (occEl2) {
      if (this._detailEntity && this._detailEntity.startsWith("zone.")) {
        const names = Object.values(this._hass?.states || {})
          .filter((x) => x && x.state === this._detailEntity)
          .map((x) => x.attributes?.friendly_name || x.entity_id);
        occEl2.innerHTML = names.length
          ? `当前在区域内：<b>${names.map((n) => escapeHtml(n)).join("、")}</b>`
          : "当前区域里没有人";
        occEl2.hidden = false;
      } else {
        occEl2.hidden = true;
      }
    }
    const rel = this._relTime(st.last_updated || st.last_changed);
      return rel ? `离家 · ${rel}` : "离家";
    }
    return this._relTime(st.last_updated || st.last_changed);
  }

  /* 区域配色：官方 zoneColor —— 家取主色，非被动区域按实体 id 取一个稳定调色板色 */
  _zoneColor(st) {
    const css = getComputedStyle(this);
    if (!st?.entity_id) return "#03a9f4";
    if (st.entity_id === "zone.home") {
      return css.getPropertyValue("--primary-color").trim() || "#03a9f4";
    }
    const palette = ["#5c6bc0", "#26a69a", "#8d6e63", "#7e57c2", "#42a5f5"];
    let h = 5381;
    for (let i = 0; i < st.entity_id.length; i++) h = (h * 33 + st.entity_id.charCodeAt(i)) % 2147483647;
    return palette[h % palette.length];
  }

  _zoneForState(st, zones) {
    if (!st) return null;
    const state = String(st.state || "").toLowerCase();
    if (state === "not_home" || state === "unknown" || state === "unavailable") return null;
    const inZone = zones.find((z) => z.attributes?.persons?.includes(st.entity_id));
    if (inZone) return inZone;
    // state 就是 zone 的 object_id（persons 属性缺失时的常见口径）
    const byId = zones.find((z) => z.entity_id === `zone.${state}`);
    if (byId) return byId;
    const byName = zones.find((z) => (z.attributes?.friendly_name || "").toLowerCase() === state);
    if (byName) return byName;
    if (state === "home") return zones.find((z) => z.entity_id === "zone.home") || null;
    return null;
  }

  _relTime(iso) {
    const t = typeof iso === "string" ? Date.parse(iso) : Number(iso);
    if (!Number.isFinite(t)) return "";
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return `${s} 秒前`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} 分钟前`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} 小时前`;
    return `${Math.round(h / 24)} 天前`;
  }

  /* 官方用 ha-state-icon 取实体图标；这里做轻量兜底，避免依赖内部组件 */
  _icon(st) {
    const a = st?.attributes || {};
    if (a.icon) return a.icon;
    const d = st?.entity_id?.split(".")[0];
    if (d === "person") return "mdi:account";
    if (d === "zone") return "mdi:map-marker-radius";
    if (d === "device_tracker") return "mdi:cellphone-marker";
    return "mdi:map-marker";
  }

  _initial(name) {
    const n = String(name || "?").trim();
    return n ? n.slice(0, 1).toUpperCase() : "?";
  }

  /* Tab 药丸：跟着当前可见的选中按钮走；容器还没布局时（offsetWidth=0）留到下一帧再量 */
  _syncTabPill() {
    const tabsEl = this.shadowRoot.querySelector(".cmc-tabs");
    if (!tabsEl) return;
    const pill = tabsEl.querySelector(".pill");
    if (!pill) return;
    const btns = [...tabsEl.querySelectorAll("[data-tab]")].filter((b) => !b.hidden);
    const active = btns.find((b) => b.getAttribute("aria-selected") === "true");
    if (!active || btns.length <= 1) { pill.style.display = "none"; return; }
    pill.style.display = "";
    tabsEl.style.setProperty("--n", String(btns.length));
    const left = active.offsetLeft, width = active.offsetWidth;
    if (width) { pill.style.left = `${left}px`; pill.style.width = `${width}px`; }
  }

  _renderList() {
    this._detachOrientation();
    const listEl = this.shadowRoot.querySelector("[data-list]");
    const tabsEl = this.shadowRoot.querySelector(".cmc-tabs");
    if (!listEl) return;
    // 预览缩略卡：不收集实体、不渲染列表，面板本就被 CSS 隐藏，避免把当前实例实体带进预览 DOM
    if (this._isPreviewCard()) {
      listEl.innerHTML = "";
      if (tabsEl) tabsEl.querySelectorAll("[data-tab]").forEach((b) => { b.hidden = true; b.disabled = true; });
      return;
    }
    const g = this._listEntries();
    const zones = g.zones;
    const counts = { people: g.people.length, devices: g.devices.length, zones: zones.length };
    // 对齐官方：只保留有内容的分组；当前分组空了就落到第一个非空分组
    let tabs = this._tab;
    if (!tabs || !counts[tabs]) {
      tabs = ["people", "devices", "zones"].find((k) => counts[k] > 0) || "people";
    }
    this._tab = tabs;
    const hasAny = counts.people + counts.devices + counts.zones > 0;

    // Tab 药丸位置 + 无障碍属性（roving tabindex，官方 hui-map-overview 同款）
    if (tabsEl) {
      const btns = [...tabsEl.querySelectorAll("[data-tab]")];
      btns.forEach((b) => {
        const n = counts[b.dataset.tab] > 0;
        const sel = n && b.dataset.tab === tabs;
        b.hidden = !n;
        b.setAttribute("aria-selected", String(sel));
        b.disabled = !n;
        b.tabIndex = sel ? 0 : -1;
      });
      // 只剩一组时官方会退化成标题（single-tab），这里隐藏滑块，按钮自然铺满
      tabsEl.classList.toggle("single", btns.filter((b) => !b.hidden).length <= 1);
      this._syncTabPill();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => this._syncTabPill());
      }
    }
    // tabpanel 的 aria-labelledby 跟着当前分组走
    listEl.setAttribute("aria-labelledby", `cmc-tab-${tabs}`);

    const rows = [];
    // 行结构对齐官方：ha-list-base > ha-list-item-button（headline / supporting-text 槽）
    const mkRow = (st, name, sub, picture) => `
      <ha-list-item-button class="cmc-item" data-entity="${st.entity_id}">
        <div class="cmc-item-av" slot="start" aria-hidden="true">${
          picture ? `<img src="${escapeAttr(picture)}" referrerpolicy="no-referrer" alt="">`
          : /^[a-z]+:/.test(this._icon(st)) ? `<ha-icon icon="${escapeAttr(this._icon(st))}"></ha-icon>`
          : escapeHtml(this._initial(name))}</div>
        <span slot="headline">${escapeHtml(name)}</span>
        <span slot="supporting-text">${escapeHtml(sub)}</span>
      </ha-list-item-button>`;

    const items = tabs === "people" ? g.people : tabs === "devices" ? g.devices : zones;
    items.forEach((st) => {
      const ra = st.attributes || {};
      const name = ra.friendly_name || st.entity_id;
      if (tabs === "zones") {
        const n = Number(st.state);
        rows.push(mkRow(st, name, Number.isNaN(n) ? "" : `${n} 人在此`, null));
        return;
      }
      const zone = this._zoneForState(st, zones);
      let state;
      if (zone) state = `在 ${zone.attributes.friendly_name || "区域"}`;
      else if (st.state === "not_home") state = "离家";
      else if (st.state === "home") state = "在家";
      else state = st.state;
      const sub = `${state} · ${this._relTime(st.last_updated)}`;
      rows.push(mkRow(st, name, sub, ra.entity_picture));
    });

    listEl.innerHTML = rows.length
      ? `<ha-list-base>${rows.join("")}</ha-list-base>`
      : !hasAny
        ? `<div class="cmc-empty">地图上还没有可显示的实体</div>`
        : `<div class="cmc-empty">暂无${{ people: "人员", devices: "设备", zones: "区域" }[tabs]}</div>`;

    listEl.querySelectorAll("[data-entity]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = b.dataset.entity;
        if (!this._hass?.states?.[id]) return;
        // 对齐官方：点列表项 = 聚焦飞行 + 选中；已选中时再点开 more-info
        if (this._engine?._selectedEntity === id) {
          this._openMoreInfo(id);
        } else {
          this.focusEntity(id);
        }
      });
    });
  }

  getCardSize() {
    // 编辑/选择器上下文：按紧凑卡片排格子，不给全屏大值，避免卡片把编辑器网格撑满
    if (this._inEditContext()) {
      const r0 = this._parseAspect(this._config?.aspect_ratio);
      if (r0) return 1 + Math.floor(((100 * r0.h) / r0.w) / 25) || 3;
      return Math.ceil((this._config?.height || 360) / 50) + 1;
    }
    // 全屏模式下高度由视口决定，给个大值免得 HA 按 360px 排格子
    if (this._layout === LAYOUT.FULL || this.classList.contains("cmc-bleed")) return 10;
    // 官方 hui-map-card 的算法：有宽高比时按比例折算成 50px 一格
    const r = this._parseAspect(this._config?.aspect_ratio);
    if (r) return 1 + Math.floor(((100 * r.h) / r.w) / 25) || 3;
    return Math.ceil((this._config?.height || 360) / 50) + 1;
  }

  /* 官方卡片 API：sections 视图的栅格尺寸。
     栅格 12 列、行高 56px；不给这个方法时卡片会占满整段且高度不可调 */
  getGridOptions() {
    if (!this._inEditContext() && (this._layout === LAYOUT.FULL || this.classList.contains("cmc-bleed"))) {
      return { columns: "full", rows: 8, min_columns: 6, min_rows: 2, max_rows: 20 };
    }
    const px = Number(this._config?.height) || 360;
    const rows = Math.min(20, Math.max(3, Math.round(px / 56)));
    return { columns: 12, rows, min_columns: 6, min_rows: 2, max_rows: 20 };
  }

  /* 兼容 HA 2024.x 的 sections 旧接口（2024.11+ 走 getGridOptions） */
  getLayoutOptions() {
    const g = this.getGridOptions();
    return {
      grid_columns: g.columns,
      grid_rows: g.rows,
      grid_min_columns: g.min_columns,
      grid_min_rows: g.min_rows,
    };
  }

  static async getConfigElement() {
    return document.createElement("ha-cn-map-card-editor");
  }
}


export { HaCnMapCard };
