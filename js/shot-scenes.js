/* ============================================================================
   shot-scenes.js — 实拍模拟场景数据层（程序化 3 层光学标板 + LSS1 二进制解码器）

   坐标系与遮挡契约（与 iss_fast_proto studio_engine.py / iss_cuda_kernels.cu 严格一致）：
     - 统一 rectilinear 针孔投影：
         tanHH = Math.tan(fovHDeg * Math.PI / 360)   （fovHDeg 已含 overscan）
         tanHV = tanHH * (h / w)
         invAovH = -1 / (2 * tanHH)                  （负号标识 rectilinear）
         invAovV = -1 / (2 * tanHV)
     - 像素 (x, y) 对应 u = (x + 0.5) / w, v = (y + 0.5) / h：
         tx = -tanHH + u * (2 * tanHH)
         ty = -tanHV + v * (2 * tanHV)
         ox = zMm * tx,  oy = zMm * ty,  oz = zMm    （zMm < 0 表示镜头前方）
         jitter = Math.abs(zMm) * (tanHH / w)        （孤立散景光斑 jit === 0）
     - 物理遮挡层 occLayers 按从远到近排序（0 最远背景 .. nOccLayers-1 最近前景）；
       每个渲染子层通过 occIndex 指向所属物理层，渲染时仅检测 oc > layer.occIndex 的遮挡层。
   ============================================================================ */
var SHOT_SCENES = (function () {
  'use strict';

  var TILE_W = 64;
  var TILE_H = 48;
  var TILE_SIZE = TILE_W * TILE_H;
  var S_REF = 6000.0;
  var ALPHA_EPS = 1e-4;
  var DEPTH_INVALID = -1e9;
  var DEPTH_ABS_LIMIT = 1e7;
  var MAX_TAN_HH = Math.tan(82.0 * Math.PI / 180.0);
  var MIN_TAN_HH = Math.tan(2.0 * Math.PI / 180.0);
  var PROCEDURAL_ID = 'procedural-board';

  // 亮度自适应重要性采样层级（与 studio_engine.py 同源：1x / 4x / 16x / 64x，总额外射线开销 <= 30%）
  var IMP_TIERS = [
    { mult: 1,  lo: 0.0,  hi: 1.6 },
    { mult: 4,  lo: 1.6,  hi: 5.0 },
    { mult: 16, lo: 5.0,  hi: 18.0 },
    { mult: 64, lo: 18.0, hi: Infinity }
  ];

  var PROCEDURAL_PRESETS = [
    { key: 'mg',  label: '中景标板 (2.0m)',  focus_mm: 2000, u: 0.50, v: 0.50 },
    { key: 'fg',  label: '前景遮挡 (1.15m)', focus_mm: 1150, u: 0.24, v: 0.58 },
    { key: 'bg',  label: '背景灯珠 (4.8m)',  focus_mm: 4800, u: 0.80, v: 0.24 },
    { key: 'inf', label: '无限远 ∞',         focus_mm: 1e8,  u: 0.50, v: 0.50 }
  ];

  var sceneCache = new Map();
  var pendingLoads = new Map();

  /* --------------------------------------------------------------------------
     通用数学与工具函数
     -------------------------------------------------------------------------- */
  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function smoothstep(edge0, edge1, x) {
    var t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
  }

  function srgbToLinear(c) {
    var v = clamp(c, 0.0, 1.0);
    return v <= 0.04045 ? (v / 12.92) : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  function clonePresets(presets) {
    if (!Array.isArray(presets)) return [];
    var out = new Array(presets.length);
    for (var i = 0; i < presets.length; i++) {
      var p = presets[i] || {};
      out[i] = {
        key: String(p.key != null ? p.key : ('p' + i)),
        label: String(p.label != null ? p.label : ('预设 ' + (i + 1))),
        focus_mm: Number.isFinite(p.focus_mm) ? Number(p.focus_mm) : 2000.0,
        u: Number.isFinite(p.u) ? Number(p.u) : 0.5,
        v: Number.isFinite(p.v) ? Number(p.v) : 0.5
      };
    }
    return out;
  }

  function emitProgress(onProgress, stage, fraction, loaded, total, label) {
    if (typeof onProgress !== 'function') return;
    var f = clamp(Number.isFinite(fraction) ? fraction : 0, 0, 1);
    var ev = {
      stage: stage,
      progress: f,
      pct: Math.round(f * 100),
      loaded: loaded || 0,
      total: total || 0,
      label: label || ''
    };
    try {
      Object.defineProperty(ev, 'valueOf', {
        enumerable: false,
        value: function () { return this.progress; }
      });
    } catch (e) {}
    onProgress(ev, label || '');
  }

  function getGlobalIndex() {
    if (typeof window !== 'undefined' && window.SHOT_SCENES_INDEX) {
      return window.SHOT_SCENES_INDEX;
    }
    if (typeof globalThis !== 'undefined' && globalThis.SHOT_SCENES_INDEX) {
      return globalThis.SHOT_SCENES_INDEX;
    }
    return null;
  }

  /* --------------------------------------------------------------------------
     64×48 粗粒度 Tile Max-Alpha 掩膜构建（含 ±1px 扩张防双线性采样漏边界）
     -------------------------------------------------------------------------- */
  function buildCoarseTileMask(alphaBuf, alphaOffset, w, h, outBuf, outOffset) {
    var xEdges = new Int32Array(TILE_W + 1);
    var yEdges = new Int32Array(TILE_H + 1);
    var i, j;
    for (i = 0; i <= TILE_W; i++) xEdges[i] = Math.floor((i * w) / TILE_W);
    for (j = 0; j <= TILE_H; j++) yEdges[j] = Math.floor((j * h) / TILE_H);

    for (var ty = 0; ty < TILE_H; ty++) {
      var y0 = yEdges[ty] > 0 ? yEdges[ty] - 1 : 0;
      var y1 = yEdges[ty + 1] + 1 < h ? yEdges[ty + 1] + 1 : h;
      var tileRowOff = outOffset + ty * TILE_W;
      for (var tx = 0; tx < TILE_W; tx++) {
        var x0 = xEdges[tx] > 0 ? xEdges[tx] - 1 : 0;
        var x1 = xEdges[tx + 1] + 1 < w ? xEdges[tx + 1] + 1 : w;
        var maxA = 0.0;
        for (var y = y0; y < y1; y++) {
          var rowOff = alphaOffset + y * w;
          for (var x = x0; x < x1; x++) {
            var a = alphaBuf[rowOff + x];
            if (a > maxA) {
              maxA = a;
              if (maxA >= 1.0) break;
            }
          }
          if (maxA >= 1.0) break;
        }
        outBuf[tileRowOff + tx] = maxA;
      }
    }
  }

  /* --------------------------------------------------------------------------
     HDR 亮度自适应重要性采样参考值 _compute_imp_e_ref（严格控制额外开销 <= maxOverhead）
     -------------------------------------------------------------------------- */
  function computeImpERef(ePeak, n, maxOverhead) {
    var len = (typeof n === 'number') ? n : ePeak.length;
    if (len <= 0) return 1.0;
    var budget = (typeof maxOverhead === 'number' && maxOverhead > 0) ? maxOverhead : 0.30;

    // 等步长采样至多 16384 点求 p75 / p95，速度 < 1.5 ms 且精度极高
    var sampleMax = 16384;
    var sample;
    var i;
    if (len <= sampleMax) {
      sample = new Float32Array(len);
      for (i = 0; i < len; i++) sample[i] = ePeak[i];
    } else {
      sample = new Float32Array(sampleMax);
      var stride = len / sampleMax;
      for (i = 0; i < sampleMax; i++) {
        sample[i] = ePeak[Math.floor(i * stride)];
      }
    }
    sample.sort();
    var p75 = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.75))];
    var p95 = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.95))];

    var eRef = Math.max(p75, p95 * 0.55, 0.35);
    var nTot = Math.max(len, 1);

    for (var iter = 0; iter < 10; iter++) {
      var invRef = 1.0 / eRef;
      var extra = 0.0;
      for (i = 0; i < len; i++) {
        var r = ePeak[i] * invRef;
        if (r > 18.0) extra += 63.0;
        else if (r > 5.0) extra += 15.0;
        else if (r > 1.6) extra += 3.0;
      }
      var ov = extra / nTot;
      if (ov <= budget) break;
      var step = Math.sqrt(ov / budget);
      eRef *= Math.max(1.22, Math.min(2.4, step));
    }
    return eRef;
  }

  /* --------------------------------------------------------------------------
     通用单物理层点云构建 + 高光重要性拆分（供程序化标板与 LSS1 解码共用）
     -------------------------------------------------------------------------- */
  function buildSublayersForPhysicalLayer(params) {
    var name = params.name;
    var label = params.label;
    var w = params.w;
    var h = params.h;
    var occIndex = params.occIndex;
    var tanHH = params.tanHH;
    var tanHV = params.tanHV;
    var activeCount = params.activeCount;
    var xs = params.xs;        // Int32Array
    var ys = params.ys;        // Int32Array
    var zs = params.zs;        // Float32Array
    var rgb = params.rgb;      // Float32Array (activeCount * 3)
    var useAdaptive = params.useAdaptive !== false;

    var lscale = Math.min(1.0, S_REF / Math.max(1.0, w * h));
    var sublayers = [];

    if (activeCount <= 0) {
      return {
        sublayers: sublayers,
        xyz: new Float32Array(0),
        rgb: new Float32Array(0),
        jit: new Float32Array(0)
      };
    }

    var invW = 1.0 / Math.max(w, 1);
    var invH = 1.0 / Math.max(h, 1);
    var twoTanH = 2.0 * tanHH;
    var twoTanV = 2.0 * tanHV;
    var jitScale = tanHH * invW;

    var ePeak = new Float32Array(activeCount);
    var maxPeak = 0.0;
    var i;
    for (i = 0; i < activeCount; i++) {
      var o3 = i * 3;
      var r = rgb[o3];
      var g = rgb[o3 + 1];
      var b = rgb[o3 + 2];
      var pk = r > g ? (r > b ? r : b) : (g > b ? g : b);
      ePeak[i] = pk;
      if (pk > maxPeak) maxPeak = pk;
    }

    var outXyz = new Float32Array(activeCount * 3);
    var outRgb = new Float32Array(activeCount * 3);
    var outJit = new Float32Array(activeCount);

    var shouldSplit = false;
    var eRef = 1.0;
    if (useAdaptive) {
      eRef = computeImpERef(ePeak, activeCount, 0.30);
      if (maxPeak / eRef > 1.6) {
        shouldSplit = true;
      }
    }

    if (!shouldSplit) {
      for (i = 0; i < activeCount; i++) {
        var u = (xs[i] + 0.5) * invW;
        var v = (ys[i] + 0.5) * invH;
        var tx = -tanHH + u * twoTanH;
        var ty = -tanHV + v * twoTanV;
        var z = zs[i];
        var p3 = i * 3;
        outXyz[p3] = z * tx;
        outXyz[p3 + 1] = z * ty;
        outXyz[p3 + 2] = z;
        outRgb[p3] = rgb[p3];
        outRgb[p3 + 1] = rgb[p3 + 1];
        outRgb[p3 + 2] = rgb[p3 + 2];
        outJit[i] = Math.abs(z) * jitScale;
      }
      sublayers.push({
        name: name,
        label: label,
        ptOff: 0,
        nPts: activeCount,
        lscale: lscale,
        rayMult: 1,
        isBokehDot: false,
        occIndex: occIndex
      });
    } else {
      var nTiers = IMP_TIERS.length;
      var tierIds = new Uint8Array(activeCount);
      var counts = new Int32Array(nTiers);
      var invRef = 1.0 / eRef;

      for (i = 0; i < activeCount; i++) {
        var ratio = ePeak[i] * invRef;
        var tid = 0;
        if (ratio > 18.0) tid = 3;
        else if (ratio > 5.0) tid = 2;
        else if (ratio > 1.6) tid = 1;
        tierIds[i] = tid;
        counts[tid]++;
      }

      var cursors = new Int32Array(nTiers);
      var off = 0;
      for (var t = 0; t < nTiers; t++) {
        cursors[t] = off;
        if (counts[t] > 0) {
          var mult = IMP_TIERS[t].mult;
          sublayers.push({
            name: mult > 1 ? (name + '_x' + mult) : name,
            label: mult > 1 ? (label + ' [' + mult + '×高光]') : label,
            ptOff: off,
            nPts: counts[t],
            lscale: lscale,
            rayMult: mult,
            isBokehDot: false,
            occIndex: occIndex
          });
          off += counts[t];
        }
      }

      for (i = 0; i < activeCount; i++) {
        var dst = cursors[tierIds[i]]++;
        var u2 = (xs[i] + 0.5) * invW;
        var v2 = (ys[i] + 0.5) * invH;
        var tx2 = -tanHH + u2 * twoTanH;
        var ty2 = -tanHV + v2 * twoTanV;
        var z2 = zs[i];
        var s3 = i * 3;
        var d3 = dst * 3;
        outXyz[d3] = z2 * tx2;
        outXyz[d3 + 1] = z2 * ty2;
        outXyz[d3 + 2] = z2;
        outRgb[d3] = rgb[s3];
        outRgb[d3 + 1] = rgb[s3 + 1];
        outRgb[d3 + 2] = rgb[s3 + 2];
        outJit[dst] = Math.abs(z2) * jitScale;
      }
    }

    return {
      sublayers: sublayers,
      xyz: outXyz,
      rgb: outRgb,
      jit: outJit
    };
  }

  function makeOccMeta(w, h, off, zMin, zMax, hasValid, xMin, xMax, yMin, yMax, tanHH, tanHV) {
    var z0 = zMin;
    var z1 = zMax;
    if (!Number.isFinite(z0) || !Number.isFinite(z1) || z0 >= 0 || z1 >= 0) {
      z0 = -2000.0;
      z1 = -2000.0;
    }
    if (z0 > z1) {
      var tmp = z0;
      z0 = z1;
      z1 = tmp;
    }
    if (z1 - z0 < 0.1) {
      var zMid = 0.5 * (z0 + z1);
      z0 = zMid - 0.05;
      z1 = zMid + 0.05;
      if (z1 >= 0) {
        z1 = -0.05;
        z0 = -0.15;
      }
    }

    var uMin = hasValid ? Math.max(0.0, (xMin - 2.0) / Math.max(w, 1)) : 0.0;
    var uMax = hasValid ? Math.min(1.0, (xMax + 3.0) / Math.max(w, 1)) : 1.0;
    var vMin = hasValid ? Math.max(0.0, (yMin - 2.0) / Math.max(h, 1)) : 0.0;
    var vMax = hasValid ? Math.min(1.0, (yMax + 3.0) / Math.max(h, 1)) : 1.0;

    return {
      hasMap: 1,
      w: w,
      h: h,
      off: off,
      zMin: z0,
      zMax: z1,
      invAovH: -1.0 / (2.0 * tanHH),
      invAovV: -1.0 / (2.0 * tanHV),
      txMin: -tanHH + uMin * (2.0 * tanHH),
      txMax: -tanHH + uMax * (2.0 * tanHH),
      tyMin: -tanHV + vMin * (2.0 * tanHV),
      tyMax: -tanHV + vMax * (2.0 * tanHV)
    };
  }

  /* --------------------------------------------------------------------------
     1. 内置 0 MB 程序化 3 层光学实拍标板：buildProceduralBoard(opts)
        纯 TypedArray 数学光栅化（不依赖 DOM Canvas，浏览器与 Node 均可数十毫秒生成）
     -------------------------------------------------------------------------- */

  // 32 颗覆盖中心至四角的 HDR 散景灯珠（[uLay, vLay, rRel, colorIdx, intensity]）
  // 坐标基于 overscan=1.15：其中 (0.761, 0.274) 精确对齐 BG 预设 (u_vf=0.80, v_vf=0.24)
  var BOKEH_PALETTE = [
    [1.00, 0.62, 0.18], // 0: 暖金钨丝
    [1.00, 0.98, 0.94], // 1: 纯白日光（测色差/洋葱圈最佳）
    [0.22, 0.72, 1.00], // 2: 冰蓝
    [1.00, 0.26, 0.18], // 3: 珊瑚红
    [0.20, 0.94, 0.56]  // 4: 翠绿点缀
  ];

  var BOKEH_LAMPS = [
    // 顶部一行（左角 -> 右角，检验上缘猫眼渐晕与场曲）
    [0.095, 0.110, 0.0044, 0, 22.0],
    [0.195, 0.125, 0.0040, 2, 18.5],
    [0.310, 0.105, 0.0042, 1, 24.0],
    [0.435, 0.130, 0.0038, 3, 19.0],
    [0.565, 0.115, 0.0042, 0, 23.0],
    [0.690, 0.128, 0.0040, 2, 20.0],
    [0.815, 0.108, 0.0045, 1, 26.0],
    [0.905, 0.135, 0.0042, 0, 21.0],
    // 中上左右两侧（含 (0.761, 0.274) 精确对准 BG 预设点）
    [0.100, 0.265, 0.0042, 3, 20.0],
    [0.180, 0.290, 0.0040, 1, 25.0],
    [0.238, 0.225, 0.0036, 0, 17.0],
    [0.761, 0.274, 0.0048, 0, 27.5],
    [0.842, 0.250, 0.0042, 2, 21.5],
    [0.912, 0.295, 0.0040, 3, 18.0],
    // 中部左右两翼（左侧靠 FG 圆盘边缘可检验 2.5D 前景视差遮挡）
    [0.092, 0.445, 0.0044, 2, 22.5],
    [0.158, 0.485, 0.0040, 0, 24.0],
    [0.215, 0.415, 0.0038, 1, 20.0],
    [0.785, 0.430, 0.0044, 1, 26.5],
    [0.858, 0.475, 0.0042, 4, 17.5],
    [0.915, 0.440, 0.0040, 0, 22.0],
    // 中下左右两翼（右侧靠近斜杆可观察前景细杆切割散景圆斑）
    [0.108, 0.650, 0.0042, 1, 23.0],
    [0.175, 0.725, 0.0040, 3, 19.5],
    [0.790, 0.655, 0.0044, 0, 25.0],
    [0.895, 0.680, 0.0042, 2, 21.0],
    // 底部一行（左角 -> 右角，检验下缘猫眼与四角暗角）
    [0.100, 0.875, 0.0045, 0, 24.0],
    [0.235, 0.855, 0.0040, 2, 19.0],
    [0.375, 0.870, 0.0042, 1, 25.0],
    [0.520, 0.860, 0.0040, 3, 20.5],
    [0.675, 0.878, 0.0042, 0, 23.5],
    [0.885, 0.865, 0.0045, 1, 27.0],
    // 紧邻标板上下边缘的两颗近轴灯珠（用于对比中心圆形散景 vs 四角猫眼）
    [0.365, 0.192, 0.0038, 4, 16.5],
    [0.635, 0.812, 0.0038, 2, 19.5]
  ];

  // 中景测试卡底部 8 色块（线性光：R / G / B / C / M / Y / 暖肤色 / 18%中性灰）
  var COLOR_PATCHES_SRGB = [
    [0.84, 0.16, 0.16], // Red
    [0.15, 0.72, 0.22], // Green
    [0.16, 0.34, 0.86], // Blue
    [0.12, 0.76, 0.84], // Cyan
    [0.82, 0.18, 0.68], // Magenta
    [0.94, 0.82, 0.12], // Yellow
    [0.79, 0.56, 0.44], // Warm Skin
    [0.46, 0.46, 0.46]  // 18% Neutral Gray (sRGB ~0.46 -> lin ~0.18)
  ];

  var GRAY_STEPS_SRGB = [0.06, 0.18, 0.30, 0.42, 0.54, 0.66, 0.78, 0.88, 0.95];

  function sdRoundedBox(px, py, bx, by, r) {
    var qx = Math.abs(px) - bx + r;
    var qy = Math.abs(py) - by + r;
    var mx = qx > 0 ? qx : 0;
    var my = qy > 0 ? qy : 0;
    return Math.sqrt(mx * mx + my * my) + Math.min(Math.max(qx, qy), 0.0) - r;
  }

  function buildProceduralBoard(opts) {
    opts = opts || {};
    var scale = (typeof opts.scale === 'number' && opts.scale > 0) ? clamp(opts.scale, 0.25, 2.5) : 1.0;
    var w = (typeof opts.width === 'number' && opts.width >= 64) ? Math.round(opts.width) : Math.round(1080 * scale);
    var h = (typeof opts.height === 'number' && opts.height >= 48) ? Math.round(opts.height) : Math.round(720 * scale);
    // 保持偶数尺寸
    w = Math.max(64, w & ~1);
    h = Math.max(48, h & ~1);

    var sensorW = 36.0;
    var sensorH = 24.0;
    var focalMm = (typeof opts.focalMm === 'number' && opts.focalMm > 0) ? opts.focalMm : 50.0;
    var overscan = (typeof opts.overscan === 'number' && opts.overscan > 0) ? clamp(opts.overscan, 0.5, 2.5) : 1.15;
    var useAdaptive = opts.adaptiveRays !== false;

    var tanHBase = (0.5 * sensorW) / focalMm;
    var tanHH = clamp(tanHBase * overscan, MIN_TAN_HH, MAX_TAN_HH);
    var tanHV = tanHH * (h / w);
    var fovHDeg = 2.0 * Math.atan(tanHH) * 180.0 / Math.PI;

    var nPix = w * h;
    var nOccLayers = 3;
    var occZBuf = new Float32Array(nOccLayers * nPix);
    var occABuf = new Float32Array(nOccLayers * nPix);
    var occTileBuf = new Float32Array(nOccLayers * TILE_SIZE);
    occZBuf.fill(DEPTH_INVALID);

    var occLayers = new Array(nOccLayers);
    var physPacks = [];

    var x, y, idx, o3;
    var cxImg = w * 0.5;
    var cyImg = h * 0.5;
    var pxScale = h / 720.0;

    /* ========================================================================
       物理层 0：背景层（z = -4800 mm）—— 工作室渐变 + 精密畸变网格 + 32 颗 HDR 散景灯珠
       ======================================================================== */
    var zBG = -4800.0;
    var occOff0 = 0;
    var bgRgb = new Float32Array(nPix * 3);
    var bgXs = new Int32Array(nPix);
    var bgYs = new Int32Array(nPix);
    var bgZs = new Float32Array(nPix);

    var majorStep = h / 12.0; // 18 × 12 严格正方形畸变网格
    var minorStep = majorStep * 0.5;
    var invMajorStep = 1.0 / majorStep;
    var invMinorStep = 1.0 / minorStep;
    var majorHalfW = Math.max(0.75, 0.80 * pxScale);
    var minorHalfW = Math.max(0.45, 0.45 * pxScale);
    var majorLo = majorHalfW - 0.45, majorHi = majorHalfW + 0.55;
    var minorLo = minorHalfW - 0.45, minorHi = minorHalfW + 0.55;
    var tickLen = Math.max(3.0, 5.5 * pxScale);

    // 标称 1.0x 画幅边框（用于直接目视判定畸变与边角覆盖）
    var nomHalfU = 0.5 / overscan;
    var nomX0 = (0.5 - nomHalfU) * w;
    var nomX1 = (0.5 + nomHalfU) * w;
    var nomY0 = (0.5 - nomHalfU) * h;
    var nomY1 = (0.5 + nomHalfU) * h;
    var frameHi = 1.35 * pxScale;

    // 预计算水平方向 1D 查找表，避免 77 万像素内层重复除法与 Math.round
    var xNx2 = new Float32Array(w);
    var xDxMaj = new Float32Array(w);
    var xDxMin = new Float32Array(w);
    var xDFrame = new Float32Array(w);
    var xInFrame = new Uint8Array(w);
    var invCx = 1.0 / cxImg;
    var invCy = 1.0 / cyImg;
    for (x = 0; x < w; x++) {
      var xf = x + 0.5;
      var dxC0 = xf - cxImg;
      var nx0 = dxC0 * invCx;
      xNx2[x] = nx0 * nx0;
      xDxMaj[x] = Math.abs(dxC0 - Math.round(dxC0 * invMajorStep) * majorStep);
      xDxMin[x] = Math.abs(dxC0 - Math.round(dxC0 * invMinorStep) * minorStep);
      var dfx0 = Math.abs(xf - nomX0);
      var dfx1 = Math.abs(xf - nomX1);
      xDFrame[x] = dfx0 < dfx1 ? dfx0 : dfx1;
      xInFrame[x] = (xf >= nomX0 - 1.5 && xf <= nomX1 + 1.5) ? 1 : 0;
    }

    for (y = 0; y < h; y++) {
      var yf = y + 0.5;
      var dyC = yf - cyImg;
      var ny = dyC * invCy;
      var ny2 = ny * ny;
      var dyMaj = Math.abs(dyC - Math.round(dyC * invMajorStep) * majorStep);
      var dyMin = Math.abs(dyC - Math.round(dyC * invMinorStep) * minorStep);
      var dfy0 = Math.abs(yf - nomY0);
      var dfy1 = Math.abs(yf - nomY1);
      var dFrameY = dfy0 < dfy1 ? dfy0 : dfy1;
      var inFrameY = (yf >= nomY0 - 1.5 && yf <= nomY1 + 1.5);
      var rowOff = y * w;
      var topWash = 0.5 * (1.0 - ny);
      var baseR = 0.020 + 0.012 * topWash;
      var baseG = 0.026 + 0.016 * topWash;
      var baseB = 0.040 + 0.022 * topWash;

      for (x = 0; x < w; x++) {
        idx = rowOff + x;
        var r2 = xNx2[x] + ny2;
        // 近似 exp(-0.55 * r2) 的平滑有理暗角函数（免除 77 万次 Math.exp）
        var vig = 1.0 / (1.0 + 0.55 * r2 + 0.14 * r2 * r2);

        var rC = baseR + 0.044 * vig;
        var gC = baseG + 0.056 * vig;
        var bC = baseB + 0.078 * vig;

        // 精密畸变网格（仅在网格线邻域计算 smoothstep）
        var dxMin = xDxMin[x];
        var dMin = dxMin < dyMin ? dxMin : dyMin;
        if (dMin < minorHi) {
          var aMin = (1.0 - smoothstep(minorLo, minorHi, dMin)) * 0.72;
          rC += (0.145 - rC) * aMin;
          gC += (0.170 - gC) * aMin;
          bC += (0.215 - bC) * aMin;
        }

        var dxMaj = xDxMaj[x];
        var dMaj = dxMaj < dyMaj ? dxMaj : dyMaj;
        if (dMaj < majorHi) {
          var aMaj = 1.0 - smoothstep(majorLo, majorHi, dMaj);
          var isTick = (dxMaj <= tickLen && dyMaj <= tickLen);
          var gR = isTick ? 0.62 : 0.39;
          var gG = isTick ? 0.67 : 0.43;
          var gB = isTick ? 0.76 : 0.50;
          rC += (gR - rC) * aMaj;
          gC += (gG - gC) * aMaj;
          bC += (gB - bC) * aMaj;
        }

        // 1.0x 标称全画幅细参考框
        if (inFrameY && xInFrame[x]) {
          var dFrameX = xDFrame[x];
          var dFrame = dFrameX < dFrameY ? dFrameX : dFrameY;
          if (dFrame < frameHi) {
            var aFrame = (1.0 - smoothstep(0.4, frameHi, dFrame)) * 0.8;
            rC += (0.28 - rC) * aFrame;
            gC += (0.58 - gC) * aFrame;
            bC += (0.68 - bC) * aFrame;
          }
        }

        o3 = idx * 3;
        bgRgb[o3] = rC;
        bgRgb[o3 + 1] = gC;
        bgRgb[o3 + 2] = bC;
        bgXs[idx] = x;
        bgYs[idx] = y;
        bgZs[idx] = zBG;
        occZBuf[occOff0 + idx] = zBG;
        occABuf[occOff0 + idx] = 1.0;
      }
    }

    // 局部包围盒绘制 32 颗 HDR 散景灯珠（高饱和 LED 发光核 + 柔和晕圈）
    var nLamps = BOKEH_LAMPS.length;
    var bokehXyz = new Float32Array(nLamps * 3);
    var bokehRgb = new Float32Array(nLamps * 3);
    var bokehJit = new Float32Array(nLamps);

    for (var li = 0; li < nLamps; li++) {
      var lamp = BOKEH_LAMPS[li];
      var lu = lamp[0];
      var lv = lamp[1];
      var lRad = Math.max(2.4, lamp[2] * w);
      var pal = BOKEH_PALETTE[lamp[3]];
      var inten = lamp[4];

      var lx = lu * w;
      var ly = lv * h;
      var boxR = Math.ceil(lRad * 3.6) + 2;
      var x0 = Math.max(0, Math.floor(lx - boxR));
      var x1 = Math.min(w - 1, Math.ceil(lx + boxR));
      var y0 = Math.max(0, Math.floor(ly - boxR));
      var y1 = Math.min(h - 1, Math.ceil(ly + boxR));
      var invCore2 = 1.0 / (lRad * lRad);
      var invHalo2 = 1.0 / ((lRad * 2.2) * (lRad * 2.2));

      for (y = y0; y <= y1; y++) {
        var dyl = (y + 0.5) - ly;
        var rowOffL = y * w;
        for (x = x0; x <= x1; x++) {
          var dxl = (x + 0.5) - lx;
          var dist2 = dxl * dxl + dyl * dyl;
          // 紧致平滑灯芯 + 柔和外光晕，合焦时呈物理 LED 灯珠，失焦时触发高光重要性提权
          var core = Math.exp(-1.55 * dist2 * invCore2);
          var halo = 0.08 * Math.exp(-1.2 * dist2 * invHalo2);
          var e = inten * (core + halo);
          if (e > 1e-4) {
            o3 = (rowOffL + x) * 3;
            bgRgb[o3] += pal[0] * e;
            bgRgb[o3 + 1] += pal[1] * e;
            bgRgb[o3 + 2] += pal[2] * e;
          }
        }
      }

      // 同步写入独立孤立散景子层（jit === 0，呈现丝滑无噪点猫眼/球差亮环/洋葱圈）
      var txL = -tanHH + lu * (2.0 * tanHH);
      var tyL = -tanHV + lv * (2.0 * tanHV);
      var b3 = li * 3;
      bokehXyz[b3] = zBG * txL;
      bokehXyz[b3 + 1] = zBG * tyL;
      bokehXyz[b3 + 2] = zBG;
      bokehRgb[b3] = pal[0] * inten;
      bokehRgb[b3 + 1] = pal[1] * inten;
      bokehRgb[b3 + 2] = pal[2] * inten;
      bokehJit[li] = 0.0;
    }

    buildCoarseTileMask(occABuf, occOff0, w, h, occTileBuf, 0);
    occLayers[0] = makeOccMeta(w, h, occOff0, zBG, zBG, true, 0, w - 1, 0, h - 1, tanHH, tanHV);

    var bgPack = buildSublayersForPhysicalLayer({
      name: 'BG',
      label: '背景畸变网格+HDR灯珠 (4.8m)',
      w: w,
      h: h,
      occIndex: 0,
      tanHH: tanHH,
      tanHV: tanHV,
      activeCount: nPix,
      xs: bgXs,
      ys: bgYs,
      zs: bgZs,
      rgb: bgRgb,
      useAdaptive: useAdaptive
    });
    physPacks.push(bgPack);

    // 额外追加独立高亮散景光斑子层（与 BG 共享 occIndex=0，受 MG 与 FG 精确遮挡）
    physPacks.push({
      sublayers: [{
        name: 'BG_BOKEH',
        label: '背景孤立HDR散景光斑 (4.8m)',
        ptOff: 0,
        nPts: nLamps,
        lscale: 0.25,
        rayMult: 64,
        isBokehDot: true,
        occIndex: 0
      }],
      xyz: bokehXyz,
      rgb: bokehRgb,
      jit: bokehJit
    });

    /* ========================================================================
       物理层 1：中景测焦标板（z = -2000 mm）
       居中测试卡：36瓣西门子星标 + 四周 5° 倾斜刃边 + 线对靶 + 灰阶 + 8色卡
       外围完全透明（alpha = 0）以露出背景畸变网格与散景灯珠
       ======================================================================== */
    var zMG = -2000.0;
    var occOff1 = nPix;
    var cardHalfW = 0.230 * w; // u ∈ [0.27, 0.73]
    var cardHalfH = 0.280 * h; // v ∈ [0.22, 0.78]
    var cardRad = 0.025 * cardHalfH;
    var borderThk = Math.max(2.0, 4.5 * pxScale);

    var mgX0 = Math.max(0, Math.floor(cxImg - cardHalfW - 4));
    var mgX1 = Math.min(w - 1, Math.ceil(cxImg + cardHalfW + 4));
    var mgY0 = Math.max(0, Math.floor(cyImg - cardHalfH - 4));
    var mgY1 = Math.min(h - 1, Math.ceil(cyImg + cardHalfH + 4));
    var mgMaxPts = (mgX1 - mgX0 + 1) * (mgY1 - mgY0 + 1);

    var mgXs = new Int32Array(mgMaxPts);
    var mgYs = new Int32Array(mgMaxPts);
    var mgZs = new Float32Array(mgMaxPts);
    var mgRgb = new Float32Array(mgMaxPts * 3);
    var mgCount = 0;
    var mgMinX = w, mgMaxX = -1, mgMinY = h, mgMaxY = -1;

    // 预计算线性光色卡与灰阶
    var patchLin = new Array(COLOR_PATCHES_SRGB.length);
    for (var pi = 0; pi < COLOR_PATCHES_SRGB.length; pi++) {
      patchLin[pi] = [
        srgbToLinear(COLOR_PATCHES_SRGB[pi][0]),
        srgbToLinear(COLOR_PATCHES_SRGB[pi][1]),
        srgbToLinear(COLOR_PATCHES_SRGB[pi][2])
      ];
    }
    var grayLin = new Float32Array(GRAY_STEPS_SRGB.length);
    for (var gi = 0; gi < GRAY_STEPS_SRGB.length; gi++) {
      grayLin[gi] = srgbToLinear(GRAY_STEPS_SRGB[gi]);
    }

    // 关键光学靶标尺寸（像素坐标，保持严格几何圆与精确 5° 倾角）
    var starR = 0.43 * cardHalfH;
    var starCenterR = Math.max(5.5, 9.0 * pxScale);
    var nSpokes = 36;
    var spokeHalfSector = Math.PI / nSpokes; // 每瓣角度 π/36

    var slantDeg = 5.0 * Math.PI / 180.0;
    var cos5 = Math.cos(slantDeg);
    var sin5 = Math.sin(slantDeg);
    var slantSize = 0.145 * cardHalfH;
    var slantOffX = 0.625 * cardHalfW;
    var slantOffY = 0.515 * cardHalfH;

    // 线对靶参数（左右各 1 组，含 4 档空间频率 × 水平/垂直双方向）
    var lpBoxX = 0.725 * cardHalfW;
    var lpHalfW = 0.155 * cardHalfW;
    var lpHalfH = 0.255 * cardHalfH;
    var lpPeriods = [12.0 * pxScale, 8.0 * pxScale, 5.2 * pxScale, 3.4 * pxScale];

    // 顶部灰阶条与底部色卡条几何
    var grayY0 = -0.855 * cardHalfH;
    var grayY1 = -0.715 * cardHalfH;
    var grayHalfW = 0.560 * cardHalfW;

    var colY0 = 0.705 * cardHalfH;
    var colY1 = 0.865 * cardHalfH;
    var colHalfW = 0.620 * cardHalfW;

    var cardPaperR = 0.84, cardPaperG = 0.84, cardPaperB = 0.85;
    var cardInkR = 0.018, cardInkG = 0.019, cardInkB = 0.022;

    for (y = mgY0; y <= mgY1; y++) {
      var py = (y + 0.5) - cyImg;
      var rowOff1 = y * w;
      for (x = mgX0; x <= mgX1; x++) {
        var px = (x + 0.5) - cxImg;
        var sdCard = sdRoundedBox(px, py, cardHalfW, cardHalfH, cardRad);
        if (sdCard > 1.5) continue;

        var alpha = 1.0 - smoothstep(-0.6, 0.7, sdCard);
        if (alpha <= ALPHA_EPS) continue;

        // 1) 卡纸底色与外边框 + 内细框线
        var cr = cardPaperR, cg = cardPaperG, cb = cardPaperB;
        var borderCov = smoothstep(-borderThk - 0.6, -borderThk + 0.6, sdCard);
        if (borderCov > 0.0) {
          cr += (0.032 - cr) * borderCov;
          cg += (0.035 - cg) * borderCov;
          cb += (0.044 - cb) * borderCov;
        }
        // 内装饰细线
        var sdInner = Math.abs(sdCard + borderThk + 4.5 * pxScale);
        var innerLine = 1.0 - smoothstep(0.3, 1.15 * pxScale, sdInner);
        if (innerLine > 0.0) {
          cr += (0.28 - cr) * innerLine;
          cg += (0.31 - cg) * innerLine;
          cb += (0.36 - cb) * innerLine;
        }

        // 2) 中央 36 瓣西门子星标（精确距离场抗锯齿 + 防中心奈奎斯特混叠）
        var rStar = Math.sqrt(px * px + py * py);
        if (rStar <= starR + 3.0 * pxScale) {
          var inDisk = 1.0 - smoothstep(starR - 0.65, starR + 0.65, rStar);
          if (inDisk > 0.0) {
            var ang = Math.atan2(py, px);
            if (ang < 0) ang += 2.0 * Math.PI;
            var sectorF = ang / spokeHalfSector;
            var sectorIdx = Math.floor(sectorF);
            var frac = sectorF - sectorIdx; // [0, 1)
            // 到最近辐条边界的像素弧长距离
            var distEdgeAng = (frac < 0.5 ? frac : (1.0 - frac)) * spokeHalfSector;
            var distEdgePx = distEdgeAng * rStar;
            var isBlackSpoke = (sectorIdx & 1) === 0;
            var edgeCov = smoothstep(0.0, 0.75, distEdgePx);
            var spokeVal = isBlackSpoke ? (0.5 - 0.5 * edgeCov) : (0.5 + 0.5 * edgeCov);

            // 极中心过渡到 50% 中灰 + 精确定焦准星环，避免像素混叠锯齿
            if (rStar < starCenterR * 1.6) {
              var centerMix = 1.0 - smoothstep(starCenterR * 0.65, starCenterR * 1.55, rStar);
              spokeVal = spokeVal * (1.0 - centerMix) + 0.42 * centerMix;
            }
            var sr = cardInkR + (cardPaperR - cardInkR) * spokeVal;
            var sg = cardInkG + (cardPaperG - cardInkG) * spokeVal;
            var sb = cardInkB + (cardPaperB - cardInkB) * spokeVal;

            // 中心精致红色对焦同心圆与细十字（正对 mg 预设 (0.5, 0.5)）
            var dRingC = Math.abs(rStar - starCenterR * 0.78);
            var ringC = 1.0 - smoothstep(0.35, 1.1 * pxScale, dRingC);
            if (ringC > 0.0) {
              sr += (0.72 - sr) * ringC;
              sg += (0.09 - sg) * ringC;
              sb += (0.08 - sb) * ringC;
            }
            if (rStar <= starCenterR * 1.35) {
              var dCross = Math.min(Math.abs(px), Math.abs(py));
              var crossCov = 1.0 - smoothstep(0.25, 0.85 * pxScale, dCross);
              if (crossCov > 0.0) {
                sr += (cardInkR - sr) * crossCov * 0.85;
                sg += (cardInkG - sg) * crossCov * 0.85;
                sb += (cardInkB - sb) * crossCov * 0.85;
              }
            }

            // 星标 1/3 与 2/3 同心标定细圈
            var dCal1 = Math.abs(rStar - starR * 0.35);
            var dCal2 = Math.abs(rStar - starR * 0.68);
            var calCov = 1.0 - smoothstep(0.3, 0.95 * pxScale, Math.min(dCal1, dCal2));
            if (calCov > 0.0) {
              sr += (0.55 - sr) * calCov * 0.65;
              sg += (0.14 - sg) * calCov * 0.65;
              sb += (0.14 - sb) * calCov * 0.65;
            }

            cr += (sr - cr) * inDisk;
            cg += (sg - cg) * inDisk;
            cb += (sb - cb) * inDisk;
          }
          // 星标外圈黑框
          var dStarRing = Math.abs(rStar - starR);
          var starRingCov = 1.0 - smoothstep(0.45, 1.35 * pxScale, dStarRing);
          if (starRingCov > 0.0) {
            cr += (cardInkR - cr) * starRingCov;
            cg += (cardInkG - cg) * starRingCov;
            cb += (cardInkB - cb) * starRingCov;
          }
        }

        // 3) 四角高反差 5° 倾斜刃边块（Slanted Edge MTF 块）
        var apx = Math.abs(px);
        var apy = Math.abs(py);
        if (Math.abs(apx - slantOffX) <= slantSize + 3.0 && Math.abs(apy - slantOffY) <= slantSize + 3.0) {
          var sx = px - (px >= 0 ? slantOffX : -slantOffX);
          var sy = py - (py >= 0 ? slantOffY : -slantOffY);
          var signAng = (px * py >= 0) ? 1.0 : -1.0;
          var rx = sx * cos5 + sy * (signAng * sin5);
          var ry = -sx * (signAng * sin5) + sy * cos5;
          var dBox = Math.max(Math.abs(rx), Math.abs(ry)) - slantSize * 0.86;
          if (dBox < 1.2) {
            var covBox = 1.0 - smoothstep(-0.55, 0.55, dBox);
            // 象限黑白棋盘倾斜刃边（同时测切向与弧矢双方向 5° 刃边）
            var dEdgeX = smoothstep(-0.55, 0.55, rx);
            var dEdgeY = smoothstep(-0.55, 0.55, ry);
            var checker = dEdgeX * (1.0 - dEdgeY) + (1.0 - dEdgeX) * dEdgeY;
            var er = cardInkR + (cardPaperR - cardInkR) * checker;
            var eg = cardInkG + (cardPaperG - cardInkG) * checker;
            var eb = cardInkB + (cardPaperB - cardInkB) * checker;
            cr += (er - cr) * covBox;
            cg += (eg - cg) * covBox;
            cb += (eb - cb) * covBox;
          }
        }

        // 4) 左右两侧高反差黑白等宽线对靶（左：4 档垂直+水平；右：镜像布局，测像散与分辨极限）
        if (Math.abs(apx - lpBoxX) <= lpHalfW + 1.5 && apy <= lpHalfH + 1.5) {
          var lxRel = px - (px >= 0 ? lpBoxX : -lpBoxX);
          var dLpFrame = Math.max(Math.abs(lxRel) - lpHalfW, apy - lpHalfH);
          if (dLpFrame < 1.2) {
            // 4 行不同空间频率，左右两半分别为垂直条纹与水平条纹
            var bandNorm = (py + lpHalfH) / (2.0 * lpHalfH); // [0, 1]
            var bandIdx = clamp(Math.floor(bandNorm * 4.0), 0, 3);
            var bandLocalY = bandNorm * 4.0 - bandIdx;
            var isRightHalf = lxRel > 0;
            var halfLocalX = isRightHalf ? (lxRel / lpHalfW) : ((lxRel + lpHalfW) / lpHalfW);
            var padY = bandLocalY > 0.12 && bandLocalY < 0.88;
            var padX = halfLocalX > 0.10 && halfLocalX < 0.90;
            if (padX && padY) {
              var per = lpPeriods[bandIdx];
              var coord = (isRightHalf !== (px < 0)) ? py : px;
              var phase = ((coord % per) + per) % per;
              var halfPer = per * 0.5;
              var dBar = Math.min(Math.abs(phase), Math.abs(phase - halfPer), Math.abs(phase - per));
              var isDarkBar = phase < halfPer;
              var edgeBar = smoothstep(0.0, 0.72, dBar);
              var barVal = isDarkBar ? (0.5 - 0.5 * edgeBar) : (0.5 + 0.5 * edgeBar);
              cr = cardInkR + (cardPaperR - cardInkR) * barVal;
              cg = cardInkG + (cardPaperG - cardInkG) * barVal;
              cb = cardInkB + (cardPaperB - cardInkB) * barVal;
            }
            // 靶框细线
            var frameCov = 1.0 - smoothstep(0.3, 1.0 * pxScale, Math.abs(dLpFrame));
            if (frameCov > 0.0) {
              cr += (0.18 - cr) * frameCov;
              cg += (0.20 - cg) * frameCov;
              cb += (0.24 - cb) * frameCov;
            }
          }
        }

        // 5) 顶部 9 级灰阶条
        if (py >= grayY0 - 1.5 && py <= grayY1 + 1.5 && apx <= grayHalfW + 1.5) {
          var dGrayBox = Math.max(apx - grayHalfW, Math.max(grayY0 - py, py - grayY1));
          var grayBoxCov = 1.0 - smoothstep(-0.5, 0.6, dGrayBox);
          if (grayBoxCov > 0.0) {
            var nSteps = grayLin.length;
            var gPos = ((px + grayHalfW) / (2.0 * grayHalfW)) * nSteps;
            var gIdx = clamp(Math.floor(gPos), 0, nSteps - 1);
            var gFrac = gPos - gIdx;
            var inCell = gFrac > 0.045 && gFrac < 0.955 && py > grayY0 + 1.5 * pxScale && py < grayY1 - 1.5 * pxScale;
            var gv = inCell ? grayLin[gIdx] : 0.03;
            cr += (gv - cr) * grayBoxCov;
            cg += (gv - cg) * grayBoxCov;
            cb += (gv - cb) * grayBoxCov;
          }
        }

        // 6) 底部 8 色还原色卡（红/绿/蓝/青/品/黄/肤色/18%灰）
        if (py >= colY0 - 1.5 && py <= colY1 + 1.5 && apx <= colHalfW + 1.5) {
          var dColBox = Math.max(apx - colHalfW, Math.max(colY0 - py, py - colY1));
          var colBoxCov = 1.0 - smoothstep(-0.5, 0.6, dColBox);
          if (colBoxCov > 0.0) {
            var nPatches = patchLin.length;
            var cPos = ((px + colHalfW) / (2.0 * colHalfW)) * nPatches;
            var cIdx = clamp(Math.floor(cPos), 0, nPatches - 1);
            var cFrac = cPos - cIdx;
            var inPatch = cFrac > 0.065 && cFrac < 0.935 && py > colY0 + 2.2 * pxScale && py < colY1 - 2.2 * pxScale;
            var pr = inPatch ? patchLin[cIdx][0] : 0.025;
            var pg = inPatch ? patchLin[cIdx][1] : 0.025;
            var pb = inPatch ? patchLin[cIdx][2] : 0.028;
            cr += (pr - cr) * colBoxCov;
            cg += (pg - cg) * colBoxCov;
            cb += (pb - cb) * colBoxCov;
          }
        }

        // 7) 标板四角基准对焦靶标（十字 + 小圆环，便于观察边缘场曲）
        var fidX = 0.855 * cardHalfW;
        var fidY = 0.825 * cardHalfH;
        var dfx = apx - fidX;
        var dfy = apy - fidY;
        var rfid = Math.sqrt(dfx * dfx + dfy * dfy);
        var fidR = 9.0 * pxScale;
        if (rfid <= fidR + 2.0 * pxScale) {
          var dFidRing = Math.abs(rfid - fidR * 0.72);
          var dFidCross = Math.min(Math.abs(dfx), Math.abs(dfy));
          var fidCov = Math.max(
            1.0 - smoothstep(0.3, 1.0 * pxScale, dFidRing),
            (rfid <= fidR ? (1.0 - smoothstep(0.3, 0.95 * pxScale, dFidCross)) : 0.0)
          );
          if (fidCov > 0.0) {
            cr += (cardInkR - cr) * fidCov;
            cg += (cardInkG - cg) * fidCov;
            cb += (cardInkB - cb) * fidCov;
          }
        }

        // 写入遮挡图（straight alpha + depth）与点云（premultiplied 发射能量 rgb * alpha）
        idx = rowOff1 + x;
        occZBuf[occOff1 + idx] = zMG;
        occABuf[occOff1 + idx] = alpha;
        if (x < mgMinX) mgMinX = x;
        if (x > mgMaxX) mgMaxX = x;
        if (y < mgMinY) mgMinY = y;
        if (y > mgMaxY) mgMaxY = y;

        mgXs[mgCount] = x;
        mgYs[mgCount] = y;
        mgZs[mgCount] = zMG;
        o3 = mgCount * 3;
        mgRgb[o3] = cr * alpha;
        mgRgb[o3 + 1] = cg * alpha;
        mgRgb[o3 + 2] = cb * alpha;
        mgCount++;
      }
    }

    buildCoarseTileMask(occABuf, occOff1, w, h, occTileBuf, TILE_SIZE);
    occLayers[1] = makeOccMeta(w, h, occOff1, zMG, zMG, mgMaxX >= mgMinX, mgMinX, mgMaxX, mgMinY, mgMaxY, tanHH, tanHV);

    physPacks.push(buildSublayersForPhysicalLayer({
      name: 'MG',
      label: '中景光学测焦标板 (2.0m)',
      w: w,
      h: h,
      occIndex: 1,
      tanHH: tanHH,
      tanHV: tanHV,
      activeCount: mgCount,
      xs: mgXs,
      ys: mgYs,
      zs: mgZs,
      rgb: mgRgb,
      useAdaptive: useAdaptive
    }));

    /* ========================================================================
       物理层 2：前景遮挡层（z = -1150 mm）
       左侧带暖金发光环的前景圆盘（精确覆盖 FG 预设 u=0.24, v=0.58，并部分遮挡标板左缘）
       + 右下角倾斜前景金属细杆（高反差亮边，检验前景虚化二线性与焦前色差）
       ======================================================================== */
    var zFG = -1150.0;
    var occOff2 = 2 * nPix;

    // 前景圆盘参数（u_vf=0.24, v_vf=0.58 映射到 u_lay=0.274, v_lay=0.570，中心设为 0.258, 0.572：
    // 仍完全包住 FG 预设准星，同时让中景左下 5° 刃边与线对靶保留更多可见细节）
    var discCx = 0.258 * w;
    var discCy = 0.572 * h;
    var discR = 0.122 * h; // ~88 px @ 720p，横跨 u_lay ∈ [0.177, 0.339]

    // 右下角倾斜金属细杆参数（斜切标板右下角并延伸至背景散景区）
    var rodAx = 0.615 * w, rodAy = 0.915 * h;
    var rodBx = 0.875 * w, rodBy = 0.495 * h;
    var rodDx = rodBx - rodAx, rodDy = rodBy - rodAy;
    var rodLen = Math.sqrt(rodDx * rodDx + rodDy * rodDy);
    var rodUx = rodDx / rodLen, rodUy = rodDy / rodLen;   // 沿杆单位向量
    var rodNx = -rodUy, rodNy = rodUx;                     // 垂直杆单位法向量
    var rodHalfW = Math.max(4.0, 8.2 * pxScale);

    // 预估活跃像素容量（圆盘包围盒 + 细杆包围盒）
    var dX0 = Math.max(0, Math.floor(discCx - discR - 3));
    var dX1 = Math.min(w - 1, Math.ceil(discCx + discR + 3));
    var dY0 = Math.max(0, Math.floor(discCy - discR - 3));
    var dY1 = Math.min(h - 1, Math.ceil(discCy + discR + 3));

    var rX0 = Math.max(0, Math.floor(Math.min(rodAx, rodBx) - rodHalfW - 4));
    var rX1 = Math.min(w - 1, Math.ceil(Math.max(rodAx, rodBx) + rodHalfW + 4));
    var rY0 = Math.max(0, Math.floor(Math.min(rodAy, rodBy) - rodHalfW - 4));
    var rY1 = Math.min(h - 1, Math.ceil(Math.max(rodAy, rodBy) + rodHalfW + 4));

    var fgMaxPts = (dX1 - dX0 + 1) * (dY1 - dY0 + 1) + (rX1 - rX0 + 1) * (rY1 - rY0 + 1);
    var fgXs = new Int32Array(fgMaxPts);
    var fgYs = new Int32Array(fgMaxPts);
    var fgZs = new Float32Array(fgMaxPts);
    var fgRgb = new Float32Array(fgMaxPts * 3);
    var fgCount = 0;
    var fgMinX = w, fgMaxX = -1, fgMinY = h, fgMaxY = -1;

    // 2A) 光栅化左侧前景精密圆盘（阳极氧化暗灰金属 + 暖金发光环 + 精致刻度）
    for (y = dY0; y <= dY1; y++) {
      var dyD = (y + 0.5) - discCy;
      var rowOff2 = y * w;
      for (x = dX0; x <= dX1; x++) {
        var dxD = (x + 0.5) - discCx;
        var distD = Math.sqrt(dxD * dxD + dyD * dyD);
        var sdD = distD - discR;
        if (sdD > 1.5) continue;

        var alphaD = 1.0 - smoothstep(-0.65, 0.75, sdD);
        if (alphaD <= ALPHA_EPS) continue;

        var rn = distD / discR; // [0..1]
        // 顶部偏左柔光金属拉丝质感
        var ndl = clamp(0.55 - 0.38 * (dxD / discR) - 0.42 * (dyD / discR), 0.0, 1.0);
        var brushed = 0.94 + 0.06 * Math.sin(distD * (1.8 / pxScale));
        var fr = (0.045 + 0.095 * ndl) * brushed;
        var fg = (0.050 + 0.102 * ndl) * brushed;
        var fb = (0.064 + 0.118 * ndl) * brushed;

        // 精细 24 格圆周刻度（合焦 1.15m 时极其锐利）
        if (rn > 0.46 && rn < 0.68) {
          var angD = Math.atan2(dyD, dxD);
          if (angD < 0) angD += 2.0 * Math.PI;
          var tickStep = (2.0 * Math.PI) / 24.0;
          var tickDistAng = Math.abs(angD - Math.round(angD / tickStep) * tickStep);
          var tickDistPx = tickDistAng * distD;
          var tickCov = 1.0 - smoothstep(0.35, 1.15 * pxScale, tickDistPx);
          if (tickCov > 0.0) {
            fr += (0.68 - fr) * tickCov * 0.8;
            fg += (0.72 - fg) * tickCov * 0.8;
            fb += (0.78 - fb) * tickCov * 0.8;
          }
        }

        // 内圈银白细环 + 中心精致准星
        var dInnerRing = Math.abs(distD - 0.44 * discR);
        var innerRingCov = 1.0 - smoothstep(0.4, 1.25 * pxScale, dInnerRing);
        if (innerRingCov > 0.0) {
          fr += (0.78 - fr) * innerRingCov;
          fg += (0.80 - fg) * innerRingCov;
          fb += (0.86 - fb) * innerRingCov;
        }
        if (distD < 0.22 * discR) {
          var dCrossD = Math.min(Math.abs(dxD), Math.abs(dyD));
          var crossD = 1.0 - smoothstep(0.35, 1.0 * pxScale, dCrossD);
          if (crossD > 0.0) {
            fr += (0.85 - fr) * crossD * 0.75;
            fg += (0.72 - fg) * crossD * 0.75;
            fb += (0.45 - fb) * crossD * 0.75;
          }
        }

        // 暖金微光发光环（r = 0.80 * discR，高亮度激发焦前散景金环效果）
        var dGlowRing = Math.abs(distD - 0.80 * discR);
        var glowBand = Math.exp(-(dGlowRing * dGlowRing) / (2.0 * (2.6 * pxScale) * (2.6 * pxScale)));
        fr += 4.2 * glowBand;
        fg += 2.4 * glowBand;
        fb += 0.52 * glowBand;

        // 外倒角亮边轮廓
        var dRim = Math.abs(distD - (discR - 1.6 * pxScale));
        var rimCov = 1.0 - smoothstep(0.35, 1.8 * pxScale, dRim);
        if (rimCov > 0.0) {
          fr += 1.35 * rimCov;
          fg += 1.10 * rimCov;
          fb += 0.75 * rimCov;
        }

        idx = rowOff2 + x;
        occZBuf[occOff2 + idx] = zFG;
        occABuf[occOff2 + idx] = alphaD;
        if (x < fgMinX) fgMinX = x;
        if (x > fgMaxX) fgMaxX = x;
        if (y < fgMinY) fgMinY = y;
        if (y > fgMaxY) fgMaxY = y;

        fgXs[fgCount] = x;
        fgYs[fgCount] = y;
        fgZs[fgCount] = zFG;
        o3 = fgCount * 3;
        fgRgb[o3] = fr * alphaD;
        fgRgb[o3 + 1] = fg * alphaD;
        fgRgb[o3 + 2] = fb * alphaD;
        fgCount++;
      }
    }

    // 2B) 光栅化右下角倾斜金属细杆（柱面镜面高光条 + 清晰轮廓）
    for (y = rY0; y <= rY1; y++) {
      var dyR = (y + 0.5) - rodAy;
      var rowOffR = y * w;
      for (x = rX0; x <= rX1; x++) {
        var dxR = (x + 0.5) - rodAx;
        var along = dxR * rodUx + dyR * rodUy;
        var perp = dxR * rodNx + dyR * rodNy;

        // 胶囊体距离场（两端圆角收头）
        var clampedAlong = clamp(along, 0.0, rodLen);
        var qxR = dxR - clampedAlong * rodUx;
        var qyR = dyR - clampedAlong * rodUy;
        var distR = Math.sqrt(qxR * qxR + qyR * qyR);
        var sdR = distR - rodHalfW;
        if (sdR > 1.5) continue;

        var alphaR = 1.0 - smoothstep(-0.6, 0.7, sdR);
        if (alphaR <= ALPHA_EPS) continue;

        // 圆柱横向坐标 s ∈ [-1, 1]：一侧镜面锐利冷白高光条，另一侧暗钢+暖反光
        var s = clamp(perp / rodHalfW, -1.0, 1.0);
        var cyl = Math.sqrt(Math.max(0.0, 1.0 - s * s));
        var spec = Math.exp(-Math.pow((s + 0.34) / 0.16, 2.0));
        var warmEdge = Math.exp(-Math.pow((s - 0.72) / 0.20, 2.0));

        var rr = 0.055 + 0.18 * cyl + 3.6 * spec + 0.55 * warmEdge;
        var rg = 0.062 + 0.20 * cyl + 3.8 * spec + 0.36 * warmEdge;
        var rb = 0.078 + 0.24 * cyl + 4.2 * spec + 0.14 * warmEdge;

        // 避免与圆盘重叠处重复写点（当前几何无重叠，此处仍做保险）
        idx = rowOffR + x;
        if (occABuf[occOff2 + idx] > ALPHA_EPS) continue;

        occZBuf[occOff2 + idx] = zFG;
        occABuf[occOff2 + idx] = alphaR;
        if (x < fgMinX) fgMinX = x;
        if (x > fgMaxX) fgMaxX = x;
        if (y < fgMinY) fgMinY = y;
        if (y > fgMaxY) fgMaxY = y;

        fgXs[fgCount] = x;
        fgYs[fgCount] = y;
        fgZs[fgCount] = zFG;
        o3 = fgCount * 3;
        fgRgb[o3] = rr * alphaR;
        fgRgb[o3 + 1] = rg * alphaR;
        fgRgb[o3 + 2] = rb * alphaR;
        fgCount++;
      }
    }

    buildCoarseTileMask(occABuf, occOff2, w, h, occTileBuf, 2 * TILE_SIZE);
    occLayers[2] = makeOccMeta(w, h, occOff2, zFG, zFG, fgMaxX >= fgMinX, fgMinX, fgMaxX, fgMinY, fgMaxY, tanHH, tanHV);

    physPacks.push(buildSublayersForPhysicalLayer({
      name: 'FG',
      label: '前景遮挡圆盘与金属细杆 (1.15m)',
      w: w,
      h: h,
      occIndex: 2,
      tanHH: tanHH,
      tanHV: tanHV,
      activeCount: fgCount,
      xs: fgXs,
      ys: fgYs,
      zs: fgZs,
      rgb: fgRgb,
      useAdaptive: useAdaptive
    }));

    /* ========================================================================
       合并所有渲染子层的扁平点云缓冲区
       ======================================================================== */
    var totalPts = 0;
    var layers = [];
    for (var k = 0; k < physPacks.length; k++) {
      var pack = physPacks[k];
      for (var si = 0; si < pack.sublayers.length; si++) {
        var sl = pack.sublayers[si];
        layers.push({
          name: sl.name,
          label: sl.label,
          ptOff: totalPts + sl.ptOff,
          nPts: sl.nPts,
          lscale: sl.lscale,
          rayMult: sl.rayMult,
          isBokehDot: sl.isBokehDot,
          occIndex: sl.occIndex
        });
      }
      totalPts += pack.jit.length;
    }

    var ptXyz = new Float32Array(totalPts * 3);
    var ptRgb = new Float32Array(totalPts * 3);
    var ptJitter = new Float32Array(totalPts);
    var cursor = 0;
    for (k = 0; k < physPacks.length; k++) {
      var pk2 = physPacks[k];
      if (pk2.jit.length > 0) {
        ptXyz.set(pk2.xyz, cursor * 3);
        ptRgb.set(pk2.rgb, cursor * 3);
        ptJitter.set(pk2.jit, cursor);
        cursor += pk2.jit.length;
      }
    }

    return {
      id: PROCEDURAL_ID,
      name: '程序化 3 层光学测试标板',
      tag: '测试标板',
      isProcedural: true,
      projection: 'rectilinear',
      fovHDeg: fovHDeg,
      focalMm: focalMm,
      sensorW: sensorW,
      sensorH: sensorH,
      overscan: overscan,
      presets: clonePresets(PROCEDURAL_PRESETS),
      nLayers: layers.length,
      layers: layers,
      nOccLayers: nOccLayers,
      occLayers: occLayers,
      ptCount: totalPts,
      ptXyz: ptXyz,
      ptRgb: ptRgb,
      ptJitter: ptJitter,
      occZBuf: occZBuf,
      occABuf: occABuf,
      occTileBuf: occTileBuf
    };
  }

  /* --------------------------------------------------------------------------
     2. LSS1 二进制 Web 场景包解码器：decodeLSS(arrayBuffer, onProgress)
     -------------------------------------------------------------------------- */
  async function gunzipBytes(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      var ds = new DecompressionStream('gzip');
      var stream = new Blob([bytes]).stream().pipeThrough(ds);
      var ab = await new Response(stream).arrayBuffer();
      return new Uint8Array(ab);
    }
    if (typeof require === 'function') {
      var zlib = require('zlib');
      var out = zlib.gunzipSync(bytes);
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }
    throw new Error('decodeLSS: 当前运行环境不支持 DecompressionStream("gzip")');
  }

  async function decodeColorBytesToRGBA(bytes, mime, expectedW, expectedH) {
    var m = (mime || 'image/webp').toLowerCase();
    // 便于无 DOM 环境单测：支持原始 RGBA8 块
    if (m === 'raw/rgba8' || m === 'application/octet-stream') {
      if (bytes.byteLength !== expectedW * expectedH * 4) {
        throw new Error('decodeLSS: raw/rgba8 尺寸不匹配');
      }
      return bytes;
    }

    var blob = new Blob([bytes], { type: mime || 'image/webp' });
    var bmp = null;
    var img = null;
    var objUrl = null;

    try {
      if (typeof createImageBitmap === 'function') {
        try {
          // 禁用色彩空间转换，严格保留打包时编码的线性幂次数值
          bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none' });
        } catch (e) {
          bmp = await createImageBitmap(blob);
        }
      } else if (typeof Image !== 'undefined' && typeof URL !== 'undefined') {
        objUrl = URL.createObjectURL(blob);
        img = await new Promise(function (resolve, reject) {
          var el = new Image();
          el.onload = function () { resolve(el); };
          el.onerror = function () { reject(new Error('decodeLSS: 图片解码失败 (' + mime + ')')); };
          el.src = objUrl;
        });
      } else {
        throw new Error('decodeLSS: 当前环境缺少 createImageBitmap / Canvas 图像解码能力');
      }

      var src = bmp || img;
      var w = expectedW || src.width;
      var h = expectedH || src.height;
      var canvas;
      if (typeof OffscreenCanvas !== 'undefined') {
        canvas = new OffscreenCanvas(w, h);
      } else if (typeof document !== 'undefined') {
        canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
      } else {
        throw new Error('decodeLSS: 当前环境缺少 OffscreenCanvas 与 document.createElement("canvas")');
      }

      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('decodeLSS: 无法获取 2D Canvas 上下文');
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(src, 0, 0, w, h);
      var imgData = ctx.getImageData(0, 0, w, h);
      return imgData.data;
    } finally {
      if (bmp && typeof bmp.close === 'function') bmp.close();
      if (objUrl && typeof URL !== 'undefined') URL.revokeObjectURL(objUrl);
    }
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
    }
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(s));
  }

  function bytesToUint16LE(bytes, count) {
    var needBytes = count * 2;
    if (bytes.byteLength < needBytes) {
      throw new Error('decodeLSS: 深度数据长度不足，期望 ' + needBytes + ' 字节，实际 ' + bytes.byteLength);
    }
    if ((bytes.byteOffset & 1) === 0) {
      return new Uint16Array(bytes.buffer, bytes.byteOffset, count);
    }
    var copy = new Uint8Array(needBytes);
    copy.set(bytes.subarray(0, needBytes));
    return new Uint16Array(copy.buffer);
  }

  async function decodeLSS(arrayBuffer, onProgress, progressBase) {
    var u8;
    if (arrayBuffer instanceof ArrayBuffer) {
      u8 = new Uint8Array(arrayBuffer);
    } else if (ArrayBuffer.isView(arrayBuffer)) {
      u8 = new Uint8Array(arrayBuffer.buffer, arrayBuffer.byteOffset, arrayBuffer.byteLength);
    } else {
      throw new Error('decodeLSS: 参数必须为 ArrayBuffer 或 TypedArray');
    }

    if (u8.byteLength < 12) {
      throw new Error('decodeLSS: 文件长度过短 (' + u8.byteLength + ' bytes)');
    }
    // 校验魔数 'LSS1' (0x4C, 0x53, 0x53, 0x31)
    if (u8[0] !== 0x4C || u8[1] !== 0x53 || u8[2] !== 0x53 || u8[3] !== 0x31) {
      throw new Error('decodeLSS: 无效的场景包魔数（期望 LSS1）');
    }

    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var metaLen = dv.getUint32(4, true);
    if (metaLen <= 0 || 8 + metaLen > u8.byteLength) {
      throw new Error('decodeLSS: 无效的 metaLen (' + metaLen + ')');
    }

    var metaText = decodeUtf8(u8.subarray(8, 8 + metaLen));
    var meta = JSON.parse(metaText);
    if (!meta || !Array.isArray(meta.layers) || meta.layers.length === 0) {
      throw new Error('decodeLSS: 场景包缺少有效的 layers 定义');
    }

    var dataBase = (typeof meta.data_offset === 'number') ? meta.data_offset : (8 + metaLen);
    var sensorW = (typeof meta.sensor_w_mm === 'number' && meta.sensor_w_mm > 0) ? meta.sensor_w_mm : 36.0;
    var sensorH = (typeof meta.sensor_h_mm === 'number' && meta.sensor_h_mm > 0) ? meta.sensor_h_mm : 24.0;
    var overscan = (typeof meta.overscan === 'number' && meta.overscan > 0) ? clamp(meta.overscan, 0.2, 4.0) : 1.0;
    var focalMm = (typeof meta.focal_mm === 'number' && meta.focal_mm > 0) ? meta.focal_mm : 0.0;

    var tanHBase;
    if (typeof meta.fov_h_deg === 'number' && meta.fov_h_deg > 0) {
      tanHBase = Math.tan(meta.fov_h_deg * Math.PI / 360.0);
      if (focalMm <= 0) focalMm = (0.5 * sensorW) / tanHBase;
    } else if (focalMm > 0) {
      tanHBase = (0.5 * sensorW) / focalMm;
    } else {
      focalMm = 50.0;
      tanHBase = (0.5 * sensorW) / focalMm;
    }

    var tanHH;
    if (typeof meta.fov_h_deg_eff === 'number' && meta.fov_h_deg_eff > 0) {
      tanHH = Math.tan(meta.fov_h_deg_eff * Math.PI / 360.0);
    } else {
      tanHH = tanHBase * overscan;
    }
    tanHH = clamp(tanHH, MIN_TAN_HH, MAX_TAN_HH);
    var fovHDegEff = 2.0 * Math.atan(tanHH) * 180.0 / Math.PI;

    var pBase = (typeof progressBase === 'number') ? progressBase : 0.0;
    var pSpan = 1.0 - pBase;

    var rawLayers = meta.layers;
    var nOccLayers = rawLayers.length;
    var totalOccPixels = 0;
    var li;
    for (li = 0; li < nOccLayers; li++) {
      totalOccPixels += Math.max(0, (rawLayers[li].w | 0) * (rawLayers[li].h | 0));
    }

    var occZBuf = new Float32Array(Math.max(1, totalOccPixels));
    var occABuf = new Float32Array(Math.max(1, totalOccPixels));
    var occTileBuf = new Float32Array(nOccLayers * TILE_SIZE);
    occZBuf.fill(DEPTH_INVALID);

    var occLayers = new Array(nOccLayers);
    var physPacks = [];
    var occCursor = 0;

    for (li = 0; li < nOccLayers; li++) {
      var L = rawLayers[li];
      var w = L.w | 0;
      var h = L.h | 0;
      var nPix = w * h;
      var lName = String(L.name || ('L' + li));
      var lLabel = String(L.label || lName);

      emitProgress(
        onProgress,
        'decode',
        pBase + pSpan * (li / nOccLayers),
        li,
        nOccLayers,
        '解码图层 ' + (li + 1) + '/' + nOccLayers + ' (' + lLabel + ')'
      );

      var colorStart = dataBase + (L.color_offset | 0);
      var colorEnd = colorStart + (L.color_len | 0);
      var depthStart = dataBase + (L.depth_offset | 0);
      var depthEnd = depthStart + (L.depth_len | 0);
      if (colorEnd > u8.byteLength || depthEnd > u8.byteLength) {
        throw new Error('decodeLSS: 图层 ' + lName + ' 数据偏移越界');
      }

      var colorBytes = u8.subarray(colorStart, colorEnd);
      var depthBytes = u8.subarray(depthStart, depthEnd);
      var depthEnc = String(L.depth_encoding || 'u16_invz_gz').toLowerCase();

      // 并行解码 Color 图像与 Depth 压缩块
      var depthPromise;
      if (depthEnc === 'u16_invz_gz' || depthEnc === 'f32_gz') {
        depthPromise = gunzipBytes(depthBytes);
      } else {
        depthPromise = Promise.resolve(depthBytes);
      }
      var decodedPair = await Promise.all([
        decodeColorBytesToRGBA(colorBytes, L.color_mime || 'image/webp', w, h),
        depthPromise
      ]);
      var rgba = decodedPair[0];
      var depthRaw = decodedPair[1];

      // 预构建 256 项 gamma -> linear LUT
      var rgbScale = (typeof L.rgb_scale === 'number' && L.rgb_scale > 0) ? L.rgb_scale : 1.0;
      var rgbGamma = (typeof L.rgb_gamma === 'number' && L.rgb_gamma > 0) ? L.rgb_gamma : 2.2;
      var gammaLut = new Float32Array(256);
      for (var c = 0; c < 256; c++) {
        gammaLut[c] = Math.pow(c / 255.0, rgbGamma) * rgbScale;
      }

      var isF32Depth = (depthEnc === 'f32_gz' || depthEnc === 'f32');
      var u16Depth = isF32Depth ? null : bytesToUint16LE(depthRaw, nPix);
      var f32Depth = null;
      if (isF32Depth) {
        if ((depthRaw.byteOffset & 3) === 0) {
          f32Depth = new Float32Array(depthRaw.buffer, depthRaw.byteOffset, nPix);
        } else {
          var tmpF = new Uint8Array(nPix * 4);
          tmpF.set(depthRaw.subarray(0, nPix * 4));
          f32Depth = new Float32Array(tmpF.buffer);
        }
      }

      var invZMin = (typeof L.inv_z_min === 'number') ? L.inv_z_min : 0.0;
      var invZMax = (typeof L.inv_z_max === 'number') ? L.inv_z_max : invZMin;
      var invZSpan = (invZMax - invZMin) / 65534.0;
      var premulInput = Boolean(L.premultiplied);

      // 第一遍：填充 occZBuf / occABuf，统计有效包围盒、深度范围与有效点数量
      var zMin = Infinity;
      var zMax = -Infinity;
      var xMin = w, xMax = -1, yMin = h, yMax = -1;
      var activeCount = 0;
      var i, px, py;

      for (i = 0; i < nPix; i++) {
        var aByte = rgba[i * 4 + 3];
        var a = aByte * (1.0 / 255.0);
        var zVal = DEPTH_INVALID;
        var validZ = false;

        if (a > ALPHA_EPS) {
          if (isF32Depth) {
            var zf = f32Depth[i];
            if (Number.isFinite(zf) && zf < -1e-3 && Math.abs(zf) < DEPTH_ABS_LIMIT) {
              zVal = zf;
              validZ = true;
            }
          } else {
            var q = u16Depth[i];
            if (q > 0) {
              var invZ = invZMin + (q - 1) * invZSpan;
              if (invZ > 1e-12 && Number.isFinite(invZ)) {
                var zm = -1.0 / invZ;
                if (Number.isFinite(zm) && zm < -1e-3 && Math.abs(zm) < DEPTH_ABS_LIMIT) {
                  zVal = zm;
                  validZ = true;
                }
              }
            }
          }
        }

        if (validZ) {
          occZBuf[occCursor + i] = zVal;
          occABuf[occCursor + i] = a;
          if (zVal < zMin) zMin = zVal;
          if (zVal > zMax) zMax = zVal;
          px = i % w;
          py = (i - px) / w;
          if (px < xMin) xMin = px;
          if (px > xMax) xMax = px;
          if (py < yMin) yMin = py;
          if (py > yMax) yMax = py;

          var o4 = i * 4;
          if (rgba[o4] > 0 || rgba[o4 + 1] > 0 || rgba[o4 + 2] > 0) {
            activeCount++;
          }
        } else {
          occZBuf[occCursor + i] = DEPTH_INVALID;
          occABuf[occCursor + i] = 0.0;
        }
      }

      // 第二遍：提取有效发光点云（straight RGB × alpha -> 发射能量）
      var xs = new Int32Array(activeCount);
      var ys = new Int32Array(activeCount);
      var zs = new Float32Array(activeCount);
      var rgbArr = new Float32Array(activeCount * 3);
      var ptIdx = 0;

      for (i = 0; i < nPix; i++) {
        var aOcc = occABuf[occCursor + i];
        if (aOcc <= ALPHA_EPS) continue;
        var o4b = i * 4;
        var rb = rgba[o4b];
        var gb = rgba[o4b + 1];
        var bb = rgba[o4b + 2];
        if (rb === 0 && gb === 0 && bb === 0) continue;

        var multA = premulInput ? 1.0 : aOcc;
        var rLin = gammaLut[rb] * multA;
        var gLin = gammaLut[gb] * multA;
        var bLin = gammaLut[bb] * multA;
        if (rLin <= 1e-7 && gLin <= 1e-7 && bLin <= 1e-7) continue;

        px = i % w;
        py = (i - px) / w;
        xs[ptIdx] = px;
        ys[ptIdx] = py;
        zs[ptIdx] = occZBuf[occCursor + i];
        var p3 = ptIdx * 3;
        rgbArr[p3] = rLin;
        rgbArr[p3 + 1] = gLin;
        rgbArr[p3 + 2] = bLin;
        ptIdx++;
      }

      // 兜底深度范围（若图层无有效像素则回退 meta 中的 z_min_mm / z_max_mm）
      var hasValid = (xMax >= xMin);
      if (!hasValid) {
        zMin = (typeof L.z_min_mm === 'number') ? L.z_min_mm : -2000.0;
        zMax = (typeof L.z_max_mm === 'number') ? L.z_max_mm : -1000.0;
      }

      var tanHV = tanHH * (h / Math.max(w, 1));
      buildCoarseTileMask(occABuf, occCursor, w, h, occTileBuf, li * TILE_SIZE);
      occLayers[li] = makeOccMeta(w, h, occCursor, zMin, zMax, hasValid, xMin, xMax, yMin, yMax, tanHH, tanHV);

      physPacks.push(buildSublayersForPhysicalLayer({
        name: lName,
        label: lLabel,
        w: w,
        h: h,
        occIndex: li,
        tanHH: tanHH,
        tanHV: tanHV,
        activeCount: ptIdx,
        xs: xs,
        ys: ys,
        zs: zs,
        rgb: rgbArr,
        useAdaptive: true
      }));

      occCursor += nPix;
    }

    // 合并所有物理层拆分出的子层点云
    var totalPts = 0;
    var layers = [];
    for (li = 0; li < physPacks.length; li++) {
      var pk = physPacks[li];
      for (var si = 0; si < pk.sublayers.length; si++) {
        var sl = pk.sublayers[si];
        layers.push({
          name: sl.name,
          label: sl.label,
          ptOff: totalPts + sl.ptOff,
          nPts: sl.nPts,
          lscale: sl.lscale,
          rayMult: sl.rayMult,
          isBokehDot: sl.isBokehDot,
          occIndex: sl.occIndex
        });
      }
      totalPts += pk.jit.length;
    }

    var ptXyz = new Float32Array(totalPts * 3);
    var ptRgb = new Float32Array(totalPts * 3);
    var ptJitter = new Float32Array(totalPts);
    var cursor = 0;
    for (li = 0; li < physPacks.length; li++) {
      var pk3 = physPacks[li];
      if (pk3.jit.length > 0) {
        ptXyz.set(pk3.xyz, cursor * 3);
        ptRgb.set(pk3.rgb, cursor * 3);
        ptJitter.set(pk3.jit, cursor);
        cursor += pk3.jit.length;
      }
    }

    emitProgress(onProgress, 'ready', 1.0, nOccLayers, nOccLayers, '场景就绪');

    return {
      id: String(meta.id || 'custom-lss'),
      name: String(meta.name || meta.id || 'LSS 场景'),
      tag: String(meta.tag || meta.id || 'LSS'),
      isProcedural: false,
      supportsBokeh: !!(meta.supports_bokeh || String(meta.id || '') === 'bust_remaster_web'),
      projection: 'rectilinear',
      fovHDeg: fovHDegEff,
      focalMm: focalMm,
      sensorW: sensorW,
      sensorH: sensorH,
      overscan: overscan,
      presets: clonePresets(meta.presets),
      nLayers: layers.length,
      layers: layers,
      nOccLayers: nOccLayers,
      occLayers: occLayers,
      ptCount: totalPts,
      ptXyz: ptXyz,
      ptRgb: ptRgb,
      ptJitter: ptJitter,
      occZBuf: occZBuf,
      occABuf: occABuf,
      occTileBuf: occTileBuf
    };
  }

  async function loadSceneByUrl(url, onProgress) {
    if (typeof fetch !== 'function') {
      throw new Error('loadSceneByUrl: 当前运行环境缺少 fetch API');
    }
    emitProgress(onProgress, 'download', 0.0, 0, 0, '正在连接场景包...');
    var res = await fetch(url);
    if (!res.ok) {
      throw new Error('loadSceneByUrl: 下载失败 (HTTP ' + res.status + '): ' + url);
    }

    var totalBytes = parseInt(res.headers && res.headers.get('content-length') || '0', 10) || 0;
    var u8;

    if (res.body && typeof res.body.getReader === 'function' && typeof onProgress === 'function') {
      var reader = res.body.getReader();
      var chunks = [];
      var loaded = 0;
      while (true) {
        var step = await reader.read();
        if (step.done) break;
        var val = step.value;
        chunks.push(val);
        loaded += val.byteLength;
        var dlFrac = totalBytes > 0 ? Math.min(1.0, loaded / totalBytes) : 0.5;
        emitProgress(
          onProgress,
          'download',
          dlFrac * 0.72,
          loaded,
          totalBytes,
          totalBytes > 0
            ? ('下载场景 ' + Math.round(dlFrac * 100) + '% (' + (loaded / 1048576).toFixed(1) + '/' + (totalBytes / 1048576).toFixed(1) + ' MB)')
            : ('下载场景 ' + (loaded / 1048576).toFixed(1) + ' MB')
        );
      }
      u8 = new Uint8Array(loaded);
      var pos = 0;
      for (var i = 0; i < chunks.length; i++) {
        u8.set(chunks[i], pos);
        pos += chunks[i].byteLength;
      }
    } else {
      var buf = await res.arrayBuffer();
      u8 = new Uint8Array(buf);
      emitProgress(onProgress, 'download', 0.72, u8.byteLength, u8.byteLength, '下载完成，开始解码...');
    }

    return decodeLSS(u8, onProgress, 0.72);
  }

  /* --------------------------------------------------------------------------
     视场自适应缩放：adaptSceneForFov(rawScene, targetTanHH) & adaptForLens(rawScene, lensPack)
     等比例缩放物方 XY 与遮挡层切空间参数，完全保持深度 Z（对焦距离与景深真实不变），
     并零拷贝复用 ptRgb / occZBuf / occABuf / occTileBuf！
     -------------------------------------------------------------------------- */
  function adaptSceneForFov(rawScene, targetTanHH) {
    if (!rawScene || !Number.isFinite(targetTanHH) || targetTanHH <= 0) {
      return rawScene;
    }
    var clampedTarget = clamp(targetTanHH, MIN_TAN_HH, MAX_TAN_HH);
    var rawTanHH = Math.tan(rawScene.fovHDeg * Math.PI / 360.0);
    if (!Number.isFinite(rawTanHH) || rawTanHH <= 1e-9) {
      return rawScene;
    }

    var scale = clampedTarget / rawTanHH;
    if (Math.abs(scale - 1.0) < 1e-6) {
      return rawScene;
    }

    var ptCount = rawScene.ptCount | 0;
    var srcXyz = rawScene.ptXyz;
    var srcJit = rawScene.ptJitter;
    var dstXyz = new Float32Array(ptCount * 3);
    var dstJit = new Float32Array(ptCount);

    for (var i = 0; i < ptCount; i++) {
      var o3 = i * 3;
      dstXyz[o3] = srcXyz[o3] * scale;
      dstXyz[o3 + 1] = srcXyz[o3 + 1] * scale;
      dstXyz[o3 + 2] = srcXyz[o3 + 2]; // 深度 Z 绝对不变
      dstJit[i] = srcJit[i] * scale;   // jit === 0 的散景光斑仍保持 0
    }

    var invScale = 1.0 / scale;
    var srcOcc = rawScene.occLayers;
    var dstOcc = new Array(srcOcc.length);
    for (var oc = 0; oc < srcOcc.length; oc++) {
      var L = srcOcc[oc];
      dstOcc[oc] = {
        hasMap: L.hasMap,
        w: L.w,
        h: L.h,
        off: L.off,
        zMin: L.zMin,
        zMax: L.zMax,
        invAovH: L.invAovH * invScale,
        invAovV: L.invAovV * invScale,
        txMin: L.txMin * scale,
        txMax: L.txMax * scale,
        tyMin: L.tyMin * scale,
        tyMax: L.tyMax * scale
      };
    }

    var dstLayers = new Array(rawScene.layers.length);
    for (var li = 0; li < rawScene.layers.length; li++) {
      dstLayers[li] = Object.assign({}, rawScene.layers[li]);
    }

    var sensorW = rawScene.sensorW || 36.0;
    var overscan = rawScene.overscan || 1.0;
    var newFovHDeg = 2.0 * Math.atan(clampedTarget) * 180.0 / Math.PI;
    var newFocalMm = (0.5 * sensorW) / (clampedTarget / overscan);

    return {
      id: rawScene.id,
      name: rawScene.name,
      tag: rawScene.tag,
      isProcedural: rawScene.isProcedural,
      supportsBokeh: !!rawScene.supportsBokeh,
      projection: rawScene.projection,
      fovHDeg: newFovHDeg,
      focalMm: newFocalMm,
      sensorW: rawScene.sensorW,
      sensorH: rawScene.sensorH,
      overscan: rawScene.overscan,
      presets: clonePresets(rawScene.presets),
      nLayers: dstLayers.length,
      layers: dstLayers,
      nOccLayers: dstOcc.length,
      occLayers: dstOcc,
      ptCount: ptCount,
      ptXyz: dstXyz,
      ptRgb: rawScene.ptRgb,
      ptJitter: dstJit,
      occZBuf: rawScene.occZBuf,
      occABuf: rawScene.occABuf,
      occTileBuf: rawScene.occTileBuf
    };
  }

  function adaptForLens(rawScene, lensPack) {
    if (!rawScene || lensPack == null) return rawScene;
    if (typeof lensPack === 'number') {
      return adaptSceneForFov(rawScene, lensPack);
    }
    var overscan = rawScene.overscan || 1.15;
    var sensorW = (typeof lensPack.sensorW === 'number' && lensPack.sensorW > 0)
      ? lensPack.sensorW
      : (rawScene.sensorW || 36.0);

    var targetTanHH = 0;
    if (typeof lensPack.tanHH === 'number' && lensPack.tanHH > 0) {
      targetTanHH = lensPack.tanHH;
    } else if (typeof lensPack.fovHDegEff === 'number' && lensPack.fovHDegEff > 0) {
      targetTanHH = Math.tan(lensPack.fovHDegEff * Math.PI / 360.0);
    } else if (typeof lensPack.fovHDeg === 'number' && lensPack.fovHDeg > 0) {
      targetTanHH = Math.tan(lensPack.fovHDeg * Math.PI / 360.0) * overscan;
    } else {
      var efl = Number(lensPack.efl || lensPack.focalMm || lensPack.focal || 0);
      if (Number.isFinite(efl) && Math.abs(efl) > 1e-3) {
        targetTanHH = (0.5 * sensorW / Math.abs(efl)) * overscan;
      } else if (typeof lensPack.halfFovDeg === 'number' && lensPack.halfFovDeg > 0) {
        targetTanHH = Math.tan(lensPack.halfFovDeg * Math.PI / 180.0) * overscan;
      }
    }

    if (!(targetTanHH > 0)) return rawScene;
    return adaptSceneForFov(rawScene, targetTanHH);
  }

  /* --------------------------------------------------------------------------
     2.5 背景 9×9 远景散景光斑阵列（1:1 复刻 LensShot studio_engine.py）：
       - 桌面地平线穿帮自动裁剪（detectBokehTyHorizon）
       - 长焦 CoC 面积自动补能（computeBokehCompensation）
       - occIndex = -1（在所有物理遮挡层之后，z = -13500 mm，受全前景 2.5D 遮挡）
     -------------------------------------------------------------------------- */
  function computeBokehCompensation(efl, fnoEff, focusMm, detW, detH, bokehGain, bokehZMm) {
    var fAbs = Math.max(1.0, Math.abs(Number(efl) || 50.0));
    var fno = Math.max(0.5, Number(fnoEff) || 2.0);
    var dW = Math.max(1.0, Number(detW) || 36.0);
    var dH = Math.max(1.0, Number(detH) || 24.0);
    var bz = Math.max(500.0, Number(bokehZMm) || 13500.0);
    var invF = (!Number.isFinite(focusMm) || focusMm <= 0 || focusMm >= 5e5) ? 0.0 : (1.0 / Math.max(focusMm, 50.0));
    var invB = 1.0 / bz;
    var cocD = (fAbs * fAbs / fno) * Math.abs(invF - invB);
    var fArea = (0.785398163 * cocD * cocD) / (dW * dH);
    var fAreaRef = 0.000731; // 基准：50mm F/1.26 对焦 1900mm @ 36×24 全画幅
    var areaRatio = fArea / fAreaRef;
    var autoMult, rayMult;
    if (areaRatio > 1.0) {
      autoMult = Math.min(65.0, Math.pow(areaRatio, 0.88));
      rayMult = Math.min(6.0, Math.max(1.0, Math.sqrt(areaRatio)));
    } else {
      autoMult = Math.max(0.30, Math.pow(areaRatio, 0.55));
      rayMult = 1.0;
    }
    var userG = Math.max(0.05, Math.min(10.0, (bokehGain == null || !Number.isFinite(bokehGain)) ? 1.0 : Number(bokehGain)));
    return {
      energyMult: Math.max(0.03, Math.min(250.0, autoMult * userG)),
      rayMult: rayMult
    };
  }

  function detectBokehTyHorizon(scene) {
    if (!scene || !scene.occLayers || !scene.occLayers.length || !scene.occABuf) return null;
    var L0 = scene.occLayers[0];
    if (!L0 || !L0.hasMap || L0.w < 32 || L0.h < 32) return null;
    var W = L0.w, H = L0.h, off = L0.off, aBuf = scene.occABuf;
    var yH = H;
    var nSample = Math.ceil(W / 4);
    while (yH > 0) {
      var rowOff = off + (yH - 1) * W;
      var solid = 0;
      for (var x = 0; x < W; x += 4) {
        if (aBuf[rowOff + x] > 0.25) solid++;
      }
      if (solid / nSample >= 0.88) yH--;
      else break;
    }
    if (!(yH > 0.45 * H && yH < H)) return null;
    var vH = (yH + 0.5) / H;
    var invAovV = L0.invAovV;
    if (invAovV < 0) {
      var tanHV = -0.5 / invAovV;
      return -tanHV + vH * (2.0 * tanHV);
    }
    var aovV = 1.0 / Math.max(1e-6, invAovV);
    return Math.tan(-0.5 * aovV + vH * aovV);
  }

  function updateBokehLayerGain(scene, lensPack, opts) {
    if (!scene || !scene.hasBokehLayer || !scene.layers || !scene.layers.length) return;
    var L = scene.layers[0];
    if (!L || !L.isBokehDot || L.occIndex !== -1) return;
    opts = opts || {};
    var efl = (lensPack && Math.abs(lensPack.efl)) || scene.focalMm || 50.0;
    var wfno = (lensPack && lensPack.wfno) || 2.0;
    var focusMm = (lensPack && lensPack.focusMm != null) ? lensPack.focusMm : 1900.0;
    var detW = (lensPack && lensPack.detW) || scene.sensorW || 36.0;
    var detH = (lensPack && lensPack.detH) || scene.sensorH || 24.0;
    var comp = computeBokehCompensation(efl, wfno, focusMm, detW, detH, opts.bokehGain != null ? opts.bokehGain : 1.0, 13500.0);
    var baseScale = (typeof L._baseBokehScale === 'number') ? L._baseBokehScale : 0.25;
    L.lscale = baseScale * comp.energyMult;
    L.rayMult = Math.max(1024, Math.min(8192, Math.round(2048 * comp.rayMult)));
  }

  function withBackgroundBokeh(scene, lensPack, opts) {
    opts = opts || {};
    if (!scene || !scene.supportsBokeh || opts.showBokehGrid === false) {
      return scene;
    }
    var detW = (lensPack && lensPack.detW) || scene.sensorW || 36.0;
    var detH = (lensPack && lensPack.detH) || scene.sensorH || 24.0;
    var efl = (lensPack && Math.abs(lensPack.efl)) || scene.focalMm || 50.0;
    var lensAovDeg = 2.0 * Math.atan((0.5 * detW) / Math.max(1.0, efl)) * 180.0 / Math.PI;
    var bokehAov = Math.min(115.0, Math.max(4.0, lensAovDeg));
    var xAng = 0.5 * 0.92 * bokehAov;
    var yAng = 0.5 * 0.92 * bokehAov * (detH / detW);
    var tyHor = detectBokehTyHorizon(scene);
    var zMm = -13500.0;

    var bx = [], by = [];
    for (var iy = 0; iy < 9; iy++) {
      var ay = -yAng + (2.0 * yAng * iy) / 8.0;
      var ty = Math.tan(ay * Math.PI / 180.0);
      if (tyHor !== null && ty >= tyHor) continue;
      for (var ix = 0; ix < 9; ix++) {
        var ax = -xAng + (2.0 * xAng * ix) / 8.0;
        var tx = Math.tan(ax * Math.PI / 180.0);
        bx.push(zMm * tx);
        by.push(zMm * ty);
      }
    }
    var nb = bx.length;
    if (nb === 0) return scene;

    var oldN = scene.ptCount;
    var newN = oldN + nb;
    var ptXyz = new Float32Array(newN * 3);
    var ptRgb = new Float32Array(newN * 3);
    var ptJitter = new Float32Array(newN);
    for (var i = 0; i < nb; i++) {
      ptXyz[i * 3 + 0] = bx[i];
      ptXyz[i * 3 + 1] = by[i];
      ptXyz[i * 3 + 2] = zMm;
      ptRgb[i * 3 + 0] = 1.0;
      ptRgb[i * 3 + 1] = 1.0;
      ptRgb[i * 3 + 2] = 1.0;
      ptJitter[i] = 0.0;
    }
    ptXyz.set(scene.ptXyz, nb * 3);
    ptRgb.set(scene.ptRgb, nb * 3);
    ptJitter.set(scene.ptJitter, nb);

    var baseScale = 0.25 * Math.min(1.0, S_REF / 81.0);
    var bokehLayer = {
      name: 'BG_BOKEH_9x9',
      label: '远景 9×9 散景光斑 (13.5m)',
      ptOff: 0,
      nPts: nb,
      lscale: baseScale,
      _baseBokehScale: baseScale,
      rayMult: 2048,
      isBokehDot: true,
      occIndex: -1
    };
    var layers = [bokehLayer];
    for (var li = 0; li < scene.layers.length; li++) {
      var L = Object.assign({}, scene.layers[li]);
      L.ptOff = (L.ptOff | 0) + nb;
      layers.push(L);
    }

    var out = {
      id: scene.id,
      name: scene.name,
      tag: scene.tag,
      isProcedural: scene.isProcedural,
      supportsBokeh: true,
      hasBokehLayer: true,
      projection: scene.projection,
      fovHDeg: scene.fovHDeg,
      focalMm: scene.focalMm,
      sensorW: scene.sensorW,
      sensorH: scene.sensorH,
      overscan: scene.overscan,
      presets: clonePresets(scene.presets),
      nLayers: layers.length,
      layers: layers,
      nOccLayers: scene.nOccLayers,
      occLayers: scene.occLayers,
      ptCount: newN,
      ptXyz: ptXyz,
      ptRgb: ptRgb,
      ptJitter: ptJitter,
      occZBuf: scene.occZBuf,
      occABuf: scene.occABuf,
      occTileBuf: scene.occTileBuf
    };
    updateBokehLayerGain(out, lensPack, opts);
    return out;
  }

  /* --------------------------------------------------------------------------
     辅助：点击对焦深度探测 probeDepthAtUV(scene, u, v, opts)
     从最近前景遮挡层向远背景逐层查询，返回首个有效不透明层深度
     -------------------------------------------------------------------------- */
  function probeDepthAtUV(scene, u, v, opts) {
    if (!scene || !scene.occLayers || scene.occLayers.length === 0) return null;
    opts = opts || {};
    var overscan = opts.inLayerUV ? 1.0 : (scene.overscan || 1.0);
    var uLay = 0.5 + (u - 0.5) / overscan;
    var vLay = 0.5 + (v - 0.5) / overscan;
    if (uLay < 0 || uLay > 1 || vLay < 0 || vLay > 1) return null;

    var alphaThresh = (typeof opts.alphaThresh === 'number') ? opts.alphaThresh : 0.15;
    for (var oc = scene.occLayers.length - 1; oc >= 0; oc--) {
      var L = scene.occLayers[oc];
      if (!L.hasMap || L.w <= 0 || L.h <= 0) continue;
      var ix = clamp(Math.floor(uLay * L.w), 0, L.w - 1);
      var iy = clamp(Math.floor(vLay * L.h), 0, L.h - 1);
      var p = L.off + iy * L.w + ix;
      var a = scene.occABuf[p];
      var z = scene.occZBuf[p];
      if (a >= alphaThresh && Number.isFinite(z) && z < -1e-3 && Math.abs(z) < DEPTH_ABS_LIMIT) {
        return {
          focusMm: -z,
          zMm: z,
          occIndex: oc,
          alpha: a
        };
      }
    }
    return null;
  }

  /* --------------------------------------------------------------------------
     3. 场景清单与缓存管理：listScenes() / getScene(id, onProgress) / clearCache()
     -------------------------------------------------------------------------- */
  function resolveUrl(base, file) {
    if (!file) return null;
    if (/^(?:https?:|data:|blob:|\/|\.\.?\/)/i.test(file)) return file;
    var b = base || '';
    if (b && b.charAt(b.length - 1) !== '/') b += '/';
    return b + file;
  }

  function listScenes() {
    var result = [{
      id: PROCEDURAL_ID,
      name: '程序化 3 层光学测试标板 (内置 0 MB)',
      tag: '测试标板',
      isProcedural: true,
      file: null,
      url: null,
      sizeKb: 0,
      presets: clonePresets(PROCEDURAL_PRESETS),
      cached: sceneCache.has(PROCEDURAL_ID)
    }];

    var idxObj = getGlobalIndex();
    if (idxObj && Array.isArray(idxObj.scenes)) {
      var base = typeof idxObj.base === 'string' ? idxObj.base : 'data/scenes/';
      for (var i = 0; i < idxObj.scenes.length; i++) {
        var s = idxObj.scenes[i];
        if (!s || !s.id || s.id === PROCEDURAL_ID) continue;
        result.push({
          id: String(s.id),
          name: String(s.name || s.id),
          tag: String(s.tag || s.id),
          isProcedural: false,
          file: s.file || null,
          url: resolveUrl(base, s.file),
          sizeKb: Number.isFinite(s.sizeKb) ? Number(s.sizeKb) : 0,
          presets: clonePresets(s.presets),
          cached: sceneCache.has(String(s.id))
        });
      }
    }
    return result;
  }

  function decodeBase64ToBytes(b64) {
    if (typeof atob === 'function') {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      var buf = Buffer.from(b64, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('decodeBase64ToBytes: 缺少 atob / Buffer');
  }

  async function getScene(id, onProgress) {
    var key = id || PROCEDURAL_ID;
    if (sceneCache.has(key)) {
      var cached = sceneCache.get(key);
      emitProgress(onProgress, 'ready', 1.0, 1, 1, '已从缓存加载');
      return cached;
    }

    if (pendingLoads.has(key)) {
      return pendingLoads.get(key);
    }

    var promise = (async function () {
      if (key === PROCEDURAL_ID) {
        emitProgress(onProgress, 'decode', 0.2, 0, 1, '正在生成程序化 3 层标板...');
        var board = buildProceduralBoard();
        sceneCache.set(PROCEDURAL_ID, board);
        emitProgress(onProgress, 'ready', 1.0, 1, 1, '程序化标板已就绪');
        return board;
      }

      var list = listScenes();
      var entry = null;
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === key) {
          entry = list[i];
          break;
        }
      }

      // 兼容单文件版可能内联的 base64 / ArrayBuffer 场景
      var idxObj = getGlobalIndex();
      if (idxObj && idxObj.inline && idxObj.inline[key]) {
        var rawInline = idxObj.inline[key];
        var bytes = (typeof rawInline === 'string') ? decodeBase64ToBytes(rawInline) : rawInline;
        var inlineScene = await decodeLSS(bytes, onProgress, 0.0);
        if (entry) {
          inlineScene.id = entry.id;
          if (!inlineScene.name) inlineScene.name = entry.name;
          if (!inlineScene.tag) inlineScene.tag = entry.tag;
          if (!inlineScene.presets.length && entry.presets.length) inlineScene.presets = clonePresets(entry.presets);
        }
        sceneCache.set(key, inlineScene);
        return inlineScene;
      }

      var url = entry ? entry.url : null;
      if (!url && /^(?:https?:|data:|blob:|\/|\.\.?\/|.*\.lss$)/i.test(key)) {
        url = key;
      }
      if (!url) {
        throw new Error('SHOT_SCENES.getScene: 未找到场景 "' + key + '"');
      }

      var scene = await loadSceneByUrl(url, onProgress);
      if (entry) {
        scene.id = entry.id;
        if (!scene.name) scene.name = entry.name;
        if (!scene.tag) scene.tag = entry.tag;
        if (!scene.presets.length && entry.presets.length) {
          scene.presets = clonePresets(entry.presets);
        }
      }
      sceneCache.set(key, scene);
      return scene;
    })();

    pendingLoads.set(key, promise);
    try {
      return await promise;
    } finally {
      pendingLoads.delete(key);
    }
  }

  function clearCache(id) {
    if (typeof id === 'string' && id) {
      sceneCache.delete(id);
    } else {
      sceneCache.clear();
    }
  }

  return {
    TILE_W: TILE_W,
    TILE_H: TILE_H,
    IMP_TIERS: IMP_TIERS,
    PROCEDURAL_ID: PROCEDURAL_ID,
    buildProceduralBoard: buildProceduralBoard,
    decodeLSS: decodeLSS,
    loadSceneByUrl: loadSceneByUrl,
    adaptSceneForFov: adaptSceneForFov,
    adaptForLens: adaptForLens,
    computeBokehCompensation: computeBokehCompensation,
    detectBokehTyHorizon: detectBokehTyHorizon,
    withBackgroundBokeh: withBackgroundBokeh,
    updateBokehLayerGain: updateBokehLayerGain,
    probeDepthAtUV: probeDepthAtUV,
    listScenes: listScenes,
    getScene: getScene,
    clearCache: clearCache,
    computeImpERef: computeImpERef,
    buildCoarseTileMask: buildCoarseTileMask
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = SHOT_SCENES;
}
