/* The Spot worker always builds depths and aiming tables with OPT (f64).
 * Only the dense trace, reduction and display run on the GPU. */
var SPOTGPU = (function () {
  'use strict';

  function checkRow(opt, ctx, di, stats, probes) {
    const side = Math.max(4, Math.round(Math.sqrt(ctx.R * 4 / Math.PI))), count = side * side;
    for (let fi = 0; fi < stats.length; fi++) {
      const st = stats[fi];
      function reject(why) {
        const error = Error('第 ' + (di + 1) + ' 行第 ' + (fi + 1) + ' 格：' + why);
        error.name = 'SpotPrecisionError';
        throw error;
      }
      // Layout of probes: one 8x8 set per wavelength/field, then 64
      // extrema and 64 centered moments per field. Only the final merge is f64.
      const wavelengths = ctx.lam.length, stride64 = 64 * 4;
      const moments = ((wavelengths + 1) * stats.length + fi) * stride64;
      let valid = 0, mx = 0, my = 0, m2 = 0;
      for (let j = moments; j < moments + stride64; j += 4) {
        const n = probes[j+3];
        if (!Number.isInteger(n) || n < 0 || probes[j+2] < 0) reject('统计分组异常');
        if (!n) continue;
        const dx = probes[j] - mx, dy = probes[j+1] - my, weight = n / (valid + n);
        m2 += probes[j+2] + (dx*dx + dy*dy) * valid * weight;
        mx += dx * weight; my += dy * weight; valid += n;
      }
      st.rms = valid ? 1000 * Math.sqrt(m2 / valid) : 0;
      st.T = valid / st.nIn;
      if (![st.diam, st.rms, st.T, st.cx, st.cy].every(Number.isFinite) ||
          ![st.nIn, st.rays, st.winner].every(Number.isInteger) || st.diam < 0 ||
          st.nIn <= 0 || st.nIn > count || valid > st.nIn || st.rays < valid || st.rays > count * wavelengths ||
          st.winner < 0 || (!st.winner && (valid || st.diam))) reject('统计异常');
      // A few nanometers of RMS error can flip the integer label. Near a
      // half-micron boundary, replay just the primary wavelength with the JS
      // reference. Keep this work out of the reported number of sampled rays.
      if (Math.abs(st.rms % 1 - 0.5) <= 0.01) {
        const field = ctx.depths[di].fields[fi], replay = {...ctx, nRays:0};
        try {
          opt.spotTrace(replay, di, fi, ctx.priPos);
          const primary = opt.spotStats(replay, di, fi);
          if (!Number.isFinite(primary.rms) || Math.abs(st.rms - primary.rms) > 0.05 || primary.T !== st.T) {
            reject('主波长复核不一致');
          }
          st.rms = primary.rms;
          st.primaryReplayed = true;
        } finally { field.grids = []; }
      }
      const tolerance = Math.min(0.05, Math.max(0.001, st.diam * 0.002)); // µm
      function verify(points, offset, li, cell) {
        if (!Number.isInteger(li) || !Number.isInteger(cell) || cell < 0 || cell >= count || li < 0 || li >= ctx.lam.length) reject('抽检索引异常');
        const ray = opt.spotSample(ctx, di, fi, li, cell);
        if (points[offset+2] !== ray.status) reject('复核通光不一致');
        if (ray.hit && !(Math.hypot(ray.hit[0]-points[offset], ray.hit[1]-points[offset+1]) <= tolerance / 1000)) {
          reject('复核落点偏差超过 ' + tolerance.toPrecision(2) + ' µm');
        }
      }
      // Re-evaluate the global extremum and near ties in f64, not just the 8x8 probes.
      function diameter(index, estimate) {
        if (!Number.isInteger(index) || index < 0 || index >= count * ctx.lam.length) reject('极值索引异常');
        const ray = opt.spotSample(ctx, di, fi, Math.floor(index / count), index % count);
        const d = ray.hit && 2000 * Math.hypot(ray.hit[0]-st.cx, ray.hit[1]-st.cy);
        if (!ray.hit || !(Math.abs(estimate - d) <= 2 * tolerance)) reject('外径极值偏差过大或通光不一致');
        return d;
      }
      if (st.winner > 0) {
        let best = diameter(st.winner - 1, st.diam);
        let offset = (stats.length * ctx.lam.length + fi) * 64 * 4;
        for (let k = 0; k < 64; k++, offset += 4) {
          const d = probes[offset], index = probes[offset + 1];
          if (index > 0 && index !== st.winner && d >= st.diam - 4 * tolerance) {
            best = Math.max(best, diameter(index - 1, d));
          }
        }
        st.diam = best;
      }
      for (let li = 0; li < ctx.lam.length; li++) {
        let offset = (fi * ctx.lam.length + li) * 64 * 4;
        for (let k = 0; k < 64; k++, offset += 4) {
          const cell = Math.floor((2 * (k >> 3) + 1) * side / 16) * side + Math.floor((2 * (k % 8) + 1) * side / 16);
          if (probes[offset + 3] !== cell) reject('抽检位置不符');
          verify(probes, offset, li, cell);
        }
      }
    }
  }

  async function create(opt, compiling) {
    if (!navigator.gpu) throw Error('浏览器没有 WebGPU');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter || adapter.info?.isFallbackAdapter) throw Error('没有硬件 WebGPU 适配器');
    const device = await adapter.requestDevice();
    let failure, post, tasks;
    device.addEventListener('uncapturederror', event => { failure ||= event.error.message; });
    device.lost.then(info => { failure = 'WebGPU 设备丢失：' + (info.message || info.reason); });
    function dispose() {
      if (tasks) tasks.dispose();
      if (post) post.dispose().catch(() => {});
      device.destroy();
    }
    try {
      const shader = device.createShaderModule({label: 'Spot optical kernels', code: SPOT_GPU_SOURCE});
      const ready = Promise.allSettled([
        SPOTTASK.create(opt, device, shader), SPOTPOST.create(device, shader, checkRow.bind(null, opt))
      ]);
      compiling();
      const settled = await ready;
      [tasks, post] = settled.map(result => result.value);
      const rejected = settled.find(result => result.status === 'rejected');
      if (rejected) throw rejected.reason;
      if (failure) throw Error(failure);
      async function renderRow(ctx, di, m) {
        const bitmaps = [];
        try {
          if (failure) throw Error(failure);
          const config = tasks.traceRow(ctx, di, post.getRow(ctx, di));
          await post.refineAndReduce(ctx, di, opt, config);
          post.submitStats(ctx, di);
          for (let fi = 0; fi < ctx.depths[di].fields.length; fi++) {
            bitmaps.push(await post.raster(ctx, di, fi, m.px, m.colors, m.weights));
          }
          // Validate statistics and probes before publishing any panel in this row.
          const stats = await post.readStats(ctx, di);
          if (failure) throw Error(failure);
          return {bitmaps, stats};
        } catch (error) {
          bitmaps.forEach(bitmap => bitmap.close());
          throw error;
        }
      }
      return {renderRow, dispose};
    } catch (error) { dispose(); throw error; }
  }
  return {create};
})();
