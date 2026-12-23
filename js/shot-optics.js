/* ============================================================================
   shot-optics.js — 实拍模拟光学内核与光谱打包模块（纯 JS，无外部依赖）
   供 WebGPU 计算着色器、JS 多核 CPU Worker 与前端 UI 共用。

   ============================================================================
   【下游 WGSL / CPU Worker 严格对齐的数学公式契约】
   ============================================================================

   1) 面型分类（正交设计）：
      - surfType[s] 仅表示基底几何面型：
          0 = 球面 / 平面（conic === 0 且无非球面多项式）
          1 = 圆锥面 / 偶次非球面（conic !== 0 或 asphCount > 0 且偶次）
          2 = 圆锥面 / 奇次或扩展奇次非球面（aspo 非空）
      - 是否含衍射面（DOE, Binary 2）独立由 doeCount[s] > 0 判定。
      - 若 doeCount[s] > 0，即便前后同为空气，isRefr[s] 亦置为 1。

   2) 归一化半径与矢高/斜率公式（按 2 的幂次 scale = asphScale[s] > 0）：
      令 r = sqrt(x^2 + y^2), r2 = x^2 + y^2, rho = r / scale, rho2 = r2 / (scale^2)。

      (a) 基准圆锥面（c = curv[s], k = conic[s]）：
          rad = 1 - (1 + k) * c * c * r2   （要求 rad > 0）
          sq  = sqrt(rad)
          z_conic = c * r2 / (1 + sq)
          dz_conic / dr = c * r / sq       （g_conic = (1/r)*dz/dr = c / sq）

      (b) 偶次非球面（surfType[s] === 1，asphCount[s] = ne, off = asphOffset[s]）：
          asphPool[off + j] = A_{4+2j} * scale^(4 + 2*j),  j = 0 .. ne-1
          z_even(r)   = rho^4 * sum_{j=0}^{ne-1} C_j * (rho^2)^j
          dz_even/dr  = (rho^3 / scale) * sum_{j=0}^{ne-1} (4 + 2*j) * C_j * (rho^2)^j
          g_even      = (1/r)*(dz_even/dr) = (rho^2 / scale^2) * sum_{j=0}^{ne-1} (4 + 2*j) * C_j * (rho^2)^j
          （Horner 递推避免 r=0 除零，且与 spot.wgsl 逐项一致）

      (c) 奇次 / 扩展奇次非球面（surfType[s] === 2，asphCount[s] = no, off = asphOffset[s]）：
          optics.js 已将 XODD (Rn, A1..AN) 换算为 aspo[j] = A_{j+1} / Rn^(j+1)。
          asphPool[off + j] = aspo[j] * scale^(j + 1),     j = 0 .. no-1
          z_odd(r)    = rho * sum_{j=0}^{no-1} O_j * rho^j
          dz_odd/dr   = (1 / scale) * sum_{j=0}^{no-1} (j + 1) * O_j * rho^j
          法线（指向 +z）：r > 1e-12 时 n_raw = (-(dz/dr)*x/r, -(dz/dr)*y/r, 1)，归一化即可。

   3) 衍射面 DOE（Binary 2，doeCount[s] = nb > 0, off = doeOffset[s]）：
      optics.js 相位定义：Phi(r) = M * sum_{i=1}^{nb} a_i * (r/R)^(2i) = sum_{j=0}^{nb-1} b_j * r^(2 + 2*j)（弧度）
      doePool[off + j] = doe.b[j] * scale^(2 + 2*j),       j = 0 .. nb-1
      令 B_j = doePool[off + j]：
          Phi(r)          = rho^2 * sum_{j=0}^{nb-1} B_j * (rho^2)^j
          dPhi/dr         = (rho / scale) * sum_{j=0}^{nb-1} (2 + 2*j) * B_j * (rho^2)^j
          (1/r)*(dPhi/dr) = (1 / scale^2) * sum_{j=0}^{nb-1} (2 + 2*j) * B_j * (rho^2)^j
      相位梯度向量（XY 平面内，无 z 分量，零除安全）：
          gradPhi = ( (1/r)*(dPhi/dr) * x, (1/r)*(dPhi/dr) * y, 0 )
      矢量光栅折射方程（严格匹配 optics.js & spot.wgsl）：
          设当前波长 lambda_mm = lambdasMm[iwl] (= lambdasNm[iwl] * 1e-6),
          前介质折射率 n1 = nTable[s * nWl + iwl], 后介质折射率 n2 = nTable[(s + 1) * nWl + iwl],
          表面单位法线 N 指向 +z（即 N.z > 0）：
            gk   = lambda_mm / (2 * PI)
            t    = n1 * D + gk * gradPhi
            t_t  = t - dot(t, N) * N
            nn2  = n2 * n2 - dot(t_t, t_t)
            若 nn2 < 0 -> 全反射 / 衍射截止（RAY_TIR）
            否则 D' = (t_t + sqrt(nn2) * N) / n2

   4) 坐标与传播约定（严格匹配 iss_cuda_kernels.cu）：
      - 面 0 顶点位于 z = 0；过面 s > 0 前执行 pz -= thi[s - 1]。
      - 循环结束于最后一面 s = ns - 1 局部坐标系，再传播到像面 z = zImager：
          dz_img = (zImager - pz) / dz;  ox_img = px + dz_img * dx;  oy_img = py + dz_img * dy;
      - 椭圆渐晕 LUT（hasVig === 1，64 项 × 3 floats: [ct, invRt, invRs]）：
          在光阑面 s === istop 处：
            ut = qx * vig_etx + qy * vig_ety,  us = -qx * vig_ety + qy * vig_etx
            ((ut - ct) * invRt)^2 + (us * invRs)^2 <= 1
          其中 vig_etx = -ox / r_obj, vig_ety = -oy / r_obj，
          tan_f = r_obj / max(-oz_exr, 1.0)，索引 ft = clamp(tan_f * vigInvTanMax, 0, 1) * 63。
          椭圆绝对尺寸基于全开物理光阑半径（收光圈由 stopR / 多边形叶片独立裁剪）。
   ============================================================================ */

var SHOT_OPTICS = (function () {
  'use strict';

  var TWO_PI = 2.0 * Math.PI;
  var INV_SQRT_PI = 1.0 / Math.sqrt(Math.PI);
  var INV_SQRT_2PI = 1.0 / Math.sqrt(2.0 * Math.PI);
  var INV_SQRT_2 = 1.0 / Math.SQRT2;
  var CPU_INV_CDF_N = 512;
  var GPU_INV_CDF_N = 1024;
  var VIG_LUT_N = 64;
  var WIDE_COS = Math.cos(80.0 * Math.PI / 180.0);

  /* --------------------------------------------------------------------------
     高精度误差函数 erf(x)（双精度误差 < 1e-14，远优于 1e-7 要求）
     |x| <= 3.5：正项级数 erf(x) = (2/sqrt(pi)) * exp(-x^2) * sum 2^n x^(2n+1)/(2n+1)!!
     |x| >  3.5：erfc(x) 经典连分式（Lentz / 逆向递推，无大数相消）
     -------------------------------------------------------------------------- */
  function erfApprox(x) {
    if (!isFinite(x)) return x > 0 ? 1.0 : (x < 0 ? -1.0 : NaN);
    if (x === 0.0) return 0.0;
    var sign = x < 0 ? -1.0 : 1.0;
    var ax = Math.abs(x);
    if (ax >= 6.5) return sign;

    if (ax <= 3.5) {
      var x2 = ax * ax;
      var term = ax;
      var sum = ax;
      for (var n = 1; n <= 90; n++) {
        term *= (2.0 * x2) / (2 * n + 1);
        sum += term;
        if (term <= sum * 1e-16) break;
      }
      var val = 2.0 * INV_SQRT_PI * Math.exp(-x2) * sum;
      if (val > 1.0) val = 1.0;
      return sign * val;
    }

    // |x| > 3.5: erfc(x) = (exp(-x^2) / sqrt(pi)) / (x + (1/2)/(x + 1/(x + (3/2)/(x + ...))))
    var cf = 0.0;
    for (var k = 40; k >= 1; k--) {
      cf = (0.5 * k) / (ax + cf);
    }
    var erfcVal = (INV_SQRT_PI * Math.exp(-ax * ax)) / (ax + cf);
    var res = 1.0 - erfcVal;
    if (res > 1.0) res = 1.0;
    if (res < 0.0) res = 0.0;
    return sign * res;
  }

  /* --------------------------------------------------------------------------
     1. SHOT_OPTICS.buildSpectralTables(nWl = 128)
     精确复刻 studio_engine.py build_spectral_tables (1/λ² 均匀网格 780→380 nm)
     -------------------------------------------------------------------------- */
  var _spectralCache = {};

  function _searchSortedLeft(arr, val) {
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (arr[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function buildSpectralTables(nWl) {
    var N = (nWl != null && nWl >= 2) ? (nWl | 0) : 128;
    if (_spectralCache[N]) return _spectralCache[N];

    var uMin = 1.0 / (780.0 * 780.0);
    var uMax = 1.0 / (380.0 * 380.0);
    var lambdasNm = new Float64Array(N);
    var lambdasUm = new Float64Array(N);
    var lambdasMm = new Float32Array(N);

    for (var i = 0; i < N; i++) {
      var u = uMin + (uMax - uMin) * (i / (N - 1));
      var lam = 1.0 / Math.sqrt(u);
      lambdasNm[i] = lam;
      lambdasUm[i] = lam * 1e-3;
      lambdasMm[i] = lam * 1e-6;
    }

    var edges = new Float64Array(N + 1);
    for (var j = 1; j < N; j++) {
      edges[j] = 0.5 * (lambdasNm[j - 1] + lambdasNm[j]);
    }
    edges[0] = lambdasNm[0] + 0.5 * (lambdasNm[0] - lambdasNm[1]);
    edges[N] = lambdasNm[N - 1] - 0.5 * (lambdasNm[N - 2] - lambdasNm[N - 1]);

    var dlam = new Float64Array(N);
    for (var k = 0; k < N; k++) {
      dlam[k] = Math.abs(edges[k] - edges[k + 1]);
    }

    // Exact ISS LambdaLines: r=706.52, e=546.07, h=404.66
    var specs = [
      [706.52, 45.0, -2.0],
      [546.07, 30.0,  0.0],
      [404.66, 40.0,  2.0]
    ];

    var cdf = new Float64Array(3 * N);
    var wlInvCdfCpu = new Int32Array(3 * CPU_INV_CDF_N);
    var wlInvCdfGpu = new Uint8Array(3 * GPU_INV_CDF_N);
    var pdf = new Float64Array(N);
    var lifted = new Float64Array(N);
    var cdfRow = new Float64Array(N);

    for (var ic = 0; ic < 3; ic++) {
      var mu = specs[ic][0];
      var sigma = specs[ic][1];
      var alpha = specs[ic][2];
      var mx = 0.0;

      for (var w = 0; w < N; w++) {
        var z = (lambdasNm[w] - mu) / sigma;
        var phi = Math.exp(-0.5 * z * z) * INV_SQRT_2PI;
        var Phi = 0.5 * (1.0 + erfApprox(alpha * z * INV_SQRT_2));
        var val = 2.0 * phi * Phi;
        pdf[w] = val;
        if (val > mx) mx = val;
      }

      var sumLifted = 0.0;
      if (mx > 0.0) {
        for (var w2 = 0; w2 < N; w2++) {
          var norm = pdf[w2] / mx;
          var oneMinus = 1.0 - norm;
          var lf = Math.max(1.0 - oneMinus * oneMinus, 0.0) * dlam[w2];
          lifted[w2] = lf;
          sumLifted += lf;
        }
      }

      var acc = 0.0;
      for (var w3 = 0; w3 < N; w3++) {
        var p = sumLifted > 0.0 ? (lifted[w3] / sumLifted) : (1.0 / N);
        acc += p;
        cdfRow[w3] = acc;
        cdf[ic * N + w3] = acc;
      }
      cdfRow[N - 1] = 1.0;
      cdf[ic * N + N - 1] = 1.0;

      for (var ci = 0; ci < CPU_INV_CDF_N; ci++) {
        var uc = (ci + 0.5) / CPU_INV_CDF_N;
        var idxC = _searchSortedLeft(cdfRow, uc);
        if (idxC < 0) idxC = 0;
        else if (idxC >= N) idxC = N - 1;
        wlInvCdfCpu[ic * CPU_INV_CDF_N + ci] = idxC;
      }

      for (var gi = 0; gi < GPU_INV_CDF_N; gi++) {
        var ug = (gi + 0.5) / GPU_INV_CDF_N;
        var idxG = _searchSortedLeft(cdfRow, ug);
        if (idxG < 0) idxG = 0;
        else if (idxG >= N) idxG = N - 1;
        wlInvCdfGpu[ic * GPU_INV_CDF_N + gi] = idxG;
      }
    }

    var result = {
      nWl: N,
      lambdasNm: lambdasNm,
      lambdasUm: lambdasUm,
      lambdasMm: lambdasMm,
      dlam: dlam,
      cdf: cdf,
      wlInvCdfGpu: wlInvCdfGpu,
      wlInvCdfCpu: wlInvCdfCpu
    };
    _spectralCache[N] = result;
    return result;
  }

  /* --------------------------------------------------------------------------
     内部数学辅助：PCHIP 单调保形三次插值、稳健折射率、近轴追迹
     -------------------------------------------------------------------------- */
  function _pchipEval(xs, ys, x) {
    var n = xs.length;
    if (n <= 0) return 0.0;
    if (n === 1) return ys[0];
    if (n === 2) {
      var dx = xs[1] - xs[0];
      return Math.abs(dx) > 1e-15 ? (ys[0] + ((x - xs[0]) / dx) * (ys[1] - ys[0])) : ys[0];
    }

    var h = new Array(n - 1);
    var delta = new Array(n - 1);
    for (var i = 0; i < n - 1; i++) {
      h[i] = xs[i + 1] - xs[i];
      delta[i] = Math.abs(h[i]) > 1e-15 ? (ys[i + 1] - ys[i]) / h[i] : 0.0;
    }

    var d = new Array(n);
    for (var k = 1; k < n - 1; k++) {
      if (delta[k - 1] * delta[k] <= 0.0) {
        d[k] = 0.0;
      } else {
        var w1 = 2.0 * h[k] + h[k - 1];
        var w2 = h[k] + 2.0 * h[k - 1];
        d[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k]);
      }
    }

    var d0 = ((2.0 * h[0] + h[1]) * delta[0] - h[0] * delta[1]) / (h[0] + h[1]);
    if (d0 * delta[0] <= 0.0) d0 = 0.0;
    else if (delta[0] * delta[1] <= 0.0 && Math.abs(d0) > 3.0 * Math.abs(delta[0])) d0 = 3.0 * delta[0];
    d[0] = d0;

    var dn = ((2.0 * h[n - 2] + h[n - 3]) * delta[n - 2] - h[n - 2] * delta[n - 3]) / (h[n - 2] + h[n - 3]);
    if (dn * delta[n - 2] <= 0.0) dn = 0.0;
    else if (delta[n - 2] * delta[n - 3] <= 0.0 && Math.abs(dn) > 3.0 * Math.abs(delta[n - 2])) dn = 3.0 * delta[n - 2];
    d[n - 1] = dn;

    // 边界外推用端点切线（平滑保单调）
    if (x <= xs[0]) return ys[0] + d[0] * (x - xs[0]);
    if (x >= xs[n - 1]) return ys[n - 1] + d[n - 1] * (x - xs[n - 1]);

    var seg = 0;
    while (seg < n - 2 && x > xs[seg + 1]) seg++;
    var hs = h[seg];
    if (Math.abs(hs) <= 1e-15) return ys[seg];
    var t = (x - xs[seg]) / hs;
    var t2 = t * t;
    var t3 = t2 * t;
    var h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
    var h10 = t3 - 2.0 * t2 + t;
    var h01 = -2.0 * t3 + 3.0 * t2;
    var h11 = t3 - t2;
    return h00 * ys[seg] + h10 * hs * d[seg] + h01 * ys[seg + 1] + h11 * hs * d[seg + 1];
  }

  function _safeRefrIndex(surf, lamUm, fallbackUm) {
    if (!surf || typeof surf.n !== 'function') return 1.0;
    var v = surf.n(lamUm);
    if (isFinite(v) && v > 0.5 && v < 10.0) return v;
    if (fallbackUm != null) {
      var fb = surf.n(fallbackUm);
      if (isFinite(fb) && fb > 0.5 && fb < 10.0) return fb;
    }
    var fd = surf.n(0.5875618);
    if (isFinite(fd) && fd > 0.5 && fd < 10.0) return fd;
    return 1.0;
  }

  function _doePower(s, lamUm) {
    return (s && s.doe && s.doe.b && s.doe.b.length) ? -(lamUm / 1000.0) * s.doe.b[0] / Math.PI : 0.0;
  }

  /* 统一无限远 / 有限物距的近轴轴上光线：
     从 (0, 0, -focusMm) 出发归一化使面 0 高度 y = 1, 初始斜率 u = (finite ? 1/focusMm : 0)。
     返回 { efl, bflInf, epZ, pupilMag, yAtStop, uImg, yLast, bfdParax }。 */
  function _paraxAxisTrace(OPT, surfs, lamUm, istop, focusMm) {
    var fo = OPT.firstOrder(surfs, lamUm, istop);
    var ns = surfs.length;
    var finite = isFinite(focusMm) && focusMm > 0 && focusMm < 1e7;

    var y = 1.0;
    var u = finite ? (1.0 / focusMm) : 0.0;
    var n = 1.0;
    var yAtStop = 1.0;

    for (var i = 0; i < ns; i++) {
      if (i === istop) yAtStop = y;
      var s = surfs[i];
      var c = s.R ? (1.0 / s.R) : 0.0;
      var n2 = _safeRefrIndex(s, lamUm);
      var phi = c * (n2 - n) + _doePower(s, lamUm);
      u = (n * u - y * phi) / n2;
      n = n2;
      if (i < ns - 1) y += u * s.T;
    }

    var bfdParax = Math.abs(u) > 1e-12 ? (-y / u) : fo.bfl;
    var epZ = fo.zEP;
    if (!isFinite(epZ) || Math.abs(epZ) > 2000.0) {
      var zSum = 0.0;
      for (var j = 0; j < istop && j < ns; j++) zSum += surfs[j].T;
      epZ = zSum;
    }

    return {
      efl: isFinite(fo.efl) ? fo.efl : 50.0,
      bflInf: isFinite(fo.bfl) ? fo.bfl : (surfs[ns - 1] ? surfs[ns - 1].T : 0.0),
      epZ: epZ,
      pupilMag: (isFinite(fo.pupilMag) && Math.abs(fo.pupilMag) > 1e-9) ? fo.pupilMag : 1.0,
      yAtStop: (isFinite(yAtStop) && Math.abs(yAtStop) > 1e-9) ? yAtStop : 1.0,
      uImg: u,
      yLast: y,
      bfdParax: isFinite(bfdParax) ? bfdParax : (surfs[ns - 1] ? surfs[ns - 1].T : 0.0)
    };
  }

  function _cloneSurfaces(surfaces) {
    var out = new Array(surfaces.length);
    for (var i = 0; i < surfaces.length; i++) {
      out[i] = Object.assign({}, surfaces[i]);
    }
    return out;
  }

  /* 从 lensRecord.tx 快速提取每面基准厚度（避免破坏调用方） */
  function _parseBaseThicknesses(tx, ns) {
    if (typeof tx !== 'string' || !tx) return null;
    var lines = tx.split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i].trim();
      if (!raw || raw[0] === '#' || raw.slice(0, 2) === '//') continue;
      var tk = raw.split(/[\s,;\t]+/);
      if (tk.length < 2) continue;
      var t = parseFloat(tk[1]);
      if (!isFinite(t)) continue;
      out.push(t);
    }
    return out.length === ns ? out : null;
  }

  /* --------------------------------------------------------------------------
     识别多结构真内对焦 / 浮动对焦凸轮（严格复用 app.js focusCam 逻辑并增强）
     仅当变化面包含内部气隙（k < ns - 1）时才判定为 'group'；
     仅变化最后一面 BFD（k === ns - 1）属于整组对焦，交由 'unit' 精确求解。
     -------------------------------------------------------------------------- */
  function _detectFocusCam(lensRecord, cfgIdx, surfs) {
    if (!lensRecord) return null;
    var ns = surfs.length;

    // 优先支持显式 lensRecord.cam.focus 表（若调用方提供）
    if (lensRecord.cam && lensRecord.cam.focus) {
      var cf = lensRecord.cam.focus;
      if (cf.surf && cf.surf.length && cf.u && cf.u.length >= 2 && cf.t && cf.t.length === cf.u.length) {
        var hasInternalCf = cf.surf.some(function (k) { return k >= 0 && k < ns - 1; });
        if (hasInternalCf) {
          return {
            surf: cf.surf.slice(),
            u: cf.u.slice(),
            t: cf.t.map(function (row) { return row.slice(); }),
            conserveSum: _checkSumConserved(cf.t),
            baseSum: _rowSum(cf.t[0]),
            deltaOnly: false
          };
        }
      }
    }

    var cfgs = lensRecord.cfgs;
    if (!Array.isArray(cfgs) || cfgs.length < 2) return null;
    var cur = (cfgIdx != null && cfgIdx >= 0 && cfgIdx < cfgs.length) ? (cfgIdx | 0) : 0;
    var c0 = cfgs[cur];
    if (!c0) return null;

    var T0 = _parseBaseThicknesses(lensRecord.tx, ns);
    if (!T0) {
      T0 = new Array(ns);
      for (var si = 0; si < ns; si++) T0[si] = surfs[si].T;
    }

    var tOf = function (c, k) {
      return (c.thi && c.thi[k] != null) ? +c.thi[k] : +T0[k];
    };
    var uOf = function (c) {
      var D = c.obj;
      return (D == null || !isFinite(D) || D <= 0 || D >= 1e7) ? 0.0 : (1.0 / D);
    };

    var keysT = {}, keysR = {};
    for (var ci = 0; ci < cfgs.length; ci++) {
      var cc = cfgs[ci];
      if (!cc) continue;
      if (cc.thi) {
        var kt = Object.keys(cc.thi);
        for (var a = 0; a < kt.length; a++) keysT[kt[a]] = 1;
      }
      if (cc.rdy) {
        var kr = Object.keys(cc.rdy);
        for (var b = 0; b < kr.length; b++) keysR[kr[b]] = 1;
      }
    }

    var tKeys = Object.keys(keysT);
    var rKeys = Object.keys(keysR);

    function diffCfg(ca, cb) {
      var d = [];
      for (var i = 0; i < tKeys.length; i++) {
        var k = tKeys[i];
        if (Math.abs(tOf(ca, k) - tOf(cb, k)) > 1e-9) d.push('T' + k);
      }
      for (var j = 0; j < rKeys.length; j++) {
        var rk = rKeys[j];
        var ra = (ca.rdy || {})[rk], rb = (cb.rdy || {})[rk];
        if ((ra == null) !== (rb == null) || Math.abs((ra || 0) - (rb || 0)) > 1e-9) d.push('R' + rk);
      }
      return d;
    }

    var u0 = uOf(c0);
    var near = null;
    for (var i2 = 0; i2 < cfgs.length; i2++) {
      if (i2 === cur || !cfgs[i2]) continue;
      if (Math.abs(uOf(cfgs[i2]) - u0) < 1e-12) continue;
      var d = diffCfg(c0, cfgs[i2]);
      if (!near || d.length < near.length) near = d;
    }
    if (!near || !near.length) return null;
    for (var m = 0; m < near.length; m++) {
      if (near[m][0] === 'R') return null; // 对焦时曲率在变，非刚体镜组移动
    }

    var F = {};
    for (var m2 = 0; m2 < near.length; m2++) F[near[m2]] = 1;

    var nodes = [];
    for (var i3 = 0; i3 < cfgs.length; i3++) {
      if (!cfgs[i3]) continue;
      var df = diffCfg(c0, cfgs[i3]);
      var allInF = true;
      for (var p = 0; p < df.length; p++) {
        if (!F[df[p]]) { allInF = false; break; }
      }
      if (allInF) nodes.push({ i: i3, u: uOf(cfgs[i3]) });
    }
    nodes.sort(function (a, b) { return a.u - b.u; });

    var ks = [];
    for (var q = 0; q < near.length; q++) {
      var idxK = +near[q].slice(1);
      if (idxK >= 0 && idxK < ns) ks.push(idxK);
    }
    ks.sort(function (a, b) { return a - b; });
    if (!ks.length) return null;

    // 必须包含至少一个内部间隔（k < ns - 1）才视为真实对焦群
    var hasInternal = false;
    for (var ki = 0; ki < ks.length; ki++) {
      if (ks[ki] < ns - 1) { hasInternal = true; break; }
    }
    if (!hasInternal) return null;

    // 去重同物距节点，若同物距存在冲突间隔则放弃（混进变焦）
    for (var n = 1; n < nodes.length; n++) {
      if (Math.abs(nodes[n].u - nodes[n - 1].u) < 1e-12) {
        var same = true;
        for (var s = 0; s < ks.length; s++) {
          if (Math.abs(tOf(cfgs[nodes[n].i], ks[s]) - tOf(cfgs[nodes[n - 1].i], ks[s])) >= 1e-9) {
            same = false;
            break;
          }
        }
        if (!same) return null;
        nodes.splice(n, 1);
        n--;
      }
    }
    if (nodes.length < 2) return null;

    var uArr = nodes.map(function (nd) { return nd.u; });
    var tMat = nodes.map(function (nd) {
      return ks.map(function (k) { return tOf(cfgs[nd.i], k); });
    });

    // 检测传入 surfs 是否处于中间变焦焦段（非对焦群厚度与 c0 不一致）
    var ksSet = {};
    for (var sk = 0; sk < ks.length; sk++) ksSet[ks[sk]] = 1;
    var mismatchNonFocus = false;
    for (var sIdx = 0; sIdx < ns; sIdx++) {
      if (ksSet[sIdx]) continue;
      if (Math.abs(surfs[sIdx].T - tOf(c0, sIdx)) > 1e-2) {
        mismatchNonFocus = true;
        break;
      }
    }

    // 检查各对焦节点是否像面不动（T_last 不变）且总长守恒
    var conserveSum = _checkSumConserved(tMat);
    var baseSum = _rowSum(tMat[0]);
    var curNodePos = 0;
    for (var ni = 0; ni < nodes.length; ni++) {
      if (nodes[ni].i === cur) { curNodePos = ni; break; }
    }

    return {
      surf: ks,
      u: uArr,
      t: tMat,
      conserveSum: conserveSum,
      baseSum: baseSum,
      deltaOnly: mismatchNonFocus,
      baseCurSurfT: ks.map(function (k) { return surfs[k].T; }),
      baseCurNodeT: tMat[curNodePos].slice()
    };
  }

  function _rowSum(arr) {
    var s = 0.0;
    for (var i = 0; i < arr.length; i++) s += arr[i];
    return s;
  }

  function _checkSumConserved(tMat) {
    if (!tMat || tMat.length < 2) return false;
    var s0 = _rowSum(tMat[0]);
    for (var i = 1; i < tMat.length; i++) {
      if (Math.abs(_rowSum(tMat[i]) - s0) > 1e-3) return false;
    }
    return true;
  }

  function _evalFocusCam(cam, u) {
    var nSurf = cam.surf.length;
    var out = new Array(nSurf);
    var ys = new Array(cam.u.length);

    for (var q = 0; q < nSurf; q++) {
      for (var i = 0; i < cam.u.length; i++) ys[i] = cam.t[i][q];
      out[q] = _pchipEval(cam.u, ys, u);
    }

    if (cam.deltaOnly) {
      // 中间变焦焦段：仅叠加相对当前节点的位移增量，不破坏变焦间隔
      for (var q2 = 0; q2 < nSurf; q2++) {
        out[q2] = cam.baseCurSurfT[q2] + (out[q2] - cam.baseCurNodeT[q2]);
      }
      if (cam.conserveSum && nSurf >= 2) {
        var curSum = _rowSum(cam.baseCurSurfT);
        var partSum = 0.0;
        for (var q3 = 0; q3 < nSurf - 1; q3++) partSum += out[q3];
        out[nSurf - 1] = curSum - partSum;
      }
    } else if (cam.conserveSum && nSurf >= 2) {
      // 严格保证总长守恒至双精度机器精度
      var part = 0.0;
      for (var q4 = 0; q4 < nSurf - 1; q4++) part += out[q4];
      out[nSurf - 1] = cam.baseSum - part;
    }
    return out;
  }

  function _applyCamToSurfs(surfs, cam, tv) {
    var minGap = 1e9;
    var cloned = _cloneSurfaces(surfs);
    for (var q = 0; q < cam.surf.length; q++) {
      var k = cam.surf[q];
      cloned[k].T = tv[q];
      if (!cloned[k].isGlass && tv[q] < minGap) minGap = tv[q];
    }
    return { surfs: cloned, minGap: minGap };
  }

  /* --------------------------------------------------------------------------
     轴上实光线最小 RMS 合焦求解（快速、精确、稳健）
     追迹等面积分布的轴上多环带光线（含 0.5 / 0.707 等核心球差带），
     直接用加权最小二乘闭式解求全局最小 RMS 像面位置，零迭代误差！
     -------------------------------------------------------------------------- */
  var AXIAL_FRACS = [0.20, 0.35, 0.50, 0.62, 0.70710678, 0.82, 0.91, 0.97];

  function _axialBestFocus(OPT, surfs, lamUm, istop, focusMm, epZ, rEP, stopR) {
    var ns = surfs.length;
    var zv = new Array(ns);
    var zAcc = 0.0;
    for (var i = 0; i < ns; i++) {
      zv[i] = zAcc;
      zAcc += surfs[i].T;
    }
    var zLastV = zv[ns - 1];
    var finite = isFinite(focusMm) && focusMm > 0 && focusMm < 1e7;
    var zObj = finite ? -focusMm : null;
    var zStart = Math.min(0.0, epZ) - 20.0;
    var sysLite = { surfaces: surfs, zVertex: zv, stopIdx: istop };

    var yArr = [];
    var uArr = [];
    var wArr = [];
    var rUse = Math.max(isFinite(rEP) ? Math.abs(rEP) : 1.0, 1e-4);
    var stopLim = (stopR > 0 && isFinite(stopR)) ? (stopR * 1.05) : Infinity;

    for (var k = 0; k < AXIAL_FRACS.length; k++) {
      var fr = AXIAL_FRACS[k];
      var ey = fr * rUse;
      var P0, D0;
      if (finite) {
        var dz = epZ - zObj;
        var L = Math.sqrt(ey * ey + dz * dz);
        if (L < 1e-12) continue;
        if (dz < 0) L = -L; // 极近微距虚入瞳保持沿 +z 传播（同 optics.js startRay）
        P0 = [0.0, 0.0, zObj];
        D0 = [0.0, ey / L, dz / L];
      } else {
        P0 = [0.0, ey, zStart];
        D0 = [0.0, 0.0, 1.0];
      }

      // 先检光阑通过（避免超过物理光阑的非物理大球差带拉偏焦点）
      var rStop = OPT.traceRay(sysLite, P0, D0, lamUm, false, istop + 1, true);
      if (!rStop || !rStop.ok || !isFinite(rStop.P[1])) continue;
      if (Math.abs(rStop.P[1]) > stopLim) continue;

      var r = OPT.traceRay(sysLite, P0, D0, lamUm, false, ns, true);
      if (!r || !r.ok || !isFinite(r.P[1]) || !isFinite(r.P[2]) || Math.abs(r.D[2]) < 1e-9) continue;

      var yLocal = r.P[1];
      var zLocal = r.P[2] - zLastV;
      var uSlope = r.D[1] / r.D[2];
      var a0 = yLocal - uSlope * zLocal; // 截距：Y(zImg) = a0 + uSlope * zImg
      if (!isFinite(a0) || !isFinite(uSlope)) continue;

      yArr.push(a0);
      uArr.push(uSlope);
      wArr.push(fr); // 环带面积权重 ~ 2*pi*r*dr
    }

    var nValid = yArr.length;
    if (nValid < 2) {
      return { ok: false, zBest: NaN, rmsAtBest: Infinity, rmsAtFixed: Infinity, nValid: nValid };
    }

    var swu2 = 0.0, swau = 0.0, sw = 0.0;
    for (var m = 0; m < nValid; m++) {
      var w = wArr[m], a = yArr[m], u = uArr[m];
      sw += w;
      swu2 += w * u * u;
      swau += w * a * u;
    }
    if (swu2 <= 1e-20 || sw <= 0.0) {
      return { ok: false, zBest: NaN, rmsAtBest: Infinity, rmsAtFixed: Infinity, nValid: nValid };
    }

    var zBest = -swau / swu2;
    var zFixed = surfs[ns - 1].T;
    var sumBest = 0.0, sumFixed = 0.0;
    for (var m2 = 0; m2 < nValid; m2++) {
      var wm = wArr[m2];
      var dyB = yArr[m2] + uArr[m2] * zBest;
      var dyF = yArr[m2] + uArr[m2] * zFixed;
      sumBest += wm * dyB * dyB;
      sumFixed += wm * dyF * dyF;
    }

    return {
      ok: isFinite(zBest),
      zBest: zBest,
      rmsAtBest: Math.sqrt(sumBest / sw),
      rmsAtFixed: Math.sqrt(sumFixed / sw),
      nValid: nValid
    };
  }

  /* 沿真实对焦群凸轮闭环搜最优 u*，使固定像面处轴上 RMS 最小（像面不动、总长守恒） */
  function _solveGroupFocus(OPT, surfs, cam, lamUm, istop, focusMm, stopRFull, apScale) {
    var ns = surfs.length;
    var finite = isFinite(focusMm) && focusMm > 0 && focusMm < 1e7;
    var uTarget = finite ? (1.0 / focusMm) : 0.0;
    var uMin = cam.u[0];
    var uMax = cam.u[cam.u.length - 1];
    var uSpan = Math.max(uMax - uMin, 1e-6);

    // 固定像面位置：取 INF 节点（u = 0）处最后一面厚度
    var tInfVec = _evalFocusCam(cam, uMin);
    var infState = _applyCamToSurfs(surfs, cam, tInfVec);
    var zFixed = infState.surfs[ns - 1].T;

    function evalAtU(uVal) {
      var tv = _evalFocusCam(cam, uVal);
      var st = _applyCamToSurfs(surfs, cam, tv);
      if (st.minGap < 0.05) {
        return { ok: false, rms: Infinity, dz: 1e6, minGap: st.minGap, surfs: st.surfs };
      }
      var px = _paraxAxisTrace(OPT, st.surfs, lamUm, istop, focusMm);
      var rEP = (stopRFull * apScale) / Math.max(Math.abs(px.yAtStop), 1e-5);
      if (finite) {
        var epFactor = Math.abs(1.0 + px.epZ / focusMm);
        if (epFactor > 0.05 && epFactor < 200.0) rEP *= epFactor;
      }
      var ax = _axialBestFocus(OPT, st.surfs, lamUm, istop, focusMm, px.epZ, rEP, stopRFull * apScale);
      if (!ax.ok) {
        var dzParax = px.bfdParax - zFixed;
        return { ok: isFinite(dzParax), rms: Math.abs(dzParax) * 0.1 + 1e3, dz: dzParax, minGap: st.minGap, surfs: st.surfs };
      }
      return {
        ok: true,
        rms: ax.rmsAtFixed,
        dz: ax.zBest - zFixed,
        minGap: st.minGap,
        surfs: st.surfs
      };
    }

    // 无限远对焦：若凸轮自带 INF 节点 (uMin === 0) 且原厂 INF 处方已在像面良好合焦，
    // 直接锁定 u = 0 以精确保持原厂处方与 OPT.firstOrder 焦距一致；仅当缺少 INF 节点或明显失焦时才微调
    if (!finite && Math.abs(uMin) < 1e-12) {
      var evInf0 = evalAtU(0.0);
      if (evInf0.ok && isFinite(evInf0.rms) && Math.abs(evInf0.dz) < 0.1) {
        return {
          ok: true,
          uStar: 0.0,
          surfs: evInf0.surfs,
          dzResid: evInf0.dz,
          rmsMm: evInf0.rms
        };
      }
    }

    var lo = Math.min(uMin, uTarget) - 0.15 * uSpan;
    var hi = Math.max(uMax, uTarget) + 0.15 * uSpan;
    if (!finite) {
      lo = uMin - 0.05 * uSpan;
      hi = uMin + 0.08 * uSpan;
    } else if (uTarget > uMax) {
      hi = Math.min(uTarget * 1.25, uMax + 1.2 * uSpan);
    }

    // 1) 粗扫 16 区间找最佳种子并尝试括号 dz 变号区间
    var NSCAN = 16;
    var bestU = uTarget;
    var bestRms = Infinity;
    var prevU = null, prevDz = null;
    var bracketA = null, bracketB = null, fA = 0.0, fB = 0.0;

    for (var i = 0; i <= NSCAN; i++) {
      var ui = lo + (hi - lo) * (i / NSCAN);
      var ev = evalAtU(ui);
      if (!ev.ok) { prevU = null; prevDz = null; continue; }
      if (ev.rms < bestRms) { bestRms = ev.rms; bestU = ui; }
      if (prevU !== null && ((prevDz <= 0 && ev.dz >= 0) || (prevDz >= 0 && ev.dz <= 0))) {
        if (bracketA === null || Math.abs(ui - uTarget) < Math.abs(bracketB - uTarget)) {
          bracketA = prevU; fA = prevDz;
          bracketB = ui; fB = ev.dz;
        }
      }
      prevU = ui;
      prevDz = ev.dz;
    }

    // 2) 若找到过零括号，割线 + 二分快速收窄到 < 0.5 µm 轴上离焦
    if (bracketA !== null && bracketB !== null) {
      var a = bracketA, b = bracketB, fa = fA, fb = fB;
      for (var it = 0; it < 18; it++) {
        var um;
        if (Math.abs(fb - fa) > 1e-12) {
          var uSec = a - fa * (b - a) / (fb - fa);
          var margin = 0.08 * (b - a);
          um = (uSec > a + margin && uSec < b - margin) ? uSec : 0.5 * (a + b);
        } else {
          um = 0.5 * (a + b);
        }
        var em = evalAtU(um);
        if (!em.ok) {
          um = 0.5 * (a + b);
          em = evalAtU(um);
          if (!em.ok) break;
        }
        if (em.rms < bestRms) { bestRms = em.rms; bestU = um; }
        if (Math.abs(em.dz) < 5e-4 || Math.abs(b - a) < 1e-9) break;
        if ((fa <= 0 && em.dz <= 0) || (fa >= 0 && em.dz >= 0)) { a = um; fa = em.dz; }
        else { b = um; fb = em.dz; }
      }
    }

    // 3) 黄金分割围绕 bestU 精修最小轴上 RMS（补偿极细微球差变化）
    var gRatio = 0.6180339887498949;
    var step0 = (hi - lo) / NSCAN;
    var ga = bestU - step0;
    var gb = bestU + step0;
    var x1 = gb - gRatio * (gb - ga);
    var x2 = ga + gRatio * (gb - ga);
    var r1 = evalAtU(x1).rms;
    var r2 = evalAtU(x2).rms;

    for (var gi = 0; gi < 26; gi++) {
      if (Math.abs(gb - ga) < 1e-9 * (1.0 + Math.abs(bestU))) break;
      if (r1 < r2) {
        gb = x2; x2 = x1; r2 = r1;
        x1 = gb - gRatio * (gb - ga);
        r1 = evalAtU(x1).rms;
      } else {
        ga = x1; x1 = x2; r1 = r2;
        x2 = ga + gRatio * (gb - ga);
        r2 = evalAtU(x2).rms;
      }
    }

    var uStar = (r1 <= r2) ? x1 : x2;
    var rStar = Math.min(r1, r2);
    if (bestRms < rStar) { uStar = bestU; rStar = bestRms; }

    var finalEval = evalAtU(uStar);
    if (!finalEval.ok || !isFinite(finalEval.rms)) {
      return { ok: false };
    }
    return {
      ok: true,
      uStar: uStar,
      surfs: finalEval.surfs,
      dzResid: finalEval.dz,
      rmsMm: finalEval.rms
    };
  }

  /* --------------------------------------------------------------------------
     2 的幂次归一化尺度选取（严格对齐 spot-gpu-prepare.js）
     确保所有归一化非球面/奇次非球面/DOE 系数在 f32 下有限且不溢出
     -------------------------------------------------------------------------- */
  function _selectAsphScale(surf, radiusHint) {
    var radius = Math.max(1.0, isFinite(radiusHint) ? radiusHint : 1.0);
    var scale = Math.pow(2.0, Math.ceil(Math.log2(radius)));
    var asph = surf.asph || [];
    var aspo = surf.aspo || [];
    var doeB = (surf.doe && surf.doe.b) ? surf.doe.b : [];

    for (var attempt = 0; attempt < 128; attempt++) {
      var valid = isFinite(scale) && scale > 0.0;
      for (var j = 0; j < asph.length && valid; j++) {
        var ve = Math.fround(asph[j] * Math.pow(scale, 4 + 2 * j));
        if (!isFinite(ve)) valid = false;
      }
      for (var j2 = 0; j2 < aspo.length && valid; j2++) {
        var vo = Math.fround(aspo[j2] * Math.pow(scale, j2 + 1));
        if (!isFinite(vo)) valid = false;
      }
      for (var j3 = 0; j3 < doeB.length && valid; j3++) {
        var vd = Math.fround(doeB[j3] * Math.pow(scale, 2 + 2 * j3));
        if (!isFinite(vd)) valid = false;
      }
      if (valid) break;
      scale *= 0.5;
    }
    return (isFinite(scale) && scale > 0.0) ? scale : 1.0;
  }

  /* --------------------------------------------------------------------------
     构造 64 点光阑面椭圆渐晕 LUT（物理绝对尺寸基于全开光阑 stopRFull）
     每点存 [ct, invRt, invRs]，使 ((ut - ct)*invRt)^2 + (us*invRs)^2 <= 1
     -------------------------------------------------------------------------- */
  function _buildVigLut(OPT, sysFull, lamUm, stopRFull, pupilMag, maxImgH, efl) {
    var vigLut = new Float32Array(VIG_LUT_N * 3);
    var rOpen = Math.max(isFinite(stopRFull) ? stopRFull : 1.0, 1e-4);
    var invROpen = 1.0 / rOpen;

    // 确定最大视场正切 tanMax
    var tanMax = maxImgH / Math.max(Math.abs(efl), 1.0);
    if (sysFull.vig && sysFull.vig.th && sysFull.vig.th.length >= 2) {
      var thEnd = sysFull.vig.th[sysFull.vig.th.length - 1];
      if (isFinite(thEnd) && thEnd > 0.5) {
        tanMax = Math.tan(Math.min(84.0, thEnd) * Math.PI / 180.0);
      }
    }
    if (!isFinite(tanMax) || tanMax < 0.02) tanMax = 0.25;
    var tanCap = Math.tan(84.0 * Math.PI / 180.0);
    if (tanMax > tanCap) tanMax = tanCap;
    var vigInvTanMax = 1.0 / tanMax;

    var hasVigSource = !!(sysFull.vig && sysFull.vig.th && sysFull.vig.th.length >= 2);
    if (!hasVigSource) {
      // 检查是否存在任何表面通光可供 pupilSpan 采样
      for (var s = 0; s < sysFull.surfaces.length; s++) {
        if (s !== sysFull.stopIdx && sysFull.surfaces[s].sd > 0) {
          hasVigSource = true;
          break;
        }
      }
    }

    var ctSign = (!sysFull.aiming && pupilMag < 0.0) ? -1.0 : 1.0;
    var anyVig = false;
    var prevCt = 0.0;

    for (var k = 0; k < VIG_LUT_N; k++) {
      var tanF = (k / (VIG_LUT_N - 1)) * tanMax;
      var thDeg = Math.atan(tanF) * (180.0 / Math.PI);
      var yLo = -1.0, yHi = 1.0, xLo = -1.0, xHi = 1.0;
      var blocked = false;

      if (hasVigSource) {
        var spY = OPT.pupilSpan(sysFull, thDeg, lamUm, 'y');
        if (spY && isFinite(spY.lo) && isFinite(spY.hi) && spY.hi > spY.lo) {
          yLo = spY.lo;
          yHi = spY.hi;
          var spX = OPT.pupilSpan(sysFull, thDeg, lamUm, 'x', 0.5 * (yLo + yHi));
          if (spX && isFinite(spX.lo) && isFinite(spX.hi) && spX.hi > spX.lo) {
            xLo = spX.lo;
            xHi = spX.hi;
          } else {
            blocked = true;
          }
        } else {
          blocked = true;
        }
      }

      if (blocked) {
        anyVig = true;
        var tinyR = Math.max(1e-6, 1e-4 * rOpen);
        vigLut[k * 3 + 0] = prevCt;
        vigLut[k * 3 + 1] = 1.0 / tinyR;
        vigLut[k * 3 + 2] = 1.0 / tinyR;
      } else {
        if (yHi < 0.9995 || yLo > -0.9995 || xHi < 0.9995 || xLo > -0.9995) anyVig = true;
        var ct = ctSign * 0.5 * (yHi + yLo) * rOpen;
        var rt = Math.max(1e-6, 0.5 * (yHi - yLo) * rOpen);
        var rs = Math.max(1e-6, 0.5 * (xHi - xLo) * rOpen);
        vigLut[k * 3 + 0] = ct;
        vigLut[k * 3 + 1] = 1.0 / rt;
        vigLut[k * 3 + 2] = 1.0 / rs;
        prevCt = ct;
      }
    }

    // 若没有任何渐晕但仍返回安全单位圆 LUT
    if (!hasVigSource) {
      for (var k2 = 0; k2 < VIG_LUT_N; k2++) {
        vigLut[k2 * 3 + 0] = 0.0;
        vigLut[k2 * 3 + 1] = invROpen;
        vigLut[k2 * 3 + 2] = invROpen;
      }
    }

    return {
      hasVig: anyVig ? 1 : 0,
      vigInvTanMax: vigInvTanMax,
      vigLut: vigLut
    };
  }

  /* --------------------------------------------------------------------------
     2. SHOT_OPTICS.packLens(OPT, sys, opt, params)
     将 lens-bench 光学系统打包为 GPU/CPU 共用的物理光学包（不破坏入参）
     -------------------------------------------------------------------------- */
  function packLens(OPT, sys, opt, params) {
    if (!OPT || !sys || !Array.isArray(sys.surfaces) || !sys.surfaces.length) {
      throw new Error('SHOT_OPTICS.packLens: 无效的光学系统 sys');
    }

    var p = params || {};
    var optIn = opt || {};
    var surfsBase = _cloneSurfaces(sys.surfaces);
    var ns = surfsBase.length;
    var istop = (optIn.stopIdx != null) ? (optIn.stopIdx | 0) : ((sys.stopIdx != null) ? (sys.stopIdx | 0) : 0);
    if (istop < 0) istop = 0;
    if (istop >= ns) istop = ns - 1;

    var primaryIdx = (optIn.primary != null) ? (optIn.primary | 0) : 0;
    var lamPriUm = 0.5875618;
    if (optIn.lambdas && optIn.lambdas[primaryIdx] && optIn.lambdas[primaryIdx].nm != null) {
      var parsedLam = parseFloat(optIn.lambdas[primaryIdx].nm) / 1000.0;
      if (isFinite(parsedLam) && parsedLam > 0.1 && parsedLam < 20.0) lamPriUm = parsedLam;
    }

    var detW = (p.sensorW != null && isFinite(p.sensorW) && p.sensorW > 0) ? +p.sensorW : 36.0;
    var detH = (p.sensorH != null && isFinite(p.sensorH) && p.sensorH > 0) ? +p.sensorH : 24.0;
    var maxImgH = 0.5 * Math.hypot(detW, detH);

    var rawFocus = (p.focusMm != null) ? +p.focusMm : Infinity;
    var finiteFocus = isFinite(rawFocus) && rawFocus > 0 && rawFocus < 1e7;
    var focusMm = finiteFocus ? rawFocus : Infinity;
    var defocusMm = (p.defocusMm != null && isFinite(p.defocusMm)) ? +p.defocusMm : 0.0;
    var usePol = !!p.usePol;
    var useHardAp = (p.useHardAp === undefined) ? true : !!p.useHardAp;

    // 基准无限远物理全开光阑半径（决定机械全开光阑上限）
    var optInfBase = Object.assign({}, optIn, {
      stopIdx: istop,
      objDist: Infinity,
      defocus: 0
    });
    if (!optInfBase.lambdas || !optInfBase.lambdas.length) {
      optInfBase.lambdas = [{ nm: lamPriUm * 1000.0, w: 1 }];
      optInfBase.primary = 0;
    }

    // 先检查是否存在真实内对焦/浮动对焦群
    var cam = _detectFocusCam(p.lensRecord || null, p.cfgIdx, surfsBase);

    // 用于标定基准机械全开光阑半径的系统（有凸轮时取 INF 节点，否则取当前基准）
    var surfsRefInf = surfsBase;
    if (cam) {
      var infVec0 = _evalFocusCam(cam, cam.u[0]);
      var infApplied0 = _applyCamToSurfs(surfsBase, cam, infVec0);
      if (infApplied0.minGap >= 0.02) surfsRefInf = infApplied0.surfs;
    }
    var sysInfRef = OPT.buildSystem(surfsRefInf, optInfBase);
    var stopRFullRef = (sysInfRef.sdStop > 0 && isFinite(sysInfRef.sdStop))
      ? sysInfRef.sdStop
      : Math.max(0.5, (sysInfRef.epd * 0.5) * Math.abs(sysInfRef.pupilMag || 1.0));
    var fnoInfRef = (isFinite(sysInfRef.fno) && sysInfRef.fno > 0) ? sysInfRef.fno : (optIn.fno || 2.8);

    // 估算目标缩放比例，用于对焦迭代时按当前工作光圈追迹（考虑球差焦移）
    var preScale = 1.0;
    if (p.fno != null && isFinite(p.fno) && p.fno > 0 && p.fno > fnoInfRef) {
      preScale = Math.max(0.02, Math.min(1.0, fnoInfRef / p.fno));
    }

    /* ---------- 步骤 1：自动对焦驱动（真内对焦群 vs 整组对焦 unit） ---------- */
    var surfs = _cloneSurfaces(surfsBase);
    var focusMode = 'unit';
    var zImager = surfs[ns - 1].T + defocusMm;
    var groupSolved = false;

    if (cam) {
      var grp = _solveGroupFocus(OPT, surfsBase, cam, lamPriUm, istop, focusMm, stopRFullRef, preScale);
      if (grp.ok) {
        // 若有限物距远超机械限位导致残差过大（> 0.3 mm），仍保留群对焦并微调像面兜底防止严重失焦
        surfs = grp.surfs;
        focusMode = 'group';
        groupSolved = true;
        if (Math.abs(grp.dzResid) > 0.3 && finiteFocus) {
          // 机械限位外补充最小残差（不改内部气隙，仅在 zImager 补偿）
          zImager = surfs[ns - 1].T + grp.dzResid + defocusMm;
        } else {
          zImager = surfs[ns - 1].T + defocusMm;
        }
      }
    }

    if (!groupSolved) {
      focusMode = 'unit';
      var tLastOrig = surfs[ns - 1].T;
      if (finiteFocus) {
        // 有限物距：精确近轴初值 + 实光线多环带最小 RMS 最佳像面
        var pxFin = _paraxAxisTrace(OPT, surfs, lamPriUm, istop, focusMm);
        var rEPFin = (stopRFullRef * preScale) / Math.max(Math.abs(pxFin.yAtStop), 1e-5);
        var epFac = Math.abs(1.0 + pxFin.epZ / focusMm);
        if (epFac > 0.05 && epFac < 200.0) rEPFin *= epFac;

        var axFin = _axialBestFocus(OPT, surfs, lamPriUm, istop, focusMm, pxFin.epZ, rEPFin, stopRFullRef * preScale);
        var bfdBest = pxFin.bfdParax;
        if (axFin.ok && isFinite(axFin.zBest)) {
          // 护栏：实光线最佳焦面应与近轴解处于同一物理区域
          var sanitySpan = Math.max(60.0, Math.abs(pxFin.efl) * 0.6);
          if (!isFinite(pxFin.bfdParax) || Math.abs(axFin.zBest - pxFin.bfdParax) < sanitySpan) {
            bfdBest = axFin.zBest;
          }
        }
        if (!isFinite(bfdBest)) bfdBest = tLastOrig;

        var bfdTarget = bfdBest + defocusMm;
        if (bfdTarget > 0.05) {
          // 等效整组前伸 unit 对焦：把增量加到最末面厚度
          surfs[ns - 1].T = bfdTarget;
          zImager = bfdTarget;
        } else {
          // 增量为负或不合理时保留原面厚度，把像面偏移放到 zImager（defocus）
          surfs[ns - 1].T = tLastOrig;
          zImager = bfdTarget;
        }
      } else {
        // 无限远：若传入的 sys 本身处于有限物距结构（与无限远明显失焦），自动对回无限远；否则保留原设计像面
        var origFinite = isFinite(sys.objDist) && sys.objDist > 0 && sys.objDist < 1e7;
        if (origFinite) {
          var pxInf = _paraxAxisTrace(OPT, surfs, lamPriUm, istop, Infinity);
          var rEPInf = (stopRFullRef * preScale) / Math.max(Math.abs(pxInf.pupilMag), 1e-5);
          var axInf = _axialBestFocus(OPT, surfs, lamPriUm, istop, Infinity, pxInf.epZ, rEPInf, stopRFullRef * preScale);
          var bfdInfBest = (axInf.ok && isFinite(axInf.zBest)) ? axInf.zBest : pxInf.bfdParax;
          if (isFinite(bfdInfBest) && bfdInfBest + defocusMm > 0.05) {
            surfs[ns - 1].T = bfdInfBest + defocusMm;
            zImager = bfdInfBest + defocusMm;
          } else {
            zImager = (isFinite(bfdInfBest) ? bfdInfBest : tLastOrig) + defocusMm;
          }
        } else {
          var zTargetInf = tLastOrig + defocusMm;
          if (defocusMm !== 0.0 && zTargetInf > 0.05) {
            surfs[ns - 1].T = zTargetInf;
            zImager = zTargetInf;
          } else {
            zImager = zTargetInf;
          }
        }
      }
    }

    /* ---------- 步骤 2：最终近轴一阶量、全开/工作 F/#、光阑半径、入瞳 ---------- */
    var pxNow = _paraxAxisTrace(OPT, surfs, lamPriUm, istop, focusMm);
    var efl = pxNow.efl;
    var epZ = pxNow.epZ;
    var pupilMag = pxNow.pupilMag;

    // 计算当前对焦后的全开物理光阑半径 stopRFull、全开入瞳半径 epRFull 与全开工作 F/# fnoFullOpen
    var optCurrFull = Object.assign({}, optInfBase, {
      objDist: finiteFocus ? focusMm : Infinity,
      defocus: 0
    });
    var sysCurrFull = OPT.buildSystem(surfs, optCurrFull);
    if (sys.vig && !sysCurrFull.vig) sysCurrFull.vig = sys.vig;

    var stopRFull, epRFull, fnoFullOpen;
    if (!finiteFocus) {
      // 无限远：与 OPT.firstOrder / OPT.buildSystem 严格一致
      fnoFullOpen = (isFinite(sysCurrFull.fno) && sysCurrFull.fno > 0) ? sysCurrFull.fno : fnoInfRef;
      epRFull = (isFinite(sysCurrFull.epd) && sysCurrFull.epd > 0)
        ? (0.5 * sysCurrFull.epd)
        : (Math.abs(efl) / (2.0 * fnoFullOpen));
      stopRFull = (sysCurrFull.sdStop > 0 && isFinite(sysCurrFull.sdStop))
        ? sysCurrFull.sdStop
        : (epRFull * Math.abs(pupilMag));
    } else {
      // 有限物距：保持机械全开物理光阑半径 stopRFull，由精确有限共轭近轴角导出全开工作 F/#
      stopRFull = (surfs[istop].sd > 0 && isFinite(surfs[istop].sd))
        ? surfs[istop].sd
        : stopRFullRef;
      var kScale = stopRFull / Math.max(Math.abs(pxNow.yAtStop), 1e-6);
      var uImgEdge = Math.abs(kScale * pxNow.uImg);
      if (isFinite(uImgEdge) && uImgEdge > 1e-7) {
        fnoFullOpen = 1.0 / (2.0 * uImgEdge);
      } else {
        fnoFullOpen = (isFinite(sysCurrFull.fno) && sysCurrFull.fno > 0) ? sysCurrFull.fno : fnoInfRef;
      }
      var zRelFactor = Math.abs(1.0 + epZ / focusMm);
      epRFull = (zRelFactor > 0.05 && zRelFactor < 200.0)
        ? (kScale * zRelFactor)
        : (stopRFull / Math.max(Math.abs(pupilMag), 1e-5));
      if (!isFinite(epRFull) || epRFull <= 0) {
        epRFull = Math.abs(efl) / Math.max(2.0 * fnoFullOpen, 1e-4);
      }
    }

    if (!isFinite(fnoFullOpen) || fnoFullOpen <= 0) fnoFullOpen = 2.8;
    if (!isFinite(stopRFull) || stopRFull <= 0) stopRFull = Math.max(0.5, Math.abs(efl) / (2.0 * fnoFullOpen));
    if (!isFinite(epRFull) || epRFull <= 0) epRFull = Math.max(0.5, stopRFull / Math.max(Math.abs(pupilMag), 1e-4));

    // 用户收光圈（不得开大超过全开孔径，即 targetFno >= fnoFullOpen * 0.999）
    var targetFno = fnoFullOpen;
    if (p.fno != null && isFinite(p.fno) && p.fno > 0) {
      targetFno = Math.max(+p.fno, fnoFullOpen * 0.999);
    }
    var apRatio = Math.min(1.0, fnoFullOpen / targetFno);
    var stopR = stopRFull * apRatio;
    var wfno = fnoFullOpen / Math.max(apRatio, 1e-9);
    var epRParax = epRFull * apRatio;

    // 采样圆半径 epSd = max(epR_parax, epR_chief_margin) * 1.15（且 >= 1.0 mm）
    // 兼顾广角/大瞳像差镜头边缘主光线在近轴入瞳面的偏心，避免截断同时避免过度浪费光线
    var epRChiefMargin = epRParax;
    if (Math.abs(efl) < 28.0) {
      epRChiefMargin = Math.max(epRChiefMargin, epRParax * 1.12);
    }
    var maxFovDeg = Math.atan(maxImgH / Math.max(Math.abs(efl), 1.0)) * (180.0 / Math.PI);
    if (maxFovDeg > 5.0 && maxFovDeg < 72.0 && typeof OPT.aim === 'function') {
      try {
        var chiefMid = OPT.aim(sysCurrFull, 0.65 * maxFovDeg, 0.0, 0.0, lamPriUm);
        if (chiefMid && isFinite(chiefMid.ey)) {
          var shift = Math.min(Math.abs(chiefMid.ey), 0.55 * epRParax);
          epRChiefMargin = Math.max(epRChiefMargin, epRParax + shift);
        }
      } catch (_e) { /* 忽略极端广角瞄准失败 */ }
    }
    var epSd = Math.max(Math.max(epRParax, epRChiefMargin) * 1.15, 1.0);
    if (!isFinite(epSd) || epSd <= 0) epSd = Math.max(epRParax * 1.15, 1.0);

    // 多边形光圈叶片几何
    var nBlades = (p.nBlades != null && isFinite(p.nBlades) && p.nBlades >= 3) ? Math.floor(p.nBlades) : 0;
    var bladeRotRad = ((p.bladeRotDeg != null && isFinite(p.bladeRotDeg)) ? +p.bladeRotDeg : 0.0) * Math.PI / 180.0;
    var sector = nBlades >= 3 ? (TWO_PI / nBlades) : 0.0;
    var rCirc = nBlades >= 3 ? (stopR / Math.cos(0.5 * sector)) : stopR;
    var rCirc2 = rCirc * rCirc;

    /* ---------- 步骤 3：128 波长折射率表 nTable & 比值表 muTable ---------- */
    var spec = buildSpectralTables(128);
    var nWl = spec.nWl;
    var lambdasNm = spec.lambdasNm;
    var lambdasUm = spec.lambdasUm;
    var lambdasMm = spec.lambdasMm;

    var nTable64 = new Float64Array((ns + 1) * nWl);
    var nTable = new Float32Array((ns + 1) * nWl);
    for (var w0 = 0; w0 < nWl; w0++) {
      nTable64[w0] = 1.0;
      nTable[w0] = 1.0;
    }

    for (var s = 0; s < ns; s++) {
      var surfS = surfs[s];
      var baseOff = (s + 1) * nWl;
      var nPriS = _safeRefrIndex(surfS, lamPriUm);
      for (var w = 0; w < nWl; w++) {
        var nv = _safeRefrIndex(surfS, lambdasUm[w], lamPriUm);
        if (!isFinite(nv) || nv <= 0.5) nv = nPriS;
        nTable64[baseOff + w] = nv;
        nTable[baseOff + w] = nv;
      }
    }

    var isRefr = new Uint8Array(ns);
    var muTable64 = new Float64Array(ns * nWl);
    var muTable = new Float32Array(ns * nWl);

    for (var s2 = 0; s2 < ns; s2++) {
      var maxDiff = 0.0;
      var prevOff = s2 * nWl;
      var currOff = (s2 + 1) * nWl;
      var muOff = s2 * nWl;
      for (var w2 = 0; w2 < nWl; w2++) {
        var n1 = nTable64[prevOff + w2];
        var n2 = nTable64[currOff + w2];
        var d = Math.abs(n1 - n2);
        if (d > maxDiff) maxDiff = d;
        var mu = n1 / n2;
        muTable64[muOff + w2] = mu;
        muTable[muOff + w2] = mu;
      }
      var hasDoe = !!(surfs[s2].doe && surfs[s2].doe.b && surfs[s2].doe.b.length > 0);
      // 补充契约：若 doeCount[s] > 0，即使前后同为空气也置 isRefr[s] = 1
      isRefr[s2] = (maxDiff >= 1e-7 || hasDoe) ? 1 : 0;
    }

    /* ---------- 步骤 4：通光孔径与 64 点椭圆渐晕 LUT ---------- */
    var hardAp = null;
    if (useHardAp && typeof OPT.hardApertures === 'function') {
      hardAp = OPT.hardApertures({ surfaces: surfs, stopIdx: istop }, optIn);
    }

    var sd2 = new Float32Array(ns);
    var minSd2 = new Float32Array(ns);
    var hasVig = 0;
    var vigMode = 'aperture';
    var vigInvTanMax = 1.0;
    var vigLut = new Float32Array(VIG_LUT_N * 3);

    if (hardAp) {
      vigMode = 'aperture';
      hasVig = 0;
      for (var s3 = 0; s3 < ns; s3++) {
        if (s3 === istop) {
          sd2[s3] = 0.0;
        } else {
          var apR = hardAp[s3];
          sd2[s3] = (apR != null && isFinite(apR) && apR > 0) ? (apR * apR) : 0.0;
        }
      }
    } else {
      vigMode = 'ellipse';
      var vigBuilt = _buildVigLut(OPT, sysCurrFull, lamPriUm, stopRFull, pupilMag, maxImgH, efl);
      hasVig = vigBuilt.hasVig;
      vigInvTanMax = vigBuilt.vigInvTanMax;
      vigLut = vigBuilt.vigLut;
      for (var s4 = 0; s4 < ns; s4++) sd2[s4] = 0.0;
    }

    /* ---------- 步骤 5：面型、归一化非球面与 DOE 系数池打包 ---------- */
    var curv = new Float32Array(ns);
    var conic = new Float32Array(ns);
    var thi = new Float32Array(ns);
    var curv64 = new Float64Array(ns);
    var conic64 = new Float64Array(ns);
    var thi64 = new Float64Array(ns);

    var surfType = new Uint8Array(ns);
    var asphOffset = new Uint32Array(ns);
    var asphCount = new Uint32Array(ns);
    var asphScale = new Float32Array(ns);
    var doeOffset = new Uint32Array(ns);
    var doeCount = new Uint32Array(ns);

    var asphList = [];
    var doeList = [];

    for (var s5 = 0; s5 < ns; s5++) {
      var sf = surfs[s5];
      var cVal = (sf.R && isFinite(sf.R)) ? (1.0 / sf.R) : 0.0;
      var kVal = (sf.k != null && isFinite(sf.k)) ? +sf.k : 0.0;
      var tVal = (sf.T != null && isFinite(sf.T)) ? +sf.T : 0.0;

      curv64[s5] = cVal;
      conic64[s5] = kVal;
      thi64[s5] = tVal;
      curv[s5] = cVal;
      conic[s5] = kVal;
      thi[s5] = tVal;

      var hasOdd = !!(sf.aspo && sf.aspo.length > 0);
      var hasEven = !hasOdd && !!(sf.asph && sf.asph.length > 0);
      var hasConic = Math.abs(kVal) > 1e-12;
      var hasDoeS = !!(sf.doe && sf.doe.b && sf.doe.b.length > 0);

      // 补充契约：surfType 仅表示基底面型（0=球/平, 1=圆锥/偶次, 2=圆锥/奇次）
      if (hasOdd) surfType[s5] = 2;
      else if (hasEven || hasConic) surfType[s5] = 1;
      else surfType[s5] = 0;

      var radHint = Math.max(
        1.0,
        stopRFull,
        (optIn.sdDraw && optIn.sdDraw[s5]) || 0,
        (hardAp && hardAp[s5]) || 0,
        sf.sd || 0
      );
      var scaleS = _selectAsphScale(sf, radHint);
      asphScale[s5] = scaleS;

      asphOffset[s5] = asphList.length;
      if (hasOdd) {
        var O = sf.aspo;
        asphCount[s5] = O.length;
        for (var j1 = 0; j1 < O.length; j1++) {
          asphList.push(O[j1] * Math.pow(scaleS, j1 + 1));
        }
      } else if (hasEven) {
        var A = sf.asph;
        asphCount[s5] = A.length;
        for (var j2 = 0; j2 < A.length; j2++) {
          asphList.push(A[j2] * Math.pow(scaleS, 4 + 2 * j2));
        }
      } else {
        asphCount[s5] = 0;
      }

      doeOffset[s5] = doeList.length;
      if (hasDoeS) {
        var B = sf.doe.b;
        doeCount[s5] = B.length;
        for (var j3 = 0; j3 < B.length; j3++) {
          doeList.push(B[j3] * Math.pow(scaleS, 2 + 2 * j3));
        }
      } else {
        doeCount[s5] = 0;
      }
    }

    var asphLen = Math.max(1, asphList.length);
    var doeLen = Math.max(1, doeList.length);
    var asphPool64 = new Float64Array(asphLen);
    var asphPool = new Float32Array(asphLen);
    for (var ai = 0; ai < asphList.length; ai++) {
      asphPool64[ai] = asphList[ai];
      asphPool[ai] = asphList[ai];
    }

    var doePool64 = new Float64Array(doeLen);
    var doePool = new Float32Array(doeLen);
    for (var di = 0; di < doeList.length; di++) {
      doePool64[di] = doeList[di];
      doePool[di] = doeList[di];
    }

    return {
      ns: ns,
      nWl: nWl,
      lambdasNm: lambdasNm,
      lambdasMm: lambdasMm,
      wlInvCdfGpu: spec.wlInvCdfGpu,
      wlInvCdfCpu: spec.wlInvCdfCpu,

      curv: curv,
      conic: conic,
      thi: thi,
      sd2: sd2,
      minSd2: minSd2,
      surfType: surfType,
      asphOffset: asphOffset,
      asphCount: asphCount,
      asphScale: asphScale,
      doeOffset: doeOffset,
      doeCount: doeCount,
      asphPool: asphPool,
      doePool: doePool,
      isRefr: isRefr,
      muTable: muTable,
      nTable: nTable,

      curv64: curv64,
      conic64: conic64,
      thi64: thi64,
      asphPool64: asphPool64,
      doePool64: doePool64,
      muTable64: muTable64,
      nTable64: nTable64,

      istop: istop,
      stopR: stopR,
      nBlades: nBlades,
      bladeRotRad: bladeRotRad,
      sector: sector,
      rCirc2: rCirc2,
      zImager: zImager,
      usePol: usePol,
      epZ: epZ,
      epSd: epSd,
      hasVig: hasVig,
      vigInvTanMax: vigInvTanMax,
      vigLut: vigLut,
      sceneZOff: 0,

      efl: efl,
      wfno: wfno,
      fnoFullOpen: fnoFullOpen,
      focusMode: focusMode,
      focusMm: focusMm,
      detW: detW,
      detH: detH,
      vigMode: vigMode,
      maxImgH: maxImgH,
      surfacesSnapshot: surfs
    };
  }

  /* --------------------------------------------------------------------------
     轻量双精度单光线追迹（直接基于 ShotLensPack，支持全部面型含奇次与 DOE）
     用于 probeFocusAtUV 真实畸变与呼吸效应主光线反演
     -------------------------------------------------------------------------- */
  function _evalPackSagSlope(pack, s, r2, r, out) {
    var c = pack.curv64[s];
    var k = pack.conic64[s];
    var z = 0.0, d = 0.0;
    if (c !== 0.0) {
      var rad = 1.0 - (1.0 + k) * c * c * r2;
      if (rad <= 1e-12) { out[0] = NaN; out[1] = NaN; return false; }
      var sq = Math.sqrt(rad);
      z = (c * r2) / (1.0 + sq);
      d = (c * r) / sq;
    }

    var stype = pack.surfType[s];
    var cnt = pack.asphCount[s];
    if (cnt > 0) {
      var off = pack.asphOffset[s];
      var sc = pack.asphScale[s];
      var invSc = 1.0 / sc;
      var rho = r * invSc;
      var rho2 = rho * rho;
      var pool = pack.asphPool64;

      if (stype === 1) {
        var pe = pool[off + cnt - 1];
        var de = (4 + 2 * (cnt - 1)) * pe;
        for (var j = cnt - 2; j >= 0; j--) {
          var aj = pool[off + j];
          pe = pe * rho2 + aj;
          de = de * rho2 + (4 + 2 * j) * aj;
        }
        var rho3 = rho2 * rho;
        z += pe * (rho3 * rho);
        d += (de * rho3) * invSc;
      } else if (stype === 2) {
        var po = pool[off + cnt - 1];
        var ddo = cnt * po;
        for (var j2 = cnt - 2; j2 >= 0; j2--) {
          var oj = pool[off + j2];
          po = po * rho + oj;
          ddo = ddo * rho + (j2 + 1) * oj;
        }
        z += po * rho;
        d += ddo * invSc;
      }
    }

    out[0] = z;
    out[1] = d;
    return isFinite(z) && isFinite(d);
  }

  function _traceChiefPack64(pack, px, py, pz, dx, dy, dz, iwl) {
    var ns = pack.ns;
    var nWl = pack.nWl;
    var ss = [0.0, 0.0];

    for (var s = 0; s < ns; s++) {
      if (s > 0) pz -= pack.thi64[s - 1];
      var c = pack.curv64[s];
      var k = pack.conic64[s];
      var stype = pack.surfType[s];
      var qx, qy, qz, r2, r;

      // 先平移到切平面避免远物距二次方程精度损失
      var tPre = 0.0;
      var lx = px, ly = py, lz = pz;
      if (lz !== 0.0 && Math.abs(dz) >= 1e-12) {
        tPre = -lz / dz;
        lx += tPre * dx;
        ly += tPre * dy;
        lz = 0.0;
      }

      var t = 0.0;
      var hasConicRoot = false;
      if (Math.abs(c) < 1e-15) {
        if (Math.abs(dz) < 1e-14) return null;
        t = -lz / dz;
        hasConicRoot = true;
      } else {
        var A = c * (dx * dx + dy * dy + (1.0 + k) * dz * dz);
        var B = 2.0 * (c * (lx * dx + ly * dy + (1.0 + k) * lz * dz) - dz);
        var C = c * (lx * lx + ly * ly + (1.0 + k) * lz * lz) - 2.0 * lz;
        if (Math.abs(A) < 1e-14) {
          if (Math.abs(B) >= 1e-16) { t = -C / B; hasConicRoot = true; }
        } else {
          var disc = B * B - 4.0 * A * C;
          if (disc >= 0.0) {
            var sq = Math.sqrt(disc);
            var q = -0.5 * (B + (B >= 0.0 ? sq : -sq));
            var t1 = q / A;
            var t2 = Math.abs(q) < 1e-300 ? t1 : (C / q);
            t = Math.abs(t1) < Math.abs(t2) ? t1 : t2;
            if (t1 !== t2 && dz < WIDE_COS) {
              var loR = Math.min(t1, t2), hiR = Math.max(t1, t2);
              var t0 = -tPre;
              if (loR > t0 + 1e-9 * (1.0 + Math.abs(t0)) &&
                  1.0 - (1.0 + k) * c * (lz + loR * dz) > 0.0 &&
                  1.0 - (1.0 + k) * c * (lz + hiR * dz) > 0.0) {
                t = loR;
              }
            }
            hasConicRoot = isFinite(t);
          }
        }
      }

      if (stype === 0 || pack.asphCount[s] === 0) {
        if (!hasConicRoot) return null;
        qx = lx + t * dx;
        qy = ly + t * dy;
        qz = lz + t * dz;
        r2 = qx * qx + qy * qy;
        r = Math.sqrt(r2);
      } else {
        if (!hasConicRoot) t = 0.0;
        var ok = false;
        for (var it = 0; it < 32; it++) {
          qx = lx + t * dx;
          qy = ly + t * dy;
          qz = lz + t * dz;
          r2 = qx * qx + qy * qy;
          r = Math.sqrt(r2);
          if (!_evalPackSagSlope(pack, s, r2, r, ss)) break;
          var f = qz - ss[0];
          if (Math.abs(f) < 1e-11) { ok = true; break; }
          var drdt = r > 1e-12 ? (qx * dx + qy * dy) / r : 0.0;
          var fp = dz - ss[1] * drdt;
          if (Math.abs(fp) < 1e-14) break;
          t -= f / fp;
          if (!isFinite(t)) break;
        }
        if (!ok) return null;
        qx = lx + t * dx;
        qy = ly + t * dy;
        qz = lz + t * dz;
        r2 = qx * qx + qy * qy;
        r = Math.sqrt(r2);
      }

      // 折射 / DOE 衍射偏折
      if (pack.isRefr[s]) {
        var nx = 0.0, ny = 0.0, nz = 1.0;
        if (stype === 0) {
          if (Math.abs(c) >= 1e-15) {
            nx = -c * qx;
            ny = -c * qy;
            nz = 1.0 - c * qz;
            var invNl = 1.0 / Math.sqrt(nx * nx + ny * ny + nz * nz);
            nx *= invNl; ny *= invNl; nz *= invNl;
          }
        } else {
          if (!_evalPackSagSlope(pack, s, r2, r, ss)) return null;
          var ds = ss[1];
          if (r > 1e-12) {
            nx = -ds * qx / r;
            ny = -ds * qy / r;
          }
          var invN2 = 1.0 / Math.sqrt(nx * nx + ny * ny + 1.0);
          nx *= invN2; ny *= invN2; nz = invN2;
        }
        // 确保法线指向 +z（与 optics.js 保持一致）
        if (nz < 0.0) { nx = -nx; ny = -ny; nz = -nz; }

        var doeCnt = pack.doeCount[s];
        if (doeCnt > 0) {
          var n1 = pack.nTable64[s * nWl + iwl];
          var n2 = pack.nTable64[(s + 1) * nWl + iwl];
          var sc = pack.asphScale[s];
          var invSc2 = 1.0 / (sc * sc);
          var rho2 = r2 * invSc2;
          var dOff = pack.doeOffset[s];
          var dPool = pack.doePool64;
          var dp = (2 * doeCnt) * dPool[dOff + doeCnt - 1];
          for (var bi = doeCnt - 2; bi >= 0; bi--) {
            dp = dp * rho2 + (2 * (bi + 1)) * dPool[dOff + bi];
          }
          var dphOverR = dp * invSc2;
          var gx = dphOverR * qx;
          var gy = dphOverR * qy;
          var gk = (pack.lambdasNm[iwl] * 1e-6) / TWO_PI;
          var tx = n1 * dx + gk * gx;
          var ty = n1 * dy + gk * gy;
          var tz = n1 * dz;
          var tn = tx * nx + ty * ny + tz * nz;
          tx -= tn * nx;
          ty -= tn * ny;
          tz -= tn * nz;
          var nn2 = n2 * n2 - (tx * tx + ty * ty + tz * tz);
          if (nn2 < 0.0) return null;
          var nnr = Math.sqrt(nn2);
          dx = (tx + nnr * nx) / n2;
          dy = (ty + nnr * ny) / n2;
          dz = (tz + nnr * nz) / n2;
        } else {
          var mu = pack.muTable64[s * nWl + iwl];
          var ci = dx * nx + dy * ny + dz * nz;
          var ct2 = 1.0 - mu * mu * (1.0 - ci * ci);
          if (ct2 < 0.0) return null;
          var fSnell = Math.sqrt(ct2) - mu * ci;
          dx = mu * dx + fSnell * nx;
          dy = mu * dy + fSnell * ny;
          dz = mu * dz + fSnell * nz;
        }
      }

      px = qx; py = qy; pz = qz;
    }

    if (Math.abs(dz) < 1e-12) return null;
    var dzImg = (pack.zImager - pz) / dz;
    return [px + dzImg * dx, py + dzImg * dy];
  }

  /* --------------------------------------------------------------------------
     3. SHOT_OPTICS.probeFocusAtUV(lensPack, sceneData, u, v)
     点击画面测深对焦：
       - 从 (u, v) ∈ [0,1]^2 算目标传感器坐标 (ix, iy)
       - 真实主光线牛顿反演（含畸变与呼吸效应修正，失败自动回退针孔近似）得 (tanX, tanY)
       - 遍历 sceneData.occLayers（从前景到背景 nOccLayers-1 → 0），3×3 中值滤波取命中深度
       - 若命中层深度与初始参考面差 > 25mm，再做第二遍视差精修
     返回 { ok, focusMm, layerIndex, layerName, zMm }
     -------------------------------------------------------------------------- */
  function _pickPrimaryWlIdx(pack) {
    var lams = pack.lambdasNm;
    var bestI = 0, bestD = Infinity;
    for (var i = 0; i < lams.length; i++) {
      var d = Math.abs(lams[i] - 587.5618);
      if (d < bestD) { bestD = d; bestI = i; }
    }
    return bestI;
  }

  function _invertSensorUVToTan(pack, u, v, refZMm) {
    var detW = pack.detW || 36.0;
    var detH = pack.detH || 24.0;
    var xsT = (u - 0.5) * detW;
    var ysT = (v - 0.5) * detH;

    var efl = (isFinite(pack.efl) && Math.abs(pack.efl) > 0.5) ? pack.efl : 50.0;
    var tanH0 = (0.5 * detW) / Math.abs(efl);
    var tx = xsT / efl;
    var ty = ysT / efl;

    if (!pack || !pack.curv64 || !pack.ns) return [tx, ty];

    var iwl = _pickPrimaryWlIdx(pack);
    var DRef = (isFinite(refZMm) && refZMm > 50.0 && refZMm < 5e5) ? refZMm : 1e6;
    var sceneZOff = isFinite(pack.sceneZOff) ? pack.sceneZOff : 0.0;
    var zObj = Math.min(-50.0, -DRef + sceneZOff);
    var epZ = isFinite(pack.epZ) ? pack.epZ : 0.0;

    function traceTan(txi, tyi) {
      var ox = -DRef * txi;
      var oy = -DRef * tyi;
      var vx = -ox;
      var vy = -oy;
      var vz = epZ - zObj;
      var vn = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (vn < 1e-12) return null;
      if (vz < 0.0) vn = -vn;
      return _traceChiefPack64(pack, ox, oy, zObj, vx / vn, vy / vn, vz / vn, iwl);
    }

    var eps = Math.max(1e-4, 0.004 * Math.max(tanH0, 0.05));
    var stepLim = 0.6 * Math.max(tanH0, 0.1);

    for (var iter = 0; iter < 5; iter++) {
      var p0 = traceTan(tx, ty);
      var px = traceTan(tx + eps, ty);
      var py = traceTan(tx, ty + eps);
      if (!p0 || !px || !py) break;

      var fx = p0[0] - xsT;
      var fy = p0[1] - ysT;
      if (Math.hypot(fx, fy) < 0.005) break; // 传感器误差 < 5 µm

      var j00 = (px[0] - p0[0]) / eps;
      var j10 = (px[1] - p0[1]) / eps;
      var j01 = (py[0] - p0[0]) / eps;
      var j11 = (py[1] - p0[1]) / eps;
      var det = j00 * j11 - j01 * j10;
      if (!isFinite(det) || Math.abs(det) < 1e-10) break;

      var dtx = (j11 * fx - j01 * fy) / det;
      var dty = (-j10 * fx + j00 * fy) / det;
      if (!isFinite(dtx) || !isFinite(dty)) break;
      if (dtx > stepLim) dtx = stepLim; else if (dtx < -stepLim) dtx = -stepLim;
      if (dty > stepLim) dty = stepLim; else if (dty < -stepLim) dty = -stepLim;
      tx -= dtx;
      ty -= dty;
    }

    return [tx, ty];
  }

  function _median(vals) {
    vals.sort(function (a, b) { return a - b; });
    var m = vals.length >>> 1;
    return (vals.length & 1) ? vals[m] : 0.5 * (vals[m - 1] + vals[m]);
  }

  function _resolveLayerUV(L, sceneData, tanX, tanY, W, H) {
    var invAovH = (L.invAovH != null) ? L.invAovH : L.inv_aov_h;
    var invAovV = (L.invAovV != null) ? L.invAovV : L.inv_aov_v;
    if (isFinite(invAovH) && invAovH !== 0) {
      if (!isFinite(invAovV) || invAovV === 0) invAovV = invAovH * (W / Math.max(H, 1));
      if (invAovH < 0) {
        // Rectilinear: invAovH = -1/(2*tanHH), invAovV = -1/(2*tanHV)
        return [0.5 + tanX * (-invAovH), 0.5 + tanY * (-invAovV)];
      }
      // Equiangular: invAovH = 1/aovH_rad, invAovV = 1/aovV_rad
      return [0.5 + Math.atan(tanX) * invAovH, 0.5 + Math.atan(tanY) * invAovV];
    }

    var txMin = (L.txMin != null) ? L.txMin : L.tx_min;
    var txMax = (L.txMax != null) ? L.txMax : L.tx_max;
    var tyMin = (L.tyMin != null) ? L.tyMin : L.ty_min;
    var tyMax = (L.tyMax != null) ? L.tyMax : L.ty_max;
    if (isFinite(txMin) && isFinite(txMax) && txMax > txMin &&
        isFinite(tyMin) && isFinite(tyMax) && tyMax > tyMin) {
      return [(tanX - txMin) / (txMax - txMin), (tanY - tyMin) / (tyMax - tyMin)];
    }

    var tanHH = (L.tanHH != null) ? L.tanHH : (sceneData && sceneData.tanHH);
    if (isFinite(tanHH) && tanHH > 0) {
      var tanHV = (L.tanHV != null) ? L.tanHV : (tanHH * (H / Math.max(W, 1)));
      return [0.5 + tanX / (2.0 * tanHH), 0.5 + tanY / (2.0 * tanHV)];
    }

    var aovH = (L.aovHRad != null) ? L.aovHRad : (sceneData && sceneData.aovHRad);
    if (isFinite(aovH) && aovH > 0) {
      var aovV = (L.aovVRad != null) ? L.aovVRad : (aovH * (H / Math.max(W, 1)));
      return [0.5 + Math.atan(tanX) / aovH, 0.5 + Math.atan(tanY) / aovV];
    }

    return null;
  }

  function _lookupOccLayers(sceneData, tanX, tanY) {
    var layers = (sceneData && (sceneData.occLayers || sceneData.layers)) || [];
    var nLayers = layers.length;
    var sharedZ = sceneData && (sceneData.occZBuf || sceneData.occ_z_buf);
    var sharedA = sceneData && (sceneData.occABuf || sceneData.occ_a_buf);

    for (var li = nLayers - 1; li >= 0; li--) {
      var L = layers[li];
      if (!L) continue;
      if (L.hasMap === 0 || L.hasMap === false || L.has_map === 0) continue;

      var W = L.W || L.w || L.width || 0;
      var H = L.H || L.h || L.height || 0;
      if (W <= 0 || H <= 0) continue;

      var uv = _resolveLayerUV(L, sceneData, tanX, tanY, W, H);
      if (!uv) continue;
      var uLay = uv[0], vLay = uv[1];
      if (uLay < 0.0 || uLay >= 1.0 || vLay < 0.0 || vLay >= 1.0) continue;

      var off = (L.offset != null) ? L.offset : ((L.off != null) ? L.off : 0);
      var zMap = L.zMap || L.z || L.z_map || L.zClean || L.z_clean ||
        (sharedZ ? sharedZ.subarray(off, off + W * H) : null);
      var aMap = L.aMap || L.a || L.a_map || L.aClean || L.a_clean ||
        (sharedA ? sharedA.subarray(off, off + W * H) : null);

      var ix = Math.min(W - 1, Math.max(0, Math.floor(uLay * W)));
      var iy = Math.min(H - 1, Math.max(0, Math.floor(vLay * H)));
      var idx = iy * W + ix;
      var layerName = L.label || L.name || ('Layer ' + li);

      if (!zMap) {
        // 退化平面深度层兼容
        var zConst = (L.zMm != null) ? L.zMm : ((L.zMin != null) ? L.zMin : L.z_min);
        if (isFinite(zConst) && Math.abs(zConst) > 20.0 && Math.abs(zConst) < 5e6) {
          var aConst = aMap ? aMap[idx] : 1.0;
          if (aConst > 0.25) {
            var fmC = Math.abs(zConst);
            return { ok: true, focusMm: fmC, layerIndex: li, layerName: layerName, zMm: -fmC };
          }
        }
        continue;
      }

      var a = aMap ? aMap[idx] : 1.0;
      var z = zMap[idx];
      var validCenter = a > 0.25 && isFinite(z) && Math.abs(z) > 20.0 && Math.abs(z) < 5e6;

      if (validCenter || a > 0.02) {
        // 3×3 邻域中位数过滤消除边缘抗锯齿噪点
        var y0 = Math.max(0, iy - 1), y1 = Math.min(H - 1, iy + 1);
        var x0 = Math.max(0, ix - 1), x1 = Math.min(W - 1, ix + 1);
        var zs = [];
        for (var yy = y0; yy <= y1; yy++) {
          var rowOff = yy * W;
          for (var xx = x0; xx <= x1; xx++) {
            var k = rowOff + xx;
            var ak = aMap ? aMap[k] : 1.0;
            var zk = zMap[k];
            if (ak > 0.25 && isFinite(zk) && Math.abs(zk) > 20.0 && Math.abs(zk) < 5e6) {
              zs.push(Math.abs(zk));
            }
          }
        }
        if (zs.length > 0) {
          var fMed = _median(zs);
          return { ok: true, focusMm: fMed, layerIndex: li, layerName: layerName, zMm: -fMed };
        }
        if (validCenter) {
          var fm0 = Math.abs(z);
          return { ok: true, focusMm: fm0, layerIndex: li, layerName: layerName, zMm: -fm0 };
        }
      }
    }
    return null;
  }

  function probeFocusAtUV(lensPack, sceneData, u, v) {
    var uCl = Math.max(0.0, Math.min(0.999999, isFinite(u) ? +u : 0.5));
    var vCl = Math.max(0.0, Math.min(0.999999, isFinite(v) ? +v : 0.5));
    var fallbackMm = (sceneData && isFinite(sceneData.defaultFocusMm) && sceneData.defaultFocusMm > 0)
      ? +sceneData.defaultFocusMm
      : ((lensPack && isFinite(lensPack.focusMm) && lensPack.focusMm > 0 && lensPack.focusMm < 1e7)
          ? lensPack.focusMm : 2000.0);

    if (!lensPack || !sceneData) {
      return { ok: false, focusMm: fallbackMm, layerIndex: -1, layerName: '', zMm: -fallbackMm };
    }

    var refZ = (isFinite(lensPack.focusMm) && lensPack.focusMm > 50.0 && lensPack.focusMm < 5e5)
      ? lensPack.focusMm
      : fallbackMm;

    // Pass 1：按当前对焦面距离反演主光线方向
    var tan1 = _invertSensorUVToTan(lensPack, uCl, vCl, refZ);
    var hit1 = _lookupOccLayers(sceneData, tan1[0], tan1[1]);
    if (hit1 && hit1.ok) {
      // Pass 2：若命中层深度与初始参考面相差 > 25 mm，按命中层深度再精修一次视差与畸变
      if (Math.abs(hit1.focusMm - refZ) > 25.0) {
        var tan2 = _invertSensorUVToTan(lensPack, uCl, vCl, hit1.focusMm);
        var hit2 = _lookupOccLayers(sceneData, tan2[0], tan2[1]);
        if (hit2 && hit2.ok) return hit2;
      }
      return hit1;
    }

    if (sceneData && sceneData.hasBokehLayer) {
      return {
        ok: true,
        focusMm: 13500.0,
        layerIndex: -1,
        layerName: '远景散景光斑 (13.5m)',
        zMm: -13500.0
      };
    }

    return {
      ok: false,
      focusMm: fallbackMm,
      layerIndex: -1,
      layerName: (sceneData && (sceneData.name || sceneData.sceneTag)) || '',
      zMm: -fallbackMm
    };
  }

  return {
    erfApprox: erfApprox,
    buildSpectralTables: buildSpectralTables,
    packLens: packLens,
    probeFocusAtUV: probeFocusAtUV,
    _traceChiefPack64: _traceChiefPack64
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = SHOT_OPTICS;
}
