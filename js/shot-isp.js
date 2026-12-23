/* ===================================================================
   shot-isp.js — 实拍仿真共享实时后期调色与 ISP 管线（纯 JS，无依赖）
   WebGPU 与 JS 多核 CPU 两个后端共用：
     - computeAutoScale：O(N) 3-way quickselect 精确分位自动曝光基准
     - tonemapToRGBA：EV 曝光 + 高光滚落 + 4096 项精确 sRGB LUT
       + 可选 Rec.709 YCbCr 暗部增强去噪 + 可选分离式亮度 USM 锐化
     - computeFocusScore：抗蒙特卡洛噪声的结构张量各向异性焦点锐度读数
   =================================================================== */

var SHOT_ISP = (function () {
  'use strict';

  /* ---------- 预计算 4096 项精确 sRGB 编码 LUT ----------
     线性段 v <= 0.0031308 直接用 (v * 3294.6 + 0.5) | 0；
     幂函数段用 4096 项 Uint8Array 直接查表，零 Math.pow，4K 图几十毫秒完成。 */
  var SRGB_LUT_N = 4096;
  var SRGB_LUT_U8 = new Uint8Array(SRGB_LUT_N + 2);
  (function initSrgbLut() {
    var invN = 1.0 / SRGB_LUT_N;
    var invGamma = 1.0 / 2.4;
    for (var i = 0; i <= SRGB_LUT_N; i++) {
      var v = i * invN;
      var s = v <= 0.0031308
        ? (12.92 * v)
        : (1.055 * Math.pow(v, invGamma) - 0.055);
      var q = Math.round(s * 255.0);
      SRGB_LUT_U8[i] = q < 0 ? 0 : (q > 255 ? 255 : q);
    }
    SRGB_LUT_U8[SRGB_LUT_N + 1] = 255;
  })();

  var IS_LITTLE_ENDIAN = (new Uint8Array(new Uint32Array([1]).buffer)[0] === 1);

  /* ---------- 预计算 exp(-x) LUT（用于快速联合双边滤波，零 Math.exp） ---------- */
  var EXP_LUT_MAX = 12.0;
  var EXP_LUT_N = 4096;
  var EXP_LUT_SCALE = EXP_LUT_N / EXP_LUT_MAX;
  var EXP_LUT = new Float32Array(EXP_LUT_N + 2);
  (function initExpLut() {
    for (var i = 0; i <= EXP_LUT_N; i++) {
      EXP_LUT[i] = Math.exp(-i / EXP_LUT_SCALE);
    }
    EXP_LUT[EXP_LUT_N + 1] = 0.0;
  })();

  /* ---------- 复用暂存缓冲，避免滑块拖动时频繁 GC ---------- */
  var _sampleScratch = new Float32Array(0);
  var _yBuf = new Float32Array(0);
  var _cbBuf = new Float32Array(0);
  var _crBuf = new Float32Array(0);
  var _yTmp = new Float32Array(0);
  var _cbTmp = new Float32Array(0);
  var _crTmp = new Float32Array(0);

  function ensureSampleBuf(n) {
    if (_sampleScratch.length < n) {
      _sampleScratch = new Float32Array(n);
    }
    return _sampleScratch;
  }

  function ensurePlaneBufs(nPix, needChroma) {
    if (_yBuf.length < nPix) _yBuf = new Float32Array(nPix);
    if (_yTmp.length < nPix) _yTmp = new Float32Array(nPix);
    if (needChroma) {
      if (_cbBuf.length < nPix) _cbBuf = new Float32Array(nPix);
      if (_crBuf.length < nPix) _crBuf = new Float32Array(nPix);
      if (_cbTmp.length < nPix) _cbTmp = new Float32Array(nPix);
      if (_crTmp.length < nPix) _crTmp = new Float32Array(nPix);
    }
  }

  /* ---------- 三路划分 Quickselect（O(N) 精确第 k 小，抗大量重复值） ---------- */
  function quickselect3(arr, left, right, k) {
    while (left < right) {
      var mid = (left + right) >>> 1;
      // 三数取中做枢轴
      var a = arr[left], b = arr[mid], c = arr[right];
      var pivot;
      if (a < b) {
        pivot = b < c ? b : (a < c ? c : a);
      } else {
        pivot = a < c ? a : (b < c ? c : b);
      }

      var lt = left, i = left, gt = right;
      while (i <= gt) {
        var v = arr[i];
        if (v < pivot) {
          arr[i] = arr[lt];
          arr[lt] = v;
          lt++;
          i++;
        } else if (v > pivot) {
          arr[i] = arr[gt];
          arr[gt] = v;
          gt--;
        } else {
          i++;
        }
      }

      if (k < lt) {
        right = lt - 1;
      } else if (k > gt) {
        left = gt + 1;
      } else {
        return arr[k];
      }
    }
    return arr[left];
  }

  /* ---------- 1. 自动曝光基准分位值 ---------- */
  function computeAutoScale(linearRgb, outW, outH, percentile) {
    var w = outW | 0;
    var h = outH | 0;
    if (!linearRgb || w <= 0 || h <= 0) return 1.0;

    var pct = (percentile !== undefined && percentile !== null && isFinite(percentile))
      ? +percentile : 99.4;
    if (pct < 0) pct = 0;
    else if (pct > 100) pct = 100;

    var stride = Math.max(1, Math.floor(h / 400));
    var ny = Math.ceil(h / stride);
    var nx = Math.ceil(w / stride);
    var buf = ensureSampleBuf(ny * nx * 3);
    var count = 0;
    var maxLen = linearRgb.length;

    for (var y = 0; y < h; y += stride) {
      var rowOff = y * w;
      for (var x = 0; x < w; x += stride) {
        var idx = (rowOff + x) * 3;
        if (idx + 2 >= maxLen) break;
        var r = linearRgb[idx];
        var g = linearRgb[idx + 1];
        var b = linearRgb[idx + 2];
        if (r > 1e-12 && r < Infinity) buf[count++] = r;
        if (g > 1e-12 && g < Infinity) buf[count++] = g;
        if (b > 1e-12 && b < Infinity) buf[count++] = b;
      }
    }

    if (count === 0) return 1.0;
    if (count === 1) {
      var v0 = buf[0];
      return (v0 > 1e-15 && isFinite(v0)) ? v0 : 1.0;
    }

    var pos = (pct * 0.01) * (count - 1);
    var lo = Math.floor(pos);
    var hi = Math.ceil(pos);
    var loVal = quickselect3(buf, 0, count - 1, lo);
    var val = loVal;
    if (hi > lo) {
      // quickselect3 保证 buf[lo+1 .. count-1] 全部 >= loVal，最小值即第 hi 顺序统计量
      var hiVal = buf[lo + 1];
      for (var j = lo + 2; j < count; j++) {
        if (buf[j] < hiVal) hiVal = buf[j];
      }
      val = loVal + (pos - lo) * (hiVal - loVal);
    }
    return (val > 1e-15 && isFinite(val)) ? val : 1.0;
  }

  /* ---------- 2. YCbCr 边缘保持去噪（含暗部增强与孤立噪点抑制） ---------- */
  function applyDenoiseYCbCr(rgba, w, h, strength) {
    var nPix = w * h;
    ensurePlaneBufs(nPix, true);

    var ySrc = _yBuf, cbSrc = _cbBuf, crSrc = _crBuf;
    var yMid = _yTmp, cbMid = _cbTmp, crMid = _crTmp;
    var inv255 = 1.0 / 255.0;

    // 1) RGB -> Rec.709 YCbCr 平面分解
    for (var p = 0, q = 0; p < nPix; p++, q += 4) {
      var r = rgba[q] * inv255;
      var g = rgba[q + 1] * inv255;
      var b = rgba[q + 2] * inv255;
      ySrc[p] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      cbSrc[p] = -0.114572 * r - 0.385428 * g + 0.500000 * b;
      crSrc[p] = 0.500000 * r - 0.454153 * g - 0.045847 * b;
    }

    // 2) 3x3 孤立亮点（firefly）与暗部单通道彩噪抑制（参考 iss_isp_denoise_ycbcr_u8）
    if (w >= 3 && h >= 3) {
      var kFf = Math.min(1.0, strength * 1.25);
      var kCs = Math.min(1.0, strength * 1.35);
      yMid.set(ySrc.subarray(0, nPix));
      cbMid.set(cbSrc.subarray(0, nPix));
      crMid.set(crSrc.subarray(0, nPix));
      for (var y = 1; y < h - 1; y++) {
        var row = y * w;
        var rowU = row - w;
        var rowD = row + w;
        for (var x = 1; x < w - 1; x++) {
          var c = row + x;
          var y0 = ySrc[c];
          var cb0 = cbSrc[c];
          var cr0 = crSrc[c];

          var n0 = rowU + x - 1, n1 = rowU + x, n2 = rowU + x + 1;
          var n3 = row + x - 1,                 n4 = row + x + 1;
          var n5 = rowD + x - 1, n6 = rowD + x, n7 = rowD + x + 1;

          var yA = ySrc[n0], yB = ySrc[n1], yC = ySrc[n2], yD = ySrc[n3];
          var yE = ySrc[n4], yF = ySrc[n5], yG = ySrc[n6], yH = ySrc[n7];
          var meanY = (yA + yB + yC + yD + yE + yF + yG + yH) * 0.125;

          if (y0 > meanY * 1.75 + 0.03) {
            var maxY = yA;
            if (yB > maxY) maxY = yB;
            if (yC > maxY) maxY = yC;
            if (yD > maxY) maxY = yD;
            if (yE > maxY) maxY = yE;
            if (yF > maxY) maxY = yF;
            if (yG > maxY) maxY = yG;
            if (yH > maxY) maxY = yH;
            if (y0 > maxY * 1.12 + 0.015) {
              var meanCb = (cbSrc[n0] + cbSrc[n1] + cbSrc[n2] + cbSrc[n3] +
                            cbSrc[n4] + cbSrc[n5] + cbSrc[n6] + cbSrc[n7]) * 0.125;
              var meanCr = (crSrc[n0] + crSrc[n1] + crSrc[n2] + crSrc[n3] +
                            crSrc[n4] + crSrc[n5] + crSrc[n6] + crSrc[n7]) * 0.125;
              yMid[c] = y0 + kFf * (meanY - y0);
              cbMid[c] = cb0 + kFf * (meanCb - cb0);
              crMid[c] = cr0 + kFf * (meanCr - cr0);
              continue;
            }
          }
          if (y0 < 0.18) {
            var c2_0 = cb0 * cb0 + cr0 * cr0;
            if (c2_0 > 0.0018) {
              var cbA = cbSrc[n0], crA = crSrc[n0], cbB = cbSrc[n1], crB = crSrc[n1];
              var cbC = cbSrc[n2], crC = crSrc[n2], cbD = cbSrc[n3], crD = crSrc[n3];
              var cbE = cbSrc[n4], crE = crSrc[n4], cbF = cbSrc[n5], crF = crSrc[n5];
              var cbG = cbSrc[n6], crG = crSrc[n6], cbH = cbSrc[n7], crH = crSrc[n7];
              var meanC2 = (
                cbA * cbA + crA * crA + cbB * cbB + crB * crB +
                cbC * cbC + crC * crC + cbD * cbD + crD * crD +
                cbE * cbE + crE * crE + cbF * cbF + crF * crF +
                cbG * cbG + crG * crG + cbH * cbH + crH * crH
              ) * 0.125;
              if (c2_0 > meanC2 * 3.5 + 0.0018) {
                var mCb = (cbA + cbB + cbC + cbD + cbE + cbF + cbG + cbH) * 0.125;
                var mCr = (crA + crB + crC + crD + crE + crF + crG + crH) * 0.125;
                cbMid[c] = cb0 + kCs * (mCb - cb0);
                crMid[c] = cr0 + kCs * (mCr - cr0);
              }
            }
          }
        }
      }
      // 交换指针：yMid 成为去噪滤波输入
      var tmp;
      tmp = ySrc; ySrc = yMid; yMid = tmp;
      tmp = cbSrc; cbSrc = cbMid; cbMid = tmp;
      tmp = crSrc; crSrc = crMid; crMid = tmp;
    }

    // 3) 分离式 5-tap 水平 + 5-tap 垂直边缘保持联合双边滤波（暗部噪声 sigma 放宽，使用 EXP_LUT）
    var baseSigY = 0.020 + 0.095 * strength;
    var baseSigCY = 0.042 + 0.160 * strength;
    var baseSigC = 0.070 + 0.280 * strength;
    var inv2ssy2 = 0.5 / (1.55 * 1.55);
    var inv2ssc2 = 0.5 / (2.10 * 2.10);
    // 空间距离项预先算出 (k = -2,-1,0,1,2 -> r2 = 4,1,0,1,4)
    var spY1 = 1.0 * inv2ssy2, spY2 = 4.0 * inv2ssy2;
    var spC1 = 1.0 * inv2ssc2, spC2 = 4.0 * inv2ssc2;
    var expLut = EXP_LUT;
    var expScale = EXP_LUT_SCALE;
    var expMax = EXP_LUT_MAX;

    // 水平 5-tap: ySrc/cbSrc/crSrc -> yMid/cbMid/crMid
    var wm1 = w - 1;
    for (var hy = 0; hy < h; hy++) {
      var hrow = hy * w;
      for (var hx = 0; hx < w; hx++) {
        var idx = hrow + hx;
        var y0 = ySrc[idx];
        var cb0 = cbSrc[idx];
        var cr0 = crSrc[idx];

        var sk = 1.0 - (y0 < 0.25 ? y0 * 4.0 : 1.0);
        var shBoost = 1.0 + 1.5 * sk;
        var sy = baseSigY * shBoost;
        var scy = baseSigCY * shBoost;
        var sc = baseSigC * (1.0 + 0.8 * sk);
        var inv2sy2 = 0.5 / (sy * sy);
        var inv2scy2 = 0.5 / (scy * scy);
        var inv2sc2 = 0.5 / (sc * sc);

        var accY = y0, accWY = 1.0;
        var accCb = cb0, accCr = cr0, accWC = 1.0;

        for (var k = -2; k <= 2; k++) {
          if (k === 0) continue;
          var nx = hx + k;
          if (nx < 0) nx = 0;
          else if (nx > wm1) nx = wm1;
          var ni = hrow + nx;
          var yn = ySrc[ni];
          var cbn = cbSrc[ni];
          var crn = crSrc[ni];
          var dY = yn - y0;
          var dY2 = dY * dY;
          var dCb = cbn - cb0;
          var dCr = crn - cr0;
          var dC2 = dCb * dCb + dCr * dCr;
          var spY = (k === -1 || k === 1) ? spY1 : spY2;
          var spC = (k === -1 || k === 1) ? spC1 : spC2;

          var argY = spY + dY2 * inv2sy2;
          if (argY < expMax) {
            var wy = expLut[(argY * expScale) | 0];
            accY += wy * yn;
            accWY += wy;
          }
          var argC = spC + dY2 * inv2scy2 + dC2 * inv2sc2;
          if (argC < expMax) {
            var wc = expLut[(argC * expScale) | 0];
            accCb += wc * cbn;
            accCr += wc * crn;
            accWC += wc;
          }
        }
        yMid[idx] = accY / accWY;
        cbMid[idx] = accCb / accWC;
        crMid[idx] = accCr / accWC;
      }
    }

    // 垂直 5-tap + 原始混合 + YCbCr -> RGB 写回 rgba
    var by = Math.min(1.0, strength * 0.85);
    var bc = Math.min(1.0, strength * 1.20);
    var hm1 = h - 1;
    for (var vy = 0; vy < h; vy++) {
      var vrow = vy * w;
      var rM2 = (vy - 2 < 0 ? 0 : vy - 2) * w;
      var rM1 = (vy - 1 < 0 ? 0 : vy - 1) * w;
      var rP1 = (vy + 1 > hm1 ? hm1 : vy + 1) * w;
      var rP2 = (vy + 2 > hm1 ? hm1 : vy + 2) * w;
      for (var vx = 0; vx < w; vx++) {
        var vi = vrow + vx;
        var y0v = yMid[vi];
        var cb0v = cbMid[vi];
        var cr0v = crMid[vi];

        var skv = 1.0 - (y0v < 0.25 ? y0v * 4.0 : 1.0);
        var shBv = 1.0 + 1.5 * skv;
        var syv = baseSigY * shBv;
        var scyv = baseSigCY * shBv;
        var scv = baseSigC * (1.0 + 0.8 * skv);
        var i2sy2 = 0.5 / (syv * syv);
        var i2scy2 = 0.5 / (scyv * scyv);
        var i2sc2 = 0.5 / (scv * scv);

        var aY = y0v, aWY = 1.0;
        var aCb = cb0v, aCr = cr0v, aWC = 1.0;

        for (var m = 0; m < 4; m++) {
          var nIdx = (m === 0 ? rM2 : (m === 1 ? rM1 : (m === 2 ? rP1 : rP2))) + vx;
          var sY = (m === 1 || m === 2) ? spY1 : spY2;
          var sC = (m === 1 || m === 2) ? spC1 : spC2;
          var yn2 = yMid[nIdx];
          var cbn2 = cbMid[nIdx];
          var crn2 = crMid[nIdx];
          var dYv = yn2 - y0v;
          var dYv2 = dYv * dYv;
          var dCbv = cbn2 - cb0v;
          var dCrv = crn2 - cr0v;
          var dCv2 = dCbv * dCbv + dCrv * dCrv;

          var arY = sY + dYv2 * i2sy2;
          if (arY < expMax) {
            var wy2 = expLut[(arY * expScale) | 0];
            aY += wy2 * yn2;
            aWY += wy2;
          }
          var arC = sC + dYv2 * i2scy2 + dCv2 * i2sc2;
          if (arC < expMax) {
            var wc2 = expLut[(arC * expScale) | 0];
            aCb += wc2 * cbn2;
            aCr += wc2 * crn2;
            aWC += wc2;
          }
        }

        var yf = aY / aWY;
        var cbf = aCb / aWC;
        var crf = aCr / aWC;

        // 与去火蝇后的输入混合
        var yOrig = ySrc[vi];
        var cbOrig = cbSrc[vi];
        var crOrig = crSrc[vi];
        var yo = yOrig + by * (yf - yOrig);
        var cbo = cbOrig + bc * (cbf - cbOrig);
        var cro = crOrig + bc * (crf - crOrig);

        var ro = yo + 1.574800 * cro;
        var go = yo - 0.187324 * cbo - 0.468124 * cro;
        var bo = yo + 1.855600 * cbo;

        var dst = vi << 2;
        rgba[dst] = ro <= 0 ? 0 : (ro >= 1 ? 255 : (ro * 255.0 + 0.5) | 0);
        rgba[dst + 1] = go <= 0 ? 0 : (go >= 1 ? 255 : (go * 255.0 + 0.5) | 0);
        rgba[dst + 2] = bo <= 0 ? 0 : (bo >= 1 ? 255 : (bo * 255.0 + 0.5) | 0);
      }
    }
  }

  /* ---------- 3. 分离式亮度高斯模糊 + Luma-Only USM（含 coring 与 ±56 防光晕钳制） ---------- */
  function applySharpenUSM(rgba, w, h, amount, denoiseStrength) {
    var nPix = w * h;
    ensurePlaneBufs(nPix, false);
    var y0Buf = _yBuf;
    var yHBuf = _yTmp;

    // 分辨率自适应 sigma 与 coring 阈值（对齐 studio_engine.py / iss_cuda_kernels.cu）
    var sigma = Math.max(1.0, Math.pow(w / 1500.0, 0.55));
    var rad = Math.max(1, Math.min(12, Math.ceil(sigma * 3.0)));
    var baseTh = w >= 3000 ? 4.5 : 3.0;
    var threshU8 = 1.0 + (baseTh - 1.0) * (1.0 - Math.min(1.0, (denoiseStrength || 0) * 1.4));

    var kLen = rad * 2 + 1;
    var kern = new Float32Array(kLen);
    var inv2s2 = 0.5 / (sigma * sigma);
    var wsum = 0.0;
    for (var k = -rad; k <= rad; k++) {
      var wt = Math.exp(-(k * k) * inv2s2);
      kern[k + rad] = wt;
      wsum += wt;
    }
    var invWsum = 1.0 / wsum;
    for (var ki = 0; ki < kLen; ki++) kern[ki] *= invWsum;

    // 提取亮度 Y (0..255)
    for (var p = 0, q = 0; p < nPix; p++, q += 4) {
      y0Buf[p] = 0.2126 * rgba[q] + 0.7152 * rgba[q + 1] + 0.0722 * rgba[q + 2];
    }

    // 水平高斯模糊（边界 replicate）
    var wm1 = w - 1;
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var acc = 0.0;
        for (var j = -rad; j <= rad; j++) {
          var nx = x + j;
          if (nx < 0) nx = 0;
          else if (nx > wm1) nx = wm1;
          acc += kern[j + rad] * y0Buf[row + nx];
        }
        yHBuf[row + x] = acc;
      }
    }

    // 垂直高斯模糊 + Luma-Only USM 叠加回 RGB
    var hm1 = h - 1;
    for (var vy = 0; vy < h; vy++) {
      var vrow = vy * w;
      for (var vx = 0; vx < w; vx++) {
        var yb = 0.0;
        for (var m = -rad; m <= rad; m++) {
          var ny = vy + m;
          if (ny < 0) ny = 0;
          else if (ny > hm1) ny = hm1;
          yb += kern[m + rad] * yHBuf[ny * w + vx];
        }
        var idx = vrow + vx;
        var dY = y0Buf[idx] - yb;
        var ad = dY >= 0 ? dY : -dY;
        if (ad > threshU8) {
          var dEff = (dY >= 0 ? (ad - threshU8) : -(ad - threshU8)) * amount;
          if (dEff > 56.0) dEff = 56.0;
          else if (dEff < -56.0) dEff = -56.0;
          var dst = idx << 2;
          var r = rgba[dst] + dEff;
          var g = rgba[dst + 1] + dEff;
          var b = rgba[dst + 2] + dEff;
          rgba[dst] = r <= 0 ? 0 : (r >= 255 ? 255 : (r + 0.5) | 0);
          rgba[dst + 1] = g <= 0 ? 0 : (g >= 255 ? 255 : (g + 0.5) | 0);
          rgba[dst + 2] = b <= 0 ? 0 : (b >= 255 ? 255 : (b + 0.5) | 0);
        }
      }
    }
  }

  /* ---------- 4. 线性 RGB -> RGBA8 色调映射主入口 ---------- */
  function tonemapToRGBA(linearRgb, outW, outH, ispOpts, outU8Clamped) {
    var w = outW | 0;
    var h = outH | 0;
    var nPix = Math.max(0, w * h);
    var opts = ispOpts || {};

    var rawPct = opts.percentile;
    var percentile = (rawPct !== undefined && rawPct !== null && isFinite(rawPct)) ? +rawPct : 99.4;

    var rawEv = (opts.exposureEv !== undefined) ? opts.exposureEv : opts.exposure_ev;
    var exposureEv = (rawEv !== undefined && rawEv !== null && isFinite(rawEv)) ? +rawEv : 0.15;

    var rawSh = opts.shoulder;
    var shoulder = (rawSh !== undefined && rawSh !== null && isFinite(rawSh)) ? Math.max(0.0, +rawSh) : 0.45;

    var rawDn = opts.denoise;
    var denoise = (rawDn !== undefined && rawDn !== null && isFinite(rawDn)) ? Math.max(0.0, Math.min(1.0, +rawDn)) : 0.0;

    var rawSp = opts.sharpen;
    var sharpen = (rawSp !== undefined && rawSp !== null && isFinite(rawSp)) ? Math.max(0.0, Math.min(2.0, +rawSp)) : 0.0;

    var rawFix = (opts.fixedScale !== undefined) ? opts.fixedScale : opts.fixed_scale;
    var hasFixed = (rawFix !== undefined && rawFix !== null && isFinite(rawFix) && +rawFix > 1e-15);
    var scale = hasFixed ? +rawFix : computeAutoScale(linearRgb, w, h, percentile);
    if (!(scale > 1e-15) || !isFinite(scale)) scale = 1.0;

    var gain = Math.pow(2.0, exposureEv) / scale;
    var rgba = (outU8Clamped && outU8Clamped.length >= nPix * 4)
      ? outU8Clamped
      : new Uint8ClampedArray(nPix * 4);

    var lut = SRGB_LUT_U8;
    var lutN = SRGB_LUT_N;
    var linSlope = 12.92 * 255.0;
    var linCut = 0.0031308;
    var useU32 = IS_LITTLE_ENDIAN && ((rgba.byteOffset & 3) === 0);
    var out32 = useU32 ? new Uint32Array(rgba.buffer, rgba.byteOffset, nPix) : null;

    if (shoulder > 0.0) {
      for (var p = 0, si = 0, di = 0; p < nPix; p++, si += 3, di += 4) {
        var r = linearRgb[si];
        var r8 = 0;
        if (r > 0.0 && r < Infinity) {
          r *= gain;
          r = r / (1.0 + r * shoulder);
          r8 = r >= 1.0 ? 255 : (r <= linCut ? ((r * linSlope + 0.5) | 0) : lut[(r * lutN + 0.5) | 0]);
        }

        var g = linearRgb[si + 1];
        var g8 = 0;
        if (g > 0.0 && g < Infinity) {
          g *= gain;
          g = g / (1.0 + g * shoulder);
          g8 = g >= 1.0 ? 255 : (g <= linCut ? ((g * linSlope + 0.5) | 0) : lut[(g * lutN + 0.5) | 0]);
        }

        var b = linearRgb[si + 2];
        var b8 = 0;
        if (b > 0.0 && b < Infinity) {
          b *= gain;
          b = b / (1.0 + b * shoulder);
          b8 = b >= 1.0 ? 255 : (b <= linCut ? ((b * linSlope + 0.5) | 0) : lut[(b * lutN + 0.5) | 0]);
        }

        if (out32) {
          out32[p] = 0xFF000000 | (b8 << 16) | (g8 << 8) | r8;
        } else {
          rgba[di] = r8;
          rgba[di + 1] = g8;
          rgba[di + 2] = b8;
          rgba[di + 3] = 255;
        }
      }
    } else {
      for (var p2 = 0, si2 = 0, di2 = 0; p2 < nPix; p2++, si2 += 3, di2 += 4) {
        var r2 = linearRgb[si2];
        var r28 = 0;
        if (r2 > 0.0 && r2 < Infinity) {
          r2 *= gain;
          r28 = r2 >= 1.0 ? 255 : (r2 <= linCut ? ((r2 * linSlope + 0.5) | 0) : lut[(r2 * lutN + 0.5) | 0]);
        }

        var g2 = linearRgb[si2 + 1];
        var g28 = 0;
        if (g2 > 0.0 && g2 < Infinity) {
          g2 *= gain;
          g28 = g2 >= 1.0 ? 255 : (g2 <= linCut ? ((g2 * linSlope + 0.5) | 0) : lut[(g2 * lutN + 0.5) | 0]);
        }

        var b2 = linearRgb[si2 + 2];
        var b28 = 0;
        if (b2 > 0.0 && b2 < Infinity) {
          b2 *= gain;
          b28 = b2 >= 1.0 ? 255 : (b2 <= linCut ? ((b2 * linSlope + 0.5) | 0) : lut[(b2 * lutN + 0.5) | 0]);
        }

        if (out32) {
          out32[p2] = 0xFF000000 | (b28 << 16) | (g28 << 8) | r28;
        } else {
          rgba[di2] = r28;
          rgba[di2 + 1] = g28;
          rgba[di2 + 2] = b28;
          rgba[di2 + 3] = 255;
        }
      }
    }

    if (nPix > 0) {
      if (denoise > 1e-4) {
        applyDenoiseYCbCr(rgba, w, h, denoise);
      }
      if (sharpen > 1e-4) {
        applySharpenUSM(rgba, w, h, sharpen, denoise);
      }
    }

    return { rgba: rgba, autoScale: scale };
  }

  /* ---------- 5. 抗蒙特卡洛噪声焦点锐度读数（结构张量各向异性） ---------- */
  function computeFocusScore(rgba, w, h, roiRect) {
    var W = w | 0, H = h | 0;
    if (!rgba || W < 8 || H < 8) {
      return { score: 0.0, grad: 0.0, focusScore: 0.0, focusGrad: 0.0 };
    }
    var ch = rgba.length >= W * H * 4 ? 4 : 3;

    var x0, y0, rw, rh;
    if (roiRect && isFinite(roiRect.w) && isFinite(roiRect.h) && roiRect.w > 0 && roiRect.h > 0) {
      x0 = Math.max(0, Math.min(W - 1, Math.floor(roiRect.x || 0)));
      y0 = Math.max(0, Math.min(H - 1, Math.floor(roiRect.y || 0)));
      rw = Math.max(1, Math.min(W - x0, Math.floor(roiRect.w)));
      rh = Math.max(1, Math.min(H - y0, Math.floor(roiRect.h)));
    } else {
      var frac = (roiRect && isFinite(roiRect.frac)) ? Math.max(0.1, Math.min(1.0, +roiRect.frac)) : 0.44;
      rw = Math.max(16, Math.round(W * frac));
      rh = Math.max(16, Math.round(H * frac));
      var cx = (roiRect && isFinite(roiRect.u)) ? Math.round(W * roiRect.u) : (W >> 1);
      var cy = (roiRect && isFinite(roiRect.v)) ? Math.round(H * roiRect.v) : (H >> 1);
      x0 = Math.max(0, Math.min(W - rw, cx - (rw >> 1)));
      y0 = Math.max(0, Math.min(H - rh, cy - (rh >> 1)));
    }

    // 限制极大 ROI 的计算量：如超过 256 像素宽则按步长均匀采样
    var step = Math.max(1, Math.floor(Math.max(rw, rh) / 256));
    var pw = Math.floor(rw / step);
    var ph = Math.floor(rh / step);
    if (pw < 14 || ph < 14) {
      // 小区域退化为简洁 Sobel 梯度均方
      if (pw < 3 || ph < 3) return { score: 0.0, grad: 0.0, focusScore: 0.0, focusGrad: 0.0 };
      var lumaS = new Float32Array(pw * ph);
      for (var sy = 0; sy < ph; sy++) {
        var rOff = (y0 + sy * step) * W;
        for (var sx = 0; sx < pw; sx++) {
          var q0 = (rOff + x0 + sx * step) * ch;
          lumaS[sy * pw + sx] = 0.2126 * rgba[q0] + 0.7152 * rgba[q0 + 1] + 0.0722 * rgba[q0 + 2];
        }
      }
      var gSum = 0.0, gCnt = 0;
      for (var gy0 = 1; gy0 < ph - 1; gy0++) {
        for (var gx0 = 1; gx0 < pw - 1; gx0++) {
          var ci = gy0 * pw + gx0;
          var dx = (lumaS[ci + 1] - lumaS[ci - 1]) * 0.5;
          var dy = (lumaS[ci + pw] - lumaS[ci - pw]) * 0.5;
          gSum += Math.sqrt(dx * dx + dy * dy);
          gCnt++;
        }
      }
      var gAvg = gCnt > 0 ? gSum / gCnt : 0.0;
      var sc0 = Math.round(gAvg * 10.0) / 10.0;
      return { score: sc0, grad: sc0, focusScore: sc0, focusGrad: sc0 };
    }

    // 1) 提取 ROI 亮度
    var a = new Float32Array(pw * ph);
    var b = new Float32Array(pw * ph);
    for (var py = 0; py < ph; py++) {
      var srcRow = (y0 + py * step) * W;
      var dstRow = py * pw;
      for (var px = 0; px < pw; px++) {
        var qi = (srcRow + x0 + px * step) * ch;
        a[dstRow + px] = 0.2126 * rgba[qi] + 0.7152 * rgba[qi + 1] + 0.0722 * rgba[qi + 2];
      }
    }

    // 2) 4 次可分离 [0.25, 0.5, 0.25] 二项平滑，滤除各向同性光线散粒噪声
    var cw = pw, chh = ph;
    for (var pass = 0; pass < 4; pass++) {
      var nw = cw - 2;
      var nh = chh - 2;
      if (nw < 8 || nh < 8) break;
      for (var iy = 0; iy < chh; iy++) {
        var rIn = iy * cw, rOut = iy * nw;
        for (var ix = 0; ix < nw; ix++) {
          b[rOut + ix] = 0.25 * a[rIn + ix] + 0.50 * a[rIn + ix + 1] + 0.25 * a[rIn + ix + 2];
        }
      }
      for (var iy2 = 0; iy2 < nh; iy2++) {
        var r0 = iy2 * nw, r1 = r0 + nw, r2 = r1 + nw;
        for (var ix2 = 0; ix2 < nw; ix2++) {
          a[r0 + ix2] = 0.25 * b[r0 + ix2] + 0.50 * b[r1 + ix2] + 0.25 * b[r2 + ix2];
        }
      }
      cw = nw;
      chh = nh;
    }

    // 3) 3x3 Sobel 梯度 -> 结构张量分量 gx^2, gy^2, gx*gy
    var gw = cw - 2, gh = chh - 2;
    if (gw < 6 || gh < 6) return { score: 0.0, grad: 0.0, focusScore: 0.0, focusGrad: 0.0 };
    var nG = gw * gh;
    var gxx = new Float32Array(nG);
    var gyy = new Float32Array(nG);
    var gxy = new Float32Array(nG);

    for (var sy2 = 0; sy2 < gh; sy2++) {
      var ru = sy2 * cw, rm = ru + cw, rd = rm + cw;
      var ro = sy2 * gw;
      for (var sx2 = 0; sx2 < gw; sx2++) {
        var gx = ((a[ru + sx2 + 2] + 2.0 * a[rm + sx2 + 2] + a[rd + sx2 + 2]) -
                  (a[ru + sx2] + 2.0 * a[rm + sx2] + a[rd + sx2])) * 0.25;
        var gy = ((a[rd + sx2] + 2.0 * a[rd + sx2 + 1] + a[rd + sx2 + 2]) -
                  (a[ru + sx2] + 2.0 * a[ru + sx2 + 1] + a[ru + sx2 + 2])) * 0.25;
        gxx[ro + sx2] = gx * gx;
        gyy[ro + sx2] = gy * gy;
        gxy[ro + sx2] = gx * gy;
      }
    }

    // 4) 5x5 盒式均值聚合结构张量并计算特征值各向异性 (lambda1 - lambda2)
    var bw = gw - 4, bh = gh - 4;
    if (bw < 2 || bh < 2) return { score: 0.0, grad: 0.0, focusScore: 0.0, focusGrad: 0.0 };
    var nB = bw * bh;
    var anisoE = new Float32Array(nB);
    var tmpHxx = new Float32Array(gh * bw);
    var tmpHyy = new Float32Array(gh * bw);
    var tmpHxy = new Float32Array(gh * bw);

    for (var hy2 = 0; hy2 < gh; hy2++) {
      var ri = hy2 * gw, ro2 = hy2 * bw;
      var sxx = gxx[ri] + gxx[ri + 1] + gxx[ri + 2] + gxx[ri + 3] + gxx[ri + 4];
      var syy = gyy[ri] + gyy[ri + 1] + gyy[ri + 2] + gyy[ri + 3] + gyy[ri + 4];
      var sxy = gxy[ri] + gxy[ri + 1] + gxy[ri + 2] + gxy[ri + 3] + gxy[ri + 4];
      tmpHxx[ro2] = sxx * 0.2;
      tmpHyy[ro2] = syy * 0.2;
      tmpHxy[ro2] = sxy * 0.2;
      for (var hx2 = 1; hx2 < bw; hx2++) {
        sxx += gxx[ri + hx2 + 4] - gxx[ri + hx2 - 1];
        syy += gyy[ri + hx2 + 4] - gyy[ri + hx2 - 1];
        sxy += gxy[ri + hx2 + 4] - gxy[ri + hx2 - 1];
        tmpHxx[ro2 + hx2] = sxx * 0.2;
        tmpHyy[ro2 + hx2] = syy * 0.2;
        tmpHxy[ro2 + hx2] = sxy * 0.2;
      }
    }

    for (var bx2 = 0; bx2 < bw; bx2++) {
      var vxx = tmpHxx[bx2] + tmpHxx[bw + bx2] + tmpHxx[2 * bw + bx2] + tmpHxx[3 * bw + bx2] + tmpHxx[4 * bw + bx2];
      var vyy = tmpHyy[bx2] + tmpHyy[bw + bx2] + tmpHyy[2 * bw + bx2] + tmpHyy[3 * bw + bx2] + tmpHyy[4 * bw + bx2];
      var vxy = tmpHxy[bx2] + tmpHxy[bw + bx2] + tmpHxy[2 * bw + bx2] + tmpHxy[3 * bw + bx2] + tmpHxy[4 * bw + bx2];
      var d0 = (vxx - vyy) * 0.2;
      var c0 = vxy * 0.2;
      anisoE[bx2] = Math.sqrt(Math.max(0.0, d0 * d0 + 4.0 * c0 * c0));
      for (var by2 = 1; by2 < bh; by2++) {
        vxx += tmpHxx[(by2 + 4) * bw + bx2] - tmpHxx[(by2 - 1) * bw + bx2];
        vyy += tmpHyy[(by2 + 4) * bw + bx2] - tmpHyy[(by2 - 1) * bw + bx2];
        vxy += tmpHxy[(by2 + 4) * bw + bx2] - tmpHxy[(by2 - 1) * bw + bx2];
        var d1 = (vxx - vyy) * 0.2;
        var c1 = vxy * 0.2;
        anisoE[by2 * bw + bx2] = Math.sqrt(Math.max(0.0, d1 * d1 + 4.0 * c1 * c1));
      }
    }

    // 5) 取 top 12%（>= P88）能量均值并按 P85 亮度归一化
    var anisoCopy = new Float32Array(anisoE);
    var p88 = quickselect3(anisoCopy, 0, nB - 1, Math.floor(0.88 * (nB - 1)));
    var eSum = 0.0, gSum2 = 0.0, cnt = 0;
    for (var k2 = 0; k2 < nB; k2++) {
      var ev = anisoE[k2];
      if (ev >= p88) {
        eSum += ev;
        gSum2 += Math.sqrt(ev);
        cnt++;
      }
    }
    var eMean = cnt > 0 ? eSum / cnt : 0.0;
    var gMean = cnt > 0 ? gSum2 / cnt : 0.0;

    var nA = cw * chh;
    var aCopy = a.slice(0, nA);
    var p85 = quickselect3(aCopy, 0, nA - 1, Math.floor(0.85 * (nA - 1)));
    var lumaNorm = Math.max(24.0, p85 + 16.0);
    var score = Math.round(((eMean / (lumaNorm * lumaNorm)) * 250000.0) * 10.0) / 10.0;
    var grad = Math.round(gMean * 10.0) / 10.0;

    return { score: score, grad: grad, focusScore: score, focusGrad: grad };
  }

  return {
    computeAutoScale: computeAutoScale,
    tonemapToRGBA: tonemapToRGBA,
    computeFocusScore: computeFocusScore
  };
})();

if (typeof module !== 'undefined') module.exports = SHOT_ISP;
