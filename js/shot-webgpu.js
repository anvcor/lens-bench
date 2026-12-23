/* ============================================================================
   shot-webgpu.js — WebGPU Real-Time Multi-Spectral 2.5D Optical Ray-Tracing Backend
   Exports global `SHOTGPU`:
     - SHOTGPU.isSupported() -> boolean
     - SHOTGPU.create() -> Promise<backend>
       backend.info() -> { type: 'gpu', label: string }
       backend.render(lensPack, sceneData, opts, callbacks) -> { cancel(), promise }
       backend.dispose()
   Requires global `SHOT_GPU_SOURCE` (inlined from src/gpu/shot.wgsl by build.js).
   ============================================================================ */
var SHOTGPU = (function () {
  'use strict';

  var WORKGROUP_TRACE = 128;
  var WORKGROUP_FLUSH = 256;
  var LENS_UNIFORM_BYTES = 144; // 36 x 4B
  var DISP_UNIFORM_BYTES = 80;  // 20 x 4B
  var MAX_DISP_SLOTS = 128;
  var MAX_CHUNK_BUNDLES = 3000000;  // <= 23,438 workgroups (< 65,535)
  var MAX_SUBMIT_BUNDLES = 4000000; // ~15-50 ms per GPU submit (anti-TDR & snappy cancel)
  var COUNTER_FLUSH_BUNDLES = 800000000; // 2.4B rays < 4.29B u32 max

  function isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
  }

  function align4(bytes) {
    return Math.max(4, Math.ceil(bytes / 4) * 4);
  }

  function gcd(a, b) {
    a = a >>> 0;
    b = b >>> 0;
    while (b !== 0) {
      var t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  function isPow2(n) {
    return n > 0 && (n & (n - 1)) === 0;
  }

  function log2Int(n) {
    var k = 0;
    while ((1 << k) < n && k < 30) k++;
    return k;
  }

  function nearestCoprime(target, m) {
    if (m <= 2) return 1;
    var base = Math.max(1, Math.min(m - 1, Math.round(target)));
    if (gcd(base, m) === 1) return base;
    for (var d = 1; d < m; d++) {
      if (base + d < m && gcd(base + d, m) === 1) return base + d;
      if (base - d >= 1 && gcd(base - d, m) === 1) return base - d;
    }
    return 1;
  }

  function computeRadialSchedule(totalNSub, isCartBokeh, mGrid) {
    if (totalNSub <= 1) return { radShift: 0, radStride: 1 };
    if (isCartBokeh && mGrid >= 128) {
      // 2D well-spaced coprime stride over M x M bokeh grid (full orb from Pass 1!)
      var stepY = Math.max(1, Math.round(mGrid * 0.61803398875));
      var stepX = Math.max(1, Math.round(mGrid * 0.75487766625));
      var target = (stepY * mGrid + stepX) % totalNSub;
      return { radShift: 0, radStride: nearestCoprime(target, totalNSub) };
    }
    if (isPow2(totalNSub)) {
      return { radShift: log2Int(totalNSub), radStride: 1 };
    }
    // Irrational e/10 (algebraically independent of Golden Angle, R2, sqrt(2,3,7))
    return { radShift: 0, radStride: nearestCoprime(totalNSub * 0.2718281828, totalNSub) };
  }

  function roundBokehRaysToGrid(n) {
    var ni = Math.max(1, Math.round(n));
    if (ni >= 16384) {
      var m = Math.max(128, Math.round(Math.sqrt(ni * (4.0 / Math.PI))));
      return { totalNSub: m * m, mGrid: m };
    }
    return { totalNSub: ni, mGrid: 0 };
  }

  function planPasses(targetSpp) {
    var target = Math.max(1, Math.round(targetSpp || 1));
    if (target <= 1) return [1];
    var passes = [];
    var done = 0;
    var step = 1;
    var maxStep = Math.max(8, Math.min(32, Math.ceil(target / 4)));
    while (done < target) {
      var rem = target - done;
      var cur = Math.min(step, rem);
      passes.push(cur);
      done += cur;
      if (passes.length >= 2) {
        step = Math.min(maxStep, step * 2);
      }
    }
    return passes;
  }

  function formatAdapterName(info) {
    if (!info) return 'GPU';
    var name = (info.description || info.device || info.architecture || info.vendor || '').trim();
    if (!name) return 'GPU';
    return name;
  }

  async function resolveAdapterLabel(adapter) {
    try {
      if (adapter.info) {
        var n1 = formatAdapterName(adapter.info);
        if (n1) return 'WebGPU (' + n1 + ')';
      }
      if (typeof adapter.requestAdapterInfo === 'function') {
        var info = await adapter.requestAdapterInfo();
        var n2 = formatAdapterName(info);
        if (n2) return 'WebGPU (' + n2 + ')';
      }
    } catch (e) {
      // Ignore optional adapter info errors
    }
    return 'WebGPU (GPU)';
  }

  async function create() {
    if (!isSupported()) {
      throw new Error('当前浏览器不支持 WebGPU');
    }
    if (typeof SHOT_GPU_SOURCE !== 'string' || !SHOT_GPU_SOURCE) {
      throw new Error('缺少 SHOT_GPU_SOURCE 着色器源码');
    }

    var adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      adapter = await navigator.gpu.requestAdapter();
    }
    if (!adapter) {
      throw new Error('未找到可用的 WebGPU 显卡适配器');
    }

    var adapterLabel = await resolveAdapterLabel(adapter);
    var al = adapter.limits || {};
    var reqLimits = {};
    if (typeof al.maxStorageBufferBindingSize === 'number') {
      reqLimits.maxStorageBufferBindingSize = Math.min(al.maxStorageBufferBindingSize, 512 * 1024 * 1024);
    }
    if (typeof al.maxBufferSize === 'number') {
      reqLimits.maxBufferSize = Math.min(al.maxBufferSize, 512 * 1024 * 1024);
    }

    var device = await adapter.requestDevice({ requiredLimits: reqLimits });
    var limits = device.limits || {};
    var maxStorageBinding = limits.maxStorageBufferBindingSize || (128 * 1024 * 1024);
    var maxBufferSize = limits.maxBufferSize || (256 * 1024 * 1024);
    var maxWgX = limits.maxComputeWorkgroupsPerDimension || 65535;
    var dispStride = Math.max(256, limits.minUniformBufferOffsetAlignment || 256);

    var lostMsg = null;
    var validationErr = null;
    var disposed = false;

    device.addEventListener('uncapturederror', function (ev) {
      if (ev && ev.error && ev.error.message) {
        validationErr = validationErr || ev.error.message;
      }
    });
    device.lost.then(function (info) {
      lostMsg = (info && (info.message || info.reason)) || 'unknown';
    });

    function assertAvailable() {
      if (disposed) throw new Error('WebGPU 实拍后端已销毁');
      if (lostMsg) throw new Error('WebGPU 设备丢失: ' + lostMsg);
      if (validationErr) throw new Error('WebGPU 验证错误: ' + validationErr);
    }

    var shader = null;
    var tracePipeline = null;
    var flushPipeline = null;
    var clearPipeline = null;
    var traceLayout0 = null;
    var traceLayout1 = null;
    var flushLayout0 = null;

    // Persistent reusable buffers
    var lensUniformBuf = null;
    var dispUniformBuf = null;
    var countersBuf = null;
    var countersReadBuf = null;

    // Cached GPU buffer bundles
    var sceneCache = null; // keyed by sceneData ref
    var lensCache = null;  // keyed by lensPack ref
    var frameCache = null; // keyed by outW * outH * 3

    // Render serialization & cancellation state
    var activeCancel = null;
    var serialTail = Promise.resolve();

    function destroyBufferSafe(buf) {
      if (buf) {
        try { buf.destroy(); } catch (e) {}
      }
    }

    function clearSceneCache() {
      if (!sceneCache) return;
      destroyBufferSafe(sceneCache.scenePtBuf);
      destroyBufferSafe(sceneCache.occLayersBuf);
      destroyBufferSafe(sceneCache.occDataBuf);
      sceneCache = null;
    }

    function clearLensCache() {
      if (!lensCache) return;
      destroyBufferSafe(lensCache.surfsBuf);
      destroyBufferSafe(lensCache.lensFloatBuf);
      destroyBufferSafe(lensCache.wlIcdfBuf);
      lensCache = null;
    }

    function clearFrameCache() {
      if (!frameCache) return;
      destroyBufferSafe(frameCache.accumU32Buf);
      destroyBufferSafe(frameCache.frameLinearBuf);
      destroyBufferSafe(frameCache.stagingReadBuf);
      frameCache = null;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (activeCancel) {
        try { activeCancel(); } catch (e) {}
        activeCancel = null;
      }
      clearSceneCache();
      clearLensCache();
      clearFrameCache();
      destroyBufferSafe(lensUniformBuf);
      destroyBufferSafe(dispUniformBuf);
      destroyBufferSafe(countersBuf);
      destroyBufferSafe(countersReadBuf);
      lensUniformBuf = null;
      dispUniformBuf = null;
      countersBuf = null;
      countersReadBuf = null;
      try { device.destroy(); } catch (e) {}
    }

    try {
      shader = device.createShaderModule({
        label: 'Shot optical ray-tracing kernels',
        code: SHOT_GPU_SOURCE
      });
      if (typeof shader.getCompilationInfo === 'function') {
        var compInfo = await shader.getCompilationInfo();
        var errors = [];
        for (var mi = 0; mi < compInfo.messages.length; mi++) {
          var m = compInfo.messages[mi];
          if (m.type === 'error') {
            errors.push('L' + m.lineNum + ':' + m.linePos + ' ' + m.message);
          }
        }
        if (errors.length > 0) {
          throw new Error('WGSL 着色器编译失败:\n' + errors.join('\n'));
        }
      }

      traceLayout0 = device.createBindGroupLayout({
        label: 'shot-trace-bgl-0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
        ]
      });

      traceLayout1 = device.createBindGroupLayout({
        label: 'shot-trace-bgl-1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }
        ]
      });

      flushLayout0 = device.createBindGroupLayout({
        label: 'shot-flush-bgl-0',
        entries: [
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
        ]
      });

      var tracePipeLayout = device.createPipelineLayout({
        label: 'shot-trace-pl',
        bindGroupLayouts: [traceLayout0, traceLayout1]
      });
      var flushPipeLayout = device.createPipelineLayout({
        label: 'shot-flush-pl',
        bindGroupLayouts: [flushLayout0]
      });

      var pipes = await Promise.all([
        device.createComputePipelineAsync({
          label: 'shotTraceLayer',
          layout: tracePipeLayout,
          compute: { module: shader, entryPoint: 'shotTraceLayer' }
        }),
        device.createComputePipelineAsync({
          label: 'shotFlushAccum',
          layout: flushPipeLayout,
          compute: { module: shader, entryPoint: 'shotFlushAccum' }
        }),
        device.createComputePipelineAsync({
          label: 'shotClearFrame',
          layout: flushPipeLayout,
          compute: { module: shader, entryPoint: 'shotClearFrame' }
        })
      ]);
      tracePipeline = pipes[0];
      flushPipeline = pipes[1];
      clearPipeline = pipes[2];

      lensUniformBuf = device.createBuffer({
        label: 'shot-lens-uniforms',
        size: LENS_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      dispUniformBuf = device.createBuffer({
        label: 'shot-disp-uniforms-ring',
        size: MAX_DISP_SLOTS * dispStride,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      countersBuf = device.createBuffer({
        label: 'shot-counters',
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      countersReadBuf = device.createBuffer({
        label: 'shot-counters-read',
        size: 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });

      assertAvailable();
    } catch (err) {
      dispose();
      throw err;
    }

    function checkBufferLimit(label, bytes) {
      if (bytes > maxStorageBinding || bytes > maxBufferSize) {
        var mb = (bytes / (1024 * 1024)).toFixed(1);
        var limMb = (Math.min(maxStorageBinding, maxBufferSize) / (1024 * 1024)).toFixed(1);
        throw new Error(label + ' 所需显存 (' + mb + ' MB) 超过当前 WebGPU 单缓冲上限 (' + limMb + ' MB)');
      }
    }

    function ensureSceneUploaded(sceneData) {
      if (sceneCache && sceneCache.ref === sceneData) {
        return sceneCache;
      }
      clearSceneCache();

      var ptCount = (sceneData.ptCount | 0);
      var ptRgbOff = ptCount * 3;
      var ptJitOff = ptCount * 6;
      var ptTotalFloats = Math.max(4, ptCount * 7);
      var ptBytes = align4(ptTotalFloats * 4);
      checkBufferLimit('场景点云缓冲', ptBytes);

      var scenePtBuf = device.createBuffer({
        label: 'shot-scene-pts',
        size: ptBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      if (ptCount > 0) {
        device.queue.writeBuffer(scenePtBuf, 0, sceneData.ptXyz.buffer, sceneData.ptXyz.byteOffset, ptCount * 3 * 4);
        device.queue.writeBuffer(scenePtBuf, ptRgbOff * 4, sceneData.ptRgb.buffer, sceneData.ptRgb.byteOffset, ptCount * 3 * 4);
        device.queue.writeBuffer(scenePtBuf, ptJitOff * 4, sceneData.ptJitter.buffer, sceneData.ptJitter.byteOffset, ptCount * 4);
      }

      var nOcc = (sceneData.nOccLayers | 0);
      var occArr = sceneData.occLayers || [];
      var occRecBytes = Math.max(64, nOcc * 64);
      var occRaw = new ArrayBuffer(occRecBytes);
      var ou = new Uint32Array(occRaw);
      var of = new Float32Array(occRaw);
      for (var oc = 0; oc < nOcc; oc++) {
        var o = occArr[oc];
        var b = oc * 16;
        ou[b + 0] = (o && o.hasMap) ? 1 : 0;
        ou[b + 1] = o ? (o.w >>> 0) : 0;
        ou[b + 2] = o ? (o.h >>> 0) : 0;
        ou[b + 3] = o ? (o.off >>> 0) : 0;
        of[b + 4] = o ? (o.zMin || 0) : 0;
        of[b + 5] = o ? (o.zMax || 0) : 0;
        of[b + 6] = o ? (o.invAovH || 0) : 0;
        of[b + 7] = o ? (o.invAovV || 0) : 0;
        of[b + 8] = o ? (o.txMin || 0) : 0;
        of[b + 9] = o ? (o.txMax || 0) : 0;
        of[b + 10] = o ? (o.tyMin || 0) : 0;
        of[b + 11] = o ? (o.tyMax || 0) : 0;
      }
      var occLayersBuf = device.createBuffer({
        label: 'shot-occ-layers',
        size: occRecBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(occLayersBuf, 0, occRaw);

      var occZ = sceneData.occZBuf;
      var occA = sceneData.occABuf;
      var occT = sceneData.occTileBuf;
      var occZLen = occZ ? occZ.length : 0;
      var occALen = occA ? occA.length : 0;
      var occTLen = occT ? occT.length : 0;
      var occAOff = occZLen;
      var occTileOff = occZLen + occALen;
      var occDataFloats = Math.max(4, occZLen + occALen + occTLen);
      var occDataBytes = align4(occDataFloats * 4);
      checkBufferLimit('2.5D 遮挡图缓冲', occDataBytes);

      var occDataBuf = device.createBuffer({
        label: 'shot-occ-data',
        size: occDataBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      if (occZLen > 0) {
        device.queue.writeBuffer(occDataBuf, 0, occZ.buffer, occZ.byteOffset, occZLen * 4);
      }
      if (occALen > 0) {
        device.queue.writeBuffer(occDataBuf, occAOff * 4, occA.buffer, occA.byteOffset, occALen * 4);
      }
      if (occTLen > 0) {
        device.queue.writeBuffer(occDataBuf, occTileOff * 4, occT.buffer, occT.byteOffset, occTLen * 4);
      }

      // Compute per-layer peak RGB once per scene for overflow-proof fixed-point quantization
      var layers = sceneData.layers || [];
      var nLayers = sceneData.nLayers != null ? sceneData.nLayers : layers.length;
      var layerMaxRgb = new Float32Array(nLayers);
      var ptRgb = sceneData.ptRgb;
      for (var li = 0; li < nLayers; li++) {
        var lay = layers[li];
        var mx = 0.0;
        if (lay && lay.nPts > 0 && ptRgb) {
          var sIdx = lay.ptOff * 3;
          var eIdx = Math.min(ptRgb.length, (lay.ptOff + lay.nPts) * 3);
          for (var k = sIdx; k < eIdx; k++) {
            var v = ptRgb[k];
            if (v > mx) mx = v;
          }
        }
        layerMaxRgb[li] = mx > 0.0 ? mx : 1.0;
      }

      var traceBindGroup1 = device.createBindGroup({
        label: 'shot-trace-bg1',
        layout: traceLayout1,
        entries: [
          { binding: 0, resource: { buffer: scenePtBuf } },
          { binding: 1, resource: { buffer: occLayersBuf } },
          { binding: 2, resource: { buffer: occDataBuf } }
        ]
      });

      sceneCache = {
        ref: sceneData,
        scenePtBuf: scenePtBuf,
        occLayersBuf: occLayersBuf,
        occDataBuf: occDataBuf,
        traceBindGroup1: traceBindGroup1,
        ptRgbOff: ptRgbOff,
        ptJitOff: ptJitOff,
        occAOff: occAOff,
        occTileOff: occTileOff,
        nOccLayers: nOcc,
        layerMaxRgb: layerMaxRgb
      };
      return sceneCache;
    }

    function ensureLensUploaded(lensPack) {
      if (lensCache && lensCache.ref === lensPack) {
        return lensCache;
      }
      clearLensCache();

      var ns = lensPack.ns | 0;
      var nWl = (lensPack.nWl | 0) || 128;

      var surfBytes = Math.max(64, ns * 64);
      var surfRaw = new ArrayBuffer(surfBytes);
      var sf = new Float32Array(surfRaw);
      var su = new Uint32Array(surfRaw);
      for (var s = 0; s < ns; s++) {
        var b = s * 16;
        sf[b + 0] = lensPack.curv[s] || 0;
        sf[b + 1] = lensPack.conic ? (lensPack.conic[s] || 0) : 0;
        sf[b + 2] = lensPack.thi[s] || 0;
        sf[b + 3] = lensPack.sd2 ? (lensPack.sd2[s] || 0) : 0;
        sf[b + 4] = lensPack.minSd2 ? (lensPack.minSd2[s] || 0) : 0;
        su[b + 5] = (lensPack.surfType ? lensPack.surfType[s] : 0) >>> 0;
        su[b + 6] = (lensPack.asphOffset ? lensPack.asphOffset[s] : 0) >>> 0;
        su[b + 7] = (lensPack.asphCount ? lensPack.asphCount[s] : 0) >>> 0;
        var sc = (lensPack.asphScale && lensPack.asphScale[s] > 0 && Number.isFinite(lensPack.asphScale[s]))
          ? lensPack.asphScale[s]
          : 1.0;
        sf[b + 8] = sc;
        su[b + 9] = (lensPack.doeOffset ? lensPack.doeOffset[s] : 0) >>> 0;
        su[b + 10] = (lensPack.doeCount ? lensPack.doeCount[s] : 0) >>> 0;
        su[b + 11] = (lensPack.isRefr && lensPack.isRefr[s]) ? 1 : 0;
      }

      var surfsBuf = device.createBuffer({
        label: 'shot-lens-surfs',
        size: surfBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(surfsBuf, 0, surfRaw);

      var asphPool = lensPack.asphPool && lensPack.asphPool.length > 0 ? lensPack.asphPool : new Float32Array(1);
      var doePool = lensPack.doePool && lensPack.doePool.length > 0 ? lensPack.doePool : new Float32Array(1);
      var muTable = lensPack.muTable && lensPack.muTable.length >= ns * nWl
        ? lensPack.muTable
        : new Float32Array(Math.max(1, ns * nWl)).fill(1.0);
      var nTable = lensPack.nTable && lensPack.nTable.length >= (ns + 1) * nWl
        ? lensPack.nTable
        : new Float32Array(Math.max(1, (ns + 1) * nWl)).fill(1.0);

      var lambdasMm;
      if (lensPack.lambdasMm && lensPack.lambdasMm.length >= nWl) {
        lambdasMm = lensPack.lambdasMm;
      } else {
        lambdasMm = new Float32Array(nWl);
        for (var wi = 0; wi < nWl; wi++) {
          lambdasMm[wi] = lensPack.lambdasNm ? (lensPack.lambdasNm[wi] * 1e-6) : 0.00054607;
        }
      }

      var vigLut = new Float32Array(192);
      if (lensPack.vigLut && lensPack.vigLut.length > 0) {
        vigLut.set(lensPack.vigLut.subarray(0, Math.min(192, lensPack.vigLut.length)));
      }

      var asphPoolOff = 0;
      var doePoolOff = asphPoolOff + asphPool.length;
      var muTableOff = doePoolOff + doePool.length;
      var nTableOff = muTableOff + muTable.length;
      var lambdasOff = nTableOff + nTable.length;
      var vigLutOff = lambdasOff + lambdasMm.length;
      var totalFloats = vigLutOff + 192;

      var packedLensF = new Float32Array(totalFloats);
      packedLensF.set(asphPool, asphPoolOff);
      packedLensF.set(doePool, doePoolOff);
      packedLensF.set(muTable, muTableOff);
      packedLensF.set(nTable, nTableOff);
      packedLensF.set(lambdasMm, lambdasOff);
      packedLensF.set(vigLut, vigLutOff);

      var lensFloatBuf = device.createBuffer({
        label: 'shot-lens-floats',
        size: align4(packedLensF.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(lensFloatBuf, 0, packedLensF);

      // Pack Uint8Array(3072) wlInvCdfGpu into Uint32Array(768) (4 bytes/u32 little-endian)
      var icdfPacked = new Uint32Array(768);
      var icdfSrc = lensPack.wlInvCdfGpu;
      if (icdfSrc && icdfSrc.length >= 3072) {
        for (var w = 0; w < 768; w++) {
          var k = w << 2;
          icdfPacked[w] =
            ((icdfSrc[k] & 0xff) |
            ((icdfSrc[k + 1] & 0xff) << 8) |
            ((icdfSrc[k + 2] & 0xff) << 16) |
            ((icdfSrc[k + 3] & 0xff) << 24)) >>> 0;
        }
      }
      var wlIcdfBuf = device.createBuffer({
        label: 'shot-wl-icdf',
        size: icdfPacked.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(wlIcdfBuf, 0, icdfPacked);

      lensCache = {
        ref: lensPack,
        surfsBuf: surfsBuf,
        lensFloatBuf: lensFloatBuf,
        wlIcdfBuf: wlIcdfBuf,
        asphPoolOff: asphPoolOff,
        doePoolOff: doePoolOff,
        muTableOff: muTableOff,
        nTableOff: nTableOff,
        lambdasOff: lambdasOff,
        vigLutOff: vigLutOff
      };
      return lensCache;
    }

    function ensureFrameBuffers(outW, outH) {
      var totalElems = outW * outH * 3;
      if (frameCache && frameCache.totalElems === totalElems) {
        return frameCache;
      }
      clearFrameCache();

      var bytes = align4(totalElems * 4);
      checkBufferLimit('输出帧缓冲 (' + outW + 'x' + outH + ')', bytes);

      var accumU32Buf = device.createBuffer({
        label: 'shot-accum-u32',
        size: bytes,
        usage: GPUBufferUsage.STORAGE
      });
      var frameLinearBuf = device.createBuffer({
        label: 'shot-frame-linear-f32',
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      var stagingReadBuf = device.createBuffer({
        label: 'shot-frame-staging-read',
        size: bytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });

      var flushBindGroup0 = device.createBindGroup({
        label: 'shot-flush-bg0',
        layout: flushLayout0,
        entries: [
          { binding: 1, resource: { buffer: dispUniformBuf, offset: 0, size: DISP_UNIFORM_BYTES } },
          { binding: 5, resource: { buffer: accumU32Buf } },
          { binding: 7, resource: { buffer: frameLinearBuf } }
        ]
      });

      frameCache = {
        outW: outW,
        outH: outH,
        totalElems: totalElems,
        bytes: bytes,
        accumU32Buf: accumU32Buf,
        frameLinearBuf: frameLinearBuf,
        stagingReadBuf: stagingReadBuf,
        flushBindGroup0: flushBindGroup0
      };
      return frameCache;
    }

    function writeDispSlot(slotArrayU8, slotIdx, cfg) {
      var byteOff = slotIdx * dispStride;
      var u = new Uint32Array(slotArrayU8.buffer, byteOff, 20);
      var i = new Int32Array(slotArrayU8.buffer, byteOff, 20);
      var f = new Float32Array(slotArrayU8.buffer, byteOff, 20);
      u[0] = (cfg.layIdx || 0) >>> 0;
      i[1] = (cfg.curOccIndex != null ? cfg.curOccIndex : -1) | 0;
      u[2] = (cfg.ptStart || 0) >>> 0;
      u[3] = (cfg.chunkNPts || 0) >>> 0;
      u[4] = (cfg.passSampleOff || 0) >>> 0;
      u[5] = (cfg.passNSub || 0) >>> 0;
      u[6] = (cfg.totalNSub || 1) >>> 0;
      u[7] = cfg.isBokehDot ? 1 : 0;
      f[8] = cfg.totalNSub > 0 ? (1.0 / cfg.totalNSub) : 1.0;
      f[9] = cfg.lscale || 0.0;
      f[10] = cfg.quantScale || 1.0;
      f[11] = cfg.quantScale > 0 ? (1.0 / cfg.quantScale) : 1.0;
      u[12] = (cfg.totalElems || 0) >>> 0;
      u[13] = (cfg.mGrid || 0) >>> 0;
      f[14] = cfg.mGrid > 0 ? (2.0 / cfg.mGrid) : 0.0;
      u[15] = (cfg.radShift || 0) >>> 0;
      u[16] = (cfg.radStride || 1) >>> 0;
      u[17] = 0;
      u[18] = 0;
      u[19] = 0;
    }

    function render(lensPack, sceneData, opts, callbacks) {
      opts = opts || {};
      callbacks = callbacks || {};

      var cancelled = false;
      function cancel() {
        cancelled = true;
      }
      // Cancel any previously active render immediately so its loop stops ASAP
      if (activeCancel) {
        try { activeCancel(); } catch (e) {}
      }
      activeCancel = cancel;

      var runPromise = serialTail.then(function () {
        return executeRender();
      }, function () {
        return executeRender();
      });
      serialTail = runPromise.then(function () {}, function () {});

      async function executeRender() {
        var outW = Math.max(1, (opts.outW | 0) || 1200);
        var outH = Math.max(1, (opts.outH | 0) || 800);
        var targetSpp = Math.max(1, Math.round(opts.targetSpp || 16));
        var splatMode = (opts.splatMode === 0) ? 0 : 1;
        var usePol = (opts.usePol !== undefined && opts.usePol !== null)
          ? (opts.usePol ? 1 : 0)
          : (lensPack.usePol ? 1 : 0);
        var seedVal = (opts.seed !== undefined && opts.seed !== null) ? Number(opts.seed) : 20261220;
        if (!Number.isFinite(seedVal)) seedVal = 20261220;
        var seedLo = (seedVal >>> 0);
        var seedHi = (Math.floor(Math.abs(seedVal) / 4294967296) >>> 0);

        var totalElems = outW * outH * 3;
        var passes = planPasses(targetSpp);
        var totalPasses = passes.length;
        var tStart = performance.now();

        if (cancelled || disposed) {
          return {
            pass: 0, totalPasses: totalPasses, sppDone: 0, targetSpp: targetSpp,
            progress: 0, emitted: 0, hits: 0, elapsedMs: 0, mraysPerSec: 0,
            linearRgb: new Float32Array(totalElems), outW: outW, outH: outH,
            done: false, cancelled: true
          };
        }

        assertAvailable();

        var layers = sceneData.layers || [];
        var nLayers = sceneData.nLayers != null ? sceneData.nLayers : layers.length;
        var hasAnyPts = (sceneData.ptCount > 0) && nLayers > 0;
        if (!hasAnyPts) {
          var emptyState = {
            pass: 1, totalPasses: 1, sppDone: targetSpp, targetSpp: targetSpp,
            progress: 1, emitted: 0, hits: 0, elapsedMs: performance.now() - tStart, mraysPerSec: 0,
            linearRgb: new Float32Array(totalElems), outW: outW, outH: outH, done: true
          };
          if (typeof callbacks.onProgress === 'function') callbacks.onProgress(emptyState);
          return emptyState;
        }

        var sc = ensureSceneUploaded(sceneData);
        var lc = ensureLensUploaded(lensPack);
        var fc = ensureFrameBuffers(outW, outH);

        // Write LensUniforms (144 bytes)
        var detW = (opts.sensorW > 0 ? opts.sensorW : lensPack.detW) || 36.0;
        var detH = (opts.sensorH > 0 ? opts.sensorH : lensPack.detH) || 24.0;
        var lensRaw = new ArrayBuffer(LENS_UNIFORM_BYTES);
        var lu = new Uint32Array(lensRaw);
        var li = new Int32Array(lensRaw);
        var lf = new Float32Array(lensRaw);
        lu[0] = (lensPack.ns | 0) >>> 0;
        lu[1] = ((lensPack.nWl | 0) || 128) >>> 0;
        li[2] = (lensPack.istop != null ? lensPack.istop : -1) | 0;
        li[3] = (lensPack.nBlades | 0);
        lf[4] = lensPack.stopR || 0.0;
        lf[5] = lensPack.bladeRotRad || 0.0;
        lf[6] = lensPack.sector || (2.0 * Math.PI);
        lf[7] = lensPack.rCirc2 || 0.0;
        lf[8] = lensPack.zImager || 0.0;
        lu[9] = usePol >>> 0;
        lf[10] = lensPack.epZ || 0.0;
        lf[11] = lensPack.epSd || 1.0;
        lf[12] = outW / detW;
        lf[13] = outH / detH;
        lf[14] = 0.5 * outW;
        lf[15] = 0.5 * outH;
        lu[16] = outW >>> 0;
        lu[17] = outH >>> 0;
        lu[18] = splatMode >>> 0;
        lu[19] = (lensPack.hasVig ? 1 : 0) >>> 0;
        lf[20] = lensPack.vigInvTanMax || 0.0;
        lf[21] = lensPack.sceneZOff || 0.0;
        lu[22] = sc.nOccLayers >>> 0;
        lu[23] = seedLo >>> 0;
        lu[24] = seedHi >>> 0;
        lu[25] = lc.asphPoolOff >>> 0;
        lu[26] = lc.doePoolOff >>> 0;
        lu[27] = lc.muTableOff >>> 0;
        lu[28] = lc.nTableOff >>> 0;
        lu[29] = lc.lambdasOff >>> 0;
        lu[30] = lc.vigLutOff >>> 0;
        lu[31] = sc.ptRgbOff >>> 0;
        lu[32] = sc.ptJitOff >>> 0;
        lu[33] = sc.occAOff >>> 0;
        lu[34] = sc.occTileOff >>> 0;
        lu[35] = 0;
        device.queue.writeBuffer(lensUniformBuf, 0, lensRaw);

        // BindGroup 0 for trace pipeline (links current lens + current frame accumU32)
        var traceBindGroup0 = device.createBindGroup({
          label: 'shot-trace-bg0',
          layout: traceLayout0,
          entries: [
            { binding: 0, resource: { buffer: lensUniformBuf } },
            { binding: 1, resource: { buffer: dispUniformBuf, offset: 0, size: DISP_UNIFORM_BYTES } },
            { binding: 2, resource: { buffer: lc.surfsBuf } },
            { binding: 3, resource: { buffer: lc.lensFloatBuf } },
            { binding: 4, resource: { buffer: lc.wlIcdfBuf } },
            { binding: 5, resource: { buffer: fc.accumU32Buf } },
            { binding: 6, resource: { buffer: countersBuf } }
          ]
        });

        // Precompute per-layer totalNSub & progressive radial schedules
        var maxImpSpp = Math.min(65536, Math.max(4096, targetSpp * 16));
        var layerPlans = new Array(nLayers);
        for (var l = 0; l < nLayers; l++) {
          var lay = layers[l];
          var isBokeh = !!(lay && lay.isBokehDot);
          var nPts = lay ? (lay.nPts | 0) : 0;
          var totalNSub = 0;
          var mGrid = 0;
          if (nPts > 0) {
            if (isBokeh) {
              var rawBokeh;
              if (opts.bokehSpp > 0) {
                rawBokeh = opts.bokehSpp;
              } else if (opts.spotRays > 0) {
                rawBokeh = opts.spotRays;
              } else {
                var bMult = (lay.rayMult > 0) ? lay.rayMult : 64;
                if (nPts <= 256) {
                  // Isolated bokeh dots: always >= 16384 so 31.7175° golden-slope Cartesian grid activates
                  rawBokeh = Math.min(262144, Math.max(16384, Math.round(targetSpp * Math.max(bMult, 512))));
                } else if (nPts <= 512) {
                  rawBokeh = Math.min(16384, Math.max(256, Math.round(targetSpp * bMult)));
                } else {
                  rawBokeh = Math.min(4096, Math.max(64, Math.round(targetSpp * bMult)));
                }
              }
              rawBokeh = Math.min(12000000, Math.max(1, rawBokeh));
              var bg = roundBokehRaysToGrid(rawBokeh);
              totalNSub = bg.totalNSub;
              mGrid = bg.mGrid;
            } else {
              var rm = (lay.rayMult > 0) ? lay.rayMult : 1;
              totalNSub = Math.max(1, Math.min(maxImpSpp, Math.round(targetSpp * rm)));
            }
          }
          var sched = computeRadialSchedule(totalNSub, isBokeh && mGrid >= 128, mGrid);
          layerPlans[l] = {
            lay: lay,
            isBokeh: isBokeh,
            nPts: nPts,
            ptOff: lay ? (lay.ptOff | 0) : 0,
            occIndex: (lay && lay.occIndex != null) ? (lay.occIndex | 0) : -1,
            rawLscale: lay ? (lay.lscale || 0.0) : 0.0,
            totalNSub: totalNSub,
            mGrid: mGrid,
            radShift: sched.radShift,
            radStride: sched.radStride,
            maxRgb: sc.layerMaxRgb[l] || 1.0
          };
        }

        // Reusable CPU staging for dynamic uniform ring
        var dispRingBytes = new Uint8Array(MAX_DISP_SLOTS * dispStride);
        var zeroCounters = new Uint32Array(4);
        var flushWgX = Math.min(maxWgX, Math.max(1, Math.ceil(totalElems / WORKGROUP_FLUSH)));

        // Step 0: Clear frameLinearF32, accumU32, and counters
        writeDispSlot(dispRingBytes, 0, { totalElems: totalElems });
        device.queue.writeBuffer(dispUniformBuf, 0, dispRingBytes, 0, dispStride);
        device.queue.writeBuffer(countersBuf, 0, zeroCounters);
        var initEnc = device.createCommandEncoder({ label: 'shot-clear-frame' });
        var clearPass = initEnc.beginComputePass({ label: 'shotClearFrame' });
        clearPass.setPipeline(clearPipeline);
        clearPass.setBindGroup(0, fc.flushBindGroup0, [0]);
        clearPass.dispatchWorkgroups(flushWgX);
        clearPass.end();
        device.queue.submit([initEnc.finish()]);

        var totalEmitted = 0;
        var totalHits = 0;
        var sppDone = 0;
        var lastState = null;

        async function readAndResetCounters(encOrNull) {
          var enc = encOrNull || device.createCommandEncoder({ label: 'shot-read-counters' });
          enc.copyBufferToBuffer(countersBuf, 0, countersReadBuf, 0, 16);
          device.queue.submit([enc.finish()]);
          var mapped = false;
          try {
            await countersReadBuf.mapAsync(GPUMapMode.READ);
            mapped = true;
            var cv = new Uint32Array(countersReadBuf.getMappedRange());
            totalEmitted += cv[0];
            totalHits += cv[1];
          } finally {
            if (mapped) {
              try { countersReadBuf.unmap(); } catch (e) {}
            }
          }
          device.queue.writeBuffer(countersBuf, 0, zeroCounters);
        }

        // Progressive multi-pass loop
        for (var pIdx = 0; pIdx < totalPasses; pIdx++) {
          if (cancelled || disposed) break;
          assertAvailable();

          var sppBefore = sppDone;
          var passSpp = passes[pIdx];
          var sppAfter = sppBefore + passSpp;

          var batchOps = [];
          var batchSlots = 0;
          var batchBundles = 0;
          var bundlesSinceCounterRead = 0;

          async function submitBatch(waitDone) {
            if (batchOps.length === 0) return;
            device.queue.writeBuffer(dispUniformBuf, 0, dispRingBytes, 0, batchSlots * dispStride);
            var enc = device.createCommandEncoder({ label: 'shot-trace-batch' });
            for (var oi = 0; oi < batchOps.length; oi++) {
              var op = batchOps[oi];
              var cp = enc.beginComputePass();
              if (op.kind === 'trace') {
                cp.setPipeline(tracePipeline);
                cp.setBindGroup(0, traceBindGroup0, [op.slot * dispStride]);
                cp.setBindGroup(1, sc.traceBindGroup1);
                cp.dispatchWorkgroups(op.wgX);
              } else {
                cp.setPipeline(flushPipeline);
                cp.setBindGroup(0, fc.flushBindGroup0, [op.slot * dispStride]);
                cp.dispatchWorkgroups(op.wgX);
              }
              cp.end();
            }
            var needCounterDrain = (bundlesSinceCounterRead >= COUNTER_FLUSH_BUNDLES);
            batchOps.length = 0;
            batchSlots = 0;
            batchBundles = 0;

            if (needCounterDrain) {
              bundlesSinceCounterRead = 0;
              await readAndResetCounters(enc);
            } else {
              device.queue.submit([enc.finish()]);
              if (waitDone && typeof device.queue.onSubmittedWorkDone === 'function') {
                await device.queue.onSubmittedWorkDone();
              }
            }
          }

          // Iterate emission sub-layers for this progressive pass
          for (var lIdx = 0; lIdx < nLayers; lIdx++) {
            if (cancelled || disposed) break;
            var lp = layerPlans[lIdx];
            if (lp.nPts <= 0 || lp.totalNSub <= 0) continue;

            var irStart = Math.round((lp.totalNSub * sppBefore) / targetSpp);
            var irEnd = Math.round((lp.totalNSub * sppAfter) / targetSpp);
            var passNSub = irEnd - irStart;
            if (passNSub <= 0) continue;

            // Compute overflow-proof per-layer quantScale for this pass
            var passFrac = passNSub / lp.totalNSub;
            var maxPtEnergy = Math.max(
              1e-7,
              lp.maxRgb * Math.max(1e-9, lp.rawLscale) * passFrac * (lp.isBokeh ? 1.28 : 1.0)
            );
            var density = lp.isBokeh ? 1.0 : Math.max(1.0, lp.nPts / Math.max(1, outW * outH));
            var kOverlap = lp.isBokeh ? 12.0 : Math.max(32.0, density * 32.0);
            var maxPixelEnergy = maxPtEnergy * kOverlap;
            var quantScale = Math.min(1.0e12, Math.max(1.0, 1.5e9 / maxPixelEnergy));
            var lscalePerRay = lp.rawLscale / lp.totalNSub;

            // Chunk dispatch along points (or along samples if passNSub > MAX_CHUNK_BUNDLES)
            if (passNSub <= MAX_CHUNK_BUNDLES) {
              var ptsPerChunk = Math.max(1, Math.floor(MAX_CHUNK_BUNDLES / passNSub));
              for (var pLoc = 0; pLoc < lp.nPts; pLoc += ptsPerChunk) {
                if (cancelled || disposed) break;
                var cntPts = Math.min(ptsPerChunk, lp.nPts - pLoc);
                var nBundles = cntPts * passNSub;

                if (batchSlots >= MAX_DISP_SLOTS - 2 || (batchBundles > 0 && batchBundles + nBundles > MAX_SUBMIT_BUNDLES)) {
                  await submitBatch(true);
                  if (cancelled || disposed) break;
                }

                var slot = batchSlots++;
                writeDispSlot(dispRingBytes, slot, {
                  layIdx: lIdx,
                  curOccIndex: lp.occIndex,
                  ptStart: lp.ptOff + pLoc,
                  chunkNPts: cntPts,
                  passSampleOff: irStart,
                  passNSub: passNSub,
                  totalNSub: lp.totalNSub,
                  isBokehDot: lp.isBokeh,
                  lscale: lscalePerRay,
                  quantScale: quantScale,
                  totalElems: totalElems,
                  mGrid: lp.mGrid,
                  radShift: lp.radShift,
                  radStride: lp.radStride
                });
                var wgX = Math.min(maxWgX, Math.max(1, Math.ceil(nBundles / WORKGROUP_TRACE)));
                batchOps.push({ kind: 'trace', slot: slot, wgX: wgX });
                batchBundles += nBundles;
                bundlesSinceCounterRead += nBundles;
              }
            } else {
              // Huge sample count per point (e.g. high-sample isolated bokeh dots): chunk along ir
              for (var pSingle = 0; pSingle < lp.nPts; pSingle++) {
                if (cancelled || disposed) break;
                for (var sLoc = 0; sLoc < passNSub; sLoc += MAX_CHUNK_BUNDLES) {
                  if (cancelled || disposed) break;
                  var cntSub = Math.min(MAX_CHUNK_BUNDLES, passNSub - sLoc);
                  if (batchSlots >= MAX_DISP_SLOTS - 2 || (batchBundles > 0 && batchBundles + cntSub > MAX_SUBMIT_BUNDLES)) {
                    await submitBatch(true);
                    if (cancelled || disposed) break;
                  }
                  var slotS = batchSlots++;
                  writeDispSlot(dispRingBytes, slotS, {
                    layIdx: lIdx,
                    curOccIndex: lp.occIndex,
                    ptStart: lp.ptOff + pSingle,
                    chunkNPts: 1,
                    passSampleOff: irStart + sLoc,
                    passNSub: cntSub,
                    totalNSub: lp.totalNSub,
                    isBokehDot: lp.isBokeh,
                    lscale: lscalePerRay,
                    quantScale: quantScale,
                    totalElems: totalElems,
                    mGrid: lp.mGrid,
                    radShift: lp.radShift,
                    radStride: lp.radStride
                  });
                  var wgXS = Math.min(maxWgX, Math.max(1, Math.ceil(cntSub / WORKGROUP_TRACE)));
                  batchOps.push({ kind: 'trace', slot: slotS, wgX: wgXS });
                  batchBundles += cntSub;
                  bundlesSinceCounterRead += cntSub;
                }
              }
            }

            if (cancelled || disposed) break;

            // Flush this layer's fixed-point accumU32 into permanent frameLinearF32 & reset accumU32
            if (batchSlots >= MAX_DISP_SLOTS) {
              await submitBatch(true);
              if (cancelled || disposed) break;
            }
            var flushSlot = batchSlots++;
            writeDispSlot(dispRingBytes, flushSlot, {
              quantScale: quantScale,
              totalElems: totalElems
            });
            batchOps.push({ kind: 'flush', slot: flushSlot, wgX: flushWgX });
          }

          if (cancelled || disposed) break;

          // Submit any remaining ops for this pass together with staging readback copies
          if (batchOps.length > 0) {
            device.queue.writeBuffer(dispUniformBuf, 0, dispRingBytes, 0, batchSlots * dispStride);
          }
          var endEnc = device.createCommandEncoder({ label: 'shot-pass-finish-' + pIdx });
          for (var oi2 = 0; oi2 < batchOps.length; oi2++) {
            var op2 = batchOps[oi2];
            var cp2 = endEnc.beginComputePass();
            if (op2.kind === 'trace') {
              cp2.setPipeline(tracePipeline);
              cp2.setBindGroup(0, traceBindGroup0, [op2.slot * dispStride]);
              cp2.setBindGroup(1, sc.traceBindGroup1);
              cp2.dispatchWorkgroups(op2.wgX);
            } else {
              cp2.setPipeline(flushPipeline);
              cp2.setBindGroup(0, fc.flushBindGroup0, [op2.slot * dispStride]);
              cp2.dispatchWorkgroups(op2.wgX);
            }
            cp2.end();
          }
          endEnc.copyBufferToBuffer(fc.frameLinearBuf, 0, fc.stagingReadBuf, 0, fc.bytes);
          endEnc.copyBufferToBuffer(countersBuf, 0, countersReadBuf, 0, 16);
          device.queue.submit([endEnc.finish()]);

          var frameMapped = false;
          var cntMapped = false;
          var linearRgb = null;
          try {
            await Promise.all([
              fc.stagingReadBuf.mapAsync(GPUMapMode.READ),
              countersReadBuf.mapAsync(GPUMapMode.READ)
            ]);
            frameMapped = true;
            cntMapped = true;

            var cntView = new Uint32Array(countersReadBuf.getMappedRange());
            totalEmitted += cntView[0];
            totalHits += cntView[1];

            if (!cancelled && !disposed) {
              var srcF32 = new Float32Array(fc.stagingReadBuf.getMappedRange(), 0, totalElems);
              linearRgb = new Float32Array(totalElems);
              sppDone = sppAfter;
              if (sppDone >= targetSpp) {
                linearRgb.set(srcF32);
              } else {
                var normFactor = targetSpp / sppDone;
                for (var fi = 0; fi < totalElems; fi++) {
                  linearRgb[fi] = srcF32[fi] * normFactor;
                }
              }
            }
          } finally {
            if (frameMapped) {
              try { fc.stagingReadBuf.unmap(); } catch (e) {}
            }
            if (cntMapped) {
              try { countersReadBuf.unmap(); } catch (e) {}
            }
          }

          if (cancelled || disposed) break;

          // Reset GPU counters for the next progressive pass
          device.queue.writeBuffer(countersBuf, 0, zeroCounters);
          assertAvailable();

          var elapsedMs = performance.now() - tStart;
          var mraysPerSec = elapsedMs > 0 ? (totalEmitted / (elapsedMs * 1000.0)) : 0.0;
          var isFinal = (pIdx + 1 === totalPasses);

          lastState = {
            pass: pIdx + 1,
            totalPasses: totalPasses,
            sppDone: sppDone,
            targetSpp: targetSpp,
            progress: sppDone / targetSpp,
            emitted: totalEmitted,
            hits: totalHits,
            elapsedMs: elapsedMs,
            mraysPerSec: mraysPerSec,
            linearRgb: linearRgb,
            outW: outW,
            outH: outH,
            done: isFinal
          };

          if (typeof callbacks.onProgress === 'function') {
            callbacks.onProgress(lastState);
          }
        }

        if (cancelled || disposed) {
          return {
            pass: lastState ? lastState.pass : 0,
            totalPasses: totalPasses,
            sppDone: sppDone,
            targetSpp: targetSpp,
            progress: sppDone / targetSpp,
            emitted: totalEmitted,
            hits: totalHits,
            elapsedMs: performance.now() - tStart,
            mraysPerSec: 0,
            linearRgb: lastState ? lastState.linearRgb : new Float32Array(totalElems),
            outW: outW,
            outH: outH,
            done: false,
            cancelled: true
          };
        }

        return lastState;
      }

      return {
        cancel: cancel,
        promise: runPromise
      };
    }

    return {
      info: function () {
        return { type: 'gpu', label: adapterLabel };
      },
      render: render,
      dispose: dispose
    };
  }

  return {
    isSupported: isSupported,
    create: create
  };
})();
