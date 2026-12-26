/* Optical preparation is shared across CPU and GPU runs. Always return empty
 * grids: image buffers and counters must never leak between jobs. */
var SPOTCACHE = (function () {
  'use strict';
  function key(value) {
    return JSON.stringify(value, (_, v) => typeof v === 'number' && !Number.isFinite(v) ? {number:String(v)} : v);
  }
  function memo(map, k, make) {
    const result = map.has(k) ? map.get(k) : make();
    map.delete(k);
    map.set(k, result);
    if (map.size > 8) map.delete(map.keys().next().value);
    return result;
  }
  function create(opt) {
    const depths = new Map(), tables = new Map();
    // Include the actual prescription (also covers glass dispersion at the
    // three axial-search wavelengths), not just a lens name or its EFL.
    function prepare(sys, job) {
      const o = job.opt;
      const optics = key([job.tx, sys.vig, o]);
      const dd = memo(depths, optics + '|' + job.targetUm, () => opt.defocusDepths(sys, o, job.targetUm));
      const rows = [{D:dd.focus, role:'focus'}];
      if (dd.back !== undefined) rows.push({D:dd.back, role:'back'});
      rows.push({D:dd.front, role:'front'});
      const settings = {...o, spotDepths:rows, spotFields:job.fields, spotLambdas:job.lamIdx, spotRays:job.R};
      const base = memo(tables, optics + '|' + key([rows,job.fields,job.lamIdx]), () => opt.spotPrepare(sys, settings));
      const ctx = {...base, R:job.R, nRays:0, depths:base.depths.map(row => ({
        ...row, fields:row.fields.map(field => ({...field, grids:[]}))
      }))};
      return {dd, rows, ctx, settings};
    }
    return {prepare};
  }
  return {create};
})();
