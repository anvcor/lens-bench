/* ===================================================================
   shot-ui.js — 实拍模拟二级页交互控制、渐进追迹调度、实时 ISP 与取景器
   依赖全局契约：
     - window.LENSBENCH_SHOT_HOST（app.js 提供）
     - window.SHOT_OPTICS（shot-optics.js）
     - window.SHOT_SCENES（shot-scenes.js）
     - window.SHOTGPU（shot-webgpu.js） / window.SHOTCPU（shot-cpu.js）
     - window.SHOT_ISP（shot-isp.js）
   =================================================================== */

var SHOT_UI = (function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var D_MIN_MM = 300;        // 滑块最近端 0.3 m（数值输入框可手填更近的微距距离）
  var D_INF_THRESH = 1e7;    // >= 10 km 视为无限远
  var FNO_MAX = 22;

  var S = {
    open: false,
    initialized: false,
    listenersBound: false,

    // 后端状态
    backendType: 'gpu',
    gpuAvailable: null,
    backends: { gpu: null, cpu: null },
    backendPromises: { gpu: null, cpu: null },
    backendInfo: null,

    // 镜头与光学包
    catalog: [],
    brands: [],
    lens: null,          // { id, name, brand, origin, entry, cfgIdx, sys, opt, rec, st? }
    lastMainSig: null,   // 上次同步主界面时的指纹
    lensPack: null,
    fno: null,
    fnoFullOpen: 2.0,
    nBlades: 0,
    bladeRotDeg: 0,
    usePol: false,

    // 场景与对焦
    sceneId: 'bust_remaster_web',
    rawScene: null,
    activeScene: null,
    activeSceneKey: '',
    autoFov: true,
    showBokehGrid: true,
    bokehGain: 1.0,
    customScenes: {},
    sceneLoadSeq: 0,
    focusMm: Infinity,
    defocusMm: 0,
    activePresetKey: null,
    clickFocusOn: true,
    focusMark: null,     // { u, v, focusMm, label }

    // 渲染与调度
    outW: 1620,
    outH: 1080,
    targetSpp: 16,
    seed: 1,
    activeJob: null,
    renderSeq: 0,
    debounceTimer: null,
    isRendering: false,

    // 线性图缓存与实时 ISP
    lastLinearRgb: null,
    lastW: 0,
    lastH: 0,
    lastAutoScale: null,
    ispRgbaBuf: null,
    ispImageData: null,
    isp: { exposureEv: 0.15, shoulder: 0.45, denoise: 0.0, sharpen: 0.0, percentile: 99.4 },
    ispRaf: 0,
    userAdjustingIsp: false,

    // 取景器缩放 / 平移 / 1:1 放大镜
    zoomMode: 'fit',
    zoom: 1,
    panX: 0,
    panY: 0,
    dragging: false,
    dragMoved: false,
    dragStartX: 0,
    dragStartY: 0,
    dragPanX: 0,
    dragPanY: 0,
    loupeOn: false,
    loupeLocked: false,
    loupeZoom: 5,
    loupePeakOverlay: false,
    loupeU: 0.5,
    loupeV: 0.5,
    loupePeakCtxKey: '',
    loupePeakMax: 0,
    loupePeakBestFocus: null,
    loupePeakBestDefocus: 0,
    loupePeakSamples: 0,
    stageBlobUrl: null,
    stageBlobTimer: 0,
    stageBlobSeq: 0
  };

  /* ================= 工具函数 ================= */
  function host() { return window.LENSBENCH_SHOT_HOST || null; }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  }
  function fmtNum(v, digits) {
    return (isFinite(v) ? v : 0).toFixed(digits === undefined ? 2 : digits);
  }
  function fmtFno(v) {
    if (!isFinite(v) || v <= 0) return '—';
    return v < 10 ? (+v.toFixed(2)).toString() : (+v.toFixed(1)).toString();
  }
  function fmtFocusDist(mm) {
    if (!isFinite(mm) || mm <= 0 || mm >= D_INF_THRESH) return '∞';
    if (mm >= 10000) return (mm / 1000).toFixed(1) + ' m';
    if (mm >= 1000) return (mm / 1000).toFixed(2) + ' m';
    return Math.round(mm) + ' mm';
  }
  function fmtSizeKb(kb) {
    if (!(kb > 0)) return '';
    if (kb >= 1024) return '~' + (kb / 1024).toFixed(1) + ' MB';
    return '~' + Math.round(kb) + ' KB';
  }
  function parseRes(val) {
    var m = /^(\d+)x(\d+)$/i.exec(String(val || ''));
    if (!m) return { w: 1620, h: 1080 };
    return { w: Math.max(64, parseInt(m[1], 10)), h: Math.max(64, parseInt(m[2], 10)) };
  }
  function parseFocusInput(text) {
    var t = String(text == null ? '' : text).trim();
    if (!t || /^(inf|infinity|∞|无限|无穷)$/i.test(t)) return Infinity;
    var mMeter = /^([-+]?\d*\.?\d+)\s*m$/i.exec(t);
    if (mMeter) {
      var mv = parseFloat(mMeter[1]) * 1000;
      return (isFinite(mv) && mv > 0 && mv < D_INF_THRESH) ? mv : Infinity;
    }
    var v = parseFloat(t);
    if (!isFinite(v) || v <= 0 || v >= D_INF_THRESH) return Infinity;
    return v;
  }
  function flashBtn(btn, text, ok) {
    if (!btn) return;
    var old = btn.dataset.shotLabel || btn.textContent;
    btn.dataset.shotLabel = old;
    btn.textContent = text;
    btn.classList.toggle('ok', !!ok);
    clearTimeout(btn._shotFt);
    btn._shotFt = setTimeout(function () {
      btn.textContent = old;
      btn.classList.remove('ok');
    }, 1800);
  }
  function showNotice(msg) {
    var el = $('shotNotice');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  }
  function setStageMsg(msg) {
    var el = $('shotStageMsg');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  }

  /* ================= 滑块映射（光圈对数映射 + 对焦距离 1/D 映射） ================= */
  function fnoToSlider(f) {
    var lo = Math.max(0.5, Math.min(FNO_MAX - 0.1, S.fnoFullOpen || 2.0));
    var v = Math.max(lo, Math.min(FNO_MAX, f || lo));
    var denom = Math.log(FNO_MAX / lo);
    if (!(denom > 1e-9)) return 0;
    return Math.round(1000 * Math.log(v / lo) / denom);
  }
  function sliderToFno(pos) {
    var lo = Math.max(0.5, Math.min(FNO_MAX - 0.1, S.fnoFullOpen || 2.0));
    var t = Math.max(0, Math.min(1, (+pos || 0) / 1000));
    if (t <= 0) return lo;
    if (t >= 1) return FNO_MAX;
    var raw = lo * Math.pow(FNO_MAX / lo, t);
    var step = raw < 4 ? 0.05 : raw < 10 ? 0.1 : 0.2;
    return Math.min(FNO_MAX, Math.max(lo, Math.round(raw / step) * step));
  }
  function focusToSlider(mm) {
    // 左端 0 = 0.3 m (300 mm)，右端 1000 = ∞，按 1/D 线性映射
    if (!isFinite(mm) || mm <= 0 || mm >= D_INF_THRESH) return 1000;
    var inv = 1 / Math.max(D_MIN_MM, mm);
    var frac = 1 - inv * D_MIN_MM;
    return Math.round(Math.max(0, Math.min(1000, frac * 1000)));
  }
  function sliderToFocus(pos) {
    var t = Math.max(0, Math.min(1000, +pos || 0)) / 1000;
    if (t >= 0.999) return Infinity;
    var inv = (1 - t) / D_MIN_MM;
    if (inv <= 1e-7) return Infinity;
    var mm = 1 / inv;
    return mm >= D_INF_THRESH ? Infinity : Math.round(mm);
  }

  /* ================= 传感器画幅推断（保持 3:2 方形像素） ================= */
  function inferSensorSize(lens) {
    var defaultW = 36, defaultH = 24;
    if (!lens) return { w: defaultW, h: defaultH };
    var spec = lens.entry && lens.entry.spec;
    if (spec && spec.format) {
      var fmt = String(spec.format);
      if (/全画幅|full\s*frame|\bFF\b|\b135\b|35mm/i.test(fmt)) return { w: 36, h: 24 };
      if (/中画幅|medium|44[×x]33|GFX/i.test(fmt)) return { w: 43.8, h: 29.2 };
      if (/APS-?C/i.test(fmt)) return { w: 23.5, h: 15.67 };
      if (/M4\/?3|micro\s*4\/3/i.test(fmt)) return { w: 18.0, h: 12.0 };
      if (/1\s*英寸|1["”]|1-?inch/i.test(fmt)) return { w: 13.2, h: 8.8 };
    }
    var hMax = 0;
    var rec = lens.rec, cfg = rec && rec.cfgs && rec.cfgs[lens.cfgIdx || 0];
    if (rec && rec.fmode === 'height') {
      hMax = (cfg && cfg.fov != null) ? +cfg.fov : (+rec.fov || 0);
    } else if (lens.sys && lens.opt) {
      var efl = Math.abs(lens.sys.efl || 0);
      var fov = +lens.opt.maxFov || 0;
      if (efl > 0 && fov > 0 && fov < 88) hMax = efl * Math.tan(fov * Math.PI / 180);
    }
    if (hMax >= 20.5 && hMax <= 22.8) return { w: 36, h: 24 };
    if (hMax > 0.5 && hMax < 150) {
      var sh = 2 * hMax / Math.sqrt(13);
      return { w: +(sh * 1.5).toFixed(2), h: +sh.toFixed(2) };
    }
    return { w: defaultW, h: defaultH };
  }

  function mainLensSignature(L) {
    if (!L) return '';
    var tx = (L.rec && L.rec.tx) || (L.st && L.st.tx) || '';
    var fno = (L.opt && L.opt.fno) || (L.sys && L.sys.fno) || 0;
    var fov = (L.opt && L.opt.maxFov) || 0;
    return [L.id || '', L.cfgIdx || 0, fno, fov, tx.length, tx.slice(0, 64), tx.slice(-64)].join('|');
  }

  /* ================= 镜头目录与选择同步 ================= */
  function populateCatalog() {
    var H = host();
    if (!H || typeof H.listCatalog !== 'function') return;
    S.catalog = H.listCatalog() || [];
    var brands = [], countMap = {};
    S.catalog.forEach(function (e) {
      var b = e.brand || '其他 / 未分类';
      if (!countMap[b]) { countMap[b] = 0; brands.push(b); }
      countMap[b]++;
    });
    S.brands = brands;
    var bSel = $('shotBrand');
    if (bSel) {
      bSel.innerHTML = brands.map(function (b) {
        return '<option value="' + esc(b) + '">' + esc(b) + ' (' + countMap[b] + ')</option>';
      }).join('');
    }
  }
  function fillLensSelect(brand) {
    var sel = $('shotLensSel');
    if (!sel) return;
    sel.innerHTML = S.catalog.filter(function (e) { return (e.brand || '其他 / 未分类') === brand; }).map(function (e) {
      return '<option value="' + esc(e.id) + '">' + esc(e.name) +
        (e.origin ? '（' + esc(e.origin) + '）' : '') + (e.sub ? ' · ' + esc(e.sub) : '') + '</option>';
    }).join('');
  }
  function syncLensControlsUI() {
    var L = S.lens;
    if (!L) return;
    var nmEl = $('shotLensName'), tagEl = $('shotLensTag'), origEl = $('shotLensOrigin');
    if (nmEl) {
      nmEl.textContent = (L.brand ? L.brand + ' ' : '') + (L.name || L.id || '当前镜头');
      nmEl.title = nmEl.textContent;
    }
    if (tagEl) {
      var eflTxt = S.lensPack ? fmtNum(Math.abs(S.lensPack.efl), 1) + 'mm' : (L.sys ? fmtNum(Math.abs(L.sys.efl), 1) + 'mm' : '—');
      var fTxt = 'F/' + fmtFno(S.fno || S.fnoFullOpen);
      tagEl.textContent = eflTxt + ' ' + fTxt;
    }
    if (origEl) {
      if (L.origin) {
        origEl.hidden = false;
        origEl.textContent = L.origin;
        origEl.className = 'badge ' + (L.origin === '专利' ? 'pat' : L.origin === '原型' ? 'proto' : 'rev');
      } else {
        origEl.hidden = true;
        origEl.textContent = '';
        origEl.className = 'badge';
      }
    }
    // 同步品牌/镜头下拉（自定义/导入镜头不在库中时保持未选中）
    var found = false;
    for (var i = 0; i < S.catalog.length; i++) {
      if (S.catalog[i].id === L.id) { found = true; break; }
    }
    if (found && $('shotBrand') && $('shotLensSel')) {
      var b = L.brand || '其他 / 未分类';
      if ($('shotBrand').value !== b) $('shotBrand').value = b;
      fillLensSelect(b);
      $('shotLensSel').value = L.id;
    } else if ($('shotLensSel')) {
      $('shotLensSel').selectedIndex = -1;
    }
    // 同步多重结构下拉
    var cfgWrap = $('shotCfgWrap'), cfgSel = $('shotCfgSel');
    var cfgs = L.rec && L.rec.cfgs;
    if (cfgWrap && cfgSel) {
      if (cfgs && cfgs.length >= 2) {
        cfgWrap.style.display = '';
        cfgSel.innerHTML = cfgs.map(function (c, idx) {
          return '<option value="' + idx + '"' + (idx === (L.cfgIdx || 0) ? ' selected' : '') + '>Z' + (idx + 1) + ' · ' + esc(c.title || ('结构 ' + (idx + 1))) + '</option>';
        }).join('');
        cfgSel.value = String(L.cfgIdx || 0);
      } else {
        cfgWrap.style.display = 'none';
        cfgSel.innerHTML = '';
      }
    }
  }

  function syncApertureControlsUI() {
    var openHint = $('shotFnoOpenHint');
    var slider = $('shotFnoSlider');
    var numIn = $('shotFnoInput');
    if (openHint) openHint.textContent = '全开 F/' + fmtFno(S.fnoFullOpen);
    if (slider) {
      slider.min = '0';
      slider.max = '1000';
      slider.step = '1';
      slider.value = String(fnoToSlider(S.fno));
    }
    if (numIn) {
      numIn.min = String(+S.fnoFullOpen.toFixed(2));
      numIn.max = String(FNO_MAX);
      numIn.value = fmtFno(S.fno);
    }
    if ($('shotLensTag') && S.lensPack) {
      $('shotLensTag').textContent = fmtNum(Math.abs(S.lensPack.efl), 1) + 'mm F/' + fmtFno(S.lensPack.wfno || S.fno);
    }
  }

  function syncFocusControlsUI() {
    var disp = $('shotFocusDisp');
    var sl = $('shotFocusSlider');
    var inp = $('shotFocusMm');
    if (disp) disp.textContent = fmtFocusDist(S.focusMm);
    if (sl) sl.value = String(focusToSlider(S.focusMm));
    if (inp && document.activeElement !== inp) {
      inp.value = (!isFinite(S.focusMm) || S.focusMm >= D_INF_THRESH) ? 'inf' : String(Math.round(S.focusMm));
    }
    var dSl = $('shotDefocSlider'), dVal = $('shotDefocVal');
    if (dSl) dSl.value = String(S.defocusMm);
    if (dVal) dVal.textContent = (S.defocusMm >= 0 ? '+' : '') + S.defocusMm.toFixed(3);
    // 更新快捷预设按钮高亮
    var box = $('shotFocusPresets');
    if (box) {
      var btns = box.querySelectorAll('.shot-preset-btn');
      for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle('on', btns[i].dataset.presetKey === S.activePresetKey);
      }
    }
  }

  function syncIspControlsUI() {
    if ($('shotEv')) $('shotEv').value = String(S.isp.exposureEv);
    if ($('shotEvVal')) $('shotEvVal').textContent = (S.isp.exposureEv >= 0 ? '+' : '') + S.isp.exposureEv.toFixed(2);
    if ($('shotShoulder')) $('shotShoulder').value = String(S.isp.shoulder);
    if ($('shotShoulderVal')) $('shotShoulderVal').textContent = S.isp.shoulder.toFixed(2);
    if ($('shotDenoise')) $('shotDenoise').value = String(S.isp.denoise);
    if ($('shotDenoiseVal')) $('shotDenoiseVal').textContent = S.isp.denoise.toFixed(2);
    if ($('shotSharpen')) $('shotSharpen').value = String(S.isp.sharpen);
    if ($('shotSharpenVal')) $('shotSharpenVal').textContent = S.isp.sharpen.toFixed(2);
  }

  /* ================= 打包镜头光学模型 + 光学读数 + 迷你光路 ================= */
  function packCurrentLens(resetToFullOpen) {
    var H = host();
    if (!H || !S.lens || typeof window.SHOT_OPTICS === 'undefined') return null;
    var OPT = H.getOPT();
    var sensor = inferSensorSize(S.lens);
    var reqFno = resetToFullOpen ? null : S.fno;
    var pack;
    try {
      pack = SHOT_OPTICS.packLens(OPT, S.lens.sys, S.lens.opt, {
        fno: reqFno,
        focusMm: S.focusMm,
        defocusMm: S.defocusMm,
        nBlades: S.nBlades,
        bladeRotDeg: S.bladeRotDeg,
        usePol: S.usePol,
        sensorW: sensor.w,
        sensorH: sensor.h,
        lensRecord: S.lens.rec || null,
        cfgIdx: S.lens.cfgIdx || 0,
        useHardAp: true
      });
    } catch (err) {
      showNotice('镜头光学打包失败：' + ((err && err.message) || String(err)));
      return null;
    }
    S.lensPack = pack;
    var fullOpen = (pack.fnoFullOpen > 0 && isFinite(pack.fnoFullOpen))
      ? pack.fnoFullOpen
      : ((S.lens.sys && S.lens.sys.fno > 0) ? S.lens.sys.fno : 2.0);
    S.fnoFullOpen = Math.max(0.5, Math.min(FNO_MAX, fullOpen));
    if (resetToFullOpen || S.fno == null || S.fno < S.fnoFullOpen) {
      S.fno = Math.max(S.fnoFullOpen, Math.min(FNO_MAX, (pack.wfno && resetToFullOpen) ? S.fnoFullOpen : (S.fno || S.fnoFullOpen)));
    }
    syncApertureControlsUI();
    updateActiveScene();
    renderOpticalReadouts();
    renderMiniLayout();
    return pack;
  }

  function renderOpticalReadouts() {
    var el = $('shotReadouts'), sumEl = $('shotOptSummary');
    var P = S.lensPack;
    if (!P) {
      if (el) el.innerHTML = '';
      if (sumEl) sumEl.textContent = '—';
      return;
    }
    var focusMap = { group: '多群内对焦', unit: '整体延伸对焦', defocus: '像面离焦' };
    var vigMap = { aperture: '逐面真实通光', ellipse: '渐晕椭圆表' };
    var items = [
      ['EFL 焦距', fmtNum(P.efl, 2) + ' mm'],
      ['工作 F/#', 'F/' + fmtNum(P.wfno, 2) + (P.fnoFullOpen && P.wfno > P.fnoFullOpen * 1.01 ? ' (全开 ' + fmtFno(P.fnoFullOpen) + ')' : '')],
      ['入瞳直径', 'φ' + fmtNum((P.epSd || 0) * 2, 2) + ' mm'],
      ['对焦方式', focusMap[P.focusMode] || P.focusMode || '—'],
      ['渐晕模式', vigMap[P.vigMode] || P.vigMode || '—'],
      ['传感器画幅', fmtNum(P.detW, 1) + ' × ' + fmtNum(P.detH, 1) + ' mm']
    ];
    if (el) {
      el.innerHTML = items.map(function (it) {
        return '<div class="shot-ro"><span class="k">' + esc(it[0]) + '</span><span class="v" title="' + esc(it[1]) + '">' + esc(it[1]) + '</span></div>';
      }).join('');
    }
    if (sumEl) {
      sumEl.textContent = fmtNum(Math.abs(P.efl), 1) + 'mm · F/' + fmtFno(P.wfno) + ' · ' + Math.round(P.detW) + '×' + Math.round(P.detH);
    }
  }

  function renderMiniLayout() {
    var svg = $('shotMiniLay'), H = host();
    if (!svg || !H || !S.lens) return;
    var OPT = H.getOPT(), P = S.lensPack;
    if (P && P.surfacesSnapshot && P.surfacesSnapshot.length >= 2 && OPT && typeof OPT.buildSystem === 'function') {
      try {
        var opt2 = Object.assign({}, S.lens.opt, {
          objDist: isFinite(S.focusMm) && S.focusMm > 0 && S.focusMm < D_INF_THRESH ? S.focusMm : Infinity,
          defocus: S.defocusMm || 0,
          apertureMode: 'fno',
          fno: S.fno || P.wfno || S.lens.opt.fno,
          nRayViz: 3,
          nFieldViz: 3,
          colorBy: 'field'
        });
        var sys2 = OPT.buildSystem(P.surfacesSnapshot, opt2);
        if (S.lens.sys && S.lens.sys.vig) sys2.vig = S.lens.sys.vig;
        H.drawMiniLayout(svg, sys2, opt2);
        return;
      } catch (e) { /* 回退到原始 sys */ }
    }
    H.drawMiniLayout(svg, S.lens.sys, S.lens.opt);
  }

  /* ================= 场景目录、下载进度、本地 .lss 导入与视场适配 ================= */
  function populateSceneList() {
    var sel = $('shotScene');
    if (!sel || typeof window.SHOT_SCENES === 'undefined') return;
    var list = (typeof SHOT_SCENES.listScenes === 'function') ? SHOT_SCENES.listScenes() : [];
    var opts = list.map(function (sc) {
      var sz = (!sc.isProcedural && sc.sizeKb) ? ' (' + fmtSizeKb(sc.sizeKb) + ')' : '';
      return '<option value="' + esc(sc.id) + '">' + esc(sc.name) + sz + '</option>';
    });
    Object.keys(S.customScenes).forEach(function (cid) {
      var sc = S.customScenes[cid];
      opts.push('<option value="' + esc(cid) + '">[本地] ' + esc(sc.name || cid) + '</option>');
    });
    sel.innerHTML = opts.join('');
    if (S.sceneId) sel.value = S.sceneId;
  }

  function updateActiveScene() {
    var bokehWrap = $('shotBokehWrap');
    if (bokehWrap) bokehWrap.hidden = !(S.rawScene && S.rawScene.supportsBokeh);
    if (!S.rawScene) { S.activeScene = null; S.activeSceneKey = ''; return; }
    var sc = S.rawScene;
    var detW = (S.lensPack && S.lensPack.detW) || sc.sensorW || 36;
    var detH = (S.lensPack && S.lensPack.detH) || sc.sensorH || 24;
    var efl = Math.max(1, Math.abs((S.lensPack && S.lensPack.efl) || sc.focalMm || 50));
    var overscan = sc.overscan || 1.15;
    var targetTanHH = (detW * 0.5 / efl) * overscan;
    var buildKey = [
      sc.id || '', sc.ptCount || 0,
      S.autoFov ? ('a:' + targetTanHH.toFixed(4)) : 'raw',
      (sc.supportsBokeh && S.showBokehGrid) ? ('b:' + (detW / efl).toFixed(4) + ':' + (detH / detW).toFixed(3)) : 'nb'
    ].join('|');

    if (S.activeScene && S.activeSceneKey === buildKey && S.activeScene._rawRef === sc) {
      if (S.activeScene.hasBokehLayer && typeof SHOT_SCENES.updateBokehLayerGain === 'function') {
        SHOT_SCENES.updateBokehLayerGain(S.activeScene, S.lensPack, { bokehGain: S.bokehGain });
      }
      return;
    }

    if (S.autoFov && S.lensPack && typeof window.SHOT_SCENES !== 'undefined' && typeof SHOT_SCENES.adaptSceneForFov === 'function') {
      try {
        sc = SHOT_SCENES.adaptSceneForFov(sc, targetTanHH);
      } catch (e) {}
    }
    if (sc.supportsBokeh && S.showBokehGrid && typeof window.SHOT_SCENES !== 'undefined' && typeof SHOT_SCENES.withBackgroundBokeh === 'function') {
      try {
        sc = SHOT_SCENES.withBackgroundBokeh(sc, S.lensPack, {
          showBokehGrid: S.showBokehGrid,
          bokehGain: S.bokehGain
        });
      } catch (e) {}
    }
    sc._rawRef = S.rawScene;
    S.activeScene = sc;
    S.activeSceneKey = buildKey;
  }

  function renderFocusPresets() {
    var box = $('shotFocusPresets'), badge = $('shotSceneBadge');
    var sc = S.rawScene;
    if (badge) {
      if (!sc) badge.textContent = '未加载';
      else if (sc.isProcedural) badge.textContent = (sc.nOccLayers || sc.nLayers || 3) + ' 层 · 离线';
      else badge.textContent = (sc.nOccLayers || sc.nLayers || '?') + ' 层 · ' + (sc.tag || '3D 实景');
    }
    if (!box) return;
    var presets = (sc && Array.isArray(sc.presets)) ? sc.presets : [];
    if (!presets.length) {
      box.innerHTML = '<button class="shot-preset-btn" type="button" data-preset-key="__inf">∞ 无限远</button>';
      return;
    }
    box.innerHTML = presets.map(function (p, idx) {
      var key = p.key != null ? String(p.key) : ('p' + idx);
      var on = key === S.activePresetKey ? ' on' : '';
      return '<button class="shot-preset-btn' + on + '" type="button" data-preset-key="' + esc(key) + '" data-preset-idx="' + idx + '">' +
        esc(p.label || key) + '</button>';
    }).join('');
  }

  function applyPreset(p, idx, triggerRender) {
    if (!p) return;
    S.activePresetKey = p.key != null ? String(p.key) : ('p' + idx);
    S.focusMm = (p.focus_mm == null || !isFinite(p.focus_mm) || p.focus_mm >= D_INF_THRESH) ? Infinity : +p.focus_mm;
    S.defocusMm = 0;
    if (isFinite(p.u) && isFinite(p.v) && p.u >= 0 && p.u <= 1 && p.v >= 0 && p.v <= 1) {
      S.focusMark = {
        u: p.u,
        v: p.v,
        focusMm: S.focusMm,
        label: fmtFocusDist(S.focusMm) + (p.label ? ' · ' + p.label : '')
      };
    } else {
      S.focusMark = null;
    }
    syncFocusControlsUI();
    updateFocusBoxOverlay();
    if (S.lens) packCurrentLens(false);
    if (triggerRender) scheduleRender(0);
  }

  function setSceneDownloadProgress(show, pct, text) {
    var wrap = $('shotSceneDl'), fill = $('shotSceneDlFill'), txt = $('shotSceneDlTxt');
    if (!wrap) return;
    wrap.hidden = !show;
    if (!show) return;
    var p = isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    if (fill) fill.style.width = p.toFixed(1) + '%';
    if (txt) txt.textContent = text || ('正在加载场景包 ' + Math.round(p) + '%');
  }

  function handleSceneProgress(arg1, arg2) {
    if (arg1 && typeof arg1 === 'object') {
      var p = isFinite(arg1.progress) ? arg1.progress * 100 : (isFinite(arg1.pct) ? arg1.pct : 0);
      var lbl = arg1.label || (typeof arg2 === 'string' ? arg2 : '');
      if (!lbl && arg1.total > 0) {
        lbl = '加载场景包 ' + Math.round(p) + '%';
      }
      setSceneDownloadProgress(true, p, lbl || '正在准备场景包…');
      return;
    }
    var loaded = +arg1 || 0, total = +arg2 || 0;
    var p2 = total > 0 ? (loaded / total) * 100 : 0;
    var msg = total > 0
      ? ('下载场景包 ' + (loaded / 1048576).toFixed(2) + ' / ' + (total / 1048576).toFixed(2) + ' MB (' + Math.round(p2) + '%)')
      : (loaded > 0 ? ('下载场景包 ' + (loaded / 1048576).toFixed(2) + ' MB…') : '正在准备场景包…');
    setSceneDownloadProgress(true, p2, msg);
  }

  function loadSceneById(id, autoShoot) {
    if (typeof window.SHOT_SCENES === 'undefined') {
      showNotice('场景模块（SHOT_SCENES）尚未加载。');
      return Promise.resolve(null);
    }
    var seq = ++S.sceneLoadSeq;
    S.sceneId = id;
    if ($('shotScene') && $('shotScene').value !== id) $('shotScene').value = id;

    if (S.customScenes[id]) {
      setSceneDownloadProgress(false);
      applyLoadedScene(S.customScenes[id], autoShoot);
      return Promise.resolve(S.customScenes[id]);
    }

    var isProc = (id === 'procedural-board');
    if (!isProc) {
      cancelActiveJob();
      setSceneDownloadProgress(true, 4, '正在下载 3D 场景包…');
      setStageMsg('正在加载 3D 实景场景包…');
    }

    return SHOT_SCENES.getScene(id, function (arg1, arg2) {
      if (seq !== S.sceneLoadSeq) return;
      handleSceneProgress(arg1, arg2);
    }).then(function (sceneData) {
      if (seq !== S.sceneLoadSeq) return null;
      setSceneDownloadProgress(false);
      setStageMsg('');
      showNotice('');
      applyLoadedScene(sceneData, autoShoot);
      return sceneData;
    }).catch(function (err) {
      if (seq !== S.sceneLoadSeq) return null;
      setSceneDownloadProgress(false);
      setStageMsg('');
      showNotice('场景包加载失败：' + ((err && err.message) || String(err)) + '（已保持当前或离线标板场景）');
      if (!S.rawScene && typeof SHOT_SCENES.buildProceduralBoard === 'function') {
        S.sceneId = 'procedural-board';
        if ($('shotScene')) $('shotScene').value = S.sceneId;
        applyLoadedScene(SHOT_SCENES.buildProceduralBoard(), autoShoot);
      }
      return null;
    });
  }

  function applyLoadedScene(sceneData, autoShoot) {
    S.rawScene = sceneData;
    updateActiveScene();
    renderFocusPresets();
    // 切换场景时默认切到该场景的主体焦点预设，立刻获得合焦画面
    var presets = (sceneData && Array.isArray(sceneData.presets)) ? sceneData.presets : [];
    if (presets.length) {
      var pickIdx = 0;
      for (var i = 0; i < presets.length; i++) {
        if (presets[i].focus_mm != null && isFinite(presets[i].focus_mm) && presets[i].focus_mm < D_INF_THRESH) {
          pickIdx = i;
          break;
        }
      }
      applyPreset(presets[pickIdx], pickIdx, !!autoShoot);
    } else {
      S.activePresetKey = null;
      S.focusMark = null;
      updateFocusBoxOverlay();
      if (S.lens) packCurrentLens(false);
      if (autoShoot) scheduleRender(0);
    }
  }

  function importLocalLssFile(file) {
    if (!file) return;
    if (typeof window.SHOT_SCENES === 'undefined' || typeof SHOT_SCENES.decodeLSS !== 'function') {
      showNotice('场景解码器（SHOT_SCENES.decodeLSS）未就绪。');
      return;
    }
    setSceneDownloadProgress(true, 5, '正在解码本地场景包 ' + file.name + '…');
    file.arrayBuffer().then(function (buf) {
      return SHOT_SCENES.decodeLSS(buf, handleSceneProgress);
    }).then(function (sceneData) {
      setSceneDownloadProgress(false);
      if (!sceneData) throw new Error('场景数据为空');
      var cid = 'local:' + file.name + ':' + Date.now();
      if (!sceneData.name) sceneData.name = file.name.replace(/\.lss$/i, '');
      sceneData.id = cid;
      S.customScenes[cid] = sceneData;
      S.sceneId = cid;
      populateSceneList();
      showNotice('');
      applyLoadedScene(sceneData, true);
    }).catch(function (err) {
      setSceneDownloadProgress(false);
      showNotice('解析本地 .lss 场景包失败：' + ((err && err.message) || String(err)));
    });
  }

  /* ================= 后端初始化与自动降级 ================= */
  function detectBackendSupport() {
    var gpuOk = (typeof window.SHOTGPU !== 'undefined' && typeof SHOTGPU.isSupported === 'function')
      ? !!SHOTGPU.isSupported() : false;
    S.gpuAvailable = gpuOk;
    var sel = $('shotBackend');
    if (gpuOk) {
      S.backendType = 'gpu';
      if (sel) sel.value = 'gpu';
    } else {
      S.backendType = 'cpu';
      if (sel) {
        sel.value = 'cpu';
        var optGpu = sel.querySelector('option[value="gpu"]');
        if (optGpu) optGpu.textContent = 'WebGPU（当前环境不支持）';
      }
      showNotice('当前浏览器未启用 WebGPU，已自动切换为 JS 多核 CPU 后端运行。');
    }
  }

  function ensureBackend(type) {
    var want = type === 'gpu' ? 'gpu' : 'cpu';
    if (S.backends[want]) {
      S.backendInfo = S.backends[want].info ? S.backends[want].info() : { type: want, label: want === 'gpu' ? 'WebGPU' : 'JS CPU' };
      return Promise.resolve(S.backends[want]);
    }
    if (S.backendPromises[want]) return S.backendPromises[want];

    if (want === 'gpu') {
      if (typeof window.SHOTGPU === 'undefined' || !SHOTGPU.isSupported || !SHOTGPU.isSupported()) {
        return fallbackToCpu('当前浏览器不支持 WebGPU');
      }
      var pGpu = Promise.resolve().then(function () {
        return SHOTGPU.create();
      }).then(function (b) {
        S.backends.gpu = b;
        S.backendPromises.gpu = null;
        S.backendInfo = b.info ? b.info() : { type: 'gpu', label: 'WebGPU' };
        return b;
      }).catch(function (err) {
        S.backendPromises.gpu = null;
        S.gpuAvailable = false;
        return fallbackToCpu((err && err.message) || '初始化失败');
      });
      S.backendPromises.gpu = pGpu;
      return pGpu;
    }

    if (typeof window.SHOTCPU === 'undefined' || typeof SHOTCPU.create !== 'function') {
      return Promise.reject(new Error('JS 多核 CPU 后端（SHOTCPU）未加载'));
    }
    var pCpu = Promise.resolve().then(function () {
      return SHOTCPU.create();
    }).then(function (b) {
      S.backends.cpu = b;
      S.backendPromises.cpu = null;
      S.backendInfo = b.info ? b.info() : { type: 'cpu', label: 'JS 多核 CPU' };
      return b;
    }).catch(function (err) {
      S.backendPromises.cpu = null;
      throw err;
    });
    S.backendPromises.cpu = pCpu;
    return pCpu;
  }

  function fallbackToCpu(reason) {
    S.backendType = 'cpu';
    if ($('shotBackend')) {
      $('shotBackend').value = 'cpu';
      var optGpu = $('shotBackend').querySelector('option[value="gpu"]');
      if (optGpu && !S.gpuAvailable) optGpu.textContent = 'WebGPU（不可用 · 已回退）';
    }
    showNotice('WebGPU 后端不可用（' + reason + '），已自动优雅切换至 JS 多核 CPU 后端。');
    return ensureBackend('cpu');
  }

  function backendShortLabel() {
    var info = S.backendInfo;
    if (info && info.type === 'gpu') return 'WebGPU';
    if (info && info.type === 'cpu') return 'CPU ×' + (info.cores || Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
    return S.backendType === 'gpu' ? 'WebGPU' : 'JS CPU';
  }

  /* ================= 渐进渲染调度与实时 ISP ================= */
  function cancelActiveJob() {
    clearTimeout(S.debounceTimer);
    S.debounceTimer = null;
    S.renderSeq++;
    if (S.activeJob && typeof S.activeJob.cancel === 'function') {
      try { S.activeJob.cancel(); } catch (e) {}
    }
    S.activeJob = null;
    S.isRendering = false;
    syncRunButtons(false);
  }

  function syncRunButtons(running) {
    if ($('shotStopBtn')) $('shotStopBtn').disabled = !running;
    if ($('shotRunBtn')) $('shotRunBtn').textContent = running ? '重新拍摄' : '重新拍摄';
  }

  function scheduleRender(delayMs) {
    if (!S.open) return;
    cancelActiveJob();
    var d = delayMs === undefined ? 150 : delayMs;
    if (d <= 0) {
      startRender(false);
    } else {
      S.debounceTimer = setTimeout(function () {
        S.debounceTimer = null;
        if (S.open) startRender(false);
      }, d);
    }
  }

  function startRender(bumpSeed) {
    if (!S.open) return;
    cancelActiveJob();
    if (!S.lens) {
      syncMainLens(false);
      if (!S.lens) { setStageMsg('当前主界面没有可用的光学系统'); return; }
    }
    if (!S.lensPack) packCurrentLens(false);
    if (!S.lensPack) return;
    if (!S.activeScene) {
      if (S.rawScene) updateActiveScene();
      else {
        loadSceneById(S.sceneId || 'procedural-board', true);
        return;
      }
    }
    if (!S.activeScene) return;

    var seq = S.renderSeq;
    if (bumpSeed) S.seed++;
    var outW = S.outW, outH = S.outH, targetSpp = S.targetSpp;

    S.isRendering = true;
    S.lastAutoScale = null; // 新一轮拍摄重新标定自动曝光基准
    syncRunButtons(true);
    setStageMsg('');

    var progBar = $('shotProgBar'), progTxt = $('shotProgTxt'), perfBadge = $('shotPerfBadge');
    if (progBar) progBar.style.width = '2%';
    if (progTxt) progTxt.textContent = '正在准备 ' + backendShortLabel() + ' 渲染管线…';
    if (perfBadge) perfBadge.textContent = backendShortLabel() + ' · 初始化…';

    var packSnap = S.lensPack;
    var sceneSnap = S.activeScene;
    var usePolSnap = !!S.usePol;
    var seedSnap = S.seed;

    ensureBackend(S.backendType).then(function (backend) {
      if (seq !== S.renderSeq || !S.open) return;
      var info = backend.info ? backend.info() : { type: S.backendType, label: S.backendType };
      S.backendInfo = info;

      var opts = {
        outW: outW,
        outH: outH,
        targetSpp: targetSpp,
        seed: seedSnap,
        splatMode: 1,
        usePol: usePolSnap
      };

      var job = backend.render(packSnap, sceneSnap, opts, {
        onProgress: function (st) {
          if (seq !== S.renderSeq || !S.open || !st) return;
          handleRenderFrame(st, false);
        }
      });
      S.activeJob = job;

      return job.promise.then(function (finalState) {
        if (seq !== S.renderSeq || !S.open) return;
        S.activeJob = null;
        S.isRendering = false;
        syncRunButtons(false);
        if (finalState) handleRenderFrame(finalState, true);
      });
    }).catch(function (err) {
      if (seq !== S.renderSeq) return; // 被取消的旧任务静默忽略
      S.activeJob = null;
      S.isRendering = false;
      syncRunButtons(false);

      var msg = (err && err.message) || String(err || '未知错误');
      if (/cancel|abort/i.test(msg)) return;

      // WebGPU 运行期异常（如设备丢失 / 着色器报错）：自动优雅降级到 CPU 重拍！
      if (S.backendType === 'gpu') {
        if (S.backends.gpu && typeof S.backends.gpu.dispose === 'function') {
          try { S.backends.gpu.dispose(); } catch (e) {}
        }
        S.backends.gpu = null;
        S.gpuAvailable = false;
        fallbackToCpu(msg).then(function () {
          if (S.open) startRender(false);
        }).catch(function (cpuErr) {
          showNotice('渲染失败：' + ((cpuErr && cpuErr.message) || String(cpuErr)));
        });
        return;
      }

      showNotice('渲染失败：' + msg);
      if ($('shotProgTxt')) $('shotProgTxt').textContent = '渲染出错：' + msg;
      if ($('shotPerfBadge')) $('shotPerfBadge').textContent = '出错';
    });
  }

  function handleRenderFrame(st, isFinal) {
    var w = st.outW || S.outW;
    var h = st.outH || S.outH;
    if (st.linearRgb && st.linearRgb.length >= w * h * 3) {
      S.lastLinearRgb = st.linearRgb;
      S.lastW = w;
      S.lastH = h;
      // 渐进过程重新估计 autoScale（除非用户正在实时拖 ISP 滑块），并锁存供后续零重追迹 EV 调色使用
      paintLinearFrame(!S.userAdjustingIsp, isFinal);
    }

    var pct = isFinal ? 100
      : (isFinite(st.progress) ? Math.max(0, Math.min(100, st.progress * 100))
        : (st.targetSpp > 0 ? Math.min(100, (st.sppDone / st.targetSpp) * 100) : 0));
    if ($('shotProgBar')) $('shotProgBar').style.width = pct.toFixed(1) + '%';

    var emitted = st.emitted || 0;
    var hits = st.hits || 0;
    var hitRate = emitted > 0 ? (hits / emitted * 100).toFixed(1) + '%' : '—';
    var sec = ((st.elapsedMs || 0) / 1000).toFixed(2);
    var mrays = isFinite(st.mraysPerSec) ? st.mraysPerSec.toFixed(1) : '0.0';
    var passTxt = (st.sppDone || 0) + '/' + (st.targetSpp || S.targetSpp) + '×';
    if (st.pass && st.totalPasses) passTxt = 'Pass ' + st.pass + '/' + st.totalPasses + ' (' + passTxt + ')';

    if ($('shotProgTxt')) {
      $('shotProgTxt').textContent = (isFinal ? '完成 · ' : '追迹中 · ') + passTxt +
        ' · 光线 ' + emitted.toLocaleString('en-US') +
        ' · 命中率 ' + hitRate +
        ' · 耗时 ' + sec + ' s · ' + mrays + ' Mrays/s';
    }
    if ($('shotPerfBadge')) {
      $('shotPerfBadge').textContent = backendShortLabel() + ' · ' + w + '×' + h + ' · ' + mrays + ' Mrays/s';
    }
  }

  function syncStageImgBlob(immediate) {
    var cv = $('shotCanvas'), img = $('shotImg');
    if (!cv || !img || !cv.width || !cv.height) return;
    if (S.stageBlobTimer) {
      clearTimeout(S.stageBlobTimer);
      S.stageBlobTimer = 0;
    }
    var run = function () {
      S.stageBlobTimer = 0;
      var seq = ++S.stageBlobSeq;
      try {
        cv.toBlob(function (blob) {
          if (!blob || seq !== S.stageBlobSeq) return;
          var url = URL.createObjectURL(blob);
          var prev = S.stageBlobUrl;
          S.stageBlobUrl = url;
          img.onload = function () {
            img.hidden = false;
            if (prev && prev !== url) {
              setTimeout(function () { try { URL.revokeObjectURL(prev); } catch (e) {} }, 2500);
            }
          };
          img.src = url;
        }, 'image/png');
      } catch (e) {}
    };
    if (immediate) run();
    else S.stageBlobTimer = setTimeout(run, 120);
  }

  function paintLinearFrame(recomputeAutoScale, isFinal) {
    var cv = $('shotCanvas');
    if (!cv || !S.lastLinearRgb || !S.lastW || !S.lastH || typeof window.SHOT_ISP === 'undefined') return;
    var w = S.lastW, h = S.lastH;
    var sizeChanged = (cv.width !== w || cv.height !== h);
    if (sizeChanged) {
      cv.width = w;
      cv.height = h;
      S.ispImageData = null;
    }
    var nBytes = w * h * 4;
    if (!S.ispRgbaBuf || S.ispRgbaBuf.length !== nBytes) {
      S.ispRgbaBuf = new Uint8ClampedArray(nBytes);
      S.ispImageData = null;
    }

    var fixedScale = (!recomputeAutoScale && S.lastAutoScale > 1e-15) ? S.lastAutoScale : null;
    var out = SHOT_ISP.tonemapToRGBA(S.lastLinearRgb, w, h, {
      percentile: S.isp.percentile,
      exposureEv: S.isp.exposureEv,
      shoulder: S.isp.shoulder,
      denoise: S.isp.denoise,
      sharpen: S.isp.sharpen,
      fixedScale: fixedScale
    }, S.ispRgbaBuf);

    if (recomputeAutoScale || !(S.lastAutoScale > 1e-15)) {
      S.lastAutoScale = out.autoScale;
    }

    var ctx = cv.getContext('2d');
    if (!S.ispImageData || S.ispImageData.width !== w || S.ispImageData.height !== h) {
      S.ispImageData = new ImageData(out.rgba, w, h);
    } else if (S.ispImageData.data !== out.rgba) {
      S.ispImageData.data.set(out.rgba);
    }
    ctx.putImageData(S.ispImageData, 0, 0);

    // 同步原生 <img> blob URL，使右键图片原生支持「在新标签页中打开图片」
    syncStageImgBlob(!!isFinal);

    if (sizeChanged) applyViewport();
    if (S.loupeOn) renderLoupe(!!isFinal);
  }

  function scheduleIspRepaint() {
    if (S.ispRaf) return;
    S.ispRaf = requestAnimationFrame(function () {
      S.ispRaf = 0;
      paintLinearFrame(false, false); // 复用 lastAutoScale，绝不重新追迹！
    });
  }

  /* ================= 取景画布：缩放 / 平移 / 对焦框 / 1:1 放大镜 ================= */
  function computeFitZoom() {
    var stage = $('shotStage'), cv = $('shotCanvas');
    if (!stage || !cv || !cv.width || !cv.height) return 1;
    var sw = Math.max(120, stage.clientWidth - 20);
    var sh = Math.max(120, stage.clientHeight - 20);
    return Math.max(0.08, Math.min(sw / cv.width, sh / cv.height));
  }

  function applyViewport() {
    var inner = $('shotStageInner'), lbl = $('shotZoomLbl'), stage = $('shotStage');
    if (!inner) return;
    if (S.zoomMode === 'fit') {
      S.zoom = computeFitZoom();
      S.panX = 0;
      S.panY = 0;
    } else {
      S.zoom = Math.max(0.1, Math.min(8.0, S.zoom));
    }
    inner.style.transform = 'translate(' + S.panX.toFixed(1) + 'px,' + S.panY.toFixed(1) + 'px) scale(' + S.zoom.toFixed(5) + ')';
    inner.classList.toggle('pixelated', S.zoom >= 1.5);
    if (lbl) lbl.textContent = Math.round(S.zoom * 100) + '%';
    if (stage) {
      stage.classList.toggle('pick', !!S.clickFocusOn && !S.dragging);
      stage.classList.toggle('pan', !S.clickFocusOn && !S.dragging);
      stage.classList.toggle('panning', !!S.dragging && !!S.dragMoved);
    }
    updateFocusBoxOverlay();
    if (S.loupeOn) positionLoupeAtUV(S.loupeU, S.loupeV);
  }

  function setZoomAt(newZoom, clientX, clientY) {
    var stage = $('shotStage');
    var z0 = S.zoom || computeFitZoom();
    var z1 = Math.max(0.1, Math.min(8.0, newZoom));
    S.zoomMode = 'free';
    if (stage && clientX != null && clientY != null) {
      var r = stage.getBoundingClientRect();
      var mx = clientX - (r.left + r.width * 0.5);
      var my = clientY - (r.top + r.height * 0.5);
      var k = z1 / z0;
      S.panX = mx - (mx - S.panX) * k;
      S.panY = my - (my - S.panY) * k;
    }
    S.zoom = z1;
    applyViewport();
  }

  function updateFocusBoxOverlay() {
    var box = $('shotFocusBox'), lbl = $('shotFocusBoxLbl');
    if (!box) return;
    if (!S.focusMark) { box.hidden = true; return; }
    box.hidden = false;
    box.style.left = (S.focusMark.u * 100).toFixed(3) + '%';
    box.style.top = (S.focusMark.v * 100).toFixed(3) + '%';
    var invScale = 1 / Math.max(0.1, S.zoom || 1);
    box.style.transform = 'scale(' + invScale.toFixed(4) + ')';
    if (lbl) lbl.textContent = S.focusMark.label || fmtFocusDist(S.focusMark.focusMm);
  }

  function resetLoupePeakMeter() {
    S.loupePeakCtxKey = '';
    S.loupePeakMax = 0;
    S.loupePeakBestFocus = null;
    S.loupePeakBestDefocus = 0;
    S.loupePeakSamples = 0;
    if ($('shotLpScore')) { $('shotLpScore').textContent = '—'; $('shotLpScore').className = 'shot-lp-val'; }
    if ($('shotLpState')) { $('shotLpState').textContent = '测焦中'; $('shotLpState').className = 'shot-lp-tag'; }
    if ($('shotLpMax')) $('shotLpMax').textContent = '峰值 —';
    if ($('shotLpFill')) { $('shotLpFill').style.width = '0%'; $('shotLpFill').className = 'shot-lp-fill'; }
    if ($('shotLpTick')) $('shotLpTick').style.display = 'none';
    if ($('shotLpJumpBtn')) $('shotLpJumpBtn').classList.remove('show');
    if ($('shotLoupeMeterBox')) $('shotLoupeMeterBox').className = 'shot-loupe-meter';
  }

  function updateLoupePeakMeter(score, focusMm, defocMm) {
    if (score == null || !isFinite(score)) return;
    var lid = S.lens ? (S.lens.id || S.lens.name || '') : '';
    var fnoCur = S.lensPack ? (S.lensPack.wfno || S.fno || 0) : (S.fno || 0);
    var ctxKey = [lid, S.sceneId || '', fnoCur.toFixed(2), S.loupeZoom, Math.round(S.loupeU * 60), Math.round(S.loupeV * 60)].join('|');
    if (ctxKey !== S.loupePeakCtxKey) {
      S.loupePeakCtxKey = ctxKey;
      S.loupePeakMax = 0;
      S.loupePeakBestFocus = null;
      S.loupePeakBestDefocus = 0;
      S.loupePeakSamples = 0;
    }
    S.loupePeakSamples += 1;
    if (score >= S.loupePeakMax) {
      S.loupePeakMax = score;
      S.loupePeakBestFocus = focusMm;
      S.loupePeakBestDefocus = defocMm || 0;
    }
    var peak = Math.max(S.loupePeakMax, 1e-4);
    var ratio = score / peak;
    var pct = Math.round(ratio * 100);
    var scaleTop = Math.max(peak / 0.88, 35.0);
    var barW = Math.max(2, Math.min(100, (score / scaleTop) * 100));
    var tickL = Math.max(4, Math.min(99, (peak / scaleTop) * 100));

    var cls = '', tagTxt = pct + '%';
    if (S.loupePeakSamples === 1) {
      tagTxt = '基准';
    } else if (ratio >= 0.975) {
      cls = 'peak'; tagTxt = '★合焦峰值';
    } else if (ratio >= 0.91) {
      cls = 'near'; tagTxt = pct + '% 接近';
    }

    if ($('shotLpScore')) { $('shotLpScore').textContent = score.toFixed(1); $('shotLpScore').className = ('shot-lp-val ' + cls).trim(); }
    if ($('shotLpState')) { $('shotLpState').textContent = tagTxt; $('shotLpState').className = ('shot-lp-tag ' + cls).trim(); }
    var bestTag = (S.loupePeakBestFocus != null && isFinite(S.loupePeakBestFocus) && S.loupePeakBestFocus < D_INF_THRESH)
      ? (Math.round(S.loupePeakBestFocus) + 'mm') : '∞';
    if ($('shotLpMax')) $('shotLpMax').textContent = '峰值 ' + peak.toFixed(1) + ' (' + bestTag + ')';
    if ($('shotLpFill')) { $('shotLpFill').style.width = barW.toFixed(1) + '%'; $('shotLpFill').className = ('shot-lp-fill ' + cls).trim(); }
    if ($('shotLpTick')) { $('shotLpTick').style.display = 'block'; $('shotLpTick').style.left = tickL.toFixed(1) + '%'; }
    if ($('shotLoupeMeterBox')) $('shotLoupeMeterBox').className = ('shot-loupe-meter ' + cls).trim();

    var canJump = S.loupePeakSamples >= 2 && ratio < 0.985 && S.loupePeakBestFocus !== null;
    if ($('shotLpJumpBtn')) $('shotLpJumpBtn').classList.toggle('show', canJump);
  }

  function drawLoupePeakContours() {
    var wrap = $('shotLoupe'), srcCv = $('shotLoupeCanvas'), pcv = $('shotLoupePeakCanvas');
    if (!wrap || !srcCv || !pcv) return;
    wrap.classList.toggle('peaking-on', !!S.loupePeakOverlay);
    if (!S.loupePeakOverlay) return;
    var w = pcv.width, h = pcv.height;
    var sctx = srcCv.getContext('2d', { willReadFrequently: true });
    var pctx = pcv.getContext('2d');
    var d = sctx.getImageData(0, 0, w, h).data;
    var n = w * h;
    var cur = new Float32Array(n), nxt = new Float32Array(n);
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      cur[i] = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2];
    }
    for (var pass = 0; pass < 2; pass++) {
      for (var y = 1; y < h - 1; y++) {
        var row = y * w;
        for (var x = 1; x < w - 1; x++) {
          var k = row + x;
          nxt[k] = (cur[k - w - 1] + 2 * cur[k - w] + cur[k - w + 1] +
            2 * cur[k - 1] + 4 * cur[k] + 2 * cur[k + 1] +
            cur[k + w - 1] + 2 * cur[k + w] + cur[k + w + 1]) * 0.0625;
        }
      }
      var tmp = cur; cur = nxt; nxt = tmp;
    }
    var grad = new Float32Array(n), maxG = 1.0;
    for (var y2 = 2; y2 < h - 2; y2++) {
      var r2 = y2 * w;
      for (var x2 = 2; x2 < w - 2; x2++) {
        var k2 = r2 + x2;
        var gx = (cur[k2 - w + 1] + 2 * cur[k2 + 1] + cur[k2 + w + 1]) - (cur[k2 - w - 1] + 2 * cur[k2 - 1] + cur[k2 + w - 1]);
        var gy = (cur[k2 + w - 1] + 2 * cur[k2 + w] + cur[k2 + w + 1]) - (cur[k2 - w - 1] + 2 * cur[k2 - w] + cur[k2 - w + 1]);
        var g = Math.hypot(gx, gy) * 0.25;
        grad[k2] = g;
        if (g > maxG) maxG = g;
      }
    }
    var thr = Math.max(16.0, maxG * 0.28);
    var invSpan = 1.0 / Math.max(12.0, maxG - thr);
    var out = pctx.createImageData(w, h);
    var od = out.data;
    for (var j = 0, q = 0; j < n; j++, q += 4) {
      var gv = grad[j];
      if (gv > thr) {
        od[q] = 255; od[q + 1] = 48; od[q + 2] = 68;
        od[q + 3] = Math.min(235, Math.round((0.45 + 0.55 * Math.min(1, (gv - thr) * invSpan)) * 235));
      }
    }
    pctx.putImageData(out, 0, 0);
  }

  function positionLoupeAtUV(u, v) {
    var wrap = $('shotLoupe'), stage = $('shotStage'), cv = $('shotCanvas');
    if (!wrap || !stage || !cv || !S.loupeOn) return;
    var sr = stage.getBoundingClientRect();
    var cr = cv.getBoundingClientRect();
    if (sr.width <= 0 || sr.height <= 0 || cr.width <= 0 || cr.height <= 0) return;
    var lw = wrap.offsetWidth || 336;
    var lh = wrap.offsetHeight || 336;
    var px = (cr.left - sr.left) + u * cr.width;
    var py = (cr.top - sr.top) + v * cr.height;
    var left = Math.max(8, Math.min(sr.width - lw - 8, px - lw * 0.5));
    var top = Math.max(8, Math.min(sr.height - lh - 8, py - lh * 0.5));
    wrap.style.left = Math.round(left) + 'px';
    wrap.style.top = Math.round(top) + 'px';
    wrap.classList.toggle('pinned', !!S.loupeLocked);
  }

  function setLoupeEnabled(on) {
    S.loupeOn = !!on;
    var btn = $('shotLoupeBtn'), wrap = $('shotLoupe');
    if (btn) {
      btn.classList.toggle('ok', S.loupeOn);
      btn.textContent = S.loupeOn ? '放大镜: 开' : '放大镜: 关';
    }
    if (wrap) wrap.hidden = !S.loupeOn;
    if (S.loupeOn) {
      if (S.focusMark) {
        S.loupeU = S.focusMark.u;
        S.loupeV = S.focusMark.v;
        S.loupeLocked = true;
      }
      renderLoupe(true);
    }
  }

  function renderLoupe(updatePeak) {
    var wrap = $('shotLoupe'), lcv = $('shotLoupeCanvas'), src = $('shotCanvas');
    if (!wrap || !lcv || !src || !S.loupeOn) return;
    positionLoupeAtUV(S.loupeU, S.loupeV);
    var lw = lcv.width, lh = lcv.height;
    var ctx = lcv.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#07080a';
    ctx.fillRect(0, 0, lw, lh);
    if (src.width > 0 && src.height > 0) {
      var z = S.loupeZoom || 5;
      // 基于渲染宽度做 3×/5×/8× 等效局部放大（3× 视野宽约 1/3 画面宽，8× 更近像素级检视）
      var cropW = Math.max(36, Math.min(src.width, Math.round(src.width / z)));
      var cropH = Math.max(36, Math.min(src.height, Math.round(cropW * (lh / lw))));
      var cx = Math.round(S.loupeU * src.width);
      var cy = Math.round(S.loupeV * src.height);
      var sx = Math.max(0, Math.min(src.width - cropW, cx - (cropW >> 1)));
      var sy = Math.max(0, Math.min(src.height - cropH, cy - (cropH >> 1)));
      ctx.imageSmoothingEnabled = cropW > lw * 0.75;
      ctx.drawImage(src, sx, sy, cropW, cropH, 0, 0, lw, lh);

      if ($('shotLoupeStatus')) {
        var resTag = src.width >= 3000 ? '4K' : (src.width >= 2200 ? '2K' : (src.width >= 1500 ? '1080p' : '720p'));
        $('shotLoupeStatus').textContent = z + '× · ' + resTag + (S.loupeLocked ? ' · 已锁定' : ' · 悬停');
      }
      if ($('shotLoupePinBtn')) $('shotLoupePinBtn').classList.toggle('on', !!S.loupeLocked);
      if ($('shotLoupePeakBtn')) $('shotLoupePeakBtn').classList.toggle('pk-on', !!S.loupePeakOverlay);
      if ($('shotLoupeFoot')) {
        $('shotLoupeFoot').textContent = S.loupeLocked
          ? '已锁定 · 可用 ←/→ 微调物距 · [/] 微调离焦 · 点 📌 解锁'
          : '悬停跟随 · 点击画面锁定并测深对焦 · L 开关放大镜';
      }

      drawLoupePeakContours();

      if (updatePeak !== false && typeof window.SHOT_ISP !== 'undefined' && typeof SHOT_ISP.computeFocusScore === 'function' && S.ispRgbaBuf) {
        var roiW = Math.max(24, Math.round(cropW * 0.44));
        var roiH = Math.max(24, Math.round(cropH * 0.44));
        var rx = Math.max(0, Math.min(src.width - roiW, cx - (roiW >> 1)));
        var ry = Math.max(0, Math.min(src.height - roiH, cy - (roiH >> 1)));
        var scRes = SHOT_ISP.computeFocusScore(S.ispRgbaBuf, src.width, src.height, { x: rx, y: ry, w: roiW, h: roiH });
        if (scRes && isFinite(scRes.score)) {
          updateLoupePeakMeter(scRes.score, S.focusMm, S.defocusMm);
        }
      }
    }
  }

  function handleCanvasClickFocus(u, v) {
    if (!S.lensPack || !S.activeScene || typeof window.SHOT_OPTICS === 'undefined' || typeof SHOT_OPTICS.probeFocusAtUV !== 'function') {
      return;
    }
    var res;
    try {
      res = SHOT_OPTICS.probeFocusAtUV(S.lensPack, S.activeScene, u, v);
    } catch (e) {
      res = null;
    }
    if (res && res.ok) {
      var dist = (!isFinite(res.focusMm) || res.focusMm <= 0 || res.focusMm >= D_INF_THRESH) ? Infinity : res.focusMm;
      var layerLbl = res.layerName || '';
      if ((!layerLbl || /^Layer\s+\d+$/i.test(layerLbl)) && S.activeScene && Array.isArray(S.activeScene.layers) && res.layerIndex >= 0) {
        for (var li = 0; li < S.activeScene.layers.length; li++) {
          var lyr = S.activeScene.layers[li];
          if (lyr && lyr.occIndex === res.layerIndex && (lyr.label || lyr.name)) {
            layerLbl = String(lyr.label || lyr.name).replace(/\s*\(tier\s*\d+x\)\s*/i, '');
            break;
          }
        }
      }
      S.focusMm = dist;
      S.defocusMm = 0;
      S.activePresetKey = null;
      S.focusMark = {
        u: u,
        v: v,
        focusMm: dist,
        label: fmtFocusDist(dist) + (layerLbl ? ' · ' + layerLbl : '')
      };
      if (S.loupeOn) {
        S.loupeU = u;
        S.loupeV = v;
        S.loupeLocked = true;
        resetLoupePeakMeter();
        renderLoupe(false);
      }
      syncFocusControlsUI();
      updateFocusBoxOverlay();
      packCurrentLens(false);
      scheduleRender(0);
    } else {
      S.focusMark = { u: u, v: v, focusMm: S.focusMm, label: '此处无有效深度' };
      updateFocusBoxOverlay();
    }
  }

  /* ================= 镜头同步与切换 ================= */
  function syncMainLens(triggerRender) {
    var H = host();
    if (!H || typeof H.getCurrentLens !== 'function') return;
    var L = H.getCurrentLens();
    if (!L) return;
    S.lens = L;
    S.lastMainSig = mainLensSignature(L);
    S.fno = null;
    syncLensControlsUI();
    packCurrentLens(true);
    if (triggerRender) scheduleRender(0);
  }

  function selectCatalogLens(id, cfgIdx) {
    var H = host();
    if (!H || typeof H.loadLensById !== 'function' || !id) return;
    var seq = (S.lensLoadSeq = (S.lensLoadSeq || 0) + 1);
    cancelActiveJob();
    if ($('shotPerfBadge')) $('shotPerfBadge').textContent = '载入镜头…';
    H.loadLensById(id, cfgIdx || 0).then(function (L) {
      if (seq !== S.lensLoadSeq) return;
      S.lens = L;
      S.fno = null;
      syncLensControlsUI();
      packCurrentLens(true);
      scheduleRender(0);
    }).catch(function (err) {
      if (seq !== S.lensLoadSeq) return;
      showNotice('载入镜头失败：' + ((err && err.message) || String(err)));
    });
  }

  /* ================= 复制与导出 PNG ================= */
  function buildExportFilename() {
    var nm = S.lens ? ((S.lens.brand ? S.lens.brand + '_' : '') + (S.lens.name || S.lens.id || 'lens')) : 'lens';
    nm = nm.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 64);
    var fTxt = 'F' + fmtFno(S.lensPack ? S.lensPack.wfno : S.fno);
    var dTxt = (!isFinite(S.focusMm) || S.focusMm >= D_INF_THRESH) ? 'inf' : (Math.round(S.focusMm) + 'mm');
    return 'shot_' + nm + '_' + fTxt + '_' + dTxt + '_' + (S.lastW || S.outW) + 'x' + (S.lastH || S.outH) + '.png';
  }

  function downloadCanvasPng(btn) {
    var cv = $('shotCanvas');
    if (!cv || !S.lastLinearRgb) { flashBtn(btn, '尚无成片'); return; }
    cv.toBlob(function (blob) {
      if (!blob) { flashBtn(btn, '导出失败'); return; }
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = buildExportFilename();
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      flashBtn(btn, '已下载 ✓', true);
    }, 'image/png');
  }

  function copyCanvasPng(btn) {
    var cv = $('shotCanvas');
    if (!cv || !S.lastLinearRgb) { flashBtn(btn, '尚无成片'); return; }
    var blobP = new Promise(function (resolve, reject) {
      cv.toBlob(function (b) { b ? resolve(b) : reject(new Error('toBlob 失败')); }, 'image/png');
    });
    if (navigator.clipboard && window.ClipboardItem) {
      try {
        var item = new ClipboardItem({ 'image/png': blobP });
        navigator.clipboard.write([item]).then(function () {
          flashBtn(btn, '已复制 ✓', true);
        }, function () {
          downloadCanvasPng(btn);
        });
        return;
      } catch (e) {}
    }
    downloadCanvasPng(btn);
  }

  /* ================= 绑定全部 UI 事件 ================= */
  function bindEvents() {
    if (S.listenersBound) return;
    S.listenersBound = true;

    // 顶栏按钮与下拉
    if ($('shotBack')) $('shotBack').addEventListener('click', close);
    if ($('shotBackend')) $('shotBackend').addEventListener('change', function () {
      S.backendType = this.value === 'cpu' ? 'cpu' : 'gpu';
      showNotice('');
      scheduleRender(50);
    });
    if ($('shotRes')) $('shotRes').addEventListener('change', function () {
      var r = parseRes(this.value);
      S.outW = r.w;
      S.outH = r.h;
      scheduleRender(120);
    });
    if ($('shotSpp')) $('shotSpp').addEventListener('change', function () {
      S.targetSpp = Math.max(1, parseInt(this.value, 10) || 16);
      scheduleRender(120);
    });
    if ($('shotRunBtn')) $('shotRunBtn').addEventListener('click', function () {
      startRender(true);
    });
    if ($('shotStopBtn')) $('shotStopBtn').addEventListener('click', function () {
      cancelActiveJob();
      if ($('shotProgTxt')) $('shotProgTxt').textContent = '已手动停止追迹（可继续实时调色或导出当前成片）';
    });

    // 卡片 1：镜头与光圈
    if ($('shotSyncMainBtn')) $('shotSyncMainBtn').addEventListener('click', function () {
      syncMainLens(true);
      flashBtn(this, '已同步 ✓', true);
    });
    if ($('shotBrand')) $('shotBrand').addEventListener('change', function () {
      fillLensSelect(this.value);
      var sel = $('shotLensSel');
      if (sel && sel.options.length) {
        sel.selectedIndex = 0;
        selectCatalogLens(sel.value, 0);
      }
    });
    if ($('shotLensSel')) $('shotLensSel').addEventListener('change', function () {
      if (this.value) selectCatalogLens(this.value, 0);
    });
    if ($('shotCfgSel')) $('shotCfgSel').addEventListener('change', function () {
      if (!S.lens) return;
      var ci = parseInt(this.value, 10) || 0;
      if (S.lens.id && S.lens.id.indexOf('__') !== 0) {
        selectCatalogLens(S.lens.id, ci);
      } else {
        S.lens.cfgIdx = ci;
        packCurrentLens(false);
        scheduleRender(120);
      }
    });
    if ($('shotFnoSlider')) $('shotFnoSlider').addEventListener('input', function () {
      S.fno = sliderToFno(this.value);
      if ($('shotFnoInput')) $('shotFnoInput').value = fmtFno(S.fno);
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotFnoInput')) $('shotFnoInput').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (!isFinite(v)) v = S.fnoFullOpen;
      S.fno = Math.max(S.fnoFullOpen, Math.min(FNO_MAX, v));
      syncApertureControlsUI();
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotBlades')) $('shotBlades').addEventListener('change', function () {
      S.nBlades = parseInt(this.value, 10) || 0;
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotBladeRot')) $('shotBladeRot').addEventListener('input', function () {
      var v = parseFloat(this.value);
      S.bladeRotDeg = isFinite(v) ? v : 0;
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotPol')) $('shotPol').addEventListener('change', function () {
      S.usePol = !!this.checked;
      packCurrentLens(false);
      scheduleRender(150);
    });

    // 卡片 2：场景与对焦
    if ($('shotScene')) $('shotScene').addEventListener('change', function () {
      loadSceneById(this.value, true);
    });
    if ($('shotImportLssBtn')) $('shotImportLssBtn').addEventListener('click', function () {
      if ($('shotImportLssFile')) $('shotImportLssFile').click();
    });
    if ($('shotImportLssFile')) $('shotImportLssFile').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (f) importLocalLssFile(f);
      this.value = '';
    });
    var dropZone = $('shotDropZone');
    if (dropZone) {
      dropZone.addEventListener('click', function () { if ($('shotImportLssFile')) $('shotImportLssFile').click(); });
      dropZone.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if ($('shotImportLssFile')) $('shotImportLssFile').click(); }
      });
      ['dragenter', 'dragover'].forEach(function (evName) {
        dropZone.addEventListener(evName, function (e) { e.preventDefault(); e.stopPropagation(); dropZone.classList.add('dragover'); });
      });
      ['dragleave', 'drop'].forEach(function (evName) {
        dropZone.addEventListener(evName, function (e) { e.preventDefault(); e.stopPropagation(); dropZone.classList.remove('dragover'); });
      });
      dropZone.addEventListener('drop', function (e) {
        var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) importLocalLssFile(f);
      });
    }
    if ($('shotAutoFov')) $('shotAutoFov').addEventListener('change', function () {
      S.autoFov = !!this.checked;
      updateActiveScene();
      scheduleRender(150);
    });
    if ($('shotBokehGrid')) $('shotBokehGrid').addEventListener('change', function () {
      S.showBokehGrid = !!this.checked;
      updateActiveScene();
      scheduleRender(80);
    });
    if ($('shotBokehGain')) $('shotBokehGain').addEventListener('input', function () {
      S.bokehGain = parseFloat(this.value) || 1.0;
      if ($('shotBokehGainVal')) $('shotBokehGainVal').textContent = S.bokehGain.toFixed(1) + '×';
      updateActiveScene();
      scheduleRender(120);
    });
    if ($('shotFocusPresets')) $('shotFocusPresets').addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.shot-preset-btn') : null;
      if (!btn) return;
      var presets = (S.rawScene && Array.isArray(S.rawScene.presets)) ? S.rawScene.presets : [];
      var idx = parseInt(btn.dataset.presetIdx, 10);
      if (isFinite(idx) && presets[idx]) {
        applyPreset(presets[idx], idx, true);
      } else {
        S.focusMm = Infinity;
        S.defocusMm = 0;
        S.activePresetKey = '__inf';
        S.focusMark = null;
        syncFocusControlsUI();
        updateFocusBoxOverlay();
        packCurrentLens(false);
        scheduleRender(0);
      }
    });
    if ($('shotFocusSlider')) $('shotFocusSlider').addEventListener('input', function () {
      S.focusMm = sliderToFocus(this.value);
      S.activePresetKey = null;
      S.focusMark = null;
      syncFocusControlsUI();
      updateFocusBoxOverlay();
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotFocusMm')) {
      var commitFocusMm = function () {
        S.focusMm = parseFocusInput($('shotFocusMm').value);
        S.activePresetKey = null;
        S.focusMark = null;
        syncFocusControlsUI();
        updateFocusBoxOverlay();
        packCurrentLens(false);
        scheduleRender(150);
      };
      $('shotFocusMm').addEventListener('change', commitFocusMm);
      $('shotFocusMm').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); commitFocusMm(); }
      });
    }
    if ($('shotDefocSlider')) $('shotDefocSlider').addEventListener('input', function () {
      S.defocusMm = parseFloat(this.value) || 0;
      if ($('shotDefocVal')) $('shotDefocVal').textContent = (S.defocusMm >= 0 ? '+' : '') + S.defocusMm.toFixed(3);
      packCurrentLens(false);
      scheduleRender(150);
    });
    if ($('shotDefocZero')) $('shotDefocZero').addEventListener('click', function () {
      if (Math.abs(S.defocusMm) < 1e-6) return;
      S.defocusMm = 0;
      syncFocusControlsUI();
      packCurrentLens(false);
      scheduleRender(120);
    });
    var syncClickFocusMode = function (on) {
      S.clickFocusOn = !!on;
      if ($('shotClickFocus')) $('shotClickFocus').checked = S.clickFocusOn;
      if ($('shotPickFocusBtn')) $('shotPickFocusBtn').classList.toggle('ok', S.clickFocusOn);
      applyViewport();
    };
    if ($('shotClickFocus')) $('shotClickFocus').addEventListener('change', function () { syncClickFocusMode(this.checked); });
    if ($('shotPickFocusBtn')) $('shotPickFocusBtn').addEventListener('click', function () { syncClickFocusMode(!S.clickFocusOn); });

    // 卡片 3：实时调色 ISP（零重追迹）
    var bindIspSlider = function (id, key, valId, signed) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('pointerdown', function () { S.userAdjustingIsp = true; });
      el.addEventListener('pointerup', function () { S.userAdjustingIsp = false; });
      el.addEventListener('pointercancel', function () { S.userAdjustingIsp = false; });
      el.addEventListener('input', function () {
        var v = parseFloat(this.value);
        if (!isFinite(v)) v = 0;
        S.isp[key] = v;
        if ($(valId)) $(valId).textContent = (signed && v >= 0 ? '+' : '') + v.toFixed(2);
        scheduleIspRepaint();
      });
    };
    bindIspSlider('shotEv', 'exposureEv', 'shotEvVal', true);
    bindIspSlider('shotShoulder', 'shoulder', 'shotShoulderVal', false);
    bindIspSlider('shotDenoise', 'denoise', 'shotDenoiseVal', false);
    bindIspSlider('shotSharpen', 'sharpen', 'shotSharpenVal', false);
    if ($('shotIspReset')) $('shotIspReset').addEventListener('click', function () {
      S.isp.exposureEv = 0.15;
      S.isp.shoulder = 0.45;
      S.isp.denoise = 0.0;
      S.isp.sharpen = 0.0;
      syncIspControlsUI();
      scheduleIspRepaint();
    });

    // 卡片 4：光学读数折叠
    var toggleOptCard = function () {
      var card = $('shotOptCard'), body = $('shotOptBody'), btn = $('shotOptToggle');
      if (!card || !body || !btn) return;
      var open = body.hidden;
      body.hidden = !open;
      card.classList.toggle('collapsed', !open);
      btn.textContent = open ? '收起 ▴' : '展开 ▾';
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    if ($('shotOptToggle')) $('shotOptToggle').addEventListener('click', function (e) { e.stopPropagation(); toggleOptCard(); });
    if ($('shotOptHead')) $('shotOptHead').addEventListener('click', function () { toggleOptCard(); });

    // 右栏工具条：缩放 / 放大镜 / 复制 / 下载
    if ($('shotZoomFit')) $('shotZoomFit').addEventListener('click', function () { S.zoomMode = 'fit'; applyViewport(); });
    if ($('shotZoom100')) $('shotZoom100').addEventListener('click', function () { S.zoomMode = 'free'; S.zoom = 1.0; S.panX = 0; S.panY = 0; applyViewport(); });
    if ($('shotZoom200')) $('shotZoom200').addEventListener('click', function () { S.zoomMode = 'free'; S.zoom = 2.0; applyViewport(); });
    if ($('shotZoomIn')) $('shotZoomIn').addEventListener('click', function () { setZoomAt(S.zoom * 1.35); });
    if ($('shotZoomOut')) $('shotZoomOut').addEventListener('click', function () { setZoomAt(S.zoom / 1.35); });

    if ($('shotLoupeBtn')) $('shotLoupeBtn').addEventListener('click', function () {
      setLoupeEnabled(!S.loupeOn);
    });
    if ($('shotLoupeZoomBtns')) $('shotLoupeZoomBtns').addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('button[data-z]') : null;
      if (!btn) return;
      e.stopPropagation();
      var z = parseFloat(btn.dataset.z) || 5;
      S.loupeZoom = z;
      var all = this.querySelectorAll('button[data-z]');
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === btn);
      resetLoupePeakMeter();
      renderLoupe(true);
    });
    if ($('shotLoupePeakBtn')) $('shotLoupePeakBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      S.loupePeakOverlay = !S.loupePeakOverlay;
      this.classList.toggle('pk-on', S.loupePeakOverlay);
      drawLoupePeakContours();
    });
    if ($('shotLoupePinBtn')) $('shotLoupePinBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      S.loupeLocked = !S.loupeLocked;
      renderLoupe(false);
    });
    if ($('shotLpJumpBtn')) $('shotLpJumpBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      if (S.loupePeakBestFocus === null) return;
      S.focusMm = S.loupePeakBestFocus;
      S.defocusMm = S.loupePeakBestDefocus || 0;
      S.activePresetKey = null;
      syncFocusControlsUI();
      packCurrentLens(false);
      scheduleRender(0);
    });

    // 左侧物距 / 离焦精细微调快捷条
    var nudgeFocusBy = function (df) {
      if (!isFinite(S.focusMm) || S.focusMm >= D_INF_THRESH) {
        S.focusMm = df < 0 ? 5000 : Infinity;
      } else {
        S.focusMm = Math.max(80, Math.min(500000, S.focusMm + df));
      }
      S.activePresetKey = null;
      syncFocusControlsUI();
      packCurrentLens(false);
      scheduleRender(120);
    };
    var nudgeDefocBy = function (db) {
      S.defocusMm = db === 0 ? 0 : Math.max(-0.5, Math.min(0.5, +(S.defocusMm + db).toFixed(4)));
      syncFocusControlsUI();
      packCurrentLens(false);
      scheduleRender(120);
    };
    if ($('shotFocusNudge')) $('shotFocusNudge').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-df]') : null;
      if (!b) return;
      nudgeFocusBy(parseFloat(b.dataset.df) || 0);
    });
    if ($('shotDefocNudge')) $('shotDefocNudge').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-db]') : null;
      if (!b) return;
      nudgeDefocBy(parseFloat(b.dataset.db) || 0);
    });

    window.addEventListener('keydown', function (e) {
      if (!S.open) return;
      var tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        setLoupeEnabled(!S.loupeOn);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        nudgeFocusBy(e.shiftKey ? -1 : -5);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        nudgeFocusBy(e.shiftKey ? 1 : 5);
      } else if (e.key === '[') {
        e.preventDefault();
        nudgeDefocBy(e.shiftKey ? -0.002 : -0.01);
      } else if (e.key === ']') {
        e.preventDefault();
        nudgeDefocBy(e.shiftKey ? 0.002 : 0.01);
      }
    });

    if ($('shotCopyBtn')) $('shotCopyBtn').addEventListener('click', function () { copyCanvasPng(this); });
    if ($('shotDownloadBtn')) $('shotDownloadBtn').addEventListener('click', function () { downloadCanvasPng(this); });

    // 取景画布交互：滚轮缩放、拖拽平移、点击测深对焦、悬停 1:1 放大镜、拖放 .lss
    var stage = $('shotStage'), cv = $('shotCanvas');
    if (stage && cv) {
      stage.addEventListener('wheel', function (e) {
        e.preventDefault();
        var factor = Math.pow(1.0016, -e.deltaY);
        setZoomAt(S.zoom * factor, e.clientX, e.clientY);
      }, { passive: false });

      stage.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('#shotLoupe')) return;
        S.dragging = true;
        S.dragMoved = false;
        S.dragStartX = e.clientX;
        S.dragStartY = e.clientY;
        S.dragPanX = S.panX;
        S.dragPanY = S.panY;
        try { stage.setPointerCapture(e.pointerId); } catch (err) {}
      });

      stage.addEventListener('pointermove', function (e) {
        if (S.dragging) {
          var dx = e.clientX - S.dragStartX;
          var dy = e.clientY - S.dragStartY;
          if (!S.dragMoved && (dx * dx + dy * dy > 16)) {
            S.dragMoved = true;
            if (S.zoomMode === 'fit') S.zoomMode = 'free';
          }
          if (S.dragMoved) {
            S.panX = S.dragPanX + dx;
            S.panY = S.dragPanY + dy;
            applyViewport();
          }
          return;
        }
        if (S.loupeOn && !S.loupeLocked) {
          var r = cv.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            var u = (e.clientX - r.left) / r.width;
            var v = (e.clientY - r.top) / r.height;
            if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
              S.loupeU = u;
              S.loupeV = v;
              renderLoupe(true);
            }
          }
        }
      });

      var finishPointer = function (e, isUp) {
        if (!S.dragging) return;
        var moved = S.dragMoved;
        S.dragging = false;
        S.dragMoved = false;
        try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
        applyViewport();
        if (isUp && !moved && S.clickFocusOn) {
          var r = cv.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            var u = (e.clientX - r.left) / r.width;
            var v = (e.clientY - r.top) / r.height;
            if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
              handleCanvasClickFocus(u, v);
            }
          }
        }
      };
      stage.addEventListener('pointerup', function (e) { finishPointer(e, true); });
      stage.addEventListener('pointercancel', function (e) { finishPointer(e, false); });
      stage.addEventListener('dblclick', function () { S.zoomMode = 'fit'; applyViewport(); });

      // 也允许直接把 .lss 拖到取景画布上
      stage.addEventListener('dragover', function (e) { e.preventDefault(); });
      stage.addEventListener('drop', function (e) {
        var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f && /\.lss$/i.test(f.name)) {
          e.preventDefault();
          importLocalLssFile(f);
        }
      });
    }

    window.addEventListener('resize', function () {
      if (S.open) applyViewport();
    });
  }

  /* ================= 打开 / 关闭 / 主题同步 ================= */
  function open() {
    var sheet = $('shotSheet');
    if (!sheet) return;
    sheet.hidden = false;
    S.open = true;
    document.body.style.overflow = 'hidden';
    sheet.scrollTop = 0;

    if (!S.initialized) {
      S.initialized = true;
      bindEvents();
      detectBackendSupport();
      populateCatalog();
      populateSceneList();
      // 默认优先选择古典大理石胸像；若当前场景列表不含该包则优雅回退到内置程序化标板
      var sceneSel = $('shotScene');
      var hasDefaultBust = sceneSel && !!sceneSel.querySelector('option[value="bust_remaster_web"]');
      S.sceneId = hasDefaultBust ? 'bust_remaster_web' : 'procedural-board';
      if (sceneSel) sceneSel.value = S.sceneId;
      // 读取顶栏默认分辨率和采样档位
      if ($('shotRes')) {
        var r = parseRes($('shotRes').value);
        S.outW = r.w;
        S.outH = r.h;
      }
      if ($('shotSpp')) S.targetSpp = parseInt($('shotSpp').value, 10) || 16;
      syncIspControlsUI();
      syncFocusControlsUI();
      syncMainLens(false);
      requestAnimationFrame(applyViewport);
      loadSceneById(S.sceneId, true);
      return;
    }

    // 再次打开时，检查主界面是否切换/编辑过镜头；若已变更则自动同步并开拍
    var H = host();
    var curMain = H && typeof H.getCurrentLens === 'function' ? H.getCurrentLens() : null;
    var curSig = mainLensSignature(curMain);
    requestAnimationFrame(applyViewport);
    if (curMain && curSig && curSig !== S.lastMainSig) {
      syncMainLens(true);
    } else if (!S.lastLinearRgb && S.lens && S.activeScene) {
      startRender(false);
    }
  }

  function close() {
    cancelActiveJob();
    S.open = false;
    var sheet = $('shotSheet');
    if (sheet) sheet.hidden = true;
    document.body.style.overflow = '';
  }

  function onThemeChange() {
    if (S.lens) renderMiniLayout();
  }

  return {
    open: open,
    close: close,
    onThemeChange: onThemeChange
  };
})();

if (typeof window !== 'undefined') window.SHOT_UI = SHOT_UI;
if (typeof module !== 'undefined') module.exports = SHOT_UI;
