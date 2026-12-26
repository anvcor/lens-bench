/* ===================================================================
   optics.js — 序列光学系统计算内核（纯 JS，无依赖）
   近轴 / 实光线追迹 / 模型玻璃色散 / 光瞳 / 几何 MTF
   =================================================================== */

var OPT = (function () {
  'use strict';

  /* ---------- 小玻璃库：牌号 -> [nd, vd] ---------- */
  /* 比内置目录快照更新的牌号：设计文件已经在用，但打包进来的厂商目录里还没有。
     只有 nd / vd，按 Conrady 模型玻璃代入，标签和提示里都标出来，别和目录玻璃混为一谈。
     每一条都要能独立核对：数值来源见 README，并用设计本身反解验证过
     （代进去后像面正好落在轴上焦点、且轴上 RMS 落到衍射量级，别的取值都不成立）。 */
  var GNEW = {
    nbfd26: [1.83401, 25.97, 'HOYA'],       // Sony FE 50mm F1.2 GM 用；HOYA20251120 目录
    taf48:  [1.79091, 48.09, 'HOYA']        // Sony FE 35mm F1.4 GM 用；HOYA20260601 目录
  };
  var CATALOG = {
    'air': null,
    'nbk7': [1.51680, 64.17], 'bk7': [1.51680, 64.17],
    'nsk16': [1.62041, 60.32], 'sk16': [1.62041, 60.32],
    'f2': [1.62004, 36.37], 'nf2': [1.62005, 36.37],
    'nsf5': [1.67271, 32.25], 'sf5': [1.67270, 32.21],
    'nsf6': [1.80518, 25.36], 'sf6': [1.80518, 25.43],
    'nlak22': [1.65113, 55.89], 'nssk2': [1.62229, 53.27],
    'nfk51a': [1.48656, 84.47], 'caf2': [1.43385, 95.00],
    'silica': [1.45846, 67.82], 'pmma': [1.49180, 57.44],
    'apel': [1.53100, 56.00], 'ok4': [1.63550, 23.90]
  };

  /* ---------- 模型玻璃：Conrady 三参数，锁定 nd / vd 与正常线 P_gF ----------
     n(λ) = n0 + A/λ + B/λ^3.5      （λ 单位 µm）
     约束： nF - nC = (nd-1)/vd
            ng - nF = P_gF · (nF - nC),  P_gF = 0.6438 - 0.001682·vd  (正常线)
     ------------------------------------------------------------------ */
  var LD = 0.5875618, LF = 0.4861327, LC = 0.6562725, LG = 0.4358343;
  function p1(l) { return 1 / l; }
  function p2(l) { return 1 / Math.pow(l, 3.5); }

  /* 模型玻璃：只给 nd / vd（可再给 ΔPg,F）时用 Conrady 三项拟合。
     ΔPg,F 是「相对正常线的偏离」，Zemax 的模型玻璃第三个参数就是它；
     不给就落在正常线上（PgF = 0.6438 − 0.001682·vd），异常色散玻璃会失真。
     ⚠ 一对基函数只能表示一段 P(g,F)：Conrady (1/λ, 1/λ^3.5) 的区间是 [0.445, 0.716]。
     真实玻璃几乎都在 0.53~0.65（实测能把目录玻璃复现到 1e-6~2.4e-4），但反常色散元件会顶出去——
     佳能 BR（nd 1.5706 / νd 20.10 / ΔPg,F +0.168）要求 0.778，解出来 1/λ 的系数是负的。
     换成 Schott 型基 (1/λ², 1/λ⁴，区间 [0.541, 0.784]) 系数能回正，但实测对结果没有可见影响
     （RF 14mm 2.42 → 2.39 µm），而且无从判断哪一种和 Zemax 一致，所以维持现状、只记下这条。 */
  function makeGlass(nd, vd, dPgF) {
    if (!isFinite(nd) || nd <= 1) return function () { return 1; };
    if (!isFinite(vd) || vd <= 0) return function () { return nd; };
    var dnFC = (nd - 1) / vd;
    var PgF = 0.6438 - 0.001682 * vd + (isFinite(dPgF) ? dPgF : 0);
    var a11 = p1(LF) - p1(LC), a12 = p2(LF) - p2(LC), b1 = dnFC;
    var a21 = p1(LG) - p1(LF), a22 = p2(LG) - p2(LF), b2 = PgF * dnFC;
    var det = a11 * a22 - a12 * a21;
    var A = (b1 * a22 - a12 * b2) / det;
    var B = (a11 * b2 - b1 * a21) / det;
    var n0 = nd - A * p1(LD) - B * p2(LD);
    return function (l) { return n0 + A / l + B / Math.pow(l, 3.5); };
  }

  /* ---------- 带真实色散公式的玻璃（来自厂商目录 CDGM.xml / HOYA .agf） ----------
     sellmeier1: n² = 1 + Σ Ki λ² / (λ² − Li)        schott: n² = A0 + A1λ² + A2λ⁻² + A3λ⁻⁴ + A4λ⁻⁶ + A5λ⁻⁸
     ------------------------------------------------------------------ */
  var FORMULA = {
    'hbaf7':    ['sellmeier1', [1.08754258, 117.535981, 1.41618001, 0.0100875311, 0.12698713, 0.0526006682], 'H-BAF7'],
    'hkf6':     ['sellmeier1', [0.0736995941, 0.0478548878, 1.19277164, 0.00781132706, 1.01749455, 104.241959], 'H-KF6'],
    'hlaf10la': ['sellmeier1', [1.93178403, 0.00997340769, 0.189897276, 0.0368891042, 1.09736515, 77.2777489], 'H-LAF10LA'],
    'hzf1a':    ['sellmeier1', [0.157527094, 0.0585466694, 1.4792285, 0.0111805229, 1.18166385, 115.153843], 'H-ZF1A'],
    'hzf72a':   ['sellmeier1', [0.470478653, 0.0736024509, 2.55040233, 149.306621, 2.00593441, 0.0162999226], 'H-ZF72A'],
    'hzlaf75a': ['sellmeier1', [1.50615126, 102.994725, 2.18809221, 0.0127716105, 0.297955776, 0.0569661668], 'H-ZLAF75A'],
    'hzpk1a':   ['sellmeier1', [0.944049498, 109.035762, 1.05017122, 0.0132903754, 0.527568709, 0.000741462968], 'H-ZPK1A'],
    'nbfd25':   ['schott', [3.2879389, -0.015856356, 0.045638807, 0.0033027661, -0.00021690686, 0.000029625863], 'NBFD25'],
    'efl5':     ['schott', [2.4465754, -0.010107041, 0.017759132, 0.00087970259, -0.000057014929, 0.0000060924663], 'EFL5'],
    'tac8':     ['schott', [2.9324178, -0.014603156, 0.021121636, 0.000048240144, 0.000049669475, -0.0000024904491], 'TAC8'],
    'fds90sg':  ['schott', [3.2606321, -0.017780398, 0.040902938, 0.0056076934, -0.00056434039, 0.000054763391], 'FDS90SG'],
    'mtaf101':  ['schott', [3.05615, -0.0138471, 0.02431126, 0.0004980027, -0.000007318676, 0.00000124041], 'MTAF101'],
    'fc5':      ['schott', [2.1894054, -0.0099044908, 0.008640337, 0.00022263067, -0.000012291942, 0.00000059386349], 'FC5'],
    'mpcd51':   ['schott', [2.502026, -0.01108292, 0.0112772, 0.0005715408, -0.00005587455, 0.000002905292], 'MPCD51'],
    'efd15l':   ['schott', [2.7924658, -0.012540598, 0.028359569, 0.0023368977, -0.00020763765, 0.000022481601], 'EFD15L'],
    'sbsl7':    ['sellmeier1', [1.1515019, 0.010598413, 0.11858361, -0.011822519, 1.2630136, 129.61766], 'S-BSL7'],
    'bsc7':     ['schott', [2.2702566, -0.0091988101, 0.011609706, -0.000076123911, 0.000028558727, -0.0000012566486], 'BSC7']
  };
  function formulaGlass(type, c) {
    if (type === 'sellmeier1') return function (l) {
      var l2 = l * l;
      return Math.sqrt(1 + c[0] * l2 / (l2 - c[1]) + c[2] * l2 / (l2 - c[3]) + c[4] * l2 / (l2 - c[5]));
    };
    return function (l) {
      var l2 = l * l;
      return Math.sqrt(c[0] + c[1] * l2 + c[2] / l2 + c[3] / (l2 * l2) + c[4] / (l2 * l2 * l2) + c[5] / (l2 * l2 * l2 * l2));
    };
  }


  /* ---------- 内置玻璃库（19 家厂商目录，Zemax XML 转换） ----------
     行格式：NAME|TYPE|c0,c1,...   TYPE: L=Laurent(幂级数) M=厂商Sellmeier
                                        S=标准Sellmeier H=Herzberger
     Laurent 指数序：λ^[0,2,-2,-4,-6,-8,4,-10,-12]
     ------------------------------------------------------------------ */
  var GDB_EXP = [0, 2, -2, -4, -6, -8, 4, -10, -12];
  function dbFn(t, c) {
    var i;
    if (t === 'L') return function (l) {
      var s = 0;
      for (i = 0; i < c.length; i++) if (c[i]) s += c[i] * Math.pow(l, i < 9 ? GDB_EXP[i] : -14);
      return s > 0 ? Math.sqrt(s) : NaN;
    };
    if (t === 'M') return function (l) {
      var l2 = l * l, s = 1;
      for (i = 0; i + 1 < c.length; i += 2) s += c[i] * l2 / (l2 - c[i + 1]);
      return s > 0 ? Math.sqrt(s) : NaN;
    };
    if (t === 'S') return function (l) {
      var l2 = l * l, s = 1;
      for (i = 0; i + 1 < c.length; i += 2) s += c[i] * l2 / (l2 - c[i + 1] * c[i + 1]);
      return s > 0 ? Math.sqrt(s) : NaN;
    };
    if (t === 'H') return function (l) {
      var l2 = l * l, L = 1 / (l2 - 0.028);
      return c[0] + c[1] * L + c[2] * L * L + c[3] * l2 + c[4] * l2 * l2 + c[5] * l2 * l2 * l2;
    };
    return null;
  }

  var GDB = null, GDB_NAMES = null, GDB_CATS = null;
  function gdbBuild() {
    if (GDB) return GDB;
    GDB = {}; GDB_NAMES = []; GDB_CATS = [];
    var raw = (typeof GLASSDB_RAW === 'string') ? GLASSDB_RAW : '';
    var lines = raw.split('\n'), cat = '', n = 0;
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln) continue;
      if (ln.charCodeAt(0) === 64) { cat = ln.slice(1); GDB_CATS.push(cat); continue; }
      var p = ln.indexOf('|'); if (p < 0) continue;
      var q = ln.indexOf('|', p + 1); if (q < 0) continue;
      var name = ln.slice(0, p);
      var rec = { n: name, c: cat, t: ln.slice(p + 1, q), s: ln.slice(q + 1), f: null };
      var key = gdbKey(name);
      if (!GDB[key]) GDB[key] = rec;          // 目录优先级：先出现者胜
      GDB[key + '_' + gdbKey(cat)] = rec;      // 显式 NAME_CATALOG
      GDB_NAMES.push(name + ' [' + cat + ']');
      n++;
    }
    GDB.__count = n;
    return GDB;
  }
  function gdbKey(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  /* 常见别名 -> 库内牌号（红外/特种材料多用俗称） */
  var GALIAS = {
    'fusedsilica': 'silica', 'sio2': 'silica', 'quartz': 'silica', 'fsilica': 'silica',
    'sapphire': 'saphir', 'al2o3': 'saphir', 'pmma': 'acrylic', 'polycarb': 'pcarb',
    'polycarbonate': 'pcarb', 'polystyr': 'pstyr', 'polystyrene': 'pstyr',
    'caf2': 'cafl', 'baf2': 'baf', 'as2s3': 'artri', 'thalbroi': 'krs5', 'salt': 'nacl',
    'irtran1': 'irt1', 'irtran2': 'irt2', 'irtran6': 'irt6', 'silicon': 'silicn',
    'si': 'silicn', 'ge': 'germ', 'germanium': 'germ', 'h20': 'water', 'h2o': 'water',
    'ig2': 'ig2schott', 'ig3': 'ig3schott', 'ig4': 'ig4schott', 'ig5': 'ig5schott',
    'ig6': 'ig6schott', 'irg22': 'irg22schott', 'irg23': 'irg23schott',
    'irg24': 'irg24schott', 'irg25': 'irg25schott', 'irg26': 'irg26schott',
    'irg27': 'irg27schott'
  };
  function gdbGet(key) {
    var db = gdbBuild(), r = db[key];
    if (!r || typeof r !== 'object') return null;
    if (!r.f) {
      var c = r.s.split(','), a = [];
      for (var i = 0; i < c.length; i++) a.push(parseFloat(c[i]));
      r.f = dbFn(r.t, a);
    }
    return r.f ? r : null;
  }
  function glassCount() { return gdbBuild().__count || 0; }
  function glassNames() { gdbBuild(); return GDB_NAMES; }
  function glassCatalogs() { gdbBuild(); return GDB_CATS; }

  var AIR = function () { return 1; };

  /* ---------- 解析处方文本 ---------- */
  function parsePrescription(text) {
    var lines = String(text).split(/\r?\n/);
    var surfaces = [], warnings = [], missMat = {}, missList = [], subList = [], newList = [];
    for (var li = 0; li < lines.length; li++) {
      var raw = lines[li].trim();
      if (!raw || raw[0] === '#' || raw.slice(0, 2) === '//') continue;
      var tk = raw.split(/[\s,;\t]+/).filter(function (t) { return t.length; });
      if (tk.length < 2) { warnings.push('第 ' + (li + 1) + ' 行字段不足，已跳过'); continue; }

      var R = parseRadius(tk[0]);
      var T = parseFloat(tk[1]);
      if (!isFinite(T)) { warnings.push('第 ' + (li + 1) + ' 行厚度无效，已跳过'); continue; }

      var idx = 2, mat = null, matLabel = 'air';
      if (tk.length > 2 && !isPlainNumber(tk[2])) {
        var m = parseMaterial(tk[2]);
        if (m.err) { if (!missMat[tk[2]]) { missMat[tk[2]] = 1; missList.push(tk[2]); } }
        else if (m.model && !missMat['^' + tk[2]]) { missMat['^' + tk[2]] = 1; newList.push(m.label); }
        else if (m.sub && !missMat['~' + tk[2]]) {
          missMat['~' + tk[2]] = 1; subList.push(tk[2].toUpperCase() + ' → ' + m.glass);
        }
        mat = m.fn; matLabel = m.label;
        idx = 3;
      }
      var sd = null;
      if (tk.length > idx && tk[idx] !== '-') { var v = parseFloat(tk[idx]); if (isFinite(v) && v > 0) sd = v; }
      if (tk.length > idx) idx++;
      var k = 0;
      if (tk.length > idx) { var kv = parseFloat(tk[idx]); if (isFinite(kv)) k = kv; idx++; }
      /* 非球面系数两种写法：
           默认         A4 A6 A8 …          —— 偶次，第 i 项是 r^(2i+4)，绝大多数镜头都是这个
           以 ODD 开头  ODD a1 a2 a3 …      —— r 的**任意整数次幂**，第 j 项是 r^j
           以 XODD 开头 XODD Rn A1 … AN    —— Zemax「扩展奇次非球面」(XOSPHERE) 的原样写法，第 j 项是 Aⱼ·(r/Rn)^j
         专利里印成 A3…A20 那种带奇数次的级数。导入的文件一律存成 XODD（数字和文件逐位相同）；
         ODD 是早先的写法（已经除掉 Rn 的实际系数），照旧认。
         偶次那套装不下奇数项，所以单开一个数组；写了 ODD / XODD 就整行按通用幂级数算。 */
      /* 衍射面（Zemax 的 Binary 2，尼康 PF / 佳能 DO 元件就是它）另用 DOE 段收尾：
           … [非球面系数] DOE M R a1 a2 …
         相位 Φ(r) = M·Σ aᵢ·(r/R)^(2i)（弧度），M 是衍射级次、R 是归一化半径，和文件里的写法一致。
         存的时候直接换算成 r 的实际幂次系数 bᵢ = M·aᵢ / R^(2i)，追迹里只用 bᵢ。 */
      var asph = [], aspo = null, doe = null, endTok = tk.length;
      for (var dj = idx; dj < tk.length; dj++) if (/^doe$/i.test(tk[dj])) { endTok = dj; break; }
      if (endTok < tk.length) {
        var dm = parseFloat(tk[endTok + 1]), dR = parseFloat(tk[endTok + 2]), db = [];
        if (!isFinite(dm)) dm = 1;
        if (!isFinite(dR) || dR <= 0) dR = 1;
        for (var dk2 = endTok + 3, di = 1; dk2 < tk.length; dk2++, di++) {
          var dv = parseFloat(tk[dk2]); db.push(isFinite(dv) ? dm * dv / Math.pow(dR, 2 * di) : 0);
        }
        while (db.length && db[db.length - 1] === 0) db.pop();
        if (db.length) doe = { m: dm, R: dR, b: db };
      }
      if (idx < endTok && /^xodd$/i.test(tk[idx])) {
        /* XODD Rn A1 … AN：Zemax 扩展奇次非球面的原样写法，z += Σⱼ Aⱼ·(r/Rn)^j。
           文件里的数原样存在 LDM，到这里才除掉 Rn^j 换成 r 的实际系数，追迹走和 ODD 同一条路。 */
        idx++;
        var xRn = parseFloat(tk[idx]); idx++;
        if (!isFinite(xRn) || xRn <= 0) xRn = 1;
        aspo = [];
        for (var xj = 1; idx < endTok; idx++, xj++) { var xv = parseFloat(tk[idx]); aspo.push(isFinite(xv) ? xv / Math.pow(xRn, xj) : 0); }
        while (aspo.length && aspo[aspo.length - 1] === 0) aspo.pop();
        if (!aspo.length) aspo = null;
      } else if (idx < endTok && /^odd$/i.test(tk[idx])) {
        idx++; aspo = [];
        for (; idx < endTok; idx++) { var ov = parseFloat(tk[idx]); aspo.push(isFinite(ov) ? ov : 0); }
        while (aspo.length && aspo[aspo.length - 1] === 0) aspo.pop();
        if (!aspo.length) aspo = null;
      } else {
        for (; idx < endTok; idx++) { var av = parseFloat(tk[idx]); asph.push(isFinite(av) ? av : 0); }
        while (asph.length && asph[asph.length - 1] === 0) asph.pop();
      }

      surfaces.push({ R: R, T: T, n: mat || AIR, isGlass: !!mat, matLabel: matLabel, sd: sd, k: k, asph: asph, aspo: aspo, doe: doe });
    }
    if (newList.length) warnings.push('这些是比内置目录快照更新的牌号，库里还没有，已按 nd/vd 代入模型玻璃：' +
      newList.join('、') + '。色散曲线是拟合的，二级光谱会有细微出入；要精确可在「玻璃」列直接写目录公式对应的 nd/vd。');
    if (subList.length) warnings.push('这些牌号库里没有完全同名，已按去掉末位变体后缀的同族玻璃代入：' +
      subList.join('、') + '。折射率取的是同族基础牌号，个位数变体（-L / -M 之类）之间 nd 通常差 1e-4 量级。');
    if (missList.length) warnings.push('内置玻璃库（' + glassCount() + ' 种牌号）里找不到：' +
      missList.join('、') + ' —— 这些面按空气处理。可改写成 nd/vd（如 1.7292/54.7）、6 位 MIL 代码（如 517640），或加目录后缀指定（如 ' + missList[0] + '_HOYA）。');
    return { surfaces: surfaces, warnings: warnings };
  }

  function isPlainNumber(s) { return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s); }

  function parseRadius(s) {
    var t = s.toLowerCase();
    if (t === 'inf' || t === 'infinity' || t === '∞' || t === 'plano' || t === 'flat' || t === '-') return 0;
    var v = parseFloat(s);
    if (!isFinite(v)) return 0;
    return v;                                  // R = 0 表示平面
  }

  /* 查库：精确 → 别名 → 削掉末尾 1~2 个变体字母（HOYA 的 -L / -M 之类）。
     后一种算「近似替代」，标签里会标出来。suf 为 '_目录' 时限定在该目录里找。 */
  function gdbResolve(key, suf) {
    var r = gdbGet(key + suf);
    if (r) return r;
    if (!suf && GALIAS[key]) { r = gdbGet(GALIAS[key]); if (r) return r; }
    for (var i = 1; i <= 2 && key.length - i >= 3; i++) {
      if (!/[a-z]/.test(key.charAt(key.length - i))) break;
      r = gdbGet(key.slice(0, key.length - i) + suf);
      if (r) return { n: r.n, c: r.c, f: r.f, t: r.t, s: r.s, sub: 1 };
    }
    return null;
  }
  function gdbLabel(rec, asked) {
    var ndv = rec.f(LD), vdv = (ndv - 1) / (rec.f(LF) - rec.f(LC));
    var lab = rec.n + ' (' + ndv.toFixed(5) + '/' + vdv.toFixed(2) + ', ' + rec.c + ')';
    if (rec.sub && asked) lab = rec.n + ' ← ' + String(asked).toUpperCase().replace(/_.*$/, '') +
      ' (' + ndv.toFixed(5) + '/' + vdv.toFixed(2) + ', ' + rec.c + ' 近似)';
    return { fn: rec.f, label: lab, glass: rec.n, cat: rec.c, nd: ndv, vd: vdv, sub: !!rec.sub };
  }

  function parseMaterial(s) {
    var t = s.trim();
    if (t === '-' || t === '' || t.toLowerCase() === 'air') return { fn: null, label: 'air' };
    /* 玻璃偏移解 `牌号~Δnd~Δνd`（Zemax 的 GLAS 模式 4）：基准玻璃的**色散曲线形状照搬**，
       只把 nd 和 νd 挪到偏移后的值——相对部分色散 P(g,F) 因此保持不变，这正是这个解的用意
       （给「没有等效牌号」的元件留住真实色散）。做法是把基准曲线相对 nd 的偏离整体缩放：
         n(λ) = nd' + k·(n_base(λ) − nd_base)，  k = [(nd'−1)/νd'] / [(nd_base−1)/νd_base]
       这样 n(d)、n_F−n_C 都精确落在偏移后的 nd / νd 上，而 g−F 与 F−C 的比值不变。 */
    var ofs = t.indexOf('~');
    if (ofs > 0) {
      var op = t.slice(ofs + 1).split('~');
      var dN = parseFloat(op[0]), dV = parseFloat(op[1]);
      var base = parseMaterial(t.slice(0, ofs));
      if (base && base.fn && isFinite(dN) && isFinite(dV)) {
        var bf = base.fn, ndB = bf(LD), vdB = (ndB - 1) / (bf(LF) - bf(LC));
        var ndN = ndB + dN, vdN = vdB + dV;
        if (isFinite(vdN) && vdN > 0) {
          var kk = ((ndN - 1) / vdN) / ((ndB - 1) / vdB);
          return { fn: function (l) { return ndN + kk * (bf(l) - ndB); },
                   glass: base.glass, cat: base.cat, nd: ndN, vd: vdN,
                   label: String(base.glass || t.slice(0, ofs)).toUpperCase() +
                          ' (' + ndN.toFixed(5) + '/' + vdN.toFixed(2) + ', 偏移解 Δnd' +
                          (dN >= 0 ? '+' : '') + dN + ' Δνd' + (dV >= 0 ? '+' : '') + dV + ')' };
        }
      }
    }
    if (t.indexOf('/') >= 0) {
      var pr = t.split('/');
      var nd = parseFloat(pr[0]), vd = parseFloat(pr[1]);
      var dp = pr.length > 2 ? parseFloat(pr[2]) : NaN;          // 第三段 = ΔPg,F（Zemax 模型玻璃的第三个参数）
      if (isFinite(nd) && isFinite(vd)) return { fn: makeGlass(nd, vd, dp),
        label: nd.toFixed(5) + '/' + vd.toFixed(2) + (isFinite(dp) && dp ? '/' + dp.toFixed(5) : '') + ' 模型玻璃' };
    }
    // 支持 MIL 代码 517640 / 517.640
    var mil = t.replace(/[.\s]/g, '');
    if (/^\d{6}$/.test(mil)) {
      var mnd = 1 + parseInt(mil.slice(0, 3), 10) / 1000, mvd = parseInt(mil.slice(3), 10) / 10;
      return { fn: makeGlass(mnd, mvd), label: 'MIL ' + mil + ' (' + mnd.toFixed(4) + '/' + mvd.toFixed(1) + ')' };
    }
    var key = t.toLowerCase().replace(/[^a-z0-9]/g, '');
    var CATSUF = /(cdgm|hoya|schott|ohara|sumita|hikari|nikon|corning|nhg|china|chance|cornfr|heraeus|kodak|mitsui|osaka|pilkington|special|zeon)$/;
    // 1) 显式 NAME_CATALOG 形式：H-ZF72A_CDGM → hzf72a_cdgm
    var und = t.lastIndexOf('_');
    if (und > 0 && CATSUF.test(gdbKey(t.slice(und + 1)))) {
      var er = gdbResolve(gdbKey(t.slice(0, und)), '_' + gdbKey(t.slice(und + 1)));
      if (er) return gdbLabel(er, t);
      key = gdbKey(t.slice(0, und));                 // 指定目录里没有，退回全库再找
    }
    // 2) 目录后缀直接粘连：HZF72ACDGM
    var key2 = key.replace(CATSUF, '');
    if (!FORMULA[key] && !CATALOG[key] && !gdbResolve(key, '') && key2 !== key) key = key2;
    var rec = gdbResolve(key, '');
    if (rec) return gdbLabel(rec, t);
    if (FORMULA[key]) {
      var F = FORMULA[key], fn = formulaGlass(F[0], F[1]);
      var ndv = fn(LD), vdv = (ndv - 1) / (fn(LF) - fn(LC));
      return { fn: fn, label: F[2] + ' (' + ndv.toFixed(5) + '/' + vdv.toFixed(2) + ', 目录公式)' };
    }
    if (CATALOG[key]) {
      var g = CATALOG[key];
      return { fn: makeGlass(g[0], g[1]), label: t.toUpperCase() + ' (' + g[0].toFixed(4) + '/' + g[1].toFixed(1) + ')' };
    }
    // 牌号末尾的「-数字」是目录里的级别 / 退火档（CDGM 的 D-ZPK5-25 之类），
    // 光学常数与基础牌号一致，去掉后缀再查一次，按近似替代报出来
    var mg = /^(.+?)-\d+$/.exec(t);
    if (mg) {
      var gr = gdbResolve(gdbKey(mg[1]), '');
      if (gr) return gdbLabel({ n: gr.n, c: gr.c, f: gr.f, t: gr.t, s: gr.s, sub: 1 }, t);
    }
    if (GNEW[key]) {
      var gn = GNEW[key];
      return { fn: makeGlass(gn[0], gn[1]), model: true,
               label: t.toUpperCase() + ' (' + gn[0].toFixed(5) + '/' + gn[1].toFixed(2) + ', ' + gn[2] + ' 新牌号 · 模型玻璃)' };
    }
    return { fn: null, label: 'air', err: true };
  }

  /* ---------- 面型：矢高与斜率 ----------
     高次项按 r² 的幂递推，不用 Math.pow：非球面项是 r⁴ r⁶ r⁸…，全是 r² 的整数幂，
     `p *= r2` 一次乘法就能推到下一项。Math.pow 在热路径上占了整体 1/3 的时间
     （sag + dsagdr 合计 37%），而且 sag 拿到的本来就是 r²，用 pow 还要先开方再幂回去。
     数值上这条路更短也更准，但和 Math.pow 不是逐位相同——二分/牛顿的落点因此会有
     1e-9 量级的移动，见项目记录 7.1 的容差。 */
  function sag(s, r2) {
    var c = s.R ? 1 / s.R : 0, z = 0;
    if (c !== 0) {
      var d = 1 - (1 + s.k) * c * c * r2;
      if (d < 0) return NaN;
      z = c * r2 / (1 + Math.sqrt(d));
    }
    var A = s.asph, n = A.length;
    if (n) {
      var p = r2 * r2;                                   // r⁴
      for (var i = 0; i < n; i++) { if (A[i]) z += A[i] * p; p *= r2; }
    }
    /* 通用幂级数（ODD 写法）：奇数次项没法用 r² 递推，这里才开一次平方根。
       整段用 s.aspo 存在与否门控，普通镜头一行都不会走进来，热路径不受影响。 */
    var O = s.aspo;
    if (O) {
      var r1 = Math.sqrt(r2), q = r1;                    // r¹
      for (var j = 0; j < O.length; j++) { if (O[j]) z += O[j] * q; q *= r1; }
    }
    return z;
  }
  function dsagdr(s, r) {
    var c = s.R ? 1 / s.R : 0, d = 0, r2 = r * r;
    if (c !== 0) {
      var q = 1 - (1 + s.k) * c * c * r2;
      if (q <= 0) return NaN;
      d = c * r / Math.sqrt(q);
    }
    var A = s.asph, n = A.length;
    if (n) {
      var p = r2 * r;                                    // r³
      for (var i = 0; i < n; i++) { if (A[i]) d += (4 + 2 * i) * A[i] * p; p *= r2; }
    }
    var O = s.aspo;
    if (O) {
      var q = 1;                                         // r⁰
      for (var j = 0; j < O.length; j++) { if (O[j]) d += (j + 1) * O[j] * q; q *= r; }
    }
    return d;
  }
  /* 矢高与斜率一起算 —— 非球面牛顿每一步都要这两个，分开算等于把圆锥项和
     高次项各走两遍。结果写进调用方给的两元数组，避免每步分配对象。 */
  function sagSlope(s, r2, r, out) {
    var c = s.R ? 1 / s.R : 0, z = 0, d = 0;
    if (c !== 0) {
      var q = 1 - (1 + s.k) * c * c * r2;
      if (q < 0) { out[0] = NaN; out[1] = NaN; return out; }
      var sq = Math.sqrt(q);
      z = c * r2 / (1 + sq);
      d = sq > 0 ? c * r / sq : NaN;
    }
    var A = s.asph, n = A.length;
    if (n) {
      var p3 = r2 * r, p4 = r2 * r2;                     // r³ / r⁴
      for (var i = 0; i < n; i++) {
        if (A[i]) { z += A[i] * p4; d += (4 + 2 * i) * A[i] * p3; }
        p3 *= r2; p4 *= r2;
      }
    }
    var O = s.aspo;
    if (O) {
      var q0 = 1, q1 = r;                                // r⁰ / r¹
      for (var j = 0; j < O.length; j++) {
        if (O[j]) { z += O[j] * q1; d += (j + 1) * O[j] * q0; }
        q0 *= r; q1 *= r;
      }
    }
    out[0] = z; out[1] = d; return out;
  }
  /* 折射率按 (面, λ) 记忆化。色散公式里全是 Math.pow(λ, 负指数)，一条光线要算 27 次，
     单这一项就占 12%。一条光线内 λ 不变，多波长 MTF 会来回切，所以存一小张表而不是一格。 */
  function nOf(s, lam) {
    var K = s._nk, V = s._nv, i;
    if (K === undefined) { K = s._nk = []; V = s._nv = []; }
    for (i = 0; i < K.length; i++) if (K[i] === lam) return V[i];
    var v = s.n(lam);
    if (K.length < 12) { K.push(lam); V.push(v); }
    return v;
  }

  /* ---------- 精简公式（12-13，作者要求提速；来源 docs/fast_ray_trace_handoff.md §2.2，和 tools/fasttrace.js 的 lean 版逐字对应）----------
     平面、球面、偶次非球面 / 圆锥面换成光线追迹教科书的两步写法：先沿光线平移到顶点切平面 tp = −(Pz − zv)/vz，再解交点。
       平面：  1 次除法 + 1 次开方；
       球面：  c·t² + 2g·t + h = 0 取靠顶点的根 t = h / (ξ − g)，判别式的平方根 ξ 就是 cos I，法线 (−c·x, −c·y, 1 − c·z) 天然是单位长，
               每面 2 次开方 + 2 次除法（原写法 5 次开方、约 10 次除法，前后一条依赖链）；
       非球面：圆锥面的闭式解起步，牛顿最多 NIT_A 步（|z − sag| < 1e-11 停，同原判据），矢高和斜率用 Horner 按 r² 求，全程不开方求 r、
               不除以 r（轴上不用特判），法线只在收敛后归一化一次。
     结果和原写法只差末位舍入（落点 / 光程 1e-11 mm 量级，MTF 1e-11 量级）。
     不走精简公式、照旧用原写法的：带奇次项的非球面（aspo）、衍射面（leanMode = 0）；以及一条光线在某面上碰到下面这些情形时，那一面退回原写法
     （之后的面照常）：入射很斜（vz < cos 80°，鱼眼前组 —— 原写法有「先碰到的根」那套判断）、打在球面背面（g ≥ 0）、交点过了赤道（1 − c·z ≤ 0）、
     没交点、非球面 NIT_A 步没收敛（原写法有扫描 + 二分的 asphHit 兜底）。
     成批追迹（batchBind）的每条光线和这里逐字相同，所以逐条和成批的结果逐位相同（tools/batchcheck.js 核对）。 */
  var NIT_A = 4;
  function leanMode(s) {
    if (s.doe) return 0;
    if (s.asph.length || s.aspo) return (s.aspo && s.aspo.length) ? 0 : 3;
    var c = s.R ? 1 / s.R : 0;
    return c === 0 ? 1 : (s.k === 0 && Math.abs(c) >= 1e-14) ? 2 : 3;
  }
  /* 一面的精简追迹：P / D 就地更新。返回 0 = 通过（LS_D = 这一段的光程，LS_R2 = 落点半径²），1 = 挡住 / 全反射 / 没交点（LS_TIR），
     2 = 这一面要退回原写法（P / D 不动）。sdl2 = (通光 × 1.0000001)²，不查通光时给 Number.MAX_VALUE */
  var LS_D = 0, LS_R2 = 0, LS_TIR = false;
  function leanStep(s, md, zvi, np, nn, P, D, sdl2) {
    var c = s.R ? 1 / s.R : 0, mu = np / nn, m2 = mu * mu;
    var vx = D[0], vy = D[1], vz = D[2], tp = -(P[2] - zvi) / vz, x, y, z, s2, r2;
    if (md === 1) {                                          // 平面
      x = P[0] + tp * vx; y = P[1] + tp * vy;
      s2 = 1 - m2 * (1 - vz * vz);
      if (!(vz >= 1e-9)) return 2;
      r2 = x * x + y * y;
      if (!(s2 >= 0) || r2 > sdl2) { LS_TIR = !(s2 >= 0); return 1; }
      LS_D = np * tp; LS_R2 = r2;
      P[0] = x; P[1] = y; P[2] = zvi;
      D[0] = mu * vx; D[1] = mu * vy; D[2] = Math.sqrt(s2);
      return 0;
    }
    var lx = P[0] + tp * vx, ly = P[1] + tp * vy;
    if (md === 2) {                                          // 球面
      var h = c * (lx * lx + ly * ly), g = c * (lx * vx + ly * vy) - vz, dl = g * g - c * h;
      var xi = Math.sqrt(dl), t = h / (xi - g);
      x = lx + t * vx; y = ly + t * vy; z = t * vz;
      var nz = 1 - c * z;
      s2 = 1 - m2 * (1 - dl);
      if (!(vz >= WIDE_COS) || !(g < 0) || !(nz > 0)) return 2;
      r2 = x * x + y * y;
      if (!(dl >= 0) || !(s2 >= 0) || r2 > sdl2) { LS_TIR = dl >= 0 && !(s2 >= 0); return 1; }
      var f = Math.sqrt(s2) - mu * xi, fc = f * c;
      LS_D = np * (tp + t); LS_R2 = r2;
      P[0] = x; P[1] = y; P[2] = z + zvi;
      D[0] = mu * vx - fc * x; D[1] = mu * vy - fc * y; D[2] = mu * vz + f * nz;
      return 0;
    }
    // 偶次非球面 / 圆锥面
    var k1 = 1 + s.k, k1c2 = k1 * c * c, A = s.asph, na = A.length;
    var h3 = c * (lx * lx + ly * ly), g3 = c * (lx * vx + ly * vy) - vz, dl3 = g3 * g3 - c * (vx * vx + vy * vy + k1 * vz * vz) * h3;
    var t3 = h3 / (Math.sqrt(dl3) - g3), e, f3;
    for (var it = 0; ; it++) {
      x = lx + t3 * vx; y = ly + t3 * vy; z = t3 * vz; r2 = x * x + y * y;
      var ps = 0, pe = 0;
      if (na) {
        ps = A[na - 1]; pe = (2 * (na - 1) + 4) * A[na - 1];
        for (var m = na - 2; m >= 0; m--) { ps = ps * r2 + A[m]; pe = pe * r2 + (2 * m + 4) * A[m]; }
      }
      var sq = Math.sqrt(1 - k1c2 * r2), inv = 1 / (sq * (1 + sq));
      e = c * ((1 + sq) * inv) + r2 * pe; f3 = z - (c * r2 * (sq * inv) + r2 * r2 * ps);
      if (Math.abs(f3) < 1e-11 || it === NIT_A) break;
      t3 -= f3 / (vz - e * (x * vx + y * vy));
    }
    if (!(vz >= WIDE_COS) || !(g3 < 0) || !(dl3 >= 0) || !(Math.abs(f3) < 1e-11)) return 2;
    var ninv = 1 / Math.sqrt(e * e * r2 + 1), nx = -(e * x * ninv), ny = -(e * y * ninv);
    var ci = vx * nx + vy * ny + vz * ninv;
    s2 = 1 - m2 * (1 - ci * ci);
    if (!(s2 >= 0) || r2 > sdl2) { LS_TIR = !(s2 >= 0); return 1; }
    var ff = Math.sqrt(s2) - mu * ci;
    LS_D = np * (tp + t3); LS_R2 = r2;
    P[0] = x; P[1] = y; P[2] = z + zvi;
    D[0] = mu * vx + ff * nx; D[1] = mu * vy + ff * ny; D[2] = mu * vz + ff * ninv;
    return 0;
  }
  /* 通光判据的平方（同 leanStep 的 sdl2）：不查通光、或这面没写通光时给 Number.MAX_VALUE */
  function sdLim2(s, ignoreAp) {
    var sd = s.sd;
    if (ignoreAp || sd === null || sd === undefined || sd !== sd) return Number.MAX_VALUE;
    var sdl = sd * 1.0000001;
    return sdl * sdl;
  }

  /* ---------- 单条光线的实追迹 ----------
     P/D 为全局坐标（z 沿光轴，面 0 顶点在 z=0）
     返回 {ok, pts:[[x,y,z]...], D, blockedAt}
     ------------------------------------------------------------------ */
  function traceRay(sys, P0, D0, lambda, collect, upTo, ignoreAp, apChk) {
    var S = sys.surfaces, zv = sys.zVertex;
    var nEnd = (upTo === undefined || upTo === null) ? S.length : Math.min(upTo, S.length);
    var P = [P0[0], P0[1], P0[2]], D = [D0[0], D0[1], D0[2]];
    var pts = collect ? [[P[0], P[1], P[2]]] : null;
    var nPrev = 1, opl = 0;
    // apChk：逐面的「真实通光」半径。给了就顺路记下 max(落点半径 / 通光)，
    // 调用方拿它当连续的余量函数求根，不必再 collect 一整串落点（省掉每面一次数组分配）
    var apMax = 0, apIdx = -1;

    for (var i = 0; i < nEnd; i++) {
      var s = S[i], md = leanMode(s);
      if (md) {
        var nL = nOf(s, lambda), ls = leanStep(s, md, zv[i], nPrev, nL, P, D, sdLim2(s, ignoreAp));
        if (ls === 1) return LS_TIR ? { ok: false, pts: pts, blockedAt: i, tir: true } : { ok: false, pts: pts, blockedAt: i, vignetted: true };
        if (ls === 0) {
          if (apChk !== undefined && apChk !== null) {
            var acL = apChk[i];
            if (acL) { var qL = Math.sqrt(LS_R2) / acL; if (qL > apMax) { apMax = qL; apIdx = i; } }
          }
          opl += LS_D;
          if (collect) pts.push([P[0], P[1], P[2]]);
          nPrev = nL;
          continue;
        }
      }
      var lx = P[0], ly = P[1], lz = P[2] - zv[i];      // 局部坐标
      // 先平移到该面的切平面再解交点。二次方程按 |t| 最小取根，若起点远在面后方
      // （物距有限、或首面曲率半径很大时会出现），最小根会落到球面的另一侧——
      // 70mm macro 的 1.2M 结构就是这么把第 1 面的落点解成 −9.7 而不是 +11.4 的。
      var tPre = 0;
      if (lz !== 0 && Math.abs(D[2]) >= 1e-9) {
        tPre = -lz / D[2];
        lx += tPre * D[0]; ly += tPre * D[1]; lz = 0;
      }
      // −tPre 是真实起点在这条参数线上的位置；鱼眼的大视场光线几乎横着进来，平移到切平面要走很远，
      // 两个根都在前方时「离切平面近的那个」可能是穿出点 —— intersect 据此改取先碰到的那个
      var t = intersect(s, lx, ly, lz, D, -tPre);
      if (t === null || !isFinite(t)) return { ok: false, pts: pts, blockedAt: i };

      var x = lx + t * D[0], y = ly + t * D[1], z = lz + t * D[2];
      var r2 = x * x + y * y, r = Math.sqrt(r2);
      if (apChk !== undefined && apChk !== null) {
        var ac = apChk[i];
        if (ac) { var q2 = r / ac; if (q2 > apMax) { apMax = q2; apIdx = i; } }
      }
      if (!ignoreAp && s.sd !== null && r > s.sd * 1.0000001) return { ok: false, pts: pts, blockedAt: i, vignetted: true };

      opl += nPrev * (tPre + t);                          // 几何路程 × 折射率
      P[0] = x; P[1] = y; P[2] = z + zv[i];
      if (collect) pts.push([P[0], P[1], P[2]]);

      // 法线（指向 +z）
      var ds = r > 1e-12 ? dsagdr(s, r) : 0;
      if (!isFinite(ds)) return { ok: false, pts: pts, blockedAt: i };
      var nx = r > 1e-12 ? -ds * x / r : 0, ny = r > 1e-12 ? -ds * y / r : 0, nz = 1;
      var nl = Math.sqrt(nx * nx + ny * ny + 1); nx /= nl; ny /= nl; nz /= nl;

      var nNext = nOf(s, lambda);
      if (s.doe) {
        /* 衍射面：光栅方程的矢量形式。切向动量多一项 (λ/2π)·∇Φ，法向由 |n'D'| = n' 补齐：
             n'·D'_t = n·D_t + (λ/2π)·∇Φ_t，   n'·D'_n = √(n'² − |n'D'_t|²)
           Φ 是相位（弧度），∇Φ 沿径向、大小 dΦ/dr = Σ 2i·bᵢ·r^(2i−1)，再投影到切平面。
           光程同样多出 Φ·λ/2π（程函 S 的梯度就是 n·D + λ∇Φ/2π）。λ 换成 mm。 */
        var lm = lambda / 1000, B = s.doe.b, dph = 0, ph = 0, rp = r2, rq = r;
        for (var bi = 0; bi < B.length; bi++) { ph += B[bi] * rp; dph += 2 * (bi + 1) * B[bi] * rq; rp *= r2; rq *= r2; }
        var gx = r > 1e-12 ? dph * x / r : 0, gy = r > 1e-12 ? dph * y / r : 0;    // ∇Φ（切平面前）
        var gk = lm / (2 * Math.PI);
        var tx = nPrev * D[0] + gk * gx, ty = nPrev * D[1] + gk * gy, tz = nPrev * D[2];
        var tn = tx * nx + ty * ny + tz * nz;                    // 去掉法向分量
        tx -= tn * nx; ty -= tn * ny; tz -= tn * nz;
        var tt = tx * tx + ty * ty + tz * tz, nn2 = nNext * nNext - tt;
        if (nn2 < 0) return { ok: false, pts: pts, blockedAt: i, tir: true };
        var nnr = Math.sqrt(nn2);
        D[0] = (tx + nnr * nx) / nNext; D[1] = (ty + nnr * ny) / nNext; D[2] = (tz + nnr * nz) / nNext;
        opl += gk * ph;
      } else {
        var mu = nPrev / nNext;
        var ci = D[0] * nx + D[1] * ny + D[2] * nz;
        var s2 = 1 - mu * mu * (1 - ci * ci);
        if (s2 < 0) return { ok: false, pts: pts, blockedAt: i, tir: true };   // 全反射
        var ct = Math.sqrt(s2), f = ct - mu * ci;
        D[0] = mu * D[0] + f * nx; D[1] = mu * D[1] + f * ny; D[2] = mu * D[2] + f * nz;
      }
      nPrev = nNext;
    }
    return { ok: true, pts: pts, P: P, D: D, opl: opl, apMax: apMax, apIdx: apIdx };
  }

  /* 沿光线扫 f(t) = z − sag(r) 找第一次变号再二分。
     用在「基准圆锥面根本没有交点、但实际非球面能打到」的情况：
     高次项把面压平之后，实际面伸到基准球的边缘之外，光线擦过基准球却仍打在真面上。
     索尼 FE 12-24 GM 广角端 60.9° 视场的 S18 就是这样——大半个瞳的光线全被判成追不通，
     剩下几条的横向像差又极大，全场 RMS 因此报到 1220 µm。
     只在圆锥解失败 / 牛顿发散时才走这里，不在热路径上。 */
  function asphHit(s, px, py, pz, D) {
    var r0 = Math.sqrt(px * px + py * py);
    var span = Math.max(Math.abs(s.R) || 0, r0) * 4 + 10;
    var N = 240, lo = -span * 0.25, hi = span;
    var prevF = null, prevT = 0;
    var fAt = function (t) {
      var x = px + t * D[0], y = py + t * D[1], z = pz + t * D[2];
      var sg = sag(s, x * x + y * y);
      return isFinite(sg) ? z - sg : null;
    };
    for (var i = 0; i <= N; i++) {
      var t = lo + (hi - lo) * i / N, f = fAt(t);
      if (f === null) { prevF = null; prevT = t; continue; }
      if (prevF !== null && ((prevF <= 0 && f >= 0) || (prevF >= 0 && f <= 0))) {
        var a = prevT, b = t, fa = prevF;
        for (var j = 0; j < 60; j++) {
          var m = (a + b) / 2, fm = fAt(m);
          if (fm === null) { b = m; continue; }
          if ((fa <= 0 && fm >= 0) || (fa >= 0 && fm <= 0)) b = m; else { a = m; fa = fm; }
        }
        return (a + b) / 2;
      }
      prevF = f; prevT = t;
    }
    return null;
  }

  var _ss = [0, 0];                                     // sagSlope 的复用缓冲，别在热路径上分配
  function intersect(s, px, py, pz, D, t0) {
    var c = s.R ? 1 / s.R : 0, k = s.k, t = null;
    if (c === 0) {
      if (Math.abs(D[2]) >= 1e-14) t = -pz / D[2];
    } else {
      var A = c * (D[0] * D[0] + D[1] * D[1] + (1 + k) * D[2] * D[2]);
      var B = 2 * (c * (px * D[0] + py * D[1] + (1 + k) * pz * D[2]) - D[2]);
      var C = c * (px * px + py * py + (1 + k) * pz * pz) - 2 * pz;
      if (Math.abs(A) < 1e-14) { if (Math.abs(B) >= 1e-16) t = -C / B; }
      else {
        var disc = B * B - 4 * A * C;
        if (disc >= 0) {
          var sq = Math.sqrt(disc);
          var q = -0.5 * (B + (B >= 0 ? sq : -sq));
          var t1 = q / A, t2 = (Math.abs(q) < 1e-300) ? t1 : C / q;
          t = Math.abs(t1) < Math.abs(t2) ? t1 : t2;
          /* 鱼眼的大视场光线几乎横着进来（与光轴夹角 > 80°），平移到切平面要走很远，
             两个根都在真实起点前方、又都落在顶点那一支（1 − (1+k)·c·z > 0）时，「离切平面近」的是穿出点，
             光线先碰到的是 t 小的那个。只对这种近乎横向的光线改：普通镜头边缘光线的「先碰到」
             可能落在延长球面的口径之外（RF 28 饼干头实测过，满视场渐晕被算错 0.17），那里仍照旧。
             判据必须带符号：超过 90° 的光线往回走（D_z < 0），写成 |D_z| 的话 100° 以外又不算「横向」了，
             220° 鱼眼的 110° 视场因此取到前球面背面那一支，整束画不出来 */
          if (t0 !== undefined && t1 !== t2 && D[2] < WIDE_COS) {
            var lo = Math.min(t1, t2), hi = Math.max(t1, t2), eps = 1e-9 * (1 + Math.abs(t0));
            if (lo > t0 + eps && t !== lo &&
                1 - (1 + k) * c * (pz + lo * D[2]) > 0 && 1 - (1 + k) * c * (pz + hi * D[2]) > 0) t = lo;
          }
        }
      }
    }
    // 圆锥解只有在「没有任何高次项」时才是精确解 —— 通用幂级数 (aspo) 也算高次项，
    // 漏判这一条，奇次非球面就会被当成纯圆锥面求交，面型白读了
    if (!s.asph.length && !s.aspo) return (t === null || !isFinite(t)) ? null : t;

    // 非球面：从圆锥解出发牛顿精修；圆锥解不存在就先扫描兜一个
    if (t === null || !isFinite(t)) { t = asphHit(s, px, py, pz, D); if (t === null) return null; }
    var ok = false, SS = _ss;
    for (var it = 0; it < 40; it++) {
      var x = px + t * D[0], y = py + t * D[1], z = pz + t * D[2];
      var r2 = x * x + y * y, r = Math.sqrt(r2);
      sagSlope(s, r2, r, SS);
      var sg = SS[0];
      if (!isFinite(sg)) break;
      var f = z - sg;
      if (Math.abs(f) < 1e-11) { ok = true; break; }
      var ds = r > 1e-12 ? SS[1] : 0;
      if (!isFinite(ds)) break;
      var drdt = r > 1e-12 ? (x * D[0] + y * D[1]) / r : 0;
      var fp = D[2] - ds * drdt;
      if (Math.abs(fp) < 1e-14) break;
      t -= f / fp;
      if (!isFinite(t)) break;
    }
    if (ok) return t;
    t = asphHit(s, px, py, pz, D);                         // 牛顿没收敛：退回扫描 + 二分
    return t === null ? null : t;
  }

  /* ---------- 近轴：EFL / BFL / 入瞳 ---------- */
  function firstOrder(surfaces, lambda, stopIdx) {
    var N = surfaces.length;
    var y = 1, u = 0, n = 1;
    for (var i = 0; i < N; i++) {
      var s = surfaces[i], c = s.R ? 1 / s.R : 0, n2 = s.n(lambda);
      u = (n * u - y * (c * (n2 - n) + doePower(s, lambda))) / n2; n = n2;
      if (i < N - 1) y += u * s.T;
    }
    var efl = -1 / u, bfl = -y / u;

    // 物方 -> 光阑面 的 (y, ω=n·u) 传输矩阵
    var M = [1, 0, 0, 1];                                   // [a b; c d]
    var nn = 1;
    for (var j = 0; j <= stopIdx && j < N; j++) {
      var sj = surfaces[j], cj = sj.R ? 1 / sj.R : 0, nj2 = sj.n(lambda);
      if (j === stopIdx) break;                             // 停在光阑面顶点平面（折射前）
      var phi = (nj2 - nn) * cj + doePower(sj, lambda);
      M = [M[0], M[1], -phi * M[0] + M[2], -phi * M[1] + M[3]];   // 折射
      var d = sj.T / nj2;
      M = [M[0] + d * M[2], M[1] + d * M[3], M[2], M[3]];         // 转移
      nn = nj2;
    }
    var A = M[0], B = M[1];
    var zEP = Math.abs(A) > 1e-12 ? B / A : 0;              // 相对面 0 顶点

    // 出瞳：从光阑中心出发的近轴主光线在像方的交轴点（相对面 0 顶点；像方远心时为 null）
    var yc = 0, uc = 1, nc = stopIdx > 0 ? surfaces[stopIdx - 1].n(lambda) : 1, zLast = 0;
    for (var k = 0; k < N - 1; k++) zLast += surfaces[k].T;
    for (var m = stopIdx; m < N; m++) {
      var sm = surfaces[m], cm = sm.R ? 1 / sm.R : 0, nm2 = sm.n(lambda);
      uc = (nc * uc - yc * (cm * (nm2 - nc) + doePower(sm, lambda))) / nm2; nc = nm2;
      if (m < N - 1) yc += uc * sm.T;
    }
    var zXP = Math.abs(uc) > 1e-12 ? zLast - yc / uc : null;
    return { efl: efl, bfl: bfl, zEP: zEP, pupilMag: A, zXP: zXP };
  }

  /* ---------- 从轴上物点出发、初始斜率 u=1 的近轴光线 ----------
     返回像方斜率 uEnd。放大率 m = u/u' = 1/uEnd（拉格朗日不变量，物像空间都在空气中）。
     ------------------------------------------------------------------ */
  /* 衍射面的近轴光焦度。相位 Φ = b₁r² + …，切向动量增量 (λ/2π)·dΦ/dr = λ·b₁·y/π，
     代入近轴折射 n'u' = nu − yφ 得 φ_doe = −λ·b₁/π（λ 用 mm）。与 traceRay 里的光栅律同一套符号。 */
  function doePower(s, lambda) {
    return (s.doe && s.doe.b.length) ? -(lambda / 1000) * s.doe.b[0] / Math.PI : 0;
  }
  function paraxFromObject(surfaces, lambda, objDist) {
    var y = objDist, u = 1, n = 1;                  // 物距 objDist>0，到面 1 顶点时高度 = objDist
    for (var i = 0; i < surfaces.length; i++) {
      var s = surfaces[i], c = s.R ? 1 / s.R : 0, n2 = s.n(lambda);
      u = (n * u - y * (c * (n2 - n) + doePower(s, lambda))) / n2; n = n2;
      if (i < surfaces.length - 1) y += u * s.T;
    }
    return u;
  }

  /* ---------- 构建系统 ---------- */
  function buildSystem(surfaces, opt) {
    var zv = [], z = 0;
    for (var i = 0; i < surfaces.length; i++) { zv.push(z); z += surfaces[i].T; }
    var zImg = z + (opt.defocus || 0);
    var lam0 = opt.lambdas[opt.primary].nm / 1000;
    var fo = firstOrder(surfaces, lam0, opt.stopIdx);

    // 物距：opt.objDist 为正数（mm）表示有限共轭，缺省 / 非有限 / 过大都按无限远
    var objD = opt.objDist;
    // 物距超过 1e7 mm（10 km）一律当无限远：光学文件里的「无限远」常写成 1e10~1e15，
    // 真按有限共轭算会两头出事——近轴光线起始高度爆掉，而且光程累加到 1e10 mm 时
    // 双精度的相对误差就已经是微米量级，波前（要纳米分辨）直接失去意义
    var finite = isFinite(objD) && objD > 0 && objD < 1e7;
    var zObj = finite ? -objD : null;
    var uEnd = finite ? paraxFromObject(surfaces, lam0, objD) : 0;
    var mag = (finite && Math.abs(uEnd) > 1e-12) ? 1 / uEnd : 0;

    var epd;
    if (opt.apertureMode === 'epd') epd = opt.epd;
    else if (opt.apertureMode === 'stop' && surfaces[opt.stopIdx] && surfaces[opt.stopIdx].sd && Math.abs(fo.pupilMag) > 1e-9)
      epd = 2 * surfaces[opt.stopIdx].sd / Math.abs(fo.pupilMag);
    else if (opt.apertureMode === 'fnoinf') epd = Math.abs(fo.efl) / opt.fno;   // Zemax「Image Space F/#」：EFL/EPD，有限共轭也按这个定入瞳
    else if (finite) {
      // opt.fno 是像方「工作 F/#」：F/# = 1/(2·|u'|)，u' 与入瞳直径成正比，一步反解
      var yEP = fo.zEP - zObj;                       // 单位斜率光线在入瞳面的高度
      var uT = 1 / (2 * opt.fno);
      // 入瞳在物点前面（虚入瞳，见 startRay）时 yEP < 0，口径取绝对值，否则 EPD 变负
      epd = Math.abs(uEnd) > 1e-12 ? 2 * Math.abs(yEP) * uT / Math.abs(uEnd) : Math.abs(fo.efl) / opt.fno;
    }
    else epd = Math.abs(fo.efl) / opt.fno;

    var fnoEff;
    if (finite) {
      var k = (epd / 2) / (fo.zEP - zObj);
      fnoEff = Math.abs(uEnd) > 1e-12 ? 1 / (2 * Math.abs(k * uEnd)) : Math.abs(fo.efl) / epd;
    } else fnoEff = Math.abs(fo.efl) / epd;

    var sysObj = {
      surfaces: surfaces, zVertex: zv, zImg: zImg, totalTrack: z, stopIdx: opt.stopIdx,
      aiming: false,
      efl: fo.efl, bfl: fo.bfl, zEP: fo.zEP, zXP: fo.zXP, epd: epd, fno: fnoEff, pupilMag: fo.pupilMag,
      zObj: zObj, mag: mag, objDist: finite ? objD : Infinity,
      vig: opt.vig || null,
      zStart: Math.min(0, fo.zEP) - Math.max(20, Math.abs(fo.efl) * 0.5),
      // 整个镜头的尺度（总长与最大半口径取大）：超大视场的起点要退到这之外，见 startRay
      span: Math.max(Math.abs(z), 2 * surfaces.reduce(function (m, s) { return Math.max(m, s.sd || 0); }, 0))
    };
    // 光阑半径：面上写了 CIR 就用它；没写就用轴上边缘光线在光阑面的实际落点
    // （这才是给定 F/# 下真正起限制作用的半径，近轴值 epd/2·|pupilMag| 只当兜底）
    var sdW = surfaces[opt.stopIdx] && surfaces[opt.stopIdx].sd;
    sysObj.sdStop = sdW || axialStopRadius(sysObj, lam0);
    sysObj.aiming = !!opt.rayAiming && sysObj.sdStop > 0;
    return sysObj;
  }

  /* 轴上满孔径光线打在光阑面上的高度 = 该 F/# 对应的实际光阑半径 */
  function axialStopRadius(sys, lam) {
    var best = 0, si = sys.stopIdx, k;
    for (k = 0; k < 2; k++) {
      var st = startRay(sys, 0, 0, (k ? -1 : 1) * sys.epd / 2 * 0.9995);
      var t = traceRay(sys, st.P, st.D, lam, false, si + 1, true);
      if (t.ok && isFinite(t.P[1])) best = Math.max(best, Math.abs(t.P[1]));
    }
    if (best > 1e-9) return best;
    return sys.epd / 2 * (Math.abs(sys.pupilMag) > 1e-9 ? Math.abs(sys.pupilMag) : 1);
  }

  /* ---------- 从入瞳点发射一条光线并落到像面 ---------- */
  var WIDE_COS = Math.cos(80 * Math.PI / 180);          // 视场超过 80° 换起点写法，见下
  function startRay(sys, thetaDeg, ex, ey) {
    var th = thetaDeg * Math.PI / 180;
    if (sys.zObj !== null && sys.zObj !== undefined) {
      // 有限物距：θ 定义为入瞳处主光线的倾角，物点高度由此确定，光线从物点射向入瞳上的 (ex,ey)
      var dz = sys.zEP - sys.zObj;
      if (Math.cos(th) < WIDE_COS && dz > 0) {
        /* 有限物距 + 超大视场（> 80°，鱼眼近摄）：平面物面上 h = −tanθ·d 在 90° 发散、过了 90° 变号——
           物点跑到对侧，满视场实际追的是 180°−θ 的镜像光线（适马 15mm F1.4 DIAGONAL FISHEYE 的 92.9° 近摄结构
           因此光线跑出通光 5 mm）。这里换成以入瞳中心为心的球面物面，半径取 d / cos80°，正好在 80° 处和平面
           物面的物点重合（距离、方向都连续）；80° 以内仍走下面的平面写法，所有已有镜头逐位不变。
           入瞳上的落点 (ex, ey) 取在垂直于主光线的平面上，和无限远鱼眼那条分支一样。项目记录 6.28。 */
        var Rw = dz / WIDE_COS, Dw = [0, Math.sin(th), Math.cos(th)];
        var Pw = [0, -Dw[1] * Rw, sys.zEP - Dw[2] * Rw];
        var Ow = [ex, ey * Dw[2], sys.zEP - ey * Dw[1]];
        var wx = Ow[0] - Pw[0], wy = Ow[1] - Pw[1], wz = Ow[2] - Pw[2], Lw = Math.sqrt(wx * wx + wy * wy + wz * wz);
        var Dr = [wx / Lw, wy / Lw, wz / Lw];
        /* 物点本身可能离得很远（半径 d / cos80° 能到 1~2 m），过了 90° 还在镜头后侧；从那么远处起追，
           和大弯月形前片的球面求交会落到另一支根上（尼康 6mm F2.8 的 0.02x 在 110° 落到 S1 的 143 mm，口径才 110）。
           所以沿同一条光线挪到和无限远鱼眼分支一样近的地方起追，省掉的那段光程用 opl0 补回，点光源的波前不变。 */
        var Lf0 = (sys.zEP - sys.zStart) + sys.span + 50;
        if (Lw > Lf0) {
          var sk = Lw - Lf0;
          return { P: [Pw[0] + Dr[0] * sk, Pw[1] + Dr[1] * sk, Pw[2] + Dr[2] * sk], D: Dr, pt: true, perp: true, opl0: sk };
        }
        return { P: Pw, D: Dr, pt: true, perp: true };
      }
      var hO = -Math.tan(th) * dz;
      var dx = ex, dy = ey - hO, L2 = Math.sqrt(dx * dx + dy * dy + dz * dz);
      /* 入瞳是虚的、而且在物点前面（dz < 0）：微距镜内对焦到最近时会这样——佳能 New FD 200mm F4 Macro 的 MFD
         结构物距 318.8 mm，近轴入瞳在物面之前。光线是「过物点和入瞳点的那条直线」，照「物点指向入瞳点」取方向
         就是往回走，整束光线全错（轴上 MTF 0.01，Zemax 0.63）。按 Zemax 的做法沿 +z 取向；直线本身不变，
         所以视场角 tanθ = −hO/dz 的含义也不变。dz > 0 的镜头一行不走。项目记录 6.30。 */
      if (dz < 0) L2 = -L2;
      return { P: [0, hO, sys.zObj], D: [dx / L2, dy / L2, dz / L2], pt: true };
    }
    var D = [0, Math.sin(th), Math.cos(th)];
    if (D[2] < WIDE_COS) {
      /* 超大视场（> 80°，鱼眼）：起点放在垂直于光线的平面上，(ex, ey) 是该平面上相对「过入瞳中心那条光线」的坐标。
         原来那种「z = zStart 平面上、朝 z = zEP 平面的 (ex, ey) 打」的写法，θ 一靠近 90° 就退化（1/cosθ 发散），
         过了 90° 光线根本到不了 zEP 平面。80° 以内照旧用原写法，已有镜头的结果一位不变。 */
      var Yp = [0, D[2], -D[1]], Lf = (sys.zEP - sys.zStart) + sys.span + 50;
      var O = [ex, ey * Yp[1], sys.zEP + ey * Yp[2]];
      return { P: [O[0] - D[0] * Lf, O[1] - D[1] * Lf, O[2] - D[2] * Lf], D: D, pt: false, perp: true };
    }
    var L = (sys.zEP - sys.zStart) / D[2];
    return { P: [ex - D[0] * L, ey - D[1] * L, sys.zStart], D: D, pt: false };
  }

  /* ---------- 光线瞄准：求使光线精确落在光阑面 (tx,ty) 的入瞳面起点 ---------- */
  /* 二维牛顿：未知量是入瞳坐标，残差是光阑面上的落点。每步重算雅可比要 3 条部分追迹，
     一格一格算下来很贵（超广角上 MTF 慢 3 倍），所以要加速；但加速不能改变答案。

     这里加速的办法是「同视场同波长只解一次主光线，把它的雅可比当作该视场的参考」：
       · 参考解 = 该 (θ, λ) 下瞄准光阑中心那条光线，冷启动解出来，顺便存下雅可比；
       · 别的瞳点用「参考解 + J⁻¹·目标偏移」当起点，前几步沿用这个固定雅可比（每步只要 1 条追迹），
         收不住再退回每步重算；仍然收不住，就从近轴起点冷启动重来一次。
     全过程只依赖 (θ, λ, tx, ty)，跟这一帧里先算了哪条光线无关。

     早先这里缓存的是「上一条光线的解」，于是答案跟调用顺序有关：
       · 迭代跑满不收敛还把最后那个点交出去 —— 那是一条根本不落在目标点上的光线；
       · 瞳像差大的地方牛顿有多个解，从上一条光线出发会跳到另一支上。
     两件事合起来的后果实测过：FE 12-24mm GM 的 Z2 最大视场多放了 3.5mm 的光（穿模），
     唯卓仕 55/1.8 的 0.70 / 0.75 视场则被误判成多渐晕 0.12，而且同一颗镜头两次跑出来还不一样。 */
  /* 参考解的缓存：按「视场|波长」一格一格存（12-13）。原来只存最后一个 (视场, 波长)，多波长 MTF 的 coneHalf 逐个波长瞄完、
     回到主波长时又得重解一遍主光线。参考解只由 (θ, λ) 决定，存几格都不改答案。sys._aimC 仍指向最近用的那格（tools/fasttrace.js 读它）。
     成批瞄准（batchBind 的 prepRefs）解出来的参考解也写进这里，和逐条解的逐位相同。攒到 512 格清空一次（视场角二分会试很多个 θ）。 */
  function aimRef(sys, thetaDeg, lambda) {
    var key = thetaDeg + '|' + lambda, M = sys._aimM;
    if (!M || sys._aimN > 512) { M = sys._aimM = {}; sys._aimN = 0; }
    var C = M[key];
    if (!C) { C = M[key] = { key: key, ok: false, tried: false }; sys._aimN++; }
    sys._aimC = C;
    return C;
  }
  function aim(sys, thetaDeg, tx, ty, lambda) {
    var s = sys.stopIdx, m = Math.abs(sys.pupilMag) > 1e-9 ? sys.pupilMag : 1;
    var thCur = thetaDeg;                 // 只有超大视场的主光线延拓（chiefContinue）会临时改它
    var hit = function (x, y) {
      var st = startRay(sys, thCur, x, y);
      var r = traceRay(sys, st.P, st.D, lambda, false, s + 1, true);
      return r.ok ? r.P : null;
    };
    // 收敛判据用光阑半径的相对量：TOL 是迭代目标（1e-6 × 光阑半径，约 1e-5 mm，
    // 远超作图和 MTF 的需要），TOLA 是「可以交货」的上限（1e-4 × 光阑半径）。
    // 迭代跑满还没到 TOLA 就返回 null —— 瞄不到的光线必须说瞄不到。
    var scl = Math.max(1, sys.sdStop || sys.epd / 2);
    var d = 1e-3 * Math.max(1, sys.epd / 2), TOL = 1e-12 * scl * scl, TOLA = 1e-8 * scl * scl;
    var C = aimRef(sys, thetaDeg, lambda);

    if (!C.tried) {                       // 该视场的参考解（主光线），只解一次
      C.tried = true;
      var ref = null;
      // 视场超过 80°（鱼眼）：主光线可能有不止一个解（还有一支绕过前片大弯月的伪解），
      // 冷启动或扫描种子会随物距落到不同支上——尼康 Fisheye 6mm F2.8 的 0.02x 在 110° 就落到了 S1 高 143 mm 的伪解。
      // 先在 80° 解（这里只有一支），再按固定步长延拓到目标角，每步用上一步的解当种子。
      // 序列只由 θ 决定，结果仍是 (θ, λ) 的纯函数；80° 以内不走这里，已有镜头逐位不变（项目记录 6.28）。
      if (Math.abs(thetaDeg) > 80) {
        var cs = chiefContinue();
        if (cs && storeJac(cs[0], cs[1])) ref = cs;
        else if (cs || Math.abs(thetaDeg) > 80) {
          // 延拓断了：从扫描到的所有过零点里取离延拓预测最近的那个，而不是第一个
          var sp = seedChief(cs ? cs[1] : null); if (sp) ref = newton(sp[0], sp[1], null, 0, 0, true);
        }
      }
      if (!ref) ref = newton(0, 0, null, 0, 0, true);
      if (!ref) { var sd = seedChief(); if (sd) ref = newton(sd[0], sd[1], null, 0, 0, true); }
      if (ref) { C.ex = ref[0]; C.ey = ref[1]; C.ok = true; }
    }
    var x0, y0, J = null;
    if (C.ok && C.det) {
      J = C;
      x0 = C.ex + (C.e * tx - C.b * ty) / C.det;
      y0 = C.ey + (C.a * ty - C.c * tx) / C.det;
    } else { x0 = tx / m; y0 = ty / m; }

    var sol = newton(x0, y0, J, tx, ty, false);
    if (!sol && J) sol = newton(tx / m, ty / m, null, tx, ty, false);   // 参考起点不好使，冷启动重来
    return sol ? { ex: sol[0], ey: sol[1] } : null;

    /* 超大视场主光线的延拓：从轴上（θ = 0，主光线就在入瞳中心）出发，80° 以内每 2° 一步、之后每 1° 一步，
       最后一步正好落在目标角；每步的种子按前两步线性外推。
       不从 80° 冷启动：鱼眼的入瞳随视场剧烈移动，80° 就可能已经有多支解（尼康 6mm F2.8 在 80° 冷启动落到 ey = 100）。
       返回目标角上的解，延拓中途断了返回 null（thCur 都会还原）。 */
    function chiefContinue() {
      var sg = thetaDeg < 0 ? -1 : 1, tEnd = Math.abs(thetaDeg), p = [0, 0], q = null, tp = 0, t, tq;
      while (p && tp < tEnd) {
        t = Math.min(tEnd, tp + (tp < 80 ? 2 : 1));
        var gx = p[0], gy = p[1];
        var wideP = Math.cos(tp * Math.PI / 180) < WIDE_COS, wideT = Math.cos(t * Math.PI / 180) < WIDE_COS;
        if (wideT && !wideP) {
          // 跨过 80°：startRay 的 (ex, ey) 从「z = zEP 平面」换成「垂直于主光线的平面」，两者差 cosθ。
          // 种子要换算过去，跨界这一步也不外推（前两步在另一套坐标里）
          gy = p[1] * Math.cos(tp * Math.PI / 180); q = null;
        } else if (q) { gx += (p[0] - q[0]) * (t - tp) / (tp - tq); gy += (p[1] - q[1]) * (t - tp) / (tp - tq); }
        thCur = sg * t;
        var n2 = newton(gx, gy, null, 0, 0, false) || newton(p[0], p[1], null, 0, 0, false);
        q = p; tq = tp; p = n2; tp = t;
      }
      thCur = thetaDeg;
      return p;
    }
    /* 在已知的主光线解上补一份雅可比（别的瞳点拿它当参考）。 */
    function storeJac(X, Y) {
      var r = hit(X, Y), rx = hit(X + d, Y), ry = hit(X, Y + d);
      if (!r || !rx || !ry) return false;
      var a = (rx[0] - r[0]) / d, b = (ry[0] - r[0]) / d, c = (rx[1] - r[1]) / d, e = (ry[1] - r[1]) / d, det = a * e - b * c;
      if (Math.abs(det) < 1e-14) return false;
      C.a = a; C.b = b; C.c = c; C.e = e; C.det = det;
      return true;
    }

    /* 从入瞳中心起步追不通（鱼眼 65° 以外：入瞳随视场往前跑得很远，近轴那一点的光线根本进不了镜头），
       就沿子午方向扫一遍起点，找光阑面落点跨过 0 的那一段线性插值出种子，再交给牛顿。
       只在冷启动失败时才走，已有镜头不经过这里；结果仍只依赖 (θ, λ)。 */
    // pref 给了（超大视场延拓的预测值）就在所有过零点里取离它最近的；没给照旧取扫描到的第一个
    function seedChief(pref) {
      var S = 3 * Math.max(sys.span || 0, sys.epd), N = 600, prev = null, best = null, i, near = null;
      var usePref = pref !== null && pref !== undefined && isFinite(pref);
      for (i = 0; i <= N; i++) {
        var ey = -S + 2 * S * i / N, r = hit(0, ey);
        if (!r) { prev = null; continue; }
        if (!best || Math.abs(r[1]) < Math.abs(best[1])) best = [ey, r[1]];
        if (prev && (prev[1] <= 0) !== (r[1] <= 0)) {
          var z0 = prev[0] + (ey - prev[0]) * prev[1] / (prev[1] - r[1]);
          if (!usePref) return [0, z0];
          if (near === null || Math.abs(z0 - pref) < Math.abs(near - pref)) near = z0;
        }
        prev = [ey, r[1]];
      }
      if (near !== null) return [0, near];
      return best ? [0, best[0]] : null;
    }

    /* J 非空时前 4 步沿用这个固定雅可比（每步 1 条追迹），之后每步重算（每步 3 条）。
       storeJ 只有解参考光线时才为真 —— 缓存里必须始终是「主光线那一份」，
       让它跟着最近一条光线走，就等于把调用顺序写进了结果里。 */
    function newton(x0b, y0b, Jf, TX, TY, storeJ) {
      var X = x0b, Y = y0b, r, gx, gy, k, a, b, c, e, det, nFix = Jf ? 4 : 0;
      for (k = 0; k < 14; k++) {
        r = hit(X, Y); if (!r) return null;
        gx = r[0] - TX; gy = r[1] - TY;
        if (gx * gx + gy * gy < TOL) return [X, Y];
        if (k < nFix) { a = Jf.a; b = Jf.b; c = Jf.c; e = Jf.e; det = Jf.det; }
        else {
          var rx = hit(X + d, Y), ry = hit(X, Y + d); if (!rx || !ry) return null;
          a = (rx[0] - r[0]) / d; b = (ry[0] - r[0]) / d; c = (rx[1] - r[1]) / d; e = (ry[1] - r[1]) / d;
          det = a * e - b * c; if (Math.abs(det) < 1e-14) return null;
          if (storeJ) { C.a = a; C.b = b; C.c = c; C.e = e; C.det = det; }
        }
        var dx = (-gx * e + b * gy) / det, dy = (-a * gy + c * gx) / det;
        X += dx; Y += dy;
        // 步长已经压到机器精度，再迭代也不动了：按上一步的残差判收敛
        if (dx * dx + dy * dy < 1e-16) return (gx * gx + gy * gy < TOLA) ? [X, Y] : null;
      }
      return null;
    }
  }

  function launch(sys, thetaDeg, px, py, lambda, collect, ignoreAp) {
    var st = startRay(sys, thetaDeg, px, py), P = st.P, D = st.D;
    var r = traceRay(sys, P, D, lambda, collect, undefined, ignoreAp);
    // D0 = 进第 1 面之前的单位方向（startRay 给的）。画 Layout 的入射段要沿它往回退，不能拿「首面交点 − 起算点」反推：
    // 起算点可能落在交点后面（首面是很深的凹面、边缘矢高比起算平面还靠前），反推出来的方向就反了
    if (!r.ok) { r.D0 = D; return r; }
    if (Math.abs(r.D[2]) < 1e-12) return { ok: false, pts: r.pts, D0: D };
    var t = (sys.zImg - r.P[2]) / r.D[2];
    var ix = r.P[0] + t * r.D[0], iy = r.P[1] + t * r.D[1];
    if (collect) r.pts.push([ix, iy, sys.zImg]);
    return {
      ok: true, x: ix, y: iy, pts: r.pts, P: r.P, D: r.D, D0: D,
      // 无限远物：各光线起点在同一 z 平面上，要折算到垂直入射方向的参考面（去掉倾斜项）；
      // 有限物距：所有光线同出一点，只差一个活塞项，不用修正；超大视场的起点本来就在垂直面上，也不用
      opl: r.opl + (st.opl0 || 0) + (st.pt || st.perp ? 0 : (D[0] * P[0] + D[1] * P[1]))
    };
  }

  /* 一条光线追到像面（逐条），可同时带 apChk。= launch(sys, th, ex, ey, lam, false, ignoreAp) 的落点 / 末面交点 / 方向 / 光程，
     另加 apMax / apIdx；追不通返回 null。成批追迹交回逐条时用它，Spot 的 spotRay 也是这一套算式。 */
  function launchAp(sys, th, ex, ey, lam, ignoreAp, ap) {
    var st = startRay(sys, th, ex, ey), r = traceRay(sys, st.P, st.D, lam, false, undefined, ignoreAp, ap);
    if (!r.ok || Math.abs(r.D[2]) < 1e-12) return null;
    var t = (sys.zImg - r.P[2]) / r.D[2], P = st.P, D = st.D;
    return { x: r.P[0] + t * r.D[0], y: r.P[1] + t * r.D[1], P: r.P, D: r.D, apMax: r.apMax, apIdx: r.apIdx,
             opl: r.opl + (st.opl0 || 0) + (st.pt || st.perp ? 0 : (D[0] * P[0] + D[1] * P[1])) };
  }

  /* ================= 成批追迹（12-13，作者要求提速）=================
     来源：docs/fast_ray_trace_handoff.md（zoomcam 的 tools/fasttrace.js）。逐条追迹一条光线从头追到尾，每一面的除法 / 开方排成一条依赖链；
     成批倒过来「外层按面、内层按光线」：同一面上各条光线互不相关，CPU 能把它们叠起来算，面参数只取一次，热路径上不分配对象。
     每条光线的算术和逐条版（traceRay / leanStep）逐字相同，所以结果逐位相同。逐条版在某一面会「退回原写法」的光线（leanStep 返回 2、
     非球面要扫描兜底…）整条交给逐条版重追 —— 逐条版就是定义，结果自然一样。
     不走成批的：有衍射面的系统；视场 > 80°、有限物距且入瞳在物面之前（startRay 的特殊分支）的那个视场。
     OPT._batch(false) 关掉成批（核对用，tools/batchcheck.js）：各接口退回逐条调用，结果必须逐位相同。 */
  var BATCH = true, BLK = 4096;
  var bCap = 0, bPX, bPY, bPZ, bDX, bDY, bDZ, bOPL, bST, bLI, bAPM, bAPI, bSX, bSY, bRF;
  function bNeed(n) {
    if (n <= bCap) return;
    bCap = Math.max(1024, n + (n >> 1));
    bPX = new Float64Array(bCap); bPY = new Float64Array(bCap); bPZ = new Float64Array(bCap);
    bDX = new Float64Array(bCap); bDY = new Float64Array(bCap); bDZ = new Float64Array(bCap);
    bOPL = new Float64Array(bCap); bST = new Int32Array(bCap); bLI = new Int32Array(bCap);
    bAPM = new Float64Array(bCap); bAPI = new Int32Array(bCap); bSX = new Float64Array(bCap); bSY = new Float64Array(bCap);
    bRF = new Array(bCap);
  }
  var bWNP = new Float64Array(16), bWMU = new Float64Array(16), bWM2 = new Float64Array(16);

  /* 面表：每次成批调用现建一份（几十个面，微秒级），不缓存 —— 有的调用方会改了面再拿同一个 sys 重算 */
  function bTable(sys, lams) {
    var S = sys.surfaces, ns = S.length, nl = lams.length, i, l, m, tot = 0, tot2 = 0;
    for (i = 0; i < ns; i++) { tot += S[i].asph.length; tot2 += S[i].aspo ? S[i].aspo.length : 0; }
    var T = { ns: ns, nl: nl, lams: lams.slice(), bad: false,
      C: new Float64Array(ns), K: new Float64Array(ns), SD: new Float64Array(ns), ZV: new Float64Array(ns),
      MD: new Int32Array(ns), NA: new Int32Array(ns), NO: new Int32Array(ns), OA: new Int32Array(ns), OO: new Int32Array(ns),
      AS: new Float64Array(tot), BS: new Float64Array(tot), AO: new Float64Array(tot2), NT: new Float64Array(nl * ns) };
    var oa = 0, oo = 0;
    for (i = 0; i < ns; i++) {
      var s = S[i], A = s.asph, O = s.aspo;
      if (s.doe) { T.bad = true; break; }
      T.C[i] = s.R ? 1 / s.R : 0; T.K[i] = s.k; T.SD[i] = (s.sd === null || s.sd === undefined) ? NaN : s.sd; T.ZV[i] = sys.zVertex[i];
      T.MD[i] = leanMode(s); T.NA[i] = A.length; T.OA[i] = oa; T.NO[i] = O ? O.length : 0; T.OO[i] = oo;
      for (m = 0; m < A.length; m++) { T.AS[oa + m] = A[m]; T.BS[oa + m] = (2 * m + 4) * A[m]; }
      for (m = 0; m < T.NO[i]; m++) T.AO[oo + m] = O[m];
      oa += A.length; oo += T.NO[i];
      for (l = 0; l < nl; l++) T.NT[l * ns + i] = nOf(s, lams[l]);
    }
    if (bWNP.length < nl) { bWNP = new Float64Array(nl); bWMU = new Float64Array(nl); bWM2 = new Float64Array(nl); }
    return T;
  }

  /* 第 j0…j1−1 条光线（工作区里）从当前状态追过前 nEnd 个面。bST：0 = 通，1 = 追不通 / 挡住，2 = 交回逐条版。
     AP（可空）= 逐面的「真实通光」半径，同 traceRay 的 apChk，记进 bAPM / bAPI。
     算式：精简公式那几面逐字照 leanStep，原写法那一面（带奇次项的非球面）逐字照 traceRay / intersect / dsagdr / sagSlope */
  function bTrace(T, j0, j1, nEnd, ignoreAp, AP) {
    var ns = T.ns, nl = T.nl, C = T.C, K = T.K, SD = T.SD, ZV = T.ZV, MD = T.MD, NA = T.NA, NO = T.NO, OA = T.OA, OO = T.OO;
    var AS = T.AS, BS = T.BS, AO = T.AO, NT = T.NT;
    var i, j, l, li, mu, vx, vy, vz, tp, lx, ly, x, y, z, s2, r2, t, q;
    for (i = 0; i < nEnd; i++) {
      var c = C[i], k = K[i], zv = ZV[i], sd = SD[i], md = MD[i], chk = !ignoreAp && sd === sd;
      var sdl = sd * 1.0000001, sdl2 = chk ? sdl * sdl : Number.MAX_VALUE, ac = AP ? AP[i] : 0;
      for (l = 0; l < nl; l++) { var np = i ? NT[l * ns + i - 1] : 1, mm = np / NT[l * ns + i]; bWNP[l] = np; bWMU[l] = mm; bWM2[l] = mm * mm; }
      if (md === 1) {                                          // 平面
        for (j = j0; j < j1; j++) {
          if (bST[j] !== 0) continue;
          li = bLI[j]; mu = bWMU[li]; vx = bDX[j]; vy = bDY[j]; vz = bDZ[j];
          tp = -(bPZ[j] - zv) / vz; x = bPX[j] + tp * vx; y = bPY[j] + tp * vy;
          s2 = 1 - bWM2[li] * (1 - vz * vz);
          if (!(vz >= 1e-9)) { bST[j] = 2; continue; }
          r2 = x * x + y * y;
          if (!(s2 >= 0) || r2 > sdl2) { bST[j] = 1; continue; }
          if (ac) { q = Math.sqrt(r2) / ac; if (q > bAPM[j]) { bAPM[j] = q; bAPI[j] = i; } }
          bOPL[j] += bWNP[li] * tp; bPX[j] = x; bPY[j] = y; bPZ[j] = zv;
          bDX[j] = mu * vx; bDY[j] = mu * vy; bDZ[j] = Math.sqrt(s2);
        }
      } else if (md === 2) {                                   // 球面
        for (j = j0; j < j1; j++) {
          if (bST[j] !== 0) continue;
          li = bLI[j]; mu = bWMU[li]; vx = bDX[j]; vy = bDY[j]; vz = bDZ[j];
          tp = -(bPZ[j] - zv) / vz; lx = bPX[j] + tp * vx; ly = bPY[j] + tp * vy;
          var h = c * (lx * lx + ly * ly), g = c * (lx * vx + ly * vy) - vz, dl = g * g - c * h;
          var xi = Math.sqrt(dl);
          t = h / (xi - g);
          x = lx + t * vx; y = ly + t * vy; z = t * vz;
          var nz = 1 - c * z;
          s2 = 1 - bWM2[li] * (1 - dl);
          if (!(vz >= WIDE_COS) || !(g < 0) || !(nz > 0)) { bST[j] = 2; continue; }
          r2 = x * x + y * y;
          if (!(dl >= 0) || !(s2 >= 0) || r2 > sdl2) { bST[j] = 1; continue; }
          if (ac) { q = Math.sqrt(r2) / ac; if (q > bAPM[j]) { bAPM[j] = q; bAPI[j] = i; } }
          var f = Math.sqrt(s2) - mu * xi, fc = f * c;
          bOPL[j] += bWNP[li] * (tp + t); bPX[j] = x; bPY[j] = y; bPZ[j] = z + zv;
          bDX[j] = mu * vx - fc * x; bDY[j] = mu * vy - fc * y; bDZ[j] = mu * vz + f * nz;
        }
      } else if (md === 3) {                                   // 偶次非球面 / 圆锥面
        var k1 = 1 + k, k1c2 = k1 * c * c, na = NA[i], oa = OA[i];
        for (j = j0; j < j1; j++) {
          if (bST[j] !== 0) continue;
          li = bLI[j]; mu = bWMU[li]; vx = bDX[j]; vy = bDY[j]; vz = bDZ[j];
          tp = -(bPZ[j] - zv) / vz; lx = bPX[j] + tp * vx; ly = bPY[j] + tp * vy;
          var h3 = c * (lx * lx + ly * ly), g3 = c * (lx * vx + ly * vy) - vz, dl3 = g3 * g3 - c * (vx * vx + vy * vy + k1 * vz * vz) * h3;
          var e, f3;
          t = h3 / (Math.sqrt(dl3) - g3);
          for (var it = 0; ; it++) {
            x = lx + t * vx; y = ly + t * vy; z = t * vz; r2 = x * x + y * y;
            var ps = 0, pe = 0;
            if (na) {
              ps = AS[oa + na - 1]; pe = BS[oa + na - 1];
              for (var m = na - 2; m >= 0; m--) { ps = ps * r2 + AS[oa + m]; pe = pe * r2 + BS[oa + m]; }
            }
            var sq = Math.sqrt(1 - k1c2 * r2), inv = 1 / (sq * (1 + sq));
            e = c * ((1 + sq) * inv) + r2 * pe; f3 = z - (c * r2 * (sq * inv) + r2 * r2 * ps);
            if (Math.abs(f3) < 1e-11 || it === NIT_A) break;
            t -= f3 / (vz - e * (x * vx + y * vy));
          }
          if (!(vz >= WIDE_COS) || !(g3 < 0) || !(dl3 >= 0) || !(Math.abs(f3) < 1e-11)) { bST[j] = 2; continue; }
          var ninv = 1 / Math.sqrt(e * e * r2 + 1), nx = -(e * x * ninv), ny = -(e * y * ninv);
          var ci = vx * nx + vy * ny + vz * ninv;
          s2 = 1 - bWM2[li] * (1 - ci * ci);
          if (!(s2 >= 0) || r2 > sdl2) { bST[j] = 1; continue; }
          if (ac) { q = Math.sqrt(r2) / ac; if (q > bAPM[j]) { bAPM[j] = q; bAPI[j] = i; } }
          var ff = Math.sqrt(s2) - mu * ci;
          bOPL[j] += bWNP[li] * (tp + t); bPX[j] = x; bPY[j] = y; bPZ[j] = z + zv;
          bDX[j] = mu * vx + ff * nx; bDY[j] = mu * vy + ff * ny; bDZ[j] = mu * vz + ff * ninv;
        }
      } else {                                                 // 原写法（带奇次项的非球面）：逐字照 traceRay 的后半段
        var na0 = NA[i], no0 = NO[i], oa0 = OA[i], oo0 = OO[i], hi0 = na0 !== 0 || no0 !== 0;
        for (j = j0; j < j1; j++) {
          if (bST[j] !== 0) continue;
          var Dx = bDX[j], Dy = bDY[j], Dz = bDZ[j];
          var px = bPX[j], py = bPY[j], lz = bPZ[j] - zv, tPre = 0;
          if (lz !== 0 && Math.abs(Dz) >= 1e-9) { tPre = -lz / Dz; px += tPre * Dx; py += tPre * Dy; lz = 0; }
          t = NaN;
          if (c === 0) { if (Math.abs(Dz) >= 1e-14) t = -lz / Dz; }
          else {
            var qA = c * (Dx * Dx + Dy * Dy + (1 + k) * Dz * Dz);
            var qB = 2 * (c * (px * Dx + py * Dy + (1 + k) * lz * Dz) - Dz);
            var qC = c * (px * px + py * py + (1 + k) * lz * lz) - 2 * lz;
            if (Math.abs(qA) < 1e-14) { if (Math.abs(qB) >= 1e-16) t = -qC / qB; }
            else {
              var disc = qB * qB - 4 * qA * qC;
              if (disc >= 0) {
                var sqd = Math.sqrt(disc), qq = -0.5 * (qB + (qB >= 0 ? sqd : -sqd));
                var t1 = qq / qA, t2 = (Math.abs(qq) < 1e-300) ? t1 : qC / qq;
                t = Math.abs(t1) < Math.abs(t2) ? t1 : t2;
                if (t1 !== t2 && Dz < WIDE_COS) {
                  var t0 = -tPre, tlo = Math.min(t1, t2), thi = Math.max(t1, t2), eps = 1e-9 * (1 + Math.abs(t0));
                  if (tlo > t0 + eps && t !== tlo && 1 - (1 + k) * c * (lz + tlo * Dz) > 0 && 1 - (1 + k) * c * (lz + thi * Dz) > 0) t = tlo;
                }
              }
            }
          }
          if (hi0) {                                           // 从圆锥解出发牛顿精修（同 intersect）；没有圆锥解 / 不收敛 → 交回逐条版
            if (!isFinite(t)) { bST[j] = 2; continue; }
            var ok = false;
            for (var it0 = 0; it0 < 40; it0++) {
              var xa = px + t * Dx, ya = py + t * Dy, za = lz + t * Dz, ra2 = xa * xa + ya * ya, ra = Math.sqrt(ra2);
              var sg = 0, sl = 0, okS = true;
              if (c !== 0) { var qs = 1 - (1 + k) * c * c * ra2; if (qs < 0) okS = false; else { var sqs = Math.sqrt(qs); sg = c * ra2 / (1 + sqs); sl = sqs > 0 ? c * ra / sqs : NaN; } }
              if (!okS) break;
              if (na0) { var p3 = ra2 * ra, p4 = ra2 * ra2; for (var m0 = 0; m0 < na0; m0++) { var a0 = AS[oa0 + m0]; if (a0) { sg += a0 * p4; sl += (4 + 2 * m0) * a0 * p3; } p3 *= ra2; p4 *= ra2; } }
              if (no0) { var q0 = 1, q1 = ra; for (var m1 = 0; m1 < no0; m1++) { var o1 = AO[oo0 + m1]; if (o1) { sg += o1 * q1; sl += (m1 + 1) * o1 * q0; } q0 *= ra; q1 *= ra; } }
              if (!isFinite(sg)) break;
              var fa = za - sg;
              if (Math.abs(fa) < 1e-11) { ok = true; break; }
              var dsa = ra > 1e-12 ? sl : 0;
              if (!isFinite(dsa)) break;
              var drdt = ra > 1e-12 ? (xa * Dx + ya * Dy) / ra : 0, fp = Dz - dsa * drdt;
              if (Math.abs(fp) < 1e-14) break;
              t -= fa / fp;
              if (!isFinite(t)) break;
            }
            if (!ok) { bST[j] = 2; continue; }
          }
          if (!isFinite(t)) { bST[j] = 1; continue; }
          x = px + t * Dx; y = py + t * Dy; z = lz + t * Dz; r2 = x * x + y * y;
          var r = Math.sqrt(r2);
          if (chk && r > sd * 1.0000001) { bST[j] = 1; continue; }
          if (ac) { q = r / ac; if (q > bAPM[j]) { bAPM[j] = q; bAPI[j] = i; } }
          li = bLI[j];
          var nPrev = i ? NT[li * ns + i - 1] : 1;
          bOPL[j] += nPrev * (tPre + t);
          bPX[j] = x; bPY[j] = y; bPZ[j] = z + zv;
          var ds = 0;
          if (r > 1e-12) {
            if (hi0) {                                         // 同 dsagdr（注意它用 r·r，不是 x² + y²）
              var rr = r * r;
              if (c !== 0) { var qd = 1 - (1 + k) * c * c * rr; ds = qd <= 0 ? NaN : c * r / Math.sqrt(qd); }
              if (ds === ds) {
                if (na0) { var pp = rr * r; for (var m2 = 0; m2 < na0; m2++) { var a2 = AS[oa0 + m2]; if (a2) ds += (4 + 2 * m2) * a2 * pp; pp *= rr; } }
                if (no0) { var qo = 1; for (var m3 = 0; m3 < no0; m3++) { var o3 = AO[oo0 + m3]; if (o3) ds += (m3 + 1) * o3 * qo; qo *= r; } }
              }
            } else if (c !== 0) { var rr2 = r * r, qd2 = 1 - (1 + k) * c * c * rr2; ds = qd2 <= 0 ? NaN : c * r / Math.sqrt(qd2); }
          }
          if (!isFinite(ds)) { bST[j] = 1; continue; }
          var nxo = r > 1e-12 ? -ds * x / r : 0, nyo = r > 1e-12 ? -ds * y / r : 0, nzo = 1;
          var nlo = Math.sqrt(nxo * nxo + nyo * nyo + 1); nxo /= nlo; nyo /= nlo; nzo /= nlo;
          var nNext = NT[li * ns + i], muo = nPrev / nNext;
          var cio = Dx * nxo + Dy * nyo + Dz * nzo, s2o = 1 - muo * muo * (1 - cio * cio);
          if (s2o < 0) { bST[j] = 1; continue; }
          var cto = Math.sqrt(s2o), fo = cto - muo * cio;
          bDX[j] = muo * Dx + fo * nxo; bDY[j] = muo * Dy + fo * nyo; bDZ[j] = muo * Dz + fo * nzo;
        }
      }
    }
  }

  /* 绑定一个系统和一组波长（µm，和传给逐条版的是同一个数）。返回：
       launch(th, n, EX, EY, LI, ignoreAp, AP, O)  = n 次 launchAp(sys, th, EX[j], EY[j], lams[LI[j]], ignoreAp, AP)，O = batchOut(n)
       pupil(th, lam, n, UA, UB, EX, EY, OKP)      = n 次 pupilXY(sys, th, UA[j], UB[j], lam)；OKP[j] = 0 即逐条版返回 null
       setVig(opt)                                 = setVig(sys, opt) */
  function batchOut(n) {
    var f = function () { return new Float64Array(n); };
    return { n: n, OK: new Uint8Array(n), X: f(), Y: f(), PX: f(), PY: f(), PZ: f(), DX: f(), DY: f(), DZ: f(), OPL: f(), APM: f(), API: new Int32Array(n) };
  }
  function batchBind(sys, lams) {
    var T = bTable(sys, lams), ns = T.ns;
    var finite = sys.zObj !== null && sys.zObj !== undefined, dzO = finite ? sys.zEP - sys.zObj : 0;
    function lamIdx(lam) { for (var j = 0; j < T.lams.length; j++) if (T.lams[j] === lam) return j; return -1; }
    /* 这个视场能不能走成批起点（startRay 的两个常规分支） */
    function fieldOk(th) {
      if (!BATCH || T.bad) return false;
      var t = th * Math.PI / 180;
      return finite ? (dzO > 0 && !(Math.cos(t) < WIDE_COS)) : !(Math.cos(t) < WIDE_COS);
    }
    /* 一个视场的起点常数（同 startRay）：有限物距 aux = 物高；无限远 s1 / c2 = sin / cos，aux = (zEP − zStart) / cos */
    function fieldC(th) {
      var t = th * Math.PI / 180, F = { th: th, s1: 0, c2: 0, aux: 0 };
      if (finite) F.aux = -Math.tan(t) * dzO;
      else { F.s1 = Math.sin(t); F.c2 = Math.cos(t); F.aux = (sys.zEP - sys.zStart) / F.c2; }
      return F;
    }
    /* 起点写进工作区第 j0…j0+n−1 条：第 j 条取 (EX[eo+j], EY[eo+j])，视场 FA 或 bRF[j0+j]（FA 为空时） */
    function start(FA, j0, n, EX, EY, eo) {
      var j, q, F = FA;
      if (finite) {
        var zO = sys.zObj;
        for (j = 0; j < n; j++) {
          q = j0 + j; if (!FA) F = bRF[q];
          var hO = F.aux, dx = EX[eo + j], dy = EY[eo + j] - hO, L2 = Math.sqrt(dx * dx + dy * dy + dzO * dzO);
          bPX[q] = 0; bPY[q] = hO; bPZ[q] = zO; bDX[q] = dx / L2; bDY[q] = dy / L2; bDZ[q] = dzO / L2;
          bOPL[q] = 0; bST[q] = 0; bAPM[q] = 0; bAPI[q] = -1;
        }
      } else {
        var zs = sys.zStart;
        for (j = 0; j < n; j++) {
          q = j0 + j; if (!FA) F = bRF[q];
          var L = F.aux;
          bPX[q] = EX[eo + j] - 0 * L; bPY[q] = EY[eo + j] - F.s1 * L; bPZ[q] = zs; bDX[q] = 0; bDY[q] = F.s1; bDZ[q] = F.c2;
          bOPL[q] = 0; bST[q] = 0; bAPM[q] = 0; bAPI[q] = -1;
        }
      }
    }

    function launch(th, n, EX, EY, LI, ignoreAp, AP, O) {
      var j, apL = AP || null;
      var one = function (j) {
        var r = launchAp(sys, th, EX[j], EY[j], T.lams[LI[j]], ignoreAp, apL);
        if (!r) { O.OK[j] = 0; return; }
        O.OK[j] = 1; O.X[j] = r.x; O.Y[j] = r.y; O.PX[j] = r.P[0]; O.PY[j] = r.P[1]; O.PZ[j] = r.P[2];
        O.DX[j] = r.D[0]; O.DY[j] = r.D[1]; O.DZ[j] = r.D[2]; O.OPL[j] = r.opl; O.APM[j] = r.apMax; O.API[j] = r.apIdx;
      };
      if (!fieldOk(th)) { for (j = 0; j < n; j++) one(j); return; }
      var F = fieldC(th), zI = sys.zImg, AP2 = null;
      if (apL) { AP2 = new Float64Array(ns); for (j = 0; j < ns; j++) AP2[j] = apL[j] || 0; }
      for (var b0 = 0; b0 < n; b0 += BLK) {
        var m = Math.min(BLK, n - b0);
        bNeed(m);
        start(F, 0, m, EX, EY, b0);
        for (j = 0; j < m; j++) { bLI[j] = LI[b0 + j]; bSX[j] = bPX[j]; bSY[j] = bPY[j]; }
        bTrace(T, 0, m, ns, ignoreAp, AP2);
        for (j = 0; j < m; j++) {
          var o = b0 + j;
          if (bST[j] === 2) { one(o); continue; }
          if (bST[j] !== 0 || Math.abs(bDZ[j]) < 1e-12) { O.OK[o] = 0; continue; }
          var tt = (zI - bPZ[j]) / bDZ[j];
          O.OK[o] = 1; O.X[o] = bPX[j] + tt * bDX[j]; O.Y[o] = bPY[j] + tt * bDY[j];
          O.PX[o] = bPX[j]; O.PY[o] = bPY[j]; O.PZ[o] = bPZ[j]; O.DX[o] = bDX[j]; O.DY[o] = bDY[j]; O.DZ[o] = bDZ[j];
          O.OPL[o] = bOPL[j] + 0 + (finite ? 0 : (0 * bSX[j] + F.s1 * bSY[j]));
          O.APM[o] = bAPM[j]; O.API[o] = bAPI[j];
        }
      }
    }

    /* ---- 瞄准 ---- */
    var aCap = 0, AX, AY, GX, GY, IDX, FDP, HX, HY, HL;
    function aNeed(n) {
      if (n <= aCap) return;
      aCap = Math.max(256, n + (n >> 1));
      AX = new Float64Array(aCap); AY = new Float64Array(aCap); GX = new Float64Array(aCap); GY = new Float64Array(aCap);
      IDX = new Int32Array(aCap); FDP = new Int32Array(aCap);
      HX = new Float64Array(3 * aCap); HY = new Float64Array(3 * aCap); HL = new Array(3 * aCap);
    }
    var scl = Math.max(1, sys.sdStop || sys.epd / 2), dA = 1e-3 * Math.max(1, sys.epd / 2);
    var TOL = 1e-12 * scl * scl, TOLA = 1e-8 * scl * scl, nStop = sys.stopIdx + 1, sdS = sys.sdStop * 0.9995;
    var mP = Math.abs(sys.pupilMag) > 1e-9 ? sys.pupilMag : 1;
    /* 一个 (视场, 波长) 的参考解：W.C = 逐条版 aim 的那一格缓存（aimRef），W.F = 起点常数，W.li = 波长下标（这次绑定的表里） */
    var FC = {}, WR = {};
    function refOf(th, lam) {
      var key = th + '|' + lam, W = WR[key];
      if (!W) W = WR[key] = { th: th, lam: lam, C: null, F: FC[th] || (FC[th] = fieldC(th)), li: lamIdx(lam), pend: null };
      W.C = aimRef(sys, th, lam);                              // 每次现取：逐条版攒满 512 格会清空重来
      return W;
    }
    /* 参考主光线：同 aim 里的 newton(0, 0, null, 0, 0, true) —— 入瞳中心冷启动、每步差分雅可比（3 条追到光阑），存下最后一次的雅可比；
       第 0 步就命中的（轴上）不存。各 (视场, 波长) 并排迭代，每步一次成批追迹。成批解不出来的（追不通、不收敛、视场 > 80°、
       波长不在表里）交给逐条版 aim：它会照自己的流程（冷启动 → 扫描种子 / 延拓）从头解。只有解出来才写进缓存，所以缓存里的永远和逐条版一样。 */
    function prepRefs(ths, lamList) {
      if (!sys.aiming) return;
      var act = [], todo = [], i, k, q;
      for (i = 0; i < lamList.length; i++) for (k = 0; k < ths.length; k++) {
        var W0 = refOf(ths[k], lamList[i]);
        if (W0.C.tried || W0.pend) continue;
        if (W0.li < 0 || !fieldOk(W0.th)) { aim(sys, W0.th, 0, 0, W0.lam); continue; }
        W0.pend = { X: 0, Y: 0, fail: false, ok: false, ex: 0, ey: 0, a: 0, b: 0, c: 0, e: 0, det: undefined };
        act.push(W0); todo.push(W0);
      }
      for (k = 0; k < 14 && act.length; k++) {
        var na = act.length, m = 3 * na;
        bNeed(m); aNeed(m);
        for (q = 0; q < na; q++) {
          var R = act[q], W = R.pend;
          HX[q] = W.X; HY[q] = W.Y; HX[na + q] = W.X + dA; HY[na + q] = W.Y; HX[2 * na + q] = W.X; HY[2 * na + q] = W.Y + dA;
          bRF[q] = bRF[na + q] = bRF[2 * na + q] = R.F; bLI[q] = bLI[na + q] = bLI[2 * na + q] = R.li;
        }
        start(null, 0, m, HX, HY, 0);
        bTrace(T, 0, m, nStop, true, null);
        var nx = [];
        for (q = 0; q < na; q++) {
          var Rq = act[q], Wq = Rq.pend;
          if (bST[q] !== 0) { Wq.fail = true; continue; }
          var r0 = bPX[q], r1 = bPY[q], gx = r0 - 0, gy = r1 - 0;
          if (gx * gx + gy * gy < TOL) { Wq.ex = Wq.X; Wq.ey = Wq.Y; Wq.ok = true; continue; }
          if (bST[na + q] !== 0 || bST[2 * na + q] !== 0) { Wq.fail = true; continue; }
          var a = (bPX[na + q] - r0) / dA, b = (bPX[2 * na + q] - r0) / dA, c = (bPY[na + q] - r1) / dA, e = (bPY[2 * na + q] - r1) / dA, det = a * e - b * c;
          if (Math.abs(det) < 1e-14) { Wq.fail = true; continue; }
          Wq.a = a; Wq.b = b; Wq.c = c; Wq.e = e; Wq.det = det;
          var dx = (-gx * e + b * gy) / det, dy = (-a * gy + c * gx) / det;
          Wq.X += dx; Wq.Y += dy;
          if (dx * dx + dy * dy < 1e-16) { if (gx * gx + gy * gy < TOLA) { Wq.ex = Wq.X; Wq.ey = Wq.Y; Wq.ok = true; } else Wq.fail = true; continue; }
          nx.push(Rq);
        }
        act = nx;
      }
      for (q = 0; q < todo.length; q++) {
        var Wo = todo[q], Wt = Wo.pend, Cq = aimRef(sys, Wo.th, Wo.lam);
        Wo.pend = null; Wo.C = Cq;
        if (Wt.ok) {
          Cq.tried = true; Cq.ok = true; Cq.ex = Wt.ex; Cq.ey = Wt.ey;
          if (Wt.det !== undefined) { Cq.a = Wt.a; Cq.b = Wt.b; Cq.c = Wt.c; Cq.e = Wt.e; Cq.det = Wt.det; }
        } else { aim(sys, Wo.th, 0, 0, Wo.lam); Wo.C = aimRef(sys, Wo.th, Wo.lam); }
      }
    }
    /* = n 次 pupilXY(sys, RF[j].th, UA[j], UB[j], λ)，RF[j] = 那条光线的参考解（refOf）。算法同 aim：从「参考解 + J⁻¹·目标偏移」出发，
       有参考雅可比的前 4 步沿用它（每步 1 条追到光阑），之后每步差分（3 条）；没有参考雅可比的（轴上）从 目标 / 瞳放大率 出发、每步差分。
       任何一步追不通 / 雅可比奇异 / 14 步没收敛 / 步长收敛了但没到目标，那条交回逐条版（它会再冷启动一次）。 */
    function pupilM(n, RF, UA, UB, EX, EY, OKP) {
      var j, q, k;
      if (!sys.aiming) { var rr = sys.epd / 2 * 0.9995; for (j = 0; j < n; j++) { EX[j] = UA[j] * rr; EY[j] = UB[j] * rr; OKP[j] = 1; } return; }
      var one = function (j) {
        var W = RF[j], p = pupilXY(sys, W.th, UA[j], UB[j], W.lam);
        if (p) { EX[j] = p.ex; EY[j] = p.ey; OKP[j] = 1; } else OKP[j] = 0;
      };
      aNeed(n);
      var na = 0;
      for (j = 0; j < n; j++) {
        var W = RF[j], R = W.C;
        if (!R.ok || W.li < 0 || !fieldOk(W.th)) { OKP[j] = 3; continue; }
        var tx = UA[j] * sdS, ty = UB[j] * sdS; GX[j] = tx; GY[j] = ty;
        if (R.det) { AX[j] = R.ex + (R.e * tx - R.b * ty) / R.det; AY[j] = R.ey + (R.a * ty - R.c * tx) / R.det; }
        else { AX[j] = tx / mP; AY[j] = ty / mP; }
        OKP[j] = 2; IDX[na++] = j;
      }
      for (k = 0; k < 14 && na > 0; k++) {
        var m = na;
        bNeed(3 * na);
        for (q = 0; q < na; q++) {
          j = IDX[q]; var Wj = RF[j];
          HX[q] = AX[j]; HY[q] = AY[j]; bRF[q] = Wj.F; bLI[q] = Wj.li;
          if (Wj.C.det && k < 4) FDP[q] = -1;
          else {
            FDP[q] = m;
            HX[m] = AX[j] + dA; HY[m] = AY[j]; bRF[m] = Wj.F; bLI[m] = Wj.li;
            HX[m + 1] = AX[j]; HY[m + 1] = AY[j] + dA; bRF[m + 1] = Wj.F; bLI[m + 1] = Wj.li;
            m += 2;
          }
        }
        start(null, 0, m, HX, HY, 0);
        bTrace(T, 0, m, nStop, true, null);
        var nn = 0;
        for (q = 0; q < na; q++) {
          j = IDX[q]; var Rk = RF[j].C;
          if (bST[q] !== 0) { OKP[j] = 3; continue; }
          var r0 = bPX[q], r1 = bPY[q], gx = r0 - GX[j], gy = r1 - GY[j];
          if (gx * gx + gy * gy < TOL) { OKP[j] = 1; continue; }
          var ja = Rk.a, jb = Rk.b, jc = Rk.c, je = Rk.e, jd = Rk.det, p = FDP[q];
          if (p >= 0) {
            if (bST[p] !== 0 || bST[p + 1] !== 0) { OKP[j] = 3; continue; }
            ja = (bPX[p] - r0) / dA; jb = (bPX[p + 1] - r0) / dA; jc = (bPY[p] - r1) / dA; je = (bPY[p + 1] - r1) / dA;
            jd = ja * je - jb * jc; if (Math.abs(jd) < 1e-14) { OKP[j] = 3; continue; }
          }
          var dx = (-gx * je + jb * gy) / jd, dy = (-ja * gy + jc * gx) / jd;
          AX[j] += dx; AY[j] += dy;
          if (dx * dx + dy * dy < 1e-16) { OKP[j] = (gx * gx + gy * gy < TOLA) ? 1 : 3; continue; }
          IDX[nn++] = j;
        }
        na = nn;
      }
      for (q = 0; q < na; q++) OKP[IDX[q]] = 3;
      for (j = 0; j < n; j++) { if (OKP[j] === 1) { EX[j] = AX[j]; EY[j] = AY[j]; } else one(j); }
    }
    function pupil(th, lam, n, UA, UB, EX, EY, OKP) {
      if (!sys.aiming) { pupilM(n, null, UA, UB, EX, EY, OKP); return; }
      var W = refOf(th, lam), RF = new Array(n);
      if (!W.C.tried) prepRefs([th], [lam]);
      for (var j = 0; j < n; j++) RF[j] = W;
      pupilM(n, RF, UA, UB, EX, EY, OKP);
    }

    /* ---- 渐晕求解（= setVig）----
       每个视场先子午（x = 0）、再在子午瞳中心那一行量弧矢；每条轴：试探点找一个通得过的种子，上下两条边缘各用带保护的假位法推到刚好通过 ——
       判据、迭代式、收敛条件逐字照 setVig。余量函数只跟 (视场, 瞳坐标) 有关、和先算哪条无关，所以各视场、各边缘并排走：
       每一轮把所有待算的点收成一批（一次成批瞄准 + 一次成批追迹）。 */
    var PROBE = [0, 0.2, -0.2, 0.45, -0.45, 0.7, -0.7, 0.9, -0.9], TOLAP = 1.0000001;
    function edgeNew(dir) { return { dir: dir, stage: 0, q: dir, a: 0, fa: 0, b: 0, fb: null, side: 0, k: 0, lim: -1, done: false, val: 0 }; }
    function edgeNext(E) {                                     // setVig 里 edge 的循环条件 + 下一个试探点
      if (!(E.k < 30 && Math.abs(E.b - E.a) > 1e-9)) { E.val = E.a; E.done = true; return; }
      var a = E.a, b = E.b, fa = E.fa, fb = E.fb, c;
      if (fb !== null && fb > 0 && fa < 0) {
        c = (a * fb - b * fa) / (fb - fa);
        var lo2 = Math.min(a, b), hi2 = Math.max(a, b), w = hi2 - lo2;
        if (!(c > lo2 + 0.01 * w && c < hi2 - 0.01 * w)) c = 0.5 * (a + b);
      } else c = 0.5 * (a + b);
      E.q = c;
    }
    function edgeFeed(E, mc, seed, seedM) {
      if (E.stage === 0) {                                     // 第一问：满瞳那一点
        if (mc !== null && mc.m <= 0) { E.val = E.dir; E.done = true; return; }
        E.a = seed; E.fa = seedM; E.b = E.dir; E.fb = (mc === null) ? null : mc.m;
        if (mc !== null && mc.lim >= 0) E.lim = mc.lim;
        E.side = 0; E.k = 0; E.stage = 1; edgeNext(E); return;
      }
      var c = E.q;
      if (mc === null || mc.m > 0) {
        E.b = c; E.fb = (mc === null) ? null : mc.m;
        if (mc !== null && mc.lim >= 0) E.lim = mc.lim;
        if (E.side === -1 && E.fa !== null) E.fa *= 0.5;
        E.side = -1;
      } else {
        E.a = c; E.fa = mc.m;
        if (E.side === 1 && E.fb !== null) E.fb *= 0.5;
        E.side = 1;
      }
      E.k++; edgeNext(E);
    }
    /* 一条轴的状态机（同 setVig 的 span）：req() 给出这一轮要算的瞳坐标 [ux, uy, …]，feed(结果) 吃回同样个数的 {m, lim} | null */
    function SpanTask(k, X, o0) { this.k = k; this.X = X; this.o0 = o0; this.pj = 0; this.seed = null; this.seedM = null; this.E = null; this.done = false; this.val = null; this.who = null; }
    SpanTask.prototype.req = function () {
      var o0 = this.o0, X = this.X, out = [];
      if (!this.E) { var u = PROBE[this.pj]; return X ? [u, o0] : [o0, u]; }
      this.who = [];
      for (var i = 0; i < 2; i++) if (!this.E[i].done) { if (X) out.push(this.E[i].q, o0); else out.push(o0, this.E[i].q); this.who.push(this.E[i]); }
      return out;
    };
    SpanTask.prototype.feed = function (res) {
      if (!this.E) {
        var mm = res[0];
        if (mm !== null && mm.m <= 0) { this.seed = PROBE[this.pj]; this.seedM = mm.m; this.E = [edgeNew(1), edgeNew(-1)]; }
        else if (++this.pj >= PROBE.length) { this.done = true; this.val = null; return; }
      } else for (var i = 0; i < this.who.length; i++) edgeFeed(this.who[i], res[i], this.seed, this.seedM);
      if (this.E && this.E[0].done && this.E[1].done) {
        var E = this.E;
        this.done = true;
        this.val = { lo: E[1].val, hi: E[0].val, limHi: E[0].lim, limLo: E[1].lim, lim: E[0].lim >= 0 ? E[0].lim : E[1].lim };
      }
    };
    function setVigB(opt) {
      var S = sys.surfaces, lam = opt.lambdas[opt.primary || 0].nm / 1000, li = lamIdx(lam);
      var sdAp = (opt.sdAp && opt.sdAp.length === S.length) ? opt.sdAp : null, stopI = sys.stopIdx, ap = [], nAp = 0, i, k;
      for (i = 0; i < S.length; i++) { var a = (i === stopI) ? 0 : (S[i].sd || (sdAp && sdAp[i]) || 0); ap.push(a || 0); if (a) nAp++; }
      if (!nAp) return null;
      if (!BATCH || li < 0 || T.bad) return setVigScalar(sys, opt);
      var AP2 = new Float64Array(ns); for (i = 0; i < ns; i++) AP2[i] = ap[i];
      var ths = opt.vigFields || [], nF = ths.length, spY = [], spX = [], kern = [], bt = [];
      for (k = 0; k < nF; k++) {
        spY.push(null); spX.push(null); kern.push(null);
        if (fieldOk(ths[k])) bt.push(ths[k]);
        else kern[k] = setVigScalar(sys, Object.assign({}, opt, { vigFields: [ths[k]] }));
      }
      prepRefs(bt, [lam]);
      var live = [];
      for (k = 0; k < nF; k++) if (!kern[k]) live.push(new SpanTask(k, false, 0));
      while (live.length) {
        var reqs = [], n = 0, t;
        for (t = 0; t < live.length; t++) { reqs.push(live[t].req()); n += reqs[t].length >> 1; }
        var UX = new Float64Array(n), UY = new Float64Array(n), RF = new Array(n), p = 0;
        for (t = 0; t < live.length; t++) {
          var Ck = refOf(ths[live[t].k], lam);
          for (i = 0; i < reqs[t].length; i += 2) { UX[p] = reqs[t][i]; UY[p] = reqs[t][i + 1]; RF[p] = Ck; p++; }
        }
        var MR = marginM(n, RF, UX, UY, AP2, ap);
        var nxt = []; p = 0;
        for (t = 0; t < live.length; t++) {
          var tk = live[t], cnt = reqs[t].length >> 1, res = [];
          for (i = 0; i < cnt; i++) { res.push(MR[p]); p++; }
          tk.feed(res);
          if (!tk.done) { nxt.push(tk); continue; }
          if (!tk.X) { spY[tk.k] = tk.val; nxt.push(new SpanTask(tk.k, true, tk.val ? (tk.val.lo + tk.val.hi) / 2 : 0)); }
          else spX[tk.k] = tk.val;
        }
        live = nxt;
      }
      var out = { th: [], vuy: [], vly: [], vux: [], vlx: [], lim: [], lims: [], nAp: nAp, dark: 0 };
      var clamp01 = function (v) { return Math.max(0, Math.min(1.999, v)); };
      for (k = 0; k < nF; k++) {
        if (kern[k]) {
          var o = kern[k];
          out.th.push(o.th[0]); out.vuy.push(o.vuy[0]); out.vly.push(o.vly[0]); out.vux.push(o.vux[0]); out.vlx.push(o.vlx[0]); out.lim.push(o.lim[0]);
          for (i = 0; i < o.lims.length; i++) out.lims.push(o.lims[i]);
          out.dark += o.dark; continue;
        }
        var sy = spY[k], sx = spX[k];
        out.th.push(ths[k]);
        if (!sy) { out.vuy.push(1); out.vly.push(1); out.dark++; out.lim.push(-1); }
        else { out.vuy.push(clamp01(1 - sy.hi)); out.vly.push(clamp01(1 + sy.lo)); out.lim.push(sy.lim); }
        if (!sx) { out.vux.push(1); out.vlx.push(1); }
        else { out.vux.push(clamp01(1 - sx.hi)); out.vlx.push(clamp01(1 + sx.lo)); }
        [sy, sx].forEach(function (sp) {
          if (!sp) return;
          if (sp.limHi >= 0) out.lims.push(sp.limHi);
          if (sp.limLo >= 0) out.lims.push(sp.limLo);
        });
      }
      return out;
    }
    /* 口径余量（同 setVig 的 marginAt）：n 个 (视场 RF[j], 瞳坐标) 各一条，返回 [{m, lim} | null …] */
    function marginM(n, RF, UX, UY, AP2, ap) {
      var EX = new Float64Array(n), EY = new Float64Array(n), OKP = new Uint8Array(n), out = new Array(n), j, q, m = 0;
      pupilM(n, RF, UX, UY, EX, EY, OKP);
      var idx = new Int32Array(n);
      for (j = 0; j < n; j++) { out[j] = null; if (OKP[j] === 1) idx[m++] = j; }
      var one = function (j) {
        var W = RF[j], st = startRay(sys, W.th, EX[j], EY[j]), r = traceRay(sys, st.P, st.D, W.lam, false, undefined, true, ap);
        out[j] = r.ok ? { m: r.apMax - TOLAP, lim: r.apIdx } : null;
      };
      for (var b0 = 0; b0 < m; b0 += BLK) {
        var mb = Math.min(BLK, m - b0);
        bNeed(mb);
        var XX = new Float64Array(mb), YY = new Float64Array(mb);
        for (q = 0; q < mb; q++) { j = idx[b0 + q]; XX[q] = EX[j]; YY[q] = EY[j]; bRF[q] = RF[j].F; bLI[q] = RF[j].li; }
        start(null, 0, mb, XX, YY, 0);
        bTrace(T, 0, mb, ns, true, AP2);
        for (q = 0; q < mb; q++) {
          j = idx[b0 + q];
          if (bST[q] === 2) { one(j); continue; }
          out[j] = bST[q] === 0 ? { m: bAPM[q] - TOLAP, lim: bAPI[q] } : null;
        }
      }
      return out;
    }
    return { launch: launch, pupil: pupil, setVig: setVigB, fieldOk: fieldOk, prepRefs: prepRefs };
  }

  /* ---------- 瞳面采样：正方网格裁圆（等面积） ---------- */
  function pupilGrid(nGrid) {
    var pts = [], step = 2 / nGrid;
    for (var i = 0; i < nGrid; i++) {
      var a = -1 + (i + 0.5) * step;
      for (var j = 0; j < nGrid; j++) {
        var b = -1 + (j + 0.5) * step;
        if (a * a + b * b <= 1) pts.push([a, b, i * nGrid + j]);
      }
    }
    return pts;
  }

  /* ---------- 波前双线性取样（等效椭圆瞳内的归一化坐标 u,v ∈ 单位圆）---------- */
  function wAt(Wd, N, u, v) {
    if (u * u + v * v > 1) return null;
    var step = 2 / N, fi = (u + 1) / step - 0.5, fj = (v + 1) / step - 0.5;
    var i0 = Math.floor(fi), j0 = Math.floor(fj), a = fi - i0, b = fj - j0;
    if (i0 >= 0 && j0 >= 0 && i0 + 1 < N && j0 + 1 < N) {
      var k00 = i0 * N + j0, k10 = (i0 + 1) * N + j0, k01 = k00 + 1, k11 = k10 + 1;
      if (Wd.ok[k00] && Wd.ok[k10] && Wd.ok[k01] && Wd.ok[k11])
        return (1 - a) * (1 - b) * Wd.w[k00] + a * (1 - b) * Wd.w[k10] +
               (1 - a) * b * Wd.w[k01] + a * b * Wd.w[k11];
    }
    // 瞳缘 2×2 模板不完整时，用可用角点做权重归一化的双线性。
    // 原来退回最近邻，会把最多半格的坐标误差当成波前差 —— PV 大的视场上足以造成
    // 几个弧度的相位噪声，正是 MTF-视场曲线抖动的主因。
    var acc = 0, ws = 0, kk, qw;
    if (i0 >= 0 && j0 >= 0) { kk = i0 * N + j0; if (Wd.ok[kk]) { qw = (1 - a) * (1 - b); acc += qw * Wd.w[kk]; ws += qw; } }
    if (i0 + 1 < N && j0 >= 0) { kk = (i0 + 1) * N + j0; if (Wd.ok[kk]) { qw = a * (1 - b); acc += qw * Wd.w[kk]; ws += qw; } }
    if (i0 >= 0 && j0 + 1 < N) { kk = i0 * N + j0 + 1; if (Wd.ok[kk]) { qw = (1 - a) * b; acc += qw * Wd.w[kk]; ws += qw; } }
    if (i0 + 1 < N && j0 + 1 < N) { kk = (i0 + 1) * N + j0 + 1; if (Wd.ok[kk]) { qw = a * b; acc += qw * Wd.w[kk]; ws += qw; } }
    return ws > 0.05 ? acc / ws : null;
  }

  /* ---------- MTF vs 视场 ----------
     几何模式：对像面光斑直接做傅里叶变换取模。
     衍射模式：按 CODE V 的做法，先用渐晕因子把通光瞳建模成缩放+偏心的等效椭圆瞳
       （对应 SETVIG 的 VUY/VLY/VUX/VLX），在该瞳内均匀取样求波前 OPD，
       OTF = 圆孔径解析面积因子（截止频率按各方向的瞳半宽缩放）× 波前相位平均 ⟨exp(iΔφ)⟩。
       无像差时相位平均恒为 1，精确退化为对应孔径的衍射极限。
     ------------------------------------------------------------------ */
  /* MTF 的视场点：给了 fieldsMTF 就用它，否则 0…maxFov 等分 nField 个。
     单独提出来是给多线程用的（app.js 按视场拆给 Worker）：主线程按这里列出视场、每个 Worker 只算其中一个，
     必须和 mtfVsField 自己列的逐位相同 */
  function mtfFieldList(opt) {
    if (opt.fieldsMTF && opt.fieldsMTF.length) return opt.fieldsMTF.slice();
    var fields = [], nF = opt.nField;
    for (var i = 0; i < nF; i++) fields.push(opt.maxFov * i / (nF - 1));
    return fields;
  }

  /* 多线程 MTF 的系统打包（11-17，作者要求网页 MTF 按视场分给 Worker）：
     系统对象里每个面的折射率 n(λ) 是函数，postMessage 传不过去。这里按本次要用的波长（opt.lambdas，
     和 mtfVsField 里 wl[i].nm / 1000 同一个算式）先把 n 算成表，其余字段原样拷贝；
     记忆化缓存（折射率的 _nk / _nv、瞄准的 _aimC）不带——它们只影响快慢，结果和计算顺序无关（见 aim 的注释）。
     Worker 里 sysUnpack 把表还原成查表函数：同一个 λ 查到的就是主线程算出的那个双精度数，追迹逐位相同。
     查不到（用了表外的波长）就抛错，app.js 退回主线程单线程算，不会悄悄算错。 */
  function sysPack(sys, opt) {
    var lams = opt.lambdas.map(function (w) { return w.nm / 1000; }), out = {};
    // 下划线开头的都是缓存（瞄准参考解 _aimM / _aimN / _aimC），不带
    Object.keys(sys).forEach(function (k) { if (k !== 'surfaces' && k.charAt(0) !== '_') out[k] = sys[k]; });
    out.surfaces = sys.surfaces.map(function (s) {
      var o = {};
      Object.keys(s).forEach(function (k) { if (k !== 'n' && k !== '_nk' && k !== '_nv') o[k] = s[k]; });
      o.nTab = [lams.slice(), lams.map(function (l) { return s.n(l); })];
      return o;
    });
    return out;
  }
  function sysUnpack(p) {
    p.surfaces.forEach(function (s) {
      var L = s.nTab[0], V = s.nTab[1];
      delete s.nTab;
      s.n = function (l) {
        for (var i = 0; i < L.length; i++) if (L[i] === l) return V[i];
        throw new Error('折射率表里没有 λ = ' + l + ' µm');
      };
    });
    return p;
  }

  function mtfVsField(sys, opt) {
    var N = opt.nGrid, grid = pupilGrid(N), h = sys.epd / 2;
    var diff = opt.mtfMode === 'diff';
    var fields = mtfFieldList(opt), nF = fields.length;
    var freqs = opt.freqs, wl = opt.lambdas;
    var useAim = sys.aiming, hs = useAim ? sys.surfaces[sys.stopIdx].sd : 0;
    var lam0 = wl[opt.primary || 0].nm / 1000;
    var out = [], rayCount = 0;
    // 成批追迹（12-13）：瞳面网格的瞄准和各波长的追迹一个视场一批，和逐条调用 pupilXY / launch 逐位相同
    var lamsU = wl.map(function (w) { return w.nm / 1000; }), BB = batchBind(sys, lamsU);

    if (diff) BB.prepRefs(fields, lamsU);           // 各视场 × 各波长的参考主光线一次成批解完（coneHalf 每个波长都要瞄）
    for (var fi = 0; fi < nF; fi++) {
      var th = fields[fi];
      // 等效椭圆瞳（衍射模式用；几何模式仍在整圆上取样、被挡的光线直接丢弃）
      var ax = 1, ay = 1, cy = 0, vig = null;
      if (diff) {
        var spY = pupilSpan(sys, th, lam0, 'y');
        // 弧矢跨度要在子午瞳的中心那一行量：渐晕后的瞳是偏心的，
        // 在 y = 0 上量等于量瞳边缘的一条弦，弧矢瞳会小一大截、MTF 反而虚高
        var spX = pupilSpan(sys, th, lam0, 'x', spY ? (spY.hi + spY.lo) / 2 : 0);
        if (!spY || !spX) { out.push({ field: th, thru: 0, T: freqs.map(function () { return 0; }), S: freqs.map(function () { return 0; }), imgH: 0, rms: 0 }); continue; }
        ay = (spY.hi - spY.lo) / 2; cy = (spY.hi + spY.lo) / 2; ax = (spX.hi - spX.lo) / 2;
        vig = { ax: ax, ay: ay, cy: cy };
      }

      /* 衍射模式的波前要比瞳多采一圈。
         OTF 是把瞳沿剪切量 ±s 平移后自相关；只采到瞳边为止的话，靠边那一圈的平移点
         落在采样区外，只能拿残缺的 2×2 模板插值，而那正是波前斜率最大的地方——
         结果系统性偏高，且怎么加密网格都不收敛到正确值
         （85 GM II 轴上 30 cyc/mm：24² 给 0.871、96² 给 0.811，严格积分是 0.797）。
         多采 (最大剪切量 + 2 格) 一圈，平移点就总落在采到的区域里，粗网格也不偏。
         外圈的光线本来就在渐晕之外、会被通光挡掉，所以绕开通光追——
         瞳形状已经由等效椭圆完整描述，这里只是要那儿的波前值。 */
      /* 有效 F/# 必须按「像空间方向余弦」上的瞳半宽定，不能拿 fno/ay 顶替。
         归一化瞳坐标（光阑上）到像空间方向余弦的映射在离轴上被大幅压缩：
         视场越大压得越狠（实测最大视场 q 半宽 / 轴上：135mm ×0.95、85mm ×0.86、
         35mm ×0.53、16mm ×0.46）。拿 fno/ay 当截止频率，等于把瞳当成没被压缩过，
         截止频率偏高、剪切量偏小，边缘视场的 MTF 系统性虚高——
         16mm 角落 80cyc/mm 因此报 0.58，严格二维积分是 0.32。
         正确做法：ν_c = 2 × 该方向的方向余弦瞳半宽（cyc/mm），即 F = 1/(2·λ·半宽)。
         轴上退化成原来的 fno（差别只是近轴 F/# 与真实边缘光线 NA 之差）。 */
      function coneHalf(thd, lamUm, sp) {
        var lmm2 = lamUm / 1000, p0 = 1e30, p1 = -1e30, q0 = 1e30, q1 = -1e30, ok = 0;
        // 瞳缘上取 16 个点 + 中心。必须直接追瞳缘，不能拿瞳内的取样网格量：
        // 网格点是格子中心，够不到瞳边，半宽会偏小一格，有效 F/# 偏大、MTF 偏低
        // （85 GM II 轴上 30 cyc/mm 因此从 0.798 掉到 0.784）。
        var pr = [[0, 0]];
        for (var pa = 0; pa < 16; pa++)
          pr.push([Math.cos(2 * Math.PI * pa / 16), Math.sin(2 * Math.PI * pa / 16)]);
        var np = pr.length, CU = new Float64Array(np), CV = new Float64Array(np), CX = new Float64Array(np), CY = new Float64Array(np), CK = new Uint8Array(np);
        for (var pi = 0; pi < np; pi++) { CU[pi] = sp.cx + sp.ax * pr[pi][0]; CV[pi] = sp.cy + sp.ay * pr[pi][1]; }
        BB.pupil(thd, lamUm, np, CU, CV, CX, CY, CK);
        var CL = new Int32Array(np), CO = batchOut(np), lic = lamsU.indexOf(lamUm);
        for (pi = 0; pi < np; pi++) CL[pi] = lic;
        BB.launch(thd, np, CX, CY, CL, true, null, CO);
        for (pi = 0; pi < np; pi++) {
          if (!CK[pi] || !CO.OK[pi]) continue;
          ok++;
          var pp = CO.DX[pi] / lmm2, qv = CO.DY[pi] / lmm2;
          if (pp < p0) p0 = pp; if (pp > p1) p1 = pp;
          if (qv < q0) q0 = qv; if (qv > q1) q1 = qv;
        }
        return ok >= 3 ? { q: (q1 - q0) / 2, p: (p1 - p0) / 2 } : null;
      }
      var lam0mm = lam0 / 1000, fnoT0 = sys.fno / ay, fnoS0 = sys.fno / ax;
      var fnoTw = null, fnoSw = null;
      if (diff) {
        fnoTw = []; fnoSw = [];
        for (var lc = 0; lc < wl.length; lc++) {
          var lu = wl[lc].nm / 1000, lm4 = lu / 1000;
          var cr = coneHalf(th, lu, { ax: ax, ay: ay, cy: cy, cx: 0 });
          fnoTw.push(cr && cr.q > 1e-9 ? 1 / (2 * lm4 * cr.q) : sys.fno / ay);
          fnoSw.push(cr && cr.p > 1e-9 ? 1 / (2 * lm4 * cr.p) : sys.fno / ax);
        }
        fnoT0 = fnoTw[opt.primary || 0]; fnoS0 = fnoSw[opt.primary || 0];
      }
      var G = 1, NN = N, gridF = grid;
      if (diff) {
        var sMax = 0;
        for (var qs = 0; qs < freqs.length; qs++)
          for (var ls = 0; ls < wl.length; ls++) {
            var lmm = wl[ls].nm / 1e6;
            sMax = Math.max(sMax, freqs[qs] * lmm * fnoT0, freqs[qs] * lmm * fnoS0);
          }
        G = 1 + Math.min(sMax, 1.05) + 2 / N;
        NN = Math.max(N, Math.round(N * G));        // 采样密度保持不变
        gridF = pupilGrid(NN);
      }
      var rIn = 1 / (G * G);                        // 瞳在网格坐标里的半径平方
      var xs = [], ys = [], ws = [], sumW = 0, cx = 0, cyc = 0, nTraced = 0, nHit = 0;
      var store = diff ? wl.map(function () {
        return { w: new Float64Array(NN * NN), ok: new Uint8Array(NN * NN), R: [], idx: [], inP: [] };
      }) : null;

      // 先把整张网格成批瞄准（主波长），再把通的瞳点 × 各波长成批追到像面；下面按「网格点、再波长」的原顺序取结果
      var ng = gridF.length, nl = wl.length, GU = new Float64Array(ng), GV = new Float64Array(ng);
      var GX = new Float64Array(ng), GY = new Float64Array(ng), GK = new Uint8Array(ng);
      for (var g = 0; g < ng; g++) {
        GU[g] = diff ? ax * G * gridF[g][0] : gridF[g][0];
        GV[g] = diff ? cy + ay * G * gridF[g][1] : gridF[g][1];
      }
      BB.pupil(th, lam0, ng, GU, GV, GX, GY, GK);
      var nR = 0;
      for (g = 0; g < ng; g++) if (GK[g]) nR += nl;
      var RX = new Float64Array(nR), RY = new Float64Array(nR), RL = new Int32Array(nR), RO = batchOut(nR), k0 = 0;
      for (g = 0; g < ng; g++) if (GK[g]) for (var l0 = 0; l0 < nl; l0++) { RX[k0] = GX[g]; RY[k0] = GY[g]; RL[k0] = l0; k0++; }
      BB.launch(th, nR, RX, RY, RL, diff, null, RO);
      k0 = 0;
      for (g = 0; g < ng; g++) {
        var gu = gridF[g][0], gv = gridF[g][1];
        var inP = !diff || (gu * gu + gv * gv) <= rIn + 1e-12;
        if (inP) { nTraced += wl.length; }
        rayCount += wl.length;
        if (!GK[g]) continue;
        for (var li = 0; li < wl.length; li++, k0++) {
          if (!RO.OK[k0]) continue;
          if (diff) { store[li].R.push(k0); store[li].idx.push(gridF[g][2]); store[li].inP.push(inP ? 1 : 0); }
          if (!inP) continue;                       // 外圈只供波前插值，不进光斑
          var w = wl[li].w, rx = RO.X[k0], ry = RO.Y[k0];
          nHit++; xs.push(rx); ys.push(ry); ws.push(w);
          sumW += w; cx += w * rx; cyc += w * ry;
        }
      }
      // 主光线像高（过光阑中心那条）——CODE V 的 YRI / Zemax 的 real image height 就是它。
      // 强渐晕时光斑质心会明显偏离主光线，两个都留着：质心用作 MTF 参考点，主光线用于横轴和读数
      var imgHc = chiefHeight(sys, th, lam0) || 0;
      var row = { field: th, thru: diff ? ax * ay : (nTraced ? nHit / nTraced : 0), T: [], S: [], imgH: 0, imgHc: imgHc, rms: 0, vig: vig };
      if (sumW <= 0) { for (var q0 = 0; q0 < freqs.length; q0++) { row.T.push(0); row.S.push(0); } out.push(row); continue; }
      cx /= sumW; cyc /= sumW;
      row.imgH = Math.abs(cyc);
      var s2 = 0;
      for (var m = 0; m < ys.length; m++) { var dx = xs[m] - cx, dy = ys[m] - cyc; s2 += ws[m] * (dx * dx + dy * dy); }
      row.rms = Math.sqrt(s2 / sumW) * 1000;

      if (!diff) {
        for (var q2 = 0; q2 < freqs.length; q2++) {
          var nu = freqs[q2], k = 2 * Math.PI * nu;
          var reT = 0, imT = 0, reS = 0, imS = 0;
          for (var m2 = 0; m2 < ys.length; m2++) {
            var pT = k * (ys[m2] - cyc), pS = k * (xs[m2] - cx), wm = ws[m2];
            reT += wm * Math.cos(pT); imT -= wm * Math.sin(pT);
            reS += wm * Math.cos(pS); imS -= wm * Math.sin(pS);
          }
          row.T.push(Math.sqrt(reT * reT + imT * imT) / sumW);
          row.S.push(Math.sqrt(reS * reS + imS * imS) / sumW);
        }
      } else {
        /* 以多色质心为球心的参考球算 OPD（活塞项不影响 OTF，逐波长各自扣除）。
           参考球半径取「出瞳 → 像面」距离：先把每条光线沿自身方向（像方空气里）推到出瞳平面，
           再加上它到球心的距离。原来直接从最后一面的落点量到球心，误差是 ε²/(2d)（ε = 横向像差，
           d = 最后一面到像面）——d 一小就失真，d → 0 时退化成 opl + ε，几 µm 的横向像差变成几个波。
           尼康 Z 100-400 的 CODE V 凸轮导出件保护玻璃后表面到像面是 2e-14，轴上 MTF 因此塌到 0.08。 */
        var Rref = (sys.zXP !== null && isFinite(sys.zXP)) ? sys.zImg - sys.zXP : 1e5;
        if (Math.abs(Rref) > 1e5) Rref = Rref < 0 ? -1e5 : 1e5;   // 像方近远心：参考球退化成近平面
        if (Math.abs(Rref) < 1) Rref = Rref < 0 ? -1 : 1;
        var zRef = sys.zImg - Rref, sgnR = Rref < 0 ? -1 : 1;
        for (var li2 = 0; li2 < wl.length; li2++) {
          var St = store[li2], base = null;
          for (var t2 = 0; t2 < St.idx.length; t2++) {
            var rk = St.R[t2], tR = (zRef - RO.PZ[rk]) / RO.DZ[rk];
            var ddx = cx - (RO.PX[rk] + tR * RO.DX[rk]), ddy = cyc - (RO.PY[rk] + tR * RO.DY[rk]), ddz = Rref;
            var opd = RO.OPL[rk] + tR + sgnR * Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
            if (base === null) base = opd;
            St.w[St.idx[t2]] = opd - base; St.ok[St.idx[t2]] = 1;
          }
        }
        var pvMax = 0;
        for (var lp = 0; lp < wl.length; lp++) {
          // PV 只统计瞳内：多采的那一圈在渐晕之外，波前在那里可以大到几十波，
          // 拿它报 PV 会把「瞳网格够不够」的判断带偏
          var Sp = store[lp], lo = 1e30, hi = -1e30;
          for (var tp = 0; tp < Sp.idx.length; tp++) {
            if (!Sp.inP[tp]) continue;
            var vv2 = Sp.w[Sp.idx[tp]]; if (vv2 < lo) lo = vv2; if (vv2 > hi) hi = vv2;
          }
          if (hi > lo) pvMax = Math.max(pvMax, (hi - lo) / (wl[lp].nm / 1e6));
        }
        row.wpv = pvMax;
        for (var q3 = 0; q3 < freqs.length; q3++) {
          var nu3 = freqs[q3];
          var RT = 0, IT = 0, RS = 0, IS = 0, nrm = 0;
          for (var li3 = 0; li3 < wl.length; li3++) {
            var lamUm = wl[li3].nm / 1000, lamMM = lamUm / 1000;
            // 截止频率 = 2 × 该方向的方向余弦瞳半宽（逐波长实测，含离轴压缩与渐晕）
            var fnoT = (fnoTw && fnoTw[li3]) || fnoT0, fnoS = (fnoSw && fnoSw[li3]) || fnoS0;
            var dT = diffractionMTF(nu3, lamUm, fnoT), dS = diffractionMTF(nu3, lamUm, fnoS);
            var shT = nu3 * lamMM * fnoT, shS = nu3 * lamMM * fnoS;   // 单位圆坐标下的半剪切量
            var Wd = store[li3], ww = wl[li3].w;
            var rt = 0, it = 0, ct = 0, rs = 0, is = 0, cs = 0;
            // 剪切量换算到（放大了 G 倍的）网格坐标；瞳在网格坐标里是半径 1/G 的圆
            var sT = shT / G, sS = shS / G;
            for (var gg = 0; gg < gridF.length; gg++) {
              var uu = gridF[gg][0], vv = gridF[gg][1];
              if (uu * uu + vv * vv > rIn) continue;      // 只在瞳内积分，外圈只是给插值用的
              if (!Wd.ok[gridF[gg][2]]) continue;
              // 重叠区 = 两个平移点都还在瞳内。ct/cs 数的必须是重叠区的点数，
              // 因为面积比已经由解析的 dT/dS 给了，这里只负责重叠区上的相位平均。
              var yA = vv + sT, yB = vv - sT;
              if (uu * uu + yA * yA <= rIn && uu * uu + yB * yB <= rIn) {
                var w1 = wAt(Wd, NN, uu, yA), w2 = wAt(Wd, NN, uu, yB);
                if (w1 !== null && w2 !== null) { var ph = 2 * Math.PI * (w1 - w2) / lamMM; rt += Math.cos(ph); it += Math.sin(ph); ct++; }
              }
              var xA = uu + sS, xB = uu - sS;
              if (xA * xA + vv * vv <= rIn && xB * xB + vv * vv <= rIn) {
                var v1 = wAt(Wd, NN, xA, vv), v2 = wAt(Wd, NN, xB, vv);
                if (v1 !== null && v2 !== null) { var p2 = 2 * Math.PI * (v1 - v2) / lamMM; rs += Math.cos(p2); is += Math.sin(p2); cs++; }
              }
            }
            if (ct > 0) { RT += ww * dT * rt / ct; IT += ww * dT * it / ct; }
            if (cs > 0) { RS += ww * dS * rs / cs; IS += ww * dS * is / cs; }
            nrm += ww;
          }
          row.T.push(nrm > 0 ? Math.min(1, Math.sqrt(RT * RT + IT * IT) / nrm) : 0);
          row.S.push(nrm > 0 ? Math.min(1, Math.sqrt(RS * RS + IS * IS) / nrm) : 0);
        }
      }
      out.push(row);
    }
    return { rows: out, fields: fields, rays: rayCount, aiming: useAim, mode: diff ? 'diff' : 'geo' };
  }

  /* ---------- 衍射极限 MTF（圆孔径） ---------- */
  function diffractionMTF(nu, lambdaUm, fno) {
    var nuc = 1000 / (lambdaUm * fno);                       // cyc/mm
    if (nu >= nuc) return 0;
    var phi = Math.acos(nu / nuc);
    return (2 / Math.PI) * (phi - Math.cos(phi) * Math.sin(phi));
  }

  /* ---------- 某视场的未渐晕瞳区间（子午方向）----------
     返回归一化坐标 [lo, hi]（−1…+1，相对光阑或入瞳半径），即 Zemax 的渐晕因子所描述的范围
     ------------------------------------------------------------------ */
  function pupilXY(sys, theta, ua, ub, lam) {          // ua/ub = 归一化瞳坐标 (x, y)
    if (sys.aiming) {
      var sd = sys.sdStop * 0.9995;
      var a = aim(sys, theta, ua * sd, ub * sd, lam);
      return a ? { ex: a.ex, ey: a.ey } : null;
    }
    var r = sys.epd / 2 * 0.9995;
    return { ex: ua * r, ey: ub * r };
  }
  function pupilAt(sys, theta, u, lam) { return pupilXY(sys, theta, 0, u, lam); }
  function passesXY(sys, theta, ua, ub, lam) {
    var q = pupilXY(sys, theta, ua, ub, lam);
    if (!q) return false;
    return launch(sys, theta, q.ex, q.ey, lam, false).ok;
  }

  /* ---------- 文件渐晕系数的瞳坐标 → 本页的光阑坐标 ----------
     本页的归一化瞳坐标定义在光阑面上（瞄准，pupilXY）。文件里的 VUY / VLY / VUX / VLX 不一定是这套坐标：
       'ep'   Zemax 关光线瞄准（RAIM 0）：近轴入瞳平面上、以光轴为中心、按入瞳半径归一化（6.17）；
       'cvep' CODE V .seq：入瞳平面上、以「瞄准到光阑中心的真实主光线」为中心、按近轴入瞳半径 EPD/2 归一化。
              2026-12-13 用 COM 读 CODE V 2026 的参考光线 R2–R4 实测：库里 6 份 .seq 的边缘光线按这个定义发出，
              逐面落点和 CODE V 差 ≤ 5e-5 mm；按光阑坐标理解则在首面差 1 mm 以上（Z 35/1.8 S 最大视场上缘差 0.10）。
     每个视场把上下 / 左右边缘按文件坐标发一条光线，读它落在光阑面上的归一化位置；x 边缘：'ep' 取文件坐标下瞳的中心行，
     'cvep' 取 CODE V 的参考光线 R4 / R5（主光线那一行，见下）。
     sysA 瞄准、sysB 不瞄准（'ep' 才用）；ths 各视场角（度）。'ep' 照 tools/setvig.js 原来的写法逐字搬过来（除以 sdStop），
     'cvep' 按 pupilXY 的约定除以 0.9995·sdStop——换算出来的系数代回 pupilXY 就是同一条光线。追不通的边缘保留原值。 */
  function vigEdgeStop(sys, th, ex, ey, lam, axis, k) {
    var st = startRay(sys, th, ex, ey);
    var r = traceRay(sys, st.P, st.D, lam, true, undefined, true);
    var p = r && r.pts && r.pts[sys.stopIdx + 1];
    return p ? p[axis] / (sys.sdStop * k) : null;
  }
  function vigToStop(sysA, sysB, v, ths, lam, mode) {
    var out = { vuy: [], vly: [], vux: [], vlx: [] }, epr = sysA.epd / 2;
    var cl = function (x) { return Math.max(0, Math.min(1.999, x)); };
    for (var i = 0; i < v.vuy.length; i++) {
      var th = ths[i];
      var hi = 1 - v.vuy[i], lo = -1 + (v.vly ? v.vly[i] : v.vuy[i]);
      var xh = 1 - ((v.vux && v.vux[i]) || 0), xl = -1 + ((v.vlx && v.vlx[i]) || 0), cyEP = (hi + lo) / 2;
      var map = null;
      if (mode === 'ep') {
        map = function (ux, uy, axis) {
          var P = pupilXY(sysB, th, ux, uy, lam); if (!P) return null;
          return vigEdgeStop(sysB, th, P.ex, P.ey, lam, axis, 1);
        };
      } else if (mode === 'cvep') {
        var c0 = aim(sysA, th, 0, 0, lam);
        if (c0) map = function (ux, uy, axis) { return vigEdgeStop(sysA, th, c0.ex + ux * epr, c0.ey + uy * epr, lam, axis, 0.9995); };
      }
      var sy = map ? [map(0, lo, 1), map(0, hi, 1)] : [null, null];
      var sx;
      if (mode === 'cvep') {
        /* CODE V 的 VUX / VLX 定义在主光线那一行（入瞳 y = 0）：那一行的弧矢边缘光线正好贴通光，中心行上的不贴（实测）。
           就取它的参考光线 R4 / R5 落在光阑上的 x。本页的椭圆在中心行上量弧矢半宽，渐晕瞳又常常不是椭圆
           （Z 35/1.8 S 最大视场光阑上 x 极限：中心行 0.867、主光线行 0.833，S6 只从一侧挡），所以这一项只能做到这个程度。 */
        sx = map ? [map(xl, 0, 0), map(xh, 0, 0)] : [null, null];
      } else sx = map ? [map(xl, cyEP, 0), map(xh, cyEP, 0)] : [null, null];
      var gy = (sy[0] == null || sy[1] == null) ? [lo, hi] : sy;
      var gx = (sx[0] == null || sx[1] == null) ? [xl, xh] : sx;
      out.vuy.push(cl(1 - gy[1])); out.vly.push(cl(1 + gy[0]));
      out.vux.push(cl(1 - gx[1])); out.vlx.push(cl(1 + gx[0]));
    }
    return out;
  }
  /* 反过来：本页光阑坐标的渐晕表 → CODE V 的入瞳坐标（导出 .seq 用）。sysA 必须是瞄准的系统。
     x 边缘按 CODE V 的约定取主光线那一行（光阑 y = 0）上本页椭圆的宽度。 */
  function vigToCodeV(sysA, v, ths, lam) {
    var out = { vuy: [], vly: [], vux: [], vlx: [] }, epr = sysA.epd / 2;
    // CODE V 允许负的渐晕系数（瞳比名义入瞳大，入瞳像差让真实边缘光线落在 EPD/2 之外），不能截到 0
    var cl = function (x) { return Math.max(-0.999, Math.min(1.999, x)); };
    for (var i = 0; i < v.vuy.length; i++) {
      var th = ths[i], c0 = aim(sysA, th, 0, 0, lam);
      var hi = 1 - v.vuy[i], lo = -1 + v.vly[i], xh = 1 - v.vux[i], xl = -1 + v.vlx[i], cy = (hi + lo) / 2, ay = (hi - lo) / 2;
      var ep = function (ux, uy, axis) {
        if (!c0) return null;
        var q = pupilXY(sysA, th, ux, uy, lam); if (!q) return null;
        return axis ? (q.ey - c0.ey) / epr : (q.ex - c0.ex) / epr;
      };
      // CODE V 的弧矢系数在主光线那一行（光阑 y = 0）量：本页椭圆在那一行的宽度
      var t = ay > 1e-12 ? cy / ay : 0, w = Math.sqrt(Math.max(0, 1 - t * t)), cx = (xh + xl) / 2, ax = (xh - xl) / 2;
      var a = ep(0, hi, 1), b = ep(0, lo, 1), c = ep(cx + ax * w, 0, 0), d = ep(cx - ax * w, 0, 0);
      out.vuy.push(cl(1 - (a == null ? hi : a))); out.vly.push(cl(1 + (b == null ? lo : b)));
      out.vux.push(cl(1 - (c == null ? xh : c))); out.vlx.push(cl(1 + (d == null ? xl : d)));
    }
    return out;
  }
  /* 沿指定轴求未渐晕的瞳区间；axis='y' 子午，'x' 弧矢 */
  /* 用 CODE V .seq 里 SETVIG 存下来的渐晕系数直接给出瞳区间（按视场线性插值）。
     很多 .seq 只在像面写 CIR，镜片没有通光孔径，靠追迹根本判不出渐晕，这时这张表就是唯一依据。 */
  function vigSpan(sys, theta, axis) {
    var v = sys.vig; if (!v || !v.th || v.th.length < 1) return null;
    var up = axis === 'x' ? v.vux : v.vuy, lo = axis === 'x' ? v.vlx : v.vly;
    if (!up || !lo) return null;
    var t = Math.abs(theta), n = v.th.length, i;
    var iu = 0, il = 0, f = 0;
    if (t <= v.th[0]) { iu = il = 0; }
    else if (t >= v.th[n - 1]) { iu = il = n - 1; }
    else {
      for (i = 0; i < n - 1; i++) if (t >= v.th[i] && t <= v.th[i + 1]) { il = i; iu = i + 1; break; }
      var d = v.th[iu] - v.th[il];
      f = d > 1e-12 ? (t - v.th[il]) / d : 0;
    }
    var U = up[il] + (up[iu] - up[il]) * f, L = lo[il] + (lo[iu] - lo[il]) * f;
    var hi = 1 - U, low = -1 + L;
    if (!(hi > low)) return null;
    return { lo: low, hi: hi, fromVig: true };
  }

  /* off = 另一个方向上的偏置。渐晕后的瞳在子午方向是偏心的（中心在 cy 而不是 0），
     弧矢跨度必须在 y = cy 这条线上量 —— 在 y = 0 上量等于量到了瞳的边缘那一条弦，
     会把弧矢瞳量小一大截（85 GM II 最大视场：0.52 vs 真实的 0.86）。
     Zemax 的 VDX/VCX 也是这个意思：X 边缘光线走的是 Py' = VDY 这一行。 */
  function pupilSpan(sys, theta, lam, axis, off) {
    var vs = vigSpan(sys, theta, axis);
    if (vs) return vs;
    var X = axis === 'x', o0 = off || 0;
    var f = function (u) { return X ? passesXY(sys, theta, u, o0, lam) : passesXY(sys, theta, o0, u, lam); };
    var seed = null, probe = [0, 0.2, -0.2, 0.45, -0.45, 0.7, -0.7];
    for (var i = 0; i < probe.length; i++) if (f(probe[i])) { seed = probe[i]; break; }
    if (seed === null) return null;
    var edge = function (dir) {
      var good = seed, bad = dir;
      if (f(bad)) return bad;
      for (var k = 0; k < 18; k++) { var mid = (good + bad) / 2; if (f(mid)) good = mid; else bad = mid; }
      return good;
    };
    return { lo: edge(-1), hi: edge(1) };
  }

  /* ---------- SETVIG：由真实通光反算渐晕系数 ----------
     照 CODE V 的 SET VIGNETTING 做：逐视场把四条边缘参考光线（±Y 子午、±X 弧矢）
     沿归一化瞳坐标二分，推到「刚好通过全部真实通光」的位置。往里推了多少就是渐晕系数：
       上边缘 = 1 − VUY      下边缘 = −1 + VLY      （X 方向同理）
     所以 VUY = 1 − hi、VLY = 1 + lo，和 vigSpan 用的是同一套定义，直接对得上。

     判据只认「写死的」通光：CODE V 的 CIR（面上的 sd）、Zemax 的固定 DIAM / 浮动通光 FLAP
     （由 opt.sdAp 带进来）。Zemax 自动算出来的 DIAM 是按光线包络反推的，拿它判渐晕
     等于自己挡自己，所以不算在内。
     光阑面同样不参与：归一化坐标 ±1 定义的就是它的边缘，它不可能把自己渐晕掉。

     lim[] 记下每个视场子午方向上、把光线挡住的那个面（0 基），用来告诉用户是谁在限制。
     ------------------------------------------------------------------ */
  /* 成批版（batchBind 的 setVig，逐位相同）；关掉成批、或系统 / 视场不走成批时就是下面的逐条版 */
  function setVig(sys, opt) {
    if (!BATCH) return setVigScalar(sys, opt);
    return batchBind(sys, [opt.lambdas[opt.primary || 0].nm / 1000]).setVig(opt);
  }
  function setVigScalar(sys, opt) {
    var S = sys.surfaces, lam = opt.lambdas[opt.primary || 0].nm / 1000;
    var sdAp = (opt.sdAp && opt.sdAp.length === S.length) ? opt.sdAp : null;
    var stopI = sys.stopIdx, ap = [], nAp = 0, i;
    for (i = 0; i < S.length; i++) {
      var a = (i === stopI) ? 0 : (S[i].sd || (sdAp && sdAp[i]) || 0);
      ap.push(a || 0); if (a) nAp++;
    }
    if (!nAp) return null;                                   // 一个真实通光都没有，无从判起

    /* 一条光线的「口径余量」：max(落点半径 / 真实通光) − 1，>0 就是被挡。
       这是个连续函数，零点就是瞳缘 —— 拿它求根比在布尔值上二分省一个数量级的光线。
       追不通（瞄不到 / 全反射 / 面上无交点）返回 null：那里没有余量可言，只能退回二分。
       m.lim 是限制面（0 基）。 */
    var TOLAP = 1.0000001;                                   // 和原来判「挡住」的容差一致
    function marginAt(th, ux, uy) {
      var q = pupilXY(sys, th, ux, uy, lam);
      if (!q) return null;
      var st = startRay(sys, th, q.ex, q.ey);
      var r = traceRay(sys, st.P, st.D, lam, false, undefined, true, ap);
      if (!r.ok) return null;
      return { m: r.apMax - TOLAP, lim: r.apIdx };
    }
    /* 挡住这条光线的面（0 基）；通得过返回 −1；根本追不出来返回 −2 */
    function blockAt(th, ux, uy) {
      var mm = marginAt(th, ux, uy);
      if (mm === null) return -2;
      return mm.m > 0 ? mm.lim : -1;
    }

    /* 沿一条轴求「能全程通过」的归一化瞳区间；off = 另一方向上的偏置 */
    function span(th, X, off) {
      var o0 = off || 0;
      var at = function (u) { return marginAt(th, X ? u : o0, X ? o0 : u); };
      var probe = [0, 0.2, -0.2, 0.45, -0.45, 0.7, -0.7, 0.9, -0.9], seed = null, seedM = null;
      for (var j = 0; j < probe.length; j++) {
        var mm = at(probe[j]);
        if (mm !== null && mm.m <= 0) { seed = probe[j]; seedM = mm.m; break; }
      }
      if (seed === null) return null;                        // 整条轴都过不去 —— 全渐晕
      /* 上下（左右）两条边缘各自记自己的限制面。
         原来两条边共用一个 lim，edge(+1) 记下的会被随后的 edge(-1) 覆盖掉，
         「有几个不同的面在限制光瞳」这条判据就只看到四分之一的证据 ——
         尼康 Z 50mm f/1.8 S 因此被误判成「只有 S5 在限制」而跳过重算。 */
      var limPair = [-1, -1];
      /* 带保护的假位法（Illinois）。始终保持 a 通、b 挡的括号，所以和二分一样稳，
         但一般 8~10 次就收到 1e-9，而定步长二分跑满 24 次也只到 1.2e-7。
         余量取不到（追不通）的点当成「挡」，并退回该侧的二分步 —— 不会因此丢掉括号。 */
      var edge = function (dir, slot) {
        var md = at(dir);
        if (md !== null && md.m <= 0) return dir;            // 一直到满瞳都没挡
        var a = seed, fa = seedM, b = dir, fb = (md === null) ? null : md.m;
        if (md !== null && md.lim >= 0) limPair[slot] = md.lim;
        var side = 0;
        for (var k = 0; k < 30 && Math.abs(b - a) > 1e-9; k++) {
          var c;
          if (fb !== null && fb > 0 && fa < 0) {             // 有两端余量 → 假位
            c = (a * fb - b * fa) / (fb - fa);
            var lo2 = Math.min(a, b), hi2 = Math.max(a, b), w = hi2 - lo2;
            if (!(c > lo2 + 0.01 * w && c < hi2 - 0.01 * w)) c = 0.5 * (a + b);
          } else c = 0.5 * (a + b);                          // 否则退回二分
          var mc = at(c);
          if (mc === null || mc.m > 0) {                     // 挡住（或追不通）
            b = c; fb = (mc === null) ? null : mc.m;
            if (mc !== null && mc.lim >= 0) limPair[slot] = mc.lim;
            if (side === -1 && fa !== null) fa *= 0.5;       // Illinois 缩另一端，避免单侧停滞
            side = -1;
          } else {                                           // 通过
            a = c; fa = mc.m;
            if (side === 1 && fb !== null) fb *= 0.5;
            side = 1;
          }
        }
        return a;                                            // 交货的一定是通得过的那一侧
      };
      var hi = edge(1, 0), lo = edge(-1, 1);
      return { lo: lo, hi: hi, limHi: limPair[0], limLo: limPair[1],
               lim: limPair[0] >= 0 ? limPair[0] : limPair[1] };
    }

    var ths = opt.vigFields || [], out = { th: [], vuy: [], vly: [], vux: [], vlx: [],
                                          lim: [], lims: [], nAp: nAp, dark: 0 };
    for (i = 0; i < ths.length; i++) {
      // 子午先量（沿 x = 0，系统对 x 对称所以瞳心一定在 x = 0）；
      // 弧矢再在子午瞳的中心那一行量 —— 渐晕后的瞳是偏心的，量错行会把弧矢瞳量小一大截
      var th = ths[i], sy = span(th, false, 0);
      var cy0 = sy ? (sy.lo + sy.hi) / 2 : 0;
      var sx = span(th, true, cy0);
      out.th.push(th);
      if (!sy) { out.vuy.push(1); out.vly.push(1); out.dark++; out.lim.push(-1); }
      else { out.vuy.push(clamp01(1 - sy.hi)); out.vly.push(clamp01(1 + sy.lo)); out.lim.push(sy.lim); }
      if (!sx) { out.vux.push(1); out.vlx.push(1); }
      else { out.vux.push(clamp01(1 - sx.hi)); out.vlx.push(clamp01(1 + sx.lo)); }
      /* lim[] 每个视场只留一个代表（老接口，clearvig 按视场索引用它）；
         lims[] 把子午上下 + 弧矢左右四条边缘各自的限制面全记下来，判据用这一份。 */
      [sy, sx].forEach(function (sp) {
        if (!sp) return;
        if (sp.limHi >= 0) out.lims.push(sp.limHi);
        if (sp.limLo >= 0) out.lims.push(sp.limLo);
      });
    }
    return out;
    function clamp01(v) { return Math.max(0, Math.min(1.999, v)); }
  }

  /* 主光线（过光阑中心那条）在像面的高度 —— CODE V 的 YRI / Zemax 的 real image height。
     参考光线按惯例不受通光孔径限制：边缘视场上光阑中心那条常常已经被渐晕掉了，
     但视场定义仍以它为准，所以被挡时放开孔径只取几何落点。 */
  function chiefHeight(sys, theta, lam) {
    var a = aim(sys, theta, 0, 0, lam) || pupilXY(sys, theta, 0, 0, lam);
    if (!a) return null;
    var r = launch(sys, theta, a.ex, a.ey, lam, false);
    if (r.ok) return Math.abs(r.y);
    var st = startRay(sys, theta, a.ex, a.ey);
    var r2 = traceRay(sys, st.P, st.D, lam, false, undefined, true);
    if (!r2.ok || Math.abs(r2.D[2]) < 1e-12) return null;
    var t = (sys.zImg - r2.P[2]) / r2.D[2];
    return Math.abs(r2.P[1] + t * r2.D[1]);
  }

  /* ---------- 视场角的二元牛顿（12-13，作者要求提速；来源 docs/fast_ray_trace_handoff.md §2.5c）----------
     下面的 angleForHeight 对视场角二分 30 多次，每次试探都重新把主光线瞄到光阑中心（冷启动牛顿、每步 3 条差分），再追到像面量像高。
     这里把两个条件并成一个方程组：未知量 (视场角 θ, 入瞳点 y)，方程「光阑面落点 y = 0」「像面落点 = ±目标像高」，
     每步 3 条全程光线（本身、θ + 1e-3°、y + d）差分出 2×2 雅可比，5 步左右收敛（容差：光阑落点 1e-10 × 光阑半径，像高 1e-10 mm，
     比二分那边紧——二分停在像高差 1e-9 mm，而它的主光线只瞄到 1e-6 × 光阑半径）。
     保守处理，下面这些都返回 NaN、由调用方照旧二分：初值 ≥ 75°、有限物距而入瞳在物面之前、任一条追不通、
     沿主光线像高不随 θ 增加（过了峰的下坡）、雅可比奇异、θ 跑出 (0, 79°)、12 步没到容差。每步 θ 最多动 2°（同二分往上找的步长上限）。 */
  var ANGN = true;
  function angleNewton(sys, h, lam, th0) {
    var finite = sys.zObj !== null && sys.zObj !== undefined;
    if (!(th0 < 75) || (finite && !(sys.zEP - sys.zObj > 0))) return NaN;
    var scl = Math.max(1, sys.sdStop || sys.epd / 2), d = 1e-3 * Math.max(1, sys.epd / 2), dT = 1e-3, TOLS = 1e-10 * scl, TOLH = 1e-10;
    var si = sys.stopIdx, th = th0, y = 0, sg = 0;
    var one = function (t, yy) {                  // [光阑面落点 y, 像面落点 y]
      var st = startRay(sys, t, 0, yy), r = traceRay(sys, st.P, st.D, lam, true, undefined, true);
      if (!r.ok || Math.abs(r.D[2]) < 1e-12 || !r.pts[si + 1]) return null;
      return [r.pts[si + 1][1], r.P[1] + (sys.zImg - r.P[2]) / r.D[2] * r.D[1]];
    };
    for (var it = 0; it < 12; it++) {
      var A = one(th, y), B = one(th + dT, y), Cc = one(th, y + d);
      if (!A || !B || !Cc) return NaN;
      if (it === 0) sg = A[1] < 0 ? -1 : 1;
      var g1 = A[0], g2 = sg * A[1] - h;
      var j11 = (B[0] - A[0]) / dT, j12 = (Cc[0] - A[0]) / d, j21 = sg * (B[1] - A[1]) / dT, j22 = sg * (Cc[1] - A[1]) / d;
      var det = j11 * j22 - j12 * j21;
      if (!(Math.abs(det) > 1e-14) || !(Math.abs(j12) > 1e-14) || !((j21 - j22 * j11 / j12) > 0)) return NaN;
      if (Math.abs(g1) <= TOLS && Math.abs(g2) <= TOLH) return th;
      var dth = (-g1 * j22 + j12 * g2) / det, dy = (-j11 * g2 + j21 * g1) / det;
      if (Math.abs(dth) > 2) { var f = 2 / Math.abs(dth); dth *= f; dy *= f; }
      th += dth; y += dy;
      if (!(th > 1e-6 && th < 79)) return NaN;
    }
    return NaN;
  }

  /* ---------- 由「实像高」反解视场角（CODE V 的 YRI 定义）---------- */
  function angleForHeight(sys, hTarget, lam) {
    if (!(Math.abs(hTarget) > 1e-12)) return 0;
    // 用真正的主光线（牛顿瞄到光阑中心）反解，比在入瞳里取 u=0 稳得多：
    // 大放大率 / 强渐晕的结构下，入瞳中心那条常常已经被挡掉了
    var hAt = function (t) { return chiefHeight(sys, t, lam); };
    // 初值：无限远物按 f 估；有限物距要按共轭估，否则 1:1 微距会差出一倍
    var th0;
    if (sys.zObj !== null && sys.zObj !== undefined && Math.abs(sys.mag) > 1e-6)
      th0 = Math.atan((hTarget / Math.abs(sys.mag)) / (sys.zEP - sys.zObj)) * 180 / Math.PI;
    else th0 = Math.atan(hTarget / (Math.abs(sys.efl) || 50)) * 180 / Math.PI;
    if (!isFinite(th0) || th0 <= 0) th0 = 1;
    th0 = Math.min(th0, 80);
    if (ANGN) { var tn = angleNewton(sys, hTarget, lam, th0); if (tn === tn) return tn; }   // 先试二元牛顿，解不出来再二分

    // 先把目标夹住再二分：二分不会像牛顿那样飞掉。
    // 注意大角度上主光线会追不通（返回 null），往上找的时候得能缩回来，
    // 否则一步跨进 null 区就再也出不来了（A2028 就是这样把 14.2 mm 解成初值的）。
    // h(θ) 也**不一定单调**：近摄结构的主光线像高会在某个角度见顶再往回掉（富士 XF 23mm F1.4 R 的 0.02x
    // 在 37° 见顶 17.4 mm，39° 掉到 0.8 mm）。步子越放越大，一步就能跨过整座峰落到下坡上，
    // 那里的 h 又比目标小，于是被当成「够不到」，返回一个下坡上的大角度——满视场 MTF 和光路全错。
    // 所以往上找时：步长封顶 2°（峰比这宽就跨不过去），h 不升反降也当越界处理：退回来、步子减半。
    // 只靠「不升反降」不够——一步跨过峰、落在下坡上但仍比上一点高时照样会被收下
    // （适马 17mm F4 DG DN：初值 51.8° 一步 13° 落到 64.8°，h 比 51.8° 处还高，峰在 61°）。项目记录 6.26。
    var lo = 0, hi = th0, hhi = hAt(hi), k, step, STEP_MAX = 2;
    for (k = 0; k < 40 && hhi === null; k++) { hi *= 0.7; hhi = hAt(hi); }   // 初值就追不通：往下收
    if (hhi === null) return th0;
    if (hhi < hTarget) {
      step = Math.min(Math.max(hi * 0.25, 0.3), STEP_MAX);
      for (k = 0; k < 200; k++) {
        var nx = Math.min(hi + step, 89.5), hn = hAt(nx);
        if (hn === null || hn < hhi) { step *= 0.5; if (step < 1e-4) break; continue; }  // 追不通或过了峰：步子减半
        lo = hi; hi = nx; hhi = hn;
        if (hhi >= hTarget || hi >= 89.4) break;
        step = Math.min(step * 1.5, STEP_MAX);
      }
    }
    if (hhi < hTarget) return hi;                       // 这颗镜头够不到该像高，给能追通的最大角
    for (k = 0; k < 60; k++) {
      var mid = 0.5 * (lo + hi), hm = hAt(mid);
      if (hm === null) { hi = mid; continue; }
      if (Math.abs(hm - hTarget) < 1e-9) return mid;
      if (hm < hTarget) lo = mid; else hi = mid;
      if (hi - lo < 1e-9) break;
    }
    return 0.5 * (lo + hi);
  }

  /* ---------- Layout 几何 ---------- */
  /* ================= 球差 / 场曲·像散 / 畸变 =================
     三条都用实光线算，不走赛得系数：
       球差   轴上光线在归一化瞳高 ρ 处与光轴的交点，减去像面 z（ρ=0 附近即该波长的近轴焦点，
              所以曲线底端不归零——那段偏移就是轴向色差）
       场曲   以主光线为中心、在光阑面上取 ±δ 的一对光线（科丁顿构型的实光线版）：
              子午取两条的交点，弧矢取 x=0 的位置，都换算成到像面的轴向距离
       畸变   主光线实像高与近轴主光线像高之差，除以近轴值
     参考光线（主光线及其 ±δ 邻居）按惯例不受通光孔径限制，否则大视场上会整条消失
     ------------------------------------------------------------------ */
  function paraxChiefHeight(sys, thetaDeg, lam) {
    var S = sys.surfaces, u = Math.tan(thetaDeg * Math.PI / 180);
    var y = -u * sys.zEP, n = 1, i;                 // 主光线过入瞳中心，两种共轭下同一式子
    for (i = 0; i < S.length; i++) {
      var sf = S[i], c = sf.R ? 1 / sf.R : 0, n2 = sf.n(lam);
      u = (n * u - y * c * (n2 - n)) / n2; n = n2;
      y += u * (i < S.length - 1 ? sf.T : (sys.zImg - sys.zVertex[i]));
    }
    return y;
  }
  function rayAt(sys, th, ex, ey, lam) {            // 放开孔径的一条参考光线
    var st = startRay(sys, th, ex, ey);
    var r = traceRay(sys, st.P, st.D, lam, false, undefined, true);
    return (r.ok && Math.abs(r.D[2]) > 1e-12) ? r : null;
  }
  function axisCross(r) {                            // 与光轴 (y=0) 的交点 z
    if (Math.abs(r.D[1]) < 1e-13) return null;
    return r.P[2] - r.P[1] / r.D[1] * r.D[2];
  }

  function aberrations(sys, opt) {
    var wl = opt.lambdas, out = { lsa: [], tsf: [], dist: [], hMax: 0 };
    var nF = Math.max(5, opt.nAberField || 21), nR = 33, i, j, w;
    var thMax = opt.maxFov || 0;
    var epr = sys.epd / 2;

    for (w = 0; w < wl.length; w++) {
      var lam = wl[w].nm / 1000;
      /* ---- 球差 ---- */
      var pts = [];
      for (i = 1; i <= nR; i++) {
        var rho = i / nR;
        var q = pupilXY(sys, 0, 0, rho, lam); if (!q) continue;
        var r = rayAt(sys, 0, q.ex, q.ey, lam); if (!r) continue;
        var zc = axisCross(r); if (zc === null || !isFinite(zc)) continue;
        pts.push([zc - sys.zImg, rho]);
      }
      if (pts.length) pts.unshift([pts[0][0], 0]);   // ρ→0 用最内一条外推，避免 0/0
      out.lsa.push({ nm: wl[w].nm, pts: pts });

      /* ---- 场曲 / 像散 + 畸变 ---- */
      var T = [], S2 = [], D = [];
      for (j = 0; j <= nF; j++) {
        var th = thMax * j / nF;
        var a = aim(sys, th, 0, 0, lam) || pupilXY(sys, th, 0, 0, lam);
        if (!a) continue;
        var rc = rayAt(sys, th, a.ex, a.ey, lam); if (!rc) continue;
        var tc = (sys.zImg - rc.P[2]) / rc.D[2];
        var h = rc.P[1] + tc * rc.D[1];
        out.hMax = Math.max(out.hMax, Math.abs(h));

        var d = 0.02 * epr;
        var ru = rayAt(sys, th, a.ex, a.ey + d, lam), rd = rayAt(sys, th, a.ex, a.ey - d, lam);
        if (ru && rd) {
          // 两条子午光线在 (y,z) 面内的交点
          var det = ru.D[1] * rd.D[2] - ru.D[2] * rd.D[1];
          if (Math.abs(det) > 1e-14) {
            var dy = rd.P[1] - ru.P[1], dz = rd.P[2] - ru.P[2];
            var t1 = (dy * rd.D[2] - dz * rd.D[1]) / det;
            T.push([ru.P[2] + t1 * ru.D[2] - sys.zImg, Math.abs(h)]);
          }
        }
        var rs = rayAt(sys, th, a.ex + d, a.ey, lam);
        if (rs && Math.abs(rs.D[0]) > 1e-14) {
          var zs = rs.P[2] - rs.P[0] / rs.D[0] * rs.D[2];
          S2.push([zs - sys.zImg, Math.abs(h)]);
        }
        // 畸变按直线投影 f·tanθ 定义，θ → 90° 发散；鱼眼过了 89.5° 的点不画（没有意义，画出来是乱跳的）
        if (th >= 89.5) continue;
        var hp = paraxChiefHeight(sys, th, lam);
        if (Math.abs(hp) > 1e-9) D.push([(Math.abs(h) - Math.abs(hp)) / Math.abs(hp) * 100, Math.abs(h)]);
        else D.push([0, 0]);
      }
      out.tsf.push({ nm: wl[w].nm, T: T, S: S2 });
      out.dist.push({ nm: wl[w].nm, pts: D });
    }
    return out;
  }

  /* ================= 光线扇形（ray fan / CODE V 的 RIM） =================
     每个视场两格：子午格是 Δy 随子午瞳坐标变化，弧矢格是 Δx 随弧矢瞳坐标变化。
     横轴一律取整个入瞳的归一化坐标 −1…+1，曲线只画在该视场未渐晕的那一段——
     所以边缘视场的曲线会短一截，和 CODE V 的 RIM 图一样。
     纵向零点取该视场<b>主光线</b>（瞄到光阑中心那条）在主波长下的落点，
     于是各波长之间的上下错开就是倍率色差。
     官方宏 cvquickrim.seq 的做法是先扫一遍所有视场 / 波长的最大像差，
     再用 SSI 给所有格子设同一个对称刻度，这里照搬。
     ------------------------------------------------------------------ */
  function rayFan(sys, opt) {
    var wl = opt.lambdas, lam0 = wl[opt.primary].nm / 1000;
    var nR = opt.nFanRay || 41, epr = sys.epd / 2;
    var fields = opt.fieldsFan || [], lamsF = wl.map(function (x) { return x.nm / 1000; }), BF = batchBind(sys, lamsF);
    BF.prepRefs(fields, lamsF);                     // 各视场 × 各波长的参考主光线一次成批解完（和逐个解的逐位相同）
    var rows = [], vmax = 0, i, j, w;

    for (i = 0; i < fields.length; i++) {
      var th = fields[i];
      var spY = pupilSpan(sys, th, lam0, 'y') || { lo: -1, hi: 1 };
      var spX = pupilSpan(sys, th, lam0, 'x') || { lo: -1, hi: 1 };
      // 基准：主光线（瞄到光阑中心）在主波长下的像面落点
      var ac = aim(sys, th, 0, 0, lam0) || pupilXY(sys, th, 0, 0, lam0);
      var rc = ac ? launch(sys, th, ac.ex, ac.ey, lam0, false) : null;
      if (!rc || !rc.ok) { var rr = ac ? rayAt(sys, th, ac.ex, ac.ey, lam0) : null; 
        if (rr) { var tt = (sys.zImg - rr.P[2]) / rr.D[2]; rc = { ok: true, x: rr.P[0] + tt * rr.D[0], y: rr.P[1] + tt * rr.D[1] }; } }
      if (!rc || !rc.ok) { rows.push({ field: th, imgH: 0, T: [], S: [] }); continue; }

      var row = { field: th, imgH: Math.abs(rc.y), T: [], S: [], spanY: spY, spanX: spX };
      for (w = 0; w < wl.length; w++) {
        var lam = wl[w].nm / 1000, T = [], S2 = [];
        // 成批（12-13）：子午、弧矢两条扇面的瞳点一起瞄准、一起追，再按 j 的顺序取回 —— 和逐条 pupilXY / launch 逐位相同
        var FU = [], FA = [], FB = [], FT = [];
        for (j = 0; j < nR; j++) {
          var u = -1 + 2 * j / (nR - 1);
          if (u >= spY.lo && u <= spY.hi) { FU.push(u); FA.push(0); FB.push(u); FT.push(1); }
          if (u >= spX.lo && u <= spX.hi) { FU.push(u); FA.push(u); FB.push(0); FT.push(0); }
        }
        var nf = FU.length, FX = new Float64Array(nf), FY = new Float64Array(nf), FK = new Uint8Array(nf), FL = new Int32Array(nf), FO = batchOut(nf);
        BF.pupil(th, lam, nf, FA, FB, FX, FY, FK);
        for (j = 0; j < nf; j++) FL[j] = w;
        BF.launch(th, nf, FX, FY, FL, false, null, FO);
        for (j = 0; j < nf; j++) {
          if (!FK[j] || !FO.OK[j]) continue;
          if (FT[j]) T.push([FU[j], FO.Y[j] - rc.y]); else S2.push([FU[j], FO.X[j] - rc.x]);
        }
        T.forEach(function (p) { vmax = Math.max(vmax, Math.abs(p[1])); });
        S2.forEach(function (p) { vmax = Math.max(vmax, Math.abs(p[1])); });
        row.T.push({ nm: wl[w].nm, pts: T });
        row.S.push({ nm: wl[w].nm, pts: S2 });
      }
      rows.push(row);
    }
    return { rows: rows, vmax: vmax, hMax: rows.reduce(function (a, r) { return Math.max(a, r.imgH); }, 0) };
  }

  function layoutGeometry(sys, opt) {
    var S = sys.surfaces, zv = sys.zVertex, h = sys.epd / 2;
    var fieldsToDraw, nF;
    if (opt.fieldsViz && opt.fieldsViz.length) { fieldsToDraw = opt.fieldsViz.slice(); nF = fieldsToDraw.length; }
    else {
      nF = Math.max(1, opt.nFieldViz || 3); fieldsToDraw = [];
      for (var q = 0; q < nF; q++) fieldsToDraw.push(nF === 1 ? 0 : opt.maxFov * q / (nF - 1));
    }
    var nRay = opt.nRayViz || 3;
    var byWvl = opt.colorBy === 'wvl' && opt.lambdas.length > 1;
    var wls = byWvl ? opt.lambdas.map(function (L, i) { return { nm: L.nm, i: i }; })
      : [{ nm: opt.lambdas[opt.primary].nm, i: opt.primary }];
    var bundles = [], maxR = new Array(S.length).fill(0);
    // 放开孔径追出来的一条光线在写死通光（CIR）上的最大相对超出量；pts[0] 是起算点，pts[k + 1] 落在面 k 上
    var LAY_APTOL = 1e-4;
    function layTraces(th, q, lam) { return launch(sys, th, q.ex, q.ey, lam, false, true).ok; }   // 放开孔径能不能追到像面
    function layApOver(pts) {
      var w = 0;
      for (var k = 0; k < S.length && k + 1 < pts.length; k++)
        if (S[k].sd) w = Math.max(w, Math.sqrt(pts[k + 1][0] * pts[k + 1][0] + pts[k + 1][1] * pts[k + 1][1]) / S[k].sd - 1);
      return w;
    }
    /* 入射段照 CODE V 的 View Lens（VIE）画（12-12，作者要求和 CODE V 完全一样）：
       每条光线从它和第 1 面的交点起，沿这条光线的入射方向往回画同一个长度 lead = 0.1 × Lref。
       不是裁到一个平面、也不是裁到一个球面上——是「沿光线的长度」相同，所以：
         · 首面是凹面（55 ZA）时边缘光线的起点比主光线更靠左（交点本身就靠左）；
         · 斜视场的起点跟着视场角转，一束光线的起点连起来大致垂直于光线；
         · 超广角 / 鱼眼的入射段也只有这么长，不会把画面撑高（原来用「虚拟前置球面」就是为了压这个）。
       Lref（CODE V 的整图参考尺度）= max(第 1 面顶点到像面的距离 OAL S1..I, 1.2 × 各面及像面里最大的半口径)。
       照相镜头都是 OAL 那一支（7.94 mm / 55 ZA）；只有口径比总长还大的结构（大口径薄透镜、单片）才走 1.2 × 半口径。
       两支都是从 CODE V 2026 的出图文件（.plt，COM 的 OnPlotReady 事件接出来）里量的，入射段长度出入 ≤ 0.02 mm（图纸分辨率 0.001 inch）：
         OAL：55 ZA 四个结构、EF 400/2.8L IS II、FE 14 GM、EF 100 Macro 七个结构（到 1:1，CODE V 默认也从第 1 面画起）；
         1.2 × 半口径：自造的单片，CIR 25 / OAL 20 → Lref 30.00，CIR 40 → 48.01，CIR 10 → 20.01（回到 OAL）；像面半口径 54.10 / OAL 60 → 64.93。
       和 CODE V 不一样的一处（有意的）：CODE V 的 Lref 还会取「画出来的像面半高」，而它默认把像面画成 EFL·tan(最大视场角) 那么高——
       鱼眼（EF 15，89.5°）因此像面画成 1.8 m、入射段 183 mm，整张图缩成一个点。本页像面按实际光线落点画，这一项也按实际落点算（已含在上面的半口径里）。
       光轴中心线同样从顶点前 lead 处画起（app.js）。物距有限、物点比 lead 还近时（显微物镜那种），起点就是物点本身。 */
    var entRays = [];
    var finiteObj = sys.zObj !== null && sys.zObj !== undefined;

    for (var f = 0; f < fieldsToDraw.length; f++) {
      var th = fieldsToDraw[f];
      for (var w = 0; w < wls.length; w++) {
        var lam = wls[w].nm / 1000;
        var span = pupilSpan(sys, th, lam);
        var polys = [];
        if (span) {
          var thruAxis = span.lo < 0 && span.hi > 0;      // 主光线 u=0 未被渐晕
          var mid = (nRay - 1) / 2;
          for (var i = 0; i < nRay; i++) {
            // 在未渐晕瞳区间上整体均分；正中间那一条强制取 u=0，即过光阑中心的主光线
            var u = nRay === 1 ? (span.lo + span.hi) / 2
              : span.lo + (span.hi - span.lo) * i / (nRay - 1);
            var q2;
            if (thruAxis && i === mid) {
              // 主光线：直接牛顿迭代瞄到光阑面 (0,0)。入瞳里取 u=0 只在无瞳像差时才等价，
              // 广角反远距的瞳像差很大，A2028 在 35° 上偏到光阑面下方 0.38 mm
              var a0 = aim(sys, th, 0, 0, lam);
              q2 = a0 ? { ex: a0.ex, ey: a0.ey } : pupilAt(sys, th, 0, lam);
            } else q2 = pupilAt(sys, th, u, lam);
            /* 一束最外侧的两条光线追不通（瞄不到光阑上那一点 / 面上无交点 / 全反射）：往这束的中心二分，画最后一条追得通的。
               富士 XF 8mm F3.5 的 62° 视场，文件渐晕给的下缘 −0.706 在 S2 之后要「往回走」才碰得到 S3（前两片在这个高度上已经交叉），
               Zemax 的序列追迹允许这种虚拟负向传播，本页在 S4 上找不到交点 —— 原来这条直接跳过，一束只剩两条线。 */
            if ((i === 0 || i === nRay - 1) && nRay > 1 && (!q2 || !layTraces(th, q2, lam))) {
              var uIn = thruAxis ? 0 : (span.lo + span.hi) / 2, qIn = pupilAt(sys, th, uIn, lam), qOk = null;
              if (qIn && layTraces(th, qIn, lam)) {
                var ua = uIn, ub = u;
                for (var it2 = 0; it2 < 30; it2++) {
                  var um = (ua + ub) / 2, qm = pupilAt(sys, th, um, lam);
                  if (qm && layTraces(th, qm, lam)) { ua = um; qOk = qm; } else ub = um;
                }
              }
              q2 = qOk;
            }
            if (!q2) continue;
            var r = launch(sys, th, q2.ex, q2.ey, lam, true);
            /* 被写死的通光（.seq 的 CIR）挡住、但只超出末位的，照常画完：瞳缘本来就定在「刚好通过」的那一点，
               渐晕表求根 1e-9 的精度、视场角反解和表内插值都会让它落到另一侧，判据又是 1e-7 —— 结果约一半的边缘光线
               在限制面上被截成半截（Z 35/1.8 S、Noct、RF 50/1.4 VCM 等 .seq 来源的镜头）。超得多的照旧截断，那是真对不上。 */
            if (!r.ok && r.vignetted) {
              var rf = launch(sys, th, q2.ex, q2.ey, lam, true, true);
              if (rf.ok && layApOver(rf.pts) <= LAY_APTOL) r = rf;
            }
            if (!r.pts || r.pts.length < 2) continue;
            var pts = r.pts.slice();
            var poly = pts.map(function (p) { return [p[2], p[1]]; });
            if (pts.length > 1) entRays.push({ P0: pts[0], P1: pts[1], D0: r.D0, poly: poly });   // 起点等画图半径定下来后统一挪到首面前 lead 处
            polys.push(poly);
            for (var k2 = 1; k2 < pts.length && k2 - 1 < S.length; k2++)
              maxR[k2 - 1] = Math.max(maxR[k2 - 1], Math.abs(pts[k2][1]));
          }
        }
        bundles.push({ field: th, fi: f, wi: wls[w].i, nm: wls[w].nm, rays: polys, span: span });
      }
    }

    /* 每面的画图半径。优先级：
         面上写死的通光 (CODE V CIR) → 文件里的画图半口径 (Zemax DIAM/FLAP) → 光线包络反推。
       最后再过一道「相邻两面不许互相穿透」的钳位：实际设计里镜片间隙最小就是 0，
       靠光线包络反推的半径在近摄结构会被光线推大，强曲率面的矢高就插进邻面里。 */
    var sdD = (opt.sdDraw && opt.sdDraw.length === S.length) ? opt.sdDraw : null;
    var sdA = (opt.sdAp && opt.sdAp.length === S.length) ? opt.sdAp : null;
    var draw = new Array(S.length);
    for (var d0 = 0; d0 < S.length; d0++) {
      var hard = S[d0].sd || (sdA && sdA[d0]) || 0;       // 写死的通光：CIR / 固定 DIAM / FLAP
      var fromFile = hard || (sdD && sdD[d0]) || 0;
      draw[d0] = fromFile || Math.max(maxR[d0] * 1.06, h * 0.3);
      // 自动算出来的半口径不是物理孔径：Zemax 存的是它自己那一份光线包络（光阑面上是近轴光瞳半径），
      // 本页的光线只要走得更远，就得按本页的包络画，否则会画成「光线擦着镜片外面过去」。
      // 写死通光的面不动 —— 那是真挡光的，光线本来就被切在孔径上了。
      if (!hard && fromFile) draw[d0] = Math.max(draw[d0], maxR[d0] * 1.002);
    }
    /* 钳位只在「画出来的镜片面」之间做。两侧都是空气的面（光阑、平面虚面、像面）
       根本不画成镜片，拿它去限制邻面是没有意义的 —— 尼康 Z 50mm F1.8 S 的 S13 就是
       这样一个平面虚面，把 S14 的轮廓从它写死的 CIR 11.300 拉到 10.916，
       近摄结构的光线（11.016，本来在 CIR 之内）于是被画到了镜片外面。
       虚面的位置本来就是自由的（见 6.10），不能当成几何约束。
       跳过虚面之后要按「相邻的两个可画面」比，不能只比下标相邻的那一对，
       否则中间夹了虚面的两片镜片就没人管了。 */
    var drawnIdx = [];
    for (var dq = 0; dq < S.length; dq++)
      if (S[dq].isGlass || (dq > 0 && S[dq - 1].isGlass)) drawnIdx.push(dq);
    function extOf(j) {
      var e = draw[j];
      if (S[j].isGlass && j + 1 < S.length) e = Math.max(e, draw[j + 1]);
      if (j > 0 && S[j - 1].isGlass) e = Math.max(e, draw[j - 1]);
      return e;
    }
    for (var dk = 0; dk + 1 < drawnIdx.length; dk++) {
      var d1 = drawnIdx[dk], dn = drawnIdx[dk + 1];
      var A = S[d1], B = S[dn], zA = zv[d1], zB = zv[dn];
      var want = Math.max(draw[d1], draw[dn]);
      /* 超出自身画图半径的那一段按机械边缘平切（和 profile 的画法一致），不能拿球面一路延伸：
         鱼眼首片背面 R 18.2 / 半口径 18.16，延伸出去的球会「插进」首面，把首面从 40 夹回 35.09，
         可实际画出来那里是一圈平边，离首面还有 1.46 mm */
      // 平边也只延伸到本片的外径（同一片前后两面取大）：再往外没有材料，谈不上穿模
      var rA = draw[d1], rB = draw[dn], eA = extOf(d1), eB = extOf(dn);
      var gapAt = function (r) {
        if (r > eA + 1e-9 || r > eB + 1e-9) return 1;
        return (zB + safeSag(B, Math.min(r, rB))) - (zA + safeSag(A, Math.min(r, rA)));
      };
      if (gapAt(want) >= 0) continue;                       // 到最外圈都没穿模
      var N2 = 64, lo = 0, hi = want;
      for (var d2 = 1; d2 <= N2; d2++) {                    // 先粗扫出第一次穿模的区间
        var rr = want * d2 / N2;
        if (gapAt(rr) < 0) { hi = rr; lo = want * (d2 - 1) / N2; break; }
      }
      for (var d3 = 0; d3 < 30; d3++) { var mm = (lo + hi) / 2; if (gapAt(mm) >= 0) lo = mm; else hi = mm; }
      draw[d1] = Math.min(draw[d1], lo);
      draw[dn] = Math.min(draw[dn], lo);
    }

    // 入射段（CODE V VIE 的画法，见上）。放在画图半径定下来之后：Lref 要用到各面的半口径
    var imgR = 0;
    bundles.forEach(function (b) { b.rays.forEach(function (r) {
      var pe = r[r.length - 1];
      if (pe && Math.abs(pe[0] - sys.zImg) < 1e-6) imgR = Math.max(imgR, Math.abs(pe[1]));
    }); });
    var maxSd = imgR;
    for (var je = 0; je < S.length; je++) if (isFinite(draw[je])) maxSd = Math.max(maxSd, draw[je]);
    var lead = Math.max(0.10 * Math.max(Math.abs(sys.totalTrack), 1.2 * maxSd), 1e-6);
    var zEnter = -lead;
    entRays.forEach(function (e) {
      var D0 = e.D0, dist = lead;
      if (!D0) return;
      if (finiteObj) {                                     // P0 是物点：在交点前方、比 lead 还近时只回到物点
        var tObj = (e.P1[0] - e.P0[0]) * D0[0] + (e.P1[1] - e.P0[1]) * D0[1] + (e.P1[2] - e.P0[2]) * D0[2];
        if (tObj > 1e-12 && tObj < dist) dist = tObj;
      }
      e.poly[0] = [e.P1[2] - dist * D0[2], e.P1[1] - dist * D0[1]];
      if (e.poly[0][0] < zEnter) zEnter = e.poly[0][0];
    });

    /* 轮廓折线允许偏离真实面型多少（mm）。Layout 最多放大 40×：整图宽约等于 zImg − zEnter 再加两边留白，
       面板再宽也就 1600 px 上下，40× 时 1 mm 顶多 40·1600/span 像素；取 4e-6·span，最大放大下偏差仍 < 0.3 px。 */
    var tolP = Math.max(4e-6 * Math.max(sys.zImg - zEnter, 1), 1e-6);
    var elems = [];
    for (var i2 = 0; i2 < S.length; i2++) {
      if (!S[i2].isGlass || i2 + 1 >= S.length) continue;
      var sdA = draw[i2];
      var sdB = draw[i2 + 1];
      var sd = Math.max(sdA, sdB);
      elems.push({
        front: profile(S[i2], zv[i2], sdA, sd, tolP), back: profile(S[i2 + 1], zv[i2 + 1], sdB, sd, tolP), sd: sd,
        cemented: i2 > 0 && S[i2 - 1].isGlass
      });
    }
    return { elements: elems, bundles: bundles, maxR: maxR, drawSd: draw, fields: fieldsToDraw, zEnter: zEnter, lead: lead, byWvl: byWvl, sdStop: sys.sdStop };
  }

  function safeSag(s, r) {
    var z = sag(s, r * r);
    if (isFinite(z)) return z;
    for (var f = 0.999; f > 0.5; f -= 0.02) { z = sag(s, r * r * f * f); if (isFinite(z)) return z; }
    return 0;
  }
  /* 面型轮廓：自身通光内按矢高，超出部分按机械边缘平切（同光学制图习惯）。
     采样：半边先均分 20 段（和原来整面 41 点同密度），再逐段细分，直到折线离真实面型不超过 tol mm——
     Layout 能放大到 40×，均分的折线在强弯面边缘会差出几十像素，看得出一节节的折角。
     每段查 1/4、1/2、3/4 三处（只查中点会漏掉拐点两侧对称鼓出的 S 形段）。
     面型对 r 偶对称：只算 r ≥ 0 这一半再镜像，上下两半逐点一致。 */
  function profile(s, z0, ownSd, drawSd, tol) {
    var lim = Math.min(ownSd, drawSd);
    /* 画图半径超过了面型本身的定义域（球面 r > |R|，或圆锥根号下变负）：只在有效段上采样，
       再往外按机械边缘平切。safeSag 在定义域外是按 0.999 / 0.979 / … 倍缩半径回退的锯齿，
       自适应细分会把每一个齿都细细画出来（改小曲率半径而画图半孔径不变时就会碰到）。
       定义域是 [0, r*] 一整段（只有圆锥那个根号会出 NaN），二分找 r* 即可。 */
    if (!isFinite(sag(s, lim * lim))) {
      var okR = 0, badR = lim;
      for (var b = 0; b < 48; b++) { var mR = (okR + badR) / 2; if (isFinite(sag(s, mR * mR))) okR = mR; else badR = mR; }
      lim = okR;
    }
    var flat = drawSd > lim + 1e-9;
    var zEdge = z0 + safeSag(s, lim);
    if (!(tol > 0)) tol = 1e-3;
    var N0 = 20, MAXD = 9, half = [[0, safeSag(s, 0)]];
    function dev(ra, za, rb, zb, r, z) {                   // (r,z) 到弦的垂直距离
      var dr = rb - ra, dz = zb - za, len = Math.sqrt(dr * dr + dz * dz);
      return len > 0 ? Math.abs((z - za) * dr - (r - ra) * dz) / len : 0;
    }
    function seg(ra, za, rb, zb, d) {
      var rm = (ra + rb) / 2, zm = safeSag(s, rm);
      if (d < MAXD) {
        var r1 = (ra + rm) / 2, r3 = (rm + rb) / 2;
        var e = Math.max(dev(ra, za, rb, zb, rm, zm),
                         dev(ra, za, rb, zb, r1, safeSag(s, r1)), dev(ra, za, rb, zb, r3, safeSag(s, r3)));
        if (e > tol) { seg(ra, za, rm, zm, d + 1); seg(rm, zm, rb, zb, d + 1); return; }
      }
      half.push([rb, zb]);
    }
    for (var i = 1; i <= N0; i++) {
      var ra = lim * (i - 1) / N0, rb = lim * i / N0;
      seg(ra, half[half.length - 1][1], rb, safeSag(s, rb), 0);
    }
    var pts = [];
    if (flat) pts.push([zEdge, -drawSd]);
    for (var j = half.length - 1; j > 0; j--) pts.push([z0 + half[j][1], -half[j][0]]);
    for (j = 0; j < half.length; j++) pts.push([z0 + half[j][1], half[j][0]]);
    if (flat) pts.push([zEdge, drawSd]);
    return pts;
  }

  /* ================= 点列图 / 虚化光斑（Spot） =================
     镜头结构和像面都不动，只把物点前后移：对焦物距上是像差光斑，焦前 / 焦后是离焦光斑
     （虚化的形状就是它——猫眼、球差亮环、色边都从这里出来）。全部是几何追迹，
     400 µm 量级的离焦盘上衍射没有意义，不做。

     瞳采样在光阑面的归一化坐标里分层随机（抖动网格裁圆），每条光线都瞄准光阑，
     所以采样区就是光阑本身。谁把光线挡掉，决定了光斑的形状：
       · 有「写死的」真实通光（CIR / 固定 DIAM / FLAP，opt.sdAp）且面数够（门槛同 setvig：
         ≥4 个面且 ≥20%）→ 逐面裁剪，猫眼是真的；
       · 不够 → 退回 sys.vig 的渐晕系数（文件自带或「一键渐晕」算的），按视场取等效椭圆瞳，
         光斑只能是椭圆。调用方应把这件事标在图下面。
     瞳坐标用随机数是为了不出现网格伪影；种子固定，同样参数两次结果一样。 */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function hardApertures(sys, opt) {
    var S = sys.surfaces, n = S.length, out = new Array(n), cnt = 0;
    var sdAp = (opt.sdAp && opt.sdAp.length === n) ? opt.sdAp : null;
    for (var i = 0; i < n; i++) {
      var a = (i === sys.stopIdx) ? 0 : (S[i].sd || (sdAp && sdAp[i]) || 0);
      out[i] = a > 0 ? a : null;
      if (i < n - 1 && a > 0) cnt++;
    }
    return (cnt >= 4 && cnt >= 0.2 * n) ? out : null;
  }
  /* 视场 th 上瞳的椭圆（没有硬通光时用）：{cx, cy, ax, ay}，归一化光阑坐标 */
  function pupilEllipse(sys, th, lam) {
    var spY = pupilSpan(sys, th, lam, 'y');
    if (!spY) return null;
    var spX = pupilSpan(sys, th, lam, 'x', (spY.hi + spY.lo) / 2);
    if (!spX) return null;
    return { cx: (spX.hi + spX.lo) / 2, ax: (spX.hi - spX.lo) / 2, cy: (spY.hi + spY.lo) / 2, ay: (spY.hi - spY.lo) / 2 };
  }
  /* 瞄准表：同一（视场、物距）下「光阑归一化坐标 → 入瞳起点」是光滑映射，按主波长在
     极坐标粗网格（AIM_NR 圈 × AIM_NA 角）上精确瞄一遍，其余瞳点双线性插值。
     每条光线省掉 3~4 次部分追迹（实测瞄准占单条成本的 4/5）。波长间的差别是瞳像差的色差，
     远小于插值误差；Bokeh_Simulation 也只按主波长瞄。插值格子有一角瞄不到就退回逐条瞄。 */
  var AIM_NR = 8, AIM_NA = 24;
  /* 表里存的不是入瞳坐标本身，而是它减去一个仿射预测之后的残差。
     「光阑坐标 → 入瞳起点」= 仿射变换（主光线 + 雅可比）+ 很小的瞳像差残差；
     直接对坐标做角向线性插值，圆会被插成 AIM_NA 边形（离焦盘边缘肉眼可见的多边形就是它），
     而仿射部分对圆是精确的，只插残差，弦误差就只剩残差的那一点点。
     仿射系数由全部瞄成功的节点最小二乘拟合。 */
  function aimTable(sys, th, lam) {
    if (!sys.aiming) return null;
    var n = (AIM_NR + 1) * AIM_NA, ex = new Float64Array(n), ey = new Float64Array(n), ok = new Uint8Array(n);
    var us = new Float64Array(n), vs = new Float64Array(n);
    var sd = sys.sdStop * 0.9995;
    for (var i = 0; i <= AIM_NR; i++) {
      var r = i / AIM_NR;
      for (var j = 0; j < AIM_NA; j++) {
        var k = i * AIM_NA + j, phi = 2 * Math.PI * j / AIM_NA;
        us[k] = r * Math.cos(phi); vs[k] = r * Math.sin(phi);
        if (i === 0 && j > 0) { ex[k] = ex[0]; ey[k] = ey[0]; ok[k] = ok[0]; continue; }   // 圆心只有一个点
        var a = aim(sys, th, us[k] * sd, vs[k] * sd, lam);
        if (a) { ex[k] = a.ex; ey[k] = a.ey; ok[k] = 1; }
      }
    }
    // 最小二乘仿射：ex ≈ A[0] + A[1] u + A[2] v，ey ≈ B[0] + B[1] u + B[2] v
    var S = [0, 0, 0, 0, 0, 0], tx = [0, 0, 0], ty = [0, 0, 0], m = 0;   // S: n, Σu, Σv, Σuu, Σuv, Σvv
    for (k = 0; k < n; k++) {
      if (!ok[k] || (k > 0 && k % AIM_NA !== 0 && k < AIM_NA)) continue;      // 圆心的重复点只算一次
      var u = us[k], v = vs[k];
      S[0]++; S[1] += u; S[2] += v; S[3] += u * u; S[4] += u * v; S[5] += v * v;
      tx[0] += ex[k]; tx[1] += ex[k] * u; tx[2] += ex[k] * v;
      ty[0] += ey[k]; ty[1] += ey[k] * u; ty[2] += ey[k] * v; m++;
    }
    var A = [0, 0, 0], B = [0, 0, 0];
    if (m >= 3) {
      var M = [[S[0], S[1], S[2]], [S[1], S[3], S[4]], [S[2], S[4], S[5]]];
      var det = M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
      if (Math.abs(det) > 1e-18) {
        var inv = [
          [(M[1][1] * M[2][2] - M[1][2] * M[2][1]) / det, (M[0][2] * M[2][1] - M[0][1] * M[2][2]) / det, (M[0][1] * M[1][2] - M[0][2] * M[1][1]) / det],
          [(M[1][2] * M[2][0] - M[1][0] * M[2][2]) / det, (M[0][0] * M[2][2] - M[0][2] * M[2][0]) / det, (M[0][2] * M[1][0] - M[0][0] * M[1][2]) / det],
          [(M[1][0] * M[2][1] - M[1][1] * M[2][0]) / det, (M[0][1] * M[2][0] - M[0][0] * M[2][1]) / det, (M[0][0] * M[1][1] - M[0][1] * M[1][0]) / det]];
        for (i = 0; i < 3; i++) for (j = 0; j < 3; j++) { A[i] += inv[i][j] * tx[j]; B[i] += inv[i][j] * ty[j]; }
      }
    }
    for (k = 0; k < n; k++) if (ok[k]) { ex[k] -= A[0] + A[1] * us[k] + A[2] * vs[k]; ey[k] -= B[0] + B[1] * us[k] + B[2] * vs[k]; }
    return { ex: ex, ey: ey, ok: ok, A: A, B: B };
  }
  function aimLookup(tab, u, v) {
    var r = Math.sqrt(u * u + v * v); if (r > 1) r = 1;
    var phi = Math.atan2(v, u); if (phi < 0) phi += 2 * Math.PI;
    var fr = r * AIM_NR, i0 = Math.min(Math.floor(fr), AIM_NR - 1), a = fr - i0;
    var fp = phi / (2 * Math.PI) * AIM_NA, jf = Math.floor(fp), b = fp - jf, j0 = jf % AIM_NA, j1 = (j0 + 1) % AIM_NA;
    var k00 = i0 * AIM_NA + j0, k01 = i0 * AIM_NA + j1, k10 = k00 + AIM_NA, k11 = k01 + AIM_NA;
    var ok = tab.ok;
    if (!(ok[k00] && ok[k01] && ok[k10] && ok[k11])) return null;
    var w00 = (1 - a) * (1 - b), w01 = (1 - a) * b, w10 = a * (1 - b), w11 = a * b;
    var A = tab.A, B = tab.B;
    return { ex: A[0] + A[1] * u + A[2] * v + w00 * tab.ex[k00] + w01 * tab.ex[k01] + w10 * tab.ex[k10] + w11 * tab.ex[k11],
             ey: B[0] + B[1] * u + B[2] * v + w00 * tab.ey[k00] + w01 * tab.ey[k01] + w10 * tab.ey[k10] + w11 * tab.ey[k11] };
  }
  /* 一条瞳点 (u,v) 的光线追到像面。ap 非空按真实通光裁；tab 非空用瞄准表；返回 null = 被挡 */
  function spotRay(sys, th, u, v, lam, ap, tab) {
    var q = tab ? aimLookup(tab, u, v) : null;
    if (!q) q = pupilXY(sys, th, u, v, lam);
    if (!q) return null;
    var st = startRay(sys, th, q.ex, q.ey);
    var r = traceRay(sys, st.P, st.D, lam, false, undefined, !!ap, ap);
    if (!r.ok) return null;
    if (ap && r.apMax > 1.0000001) return null;
    if (Math.abs(r.D[2]) < 1e-12) return null;
    var t = (sys.zImg - r.P[2]) / r.D[2];
    return [r.P[0] + t * r.D[0], r.P[1] + t * r.D[1]];
  }
  function sysAtDepth(sys, opt, D) {
    var s = buildSystem(sys.surfaces, Object.assign({}, opt, { objDist: D }));
    s.vig = sys.vig;                              // 渐晕表跟结构走，不跟物距走
    return s;
  }
  /* 轴上物点在各物距处的几何离焦光斑外径（µm，红绿蓝合并）——给物距搜索用。
     沿光阑半径取一排光线，取像面上 |x| 的最大值 ×2。 */
  var BLUR_RGB = [0.620, 0.545, 0.465];
  function axialBlur(sys, opt, depths) {
    var ap = hardApertures(sys, opt), n = 400, out = [];
    for (var di = 0; di < depths.length; di++) {
      var s = sysAtDepth(sys, opt, depths[di]), best = 0, tab = aimTable(s, 0, BLUR_RGB[1]);
      for (var li = 0; li < BLUR_RGB.length; li++)
        for (var k = 0; k < n; k++) {
          var h = spotRay(s, 0, (k + 0.5) / n, 0, BLUR_RGB[li], ap, tab);
          if (h && Math.abs(h[0]) > best) best = Math.abs(h[0]);
        }
      out.push(2000 * best);
    }
    return out;
  }
  /* 求焦后（更远）/ 焦前（更近）两个物距，使轴上离焦光斑外径 = targetUm。
     在 u = 1/物距 上两轮网格 + 插值（离焦光斑直径近似 ∝ |u − u_f|），照 Bokeh_Simulation 的做法。
     无限远对焦只有焦前。返回 {focus, focusUm, back, backUm, backReached, front, frontUm, frontReached} */
  function defocusDepths(sys, opt, targetUm) {
    var Df = sys.objDist, efl = Math.abs(sys.efl), epd = sys.epd;
    var fin = isFinite(Df) && Df > 0;
    var uf = fin ? 1 / Df : 0;
    var du0 = (targetUm / 1000) / Math.max(efl * epd, 1e-9);
    var Dmin = fin ? Math.max(1, 0.03 * Math.min(Df, 1e5)) : Math.max(1, 3 * efl);
    var uMax = 1 / Dmin;
    var ks = []; for (var i = 0; i < 25; i++) ks.push(Math.pow(2, -3 + 6 * i / 24));
    var depthOf = function (u) { return u <= 0 ? Infinity : 1 / u; };
    var sides = fin ? { back: -1, front: 1 } : { front: 1 };
    var grid = {}, side;
    for (side in sides) {
      var dus = [];
      if (sides[side] < 0) { for (i = 0; i < ks.length; i++) if (uf - ks[i] * du0 > 0) dus.push(ks[i] * du0); dus.push(uf); }
      else { for (i = 0; i < ks.length; i++) if (uf + ks[i] * du0 < uMax) dus.push(ks[i] * du0); dus.push(uMax - uf); }
      dus.sort(function (a, b) { return a - b; });
      grid[side] = dus.filter(function (v, j, arr) { return j === 0 || v !== arr[j - 1]; });
    }
    var allu = [uf]; for (side in grid) for (i = 0; i < grid[side].length; i++) allu.push(uf + sides[side] * grid[side][i]);
    var b = axialBlur(sys, opt, allu.map(depthOf));
    var res = { focus: Df, focusUm: b[0], targetUm: targetUm };
    var pos = 1, brackets = {};
    for (side in grid) {
      var g = grid[side], bs = b.slice(pos, pos + g.length); pos += g.length;
      var idx = -1; for (i = 0; i < bs.length; i++) if (bs[i] >= targetUm) { idx = i; break; }
      if (idx < 0) {
        brackets[side] = null;
        res[side] = depthOf(uf + sides[side] * g[g.length - 1]); res[side + 'Um'] = bs[bs.length - 1]; res[side + 'Reached'] = false;
      } else brackets[side] = [idx === 0 ? [0, b[0]] : [g[idx - 1], bs[idx - 1]], [g[idx], bs[idx]]];
    }
    var fine = {}, us2 = [], order = [];
    for (side in brackets) if (brackets[side]) {
      var br = brackets[side], arr = [];
      for (i = 1; i < 13; i++) arr.push(br[0][0] + (br[1][0] - br[0][0]) * i / 13);
      fine[side] = arr; order.push(side);
      for (i = 0; i < arr.length; i++) us2.push(uf + sides[side] * arr[i]);
    }
    if (order.length) {
      var b2 = axialBlur(sys, opt, us2.map(depthOf)), p2 = 0;
      for (var oi = 0; oi < order.length; oi++) {
        side = order[oi];
        var pts = [brackets[side][0]];
        for (i = 0; i < fine[side].length; i++) pts.push([fine[side][i], b2[p2 + i]]);
        p2 += fine[side].length; pts.push(brackets[side][1]);
        var ii = pts.length - 1; for (i = 0; i < pts.length; i++) if (pts[i][1] >= targetUm) { ii = i; break; }
        var p0 = pts[Math.max(ii - 1, 0)], p1 = pts[ii];
        var du = (p1[1] === p0[1]) ? p1[0] : p0[0] + (targetUm - p0[1]) * (p1[0] - p0[0]) / (p1[1] - p0[1]);
        res[side] = depthOf(uf + sides[side] * du); res[side + 'Reached'] = true;
      }
      var chk = axialBlur(sys, opt, order.map(function (s2) { return res[s2]; }));
      for (oi = 0; oi < order.length; oi++) res[order[oi] + 'Um'] = chk[oi];
    }
    return res;
  }
  /* 点列图主入口。
       opt.spotDepths  [{D, role}]   物距（mm，Infinity = 无限远）及标签
       opt.spotFields  [deg]         视场角（三行共用同一组物方角度）
       opt.spotRays    每波长每视场的瞳点数（默认 2000）
       opt.spotLambdas 参与的波长下标（默认全部 opt.lambdas）
     返回 { depths:[{ D, role, fields:[{ th, cx, cy, diam, rms, T, pts:[Float32Array …] }] }],
            lambdas:[nm…], primary, nRays, vigMode:'aperture'|'ellipse' }
     cx,cy = 主光线落点；diam = 全部波长落点离主光线的最大距离 ×2（µm）；
     rms = 主波长落点对自身质心的 RMS（µm）；T = 主波长通过率。pts 里是各波长的 (x,y) 交错，mm。 */
  /* ---------- 采样：分层随机瞳点；成像：落点散点（普通点列图） ----------
     瞳面在光阑归一化坐标上取抖动网格裁圆（分层随机，种子固定、可复现），每条光线追到像面
     记一个落点。画的时候每个落点点亮一个像素（各波长按颜色叠加），就是 Zemax / CODE V
     那种点列图，只是点数按档位给到几万到几十万。不做衍射，也不做面积铺能量。
     统计口径：T = 主波长下圆内瞳点的通过率；D = 全部波长落点离主光线的最大距离 ×2；
     rms = 主波长落点对自身质心的 RMS。 */
  function spotPrepare(sys, opt) {
    var wl = opt.lambdas, pri = opt.primary || 0;
    var use = opt.spotLambdas || wl.map(function (_, i) { return i; });
    var fields = opt.spotFields, depths = opt.spotDepths, lam0 = wl[pri].nm / 1000;
    var ap = hardApertures(sys, opt), nAp = 0;
    if (ap) for (var q = 0; q + 1 < ap.length; q++) if (ap[q]) nAp++;
    var priPos = use.indexOf(pri); if (priPos < 0) priPos = 0;
    var R = opt.spotRays || 50000;
    var ctx = { ap: ap, use: use, lam: use.map(function (k) { return wl[k].nm / 1000; }), priPos: priPos,
                lambdas: use.map(function (k) { return wl[k].nm; }), vigMode: ap ? 'aperture' : 'ellipse',
                nAp: nAp, nSur: sys.surfaces.length, R: R, nRays: 0, depths: [] };
    for (var di = 0; di < depths.length; di++) {
      var s = sysAtDepth(sys, opt, depths[di].D), row = { D: depths[di].D, role: depths[di].role, s: s, fields: [] };
      for (var fi = 0; fi < fields.length; fi++) {
        var th = fields[fi], tab = aimTable(s, th, lam0);
        var ch = spotRay(s, th, 0, 0, lam0, null, tab) || [0, 0];
        row.fields.push({ th: th, tab: tab, ell: ap ? null : pupilEllipse(s, th, lam0), cx: ch[0], cy: ch[1], grids: [] });
      }
      ctx.depths.push(row);
    }
    return ctx;
  }
  function spotSeed(di, fi, li) { return 0x5eed + di * 7919 + fi * 104729 + li * 1299709; }
  // Directly replay a cell of the full stratified grid for GPU validation.
  function spotSample(ctx, di, fi, li, cell) {
    var side = Math.max(4, Math.round(Math.sqrt(ctx.R * 4 / Math.PI)));
    var rnd = mulberry32(spotSeed(di, fi, li) + Math.imul(2 * cell, 0x6D2B79F5));
    var u = -1 + (Math.floor(cell / side) + rnd()) * 2 / side, v = -1 + (cell % side + rnd()) * 2 / side;
    if (u * u + v * v > 1) return { status: -1 };
    var row = ctx.depths[di], f = row.fields[fi], ell = f.ell;
    if (ell) {
      var x = (u - ell.cx) / ell.ax, y = (v - ell.cy) / ell.ay;
      if (x * x + y * y > 1) return { status: -2 };
    }
    var hit = spotRay(row.s, f.th, u, v, ctx.lam[li], ctx.ap, f.tab);
    return { status: hit ? 1 : 0, hit: hit };
  }
  /* 追一个（物距 × 视场 × 波长）：约 R 个分层随机瞳点。结果存进 ctx，也返回。 */
  function spotTrace(ctx, di, fi, li) {
    var row = ctx.depths[di], F = row.fields[fi], lam = ctx.lam[li];
    var side = Math.max(4, Math.round(Math.sqrt(ctx.R * 4 / Math.PI)));
    var rnd = mulberry32(spotSeed(di, fi, li));
    var cap = side * side, xs = new Float32Array(cap), ys = new Float32Array(cap), n = 0, nIn = 0;
    /* 成批追迹（12-13）：瞳点照原顺序攒 CH 条一批，瞄准仍逐条查表（aimLookup，查不到才逐条瞄准），追迹成批；
       每条光线和逐条的 spotRay 逐位相同，落点按原顺序写进 xs / ys */
    var ap = ctx.ap, CH = 4096, B = batchBind(row.s, [lam]), cEX = new Float64Array(CH), cEY = new Float64Array(CH);
    var cLI = new Int32Array(CH), O = batchOut(CH), nc = 0;
    var flush = function () {
      B.launch(F.th, nc, cEX, cEY, cLI, !!ap, ap, O);
      for (var k = 0; k < nc; k++) {
        if (!O.OK[k] || (ap && O.APM[k] > 1.0000001)) continue;
        xs[n] = O.X[k]; ys[n] = O.Y[k]; n++;
      }
      nc = 0;
    };
    for (var i = 0; i < side; i++) for (var j = 0; j < side; j++) {
      var u = -1 + (i + rnd()) * 2 / side, v = -1 + (j + rnd()) * 2 / side;
      if (u * u + v * v > 1) continue;
      nIn++;
      if (F.ell) { var eu = (u - F.ell.cx) / F.ell.ax, ev = (v - F.ell.cy) / F.ell.ay; if (eu * eu + ev * ev > 1) continue; }
      ctx.nRays++;
      var q = F.tab ? aimLookup(F.tab, u, v) : null;
      if (!q) q = pupilXY(row.s, F.th, u, v, lam);
      if (!q) continue;
      cEX[nc] = q.ex; cEY[nc] = q.ey; nc++;
      if (nc === CH) flush();
    }
    if (nc) flush();
    var g = { xs: xs.subarray(0, n), ys: ys.subarray(0, n), n: n, nIn: nIn };
    F.grids[li] = g;
    return g;
  }
  function spotStats(ctx, di, fi) {
    var F = ctx.depths[di].fields[fi], G = F.grids, P = G[ctx.priPos];
    var rmax2 = 0, sx = 0, sy = 0, sxx = 0, syy = 0;
    for (var li = 0; li < G.length; li++) {
      var g = G[li]; if (!g) continue;
      for (var k = 0; k < g.n; k++) {
        var dx = g.xs[k] - F.cx, dy = g.ys[k] - F.cy, d2 = dx * dx + dy * dy;
        if (d2 > rmax2) rmax2 = d2;
      }
    }
    var rms = 0, T = 0;
    if (P && P.n) {
      for (k = 0; k < P.n; k++) { sx += P.xs[k]; sy += P.ys[k]; sxx += P.xs[k] * P.xs[k]; syy += P.ys[k] * P.ys[k]; }
      var mx = sx / P.n, my = sy / P.n;
      rms = 1000 * Math.sqrt(Math.max(0, sxx / P.n - mx * mx + syy / P.n - my * my));
      T = P.nIn ? P.n / P.nIn : 0;
    }
    return { th: F.th, cx: F.cx, cy: F.cy, diam: 2000 * Math.sqrt(rmax2), rms: rms, T: T };
  }
  /* 把一格的落点点到 W×W 的 RGB 计数图上（每个落点 = 它所在的那个像素 +1，按波长颜色）。
     half = 格子半宽（mm）。白平衡：每通道除以 Σ w·c，让无渐晕的均匀盘是白的、色边才是色差。 */
  function spotRaster(ctx, di, fi, half, W, colors, weights) {
    var F = ctx.depths[di].fields[fi], acc = new Float32Array(W * W * 3);
    var scl = (W / 2) / half, S = [0, 0, 0];
    for (var li = 0; li < colors.length; li++) for (var c = 0; c < 3; c++) S[c] += weights[li] * colors[li][c];
    for (li = 0; li < F.grids.length; li++) {
      var g = F.grids[li]; if (!g) continue;
      var w = weights[li];
      var cr = colors[li][0] * w / Math.max(S[0], 1e-6), cg = colors[li][1] * w / Math.max(S[1], 1e-6), cb = colors[li][2] * w / Math.max(S[2], 1e-6);
      for (var k = 0; k < g.n; k++) {
        var px = Math.floor((g.xs[k] - F.cx) * scl + W / 2), py = Math.floor((F.cy - g.ys[k]) * scl + W / 2);
        if (px < 0 || py < 0 || px >= W || py >= W) continue;
        var o = (py * W + px) * 3;
        acc[o] += cr; acc[o + 1] += cg; acc[o + 2] += cb;
      }
    }
    return acc;
  }
  /* 一次性封装（命令行 / 校验用）：全部追完，返回每格统计和各波长的角点。 */
  function spotDiagram(sys, opt) {
    var ctx = spotPrepare(sys, opt);
    var out = { depths: [], lambdas: ctx.lambdas, primary: ctx.priPos, R: ctx.R, vigMode: ctx.vigMode, nRays: 0 };
    for (var di = 0; di < ctx.depths.length; di++) {
      var row = { D: ctx.depths[di].D, role: ctx.depths[di].role, fields: [] };
      for (var fi = 0; fi < ctx.depths[di].fields.length; fi++) {
        for (var li = 0; li < ctx.lam.length; li++) spotTrace(ctx, di, fi, li);
        row.fields.push(Object.assign({ grids: ctx.depths[di].fields[fi].grids }, spotStats(ctx, di, fi)));
      }
      out.depths.push(row);
    }
    out.nRays = ctx.nRays;
    return out;
  }

  /* ================= 相对照度（Relative Illumination）=================
     参考 CODE V 官方宏 Relillum.seq / TRA_1FLD 的物理口径（朗伯物源）：
       像面照度 E(h) = T(h) · Ω'_proj(h)，其中 Ω'_proj 是出瞳在像面上的投影立体角（sr）。
       对平坦像面（法向 +z），像空间光线方向余弦 (L', M', N') 满足 dΩ' = dL' dM' / N'、
       投影因子 cos θ' = N'，两者相消，于是
         Ω'_proj = ∬_通光出瞳 dL' dM'
       恰好等于通过系统的光线束在像空间方向余弦平面 (L', M') 上张成的有效面积。
       它天然同时包含 cos⁴θ 自然暗角、像方远心度、光瞳像差（如广角逆焦出瞳放大补偿）与
       猫眼机械渐晕。不计各牌号体吸收与单层 MgF₂ 假设镀膜（实测与 CODE V 完整 TRA_1FLD
       差 ≤ 0.6%，与纯几何投影立体角比值 ^out(5) 差 ≤ 0.3%）。
     通光裁剪与 Spot / 一键渐晕统一：
       · 满足 hardApertures 门槛（写死通光 ≥4 面且 ≥20%）时逐面按真实通光裁剪（猫眼形状准确，
         收光圈自动生效）；
       · 不足时退回当前渐晕表的等效椭圆瞳（并遵守 LDM 表中手填的硬半孔径）。
     对称性优化：轴对称系统在 Y 视场上关于 x = 0 严格镜像，仅追右半瞳 a ≥ 0 再乘 2（快一倍、
     无近似）；边缘格元用 1 − apMax 线性裁剪四边形（Sutherland-Hodgman），二阶精度。
     opt.riFields : [deg…] 视场角列表（省去则按 0…maxFov 等分 opt.nRiField || 21 点；
                    收起状态只传 [0, maxTh] 两点即可，约 2–7 ms）
     opt.riNrd    : 瞳直径方向网格数（默认 32，对齐 Relillum.seq）
     返回 { rows: [{ field, imgH, psa, ri, ev, chiefDeg }…], vigMode: 'aperture'|'ellipse',
            nAp, nSur, nrd, lamNm, psa0, hMax }
     ------------------------------------------------------------------ */
  function relativeIllumination(sys, opt) {
    var wl = opt.lambdas, pri = opt.primary || 0;
    var lamNm = wl[pri].nm, lam = lamNm / 1000;
    var nrd = Math.max(8, opt.riNrd || 32);
    if (nrd & 1) nrd++;                                    // 取偶数，保证 a = 0 落在格线上
    var ap = hardApertures(sys, opt), nAp = 0;
    if (ap) for (var q = 0; q + 1 < ap.length; q++) if (ap[q]) nAp++;
    var fields;
    if (opt.riFields && opt.riFields.length) {
      fields = opt.riFields.slice();
    } else {
      var nF = Math.max(2, opt.nRiField || 21), thMax = opt.maxFov || 0;
      fields = [];
      for (var fi0 = 0; fi0 < nF; fi0++) fields.push(thMax * fi0 / (nF - 1));
    }
    var BB = batchBind(sys, [lam]);
    BB.prepRefs(fields, [lam]);

    var step = 2 / nrd, half = nrd >> 1, GY = nrd + 1;
    var lim = 1 + 1.5 * step, lim2 = lim * lim;
    var fullGX = nrd + 1, maxTot = fullGX * GY;
    var O = batchOut(maxTot);
    var tEX = new Float64Array(maxTot), tEY = new Float64Array(maxTot), tLI = new Int32Array(maxTot);
    var tMap = new Int32Array(maxTot);
    var pass = new Uint8Array(maxTot), traced = new Uint8Array(maxTot);
    var DX = new Float64Array(maxTot), DY = new Float64Array(maxTot), APMAX = new Float64Array(maxTot);

    function triArea(x0, y0, x1, y1, x2, y2) {
      return 0.5 * Math.abs((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0));
    }

    /* 紧凑残差瞄准表（半瞳 8×13 = 105 点 / 全瞳 8×24 = 193 点）：批量瞄准 + 仿射残差双线性插值 */
    function buildRiAimTab(th, cx, cy, ax, ay, sym) {
      if (!sys.aiming) return null;
      var NR = 8, NA = sym ? 13 : 24, m = 1 + NR * NA;
      var tUA = new Float64Array(m), tUB = new Float64Array(m);
      var aEX = new Float64Array(m), aEY = new Float64Array(m), aOK = new Uint8Array(m);
      tUA[0] = cx; tUB[0] = cy;
      var i, j, k, r, phi;
      for (i = 1; i <= NR; i++) {
        r = (i / NR) * lim;
        for (j = 0; j < NA; j++) {
          k = 1 + (i - 1) * NA + j;
          phi = sym ? (-Math.PI / 2 + Math.PI * j / (NA - 1)) : (2 * Math.PI * j / NA);
          tUA[k] = cx + ax * r * Math.cos(phi);
          tUB[k] = cy + ay * r * Math.sin(phi);
        }
      }
      BB.pupil(th, lam, m, tUA, tUB, aEX, aEY, aOK);
      var n2 = (NR + 1) * NA;
      var ex = new Float64Array(n2), ey = new Float64Array(n2), ok = new Uint8Array(n2);
      var us = new Float64Array(n2), vs = new Float64Array(n2);
      var S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, S5 = 0;
      var tx0 = 0, tx1 = 0, tx2 = 0, ty0 = 0, ty1 = 0, ty2 = 0;
      for (i = 0; i <= NR; i++) {
        r = (i / NR) * lim;
        for (j = 0; j < NA; j++) {
          var k2 = i * NA + j, k1 = i === 0 ? 0 : (1 + (i - 1) * NA + j);
          phi = sym ? (-Math.PI / 2 + Math.PI * j / (NA - 1)) : (2 * Math.PI * j / NA);
          var u = cx + ax * r * Math.cos(phi), v = cy + ay * r * Math.sin(phi);
          us[k2] = u; vs[k2] = v; ex[k2] = aEX[k1]; ey[k2] = aEY[k1]; ok[k2] = aOK[k1];
          if (ok[k2] && (i > 0 || j === 0)) {
            S0++; S1 += u; S2 += v; S3 += u * u; S4 += u * v; S5 += v * v;
            tx0 += ex[k2]; tx1 += u * ex[k2]; tx2 += v * ex[k2];
            ty0 += ey[k2]; ty1 += u * ey[k2]; ty2 += v * ey[k2];
          }
        }
      }
      var det = S0 * (S3 * S5 - S4 * S4) - S1 * (S1 * S5 - S4 * S2) + S2 * (S1 * S4 - S3 * S2);
      if (S0 < 6 || Math.abs(det) < 1e-18) return null;
      var solve3 = function (b0, b1, b2) {
        return [
          (b0 * (S3 * S5 - S4 * S4) - S1 * (b1 * S5 - S4 * b2) + S2 * (b1 * S4 - S3 * b2)) / det,
          (S0 * (b1 * S5 - S4 * b2) - b0 * (S1 * S5 - S4 * S2) + S2 * (S1 * b2 - b1 * S2)) / det,
          (S0 * (S3 * b2 - b1 * S4) - S1 * (S1 * b2 - b1 * S2) + b0 * (S1 * S4 - S3 * S2)) / det
        ];
      };
      var A = solve3(tx0, tx1, tx2), B = solve3(ty0, ty1, ty2);
      for (k = 0; k < n2; k++) if (ok[k]) {
        ex[k] -= A[0] + A[1] * us[k] + A[2] * vs[k];
        ey[k] -= B[0] + B[1] * us[k] + B[2] * vs[k];
      }
      return { NR: NR, NA: NA, sym: sym, A: A, B: B, ex: ex, ey: ey, ok: ok };
    }

    function psaForField(th, ell) {
      var cx = ell ? ell.cx : 0, cy = ell ? ell.cy : 0;
      var ax = ell ? ell.ax : 1, ay = ell ? ell.ay : 1;
      if (ax <= 1e-9 || ay <= 1e-9) return 0;
      var sym = Math.abs(cx) < 1e-9;
      var GX = sym ? (half + 1) : (nrd + 1), nx = sym ? half : nrd, tot = GX * GY;
      var tab = buildRiAimTab(th, cx, cy, ax, ay, sym);
      var epH = sys.epd / 2;

      var i, j, k, a, b, u, v, r2, q;
      var tn = 0;
      for (j = 0; j < GY; j++) {
        b = -1 + j * step;
        for (i = 0; i < GX; i++) {
          a = sym ? (i * step) : (-1 + i * step);
          k = j * GX + i;
          tMap[k] = -1; pass[k] = 0; traced[k] = 0;
          r2 = a * a + b * b;
          if (r2 > lim2) continue;
          u = cx + ax * a; v = cy + ay * b;
          if (!sys.aiming) {
            q = { ex: u * epH, ey: v * epH };
          } else if (tab) {
            var r = Math.sqrt(r2), fr = r / lim * tab.NR;
            var ir = Math.min(tab.NR - 1, Math.floor(fr)), tr = fr - ir;
            var phi = Math.atan2(b, a), ia, ia1, ta;
            if (sym) {
              var fa = (phi + Math.PI / 2) / Math.PI * (tab.NA - 1);
              ia = Math.min(tab.NA - 2, Math.max(0, Math.floor(fa)));
              ia1 = ia + 1; ta = fa - ia;
            } else {
              if (phi < 0) phi += 2 * Math.PI;
              var fa2 = phi / (2 * Math.PI) * tab.NA;
              ia = Math.floor(fa2) % tab.NA;
              ia1 = (ia + 1) % tab.NA; ta = fa2 - Math.floor(fa2);
            }
            var k00 = ir * tab.NA + ia, k01 = ir * tab.NA + ia1;
            var k10 = (ir + 1) * tab.NA + ia, k11 = (ir + 1) * tab.NA + ia1;
            if (tab.ok[k00] && tab.ok[k01] && tab.ok[k10] && tab.ok[k11]) {
              var w00 = (1 - tr) * (1 - ta), w01 = (1 - tr) * ta, w10 = tr * (1 - ta), w11 = tr * ta;
              q = {
                ex: tab.A[0] + tab.A[1] * u + tab.A[2] * v + w00 * tab.ex[k00] + w01 * tab.ex[k01] + w10 * tab.ex[k10] + w11 * tab.ex[k11],
                ey: tab.B[0] + tab.B[1] * u + tab.B[2] * v + w00 * tab.ey[k00] + w01 * tab.ey[k01] + w10 * tab.ey[k10] + w11 * tab.ey[k11]
              };
            } else {
              q = pupilXY(sys, th, u, v, lam);
            }
          } else {
            q = pupilXY(sys, th, u, v, lam);
          }
          if (q) { tEX[tn] = q.ex; tEY[tn] = q.ey; tLI[tn] = 0; tMap[k] = tn; tn++; }
        }
      }
      if (!tn) return 0;
      BB.launch(th, tn, tEX, tEY, tLI, !!ap, ap, O);

      for (j = 0; j < GY; j++) {
        b = -1 + j * step;
        for (i = 0; i < GX; i++) {
          a = sym ? (i * step) : (-1 + i * step);
          k = j * GX + i;
          var t = tMap[k];
          if (t < 0 || !O.OK[t]) continue;
          traced[k] = 1; DX[k] = O.DX[t]; DY[k] = O.DY[t];
          var rA = Math.sqrt(a * a + b * b);
          var apR = ap ? Math.max(rA, O.APM[t]) : rA;
          APMAX[k] = apR;
          if (apR <= 1.0000001) pass[k] = 1;
        }
      }

      var psa = 0, ks = [0, 0, 0, 0];
      for (j = 0; j < nrd; j++) {
        for (i = 0; i < nx; i++) {
          var c00 = j * GX + i, c10 = c00 + 1, c11 = c00 + GX + 1, c01 = c00 + GX;
          var np = pass[c00] + pass[c10] + pass[c11] + pass[c01];
          if (!np) continue;
          if (np === 4) {
            psa += triArea(DX[c00], DY[c00], DX[c10], DY[c10], DX[c11], DY[c11])
                 + triArea(DX[c00], DY[c00], DX[c11], DY[c11], DX[c01], DY[c01]);
          } else if (traced[c00] && traced[c10] && traced[c11] && traced[c01]) {
            ks[0] = c00; ks[1] = c10; ks[2] = c11; ks[3] = c01;
            var px = [], py = [];
            for (var e = 0; e < 4; e++) {
              var ka = ks[e], kb = ks[(e + 1) & 3];
              var fa = 1 - APMAX[ka], fb = 1 - APMAX[kb];
              if (fa >= 0) { px.push(DX[ka]); py.push(DY[ka]); }
              if ((fa >= 0) !== (fb >= 0)) {
                var w = fa / (fa - fb);
                px.push(DX[ka] + w * (DX[kb] - DX[ka]));
                py.push(DY[ka] + w * (DY[kb] - DY[ka]));
              }
            }
            for (var m = 1; m + 1 < px.length; m++) {
              psa += triArea(px[0], py[0], px[m], py[m], px[m + 1], py[m + 1]);
            }
          } else if (np === 3) {
            ks[0] = c00; ks[1] = c10; ks[2] = c11; ks[3] = c01;
            var ux = [], uy = [];
            for (var u2 = 0; u2 < 4; u2++) if (pass[ks[u2]]) { ux.push(DX[ks[u2]]); uy.push(DY[ks[u2]]); }
            psa += triArea(ux[0], uy[0], ux[1], uy[1], ux[2], uy[2]);
          }
        }
      }
      return sym ? 2 * psa : psa;
    }

    var rows = [], hMax = 0, psa0 = 0;
    for (var fi = 0; fi < fields.length; fi++) {
      var th = fields[fi];
      var ca = aim(sys, th, 0, 0, lam) || pupilXY(sys, th, 0, 0, lam);
      var cr = ca ? rayAt(sys, th, ca.ex, ca.ey, lam) : null;
      var imgH = cr ? Math.abs(cr.P[1] + (sys.zImg - cr.P[2]) / cr.D[2] * cr.D[1]) : 0;
      var chiefDeg = cr ? Math.acos(Math.min(1, Math.max(-1, cr.D[2]))) * 180 / Math.PI : 0;
      if (imgH > hMax) hMax = imgH;
      var ell = ap ? null : pupilEllipse(sys, th, lam);
      var psa = (!ap && !ell) ? 0 : psaForField(th, ell);
      if (fi === 0) psa0 = psa;
      rows.push({ field: th, imgH: imgH, psa: psa, ri: 0, ev: -Infinity, chiefDeg: chiefDeg });
    }
    for (fi = 0; fi < rows.length; fi++) {
      var ri = psa0 > 0 ? rows[fi].psa / psa0 : 0;
      rows[fi].ri = ri;
      rows[fi].ev = ri > 0 ? Math.log(ri) / Math.LN2 : -Infinity;
    }
    return {
      rows: rows, vigMode: ap ? 'aperture' : 'ellipse', nAp: nAp, nSur: sys.surfaces.length,
      nrd: nrd, lamNm: lamNm, psa0: psa0, hMax: hMax
    };
  }

  return {
    // 核对用的开关（tools/batchcheck.js）：batch = 成批追迹，newton = 视场角先试二元牛顿。关掉后结果必须分别和开着时逐位相同 / 在容差内
    _cfg: function (o) { if (o.batch !== undefined) BATCH = !!o.batch; if (o.newton !== undefined) ANGN = !!o.newton; return { batch: BATCH, newton: ANGN }; },
    batchBind: batchBind, batchOut: batchOut, launchAp: launchAp, setVigScalar: setVigScalar,
    vigToStop: vigToStop, vigToCodeV: vigToCodeV,
    spotSample: spotSample, spotDiagram: spotDiagram, spotPrepare: spotPrepare, spotTrace: spotTrace, spotStats: spotStats, spotRaster: spotRaster,
    relativeIllumination: relativeIllumination,
    _aimLookup: aimLookup,
    defocusDepths: defocusDepths, axialBlur: axialBlur, hardApertures: hardApertures,
    CATALOG: CATALOG, FORMULA: FORMULA, makeGlass: makeGlass, parsePrescription: parsePrescription,
    glassCount: glassCount, glassNames: glassNames, glassCatalogs: glassCatalogs, parseMaterial: parseMaterial,
    paraxFromObject: paraxFromObject, pupilSpan: pupilSpan,
    buildSystem: buildSystem, firstOrder: firstOrder, traceRay: traceRay, launch: launch, aim: aim,
    startRay: startRay,
    mtfVsField: mtfVsField, mtfFieldList: mtfFieldList, sysPack: sysPack, sysUnpack: sysUnpack,
    diffractionMTF: diffractionMTF, angleForHeight: angleForHeight, layoutGeometry: layoutGeometry, pupilSpan: pupilSpan,
    setVig: setVig, pupilGrid: pupilGrid, sag: sag, pupilXY: pupilXY, aberrations: aberrations, chiefHeight: chiefHeight, rayFan: rayFan
  };
})();

if (typeof module !== 'undefined') module.exports = OPT;
