/* ===================================================================
   lensio.js — 镜头文件 → 镜头记录
   支持 CODE V .seq 与 Zemax .zmx（含多重结构、渐晕系数、非球面、有限物距）
   浏览器和 Node 共用同一份代码：网页里拖入文件走它，tools/zmx2lens.js 批量也走它
   =================================================================== */
var LENSIO = (function () {
  'use strict';

  var PAL = ['#DE4A4A', '#C08E1A', '#2F9945', '#2596D6', '#8654E0', '#7A8892'];
  /* 牌号查得到吗：由调用方注入（网页里是 OPT 的玻璃库，tools/zmx2lens.js 也加载同一份）。
     zmx 的 GLAS 行除了牌号还记了 nd / νd / ΔPg,F；牌号在内置库里查不到时（老牌号，比如已停产的
     SCHOTT SFS3），就用文件自己记的这组数当模型玻璃——否则内核会把整片当空气，一阶量整个错掉
     （尼康 AF 85mm F1.8 曾因此 EFL 算成 53.9、后截距为负，AI-S 135mm F2.8 算成 EFL 1056）。 */
  /* 回调也可以返回 {nd, vd, cat, sub}：同名牌号在几家目录里都有时（LAF2 在 SCHOTT 和 HOYA 都有、色散不同），
     内置库按自己的目录顺序取第一个，Zemax 却按文件 GCAT 行的顺序取——两边不是同一块玻璃。
     这时拿文件 GLAS 行记的 nd / νd 去对，换成对得上的 `牌号_目录`（见 pickCatalog）。 */
  var glassKnown = null;
  function setGlassCheck(fn) { glassKnown = (typeof fn === 'function') ? fn : null; }
  var CATS = ['SCHOTT', 'OHARA', 'HOYA', 'HIKARI', 'CDGM', 'SUMITA', 'NHG', 'NIKON', 'CHINA', 'CORNFR', 'CHANCE',
              'CORNING', 'HERAEUS', 'KODAK', 'MITSUI', 'OSAKA', 'PILKINGTON', 'SPECIAL', 'ZEON'];
  function ckey(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  // 目录版本差（1e-4 量级）的修正范围：'offset' 只修带偏移解的玻璃，'all' 全修，'' 不修。见 parseZmx 里用到它的地方
  var REVFIX = 'offset';
  function setRevFix(m) { REVFIX = m; }
  function glassMatch(g, v) { return Math.abs(g.nd - v.nd) <= 2e-5 && Math.abs(g.vd - v.vd) <= 0.02; }
  function pickCatalog(v, gcat) {
    var order = [];
    gcat.forEach(function (g) { var gk = ckey(g); CATS.forEach(function (c) { if (gk.indexOf(ckey(c)) >= 0 && order.indexOf(c) < 0) order.push(c); }); });
    CATS.forEach(function (c) { if (order.indexOf(c) < 0) order.push(c); });
    for (var i = 0; i < order.length; i++) {
      var g = glassKnown(v.name + '_' + order[i]);
      if (g && typeof g === 'object' && !g.sub && ckey(g.cat) === ckey(order[i]) && glassMatch(g, v)) return { name: v.name + '_' + order[i], g: g };
    }
    return null;
  }
  // 牌号在文件 GCAT 列的目录里（内置库也有的那几家）第一次出现在哪一家——Zemax 就用那一块
  function inGcat(name, gcat) {
    var order = [];
    gcat.forEach(function (g) { var gk = ckey(g); CATS.forEach(function (c) { if (gk.indexOf(ckey(c)) >= 0 && order.indexOf(c) < 0) order.push(c); }); });
    for (var i = 0; i < order.length; i++) {
      var g = glassKnown(name + '_' + order[i]);
      if (g && typeof g === 'object' && !g.sub && ckey(g.cat) === ckey(order[i])) return { name: name + '_' + order[i], g: g };
    }
    return null;
  }
  function num(s) { var v = parseFloat(s); return isFinite(v) ? v : null; }
  function fmt(v) { return String(Number(v.toPrecision(12))); }

  /* ---------- 字节 → 文本：认 UTF-16LE/BE BOM，其余按 UTF-8 ----------
     Zemax 存的 .zmx 多数是 UTF-16LE 带 BOM，CODE V .seq 一般是 ASCII */
  function decode(buf) {
    var u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return dec16(u8, 2, true);
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return dec16(u8, 2, false);
    // 没有 BOM 但偶数位大量为 0 → 也当 UTF-16LE
    var zero = 0, n = Math.min(u8.length, 512);
    for (var i = 1; i < n; i += 2) if (u8[i] === 0) zero++;
    if (n > 16 && zero > n / 4) return dec16(u8, 0, true);
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(u8);
    return Buffer.from(u8).toString('utf8');
  }
  function dec16(u8, off, le) {
    var out = '', chunk = [];
    for (var i = off; i + 1 < u8.length; i += 2) {
      chunk.push(le ? (u8[i] | (u8[i + 1] << 8)) : ((u8[i] << 8) | u8[i + 1]));
      if (chunk.length > 8192) { out += String.fromCharCode.apply(null, chunk); chunk = []; }
    }
    return out + String.fromCharCode.apply(null, chunk);
  }

  function parseSeq(text) {
    var numGlass = [];                                  // CODE V 数字式玻璃，读完要提示
    var raw = String(text).replace(/\r/g, '').split('\n');
    var lines = [], buf = '';                       // 处理行尾 & 续行
    raw.forEach(function (l) {
      var t = l.replace(/\s+$/, '');
      if (/&$/.test(t)) { buf += t.slice(0, -1) + ' '; return; }
      lines.push(buf + t); buf = '';
    });
    if (buf) lines.push(buf);
  
    var out = { rows: [], stop: 0, warn: [] }, cur = null, inAsp = false, done = false;
  
    /* 面上的特殊面型在读完整个面以后才拼进 asph 那一栏：
         SPS ODD Rn + SCO K / SCO ARn  → XODD Rn A1 … AN（CODE V 奇次多项式，第 n 项 = ARn·(r/Rn)^n，Rn 为 0 时不归一化）
         DIF DOE + HOR / HWL / HCO Cj  → DOE M 1 a1 …（HCO 是 r^(2j) 的 OPD 系数（mm），相位 = 2π·OPD/λ₀，M = HOR） */
    function flush() {
      if (!cur) return;
      if (cur._odd) {
        var oa = cur._odd.a, on = oa.length - 1, os = [];
        for (var q = 1; q <= on; q++) os.push(String(oa[q] || 0));
        if (on > 0) { cur.asph = 'XODD ' + String(cur._odd.rn) + ' ' + os.join(' '); if (!cur.k) cur.k = '0'; }
      }
      if (cur._doe && cur._doe.c.length) {
        var lm = (cur._doe.hwl || 587.56) / 1e6, ds = [];
        for (var q2 = 1; q2 < cur._doe.c.length; q2++) ds.push(fmt(2 * Math.PI * (cur._doe.c[q2] || 0) / lm));
        cur.asph = (cur.asph ? cur.asph + ' ' : '') + 'DOE ' + fmt(cur._doe.hor) + ' 1 ' + ds.join(' ');
        if (!cur.k) cur.k = '0';
      }
      delete cur._odd; delete cur._doe;
      out.rows.push(cur); cur = null;
    }

    /* CODE V 多重结构（ZOO）记录：
         ZOO 5                      结构数
         ZOO TIT                    随后跟 TIT Z1 "…" 各结构名
         ZOO FNO v1 … vn            每结构一个值的系统项
         ZOO THI S12 v1 … vn        某面的厚度逐结构给值（S0 = 物面 = 物距）
         ZOO VUY F3 v1 … vn         某视场的渐晕系数逐结构给值
       另有 ZOO THC / GLC 之类是求解标记，不影响数值，跳过。 */
    function readZoo(tk, o) {
      o.zoo = o.zoo || {};
      var a = (tk[1] || '').toUpperCase();
      if (/^\d+$/.test(a)) { o.zoo.n = parseInt(a, 10); return; }
      if (a === 'TIT') return;                                    // 名字由后面的 TIT Zk 行给
      var b = (tk[2] || '').toUpperCase(), vals, mS, mF;
      if (/^[SF]\d+$/.test(b)) {
        vals = tk.slice(3).map(num);
        mS = /^S(\d+)$/.exec(b); mF = /^F(\d+)$/.exec(b);
        if (mS) {
          if (a === 'THI' || a === 'RDY' || a === 'CIR') {
            o.zoo[a] = o.zoo[a] || {};
            o.zoo[a][parseInt(mS[1], 10)] = vals;                  // 键是 CODE V 面号，S0 = 物面
          }
          return;
        }
        if (mF && (a === 'VUY' || a === 'VLY' || a === 'VUX' || a === 'VLX')) {
          o.zoo[a] = o.zoo[a] || {};
          o.zoo[a][parseInt(mF[1], 10) - 1] = vals;                // 键是视场序号 0 起
        }
        if (mF && (a === 'YIM' || a === 'YRI' || a === 'YAN')) {   // 按结构改视场（同 Zemax 的 YFIE）
          o.zoo.FLDF = o.zoo.FLDF || {};
          o.zoo.FLDF[parseInt(mF[1], 10) - 1] = vals.map(Math.abs);
        }
        return;
      }
      vals = tk.slice(2).map(num);
      if (a === 'FNO' || a === 'EPD') o.zoo[a] = vals;
    }
  
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].trim();
      if (!ln || ln[0] === '!') continue;
      var up = ln.toUpperCase();
      var tk = ln.split(/[\s;]+/).filter(function (x) { return x.length; });
      var key = tk[0].toUpperCase();
  
      if (key === 'TITLE') { out.title = ln.replace(/^TITLE\s*/i, '').replace(/^['"]|['"]$/g, ''); continue; }
      if (key === 'FNO') { out.fno = num(tk[1]); continue; }
      if (key === 'EPD') { out.epd = num(tk[1]); continue; }
      if (key === 'DIM') { out.dim = tk[1]; continue; }
      if (key === 'WL') { out.wl = tk.slice(1).map(num).filter(function (v) { return v; }); continue; }
      if (key === 'WTW') { out.wtw = tk.slice(1).map(num); continue; }
      if (key === 'REF') { out.ref = num(tk[1]); continue; }
      if (key === 'YRI' || key === 'YIM') { out.fieldMode = 'height'; out.fields = tk.slice(1).map(num); continue; }
      if (key === 'YAN') { out.fieldMode = 'angle'; out.fields = tk.slice(1).map(num); continue; }
      if (key === 'YOB') { out.warn.push('视场按物高 (YOB) 定义，本页暂不支持，已忽略'); continue; }
      if (key === 'SO') { var od = num(tk[2]); if (od !== null) out.objDist = od; continue; }
      if (key === 'VUY' || key === 'VLY' || key === 'VUX' || key === 'VLX') {
        out.vig = out.vig || {};
        out.vig[key.toLowerCase()] = tk.slice(1).map(num);
        continue;
      }
      if (key === 'ZOO') { readZoo(tk, out); continue; }
      if (key === 'TIT' && /^Z\d+$/i.test(tk[1] || '')) {
        out.zoo = out.zoo || {};
        (out.zoo.tit = out.zoo.tit || [])[parseInt(tk[1].slice(1), 10) - 1] =
          ln.replace(/^TIT\s+Z\d+\s*/i, '').replace(/^['"]|['"]$/g, '');
        continue;
      }
      if (key === 'SI') { flush(); done = true; continue; }
      if (done) continue;
  
      if (key === 'S' || /^S\d+$/.test(key)) {          // 新面
        flush(); inAsp = false;
        var r = num(tk[1]), t = num(tk[2]);
        cur = { R: (r === null || r === 0) ? 'inf' : fmt(r), T: t === null ? '0' : fmt(t), mat: '', sd: '', k: '', asph: '' };
        var mc = tk[3] ? /^(\d*\.?\d+(?:[eE][-+]?\d+)?):(\d*\.?\d+(?:[eE][-+]?\d+)?)$/.exec(tk[3]) : null;
        if (mc) cur.mat = (+mc[1]).toFixed(6) + '/' + (+mc[2]).toFixed(4);   // CODE V 模型玻璃的另一种写法 nd:νd（n ≥ 2 只能这么写）
        else if (tk[3] && !/^[-+]?[\d.]/.test(tk[3])) cur.mat = tk[3];
        else if (tk[3] && tk[4]) cur.mat = tk[3] + '/' + tk[4];     // nd vd 两个数
        else if (tk[3] && /^\d{6}\.\d+$/.test(tk[3])) {
          /* CODE V 的数字式（虚拟 / 模型）玻璃：整数部分 = (nd−1)×10⁶，小数部分 = νd/100。
             例：560412.639175 → nd 1.560412 / νd 63.9175。
             以前这一支不认，玻璃被整个丢掉，那一面就当空气了 —— 和 Zemax 的 ___BLANK
             同一种失效方式（见项目记录 6.12）：尼康 Z 50mm f/1.8 S 的面6 树脂层
             因此把 EFL 从 51.60 算成 51.82、轴上 RMS 从 4 µm 变成 48 µm。 */
          var gv = tk[3].split('.');
          var gnd = 1 + parseInt(gv[0], 10) / 1e6;
          var gvd = parseFloat('0.' + gv[1]) * 100;
          cur.mat = gnd.toFixed(6) + '/' + gvd.toFixed(4);
          numGlass.push({ i: out.rows.length + 1, tok: tk[3], nd: gnd, vd: gvd });
        }
        continue;
      }
      if (!cur) continue;
      if (key === 'CIR' || key === 'SD') { var c = num(tk[1]); if (c) cur.sd = fmt(c); continue; }
      if (key === 'STO') { out.stop = out.rows.length; continue; }
      if (key === 'ASP' || key === 'ASPH') { inAsp = true; if (!cur.k) cur.k = '0'; continue; }
      if (key === 'K') { cur.k = fmt(num(tk[1]) || 0); continue; }
      if (key === 'CUF' || key === 'CUY' || key === 'RDY') continue;
      if (key === 'SPS') {                               // 特殊面：只认奇次多项式 SPS ODD <NRADIUS>
        if ((tk[1] || '').toUpperCase() === 'ODD') { inAsp = false; var rn0 = num(tk[2]); cur._odd = { rn: rn0 ? rn0 : 1, a: [] }; }
        continue;
      }
      if (key === 'SCO' && cur._odd) {                   // SCO K v / SCO ARn v / SCO Cn v（C1 = K，C(n+1) = ARn），一行可写几组
        for (var sj = 0; sj + 1 < tk.length;) {
          if (tk[sj].toUpperCase() === 'SCO') sj++;
          var sn0 = (tk[sj] || '').toUpperCase(), sv = num(tk[sj + 1]); sj += 2;
          if (sv === null) continue;
          var mAR = /^AR(\d+)$/.exec(sn0), mC = /^C(\d+)$/.exec(sn0);
          if (sn0 === 'K' || (mC && +mC[1] === 1)) cur.k = fmt(sv);
          else if (mAR) cur._odd.a[+mAR[1]] = sv;
          else if (mC && +mC[1] > 1 && +mC[1] <= 31) cur._odd.a[+mC[1] - 1] = sv;
        }
        continue;
      }
      if (key === 'DIF') { if ((tk[1] || '').toUpperCase() === 'DOE') cur._doe = { hor: 1, hwl: null, c: [] }; continue; }
      if (cur._doe && (key === 'HOR' || key === 'HWL' || key === 'HCT' || key === 'HCO')) {
        for (var hj = 0; hj < tk.length;) {               // 一行可写几组：HWL 587.56; HCT R / HCO C1 v; HCO C2 v
          var hk = tk[hj].toUpperCase();
          if (hk === 'HOR') { cur._doe.hor = num(tk[hj + 1]) || 1; hj += 2; }
          else if (hk === 'HWL') { cur._doe.hwl = num(tk[hj + 1]); hj += 2; }
          else if (hk === 'HCT') hj += 2;
          else if (hk === 'HCO') hj++;
          else { var mh = /^C(\d+)$/.exec(hk); if (mh) cur._doe.c[+mh[1]] = num(tk[hj + 1]) || 0; hj += mh ? 2 : 1; }
        }
        continue;
      }
      if (inAsp && /^[A-HJ]$/.test(key)) {               // A B C D E F G H J = r^4 … r^20（CODE V 跳过 I）
        var idx = 'ABCDEFGHJ'.indexOf(key);
        var a = (cur.asph ? cur.asph.split(/\s+/) : []);
        while (a.length <= idx) a.push('0');
        a[idx] = fmt(num(tk[1]) || 0);
        cur.asph = a.join(' ');
        // 同一行可能是 "A v; B v; C v; D v"
        for (var j = 2; j + 1 < tk.length; j += 2) {
          if (!/^[A-HJ]$/.test(tk[j].toUpperCase())) break;
          var id2 = 'ABCDEFGHJ'.indexOf(tk[j].toUpperCase());
          while (a.length <= id2) a.push('0');
          a[id2] = fmt(num(tk[j + 1]) || 0);
        }
        cur.asph = a.join(' ');
        continue;
      }
    }
    flush();
    if (out.rows.length && out.rows[out.rows.length - 1].T === '0') out.rows[out.rows.length - 1].T = '0';
    if (numGlass.length) out.warn.push('文件里有 ' + numGlass.length + ' 个面用 CODE V 的数字式玻璃写法（'
      + numGlass.map(function (g) { return 'S' + g.i + ' ' + g.tok + ' → nd ' + g.nd.toFixed(6) + ' / vd ' + g.vd.toFixed(4); }).join('；')
      + '），按「整数部分 = (nd−1)×10⁶、小数部分 = νd/100」当模型玻璃算 —— 这是兜底，不是可信数据。认不出来的话整个面会被当成空气（尼康 Z 50mm f/1.8 S 的面6 树脂层曾因此把 EFL 从 51.62 算成 51.82、轴上 RMS 从 4.6 µm 变成 48 µm），所以宁可解错也要解。⚠ 已知这样解出来的 νd 是错的：同一片树脂，原始交付件写的是 nd 1.56093 / νd 36.6，而 CODE V 重导出后编码成 560412.639175，按上式解得 νd 63.9175 —— 差了一倍。出现数字式玻璃基本就说明这份文件是 CODE V 往返导出的产物，请回去用原始的 .zmx / 交付版 .seq，那里玻璃是写全的。');

    /* 通光覆盖率。门槛照抄 tools/setvig.js 的 MINAP=4 / MINPCT=0.20：达不到的，入库时不预算渐晕，
       瞳按文件自带的 SETVIG 系数走。网页的「一键渐晕」只要有一个通光面就会算，但参与挡光的面太少，
       算出来多半偏松——所以提示里说清楚，而不是说它会跳过（它不会）。
       这件事必须在解析时就说 —— 命令行还能在 setvig 那一步看见跳过的理由，
       网页拖入根本没有那一步，不说就是静默降级。像面不计（和 setvig 一致）。 */
    var nCir = 0, nSur = out.rows.length;
    for (var ic = 0; ic + 1 < nSur; ic++) if (out.rows[ic].sd) nCir++;
    if (nSur && (nCir < 4 || nCir < 0.20 * nSur)) {
      out.warn.push((nCir
        ? '只有 ' + nCir + '/' + nSur + ' 个面写了 CIR 通光（' + (100 * nCir / nSur).toFixed(0) + '%）'
        : '文件里没有任何面写 CIR 通光')
        + '，达不到按真实通光重算渐晕的门槛（≥4 个面且 ≥20%），瞳先按文件自带的 SETVIG 系数走。'
        + (nCir
          ? '工具栏的「一键渐晕」仍然能按，但只有这 ' + nCir + ' 个面参与挡光，算出的渐晕多半偏松；'
            + '可以先在「半孔径」列补上其它镜片的通光半径再按。CODE V 往返重导出常常只保留几个 CIR，手头有原始交付件的话用原始那份。'
          : '「一键渐晕」要有通光才能算：先在「半孔径」列填上镜片的通光半径再按。'));
    }
    return out;
  }

  /* ---------- Zemax .zmx ----------
     关键记录：
       FTYP a b nF nW …     a: 0=角度 1=物高 2=近轴像高 3=实像高
       FNUM / ENPD          系统孔径（像方 F/# 或入瞳直径）
       XFLN / YFLN          视场值；VDXN/VDYN 偏心、VCXN/VCYN 压缩 → 渐晕椭圆
       WAVM i λµm 权重；PWAV 主波长序号
       SURF n { TYPE, CURV, DISZ, GLAS, CONI, DIAM, PARM i, STOP, FLAP/SQAP }
       多重结构：MNUM n；LTTL 0 c "名"；THIC s c v；SATP 0 c t；APER p c v；FVCY/FVDY/FVCX/FVDX f c v
                CRVT s c v；GLSS s c "名"；PRAM 参数 c v
     Zemax 偶次非球面 PARM1..8 = r² r⁴ r⁶ r⁸ r¹⁰ r¹² r¹⁴ r¹⁶，本页模型没有 r² 项
     ------------------------------------------------------------------ */
  function parseZmx(text) {
    var lines = String(text).replace(/\r/g, '').split('\n');
    var out = { rows: [], stop: 0, warn: [], zoo: {}, _zmx: true };
    var surfs = [], cur = null, i, j;
    var ftyp = null, xfln = [], yfln = [], vdx = [], vdy = [], vcx = [], vcy = [];
    var waves = [], pwav = 1, fnum = null, fnumType = 0, enpd = null, unit = 'MM';
    var mnum = 0, ltt = {}, mce = [], raim = null, gcat = [];

    for (i = 0; i < lines.length; i++) {
      var raw = lines[i];
      var ln = raw.trim();
      if (!ln) continue;
      var tk = ln.split(/\s+/);
      var k = tk[0].toUpperCase();

      if (raw.charAt(0) !== ' ' && k === 'SURF') { cur = { n: +tk[1], parm: [], xdat: [], type: 'STANDARD' }; surfs.push(cur); continue; }
      if (cur && raw.charAt(0) === ' ') {                       // 面内属性都是缩进的
        if (k === 'TYPE') { cur.type = (tk[1] || '').toUpperCase(); continue; }
        if (k === 'CURV') { cur.curv = num(tk[1]); continue; }
        if (k === 'DISZ') { cur.disz = /INFINITY/i.test(tk[1]) ? Infinity : num(tk[1]); continue; }
        if (k === 'GLAS') {
          // GLAS <牌号> <模型标志> <?> <nd> <vd> <ΔPg,F> …
          // Zemax 的模型玻璃写成 GLAS ___BLANK 1 0 nd vd dPgF，牌号是占位符，
          // 照抄过去查不到就当空气了 —— 改写成 nd/vd/ΔPg,F 交给内核的模型玻璃。
          cur.glas = tk[1];
          var mFlag = +tk[2], mNd = num(tk[4]), mVd = num(tk[5]), mDp = num(tk[6]);
          if ((mFlag === 1 || /^_*blank_*$/i.test(tk[1] || '')) &&
              isFinite(mNd) && mNd > 1 && isFinite(mVd) && mVd > 0)
            cur.glas = mNd.toFixed(6) + '/' + mVd.toFixed(4) +
                       (isFinite(mDp) && mDp ? '/' + mDp.toFixed(6) : '');
          /* Zemax 的**玻璃偏移解**（GLAS 第二个数 = 4）：用的是目录牌号，但把 nd / νd
             各偏移一点，末两个字段就是 Δnd 和 Δνd。专利仿真里常用它来还原「没有等效牌号」
             的元件——保住基准玻璃的色散曲线形状，只挪一阶量。CODE V 没有这个解。
             漏读它等于用了没加偏移的目录玻璃：佳能 RF 14/20 的 S-NBH52V 偏移了
             **Δνd = −2.656**（38.26 → 35.60），正是做色差校正的那片，轴向色差会整个散掉。 */
          else if (mFlag === 4) {
            var dN = num(tk[10]), dV = num(tk[11]);
            if ((isFinite(dN) && dN) || (isFinite(dV) && dV))
              cur.glas = tk[1] + '~' + (isFinite(dN) ? dN : 0) + '~' + (isFinite(dV) ? dV : 0);
          }
          // 目录牌号（标志 0 / 4）：留下文件记的 nd / νd，牌号查不到时兜底（见 setGlassCheck）
          if ((mFlag === 0 || mFlag === 4) && isFinite(mNd) && mNd > 1 && isFinite(mVd) && mVd > 0)
            cur.glasNV = { name: tk[1], nd: mNd, vd: mVd, dp: isFinite(mDp) ? mDp : 0,
                           dN: mFlag === 4 ? (num(tk[10]) || 0) : 0, dV: mFlag === 4 ? (num(tk[11]) || 0) : 0,
                           // 行尾可能写了这块玻璃的目录（`… OHARA_2021-04`），Zemax 认它优先于 GCAT
                           cat: tk.length > 12 && !isFinite(+tk[tk.length - 1]) ? tk[tk.length - 1] : '' };
          continue;
        }
        if (k === 'CONI') { cur.coni = num(tk[1]); continue; }
        if (k === 'DIAM') { cur.diam = num(tk[1]); cur.diamFix = +tk[2] === 1; continue; }
        if (k === 'PARM') { cur.parm[+tk[1]] = num(tk[2]); continue; }
        if (k === 'XDAT') { cur.xdat[+tk[1]] = num(tk[2]); continue; }
        if (k === 'STOP') { cur.isStop = true; continue; }
        if (k === 'FLAP' || k === 'SQAP') { cur.ap = num(tk[2]); continue; }
        // 厚度解（内对焦镜头靠它保持总长不变，文件里只存了当前结构那一份的结果）
        //   TCOM = 互补 / Compensator：本面厚度 = 值 − 参考面厚度
        //   TOLE = 位置 / Position  ：参考面到本面（含）的厚度之和 = 值
        if (k === 'TCOM') { cur.solve = { kind: 'sum2', ref: +tk[1], val: num(tk[2]) }; continue; }
        if (k === 'TOLE') { cur.solve = { kind: 'pos', ref: +tk[1], val: num(tk[2]) }; continue; }
        continue;
      }
      if (k === 'MODE' && (tk[1] || '').toUpperCase() !== 'SEQ') out.warn.push('这是非序列 (' + tk[1] + ') 文件，只按序列面读取。');
      else if (k === 'NAME') out.title = ln.replace(/^NAME\s*/i, '');
      else if (k === 'GCAT') gcat = tk.slice(1);
      else if (k === 'UNIT') unit = (tk[1] || 'MM').toUpperCase();
      else if (k === 'FTYP') ftyp = tk.slice(1).map(num);
      else if (k === 'FNUM') { fnum = num(tk[1]); fnumType = tk.length > 2 ? (parseInt(tk[2], 10) || 0) : 0; }
      else if (k === 'ENPD') enpd = num(tk[1]);
      // RAIM <?> <瞄准模式> …  模式 0=关 1=近轴 2=实光线。
      // 这一位决定「归一化瞳坐标」指的是哪儿：关瞄准时在近轴入瞳上，开了在光阑上。
      // 渐晕系数 VDY/VCY 和自动半口径 DIAM 都是在那套坐标下算出来的，两套不能混用。
      else if (k === 'RAIM') raim = tk.length > 2 ? (parseInt(tk[2], 10) || 0) : 0;
      else if (k === 'XFLN') xfln = tk.slice(1).map(num);
      else if (k === 'YFLN') yfln = tk.slice(1).map(num);
      else if (k === 'VDXN') vdx = tk.slice(1).map(num);
      else if (k === 'VDYN') vdy = tk.slice(1).map(num);
      else if (k === 'VCXN') vcx = tk.slice(1).map(num);
      else if (k === 'VCYN') vcy = tk.slice(1).map(num);
      else if (k === 'WAVM') waves[+tk[1] - 1] = { nm: num(tk[2]) * 1000, w: num(tk[3]) };
      else if (k === 'PWAV') pwav = +tk[1];
      else if (k === 'MNUM') mnum = +tk[1];
      else if (k === 'LTTL') { var m = /"([^"]*)"/.exec(ln); ltt[+tk[2]] = m ? m[1] : ('Z' + tk[2]); }
      else if (/^(THIC|APER|SATP|CRVT|GLSS|FVCY|FVDY|FVCX|FVDX|FVAN|PRAM|SDIA|YFIE|XFIE)$/.test(k)) {
        var q = /"([^"]*)"/.exec(ln);
        mce.push({ op: k, p: +tk[1], c: +tk[2], v: num(tk[3]), s: q ? q[1] : '' });
      }
    }
    if (unit !== 'MM') out.warn.push('文件单位是 ' + unit + '，本页只按毫米计算，数值未换算。');
    out.raim = raim;

    // ---- 面：SURF 0 是物面，最后一个是像面 ----
    var nF = ftyp ? (ftyp[2] || 1) : 1, nW = ftyp ? (ftyp[3] || 1) : 1;
    var last = surfs.length - 1;
    var hasAp = false;
    for (i = 0; i < surfs.length; i++) {
      var s = surfs[i];
      if (i === 0) { out.objDist = (s.disz === Infinity) ? Infinity : s.disz; continue; }
      if (i === last) { if (s.diamFix && s.diam) out.imgSd = s.diam; continue; }
      var R = (s.curv && Math.abs(s.curv) > 1e-14) ? 1 / s.curv : 0;
      var r = { R: R ? fmt(R) : 'inf', T: fmt(s.disz === Infinity ? 0 : (s.disz || 0)),
                mat: s.glas || '', sd: '', k: '', asph: '' };
      // 牌号内置库里没有：换成文件自己记的 nd/νd/ΔPg,F 模型玻璃（偏移解的 Δnd / Δνd 一并加上）
      if (glassKnown && s.glasNV && !glassKnown(s.glasNV.name)) {
        var gv = s.glasNV, gnd = gv.nd + gv.dN, gvd = gv.vd + gv.dV;
        r.mat = gnd.toFixed(6) + '/' + gvd.toFixed(4) + (gv.dp ? '/' + gv.dp.toFixed(6) : '');
        out.warn.push('第 ' + i + ' 面的牌号 ' + gv.name + ' 不在内置玻璃库里（多半是已停产的老牌号），改用文件 GLAS 行自己记的 nd ' +
          gnd.toFixed(5) + ' / νd ' + gvd.toFixed(3) + (gv.dp ? ' / ΔPg,F ' + gv.dp : '') +
          (gv.dN || gv.dV ? '（已含偏移解 Δnd ' + gv.dN + ' / Δνd ' + gv.dV + '）' : '') + ' 当模型玻璃。不这样做这片会被当成空气。');
      }
      // 牌号查得到，但和文件记的 nd / νd 对不上：多半是同名玻璃取错了目录，按 GCAT 顺序换一家对得上的
      else if (glassKnown && s.glasNV) {
        var gk = glassKnown(s.glasNV.name);
        if (gk && typeof gk === 'object' && !glassMatch(gk, s.glasNV)) {
          var gcs = s.glasNV.cat ? [s.glasNV.cat].concat(gcat) : gcat, alt = pickCatalog(s.glasNV, gcs);
          if (alt) {
            r.mat = alt.name + (r.mat.indexOf('~') > 0 ? r.mat.slice(r.mat.indexOf('~')) : '');
            out.warn.push('第 ' + i + ' 面的 ' + s.glasNV.name + ' 内置库默认取的是 ' + gk.cat + ' 那块（nd ' + gk.nd.toFixed(5) + ' / νd ' + gk.vd.toFixed(2) +
              '），和文件记的 ' + s.glasNV.nd.toFixed(5) + ' / ' + s.glasNV.vd.toFixed(2) + ' 对不上；按文件 GCAT 的目录顺序改用 ' + alt.name + '（' +
              alt.g.nd.toFixed(5) + ' / ' + alt.g.vd.toFixed(2) + '），和 Zemax 用的是同一块。');
          }
          /* 哪家目录都对不上：Zemax 对目录玻璃只认目录、不看 GLAS 行存的 nd / νd（那两个数可能是旧的，
             也可能是占位的 1.5 / 40），所以先按 GCAT 顺序找内置库里有的那家目录，有就用它。
             GCAT 列的目录内置库里都没有这块玻璃，而且和默认取到的差得远，才是同名不同玻璃：
             内置库只有 CHINA 的 LAK12（nd 1.697），Zemax 用的是 NIKON-HIKARI 的 LAK12（nd 1.678）。差 0.02 的
             折射率足以把整只镜头离焦——尼康 Nikkor-S Auto 50/1.4 曾因此轴上 MTF 只剩 0.01。
             这时和查不到牌号一样，用文件记的 nd/νd 当模型玻璃。 */
          else {
            var gw = s.glasNV, gc = inGcat(gw.name, gcs), tail = r.mat.indexOf('~') > 0 ? r.mat.slice(r.mat.indexOf('~')) : '';
            var holder = Math.abs(gw.nd - 1.5) < 1e-9 && Math.abs(gw.vd - 40) < 1e-9;
            if (gc) {
              var gnm = gw.name;
              if (ckey(gc.g.cat) !== ckey(gk.cat)) {
                r.mat = gc.name + tail; gnm = gc.name;
                out.warn.push('第 ' + i + ' 面的 ' + gw.name + ' 内置库默认取 ' + gk.cat + '，文件 GCAT 先列的是 ' + gc.g.cat + '，改用 ' + gc.name + '（和 Zemax 同一块）。');
              }
              /* 同一家目录、同一块玻璃，只是目录版本不同（差在 1e-4 量级）：Zemax 用的是它那一版，文件 GLAS 行记的就是那一版的 nd / νd。
                 偏移解尤其要紧——偏移量是加在 Zemax 那一版上的：佳能 FL-F 300 F5.6 Fluorite 的 HOYA FC1，Zemax 版 nd 1.470787、
                 内置库 1.470688，偏移 −0.000097 之后两边差 1e-4，萤石复消色差的二级光谱整个变了（轴上 30 lp/mm 0.57 对 0.75）。
                 做法（项目记录 6.32）：把版本差折进偏移解（色散曲线形状照搬内置库的，nd / νd 挪到 Zemax 那一版）。差得远的不在这里（是旧值 / 占位，见下）。 */
              var rdN = gw.nd - gc.g.nd, rdV = gw.vd - gc.g.vd;
              if (REVFIX && !holder && (gw.dN || gw.dV || REVFIX === 'all') && Math.abs(rdN) <= 5e-4 && Math.abs(rdV) <= 1.0 && !glassMatch(gc.g, gw)) {
                var tN = +(rdN + gw.dN).toPrecision(6), tV = +(rdV + gw.dV).toPrecision(6);
                r.mat = gc.name + '~' + tN + '~' + tV;
                out.warn.push('第 ' + i + ' 面的 ' + gw.name + '：文件记的这块（' + gc.g.cat + ' 另一版目录）是 nd ' + gw.nd.toFixed(6) + ' / νd ' + gw.vd.toFixed(3) +
                  '，内置库是 ' + gc.g.nd.toFixed(6) + ' / ' + gc.g.vd.toFixed(3) + '；版本差折进偏移解，合计 Δnd ' + tN + ' / Δνd ' + tV + '，和 Zemax 同一组折射率。');
              }
            } else if (!holder && (Math.abs(gk.nd - gw.nd) > 5e-4 || Math.abs(gk.vd - gw.vd) > 0.5)) {
              var wnd = gw.nd + gw.dN, wvd = gw.vd + gw.dV;
              r.mat = wnd.toFixed(6) + '/' + wvd.toFixed(4) + (gw.dp ? '/' + gw.dp.toFixed(6) : '');
              out.warn.push('第 ' + i + ' 面的 ' + gw.name + '：文件 GCAT 列的目录（' + gcs.join(' ') + '）内置库里都没有这块，内置库只有 ' + gk.cat +
                ' 的同名玻璃（nd ' + gk.nd.toFixed(5) + ' / νd ' + gk.vd.toFixed(2) + '），和文件记的 ' + gw.nd.toFixed(5) + ' / ' + gw.vd.toFixed(2) +
                ' 是两块不同的玻璃；改用文件记的 nd / νd' + (gw.dN || gw.dV ? '（已含偏移解）' : '') + ' 当模型玻璃。');
            }
          }
        }
      }
      // Zemax 的 FLAP 是「浮动通光」——通光等于该结构下自动算出的半口径，各结构不同。
      // 文件里只存了当前结构那一份，硬套到近摄结构会把光线全挡掉。
      // 所以有渐晕系数时不导入通光（瞳由渐晕系数完整定义，Zemax 算 MTF 也是这么做的），
      // 没有渐晕系数时才拿它当硬光阑用。
      // 硬光阑只认「固定」的通光（FLAP 或 DIAM 打了 fixed 标记）
      var apHard = s.ap || (s.diamFix ? s.diam : 0);
      if (apHard) { hasAp = true; if (!(vcy.length || vcx.length)) r.sd = fmt(apHard); }
      // 孔径按「光阑半口径浮动」定义时（无 FNUM / ENPD，或 MCE SATP=3），光阑面的半口径就是孔径本身，
      // 必须写进这一行——光阑面不会渐晕自己，所以不受上面「有渐晕系数就不导硬光阑」那条限制。
      var hasSatpStop = mce.some(function (e) { return e.op === 'SATP' && Math.round(e.v) === 3; });
      if (s.isStop && ((!fnum && !enpd) || hasSatpStop) && (s.ap || s.diam)) r.sd = fmt(s.ap || s.diam);
      // 画图半口径另存一份：自动算出来的 DIAM 也要，它就是 Zemax 画图时用的镜片外形。
      // 不留这个，光路图只能靠光线包络反推半径，近摄结构会把强曲率面推到插进邻面里。
      (out.sdDraw = out.sdDraw || [])[out.rows.length] = (s.ap || s.diam) || null;
      // 真实通光另存一份：只认写死的（FLAP 或 fixed DIAM）。自动 DIAM 是光线包络反算出来的，
      // 不是物理孔径，拿它判渐晕会自己挡自己。「一键渐晕」只按这一份算。
      (out.sdAp = out.sdAp || [])[out.rows.length] = apHard || null;
      if (s.coni) r.k = fmt(s.coni);
      if (s.type === 'EVENASPH') {
        if (s.parm[1]) out.warn.push('第 ' + i + ' 面偶次非球面有 r² 项 (PARM 1 = ' + s.parm[1] + ')，本页模型没有该项，已忽略。');
        var a = [];
        for (j = 2; j <= 8; j++) a.push(s.parm[j] ? fmt(s.parm[j]) : '0');
        while (a.length && a[a.length - 1] === '0') a.pop();
        r.asph = a.join(' ');
        if (r.asph && !r.k) r.k = '0';
      } else if (s.type === 'XASPHERE') {
        /* 扩展非球面：系数不在 PARM 里，在 Extra Data 里，而且是**归一化**写的
             z += Σᵢ αᵢ·(r/Rn)^(2i)      XDAT 1 = 项数 N、XDAT 2 = Rn、XDAT 3 = r² 项、XDAT 4… = r⁴ r⁶ …
           本页面型按 r 的实际幂次存、从 r⁴ 起，所以要把归一化除掉：第 i 项系数 = XDAT(i+2) / Rn^(2i)。
           Rn 不除掉的话，Rn≠1 的文件整条面型就错了（Rn=1 时正好等于专利印的 A4…A20）。
           偶次非球面停在 r¹⁶（PARM 2..8），扩展非球面能到 r²⁰ 甚至更高；
           内核的 sag 本来就是变长系数数组，多几项不用改算法。 */
        var xd = s.xdat || [], nT = Math.round(xd[1] || 0), Rn = xd[2] || 1;
        if (xd[3]) out.warn.push('第 ' + i + ' 面扩展非球面有 r² 项 (XDAT 3 = ' + xd[3] + ')，本页模型没有该项，已忽略。');
        var ax = [];
        for (j = 2; j <= nT; j++) {                        // 第 j 项就是 r^(2j)，j = 2 起即 r⁴
          var cj = xd[j + 2] || 0;
          ax.push(cj ? fmt(cj / Math.pow(Rn, 2 * j)) : '0');
        }
        while (ax.length && ax[ax.length - 1] === '0') ax.pop();
        r.asph = ax.join(' ');
        if (r.asph && !r.k) r.k = '0';
        if (!nT) out.warn.push('第 ' + i + ' 面是扩展非球面，但 Extra Data 里没有项数 (XDAT 1)，已按球面处理。');
      } else if (s.type === 'XOSPHERE') {
        /* 扩展**奇次**非球面：和 XASPHERE 一样把系数放在 Extra Data 里、按归一化半径写，
           但幂次是 r 的**每一个整数次**（专利里印成 A3…A20 那种）：
             z += Σⱼ Aⱼ·(r/Rn)^j      XDAT 1 = 项数 N、XDAT 2 = Rn、XDAT 3… = A1 A2 A3 …
           **原样存**成 `XODD Rn A1 … AN`：Rn 不除掉、N 项一项不少（末尾的 0 也留着，项数就是 N），
           数字用最短的无损写法（String），不经 fmt 的 12 位截断——LDM 里看到的就是文件 / 专利印的那组数。
           换算成 r 的实际系数是内核读入时的事（optics.js parsePrescription）。 */
        var xo = s.xdat || [], nO = Math.round(xo[1] || 0), Ro = xo[2] || 1;
        var ao = [], anyO = false;
        for (j = 1; j <= nO; j++) { var oj = xo[j + 2] || 0; if (oj) anyO = true; ao.push(String(oj)); }
        if (anyO) { r.asph = 'XODD ' + String(Ro) + ' ' + ao.join(' '); if (!r.k) r.k = '0'; }
        else out.warn.push('第 ' + i + ' 面是扩展奇次非球面，但 Extra Data 里没有系数，已按球面处理。');
      } else if (s.type === 'BINARY_2') {
        /* 二元面 / 衍射面（尼康 PF、佳能 DO 都是它）：基底是球面，另加相位
             Φ(r) = M·Σ aᵢ·(r/R)^(2i)   PARM 0 = 衍射级次 M，XDAT 1 = 项数，XDAT 2 = 归一化半径 R，XDAT 3… = aᵢ
           本页存成 `DOE M R a1 a2 …` 挂在非球面段后面，追迹按光栅方程处理，近轴按 −λ·b₁/π 计光焦度。 */
        var xb = s.xdat || [], nB = Math.round(xb[1] || 0), Rb = xb[2] || 1, Mb = (s.parm && s.parm[0] != null) ? s.parm[0] : 1;
        var ab = [];
        for (j = 1; j <= nB; j++) ab.push(fmt(xb[j + 2] || 0));
        while (ab.length && +ab[ab.length - 1] === 0) ab.pop();
        if (ab.length) {
          r.asph = (r.asph ? r.asph + ' ' : '') + 'DOE ' + fmt(Mb) + ' ' + fmt(Rb) + ' ' + ab.join(' ');
          if (!r.k) r.k = '0';
          out.warn.push('第 ' + i + ' 面是衍射面（Binary 2，' + (Mb === 1 ? '+1' : String(Mb)) + ' 级，' + ab.length + ' 项），按光栅方程追迹，'
            + '衍射效率按 100% 算——真实 PF/DO 元件的其余级次会降低对比度，这里不体现。');
        } else out.warn.push('第 ' + i + ' 面是衍射面 (BINARY_2)，但 Extra Data 里没有相位系数，已按球面处理。');
      } else if (s.type !== 'STANDARD') {
        out.warn.push('第 ' + i + ' 面类型 ' + s.type + ' 本页不支持，已按球面处理。');
      }
      if (s.solve) (out.solves = out.solves || []).push({ surf: s.n, kind: s.solve.kind, ref: s.solve.ref, val: s.solve.val });
      if (s.isStop) out.stop = out.rows.length;
      out.rows.push(r);
    }

    if (out.solves && out.solves.length) {
      out.solves.sort(function (a, b) { return a.surf - b.surf; });
      out.warn.push('读到 ' + out.solves.length + ' 个厚度解：'
        + out.solves.map(function (s2) {
            return s2.kind === 'pos'
              ? 'S' + s2.ref + '..S' + s2.surf + ' 厚度和 = ' + s2.val + '（位置解 TOLE）'
              : 'S' + s2.surf + ' = ' + s2.val + ' − S' + s2.ref + '（互补解 TCOM）';
          }).join('、')
        + '。这是内对焦的写法，各结构按解重算厚度（总长保持不变），而不是照抄文件里那一份。');
    }
    if (hasAp && (vcy.length || vcx.length))
      out.warn.push('文件里的固定半口径 / 浮动通光 (FLAP) 没有导入成硬光阑：Zemax 的浮动通光逐结构重算，'
        + '存下来的只是当前结构那一份，套到近摄结构会把边缘光线全挡掉。通光瞳完全由渐晕系数 (VDY/VCY) 决定，'
        + 'Zemax 自己算 MTF 也是这么做的。');

    // ---- 孔径 / 波长 / 视场 ----
    // FNUM 第二个数是孔径类型：0 = Image Space F/#（EFL/EPD，有限共轭也按无限远定义）；1 = Paraxial Working F/#
    if (fnum) { out.fno = fnum; out.fnoInf = (fnumType === 0); } else if (enpd) out.epd = enpd;
    // 既没有 FNUM 也没有 ENPD：Zemax 的「Float By Stop Size」——孔径由光阑面的半口径定。
    // 尼康 Z 400/4.5、Z 800/6.3 这类长焦的专利仿真就是这么写的。光阑半口径已在面循环里写进该行的 sd。
    else out.floatStop = true;
    out.wl = []; out.wtw = [];
    for (i = 0; i < nW && i < waves.length; i++) { out.wl.push(+waves[i].nm.toFixed(4)); out.wtw.push(waves[i].w); }
    out.ref = Math.min(Math.max(pwav, 1), out.wl.length || 1);

    var ft = ftyp ? ftyp[0] : 0;
    out.fieldMode = (ft === 2 || ft === 3) ? 'height' : 'angle';
    if (ft === 1) out.warn.push('视场按物高定义 (FTYP 1)，本页按角度处理，最大视场取自 YFLN。');
    // Zemax 视场表通常从大到小，本页要求由小到大
    var idx = [];
    for (i = 0; i < nF; i++) idx.push(i);
    idx.sort(function (a2, b2) { return Math.abs(yfln[a2] || 0) - Math.abs(yfln[b2] || 0); });
    out.fields = idx.map(function (p) { return Math.abs(yfln[p] || 0); });
    out._fidx = idx;
    if (xfln.slice(0, nF).some(function (v) { return v; })) out.warn.push('文件有 X 视场 (XFLN)，本页只算 Y 视场。');

    // ---- 渐晕：Zemax 的 (VDY, VCY) 椭圆 → 本页/CODE V 的 (VUY, VLY) ----
    // 未渐晕区间 = [VDY-(1-VCY), VDY+(1-VCY)]，而 [lo,hi] = [-1+VLY, 1-VUY]
    if (vcy.length || vcx.length) {
      out.vig = { vuy: [], vly: [], vux: [], vlx: [] };
      idx.forEach(function (p) {
        var dy = vdy[p] || 0, cy = vcy[p] || 0, dx = vdx[p] || 0, cx = vcx[p] || 0;
        out.vig.vuy.push(cy - dy); out.vig.vly.push(cy + dy);
        out.vig.vux.push(cx - dx); out.vig.vlx.push(cx + dx);
      });
    }

    // ---- 多重结构 ----
    if (mnum > 1) {
      var z = out.zoo = { n: mnum, tit: [] };
      for (i = 1; i <= mnum; i++) z.tit[i - 1] = ltt[i] || ('Z' + i);
      mce.forEach(function (e) {
        var ci = e.c - 1;
        if (ci < 0 || ci >= mnum) return;
        if (e.op === 'THIC') {                       // p = Zemax 面号，0 = 物面
          (z.THI = z.THI || {});
          (z.THI[e.p] = z.THI[e.p] || [])[ci] = e.v;
        } else if (e.op === 'CRVT') {
          (z.RDY = z.RDY || {});
          (z.RDY[e.p] = z.RDY[e.p] || [])[ci] = (e.v && Math.abs(e.v) > 1e-14) ? 1 / e.v : 0;
        } else if (e.op === 'APER') {
          (z.FNO = z.FNO || [])[ci] = e.v;
        } else if (e.op === 'SATP') {
          (z.SATP = z.SATP || [])[ci] = Math.round(e.v);
        } else if (/^FV(CY|DY|CX|DX)$/.test(e.op)) {
          (z._fv = z._fv || {});
          (z._fv[e.op] = z._fv[e.op] || {});
          (z._fv[e.op][e.p - 1] = z._fv[e.op][e.p - 1] || [])[ci] = e.v;
        } else if (e.op === 'YFIE') {               // p = Zemax 视场号（1 起，文件原顺序）
          (z._yf = z._yf || {});
          (z._yf[e.p - 1] = z._yf[e.p - 1] || [])[ci] = Math.abs(e.v);
        } else if (e.op === 'XFIE') {
          if (e.v) z._xf = true;
        } else if (e.op === 'GLSS') {
          out.warn.push('多重结构里有换玻璃 (GLSS 面 ' + e.p + ')，本页只跟随厚度 / 曲率 / F/# / 渐晕，玻璃保持第 1 结构。');
        }
      });
      if (z._xf) out.warn.push('多重结构里按结构改了 X 视场 (XFIE)，本页只算 Y 视场。');
      delete z._xf;
      // 按结构改的 Y 视场（YFIE）：靠软件校正畸变的变焦，广角端光学像圈小于画幅，文件就这样缩视场。
      // 换成「各结构的视场表」，和 out.fields 同样按基准视场由小到大排
      if (z._yf) {
        z.FLD = [];
        for (var c2 = 0; c2 < mnum; c2++)
          z.FLD[c2] = idx.map(function (p) { var t = z._yf[p]; return (t && t[c2] != null) ? t[c2] : Math.abs(yfln[p] || 0); });
        delete z._yf;
      }
      // FVxx 也换算成 VUY/VLY/VUX/VLX，并按视场重排
      if (z._fv) {
        ['VUY', 'VLY', 'VUX', 'VLX'].forEach(function (key) { z[key] = {}; });
        idx.forEach(function (p, newI) {
          for (var c = 0; c < mnum; c++) {
            var g = function (op, def) {
              var t = z._fv[op] && z._fv[op][p]; 
              return (t && t[c] != null) ? t[c] : def;
            };
            var dy = g('FVDY', vdy[p] || 0), cy = g('FVCY', vcy[p] || 0);
            var dx = g('FVDX', vdx[p] || 0), cx = g('FVCX', vcx[p] || 0);
            (z.VUY[newI] = z.VUY[newI] || [])[c] = cy - dy;
            (z.VLY[newI] = z.VLY[newI] || [])[c] = cy + dy;
            (z.VUX[newI] = z.VUX[newI] || [])[c] = cx - dx;
            (z.VLX[newI] = z.VLX[newI] || [])[c] = cx + dx;
          }
        });
        delete z._fv;
      }
      // Zemax 面号 = 本页行号 + 1（面 0 是物面），与 CODE V 的 S 编号一致，无需换算
    } else out.zoo = null;
    return out;
  }

  /* ---------- 中间结构 → 镜头记录（网页 loadLens 直接吃这个） ---------- */
  function rowsToText(rows) {
    return rows.map(function (r) {
      var a = [(r.R || '').trim() || 'inf', (r.T || '').trim() || '0',
               (r.mat || '').trim() || '-', (r.sd || '').trim() || '-'];
      var k = (r.k || '').trim(), asph = (r.asph || '').trim();
      if (k || asph) a.push(k || '0');
      if (asph) a.push(asph);
      return a.join('  ');
    }).join('\n');
  }
  /* ---------- 波长 → 谱色 ----------
     CIE 1931 配色函数用 Wyman/Sloan/Shirley (2013) 的多高斯拟合，转 sRGB。
     两处工程化处理：
       出色域直接截负（不做去饱和）——谱色截出来才是常见的彩虹，
         去饱和会把 656 nm 的深红推成 #ff004b 那样的粉；
       色相 / 饱和度保持不动，只把亮度归一到统一目标，
         否则黄绿在浅色底上、蓝紫在深色底上都会看不清。
     拟合的尾巴在 680 nm 以上会失真（x̄ 与 ȳ 交叉，750 nm 会算成绿色），
     所以色相取值夹在 385~680 nm；可见区外再往灰里调一点，提示"这不是眼睛看到的颜色"。
     ------------------------------------------------------------------ */
  function cieBar(l) {
    var g = function (x, m, s1, s2) { var t = (x - m) / (x < m ? s1 : s2); return Math.exp(-0.5 * t * t); };
    return [1.056 * g(l, 599.8, 37.9, 31.0) + 0.362 * g(l, 442.0, 16.0, 26.7) - 0.065 * g(l, 501.1, 20.4, 26.2),
            0.821 * g(l, 568.8, 46.9, 40.5) + 0.286 * g(l, 530.9, 16.3, 31.1),
            1.217 * g(l, 437.0, 11.8, 36.0) + 0.681 * g(l, 459.0, 26.0, 13.8)];
  }
  var WL_Y = 0.28;                                  // 统一亮度目标（相对亮度）
  function wlColor(nm) {
    var v = parseFloat(nm);
    if (!isFinite(v) || v <= 0) return '#7A8892';
    var l = Math.max(385, Math.min(680, v));
    var c = cieBar(l);
    var a = [Math.max(0, 3.2406 * c[0] - 1.5372 * c[1] - 0.4986 * c[2]),
             Math.max(0, -0.9689 * c[0] + 1.8758 * c[1] + 0.0415 * c[2]),
             Math.max(0, 0.0557 * c[0] - 0.2040 * c[1] + 1.0570 * c[2])];
    var mx = Math.max(a[0], a[1], a[2]);
    if (!(mx > 0)) return '#7A8892';
    a = [a[0] / mx, a[1] / mx, a[2] / mx];
    if (v < 380 || v > 780) a = a.map(function (x) { return x * 0.65 + 0.35 * 0.5; });   // 可见区外调灰
    var y = 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    var k = Math.min(WL_Y / y, 1 / Math.max(a[0], a[1], a[2]));
    var enc = function (x) {
      x = Math.max(0, Math.min(1, x * k));
      x = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
      return ('0' + Math.round(x * 255).toString(16)).slice(-2);
    };
    return '#' + enc(a[0]) + enc(a[1]) + enc(a[2]);
  }

  function cfgsFrom(sq) {
    var z = sq.zoo, n = z && z.n ? z.n : 1;
    /* 单结构的 zmx 也可能带渐晕系数（VDYN/VCYN…）。渐晕表只挂在结构上，没有结构就整张丢了，
       而有渐晕系数时通光又不导成硬光阑 —— 两头落空，瞳就没有任何约束（佳能 RF 5.2 双鱼眼就是这么漏的）。
       所以单结构带渐晕时也出一个结构，只装渐晕表。 */
    if (!(n > 1)) {
      if (!(sq._zmx && sq.vig && sq.vig.vuy)) return null;
      return [{ title: sq.title || '单结构', thi: {}, rdy: {}, fno: null, obj: null, vig: sq.vig }];
    }
    var list = [], i;
    var baseAp = sq.fno ? (sq.fnoInf ? 'fnoinf' : 'fno') : (sq.epd ? 'epd' : (sq.floatStop ? 'stop' : 'fno'));
    var satpMap = { 0: 'epd', 1: 'fnoinf', 3: 'stop', 4: 'fno' };
    var apList = null;
    if (z.SATP && z.SATP.length) {
      var unsup = [];
      apList = [];
      for (i = 0; i < n; i++) {
        var sc = z.SATP[i];
        if (sc == null) apList[i] = baseAp;
        else if (satpMap[sc]) apList[i] = satpMap[sc];
        else { apList[i] = baseAp; if (unsup.indexOf(sc) < 0) unsup.push(sc); }
      }
      if (unsup.length) sq.warn.push('多重结构 SATP 含暂不支持的孔径类型码 (' + unsup.join(', ') + ')，已沿用文件头孔径模式。');
      // 全部结构 SATP 一致且等于文件头模式时不必写 c.apmode（保持旧镜头 JSON 逐字节不变）
      if (apList.every(function (m) { return m === baseAp; })) apList = null;
      else sq._satpMode0 = apList[0];
    }
    for (i = 0; i < n; i++) {
      var c = { title: (z.tit && z.tit[i]) || ('Z' + (i + 1)), thi: {}, rdy: {}, fno: null, obj: null, vig: null };
      if (apList) c.apmode = apList[i];
      if (z.FNO && z.FNO[i] != null) c.fno = z.FNO[i];
      else if (!sq.fno && z.EPD && z.EPD[i] != null) c.fno = z.EPD[i];     // 孔径按入瞳直径定（EPD）时，fno 一栏装的就是入瞳直径
      ['THI', 'RDY'].forEach(function (op) {
        if (!z[op]) return;
        Object.keys(z[op]).forEach(function (kk) {
          var sn = +kk, v = z[op][kk][i];
          if (v == null) return;
          if (sn === 0) { if (op === 'THI') c.obj = v; return; }
          (op === 'THI' ? c.thi : c.rdy)[sn - 1] = v;
        });
      });
      ['VUY', 'VLY', 'VUX', 'VLX'].forEach(function (kk) {
        if (!z[kk]) return;
        c.vig = c.vig || {};
        var arr = [];
        Object.keys(z[kk]).forEach(function (fi) { arr[+fi] = z[kk][fi][i]; });
        c.vig[kk.toLowerCase()] = arr;
      });
      // 厚度补偿器解（Zemax TCOM）：本面厚度 = 和 − 参考面厚度。
      // 文件里存的 DISZ 只是「当前结构」那一份，别的结构必须按解重算，
      // 否则内对焦镜头会被当成整组前伸，总长和后组位置全错。
      if (sq.solves && sq.solves.length) {
        var baseT = (sq.rows || []).map(function (r) { return parseFloat(r.T) || 0; });
        var tAt = function (i) { return (c.thi[i] != null) ? c.thi[i] : (baseT[i] || 0); };
        sq.solves.forEach(function (sv) {                       // 已按面号升序，可以顺序求解
          var ri = sv.surf - 1, rr = sv.ref - 1;
          if (ri < 0 || ri >= baseT.length || rr < 0 || rr >= baseT.length) return;
          if (sv.kind === 'pos') {                              // 位置解：参考面到本面的厚度和固定
            var acc = 0;
            for (var q = rr; q < ri; q++) acc += tAt(q);
            c.thi[ri] = sv.val - acc;
          } else {                                              // 互补解：两面厚度之和固定
            c.thi[ri] = sv.val - tAt(rr);
          }
        });
      }
      if (!c.vig && sq.vig) c.vig = sq.vig;
      if (c.obj === null && sq.objDist != null) c.obj = sq.objDist;
      if (c.obj === null || !(c.obj < 1e7)) c.obj = Infinity;   // 1e10/1e13/1e15 这类写法都是无限远
      list.push(c);
    }
    /* 按结构改的视场（Zemax YFIE / CODE V ZOO YIM·YRI·YAN）：只要有一个结构和基准视场表不同，
       每个结构都写上自己的 fov（最大视场）和 vigH（视场表，渐晕系数按它对应），切结构时整套跟着换。
       没有按结构改视场的镜头不写这两项，记录和原来逐字节相同。 */
    var F0 = sq.fields || [], FL = [];
    if (F0.length && (z.FLD || z.FLDF)) {
      for (i = 0; i < n; i++)
        FL[i] = z.FLD ? z.FLD[i].slice()
          : F0.map(function (v, fi) { var t = z.FLDF[fi]; return (t && t[i] != null) ? t[i] : v; });
      var differ = FL.some(function (fl) { return fl.some(function (v, fi) { return Math.abs(v - F0[fi]) > 1e-9; }); });
      if (differ) list.forEach(function (c, ci) { c.fov = FL[ci][FL[ci].length - 1]; c.vigH = FL[ci]; });
    }
    return list;
  }
  /* 下拉里那行副标题：面数 / F# / 结构数 / 非球面数 */
  function lensSub(L) {
    var rows = (L.tx || '').split('\n').filter(function (x) { return x.trim(); });
    var nAsph = rows.filter(function (l) {
      var t = l.trim().split(/\s+/);
      if (t.length < 5) return false;
      var k = parseFloat(t[4]);
      if (isFinite(k) && k !== 0) return true;
      for (var i = 5; i < t.length; i++) { var v = parseFloat(t[i]); if (isFinite(v) && v !== 0) return true; }
      return false;
    }).length;
    var p = [rows.length + ' 面'];
    if (L.apmode === 'epd') p.push('入瞳 φ' + String(+(+L.fno).toFixed(2)));
    else if (L.apmode === 'stop') p.push('光阑浮动');
    else if (L.fno) p.push('F/' + String(+(+L.fno).toFixed(2)));
    if (L.cfgs && L.cfgs.length > 1) p.push(L.cfgs.length + ' 结构');
    if (nAsph) p.push(nAsph + ' 非球面');
    return p.join(' · ');
  }
  function slug(s) {
    // 带变音符的字母先去掉变音符再转（Voigtländer → voigtlander，不然 ä 会变成连字符）
    return String(s).toLowerCase().replace(/\.(zmx|seq|len|txt)$/i, '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'lens';
  }

  function toLens(s, meta) {
    meta = meta || {};
    var nFld = s.fields ? s.fields.length : 0;
    var L = {
      id: meta.id || slug(meta.file || s.title || 'lens'),
      // Zemax 的 NAME 往往是当前结构名（"INF" 之类），不是镜头名，所以优先用文件名
      name: meta.name || String(meta.file || s.title || '未命名').replace(/\.(zmx|seq|len|txt)$/i, ''),
      title: s.title || '',
      src: meta.file || '',
      tx: rowsToText(s.rows),
      stop: Math.min((s.stop || 0) + 1, s.rows.length),
      fno: s.fno || s.epd || 5,
      apmode: s.fno ? (s.fnoInf ? 'fnoinf' : 'fno') : (s.epd ? 'epd' : (s.floatStop ? 'stop' : 'fno')),
      fmode: s.fieldMode === 'angle' ? 'angle' : 'height',
      fov: (s.fields && s.fields.length) ? s.fields[s.fields.length - 1] : 20,
      // 默认开光线瞄准：归一化瞳坐标必须是「光阑面上的坐标」才有意义。
      // 关掉的话它落在近轴入瞳上，大视场的瞳像差会把这个参数化整个扭掉 ——
      // FE 14mm F1.8 GM 56.7° 视场上，u = −1…+1 只覆盖光阑的 +0.13…+0.84，
      // 主光线（u=0）落在 0.47 处，整束光线全跑到光阑上半边去了。
      freqs: '10, 30, 80', aim: true,
      objd: (s.objDist != null && isFinite(s.objDist) && s.objDist < 1e7) ? s.objDist : null,
      nfield: [6, 9, 11, 15, 21, 31].indexOf(nFld) >= 0 ? nFld : 15,
      sdDraw: (s.sdDraw && s.sdDraw.some(function (v) { return v; })) ? s.sdDraw.slice() : null,
      sdAp: (s.sdAp && s.sdAp.some(function (v) { return v; })) ? s.sdAp.slice() : null,
      warn: (s.warn || []).slice()
    };
    if (!s.fields || !s.fields.length) { L.fmode = 'angle'; L.fov = 20; }
    if (s.wl && s.wl.length) {
      // 统一按波长由长到短排列（Zemax 的 WAVM 顺序是任意的），主波长跟着重定位
      var wi = s.wl.map(function (nm, i) { return i; }).slice(0, 6);
      wi.sort(function (a2, b2) { return s.wl[b2] - s.wl[a2]; });
      var pri0 = Math.min(Math.max((s.ref || 1) - 1, 0), s.wl.length - 1);
      L.wl = wi.map(function (p, i) {
        return [String(s.wl[p]), String((s.wtw && s.wtw[p] != null) ? s.wtw[p] : 1), wlColor(s.wl[p])];
      });
      L.pri = Math.max(0, wi.indexOf(pri0));
    }
    L.vigH = (s.vig && s.vig.vuy && s.fields && s.fields.length === s.vig.vuy.length) ? s.fields.slice() : null;
    L.cfgs = cfgsFrom(s);
    if (s._satpMode0) L.apmode = s._satpMode0;
    /* 渐晕系数是在哪套归一化瞳坐标下写的 —— 由文件里的光线瞄准开关 (RAIM) 决定。
       关瞄准 (RAIM 模式 0)：坐标在近轴入瞳上；开了 (1 近轴 / 2 实光线)：在光阑上。
       本页一律按光阑坐标算（见 optics.js 的说明），所以 'ep' 的表必须先换算，
       换算由 tools/setvig.js 追迹完成（解析器里没有光学内核）。 */
    if (s._zmx && s.raim != null) {
      L.vigCoord = s.raim === 0 ? 'ep' : 'stop';
      if (s.raim === 0 && L.cfgs && L.cfgs.some(function (c) { return c && c.vig && c.vig.vuy; }))
        L.warn.push('这个 zmx 关掉了光线瞄准 (RAIM 0)：文件里的渐晕系数、自动半口径都是在'
          + '「近轴入瞳」坐标下算的，而本页的归一化瞳坐标定义在光阑面上。两套坐标在大视场差很多，'
          + '直接混用会把瞳的位置和大小整个算错。已由 tools/setvig.js 逐视场追迹换算到光阑坐标。');
    }
    /* CODE V 的渐晕系数一律写在入瞳上：以瞄准到光阑中心的真实主光线为中心、按近轴入瞳半径 EPD/2 归一化
       （COM 读参考光线 R2–R4 实测，见 optics.js vigToStop）。和 Zemax 不同，它没有开关可判。 */
    else if (!s._zmx && L.cfgs && L.cfgs.some(function (c) { return c && c.vig && c.vig.vuy; })) L.vigCoord = 'cvep';
    L.sub = lensSub(L);
    return L;
  }

  /* ---------- 按内容分派：.zmx / .seq 都能吃 ---------- */
  function parseAny(input, file) {
    var text = (typeof input === 'string') ? input : decode(input);
    var isZmx = /^﻿?(VERS|MODE|NAME|FTYP|UNIT)\b/m.test(text) && /^SURF\s+\d/m.test(text);
    var s = isZmx ? parseZmx(text) : parseSeq(text);
    s.kind = isZmx ? 'zmx' : 'seq';
    return s;
  }
  function fileToLens(input, file, meta) {
    var s = parseAny(input, file);
    var L = toLens(s, Object.assign({ file: file }, meta || {}));
    L.kind = s.kind;
    return L;
  }

  /* ---------- 变焦凸轮数据（ZoomCam_Test 导出的 <tag>_凸轮数据.json，format zoomcam-cams v2）----------
     只取 lens-bench 要用的部分，压成镜头 JSON 里的 zoomcam 字段（网页上现场拖入和 tools/camattach.js 走同一个函数）：
       nodes  = ∞ 变焦凸轮的全部节点（lensbench.zoom_nodes：f = 对到无限远时的 EFL，x = −1/f，a = 变焦环转角），
                t 按 keys 的顺序存各间隔（键 = 面号 − 1，和 cfgs[].thi 一样）；
       focus  = 对焦表（lensbench.focus_model）：每个焦段一行，zu = ln(f/fW)/ln(fT/fW)，v = 1/D（D = 物面到像面），
                dt = 对焦间隔相对该焦段 ∞ 位置的增量，wf = 工作 F/#（光阑物理大小固定），mfd = 该焦段的最近对焦距离（D）；
       groups = 各组怎么动（变焦 fixed/cam/track/link × 对焦 none/motor），只用来写说明。
     约定照凸轮数据自己写的：∞ 位置直接用节点，不再按轴上 RMS 重新对焦（refocus_inf = false）；
     节点之间按 x 做样条，对焦表行与行之间按 zu 线性、行内按 v 线性。 */
  function camCompact(J) {
    if (!J || J.format !== 'zoomcam-cams' || !J.lensbench || !J.lensbench.zoom_nodes) throw new Error('不是 zoomcam 导出的凸轮数据（format 应为 zoomcam-cams，且带 lensbench 段）');
    var lb = J.lensbench, zn = lb.zoom_nodes;
    var r6 = function (v) { return v == null ? null : +(+v).toFixed(6); };
    var p10 = function (v) { return v == null ? null : +(+v).toPrecision(10); };   // x = −1/f、v = 1/D 是很小的数，按有效数字存
    var keys = Object.keys(zn[0].thi).map(Number).sort(function (a, b) { return a - b; });
    var nodes = zn.map(function (n) {
      return { f: r6(n.f), x: p10(n.x), a: n.angle_deg == null ? null : r6(n.angle_deg), t: keys.map(function (k) { return r6(n.thi[k]); }) };
    }).sort(function (a, b) { return a.x - b.x; });
    for (var i = 1; i < nodes.length; i++) if (!(nodes[i].x > nodes[i - 1].x)) throw new Error('变焦节点的焦距不是单调的（第 ' + i + ' 个）');
    var focus = null, fm = lb.focus_model, fr = (J.focus && J.focus.rows) || [], check = [];
    var fW = J.zoom && J.zoom.fW, fT = J.zoom && J.zoom.fT;
    /* 行与行之间按 zu 插值。zu 不直接用文件里的 zoom_u：2026-09-22 两份导出里这一栏和行自己的焦距对不上
       （佳能 118.23 那行标 0.503286，按 ln(f/fW)/ln(fT/fW) 应为 0.499980，对应的是 118.62 mm；索尼 171.38 行差 0.0004），
       而行里的间隔、x = −1/f、∞ EFL 都对应标称焦距。照用会在表点上混进相邻行，1 m 处差到 10 µm 以上。按焦距重算，原值留在 zuFile。 */
    var zuOf = function (f) { return (fW > 0 && fT > fW) ? Math.log(f / fW) / Math.log(fT / fW) : null; };
    if (fm && fm.rows && fm.rows.length) {
      focus = { surf: fm.surf.slice(), rows: fm.rows.map(function (r, ri) {
        var src = fr[ri] && Math.abs(fr[ri].f - r.f) < 1e-6 ? fr[ri] : null;
        var ok = src ? src.nodes.filter(function (q) { return q.valid !== false; }) : [];
        var wf = r.v.map(function (v) {
          for (var q = 0; q < ok.length; q++) if (Math.abs((ok[q].v || 0) - v) < 1e-12) return r6(ok[q].work_fno);
          return null;
        });
        var zu = zuOf(r.f);
        if (zu != null && r.zoom_u != null && Math.abs(zu - r.zoom_u) > 1e-4)
          check.push(r.f + ' mm 行 zoom_u ' + (+r.zoom_u).toFixed(6) + ' ≠ 按焦距算的 ' + zu.toFixed(6));
        return { f: r6(r.f), zu: p10(zu != null ? zu : r.zoom_u), zuFile: p10(r.zoom_u), v: r.v.map(p10), dt: r.dt.map(function (a) { return a.map(r6); }),
                 D: (r.D_mm || []).map(r6), wf: wf, mfd: src ? r6(src.mfd_mm) : null };
      }).sort(function (a, b) { return a.zu - b.zu; }) };
    }
    var mech = (J.zoom && J.zoom.mechanism) || {};
    return {
      v: 1,
      src: { name: J.lens && J.lens.name, tag: J.lens && J.lens.tag, engine: J.lens && J.lens.engine,
             generated: J.generated, file: J.lens && J.lens.file, sha1: J.lens && J.lens.file_sha1, iq: J.lens && J.lens.iq_metric },
      fW: r6(J.zoom && J.zoom.fW), fT: r6(J.zoom && J.zoom.fT), rot: mech.rotation_deg == null ? null : mech.rotation_deg,
      refocusInf: !!lb.refocus_inf, keys: keys, nodes: nodes, focus: focus,
      anchors: ((J.zoom && J.zoom.anchors) || []).map(function (a) { return { name: a.name, f: r6(a.f) }; }),
      groups: (J.groups || []).map(function (g) { return { name: g.name, first: g.first, last: g.last, zoom: g.zoom, focus: g.focus, label: g.label }; }),
      warnings: (J.warnings || []).slice(),
      check: check.length ? ['对焦表的 zoom_u 和行自己的焦距对不上，已按焦距重算（' + check.join('；') + '）'] : []
    };
  }

  /* 波长预设：[波长 nm, 权重]，一律按长→短排列，WLPRI 指主波长的行号。
     网页的「载入预设」和命令行 tools/wlapply.js（meta.json 按品牌 / 按镜头指定光谱）共用这一份。 */
  var WLSETS = {
    p5:    [['656.3', '10'], ['587.6', '27'], ['546.1', '29'], ['486.1', '23'], ['435.8', '11']],
    p3:    [['656.3', '1'], ['587.6', '1'], ['486.1', '1']],
    p1:    [['587.6', '1']],
    // Zemax「VIS Weighted (C–g, 5500 K Blackbody)」
    vis:   [['656.3', '0.8982'], ['587.6', '0.9728'], ['546.1', '1'], ['486.1', '0.984'], ['435.8', '0.911']],
    // Leica Weighted：短波截到 455，长波用 C' 线 643.8
    leica: [['643.8', '7'], ['587.6', '8'], ['546.1', '9'], ['486.1', '7'], ['455.0', '4']],
    // 日本厂商常用的光谱权重，重心明显压在 e 线
    jp:    [['656.3', '3'], ['587.6', '22'], ['546.1', '30'], ['486.1', '12'], ['435.8', '3']]
  };
  // 主波长一律取 546.1（e 线绿光）；F d C 等权和 d 单色里没有这条线，只能退回 d 线
  var WLPRI = { p5: 2, p3: 1, p1: 0, vis: 2, leica: 2, jp: 2 };

  return { parseSeq: parseSeq, parseZmx: parseZmx, parseAny: parseAny, toLens: toLens,
           fileToLens: fileToLens, decode: decode, rowsToText: rowsToText, slug: slug, wlColor: wlColor,
           lensSub: lensSub, camCompact: camCompact, WLSETS: WLSETS, WLPRI: WLPRI, setGlassCheck: setGlassCheck, setRevFix: setRevFix };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = LENSIO;
