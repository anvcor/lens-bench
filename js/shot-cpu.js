/* ===================================================================
   shot-cpu.js — 基于 Web Worker 线程池的纯 JS 多核双精度物理光线追迹后端
   不依赖 SharedArrayBuffer（GitHub Pages / file:// 单文件 HTML 100% 兼容）：
     - Blob URL 实例化 SHOT_CPU_WORKER_MAIN 线程池并及时 revokeObjectURL
     - 场景数据按需缓存在各 Worker 内存，避免每次调焦/改光圈重传
     - 渐进式多 Pass 调度（1 → 2 → 4 → 4 → ...）+ 首末帧等能量归一化
     - 4K/高像素自适应并发与 Transferable Ping-Pong 缓冲复用，零 GC 抖动
     - 极速取消：递增 jobId + 终止重建繁忙 Worker，调焦拖动不卡顿
   =================================================================== */

var SHOTCPU = (function () {
  'use strict';

  var _sceneUidCounter = 1;
  var _sceneUidMap = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  function getSceneUid(sceneData) {
    if (!sceneData || typeof sceneData !== 'object') return 0;
    if (_sceneUidMap) {
      var uid = _sceneUidMap.get(sceneData);
      if (!uid) {
        uid = _sceneUidCounter++;
        _sceneUidMap.set(sceneData, uid);
      }
      return uid;
    }
    if (!sceneData.__shotCpuUid) {
      sceneData.__shotCpuUid = _sceneUidCounter++;
    }
    return sceneData.__shotCpuUid;
  }

  // 生成仅含可结构化克隆字段（标量 + TypedArray）的镜头包，过滤函数/快照对象
  function packWorkerLens(lensPack, opts) {
    var usePol = (opts && opts.usePol !== undefined)
      ? (opts.usePol ? 1 : 0)
      : (lensPack.usePol ? 1 : 0);
    return {
      ns: lensPack.ns | 0,
      nWl: (lensPack.nWl | 0) || 128,
      istop: lensPack.istop | 0,
      stopR: +lensPack.stopR,
      nBlades: lensPack.nBlades | 0,
      bladeRotRad: +lensPack.bladeRotRad || 0.0,
      sector: +lensPack.sector || 0.0,
      rCirc2: +lensPack.rCirc2 || 0.0,
      zImager: +lensPack.zImager,
      usePol: usePol,
      epZ: +lensPack.epZ,
      epSd: +lensPack.epSd,
      hasVig: lensPack.hasVig ? 1 : 0,
      vigInvTanMax: +lensPack.vigInvTanMax || 0.0,
      sceneZOff: +lensPack.sceneZOff || 0.0,
      detW: +(opts && opts.sensorW ? opts.sensorW : (lensPack.detW || 36.0)),
      detH: +(opts && opts.sensorH ? opts.sensorH : (lensPack.detH || 24.0)),

      curv64: lensPack.curv64 || null,
      conic64: lensPack.conic64 || null,
      thi64: lensPack.thi64 || null,
      asphPool64: lensPack.asphPool64 || null,
      doePool64: lensPack.doePool64 || null,
      muTable64: lensPack.muTable64 || null,
      nTable64: lensPack.nTable64 || null,

      curv: lensPack.curv || null,
      conic: lensPack.conic || null,
      thi: lensPack.thi || null,
      sd2: lensPack.sd2 || null,
      minSd2: lensPack.minSd2 || null,
      surfType: lensPack.surfType || null,
      asphOffset: lensPack.asphOffset || null,
      asphCount: lensPack.asphCount || null,
      asphScale: lensPack.asphScale || null,
      doeOffset: lensPack.doeOffset || null,
      doeCount: lensPack.doeCount || null,
      asphPool: lensPack.asphPool || null,
      doePool: lensPack.doePool || null,
      isRefr: lensPack.isRefr || null,
      muTable: lensPack.muTable || null,
      nTable: lensPack.nTable || null,

      lambdasNm: lensPack.lambdasNm || null,
      lambdasMm: lensPack.lambdasMm || null,
      wlInvCdfGpu: lensPack.wlInvCdfGpu || null,
      wlInvCdfCpu: lensPack.wlInvCdfCpu || null,
      vigLut: lensPack.vigLut || null
    };
  }

  // 生成仅含只读数组引用的场景包（绝不 transfer，保护主线程原始 sceneData）
  function packWorkerScene(sceneData) {
    return {
      nOccLayers: sceneData.nOccLayers !== undefined
        ? (sceneData.nOccLayers | 0)
        : (sceneData.occLayers ? sceneData.occLayers.length : 0),
      occLayers: sceneData.occLayers || [],
      ptXyz: sceneData.ptXyz,
      ptRgb: sceneData.ptRgb,
      ptJitter: sceneData.ptJitter,
      occZBuf: sceneData.occZBuf,
      occABuf: sceneData.occABuf,
      occTileBuf: sceneData.occTileBuf
    };
  }

  // 渐进式多 Pass 节奏：首轮 1 spp，后续 2 -> 4 -> 4 -> ...
  function buildPassSchedule(targetSpp) {
    var tgt = Math.max(1, Math.round(targetSpp || 1));
    if (tgt <= 1) return [1];
    var passes = [1];
    var done = 1;
    var step = 2;
    var fourCount = 0;
    var maxStep = tgt > 64 ? Math.min(16, Math.ceil(tgt / 16)) : 4;
    while (done < tgt) {
      var take = Math.min(step, tgt - done);
      passes.push(take);
      done += take;
      if (step === 2) {
        step = 4;
      } else if (step === 4) {
        fourCount++;
        if (fourCount >= 2 && maxStep > 4) step = Math.min(maxStep, 8);
      } else if (step < maxStep) {
        step = Math.min(maxStep, step * 2);
      }
    }
    return passes;
  }

  // 计算每个渲染子层的总子光线数（与 WebGPU / studio_engine.py 保持一致）
  function computeLayerTotalSub(layer, targetSpp, opts) {
    var nPts = layer.nPts | 0;
    if (nPts <= 0) return 0;
    if (layer.isBokehDot) {
      var req = (opts && opts.bokehSpp > 0)
        ? Math.round(opts.bokehSpp)
        : ((opts && opts.spotRays > 0)
          ? Math.round(opts.spotRays)
          : Math.max(targetSpp * Math.max(1, layer.rayMult | 0), nPts <= 256 ? 16384 : 256));
      var cap = nPts <= 128 ? 65536 : (nPts <= 512 ? 16384 : 4096);
      var clamped = Math.min(cap, Math.max(1, req));
      if (clamped >= 16384) {
        var m = Math.max(128, Math.round(Math.sqrt(clamped)));
        return m * m;
      }
      return clamped;
    }
    var mult = Math.max(1, layer.rayMult | 0);
    var maxImp = Math.min(65536, Math.max(4096, targetSpp * 16));
    return Math.min(maxImp, Math.max(1, targetSpp * mult));
  }

  // 根据分辨率自适应控制并发 Worker 数，避免 4K / 高像素下多份大缓冲导致内存暴涨
  function chooseActiveWorkers(poolSize, outW, outH) {
    var nPix = outW * outH;
    if (nPix >= 16000000) return Math.min(poolSize, 2);
    if (nPix >= 4000000 || outW >= 3000) return Math.min(poolSize, 4);
    if (nPix >= 2000000) return Math.min(poolSize, 8);
    return poolSize;
  }

  // 将当前 Pass 所有活跃渲染层均匀切分给 nWorkers 个 Worker
  function buildWorkerSliceTasks(layers, layerTotalSubs, sppPrev, sppNext, targetSpp, nWorkers) {
    var buckets = new Array(nWorkers);
    for (var w = 0; w < nWorkers; w++) buckets[w] = [];

    for (var li = 0; li < layers.length; li++) {
      var L = layers[li];
      var nPts = L.nPts | 0;
      var totalNSub = layerTotalSubs[li] | 0;
      if (nPts <= 0 || totalNSub <= 0) continue;

      var subStart = Math.round((totalNSub * sppPrev) / targetSpp);
      var subEnd = Math.round((totalNSub * sppNext) / targetSpp);
      if (sppNext >= targetSpp) subEnd = totalNSub;
      var subCount = subEnd - subStart;
      if (subCount <= 0) continue;

      // 孤立散景光斑通常点数很少（~16-81）但每点子光线极多（16384+），按子光线切分更均衡
      if (L.isBokehDot && nPts < nWorkers * 2 && subCount >= nWorkers * 4) {
        for (var wb = 0; wb < nWorkers; wb++) {
          var s0 = subStart + Math.floor((subCount * wb) / nWorkers);
          var s1 = subStart + Math.floor((subCount * (wb + 1)) / nWorkers);
          if (s1 > s0) {
            buckets[wb].push({
              layIdx: li,
              ptStart: L.ptOff | 0,
              ptCount: nPts,
              subStart: s0,
              subCount: s1 - s0,
              lscale: +L.lscale,
              totalNSub: totalNSub,
              isBokehDot: true,
              occIndex: L.occIndex !== undefined ? (L.occIndex | 0) : -1
            });
          }
        }
      } else {
        for (var wp = 0; wp < nWorkers; wp++) {
          var p0 = Math.floor((nPts * wp) / nWorkers);
          var p1 = Math.floor((nPts * (wp + 1)) / nWorkers);
          if (p1 > p0) {
            buckets[wp].push({
              layIdx: li,
              ptStart: (L.ptOff | 0) + p0,
              ptCount: p1 - p0,
              subStart: subStart,
              subCount: subCount,
              lscale: +L.lscale,
              totalNSub: totalNSub,
              isBokehDot: !!L.isBokehDot,
              occIndex: L.occIndex !== undefined ? (L.occIndex | 0) : -1
            });
          }
        }
      }
    }

    return buckets;
  }

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now()
      : Date.now();
  }

  function spawnWorker(workerSource) {
    var blob = new Blob([workerSource], { type: 'application/javascript' });
    var url = URL.createObjectURL(blob);
    var worker;
    try {
      worker = new Worker(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    return worker;
  }

  function create(opts) {
    opts = opts || {};
    var hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency : 4;
    var defaultThreads = Math.min(12, Math.max(1, hw - 1));
    var nThreads = (opts.threads && opts.threads > 0)
      ? Math.min(16, Math.max(1, opts.threads | 0))
      : defaultThreads;

    var workerMain = opts.workerMain ||
      (typeof SHOT_CPU_WORKER_MAIN === 'function' ? SHOT_CPU_WORKER_MAIN : null);
    if (!workerMain) {
      return Promise.reject(new Error('SHOT_CPU_WORKER_MAIN 未加载，无法初始化 JS 多核 CPU 后端'));
    }

    var hasWebWorker = (typeof Worker === 'function' &&
                        typeof Blob === 'function' &&
                        typeof URL !== 'undefined' &&
                        typeof URL.createObjectURL === 'function');

    var workerSource = hasWebWorker ? ('(' + workerMain.toString() + ')();') : null;
    var pool = [];
    var disposed = false;
    var currentJobId = 0;
    var activeJob = null;

    // 复用 Ping-Pong 缓冲池（按分辨率缓存，零 GC 抖动）
    var accumPoolSize = 0;
    var accumPool = [];

    // 无 Web Worker 环境（如 Node.js 单元测试）优雅回退同步引擎
    var syncEngine = null;
    var syncSceneUid = 0;

    function createSlot(idx) {
      var w = spawnWorker(workerSource);
      var slot = {
        idx: idx,
        worker: w,
        busy: false,
        sceneUid: 0,
        pendingSceneCb: null,
        pendingSliceCb: null
      };
      w.onmessage = function (ev) {
        var m = ev.data;
        if (!m) return;
        if (m.cmd === 'sceneReady') {
          var scb = slot.pendingSceneCb;
          slot.pendingSceneCb = null;
          if (scb) scb(null);
        } else if (m.cmd === 'sliceDone') {
          slot.busy = false;
          var cb = slot.pendingSliceCb;
          slot.pendingSliceCb = null;
          if (cb) {
            cb(null, m);
          } else if (m.accum && m.accum.length === accumPoolSize && accumPool.length < nThreads) {
            // 回收旧任务归还的缓冲以供后续复用
            accumPool.push(m.accum);
          }
        } else if (m.cmd === 'error') {
          slot.busy = false;
          var err = new Error(m.message || 'CPU Worker 追迹异常');
          var ecb = slot.pendingSliceCb || slot.pendingSceneCb;
          slot.pendingSliceCb = null;
          slot.pendingSceneCb = null;
          if (ecb) ecb(err);
        }
      };
      w.onerror = function (ev) {
        slot.busy = false;
        var err = new Error((ev && ev.message) ? ev.message : 'CPU Worker 运行出错');
        var ecb = slot.pendingSliceCb || slot.pendingSceneCb;
        slot.pendingSliceCb = null;
        slot.pendingSceneCb = null;
        if (ecb) ecb(err);
      };
      return slot;
    }

    function respawnSlot(slot) {
      try { slot.worker.terminate(); } catch (e) {}
      var fresh = createSlot(slot.idx);
      pool[slot.idx] = fresh;
      return fresh;
    }

    if (hasWebWorker) {
      try {
        for (var i = 0; i < nThreads; i++) {
          pool.push(createSlot(i));
        }
      } catch (e) {
        for (var k = 0; k < pool.length; k++) {
          try { pool[k].worker.terminate(); } catch (err) {}
        }
        pool = [];
        return Promise.reject(new Error('创建 CPU Worker 线程池失败：' + ((e && e.message) || e)));
      }
    } else {
      nThreads = 1;
      syncEngine = workerMain();
    }

    function acquireAccumBuf(nElems) {
      if (accumPoolSize !== nElems) {
        accumPoolSize = nElems;
        accumPool.length = 0;
      }
      while (accumPool.length > 0) {
        var buf = accumPool.pop();
        if (buf && buf.buffer && buf.buffer.byteLength >= nElems * 4 && buf.length === nElems) {
          return buf;
        }
      }
      return new Float32Array(nElems);
    }

    function releaseAccumBuf(buf) {
      if (buf && buf.length === accumPoolSize && buf.buffer && buf.buffer.byteLength > 0 && accumPool.length < nThreads) {
        accumPool.push(buf);
      }
    }

    function ensureSceneSynced(activeCount, sceneData, sceneUid) {
      if (!hasWebWorker) {
        if (syncSceneUid !== sceneUid) {
          syncEngine.initScene(packWorkerScene(sceneData));
          syncSceneUid = sceneUid;
        }
        return Promise.resolve();
      }
      var need = [];
      for (var w = 0; w < activeCount; w++) {
        if (pool[w].sceneUid !== sceneUid) need.push(pool[w]);
      }
      if (need.length === 0) return Promise.resolve();

      var payload = packWorkerScene(sceneData);
      return Promise.all(need.map(function (slot) {
        return new Promise(function (resolve, reject) {
          slot.pendingSceneCb = function (err) {
            if (err) { reject(err); return; }
            slot.sceneUid = sceneUid;
            resolve();
          };
          slot.worker.postMessage({ cmd: 'initScene', sceneId: sceneUid, scene: payload });
        });
      }));
    }

    function info() {
      return {
        type: 'cpu',
        label: 'JS 多核 CPU (' + nThreads + ' 线程)',
        cores: nThreads
      };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      currentJobId++;
      if (activeJob) {
        activeJob.cancel();
        activeJob = null;
      }
      for (var i = 0; i < pool.length; i++) {
        try { pool[i].worker.terminate(); } catch (e) {}
      }
      pool = [];
      accumPool = [];
      accumPoolSize = 0;
      syncEngine = null;
    }

    function render(lensPack, sceneData, renderOpts, callbacks) {
      if (disposed) {
        return {
          cancel: function () {},
          promise: Promise.reject(new Error('SHOTCPU 后端已释放'))
        };
      }

      // 若前一个任务仍在运行，先立即取消
      if (activeJob) {
        activeJob.cancel();
        activeJob = null;
      }

      var optsR = renderOpts || {};
      var cbs = callbacks || {};
      var onProgress = typeof cbs.onProgress === 'function' ? cbs.onProgress : null;

      var outW = Math.max(1, (optsR.outW | 0) || 1200);
      var outH = Math.max(1, (optsR.outH | 0) || 800);
      var targetSpp = Math.max(1, Math.round(optsR.targetSpp || 8));
      var seed = (optsR.seed !== undefined ? optsR.seed : 20261220) >>> 0;
      var splatMode = (optsR.splatMode !== undefined) ? (optsR.splatMode | 0) : 1;
      var detW = +(optsR.sensorW || lensPack.detW || 36.0);
      var detH = +(optsR.sensorH || lensPack.detH || 24.0);
      var usePol = (optsR.usePol !== undefined) ? (optsR.usePol ? 1 : 0) : (lensPack.usePol ? 1 : 0);

      var jobId = ++currentJobId;
      var nElems = outW * outH * 3;
      var activeCount = hasWebWorker ? chooseActiveWorkers(nThreads, outW, outH) : 1;
      var passes = buildPassSchedule(targetSpp);
      var totalPasses = passes.length;

      var layers = (sceneData && sceneData.layers) ? sceneData.layers : [];
      var layerTotalSubs = new Array(layers.length);
      for (var li = 0; li < layers.length; li++) {
        layerTotalSubs[li] = computeLayerTotalSub(layers[li], targetSpp, optsR);
      }

      var workerLens = packWorkerLens(lensPack, optsR);
      var sceneUid = getSceneUid(sceneData);

      var job = {
        id: jobId,
        cancelled: false,
        abortCurrentWait: null,
        cancel: function () {
          if (job.cancelled) return;
          job.cancelled = true;
          if (currentJobId === jobId) currentJobId++;
          if (activeJob === job) activeJob = null;

          // 立即终止正在等待的当前 Pass，并重建仍繁忙的 Worker 以免阻塞下一次调焦渲染
          if (job.abortCurrentWait) {
            var fn = job.abortCurrentWait;
            job.abortCurrentWait = null;
            fn();
          }
          if (hasWebWorker && !disposed) {
            for (var w = 0; w < pool.length; w++) {
              if (pool[w] && pool[w].busy) {
                respawnSlot(pool[w]);
              }
            }
          }
        }
      };
      activeJob = job;

      function isAborted() {
        return disposed || job.cancelled || jobId !== currentJobId;
      }

      var promise = (async function runPasses() {
        var t0 = nowMs();
        var rawLinear = new Float32Array(nElems);
        var dispLinear = totalPasses > 1 ? new Float32Array(nElems) : rawLinear;
        var totalEmitted = 0;
        var totalHits = 0;
        var sppDone = 0;

        await ensureSceneSynced(activeCount, sceneData, sceneUid);
        if (isAborted()) throw new Error('Render cancelled');

        for (var pi = 0; pi < totalPasses; pi++) {
          if (isAborted()) throw new Error('Render cancelled');

          var passSpp = passes[pi];
          var sppPrev = sppDone;
          var sppNext = sppDone + passSpp;
          var buckets = buildWorkerSliceTasks(layers, layerTotalSubs, sppPrev, sppNext, targetSpp, activeCount);

          if (!hasWebWorker) {
            // 同步回退（Node.js 单元测试路径）
            var syncBuf = acquireAccumBuf(nElems);
            var sres = syncEngine.traceSlice({
              jobId: jobId,
              lens: workerLens,
              outW: outW,
              outH: outH,
              detW: detW,
              detH: detH,
              splatMode: splatMode,
              usePol: usePol,
              seed: seed,
              sliceTasks: buckets[0],
              accumBuf: syncBuf
            });
            for (var si = 0; si < nElems; si++) rawLinear[si] += sres.accum[si];
            totalEmitted += sres.emitted;
            totalHits += sres.hits;
            releaseAccumBuf(sres.accum);
          } else {
            // 派发所有非空切片给活跃 Worker 并行追迹（Transferable 零拷贝往返）
            var activeSlices = [];
            for (var wi = 0; wi < activeCount; wi++) {
              if (buckets[wi].length > 0) activeSlices.push(wi);
            }

            if (activeSlices.length > 0) {
              await new Promise(function (resolve, reject) {
                var remaining = activeSlices.length;
                var settled = false;

                job.abortCurrentWait = function () {
                  if (settled) return;
                  settled = true;
                  reject(new Error('Render cancelled'));
                };

                for (var ai = 0; ai < activeSlices.length; ai++) {
                  (function dispatchTo(wIdx) {
                    var slot = pool[wIdx];
                    var aBuf = acquireAccumBuf(nElems);
                    slot.busy = true;
                    slot.pendingSliceCb = function (err, res) {
                      if (settled || isAborted()) {
                        if (res && res.accum) releaseAccumBuf(res.accum);
                        return;
                      }
                      if (err) {
                        settled = true;
                        job.abortCurrentWait = null;
                        reject(err);
                        return;
                      }
                      if (res.jobId !== jobId) {
                        if (res.accum) releaseAccumBuf(res.accum);
                        return;
                      }
                      var acc = res.accum;
                      for (var k = 0; k < nElems; k++) {
                        rawLinear[k] += acc[k];
                      }
                      totalEmitted += res.emitted || 0;
                      totalHits += res.hits || 0;
                      releaseAccumBuf(acc);

                      remaining--;
                      if (remaining === 0) {
                        settled = true;
                        job.abortCurrentWait = null;
                        resolve();
                      }
                    };

                    slot.worker.postMessage(
                      {
                        cmd: 'traceSlice',
                        jobId: jobId,
                        passIdx: pi,
                        workerIdx: wIdx,
                        lens: workerLens,
                        outW: outW,
                        outH: outH,
                        detW: detW,
                        detH: detH,
                        splatMode: splatMode,
                        usePol: usePol,
                        seed: seed,
                        totalSpp: targetSpp,
                        sliceTasks: buckets[wIdx],
                        accumBuf: aBuf
                      },
                      [aBuf.buffer]
                    );
                  })(activeSlices[ai]);
                }
              });
            }
          }

          if (isAborted()) throw new Error('Render cancelled');

          sppDone = sppNext;
          var isDone = (pi === totalPasses - 1);

          // 等能量归一化：使第 1 轮（1 spp）与最终轮亮度量级严格一致
          if (totalPasses > 1) {
            if (isDone) {
              dispLinear.set(rawLinear);
            } else {
              var scale = targetSpp / sppDone;
              for (var m = 0; m < nElems; m++) {
                dispLinear[m] = rawLinear[m] * scale;
              }
            }
          }

          var elapsedMs = Math.max(0.001, nowMs() - t0);
          var state = {
            pass: pi + 1,
            totalPasses: totalPasses,
            sppDone: sppDone,
            targetSpp: targetSpp,
            progress: isDone ? 1.0 : (sppDone / targetSpp),
            emitted: totalEmitted,
            hits: totalHits,
            elapsedMs: elapsedMs,
            mraysPerSec: (totalEmitted / (elapsedMs * 1000.0)),
            linearRgb: dispLinear,
            outW: outW,
            outH: outH,
            done: isDone
          };

          if (onProgress && !isDone) {
            onProgress(state);
          }
          if (isDone) {
            if (activeJob === job) activeJob = null;
            return state;
          }
        }
      })();

      return {
        cancel: job.cancel,
        promise: promise
      };
    }

    return Promise.resolve({
      info: info,
      render: render,
      dispose: dispose
    });
  }

  return {
    create: create
  };
})();

if (typeof module !== 'undefined') module.exports = SHOTCPU;
