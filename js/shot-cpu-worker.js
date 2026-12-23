/* ===================================================================
   shot-cpu-worker.js — Web Worker 多核双精度物理光线追迹核心（纯 JS，零外部依赖）
   主页面直接引入时仅定义可序列化函数 SHOT_CPU_WORKER_MAIN，零副作用；
   由 shot-cpu.js 包装为 Blob URL Worker 执行，同时兼容静态站与单文件离线 HTML。
   Node.js 下可直接调用 const core = SHOT_CPU_WORKER_MAIN() 进行同步单测。
   =================================================================== */

var SHOT_CPU_WORKER_MAIN = function () {
  'use strict';

  var TWO_PI = 6.28318530717958647692;
  var INV_TWO_PI = 1.0 / TWO_PI;
  var INV_2_24 = 1.0 / 16777216.0;
  var INV_2_32 = 1.0 / 4294967296.0;
  var FOUR_OVER_PI = 1.2732395447351627;
  var WIDE_COS = Math.cos(80.0 * Math.PI / 180.0);

  var TILE_W = 64;
  var TILE_H = 48;
  var TILE_SIZE = TILE_W * TILE_H;

  var RAY_OK = 0;
  var RAY_MISS = 1;
  var RAY_CLIP = 2;
  var RAY_TIR = 3;
  var RAY_ASPH = 4;

  // 缓存在 Worker 内存中的当前场景（仅切换场景时接收一次）
  var _scene = null;

  // 复用临时小数组，热路径零堆分配
  var _sagOut = new Float64Array(2);
  var _vdOut = new Float64Array(2);
  var _rayOut = new Float64Array(7);
  var _tg = new Float64Array(4);
  var _fg = new Float64Array(4);
  var _ag = new Float64Array(4);
  var _vg = new Uint8Array(4);

  /* ---------- 1. 32-bit 无符号确定性哈希与位反转 ---------- */
  function hash32(x) {
    x = (x + 0x9E3779B9) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x85EBCA6B) >>> 0;
    x = Math.imul(x ^ (x >>> 13), 0xC2B2AE35) >>> 0;
    return (x ^ (x >>> 16)) >>> 0;
  }

  function bitReverse32(v) {
    v = v >>> 0;
    v = ((v & 0x55555555) << 1) | ((v >>> 1) & 0x55555555);
    v = ((v & 0x33333333) << 2) | ((v >>> 2) & 0x33333333);
    v = ((v & 0x0F0F0F0F) << 4) | ((v >>> 4) & 0x0F0F0F0F);
    v = ((v & 0x00FF00FF) << 8) | ((v >>> 8) & 0x00FF00FF);
    return ((v << 16) | (v >>> 16)) >>> 0;
  }

  function gcd(a, b) {
    while (b !== 0) {
      var t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  // 为孤立散景光斑 M×M 网格生成二维互质步长，使渐进第 1 轮即均匀铺满整圆且末轮无重复无遗漏
  function bokehGridStep(mGrid, totalNSub) {
    if (totalNSub <= 2) return 1;
    var stepY = Math.max(1, Math.round(mGrid * 0.61803398875));
    var stepX = Math.max(1, Math.round(mGrid * 0.75487766625));
    var base = Math.max(1, Math.min(totalNSub - 1, (stepY * mGrid + stepX) % totalNSub));
    if (gcd(base, totalNSub) === 1) return base;
    for (var d = 1; d < totalNSub; d++) {
      if (base + d < totalNSub && gcd(base + d, totalNSub) === 1) return base + d;
      if (base - d >= 1 && gcd(base - d, totalNSub) === 1) return base - d;
    }
    return 1;
  }

  /* ---------- 2. 圆锥 + 偶次/扩展奇次非球面矢高与 g = (1/r)*dsag/dr ---------- */
  function asphSagG(stype, c, K, pool, off, cnt, scale, r2, out) {
    var sag = 0.0;
    var g = 0.0;
    if (c !== 0.0) {
      var rad = 1.0 - (1.0 + K) * c * c * r2;
      if (rad <= 1.0e-12) return false;
      var s = Math.sqrt(rad);
      sag = (c * r2) / (1.0 + s);
      g = c / s;
    }

    if (cnt > 0 && pool) {
      var sc = (scale > 0.0) ? scale : 1.0;
      var invS = 1.0 / sc;
      if (stype === 1) {
        // 偶次非球面：pool[off + j] = A_{4+2j} * scale^(4+2j)
        var invS2 = invS * invS;
        var rho2 = r2 * invS2;
        var pSag = pool[off + cnt - 1];
        var pG = (4 + 2 * (cnt - 1)) * pSag;
        for (var j = cnt - 2; j >= 0; j--) {
          var aj = pool[off + j];
          pSag = pSag * rho2 + aj;
          pG = pG * rho2 + (4 + 2 * j) * aj;
        }
        sag += rho2 * rho2 * pSag;
        g += invS2 * rho2 * pG;
      } else if (stype === 2) {
        // 扩展奇次非球面：pool[off + j] = A_{1+j} * scale^(1+j)
        var r = Math.sqrt(r2);
        var rho = r * invS;
        var oSag = pool[off + cnt - 1];
        var oD = cnt * oSag;
        for (var k = cnt - 2; k >= 0; k--) {
          var ok = pool[off + k];
          oSag = oSag * rho + ok;
          oD = oD * rho + (k + 1) * ok;
        }
        sag += rho * oSag;
        if (r > 1.0e-12) {
          g += (oD * invS) / r;
        } else if (cnt >= 2) {
          g += 2.0 * pool[off + 1] * invS * invS;
        }
      }
    }

    if (!isFinite(sag) || !isFinite(g)) return false;
    out[0] = sag;
    out[1] = g;
    return true;
  }

  /* ---------- 3. N 片多边形光圈叶片判定 ---------- */
  function insideDiaphragm(x, y, rIn, nBlades, rotRad, sector, rCirc2) {
    var r2 = x * x + y * y;
    var rIn2 = rIn * rIn;
    if (nBlades < 3) return r2 <= rIn2;
    if (r2 <= rIn2) return true;
    if (r2 > rCirc2) return false;
    var ang = Math.atan2(y, x) - rotRad;
    ang = ang % sector;
    if (ang < 0.0) ang += sector;
    ang -= 0.5 * sector;
    var delta = Math.cos(ang);
    var limitR = rIn / (delta > 1.0e-12 ? delta : 1.0e-12);
    return r2 <= limitR * limitR;
  }

  /* ---------- 4. 2.5D VariDepth 瓦片遮挡 ---------- */
  function sampleVaridepth(
    ox, oy, oz, dx, dy, dz, t,
    W, H, zOff, tileOff,
    occZBuf, occABuf, occTileBuf,
    invAovH, invAovV, out
  ) {
    var pz = oz + t * dz;
    if (pz >= -1.0e-9) return false;
    var invNegZ = -1.0 / pz;
    var px = ox + t * dx;
    var py = oy + t * dy;
    var tanx = -px * invNegZ;
    var tany = -py * invNegZ;
    var u, v;
    if (invAovH < 0.0) {
      // 直线透视投影：invAovH = -1 / (2 * tanHH)
      u = tanx * (-invAovH) + 0.5;
      v = tany * (-invAovV) + 0.5;
    } else {
      // 等角投影：invAovH = 1 / aovH
      u = Math.atan(tanx) * invAovH + 0.5;
      v = Math.atan(tany) * invAovV + 0.5;
    }
    if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) return false;

    var txI = (u * TILE_W) | 0;
    if (txI < 0) txI = 0; else if (txI >= TILE_W) txI = TILE_W - 1;
    var tyI = (v * TILE_H) | 0;
    if (tyI < 0) tyI = 0; else if (tyI >= TILE_H) tyI = TILE_H - 1;
    if (occTileBuf[tileOff + tyI * TILE_W + txI] <= 1.0e-6) return false;

    var xImg = u * W - 0.5;
    if (xImg < 0.0) xImg = 0.0; else if (xImg > W - 1) xImg = W - 1;
    var yImg = v * H - 0.5;
    if (yImg < 0.0) yImg = 0.0; else if (yImg > H - 1) yImg = H - 1;

    var x0 = xImg | 0;
    var y0 = yImg | 0;
    var x1 = x0 + 1 < W ? x0 + 1 : W - 1;
    var y1 = y0 + 1 < H ? y0 + 1 : H - 1;
    var fx = xImg - x0;
    var fy = yImg - y0;
    var fx1 = 1.0 - fx;
    var fy1 = 1.0 - fy;

    var w00 = fx1 * fy1;
    var w10 = fx * fy1;
    var w01 = fx1 * fy;
    var w11 = fx * fy;

    var row0 = zOff + y0 * W;
    var row1 = zOff + y1 * W;
    var a00 = occABuf[row0 + x0];
    var a10 = occABuf[row0 + x1];
    var a01 = occABuf[row1 + x0];
    var a11 = occABuf[row1 + x1];
    var aLoc = w00 * a00 + w10 * a10 + w01 * a01 + w11 * a11;
    if (aLoc <= 1.0e-6) return false;
    if (aLoc > 1.0) aLoc = 1.0;

    var z00 = occZBuf[row0 + x0];
    var z10 = occZBuf[row0 + x1];
    var z01 = occZBuf[row1 + x0];
    var z11 = occZBuf[row1 + x1];

    var vw = 0.0, zSum = 0.0;
    if (a00 > 1.0e-6 && z00 > -1.0e7 && z00 < 1.0e7) { vw += w00; zSum += w00 * z00; }
    if (a10 > 1.0e-6 && z10 > -1.0e7 && z10 < 1.0e7) { vw += w10; zSum += w10 * z10; }
    if (a01 > 1.0e-6 && z01 > -1.0e7 && z01 < 1.0e7) { vw += w01; zSum += w01 * z01; }
    if (a11 > 1.0e-6 && z11 > -1.0e7 && z11 < 1.0e7) { vw += w11; zSum += w11 * z11; }
    if (vw <= 0.0) return false;

    out[0] = pz - (zSum / vw);
    out[1] = aLoc;
    return true;
  }

  function layerTransmittance(
    ox, oy, oz, dx, dy, dz,
    occ, ocIdx, occZBuf, occABuf, occTileBuf
  ) {
    var tOut = 1.0;
    if (Math.abs(dz) < 1.0e-8) return tOut;

    var zMin = occ.zMin;
    var zMax = occ.zMax;
    var invDz = 1.0 / dz;
    var tEn = (zMin - oz) * invDz;
    var tEx = (zMax - oz) * invDz;
    var t0 = tEn < tEx ? tEn : tEx;
    if (t0 < 0.0) t0 = 0.0;
    var t1 = tEn > tEx ? tEn : tEx;
    if (t1 <= t0) return tOut;

    // 切平面 AABB 快速剔除
    var pz0 = -(oz + t0 * dz);
    var pz1 = -(oz + t1 * dz);
    if (pz0 > 1.0e-6 && pz1 > 1.0e-6) {
      var tanx0 = -(ox + t0 * dx) / pz0;
      var tanx1 = -(ox + t1 * dx) / pz1;
      if ((tanx0 > tanx1 ? tanx0 : tanx1) < occ.txMin ||
          (tanx0 < tanx1 ? tanx0 : tanx1) > occ.txMax) {
        return tOut;
      }
      var tany0 = -(oy + t0 * dy) / pz0;
      var tany1 = -(oy + t1 * dy) / pz1;
      if ((tany0 > tany1 ? tany0 : tany1) < occ.tyMin ||
          (tany0 < tany1 ? tany0 : tany1) > occ.tyMax) {
        return tOut;
      }
    }

    var W = occ.w;
    var H = occ.h;
    var zOff = occ.off;
    var tileOff = ocIdx * TILE_SIZE;
    var invAovH = occ.invAovH;
    var invAovV = occ.invAovV;

    var dt = (t1 - t0) / 3.0;
    var zSpan = Math.abs(zMax - zMin) * 1.0e-9;
    var rootTol = zSpan > 1.0e-6 ? zSpan : 1.0e-6;
    var vd = _vdOut;

    for (var j = 0; j < 4; j++) {
      var tj = t0 + j * dt;
      _tg[j] = tj;
      var ok = sampleVaridepth(
        ox, oy, oz, dx, dy, dz, tj,
        W, H, zOff, tileOff, occZBuf, occABuf, occTileBuf,
        invAovH, invAovV, vd
      );
      _vg[j] = ok ? 1 : 0;
      if (ok) {
        _fg[j] = vd[0];
        _ag[j] = vd[1];
        if (Math.abs(vd[0]) <= rootTol) {
          var tr = 1.0 - vd[1];
          tOut *= (tr > 0.0 ? tr : 0.0);
          if (tOut < 1.0e-4) return 0.0;
        }
      }
    }

    for (var k = 0; k < 3; k++) {
      if (_vg[k] && _vg[k + 1] && (_fg[k] * _fg[k + 1] < 0.0)) {
        var bl = _tg[k], br = _tg[k + 1];
        var fl = _fg[k], fr = _fg[k + 1];
        for (var it = 0; it < 6; it++) {
          var tm = 0.5 * (bl + br);
          var vm = sampleVaridepth(
            ox, oy, oz, dx, dy, dz, tm,
            W, H, zOff, tileOff, occZBuf, occABuf, occTileBuf,
            invAovH, invAovV, vd
          );
          if (vm && (fl * vd[0] > 0.0)) { bl = tm; fl = vd[0]; }
          else { br = tm; fr = vm ? vd[0] : fr; }
        }
        var tmF = 0.5 * (bl + br);
        var vh = sampleVaridepth(
          ox, oy, oz, dx, dy, dz, tmF,
          W, H, zOff, tileOff, occZBuf, occABuf, occTileBuf,
          invAovH, invAovV, vd
        );
        if (vh && Math.abs(vd[0]) <= Math.abs(fr - fl) + rootTol) {
          var tr2 = 1.0 - vd[1];
          tOut *= (tr2 > 0.0 ? tr2 : 0.0);
          if (tOut < 1.0e-4) return 0.0;
        }
      }
    }

    return tOut;
  }

  /* ---------- 5. 核心单光线双精度序列追迹（支持球/偶次/奇次非球面/DOE/N叶片/渐晕/偏振） ---------- */
  // 镜头/渐晕参数缓存在闭包槽位（每次切片仅绑定一次，热路径调用只传 8 个标量寄存器参数，利于 V8 内联）
  var _L_ns = 0, _L_nWl = 128, _L_istop = -1, _L_nBlades = 0;
  var _L_stopR = 0.0, _L_bladeRotRad = 0.0, _L_sector = 0.0, _L_rCirc2 = 0.0;
  var _L_zImager = 0.0, _L_usePol = 0;
  var _L_curv = null, _L_conic = null, _L_thi = null, _L_sd2 = null, _L_minSd2 = null;
  var _L_surfType = null, _L_asphOffset = null, _L_asphCount = null, _L_asphScale = null, _L_asphPool = null;
  var _L_doeOffset = null, _L_doeCount = null, _L_doePool = null;
  var _L_isRefr = null, _L_muTable = null, _L_nTable = null, _L_lambdasMm = null;
  var _V_on = 0, _V_etx = 0.0, _V_ety = 1.0, _V_ct = 0.0, _V_irt = 0.0, _V_irs = 0.0;

  function bindLensState(lens, usePolOverride) {
    _L_ns = lens.ns | 0;
    _L_nWl = (lens.nWl | 0) || 128;
    _L_curv = lens.curv64 || lens.curv;
    _L_conic = lens.conic64 || lens.conic;
    _L_thi = lens.thi64 || lens.thi;
    _L_sd2 = lens.sd2;
    _L_minSd2 = lens.minSd2;
    _L_surfType = lens.surfType;
    _L_asphOffset = lens.asphOffset;
    _L_asphCount = lens.asphCount;
    _L_asphScale = lens.asphScale;
    _L_asphPool = lens.asphPool64 || lens.asphPool;
    _L_doeOffset = lens.doeOffset;
    _L_doeCount = lens.doeCount;
    _L_doePool = lens.doePool64 || lens.doePool;
    _L_isRefr = lens.isRefr;
    _L_muTable = lens.muTable64 || lens.muTable;
    _L_nTable = lens.nTable64 || lens.nTable;
    if (lens.lambdasNm && lens.lambdasNm.length >= _L_nWl) {
      var lm = new Float64Array(_L_nWl);
      for (var i = 0; i < _L_nWl; i++) lm[i] = lens.lambdasNm[i] * 1.0e-6;
      _L_lambdasMm = lm;
    } else {
      _L_lambdasMm = lens.lambdasMm || null;
    }
    _L_istop = lens.istop !== undefined ? (lens.istop | 0) : -1;
    _L_stopR = +lens.stopR;
    _L_nBlades = lens.nBlades | 0;
    _L_bladeRotRad = +lens.bladeRotRad || 0.0;
    _L_sector = +lens.sector || (_L_nBlades >= 3 ? TWO_PI / _L_nBlades : 0.0);
    _L_rCirc2 = +lens.rCirc2 || (_L_stopR * _L_stopR);
    _L_zImager = +lens.zImager;
    _L_usePol = (usePolOverride !== undefined ? (usePolOverride ? 1 : 0) : (lens.usePol ? 1 : 0));
  }

  function traceOneRayFP64(px, py, pz, dx, dy, dz, tShiftS0, iwl) {
    var ns = _L_ns, nWl = _L_nWl;
    var curv = _L_curv, conic = _L_conic, thi = _L_thi, sd2 = _L_sd2, minSd2 = _L_minSd2;
    var surfType = _L_surfType, asphOffset = _L_asphOffset, asphCount = _L_asphCount;
    var asphScale = _L_asphScale, asphPool = _L_asphPool;
    var doeOffset = _L_doeOffset, doeCount = _L_doeCount, doePool = _L_doePool;
    var isRefr = _L_isRefr, muTable = _L_muTable, nTable = _L_nTable, lambdasMm = _L_lambdasMm;
    var istop = _L_istop, nBlades = _L_nBlades, stopR = _L_stopR;
    var bladeRotRad = _L_bladeRotRad, sector = _L_sector, rCirc2 = _L_rCirc2;
    var zImager = _L_zImager, usePol = _L_usePol;
    var vigOn = _V_on, vigEtx = _V_etx, vigEty = _V_ety, vigCt = _V_ct, vigIrt = _V_irt, vigIrs = _V_irs;
    var outRay = _rayOut;

    var ca = 0.5, cb = 0.0, cc = 0.5;
    var ex0 = 1.0, ex1 = 0.0, ex2 = 0.0;
    var ey0 = 0.0, ey1 = 1.0, ey2 = 0.0;
    var polInit = false;
    var sg = _sagOut;

    for (var s = 0; s < ns; s++) {
      if (s > 0) pz -= thi[s - 1];
      var c = curv[s];
      var stype = surfType ? surfType[s] : 0;
      var qx = 0.0, qy = 0.0, qz = 0.0, r2 = 0.0, g = 0.0;

      // --- 1) 曲面求交 ---
      if (stype === 0) {
        if (Math.abs(c) < 1.0e-15) {
          if (Math.abs(dz) < 1.0e-14) return RAY_MISS;
          var tp = -pz / dz;
          // 弯月面后的内部平面光阑/虚拟面允许小负 t（避免大孔径光线因前表面矢高深于间距而被误判 MISS）
          var isFlatDummy = (s > 0) && (!isRefr || isRefr[s] === 0) && (!doeCount || doeCount[s] === 0);
          if (!isFlatDummy && (s === 0 ? (tShiftS0 + tp) : tp) < -1.0e-7) return RAY_MISS;
          qx = px + tp * dx;
          qy = py + tp * dy;
          qz = 0.0;
          r2 = qx * qx + qy * qy;
        } else {
          var Fq = c * (px * px + py * py + pz * pz) - 2.0 * pz;
          var B = dz - c * (px * dx + py * dy + pz * dz);
          var disc = B * B - c * Fq;
          if (disc < 0.0) return RAY_MISS;
          var sq = Math.sqrt(disc);
          var ts;
          if (B >= 0.0) {
            var den = B + sq;
            if (Math.abs(den) < 1.0e-14) return RAY_MISS;
            ts = Fq / den;
          } else {
            ts = (B - sq) / c;
          }
          // 极端广角/鱼眼横向入射保护：取顶点同一支靠前的正交点
          if (dz < WIDE_COS && c !== 0.0) {
            var tsAlt = B >= 0.0 ? ((B + sq) / c) : (Fq / (B - sq));
            var tMin = ts < tsAlt ? ts : tsAlt;
            var tMax = ts > tsAlt ? ts : tsAlt;
            var tOrigin = s === 0 ? -tShiftS0 : 0.0;
            if (tMin > tOrigin + 1.0e-7 &&
                1.0 - c * (pz + tMin * dz) > 0.0 &&
                1.0 - c * (pz + tMax * dz) > 0.0) {
              ts = tMin;
            }
          }
          if ((s === 0 ? (tShiftS0 + ts) : ts) < -1.0e-7) return RAY_MISS;
          qx = px + ts * dx;
          qy = py + ts * dy;
          qz = pz + ts * dz;
          r2 = qx * qx + qy * qy;
        }
      } else {
        var K = conic ? conic[s] : 0.0;
        var aOff = asphOffset ? asphOffset[s] : 0;
        var aCnt = asphCount ? asphCount[s] : 0;
        var aSc = (asphScale && asphScale[s] > 0.0) ? asphScale[s] : 1.0;

        // 圆锥面闭式初值（纯圆锥面 0 步即精确收敛）
        var t = 0.0;
        var hasInit = false;
        if (Math.abs(c) < 1.0e-15) {
          if (Math.abs(dz) < 1.0e-14) return RAY_MISS;
          t = -pz / dz;
          hasInit = true;
        } else {
          var Ac = c * (dx * dx + dy * dy + (1.0 + K) * dz * dz);
          var Bc = 2.0 * (c * (px * dx + py * dy + (1.0 + K) * pz * dz) - dz);
          var Cc = c * (px * px + py * py + (1.0 + K) * pz * pz) - 2.0 * pz;
          if (Math.abs(Ac) < 1.0e-14) {
            if (Math.abs(Bc) >= 1.0e-16) { t = -Cc / Bc; hasInit = true; }
          } else {
            var dc = Bc * Bc - 4.0 * Ac * Cc;
            if (dc >= 0.0) {
              var sqc = Math.sqrt(dc);
              var qc = -0.5 * (Bc + (Bc >= 0.0 ? sqc : -sqc));
              var t1 = qc / Ac;
              var t2 = Math.abs(qc) < 1.0e-300 ? t1 : (Cc / qc);
              t = Math.abs(t1) < Math.abs(t2) ? t1 : t2;
              if (dz < WIDE_COS && t1 !== t2) {
                var loR = t1 < t2 ? t1 : t2;
                var hiR = t1 > t2 ? t1 : t2;
                var tOrg = s === 0 ? -tShiftS0 : 0.0;
                if (loR > tOrg + 1.0e-7 &&
                    1.0 - (1.0 + K) * c * (pz + loR * dz) > 0.0 &&
                    1.0 - (1.0 + K) * c * (pz + hiR * dz) > 0.0) {
                  t = loR;
                }
              }
              hasInit = isFinite(t);
            }
          }
          if (!hasInit) {
            if (Math.abs(dz) < 1.0e-14) return RAY_MISS;
            t = -pz / dz;
          }
        }

        var tLo = t - 2.0;
        var tHi = t + 2.0;
        var ok = false;
        var f = 1.0;

        for (var it = 0; it < 12; it++) {
          qx = px + t * dx; qy = py + t * dy; qz = pz + t * dz;
          r2 = qx * qx + qy * qy;
          ok = asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, r2, sg);
          if (!ok) break;
          g = sg[1];
          f = qz - sg[0];
          if (Math.abs(f) < 1.0e-12) break;
          var fp = dz - g * (qx * dx + qy * dy);
          if (Math.abs(fp) < 1.0e-12) { ok = false; break; }
          var step = f / fp;
          t -= step;
          if (Math.abs(step) < 1.0e-12) {
            qx = px + t * dx; qy = py + t * dy; qz = pz + t * dz;
            r2 = qx * qx + qy * qy;
            ok = asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, r2, sg);
            if (ok) { g = sg[1]; f = qz - sg[0]; }
            break;
          }
        }

        // 牛顿未收敛时的安全二分兜底（先 [t±2]，必要时扩窗 [t±10]）
        if (!ok || Math.abs(f) > 1.0e-8) {
          var bracketOk = false;
          var fLo = 0.0, fHi = 0.0;
          for (var win = 0; win < 2 && !bracketOk; win++) {
            var span = win === 0 ? 2.0 : 10.0;
            tLo = t - span;
            tHi = t + span;
            var qmx = px + tLo * dx, qmy = py + tLo * dy, qmz = pz + tLo * dz;
            if (asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, qmx * qmx + qmy * qmy, sg)) {
              fLo = qmz - sg[0];
              qmx = px + tHi * dx; qmy = py + tHi * dy; qmz = pz + tHi * dz;
              if (asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, qmx * qmx + qmy * qmy, sg)) {
                fHi = qmz - sg[0];
                if (fLo * fHi <= 0.0) bracketOk = true;
              }
            }
          }
          if (!bracketOk) return RAY_ASPH;

          for (var bi = 0; bi < 36; bi++) {
            var tMid = 0.5 * (tLo + tHi);
            var bx = px + tMid * dx, by = py + tMid * dy, bz = pz + tMid * dz;
            if (!asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, bx * bx + by * by, sg)) return RAY_ASPH;
            var fMid = bz - sg[0];
            if (Math.abs(fMid) < 1.0e-11 || Math.abs(tHi - tLo) < 1.0e-11) {
              tLo = tHi = tMid;
              break;
            }
            if (fLo * fMid <= 0.0) { tHi = tMid; fHi = fMid; }
            else { tLo = tMid; fLo = fMid; }
          }
          t = 0.5 * (tLo + tHi);
          qx = px + t * dx; qy = py + t * dy; qz = pz + t * dz;
          r2 = qx * qx + qy * qy;
          ok = asphSagG(stype, c, K, asphPool, aOff, aCnt, aSc, r2, sg);
          if (!ok || Math.abs(qz - sg[0]) > 1.0e-7) return RAY_ASPH;
          g = sg[1];
        }

        if ((s === 0 ? (tShiftS0 + t) : t) < -1.0e-7) return RAY_MISS;
      }

      // --- 2) 口径 / N 叶片光阑 / 64点椭圆渐晕裁切 ---
      if (istop >= 0 && s === istop) {
        if (stopR > 0.0 && stopR < 1.0e8) {
          if (!insideDiaphragm(qx, qy, stopR, nBlades, bladeRotRad, sector, rCirc2)) {
            return RAY_CLIP;
          }
        }
        if (vigOn !== 0) {
          var ut = qx * vigEtx + qy * vigEty;
          var us = -qx * vigEty + qy * vigEtx;
          var nt = (ut - vigCt) * vigIrt;
          var nsV = us * vigIrs;
          if (nt * nt + nsV * nsV > 1.0) return RAY_CLIP;
        }
      } else {
        var s2 = sd2[s];
        if (s2 > 0.0 && r2 > s2) return RAY_CLIP;
      }
      if (minSd2) {
        var ms2 = minSd2[s];
        if (ms2 > 0.0 && r2 < ms2) return RAY_CLIP;
      }

      // --- 3) 折射 / DOE 矢量衍射 + 帧跟踪偏振菲涅耳透射 ---
      var dCnt = doeCount ? (doeCount[s] | 0) : 0;
      var refrFlag = isRefr ? isRefr[s] : 0;
      if (refrFlag !== 0 || dCnt > 0) {
        var nx, ny, nz, ci, dotDN;
        if (stype === 0) {
          if (Math.abs(c) < 1.0e-15) {
            nx = 0.0; ny = 0.0; nz = (dz < 0.0) ? 1.0 : -1.0;
            ci = Math.abs(dz);
          } else {
            nx = c * qx;
            ny = c * qy;
            nz = c * qz - 1.0;
            dotDN = dx * nx + dy * ny + dz * nz;
            if (dotDN > 0.0) {
              nx = -nx; ny = -ny; nz = -nz;
              ci = dotDN;
            } else {
              ci = -dotDN;
            }
          }
        } else {
          nx = -qx * g;
          ny = -qy * g;
          var invN = 1.0 / Math.sqrt(nx * nx + ny * ny + 1.0);
          nx *= invN; ny *= invN; nz = invN;
          dotDN = dx * nx + dy * ny + dz * nz;
          if (dotDN > 0.0) {
            nx = -nx; ny = -ny; nz = -nz;
            ci = dotDN;
          } else {
            ci = -dotDN;
          }
        }

        var ox, oy, oz, mu, ct, kSnell;
        var doFresnel = (usePol !== 0);

        if (dCnt > 0 && doePool && nTable && lambdasMm) {
          // DOE 矢量光栅公式（归一化 doePool 存 b_j * scale^(2+2j)，无 r=0 奇点）
          // 此时单位法线 n 指向入射反方向（D·n = -ci < 0）
          var dSc = (asphScale && asphScale[s] > 0.0) ? asphScale[s] : 1.0;
          var invS2D = 1.0 / (dSc * dSc);
          var rho2D = r2 * invS2D;
          var dOff = doeOffset[s];
          var dSum = (2 * dCnt) * doePool[dOff + dCnt - 1];
          for (var dj = dCnt - 2; dj >= 0; dj--) {
            dSum = dSum * rho2D + (2 * (dj + 1)) * doePool[dOff + dj];
          }
          var dphOverR = dSum * invS2D;
          var gx = dphOverR * qx;
          var gy = dphOverR * qy;
          var gk = lambdasMm[iwl] * INV_TWO_PI;
          var n1 = nTable[s * nWl + iwl];
          var n2 = nTable[(s + 1) * nWl + iwl];
          var txD = n1 * dx + gk * gx;
          var tyD = n1 * dy + gk * gy;
          var tzD = n1 * dz;
          var tn = txD * nx + tyD * ny + tzD * nz;
          txD -= tn * nx;
          tyD -= tn * ny;
          tzD -= tn * nz;
          var nn2 = n2 * n2 - (txD * txD + tyD * tyD + tzD * tzD);
          if (nn2 < 0.0) return RAY_TIR;
          var nnr = Math.sqrt(nn2);
          var invN2 = 1.0 / n2;
          ox = (txD - nnr * nx) * invN2;
          oy = (tyD - nnr * ny) * invN2;
          oz = (tzD - nnr * nz) * invN2;

          if (Math.abs(n2 - n1) < 1.0e-12) {
            doFresnel = false;
          } else {
            mu = n1 * invN2;
            ct = nnr * invN2;
            kSnell = mu * ci - ct;
          }
        } else {
          mu = muTable[s * nWl + iwl];
          var ct2 = 1.0 - mu * mu * (1.0 - ci * ci);
          if (ct2 < 0.0) return RAY_TIR;
          ct = Math.sqrt(ct2);
          kSnell = mu * ci - ct;
          ox = mu * dx + kSnell * nx;
          oy = mu * dy + kSnell * ny;
          oz = mu * dz + kSnell * nz;
        }

        if (doFresnel) {
          var rs = kSnell / (mu * ci + ct);
          var rp = (ci - mu * ct) / (ci + mu * ct);
          var ts2 = 1.0 - rs * rs; if (ts2 < 0.0) ts2 = 0.0;
          var tp2 = 1.0 - rp * rp; if (tp2 < 0.0) tp2 = 0.0;

          var sx = dy * nz - dz * ny;
          var sy = dz * nx - dx * nz;
          var sz = dx * ny - dy * nx;
          var slen = sx * sx + sy * sy + sz * sz;

          if (!polInit) {
            if (slen > 1.0e-24) {
              var invS = 1.0 / Math.sqrt(slen);
              ex0 = sx * invS; ex1 = sy * invS; ex2 = sz * invS;
              ey0 = oy * ex2 - oz * ex1;
              ey1 = oz * ex0 - ox * ex2;
              ey2 = ox * ex1 - oy * ex0;
              ca = 0.5 * ts2; cb = 0.0; cc = 0.5 * tp2;
              polInit = true;
            } else {
              ca *= ts2; cc *= tp2;
            }
          } else {
            if (slen > 1.0e-24) {
              var invS2 = 1.0 / Math.sqrt(slen);
              sx *= invS2; sy *= invS2; sz *= invS2;
              var cs = sx * ex0 + sy * ex1 + sz * ex2;
              var sn = sx * ey0 + sy * ey1 + sz * ey2;
              var cs2 = cs * cs, sn2 = sn * sn, csn = cs * sn;
              var a1 = cs2 * ca + 2.0 * csn * cb + sn2 * cc;
              var b1 = -csn * ca + (cs2 - sn2) * cb + csn * cc;
              var c1 = sn2 * ca - 2.0 * csn * cb + cs2 * cc;
              var tstp = Math.sqrt(ts2 * tp2);
              ca = ts2 * a1; cb = tstp * b1; cc = tp2 * c1;
              ex0 = sx; ex1 = sy; ex2 = sz;
              ey0 = oy * sz - oz * sy;
              ey1 = oz * sx - ox * sz;
              ey2 = ox * sy - oy * sx;
            } else {
              var tstp2 = Math.sqrt(ts2 * tp2);
              ca *= ts2; cb *= tstp2; cc *= tp2;
            }
          }
        }

        dx = ox; dy = oy; dz = oz;
      }

      px = qx; py = qy; pz = qz;
    }

    if (Math.abs(dz) < 1.0e-12) return RAY_MISS;
    var dzImg = (zImager - pz) / dz;
    outRay[0] = px + dzImg * dx;
    outRay[1] = py + dzImg * dy;
    outRay[2] = zImager;
    outRay[3] = dx;
    outRay[4] = dy;
    outRay[5] = dz;
    outRay[6] = ca + cc;
    return RAY_OK;
  }

  /* ---------- 6. 切片批量追迹（支持渐进 Pass 步进与 Ping-Pong 缓冲复用） ---------- */
  function traceSlice(msg) {
    var lens = msg.lens;
    var scene = msg.scene || _scene;
    var outW = msg.outW | 0;
    var outH = msg.outH | 0;
    var nElems = outW * outH * 3;
    var accum;
    if (msg.accumBuf && msg.accumBuf.length === nElems) {
      accum = msg.accumBuf;
      accum.fill(0);
    } else {
      accum = new Float32Array(nElems);
    }

    if (!lens || !scene || outW <= 0 || outH <= 0) {
      return { accum: accum, emitted: 0, hits: 0 };
    }

    // 绑定镜头双精度数组至闭包（热路径零多余参数传递）
    bindLensState(lens, msg.usePol);
    var nWl = _L_nWl;

    // 光谱逆 CDF 查找表：优先 1024 项 wlInvCdfGpu，回退 512 项 wlInvCdfCpu
    var wlLut = lens.wlInvCdfGpu || lens.wlInvCdfCpu;
    var wlSize = 1024, wlShift = 22, wlMask = 1023;
    if (!lens.wlInvCdfGpu && lens.wlInvCdfCpu) {
      wlSize = (lens.wlInvCdfCpu.length / 3) | 0;
      wlMask = wlSize - 1;
      wlShift = wlSize === 512 ? 23 : (wlSize === 256 ? 24 : 22);
    }

    var epZ = +lens.epZ;
    var epSd = +lens.epSd;
    var hasVig = (lens.hasVig && lens.vigLut && lens.vigLut.length >= 192) ? 1 : 0;
    var vigInvTanMax = +lens.vigInvTanMax || 0.0;
    var vigLut = lens.vigLut;
    var sceneZOff = +lens.sceneZOff || 0.0;
    var detW = +(msg.detW || lens.detW || 36.0);
    var detH = +(msg.detH || lens.detH || 24.0);
    var splatMode = (msg.splatMode !== undefined) ? (msg.splatMode | 0) : 1;
    _V_on = hasVig;

    var invPitchX = outW / detW;
    var invPitchY = outH / detH;
    var halfPw = 0.5 * outW;
    var halfPh = 0.5 * outH;

    var ptXyz = scene.ptXyz;
    var ptRgb = scene.ptRgb;
    var ptJitter = scene.ptJitter;
    var occLayers = scene.occLayers || [];
    var nOccLayers = scene.nOccLayers !== undefined ? (scene.nOccLayers | 0) : occLayers.length;
    var occZBuf = scene.occZBuf;
    var occABuf = scene.occABuf;
    var occTileBuf = scene.occTileBuf;

    var seed = (msg.seed !== undefined ? msg.seed : 20261220) >>> 0;
    var tasks = msg.sliceTasks || [];
    var emitted = 0;
    var hits = 0;
    var rayOut = _rayOut;

    for (var ti = 0; ti < tasks.length; ti++) {
      var task = tasks[ti];
      var layIdx = task.layIdx | 0;
      var ptStart = task.ptStart | 0;
      var ptCount = task.ptCount | 0;
      var subStart = task.subStart | 0;
      var subCount = task.subCount | 0;
      var totalNSub = Math.max(1, task.totalNSub | 0);
      var lscalePerRay = task.lscale / totalNSub;
      var isBokehDot = !!task.isBokehDot;
      var occIndex = task.occIndex !== undefined ? (task.occIndex | 0) : -1;

      if (ptCount <= 0 || subCount <= 0) continue;

      var baseSeed = (seed ^ Math.imul((layIdx + 1) >>> 0, 0x9E3779B9)) >>> 0;
      var mGrid = Math.round(Math.sqrt(totalNSub));
      var useCartBokeh = isBokehDot && (totalNSub >= 16384) && (mGrid >= 128) && (mGrid * mGrid === totalNSub);
      var invM2 = useCartBokeh ? (2.0 / mGrid) : 0.0;
      var cartStep = useCartBokeh ? bokehGridStep(mGrid, totalNSub) : 1;

      var ptEnd = ptStart + ptCount;
      var subEnd = subStart + subCount;

      for (var ip = ptStart; ip < ptEnd; ip++) {
        var i3 = ip * 3;
        var rVal = ptRgb[i3];
        var gVal = ptRgb[i3 + 1];
        var bVal = ptRgb[i3 + 2];
        if (rVal <= 1.0e-7 && gVal <= 1.0e-7 && bVal <= 1.0e-7) continue;

        var bx = ptXyz[i3];
        var by = ptXyz[i3 + 1];
        var ozExr = ptXyz[i3 + 2];
        var oz = ozExr + sceneZOff;
        var jit = ptJitter[ip];
        var isCartNow = useCartBokeh && (jit <= 0.0);

        // 6D Cranley-Patterson QMC 每点独立偏移（全 32-bit 整型无符号运算）
        var h0 = hash32((baseSeed ^ Math.imul(ip >>> 0, 0x85EBCA6B)) >>> 0);
        var h1 = hash32((h0 ^ 0xD6E8FEB8) >>> 0);
        var h2 = hash32((h1 ^ 0xA5A3564E) >>> 0);
        var h3 = hash32((h2 ^ 0x6A09E667) >>> 0);
        var h4 = hash32((h3 ^ 0xBB67AE85) >>> 0);
        var h5 = hash32((h4 ^ 0xA54FF53A) >>> 0);
        var rad0 = hash32((h5 ^ 0x3C6EF372) >>> 0);

        for (var ir = subStart; ir < subEnd; ir++) {
          var rng = hash32((h0 ^ Math.imul((ir + 1) >>> 0, 0x94D049BB)) >>> 0);
          var uR = (rng >>> 8) * INV_2_24;

          // 1) R2 低差异子像素抖动
          var ox, oy;
          if (jit > 0.0) {
            var jux = (((h1 + Math.imul(ir, 0xC13FA9A9)) >>> 0) >>> 8) * INV_2_24;
            var juy = (((h2 + Math.imul(ir, 0x91E10DA5)) >>> 0) >>> 8) * INV_2_24;
            ox = bx + (2.0 * jux - 1.0) * jit;
            oy = by + (2.0 * juy - 1.0) * jit;
          } else {
            ox = bx;
            oy = by;
          }

          // 2) 入瞳采样（孤立光斑 31.7175° 旋转网格 / 常规层 6D 黄金角 + 位反转渐进径向分层）
          var tx, ty;
          var pupilW = 1.0;
          var gIx = 0, gIy = 0;

          if (isCartNow) {
            var cellIdx = (ir * cartStep) % totalNSub;
            gIy = (cellIdx / mGrid) | 0;
            gIx = cellIdx - gIy * mGrid;
            var rng2 = hash32((rng ^ 0xD6E8FEB8) >>> 0);
            var uGy = (rng2 >>> 8) * INV_2_24;
            var gxC = (gIx + 0.375 + 0.25 * uR) * invM2 - 1.0;
            var gyC = (gIy + 0.375 + 0.25 * uGy) * invM2 - 1.0;
            if (gxC * gxC + gyC * gyC > 1.0) continue;
            // 黄金斜率角 atan(1/phi) = 31.7175° 旋转
            var rux = 0.8506508083520400 * gxC - 0.5257311121191336 * gyC;
            var ruy = 0.5257311121191336 * gxC + 0.8506508083520400 * gyC;
            tx = epSd * rux;
            ty = epSd * ruy;
            pupilW = FOUR_OVER_PI;
          } else {
            // XOR 扰动 Van der Corput 位反转径向分层：第 1 轮即满光圈，每 2^k 轮精确等面积分层
            var uRad = ((bitReverse32(ir) ^ rad0) >>> 0) * INV_2_32;
            var rr = epSd * Math.sqrt(uRad);
            var phiU32 = (h0 + Math.imul(ir, 0x61C88647)) >>> 0;
            var phi = phiU32 * (TWO_PI * INV_2_32);
            tx = rr * Math.cos(phi);
            ty = rr * Math.sin(phi);
          }

          var vx = tx - ox;
          var vy = ty - oy;
          var vz = epZ - oz;
          if (vz <= 1.0e-5) continue;
          var invD = 1.0 / Math.sqrt(vx * vx + vy * vy + vz * vz);
          var dx = vx * invD;
          var dy = vy * invD;
          var dz = vz * invD;
          if (dz <= 1.0e-6) continue;
          var dz2 = dz * dz;
          var cos4 = dz2 * dz2;

          // 3) 2.5D VariDepth 前景遮挡（R/G/B 共用，仅检测 oc > occIndex 的更近物理层）
          var tOcc = 1.0;
          for (var oc = occIndex + 1; oc < nOccLayers; oc++) {
            var occL = occLayers[oc];
            if (!occL || !occL.hasMap) continue;
            tOcc *= layerTransmittance(
              ox, oy, ozExr, dx, dy, dz,
              occL, oc, occZBuf, occABuf, occTileBuf
            );
            if (tOcc < 1.0e-4) break;
          }
          if (tOcc < 1.0e-4) continue;

          // 无相消误差入瞳直投到首面 z=0 切平面
          var sZ0 = epZ / (epZ - oz);
          var px0 = tx + sZ0 * (ox - tx);
          var py0 = ty + sZ0 * (oy - ty);
          var tShiftS0 = -oz / dz;

          var baseEnergy = lscalePerRay * pupilW * cos4 * tOcc;

          // 4) 64 点椭圆渐晕 LUT（每束光线仅查一次，R/G/B 共享）
          if (hasVig !== 0) {
            var rObj = Math.sqrt(ox * ox + oy * oy);
            if (rObj > 1.0e-6) {
              var invRo = 1.0 / rObj;
              _V_etx = -ox * invRo;
              _V_ety = -oy * invRo;
            } else {
              _V_etx = 0.0;
              _V_ety = 1.0;
            }
            var negOz = -ozExr > 1.0 ? -ozExr : 1.0;
            var tanF = rObj / negOz;
            var ft = tanF * vigInvTanMax;
            if (ft < 0.0) ft = 0.0; else if (ft > 1.0) ft = 1.0;
            ft *= 63.0;
            var vi = ft | 0;
            if (vi > 62) vi = 62;
            var vw = ft - vi;
            var p0 = vi * 3;
            var p1 = p0 + 3;
            _V_ct = vigLut[p0] + vw * (vigLut[p1] - vigLut[p0]);
            _V_irt = vigLut[p0 + 1] + vw * (vigLut[p1 + 1] - vigLut[p0 + 1]);
            _V_irs = vigLut[p0 + 2] + vw * (vigLut[p1 + 2] - vigLut[p0 + 2]);
          }

          // 5) 光谱波长索引（Kronecker R2 / sqrt(2,3,7) QMC）
          var b0, b1, b2;
          if (isCartNow) {
            b0 = (((h3 + Math.imul(gIx, 0xC13FA9A9) + Math.imul(gIy, 0x91E10DA5)) >>> 0) >>> wlShift) & wlMask;
            b1 = (((h4 + Math.imul(gIx, 0x9E3779B9) + Math.imul(gIy, 0x6A09E667)) >>> 0) >>> wlShift) & wlMask;
            b2 = (((h5 + Math.imul(gIx, 0xBB67AE85) + Math.imul(gIy, 0xA54FF53A)) >>> 0) >>> wlShift) & wlMask;
          } else {
            b0 = (((h3 + Math.imul(ir, 0x6A09E667)) >>> 0) >>> wlShift) & wlMask;
            b1 = (((h4 + Math.imul(ir, 0xBB67AE85)) >>> 0) >>> wlShift) & wlMask;
            b2 = (((h5 + Math.imul(ir, 0xA54FF53A)) >>> 0) >>> wlShift) & wlMask;
          }

          // 6) R / G / B 三通道双精度追迹与像面 2×2 双线性累加
          for (var ic = 0; ic < 3; ic++) {
            var cv = ic === 0 ? rVal : (ic === 1 ? gVal : bVal);
            if (cv <= 1.0e-7) continue;

            var bin = ic === 0 ? b0 : (ic === 1 ? b1 : b2);
            var iwl = wlLut ? (wlLut[ic * wlSize + bin] | 0) : ((nWl >> 1) | 0);
            if (iwl < 0) iwl = 0; else if (iwl >= nWl) iwl = nWl - 1;

            emitted++;
            var st = traceOneRayFP64(px0, py0, 0.0, dx, dy, dz, tShiftS0, iwl);

            if (st === RAY_OK) {
              hits++;
              var energy = cv * baseEnergy * rayOut[6];
              var pxF = rayOut[0] * invPitchX + halfPw;
              var pyF = rayOut[1] * invPitchY + halfPh;

              if (splatMode === 0) {
                var ix0 = Math.floor(pxF);
                var iy0 = Math.floor(pyF);
                if (ix0 >= 0 && ix0 < outW && iy0 >= 0 && iy0 < outH) {
                  accum[(iy0 * outW + ix0) * 3 + ic] += energy;
                }
              } else {
                pxF -= 0.5;
                pyF -= 0.5;
                var ix = Math.floor(pxF);
                var iy = Math.floor(pyF);
                if (ix >= -1 && ix < outW && iy >= -1 && iy < outH) {
                  var fx = pxF - ix;
                  var fy = pyF - iy;
                  var fx1 = 1.0 - fx;
                  var fy1 = 1.0 - fy;
                  var ix1 = ix + 1;
                  var iy1 = iy + 1;
                  if (iy >= 0 && iy < outH) {
                    var row0 = iy * outW;
                    if (ix >= 0 && ix < outW) accum[(row0 + ix) * 3 + ic] += energy * fx1 * fy1;
                    if (ix1 >= 0 && ix1 < outW) accum[(row0 + ix1) * 3 + ic] += energy * fx * fy1;
                  }
                  if (iy1 >= 0 && iy1 < outH) {
                    var row1 = iy1 * outW;
                    if (ix >= 0 && ix < outW) accum[(row1 + ix) * 3 + ic] += energy * fx1 * fy;
                    if (ix1 >= 0 && ix1 < outW) accum[(row1 + ix1) * 3 + ic] += energy * fx * fy;
                  }
                }
              }
            }
          }
        }
      }
    }

    return { accum: accum, emitted: emitted, hits: hits };
  }

  /* ---------- 7. 同步单光线测试封装（Node / 诊断用） ---------- */
  function traceOneRay(lens, px, py, pz, dx, dy, dz, iwl, usePol) {
    bindLensState(lens, usePol);
    _V_on = 0;
    var tShift = 0.0;
    var px0 = px, py0 = py, pz0 = pz;
    if (Math.abs(pz0) > 1.0e-6 && Math.abs(dz) > 1.0e-12) {
      tShift = -pz0 / dz;
      px0 = px + tShift * dx;
      py0 = py + tShift * dy;
      pz0 = 0.0;
    }
    var st = traceOneRayFP64(px0, py0, pz0, dx, dy, dz, tShift, iwl | 0);
    return {
      status: st,
      ok: st === RAY_OK,
      x: _rayOut[0], y: _rayOut[1], z: _rayOut[2],
      dx: _rayOut[3], dy: _rayOut[4], dz: _rayOut[5],
      power: _rayOut[6]
    };
  }

  function initScene(scene) {
    _scene = scene || null;
  }

  /* ---------- 8. Web Worker 消息路由 ---------- */
  var isWorkerEnv = (typeof self !== 'undefined' &&
                     typeof self.postMessage === 'function' &&
                     typeof window === 'undefined');
  if (isWorkerEnv) {
    self.onmessage = function (ev) {
      var msg = ev.data;
      if (!msg || !msg.cmd) return;
      try {
        if (msg.cmd === 'initScene') {
          initScene(msg.scene);
          self.postMessage({ cmd: 'sceneReady', sceneId: msg.sceneId });
        } else if (msg.cmd === 'traceSlice') {
          var res = traceSlice(msg);
          self.postMessage(
            {
              cmd: 'sliceDone',
              jobId: msg.jobId,
              passIdx: msg.passIdx,
              workerIdx: msg.workerIdx,
              accum: res.accum,
              emitted: res.emitted,
              hits: res.hits
            },
            [res.accum.buffer]
          );
        }
      } catch (err) {
        self.postMessage({
          cmd: 'error',
          jobId: msg.jobId,
          message: (err && err.message) ? err.message : String(err)
        });
      }
    };
  }

  return {
    initScene: initScene,
    traceSlice: traceSlice,
    traceOneRay: traceOneRay,
    hash32: hash32
  };
};

if (typeof module !== 'undefined') module.exports = SHOT_CPU_WORKER_MAIN;
