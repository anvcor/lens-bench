/* Row-bounded storage. Reuse the same point buffers only after the preceding
 * row has submitted its raster passes. Queue order protects shared uploads. */
var SPOTTASK = (function () {
  'use strict';
  const TASK_BYTES = 160, TASK_WORDS = TASK_BYTES / 4;

  async function create(opt, device, shader) {
    const pipe = await device.createComputePipelineAsync({
      label: 'Spot sample, aim and trace', layout: 'auto', compute: {module: shader, entryPoint: 'traceSpot'}
    });
    const U = GPUBufferUsage, buffers = new Map();
    function buffer(key, size, data, usage = U.STORAGE) {
      let b = buffers.get(key);
      if (!b || b.size < size) {
        if (b) b.destroy();
        b = device.createBuffer({size, usage: usage | U.COPY_DST, label: 'Spot ' + key});
        buffers.set(key,b);
      }
      if (data) device.queue.writeBuffer(b, 0, data);
      return b;
    }

    function packBatch(ctx, row, di, selected, side, cap) {
      const s = row.s;
      const taskData = new ArrayBuffer(selected.length * TASK_BYTES);
      const integers = new Uint32Array(taskData), floats = new Float32Array(taskData);
      const offsets = [], surfaces = [], nodes = [];
      const geometryEntries = new Map(), tableEntries = new Map();
      selected.forEach((task, ti) => {
        const {fi, li, field, lam} = task, table = field.tab;
        const offsetBase = geometryEntries.has(lam) ? geometryEntries.get(lam) : offsets.length;
        const nodeBase = tableEntries.has(fi) ? tableEntries.get(fi) : nodes.length / 4;
        if (!geometryEntries.has(lam)) {
          geometryEntries.set(lam, offsetBase);
          s.surfaces.forEach((surface, i) => {
            const scale = 2 ** Math.ceil(Math.log2(Math.max(1, s.sdStop || 0, ctx.ap?.[i] || 0)));
            const aperture = ctx.ap ? (ctx.ap[i] || -1) : (surface.sd === null ? -1 : surface.sd);
            offsets.push(surfaces.length);
            const previous = i ? s.surfaces[i-1].n(lam) : 1;
            surfaces.push(surface.R ? 1 / surface.R : 0, surface.k, i ? s.surfaces[i - 1].T : 0,
              aperture < 0 ? -1 : (aperture * 1.0000001) ** 2, previous / surface.n(lam),
              surface.asph.length, scale);
            surface.asph.forEach((a, j) => surfaces.push(a * scale ** (4 + 2 * j)));
          });
        }
        let chief;
        if (s.aiming && !table?.ok.every(Boolean)) {
          opt.aim(s, field.th, 0, 0, lam);
          chief = s._aimC;
        }
        let flags = (table ? 1 : 0) | (s.aiming ? 2 : 0) |
          (s.zObj !== null && s.zObj !== undefined ? 4 : 0) | (field.ell ? 8 : 0);
        if (chief?.ok && chief.det) flags |= 16;
        const offset = ti * TASK_WORDS;
        integers.set([cap, s.surfaces.length, 0, li], offset);
        floats[offset + 2] = s.zImg - s.zVertex.at(-1);
        integers.set([
          side, (0x5eed + di * 7919 + fi * 104729 + li * 1299709) >>> 0, flags, s.stopIdx
        ], offset + 4);
        const theta = field.th * Math.PI / 180;
        floats.set([Math.sin(theta), Math.cos(theta), s.zEP, s.zObj || 0], offset + 8);
        floats.set([s.zStart, s.span, s.sdStop, s.epd], offset + 12);
        floats.set([s.pupilMag, chief?.ex || 0, chief?.ey || 0, .001 * Math.max(1, s.epd / 2)], offset + 16);
        floats.set([chief?.a || 0, chief?.b || 0, chief?.c || 0, chief?.e || 0], offset + 20);
        floats.set(field.ell ? [field.ell.cx, field.ell.cy, field.ell.ax, field.ell.ay] : [0, 0, 1, 1], offset + 24);
        floats.set(table ? [...table.A, 0] : [0, 0, 0, 0], offset + 28);
        floats.set(table ? [...table.B, 0] : [0, 0, 0, 0], offset + 32);
        integers.set([offsetBase, nodeBase, ti * cap, fi], offset + 36);
        if (!tableEntries.has(fi)) {
          tableEntries.set(fi, nodeBase);
          if (table) {
            for (let i = 0; i < table.ok.length; i++) {
              nodes.push(table.ex[i], table.ey[i], table.ok[i] ? 1 : 0, 0);
            }
          } else nodes.push(0, 0, 0, 0);
        }
      });
      const packedNodes = new Float32Array(nodes);
      if (!packedNodes.every(Number.isFinite)) throw Error('瞄准表超出 FP32 范围');
      const packedSurfaces = new Float32Array(surfaces);
      if (!packedSurfaces.every(Number.isFinite) ||
          packedSurfaces.some((v, i) => !v && surfaces[i] !== 0)) {
        throw Error('Task surface coefficients exceed f32 range');
      }
      return {taskData, offsets, packedSurfaces, nodes:packedNodes};
    }

    function traceRow(ctx, di, rowBuffers) {
      const row = ctx.depths[di];
      const side = Math.max(4, Math.round(Math.sqrt(ctx.R * 4 / Math.PI))), cap = side * side;
      const limit = device.limits.maxStorageBufferBindingSize;
      if (cap * 16 > limit || Math.ceil(cap / 64) > device.limits.maxComputeWorkgroupsPerDimension ||
          cap * ctx.lam.length >= 2 ** 24) throw Error('光线数超出 GPU 缓冲或精确索引范围');
      // Bound work per dispatch, including fields with nonlinear re-aiming.
      const batchSize = Math.max(1, Math.min(20, Math.floor(limit / (cap * 16)), Math.floor(1048576 / cap)));
      const tasks = [];
      for (let fi = 0; fi < row.fields.length; fi++) {
        for (let li = 0; li < ctx.lam.length; li++) {
          tasks.push({fi, li, field: row.fields[fi], lam: ctx.lam[li]});
        }
      }
      const config = buffer('grid', 32, new Uint32Array([cap,0,0,0,0,0,0,0]), U.UNIFORM);
      let batch = 0;
      for (let first = 0; first < tasks.length; first += batchSize) {
        const selected = tasks.slice(first, first + batchSize);
        const {taskData, offsets, packedSurfaces, nodes} = packBatch(ctx, row, di, selected, side, cap);
        const output = buffer('points-' + batch++, selected.length * cap * 16);
        const entries = [
          [0, buffer('offsets', offsets.length * 4, new Uint32Array(offsets))],
          [1, buffer('surfaces', packedSurfaces.byteLength, packedSurfaces)], [3, output],
          [5, buffer('tasks', taskData.byteLength, taskData)],
          [6, buffer('nodes', nodes.byteLength, nodes)], [17, rowBuffers.review]
        ];
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass({label:'Spot optical batch'});
        pass.setPipeline(pipe);
        pass.setBindGroup(0, device.createBindGroup({layout:pipe.getBindGroupLayout(0),
          entries:entries.map(([binding,buffer]) => ({binding,resource:{buffer}}))}));
        pass.dispatchWorkgroups(Math.ceil(cap / 64), selected.length);
        pass.end();
        selected.forEach(({fi,li}, ti) => {
          rowBuffers.points[fi][li] = {buffer: output, offset: ti * cap};
        });
        device.queue.submit([encoder.finish()]);
      }
      for (const [key,b] of buffers) {
        if (key.startsWith('points-') && Number(key.slice(7)) >= batch) { b.destroy(); buffers.delete(key); }
      }
      return config;
    }
    function dispose() {
      for (const b of buffers.values()) b.destroy();
      buffers.clear();
    }
    return {traceRow, dispose};
  }
  return {create};
})();
