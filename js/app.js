(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = ['R', 'T', 'mat', 'sd', 'k', 'asph'];
  var NFAN = 6;                       // 光线扇形取 6 个等分像高的视场点

  /* ================= 镜头库 =================
     LENSDB.inline 里有就直接用（单文件版把全部镜头内联进来）；
     没有就按 id 去 LENSDB.base 取 <id>.json（部署版几百颗镜头只在选中时才下载一颗）。 */
  var LENSDB = (window.LENSDB && typeof window.LENSDB === 'object')
    ? window.LENSDB : { index: [], inline: {}, base: 'data/lenses/' };
  var LENSCACHE = {};

  /* 镜头菜单分两级：先品牌、再镜头。品牌顺序就按 index 里的先后（build.js 已按
     lenses/meta.json 的 order 排好），没标品牌的归到最后一组。 */
  var OTHERB = '其他 / 未分类';
  function brandOf(e) { return e.brand || OTHERB; }
  function idxEntry(id) {
    for (var i = 0; i < LENSDB.index.length; i++) if (LENSDB.index[i].id === id) return LENSDB.index[i];
    return null;
  }
  /* 数据来源标记（逆向 / 专利）。挂在目录条目上，不在镜头 JSON 里——
     同一颗镜头可能同时有逆向和专利两份数据，靠这个标签在下拉里区分。 */
  var CURORIGIN = null;
  function originBadge(el, e) {
    if (!el) return;
    if (!e || !e.origin) { el.hidden = true; el.textContent = ''; el.className = 'badge'; return; }
    el.hidden = false;
    el.textContent = e.origin;
    el.className = 'badge ' + (e.origin === '专利' ? 'pat' : e.origin === '原型' ? 'proto' : 'rev');
    el.title = e.originNote || e.origin;
  }
  function brandList() {
    var out = [];
    LENSDB.index.forEach(function (e) { var b = brandOf(e); if (out.indexOf(b) < 0) out.push(b); });
    return out;
  }
  function renderBrandList() {
    var bs = brandList(), n = {};
    LENSDB.index.forEach(function (e) { n[brandOf(e)] = (n[brandOf(e)] || 0) + 1; });
    $('brand').innerHTML = bs.map(function (b) {
      return '<option value="' + esc(b) + '">' + esc(b) + ' (' + n[b] + ')</option>';
    }).join('');
  }
  function renderLensList(brand) {
    var sel = $('ex');
    sel.innerHTML = LENSDB.index.filter(function (e) { return brandOf(e) === brand; }).map(function (e) {
      return '<option value="' + esc(e.id) + '">' + esc(e.name) +
        (e.origin ? '（' + esc(e.origin) + '）' : '') + (e.sub ? ' · ' + esc(e.sub) : '') + '</option>';
    }).join('');
  }
  /* 把两个下拉对到某颗镜头上（不触发载入） */
  function syncLensSelects(id) {
    var e = null;
    for (var i = 0; i < LENSDB.index.length; i++) if (LENSDB.index[i].id === id) { e = LENSDB.index[i]; break; }
    if (!e) { $('ex').selectedIndex = -1; return; }
    $('brand').value = brandOf(e);
    renderLensList(brandOf(e));
    $('ex').value = id;
  }
  /* 只把镜头记录取回来，不碰界面状态——对比页和主页面共用这一层缓存 */
  function getLens(id, cb) {
    var hit = LENSCACHE[id] || LENSDB.inline[id];
    if (hit) { LENSCACHE[id] = hit; cb(null, hit); return; }
    fetch(LENSDB.base + encodeURIComponent(id) + '.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (L) { LENSCACHE[id] = L; cb(null, L); })
      .catch(function (err) { cb(err); });
  }
  var lensPending = false;                     // 静态站：镜头 JSON 还在下载
  function loadLens(id, done) {
    var sel = $('ex'), old = sel.options[sel.selectedIndex];
    var busy = !(LENSCACHE[id] || LENSDB.inline[id]);
    if (busy && old) old.textContent = old.textContent.replace(/ · 载入中…$/, '') + ' · 载入中…';
    lensPending = busy;
    getLens(id, function (err, L) {
      lensPending = false;
      if (old) old.textContent = old.textContent.replace(/ · 载入中…$/, '');
      if (err) {
        showMsgs(['载入镜头 ' + id + ' 失败：' + err.message +
          '（本地双击打开 html 时浏览器会拦截 fetch，请用单文件版，或把目录挂到本地服务器上）']);
        if (done) done(err); return;
      }
      CURORIGIN = idxEntry(id);
      state.libId = id; state.imp = false; IMPREC = null;
      applyLens(L);
      if (busy) { histBase(); schedule(0); }
      if (done) done(null, L);
    });
  }

  /* ================= 行模型 ================= */
  /* 谱线颜色：按波长在几条常用谱线之间插值，任何预设都能拿到合理的绘图色 */
  /* 波长 → 谱色：直接用 lensio 里那份（CIE 1931 配色函数 → sRGB），
     网页、镜头库 JSON、命令行转换用的是同一个函数，颜色必然一致 */
  var wlColor = LENSIO.wlColor;
  // 网页里拖入 .zmx 时也一样：牌号查不到就用文件 GLAS 行记的 nd/νd 当模型玻璃（见 lensio.js setGlassCheck）
  LENSIO.setGlassCheck(function (name) { try { var m = OPT.parseMaterial(name); return m.err ? false : (m.nd ? { nd: m.nd, vd: m.vd, cat: m.cat, sub: m.sub } : true); } catch (e) { return true; } });

  /* 波长预设：定义在 lensio.js（命令行 tools/wlapply.js 按 meta.json 给镜头换光谱也用它） */
  var WLSETS = LENSIO.WLSETS, WLPRI = LENSIO.WLPRI;
  function wlSet(k) { return WLSETS[k].map(function (x) { return { nm: x[0], w: x[1], c: wlColor(x[0]) }; }); }
  var DASH = ['', '5 2.5', '1.6 2.4', '8 2.5 1.6 2.5', '11 3', '2 2 7 2'];

  var state = { rows: [], stop: 0, sel: 0, wl: wlSet('p5'), pri: 1,
                cfgs: null, cfg: 0, vigH: null, sdDraw: null, sdAp: null, vigAuto: null, cfgs0: null, T0: null, libId: null, imp: false, zoomcam: null, camUser: false, vigCoord: null };
  // libId = 当前处方来自镜头库的哪颗（导入的文件 / 旧链接认不出时为 null）；imp = 当前是导入的文件（记录在 sessionStorage）
  // cfgs0 / T0 = 载入时文件原样的多重结构和各面厚度，只给「最佳对焦」认对焦凸轮用（界面改动会写回 cfgs）
  // cfgs = 多重结构；vigH = 渐晕表对应的像高列表；sdDraw = 画图半口径；
  // sdAp = 真实通光（只含写死的 CIR / 固定 DIAM / FLAP，「一键渐晕」按它判）；
  // vigAuto = 各结构自己算出来的渐晕表 { 结构号: {f, vuy, vly, vux, vlx, note} }，f 是视场占比
  function blankRow() { return { R: '', T: '', mat: '', sd: '', k: '', asph: '' }; }
  var NUMRE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

  function textToRows(t) {
    var out = [];
    String(t).split(/\r?\n/).forEach(function (ln) {
      ln = ln.trim();
      if (!ln || ln[0] === '#' || ln.slice(0, 2) === '//') return;
      var tk = ln.split(/[\s,;\t]+/).filter(function (x) { return x.length; });
      if (tk.length < 2) return;
      var r = blankRow(), i = 2;
      r.R = tk[0]; r.T = tk[1];
      if (tk.length > 2 && !NUMRE.test(tk[2])) { r.mat = tk[2] === '-' ? '' : tk[2]; i = 3; }
      if (tk.length > i) { r.sd = tk[i] === '-' ? '' : tk[i]; i++; }
      if (tk.length > i) { r.k = tk[i] === '-' ? '' : tk[i]; i++; }
      if (tk.length > i) { r.asph = tk.slice(i).join(' '); }
      out.push(r);
    });
    return out;
  }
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
  function isAsph(r) {
    var k = parseFloat(r.k), a = (r.asph || '').trim();
    return (isFinite(k) && k !== 0) || (a && /[1-9]/.test(a));
  }

  /* ================= LDM 表渲染 ================= */
  var GLASSLIST = false;
  function ensureGlassList() {
    if (GLASSLIST) return;
    GLASSLIST = true;
    var gn = document.getElementById('glassN');
    if (gn) gn.textContent = OPT.glassCount();
    var dl = document.createElement('datalist');
    dl.id = 'glassdl';
    var seen = {}, html = [];
    OPT.glassNames().forEach(function (n) {          // "NBK7 [SCHOTT]"
      var p = n.lastIndexOf(' [');
      var nm = p > 0 ? n.slice(0, p) : n, cat = p > 0 ? n.slice(p + 2, -1) : '';
      var k = nm.toLowerCase();
      if (seen[k]) { return; }                        // 同名只留优先目录
      seen[k] = 1;
      html.push('<option value="' + nm + '">' + cat + '</option>');
    });
    Object.keys(OPT.CATALOG).forEach(function (k) {
      if (k !== 'air' && !seen[k]) html.push('<option value="' + k.toUpperCase() + '">模型玻璃</option>');
    });
    dl.innerHTML = html.join('');
    document.body.appendChild(dl);
  }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }

  /* 非球面项拆列：r.asph 仍以空格分隔的字符串存，渲染时切成独立单元格。
     两种排法：默认偶次是 A4 A6 A8 …；扩展奇次（存成 `XODD Rn A1 … AN`，Zemax XOSPHERE 原样）
     关键字不占格子，格子依次是 Rn、A1、A2 …，和文件 / 专利印的一一对应。 */
  function asphTok(r) {
    var t = (r.asph || '').trim();
    return t ? t.split(/[\s,;]+/) : [];
  }
  function asphKind(r) { var t = asphTok(r); return t.length && /^xodd$/i.test(t[0]) ? 'xodd' : 'even'; }
  function asphArr(r) { var t = asphTok(r); return asphKind(r) === 'xodd' ? t.slice(1) : t; }
  function asphLab(kind, j) { return kind === 'xodd' ? (j ? 'A' + j : 'Rn') : 'A' + (4 + 2 * j); }
  function setAsphTerm(r, idx, v) {
    var a = asphTok(r), off = asphKind(r) === 'xodd' ? 1 : 0;
    idx += off;
    while (a.length <= idx) a.push('');
    a[idx] = String(v).trim();
    while (a.length > off && !a[a.length - 1]) a.pop();
    // 中间清空的格子补 0：存的是空格分隔串，空项一折叠，后面的系数就整体错位到低一次去了
    for (var q = off; q < a.length; q++) if (!a[q]) a[q] = '0';
    r.asph = (off && a.length === 1) ? '' : a.join(' ');
  }
  function asphCols() {
    var m = 0;
    state.rows.forEach(function (r) { m = Math.max(m, asphArr(r).length); });
    return Math.max(4, Math.min(m + 1, 24));
  }
  function asphHeadKind() {
    var nX = 0, nE = 0;
    state.rows.forEach(function (r) { if (asphTok(r).length) { if (asphKind(r) === 'xodd') nX++; else nE++; } });
    return nX && nE ? 'mix' : (nX ? 'xodd' : 'even');
  }
  function typLabel(r) { return asphKind(r) === 'xodd' ? '扩展奇次' : (isAsph(r) ? '非球面' : '球面'); }
  var XODD_TIP = '扩展奇次非球面（Zemax Extended Odd Asphere / XOSPHERE）：z = 圆锥 + Σ Aⱼ·(r/Rn)^j，j = 1…N。' +
    '系数是文件 / 专利印的原值，Rn 为归一化半径。清空所有系数格回到球面';

  function renderLDE() {
    var NA = asphCols(), i2;
    var hd = '<tr><th style="min-width:52px">表面<br>编号</th>' +
      '<th style="min-width:46px">表面<br>类型</th>' +
      '<th style="min-width:88px">Radius</th>' +
      '<th style="min-width:76px">厚度</th>' +
      '<th style="min-width:126px">玻璃</th>' +
      '<th style="min-width:80px">半孔径</th>' +
      '<th style="min-width:74px">圆锥<br>系数</th>';
    // 表头按这颗镜头用到的面型标：全是扩展奇次就标 Rn A1 A2 …，没有就标 A4 A6 …，混用时上下两行都标
    var hk = asphHeadKind();
    for (i2 = 0; i2 < NA; i2++)
      hd += '<th class="ac' + (i2 ? '' : ' ac0') + '" style="min-width:132px">' +
        (hk === 'mix' ? asphLab('even', i2) + '<br><span class="ac2">' + asphLab('xodd', i2) + '</span>'
                      : asphLab(hk, i2)) + '</th>';
    $('ldeHead').innerHTML = hd + '</tr>';

    var pad = '<td></td><td></td><td></td>' + new Array(NA + 1).join('<td></td>');
    // 物面：Radius 固定无限（平面物）；厚度就是物距，和顶栏「物距」是同一个量，改哪边都行
    var h = ['<tr class="fixed"><td class="num">物面</td><td class="typ">球面</td>' +
      '<td class="ro">无限</td><td><input id="ldeObjd" data-obj="1" value="' + esc($('objd').value) +
      '" placeholder="inf" title="物距：物面到第 1 面顶点的距离 mm，写 inf 为无限远。改完按「最佳对焦」，镜头会沿自己的对焦群重新对焦"' +
      ' spellcheck="false" autocapitalize="off" autocorrect="off"></td>' + pad + '</tr>'];
    state.rows.forEach(function (r, i) {
      var isStop = i === state.stop, a = asphArr(r), kd = asphKind(r), td = '';
      // 灰字项名只给非球面行（空格子提示这一格是哪一项）；球面行留白，免得和表头打架
      for (i2 = 0; i2 < NA; i2++) td += cellA(i, i2, asphDisp(a[i2] || ''), asphLab(kd, i2), !a.length);
      h.push('<tr data-r="' + i + '"' + (i === state.sel ? ' class="sel"' : '') + '>' +
        '<td class="num' + (isStop ? ' stop' : '') + '" data-r="' + i + '" title="点击设为光阑">' + (isStop ? '光阑' : (i + 1)) + '</td>' +
        '<td class="typ" data-typ="' + i + '"' + (kd === 'xodd' ? ' title="' + esc(XODD_TIP) + '"' : '') + '>' + typLabel(r) + '</td>' +
        cell(i, 'R', r.R, 'inf', cfgHas(i, 'R')) + cell(i, 'T', r.T, '0', cfgHas(i, 'T')) +
        cellT(i, 'mat', r.mat, '') + cellSd(i, r) +
        cell(i, 'k', r.k, '') + td + '</tr>');
    });
    h.push('<tr class="fixed"><td class="num">像面</td><td class="typ">球面</td>' +
      '<td class="ro">无限</td><td class="ro">0.0000</td>' + pad + '</tr>');
    ensureGlassList();
    $('ldeBody').innerHTML = h.join('');
  }
  /* 半孔径列。格子里有数（CODE V 的 CIR / 手填）= 硬光阑：照常显示，追迹时光线超出即被挡。
     没数的面用灰字显示参考值，不挡光——在格子里填数就变成硬光阑。灰字来源的优先级同 Layout：
     文件写死的通光（Zemax 固定 DIAM / FLAP）→ 文件的半口径（Zemax 自动 DIAM）→ 本页按光线包络算的画图半径。
     最后一种要算完一次才有，所以计算完成后 syncSdHints() 再补一遍，不重绘整张表（不打断正在输入的格子）。 */
  var SD_HARD = '硬光阑：追迹时光线超出即被挡。清空则退回参考值';
  function sdHint(i) {
    var a = state.sdAp && state.sdAp[i], d = state.sdDraw && state.sdDraw[i];
    // 光阑面：和 Layout 的光阑刻线同一个数 —— 当前结构按 F/# 解出的光阑半径与光线包络取大。
    // 文件里的光阑 DIAM 只是某一个结构的值（恒定 F/# 的变焦，其它焦段光圈是收小的），不拿来显示
    if (i === state.stop && last && last.sys && last.sys.sdStop > 0 && last.opt.stopIdx === i
        && last.surfaces && last.surfaces.length === state.rows.length)
      return { v: Math.max(last.sys.sdStop, (last.lay && last.lay.maxR && last.lay.maxR[i]) || 0),
               why: '光阑面：当前结构在这个 F/# 下实际卡光的半径（轴上边缘光线追出来的，随焦段变），和 Layout 光阑刻线一致。填数则作为硬光阑' };
    if (a) return { v: a, why: '文件里写死的通光（Zemax 固定 DIAM / FLAP）：「一键渐晕」和 Spot 逐面裁剪按它算，MTF 追迹不裁光线。填数则作为硬光阑' };
    if (d) return { v: d, why: '文件里的半口径（Zemax 自动算的 DIAM），只用于画图，不挡光。填数则作为硬光阑' };
    var L = last && last.lay && last.lay.drawSd;
    // 空白面贴着邻面时会被 Layout 的防穿透钳位压到 ~0，那不是半口径，不显示
    if (L && last.surfaces && last.surfaces.length === state.rows.length && L[i] > 1e-3)
      return { v: L[i], why: '文件没写半口径，这是本页按光线包络算的画图半径，不挡光。填数则作为硬光阑' };
    return null;
  }
  function fmtSd(v) { return String(+(+v).toFixed(4)); }
  function cellSd(i, r) {
    var h = r.sd ? null : sdHint(i);
    return '<td><input data-r="' + i + '" data-f="sd" value="' + esc(r.sd) + '" placeholder="' + (h ? fmtSd(h.v) : '') +
      '" title="' + esc(r.sd ? SD_HARD : (h ? h.why : '')) + '" spellcheck="false" autocapitalize="off" autocorrect="off"></td>';
  }
  function syncSdHints() {
    Array.prototype.forEach.call($('ldeBody').querySelectorAll('input[data-f="sd"]'), function (el) {
      var i = +el.dataset.r, r = state.rows[i]; if (!r) return;
      var h = r.sd ? null : sdHint(i);
      el.placeholder = h ? fmtSd(h.v) : '';
      el.title = r.sd ? SD_HARD : (h ? h.why : '');
    });
  }
  /* 物距两处可改：顶栏「物距」和 LDM 物面行的厚度。改哪边都同步另一边，并写回当前结构——
     和改厚度格子写回当前结构是一个道理，否则切走再切回来，物距回到文件值、厚度却是改过的，对不上。 */
  function setObjd(text, from) {
    if (from !== $('objd')) $('objd').value = text;
    var o = $('ldeObjd'); if (o && from !== o) o.value = text;
    var c = state.cfgs && state.cfgs[state.cfg];
    if (c) c.obj = parseObjDist(text);
  }
  function cellA(i, j, v, lab, bare) {
    return '<td class="ac' + (j ? '' : ' ac0') + '"><input data-r="' + i + '" data-f="a' + j + '" value="' + esc(v) +
      '" placeholder="' + (bare ? '' : lab) + '" title="' + lab + '" spellcheck="false" autocapitalize="off" autocorrect="off"></td>';
  }
  /* 非球面系数很小，统一按指数记法显示，省列宽又不丢精度 */
  function asphDisp(t) {
    if (!t) return '';
    var v = Number(t);
    if (!isFinite(v) || v === 0) return t;
    if (Math.abs(v) >= 1e-3 && Math.abs(v) < 1e6) return t;
    return v.toExponential();
  }
  function cell(i, f, v, ph, zoo) {
    return '<td' + (zoo ? ' class="zoo" title="该值随多重结构变化"' : '') + '><input data-r="' + i +
      '" data-f="' + f + '" value="' + esc(v) + '" placeholder="' + ph +
      '" spellcheck="false" autocapitalize="off" autocorrect="off"></td>';
  }
  function cellT(i, f, v, ph) {
    return '<td class="txt"><input data-r="' + i + '" data-f="' + f + '" value="' + esc(v) + '" placeholder="' + ph +
      '" spellcheck="false" autocapitalize="off" autocorrect="off"' + (f === 'mat' && v ? ' list="glassdl"' : '') + '></td>';
  }
  /* 玻璃格的补全列表只在格子里有字时挂上。空格子 = 空气（和 Zemax 一样），点进去不该
     弹出三千多个牌号让人选；开始敲字母才出候选。keydown 在字符落进去之前就把 list
     挂上，第一个字母就有候选；退格清空后再摘掉。 */
  function glassListSync(t, willType) {
    if (t.dataset.f !== 'mat') return;
    if (willType || t.value.trim()) { if (!t.hasAttribute('list')) t.setAttribute('list', 'glassdl'); }
    else if (t.hasAttribute('list')) t.removeAttribute('list');
  }

  /* ================= 波长表 ================= */
  function wlTotal() {
    return state.wl.reduce(function (a2, r) { var v = parseFloat(r.w); return a2 + (isFinite(v) && v > 0 ? v : 0); }, 0);
  }
  function renderWL() {
    var tot = wlTotal();
    $('wlBody').innerHTML = state.wl.map(function (r, i) {
      var v = parseFloat(r.w), pct = (isFinite(v) && v > 0 && tot > 0) ? (v / tot * 100).toFixed(1) + '%' : '—';
      return '<tr data-w="' + i + '">' +
        '<td class="num">' + (i + 1) + '</td>' +
        '<td><input data-w="' + i + '" data-f="nm" value="' + esc(r.nm) + '" spellcheck="false"></td>' +
        '<td><input data-w="' + i + '" data-f="w" value="' + esc(r.w) + '" spellcheck="false"></td>' +
        '<td class="ro" data-pct="' + i + '">' + pct + '</td>' +
        '<td class="clr"><input type="color" data-w="' + i + '" data-f="c" value="' + esc(r.c) + '" aria-label="绘图颜色"></td>' +
        '<td class="pri"><input type="radio" name="pri" data-w="' + i + '"' + (i === state.pri ? ' checked' : '') + ' aria-label="设为主波长"></td>' +
        '</tr>';
    }).join('');
    $('wlBadge').textContent = state.wl.length + ' 条 · Σ权重 ' + (+wlTotal().toFixed(3));
  }
  function refreshPct() {
    var tot = wlTotal();
    state.wl.forEach(function (r, i) {
      var c = $('wlBody').querySelector('[data-pct="' + i + '"]'); if (!c) return;
      var v = parseFloat(r.w);
      c.textContent = (isFinite(v) && v > 0 && tot > 0) ? (v / tot * 100).toFixed(1) + '%' : '—';
    });
    $('wlBadge').textContent = state.wl.length + ' 条 · Σ权重 ' + (+tot.toFixed(3));
  }

  /* ================= 多重结构（CODE V ZOO） =================
     每个结构存一份「相对基础处方的覆盖项」：物距、F/#、若干面的厚度 / 曲率半径，
     以及该结构自己的渐晕系数表。切换结构时把覆盖项写进当前行，被覆盖的格子在表里标色。 */
  function parseObjDist(v) {
    var t = String(v == null ? '' : v).trim();
    if (!t || /^(inf|infinity|无限|∞)$/i.test(t)) return Infinity;
    var x = parseFloat(t);
    return (isFinite(x) && x > 0) ? x : Infinity;
  }
  function fmtObjDist(d) { return (isFinite(d) && d > 0 && d < 1e7) ? String(+d.toFixed(6)) : 'inf'; }

  function renderCfg() {
    var wrap = $('cfgWrap'), sel = $('cfg');
    if (!state.cfgs || state.cfgs.length < 2) { wrap.style.display = 'none'; sel.innerHTML = ''; return; }
    wrap.style.display = '';
    sel.innerHTML = state.cfgs.map(function (c, i) {
      return '<option value="' + i + '"' + (i === state.cfg ? ' selected' : '') + '>Z' + (i + 1) + ' · ' + esc(c.title) + '</option>';
    }).join('');
  }
  function applyCfg(i) {
    var c = state.cfgs && state.cfgs[i]; if (!c) return;
    state.cfg = i;
    Object.keys(c.thi).forEach(function (k) { if (state.rows[k]) state.rows[k].T = String(c.thi[k]); });
    Object.keys(c.rdy).forEach(function (k) { if (state.rows[k]) state.rows[k].R = (c.rdy[k] === 0 ? 'inf' : String(c.rdy[k])); });
    if (c.apmode && $('apmode')) { $('apmode').value = c.apmode; syncApMode(); }
    if (c.fno != null) $('fno').value = c.fno;
    // 按结构改视场的镜头（广角端像圈小于画幅的变焦）：最大视场和渐晕系数对应的视场表跟着结构换
    if (c.fov != null) $('fov').value = c.fov;
    if (c.vigH) state.vigH = c.vigH.slice();
    $('objd').value = fmtObjDist(c.obj == null ? Infinity : c.obj);   // JSON 里 Infinity 会变成 null
    var oc = $('ldeObjd'); if (oc) oc.value = $('objd').value;
  }
  /* 改到被结构覆盖的格子时，同时更新该结构存的值，否则一切结构就被冲掉 */
  function cfgWriteBack(ri, field, val) {
    var c = state.cfgs && state.cfgs[state.cfg]; if (!c) return;
    var v = parseFloat(val);
    if (field === 'T' && c.thi[ri] !== undefined && isFinite(v)) c.thi[ri] = v;
    if (field === 'R' && c.rdy[ri] !== undefined && isFinite(v)) c.rdy[ri] = v;
  }
  function cfgHas(ri, field) {
    var c = state.cfgs && state.cfgs[state.cfg]; if (!c) return false;
    return field === 'T' ? c.thi[ri] !== undefined : c.rdy[ri] !== undefined;
  }

  /* ================= 状态读取 ================= */
  function readState() {
    return {
      tx: rowsToText(state.rows), stop: state.stop + 1,
      apmode: $('apmode').value, aim: $('aim').checked, fmode: $('fmode').value, mtfmode: $('mtfmode').value,
      fno: num($('fno').value, 5, 0.1, 1e4),
      // 角度视场上限放到 120°：鱼眼（佳能 RF 5.2 双鱼眼半视场 95.49°）过 90° 内核能追（见 optics.js startRay）；
      // 像高模式仍按 89 mm 封顶，和原来一样
      fov: num($('fov').value, 20, 0, $('fmode').value === 'angle' ? 120 : 89),
      defoc: num($('defoc').value, 0, -1e4, 1e4),
      objd: parseObjDist($('objd').value),
      freqs: parseList($('freqs').value, [10, 30, 80]).filter(function (v) { return v > 0; }).slice(0, 4),
      wl: wlActive().list, primary: wlActive().pri, wlRaw: state.wl, pri: state.pri,
      colorby: $('colorby').value,
      ngrid: +$('ngrid').value, nfield: +$('nfield').value,
      nviz: +$('nviz').value || 3, nfviz: +$('nfviz').value || 3
    };
  }
  function wlActive() {
    var list = [], pri = 0;
    state.wl.forEach(function (r, i) {
      var nm = parseFloat(r.nm), w = parseFloat(r.w);
      if (!(nm > 150 && nm < 3000)) return;
      if (i === state.pri) pri = list.length;
      list.push({ nm: nm, w: (isFinite(w) && w > 0) ? w : 0, c: r.c });
    });
    if (!list.length) { list = [{ nm: 587.6, w: 1, c: '#C08E1A' }]; pri = 0; }
    if (!list.some(function (x) { return x.w > 0; })) list.forEach(function (x) { x.w = 1; });
    return { list: list, pri: Math.min(pri, list.length - 1) };
  }
  function num(v, d, lo, hi) { var x = parseFloat(v); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; }
  function parseList(s, d) {
    var a = String(s).split(/[\s,;]+/).map(parseFloat).filter(function (v) { return isFinite(v); });
    return a.length ? a : d;
  }
  function css(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
  /* 轴上最小 RMS 的离焦量：对若干瞳区的光线解 min Σw(y+uΔ)²，闭式 Δ = −Σwyu / Σwu²。
     只用 7 条光线，够快，可以每次重算都跑一遍。 */
  function axialBestFocus(sys, opt) {
    var lam0 = opt.lambdas[opt.primary].nm / 1000;
    var zn = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 0.99], su = 0, syu = 0;
    for (var i = 0; i < zn.length; i++) {
      var r = OPT.launch(sys, 0, 0, sys.epd / 2 * zn[i], lam0, false);
      if (!r || !r.ok || Math.abs(r.D[2]) < 1e-12) continue;
      var u = r.D[1] / r.D[2];
      su += zn[i] * u * u; syu += zn[i] * r.y * u;
    }
    return su > 1e-20 ? -syu / su : null;
  }
  function paneW(id, min) {
    var el = $(id).parentNode, w = el ? el.clientWidth : 0;
    return Math.max(min, Math.round(w || min));
  }
  function fmt(x, n) { return (isFinite(x) ? x : 0).toFixed(n === undefined ? 3 : n); }
  function hex2rgb(h) { h = h.replace('#', ''); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; }
  function mix(a, b, t) {
    var A = hex2rgb(a), B = hex2rgb(b);
    return '#' + [0, 1, 2].map(function (i) { return ('0' + Math.round(A[i] + (B[i] - A[i]) * t).toString(16)).slice(-2); }).join('');
  }
  function fieldRamp(n) {
    var c1 = css('--v1'), c2 = css('--v2'), c3 = css('--v3');
    if (n <= 1) return [c3];
    var out = [];
    for (var i = 0; i < n; i++) {
      var t = i / (n - 1);
      out.push(t < 0.5 ? mix(c1, c2, t * 2) : mix(c2, c3, (t - 0.5) * 2));
    }
    return out;
  }

  /* ================= 撤销 / 重做 / 恢复初始 =================
     不给每个按钮各挂一次记录，而是在 compute() 开头把「当前状态」和「上次记下的状态」
     做一次比对：有差异就把旧的压进撤销栈。compute 本身是防抖的，所以连续敲键盘只留一条记录，
     而任何改动路径（按钮、粘贴、下拉、导入）都自动被覆盖，不会漏。 */
  var HCTRL = ['apmode', 'fno', 'fmode', 'fov', 'defoc', 'freqs', 'mtfmode',
               'colorby', 'ngrid', 'nfield', 'nfviz', 'nviz', 'objd'];
  var HIST = { undo: [], redo: [], base: null, last: null };

  function snapshot() {
    var c = {};
    HCTRL.forEach(function (k) { c[k] = $(k).value; });
    c.aim = $('aim').checked ? 1 : 0;
    return JSON.stringify({
      rows: state.rows.map(function (r) { return [r.R, r.T, r.mat, r.sd, r.k, r.asph]; }),
      stop: state.stop, sel: state.sel, pri: state.pri,
      wl: state.wl.map(function (w) { return [w.nm, w.w, w.c]; }),
      cfg: state.cfg, cfgs: state.cfgs, vigH: state.vigH, vigAuto: state.vigAuto,
      sdDraw: state.sdDraw, sdAp: state.sdAp,
      ctl: c
    });
  }
  function applySnap(js) {
    var o = JSON.parse(js);
    state.rows = o.rows.map(function (a) {
      return { R: a[0], T: a[1], mat: a[2], sd: a[3], k: a[4], asph: a[5] };
    });
    state.stop = o.stop; state.sel = o.sel; state.pri = o.pri;
    state.wl = o.wl.map(function (a) { return { nm: a[0], w: a[1], c: a[2] }; });
    state.cfgs = o.cfgs || null; state.cfg = o.cfg || 0; state.vigH = o.vigH || null;
    state.vigAuto = o.vigAuto || null;
    if ('sdDraw' in o) { state.sdDraw = o.sdDraw || null; state.sdAp = o.sdAp || null; }
    HCTRL.forEach(function (k) { $(k).value = o.ctl[k]; });
    $('aim').checked = !!o.ctl.aim;
    syncApMode(); syncFMode(); renderCfg(); renderLDE(); renderWL();
  }
  function histSync() {
    var now = snapshot();
    $('undoBtn').disabled = !HIST.undo.length;
    $('redoBtn').disabled = !HIST.redo.length;
    $('resetBtn').disabled = !HIST.base || HIST.base === now;
  }
  function histRecord() {
    var now = snapshot();
    if (HIST.last === null) { HIST.last = now; histSync(); return; }
    if (HIST.last === now) { histSync(); return; }
    HIST.undo.push(HIST.last);
    if (HIST.undo.length > 80) HIST.undo.shift();
    HIST.redo.length = 0;
    HIST.last = now;
    histSync();
  }
  function histBase() {                       // 载入示例 / 导入 .seq 后调用
    HIST.base = snapshot(); HIST.last = HIST.base;
    HIST.undo.length = 0; HIST.redo.length = 0;
    histSync();
  }
  function histApply(js) { applySnap(js); HIST.last = snapshot(); histSync(); schedule(0); }
  function histUndo() { if (!HIST.undo.length) return; HIST.redo.push(HIST.last); histApply(HIST.undo.pop()); }
  function histRedo() { if (!HIST.redo.length) return; HIST.undo.push(HIST.last); histApply(HIST.redo.pop()); }
  function histReset() {
    if (!HIST.base || HIST.base === HIST.last) return;
    HIST.undo.push(HIST.last); HIST.redo.length = 0; histApply(HIST.base);
  }

  /* ================= MTF 多线程：按视场分给 Worker（11-17，作者要求）=================
     「MTF vs 视场」每个视场的追迹 + OTF 互不相干。主线程把系统打包（OPT.sysPack：折射率按本次的波长先算成表），
     一个视场一条消息排进队列，Worker 池里谁空了谁领下一条；Worker 里 OPT.sysUnpack 还原后只算这一个视场的 OPT.mtfVsField，
     回来按视场下标放回原位。和单线程逐个视场算的是同一段代码、同一组输入，结果逐位相同（瞄准、折射率的缓存只影响快慢）——
     tools/mtfsplit.js 拿全库逐位比过。
     · 线程数 = CPU 逻辑线程数 − 1，最多 15（同 Spot）；按这批的视场数按需建，建好的一直留着复用；
     · Worker 源码同 Spot：glassdb + optics（单文件版取内联 <script>，静态站 fetch js/），再加 mtfSubMain；
     · 主页面（槽 'main'）和对比页（槽 'cmp'）各占一个槽：同一个槽再来一批，上一批还没派出去的视场直接撤掉，
       已经在算的算完丢掉——只认最新一批，旧结果不会盖到新结果上；
     · 外圈视场先派：离轴越远追迹越贵（瞄准、渐晕），慢的先出去，最后不会剩一个慢视场单独拖着；
     · 走主线程照旧单线程算的情况：Worker 源码还没取到（页面刚打开的第一次计算）、浏览器没有 Worker、
       CPU 只有 1~2 个线程、这批总共只有 1 个视场；Worker 报错时那一批整批在主线程重算（不拼半份），
       Worker 本身起不来就整个关掉多线程。 */
  var MTF_THREADS = Math.max(1, Math.min(15, (navigator.hardwareConcurrency || 4) - 1));
  var MTFW = { st: 'idle', url: null, ws: [], q: [], live: {}, seq: 0, noted: {} };
  /* Worker 里跑的：收一个视场，回一行 */
  function mtfSubMain() {
    self.onmessage = function (e) {
      var m = e.data;
      try {
        var r = OPT.mtfVsField(OPT.sysUnpack(m.sys), Object.assign({}, m.opt, { fieldsMTF: [m.th] }));
        self.postMessage({ b: m.b, j: m.j, i: m.i, row: r.rows[0], rays: r.rays });
      } catch (err) { self.postMessage({ b: m.b, j: m.j, i: m.i, error: String((err && err.message) || err) }); }
    };
  }
  function mtfNote(why) {
    if (MTFW.noted[why]) return;
    MTFW.noted[why] = 1;
    if (window.console) console.warn('MTF 多线程：' + why);
  }
  function mtfWarm() {
    if (MTFW.st !== 'idle') return;
    if (MTF_THREADS < 2 || typeof Worker === 'undefined' || typeof Blob === 'undefined' || !window.URL || !URL.createObjectURL) { MTFW.st = 'off'; return; }
    MTFW.st = 'loading';
    Promise.all([srcText('glassdb'), srcText('optics')]).then(function (t) {
      if (MTFW.st !== 'loading') return;
      // Blob URL 一直留着（不 revoke）：后面按需加 Worker 还要用；有的浏览器在 new Worker 之后马上 revoke 会起不来
      MTFW.url = URL.createObjectURL(new Blob([t[0] + '\n' + t[1] + '\n(' + mtfSubMain.toString() + ')();'], { type: 'text/javascript' }));
      MTFW.st = 'ready';
      // 先按当前的视场数备好几个：Worker 解析源码要几十毫秒，提前建好，下一次重算就直接多线程
      try { mtfGrow(Math.min(MTF_THREADS, Math.max(2, +$('nfield').value || 6))); } catch (err) { mtfOff('建不了 Worker：' + err.message); }
    }).catch(function (err) { mtfOff('取不到 Worker 源码：' + err.message); });
  }
  function mtfGrow(n) {
    while (MTFW.ws.length < n) {
      var w = new Worker(MTFW.url);
      w.k = MTFW.ws.length; w.task = null;
      w.onmessage = mtfOnMsg;
      w.onerror = function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); mtfOff('Worker 出错：' + ((ev && ev.message) || '起不来')); };
      w.onmessageerror = function () { mtfOff('Worker 消息解不开'); };
      MTFW.ws.push(w);
    }
  }
  /* 整个关掉多线程：Worker 全停，还在算的批次在主线程重算 */
  function mtfOff(why) {
    if (MTFW.st === 'off') return;
    MTFW.st = 'off';
    MTFW.ws.forEach(function (w) { w.terminate(); });
    MTFW.ws = []; MTFW.q = [];
    mtfNote(why + '——多线程关掉，以后都在主线程单线程算');
    Object.keys(MTFW.live).forEach(function (s) {
      var b = MTFW.live[s]; delete MTFW.live[s];
      try { mtfSync(b); } catch (err) { setTimeout(function () { throw err; }); }   // 一批出错不耽误另一批
    });
  }
  function mtfCancel(slot) {
    var b = MTFW.live[slot];
    if (!b) return;
    delete MTFW.live[slot];
    MTFW.q = MTFW.q.filter(function (t) { return t.b !== b; });
  }
  function mtfSync(b) {
    var t0 = performance.now();
    var res = b.jobs.map(function (jb) { return OPT.mtfVsField(jb.sys, jb.opt); });
    b.done(res, { threads: 1, ms: performance.now() - t0 });
  }
  /* 算一批：jobs = [{ sys, opt }…]（对比页两颗一起），done(结果数组, { threads, ms })，结果和 OPT.mtfVsField 的返回一模一样。
     走主线程时 done 当场同步调用；多线程时等最后一个视场回来再调，被同一个槽的新一批顶掉就不调 */
  function mtfBatch(slot, jobs, done) {
    mtfCancel(slot);
    var b = { id: ++MTFW.seq, slot: slot, jobs: jobs, done: done, t0: performance.now(), used: {} }, tasks = [];
    jobs.forEach(function (jb, j) {
      jb.fields = OPT.mtfFieldList(jb.opt);
      jb.rows = new Array(jb.fields.length); jb.rays = 0;
      jb.fields.forEach(function (th, i) { tasks.push({ b: b, j: j, i: i, th: th }); });
    });
    if (MTFW.st === 'idle') mtfWarm();
    if (MTFW.st !== 'ready' || tasks.length < 2) { mtfSync(b); return; }
    try { jobs.forEach(function (jb) { jb.pk = OPT.sysPack(jb.sys, jb.opt); }); }
    catch (err) { mtfNote('系统打包失败（' + err.message + '）——这一批在主线程单线程算'); mtfSync(b); return; }
    try { mtfGrow(Math.min(MTF_THREADS, tasks.length)); }
    catch (err) { mtfOff('建不了 Worker：' + err.message); mtfSync(b); return; }
    b.left = tasks.length;
    tasks.sort(function (x, y) { return y.i - x.i || x.j - y.j; });
    MTFW.live[slot] = b;
    // 主页面的排在前面：对比页那一批（可能几十个视场）不该挡着主页面
    MTFW.q = slot === 'main' ? tasks.concat(MTFW.q) : MTFW.q.concat(tasks);
    mtfPump();
  }
  function mtfPump() {
    for (var k = 0; k < MTFW.ws.length && MTFW.q.length; k++) {
      var w = MTFW.ws[k];
      if (w.task) continue;
      var t = MTFW.q.shift(), jb = t.b.jobs[t.j];
      w.task = t; t.b.used[w.k] = 1;
      try { w.postMessage({ b: t.b.id, j: t.j, i: t.i, th: t.th, sys: jb.pk, opt: jb.opt }); }
      catch (err) { w.task = null; mtfFail(t.b, '发不出去（' + err.message + '）'); }
    }
  }
  function mtfOnMsg(e) {
    var w = this, t = w.task, m = e.data;
    w.task = null;
    try {
      if (t && MTFW.live[t.b.slot] === t.b && m.b === t.b.id && m.j === t.j && m.i === t.i) {
        if (m.error !== undefined) mtfFail(t.b, m.error);
        else {
          var jb = t.b.jobs[t.j];
          jb.rows[t.i] = m.row; jb.rays += m.rays;
          if (--t.b.left === 0) mtfDone(t.b);
        }
      }
    } finally { if (MTFW.st === 'ready') mtfPump(); }      // 画图出错也别把队列卡住
  }
  function mtfFail(b, why) {
    if (MTFW.live[b.slot] !== b) return;
    mtfCancel(b.slot);
    mtfNote(why + '——这一批改在主线程单线程算');
    mtfSync(b);
  }
  function mtfDone(b) {
    delete MTFW.live[b.slot];
    b.done(b.jobs.map(function (jb) {
      // 同 OPT.mtfVsField 的返回：rows / fields / rays / aiming / mode
      return { rows: jb.rows, fields: jb.fields, rays: jb.rays, aiming: jb.sys.aiming, mode: jb.opt.mtfMode === 'diff' ? 'diff' : 'geo' };
    }), { threads: Object.keys(b.used).length, ms: performance.now() - b.t0 });
  }

  /* ================= 主计算 ================= */
  /* last = 最近一次「画出来」的完整结果（含 MTF）；cur = 最近一次 compute 算出的系统（sys / opt / st / surfaces / 光路 / 像差 / 扇面），
     不含 MTF，compute 的同步部分一算完就换上。MTF 在 Worker 里算的那段时间两者不是同一次：
     画图、复制图片、表格里的提示读 last（和屏幕上的一致）；会改状态或拿系统去算的操作（最佳对焦、一键渐晕、变焦、挂凸轮、
     导出、Spot）读 cur——它们都用不到 MTF，读 cur 就和以前单线程时一样，拿到的是最新的系统，不会把旧系统的结果写进新状态（11-17 审查） */
  var last = null, cur = null;
  function compute() {
    // 半口径数组按行下标对齐。插删面在 insBtn / delBtn 里同步；粘贴会在末尾补行，这里补 null。
    // 长度对不上时光学内核会整份忽略它们（画图、一键渐晕、Spot 就全退回光线包络）。
    [state.sdDraw, state.sdAp].forEach(function (a) {
      if (!a) return;
      while (a.length < state.rows.length) a.push(null);
      if (a.length > state.rows.length) a.length = state.rows.length;
    });
    histRecord();
    SCHED = false;
    mtfCancel('main');                            // 上一次的 MTF 还在多线程里算：作废，结果不再画
    var st = readState();
    var p = OPT.parsePrescription(st.tx);
    // 待显示的提示（PENDMSG）等这一次真画出来才清：多线程算 MTF 期间又来一次重算、这次作废的话，提示留给下一次显示
    var nPend = PENDMSG.length, mseq = MSGS.seq;
    var msgs = LENSMSG.concat(p.warnings).concat(PENDMSG);
    if (p.surfaces.length < 2) {
      PENDMSG = PENDMSG.slice(nPend);
      showMsgs(msgs.concat(['至少需要 2 个面才能构成系统。']), true);
      $('surfBadge').textContent = p.surfaces.length + ' 面';
      return;
    }
    var stopIdx = Math.min(st.stop - 1, p.surfaces.length - 1);
    var opt = {
      lambdas: st.wl.map(function (x) { return { nm: x.nm, w: x.w }; }), primary: st.primary, stopIdx: stopIdx,
      apertureMode: st.apmode, fno: st.fno, epd: st.fno, rayAiming: st.aim,
      maxFov: st.fov, defocus: st.defoc, nGrid: st.ngrid, nField: st.nfield,
      freqs: st.freqs, nRayViz: st.nviz, nFieldViz: st.nfviz, colorBy: st.colorby, mtfMode: st.mtfmode,
      objDist: st.objd, sdDraw: state.sdDraw, sdAp: state.sdAp
    };
    var sys = OPT.buildSystem(p.surfaces, opt);
    // .seq 里 SETVIG 存下来的渐晕系数：把视场（像高或角度）换算成本页用的视场角后挂到系统上
    var cfgNow = state.cfgs && state.cfgs[state.cfg];
    var vsrc = (cfgNow && cfgNow.vig) || null;
    if (vsrc && vsrc.vuy && state.vigH && state.vigH.length === vsrc.vuy.length) {
      var lamV = opt.lambdas[opt.primary].nm / 1000;
      var thv = state.vigH.map(function (h) {
        return st.fmode === 'height' ? OPT.angleForHeight(sys, h, lamV) : h;
      });
      /* 文件的渐晕系数不在光阑坐标上（Zemax 关瞄准 / CODE V 的入瞳坐标）：第一次算到这个结构时换算一次，
         原表留在 vigFile（同 tools/setvig.js，镜头库里的已经换算过、带着 vigFile，这里不会再动） */
      if ((state.vigCoord === 'ep' || state.vigCoord === 'cvep') && !cfgNow.vigFile) {
        var sysB = state.vigCoord === 'ep' ? OPT.buildSystem(p.surfaces, Object.assign({}, opt, { rayAiming: false })) : sys;
        cfgNow.vigFile = JSON.parse(JSON.stringify(vsrc));
        cfgNow.vig = vsrc = OPT.vigToStop(sys, sysB, cfgNow.vigFile, thv, lamV, state.vigCoord);
      }
      sys.vig = { th: thv, vuy: vsrc.vuy, vly: vsrc.vly || vsrc.vuy,
                  vux: vsrc.vux || vsrc.vuy, vlx: vsrc.vlx || vsrc.vux || vsrc.vuy };
    }
    // 「一键渐晕」算出来的表压过文件表。存的是视场占比，不是角度 ——
    // 改了最大视场 / 视场定义方式之后照样对得上。
    var vAuto = state.vigAuto && state.vigAuto[state.cfg];
    if (vAuto && vAuto.f && vAuto.f.length === vAuto.vuy.length) {
      var lamA = opt.lambdas[opt.primary].nm / 1000;
      sys.vig = { th: vAuto.f.map(function (fr) {
                    return st.fmode === 'height' ? OPT.angleForHeight(sys, st.fov * fr, lamA) : st.fov * fr;
                  }),
                  vuy: vAuto.vuy, vly: vAuto.vly, vux: vAuto.vux, vlx: vAuto.vlx, auto: 1 };
      // 渐晕表的归一化瞳坐标分「瞄准」和「不瞄准」两套，不能混用
      if (vAuto.aim !== undefined && !!vAuto.aim !== !!st.aim)
        msgs.push('当前的光线瞄准设置（' + (st.aim ? '开' : '关') + '）和这张渐晕表算出来时（'
          + (vAuto.aim ? '开' : '关') + '）不一致。归一化瞳坐标在两种设置下指的不是同一处，'
          + '混用会让边缘视场的 MTF 明显失真——按一下「一键渐晕」按当前设置重算一遍即可。');
    }
    if (st.fmode === 'height') {                      // 视场按实像高定义（CODE V YRI）
      var lamF = opt.lambdas[opt.primary].nm / 1000, mk = function (n) {
        var out2 = [];
        for (var q = 0; q < n; q++) out2.push(n === 1 ? 0 : OPT.angleForHeight(sys, st.fov * q / (n - 1), lamF));
        return out2;
      };
      opt.fieldsMTF = mk(st.nfield);
      opt.fieldsViz = mk(st.nfviz);
      opt.fieldsFan = mk(NFAN);
      opt.maxFov = opt.fieldsMTF[opt.fieldsMTF.length - 1];
    }
    if (!opt.fieldsFan) {
      opt.fieldsFan = [];
      for (var qf = 0; qf < NFAN; qf++) opt.fieldsFan.push(opt.maxFov * qf / (NFAN - 1));
    }
    if (!isFinite(sys.efl) || Math.abs(sys.efl) > 1e7) msgs.push('系统近轴焦距发散（接近无焦），读数可能无意义。');
    if (st.apmode === 'stop' && !(p.surfaces[stopIdx] && p.surfaces[stopIdx].sd))
      msgs.push('光阑面（第 ' + (stopIdx + 1) + ' 面）没有半孔径，无法按光阑浮动，已退回 F/# 定义。');
    if (st.aim && !sys.aiming) msgs.push('本次未能启用光线瞄准（求不出光阑半径）。');
    // 像面是不是就落在轴上焦点处？（近轴细光线与光轴的交点 vs 当前像面）
    // 只取决于曲率 / 厚度 / 折射率，与孔径、非球面高次项无关，所以能直接判断
    // 「文件里的后焦距对不对」。写死的镜头和正常的 .zmx 都在 1 波以内，超过就提示。

    // 光路图 / 像差 / 光线扇面在主线程算（快）；MTF 按视场分给 Worker（mtfBatch），全部回来后一次性换上 last、整页重画。
    // 换上之前 last 还是上一次的完整结果，读 last 的地方看到的永远是同一次计算的东西。
    // 先派 MTF、再算光路 / 像差 / 扇面（12-13）：主线程算这三样的时候 Worker 已经在追 MTF 了。这三样只读 sys（瞄准的缓存除外），
    // 和 Worker 拿到的打包系统无关，先后对调不改结果。走主线程单线程时 mtfBatch 当场同步调回调，回调里现补（side）
    var t0 = performance.now();
    var lay = null, aber = null, fan = null, ri = null;
    var side = function () {
      if (lay) return;
      lay = OPT.layoutGeometry(sys, opt);
      aber = OPT.aberrations(sys, opt);
      fan = OPT.rayFan(sys, opt);
      ri = calcRI(sys, opt, st, riOpen);
      cur = { sys: sys, opt: opt, st: st, surfaces: p.surfaces, lay: lay, aber: aber, fan: fan, ri: ri };
    };
    mtfBatch('main', [{ sys: sys, opt: opt }], function (res, info) {
      side();
      var mtf = res[0], dt = performance.now() - t0;
      PENDMSG = PENDMSG.slice(nPend);
      // 渐晕本身不是问题，边缘通光率在信息卡和数据表里都有，不再刷提示
      if (mtf.mode === 'diff') {
        var pvm = 0; mtf.rows.forEach(function (r) { pvm = Math.max(pvm, r.wpv || 0); });
        if (st.ngrid < 32)
          msgs.push('衍射模式建议瞳面网格 ≥ 32²：24² 时轴上 MTF@30 会偏高约 0.03（实测 0.746 vs 收敛值 0.711）。');
        if (pvm > st.ngrid / 3)
          msgs.push('波前 PV 达 ' + pvm.toFixed(0) + ' λ，超出 ' + st.ngrid + '² 瞳网格的相位取样能力，衍射 MTF 可能失真——请调大瞳面网格或改用几何模式。');
      }
      last = { sys: sys, mtf: mtf, lay: lay, aber: aber, fan: fan, ri: ri, opt: opt, st: st, dt: dt, surfaces: p.surfaces };
      syncSdHints();
      spotStale();
      // MTF 在 Worker 里算的时候别处直接显示过的提示（导出成功、读文件出错…）不能被这次的提示盖掉
      showMsgs(MSGS.seq !== mseq ? msgs.concat(MSGS.direct) : msgs, true);
      $('surfBadge').textContent = p.surfaces.length + ' 面 · ' + pieceCount(p.surfaces) + ' 片';
      renderStatus();
      renderSpec();
      renderLayout();
      renderMTF();
      renderAber();
      renderRI();
      renderFan();
      renderDataTable();
      var thr = info.threads > 1 ? 'JS ×' + info.threads + ' 线程' : 'JS 单线程';
      $('perfBadge').textContent = (mtf.mode === 'diff' ? '衍射 · ' : '几何 · ') + mtf.rays.toLocaleString('en-US') + ' 条' + (mtf.aiming ? '（瞄准）' : '') + ' · ' + dt.toFixed(0) + ' ms';
      $('perfBadge').title = 'MTF ' + thr + (info.threads > 1 ? '（按视场分给 Worker）' : '') + '；时间含光路图、像差、扇面';
      $('stPerf').textContent = '追迹 ' + mtf.rays.toLocaleString('en-US') + ' 条 · ' + dt.toFixed(0) + ' ms · ' + thr;
      if (SCHED) $('perfBadge').textContent = '计算中…';         // 画的是上一次的，新的一次已经排上了
      syncVigBtn();
      syncZoomUI();
      writeHash(hashState(st));
    });
    side();
    if (MTFW.live.main) $('perfBadge').textContent = '计算中…';   // 多线程还在算（同步算完的话回调里已经写好了）
  }

  /* direct = 不经 compute、直接显示的提示（导出、读文件出错…）：记下来，MTF 还在 Worker 里的那次 compute 画完时一并显示 */
  var MSGS = { seq: 0, direct: [] };
  function showMsgs(list, fromCompute) {
    if (!fromCompute) { MSGS.seq++; MSGS.direct = (list || []).slice(); }
    var seenMsg = {};
    list = (list || []).filter(function (t) { if (!t || seenMsg[t]) return false; seenMsg[t] = 1; return true; });
    var el = $('msgs');
    el.innerHTML = !list.length ? '' :
      '<div class="msg">' + (list.length > 1 ? '<ul><li>' + list.join('</li><li>') + '</li></ul>' : list[0]) + '</div>';
  }

  /* ================= 状态栏 ================= */
  function renderStatus() {
    var s = last.sys, rows = last.mtf.rows, N = s.surfaces.length;
    var oal = s.zVertex[N - 1];                       // 第 1 面顶点 → 末面顶点
    $('stFno').textContent = fmt(s.fno, 4);
    $('stEfl').textContent = fmt(s.efl, 4);
    $('stBfl').textContent = fmt(s.bfl, 4);
    $('stEpd').textContent = fmt(s.epd, 4);
    $('stRed').textContent = fmt(s.mag || 0, 4);      // 无限远物时为 0
    var cw = $('stCfgWrap');
    if (state.cfgs && state.cfgs.length > 1) {
      cw.style.display = '';
      $('stCfg').textContent = 'Z' + (state.cfg + 1) + '/' + state.cfgs.length + ' ' + state.cfgs[state.cfg].title;
    } else { cw.style.display = 'none'; $('stCfg').textContent = '—'; }
    $('stOal').textContent = fmt(oal, 4);
    var lastRow = rows.length ? rows[rows.length - 1] : null;
    $('stImg').textContent = fmt(lastRow ? (lastRow.imgHc || lastRow.imgH) : 0, 4);
    $('stRms').textContent = fmt(rows.length ? rows[0].rms : 0, 2) + ' µm';
    fitStatus();
  }
  /* 底部栏放不下时（电脑窗口不够宽），按 data-fit 从小到大藏掉次要的几项：DIM → 访问量 → 追迹耗时 → 入瞳 → 最大像高 → BFL → 轴上 RMS，
     直到一行放得下——原来是出一条横向滚动条。结构 / F# / EFL / RED / OAL 一直显示；藏掉的几项镜头信息卡里都有。
     手机上那几项本来就由 CSS 藏着，这里量出来不溢出，什么都不做 */
  function fitStatus() {
    var bar = document.querySelector('.status'); if (!bar) return;
    var its = Array.prototype.slice.call(bar.querySelectorAll('[data-fit]'))
      .sort(function (a, b) { return a.dataset.fit - b.dataset.fit; });
    its.forEach(function (e) { e.classList.remove('sfit'); });
    for (var i = 0; i < its.length && bar.scrollWidth > bar.clientWidth + 1; i++) its[i].classList.add('sfit');
  }
  (function () {
    var t = null, bar = document.querySelector('.status');
    addEventListener('resize', function () { clearTimeout(t); t = setTimeout(fitStatus, 80); });
    // 访问量是外部计数脚本晚一点填进来的，数字一变宽度就变
    if (bar && window.MutationObserver) new MutationObserver(function () { clearTimeout(t); t = setTimeout(fitStatus, 80); })
      .observe(bar, { childList: true, characterData: true, subtree: true });
  })();

  /* ================= 镜头信息卡 =================
     上半「标称」来自进度表（index 条目的 spec，tools/specs_import.py 写的），载入镜头时定下来不变；
     下半「本页」每次重算都刷：一阶量 + 几个粗略的性能数，够一眼看出这颗镜头大概什么水平。
     两半故意并排放：标称焦距 85 / 算出来 84.2、标称 F1.4 / 算出来 F1.46，这种差别就是数据和产品的差别。 */
  function patentUrl(pn) {
    var q = String(pn).replace(/[\s\/\-]/g, '');
    return 'https://patents.google.com/?q=' + encodeURIComponent('(' + q + ')') + '&oq=' + encodeURIComponent(q);
  }
  /* 片数：前一段也是同一种玻璃、中间只隔一个平面（玻璃里的光阑面，如 Hologon 的中央透镜）时算同一片 */
  function pieceCount(S) {
    return S.filter(function (s, i) {
      var q = S[i - 1];
      return s.isGlass && !(q && q.isGlass && q.matLabel === s.matLabel && s.R === 0);
    }).length;
  }
  function specTile(k, v, title) {
    return '<span class="it"' + (title ? ' title="' + esc(title) + '"' : '') + '><span class="k">' + k + '</span><span class="v">' + v + '</span></span>';
  }
  function renderSpec() {
    var box = $('lensSpec');
    if (!last) { box.hidden = true; return; }
    var sp = CURORIGIN && CURORIGIN.spec, h = [];
    if (sp) {
      h.push('<span class="hd">标称 · 进度表</span>');
      if (sp.patent) h.push(specTile('专利号', '<a href="' + patentUrl(sp.patent) + '" target="_blank" rel="noopener">' + esc(sp.patent) + '</a>', '在 Google Patents 检索这个号'));
      else h.push(specTile('专利号', '<i>表里没填</i>'));
      if (sp.model) h.push(specTile('型号代码', esc(sp.model)));
      var mt = [sp.mount, sp.format, sp.type].filter(Boolean).join(' · ');
      if (mt) h.push(specTile('卡口 · 画幅 · 类型', esc(mt)));
      if (sp.focal || sp.aperture) h.push(specTile('标称焦距 · 光圈', esc([sp.focal ? sp.focal + ' mm' : '', sp.aperture || ''].filter(Boolean).join(' · '))));
      if (sp.year || sp.status) h.push(specTile('发售', esc([sp.year, sp.status].filter(Boolean).join(' · '))));
    }
    var cp = camNow(last);
    if (cp && !cp.why) {
      var C = cp.C, es = camState(cp, last), angS = camAngle(cp, es.x);
      h.push('<span class="hd">变焦凸轮 · ' + esc(C.src && C.src.engine || '') + (state.camUser ? ' · 本页拖入' : '') + '</span>');
      var gen = String(C.src && C.src.generated || '').replace(/^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d).*$/, '$1-$2 $3');
      h.push(specTile('凸轮数据', esc(gen || '—'), (C.src && C.src.tag || '') + ' · ' + (C.src && C.src.name || '') + (C.src && C.src.generated ? ' · 生成于 ' + C.src.generated : '')));
      h.push(specTile('节点 · 对焦表', C.nodes.length + ' · ' + (C.focus ? C.focus.rows.length + '×' + C.focus.rows[0].v.length : '无'),
        C.nodes.length + ' 个 ∞ 变焦节点；对焦表 ' + (C.focus ? C.focus.rows.length + ' 个焦段 × ' + C.focus.rows[0].v.length + ' 个物距（含 ∞）' : '无')));
      h.push(specTile('变焦范围', fmt(cp.fmin, 2) + '–' + fmt(cp.fmax, 2) + ' mm' + (C.rot ? ' · 环 ' + C.rot + '°' : '')));
      h.push(specTile('当前在凸轮上', fmt(-1 / es.x, 2) + ' mm' + (angS != null ? ' · ' + fmt(angS, 1) + '°' : '') +
        (es.rms > 0.02 ? ' <i>偏离 ' + (es.rms * 1000).toFixed(0) + ' µm</i>' : ''), '按表格里的变焦间隔反推；偏离 = 这些间隔和凸轮的均方根差'));
      if (cp.rows.length) h.push(specTile('对焦组所在', (isFinite(es.D) ? '物面到像面 ' + fmt(es.D, 0) + ' mm' : '∞') +
        (es.frms > 0.005 ? ' <i>偏离 ' + (es.frms * 1000).toFixed(0) + ' µm</i>' : ''),
        '按表格里的对焦间隔在对焦表上反推的对焦距离；和顶栏「物距」对不上就是还没按「最佳对焦」'));
      if (C.groups && C.groups.length) h.push(specTile('对焦组', esc(camGroupsOf(C, 'focus') || '—'),
        '随变焦移动：' + (camGroupsOf(C, 'zoom') || '—') + '；' + C.groups.map(function (g) { return g.name + ' ' + (g.label || g.zoom + '/' + g.focus); }).join('，')));
    }
    var s2 = last.sys, rows = last.mtf.rows, N = s2.surfaces.length, freqs = last.opt.freqs || [];
    var oal = s2.zVertex[N - 1], nGlass = pieceCount(s2.surfaces);
    var r0 = rows[0], rN = rows[rows.length - 1];
    h.push('<span class="hd">本页 · 按当前状态算</span>');
    h.push(specTile('焦距 · F/#', fmt(s2.efl, 2) + ' mm · F/' + fmt(s2.fno, 2), '主波长近轴焦距；F/# 按顶栏「孔径定义」'));
    h.push(specTile('总长 · 后截距', fmt(oal, 2) + ' <i>+</i> ' + fmt(s2.bfl, 2) + ' <i>= ' + fmt(oal + s2.bfl, 2) + '</i>', '第 1 面顶点到末面顶点 + 末面到像面 = 首面到像面'));
    h.push(specTile('入瞳 · 最大像高', 'φ' + fmt(s2.epd, 2) + ' · ' + fmt(rN ? (rN.imgHc || rN.imgH) : 0, 2), '入瞳直径 / 最大视场的主光线像高'));
    h.push(specTile('片数 · 面数 · 结构', nGlass + ' · ' + N + ' · ' + (state.cfgs ? state.cfgs.length : 1)));
    if (r0 && rN) {
      h.push(specTile('轴上 · 边缘 RMS', fmt(r0.rms, 1) + ' <i>/</i> ' + fmt(rN.rms, 1) + ' µm', '主波长几何弥散斑 RMS 半径'));
      var mt2 = [];
      for (var qi = 0; qi < Math.min(2, freqs.length); qi++)
        mt2.push(freqs[qi] + ': ' + fmt(r0.T[qi], 2) + ' <i>/</i> ' + fmt(rN.T[qi], 2) + '<i>T</i> ' + fmt(rN.S[qi], 2) + '<i>S</i>');
      if (mt2.length) h.push(specTile('MTF 中心 / 边缘', mt2.join(' &nbsp; '), '按频率 cyc/mm：中心 T / 边缘 T · S（' + (last.mtf.mode === 'diff' ? '衍射' : '几何') + '）'));
      if (rN.thru != null) h.push(specTile('边缘通光率', fmt(rN.thru * 100, 0) + '%', '最大视场的等效通光瞳面积占比（渐晕）'));
    }
    if (last.ri && last.ri.rows && last.ri.rows.length) {
      var riN = last.ri.rows[last.ri.rows.length - 1];
      h.push(specTile('边缘相对照度', fmt(riN.ri * 100, 1) + '% <i>(' + fmtEv(riN.ev) + ')</i>',
        '最边缘视场像空间投影立体角相对轴上之比（含 cos⁴θ、瞳像差与通光渐晕）'));
    }
    var A = last.aber, pri = last.opt.primary;
    if (A && A.dist && A.dist[pri]) {
      var dmax = 0, dh = 0;
      A.dist[pri].pts.forEach(function (q) { if (Math.abs(q[0]) > Math.abs(dmax)) { dmax = q[0]; dh = q[1]; } });
      h.push(specTile('最大畸变', fmt(dmax, 2) + '% <i>@' + fmt(dh, 1) + ' mm</i>'));
    }
    box.innerHTML = h.join('');
    box.hidden = false;
  }

  /* ================= Layout ================= */
  function drawLayout(C, ids) {
    var L = C.lay, s = C.sys, svg = $(ids.svg);
    var fieldCols = fieldRamp(L.fields.length);
    var inkC = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3');
    var glass = css('--glass'), glass2 = css('--glass-2'), gstroke = css('--glass-stroke');

    var minZ = 1e9, maxZ = -1e9, maxY = 0;
    L.elements.forEach(function (e) {
      e.front.concat(e.back).forEach(function (p) {
        minZ = Math.min(minZ, p[0]); maxZ = Math.max(maxZ, p[0]); maxY = Math.max(maxY, Math.abs(p[1]));
      });
    });
    L.bundles.forEach(function (b) {
      b.rays.forEach(function (r) {
        r.forEach(function (p) { minZ = Math.min(minZ, p[0]); maxZ = Math.max(maxZ, p[0]); maxY = Math.max(maxY, Math.abs(p[1])); });
      });
    });
    if (!isFinite(minZ) || minZ > maxZ) { svg.innerHTML = ''; return; }
    maxZ = Math.max(maxZ, s.zImg); minZ = Math.min(minZ, L.zEnter);
    maxY = Math.max(maxY, s.epd / 2) * 1.13;
    var padZ = (maxZ - minZ) * 0.035 + 1;

    var W = maxZ - minZ + 2 * padZ, H = 2 * maxY;
    // 按卡片的实际宽度画（手机上 340 px 左右）；原来至少画 480 px 宽，手机上右半边（后组、像面）被裁掉
    var avail = paneW(ids.svg, 260);
    var scale = Math.min(avail / W, 560 / H);
    var PX = avail, PY = Math.max(110, H * scale);
    var xoff = (PX - W * scale) / 2;
    var X = function (z) { return xoff + (z - minZ + padZ) * scale; };
    var Y = function (y) { return PY / 2 - y * scale; };
    var P = function (z, y) { return X(z).toFixed(3) + ' ' + Y(y).toFixed(3); };
    /* 线宽、虚线、标注都按「屏幕上的像素」定：data-sw / data-da / data-tx 记下倍率 1 时的值，
       Layout 放大时 layApply 按倍率反除（见 layMarks），放大只让几何变大，线条和字不跟着变粗变大。 */
    /* 手机（窄于 480）线宽整体 × 0.75：镜片轮廓 1.15 → 0.86、光线 1.05 → 0.79，图缩到三百来像素宽时原来的线显得粗。
       电脑保持原线宽：试过也 × 0.75，1.5 倍屏上 0.79 px 的光线只占 1.2 个物理像素，斜线沿线亮度起伏 ~15%（原来 1.05 是 ~6.5%），
       作者看着有锯齿；原线宽本来就比 MTF 的 1.5 细。手机 3 倍屏上 0.79 px = 2.4 个物理像素，不出这个问题 */
    var lwK = avail < 480 ? 0.75 : 1;
    var sw = function (w) { w = +(w * lwK).toFixed(3); return ' stroke-width="' + w + '" data-sw="' + w + '"'; };
    var dash = function (da) { return da ? ' stroke-dasharray="' + da + '" data-da="' + da + '"' : ''; };
    var label = function (ax, ay, dx, dy, anchor, text) {
      return '<g data-tx="' + ax.toFixed(3) + '" data-ty="' + ay.toFixed(3) + '" transform="translate(' + ax.toFixed(3) + ' ' + ay.toFixed(3) + ')">' +
        '<text x="' + dx + '" y="' + dy + '" fill="' + ink2 + '" font-size="10.5" text-anchor="' + anchor +
        '" font-family="IBM Plex Mono, monospace">' + text + '</text></g>';
    };
    var g = [];

    // 光轴中心线：同 CODE V 的 VIE，从第 1 面顶点前 lead（= 入射段的长度）处画到像面，不再横贯整张图
    g.push('<line x1="' + X(-(L.lead || 0)).toFixed(3) + '" y1="' + Y(0) + '" x2="' + X(s.zImg).toFixed(3) + '" y2="' + Y(0) +
      '" stroke="' + ink3 + '"' + sw(1) + dash('7 4') + ' opacity=".5"/>');

    // class="lglass"：手机上只给镜片这一组套锐化（head.html「图表锐化」），光线 / 轨迹这种细斜线锐化后出锯齿，不套
    g.push('<g class="lglass" stroke="' + gstroke + '"' + sw(1.15) + ' stroke-linejoin="round">');
    L.elements.forEach(function (e) {
      var d = 'M' + e.front.map(function (p) { return P(p[0], p[1]); }).join(' L') +
        ' L' + e.back.slice().reverse().map(function (p) { return P(p[0], p[1]); }).join(' L') + ' Z';
      g.push('<path d="' + d + '" fill="' + (e.cemented ? glass2 : glass) + '" fill-opacity=".9"/>');
    });
    g.push('</g>');

    var byW = L.byWvl, wlCols = C.wlCols || [];
    L.bundles.forEach(function (b) {
      var c = byW ? (wlCols[b.wi] || fieldCols[0]) : (fieldCols[b.fi] || fieldCols[fieldCols.length - 1]);
      var da = byW ? DASH[b.wi % DASH.length] : '';
      // stroke-opacity 放在组上逐条继承，和原来每条 opacity 的叠加效果一样（组级 opacity 会把整束当一张图层合成）
      g.push('<g fill="none" stroke="' + c + '"' + sw(1.05) + ' stroke-opacity=".92"' + dash(da) + '>');
      b.rays.forEach(function (r) {
        g.push('<path d="' + r.map(function (p, j) { return (j ? 'L' : 'M') + P(p[0], p[1]); }).join(' ') + '"/>');
      });
      g.push('</g>');
    });

    var si = C.opt.stopIdx, zs = s.zVertex[si];
    if (zs !== undefined) {
      // 光阑刻线的半径要和镜片外形用同一个数（layoutGeometry 的 drawSd）。
      // 原来用 sys.sdStop —— 那是孔径定义解出来的「近轴光瞳半径」，
      // 实际边缘光线因为光瞳球差会落得更高（85 GM II 的 1.6m 结构：光线到 17.09，sdStop 只有 16.59），
      // 于是光线从刻线中间穿过去，看着像和光阑打架。
      // 但表里没填硬光阑时，文件里那个光阑 DIAM 只是某一个结构的值（索尼 20-70 G 的 9.504 是长焦端的），
      // 恒定 F/# 的变焦在其它焦段光圈是收小的：真正卡光的半径是当前 F/# 解出来的 sdStop（实际光线追出来的），
      // 再和本结构光线在光阑面的包络取大，刻线才会贴着光束。
      var hs = s.surfaces[si].sd || (L.sdStop > 0 && Math.max(L.sdStop, L.maxR[si] || 0))
        || (L.drawSd && L.drawSd[si]) || Math.max(L.maxR[si] * 1.06, s.epd / 2);
      g.push('<line x1="' + X(zs) + '" y1="' + Y(hs) + '" x2="' + X(zs) + '" y2="' + Y(hs * 1.4 + 0.5) + '" stroke="' + inkC + '"' + sw(2) + '/>');
      g.push('<line x1="' + X(zs) + '" y1="' + Y(-hs) + '" x2="' + X(zs) + '" y2="' + Y(-hs * 1.4 - 0.5) + '" stroke="' + inkC + '"' + sw(2) + '/>');
      g.push(label(X(zs), Y(hs * 1.4 + 0.5), 0, -5, 'middle', '光阑'));
    }

    // 像面线高度 = 最大视场的实像高，和光线落点齐平
    var maxH = 0;
    if (C.mtf.rows.length) C.mtf.rows.forEach(function (r) { maxH = Math.max(maxH, r.imgH || 0); });
    L.bundles.forEach(function (b) {
      b.rays.forEach(function (r) {
        var p = r[r.length - 1];
        if (p && Math.abs(p[0] - s.zImg) < 1e-6) maxH = Math.max(maxH, Math.abs(p[1]));
      });
    });
    var ih = maxH > 1e-6 ? maxH : maxY * 0.2;
    g.push('<line x1="' + X(s.zImg) + '" y1="' + Y(ih) + '" x2="' + X(s.zImg) + '" y2="' + Y(-ih) + '" stroke="' + inkC + '"' + sw(2) + '/>');
    g.push(label(X(s.zImg), Y(ih), -5, -5, 'end', '像面'));

    svg.setAttribute('viewBox', '0 0 ' + PX.toFixed(0) + ' ' + PY.toFixed(0));
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.innerHTML = g.join('');
    if (ids.svg === 'layout') { LAYZ.box = [xoff, 0, PX - xoff, PY]; layBase(+PX.toFixed(0), +PY.toFixed(0)); }   // 重绘后保留用户的缩放视窗

    var drawn = L.bundles.reduce(function (a2, b) { return a2 + b.rays.length; }, 0);
    $(ids.badge).textContent = L.elements.length + ' 片 · ' + drawn + ' 条';
    if (byW) {
      var seen = {}, items = [];
      L.bundles.forEach(function (b) {
        if (seen[b.wi]) return; seen[b.wi] = 1;
        items.push('<span class="lg"><span class="sw" style="background:' + (wlCols[b.wi] || fieldCols[0]) +
          (DASH[b.wi % DASH.length] ? ';border-top:2.5px dashed ' + (wlCols[b.wi] || fieldCols[0]) + ';background:none;height:0' : '') +
          '"></span>' + b.nm + ' nm</span>');
      });
      $(ids.legend).innerHTML = items.join('') +
        '<span class="lg conv">视场 ' + L.fields.map(function (f) { return f.toFixed(1) + '°'; }).join(' / ') +
        ' · 颜色与线型同时区分波长 · 1 : 1</span>';
    } else {
      $(ids.legend).innerHTML = L.bundles.map(function (b) {
        var sp = b.span ? '<span style="color:' + ink3 + '"> [' + b.span.lo.toFixed(2) + ', ' + b.span.hi.toFixed(2) + ']</span>'
          : '<span style="color:' + ink3 + '"> 全渐晕</span>';
        return '<span class="lg"><span class="sw" style="background:' + (fieldCols[b.fi] || fieldCols[0]) + '"></span>' +
          b.field.toFixed(1) + '°' + sp + '</span>';
      }).join('') + '<span class="lg conv">方括号 = 该视场未渐晕的子午瞳区间'
        + (C.sys.vig ? (C.sys.vig.auto ? '（按通光重算）' : '（来自文件的渐晕系数）') : '（按通光实时追迹）')
        + ' · 主波长 ' + C.opt.lambdas[C.opt.primary].nm + ' nm · 1 : 1</span>';
    }
  }

  /* ================= Layout 缩放 / 平移 / 复制图片 =================
     缩放改的是 viewBox：几何按矢量重新栅格化，镜片轮廓按 40× 下 < 0.3 px 的精度采样（optics.js 的 profile），
     放大后仍是光滑曲线。线宽、虚线节距、「光阑 / 像面」标注按倍率反除（layMarks），始终是屏幕上的
     原始粗细和字号——只改 viewBox 的话 3× 时光线就有 3 px 粗、标注 30 px 高，看着糊。
     状态存成「视窗中心在整图里的比例 + 倍率」，每次重算重绘（换镜头、改参数、窗口变宽）之后
     按比例还原，所以放大着改一个曲率半径，视窗不会跳回整图。倍率 1 就是整图，此时不能平移。 */
  var LAYZ = { W: 0, H: 0, cx: 0.5, cy: 0.5, zoom: 1, drag: null };
  function layBase(W, H) {
    if (W !== LAYZ.W || H !== LAYZ.H) { LAYZ.W = W; LAYZ.H = H; }
    layApply();
  }
  function layApply() {
    var svg = $('layout'); if (!LAYZ.W) return;
    var w = LAYZ.W / LAYZ.zoom, h = LAYZ.H / LAYZ.zoom;
    if (LAYZ.zoom <= 1.0001) { LAYZ.zoom = 1; LAYZ.cx = 0.5; LAYZ.cy = 0.5; w = LAYZ.W; h = LAYZ.H; }
    // 视窗中心夹在整图范围内，放大后不能把图整个拖出视野
    var cx = Math.min(Math.max(LAYZ.cx * LAYZ.W, w / 2), LAYZ.W - w / 2), cy = Math.min(Math.max(LAYZ.cy * LAYZ.H, h / 2), LAYZ.H - h / 2);
    LAYZ.cx = cx / LAYZ.W; LAYZ.cy = cy / LAYZ.H;
    svg.setAttribute('viewBox', (cx - w / 2).toFixed(4) + ' ' + (cy - h / 2).toFixed(4) + ' ' + w.toFixed(4) + ' ' + h.toFixed(4));
    svg.classList.toggle('zoomed', LAYZ.zoom > 1);
    $('layZoomLbl').textContent = LAYZ.zoom.toFixed(1) + '×';
    layMarks(svg, LAYZ.zoom);
  }
  /* 线宽 / 虚线 / 标注换算回屏幕像素：drawLayout 把倍率 1 时的值记在 data-sw / data-da / data-tx·ty 上。
     元素不多（线宽和虚线挂在组上，光线逐条继承），滚轮每一格都重设一遍也只是几十个属性 */
  function layMarks(svg, z) {
    var k = 1 / z, i, el, list;
    list = svg.querySelectorAll('[data-sw]');
    for (i = 0; i < list.length; i++) { el = list[i]; el.setAttribute('stroke-width', +(el.getAttribute('data-sw') * k).toPrecision(6)); }
    list = svg.querySelectorAll('[data-da]');
    for (i = 0; i < list.length; i++) {
      el = list[i];
      el.setAttribute('stroke-dasharray', el.getAttribute('data-da').split(/[\s,]+/).map(function (v) { return +(v * k).toPrecision(6); }).join(' '));
    }
    list = svg.querySelectorAll('[data-tx]');
    for (i = 0; i < list.length; i++) {
      el = list[i];
      el.setAttribute('transform', 'translate(' + el.getAttribute('data-tx') + ' ' + el.getAttribute('data-ty') + ')' + (z === 1 ? '' : ' scale(' + +k.toPrecision(6) + ')'));
    }
  }
  /* 屏幕坐标 → viewBox 坐标（CTM 里已含 meet 的留白偏移，直接用它最准） */
  function layPt(svg, ev) {
    var pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    var m = svg.getScreenCTM(); if (!m) return null;
    return pt.matrixTransform(m.inverse());
  }
  /* 以 (px,py)（viewBox 坐标）为不动点缩放 f 倍 */
  function layZoomAt(f, px, py) {
    var z0 = LAYZ.zoom, z1 = Math.min(40, Math.max(1, z0 * f));
    if (z1 === z0) return;
    if (px == null) { px = LAYZ.cx * LAYZ.W; py = LAYZ.cy * LAYZ.H; }
    // 不动点：p 在新旧视窗里的相对位置不变 → 新中心 = p − (p − 旧中心)·z0/z1
    var cx = LAYZ.cx * LAYZ.W, cy = LAYZ.cy * LAYZ.H;
    LAYZ.cx = (px - (px - cx) * z0 / z1) / LAYZ.W; LAYZ.cy = (py - (py - cy) * z0 / z1) / LAYZ.H;
    LAYZ.zoom = z1; layApply();
  }
  (function () {
    var svg = $('layout');
    /* 滚轮什么时候归 Layout 缩放：
         ① 指针在镜头绘图区（LAYZ.box，drawLayout / drawZoomLayout 记的镜片 + 光线范围）里——边上的标注、留白不算；
         ② 指针是自己移进来的——页面滚动时图会从静止的鼠标下面滑过去，那时的滚轮属于页面，照常往下滚。
            页面最近一次滚动晚于指针在图上最近一次移动，就说明是「图滑到了鼠标下面」，不截。
       变焦三态图有两三屏高，不这样的话往下滚页面，滚到一半就变成了缩放。 */
    var lastMove = 0, lastScroll = 0;
    addEventListener('scroll', function () { lastScroll = performance.now(); }, { passive: true, capture: true });
    svg.addEventListener('pointermove', function (ev) { if (ev.movementX || ev.movementY) lastMove = performance.now(); });
    svg.addEventListener('wheel', function (ev) {
      if (!LAYZ.W) return;
      var p = layPt(svg, ev); if (!p) return;
      var b = LAYZ.box;
      if (b && (p.x < b[0] || p.x > b[2] || p.y < b[1] || p.y > b[3])) return;
      if (lastScroll > lastMove) return;
      ev.preventDefault();
      layZoomAt(Math.pow(1.0015, -ev.deltaY), p.x, p.y);   // 每 100 单位约 ×1.16，触控板的细刻度也顺滑
    }, { passive: false });
    svg.addEventListener('pointerdown', function (ev) {
      if (LAYZ.zoom <= 1 || ev.button !== 0) return;
      var p = layPt(svg, ev); if (!p) return;
      LAYZ.drag = { x: p.x, y: p.y, cx: LAYZ.cx, cy: LAYZ.cy };
      svg.setPointerCapture(ev.pointerId); svg.classList.add('dragging');
    });
    svg.addEventListener('pointermove', function (ev) {
      var d = LAYZ.drag; if (!d) return;
      var p = layPt(svg, ev); if (!p) return;
      // 拖动时 viewBox 在变，CTM 跟着变；用拖动起点时的中心 + 当前指针差算，避免累积漂移
      LAYZ.cx = d.cx - (p.x - d.x) / LAYZ.W; LAYZ.cy = d.cy - (p.y - d.y) / LAYZ.H;
      layApply();
      var q = layPt(svg, ev); if (q) { d.x = q.x; d.y = q.y; d.cx = LAYZ.cx; d.cy = LAYZ.cy; }
    });
    var end = function (ev) { if (!LAYZ.drag) return; LAYZ.drag = null; svg.classList.remove('dragging'); try { svg.releasePointerCapture(ev.pointerId); } catch (e) {} };
    svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
    svg.addEventListener('dblclick', function () { LAYZ.zoom = 1; layApply(); });
    $('layZoomIn').addEventListener('click', function () { layZoomAt(1.5); });
    $('layZoomOut').addEventListener('click', function () { layZoomAt(1 / 1.5); });
    $('layZoomReset').addEventListener('click', function () { LAYZ.zoom = 1; layApply(); });
  })();

  /* ================= 复制图片（各图卡通用） =================
     按屏幕上的实际排版，把一张卡里的图连同图例、标注逐个元素画进一张 PNG（屏幕尺寸 × scale）：
       · svg → 序列化成图片贴上，按 scale 倍的像素栅格化；Layout 放大时线宽 / 标注已由 layMarks 换算过，
         出图里的粗细字号和屏幕上一样，视窗也就是当前缩放的那一块；
       · canvas（Spot 的光斑格）→ 直接贴；
       · 文字 → canvas fillText，字体取元素算出来的样式（网页已载入的字体 canvas 也能用，图例和屏幕上一模一样）；
       · 有底色 / 边框的元素（图例色块、波长虚线色块、Spot 格子的黑底、对比页状态栏的分隔线）→ 画矩形 / 线。
     根节点只挑图、图例、状态栏，表单控件和按钮不在里面；万一碰到也跳过。
     svg 里的字（坐标刻度、「光阑」标注）不跟着 svg 转位图——<img> 里的 svg 拿不到网页字体，会退回系统字体；
     改为从图上摘掉，再按每个 <text> 在屏幕上的变换矩阵（getScreenCTM，含 viewBox 缩放、旋转、Layout 标注的反缩放）
     用 canvas 原样写回去，字体、字号、描边衬底都和屏幕一致。
     底色用面板色，否则透明底贴到深色软件里看不见。 */
  function snapPng(roots, caption, scale) {
    scale = scale || 2;
    roots = roots.filter(function (el) { return el && el.getClientRects().length; });
    if (!roots.length) return Promise.reject(new Error('卡片里还没有图'));
    var L = 1e9, T = 1e9, R = -1e9, B = -1e9;
    roots.forEach(function (el) {
      var r = el.getBoundingClientRect();
      L = Math.min(L, r.left); T = Math.min(T, r.top); R = Math.max(R, r.right); B = Math.max(B, r.bottom);
    });
    var pad = 12, capH = caption ? 24 : 0;
    var W = Math.ceil(R - L + 2 * pad), H = Math.ceil(B - T + 2 * pad + capH);
    var ox = L - pad, oy = T - pad - capH;                 // 画布原点对应的页面坐标
    var ops = [], range = document.createRange();
    var alpha = function (c) { var m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return c && c !== 'transparent' ? 1 : 0; var p = m[1].split(','); return p.length > 3 ? parseFloat(p[3]) : 1; };
    var norm = function (s) { return s.replace(/\s+/g, ' '); };
    function textOps(node, cs) {
      var s = node.nodeValue, i0 = s.search(/\S/);
      if (i0 < 0) return;
      var i1 = s.length; while (i1 > i0 && /\s/.test(s.charAt(i1 - 1))) i1--;
      var st = { font: cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily,
                 col: cs.color, ls: cs.letterSpacing, up: cs.textTransform === 'uppercase' };
      range.setStart(node, i0); range.setEnd(node, i1);
      var rs = range.getClientRects();
      if (rs.length <= 1) {
        var r0 = rs[0] || range.getBoundingClientRect();
        ops.push({ text: norm(s.slice(i0, i1)), x: r0.left, top: r0.top, h: r0.height, st: st });
        return;
      }
      // 折行的文字：逐字取位置，按行分段各画各的
      var cur = null;
      for (var i = i0; i < i1; i++) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        var cr = range.getClientRects()[0], ch = s.charAt(i);
        if (!cr || !cr.width) continue;
        if (!cur || Math.abs(cr.top - cur.top) > 1) {
          if (/\s/.test(ch)) continue;                   // 行首空白不画，免得整行右移一格
          cur = { text: '', x: cr.left, top: cr.top, h: cr.height, st: st }; ops.push(cur);
        }
        cur.text += ch;
      }
      ops.forEach(function (o) { if (o.st === st) o.text = norm(o.text).replace(/\s+$/, ''); });
    }
    function walk(el) {
      if (el.nodeType !== 1 || !el.getClientRects().length) return;
      var tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'TEXTAREA') return;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      var r = el.getBoundingClientRect();
      if (tag === 'SVG') {
        var texts = [];
        Array.prototype.forEach.call(el.querySelectorAll('text'), function (t) {
          var tc = getComputedStyle(t), s2 = (t.textContent || '').trim(), m = t.getScreenCTM();
          if (!s2 || !m || !t.getClientRects().length || tc.visibility === 'hidden' || tc.display === 'none') return;
          var xs = t.x && t.x.baseVal, ys = t.y && t.y.baseVal;
          texts.push({ s: s2, m: m, x: xs && xs.numberOfItems ? xs.getItem(0).value : 0, y: ys && ys.numberOfItems ? ys.getItem(0).value : 0,
                       font: tc.fontStyle + ' ' + tc.fontWeight + ' ' + tc.fontSize + ' ' + tc.fontFamily,
                       fill: tc.fill, stroke: tc.stroke, sw: parseFloat(tc.strokeWidth) || 0, halo: /^stroke/.test(tc.paintOrder || ''),
                       a: (parseFloat(tc.opacity) || 1) * (tc.fillOpacity === '' ? 1 : parseFloat(tc.fillOpacity)),
                       anchor: tc.textAnchor === 'middle' ? 'center' : tc.textAnchor === 'end' ? 'right' : 'left' });
        });
        ops.push({ svg: el, r: r, texts: texts });
        return;
      }
      if (tag === 'CANVAS') { ops.push({ canvas: el, r: r }); return; }
      if (alpha(cs.backgroundColor) > 0) ops.push({ fill: cs.backgroundColor, r: r, rad: parseFloat(cs.borderTopLeftRadius) || 0 });
      ['Top', 'Right', 'Bottom', 'Left'].forEach(function (sd) {
        var w = parseFloat(cs['border' + sd + 'Width']), bs = cs['border' + sd + 'Style'], bc = cs['border' + sd + 'Color'];
        if (w > 0 && bs !== 'none' && bs !== 'hidden' && alpha(bc) > 0)
          ops.push({ border: sd, r: r, w: w, col: bc, dash: bs === 'dashed' ? [w * 2, w * 1.4] : bs === 'dotted' ? [w, w] : null });
      });
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) textOps(n, cs); else walk(n);
      }
    }
    roots.forEach(walk);
    // svg 先各自转成图片（异步），再按文档顺序一次画完，前后遮挡关系和屏幕上一致
    var loads = ops.filter(function (o) { return o.svg; }).map(function (o) {
      return new Promise(function (res, rej) {
        var clone = o.svg.cloneNode(true);
        Array.prototype.forEach.call(clone.querySelectorAll('text'), function (t) { t.parentNode.removeChild(t); });   // 字由 canvas 写
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', Math.max(1, Math.round(o.r.width * scale)));
        clone.setAttribute('height', Math.max(1, Math.round(o.r.height * scale)));
        var url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml;charset=utf-8' }));
        var img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); o.img = img; res(); };
        img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('SVG 转位图失败')); };
        img.src = url;
      });
    });
    return Promise.all(loads).then(function () {
      var c = document.createElement('canvas'); c.width = Math.round(W * scale); c.height = Math.round(H * scale);
      var ctx = c.getContext('2d');
      ctx.scale(scale, scale);
      ctx.fillStyle = css('--panel'); ctx.fillRect(0, 0, W, H);
      var text = function (s, x, top, h, st) {
        ctx.font = st.font; ctx.fillStyle = st.col; ctx.textBaseline = 'alphabetic';
        if ('letterSpacing' in ctx) ctx.letterSpacing = (st.ls && st.ls !== 'normal') ? st.ls : '0px';
        if (st.up) s = s.toUpperCase();
        var m = ctx.measureText(s), a = m.fontBoundingBoxAscent, d = m.fontBoundingBoxDescent;
        // 行框里文字的基线：内容区（上 + 下伸）在行框里垂直居中，基线在内容区顶 + 上伸处
        var y = (a != null && d != null) ? top + (h - (a + d)) / 2 + a : top + h * 0.78;
        ctx.fillText(s, x, y);
      };
      if (caption) text(caption, pad, pad, 16, { font: '600 12.5px ' + getComputedStyle(document.body).fontFamily, col: css('--ink-2') });
      ops.forEach(function (o) {
        var r = o.r, x = r ? r.left - ox : o.x - ox, y = r ? r.top - oy : o.top - oy;
        if (o.img) {
          ctx.drawImage(o.img, x, y, r.width, r.height);
          o.texts.forEach(function (t) {
            ctx.save();
            ctx.setTransform(scale * t.m.a, scale * t.m.b, scale * t.m.c, scale * t.m.d, scale * (t.m.e - ox), scale * (t.m.f - oy));
            ctx.font = t.font; ctx.textAlign = t.anchor; ctx.textBaseline = 'alphabetic'; ctx.globalAlpha = t.a;
            if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
            if (t.halo && t.stroke && t.stroke !== 'none' && t.sw > 0) {
              ctx.lineWidth = t.sw; ctx.strokeStyle = t.stroke; ctx.lineJoin = 'round'; ctx.strokeText(t.s, t.x, t.y);
            }
            if (t.fill && t.fill !== 'none') { ctx.fillStyle = t.fill; ctx.fillText(t.s, t.x, t.y); }
            ctx.restore();
          });
        }
        else if (o.canvas) { try { ctx.drawImage(o.canvas, x, y, r.width, r.height); } catch (e) { } }
        else if (o.fill) {
          ctx.fillStyle = o.fill; ctx.beginPath();
          if (o.rad > 0 && ctx.roundRect) ctx.roundRect(x, y, r.width, r.height, Math.min(o.rad, r.width / 2, r.height / 2)); else ctx.rect(x, y, r.width, r.height);
          ctx.fill();
        } else if (o.border) {
          ctx.strokeStyle = o.col; ctx.lineWidth = o.w; ctx.setLineDash(o.dash || []); ctx.beginPath();
          var h2 = o.w / 2;
          if (o.border === 'Top') { ctx.moveTo(x, y + h2); ctx.lineTo(x + r.width, y + h2); }
          else if (o.border === 'Bottom') { ctx.moveTo(x, y + r.height - h2); ctx.lineTo(x + r.width, y + r.height - h2); }
          else if (o.border === 'Left') { ctx.moveTo(x + h2, y); ctx.lineTo(x + h2, y + r.height); }
          else { ctx.moveTo(x + r.width - h2, y); ctx.lineTo(x + r.width - h2, y + r.height); }
          ctx.stroke(); ctx.setLineDash([]);
        } else if (o.text) text(o.text, x, y, o.h, o.st);
      });
      return new Promise(function (res, rej) {
        c.toBlob(function (b) { b ? res(b) : rej(new Error('toBlob 失败')); }, 'image/png');
      });
    });
  }
  function flashBtn(btn, text, ok) {
    var old = btn.dataset.label || btn.textContent;
    btn.dataset.label = old;
    btn.textContent = text; btn.classList.toggle('ok', !!ok);
    clearTimeout(btn._ft);
    btn._ft = setTimeout(function () { btn.textContent = old; btn.classList.remove('ok'); }, 1800);
  }
  /* 当前镜头的一行说明，写在图的左上角：换着镜头连续复制几张，贴出去也分得清哪张是哪颗 */
  function lensCaption() {
    var e = state.libId ? idxEntry(state.libId) : null;
    var nm = e ? (e.brand ? e.brand + ' ' : '') + e.name + (e.origin ? '（' + e.origin + '）' : '')
      : (state.imp && IMPREC ? (IMPREC.name || IMPREC.title || '导入的镜头') : '自定义处方');
    var c = state.cfgs && state.cfgs[state.cfg];
    return nm + (c ? ' · Z' + (state.cfg + 1) + ' ' + c.title : '');
  }
  function cmpCaption(k) {
    var C = CMP[k], L = C.L, c = L && L.cfgs && L.cfgs[C.cfg];
    return k + ' · ' + (C.brand ? C.brand + ' ' : '') + (C.name || '') + (C.entry && C.entry.origin ? '（' + C.entry.origin + '）' : '')
      + (c ? ' · Z' + (C.cfg + 1) + ' ' + c.title : '');
  }
  /* 各卡片出图用哪几块、左上角写什么；ready() 为假时按钮只提示「还没有图」 */
  var COPYSPEC = {
    layout: { ids: ['layout', 'layoutLegend'], title: '2D Layout', main: true, ready: function () { return !!$('layout').innerHTML; } },
    mtf: { ids: ['mtf', 'mtfLegend'], title: 'MTF vs 视场', main: true, ready: function () { return !!$('mtf').innerHTML; } },
    aber: { ids: ['aber', 'aberLegend'], title: '球差 · 场曲/像散 · 畸变', main: true, ready: function () { return !!$('aber').innerHTML; } },
    ri: { ids: ['ri', 'riLegend'], title: '相对照度 vs 视场', main: true, ready: function () { return riOpen && !!$('ri').innerHTML; } },
    fan: { ids: ['fan', 'fanLegend'], title: '光线扇形', main: true, ready: function () { return !!$('fan').innerHTML; } },
    spot: { ids: ['spotGrid', 'spotLegend'], title: 'Spot', main: true, ready: function () { return SPOT.hasImg; } },
    cmpA: { ids: ['cmpLayA', 'cmpLayLegendA', 'cmpStatA'], cap: function () { return cmpCaption('A'); }, ready: function () { return !!CMP.A.res; } },
    cmpB: { ids: ['cmpLayB', 'cmpLayLegendB', 'cmpStatB'], cap: function () { return cmpCaption('B'); }, ready: function () { return !!CMP.B.res; } },
    cmpMtf: { ids: ['cmpMtf', 'cmpLegend'], cap: function () { return '对比镜头 · MTF vs 视场'; }, ready: function () { return !!(CMP.A.res || CMP.B.res); } },
    fcPlot: { ids: ['fcPlot', 'fcLegend'], cap: function () { return '对比镜头 · MTF 30 lp/mm 全画幅平均 vs 放大倍率（对焦全程）'; },
              ready: function () { return FC.ids.some(function (id) { return !!FC.data[id]; }); } }
  };
  Array.prototype.forEach.call(document.querySelectorAll('[data-copy]'), function (btn) {
    btn.addEventListener('click', function () {
      var k = btn.getAttribute('data-copy'), sp = COPYSPEC[k];
      if (!sp) return;
      if (!sp.ready()) { flashBtn(btn, '还没有图'); return; }
      // 正在重算（MTF 还在 Worker 里）：屏幕上的图是上一次的，标题却已经是新镜头 / 新结构了，等画完再复制
      if (sp.main ? (SCHED || MTFW.live.main) : (k !== 'fcPlot' && MTFW.live.cmp)) { flashBtn(btn, '计算中，稍后再复制'); return; }
      var cap = sp.cap ? sp.cap() : sp.title + ' · ' + lensCaption();
      var blobP = snapPng(sp.ids.map(function (id) { return $(id); }), cap, 2);
      var note = function (m) { if (sp.main && !CMP.on) { PENDMSG.push(m); schedule(0); } };   // 提示要靠一次重算才刷出来；对比页上没有提示框
      // ClipboardItem 接受 Promise<Blob>：write 必须在用户手势里同步调用，位图可以晚点到
      var done = function () { flashBtn(btn, '已复制 ✓', true); };
      var fallback = function (why) {
        blobP.then(function (b) {
          var a = document.createElement('a'); a.href = URL.createObjectURL(b);
          a.download = k + '-' + ((sp.main ? state.libId : (CMP[k.slice(-1)] || CMP.A).id) || 'lens') + '.png'; a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
          flashBtn(btn, '已下载 PNG', true);
          note('复制图片：剪贴板不可用（' + why + '），已改为下载 PNG。');
        }, function (e) { flashBtn(btn, '失败'); note('复制图片失败：' + e.message); });
      };
      if (navigator.clipboard && window.ClipboardItem) {
        var item;
        try { item = new ClipboardItem({ 'image/png': blobP }); }
        catch (e) { fallback(e.message); return; }
        navigator.clipboard.write([item]).then(done, function (e) { fallback(e && e.message ? e.message : '写入被拒绝'); });
      } else fallback('浏览器不支持 ClipboardItem，或页面不在安全上下文');
    });
  });


  /* ================= Layout · 变焦三态 =================
     变焦镜头上下画 Wide / Mid / Tele 三态（物距无限远，像面对齐——像面就是卡口，固定不动），
     组与组之间画随变焦连续移动的轨迹：纵向从一态的光轴到下一态的光轴按 ln f 线性，横向是该组在那个焦距的位置
     （带凸轮数据的按凸轮节点样条，否则按多重结构的变焦插值），中途每 1/24 取一点，所以曲线就是真实的凸轮形状。
     组：凸轮数据里写了分组就用它的（带变焦 / 对焦角色）；否则按「变焦时会变的间隔」把镜头切开，
     位置随变焦变的是变焦组，不变的是固定组，两侧都是对焦间隔的是对焦组。
     中焦：凸轮数据有 M 锚点（专利的中间态）用它；否则取最接近 √(fW·fT) 的文件焦段。
     三态的镜片外形共用同一套画图半径（三态各算一次再取每面最大），同一片镜子在三格里一样大。 */
  var LAYMODE = 'normal', LAYRAYS = false;           // LAYRAYS：变焦三态里画不画三视场光路，默认不画
  try { if (localStorage.getItem('lensbench.layzoom') === '1') LAYMODE = 'zoom'; if (localStorage.getItem('lensbench.layrays') === '1') LAYRAYS = true; } catch (e) { }
  function zoomView() {
    var cp = camNow(last);
    if (cp && !cp.why) {
      var C = cp.C, mA = (C.anchors || []).filter(function (a) { return /^M/i.test(a.name); })[0];
      var fM = mA ? mA.f : Math.sqrt(cp.fmin * cp.fmax);
      var gOf = function (f) { return camGaps(cp, camClampX(cp, -1 / f)); };
      var groups = (C.groups || []).map(function (g) {
        return { name: g.name, a: g.first - 1, b: g.last - 1, focus: g.focus && g.focus !== 'none', label: g.label };
      });
      return { src: 'cam', fW: cp.fmin, fM: fM, fT: cp.fmax, gOf: gOf, keys: cp.keys, groups: groups, fk: cp.fk,
               mName: mA ? 'M 锚点' : '√(fW·fT)' };
    }
    var zm = zoomModelNow(last);
    if (!zm || zm.why) return null;
    zoomCams(zm);
    var gm = Math.sqrt(zm.fmin * zm.fmax), mq = 0;
    zm.nodes.forEach(function (n, q) { if (Math.abs(Math.log(n.f / gm)) < Math.abs(Math.log(zm.nodes[mq].f / gm))) mq = q; });
    if (mq === 0 || mq === zm.nodes.length - 1) mq = Math.floor(zm.nodes.length / 2);
    /* 对焦组按实际对焦位移认：取中焦的对焦凸轮走到最近的那一档，看每组到像面的距离变了没有
       （「两侧都是对焦间隔」不够——FE 12-24 的 S14 / S19 两侧夹着的 G3 其实不动，是 G2 和 G4 在浮动对焦） */
    var dF = null;
    if (zm.fk.length) {
      var uMax = 0; zm.nodes.forEach(function (n) { if (n.cam) uMax = Math.max(uMax, n.cam.u[n.cam.u.length - 1]); });
      if (uMax > 0) dF = zoomDelta(zm, zm.x[mq], uMax);
    }
    var N = last.surfaces.length, si = last.opt.stopIdx;
    var shiftOf = function (a) { var d = 0; if (dF) Object.keys(dF).forEach(function (k) { if (+k >= a) d += dF[k]; }); return d; };
    var cut = zm.zk.concat(zm.fk.filter(function (k) { return zm.zk.indexOf(k) < 0; })).sort(function (a, b) { return a - b; }), groups = [], a = 0, gi = 0;
    cut.concat([N - 1]).forEach(function (k) {
      if (k < a) return;
      var glass = false; for (var r = a; r <= k; r++) if (last.surfaces[r].isGlass) glass = true;
      var hasStop = si >= a && si <= k;
      // 没镜片、也没光阑的是虚拟面，不画
      if (glass || hasStop) groups.push({ name: glass ? 'G' + (++gi) : 'St', a: a, b: k, sh: dF ? Math.abs(shiftOf(a)) : 0 });
      a = k + 1;
    });
    /* 对焦时相对像面走得最多的组 + 走到它 25% 以上的组才算对焦组。专利数据的近摄结构总长常有零点几毫米的出入
       （FE 12-24 的 0.06x 短 0.36 mm），按「动没动」判，前组也会被算进去；真正对焦的 G2 走了 2.5 mm */
    var shMax = Math.max.apply(null, groups.map(function (G) { return G.sh; }).concat([0]));
    groups.forEach(function (G) { G.focus = shMax > 0.05 && G.sh >= 0.25 * shMax; });
    return { src: 'cfg', fW: zm.fmin, fM: zm.nodes[mq].f, fT: zm.fmax, gOf: function (f) { return zoomGaps(zm, Math.min(zm.x[zm.x.length - 1], Math.max(zm.x[0], -1 / f))); },
             keys: zm.keys, groups: groups, fk: zm.fk, mName: '文件焦段 Z' + (zm.nodes[mq].i + 1) };
  }
  function syncLayZoomBtn(ok) {
    var b = $('layZoomMode'); if (!b) return;
    b.hidden = !ok; b.classList.toggle('ok', ok && LAYMODE === 'zoom');
    var r = $('layZoomRays');
    r.hidden = !(ok && LAYMODE === 'zoom'); r.classList.toggle('ok', LAYRAYS);
  }
  $('layZoomRays').addEventListener('click', function () {
    LAYRAYS = !LAYRAYS;
    try { localStorage.setItem('lensbench.layrays', LAYRAYS ? '1' : '0'); } catch (e) { }
    if (last) renderLayout();
  });
  $('layZoomMode').addEventListener('click', function () {
    LAYMODE = LAYMODE === 'zoom' ? 'normal' : 'zoom';
    try { localStorage.setItem('lensbench.layzoom', LAYMODE === 'zoom' ? '1' : '0'); } catch (e) { }
    LAYZ.zoom = 1;
    if (last) renderLayout();
  });
  /* 变焦三态各态的渐晕表缓存（autoVigTable 一次约 30 ms，三态 × 每次重画太贵）。键 = 处方文本 + 这一态的间隔 + 会影响渐晕的设置 */
  var ZVIG = { key: {}, n: 0 };
  function zoomVig(sys, o, st0, gm) {
    var k = [last.st.tx, JSON.stringify(gm), o.apertureMode, o.fno, o.epd, o.stopIdx, o.rayAiming ? 1 : 0, o.primary,
             JSON.stringify(o.lambdas), st0.fmode, st0.fov, JSON.stringify(state.sdAp || 0)].join('|');
    if (k in ZVIG.key) return ZVIG.key[k];
    if (ZVIG.n >= 24) { ZVIG.key = {}; ZVIG.n = 0; }       // 换镜头 / 改处方后旧的没用了，攒够一批清掉
    ZVIG.n++;
    return (ZVIG.key[k] = autoVigTable(sys, o, st0));
  }
  function drawZoomLayout(ZV) {
    var svg = $('layout'), sur0 = last.surfaces, N = sur0.length, si = last.opt.stopIdx;
    /* 保护玻璃 / 滤镜：从像面往前连续的平板（两面都是平面的镜片）不算变焦群——不编组号、不画括号和轨迹、
       不计入「几组移动」，镜片照画。尼康 Z 24-70 II、FE 12-24 GM 最后都是一块平板 */
    var cg = N;
    for (var q0 = N - 2; q0 >= 0; q0--) {
      if (!sur0[q0].isGlass) continue;
      if (!sur0[q0].R && !sur0[q0 + 1].R && !(sur0[q0].asph && sur0[q0].asph.length)) cg = q0; else break;
    }
    var groups = ZV.groups.map(function (G) {
      if (G.a >= cg) return null;
      var H = G.b >= cg ? Object.assign({}, G, { b: cg - 1 }) : G, keep = si >= H.a && si <= H.b;
      for (var r = H.a; r <= H.b; r++) if (sur0[r].isGlass) keep = true;
      return keep ? H : null;
    }).filter(Boolean);
    var inkC = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3');
    var glass = css('--glass'), glass2 = css('--glass-2'), gstroke = css('--glass-stroke');
    var cZoom = css('--accent'), cFocus = css('--v2'), lam = last.opt.lambdas[last.opt.primary].nm / 1000;
    var fmodeH = $('fmode').value === 'height', fov = +$('fov').value || 0;
    var names = ['Wide', 'Mid', 'Tele'], fs = [ZV.fW, ZV.fM, ZV.fT];
    var rays = LAYRAYS, st0 = readState(), fieldCols = fieldRamp(3), vigOK = 0;
    /* 各态的 F/#。变光圈变焦每个焦段的 F/# 不一样，三态不能都用当前结构的那一个：
       FE 28-70 F3.5-5.6 停在广角端（F3.59）看三态，长焦端也按 F3.59 追，光束比实物粗一倍多，
       只能靠镜片通光把它切回来——画出来就是光线不贴光阑。每态取文件在该焦距的 F/#（zoomFileFno），
       再乘上「当前 F/# ÷ 文件在当前焦距的 F/#」（表里手动收了光圈的话三态一起收）。恒定光圈 / 孔径不是按 F/# 定的不动 */
    var apF = last.opt.apertureMode === 'fno' || last.opt.apertureMode === 'fnoinf';
    var fnoAt = apF ? zoomFileFno(last) : null, fNow = fnoAt ? zoomFocalNow(last) : null;
    var kF = (fnoAt && fNow && last.opt.fno > 0) ? last.opt.fno / fnoAt(fNow) : 1;
    var build = function (gm, sdDraw, f) {
      var sur = withT(sur0, gm);
      var o = Object.assign({}, last.opt, { objDist: Infinity, defocus: 0, nRayViz: +$('nviz').value || 3, colorBy: 'field', sdDraw: sdDraw || last.opt.sdDraw });
      if (fnoAt && f > 0) o.fno = fnoAt(f) * kF;
      var sys = OPT.buildSystem(sur, o); sys.vig = null;
      var angAt = function (q) { var t = fmodeH ? OPT.angleForHeight(sys, fov * q, lam) : fov * q; return isFinite(t) ? t : 0; };
      /* 三视场光线：每一态的渐晕按该焦段的真实通光现算（和「一键渐晕」同一套 SET VIGNETTING），算不出（镜片没写通光）就按通光实时追迹。
         不画光路时也照样算、照样追这三个视场——镜片的画图半径是拿这组光线的包络定的：原来不画光路就不算渐晕、只按面上写死的 CIR 实时追，
         文件里另存的通光（Zemax 固定 DIAM / FLAP）不挡光，最大视场边上那条光线飞得老高，把像面前的保护玻璃撑大
         （FE 28-70 F2 GM 撑到像高的 1.44 倍、Z 24-70/2.8 S 1.26 倍；开了光路是 1.05 / 0.99）。现在两种显示下外形完全一样，只差画不画线。
         渐晕表按「处方 + 这一态的间隔 + 孔径 + 视场」缓存：一态算一次（约 30 ms），重画、开关光路都不再算 */
      var AV = zoomVig(sys, o, st0, gm);
      if (AV && !AV.v.dark) {
        sys.vig = { th: AV.fr.map(function (q) { return angAt(q); }), vuy: AV.v.vuy, vly: AV.v.vly, vux: AV.v.vux, vlx: AV.v.vlx, auto: 1 };
        if (sdDraw) vigOK++;
      }
      o.fieldsViz = [0, angAt(0.5), angAt(1)];
      return { sur: sur, sys: sys, lay: OPT.layoutGeometry(sys, o) };
    };
    var S = fs.map(function (f) { return { f: f, gm: ZV.gOf(f) }; });
    S.forEach(function (s) { s.B = build(s.gm, null, s.f); });
    var common = []; for (var k = 0; k < N; k++) common.push(Math.max.apply(null, S.map(function (s) { return s.B.lay.drawSd[k] || 0; })) || null);
    S.forEach(function (s) { s.B = build(s.gm, common, s.f); s.track = s.B.sys.zImg; s.efl = Math.abs(s.B.sys.efl); });
    // 位置 = 到像面的距离
    var posOf = function (gm, r) { var d = 0; for (var q = r; q < N; q++) d += (gm[q] != null ? gm[q] : sur0[q].T); return d; };
    /* 像面刻线的半高 = 真实像高：视场按像高定义时就是填的最大像高；按视场角定义时取这一态光线在像面的最高落点（随焦段变）。
       原来写的是 min(格高 × 0.8, 像高)：镜片比像面小的镜头（FE 28-70 F3.5-5.6，最大镜片半径 24 mm）像面线被压短到 19.5 mm，
       旁边按光线画的保护玻璃（22.9 mm）就显得长出一截。现在格高把像高也算进去，像面线不再压短 */
    S.forEach(function (s) {
      var hi = 0;
      s.B.lay.bundles.forEach(function (b) { b.rays.forEach(function (r) {
        var e = r[r.length - 1]; if (e && Math.abs(e[0] - s.B.sys.zImg) < 1e-6) hi = Math.max(hi, Math.abs(e[1]));
      }); });
      s.ih = fmodeH && fov > 0 ? fov : hi;
    });
    var maxL = 0, maxY = 0;
    S.forEach(function (s) {
      maxL = Math.max(maxL, s.track); maxY = Math.max(maxY, s.ih || 0);
      s.B.lay.elements.forEach(function (e) { e.front.concat(e.back).forEach(function (p) { maxY = Math.max(maxY, Math.abs(p[1])); }); });
      if (rays) s.B.lay.bundles.forEach(function (b) { b.rays.forEach(function (r) { r.forEach(function (p) {
        maxY = Math.max(maxY, Math.abs(p[1])); maxL = Math.max(maxL, s.track - p[0]); }); }); });
    });
    maxY = Math.max(maxY, 1) * 1.06;
    /* 窄屏（手机）：三排上下叠，原来高度封顶 0.9 × 宽（约 340 px），镜头按高度缩到只占中间一半宽，左边还有 64 px 的标签列。
       手机屏是竖长的，高度上限放到 2.4 × 宽，让镜头按宽度铺满；每排的标签改成一行写在这排上方的空档里（第一排写在最顶上），
       镜头从左边缘画起。空档稍放大一点（0.2 → 0.3）给标签留地方。电脑上照旧 */
    var avail = paneW('layout', 260), narrow = avail < 480;
    var padL = narrow ? 8 : 96, padR = narrow ? 16 : 24, top = narrow ? 60 : 54, gapR = narrow ? 0.3 : 0.2;    // gapR：两格之间的空档 / 格高（轨迹只画在空档里，不必留太大）
    /* 窄屏的高度上限还要受屏幕高度管：整张图（加卡片标题栏 ~50、底部浮动栏 ~70、上下余量）要能在一屏里看全，
       否则 FE 12-24 GM 这种前组大的三排叠起来有 786 px，看 Wide 时 Tele 在屏幕外、看 Tele 时 Wide 又出去了 */
    var hCapN = Math.max(260, Math.min(avail * 2.4, (window.innerHeight || 700) - 150 - top - 38));
    var hTot = 2 * maxY * (3 + 2 * gapR) + 0, scale = Math.min((avail - padL - padR) / maxL, (narrow ? hCapN : Math.max(260, Math.min(1000, avail * 0.9))) / hTot);
    var PX = avail, PY = Math.round(top + hTot * scale + 38);
    var xImg = padL + maxL * scale + Math.max(0, (avail - padL - padR - maxL * scale) / 2);
    var axisY = [0, 1, 2].map(function (i) { return top + (maxY + i * 2 * maxY * (1 + gapR)) * scale; });
    var X = function (d) { return xImg - d * scale; };
    var g = [];
    var lwK = narrow ? 0.75 : 1;    // 手机线宽 × 0.75，电脑保持原线宽（细了 1.5 倍屏上出锯齿），同 drawLayout
    var sw = function (w) { w = +(w * lwK).toFixed(3); return ' stroke-width="' + w + '" data-sw="' + w + '"'; };
    var dash = function (da) { return da ? ' stroke-dasharray="' + da + '" data-da="' + da + '"' : ''; };
    var label = function (ax, ay, dx, dy, anchor, text, col, size, weight) {
      return '<g data-tx="' + ax.toFixed(3) + '" data-ty="' + ay.toFixed(3) + '" transform="translate(' + ax.toFixed(3) + ' ' + ay.toFixed(3) + ')">' +
        '<text x="' + dx + '" y="' + dy + '" fill="' + (col || ink2) + '" font-size="' + (size || 10.5) + '"' + (weight ? ' font-weight="' + weight + '"' : '') +
        ' text-anchor="' + anchor + '" font-family="IBM Plex Mono, monospace">' + text + '</text></g>';
    };
    /* 每态每组的外形：组内镜片轮廓的轴向范围和最大半高。轨迹的端点 = 组外形的轴向中点，
       纵向从上一格该组的下边缘走到下一格该组的上边缘——只画在两格之间的空档里，不穿过镜片。
       中间焦距的横向位置 = 组第一面顶点的位置（按凸轮 / 插值）+「中点相对第一面」的偏移（两端之间线性过渡）。 */
    S.forEach(function (s) {
      var sys = s.B.sys, elemIdx = [];
      for (var q = 0; q < N; q++) if (sys.surfaces[q].isGlass && q + 1 < N) elemIdx.push(q);
      s.geo = groups.map(function (G) {
        var zMin = Infinity, zMax = -Infinity, sd = 0, rMin = Infinity, rMax = -Infinity;
        s.B.lay.elements.forEach(function (e, j) {
          if (elemIdx[j] < G.a || elemIdx[j] > G.b) return;
          e.front.concat(e.back).forEach(function (pt) { zMin = Math.min(zMin, pt[0]); zMax = Math.max(zMax, pt[0]); sd = Math.max(sd, Math.abs(pt[1])); });
          // 镜片边缘那一圈：前后两面轮廓的端点（轮廓从 −画图半径 走到 +画图半径，端点就在镜片外缘）
          [e.front[0], e.front[e.front.length - 1], e.back[0], e.back[e.back.length - 1]].forEach(function (pt) {
            rMin = Math.min(rMin, pt[0]); rMax = Math.max(rMax, pt[0]);
          });
        });
        if (!isFinite(zMin)) {                             // 只有光阑的「组」：取光阑面
          zMin = zMax = sys.zVertex[Math.min(Math.max(si, G.a), G.b)];
          sd = (s.B.lay.drawSd && s.B.lay.drawSd[si]) || sys.sdStop || 1;
        }
        /* 轨迹端点取镜片边缘的轴向中点（曲线就是接在边缘上的）。弯月镜矢高大，整组轴向范围的中点
           会偏到镜片凹进去的那一侧——尼康 24-70 II 的 G6 单片弯月就偏了近 1 mm */
        var dc = isFinite(rMin) ? s.track - (rMin + rMax) / 2 : s.track - (zMin + zMax) / 2;
        return { dc: dc, sd: sd, off: dc - posOf(s.gm, G.a), d0: s.track - zMin, d1: s.track - zMax, dm: s.track - (zMin + zMax) / 2 };
      });
    });
    var U = function (f) { return Math.log(f); }, NS = 48;
    /* 轨迹采样：第 seg 段（0 = W→M，1 = M→T）第 i 点（0…NS）处该组中点到像面的距离 */
    var trajD = function (G, gi, seg, i) {
      var A = S[seg].geo[gi], B = S[seg + 1].geo[gi], t = i / NS;
      if (i === 0) return A.dc; if (i === NS) return B.dc;
      var f = Math.exp(U(fs[seg]) + t * (U(fs[seg + 1]) - U(fs[seg])));
      return posOf(ZV.gOf(f), G.a) + A.off + t * (B.off - A.off);
    };
    /* 动没动按整条轨迹的行程判，不只看三态：尼康 24-70 II 的「G1 变焦凸轮」解里，G1 在三态上几乎在同一处，
       中途却往后退 1.4 mm——只看三态会把它当成固定组、画成一条弯来弯去的虚线。
       专利数据的总长在各焦段间常有几十 µm 的出入，行程 ≤ 0.1 mm 的仍算固定 */
    var moving = groups.map(function (G, gi) {
      var lo = Infinity, hi = -Infinity;
      for (var seg = 0; seg < 2; seg++) for (var i = 0; i <= NS; i += 4) { var d = trajD(G, gi, seg, i); lo = Math.min(lo, d); hi = Math.max(hi, d); }
      return hi - lo > 0.1;
    });
    /* 过采样点的光滑曲线（Catmull-Rom 转三次贝塞尔）：多项式凸轮是光滑的，用折线画会在拐弯处露出棱角 */
    var smooth = function (P) {
      var d = 'M' + P[0][0].toFixed(3) + ' ' + P[0][1].toFixed(3);
      for (var i = 0; i < P.length - 1; i++) {
        var p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
        d += ' C' + (p1[0] + (p2[0] - p0[0]) / 6).toFixed(3) + ' ' + (p1[1] + (p2[1] - p0[1]) / 6).toFixed(3) + ' ' +
             (p2[0] - (p3[0] - p1[0]) / 6).toFixed(3) + ' ' + (p2[1] - (p3[1] - p1[1]) / 6).toFixed(3) + ' ' +
             p2[0].toFixed(3) + ' ' + p2[1].toFixed(3);
      }
      return d;
    };
    groups.forEach(function (G, gi) {
      var col = G.focus ? cFocus : moving[gi] ? cZoom : ink3;
      for (var seg = 0; seg < 2; seg++) {
        var A = S[seg].geo[gi], B = S[seg + 1].geo[gi];
        var y0 = axisY[seg] + A.sd * scale + 3, y1 = axisY[seg + 1] - B.sd * scale - 3, pts = [];
        if (!(y1 > y0 + 2)) continue;
        if (!moving[gi]) {                                   // 固定组：一条竖直虚线，不跟着几十 µm 的数据出入扭
          var xm = X((A.dc + B.dc) / 2);
          g.push('<path d="M' + xm.toFixed(3) + ' ' + y0.toFixed(3) + ' L' + xm.toFixed(3) + ' ' + y1.toFixed(3) + '" fill="none" stroke="' + col + '"' +
            sw(0.9) + dash('3 3') + ' stroke-opacity=".6" stroke-linecap="round"/>');
          continue;
        }
        for (var i = 0; i <= NS; i++) pts.push([X(trajD(G, gi, seg, i)), y0 + i / NS * (y1 - y0)]);
        g.push('<path d="' + smooth(pts) + '" fill="none" stroke="' + col + '"' + sw(1.4) + ' stroke-opacity=".9" stroke-linecap="round"/>');
      }
    });
    S.forEach(function (s, i) {
      var ay = axisY[i], Y = function (y) { return ay - y * scale; }, L = s.B.lay, zI = s.track;
      var P = function (p) { return X(zI - p[0]).toFixed(3) + ' ' + Y(p[1]).toFixed(3); };
      g.push('<line x1="' + (X(maxL) - 8).toFixed(3) + '" y1="' + ay.toFixed(3) + '" x2="' + (xImg + 10).toFixed(3) + '" y2="' + ay.toFixed(3) +
        '" stroke="' + ink3 + '"' + sw(1) + dash('7 4') + ' opacity=".5"/>');
      g.push('<g class="lglass" stroke="' + gstroke + '"' + sw(1.15) + ' stroke-linejoin="round">');   // 手机上只锐化镜片，同 drawLayout
      L.elements.forEach(function (e) {
        var d = 'M' + e.front.map(P).join(' L') + ' L' + e.back.slice().reverse().map(P).join(' L') + ' Z';
        g.push('<path d="' + d + '" fill="' + (e.cemented ? glass2 : glass) + '" fill-opacity=".92"/>');
      });
      g.push('</g>');
      if (rays) L.bundles.forEach(function (b) {
        g.push('<g fill="none" stroke="' + (fieldCols[b.fi] || fieldCols[0]) + '"' + sw(1.0) + ' stroke-opacity=".9">');
        b.rays.forEach(function (r) { g.push('<path d="M' + r.map(P).join(' L') + '"/>'); });
        g.push('</g>');
      });
      /* 光阑刻线贴着本态的光束（和单态 Layout 同一条规则）：面上写了硬光阑用它；否则用本态 F/# 解出来的光阑半径，
         和本态光线在光阑面的包络取大。原来用三态共用的画图半径（三态包络的最大值再放大 6%），刻线离光线一截，
         恒定光圈的变焦（12-24 GM：8.1 → 11.8 mm）广角端差得更多 */
      var zs = s.B.sys.zVertex[si], sy = s.B.sys;
      var hs = sy.surfaces[si].sd || (sy.sdStop > 0 && Math.max(sy.sdStop, (L.maxR && L.maxR[si]) || 0)) || (L.drawSd && L.drawSd[si]) || 1;
      if (zs !== undefined) {
        g.push('<line x1="' + X(zI - zs).toFixed(3) + '" y1="' + Y(hs).toFixed(3) + '" x2="' + X(zI - zs).toFixed(3) + '" y2="' + Y(hs * 1.35 + 0.5).toFixed(3) + '" stroke="' + inkC + '"' + sw(2) + '/>');
        g.push('<line x1="' + X(zI - zs).toFixed(3) + '" y1="' + Y(-hs).toFixed(3) + '" x2="' + X(zI - zs).toFixed(3) + '" y2="' + Y(-hs * 1.35 - 0.5).toFixed(3) + '" stroke="' + inkC + '"' + sw(2) + '/>');
      }
      var ih = s.ih > 1e-6 ? s.ih : maxY * 0.5;
      g.push('<line x1="' + xImg.toFixed(3) + '" y1="' + Y(ih).toFixed(3) + '" x2="' + xImg.toFixed(3) + '" y2="' + Y(-ih).toFixed(3) + '" stroke="' + inkC + '"' + sw(2) + '/>');
      if (narrow) {                                         // 手机：一行写在这排上方的空档里，第一排写在最顶上；描一圈底色，压到轨迹线上也看得清
        var ly = i === 0 ? 16 : ay - maxY * scale - 7, halo = ' stroke="' + css('--panel') + '" stroke-width="3" paint-order="stroke"';
        g.push('<g data-tx="8" data-ty="' + ly.toFixed(3) + '" transform="translate(8 ' + ly.toFixed(3) + ')"><text x="0" y="0" font-family="IBM Plex Mono, monospace"' + halo + '>' +
          '<tspan fill="' + inkC + '" font-size="12" font-weight="600">' + names[i] + '</tspan>' +
          '<tspan fill="' + ink2 + '" font-size="10.5" dx="8">f ' + fmt(s.efl, 2) + '</tspan>' +
          '<tspan fill="' + ink3 + '" font-size="10" dx="8">Σ ' + fmt(s.track, 1) + '</tspan></text></g>');
      } else {
        var lx = Math.max(8, X(maxL) - 84);                 // 标注贴着镜头左边
        g.push(label(lx, ay, 0, -4, 'start', names[i], inkC, 12, 600));
        g.push(label(lx, ay, 0, 11, 'start', 'f ' + fmt(s.efl, 2), ink2, 10.5));
        g.push(label(lx, ay, 0, 24, 'start', 'Σ ' + fmt(s.track, 1), ink3, 10));
      }
    });
    // 组名写在 Wide 格上方；相邻两个挨得太近就错开到上一排
    var tags = [];
    groups.forEach(function (G, gi) {
      var hasGlass = false; for (var r = G.a; r <= G.b; r++) if (sur0[r] && sur0[r].isGlass) hasGlass = true;
      if (!hasGlass && G.name !== 'St') return;
      var t = G.name + (G.focus ? '·F' : '');
      var Gq = S[0].geo[gi];
      tags.push({ x: X(Gq.dm), xa: X(Gq.d0), xb: X(Gq.d1), br: hasGlass, t: t, w: t.length * 6.6 + 6, col: G.focus ? cFocus : moving[gi] ? cZoom : ink2 });
    });
    tags.sort(function (p, q) { return p.x - q.x; });
    /* 组括号（专利图的画法）：一条横线跨过该组镜片的轴向范围，两端短竖线朝下，组名写在括号上面；
       组名挨得太近的错开到上一排 */
    var yBr = axisY[0] - maxY * scale - 6, lastX = [-1e9, -1e9];
    tags.forEach(function (T) {
      if (T.br) {
        var xa = Math.min(T.xa, T.xb) - 1.5, xb = Math.max(T.xa, T.xb) + 1.5;
        g.push('<path d="M' + xa.toFixed(3) + ' ' + (yBr + 6).toFixed(3) + ' L' + xa.toFixed(3) + ' ' + yBr.toFixed(3) + ' L' + xb.toFixed(3) + ' ' + yBr.toFixed(3) +
          ' L' + xb.toFixed(3) + ' ' + (yBr + 6).toFixed(3) + '" fill="none" stroke="' + T.col + '"' + sw(1.1) + ' stroke-linejoin="miter"/>');
      }
      var lv = (T.x - T.w / 2 < lastX[0]) ? 1 : 0;
      lastX[lv] = T.x + T.w / 2;
      g.push(label(T.x, yBr, 0, -5 - 13 * lv, 'middle', T.t, T.col, 10.5, 600));
    });
    g.push(label(xImg, axisY[2] + maxY * scale, 0, 16, 'middle', 'IMG', ink3, 10));
    svg.setAttribute('viewBox', '0 0 ' + PX.toFixed(0) + ' ' + PY.toFixed(0));
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.innerHTML = g.join('');
    LAYZ.box = [X(maxL) - 10, top - 30, xImg + 12, axisY[2] + maxY * scale + 20];   // 三态的镜片范围（含组括号）
    layBase(+PX.toFixed(0), +PY.toFixed(0));
    var nm = groups.filter(function (G, gi) { return moving[gi]; });
    $('layoutBadge').textContent = '变焦三态 · ' + nm.length + ' 组移动';
    var sw2 = function (c, d) { return '<span class="sw" style="background:' + c + (d ? ';border-top:2px dashed ' + c + ';background:none;height:0' : '') + '"></span>'; };
    $('layoutLegend').innerHTML =
      '<span class="lg">' + sw2(cZoom) + '变焦组轨迹</span>' +
      '<span class="lg">' + sw2(cFocus) + '对焦组（·F，∞ 位置随变焦走）</span>' +
      '<span class="lg">' + sw2(ink3, 1) + '固定组</span>' +
      (rays ? ['0', '0.5', '1.0'].map(function (q, i) { return '<span class="lg">' + sw2(fieldCols[i]) + q + ' 视场</span>'; }).join('') : '') +
      '<span class="lg conv">三态物距 ∞、像面对齐；Mid = ' + ZV.mName + ' ' + fmt(ZV.fM, 2) + ' mm；轨迹按 ' +
      (ZV.src === 'cam' ? '凸轮数据的 ∞ 节点' : '多重结构的变焦插值') + '，纵向按 ln f' + (cg < N ? '；像面前的平板（保护玻璃 / 滤镜）不算组' : '') + ' · ' +
      (rays ? '视场按' + (fmodeH ? '像高' : '视场角') + '等分，渐晕' + (vigOK ? '按各焦段的真实通光现算' : '按通光实时追迹') : '光路没画（表头「光路」打开）') + '</span>';
  }
  function renderLayout() {
    var ZV = null;
    try { ZV = zoomView(); } catch (e) { ZV = null; }
    syncLayZoomBtn(!!ZV);
    if (ZV && LAYMODE === 'zoom') {
      try { drawZoomLayout(ZV); return; } catch (e) { PENDMSG.push('变焦三态画不出来：' + e.message + '，改画当前状态。'); }
    }
    drawLayout({ lay: last.lay, sys: last.sys, mtf: last.mtf, opt: last.opt,
                 wlCols: last.st.wl.map(function (x) { return x.c; }) },
               { svg: 'layout', badge: 'layoutBadge', legend: 'layoutLegend' });
  }
  /* ================= MTF ================= */
  var PLOT = { w: 780, h: 330, l: 50, r: 82, t: 14, b: 44 };
  function renderMTF() {
    /* 按卡片实际宽度画。窄屏（手机）右边只留曲线末端频率数字的位置、高度放低一点，
       原来至少画 560 px 宽，手机上右边一截连同末端标注被裁掉 */
    PLOT.w = paneW('mtf', 300);
    var narrow = PLOT.w < 520;
    /* 宽屏：图框大小照旧（左 50 + 右 82 时的那个宽度，长宽比不变），整张往右平移 16 px，左右留白都是 66——
       原来右边 82 只放末端频率数字，比左边多空三十多像素，整张图看着偏左。窄屏右边只留末端数字的位置 */
    PLOT.l = narrow ? 50 : 66;
    PLOT.r = narrow ? 36 : 66;
    PLOT.h = Math.round(Math.max(narrow ? 260 : 340, Math.min(560, PLOT.w * 0.47)));   // 比例向 CODE V 靠
    var rows = last.mtf.rows, freqs = last.opt.freqs, svg = $('mtf');
    var cols = [css('--f1'), css('--f2'), css('--f3'), css('--f4')];
    var ink = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineC = css('--line-2');
    var iw = PLOT.w - PLOT.l - PLOT.r, ih = PLOT.h - PLOT.t - PLOT.b;
    var useH = last.st.fmode === 'height';
    var xOf = function (r) { return useH ? (r.imgHc || r.imgH) : r.field; };
    var fovMax = Math.max(useH ? rows[rows.length - 1].imgH : last.st.fov, 1e-6);
    var X = function (f) { return PLOT.l + iw * f / fovMax; };
    var Y = function (m) { return PLOT.t + ih * (1 - Math.max(0, Math.min(1, m))); };
    var g = [];
    var gw = narrow ? 0.7 : 1;      // 手机上网格 / 图框也细一点（真机 3 倍屏上 0.7 px ≈ 2 个物理像素，照样清楚）

    for (var i = 0; i <= 10; i++) {
      var v = i / 10, y = Y(v);
      g.push('<line x1="' + PLOT.l + '" y1="' + y.toFixed(1) + '" x2="' + (PLOT.l + iw) + '" y2="' + y.toFixed(1) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + (PLOT.l - 8) + '" y="' + (y + 4).toFixed(1) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="end" font-family="IBM Plex Mono, monospace">' + (i === 0 ? '0' : i === 10 ? '1' : v.toFixed(1)) + '</text>');
    }
    var step = niceStep(fovMax / Math.max(narrow ? 4 : 8, Math.min(24, Math.round(iw / 58))));
    for (var f = 0; f <= fovMax + step * 1e-6; f += step) {
      var x = X(Math.min(f, fovMax));
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + PLOT.t + '" x2="' + x.toFixed(1) + '" y2="' + (PLOT.t + ih) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + (PLOT.t + ih) + '" x2="' + x.toFixed(1) + '" y2="' + (PLOT.t + ih + 5) + '" stroke="' + ink3 + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + x.toFixed(1) + '" y="' + (PLOT.t + ih + 17) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">' + (+f.toFixed(2)) + '</text>');
    }
    g.push('<text x="' + (PLOT.l + iw / 2) + '" y="' + (PLOT.h - 7) + '" fill="' + ink2 + '" font-size="11" text-anchor="middle">' +
      (useH ? 'Y 实像高 (mm)' : '半视场角 (°)') + '</text>');
    g.push('<text transform="translate(' + (PLOT.l - 34) + ',' + (PLOT.t + ih / 2) + ') rotate(-90)" fill="' + ink2 + '" font-size="11" text-anchor="middle">MTF</text>');
    g.push('<rect x="' + PLOT.l + '" y="' + PLOT.t + '" width="' + iw + '" height="' + ih + '" fill="none" stroke="' + css('--line') + '" stroke-width="' + gw + '"/>');

    var lam0 = last.opt.lambdas[last.opt.primary].nm / 1000;
    freqs.forEach(function (nu) {
      var dl = OPT.diffractionMTF(nu, lam0, last.sys.fno);
      if (dl <= 0.002) return;
      g.push('<line x1="' + PLOT.l + '" y1="' + Y(dl).toFixed(1) + '" x2="' + (PLOT.l + iw) + '" y2="' + Y(dl).toFixed(1) +
        '" stroke="' + ink3 + '" stroke-width="' + (narrow ? 0.9 : 1.2) + '" stroke-dasharray="2 4" opacity=".7"/>');
    });

    var labels = [];
    freqs.forEach(function (nu, k) {
      var c = cols[k % 4];
      ['T', 'S'].forEach(function (kind) {
        var pts = rows.map(function (r) { return [X(xOf(r)), Y(r[kind][k])]; });
        // 曲线线宽：电脑 2 → 1.5（作者要细一点），手机 1.4 → 1.0；虚线节距跟着缩
        g.push('<path d="' + pchip(pts) + '" fill="none" stroke="' + c + '" stroke-width="' + (narrow ? 1 : 1.5) + '" stroke-linejoin="round" stroke-linecap="round"' +
          (kind === 'S' ? ' stroke-dasharray="' + (narrow ? '3.5 2.5' : '4.5 3') + '"' : '') + '/>');
      });
      labels.push({ y: Y(rows[rows.length - 1].T[k]), text: nu + '', c: c });
    });
    labels.sort(function (a, b) { return a.y - b.y; });
    for (var q = 1; q < labels.length; q++) if (labels[q].y - labels[q - 1].y < 14) labels[q].y = labels[q - 1].y + 14;
    labels.forEach(function (L2) {
      g.push('<text x="' + (PLOT.l + iw + 8) + '" y="' + (L2.y + 4).toFixed(1) + '" fill="' + L2.c +
        '" font-size="11.5" font-weight="600" font-family="IBM Plex Mono, monospace">' + L2.text + '</text>');
    });

    g.push('<g id="xh" style="display:none"><line x1="0" y1="' + PLOT.t + '" x2="0" y2="' + (PLOT.t + ih) +
      '" stroke="' + ink + '" stroke-width="1" opacity=".45"/></g>');
    g.push('<rect id="hitzone" x="' + PLOT.l + '" y="' + PLOT.t + '" width="' + iw + '" height="' + ih + '" fill="transparent" style="cursor:crosshair"/>');

    svg.setAttribute('viewBox', '0 0 ' + PLOT.w + ' ' + PLOT.h);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');
    attachHover(svg, iw);

    var dlTxt = freqs.map(function (nu) { return nu + ':' + OPT.diffractionMTF(nu, lam0, last.sys.fno).toFixed(2); }).join('  ');
    var lam0nm = last.opt.lambdas[last.opt.primary].nm;
    $('mtfLegend').innerHTML =
      freqs.map(function (nu, k) { return '<span class="lg"><span class="sw" style="background:' + cols[k % 4] + '"></span>' + nu + ' cyc/mm</span>'; }).join('') +
      '<span class="lg conv">实线 = 子午 T　虚线 = 弧矢 S</span>' +
      '<span class="lg conv" style="color:' + ink3 + '">点划线 = 衍射极限 @' + lam0nm + ' nm (' + dlTxt + ')</span>';
  }

  /* 单调三次 Hermite（PCHIP）：过每个算出来的点，且不会在点之间拱出多余的波峰。
     MTF-视场曲线用折线画时，视场点之间会出现明显的折角；样条只改画法，不改数值。 */
  function pchip(p) {
    var n = p.length, i;
    if (!n) return '';
    if (n === 1) return 'M' + p[0][0].toFixed(2) + ' ' + p[0][1].toFixed(2);
    var h = [], d = [];
    for (i = 0; i < n - 1; i++) {
      h[i] = p[i + 1][0] - p[i][0];
      if (!(h[i] > 1e-9)) h[i] = 1e-9;
      d[i] = (p[i + 1][1] - p[i][1]) / h[i];
    }
    if (n === 2) return 'M' + p[0][0].toFixed(2) + ' ' + p[0][1].toFixed(2) +
      ' L' + p[1][0].toFixed(2) + ' ' + p[1][1].toFixed(2);
    var m = new Array(n);
    var endSlope = function (h0, h1, d0, d1) {
      var v = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (v * d0 <= 0) return 0;
      if (d0 * d1 < 0 && Math.abs(v) > Math.abs(3 * d0)) return 3 * d0;
      return v;
    };
    m[0] = endSlope(h[0], h[1], d[0], d[1]);
    m[n - 1] = endSlope(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
    for (i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) { m[i] = 0; continue; }
      var w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
    var s2 = 'M' + p[0][0].toFixed(2) + ' ' + p[0][1].toFixed(2);
    for (i = 0; i < n - 1; i++) {
      var t = h[i] / 3;
      s2 += ' C' + (p[i][0] + t).toFixed(2) + ' ' + (p[i][1] + m[i] * t).toFixed(2) +
            ' ' + (p[i + 1][0] - t).toFixed(2) + ' ' + (p[i + 1][1] - m[i + 1] * t).toFixed(2) +
            ' ' + p[i + 1][0].toFixed(2) + ' ' + p[i + 1][1].toFixed(2);
    }
    return s2;
  }

  /* ================= 球差 / 场曲·像散 / 畸变 =================
     三格并排，照光学设计里通行的画法：纵轴是归一化瞳高或像高，横轴是焦点偏移 / 畸变百分比 */
  function renderAber() {
    if (!last || !last.aber) return;
    var A = last.aber, svg = $('aber');
    var W = paneW('aber', 560);
    /* 曲线线宽：按 1:1 画时（电脑）1.6 → 1.2，和 MTF 的 2 → 1.5 同比例（作者要电脑端各图线宽向 MTF 看齐）；
       卡片窄于 560（手机）时整张按 560 画再缩小，屏上本来就只有 1 px 上下，作者喜欢那个样子，保持 1.6 */
    var oneToOne = (($('aber').parentNode || {}).clientWidth || 0) >= 560, aw = oneToOne ? 1.2 : 1.6;
    var H = Math.round(Math.max(300, Math.min(430, W * 0.42)));
    var ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineC = css('--line-2'), lineD = css('--line');
    var cols = last.st.wl.map(function (x) { return x.c; });
    var GL = 8, GR = 8, GT = 36, GB = 48, gap = 20;                   // 每格的边距
    var pw = (W - 2 * 8 - 2 * gap - 3 * (GL + GR)) / 3;
    var ph = H - GT - GB;
    var g = [];

    var maxAbs = function (arr) { var m = 0; arr.forEach(function (v) { m = Math.max(m, Math.abs(v)); }); return m; };
    var span = function (m, min) {
      m = Math.max(m * 1.12, min);
      var p = Math.pow(10, Math.floor(Math.log10(m)));
      return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(function (k) { return k * p; })
        .filter(function (v) { return v >= m; })[0] || 10 * p;
    };
    var lsaVals = [], tsfVals = [], dstVals = [];
    A.lsa.forEach(function (c) { c.pts.forEach(function (q) { lsaVals.push(q[0]); }); });
    A.tsf.forEach(function (c) { c.T.concat(c.S).forEach(function (q) { tsfVals.push(q[0]); }); });
    A.dist.forEach(function (c) { c.pts.forEach(function (q) { dstVals.push(q[0]); }); });
    var xL = span(maxAbs(lsaVals), 0.005), xT = span(maxAbs(tsfVals), 0.01), xD = span(maxAbs(dstVals), 0.5);
    var hMax = Math.max(A.hMax, 1e-6);

    /* 一格的框架：左上角 x0，横轴 ±xr，纵轴 0..ymax */
    function frame(x0, title, xr, ymax, xlab, ylab, yTicks, unit) {
      var X = function (v) { return x0 + pw * (v + xr) / (2 * xr); };
      var Y = function (v) { return GT + ph * (1 - v / ymax); };
      g.push('<text x="' + (x0 + pw / 2).toFixed(1) + '" y="' + (GT - 20) + '" fill="' + ink2 +
        '" font-size="11.5" text-anchor="middle" font-weight="600">' + title + '</text>');
      g.push('<rect x="' + x0 + '" y="' + GT + '" width="' + pw.toFixed(1) + '" height="' + ph +
        '" fill="none" stroke="' + lineD + '" stroke-width="1"/>');
      // 纵轴（零位）
      g.push('<line x1="' + X(0).toFixed(1) + '" y1="' + GT + '" x2="' + X(0).toFixed(1) + '" y2="' + (GT + ph) +
        '" stroke="' + ink3 + '" stroke-width="1"/>');
      yTicks.forEach(function (v) {
        var y = Y(v);
        g.push('<line x1="' + (X(0) - 4).toFixed(1) + '" y1="' + y.toFixed(1) + '" x2="' + (X(0) + 4).toFixed(1) +
          '" y2="' + y.toFixed(1) + '" stroke="' + ink3 + '" stroke-width="1"/>');
        g.push('<text x="' + (X(0) + 7).toFixed(1) + '" y="' + (y + 3.5).toFixed(1) + '" fill="' + ink3 +
          '" font-size="9.5" font-family="IBM Plex Mono, monospace" stroke="' + css('--panel') +
          '" stroke-width="2.6" paint-order="stroke">' + v.toFixed(unit) + '</text>');
      });
      (pw > 190 ? [-xr, -xr / 2, 0, xr / 2, xr] : [-xr, 0, xr]).forEach(function (v) {
        var x = X(v);
        g.push('<line x1="' + x.toFixed(1) + '" y1="' + (GT + ph) + '" x2="' + x.toFixed(1) + '" y2="' + (GT + ph + 4) +
          '" stroke="' + ink3 + '" stroke-width="1"/>');
        g.push('<text x="' + x.toFixed(1) + '" y="' + (GT + ph + 15) + '" fill="' + ink3 +
          '" font-size="9.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">' + (+v.toPrecision(3)) + '</text>');
      });
      g.push('<text x="' + (x0 + pw / 2).toFixed(1) + '" y="' + (GT + ph + 31) + '" fill="' + ink3 +
        '" font-size="10" text-anchor="middle">' + xlab + '</text>');
      if (ylab && pw > 140) g.push('<text x="' + (x0 + pw - 2).toFixed(1) + '" y="' + (GT - 6) + '" fill="' + ink3 +
        '" font-size="9.5" text-anchor="end" font-family="IBM Plex Mono, monospace">' + ylab + '</text>');
      return { X: X, Y: Y };
    }
    function line(pts, F, color, dash) {
      if (!pts || pts.length < 2) return;
      var d = pts.map(function (q, i) { return (i ? 'L' : 'M') + F.X(q[0]).toFixed(2) + ' ' + F.Y(q[1]).toFixed(2); }).join(' ');
      g.push('<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + aw + '" stroke-linejoin="round"' +
        (dash ? ' stroke-dasharray="' + (oneToOne ? '3.5 2.4' : '4 2.8') + '"' : '') + '/>');
    }

    var x1 = 8 + GL, x2 = x1 + pw + GR + gap + GL, x3 = x2 + pw + GR + gap + GL;
    var F1 = frame(x1, '纵向球差', xL, 1, '焦点偏移 (mm)', '归一化瞳高', [0.25, 0.5, 0.75, 1], 2);
    A.lsa.forEach(function (c, i) { line(c.pts, F1, cols[i] || ink2, false); });

    var hT = [0.25, 0.5, 0.75, 1].map(function (f) { return +(hMax * f).toFixed(4); });
    var F2 = frame(x2, '像散场曲', xT, hMax, '焦点偏移 (mm)', 'Y 实像高 mm', hT, 2);
    A.tsf.forEach(function (c, i) {
      line(c.S, F2, cols[i] || ink2, true);
      line(c.T, F2, cols[i] || ink2, false);
    });

    var F3 = frame(x3, '畸变', xD, hMax, '% 畸变', 'Y 实像高 mm', hT, 2);
    A.dist.forEach(function (c, i) { line(c.pts, F3, cols[i] || ink2, false); });

    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');

    var pri = last.opt.primary, dl = A.dist[pri] ? A.dist[pri].pts : [];
    var dmax = 0, dh = 0;
    dl.forEach(function (q) { if (Math.abs(q[0]) > Math.abs(dmax)) { dmax = q[0]; dh = q[1]; } });
    $('aberBadge').textContent = '最大畸变 ' + dmax.toFixed(2) + '% @' + dh.toFixed(1) + ' mm';
    $('aberLegend').innerHTML =
      last.st.wl.map(function (x, i) {
        return '<span class="lg"><span class="sw" style="background:' + (cols[i] || ink2) + '"></span>' + x.nm + ' nm</span>';
      }).join('') +
      '<span class="lg conv">实线 = 子午 T　虚线 = 弧矢 S（与上面 MTF 图同一约定）</span>' +
      '<span class="lg conv" style="color:' + ink3 + '">球差 = 轴上光线与光轴交点到像面的距离，底端不归零即轴向色差；畸变基准是近轴主光线在像面上的高度</span>';
  }

  /* ================= 相对照度 vs 视场（默认收起，收起时只算两头、显示最边缘照度） ================= */
  var riOpen = false, RI_NF = 21;
  var RIPLOT = { w: 780, h: 240, l: 66, r: 66, t: 14, b: 42 };
  function fmtEv(ev) {
    if (!isFinite(ev)) return '−∞ EV';
    if (Math.abs(ev) < 0.005) return '0.00 EV';
    return (ev > 0 ? '+' : '−') + Math.abs(ev).toFixed(2) + ' EV';
  }
  function calcRI(sys, opt, st, full) {
    var flds, lam0 = opt.lambdas[opt.primary || 0].nm / 1000;
    if (!full) {
      flds = opt.maxFov > 0 ? [0, opt.maxFov] : [0];
    } else if (st.fmode === 'height') {
      flds = [];
      for (var i = 0; i < RI_NF; i++) flds.push(i === 0 ? 0 : OPT.angleForHeight(sys, st.fov * i / (RI_NF - 1), lam0));
    } else {
      flds = [];
      for (var j = 0; j < RI_NF; j++) flds.push(opt.maxFov * j / (RI_NF - 1));
    }
    var res = OPT.relativeIllumination(sys, Object.assign({}, opt, { riFields: flds, riNrd: 32 }));
    res.full = !!full;
    return res;
  }
  function setRiOpen(open) {
    riOpen = !!open;
    $('riCard').classList.toggle('collapsed', !riOpen);
    $('riBody').hidden = !riOpen;
    $('riCopy').hidden = !riOpen;
    $('riHelpBtn').hidden = !riOpen;
    $('riToggle').textContent = riOpen ? '收起 ▴' : '展开 ▾';
    $('riToggle').setAttribute('aria-expanded', riOpen ? 'true' : 'false');
    if (riOpen && last) {
      if (!last.ri || !last.ri.full) last.ri = calcRI(last.sys, last.opt, last.st, true);
      renderRI();
    }
  }
  function renderRI() {
    if (!last || !last.ri || !last.ri.rows || !last.ri.rows.length) {
      $('riBadge').textContent = '—';
      return;
    }
    var R = last.ri, rows = R.rows, rEnd = rows[rows.length - 1];
    $('riBadge').textContent = '最边缘 ' + (rEnd.ri * 100).toFixed(1) + '%（' + fmtEv(rEnd.ev) + '）';
    if (!riOpen) return;
    if (!R.full) { R = last.ri = calcRI(last.sys, last.opt, last.st, true); rows = R.rows; rEnd = rows[rows.length - 1]; }

    var svg = $('ri');
    RIPLOT.w = paneW('ri', 300);
    var narrow = RIPLOT.w < 400;
    RIPLOT.l = narrow ? 48 : 56;
    RIPLOT.r = narrow ? 22 : 52;
    RIPLOT.t = 16;
    RIPLOT.b = 42;
    var iw = RIPLOT.w - RIPLOT.l - RIPLOT.r;
    // 内图框严格 4:3（宽:高 = 4:3），贴合左栏宽度
    var ih = Math.round(Math.max(180, Math.min(520, iw * 0.75)));
    RIPLOT.h = ih + RIPLOT.t + RIPLOT.b;
    var ink = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineC = css('--line-2'), acc = css('--accent');
    var gw = narrow ? 0.7 : 1;
    var useH = last.st.fmode === 'height';
    var xOf = function (r, idx) {
      if (!useH) return r.field;
      return r.imgH > 0 || idx === 0 ? r.imgH : (last.st.fov * idx / Math.max(1, rows.length - 1));
    };
    var fovMax = Math.max(useH ? Math.max(R.hMax, last.st.fov) : last.st.fov, 1e-6);
    var maxRi = 1;
    rows.forEach(function (r) { if (r.ri > maxRi) maxRi = r.ri; });
    var yTop = maxRi > 1.005 ? Math.ceil(maxRi * 10) / 10 : 1;
    var X = function (f) { return RIPLOT.l + iw * Math.max(0, Math.min(1, f / fovMax)); };
    var Y = function (v) { return RIPLOT.t + ih * (1 - Math.max(0, Math.min(yTop, v)) / yTop); };
    var g = [];

    // 纵轴网格（0..100%，超 100% 时按 20% 向上延）
    var yStep = 0.2;
    for (var yv = 0; yv <= yTop + 1e-6; yv += yStep) {
      var y = Y(yv);
      g.push('<line x1="' + RIPLOT.l + '" y1="' + y.toFixed(1) + '" x2="' + (RIPLOT.l + iw) + '" y2="' + y.toFixed(1) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + (RIPLOT.l - 8) + '" y="' + (y + 4).toFixed(1) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="end" font-family="IBM Plex Mono, monospace">' + Math.round(yv * 100) + '%</text>');
    }
    if (yTop > 1.005) {
      var y100 = Y(1);
      g.push('<line x1="' + RIPLOT.l + '" y1="' + y100.toFixed(1) + '" x2="' + (RIPLOT.l + iw) + '" y2="' + y100.toFixed(1) +
        '" stroke="' + ink3 + '" stroke-width="' + gw + '" stroke-dasharray="3 3" opacity=".7"/>');
    }
    // 宽屏右侧标出等效 EV 暗角档数（0 / -1 / -2 / -3 EV）
    if (!narrow) {
      [0, -1, -2, -3].forEach(function (ev) {
        var rVal = Math.pow(2, ev);
        if (rVal > yTop) return;
        var ye = Y(rVal);
        g.push('<line x1="' + (RIPLOT.l + iw) + '" y1="' + ye.toFixed(1) + '" x2="' + (RIPLOT.l + iw + 4) + '" y2="' + ye.toFixed(1) +
          '" stroke="' + ink3 + '" stroke-width="' + gw + '"/>');
        g.push('<text x="' + (RIPLOT.l + iw + 8) + '" y="' + (ye + 3.5).toFixed(1) + '" fill="' + ink3 +
          '" font-size="10" font-family="IBM Plex Mono, monospace">' + (ev === 0 ? '0 EV' : '−' + Math.abs(ev) + ' EV') + '</text>');
      });
    }

    // 横轴网格（左栏较窄，控制在 4–9 条刻度线避免拥挤）
    var step = niceStep(fovMax / Math.max(4, Math.min(9, Math.round(iw / 58))));
    for (var f = 0; f <= fovMax + step * 1e-6; f += step) {
      var x = X(Math.min(f, fovMax));
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + RIPLOT.t + '" x2="' + x.toFixed(1) + '" y2="' + (RIPLOT.t + ih) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + (RIPLOT.t + ih) + '" x2="' + x.toFixed(1) + '" y2="' + (RIPLOT.t + ih + 5) +
        '" stroke="' + ink3 + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + x.toFixed(1) + '" y="' + (RIPLOT.t + ih + 17) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">' + (+f.toFixed(2)) + '</text>');
    }
    g.push('<text x="' + (RIPLOT.l + iw / 2) + '" y="' + (RIPLOT.h - 6) + '" fill="' + ink2 + '" font-size="11" text-anchor="middle">' +
      (useH ? 'Y 实像高 (mm)' : '半视场角 (°)') + '</text>');
    g.push('<text transform="translate(' + (RIPLOT.l - (narrow ? 36 : 41)) + ',' + (RIPLOT.t + ih / 2) + ') rotate(-90)" fill="' + ink2 +
      '" font-size="11" text-anchor="middle">相对照度</text>');
    g.push('<rect x="' + RIPLOT.l + '" y="' + RIPLOT.t + '" width="' + iw + '" height="' + ih +
      '" fill="none" stroke="' + css('--line') + '" stroke-width="' + gw + '"/>');

    var pts = rows.map(function (r, idx) { return [X(xOf(r, idx)), Y(r.ri)]; });
    var pathD = pchip(pts);
    if (pts.length >= 2) {
      var yBase = Y(0).toFixed(2);
      var areaD = pathD + ' L' + pts[pts.length - 1][0].toFixed(2) + ' ' + yBase + ' L' + pts[0][0].toFixed(2) + ' ' + yBase + ' Z';
      g.push('<path d="' + areaD + '" fill="' + acc + '" fill-opacity="0.11"/>');
      g.push('<path d="' + pathD + '" fill="none" stroke="' + acc + '" stroke-width="' + (narrow ? 1.4 : 1.8) +
        '" stroke-linejoin="round" stroke-linecap="round"/>');
      var ep = pts[pts.length - 1];
      g.push('<circle cx="' + ep[0].toFixed(2) + '" cy="' + ep[1].toFixed(2) + '" r="' + (narrow ? 2.6 : 3) + '" fill="' + acc + '"/>');
    }

    g.push('<g id="rixh" style="display:none"><line x1="0" y1="' + RIPLOT.t + '" x2="0" y2="' + (RIPLOT.t + ih) +
      '" stroke="' + ink + '" stroke-width="1" opacity=".45"/><circle cx="0" cy="0" r="3.5" fill="' + acc +
      '" stroke="' + css('--panel') + '" stroke-width="1.5"/></g>');
    g.push('<rect id="rihit" x="' + RIPLOT.l + '" y="' + RIPLOT.t + '" width="' + iw + '" height="' + ih +
      '" fill="transparent" style="cursor:crosshair"/>');

    svg.setAttribute('viewBox', '0 0 ' + RIPLOT.w + ' ' + RIPLOT.h);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');
    attachRiHover(svg, iw, X, Y, xOf);

    var modeTxt = R.vigMode === 'aperture'
      ? '真实通光逐面裁剪（' + R.nAp + '/' + R.nSur + ' 面 · 猫眼）'
      : '渐晕系数等效椭圆估算（无足够写死通光面）';
    $('riLegend').innerHTML =
      '<span class="lg"><span class="sw" style="background:' + acc + '"></span>相对照度 @' + R.lamNm + ' nm（投影立体角 Ω′<sub>proj</sub>，轴上 = 100%）</span>' +
      '<span class="lg conv">' + modeTxt + '</span>' +
      '<span class="lg conv" style="color:' + ink3 + '">NRD ' + R.nrd + ' · 边缘主光线角 ' + rEnd.chiefDeg.toFixed(1) + '°</span>';
  }
  function attachRiHover(svg, iw, X, Y, xOf) {
    var zone = svg.querySelector('#rihit'), xh = svg.querySelector('#rixh');
    if (!zone || !xh) return;
    var line = xh.querySelector('line'), dot = xh.querySelector('circle'), bar = $('riHover');
    function move(ev) {
      if (!last || !last.ri || !last.ri.rows.length) return;
      var rect = svg.getBoundingClientRect();
      var xu = (ev.clientX - rect.left) / rect.width * RIPLOT.w;
      var frac = Math.max(0, Math.min(1, (xu - RIPLOT.l) / iw));
      var rows = last.ri.rows, idx = Math.round(frac * (rows.length - 1)), r = rows[idx];
      var px = X(xOf(r, idx)), py = Y(r.ri);
      line.setAttribute('x1', px); line.setAttribute('x2', px);
      dot.setAttribute('cx', px); dot.setAttribute('cy', py);
      xh.style.display = '';
      bar.innerHTML = '<b>' + r.field.toFixed(2) + '°</b> · 像高 <b>' + r.imgH.toFixed(3) + '</b> mm · 相对照度 <b>' +
        (r.ri * 100).toFixed(1) + '%</b>（<b>' + fmtEv(r.ev) + '</b>） · 像方主光线角 <b>' + r.chiefDeg.toFixed(1) + '°</b>';
    }
    zone.addEventListener('pointermove', move);
    zone.addEventListener('pointerdown', move);
    zone.addEventListener('pointerleave', function () {
      xh.style.display = 'none';
      bar.textContent = '把指针移到图上可读取任意视场的相对照度与暗角 EV。';
    });
  }
  $('riToggle').addEventListener('click', function () { setRiOpen(!riOpen); });
  $('riHead').addEventListener('click', function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest('button')) return;
    setRiOpen(!riOpen);
  });

  /* ================= 光线扇形 =================
     布局照 CODE V 的 RIM：每个视场一行，左格子午、右格弧矢，最上面是最大视场。
     全部格子共用一个对称刻度（官方宏 cvquickrim.seq 就是先扫最大像差再 SSI 统一设定）。 */
  function renderFan() {
    if (!last || !last.fan) return;
    var F = last.fan, svg = $('fan'), rows = F.rows;
    if (!rows.length) { svg.innerHTML = ''; return; }
    var W = paneW('fan', 700);
    // 曲线线宽：1:1（电脑）1.35 → 1.0，同 MTF 的比例；窄于 700（手机）整张缩小显示，保持 1.35
    var fw = (($('fan').parentNode || {}).clientWidth || 0) >= 700 ? 1 : 1.35;
    var ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineD = css('--line'), panel = css('--panel');
    var cols = last.st.wl.map(function (x) { return x.c; });
    var useH = last.st.fmode === 'height';

    var LAB = 96, GAPX = 22, GT = 30, GB = 32, rowGap = 8;
    // 每格控制在 3.5:1 上下，太宽会把像差压成一条直线，认不出形状
    var pw = Math.max(140, Math.min(400, (W - 2 * 12 - LAB - GAPX) / 2));
    var rowH = Math.max(62, Math.min(120, Math.round(pw * 0.30)));
    var ph = rowH;
    var H = GT + rows.length * (rowH + rowGap) + GB;
    var blockW = 2 * pw + LAB + GAPX, ox = Math.max(10, (W - blockW) / 2);
    // 刻度：默认自动取整（同官方宏 cvquickrim.seq 的 SSI 做法——扫最大像差再统一设定），
    // 也可以手动锁定，否则某个视场瞳缘的一小段大像差会把其余格子全压平
    var manual = parseFloat($('fanscale').value) || 0;
    var vs = manual > 0 ? manual : (function (m) {
      m = Math.max(m * 1.05, 1e-4);
      var p = Math.pow(10, Math.floor(Math.log10(m)));
      return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(function (k) { return k * p; })
        .filter(function (v) { return v >= m; })[0] || 10 * p;
    })(F.vmax);

    var g = [], x0T = ox, x0S = ox + pw + LAB + GAPX;
    g.push('<text x="' + (x0T + pw / 2).toFixed(1) + '" y="14" fill="' + ink2 +
      '" font-size="11.5" text-anchor="middle" font-weight="600">子午 TANGENTIAL</text>');
    g.push('<text x="' + (x0S + pw / 2).toFixed(1) + '" y="14" fill="' + ink2 +
      '" font-size="11.5" text-anchor="middle" font-weight="600">弧矢 SAGITTAL</text>');

    rows.slice().reverse().forEach(function (r, ri) {
      var yTop = GT + ri * (rowH + rowGap), yMid = yTop + ph / 2;
      var rel = F.hMax > 1e-9 ? r.imgH / F.hMax : 0;
      // 中间那列文字：相对视场 + 实像高 / 视场角
      var cx = x0T + pw + LAB / 2 + GAPX / 2;
      g.push('<text x="' + cx.toFixed(1) + '" y="' + (yMid - 5).toFixed(1) + '" fill="' + ink2 +
        '" font-size="10.5" text-anchor="middle" font-weight="600" font-family="IBM Plex Mono, monospace">' +
        rel.toFixed(2) + ' 视场</text>');
      g.push('<text x="' + cx.toFixed(1) + '" y="' + (yMid + 8).toFixed(1) + '" fill="' + ink3 +
        '" font-size="9.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">' +
        (useH ? r.imgH.toFixed(2) + ' mm' : r.field.toFixed(2) + '°') + '</text>');
      g.push('<text x="' + cx.toFixed(1) + '" y="' + (yMid + 20).toFixed(1) + '" fill="' + ink3 +
        '" font-size="9" text-anchor="middle" font-family="IBM Plex Mono, monospace">' +
        (useH ? r.field.toFixed(2) + '°' : r.imgH.toFixed(2) + ' mm') + '</text>');

      [[x0T, r.T, r.spanY], [x0S, r.S, r.spanX]].forEach(function (pane) {
        var x0 = pane[0], sets = pane[1];
        var X = function (u) { return x0 + pw * (u + 1) / 2; };
        var Y = function (v) { return yMid - ph / 2 * Math.max(-1, Math.min(1, v / vs)); };
        g.push('<line x1="' + x0 + '" y1="' + yMid.toFixed(1) + '" x2="' + (x0 + pw).toFixed(1) +
          '" y2="' + yMid.toFixed(1) + '" stroke="' + ink3 + '" stroke-width="1"/>');
        g.push('<line x1="' + X(0).toFixed(1) + '" y1="' + yTop + '" x2="' + X(0).toFixed(1) +
          '" y2="' + (yTop + ph) + '" stroke="' + lineD + '" stroke-width="1"/>');
        [-1, 1].forEach(function (u) {                       // 瞳边缘刻度
          g.push('<line x1="' + X(u).toFixed(1) + '" y1="' + (yMid - 3) + '" x2="' + X(u).toFixed(1) +
            '" y2="' + (yMid + 3) + '" stroke="' + ink3 + '" stroke-width="1" opacity=".7"/>');
        });
        sets.forEach(function (c, wi) {
          if (!c.pts || c.pts.length < 2) return;
          // 超出刻度的点断开而不是压在边框上，免得画出一条假的水平线
          var d = '', open = false, n = 0;
          c.pts.forEach(function (q) {
            if (Math.abs(q[1]) > vs) { open = false; return; }
            d += (open ? 'L' : 'M') + X(q[0]).toFixed(2) + ' ' + Y(q[1]).toFixed(2) + ' ';
            open = true; n++;
          });
          if (n > 1) g.push('<path d="' + d.trim() + '" fill="none" stroke="' + (cols[wi] || ink2) +
            '" stroke-width="' + fw + '" stroke-linejoin="round"/>');
        });
      });
    });
    // 纵向刻度值只在最上面一行的零位轴旁标一次（照 CODE V 的 RIM 图）
    var vtxt = '' + (+vs.toPrecision(6));
    [x0T, x0S].forEach(function (x0) {
      var xa = x0 + pw / 2;
      g.push('<text x="' + (xa - 4).toFixed(1) + '" y="' + (GT + 8) + '" fill="' + ink3 +
        '" font-size="9" text-anchor="end" font-family="IBM Plex Mono, monospace" stroke="' + panel +
        '" stroke-width="2.6" paint-order="stroke">' + vtxt + '</text>');
      g.push('<text x="' + (xa - 4).toFixed(1) + '" y="' + (GT + rowH - 1) + '" fill="' + ink3 +
        '" font-size="9" text-anchor="end" font-family="IBM Plex Mono, monospace" stroke="' + panel +
        '" stroke-width="2.6" paint-order="stroke">-' + vtxt + '</text>');
    });
    var yb = GT + rows.length * (rowH + rowGap) + 14;
    [x0T, x0S].forEach(function (x0) {
      g.push('<text x="' + x0 + '" y="' + yb + '" fill="' + ink3 + '" font-size="9.5" font-family="IBM Plex Mono, monospace">-1</text>');
      g.push('<text x="' + (x0 + pw / 2).toFixed(1) + '" y="' + yb + '" fill="' + ink3 +
        '" font-size="9.5" text-anchor="middle">归一化瞳坐标</text>');
      g.push('<text x="' + (x0 + pw).toFixed(1) + '" y="' + yb + '" fill="' + ink3 +
        '" font-size="9.5" text-anchor="end" font-family="IBM Plex Mono, monospace">+1</text>');
    });

    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');
    $('fanBadge').textContent = rows.length + ' 视场 · 最大像差 ±' + (+F.vmax.toPrecision(3)) + ' mm';
    $('fanLegend').innerHTML =
      last.st.wl.map(function (x, i) {
        return '<span class="lg"><span class="sw" style="background:' + (cols[i] || ink2) + '"></span>' + x.nm + ' nm</span>';
      }).join('') +
      '<span class="lg conv">纵轴 = 横向像差（mm），零点取该视场<b>主光线</b>在主波长下的落点，各波长上下错开即倍率色差</span>' +
      '<span class="lg conv" style="color:' + ink3 + '">横轴是整个入瞳的归一化坐标，曲线只画在该视场未渐晕的那一段——边缘视场短一截就是渐晕</span>';
  }

  function niceStep(x) {
    var p = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1e-9))));
    return [1, 2, 2.5, 5, 10].map(function (m) { return m * p; })
      .reduce(function (a, b) { return Math.abs(b - x) < Math.abs(a - x) ? b : a; });
  }

  function attachHover(svg, iw) {
    var zone = svg.querySelector('#hitzone'), xh = svg.querySelector('#xh');
    var line = xh.querySelector('line'), bar = $('hover');
    function move(ev) {
      var rect = svg.getBoundingClientRect();
      var xu = (ev.clientX - rect.left) / rect.width * PLOT.w;
      var frac = Math.max(0, Math.min(1, (xu - PLOT.l) / iw));
      var rows = last.mtf.rows, r = rows[Math.round(frac * (rows.length - 1))];
      var uH = last.st.fmode === 'height';
      var xm = Math.max(uH ? rows[rows.length - 1].imgH : last.st.fov, 1e-6);
      var px = PLOT.l + iw * (uH ? r.imgH : r.field) / xm;
      line.setAttribute('x1', px); line.setAttribute('x2', px);
      xh.style.display = '';
      bar.innerHTML = '<b>' + r.field.toFixed(2) + '°</b> · 像高 <b>' + r.imgH.toFixed(3) + '</b> mm · RMS <b>' +
        r.rms.toFixed(2) + '</b> µm · 通光 <b>' + (r.thru * 100).toFixed(0) + '%</b>　' +
        last.opt.freqs.map(function (nu, k) {
          return nu + ': T <b>' + r.T[k].toFixed(3) + '</b> / S <b>' + r.S[k].toFixed(3) + '</b>';
        }).join('　');
    }
    zone.addEventListener('pointermove', move);
    zone.addEventListener('pointerdown', move);
    zone.addEventListener('pointerleave', function () {
      xh.style.display = 'none';
      bar.textContent = '把指针移到图上可读取任意视场的 T / S 数值。';
    });
  }

  function renderDataTable() {
    var rows = last.mtf.rows, freqs = last.opt.freqs;
    $('mtfTable').innerHTML =
      '<thead><tr><th>视场 °</th><th>像高 mm</th><th>RMS µm</th>' +
      (last.mtf.mode === 'diff' ? '<th>波前 PV λ</th>' : '') +
      freqs.map(function (n) { return '<th>T@' + n + '</th><th>S@' + n + '</th>'; }).join('') + '<th>通光率</th></tr></thead>' +
      '<tbody>' + rows.map(function (r) {
        return '<tr><td>' + r.field.toFixed(2) + '</td><td>' + r.imgH.toFixed(3) + '</td><td>' + r.rms.toFixed(2) + '</td>' +
          (last.mtf.mode === 'diff' ? '<td>' + (r.wpv || 0).toFixed(2) + '</td>' : '') +
          freqs.map(function (n, k) { return '<td>' + r.T[k].toFixed(3) + '</td><td>' + r.S[k].toFixed(3) + '</td>'; }).join('') +
          '<td>' + (r.thru * 100).toFixed(0) + '%</td></tr>';
      }).join('') + '</tbody>';
  }

  /* ================= 链接 ================= */
  function b64e(s) { return btoa(String.fromCharCode.apply(null, new TextEncoder().encode(s))).replace(/=+$/, ''); }
  function b64d(b) { return new TextDecoder().decode(Uint8Array.from(atob(b), function (c) { return c.charCodeAt(0); })); }
  function writeHash(st) { try { history.replaceState(null, '', '#' + b64e(JSON.stringify(st))); } catch (e) { } }
  function readHash() {
    if (!location.hash || location.hash.length < 4) return null;
    try { return JSON.parse(b64d(location.hash.slice(1))); } catch (e) { return null; }
  }
  /* 每次重算都把状态写进地址栏的 #…，刷新或把链接发给别人都能还原。
     以前（v1）只存处方文本和几个控件，刷新后镜头库那一层全丢——是哪颗镜头、多重结构、渐晕系数
     （文件自带的和按通光预算的）、各面通光、物距——瞳按「不渐晕」算，边缘光线穿出镜片、MTF 虚高，
     镜头下拉也是空的。v2 存「哪颗镜头 + 哪个结构 + 相对库里原样的改动」，恢复时先按 id 整颗载入再盖改动：
       · tx 只在和库里原样（套上当前结构）不同时才存，没改过的镜头链接很短；
       · sig 是库里这颗镜头面数据的指纹：镜头库更新过（比如重新录入）就不再拿旧处方盖新数据；
       · sdDraw / sdAp 只在和库里不同（插删过面）时存；cd = 其它结构的厚度 / 曲率 / 物距改动，
         vgz = 各结构的渐晕选择（0 = 换回了文件系数，对象 = 自己按「一键渐晕」算的），都只存和原样不同的；
       · 导入的文件不在库里：整条记录放 sessionStorage（同一标签页刷新能完整还原），链接带 imp + 导入记录的指纹 isig，
         差量逻辑和库里的镜头一样；指纹对不上（标签页后来又导入了别的文件）就不嫁接；
       · 旧版链接（没有 v）：单文件版按「逐面曲率 + 玻璃一致」在库里认回是哪颗、哪个结构，认不出只还原处方。 */
  var IMPKEY = 'lensbench.import';
  // 改过名的镜头：旧链接里的旧 id → 现在的 id（数据相同，只是当初起错了名）
  var IDALIAS = { 'sigma-500mm-f5-6-dg-dn-os-sports': 'sigma-500mm-f4-dg-os-hsm-sports' };
  var IMPREC = null;                            // 当前导入文件的原样记录（和 sessionStorage 里那份一致）
  /* 链接里的控件分两类：
     LENSCTL 随镜头走（applyLens / applyCfg 会设），只在和「这颗镜头 + 当前结构」的默认值不同时才存——
       库里数据更新了，没动过的控件自然跟着新数据走，旧值不会压上来；
     VIEWCTL 是页面设置，和镜头无关，照存。 */
  var LENSCTL = ['apmode', 'aim', 'fmode', 'fno', 'fov', 'freqs', 'objd', 'stop', 'defoc', 'wlRaw', 'pri'];
  var VIEWCTL = ['mtfmode', 'colorby', 'ngrid', 'nfield', 'nviz', 'nfviz'];
  function fnv(t) { var h = 0x811c9dc5; for (var i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
  function libSig(L) {
    return fnv(L.tx + '|' + JSON.stringify((L.cfgs || []).map(function (c) { return [c.thi, c.rdy, c.obj]; })));
  }
  function libRec(id) { return id ? (LENSCACHE[id] || LENSDB.inline[id] || null) : null; }
  function curRec() { return state.libId ? libRec(state.libId) : (state.imp ? IMPREC : null); }
  function cfgRows(L, ci) {                     // 原样处方套上第 ci 个结构（和 applyLens + applyCfg 一致）
    var rows = textToRows(L.tx), c = L.cfgs && L.cfgs[ci];
    if (c) {
      Object.keys(c.thi || {}).forEach(function (k) { if (rows[k]) rows[k].T = String(c.thi[k]); });
      Object.keys(c.rdy || {}).forEach(function (k) { if (rows[k]) rows[k].R = (c.rdy[k] === 0 ? 'inf' : String(c.rdy[k])); });
    }
    return rows;
  }
  function same(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }
  /* 这颗镜头套上第 ci 个结构时，applyLens + applyCfg 会给出的控件值（和 readState 的口径一致） */
  function lensDefaults(L, ci) {
    var c = L.cfgs && L.cfgs[ci], nr = textToRows(L.tx).length, D = {};
    D.apmode = (c && c.apmode) || L.apmode || 'fno'; D.aim = !!L.aim; D.fmode = L.fmode || 'angle';
    D.fno = (c && c.fno != null) ? +c.fno : +L.fno;
    D.fov = (c && c.fov != null) ? +c.fov : +L.fov;
    D.freqs = parseList(L.freqs || '10, 30, 80', [10, 30, 80]).filter(function (v) { return v > 0; }).slice(0, 4);
    D.objd = c ? (c.obj == null ? Infinity : c.obj) : (L.objd != null ? L.objd : Infinity);
    D.stop = Math.min(Math.max((L.stop || 1) - 1, 0), nr - 1) + 1;
    D.defoc = 0;
    if (L.wl && L.wl.length) {
      D.wlRaw = L.wl.map(function (x) { return { nm: String(x[0]), w: String(x[1]), c: wlColor(x[0]) }; });
      D.pri = Math.min(L.pri || 0, D.wlRaw.length - 1);
    }
    return D;
  }
  function ctlSame(k, a, b) {
    if (b === undefined) return false;                          // 镜头没给这项默认值：照存
    if (k === 'objd') return (!isFinite(a) && !isFinite(b)) || Math.abs(a - b) < 1e-9;
    if (typeof b === 'number') return Math.abs(+a - b) <= 1e-9 * Math.max(1, Math.abs(b));
    return same(a, b);
  }
  function hashState(st) {
    var o = { v: 2 };
    VIEWCTL.forEach(function (k) { o[k] = st[k]; });
    var L = curRec();
    if (state.camUser && state.zoomcam && state.zoomcam.src) o.cam = state.zoomcam.src.tag;
    if (!L) { LENSCTL.forEach(function (k) { o[k] = st[k]; }); o.tx = st.tx; return o; }
    if (state.libId) { o.id = state.libId; o.sig = libSig(L); }
    else { o.imp = 1; o.isig = libSig(L); }
    o.cfg = state.cfg;
    if (state.cfgs && state.cfgs[state.cfg]) o.ct = state.cfgs[state.cfg].title;   // 库更新后核对结构用
    // 导入的文件：链接发到别处（或这个标签页又导入了别的文件）时拿不到原始记录，只能靠链接自己——
    // 所以处方和镜头控件照全量存；库里的镜头随时能按 id 取回原样，只存差量。
    var D = state.libId ? lensDefaults(L, state.cfg) : {};
    LENSCTL.forEach(function (k) { if (!ctlSame(k, st[k], D[k])) o[k] = st[k]; });
    if (!state.libId || st.tx !== rowsToText(cfgRows(L, state.cfg))) o.tx = st.tx;
    if (!same(state.sdDraw, L.sdDraw)) o.sdDraw = state.sdDraw;
    if (!same(state.sdAp, L.sdAp)) o.sdAp = state.sdAp;
    // 其它结构的改动（厚度 / 曲率格子、物距、最佳对焦都会写回各自的结构）：只存和原样不同的项
    var cd = {}, nd = 0;
    (state.cfgs || []).forEach(function (c, ci) {
      var c0 = L.cfgs && L.cfgs[ci]; if (!c0) return;
      var moved = ['thi', 'rdy'].some(function (f) {
        return Object.keys(c[f] || {}).sort().join() !== Object.keys(c0[f] || {}).sort().join();
      });
      var vigD = !same(c.vig, c0.vig);                           // 文件渐晕表被改过（变焦时按两侧焦段插值）
      if (moved) {                                               // 插删过面：面号整体挪了，按差量存对不上，整份存
        cd[ci] = { full: 1, thi: c.thi || {}, rdy: c.rdy || {}, obj: c.obj }; if (vigD) cd[ci].vig = c.vig || 0; nd++; return;
      }
      var d = {};
      if (vigD) d.vig = c.vig || 0;
      if (ci === state.cfg) { if (vigD) { cd[ci] = d; nd++; } return; }   // 当前结构的厚度由 tx + 物距表示
      ['thi', 'rdy'].forEach(function (f) {
        Object.keys(c[f] || {}).forEach(function (k) {
          if (!ctlSame('x', +c[f][k], c0[f] && c0[f][k] != null ? +c0[f][k] : undefined)) (d[f] = d[f] || {})[k] = c[f][k];
        });
      });
      if (!ctlSame('objd', c.obj == null ? Infinity : c.obj, c0.obj == null ? Infinity : c0.obj)) d.obj = c.obj;
      if (Object.keys(d).length) { cd[ci] = d; nd++; }
    });
    if (nd) o.cd = cd;
    // 各结构的渐晕：0 = 换回了文件系数，对象 = 自己按「一键渐晕」算的，不存 = 用原样的
    var vz = {}, nv = 0, n = Math.max((state.cfgs || []).length, 1);
    for (var ci = 0; ci < n; ci++) {
      var va = state.vigAuto && state.vigAuto[ci], vl = L.vigAuto && L.vigAuto[ci];
      if (!same(va, vl)) { vz[ci] = va || 0; nv++; }
    }
    if (nv) o.vgz = vz;
    return o;
  }
  function applyCtl(o, keys) {
    keys.forEach(function (k) {
      if (!(k in o) || o[k] === undefined) return;
      var v = o[k];
      if (k === 'aim') $('aim').checked = !!v;
      else if (k === 'objd') $('objd').value = fmtObjDist(v == null ? Infinity : v);   // JSON 里 Infinity 是 null
      else if (k === 'freqs') { if (v && v.length) $('freqs').value = v.join(', '); }
      else if (k === 'wlRaw') { if (v && v.length) { state.wl = v; state.pri = Math.min(state.pri, v.length - 1); } }
      else if (k === 'pri') state.pri = Math.min(+v || 0, state.wl.length - 1);
      else if (k === 'stop') { if (v) { state.stop = Math.min(Math.max(v - 1, 0), state.rows.length - 1); state.sel = state.stop; } }
      else if (v !== null) $(k).value = v;
    });
  }
  /* 已经整颗载入（库里的，或 sessionStorage 里的导入记录）之后，把链接里的改动盖上去。
     fresh = 链接生成时的数据和现在这份一致；不一致（镜头库更新过）时只套用和几何无关的东西。 */
  function overlayHash(o, L) {
    var fresh = !o.sig || o.sig === libSig(L);
    if (!fresh) PENDMSG.push('镜头库里这颗镜头的数据更新过，已按新数据载入；链接里对处方、光阑面、各结构和渐晕的改动是在旧数据上做的，没有带过来（F/#、视场、物距、波长等设置保留）。');
    if (fresh && o.cd && state.cfgs) Object.keys(o.cd).forEach(function (ci) {
      var c = state.cfgs[ci], d = o.cd[ci]; if (!c) return;
      if (d.full) { c.thi = {}; c.rdy = {}; }
      if ('vig' in d) c.vig = d.vig || null;
      ['thi', 'rdy'].forEach(function (f) { Object.keys(d[f] || {}).forEach(function (k) { (c[f] = c[f] || {})[k] = d[f][k]; }); });
      if ('obj' in d) c.obj = d.obj == null ? Infinity : d.obj;
    });
    if (fresh && o.vgz) Object.keys(o.vgz).forEach(function (ci) {
      var v = o.vgz[ci];
      if (v === 0) { if (state.vigAuto) delete state.vigAuto[ci]; }
      else if (v && typeof v === 'object') (state.vigAuto = state.vigAuto || {})[ci] = v;
    });
    if (fresh && o.vga !== undefined) {                      // 今天早些时候的 v2 链接只存当前结构的 vga
      var ci0 = o.cfg || 0;
      if (o.vga === 0) { if (state.vigAuto) delete state.vigAuto[ci0]; }
      else if (o.vga && typeof o.vga === 'object') (state.vigAuto = state.vigAuto || {})[ci0] = o.vga;
    }
    var n = state.cfgs ? state.cfgs.length : 0;
    var cfgOk = o.cfg > 0 && o.cfg < n && (fresh || (o.ct != null && state.cfgs[o.cfg].title === o.ct));
    if (cfgOk) { state.cfg = o.cfg; applyCfg(o.cfg); }
    if (fresh && o.tx) { var rows = textToRows(o.tx); if (rows.length >= 2) state.rows = rows; }
    if (fresh && o.sdDraw !== undefined) state.sdDraw = o.sdDraw;
    if (fresh && o.sdAp !== undefined) state.sdAp = o.sdAp;
    applyCtl(o, VIEWCTL.concat(LENSCTL.filter(function (k) { return fresh || k !== 'stop'; })));
    // 当前结构的覆盖项跟着处方和物距同步（改过物距 / 对焦群 / 结构色格子的都在 tx 里），切走再切回不会丢
    var c = state.cfgs && state.cfgs[state.cfg];
    if (c) {
      Object.keys(c.thi || {}).forEach(function (k) { var v = parseFloat(state.rows[k] && state.rows[k].T); if (isFinite(v)) c.thi[k] = v; });
      Object.keys(c.rdy || {}).forEach(function (k) { var v = parseFloat(state.rows[k] && state.rows[k].R); if (isFinite(v)) c.rdy[k] = v; });
      c.obj = parseObjDist($('objd').value);
    }
    camRestore(o);
    syncApMode(); syncFMode(); renderCfg(); renderLDE(); renderWL();
  }
  /* 本页拖入的凸轮数据：同一标签页刷新时从 sessionStorage 挂回去（镜头库自带的随镜头记录来，不用这个） */
  function camRestore(o) {
    if (!o.cam) return;
    var rec = null; try { rec = JSON.parse(sessionStorage.getItem(CAMKEY)); } catch (e) { }
    if (rec && rec.tag === o.cam && rec.lens === camLensKey() && rec.C) { state.zoomcam = rec.C; state.camUser = true; }
    else PENDMSG.push('链接里挂过凸轮数据 ' + o.cam + '，这个标签页里没有存着，需要重新导入那个凸轮数据 .json。');
  }
  /* 只有处方文本可用（旧链接认不出 / 导入的链接换了浏览器）：照旧只还原处方和控件 */
  function restoreTxOnly(o) {
    if (!o.tx) return false;
    state.libId = null; state.imp = false; IMPREC = null; CURORIGIN = null; LENSMSG = [];
    state.rows = textToRows(o.tx);
    state.cfgs = null; state.cfgs0 = null; state.T0 = null; state.cfg = 0; state.vigAuto = null; state.vigH = null;
    state.zoomcam = null; state.camUser = false;
    state.sdDraw = o.sdDraw || null; state.sdAp = o.sdAp || null;
    state.stop = 0; state.sel = 0;
    applyCtl(o, VIEWCTL.concat(LENSCTL));
    $('ex').selectedIndex = -1;
    syncApMode(); syncFMode(); renderCfg(); renderLDE(); renderWL();
    histBase();
    return true;
  }
  /* 玻璃按「解析出来是哪一种」比，不按字面：重新录入后 J-LASF016 可能写成 JLASF016_HIKARI */
  function matKey(m) {
    var t = String(m || '').trim(), u = t.toUpperCase();
    if (!t || u === '-' || u === 'AIR') return '';
    var g = OPT.parseMaterial(t);
    return g && g.glass ? g.glass + '@' + (g.cat || '') : u;
  }
  function sameNum(a, b) {
    var x = parseFloat(a), y = parseFloat(b);
    if (!isFinite(x) || !isFinite(y)) return !isFinite(x) && !isFinite(y);    // inf / 空 都算平面
    return Math.abs(x - y) <= 1e-6 * Math.max(1, Math.abs(x));
  }
  /* 旧链接认镜头：曲率和玻璃逐面一致（对焦只动厚度，曲率 + 玻璃足以唯一确定是哪颗），
     结构取厚度总偏差最小的那个；exact = 厚度也逐面一致（链接里没有改动，或数据没变过）。
     只在单文件版做——静态站的镜头要一颗颗下载，不值得。 */
  function matchLegacy(tx) {
    var want = textToRows(tx), best = null;
    if (want.length < 2) return null;
    var wk = want.map(function (r) { return matKey(r.mat); });
    LENSDB.index.forEach(function (e) {
      var L = LENSDB.inline[e.id];
      if (!L || !L.tx || textToRows(L.tx).length !== want.length) return;
      var nc = (L.cfgs && L.cfgs.length) || 1;
      for (var ci = 0; ci < nc; ci++) {
        var rows = cfgRows(L, ci), ok = true, dT = 0;
        for (var i = 0; i < rows.length && ok; i++) {
          if (!sameNum(rows[i].R, want[i].R) || matKey(rows[i].mat) !== wk[i]) ok = false;
          else dT += Math.abs((parseFloat(rows[i].T) || 0) - (parseFloat(want[i].T) || 0));
        }
        if (ok && (!best || dT < best.dT)) best = { id: e.id, cfg: ci, dT: dT };
      }
    });
    if (best) best.exact = best.dT < 1e-6;
    return best;
  }
  /* 启动时从链接恢复。返回 true = 已接手（包括异步载入中），false = 链接里没东西，走默认镜头 */
  function restoreHash(o) {
    if (!o) return false;
    if (!o.v && o.tx) {                                       // 旧版链接：认回是哪颗
      var m = matchLegacy(o.tx);
      if (!m) return restoreTxOnly(o);
      if (!m.exact) PENDMSG.push('旧版链接：已按镜头库重新载入这颗镜头（结构 Z' + (m.cfg + 1) + '）。链接里的处方和现在的库不完全一致（改过的厚度，或库里的数据后来更新过），这些差别没有套用。');
      // 旧链接的控件照旧套用；处方不盖（exact 时本来就一样）
      var o2 = { v: 2, id: m.id, cfg: m.cfg, sig: libSig(LENSDB.inline[m.id]) };
      VIEWCTL.concat(LENSCTL).forEach(function (k) { if (k in o) o2[k] = o[k]; });
      o = o2;
    }
    if (o.v === 2 && o.id) {
      if (!idxEntry(o.id) && IDALIAS[o.id]) o = Object.assign({}, o, { id: IDALIAS[o.id] });
      if (!idxEntry(o.id)) {
        if (o.tx) { PENDMSG.push('链接里的镜头「' + o.id + '」镜头库里已经没有了，只还原了处方。'); return restoreTxOnly(o); }
        PENDMSG.push('链接里的镜头「' + o.id + '」镜头库里已经没有了，链接里也没有处方可还原，已改为显示默认镜头。');
        return false;
      }
      syncLensSelects(o.id);
      loadLens(o.id, function (err, L) {
        if (err) return;
        histBase();                          // 撤销 / 恢复初始的起点 = 库里原样；盖上的改动是第一步
        overlayHash(o, L);
        schedule(0);
      });
      return true;
    }
    if (o.v === 2 && o.imp) {
      var rec = null;
      try { rec = JSON.parse(sessionStorage.getItem(IMPKEY)); } catch (e) { rec = null; }
      if (rec && rec.tx && o.isig && libSig(rec) === o.isig) {
        CURORIGIN = null; $('ex').selectedIndex = -1;
        state.libId = null; state.imp = true; IMPREC = rec;
        applyLens(rec);
        histBase();
        overlayHash(Object.assign({}, o, { sig: o.isig }), rec);
        schedule(0);
        return true;
      }
      PENDMSG.push(rec && rec.tx
        ? '这是另一个导入文件的链接（这个标签页后来又导入过别的文件），多重结构、渐晕、通光没法还原，只还原了处方。要完整数据请重新导入那个文件。'
        : '这是导入文件的链接：多重结构、渐晕系数、通光孔径没法随链接带过来，只还原了处方。要完整数据请重新导入那个文件。');
      return restoreTxOnly(o);
    }
    return o.tx ? restoreTxOnly(o) : false;
  }

  /* ================= 事件 ================= */
  var timer = null;
  var SCHED = false;                              // 排了一次重算、还没开始（防抖期间）
  function schedule(d) {
    clearTimeout(timer);
    SCHED = true;
    $('perfBadge').textContent = '计算中…';
    timer = setTimeout(function () { requestAnimationFrame(compute); }, d === undefined ? 220 : d);
  }

  var tb = $('ldeBody');
  tb.addEventListener('input', function (e) {
    var t = e.target;
    if (t.tagName !== 'INPUT') return;
    if (t.dataset.obj) { setObjd(t.value, t); schedule(180); return; }
    var r = state.rows[+t.dataset.r]; if (!r) return;
    var fld = t.dataset.f;
    glassListSync(t, false);
    if (fld.charAt(0) === 'a' && /^a\d+$/.test(fld)) {
      // 在第一个系数格写 XODD 就把这一面换成扩展奇次（格子整体右移一位成 Rn A1 …），清空所有系数换回来；
      // 这两种、以及偶次 / 扩展奇次从单一变成混用（或反过来）时表头要换，都得整表重绘，焦点放回原格
      var kd0 = asphKind(r), hk0 = asphHeadKind();
      setAsphTerm(r, +fld.slice(1), t.value);
      if (asphKind(r) !== kd0 || asphHeadKind() !== hk0) {
        var ri0 = t.dataset.r; renderLDE();
        var nf = tb.querySelector('input[data-r="' + ri0 + '"][data-f="' + (asphKind(r) !== kd0 ? 'a0' : fld) + '"]');
        if (nf) { nf.focus(); nf.setSelectionRange(nf.value.length, nf.value.length); }
      }
    }
    else { r[fld] = t.value; cfgWriteBack(+t.dataset.r, fld, t.value); }
    var tc = tb.querySelector('[data-typ="' + t.dataset.r + '"]');
    if (tc) tc.textContent = typLabel(r);
    schedule(240);
  });
  tb.addEventListener('keydown', function (e) {
    var t = e.target;
    if (t.tagName !== 'INPUT' || t.dataset.f !== 'mat') return;
    // 单个可打印字符（不带 Ctrl/Alt）：字符落进去之前先把候选列表挂上
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) glassListSync(t, true);
  });
  tb.addEventListener('focusin', function (e) {
    var tr = e.target.closest ? e.target.closest('tr[data-r]') : null;
    if (!tr) return;
    state.sel = +tr.dataset.r;
    Array.prototype.forEach.call(tb.querySelectorAll('tr.sel'), function (x) { x.classList.remove('sel'); });
    tr.classList.add('sel');
  });
  tb.addEventListener('click', function (e) {
    var td = e.target.closest ? e.target.closest('td.num') : null;
    if (!td || td.dataset.r === undefined) return;
    state.stop = +td.dataset.r; state.sel = state.stop;
    renderLDE(); schedule(0);
  });
  tb.addEventListener('paste', function (e) {
    var inp = e.target;
    if (!inp || inp.tagName !== 'INPUT' || inp.dataset.obj) return;
    var txt = ((e.clipboardData || window.clipboardData).getData('text') || '');
    if (!/[\t\n]/.test(txt.trim())) return;                       // 单格：走默认行为
    e.preventDefault();
    var FL = FIELDS.slice(0, 5);                                   // R T mat sd k
    for (var ai = 0; ai < 24; ai++) FL.push('a' + ai);
    var r0 = +inp.dataset.r, c0 = FL.indexOf(inp.dataset.f);
    if (c0 < 0) c0 = 0;
    txt.replace(/\r/g, '').split('\n').filter(function (l) { return l.trim().length; })
      .forEach(function (ln, i) {
        var cells = ln.indexOf('\t') >= 0 ? ln.split('\t') : ln.trim().split(/[\s,;]+/);
        var ri = r0 + i;
        while (state.rows.length <= ri) state.rows.push(blankRow());
        cells.forEach(function (cv, j) {
          var fl = FL[c0 + j]; if (!fl) return;
          cv = String(cv).trim();
          if (/^(无限|infinity|inf|∞|plano|flat)$/i.test(cv)) cv = fl === 'R' ? 'inf' : '';
          if (cv === '-' && fl !== 'R' && fl !== 'T') cv = '';
          if (fl.charAt(0) === 'a' && /^a\d+$/.test(fl)) setAsphTerm(state.rows[ri], +fl.slice(1), cv);
          else state.rows[ri][fl] = cv;
        });
      });
    renderLDE(); schedule(0);
  });

  /* 插删面后，多重结构里按面号存的厚度 / 曲率跟着挪，否则切结构会把值写进错的行。
     cfgs0 / T0 故意不动：它们是文件原样，插删过面以后「最佳对焦」本来就不再认对焦凸轮。 */
  function shiftCfgKeys(i, delta) {
    (state.cfgs || []).forEach(function (c) {
      ['thi', 'rdy'].forEach(function (f) {
        if (!c[f]) return;
        var o = {};
        Object.keys(c[f]).forEach(function (k) {
          var n = +k, m = delta > 0 ? (n >= i ? n + 1 : n) : (n === i ? -1 : (n > i ? n - 1 : n));
          if (m >= 0) o[m] = c[f][k];
        });
        c[f] = o;
      });
    });
  }
  $('insBtn').addEventListener('click', function () {
    var i = Math.min(state.sel + 1, state.rows.length);
    state.rows.splice(i, 0, blankRow());
    shiftCfgKeys(i, +1);
    [state.sdDraw, state.sdAp].forEach(function (a) { if (a) a.splice(i, 0, null); });
    if (state.stop >= i) state.stop++;
    state.sel = i; renderLDE(); schedule(0);
  });
  $('delBtn').addEventListener('click', function () {
    if (state.rows.length <= 2) return;
    var i = Math.min(state.sel, state.rows.length - 1);
    state.rows.splice(i, 1);
    shiftCfgKeys(i, -1);
    [state.sdDraw, state.sdAp].forEach(function (a) { if (a) a.splice(i, 1); });
    if (state.stop > i) state.stop--;
    state.stop = Math.min(state.stop, state.rows.length - 1);
    state.sel = Math.max(0, Math.min(i, state.rows.length - 1));
    renderLDE(); schedule(0);
  });
  $('stopBtn').addEventListener('click', function () { state.stop = state.sel; renderLDE(); schedule(0); });

  ['fno', 'fov', 'defoc', 'freqs', 'objd'].forEach(function (id) { $(id).addEventListener('input', function () { schedule(180); }); });
  $('objd').addEventListener('input', function () { setObjd(this.value, this); });
  ['ngrid', 'nfield', 'nviz', 'nfviz', 'aim', 'colorby', 'mtfmode'].forEach(function (id) { $(id).addEventListener('change', function () { schedule(0); }); });
  $('apmode').addEventListener('change', function () {
    var cfg = state.cfgs && state.cfgs[state.cfg];
    if (cfg && cfg.apmode) cfg.apmode = $('apmode').value;
    syncApMode(); schedule(0);
  });

  var wb = $('wlBody');
  wb.addEventListener('input', function (e) {
    var t = e.target; if (t.tagName !== 'INPUT' || t.type === 'radio') return;
    var r = state.wl[+t.dataset.w]; if (!r) return;
    r[t.dataset.f] = t.value;
    if (t.dataset.f === 'w') refreshPct();
    if (t.dataset.f === 'nm') {                       // 改波长就重算谱色，保证颜色和波长严格对应
      r.c = wlColor(r.nm);
      var sw = wb.querySelector('input[type=color][data-w="' + t.dataset.w + '"]');
      if (sw) sw.value = r.c;
    }
    schedule(t.type === 'color' ? 0 : 220);
  });
  wb.addEventListener('change', function (e) {
    var t = e.target;
    if (t.type === 'radio') { state.pri = +t.dataset.w; schedule(0); }
  });
  $('wlAdd').addEventListener('click', function () {
    if (state.wl.length >= 6) return;
    state.wl.push({ nm: '', w: '1', c: '#7A8892' });
    renderWL(); schedule(0);
  });
  $('wlDel').addEventListener('click', function () {
    if (state.wl.length <= 1) return;
    state.wl.pop(); state.pri = Math.min(state.pri, state.wl.length - 1);
    renderWL(); schedule(0);
  });
  $('wlPreset').addEventListener('change', function () {
    var k = this.value;
    this.selectedIndex = 0;                       // 当动作菜单用，选完就弹回
    if (!WLSETS[k]) return;
    state.wl = wlSet(k); state.pri = WLPRI[k]; renderWL(); schedule(0);
  });
  $('ex').addEventListener('change', function () { luckyCancel(); loadLens(this.value); histBase(); schedule(0); });
  $('brand').addEventListener('change', function () {
    luckyCancel();
    renderLensList(this.value);
    if ($('ex').options.length) { $('ex').selectedIndex = 0; loadLens($('ex').value); histBase(); schedule(0); }
  });
  /* ↑ / ↓ 逐颗翻镜头，像看幻灯片：焦点不在输入框 / 别的下拉里时，上下方向键换上一颗 / 下一颗，
     翻到本品牌的头尾就接着翻进上一个 / 下一个品牌（整个库的头尾停住，不绕回）。
     焦点在镜头下拉本身（收起状态）时也走这里，不用浏览器自带的换选——那个到品牌末尾就停了。
     连按时下拉立刻跟着走，镜头等手停 150 ms 才载入：按住一路翻过去，不会每一颗都下载 + 重算一遍。
     对比页 / 关于页开着时不管（那里没有这两个下拉）。 */
  /* 手机上面数据表格 / 镜头信息卡 / 波长设置默认收起（CSS 只在窄屏认 .mfolded，电脑上按钮不显示、内容照常）。
     展开 / 收起只记在本次打开的页面里，换镜头不会自己收回去；刷新后又是收起的 */
  Array.prototype.forEach.call(document.querySelectorAll('.mfold'), function (b) {
    b.addEventListener('click', function () {
      var open = b.getAttribute('aria-expanded') !== 'true';
      b.dataset.fold.split(/\s+/).forEach(function (id) { $(id).classList.toggle('mfolded', !open); });
      b.setAttribute('aria-expanded', String(open));
      b.firstElementChild.textContent = (open ? '收起' : '展开') + b.dataset.label;
    });
  });
  /* 随机抽一颗（12-12，作者的主意：每次打开总是索尼最顶上那颗，不如抽卡）。全库每颗机会均等，内置对照（kind = builtin）不抽，
     不抽到 not 指定的那颗（当前这颗）。直接打开网站（地址里没有状态）时第一颗就是抽的；镜头下拉旁的「抽一颗」随时再抽 */
  function randomLensId(not) {
    var pool = LENSDB.index.filter(function (e) { return e.kind !== 'builtin' && e.id !== not; });
    if (!pool.length) pool = LENSDB.index.filter(function (e) { return e.id !== not; });
    return pool.length ? pool[Math.floor(Math.random() * pool.length)].id : null;
  }
  /* 抽卡：下拉先快速闪过几颗再停在抽中的那颗（约 0.4 s，只换下拉显示、不载入），停下才载入——和方向键连翻同一个思路。
     系统开了「减弱动态效果」就不闪，直接落在抽中的那颗 */
  var LUCKY = { t: null };
  function luckyCancel() { clearTimeout(LUCKY.t); $('luckyBtn').disabled = false; }   // 闪的过程中手动选了别的：停下，听手动的
  function luckyDraw() {
    var id = randomLensId(state.libId);
    if (!id) return;
    clearTimeout(LUCKY.t); clearTimeout(FLIP.t);
    var calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    var seq = [];
    if (!calm) for (var q = 0; q < 6; q++) seq.push(randomLensId(id));
    seq.push(id);
    var btn = $('luckyBtn'), k = 0;
    btn.disabled = true;
    (function step() {
      syncLensSelects(seq[k]);
      if (++k < seq.length) { LUCKY.t = setTimeout(step, 45 + 12 * k); return; }
      btn.disabled = false;
      loadLens(id); histBase(); schedule(0);
    })();
  }
  $('luckyBtn').addEventListener('click', luckyDraw);
  var FLIP = { t: null };
  function flipLens(dir) {
    var ex = $('ex'), br = $('brand'), n = ex.options.length;
    var i = ex.selectedIndex < 0 ? (dir > 0 ? 0 : n - 1) : ex.selectedIndex + dir;   // 导入的镜头不在列表里：从本品牌头 / 尾开始
    if (i < 0 || i >= n) {
      var bi = br.selectedIndex + dir;
      if (bi < 0 || bi >= br.options.length) return;
      br.selectedIndex = bi; renderLensList(br.value);
      i = dir > 0 ? 0 : ex.options.length - 1;
    }
    ex.selectedIndex = i;
    luckyCancel();
    clearTimeout(FLIP.t);
    FLIP.t = setTimeout(function () { loadLens(ex.value); histBase(); schedule(0); }, 150);
  }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    var t = e.target, tag = t && t.tagName;
    if (t !== $('ex') && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable))) return;
    if (document.querySelector('.sheet:not([hidden])')) return;
    e.preventDefault();
    flipLens(e.key === 'ArrowDown' ? 1 : -1);
  });

  function syncFMode() {
    $('fovLabel').textContent = $('fmode').value === 'height' ? '最大实像高 mm' : '半视场 °';
  }
  $('fmode').addEventListener('change', function () { syncFMode(); schedule(0); });

  $('impBtn').addEventListener('click', function () { $('impFile').click(); });
  $('impFile').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var L, u8 = new Uint8Array(rd.result);
      if (/\.json$/i.test(f.name) || (u8[0] === 0x7B)) {        // { 开头：凸轮数据 JSON
        var J;
        try { J = JSON.parse(LENSIO.decode(u8)); } catch (err) { showMsgs(['JSON 解析失败：' + err.message]); return; }
        camAttach(J, f.name); return;
      }
      try { L = LENSIO.fileToLens(u8, f.name); }
      catch (err) { showMsgs(['解析失败：' + err.message]); return; }
      if (!L.tx) { showMsgs(['没有从文件里读到面数据，确认是 CODE V .seq 或 Zemax .zmx 导出？']); return; }
      var nSurf = L.tx.split('\n').length;
      $('ex').selectedIndex = -1;
      CURORIGIN = null;                       // 现场导入的文件不带来源标记
      state.libId = null; state.imp = true; IMPREC = JSON.parse(JSON.stringify(L));   // 原样快照，applyLens 之后的改动不影响它
      try { sessionStorage.setItem(IMPKEY, JSON.stringify(L)); } catch (err) { }   // 同一标签页刷新时整条还原
      applyLens(L);
      LENSMSG = ['已导入 ' + f.name + '（' + (L.kind === 'zmx' ? 'Zemax .zmx' : 'CODE V .seq') + '）：' +
        nSurf + ' 面' + (L.title ? '，标题「' + L.title + '」' : '') + '。'].concat(LENSMSG);
      showMsgs(LENSMSG);
      histBase();
      schedule(0);
    };
    rd.readAsArrayBuffer(f);
    e.target.value = '';
  });

  /* ================= 导出 .zmx / .seq =================
     写法全在 lensexport.js（tools/fcseq.js 批量导出也用它）；这里只把当前页面的状态交过去、存文件。 */
  // 文件名：去掉品牌的中文名和「（专利）」这类来源标记，只留镜头名（索尼 Sony FE 12-24mm F2.8 GM（专利）→ Sony FE 12-24mm F2.8 GM）
  function exFileName() {
    var t = exLensName().replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
    return (t || 'lens').slice(0, 120);
  }
  // 镜头名：品牌只留拉丁字母那半（索尼 Sony → Sony；其他 / 未分类 → 不要），不带「（专利）」这类来源标记
  function exLensName() {
    var e = state.libId ? idxEntry(state.libId) : null;
    if (e) {
      var b = String(e.brand || '').replace(/[⺀-鿿　-〿＀-￯]+/g, ' ').replace(/[\/]/g, ' ').replace(/\s+/g, ' ').trim();
      var nm = String(e.name || e.id).trim();
      return (b && nm.toLowerCase().indexOf(b.toLowerCase()) !== 0 ? b + ' ' : '') + nm;
    }
    return state.imp && IMPREC ? String(IMPREC.name || IMPREC.title || '导入的镜头') : '自定义处方';
  }
  function exModel() {
    return LENSEXPORT.model({ st: cur.st, opt: cur.opt, S: cur.surfaces, cfgs: state.cfgs, cfg: state.cfg, rowsN: state.rows.length,
                              vigH: state.vigH, vigAuto: state.vigAuto, sdAp: state.sdAp, name: exLensName() });
  }
  var exZmx = LENSEXPORT.zmx, exSeq = LENSEXPORT.seq;
  function exSave(kind) {
    if (!cur) return;
    var M = exModel(), r = kind === 'zmx' ? exZmx(M) : exSeq(M), blob;
    if (kind === 'zmx') {                            // UTF-16 LE + BOM
      var s = r.text, b = new Uint8Array(2 + 2 * s.length); b[0] = 0xFF; b[1] = 0xFE;
      for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); b[2 + 2 * i] = c & 255; b[3 + 2 * i] = c >> 8; }
      blob = new Blob([b], { type: 'application/octet-stream' });
    } else blob = new Blob([r.text.replace(/[^\x00-\x7e]/g, '?')], { type: 'text/plain' });
    var a = document.createElement('a'), btn = $(kind === 'zmx' ? 'expZmx' : 'expSeq');
    a.href = URL.createObjectURL(blob);
    a.download = exFileName() + '.' + kind; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    flashBtn(btn, '已导出 ✓', true);
    showMsgs(['已导出 ' + a.download + '：' + M.n + ' 面' + (M.cfgs.length > 1 ? '，' + M.cfgs.length + ' 个结构' : '') + '，' + M.fv.length + ' 个视场' +
      (kind === 'seq' ? '。孔径写的是入瞳直径（EPD）；玻璃对照写在文件头注释里，CODE V 目录里缺的牌号照那里的 nd / νd 换成模型玻璃。' : '。')].concat(r.warn));
  }
  $('expZmx').addEventListener('click', function () { exSave('zmx'); });
  $('expSeq').addEventListener('click', function () { exSave('seq'); });

  function syncApMode() {
    var m = $('apmode').value;
    $('fno').disabled = (m === 'stop');
    $('fnoLabel').textContent = m === 'fno' ? '工作 F/#' : m === 'fnoinf' ? 'F/# (∞)' : m === 'epd' ? '入瞳直径 mm' : '（由光阑定）';
  }
  /* 把一条镜头记录装进界面。.seq / .zmx 导入和镜头库走的是同一个入口 */
  function applyLens(e) {
    if (!e || !e.tx) return;
    state.rows = textToRows(e.tx);
    state.stop = Math.min(Math.max((e.stop || 1) - 1, 0), state.rows.length - 1); state.sel = state.stop;
    $('fno').value = e.fno; $('fov').value = e.fov;
    $('freqs').value = e.freqs || '10, 30, 80';
    $('defoc').value = 0; $('apmode').value = e.apmode || 'fno'; $('aim').checked = !!e.aim;
    $('fmode').value = e.fmode || 'angle';
    $('objd').value = fmtObjDist(e.objd != null ? e.objd : Infinity);
    if (e.wl && e.wl.length) {
      state.wl = e.wl.map(function (x) { return { nm: String(x[0]), w: String(x[1]), c: wlColor(x[0]) }; });
      state.pri = Math.min(e.pri || 0, state.wl.length - 1);
    }
    if (e.nfield) $('nfield').value = e.nfield;
    state.vigH = e.vigH ? e.vigH.slice() : null;
    state.sdDraw = e.sdDraw ? e.sdDraw.slice() : null;
    state.sdAp = e.sdAp ? e.sdAp.slice() : null;
    state.vigCoord = e.vigCoord || null;          // 文件渐晕系数的坐标（'ep' Zemax 关瞄准 / 'cvep' CODE V），见 compute()
    // 镜头库里预先跑过「一键渐晕」的那份（tools/setvig.js 写的），载入即生效；
    // 文件自带的系数还在 cfgs[i].vig 里，按一下工具栏那个键就能换回去。
    state.vigAuto = e.vigAuto ? JSON.parse(JSON.stringify(e.vigAuto)) : null;
    state.zoomcam = e.zoomcam || null; state.camUser = false;             // 变焦凸轮数据（只读，直接引用）
    state.cfgs = e.cfgs ? JSON.parse(JSON.stringify(e.cfgs)) : null;
    state.cfgs0 = state.cfgs ? JSON.parse(JSON.stringify(state.cfgs)) : null;
    state.T0 = state.rows.map(function (r) { return parseFloat(r.T) || 0; });
    state.cfg = 0;
    if (state.cfgs) applyCfg(0);
    renderCfg();
    syncApMode(); syncFMode(); renderLDE(); renderWL();
    originBadge($('originBadge'), CURORIGIN);
    lensNotes(e);
  }
  /* 提示框只放「需要处理的事」。镜头记录自带的说明（数据来源、厚度解、渐晕预算…）不再倒进来——
     那是每颗镜头常驻的一大段，用户要看的是表和信息卡；来源说明留在表头「专利 / 逆向」徽标的悬停提示里。
     现场导入的文件例外：解析警告（CIR 覆盖率、数字式玻璃、单位…）就是导入时该看的。 */
  function lensNotes(e) {
    var w = CURORIGIN ? [] : (e.warn || []).slice();
    var miss = [], sub = [], seen = {};
    state.rows.forEach(function (r) {
      var t = (r.mat || '').trim();
      if (!t || t === '-' || /^air$/i.test(t) || seen[t]) return;
      seen[t] = 1;
      var m = OPT.parseMaterial(t);
      if (m.err) miss.push(t); else if (m.sub) sub.push(t.toUpperCase() + ' → ' + m.glass);
    });
    if (sub.length) w.push('这些牌号库里没有完全同名，已按去掉末位变体后缀的同族玻璃代入：' + sub.join('、') + '。');
    if (miss.length) w.push('内置玻璃库（' + OPT.glassCount() + ' 种牌号）里找不到：' + miss.join('、') +
      ' —— 这些面按空气处理，可在「玻璃」列改写为 nd/vd 或 6 位 MIL 代码。');
    LENSMSG = w;
  }
  var LENSMSG = [], PENDMSG = [];

  /* ================= 最佳对焦 =================
     多重结构里带着镜头自己的对焦方式：同一个焦段、不同物距的几个结构，差别只在对焦群两侧的间隔上。
     把这几个结构按 u = 1/物距 排好，各间隔对 u 分段线性插值，就是一条「对焦凸轮」——
     浮动对焦（几组各走各的）自动包含在内，每个结构总长守恒、插值出来的也守恒。
     「最佳对焦」沿这条凸轮搜 u，使当前物距下轴上 RMS 最小，像面不动（传感器是固定的）。
     判据用轴上而不是多视场平均：相机对焦就是对中心；多视场平均在场曲大的广角上会被拉走
     （FE 12-24 GM 广角端 0.06x：三视场判据离厂商结构差 673 µm，轴上判据 78 µm）。
     校验：从 INF 结构出发、物距改成别的结构的物距，搜出的厚度和那个结构的差
     适马 105 Macro 2.6 µm（0.06x）/ 1.4 µm（1:1）、索尼 12-24 长焦端 12 µm。

     认对焦群：取离当前结构最近（差的面最少）的「物距不同」的结构，它们相差的那几个间隔就是对焦群；
     凡是只在这些间隔上和当前结构不同的结构都进凸轮。这样变焦镜头的其他焦段不会混进来
     （变焦间隔也在变）。同一物距出现两组不同厚度、或对焦时曲率也在变，就认不出，退回移动像面。 */
  function focusCam(cfgs, T0, cur) {
    if (!cfgs || cfgs.length < 2 || !cfgs[cur]) return null;
    var tOf = function (c, k) { return (c.thi && c.thi[k] != null) ? +c.thi[k] : +T0[k]; };
    var uOf = function (c) { var D = c.obj; return (D == null || !isFinite(D) || D <= 0 || D >= 1e7) ? 0 : 1 / D; };
    var keysT = {}, keysR = {};
    cfgs.forEach(function (c) {
      Object.keys(c.thi || {}).forEach(function (k) { keysT[k] = 1; });
      Object.keys(c.rdy || {}).forEach(function (k) { keysR[k] = 1; });
    });
    var diff = function (a, b) {
      var d = [];
      Object.keys(keysT).forEach(function (k) { if (Math.abs(tOf(a, k) - tOf(b, k)) > 1e-9) d.push('T' + k); });
      Object.keys(keysR).forEach(function (k) {
        var ra = (a.rdy || {})[k], rb = (b.rdy || {})[k];
        if ((ra == null) !== (rb == null) || Math.abs((ra || 0) - (rb || 0)) > 1e-9) d.push('R' + k);
      });
      return d;
    };
    var c0 = cfgs[cur], u0 = uOf(c0), near = null;
    cfgs.forEach(function (c, i) {
      if (i === cur || Math.abs(uOf(c) - u0) < 1e-12) return;
      var d = diff(c0, c);
      if (!near || d.length < near.d.length) near = { d: d };
    });
    if (!near || !near.d.length) return { why: '没有物距不同、间隔也不同的结构' };
    if (near.d.some(function (x) { return x[0] === 'R'; })) return { why: '对焦时曲率也在变，不是纯移动镜组' };
    var F = {}; near.d.forEach(function (x) { F[x] = 1; });
    var nodes = [];
    cfgs.forEach(function (c, i) { if (diff(c0, c).every(function (x) { return F[x]; })) nodes.push({ i: i, u: uOf(c) }); });
    nodes.sort(function (a, b) { return a.u - b.u; });
    var ks = near.d.map(function (x) { return +x.slice(1); }).sort(function (a, b) { return a - b; });
    for (var n = 1; n < nodes.length; n++) {
      if (Math.abs(nodes[n].u - nodes[n - 1].u) < 1e-12) {
        var same = ks.every(function (k) { return Math.abs(tOf(cfgs[nodes[n].i], k) - tOf(cfgs[nodes[n - 1].i], k)) < 1e-9; });
        if (!same) return { why: '同一物距下有几组不同的间隔（混进了变焦），认不出单一的对焦凸轮' };
        nodes.splice(n, 1); n--;
      }
    }
    if (nodes.length < 2) return { why: '对焦结构不足 2 个' };
    return { surf: ks, u: nodes.map(function (q) { return q.u; }), idx: nodes.map(function (q) { return q.i; }),
             t: nodes.map(function (q) { return ks.map(function (k) { return tOf(cfgs[q.i], k); }); }) };
  }
  function camAt(cam, u) {
    var U = cam.u, n = U.length, j = 0;
    if (u >= U[n - 1]) j = n - 2; else if (u > U[0]) { while (j < n - 2 && u > U[j + 1]) j++; }
    var f = (u - U[j]) / (U[j + 1] - U[j]);
    return cam.surf.map(function (_, q) { return cam.t[j][q] + f * (cam.t[j + 1][q] - cam.t[j][q]); });
  }
  function fmtT(v) { return String(+v.toFixed(6)); }
  /* 沿凸轮搜轴上 RMS 最小的位置。sur0 / opt0 缺省是当前这一版（last）；变焦时传进新焦段的面型与光圈。
     只算不写：返回 { tv（凸轮各面的厚度）, r0（搜之前）, rB（搜之后）, out（超出文件对焦行程）, D }，写回交给 camApply。 */
  function camSearch(cam, sur0, opt0) {
    sur0 = sur0 || cur.surfaces;
    var base = Object.assign({}, opt0 || cur.opt, { nGrid: 12, freqs: [], nRayViz: 3, nFieldViz: 1, fieldsMTF: [0], nField: 1, mtfMode: 'geo' });
    var rmsAt = function (sur) {
      var s = OPT.buildSystem(sur, base); s.vig = cur.sys.vig;
      var row = OPT.mtfVsField(s, base).rows[0];
      return (row && isFinite(row.rms) && row.rms > 0) ? row.rms : Infinity;
    };
    var cost = function (u) {
      var tv = camAt(cam, u);
      return rmsAt(sur0.map(function (sf, k) { var q = cam.surf.indexOf(k); return q < 0 ? sf : Object.assign({}, sf, { T: tv[q] }); }));
    };
    var r0 = rmsAt(sur0);
    var U = cam.u, span = U[U.length - 1] - U[0];
    var D = base.objDist, uT = (isFinite(D) && D > 0 && D < 1e7) ? 1 / D : 0;
    var lo = Math.min(U[0], uT) - 0.1 * span, hi = Math.max(U[U.length - 1], uT) + 0.1 * span;
    var best = uT, bv = Infinity, i, c;
    for (i = 0; i <= 16; i++) { var u = lo + (hi - lo) * i / 16; c = cost(u); if (c < bv) { bv = c; best = u; } }
    // 黄金分割精修，括号收到对焦群厚度变化 < 0.2 µm
    var a = best - (hi - lo) / 16, b = best + (hi - lo) / 16, g = (Math.sqrt(5) - 1) / 2;
    var dTdu = 0;
    cam.surf.forEach(function (_, q) { dTdu = Math.max(dTdu, Math.abs(cam.t[cam.t.length - 1][q] - cam.t[0][q]) / span); });
    var x1 = b - g * (b - a), x2 = a + g * (b - a), f1 = cost(x1), f2 = cost(x2), it = 0;
    while ((b - a) * dTdu > 2e-4 && it++ < 60) {
      if (f1 < f2) { b = x2; x2 = x1; f2 = f1; x1 = b - g * (b - a); f1 = cost(x1); }
      else { a = x1; x1 = x2; f1 = f2; x2 = a + g * (b - a); f2 = cost(x2); }
    }
    var uB = f1 <= f2 ? x1 : x2, rB = Math.min(f1, f2);
    if (bv < rB) { uB = best; rB = bv; }
    if (!isFinite(rB)) return null;
    return { tv: camAt(cam, uB), r0: r0, rB: rB, D: D,
             out: uB < U[0] - 0.05 * span || uB > U[U.length - 1] + 0.05 * span };
  }
  function camApply(cam, tv) {
    var cfg = state.cfgs && state.cfgs[state.cfg];
    cam.surf.forEach(function (k, q) {
      state.rows[k].T = fmtT(tv[q]);
      if (cfg && cfg.thi) cfg.thi[k] = +tv[q].toFixed(6);
    });
  }
  function distTxt(D) { return isFinite(D) && D > 0 ? D.toLocaleString('en-US') + ' mm' : '无限远'; }
  function camFocus(cam) {
    var r = camSearch(cam);
    if (!r) return false;
    camApply(cam, r.tv);
    PENDMSG.push('最佳对焦：沿镜头自带的对焦群（结构 ' + cam.idx.map(function (q) { return 'Z' + (q + 1); }).join(' / ') +
      ' 的间隔插值，移动 ' + cam.surf.map(function (k) { return 'S' + (k + 1); }).join(' / ') + '）对到 ' +
      distTxt(r.D) + '，轴上 RMS ' + (isFinite(r.r0) ? r.r0.toFixed(2) : '—') + ' → ' + r.rB.toFixed(2) + ' µm，像面不动。' +
      (r.out ? '⚠ 这个物距已经超出文件给出的对焦行程，间隔是外推出来的，实际镜头可能对不到。' : ''));
    renderLDE();
    return true;
  }
  function planeFocus(why, surIn) {
    var sur = surIn || cur.surfaces;
    // 直接沿用当前一次计算的全部设置（视场定义 / 物距 / 渐晕 / 波长），只把采样调粗、频率清空
    var base = Object.assign({}, cur.opt, { nGrid: 12, freqs: [], nRayViz: 3, nFieldViz: 1 });
    if (base.fieldsMTF && base.fieldsMTF.length > 3) {
      var fm = base.fieldsMTF;
      base.fieldsMTF = [fm[0], fm[Math.floor((fm.length - 1) / 2)], fm[fm.length - 1]];
    } else if (!base.fieldsMTF) base.nField = 3;
    var cost = function (d) {
      var o = Object.assign({}, base, { defocus: d });
      var s = OPT.buildSystem(sur, o); s.vig = cur.sys.vig;
      var r = OPT.mtfVsField(s, o);
      var s2 = 0, n = 0;
      r.rows.forEach(function (row) { if (isFinite(row.rms) && row.rms > 0) { s2 += row.rms * row.rms; n++; } });
      return n ? Math.sqrt(s2 / n) : Infinity;
    };
    var efl = Math.abs(cur.sys.efl); if (!isFinite(efl) || efl > 1e5) efl = 50;
    var lo = -0.02 * efl, hi = 0.02 * efl, best = 0, bv = Infinity, step;
    for (var pass = 0; pass < 2; pass++) {
      step = (hi - lo) / 16;
      for (var i = 0; i <= 16; i++) { var d = lo + i * step, c = cost(d); if (c < bv) { bv = c; best = d; } }
      lo = best - step; hi = best + step;
    }
    $('defoc').value = (+best.toFixed(4));
    PENDMSG.push('最佳对焦：' + (why ? '认不出对焦群（' + why + '）' : '这颗镜头没有多重结构，不知道哪组是对焦群') +
      '，改为移动像面（三视场平均 RMS 最小），离焦 = ' + (+best.toFixed(4)) + ' mm。');
  }

  /* ================= 变焦 =================
     多重结构里物距无限远、间隔却各不相同的几个结构，就是变焦镜头文件给出的几个焦段（节点）。
     变焦凸轮：各间隔对 x = −1/f 做自然三次样条插值。拿索尼 FE 12-24 GM 的 5 个焦段做过留一法
     （拿掉一个焦段，用其余的预测它，对焦后比画质）：1/f 自然样条的 0.7 视场 RMS 平均是真值的 1.6 倍、最差 2.2 倍；
     按 f 的 PCHIP 平均 2.5 倍，按 f 直线插值 5~11 倍——变焦凸轮很弯（S11 在 21 mm 那段收到 0.2 mm），
     光焦度和镜组位置的关系比焦距更接近线性。留一法的节点间距是实际使用时的两倍，真用起来误差更小；
     但中间焦段终究是插值，只有节点焦段是厂商数据，提示里要说清楚。
     焦距按「对到无限远时」的 EFL 定（镜身刻度的意思）：插值后先沿对焦群把像面对准，再量 EFL，
     二分凸轮参数直到正好等于输入值——对焦群一动 EFL 就变，只看插值结果在 12-24 广角段能差 0.4 mm。
     对焦：每个焦段自己的对焦凸轮用 focusCam 认（同焦段、不同物距的结构），位移量按凸轮参数在相邻两个焦段间加权，
     得到当前焦段的对焦凸轮，再走「最佳对焦」同一套搜索（轴上 RMS 最小、像面不动）。 */
  function natSpline(x, y) {                    // 自然三次样条（端点二阶导为 0），x 递增；两点退化为直线
    var n = x.length, i;
    if (n === 2) return function (t) { return y[0] + (t - x[0]) / (x[1] - x[0]) * (y[1] - y[0]); };
    var h = []; for (i = 0; i < n - 1; i++) h.push(x[i + 1] - x[i]);
    var A = [], B = [], C = [], Dv = [];
    for (i = 1; i < n - 1; i++) {
      A.push(h[i - 1]); B.push(2 * (h[i - 1] + h[i])); C.push(h[i]);
      Dv.push(6 * ((y[i + 1] - y[i]) / h[i] - (y[i] - y[i - 1]) / h[i - 1]));
    }
    var m = B.length;
    for (i = 1; i < m; i++) { var w = A[i] / B[i - 1]; B[i] -= w * C[i - 1]; Dv[i] -= w * Dv[i - 1]; }
    var X = new Array(m); X[m - 1] = Dv[m - 1] / B[m - 1];
    for (i = m - 2; i >= 0; i--) X[i] = (Dv[i] - C[i] * X[i + 1]) / B[i];
    var M = [0].concat(X, [0]);
    return function (t) {
      var j = 0; if (t >= x[n - 1]) j = n - 2; else if (t > x[0]) while (j < n - 2 && t > x[j + 1]) j++;
      var hj = h[j], a = (x[j + 1] - t) / hj, b = (t - x[j]) / hj;
      return a * y[j] + b * y[j + 1] + ((a * a * a - a) * M[j] + (b * b * b - b) * M[j + 1]) * hj * hj / 6;
    };
  }
  function withT(sur, gm) { return sur.map(function (sf, k) { return gm[k] != null ? Object.assign({}, sf, { T: gm[k] }) : sf; }); }
  function zoomModel(cfgs, T0, sur0, opt0) {
    if (!cfgs || cfgs.length < 2 || !T0) return null;
    var tOf = function (c, k) { return (c.thi && c.thi[k] != null) ? +c.thi[k] : +T0[k]; };
    var isInf = function (c) { var D = c.obj; return D == null || !isFinite(D) || D <= 0 || D >= 1e7; };
    var ks = {};
    cfgs.forEach(function (c) { Object.keys(c.thi || {}).forEach(function (k) { ks[k] = 1; }); });
    var keys = Object.keys(ks).map(Number).sort(function (a, b) { return a - b; });
    var nodes = [];
    cfgs.forEach(function (c, i) {
      if (!isInf(c)) return;
      var gm = {}; keys.forEach(function (k) { gm[k] = tOf(c, k); });
      for (var q = 0; q < nodes.length; q++)
        if (keys.every(function (k) { return Math.abs(nodes[q].gm[k] - gm[k]) < 1e-9; })) return;   // 重复的无限远结构
      nodes.push({ i: i, gm: gm, fno: c.fno != null ? +c.fno : null });
    });
    if (nodes.length < 2) return null;                        // 只有一个焦段：定焦（内对焦时 EFL 也会变，不能拿它判）
    var r0 = JSON.stringify(cfgs[nodes[0].i].rdy || {});
    if (nodes.some(function (n) { return JSON.stringify(cfgs[n.i].rdy || {}) !== r0; })) return { why: '变焦时曲率也在变，不是纯移动镜组' };
    var optInf = Object.assign({}, opt0, { objDist: Infinity, defocus: 0 });
    nodes.forEach(function (n) { n.f = Math.abs(OPT.buildSystem(withT(sur0, n.gm), optInf).efl); });
    nodes.sort(function (a, b) { return a.f - b.f; });
    for (var q = 1; q < nodes.length; q++)
      if (!(nodes[q].f > nodes[q - 1].f * (1 + 1e-6))) return { why: '有两个焦段的焦距一样，排不出变焦顺序' };
    var zk = keys.filter(function (k) { return nodes.some(function (n) { return Math.abs(n.gm[k] - nodes[0].gm[k]) > 1e-9; }); });
    var x = nodes.map(function (n) { n.x = -1 / n.f; return n.x; }), spl = {};
    keys.forEach(function (k) { spl[k] = natSpline(x, nodes.map(function (n) { return n.gm[k]; })); });
    return { cfgs: cfgs, T0: T0, sur0: sur0, opt0: opt0, keys: keys, zk: zk, nodes: nodes, x: x, spl: spl,
             fmin: nodes[0].f, fmax: nodes[nodes.length - 1].f, fk: null };
  }
  /* 各焦段自己的对焦凸轮。某个焦段文件里没有近摄结构时，focusCam 会去抓别的焦段的近摄结构，
     认出来的「对焦群」混进了变焦间隔——拿各焦段认出的面组投票，和多数不一样的当作没有，用相邻焦段的 */
  function zoomCams(zm) {
    if (zm.fk) return zm;
    var votes = {};
    zm.nodes.forEach(function (n) {
      var c = focusCam(zm.cfgs, zm.T0, n.i);
      n.cam = (c && !c.why) ? c : null;
      if (n.cam) { var s = n.cam.surf.join(','); votes[s] = (votes[s] || 0) + 1; }
    });
    var best = Object.keys(votes).sort(function (a, b) { return votes[b] - votes[a]; })[0];
    zm.nodes.forEach(function (n) { if (n.cam && n.cam.surf.join(',') !== best) n.cam = null; });
    zm.fk = best ? best.split(',').map(Number) : [];
    var sp = zm.nodes.filter(function (n) { return n.cam; }).map(function (n) { return n.cam.u[n.cam.u.length - 1] - n.cam.u[0]; });
    zm.uStep = sp.length ? 0.02 * Math.min.apply(null, sp) : 0;
    return zm;
  }
  function zoomGaps(zm, p) { var g = {}; zm.keys.forEach(function (k) { g[k] = zm.spl[k](p); }); return g; }
  function zoomNb(zm, p) {
    var x = zm.x, n = x.length, j = 0;
    if (p >= x[n - 1]) j = n - 2; else if (p > x[0]) while (j < n - 2 && p > x[j + 1]) j++;
    return { a: j, b: j + 1, w: Math.min(1, Math.max(0, (p - x[j]) / (x[j + 1] - x[j]))) };
  }
  /* 按结构改视场的变焦（广角端像圈小于画幅）：焦段之间的最大像高和视场表按两侧文件焦段线性插值（权重同变焦插值），
     写进控件和当前结构；没有按结构改视场的镜头返回空串、什么都不动 */
  function zoomField(zm, p) {
    var cs = state.cfgs0; if (!cs || !zm || zm.why) return '';
    var nb = zoomNb(zm, p), A = cs[zm.nodes[nb.a].i], B = cs[zm.nodes[nb.b].i];
    if (!A || !B || A.fov == null || B.fov == null) return '';
    var w = nb.w, fov = +(A.fov + w * (B.fov - A.fov)).toFixed(4);
    var vH = (A.vigH && B.vigH && A.vigH.length === B.vigH.length)
      ? A.vigH.map(function (h, i) { return +(h + w * (B.vigH[i] - h)).toFixed(6); }) : null;
    var old = +$('fov').value, cfg = state.cfgs && state.cfgs[state.cfg];
    $('fov').value = fov; if (vH) state.vigH = vH;
    if (cfg) { cfg.fov = fov; if (vH) cfg.vigH = vH; }
    if (Math.abs(old - fov) < 1e-6) return '';
    return '最大' + ($('fmode').value === 'angle' ? '视场 ' : '像高 ') + (+old.toFixed(3)) + ' → ' + fov +
      '（文件按焦段缩小了视场：广角端光学像圈小于画幅，靠机内软件校正畸变；焦段之间按两侧插值）。';
  }
  function zoomDelta(zm, p, u) {                // 当前焦段的对焦位移：两侧焦段的对焦凸轮按凸轮参数加权
    var nb = zoomNb(zm, p), A = zm.nodes[nb.a].cam, B = zm.nodes[nb.b].cam, d = {};
    var dl = function (cam, k) { var q = cam.surf.indexOf(k); return q < 0 ? 0 : camAt(cam, u)[q] - camAt(cam, 0)[q]; };
    zm.fk.forEach(function (k) {
      d[k] = (A && B) ? (1 - nb.w) * dl(A, k) + nb.w * dl(B, k) : A ? dl(A, k) : B ? dl(B, k) : 0;
    });
    return d;
  }
  /* 当前焦段的对焦凸轮，做成 focusCam 同样的结构（节点取两侧凸轮的全部物距节点，中间是线性的，采样即精确），
     直接交给 camSearch / camApply */
  function zoomCam(zm, p) {
    var nb = zoomNb(zm, p), A = zm.nodes[nb.a].cam, B = zm.nodes[nb.b].cam, us = {};
    [A, B].forEach(function (c) { if (c) c.u.forEach(function (u) { us[u] = 1; }); });
    var U = Object.keys(us).map(Number).sort(function (a, b) { return a - b; });
    if (U.length < 2 || !zm.fk.length) return null;
    var Z = zoomGaps(zm, p);
    return { surf: zm.fk.slice(), u: U,
             t: U.map(function (u) { var d = zoomDelta(zm, p, u); return zm.fk.map(function (k) { return Z[k] + d[k]; }); }),
             idx: [].concat(A ? A.idx : [], B ? B.idx : []) };
  }
  /* 凸轮参数 p 处、对到无限远时的 EFL：沿对焦群把轴上最佳像面推到像面上（割线法，七条光线的闭式判据），再量 EFL */
  function zoomEfl(zm, p) {
    var optInf = Object.assign({}, zm.opt0, { objDist: Infinity, defocus: 0 }), Z = zoomGaps(zm, p);
    var gAt = function (u) {
      if (!u) return Z;
      var d = zoomDelta(zm, p, u), g = Object.assign({}, Z);
      zm.fk.forEach(function (k) { g[k] = Z[k] + d[k]; });
      return g;
    };
    var uF = 0;
    if (zm.fk.length && zm.uStep > 0) {
      var dz = function (u) { var r = axialBestFocus(OPT.buildSystem(withT(zm.sur0, gAt(u)), optInf), optInf); return r === null ? NaN : r; };
      var u0 = 0, f0 = dz(0), u1 = zm.uStep, f1 = dz(u1);
      for (var it = 0; it < 14 && isFinite(f0) && isFinite(f1) && Math.abs(f1) > 1e-7 && f1 !== f0; it++) {
        var u2 = u1 - f1 * (u1 - u0) / (f1 - f0); u0 = u1; f0 = f1; u1 = u2; f1 = dz(u1);
      }
      if (isFinite(f1)) uF = u1;
    }
    return Math.abs(OPT.buildSystem(withT(zm.sur0, gAt(uF)), optInf).efl);
  }
  function zoomSolve(zm, f) {                   // 二分凸轮参数，使对焦后的 EFL = f
    var a = zm.x[0], b = zm.x[zm.x.length - 1], fa = zoomEfl(zm, a) - f;
    for (var it = 0; it < 44; it++) {
      var c = (a + b) / 2, fc = zoomEfl(zm, c) - f;
      if ((fc < 0) === (fa < 0)) { a = c; fa = fc; } else b = c;
    }
    return (a + b) / 2;
  }
  /* 从当前表里的间隔反推所在焦段：只看不参与对焦的变焦间隔（对焦群两侧的间隔在对焦时也会变） */
  function zoomEstimate(zm, gm) {
    var ks = zm.zk.filter(function (k) { return zm.fk.indexOf(k) < 0; });
    if (!ks.length) ks = zm.zk;
    for (var q = 0; q < zm.nodes.length; q++)
      if (ks.every(function (k) { return Math.abs(zm.nodes[q].gm[k] - gm[k]) < 1e-7; })) return zm.x[q];
    var E = function (p) { var s = 0; ks.forEach(function (k) { var d = zm.spl[k](p) - gm[k]; s += d * d; }); return s; };
    var lo = zm.x[0], hi = zm.x[zm.x.length - 1], best = lo, bv = Infinity, i;
    for (i = 0; i <= 240; i++) { var p = lo + (hi - lo) * i / 240, e = E(p); if (e < bv) { bv = e; best = p; } }
    var a = Math.max(lo, best - (hi - lo) / 240), b = Math.min(hi, best + (hi - lo) / 240), g = (Math.sqrt(5) - 1) / 2;
    var x1 = b - g * (b - a), x2 = a + g * (b - a), e1 = E(x1), e2 = E(x2);
    for (i = 0; i < 60; i++) {
      if (e1 < e2) { b = x2; x2 = x1; e2 = e1; x1 = b - g * (b - a); e1 = E(x1); }
      else { a = x1; x1 = x2; e1 = e2; x2 = a + g * (b - a); e2 = E(x2); }
    }
    return e1 < e2 ? x1 : x2;
  }
  /* 变光圈变焦（FE 28-70 F3.5-5.6：文件五个 ∞ 焦段是 F3.59 / 4.04 / 4.50 / 5.12 / 5.74）各焦距的 F/#：
     按文件的 ∞ 焦段对 x = −1/f 线性插值（和变焦间隔用同一个自变量），两头不外推。
     不是变焦、文件没写 F/#、或各焦段 F/# 都一样（恒定光圈）时返回 null */
  function zoomFileFno(src) {
    var zm = zoomModelNow(src);
    if (!zm || zm.why) return null;
    var nd = zm.nodes.filter(function (n) { return n.fno != null && n.fno > 0 && n.f > 0; });
    if (nd.length < 2 || !nd.some(function (n) { return Math.abs(n.fno - nd[0].fno) > 1e-6; })) return null;
    return function (f) {
      var x = -1 / f, n = nd.length, j = 0;
      if (x <= nd[0].x) return nd[0].fno;
      if (x >= nd[n - 1].x) return nd[n - 1].fno;
      while (j < n - 2 && x > nd[j + 1].x) j++;
      return nd[j].fno + (x - nd[j].x) / (nd[j + 1].x - nd[j].x) * (nd[j + 1].fno - nd[j].fno);
    };
  }
  /* 当前表格在变焦行程上对应的焦距（按变焦间隔认，不受对焦呼吸影响）；认不出返回 null */
  function zoomFocalNow(src) {
    src = src || cur;
    var cp = camNow(src);
    if (cp && !cp.why) { var f0 = camState(cp, src).f; return f0 > 0 && isFinite(f0) ? f0 : null; }
    var zm = zoomModelNow(src);
    if (!zm || zm.why) return null;
    zoomCams(zm);
    var gm = {}; zm.keys.forEach(function (k) { gm[k] = src.surfaces[k].T; });
    var p = zoomEstimate(zm, gm);
    return p < 0 ? -1 / p : null;
  }
  function zoomModelNow(src) {
    src = src || cur;
    if (!src || !state.cfgs0 || !state.T0 || state.T0.length !== state.rows.length || src.surfaces.length !== state.rows.length) return null;
    return zoomModel(state.cfgs0, state.T0, src.surfaces, src.opt);
  }
  function syncZoomUI() {
    var w = $('zoomWrap'); if (!w) return;
    var cp = camNow(last);
    if (cp && !cp.why) {
      w.hidden = false;
      $('zoomF').placeholder = fmt(cp.fmin, 1) + '–' + fmt(cp.fmax, 1);
      var tc = '填焦距（mm，按对到无限远时的 EFL），回车或按「变焦」：按' + camSrcTxt(cp.C) + '变焦，对焦组按它的对焦表对到当前物距';
      $('zoomF').title = tc; $('zoomBtn').title = tc; $('zoomBtn').classList.add('cam');
      return;
    }
    $('zoomBtn').classList.remove('cam');
    var zm = zoomModelNow(last), on = !!(zm && !zm.why);
    w.hidden = !on;
    if (!on) return;
    var inp = $('zoomF');
    inp.placeholder = fmt(zm.fmin, 1) + '–' + fmt(zm.fmax, 1);
    var t = '填焦距（mm，按对到无限远时的 EFL），回车或按「变焦」：变焦间隔按文件里 ' + zm.nodes.length + ' 个焦段（' +
      zm.nodes.map(function (n) { return 'Z' + (n.i + 1) + ' ' + fmt(n.f, 2); }).join(' / ') + ' mm）的凸轮插值，再沿对焦群对到当前物距';
    inp.title = t; $('zoomBtn').title = t;
  }
  function vigLerp(a, b, w) {
    var o = {}, L = function (p, q) { return p.map(function (v, i) { return v + w * (q[i] - v); }); };
    ['vuy', 'vly', 'vux', 'vlx'].forEach(function (k) {
      var pa = a[k] || a.vuy, pb = b[k] || b.vuy;
      if (pa && pb && pa.length === pb.length) o[k] = L(pa, pb);
    });
    if (a.f) o.f = a.f.slice();
    return o;
  }
  function nodeName(zm, q) { var n = zm.nodes[q]; return 'Z' + (n.i + 1) + '（' + fmt(n.f, 2) + ' mm）'; }
  /* 「最佳对焦」的变焦分支：按当前焦段插出对焦凸轮。不是变焦镜头、或文件里没有近摄结构时返回 false，走老路 */
  function zoomFocus() {
    var cp = camNow();
    if (cp && !cp.why) return camFocusNow(cp);
    var zm = zoomModelNow();
    if (!zm || zm.why) return false;
    zoomCams(zm);
    if (!zm.fk.length) return false;
    var gm = {}; zm.keys.forEach(function (k) { gm[k] = cur.surfaces[k].T; });
    var p = zoomEstimate(zm, gm), cam = zoomCam(zm, p);
    var r = cam && camSearch(cam);
    if (!r) return false;
    camApply(cam, r.tv);
    var nb = zoomNb(zm, p), atNode = nb.w < 1e-9 || nb.w > 1 - 1e-9;
    PENDMSG.push('最佳对焦（变焦镜头）：' + (atNode ? '当前正好在文件焦段 ' + nodeName(zm, nb.w < 0.5 ? nb.a : nb.b) + '，用它自己的对焦凸轮'
      : '当前焦段约 ' + fmt(-1 / p, 1) + ' mm，在 ' + nodeName(zm, nb.a) + ' 与 ' + nodeName(zm, nb.b) + ' 之间，对焦凸轮按两侧焦段插值') +
      '，移动 ' + cam.surf.map(function (k) { return 'S' + (k + 1); }).join(' / ') + ' 对到 ' + distTxt(r.D) +
      '，轴上 RMS ' + (isFinite(r.r0) ? r.r0.toFixed(2) : '—') + ' → ' + r.rB.toFixed(2) + ' µm，像面不动。' +
      (r.out ? '⚠ 这个物距已经超出文件给出的对焦行程，间隔是外推出来的。' : ''));
    renderLDE();
    return true;
  }
  /* 变焦到焦距 f（对到无限远时的 EFL），再对到当前物距 */
  function zoomTo(fIn) {
    var cp = camNow();
    if (cp && !cp.why) { camZoomTo(cp, fIn); return; }
    var zm = zoomModelNow();
    if (!zm || zm.why) {
      PENDMSG.push('变焦：' + (zm && zm.why ? zm.why : '这颗镜头不是变焦镜头（多重结构里没有两个以上物距无限远的焦段），或插删过面、和文件的结构对不上') + '。');
      schedule(0); return;
    }
    if (!(fIn > 0) || !isFinite(fIn)) { PENDMSG.push('变焦：焦距要填正数（mm），范围 ' + fmt(zm.fmin, 2) + '–' + fmt(zm.fmax, 2) + '。'); schedule(0); return; }
    zoomCams(zm);
    var f = Math.min(zm.fmax, Math.max(zm.fmin, fIn)), clampTxt = '';
    if (Math.abs(f - fIn) > 1e-9)
      clampTxt = '填的 ' + (+fIn.toFixed(3)) + ' mm 超出文件给出的变焦范围 ' + fmt(zm.fmin, 2) + '–' + fmt(zm.fmax, 2) + ' mm，按 ' + fmt(f, 2) + ' mm 算。';
    // 离文件焦段不到 0.05%：就是那个焦段，直接用原始数据（填的是 15.11，文件是 15.1139，不该插出另一套间隔）
    var nodeQ = -1;
    zm.nodes.forEach(function (n, q) { if (Math.abs(f - n.f) <= 5e-4 * n.f) nodeQ = q; });
    var atNode = nodeQ >= 0, p;
    if (atNode) { f = zm.nodes[nodeQ].f; p = zm.x[nodeQ]; }
    else p = zoomSolve(zm, f);
    var nb = zoomNb(zm, p), A = zm.nodes[nb.a], B = zm.nodes[nb.b];
    if (atNode) nb = { a: nodeQ, b: nodeQ, w: 0 }, A = B = zm.nodes[nodeQ];
    // 各焦段 F/# 不同（变光圈变焦）时跟着插值
    var fnoNew = null, cfg = state.cfgs && state.cfgs[state.cfg];
    if (A.fno != null && B.fno != null && Math.abs(A.fno - B.fno) > 1e-9) fnoNew = A.fno + nb.w * (B.fno - A.fno);
    else if (atNode && A.fno != null && Math.abs(A.fno - (+$('fno').value)) > 1e-9 && zm.nodes.some(function (n) { return n.fno !== A.fno; })) fnoNew = A.fno;
    var optZ = Object.assign({}, cur.opt); if (fnoNew != null) optZ.fno = fnoNew;
    var optInf = Object.assign({}, optZ, { objDist: Infinity });
    var D0 = cur.opt.objDist, finD = isFinite(D0) && D0 > 0 && D0 < 1e7;
    /* 焦距校正：zoomSolve 里对焦用的是七条光线的快速判据，最后一步用的是「轴上 RMS 最小」，
       两者差一点对焦群就差一点，EFL 能差 0.005 mm。这里用最后同一判据在无限远上量 EFL，割线修正凸轮参数 */
    var infAt = function (pp) {
      var Zp = zoomGaps(zm, pp), cp = zoomCam(zm, pp), rr = cp && camSearch(cp, withT(cur.surfaces, Zp), optInf), g = Zp;
      if (rr) { g = Object.assign({}, Zp); cp.surf.forEach(function (k, q) { g[k] = rr.tv[q]; }); }
      return { p: pp, Z: Zp, cam: cp, r: rr, efl: Math.abs(OPT.buildSystem(withT(cur.surfaces, g), optInf).efl) };
    };
    var E = null;
    if (!atNode) {
      E = infAt(p);
      var slope = (zoomEfl(zm, p + 1e-6) - zoomEfl(zm, p - 1e-6)) / 2e-6;
      for (var it = 0; it < 5 && E.r && isFinite(slope) && slope !== 0 && Math.abs(E.efl - f) > 2e-6 * f; it++) E = infAt(E.p - (E.efl - f) / slope);
      p = E.p;
    }
    var Z = zoomGaps(zm, p);
    if (atNode) { Z = {}; zm.keys.forEach(function (k) { Z[k] = zm.nodes[nodeQ].gm[k]; }); }
    // 变焦间隔写回（对焦群那几个间隔由下面的对焦覆盖）
    zm.zk.forEach(function (k) {
      state.rows[k].T = fmtT(Z[k]);
      if (cfg && cfg.thi) cfg.thi[k] = +Z[k].toFixed(6);
    });
    var sur1 = withT(cur.surfaces, Z), surF = sur1, focusTxt = '';
    var cam = zoomCam(zm, p), r = null;
    if (atNode && !finD) { if (cam) zm.fk.forEach(function (k) { state.rows[k].T = fmtT(Z[k]); if (cfg && cfg.thi) cfg.thi[k] = +Z[k].toFixed(6); }); }
    else if (cam) r = (!finD && E && E.r) ? E.r : camSearch(cam, sur1, optZ);
    if (r) {
      camApply(cam, r.tv);
      var tvm = {}; cam.surf.forEach(function (k, q) { tvm[k] = r.tv[q]; });
      surF = withT(sur1, tvm);
      focusTxt = '再沿' + (atNode ? '这个焦段自己的' : '两侧焦段插出来的') + '对焦群（' + cam.surf.map(function (k) { return 'S' + (k + 1); }).join(' / ') +
        '）对到 ' + distTxt(r.D) + '，轴上 RMS ' + (isFinite(r.r0) ? r.r0.toFixed(2) : '—') + ' → ' + r.rB.toFixed(2) + ' µm，像面不动。' +
        (r.out ? (finD ? '⚠ 这个物距超出文件给出的对焦行程，对焦间隔是外推的。'
          : '⚠ 为了把插值带来的离焦对回来，对焦群走过了文件对焦行程的无限远端，说明这里插出来的镜组位置偏得不小。') : '');
    }
    if (fnoNew != null) { $('fno').value = +fnoNew.toFixed(4); if (cfg) cfg.fno = +fnoNew.toFixed(4); }
    var fovTxt = zoomField(zm, p);
    // 渐晕跟着焦段走
    var vigTxt = '';
    if (state.vigAuto && state.vigAuto[state.cfg]) {
      var st = readState(), sysN = OPT.buildSystem(surF, optZ), AV = autoVigTable(sysN, optZ, st);
      if (AV) {
        state.vigAuto[state.cfg] = { f: AV.fr, vuy: AV.v.vuy, vly: AV.v.vly, vux: AV.v.vux, vlx: AV.v.vlx, aim: !!st.aim,
          note: '渐晕随变焦按真实通光重算（' + AV.v.nAp + ' 个通光面，' + VIGN + ' 个视场点）。' };
        vigTxt = '渐晕在新焦段上按真实通光重算。';
      } else {
        var rec = curRec(), ta = rec && rec.vigAuto && rec.vigAuto[A.i], tb = rec && rec.vigAuto && rec.vigAuto[B.i];
        if (ta && tb) { var tl = vigLerp(ta, tb, nb.w); tl.aim = ta.aim; state.vigAuto[state.cfg] = tl; vigTxt = '渐晕表按两侧焦段插值（这版通光算不出）。'; }
      }
    } else if (cfg && state.cfgs0[A.i].vig && state.cfgs0[B.i].vig) {
      cfg.vig = vigLerp(state.cfgs0[A.i].vig, state.cfgs0[B.i].vig, nb.w);
      vigTxt = '文件的渐晕系数按两侧焦段插值。';
    }
    vigTxt = fovTxt + vigTxt;
    var eflF = Math.abs(OPT.buildSystem(surF, optZ).efl), fin = finD;
    PENDMSG.push('变焦到 ' + fmt(f, 2) + ' mm：' + clampTxt +
      (atNode ? '正好是文件里的焦段 ' + nodeName(zm, nodeQ) + '，用的是原始数据' + (finD ? '。' : '，无限远不用再对焦。')
        : '在 ' + nodeName(zm, nb.a) + ' 与 ' + nodeName(zm, nb.b) + ' 之间，按 1/f 自然样条插值变焦间隔 ' +
          zm.zk.map(function (k) { return 'S' + (k + 1); }).join(' / ') + '，焦距按对到无限远时的 EFL 精确反解。') +
      focusTxt + (fin ? '对到近处时 EFL = ' + fmt(eflF, 3) + ' mm（对焦呼吸；对到无限远时正好 ' + fmt(f, 2) + '）。' : '') +
      (fnoNew != null ? 'F/# 按两侧焦段插值为 ' + (+fnoNew.toFixed(3)) + '。' : '') + vigTxt +
      (atNode ? '' : B.f / A.f >= 1.5
        // 尼康 Z 24-70 II 只给了 24.7 / 50 / 67.9：30 mm 处边缘 RMS 57 µm，两端焦段只有 14 / 20 µm，多半是凸轮猜偏了
        ? '⚠ 两侧这两个文件焦段相距 ' + (B.f / A.f).toFixed(1) + ' 倍、中间没有别的焦段，凸轮只能靠 ' + zm.nodes.length +
          ' 个点猜，插出来的镜组位置误差会比较大：轴上能对准，离轴画质可能明显偏低，只宜看趋势。'
        : '⚠ 中间焦段的镜组位置是插值估计（文件只给了 ' + zm.nodes.length + ' 个焦段），轴上能对准，离轴画质仅供参考。'));
    if (!r && !(atNode && !finD)) planeFocus(zm.fk.length ? '插不出这个焦段的对焦凸轮' : '文件里没有近摄结构，认不出对焦群', surF);
    renderLDE(); syncVigBtn(); schedule(0);
  }

  /* ================= 变焦凸轮数据（ZoomCam_Test）=================
     镜头记录带 zoomcam（tools/camattach.js 挂的，或在页面上拖入 <tag>_凸轮数据.json）时，变焦和对焦都按它走，
     不再从多重结构里猜：
       · 变焦：各间隔在 ∞ 节点上对 x = −1/f 做自然样条（节点是 CODE V 逐点评价过的真实状态，161 个，间距 0.5°），
         x 用割线修到「本页算的 EFL 正好等于填的焦距」——仍在凸轮曲线上，只是找准参数；
         ∞ 位置直接用节点，不按轴上 RMS 重新对焦（凸轮数据自己写的 refocus_inf = false：它是按 MTF 判据求的）。
       · 对焦：对焦间隔 = 节点样条的 ∞ 位置 + 对焦表的增量 dt。对焦表每个焦段一行，
         行内按 v = 1/D 线性（D = 物面到像面，相机对焦距离的定义；本页「物距」是物面到第 1 面，D = 物距 + 第 1 面到像面），
         行与行之间按 zu = ln(f/fW)/ln(fT/fW) 线性——都照凸轮数据的约定，别按 x 插（70-200 GM II 留一法按 x 插误差 3.47 mm）。
         比表里最近那个物距还近、但没过这个焦段的最近对焦距离：沿最后一段外推，提示；比最近对焦距离还近：夹到最近对焦距离。
       · F/#：凸轮数据的孔径模型是「光阑物理大小固定」，近距时工作 F/# 变大。表里每个点带工作 F/#，
         本页按「新 / 旧」的比例缩放当前 F/#——全开时就是表里的值，收过光圈的按同样比例跟着变。 */
  var CAMKEY = 'lensbench.cam', CAMCACHE = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
  function camPrep(C) {
    var P = CAMCACHE && CAMCACHE.get(C);
    if (P) return P;
    var x = C.nodes.map(function (n) { return n.x; });
    var spl = C.keys.map(function (k, q) { return natSpline(x, C.nodes.map(function (n) { return n.t[q]; })); });
    var fk = C.focus ? C.focus.surf.slice() : [];
    var zk = C.keys.filter(function (k, q) {
      return fk.indexOf(k) < 0 && C.nodes.some(function (n) { return Math.abs(n.t[q] - C.nodes[0].t[q]) > 1e-9; });
    });
    var rows = C.focus ? C.focus.rows.slice().sort(function (a, b) { return a.zu - b.zu; }) : [];
    P = { C: C, x: x, spl: spl, keys: C.keys, fk: fk, zk: zk, rows: rows,
          fmin: C.nodes[0].f, fmax: C.nodes[C.nodes.length - 1].f,
          fW: C.fW || C.nodes[0].f, fT: C.fT || C.nodes[C.nodes.length - 1].f };
    if (CAMCACHE) CAMCACHE.set(C, P);
    return P;
  }
  function camNow(src) {
    var C = state.zoomcam;
    src = src || cur;
    if (!C || !src) return null;
    if (src.surfaces.length !== state.rows.length || Math.max.apply(null, C.keys) >= state.rows.length)
      return { why: '插删过面，凸轮数据里的面号和表格对不上' };
    return camPrep(C);
  }
  function camGaps(P, x) { var g = {}; P.keys.forEach(function (k, q) { g[k] = P.spl[q](x); }); return g; }
  function camClampX(P, x) { return Math.min(P.x[P.x.length - 1], Math.max(P.x[0], x)); }
  function camAngle(P, x) {
    var n = P.x.length, j = 0, N = P.C.nodes;
    if (N[0].a == null) return null;
    if (x >= P.x[n - 1]) return N[n - 1].a; if (x <= P.x[0]) return N[0].a;
    while (j < n - 2 && x > P.x[j + 1]) j++;
    return N[j].a + (x - P.x[j]) / (P.x[j + 1] - P.x[j]) * (N[j + 1].a - N[j].a);
  }
  /* x 使本页算的 EFL（对到无限远）正好等于 f：从 −1/f 出发，df/dx = f² 做两三步牛顿 */
  function camSolveX(P, f, sur, opt) {
    var optInf = Object.assign({}, opt, { objDist: Infinity, defocus: 0 }), x = camClampX(P, -1 / f), e = 0;
    for (var it = 0; it < 4; it++) {
      e = Math.abs(OPT.buildSystem(withT(sur, camGaps(P, x)), optInf).efl);
      if (!isFinite(e) || Math.abs(e - f) < 1e-7 * f) break;
      x = camClampX(P, x - (e - f) / (f * f));
    }
    return x;
  }
  /* 当前表格的变焦间隔落在凸轮的哪一点：只看变焦间隔（对焦间隔两侧在对焦时也会动），最小二乘 */
  function camEstimate(P, gm) {
    var ks = P.zk.length ? P.zk : P.keys, qs = ks.map(function (k) { return P.keys.indexOf(k); });
    var E = function (x) { var s = 0; qs.forEach(function (q, i) { var d = P.spl[q](x) - gm[ks[i]]; s += d * d; }); return s; };
    var lo = P.x[0], hi = P.x[P.x.length - 1], best = lo, bv = Infinity, i, M = 400;
    for (i = 0; i <= M; i++) { var x = lo + (hi - lo) * i / M, e = E(x); if (e < bv) { bv = e; best = x; } }
    var a = Math.max(lo, best - (hi - lo) / M), b = Math.min(hi, best + (hi - lo) / M), g = (Math.sqrt(5) - 1) / 2;
    var x1 = b - g * (b - a), x2 = a + g * (b - a), e1 = E(x1), e2 = E(x2);
    for (i = 0; i < 60; i++) {
      if (e1 < e2) { b = x2; x2 = x1; e2 = e1; x1 = b - g * (b - a); e1 = E(x1); }
      else { a = x1; x1 = x2; e1 = e2; x2 = a + g * (b - a); e2 = E(x2); }
    }
    var xb = e1 < e2 ? x1 : x2;
    return { x: xb, rms: Math.sqrt(E(xb) / qs.length) };
  }
  /* 表格现在的状态在凸轮上对应什么：变焦间隔反推焦距，对焦间隔（减去该焦段的 ∞ 位置）反推对焦距离 D。
     旧的工作 F/# 按这个状态从表里取，F/# 的比例缩放就总和表格一致，不依赖上一次操作记下的东西（刷新、撤销后也对） */
  function camState(P, src) {
    src = src || cur;
    var gm = {}; P.keys.forEach(function (k) { gm[k] = src.surfaces[k].T; });
    var est = camEstimate(P, gm), f = -1 / est.x, Z = camGaps(P, est.x);
    var res = { x: est.x, f: f, rms: est.rms, D: Infinity, frms: 0 };
    if (!P.rows.length) return res;
    var inf0 = camFocusAt(P, f, Infinity), mfd = inf0.mfd || 300;
    var E = function (v) {
      var F = camFocusAt(P, f, v > 0 ? 1 / v : Infinity), s = 0;
      P.fk.forEach(function (k) { var d = Z[k] + F.dt[k] - gm[k]; s += d * d; });
      return s;
    };
    var hi = 1 / mfd, best = 0, bv = E(0), i, M = 200;
    for (i = 1; i <= M; i++) { var v = hi * i / M, e = E(v); if (e < bv) { bv = e; best = v; } }
    var a = Math.max(0, best - hi / M), b = Math.min(hi, best + hi / M), g = (Math.sqrt(5) - 1) / 2;
    var x1 = b - g * (b - a), x2 = a + g * (b - a), e1 = E(x1), e2 = E(x2);
    for (i = 0; i < 50; i++) {
      if (e1 < e2) { b = x2; x2 = x1; e2 = e1; x1 = b - g * (b - a); e1 = E(x1); }
      else { a = x1; x1 = x2; e1 = e2; x2 = a + g * (b - a); e2 = E(x2); }
    }
    var vb = e1 < e2 ? x1 : x2; if (E(0) <= Math.min(e1, e2) + 1e-18) vb = 0;
    res.D = vb > 1e-12 ? 1 / vb : Infinity; res.frms = Math.sqrt(E(vb) / P.fk.length);
    return res;
  }
  function camRowAt(r, v) {                     // 一行对焦表在 v 处：分段线性，超出最近那个点沿最后一段外推
    var V = r.v, n = V.length, j = 0, ex = false;
    if (n === 1) return { dt: r.dt[0].slice(), wf: r.wf[0], ex: false };
    if (v > V[n - 1] * (1 + 1e-7)) { j = n - 2; ex = true; } else { if (v > V[n - 1]) v = V[n - 1]; while (j < n - 2 && v > V[j + 1]) j++; }
    var w = (v - V[j]) / (V[j + 1] - V[j]);
    var wf = (r.wf[j] != null && r.wf[j + 1] != null) ? r.wf[j] + w * (r.wf[j + 1] - r.wf[j]) : null;
    return { dt: r.dt[j].map(function (a, q) { return a + w * (r.dt[j + 1][q] - a); }), wf: wf, ex: ex };
  }
  /* 焦距 f、对焦距离 D（物面到像面）处的对焦增量。返回 { dt{k}, wf, D（夹过之后）, clamp, ex, mfd } */
  function camFocusAt(P, f, D) {
    var R = P.rows; if (!R.length) return null;
    var zu = Math.log(f / P.fW) / Math.log(P.fT / P.fW), a = 0;
    if (zu >= R[R.length - 1].zu) a = R.length - 2; else if (zu > R[0].zu) while (a < R.length - 2 && zu > R[a + 1].zu) a++;
    var b = Math.min(a + 1, R.length - 1), w = R.length < 2 ? 0 : Math.min(1, Math.max(0, (zu - R[a].zu) / (R[b].zu - R[a].zu)));
    var mfd = (R[a].mfd && R[b].mfd) ? R[a].mfd + w * (R[b].mfd - R[a].mfd) : null, clamp = false;
    if (isFinite(D) && D > 0 && mfd && D < mfd * (1 - 1e-9)) { D = mfd; clamp = true; }
    var v = (isFinite(D) && D > 0) ? 1 / D : 0;
    var A = camRowAt(R[a], v), B = camRowAt(R[b], v), dt = {};
    P.fk.forEach(function (k, q) { dt[k] = A.dt[q] + w * (B.dt[q] - A.dt[q]); });
    var wf = (A.wf != null && B.wf != null) ? A.wf + w * (B.wf - A.wf) : null;
    return { dt: dt, wf: wf, D: D, clamp: clamp, ex: A.ex || B.ex, mfd: mfd, zu: zu };
  }
  function camTrack(sur, gm) { var s = 0; sur.forEach(function (q, k) { s += (gm[k] != null ? gm[k] : q.T); }); return s; }
  function camSrcTxt(C) {
    return '凸轮数据 ' + (C.src && C.src.tag || '') + '（' + (C.src && C.src.engine || '') + '，' + C.nodes.length + ' 个 ∞ 节点' +
      (C.focus ? '，对焦表 ' + C.focus.rows.length + ' 个焦段' : '') + '）';
  }
  function camGroupsOf(C, kind) {
    return (C.groups || []).filter(function (g) { return kind === 'focus' ? g.focus && g.focus !== 'none' : g.zoom && g.zoom !== 'fixed'; })
      .map(function (g) { return g.name; }).join(' / ');
  }
  /* 写回：间隔写进表格和当前结构；对焦到 objd（null = 按当前物距）。返回说明文字 */
  function camApplyState(P, x, Z, objdOverride) {
    var cfg = state.cfgs && state.cfgs[state.cfg];
    var put = function (k, v) { state.rows[k].T = fmtT(v); if (cfg && cfg.thi) cfg.thi[k] = +v.toFixed(6); };
    P.keys.forEach(function (k) { put(k, Z[k]); });
    var od = cur.opt.objDist, fin = isFinite(od) && od > 0 && od < 1e7, txt = '', F = null;
    var f = -1 / x;
    if (fin && P.rows.length) {
      var D = od + camTrack(cur.surfaces, Z);
      F = camFocusAt(P, f, D);
      P.fk.forEach(function (k) { put(k, Z[k] + F.dt[k]); });
      txt = '对焦组（' + (camGroupsOf(P.C, 'focus') || P.fk.map(function (k) { return 'S' + (k + 1); }).join(' / ')) + '）按对焦表对到 ' +
        distTxt(od) + '（物面到像面 ' + fmt(F.clamp ? F.D : D, 1) + ' mm），间隔增量 ' +
        P.fk.map(function (k) { return 'S' + (k + 1) + ' ' + (F.dt[k] >= 0 ? '+' : '') + F.dt[k].toFixed(3); }).join('、') + ' mm。' +
        (F.clamp ? '⚠ 比这个焦段的最近对焦距离（物面到像面 ' + fmt(F.mfd, 0) + ' mm）还近，按最近对焦距离算。' : '') +
        (F.ex ? '⚠ 对焦表在这个焦段没解到这么近，' + (F.clamp ? '到最近对焦距离的' : '') + '行程和工作 F/# 是沿最后一段外推的。' : '');
    } else if (P.rows.length) txt = '对焦组在凸轮上的 ∞ 位置（凸轮数据按 MTF 判据求的，不再按轴上 RMS 重新对焦）。';
    return { txt: txt, F: F, fin: fin };
  }
  /* F/# 跟着变焦 / 对焦走。孔径定义是「工作 F/#」时按对焦表的工作 F/# 比例（光阑物理大小固定）；
     对焦表里没有这两个状态的工作 F/#（lens-bench 引擎出的凸轮 ∞ 那一列是空的），或孔径定义是「像方 F/#」时，
     按文件各 ∞ 焦段的 F/# 插值的比例走（zoomFileFno）：FE 28-70 F3.5-5.6 从广角端变到 67.9 mm，原来 F/# 停在 3.59 不动，
     长焦端的光束粗一倍多、波前 PV 六千多个波。恒定光圈的变焦文件各焦段 F/# 相同，不动 */
  function camFno(P, S0, F, fNew) {
    var ap = $('apmode').value;
    if (ap !== 'fno' && ap !== 'fnoinf') return '';
    var fnow = +$('fno').value; if (!(fnow > 0)) return '';
    var o = ap === 'fno' ? camFocusAt(P, S0.f, S0.D) : null, nw = ap === 'fno' ? (F || camFocusAt(P, fNew, Infinity)) : null;
    var nv, how;
    if (o && nw && o.wf != null && nw.wf != null) { nv = fnow * nw.wf / o.wf; how = '光阑物理大小固定，按对焦表的工作 F/# 比例'; }
    else {
      var ff = zoomFileFno();
      if (!ff || !(S0.f > 0) || !(fNew > 0)) return '';
      nv = fnow * ff(fNew) / ff(S0.f); how = '按文件各焦段的 F/# 插值';
    }
    if (!(nv > 0) || Math.abs(nv - fnow) < 5e-4) return '';
    $('fno').value = +nv.toFixed(4);
    var cfg = state.cfgs && state.cfgs[state.cfg]; if (cfg) cfg.fno = +nv.toFixed(4);
    return (ap === 'fno' ? '工作 F/# ' : 'F/# ') + (+fnow.toFixed(3)) + ' → ' + (+nv.toFixed(3)) + '（' + how + '）。';
  }
  function camVig(optZ, surF) {
    if (!(state.vigAuto && state.vigAuto[state.cfg])) return '';
    var st = readState(), AV = autoVigTable(OPT.buildSystem(surF, optZ), optZ, st);
    if (!AV) return '';
    state.vigAuto[state.cfg] = { f: AV.fr, vuy: AV.v.vuy, vly: AV.v.vly, vux: AV.v.vux, vlx: AV.v.vlx, aim: !!st.aim,
      note: '渐晕随变焦按真实通光重算（' + AV.v.nAp + ' 个通光面，' + VIGN + ' 个视场点）。' };
    return '渐晕在新焦段上按真实通光重算。';
  }
  function camZoomTo(P, fIn) {
    if (!(fIn > 0) || !isFinite(fIn)) { PENDMSG.push('变焦：焦距要填正数（mm），范围 ' + fmt(P.fmin, 2) + '–' + fmt(P.fmax, 2) + '。'); schedule(0); return; }
    var f = Math.min(P.fmax, Math.max(P.fmin, fIn)), clampTxt = '';
    if (Math.abs(f - fIn) > 1e-9) clampTxt = '填的 ' + (+fIn.toFixed(3)) + ' mm 超出凸轮范围 ' + fmt(P.fmin, 2) + '–' + fmt(P.fmax, 2) + ' mm，按 ' + fmt(f, 2) + ' mm 算。';
    var S0 = camState(P);
    var x = camSolveX(P, f, cur.surfaces, cur.opt), Z = camGaps(P, x), ang = camAngle(P, x);
    var A = camApplyState(P, x, Z);
    var fnoTxt = camFno(P, S0, A.F, f);
    var optZ = Object.assign({}, cur.opt, { fno: +$('fno').value });
    var gF = {}; P.keys.forEach(function (k) { gF[k] = parseFloat(state.rows[k].T); });
    var zmF = zoomModelNow(), fovTxt = (zmF && !zmF.why) ? zoomField(zmF, x) : '';
    var surF = withT(cur.surfaces, gF), vigTxt = fovTxt + camVig(optZ, surF);
    var eflF = Math.abs(OPT.buildSystem(surF, optZ).efl);
    PENDMSG.push('变焦到 ' + fmt(f, 2) + ' mm（' + camSrcTxt(P.C) + '）：' + clampTxt +
      (ang != null ? '变焦环 ' + fmt(ang, 1) + '°' + (P.C.rot ? ' / ' + P.C.rot + '°' : '') + '，' : '') +
      '变焦组（' + (camGroupsOf(P.C, 'zoom') || P.zk.map(function (k) { return 'S' + (k + 1); }).join(' / ')) + '）按 ∞ 节点样条取位置。' +
      A.txt + (A.fin ? '对到近处时 EFL = ' + fmt(eflF, 3) + ' mm（对焦呼吸；对到无限远时正好 ' + fmt(f, 2) + '）。' : '') + fnoTxt + vigTxt);
    renderLDE(); syncVigBtn(); schedule(0);
  }
  /* 「最佳对焦」：先认出当前在凸轮的哪一点，再按对焦表对到当前物距（不做 RMS 搜索——对焦位置就是镜头的对焦表） */
  function camFocusNow(P) {
    var gm = {}; P.keys.forEach(function (k) { gm[k] = cur.surfaces[k].T; });
    if (!P.rows.length) return false;
    var S0 = camState(P), est = { x: S0.x, rms: S0.rms };
    var x = est.x, Z = camGaps(P, x), cfg = state.cfgs && state.cfgs[state.cfg];
    // 只动对焦间隔：变焦间隔保持表格里的值（用户可能手改过，那份偏差留给用户看）
    var Zf = Object.assign({}, gm); P.fk.forEach(function (k) { Zf[k] = Z[k]; });
    var od = cur.opt.objDist, fin = isFinite(od) && od > 0 && od < 1e7, F = null, txt;
    var put = function (k, v) { state.rows[k].T = fmtT(v); if (cfg && cfg.thi) cfg.thi[k] = +v.toFixed(6); };
    if (fin) {
      F = camFocusAt(P, -1 / x, od + camTrack(cur.surfaces, Zf));
      P.fk.forEach(function (k) { put(k, Z[k] + F.dt[k]); });
      txt = '按对焦表对到 ' + distTxt(od) + '：' + P.fk.map(function (k) { return 'S' + (k + 1) + ' ' + (F.dt[k] >= 0 ? '+' : '') + F.dt[k].toFixed(3); }).join('、') + ' mm（相对 ∞）。' +
        (F.clamp ? '⚠ 比这个焦段的最近对焦距离（物面到像面 ' + fmt(F.mfd, 0) + ' mm）还近，按最近对焦距离算。' : '') +
        (F.ex ? '⚠ 对焦表在这个焦段没解到这么近，' + (F.clamp ? '到最近对焦距离的' : '') + '行程和工作 F/# 是沿最后一段外推的。' : '');
    } else {
      P.fk.forEach(function (k) { put(k, Z[k]); });
      txt = '对到无限远：对焦组回到凸轮上的 ∞ 位置。';
    }
    var fnoTxt = camFno(P, S0, F, -1 / x);
    PENDMSG.push('最佳对焦（' + camSrcTxt(P.C) + '）：当前在凸轮上约 ' + fmt(-1 / x, 2) + ' mm' +
      (camAngle(P, x) != null ? '（变焦环 ' + fmt(camAngle(P, x), 1) + '°）' : '') + '，' + txt + fnoTxt +
      (est.rms > 0.02 ? '⚠ 表格里的变焦间隔和凸轮差 ' + (est.rms * 1000).toFixed(0) + ' µm（均方根），手改过变焦间隔？对焦按最接近的凸轮点算。' : ''));
    renderLDE();
    return true;
  }
  /* 页面上拖入 / 选择 <tag>_凸轮数据.json：对账通过才挂到当前镜头 */
  function camAttach(J, fname) {
    var C;
    try { C = LENSIO.camCompact(J); } catch (err) { showMsgs(['凸轮数据读不了：' + err.message]); return; }
    if (!cur) return;
    if (Math.max.apply(null, C.keys) >= state.rows.length) { showMsgs(['凸轮数据的间隔面号超出当前镜头的面数（' + state.rows.length + ' 面），不是这颗镜头的凸轮。']); return; }
    var P = camPrep(C), sur = cur.surfaces, optInf = Object.assign({}, cur.opt, { objDist: Infinity, defocus: 0 });
    var chk = [], worst = 0;
    var inf = function (c) { var D = c.obj; return D == null || !isFinite(D) || D <= 0 || D >= 1e7; };
    var cfs = (state.cfgs0 && state.cfgs0.length && state.T0 && state.T0.length === sur.length) ? state.cfgs0.filter(inf) : [];
    var one = function (gm, name) {
      var s = withT(sur, gm), f = Math.abs(OPT.buildSystem(s, optInf).efl);
      var dev = function (ff) { var Z = camGaps(P, camClampX(P, -1 / ff)); return Math.max.apply(null, P.keys.map(function (k) { return Math.abs(Z[k] - s[k].T); })); };
      var d = dev(f);
      // 结构标题里写了凸轮上的焦距（f=…mm）就也按它对一次：凸轮按 CODE V 的 EFL 记焦距，玻璃折射率稍有出入时
      // 长焦端 EFL 差万分之几，按本页 EFL 插值会被放大成几十 µm（同 tools/camattach.js）
      var ft = +((String(name || '').match(/f=([\d.]+)\s*mm/) || [])[1]);
      if (ft > 0) d = Math.min(d, dev(ft));
      worst = Math.max(worst, d); chk.push(name + ' ' + fmt(f, 2) + ' mm 差 ' + (d * 1000).toFixed(1) + ' µm');
    };
    if (cfs.length) cfs.forEach(function (c) { var gm = {}; P.keys.forEach(function (k) { gm[k] = c.thi && c.thi[k] != null ? +c.thi[k] : state.T0[k]; }); one(gm, c.title); });
    else { var gm = {}; P.keys.forEach(function (k) { gm[k] = sur[k].T; }); one(gm, '当前表格'); }
    if (worst > 0.02) {
      showMsgs(['凸轮数据 ' + fname + ' 和当前镜头对不上：按各 ∞ 结构自己的焦距在凸轮上取间隔，最大差 ' + (worst * 1000).toFixed(0) +
        ' µm（门槛 20 µm）——凸轮是按另一份处方算的，没有挂。逐个：' + chk.join('；') + '。']); return;
    }
    state.zoomcam = C; state.camUser = true;
    try { sessionStorage.setItem(CAMKEY, JSON.stringify({ lens: camLensKey(), tag: C.src.tag, C: C })); } catch (e) { }
    PENDMSG.push('已挂上 ' + camSrcTxt(C) + '，来自 ' + fname + '：和当前镜头的 ∞ 结构逐个对账，最大差 ' + (worst * 1000).toFixed(1) +
      ' µm（' + chk.join('；') + '）。LDM 顶部「焦距 mm」按这份凸轮变焦，「最佳对焦」按它的对焦表。' +
      (C.warnings.length ? '凸轮数据自带的提示：' + C.warnings.join('；') + '。' : '') +
      (C.check && C.check.length ? '本页检查：' + C.check.join('；') + '。' : ''));
    schedule(0);
  }
  function camLensKey() { return state.libId ? 'lib:' + state.libId : (state.imp && IMPREC ? 'imp:' + libSig(IMPREC) : 'tx'); }
  $('zoomBtn').addEventListener('click', function () {
    if (!cur) return;
    var btn = this, label = btn.textContent, f = parseFloat($('zoomF').value);
    btn.textContent = '计算中…'; btn.disabled = true;
    setTimeout(function () {
      try { zoomTo(f); }
      finally { btn.textContent = label; btn.disabled = false; }
    }, 30);
  });
  $('zoomF').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('zoomBtn').click(); } });
  $('focusBtn').addEventListener('click', function () {
    if (!cur) return;
    var btn = this, label = btn.textContent;
    btn.textContent = '搜索中…'; btn.disabled = true;
    setTimeout(function () {
      try {
        // 变焦镜头：从表里的变焦间隔反推当前焦段，用相邻两个焦段的对焦凸轮插出这个焦段的；正好在文件焦段上时就是那一条
        var done = zoomFocus();
        if (!done) {
          // 插删过面，下标对不上文件原样的结构，凸轮不可用
          var cam = (state.T0 && state.T0.length === state.rows.length && cur.surfaces.length === state.rows.length)
            ? focusCam(state.cfgs0, state.T0, state.cfg) : null;
          done = cam && !cam.why && camFocus(cam);
          if (!done) planeFocus(cam && cam.why ? cam.why : (state.cfgs0 && state.cfgs0.length > 1 ? '插删过面，和文件的结构对不上' : null));
        }
      } finally {
        btn.textContent = label; btn.disabled = false;
        schedule(0);
      }
    }, 30);
  });

  /* ---------- 一键渐晕 —— CODE V 的 SET VIGNETTING ----------
     用真实通光（CIR / 固定 DIAM / FLAP）把四条边缘参考光线推到「刚好通过」，
     反算出本结构的 VUY / VLY / VUX / VLX，覆盖文件自带的那一份。
     取 21 个视场点（0…最大视场，每 5% 一个）：线性插值误差 < 1% 瞳宽，
     而常用的 3 / 6 / 11 / 21 个视场采样点正好落在网格上，根本不用插值。 */
  var VIGN = 21;
  /* 按真实通光算一张渐晕表（CODE V SET VIGNETTING）：21 个视场点，存视场占比。算不出（没有写死的通光）返回 null */
  function autoVigTable(sys, opt, st) {
    var lam = opt.lambdas[opt.primary].nm / 1000, fr = [], ths = [];
    for (var i = 0; i < VIGN; i++) {
      var f = i / (VIGN - 1); fr.push(f);
      ths.push(st.fmode === 'height' ? OPT.angleForHeight(sys, st.fov * f, lam) : st.fov * f);
    }
    var v = OPT.setVig(sys, Object.assign({}, opt, { vigFields: ths, sdAp: state.sdAp }));
    return v ? { v: v, fr: fr } : null;
  }
  function syncVigBtn() {
    var on = !!(state.vigAuto && state.vigAuto[state.cfg]), b = $('vigBtn');
    if (!b || b.disabled) return;
    b.textContent = on ? '渐晕：按通光' : '一键渐晕';
    b.classList.toggle('on', on);
    b.title = on
      ? '本结构的渐晕系数是按镜片真实通光重算的（CODE V 的 SET VIGNETTING）。点一下换回文件自带的那份。'
      : '按镜片的真实通光重算本结构的渐晕系数（CODE V 的 SET VIGNETTING）';
  }
  $('vigBtn').addEventListener('click', function () {
    if (!cur) return;
    if (state.vigAuto && state.vigAuto[state.cfg]) {          // 已经是按通光的 → 换回文件值
      delete state.vigAuto[state.cfg];
      if (!Object.keys(state.vigAuto).length) state.vigAuto = null;
      PENDMSG.push('本结构的渐晕已换回文件自带的系数。文件的系数常常比它自己的通光松，'
        + '光路图上会看到光线穿出镜片——再按一次「一键渐晕」就按通光重算回来。');
      syncVigBtn(); schedule(0); return;
    }
    var btn = this, label = btn.textContent;
    btn.textContent = '计算中…'; btn.disabled = true;
    setTimeout(function () {
      try {
        var st = readState(), AV = autoVigTable(cur.sys, cur.opt, st), v = AV && AV.v, fr = AV && AV.fr, i;
        if (!v) {
          PENDMSG.push('一键渐晕没算：这颗镜头没有任何写死的通光（CODE V 的 CIR、Zemax 的固定 DIAM / 浮动通光 FLAP），'
            + '没有孔径就无从判断谁挡住了谁。可以在「半孔径」列直接填上镜片的通光半径，再按一次。');
          schedule(0); return;
        }
        var sdOf = function (k) {
          var s2 = cur.sys.surfaces[k];
          return (s2 && s2.sd) || (state.sdAp && state.sdAp[k]) || 0;
        };
        var cnt = {}, nl = 0;
        var lsrc = (v.lims && v.lims.length) ? v.lims : v.lim;
        for (i = 0; i < lsrc.length; i++) if (lsrc[i] >= 0) { cnt[lsrc[i]] = (cnt[lsrc[i]] || 0) + 1; nl++; }
        var limTxt = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; }).slice(0, 3)
          .map(function (k) { return 'S' + (+k + 1) + '(半口径 ' + (+sdOf(+k).toFixed(3)) + " mm" + '，' + cnt[k] + ' 个视场)'; }).join('、');
        var wid = function (u, l) { return (2 - u - l) / 2; };          // 子午瞳宽占满瞳的比例
        var note = '渐晕已按真实通光重算（CODE V 的 SET VIGNETTING）：' + v.nAp + ' 个通光面参与判断，'
          + '光阑面 S' + (cur.opt.stopIdx + 1) + ' 不参与（归一化瞳坐标 ±1 就是它的边缘，它不会渐晕自己）；'
          + '取 ' + VIGN + ' 个视场点。'
          + (limTxt ? '主要限制面：' + limTxt + '。' : '全视场都没被挡，渐晕系数全为 0。');
        var cv = (state.cfgs && state.cfgs[state.cfg] && state.cfgs[state.cfg].vig) || null;
        if (cv && cv.vuy && cv.vuy.length) {
          var n2 = cv.vuy.length - 1, vlyF = (cv.vly || cv.vuy)[n2];
          note += '最大视场的子午瞳宽 ' + (wid(cv.vuy[n2], vlyF) * 100).toFixed(1) + '% → '
            + (wid(v.vuy[VIGN - 1], v.vly[VIGN - 1]) * 100).toFixed(1) + '%。';
        }
        if (v.dark) note += '有 ' + v.dark + ' 个视场整条子午轴都被挡住（全渐晕）。';
        note += 'Ctrl+Z 可退回文件自带的系数。';
        state.vigAuto = state.vigAuto || {};
        state.vigAuto[state.cfg] = { f: fr, vuy: v.vuy, vly: v.vly, vux: v.vux, vlx: v.vlx, note: note, aim: !!st.aim };
        schedule(0);
      } finally { btn.textContent = label; btn.disabled = false; syncVigBtn(); }
    }, 30);
  });

  $('fanscale').addEventListener('change', function () { if (last) renderFan(); });

  $('cfg').addEventListener('change', function () {
    applyCfg(+this.value); renderLDE(); schedule(0);
  });

  $('undoBtn').addEventListener('click', histUndo);
  $('redoBtn').addEventListener('click', histRedo);
  $('resetBtn').addEventListener('click', histReset);
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    var t = e.target, tag = t && t.tagName;
    // 焦点在输入框里时让浏览器自己撤销文本，不抢
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    var k = (e.key || '').toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); histUndo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); histRedo(); }
  });

  /* ---- 关于：二级页 ----
     镜头数按目录实时统计，内置对照（kind = builtin）不算镜头。 */
  function aboutStats() {
    var by = {}, order = [], pat = 0, rev = 0, tot = 0;
    LENSDB.index.forEach(function (e) {
      if (e.kind === 'builtin') return;
      var b = brandOf(e);
      if (!by[b]) { by[b] = { n: 0, pat: 0, rev: 0 }; order.push(b); }
      by[b].n++; tot++;
      if (e.origin === '专利' || e.origin === '原型') { by[b].pat++; pat++; }   // 原型（未量产的专利实施例）算进专利
      else if (e.origin === '逆向') { by[b].rev++; rev++; }
    });
    $('abTotal').textContent = tot;
    $('abPat').textContent = pat;
    $('abRev').textContent = rev;
    $('abBrands').textContent = order.filter(function (b) { return b !== OTHERB; }).length;
    var max = 1;
    order.forEach(function (b) { if (by[b].n > max) max = by[b].n; });
    $('abBrandList').innerHTML = order.map(function (b) {
      var c = by[b], oth = c.n - c.pat - c.rev;
      return '<div class="ab-row"><span class="ab-bn">' + esc(b) + '</span>' +
        '<span class="ab-bar" style="width:' + (100 * c.n / max).toFixed(1) + '%">' +
        (c.pat ? '<i class="pat" style="flex:' + c.pat + '"></i>' : '') +
        (c.rev ? '<i class="rev" style="flex:' + c.rev + '"></i>' : '') +
        (oth ? '<i style="flex:' + oth + '"></i>' : '') +
        '</span><b class="ab-bc">' + c.n + '</b></div>';
    }).join('');
    var ul = document.querySelector('#aboutSheet .ab-linklist');
    if (ul && !ul.querySelector('li')) ul.innerHTML = '<li class="ab-empty">暂无</li>';
  }
  function aboutOpen(on) {
    var sh = $('aboutSheet');
    if (on) aboutStats();
    sh.hidden = !on;
    document.body.style.overflow = on ? 'hidden' : '';
    if (on) sh.scrollTop = 0;
  }
  $('aboutBtn').addEventListener('click', function () { aboutOpen(true); });
  $('aboutBack').addEventListener('click', function () { aboutOpen(false); });
  /* ---- 工具箱：二级页，只放到作者其它工具（GitHub Pages）的链接，内容写在 body.html ---- */
  function toolOpen(on) {
    var sh = $('toolSheet');
    sh.hidden = !on;
    document.body.style.overflow = on ? 'hidden' : '';
    if (on) sh.scrollTop = 0;
  }
  $('toolBtn').addEventListener('click', function () { toolOpen(true); });
  $('toolBack').addEventListener('click', function () { toolOpen(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!$('aboutSheet').hidden) { e.preventDefault(); aboutOpen(false); }
    else if (!$('toolSheet').hidden) { e.preventDefault(); toolOpen(false); }
    else if (!$('cmpSheet').hidden) { e.preventDefault(); cmpOpen(false); }
    else if ($('shotSheet') && !$('shotSheet').hidden) { e.preventDefault(); if (window.SHOT_UI && SHOT_UI.close) SHOT_UI.close(); }
  });

  /* ================= Spot · 虚化光斑 =================
     只在按下「生成」时算——一次上百万条光线，不能跟着每次编辑自动跑。
     计算放在 Web Worker：把 glassdb + optics 的源码原样取出来塞进一个 Blob worker
     （单文件版从内联 <script> 取文本，静态站用 fetch 读文件），主线程只管色调映射和写字。
     Worker 逐格追迹、逐格铺成辐照度图发回来，进度条按步数走，格子算完一格画一格。 */
  var SPOT = { worker: null, prep: null, meta: null, t0: 0, seq: 0, hasImg: false, busy:false, backend:null, workerGeneration:0, loading:null };
  function spotWorkerMain() {
    var gpuPromise = null, gpuReady = false, compiling;
    var cache = SPOTCACHE.create(OPT);
    function gpuBackend() {
      if (!gpuPromise) {
        var started;
        compiling = new Promise(resolve => { started = resolve; });
        gpuPromise = SPOTGPU.create(OPT, started).then(function (backend) {
          gpuReady = true;
          return backend;
        }).catch(function (error) {
          started();
          gpuPromise = null; gpuReady = false;
          throw error;
        });
      }
      return gpuPromise;
    }
    /* JavaScript 多线程：本 Worker 只做调度，追迹分给 n 个子 Worker（源码 = glassdb + optics + spotSubMain）。
       子线程跨次复用，源码或线程数变了才重建；出错就整组丢掉，下次重建，免得旧任务的结果串进新一次。 */
    var POOL = null;
    function cpuPool(src, n) {
      if (POOL && POOL.src === src && POOL.n === n) return POOL;
      cpuPoolDrop();
      var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), ws = [];
      try { for (var i = 0; i < n; i++) ws.push(new Worker(url)); } finally { URL.revokeObjectURL(url); }
      return (POOL = { src: src, n: n, ws: ws });
    }
    function cpuPoolDrop() {
      if (POOL) POOL.ws.forEach(function (w) { w.terminate(); });
      POOL = null;
    }
    // 任务按行、视场、波长的顺序排队，谁空了谁领下一格；回来的结果带 run 号，不是这一次的就丢掉
    function cpuTrace(pool, job, tasks, onResult) {
      return new Promise(function (resolve, reject) {
        var next = 0, left = tasks.length, failed = false;
        if (!left) { resolve(); return; }
        function feed(w) {
          if (next >= tasks.length) return;
          var t = tasks[next++];
          w.postMessage(Object.assign({ di: t[0], fi: t[1], li: t[2] }, job));
        }
        pool.ws.forEach(function (w) {
          w.onmessage = function (e) {
            var r = e.data;
            if (failed || r.run !== job.run) return;
            if (r.error) { failed = true; reject(new Error('CPU 子线程：' + r.error)); return; }
            onResult(r);
            if (--left === 0) resolve(); else feed(w);
          };
          w.onerror = function (ev) {
            if (ev.preventDefault) ev.preventDefault();
            if (!failed) { failed = true; reject(new Error('CPU 子线程出错：' + (ev.message || ev))); }
          };
          feed(w);
        });
      });
    }
    async function run(e) {
      var m = e.data;
      function send(data,transfer){data.seq=m.runSeq;self.postMessage(data,transfer);}
      if (m.cmd === 'warmup') {
        try {
          await gpuBackend();
          self.postMessage({type:'warmup-ready'});
        } catch (error) {
          self.postMessage({type:'warmup-error',message:error.message});
        }
        return;
      }
      if (m.cmd !== 'run') return;
      if (!['js','gpu'].includes(m.backend)) throw new Error('未知 Spot 计算引擎');
      var gpu = m.backend === 'gpu', engine = 'JavaScript', fallback = m.fallback || '';
      var p = OPT.parsePrescription(m.tx), sys = OPT.buildSystem(p.surfaces, m.opt);
      if (m.vig) sys.vig = m.vig;
      if (gpu && (sys.surfaces.some(s => s.doe || s.aspo?.length) || m.fields.some(th => Math.abs(th) >= 80))) {
        gpu = false; fallback = '特殊面或大角度视场';
      }
      // Start driver compilation before the independent f64 optical preparation.
      var ready = gpu && gpuBackend().catch(error => ({error}));
      // Slow driver startup must not stall the whole run. Keep the compilation
      // alive for the next click even if this run takes the f64 path.
      var timeout, deadline;
      if (gpu && !gpuReady) deadline = new Promise(resolve => {
        timeout = setTimeout(() => resolve(null), 2500);
      });
      if (gpu && !gpuReady) {
        send({type:'phase',phase:'初始化 WebGPU…'});
        // Yield for requestAdapter/requestDevice. Once compilation starts,
        // the driver can work in parallel with the synchronous f64 search.
        await Promise.race([compiling, deadline]);
      }
      send({type:'phase',phase:'双精度准备物距、瞄准表与主光线…'});
      var prepared = cache.prepare(sys, m);
      var o = prepared.settings, ctx = prepared.ctx, dd = prepared.dd, depths = prepared.rows;
      if (gpu && ctx.depths.some(row => row.s.zObj != null && row.s.zEP <= row.s.zObj)) {
        gpu = false; fallback = '物面位于入瞳之后';
      }
      var nD = depths.length, nF = m.fields.length, nL = ctx.lam.length;
      var total = nD * nF * (nL + 1), step = 0;
      function prep() {
        send({ type: 'prep', dd: dd, depths: depths, vigMode: ctx.vigMode, nAp: ctx.nAp, nSur: ctx.nSur,
               lambdas: ctx.lambdas, R: ctx.R, total: gpu ? nD * nF : total, engine: engine, fallback: fallback });
      }
      if (gpu) {
        var backend;
        try {
          if (!gpuReady) send({type:'phase',phase:'等待 GPU 着色器编译…'});
          backend = deadline ? await Promise.race([ready, deadline]) : await ready;
          clearTimeout(timeout);
          if (!backend) throw Error('GPU 初始化较慢，本次使用 CPU');
          if (backend.error) throw backend.error;
          engine = 'WebGPU · FP32 追迹 / FP64 复核';
          prep();
          for (var di = 0; di < nD; di++) {
            var result = await backend.renderRow(ctx, di, m);
            result.bitmaps.forEach(function (bitmap, fi) {
              var st = result.stats[fi];
              send({type:'panel', di:di, fi:fi, buf:bitmap, stats:st, half:st.half,
                    step:++step, total:nD*nF, rays:ctx.nRays}, [bitmap]);
            });
          }
          send({type:'done', rays:ctx.nRays, engine:engine, refined:ctx.refined});
          return;
        } catch (error) {
          if (backend && backend.dispose && error.name !== 'SpotPrecisionError') {
            backend.dispose();
            gpuPromise = null; gpuReady = false;
          }
          gpu = false;
          fallback = error.message || String(error); ctx.nRays = 0; step = 0;
          engine = 'JavaScript';
        }
      }
      clearTimeout(timeout);
      prep();
      // 一行（同一物距）的格子全部追完 → 统计 → 定比例尺 → 铺图。多线程时各行完成的先后不定，按行各自收尾。
      var finishRow = function (di) {
        var stats = [];
        for (var fi = 0; fi < nF; fi++) stats.push(OPT.spotStats(ctx, di, fi));
        // 比例尺：离焦行整行共用（按该行最大光斑，格子之间大小可比）；
        // 对焦行每格自己的——像差光斑大小差好几倍，共用的话轴上那格就是一个点
        var rowHalf = 0;
        for (fi = 0; fi < nF; fi++) rowHalf = Math.max(rowHalf, stats[fi].diam / 2000);
        for (fi = 0; fi < nF; fi++) {
          var half = Math.max((depths[di].role === 'focus' ? stats[fi].diam / 2000 : rowHalf) * 1.12, 0.004);
          var buf = OPT.spotRaster(ctx, di, fi, half, m.px, m.colors, m.weights);
          send({ type: 'panel', di: di, fi: fi, half: half, stats: stats[fi], buf: buf,
                             step: ++step, total: total, rays: ctx.nRays }, [buf.buffer]);
          ctx.depths[di].fields[fi].grids = [];              // 铺完就释放
        }
      };
      var pool = m.threads > 1 && m.subSrc && typeof Worker !== 'undefined' ? cpuPool(m.subSrc, m.threads) : null;
      if (pool) {
        // 每格（物距 × 视场 × 波长）的随机种子只跟格子编号有关，分给哪个线程、谁先算完都不影响结果——和单线程逐位相同
        engine = 'JavaScript ×' + pool.n + ' 线程';
        var tasks = [], left = [];
        for (var di = 0; di < nD; di++) { left.push(nF * nL); for (var fi = 0; fi < nF; fi++) for (var li = 0; li < nL; li++) tasks.push([di, fi, li]); }
        try {
          await cpuTrace(pool, { run: m.runSeq, tx: m.tx, opt: m.opt, vig: m.vig || null, o: o }, tasks, function (r) {
            ctx.depths[r.di].fields[r.fi].grids[r.li] = { xs: r.xs, ys: r.ys, n: r.n, nIn: r.nIn };
            ctx.nRays += r.rays;
            send({ type: 'progress', step: ++step, total: total, rays: ctx.nRays });
            if (--left[r.di] === 0) finishRow(r.di);
          });
        } catch (error) { cpuPoolDrop(); throw error; }
      } else {
        for (var di = 0; di < nD; di++) {
          for (var fi = 0; fi < nF; fi++) for (var li = 0; li < nL; li++) {
            OPT.spotTrace(ctx, di, fi, li);
            send({ type: 'progress', step: ++step, total: total, rays: ctx.nRays });
          }
          finishRow(di);
        }
      }
      send({ type:'done', rays:ctx.nRays, engine:engine, fallback:fallback });
    }
    self.onmessage = function (e) {
      run(e).catch(function (err) { self.postMessage({ type: 'error', message: err.message,seq:e.data.runSeq }); });
    };
  }
  /* JavaScript 多线程的子 Worker：同一次计算（run 号相同）只建一次光学系统和瞄准表（约 30 ms），
     之后每条消息追一格（物距 × 视场 × 波长），把落点原样传回。spotPrepare / spotTrace 都是输入的纯函数，
     各线程建出来的东西和调度线程里的一模一样。 */
  function spotSubMain() {
    var cur = null;
    self.onmessage = function (e) {
      var m = e.data;
      try {
        if (!cur || cur.run !== m.run) {
          var p = OPT.parsePrescription(m.tx), sys = OPT.buildSystem(p.surfaces, m.opt);
          if (m.vig) sys.vig = m.vig;
          cur = { run: m.run, ctx: OPT.spotPrepare(sys, m.o) };
        }
        var ctx = cur.ctx, r0 = ctx.nRays, g = OPT.spotTrace(ctx, m.di, m.fi, m.li);
        ctx.depths[m.di].fields[m.fi].grids[m.li] = null;
        var xs = g.xs.slice(), ys = g.ys.slice();          // subarray 背后是整块缓冲，拷成刚好大小再转交
        self.postMessage({ run: m.run, di: m.di, fi: m.fi, li: m.li, xs: xs, ys: ys, n: g.n, nIn: g.nIn, rays: ctx.nRays - r0 },
                         [xs.buffer, ys.buffer]);
      } catch (err) { self.postMessage({ run: m.run, error: err.message }); }
    };
  }
  // 留一个线程给页面本身
  var SPOT_THREADS = Math.max(1, Math.min(15, (navigator.hardwareConcurrency || 4) - 1));
  /* 一段 <script id="src-…"> 的源码文本（Spot 和 MTF 的 Worker 共用，取过一次就缓存；取失败下次重取） */
  var SRCTXT = {};
  function srcText(k) {
    if (SRCTXT[k]) return SRCTXT[k];
    var el = document.getElementById('src-' + k), src = el && el.getAttribute('src');
    var p = !el ? Promise.reject(new Error('页面里没有 src-' + k + ' 脚本（构建产物太旧）'))
      : !src ? Promise.resolve(el.textContent)
      : fetch(new URL(src, location.href).href).then(function (r) {
          if (!r.ok) throw new Error(src + ' ' + r.status);
          return r.text();
        });
    SRCTXT[k] = p;
    p.catch(function () { if (SRCTXT[k] === p) delete SRCTXT[k]; });
    return p;
  }
  /* Worker 的源码：单文件版直接取内联 <script> 的文本；静态站用 fetch 把 js/ 里的文件读成文本。
     不用 importScripts —— 它对 MIME 类型是严格的，Python 的 http.server 在 Windows 上把 .js
     当 text/plain 发，Worker 就起不来（主页面的 <script src> 宽松，所以页面本身没事）。
     读成文本再塞进 Blob，两种产物走同一条路，跟服务器怎么标 MIME 无关。取过一次就缓存。 */
  var SPOTSRC = {};
  function spotSource(backend) {
    if (SPOTSRC[backend]) return SPOTSRC[backend];
    var scripts = ['glassdb', 'optics', 'spot-cache'];
    if (backend === 'gpu') scripts.push('spot-gpu-display','spot-display-shader','spot-gpu-post','spot-gpu-tasks','spot-webgpu', 'spot-webgpu-shader');
    SPOTSRC[backend] = Promise.all(scripts.map(srcText)).then(function (parts) {
      // 子线程只要 glassdb + optics（scripts 的头两个）
      SPOT.subSrc = parts[0] + '\n' + parts[1] + '\n(' + spotSubMain.toString() + ')();';
      parts.push('(' + spotWorkerMain.toString() + ')();');
      return parts.join('\n');
    });
    SPOTSRC[backend].catch(function () { delete SPOTSRC[backend]; });
    return SPOTSRC[backend];
  }
  function spotFields(n) {
    var st = cur.st, lam = cur.opt.lambdas[cur.opt.primary].nm / 1000, out = [];
    for (var i = 0; i < n; i++) {
      var f = i / (n - 1);
      out.push(st.fmode === 'height' ? OPT.angleForHeight(cur.sys, st.fov * f, lam) : st.fov * f);
    }
    return out;
  }
  function spotStop(keepBadge) {
    SPOT.seq++; // Cancel a run still waiting for Worker source / GPU initialization.
    SPOT.workerGeneration++; SPOT.loading=null;
    if (SPOT.worker) { SPOT.worker.terminate(); SPOT.worker = null; }
    SPOT.busy=false;SPOT.backend=null;
    if ($('spotBackend').dataset.gpuStatus !== 'error') spotGpuStatus('');   // GPU Worker 没了，着色器下次要重编
    $('spotBtn').disabled = false; $('spotStop').disabled = true; $('spotProg').hidden = true;
    if (!keepBadge) $('spotBadge').textContent = SPOT.hasImg ? '已停止 · 有格子没算完' : '已停止';
  }
  /* compute 画完一次时调：这次的系统不是 Spot 用的那份，就标过期（Spot 读的是 cur，可能比屏幕上的 last 新；
     还在算的先记下，算完再标） */
  function spotStale() {
    var same = SPOT.src && last && last.sys === SPOT.src;
    if (SPOT.busy) { if (!same) SPOT.stale = true; return; }
    if (SPOT.hasImg && !same) $('spotBadge').textContent = '已过期 · 镜头参数已改';
  }
  function spotProgress(step, total, rays) {
    var dt = (performance.now() - SPOT.t0) / 1000, pct = total ? 100 * step / total : 0;
    $('spotProg').hidden = false;
    $('spotProgBar').style.width = pct.toFixed(1) + '%';
    $('spotProgTxt').textContent = Math.round(pct) + '% · 已追迹 ' + rays.toLocaleString('en-US') + ' 条 · ' + dt.toFixed(1) + ' s';
  }
  // The GPU Worker includes OPT, so CPU runs can keep its compiled backend alive.
  function spotWorkerSupports(sourceBackend, backend) {
    return sourceBackend === backend || sourceBackend === 'gpu';
  }
  function spotRun() {
    if (!cur) return;
    var backendKey=$('spotBackend').value;
    if(SPOT.busy || (SPOT.worker&&!spotWorkerSupports(SPOT.backend,backendKey)) || (SPOT.loading&&!spotWorkerSupports(SPOT.loading.backend,backendKey)))spotStop(true);
    var st = cur.st, nF = +$('spotNF').value, R = +$('spotN').value, px = +$('spotPx').value;
    var um = parseFloat($('spotUm').value); if (!(um > 0)) um = 400;
    var lamIdx = $('spotWl').value === 'pri' ? [cur.opt.primary]
      : cur.opt.lambdas.map(function (_, i) { return i; });
    SPOT.meta = { fields: spotFields(nF), lamIdx: lamIdx, px: px, um: um, R: R,
                  colors: lamIdx.map(function (i) { return hex2rgb(st.wl[i].c || '#ffffff').map(function (v) { return v / 255; }); }),
                  weights: lamIdx.map(function (i) { return cur.opt.lambdas[i].w > 0 ? cur.opt.lambdas[i].w : 1; }) };
    SPOT.prep = null; SPOT.hasImg = false; SPOT.t0 = performance.now();
    SPOT.busy=true; SPOT.src = cur.sys;
    SPOT.stale = SCHED;                                   // 镜头刚改、重算还没开始：这一张用的是改之前的系统
    $('spotBadge').textContent = SPOT.worker?'准备计算…':'加载计算模块…'; $('spotBtn').disabled = true; $('spotStop').disabled = false;
    $('spotLegend').innerHTML = '';
    $('spotProg').hidden = false; $('spotProgBar').style.width = '0%'; $('spotProgTxt').textContent = $('spotBadge').textContent;
    var run = ++SPOT.seq;
    var msg = { cmd: 'run', backend: $('spotBackend').value, tx: st.tx, opt: cur.opt, vig: cur.sys.vig || null, targetUm: um, fields: SPOT.meta.fields,
                runSeq:run,lamIdx: lamIdx, R: R, px: px, colors: SPOT.meta.colors, weights: SPOT.meta.weights, threads: SPOT_THREADS };
    // 子线程源码在取 Worker 源码时才备好，发送时再挂上
    if(SPOT.worker){msg.subSrc=SPOT.subSrc;SPOT.worker.postMessage(msg);return;}
    spotEnsureWorker(msg.backend).catch(function (error) {
      if (run !== SPOT.seq || msg.backend !== 'gpu') throw error;
      msg.backend = 'js'; msg.fallback = error.message;
      return spotEnsureWorker('js');
    }).then(function (w) {
      if (run !== SPOT.seq) return;
      msg.subSrc = SPOT.subSrc;
      w.postMessage(msg);
    }).catch(function (err) {
      if (run !== SPOT.seq) return;
      $('spotBadge').textContent = '无法启动 Worker：' + err.message; spotStop(true);
    });
  }
  function spotEnsureWorker(backend) {
    if (SPOT.worker && spotWorkerSupports(SPOT.backend, backend)) return Promise.resolve(SPOT.worker);
    if (SPOT.loading && spotWorkerSupports(SPOT.loading.backend, backend)) return SPOT.loading.promise;
    if (SPOT.worker || SPOT.loading) spotStop(true);
    var generation = SPOT.workerGeneration;
    var promise = spotSource(backend).then(function (src) {
      if (generation !== SPOT.workerGeneration) throw new Error('计算已取消');
      var workerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      var w;
      try { w = new Worker(workerUrl); } finally { URL.revokeObjectURL(workerUrl); }
      w.onerror = function (ev) {
        if (SPOT.worker !== w) return;
        if (SPOT.busy) $('spotBadge').textContent = '计算出错：' + (ev.message || ev);
        else spotGpuStatus('error', ev.message || String(ev));
        spotStop(true);
      };
      w.onmessage = function (e) { if (SPOT.worker === w) spotOnMsg(e); };
      SPOT.worker=w; SPOT.backend=backend; SPOT.loading=null;
      return w;
    }).catch(function (error) {
      if (generation === SPOT.workerGeneration) SPOT.loading=null;
      throw error;
    });
    SPOT.loading={backend:backend,promise:promise};
    return promise;
  }
  // 仅在选择 WebGPU 时预热，加载较慢时改用 CPU 完成本次计算。
  function spotGpuStatus(s, msg) {
    var sel = $('spotBackend'), o = sel.querySelector('option[value="gpu"]');
    if (!o || o.disabled) return;
    sel.dataset.gpuStatus = s;
    o.textContent = s === 'compiling' ? 'WebGPU（着色器编译中…）' : s === 'error' ? 'WebGPU（出错，悬停看原因）' : 'WebGPU（混合精度）';
    sel.title = s === 'error' && msg ? msg : 'GPU FP32 追迹；CPU FP64 搜索物距、抽检和统计复核。逐条双精度请选择 JavaScript。';
  }
  function spotWarmup() {
    if ($('spotBackend').value !== 'gpu' || SPOT.busy) return;
    var pending = spotEnsureWorker('gpu'), generation = SPOT.workerGeneration;
    if ($('spotBackend').dataset.gpuStatus !== 'ready') spotGpuStatus('compiling');
    pending.then(function (w) {
      if (SPOT.worker === w) w.postMessage({cmd:'warmup'});
    }).catch(function (error) {
      if (generation !== SPOT.workerGeneration || SPOT.busy || $('spotBackend').value !== 'gpu') return;
      spotGpuStatus('error', error.message);
    });
  }
  (function () {
    var sel = $('spotBackend'), o = sel.querySelector('option[value="gpu"]');
    sel.querySelector('option[value="js"]').textContent = 'JavaScript（双精度 · ' + (SPOT_THREADS > 1 ? SPOT_THREADS + ' 线程' : '单线程') + '）';
    if (!navigator.gpu) {
      o.disabled = true; o.textContent = 'WebGPU（此浏览器不支持）';
      if (sel.value === 'gpu') sel.value = 'js';
      return;
    }
    sel.addEventListener('change', spotWarmup);
  })();
  function spotOnMsg(e) {
    var m = e.data;
    if (m.type === 'warmup-ready' || m.type === 'warmup-error') {
      spotGpuStatus(m.type === 'warmup-ready' ? 'ready' : 'error', m.message);
      return;
    }
    if(m.seq!==undefined && m.seq!==SPOT.seq){if(m.buf&&typeof m.buf.close==='function')m.buf.close();return;}
    if(m.type==='phase'){$('spotBadge').textContent=m.phase;$('spotProgTxt').textContent=m.phase;return;}
    if (m.type === 'error') { $('spotBadge').textContent = '计算出错：' + m.message; spotStop(true); return; }
    if (m.type === 'prep') { SPOT.prep = m; SPOT.hasImg = false; spotBuildGrid(); spotProgress(0, m.total, 0); $('spotBadge').textContent = '追迹中…'; return; }
    if (m.type === 'progress') { spotProgress(m.step, m.total, m.rays); return; }
    if (m.type === 'panel') {
      var nF = SPOT.meta.fields.length;
      spotPanel($('spotC' + m.di + '_' + m.fi), m.buf, m.stats, m.half, m.fi / (nF - 1));
      SPOT.hasImg = true;
      spotProgress(m.step, m.total, m.rays);
      return;
    }
    if (m.type === 'done') {
      var dt = (performance.now() - SPOT.t0) / 1000;
      if (m.engine.startsWith('WebGPU')) spotGpuStatus('ready');
      $('spotBadge').textContent = (m.fallback ? '已回退 CPU · ' : '') + m.engine + ' · ' + m.rays.toLocaleString('en-US') + ' 条 · ' + dt.toFixed(1) + ' s' + (SPOT.stale ? ' · 已过期 · 镜头参数已改' : '');
      if (m.refined) $('spotLegend').append(' · 双精度复算临界光线 ' + m.refined.toLocaleString('en-US') + ' 条');
      if (m.fallback) $('spotLegend').append(' · GPU 回退原因：' + m.fallback);
      if(SPOT.backend==='gpu'){SPOT.busy=false;$('spotBtn').disabled=false;$('spotStop').disabled=true;$('spotProg').hidden=true;}else spotStop(true);
    }
  }
  function spotRoleName(r) { return r === 'focus' ? '对焦' : r === 'back' ? '焦后' : '焦前'; }
  function spotReachWarnings(dd){var reach=[];if(dd.backReached===false)reach.push('焦后到无限远也只有 '+Math.round(dd.backUm)+' µm');if(dd.frontReached===false)reach.push('焦前到最近可算物距也只有 '+Math.round(dd.frontUm)+' µm');return reach;}
  function spotBuildGrid() {
    var P = SPOT.prep, M = SPOT.meta, g = $('spotGrid'), nF = M.fields.length;
    $('spotEmpty').hidden = true;
    // 列宽等分卡片宽度（画布 CSS 缩放），不再按渲染像素排版，免掉横向滚动条。
    // 列数交给 CSS（--spot-n / --spot-cols）：电脑上「标签列 + 一排 nF 格」，手机上标签占一整行、每行最多 3 格，见 head.html .spotgrid
    g.style.gridTemplateColumns = '';
    g.style.setProperty('--spot-n', nF);
    g.style.setProperty('--spot-cols', Math.min(3, nF));
    var html = '';
    P.depths.forEach(function (d, di) {
      var um = d.role === 'focus' ? P.dd.focusUm : d.role === 'back' ? P.dd.backUm : P.dd.frontUm;
      html += '<div class="spotlbl"><b>' + spotRoleName(d.role) + '</b><i>' + (isFinite(d.D) ? Math.round(d.D).toLocaleString('en-US') + ' mm' : '∞') + '</i><span>轴上 ' + (Math.round(um)+' µm') + '</span></div>';
      for (var fi = 0; fi < nF; fi++)
        html += '<div class="spotcell"><canvas id="spotC' + di + '_' + fi + '" width="' + M.px + '" height="' + M.px + '"></canvas></div>';
    });
    g.innerHTML = html;
    var vig = P.vigMode === 'aperture'
      ? '瞳：' + P.nAp + '/' + P.nSur + ' 个面按真实通光逐面裁剪（猫眼为真）'
      : '瞳：没有足够的写死通光，按渐晕系数取等效椭圆瞳（光斑只能是椭圆）';
    var lam = P.lambdas.map(function (nm, i) {
      var c = M.colors[i].map(function (v) { return Math.round(v * 255); });
      return '<span><i style="display:inline-block;width:9px;height:9px;border-radius:2px;background:rgb(' + c.join(',') + ');vertical-align:-1px;margin-right:4px"></i>' + nm + ' nm</span>';
    }).join('');
    var reach = spotReachWarnings(P.dd);
    $('spotLegend').innerHTML = '<span>' + vig + '</span><span>每格每波长 ' + P.R.toLocaleString('en-US') + ' 条 · 目标光斑 ' + M.um + ' µm（轴上外径）</span>' + lam
      + '<span>离焦行整行同一比例尺，对焦行每格自己的（右下角 ±）</span>'
      + '<span id="spotReachLegend" style="color:var(--warn)"'+(reach.length?'':' hidden')+'>'+reach.join('；')+'</span>';
  }
  /* 一格：辐照度图 → 能量分位色调映射 → 写字 */
  function spotPanel(cv, acc, st, half, frac) {
    var W = cv.width, ctx = cv.getContext('2d'), n = W * W;
    if(typeof ImageBitmap!=='undefined'&&acc instanceof ImageBitmap){ctx.drawImage(acc,0,0);acc.close();}
    else {
    // 点列图的亮度：按非零像素亮度的 99 分位归一，再开 0.6 次方——单个落点也看得见，密处到白。
    var lum = [], i;
    for (i = 0; i < n; i++) { var v = (acc[i * 3] + acc[i * 3 + 1] + acc[i * 3 + 2]) / 3; if (v > 0) lum.push(v); }
    lum.sort(function (p, q) { return p - q; });
    var iq = lum.length ? Math.max(lum[Math.min(lum.length - 1, Math.floor(lum.length * 0.99))], 1e-30) : 1;
    var img = ctx.createImageData(W, W), D = img.data;
    for (i = 0; i < n; i++) {
      for (var ch = 0; ch < 3; ch++) {
        var q = acc[i * 3 + ch] / iq;
        D[i * 4 + ch] = Math.round(255 * Math.min(1, Math.pow(Math.max(0, q), 0.6)));
      }
      D[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    }
    if(st)spotPaintLabels(cv,st,half,frac);
  }
  function spotPaintLabels(cv,st,half,frac){var W=cv.width,ctx=cv.getContext('2d');
    var fs = Math.round(W / 24);
    ctx.font = fs + 'px "IBM Plex Mono", monospace'; ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.textBaseline = 'top';
    ctx.fillText('F=' + frac.toFixed(1) + ' (' + st.th.toFixed(2) + '°)', fs * 0.6, fs * 0.5);
    ctx.textBaseline = 'bottom';
    ctx.fillText('D' + st.diam.toFixed(0) + 'µm  rms ' + st.rms.toFixed(0) + '  T ' + st.T.toFixed(2), fs * 0.6, W - fs * 0.5);
    ctx.textAlign = 'right';
    ctx.fillText('±' + (half * 1000).toFixed(0) + 'µm', W - fs * 0.6, W - fs * 0.5);
    ctx.textAlign = 'left';
  }
  $('spotBtn').addEventListener('click', spotRun);
  $('spotStop').addEventListener('click', function () { spotStop(false); });

  /* ================= 卡片说明（表头的 ?，默认收起） =================
     长说明不该常年占着版面，但也不该藏到「关于」里去——放在本卡片表头一个
     16px 的 ? 后面，展开与否按卡片记在 localStorage，下次打开还是上次的样子。 */
  var HELPKEY = 'lensbench.help';
  var helpState = {};
  try { helpState = JSON.parse(localStorage.getItem(HELPKEY)) || {}; } catch (e) { helpState = {}; }
  function helpSet(btn, on) {
    var box = $(btn.getAttribute('data-help'));
    if (!box) return;
    box.hidden = !on;
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    btn.title = on ? '收起说明' : '使用说明';
  }
  [].forEach.call(document.querySelectorAll('.helpbtn'), function (btn) {
    var key = btn.getAttribute('data-help');
    helpSet(btn, !!helpState[key]);
    btn.addEventListener('click', function () {
      var on = btn.getAttribute('aria-expanded') !== 'true';
      helpSet(btn, on);
      helpState[key] = on;
      try { localStorage.setItem(HELPKEY, JSON.stringify(helpState)); } catch (e) {}
    });
  });

  $('themeBtn').addEventListener('click', function () {
    var cur = document.documentElement.getAttribute('data-theme');
    var dark = cur ? cur === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', dark ? 'light' : 'dark');
    if (last) { renderLayout(); renderMTF(); renderAber(); renderRI(); renderFan(); }
    cmpRerender();
    if (window.SHOT_UI && SHOT_UI.onThemeChange) SHOT_UI.onThemeChange();
  });

  /* ================= 双镜头对比（二级页） =================
     共用：光谱 / 频率 / MTF 算法 / 瞳面网格 / 视场点数 / 横轴。
     各自按文件走：孔径定义与 F/#、视场定义与最大像高、渐晕系数、多重结构。
     —— 这几项是镜头本身的规格，强行统一就不是那颗镜头了。
     例外是光圈：可以选择把大光圈的那只收到另一只的 F/#（或两只都收到指定 F/#），渐晕随光阑一起重算，见 cmpFinish。 */
  var CMP = { A: { id: null, cfg: 0, res: null }, B: { id: null, cfg: 0, res: null }, on: false };
  var CMPCA = ['--f2', '--f3', '--f1', '--f4'];      // A：冷色
  var CMPCB = ['--v2', '--v3', '--v1', '--v2'];      // B：暖色

  function cmpShared() {
    return {
      wl: $('cmpWl').value,
      freqs: parseList($('cmpFreqs').value, [10, 30]).filter(function (v) { return v > 0; }).slice(0, 4),
      mode: $('cmpMode').value, ts: $('cmpTS').value, xax: $('cmpX').value,
      ngrid: +$('cmpGrid').value, nfield: +$('cmpN').value, focus: $('cmpFocus').checked,
      vigFile: $('cmpVig').checked,
      ap: $('cmpAp').value, apF: parseFloat($('cmpApF').value)
    };
  }
  /* 收光圈后的渐晕系数。别的镜片挡掉哪些光线和光阑多大无关（瞄准时光线按光阑面上的落点参数化，
     同一个落点就是同一条光线）；光阑缩小只是再和一个更小的圆取交集。所以原渐晕区域 [lo, hi]（旧光阑归一化）
     换到新光阑归一化是除以 k = 新半径 / 旧半径，再裁到 ±1 以内。弧矢方向在新的子午中心线上量，
     宽度按原渐晕椭圆在那一行的弦长算——和 setVig「弧矢在子午瞳中心那一行量」同一个口径。
     全库实测（有 setVig 表的镜头 × 全部结构 × 收缩比 1.1/1.4/2/2.8/4，共 1565 例）：和收完光圈重跑 setVig 相比，
     1561 例差 < 0.002，3 例弧矢差 0.003~0.006；剩下 1 例（RF 85 Macro Z4 收 4 倍，最大视场）是 setVig 的起点探针只到 ±0.9、
     漏掉了只剩 [−1, −0.93] 一条细缝的瞳，判成全黑——这里的换算才是对的。所以直接换算，不重跑。
     整条子午轴都落到新光阑外面（主光线本来就被挡的视场才会这样）按 setVig 的约定记成全渐晕 vuy = vly = 1。 */
  function vigShrink(v, k) {
    if (!v || !v.vuy || !(k > 0 && k < 1)) return v;
    var o = { th: v.th, vuy: [], vly: [], vux: [], vlx: [] };
    if (v.auto) o.auto = v.auto;
    for (var i = 0; i < v.vuy.length; i++) {
      var hi = 1 - v.vuy[i], lo = -1 + v.vly[i], xh = 1 - v.vux[i], xl = -1 + v.vlx[i];
      var cy = (hi + lo) / 2, ay = (hi - lo) / 2, cx = (xh + xl) / 2, ax = (xh - xl) / 2;
      var hi2 = Math.min(1, hi / k), lo2 = Math.max(-1, lo / k);
      if (!(hi2 > lo2)) { o.vuy.push(1); o.vly.push(1); o.vux.push(1); o.vlx.push(1); continue; }
      var t = ay > 1e-12 ? ((hi2 + lo2) / 2 * k - cy) / ay : 0;
      var wE = ax * Math.sqrt(Math.max(0, 1 - t * t));
      o.vuy.push(1 - hi2); o.vly.push(1 + lo2);
      o.vux.push(1 - Math.min(1, (cx + wE) / k)); o.vlx.push(1 + Math.max(-1, (cx - wE) / k));
    }
    return o;
  }
  /* 建系统 + 挂渐晕 + 定视场点（与主页面 compute() 同一套规则） */
  function cmpAttach(sur, opt, L, c, S, ci, shrink) {
    var sys = OPT.buildSystem(sur, opt);
    var hgt = (L.fmode || 'height') === 'height';
    var vsrc = (c && c.vig) || null;
    var lam = opt.lambdas[opt.primary].nm / 1000;
    // 按结构改视场的镜头：最大视场和渐晕表的视场都按这个结构自己的
    var fovC = (c && c.fov != null) ? +c.fov : L.fov, vigHC = (c && c.vigH) || L.vigH;
    if (vsrc && vsrc.vuy && vigHC && vigHC.length === vsrc.vuy.length) {
      sys.vig = { th: vigHC.map(function (h) { return hgt ? OPT.angleForHeight(sys, h, lam) : h; }),
                  vuy: vsrc.vuy, vly: vsrc.vly || vsrc.vuy,
                  vux: vsrc.vux || vsrc.vuy, vlx: vsrc.vlx || vsrc.vux || vsrc.vuy };
    }
    // 镜头库里预算好的「一键渐晕」表（tools/setvig.js 写的）压过文件表，和主页面保持一致；
    // 勾了「渐晕用文件原值」才退回文件自带的那份。
    var vAuto = (!(S && S.vigFile)) && L.vigAuto && L.vigAuto[ci];
    if (vAuto && vAuto.f && vAuto.f.length === vAuto.vuy.length) {
      sys.vig = { th: vAuto.f.map(function (q) {
                    return hgt ? OPT.angleForHeight(sys, fovC * q, lam) : fovC * q;
                  }),
                  vuy: vAuto.vuy, vly: vAuto.vly, vux: vAuto.vux, vlx: vAuto.vlx, auto: 1 };
    }
    if (shrink) sys.vig = vigShrink(sys.vig, shrink);      // 收了光圈：渐晕表跟着光阑换算
    if (hgt) {
      var mk = function (n) {
        var o = [];
        for (var q = 0; q < n; q++) o.push(n === 1 ? 0 : OPT.angleForHeight(sys, fovC * q / (n - 1), lam));
        return o;
      };
      opt.fieldsMTF = mk(opt.nField); opt.fieldsViz = mk(opt.nFieldViz);
      opt.maxFov = opt.fieldsMTF[opt.fieldsMTF.length - 1];
    } else { opt.fieldsMTF = null; opt.fieldsViz = null; opt.maxFov = fovC; }
    opt.fieldsFan = [];
    for (var qf = 0; qf < NFAN; qf++) opt.fieldsFan.push(opt.maxFov * qf / (NFAN - 1));
    return sys;
  }
  /* 第一步只建系统（便宜）：两边的 F/# 都知道了才能定收到多少，再各自做第二步（追迹 MTF，贵） */
  function cmpPrep(L, ci, S) {
    if (!L || !L.tx) return null;
    var sur = OPT.parsePrescription(L.tx).surfaces;
    if (sur.length < 2) return null;
    var c = (L.cfgs && L.cfgs[ci]) || null;
    var fno = L.fno, objd = (L.objd == null ? Infinity : L.objd);
    if (c) {
      Object.keys(c.thi).forEach(function (k) { if (sur[+k]) sur[+k].T = c.thi[k]; });
      Object.keys(c.rdy).forEach(function (k) { if (sur[+k]) sur[+k].R = c.rdy[k]; });
      if (c.fno != null) fno = c.fno;
      objd = (c.obj == null ? Infinity : c.obj);
    }
    var wl, pri;
    // 预设表里的波长 / 权重是字符串（主页面靠 wlActive 转数），这里必须自己转，
    // 否则权重会被当字符串连起来累加，谱段一多 MTF 直接塌成 0
    if (S.wl && WLSETS[S.wl]) {
      wl = wlSet(S.wl).map(function (x) { return { nm: +x.nm, w: +x.w, c: x.c }; });
      pri = WLPRI[S.wl];
    }
    else {
      wl = (L.wl || []).map(function (x) { return { nm: +x[0], w: +x[1], c: x[2] || wlColor(x[0]) }; });
      pri = L.pri || 0;
      if (!wl.length) { wl = wlSet('p5'); pri = 1; }
    }
    pri = Math.min(Math.max(pri | 0, 0), wl.length - 1);
    var opt = {
      lambdas: wl.map(function (x) { return { nm: x.nm, w: x.w }; }), primary: pri,
      stopIdx: Math.min((L.stop || 1) - 1, sur.length - 1),
      // 光线瞄准必须跟着镜头走：渐晕表的归一化瞳坐标是在光阑面上定义的，
      // 这里写死不瞄准的话，表和坐标对不上，边缘视场的 MTF 会明显偏
      apertureMode: (c && c.apmode) || L.apmode || 'fno', fno: fno, epd: fno, rayAiming: L.aim !== false,
      maxFov: (c && c.fov != null) ? +c.fov : L.fov, defocus: 0, nGrid: S.ngrid, nField: S.nfield,
      freqs: S.freqs, nRayViz: 3, nFieldViz: 3, colorBy: 'field', mtfMode: S.mode, objDist: objd,
      sdDraw: L.sdDraw || null, sdAp: L.sdAp || null
    };
    return { L: L, c: c, ci: ci, sur: sur, opt: opt, wl: wl, sys: cmpAttach(sur, opt, L, c, S, ci) };
  }
  /* 第二步：需要的话收光圈（fnoTo 比这颗现在的工作 F/# 暗才收，开不到比设计更大的光圈），再对焦、追迹。
     收光圈 = 按工作 F/# 反解入瞳（孔径定义改成「像方工作 F/#」，无限远时就是 EFL/入瞳），
     并去掉光阑面上写死的通光：瞄准时归一化瞳坐标以光阑半径为 1，那个半径得跟着新的 F/# 走，
     否则光线照样铺满原来的光阑，等于没收。旧新两个光阑半径之比就是渐晕表的换算比（vigShrink）。 */
  function cmpFinish(P, S, fnoTo) {
    var L = P.L, c = P.c, ci = P.ci, sur = P.sur, opt = P.opt, sys = P.sys, ap = null, shrink = 0;
    if (fnoTo > 0 && fnoTo > sys.fno * (1 + 1e-4)) {
      var f0 = sys.fno, r0 = sys.aiming ? sys.sdStop : sys.epd / 2, vig0 = sys.vig;
      sur[opt.stopIdx].sd = null;                     // null = 不设通光（traceRay 把 0 当成半径 0 的孔，会把光线全挡掉）
      opt.apertureMode = 'fno'; opt.fno = fnoTo;
      if (opt.sdAp) { opt.sdAp = opt.sdAp.slice(); opt.sdAp[opt.stopIdx] = null; }
      sys = cmpAttach(sur, opt, L, c, S, ci);
      var r1 = sys.aiming ? sys.sdStop : sys.epd / 2;
      shrink = (r0 > 0 && r1 > 0 && r1 < r0) ? r1 / r0 : 0;
      if (shrink) sys = cmpAttach(sur, opt, L, c, S, ci, shrink);
      // 光路图上的光阑刻线画在新的光阑半径上
      opt.sdDraw = (opt.sdDraw ? opt.sdDraw.slice() : new Array(sur.length).fill(null));
      opt.sdDraw[opt.stopIdx] = sys.aiming ? sys.sdStop : null;
      ap = { f0: f0, f1: sys.fno, k: shrink, vig: vig0 ? (vig0.auto ? 'auto' : 'file') : 'trace' };
    } else if (fnoTo > 0) ap = { f0: sys.fno, f1: sys.fno, k: 0, open: fnoTo < sys.fno * (1 - 1e-4), want: fnoTo };
    if (S.focus) {
      var dz = axialBestFocus(sys, opt);
      if (dz !== null && isFinite(dz)) { opt.defocus = dz; sys = cmpAttach(sur, opt, L, c, S, ci, shrink); }
    }
    // mtf 由 cmpRun 交给 mtfBatch 多线程算完再填上
    return { L: L, opt: opt, sys: sys, wl: P.wl, hgt: (L.fmode || 'height') === 'height', ap: ap,
             mtf: null, lay: OPT.layoutGeometry(sys, opt) };
  }
  /* 收到多少：「收到和另一只一样」取两只里较暗的工作 F/#；「指定 F/#」取填的值 */
  function cmpApTarget(S, PA, PB) {
    if (S.ap === 'slow') return (PA && PB) ? Math.max(PA.sys.fno, PB.sys.fno) : 0;
    if (S.ap === 'fix') return (S.apF > 0 && isFinite(S.apF)) ? S.apF : 0;
    return 0;
  }

  /* ---- 两个下拉 ---- */
  function cmpFillBrand(k) {
    var n = {};
    LENSDB.index.forEach(function (e) { n[brandOf(e)] = (n[brandOf(e)] || 0) + 1; });
    $('cmpBrand' + k).innerHTML = brandList().map(function (b) {
      return '<option value="' + esc(b) + '">' + esc(b) + ' (' + n[b] + ')</option>';
    }).join('');
  }
  function cmpFillLens(k, brand) {
    $('cmpEx' + k).innerHTML = LENSDB.index.filter(function (e) { return brandOf(e) === brand; })
      .map(function (e) {
        return '<option value="' + esc(e.id) + '">' + esc(e.name) + (e.origin ? '（' + esc(e.origin) + '）' : '') + '</option>';
      }).join('');
  }
  function cmpFillCfg(k, L) {
    var w = $('cmpCfgWrap' + k), sel = $('cmpCfg' + k);
    if (!L || !L.cfgs || L.cfgs.length < 2) { w.style.display = 'none'; sel.innerHTML = ''; return; }
    w.style.display = '';
    sel.innerHTML = L.cfgs.map(function (c, i) {
      return '<option value="' + i + '">Z' + (i + 1) + ' · ' + esc(c.title) + '</option>';
    }).join('');
    sel.value = String(Math.min(CMP[k].cfg, L.cfgs.length - 1));
  }
  function cmpPick(k, id, cb) {
    CMP[k].id = id;
    getLens(id, function (err, L) {
      if (err) { CMP[k].res = null; if (cb) cb(); return; }
      var e = idxEntry(id);
      CMP[k].name = (e && e.name) || L.name || id;
      CMP[k].brand = e ? brandOf(e) : '';
      CMP[k].entry = e;
      originBadge($('cmpOrigin' + k), e);
      if (!L.cfgs || CMP[k].cfg >= L.cfgs.length) CMP[k].cfg = 0;
      CMP[k].L = L;
      $('cmpBrand' + k).value = CMP[k].brand;
      cmpFillLens(k, CMP[k].brand);
      $('cmpEx' + k).value = id;
      cmpFillCfg(k, L);
      if (cb) cb();
    });
  }

  /* ---- 计算 + 画 ---- */
  function cmpRun() {
    if (!CMP.on || FC.tab !== 'mtf') return;          // 「MTF 30 lp/mm vs 放大倍率」标签开着时不算 A/B（两颗都要实时追迹，白耗）
    var S = cmpShared(), P = {}, R = {}, jobs = [], ks = [];
    ['A', 'B'].forEach(function (k) { P[k] = CMP[k].L ? cmpPrep(CMP[k].L, CMP[k].cfg, S) : null; });
    var tgt = cmpApTarget(S, P.A, P.B);
    ['A', 'B'].forEach(function (k) {
      R[k] = P[k] ? cmpFinish(P[k], S, tgt) : null;
      if (R[k]) { jobs.push({ sys: R[k].sys, opt: R[k].opt }); ks.push(k); }
    });
    // 两颗的视场一起排进 Worker 池（多线程），全部回来再一起换上、一起画；换上之前 CMP.A/B.res 还是上一次的完整结果
    var show = function () {
      ['A', 'B'].forEach(function (k) { CMP[k].res = R[k]; cmpSide(k); });
      cmpChart(S);
    };
    if (!jobs.length) { mtfCancel('cmp'); show(); return; }
    $('cmpBadge').textContent = '计算中…';
    mtfBatch('cmp', jobs, function (res) {
      ks.forEach(function (k, j) { R[k].mtf = res[j]; });
      if (!CMP.on || FC.tab !== 'mtf') return;      // 算的时候对比页关了 / 换了标签：不画（下次打开会重算）
      show();
    });
  }
  function cmpSide(k) {
    var R = CMP[k].res;
    if (!R) { $('cmpLay' + k).innerHTML = ''; $('cmpStat' + k).innerHTML = ''; $('cmpLayBadge' + k).textContent = '—'; return; }
    drawLayout({ lay: R.lay, sys: R.sys, mtf: R.mtf, opt: R.opt, wlCols: R.wl.map(function (x) { return x.c; }) },
               { svg: 'cmpLay' + k, badge: 'cmpLayBadge' + k, legend: 'cmpLayLegend' + k });
    var maxH = 0;
    R.mtf.rows.forEach(function (r) { maxH = Math.max(maxH, r.imgHc || r.imgH || 0); });
    var it = [['EFL', fmt(R.sys.efl, 3)], ['使用的 F/', fmt(R.sys.fno, 3)], ['入瞳 ⌀', fmt(R.sys.epd, 3)],
              ['最大像高', fmt(maxH, 3)], ['轴上 RMS', fmt(R.mtf.rows[0] ? R.mtf.rows[0].rms : 0, 2) + ' µm']];
    if (Math.abs(R.sys.mag || 0) > 1e-9) it.push(['RED', fmt(R.sys.mag, 4)]);
    if (Math.abs(R.opt.defocus) > 1e-9) it.push(['离焦', fmt(R.opt.defocus, 4)]);
    if (R.ap && R.ap.f1 > R.ap.f0 * (1 + 1e-4)) {
      it.push(['光圈', '收缩 F/' + fmt(R.ap.f0, 2) + ' → ' + fmt(R.ap.f1, 2)]);
      it.push(['渐晕', R.ap.vig === 'trace' ? '按通光实时追迹' : R.ap.vig === 'auto' ? '按通光表随光阑重算' : '文件系数随光阑重算']);
    } else if (R.ap && R.ap.open) it.push(['光圈', '全开 F/' + fmt(R.ap.f0, 2) + '（开不到 F/' + fmt(R.ap.want, 2) + '）']);
    var nm = R.opt.lambdas.map(function (x) { return x.nm; });
    it.push(['波长', nm.length + ' 条 · 主 ' + R.opt.lambdas[R.opt.primary].nm + ' nm']);
    if (CMP[k].entry && CMP[k].entry.origin) it.push(['来源', CMP[k].entry.origin]);
    $('cmpStat' + k).innerHTML = it.map(function (x) {
      return '<span><b>' + esc(x[0]) + '</b><i>' + esc(x[1]) + '</i></span>';
    }).join('');
  }
  function cmpChart(S) {
    var svg = $('cmpMtf');
    var A = CMP.A.res, B = CMP.B.res, sets = [];
    if (A) sets.push({ k: 'A', R: A, cols: CMPCA.map(css) });
    if (B) sets.push({ k: 'B', R: B, cols: CMPCB.map(css) });
    if (!sets.length) { svg.innerHTML = ''; $('cmpLegend').innerHTML = ''; $('cmpBadge').textContent = '—'; return; }

    // 画幅比例跟主页面的 MTF 图一致（高 = 宽 × 0.47，约 2.13 : 1）；
    // 对比页整宽比主页面右栏宽得多，所以上限放到 860，另加一道视口高度的兜底，
    // 免得在笔记本屏上一张图就把整屏占满。
    // 按卡片实际宽度画（手机上原来按 620 画再整张缩到三百来像素，字小得看不清）；窄屏右边只留「A 10」这种末端标注、图放矮、曲线细一点
    var W = paneW('cmpMtf', 300), narrow = W < 520;
    if (narrow) W = Math.max(300, Math.round(svg.clientWidth || W));   // 外层 .body 有左右内边距，窄屏按图本身的宽度画才是 1:1
    var H = Math.round(Math.max(narrow ? 260 : 360, Math.min(W * 0.47, 860, (window.innerHeight || 900) * 0.72)));
    var P = { l: 52, r: narrow ? 44 : 96, t: 14, b: 46 };
    var iw = W - P.l - P.r, ih = H - P.t - P.b;
    var ink = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineC = css('--line-2');
    var byH = S.xax === 'h';
    var xmax = 0;
    sets.forEach(function (t) {
      t.hx = t.R.mtf.rows.map(function (r) { return (t.R.hgt ? (r.imgHc || r.imgH) : r.field) || 0; });
      t.hmax = Math.max(t.hx[t.hx.length - 1] || 1e-6, 1e-6);
      xmax = Math.max(xmax, t.hmax);
    });
    if (!byH) xmax = 1;
    var X = function (v) { return P.l + iw * Math.max(0, Math.min(1, v / xmax)); };
    var Y = function (m) { return P.t + ih * (1 - Math.max(0, Math.min(1, m))); };
    var g = [], gw = narrow ? 0.7 : 1;      // 手机上网格 / 图框细一点，同主页 MTF

    for (var i = 0; i <= 10; i++) {
      var v = i / 10, y = Y(v);
      g.push('<line x1="' + P.l + '" y1="' + y.toFixed(1) + '" x2="' + (P.l + iw) + '" y2="' + y.toFixed(1) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + (P.l - 8) + '" y="' + (y + 4).toFixed(1) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="end" font-family="IBM Plex Mono, monospace">' + (i === 0 ? '0' : i === 10 ? '1' : v.toFixed(1)) + '</text>');
    }
    var step = niceStep(xmax / Math.max(narrow ? 4 : 8, Math.min(24, Math.round(iw / 58))));
    for (var f = 0; f <= xmax + step * 1e-6; f += step) {
      var x = X(Math.min(f, xmax));
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + P.t + '" x2="' + x.toFixed(1) + '" y2="' + (P.t + ih) +
        '" stroke="' + lineC + '" stroke-width="' + gw + '"/>');
      g.push('<text x="' + x.toFixed(1) + '" y="' + (P.t + ih + 17) + '" fill="' + ink3 +
        '" font-size="10.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">' + (+f.toFixed(2)) + '</text>');
    }
    g.push('<text x="' + (P.l + iw / 2) + '" y="' + (H - 8) + '" fill="' + ink2 + '" font-size="11" text-anchor="middle">' +
      (byH ? 'Y 实像高 (mm)' : '归一化视场') + '</text>');
    g.push('<text transform="translate(16,' + (P.t + ih / 2) + ') rotate(-90)" fill="' + ink2 + '" font-size="11" text-anchor="middle">MTF</text>');
    g.push('<rect x="' + P.l + '" y="' + P.t + '" width="' + iw + '" height="' + ih + '" fill="none" stroke="' + css('--line') + '" stroke-width="' + gw + '"/>');

    var labels = [];
    sets.forEach(function (t) {
      var rows = t.R.mtf.rows, lam0 = t.R.opt.lambdas[t.R.opt.primary].nm / 1000;
      S.freqs.forEach(function (nu, q) {
        var c = t.cols[q % t.cols.length];
        var dl = OPT.diffractionMTF(nu, lam0, t.R.sys.fno);
        if (dl > 0.002) g.push('<line x1="' + P.l + '" y1="' + Y(dl).toFixed(1) + '" x2="' + (P.l + iw) + '" y2="' + Y(dl).toFixed(1) +
          '" stroke="' + c + '" stroke-width="' + gw + '" stroke-dasharray="2 5" opacity=".45"/>');
        var kinds = S.ts === 't' ? [['T', 0]] : S.ts === 's' ? [['S', 1]]
                  : S.ts === 'avg' ? [['A', 0]] : [['T', 0], ['S', 1]];
        kinds.forEach(function (kk) {
          var pts = rows.map(function (r, ri) {
            var val = kk[0] === 'A' ? (r.T[q] + r.S[q]) / 2 : r[kk[0]][q];
            return [X(byH ? t.hx[ri] : t.hx[ri] / t.hmax), Y(val)];
          });
          g.push('<path d="' + pchip(pts) + '" fill="none" stroke="' + c + '" stroke-width="' + (narrow ? 1.1 : 1.5) + '" stroke-linejoin="round" stroke-linecap="round"' +
            (kk[1] ? ' stroke-dasharray="' + (narrow ? '3.5 2.5' : '4.5 3') + '"' : '') + '/>');
        });
        var lastR = rows[rows.length - 1];
        labels.push({ y: Y(S.ts === 's' ? lastR.S[q] : S.ts === 'avg' ? (lastR.T[q] + lastR.S[q]) / 2 : lastR.T[q]),
                      text: t.k + ' ' + nu, c: c });
      });
    });
    labels.sort(function (a, b) { return a.y - b.y; });
    for (var q2 = 1; q2 < labels.length; q2++) if (labels[q2].y - labels[q2 - 1].y < 13) labels[q2].y = labels[q2 - 1].y + 13;
    labels.forEach(function (L2) {
      g.push('<text x="' + (P.l + iw + 8) + '" y="' + (L2.y + 4).toFixed(1) + '" fill="' + L2.c +
        '" font-size="11" font-weight="600" font-family="IBM Plex Mono, monospace">' + esc(L2.text) + '</text>');
    });

    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');

    var tsTxt = S.ts === 't' ? '只画子午 T' : S.ts === 's' ? '只画弧矢 S'
              : S.ts === 'avg' ? '画 (T+S)/2' : '实线 = 子午 T　虚线 = 弧矢 S';
    $('cmpLegend').innerHTML = sets.map(function (t) {
      return '<span class="lg"><span class="sw" style="background:' + t.cols[0] + '"></span>' +
        t.k + ' · ' + esc(CMP[t.k].name || '') +
        (CMP[t.k].entry && CMP[t.k].entry.origin ? '（' + esc(CMP[t.k].entry.origin) + '）' : '') +
        ' · F/' + fmt(t.R.sys.fno, 2) + '</span>';
    }).join('') + '<span class="lg conv">' + tsTxt + '</span>' +
      '<span class="lg conv" style="color:' + ink3 + '">短虚线 = 各自的衍射极限</span>';
    $('cmpBadge').textContent = sets.map(function (t) { return t.k + ' ' + t.R.mtf.rows.length + ' 点'; }).join(' · ') +
      ' · ' + S.freqs.join('/') + ' cyc/mm';
  }

  /* ---- 开关与事件 ---- */
  function cmpOpen(on) {
    var sh = $('cmpSheet');
    sh.hidden = !on; CMP.on = on;
    document.body.style.overflow = on ? 'hidden' : '';
    if (!on) { mtfCancel('cmp'); return; }
    sh.scrollTop = 0;
    cmpTab(FC.tab);
  }
  /* 当前标签页重画一遍（窗口缩放、换主题时） */
  function cmpRerender() { if (!CMP.on) return; if (FC.tab === 'fc') fcDraw(); else cmpRun(); }
  /* 「MTF vs 视场」标签：A/B 两颗，头一次打开时各挑一颗 */
  function cmpMtfShow() {
    cmpFillBrand('A'); cmpFillBrand('B');
    if (!CMP.A.id) {
      var ids = LENSDB.index.map(function (e) { return e.id; });
      var a = ids[0], b = ids[1] || ids[0];
      cmpPick('A', a, function () { cmpPick('B', b, cmpRun); });
    } else cmpRun();
  }
  $('cmpBtn').addEventListener('click', function () { cmpOpen(true); });
  $('cmpBack').addEventListener('click', function () { cmpOpen(false); });
  ['A', 'B'].forEach(function (k) {
    $('cmpBrand' + k).addEventListener('change', function () {
      cmpFillLens(k, this.value);
      if ($('cmpEx' + k).options.length) { CMP[k].cfg = 0; cmpPick(k, $('cmpEx' + k).value, cmpRun); }
    });
    $('cmpEx' + k).addEventListener('change', function () { CMP[k].cfg = 0; cmpPick(k, this.value, cmpRun); });
    $('cmpCfg' + k).addEventListener('change', function () { CMP[k].cfg = +this.value; cmpRun(); });
  });
  ['cmpWl', 'cmpFreqs', 'cmpMode', 'cmpTS', 'cmpX', 'cmpGrid', 'cmpN', 'cmpFocus', 'cmpVig', 'cmpApF'].forEach(function (id) {
    $(id).addEventListener('change', cmpRun);
  });
  /* 选「指定 F/#」时才露出输入框；头一次露出时预填一个常用光圈档：两只里较暗那只之后的第一档 */
  var CMPSTOPS = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16, 22];
  $('cmpAp').addEventListener('change', function () {
    var fix = this.value === 'fix', w = $('cmpApFWrap');
    if (fix && w.hidden && !w.dataset.touched) {
      var fs = ['A', 'B'].map(function (k) { return CMP[k].res ? CMP[k].res.ap && CMP[k].res.ap.f0 || CMP[k].res.sys.fno : 0; });
      var slow = Math.max(fs[0] || 0, fs[1] || 0);
      var pick = CMPSTOPS.filter(function (v) { return v >= slow * 0.999; })[0];
      if (pick) $('cmpApF').value = pick;
    }
    w.hidden = !fix;
    cmpRun();
  });
  $('cmpApF').addEventListener('input', function () { $('cmpApFWrap').dataset.touched = '1'; });
  addEventListener('resize', cmpRerender);

  /* ================= 对比镜头 · 对焦全程 MTF 30 lp/mm vs 放大倍率 =================
     每个对焦状态一个数：36×24 全画幅每个像素等权平均的 (T+S)/2 @30 lp/mm（多色衍射，VOD 5 线）。
     曲线是本机预先算好的（CODE V 为主，tools/fcimport.js → focus/<id>.json；目录里有 fc 摘要的才列出来），这里只画。
     最多 5 颗。颜色跟着镜头走：加进来时占一个空着的色位（--s1…--s5，固定顺序），删掉一颗不给剩下的换色。 */
  var FC = { ids: [], slot: {}, data: {}, pin: null, tab: 'mtf', pts: [], geo: null, init: false };
  var FCMAX = 5;
  try { if (sessionStorage.getItem('lensbench.cmptab') === 'fc') FC.tab = 'fc'; } catch (e) {}
  function fcEntries() { return LENSDB.index.filter(function (e) { return e.fc; }); }
  function fcColor(id) { return css('--s' + ((FC.slot[id] || 0) + 1)); }
  function fcName(id) {
    var e = idxEntry(id);
    if (!e) return id;
    var b = String(e.brand || '').replace(/[⺀-鿿　-〿＀-￯]+/g, ' ').replace(/[\/]/g, ' ').replace(/\s+/g, ' ').trim();
    var nm = String(e.name || e.id).trim();
    return (b && nm.toLowerCase().indexOf(b.toLowerCase()) !== 0 ? b + ' ' : '') + nm;
  }
  function fcB(b) { return (b >= 0.995 ? String(+b.toPrecision(3)) : b >= 0.1 ? b.toFixed(2) : b.toFixed(3)) + '×'; }
  function fcDist(mm) { return mm == null ? '∞' : mm >= 1000 ? (mm / 1000).toFixed(2) + ' m' : mm.toFixed(0) + ' mm'; }
  function getFocus(id, cb) {
    var hit = FC.data[id] || (LENSDB.fcInline && LENSDB.fcInline[id]);
    if (hit) { FC.data[id] = hit; cb(null, hit); return; }
    fetch((LENSDB.fcBase || 'data/focus/') + encodeURIComponent(id) + '.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) { FC.data[id] = d; cb(null, d); }).catch(function (err) { cb(err); });
  }

  /* ---- 标签页 ---- */
  function cmpTab(t) {
    FC.tab = t;
    if (t !== 'mtf') mtfCancel('cmp');               // 换到对焦全程那页：A/B 的 MTF 不用再算了
    [].forEach.call(document.querySelectorAll('[data-cmptab]'), function (b) {
      var on = b.getAttribute('data-cmptab') === t;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('cmpTabMtf').hidden = t !== 'mtf'; $('cmpTabFc').hidden = t !== 'fc';
    $('cmpNote').textContent = t === 'fc' ? '曲线是本机预先算好的，这里只画图；最多同时比 ' + FCMAX + ' 颗'
      : '两边共用同一套光谱 / 频率 / 算法，只有镜头不同';
    try { sessionStorage.setItem('lensbench.cmptab', t); } catch (e) {}
    if (!CMP.on) return;
    if (t === 'fc') fcOpen(); else cmpMtfShow();
  }
  [].forEach.call(document.querySelectorAll('[data-cmptab]'), function (b) {
    b.addEventListener('click', function () { if (FC.tab !== b.getAttribute('data-cmptab')) cmpTab(b.getAttribute('data-cmptab')); });
  });

  /* ---- 选镜头 ---- */
  function fcFillBrand(want) {
    var n = {}, sel = $('fcBrand'), cur = want || sel.value;
    fcEntries().forEach(function (e) { n[brandOf(e)] = (n[brandOf(e)] || 0) + 1; });
    sel.innerHTML = brandList().filter(function (b) { return n[b]; }).map(function (b) {
      return '<option value="' + esc(b) + '">' + esc(b) + ' (' + n[b] + ')</option>';
    }).join('');
    if (cur && n[cur]) sel.value = cur;
    fcFillLens();
  }
  function fcFillLens() {
    var b = $('fcBrand').value, sel = $('fcLens');
    sel.innerHTML = fcEntries().filter(function (e) { return brandOf(e) === b; }).map(function (e) {
      var on = FC.ids.indexOf(e.id) >= 0;
      return '<option value="' + esc(e.id) + '"' + (on ? ' disabled' : '') + '>' + esc(e.name) +
        (e.origin ? '（' + esc(e.origin) + '）' : '') + ' · 最近 ' + fcB(e.fc.bmax) + (on ? ' · 已添加' : '') + '</option>';
    }).join('');
    var free = [].filter.call(sel.options, function (o) { return !o.disabled; })[0];
    if (free) sel.value = free.value;
    else if (sel.options.length) sel.selectedIndex = 0;   // 这个品牌的都加过了：照样显示出来（灰的），不留空白
    fcSyncAdd();
  }
  function fcSyncAdd() {
    var full = FC.ids.length >= FCMAX, sel = $('fcLens'), o = sel.options[sel.selectedIndex];
    $('fcAdd').disabled = full || !o || o.disabled;
    $('fcAdd').title = full ? '最多同时比 ' + FCMAX + ' 颗，先删掉一颗' : '';
    $('fcAvail').textContent = '已算 ' + fcEntries().length + ' 颗 · 已选 ' + FC.ids.length + ' / ' + FCMAX;
  }
  function fcAdd(id, cb) {
    if (!id || FC.ids.indexOf(id) >= 0 || FC.ids.length >= FCMAX) { if (cb) cb(); return; }
    var used = FC.ids.map(function (k) { return FC.slot[k]; }), s = 0;
    while (used.indexOf(s) >= 0) s++;
    FC.slot[id] = s; FC.ids.push(id);
    getFocus(id, function (err) {
      if (err) {
        FC.ids = FC.ids.filter(function (k) { return k !== id; }); delete FC.slot[id];
        flashBtn($('fcAdd'), '载入失败');
      }
      if (cb) cb(); else fcRefresh();
    });
  }
  function fcRemove(id) {
    FC.ids = FC.ids.filter(function (k) { return k !== id; }); delete FC.slot[id];
    if (FC.pin && FC.pin.id === id) FC.pin = null;
    fcRefresh();
  }
  function fcChips() {
    $('fcChips').innerHTML = FC.ids.map(function (id) {
      var e = idxEntry(id), nm = fcName(id);
      return '<span class="fcchip" title="' + esc(nm + (e && e.origin ? '（' + e.origin + '）' : '') + (e && e.fc ? ' · ' + e.fc.src + ' 计算' : '')) + '">' +
        '<span class="sw" style="background:' + fcColor(id) + '"></span><span>' + esc(nm) + '</span>' +
        '<button type="button" data-fcdel="' + esc(id) + '" aria-label="移除 ' + esc(nm) + '">×</button></span>';
    }).join('');
  }
  function fcRefresh() { fcChips(); fcFillLens(); fcDraw(); fcDetail(); }
  function fcOpen() {
    var have = fcEntries().map(function (e) { return e.id; });
    var mainB = state.libId && have.indexOf(state.libId) >= 0 ? brandOf(idxEntry(state.libId)) : null;
    fcFillBrand(FC.init ? null : mainB);
    if (FC.init) { fcRefresh(); return; }
    FC.init = true;
    // 头一次打开：主页面那颗（有数据的话）+ 目录里靠前的几颗，凑 3 颗先看个样子
    var pick = [];
    if (mainB) pick.push(state.libId);
    have.forEach(function (id) { if (pick.length < 3 && pick.indexOf(id) < 0) pick.push(id); });
    (function next(i) { if (i >= pick.length) { fcRefresh(); return; } fcAdd(pick[i], function () { next(i + 1); }); })(0);
  }
  $('fcBrand').addEventListener('change', fcFillLens);
  $('fcLens').addEventListener('change', fcSyncAdd);
  $('fcAdd').addEventListener('click', function () { fcAdd($('fcLens').value); });
  $('fcChips').addEventListener('click', function (ev) {
    var b = ev.target.closest('[data-fcdel]');
    if (b) fcRemove(b.getAttribute('data-fcdel'));
  });

  /* ---- 画图 ----
     横轴：近轴放大倍率 β，对数轴；∞ 单独占最左边一小栏（和有限段之间画断轴记号），虚线接到第一个有限点。
     每条线末端标最近对焦的倍率；标签文字用墨色（颜色只给线和色块），按纵向先后错开，右边放不下就放左边。 */
  var FCTICKS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20];   // 皮腔用显微微距到 16×
  function fcDraw() {
    var svg = $('fcPlot');
    var S = FC.ids.filter(function (id) { return FC.data[id]; }).map(function (id) {
      var d = FC.data[id], st = d.st.slice().sort(function (a, b) { return a.b - b.b; });
      return { id: id, d: d, fin: st.filter(function (s) { return s.b > 0; }), inf: st.filter(function (s) { return !(s.b > 0); })[0], col: fcColor(id) };
    });
    $('fcBadge').textContent = S.length ? S.length + ' 颗 · 30 lp/mm' : '—';
    var W = paneW('fcPlot', 300), narrow = W < 520;
    var H = Math.round(Math.max(narrow ? 270 : 340, Math.min(540, W * 0.46)));
    var P = { l: narrow ? 34 : 54, r: narrow ? 46 : 60, t: 12, b: 42 };
    var bmax = 0.2;
    S.forEach(function (q) { if (q.fin.length) bmax = Math.max(bmax, q.fin[q.fin.length - 1].b); });
    var xlo = 0.0035, xhi = Math.max(0.25, bmax * 1.3);
    var gapInf = narrow ? 30 : 40, x0 = P.l + gapInf, iw = W - x0 - P.r, ih = H - P.t - P.b;
    var LX = function (b) { return x0 + iw * Math.log(b / xlo) / Math.log(xhi / xlo); };
    var xInf = P.l + gapInf * 0.42;
    var Y = function (m) { return P.t + ih * (1 - Math.max(0, Math.min(1, m))); };
    var ink = css('--ink'), ink2 = css('--ink-2'), ink3 = css('--ink-3'), lineC = css('--line-2'), lineD = css('--line'), panel = css('--panel');
    var mono = ' font-family="IBM Plex Mono, monospace"', fs = narrow ? 10 : 10.5;
    var g = [];
    // 纵向网格 + 刻度
    for (var i = 0; i <= 10; i++) {
      var y = Y(i / 10);
      g.push('<line x1="' + P.l + '" y1="' + y.toFixed(1) + '" x2="' + (W - P.r) + '" y2="' + y.toFixed(1) + '" stroke="' + lineC + '" stroke-width="1"/>');
      if (!narrow || i % 2 === 0)
        g.push('<text x="' + (P.l - 7) + '" y="' + (y + 3.5).toFixed(1) + '" fill="' + ink3 + '" font-size="' + fs + '" text-anchor="end"' + mono + '>' + (i / 10).toFixed(1) + '</text>');
    }
    // 横向：对数刻度
    FCTICKS.forEach(function (t) {
      if (t < xlo * 1.15 || t > xhi) return;
      var x = LX(t);
      g.push('<line x1="' + x.toFixed(1) + '" y1="' + P.t + '" x2="' + x.toFixed(1) + '" y2="' + (P.t + ih) + '" stroke="' + lineC + '" stroke-width="1"/>');
      g.push('<text x="' + x.toFixed(1) + '" y="' + (P.t + ih + 16) + '" fill="' + ink3 + '" font-size="' + fs + '" text-anchor="middle"' + mono + '>' + t + '×</text>');
    });
    g.push('<text x="' + xInf.toFixed(1) + '" y="' + (P.t + ih + 16) + '" fill="' + ink3 + '" font-size="' + (fs + 1) + '" text-anchor="middle">∞</text>');
    g.push('<rect x="' + P.l + '" y="' + P.t + '" width="' + (W - P.r - P.l) + '" height="' + ih + '" fill="none" stroke="' + lineD + '" stroke-width="1"/>');
    // 断轴：∞ 栏和对数段之间
    var xb = (xInf + x0) / 2 + 3, yb = P.t + ih;
    g.push('<rect x="' + (xb - 3) + '" y="' + (yb - 5) + '" width="6" height="10" fill="' + panel + '"/>');
    [-3, 3].forEach(function (o) {
      g.push('<line x1="' + (xb + o - 2.5) + '" y1="' + (yb + 4) + '" x2="' + (xb + o + 2.5) + '" y2="' + (yb - 4) + '" stroke="' + ink3 + '" stroke-width="1"/>');
    });
    g.push('<text x="' + ((x0 + W - P.r) / 2).toFixed(1) + '" y="' + (H - 6) + '" fill="' + ink2 + '" font-size="11" text-anchor="middle">放大倍率（对数轴）</text>');
    if (!narrow) g.push('<text transform="translate(' + (P.l - 38) + ',' + (P.t + ih / 2) + ') rotate(-90)" fill="' + ink2 + '" font-size="11" text-anchor="middle">MTF 30 lp/mm 全画幅平均</text>');

    // 曲线
    var pts = [], ends = [], anyIv = false, exNote = [];
    S.forEach(function (q) {
      var c = q.col;
      if (q.inf && q.fin.length)
        g.push('<line x1="' + xInf.toFixed(1) + '" y1="' + Y(q.inf.m).toFixed(1) + '" x2="' + LX(q.fin[0].b).toFixed(1) + '" y2="' + Y(q.fin[0].m).toFixed(1) +
          '" stroke="' + c + '" stroke-width="1.4" stroke-dasharray="2 3" opacity=".85"/>');
      // 插值区间（多群浮动对焦、相邻两个文件组态隔得远，中间副群位置是插值的）画虚线；其余实线
      // 外推段（文件最后一个组态没到官方最近对焦，往外按假设的浮动量算的，fcextend.py，11-13）：短虚线，和插值的长虚线分开
      var iv = q.d.iv || [], ex = q.d.ex, segs = [], cur = null;
      var inIv = function (a, b) { return iv.some(function (r) { return a >= r[0] * (1 - 1e-6) && b <= r[1] * (1 + 1e-6); }); };
      for (var k = 1; k < q.fin.length; k++) {
        var dash = ex && q.fin[k - 1].b >= ex[0] * (1 - 1e-6) ? 'ex' : inIv(q.fin[k - 1].b, q.fin[k].b) ? 'iv' : '';
        if (!cur || cur.dash !== dash) { cur = { dash: dash, pts: [q.fin[k - 1]] }; segs.push(cur); }
        cur.pts.push(q.fin[k]);
      }
      segs.forEach(function (sg) {
        g.push('<polyline points="' + sg.pts.map(function (s) { return LX(s.b).toFixed(1) + ',' + Y(s.m).toFixed(1); }).join(' ') +
          '" fill="none" stroke="' + c + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"' + (sg.dash === 'iv' ? ' stroke-dasharray="6 4"' : sg.dash === 'ex' ? ' stroke-dasharray="2.5 3.5"' : '') + '/>');
      });
      if (iv.length) anyIv = true;
      if (ex) exNote.push(esc(fcName(q.id)) + '：' + (q.d.exm || '文件组态以外是外推的'));
      q.fin.forEach(function (s) {
        var x = LX(s.b), y = Y(s.m);
        g.push('<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="2.4" fill="' + c + '"/>');
        pts.push({ id: q.id, s: s, x: x, y: y, col: c });
      });
      if (q.inf) {
        var yi = Y(q.inf.m);
        g.push('<circle cx="' + xInf.toFixed(1) + '" cy="' + yi.toFixed(1) + '" r="4.5" fill="' + c + '" stroke="' + panel + '" stroke-width="1.5"/>');
        pts.push({ id: q.id, s: q.inf, x: xInf, y: yi, col: c });
      }
      if (q.fin.length) { var e = q.fin[q.fin.length - 1]; ends.push({ x: LX(e.b), y: Y(e.m), t: fcB(e.b), c: c }); }
    });
    // 末端倍率标签：先右侧；纵向和已放的标签挤在一起就往下挪；右边出界就放左边
    var placed = [];
    ends.sort(function (a, b) { return a.y - b.y; }).forEach(function (e) {
      var w = e.t.length * 6.4 + 4, right = e.x + 7 + w <= W - 2, x = right ? e.x + 7 : e.x - 7, y = e.y + 3.5;
      for (var k = 0; k < 8; k++) {
        var hit = placed.some(function (p) { return Math.abs(p.y - y) < 12 && Math.abs(p.x - x) < w; });
        if (!hit) break;
        y += 12;
      }
      placed.push({ x: x, y: y });
      g.push('<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" fill="' + ink2 + '" font-size="' + fs + '" text-anchor="' + (right ? 'start' : 'end') + '"' + mono +
        ' stroke="' + panel + '" stroke-width="3" paint-order="stroke">' + e.t + '</text>');
    });
    if (!S.length)
      g.push('<text x="' + (W / 2) + '" y="' + (P.t + ih / 2) + '" fill="' + ink3 + '" font-size="12" text-anchor="middle">选几颗镜头加进来</text>');
    g.push('<g id="fcHov"></g>');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = g.join('');
    FC.pts = pts; FC.geo = { W: W, H: H, P: P, ih: ih };

    $('fcLegend').innerHTML = S.map(function (q) {
      var e = q.fin[q.fin.length - 1];
      return '<span class="lg"><span class="sw" style="background:' + q.col + '"></span>' + esc(fcName(q.id)) +
        (q.d.ap === 'file' ? '<span style="color:var(--ink-3)">（近摄光圈按文件）</span>' : '') +
        // 没有无穷远组态的（皮腔用显微微距，OM Zuiko Auto-Macro 20/2 只有 4×–16×）从最小倍率写起
        '<span style="color:var(--ink-3)">　' + (q.inf ? '∞ ' + q.inf.m.toFixed(3) : q.fin.length ? fcB(q.fin[0].b) + ' ' + q.fin[0].m.toFixed(3) : '—') +
        (e ? ' → ' + fcB(e.b) + ' ' + e.m.toFixed(3) : '') + '</span></span>';
    }).join('') + (S.length ? '<span class="lg conv">大圆点 = 无限远，虚线接到第一个有限距离的点；每条线末端是最近对焦的倍率' +
      (anyIv ? '；长虚线段 = 两个文件组态隔得远，中间浮动镜组的位置是插值的，仅供参考' : '') +
      (exNote.length ? '；短虚线段 = 外推（' + exNote.join('；') + '），仅供参考' : '') + '</span>' : '');
  }

  /* ---- 悬停 / 点选 ---- */
  function fcNearest(ev) {
    var svg = $('fcPlot'), r = svg.getBoundingClientRect(), G = FC.geo;
    if (!G || !FC.pts.length || !r.width) return null;
    var k = G.W / r.width, px = (ev.clientX - r.left) * k, py = (ev.clientY - r.top) * k, best = null, bd = 1e9;
    FC.pts.forEach(function (p) {
      var d = Math.pow(p.x - px, 2) + 0.35 * Math.pow(p.y - py, 2);      // 横向更要紧：纵向放宽一点
      if (d < bd) { bd = d; best = p; }
    });
    return best && bd < Math.pow(28, 2) ? { p: best, k: k } : null;
  }
  function fcHover(hit) {
    var hov = $('fcHov'), tip = $('fcTip');
    if (!hov) return;
    if (!hit) { hov.innerHTML = ''; tip.hidden = true; return; }
    var p = hit.p, G = FC.geo, s = p.s;
    hov.innerHTML = '<line x1="' + p.x.toFixed(1) + '" y1="' + G.P.t + '" x2="' + p.x.toFixed(1) + '" y2="' + (G.P.t + G.ih) +
      '" stroke="' + css('--ink') + '" stroke-width="1" opacity=".3"/>' +
      '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="6.5" fill="none" stroke="' + p.col + '" stroke-width="2"/>';
    var rows = [['放大倍率', s.b > 0 ? fcB(s.b) : '∞'], ['物距', s.b > 0 ? fcDist(s.obj) + '（到第 1 面）' : '∞'],
                ['物像距', s.b > 0 && s.D != null ? fcDist(s.D) : '∞'], ['工作光圈', 'F/' + s.F.toFixed(3)],
                ['画幅平均', s.m.toFixed(3)], ['按像高平均', s.hm.toFixed(3)], ['计算', (FC.data[p.id] || {}).src || '—'],
                ['光圈', (FC.data[p.id] || {}).ap === 'file' ? '近摄按文件给的工作 F' : '按实物光阑固定']];
    var exd = (FC.data[p.id] || {}).ex;
    if (exd && s.b > exd[0] * (1 + 1e-6)) rows.push(['外推', '文件组态以外，浮动量是假设的']);
    tip.innerHTML = '<b><span class="sw" style="background:' + p.col + '"></span>' + esc(fcName(p.id)) + '</b>' +
      rows.map(function (r) { return r[0] + ' <i>' + esc(r[1]) + '</i>'; }).join('<br>');
    tip.hidden = false;
    var body = tip.parentNode, bw = body.clientWidth, x = p.x / hit.k, y = p.y / hit.k;
    var tw = tip.offsetWidth, th = tip.offsetHeight;
    var left = x + 14 + tw > bw ? x - 14 - tw : x + 14;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = Math.max(4, Math.min(y - th / 2, body.clientHeight - th - 4)) + 'px';
  }
  $('fcPlot').addEventListener('pointermove', function (ev) { fcHover(fcNearest(ev)); });
  $('fcPlot').addEventListener('pointerleave', function () { fcHover(null); });
  $('fcPlot').addEventListener('click', function (ev) {
    var hit = fcNearest(ev);
    if (!hit) return;
    var d = FC.data[hit.p.id];
    FC.pin = { id: hit.p.id, i: d.st.indexOf(hit.p.s) };
    fcHover(hit); fcDetail();
  });

  /* 点选的那个状态：逐视场 T / S */
  function fcDetail() {
    var box = $('fcDetail'), pn = FC.pin, d = pn && FC.data[pn.id], s = d && d.st[pn.i];
    if (!s || FC.ids.indexOf(pn.id) < 0) { box.innerHTML = ''; return; }
    var h = d.h, row = function (lab, arr) {
      return '<tr><th>' + lab + '</th>' + arr.map(function (v) { return '<td>' + (v == null ? '—' : v.toFixed(3)) + '</td>'; }).join('') + '</tr>';
    };
    box.innerHTML = '<div class="cap"><span class="sw" style="background:' + fcColor(pn.id) + '"></span><b>' + esc(fcName(pn.id)) + '</b>' +
      '<span>' + (s.b > 0 ? fcB(s.b) + ' · 物距 ' + fcDist(s.obj) : '∞') + ' · 工作 F/' + s.F.toFixed(3) + ' · 画幅平均 ' + s.m.toFixed(3) + '</span>' +
      '<span style="color:var(--ink-3)">逐视场 MTF @' + d.freq + ' lp/mm · ' + esc(d.src) + ' 计算</span></div>' +
      '<table><tr><th>像高 mm</th>' + h.map(function (v) { return '<th>' + v.toFixed(1) + '</th>'; }).join('') + '</tr>' +
      row('子午 T', s.T) + row('弧矢 S', s.S) + row('(T+S)/2', s.T.map(function (t, i) { return (t + s.S[i]) / 2; })) + '</table>';
  }

  /* ---- 导出 CSV ---- */
  $('fcCsv').addEventListener('click', function () {
    var ids = FC.ids.filter(function (id) { return FC.data[id]; });
    if (!ids.length) { flashBtn(this, '还没有数据'); return; }
    var h = FC.data[ids[0]].h, out = ['lens,source,beta,obj_to_S1_mm,obj_to_image_mm,working_F,efl,focus_travel_mm,frame_mean_MTF_30lpmm,height_mean_MTF_30lpmm,cam_interpolated,extrapolated,' +
      h.map(function (v) { return 'T@' + v; }).join(',') + ',' + h.map(function (v) { return 'S@' + v; }).join(',')];
    ids.forEach(function (id) {
      var d = FC.data[id], q = function (s) { return '"' + String(s).replace(/"/g, '""') + '"'; };
      d.st.forEach(function (s) {
        var ci = (d.iv || []).some(function (r) { return s.b > r[0] * (1 + 1e-6) && s.b < r[1] * (1 - 1e-6); }) ? 1 : 0;   // 插值区间内部的点
        var xe = d.ex && s.b > d.ex[0] * (1 + 1e-6) ? 1 : 0;                                                            // 外推的点
        out.push([q(fcName(id)), q(d.src), s.b, s.b > 0 ? s.obj : 'inf', s.b > 0 && s.D != null ? s.D : 'inf', s.F, s.efl, s.s, s.m, s.hm, ci, xe]
          .concat(s.T, s.S).join(','));
      });
    });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + out.join('\r\n') + '\r\n'], { type: 'text/csv' }));
    a.download = 'MTF_30lpmm_vs_magnification.csv'; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    flashBtn(this, '已导出 ✓', true);
  });

  /* ================= 启动 ================= */
  renderBrandList();
  renderLensList($('brand').value);
  var saved = readHash();
  if (!restoreHash(saved)) {
    // 地址里没有状态（直接打开网站）：随机抽一颗，不再总是目录最顶上那颗
    var first = randomLensId(null) || (LENSDB.index[0] && LENSDB.index[0].id) || '55za';
    syncLensSelects(first);
    loadLens(first);
    histBase();
  }
  syncFMode();
  renderWL();
  // 同步载入（单文件版）时 restore 已排过一次重算；这里只算一次，提示（如「库更新过」）才不会马上被下一次清掉。
  // 镜头还在下载（静态站）就先不算：空处方算一遍只会把排队的提示吃掉，下载完的回调自己会算
  mtfWarm();                  // MTF 的 Worker 池先备着（取源码是异步的，这一次同步的首算还在主线程；之后的重算走多线程）
  if (!lensPending) { clearTimeout(timer); compute(); }

  /* ================= 实拍模拟宿主桥接（供 src/shot/shot-ui.js 调用） ================= */
  function shotBuildCurrentRec(st) {
    var base = (state.libId && (LENSCACHE[state.libId] || LENSDB.inline[state.libId]))
      || (state.imp && IMPREC) || {};
    var rec = {};
    try { rec = JSON.parse(JSON.stringify(base)); } catch (e) { rec = Object.assign({}, base); }
    rec.tx = st.tx;
    rec.stop = st.stop;
    rec.fno = st.fno;
    rec.fov = st.fov;
    rec.fmode = st.fmode;
    rec.apmode = st.apmode;
    rec.aim = !!st.aim;
    rec.objd = isFinite(st.objd) ? st.objd : null;
    rec.wl = state.wl.map(function (w) { return [String(w.nm), String(w.w), w.c]; });
    rec.pri = state.pri;
    rec.cfgs = state.cfgs ? JSON.parse(JSON.stringify(state.cfgs)) : null;
    rec.cfgs0 = state.cfgs0 ? JSON.parse(JSON.stringify(state.cfgs0)) : null;
    rec.T0 = state.T0 ? state.T0.slice() : null;
    rec.zoomcam = state.zoomcam || null;
    rec.sdDraw = state.sdDraw ? state.sdDraw.slice() : null;
    rec.sdAp = state.sdAp ? state.sdAp.slice() : null;
    rec.vigH = state.vigH ? state.vigH.slice() : null;
    rec.vigAuto = state.vigAuto ? JSON.parse(JSON.stringify(state.vigAuto)) : null;
    rec.vigCoord = state.vigCoord || null;
    return rec;
  }
  function shotGetCurrentLens() {
    var st = (cur && cur.st) || readState();
    var sys = cur && cur.sys;
    var opt = cur && cur.opt;
    if (!sys || !opt) {
      var p = OPT.parsePrescription(st.tx);
      if (p.surfaces.length < 2) return null;
      var stopIdx = Math.min(st.stop - 1, p.surfaces.length - 1);
      opt = {
        lambdas: st.wl.map(function (x) { return { nm: x.nm, w: x.w }; }), primary: st.primary, stopIdx: stopIdx,
        apertureMode: st.apmode, fno: st.fno, epd: st.fno, rayAiming: st.aim,
        maxFov: st.fov, defocus: st.defoc, nGrid: st.ngrid, nField: st.nfield,
        freqs: st.freqs, nRayViz: st.nviz, nFieldViz: st.nfviz, colorBy: st.colorby, mtfMode: st.mtfmode,
        objDist: st.objd, sdDraw: state.sdDraw ? state.sdDraw.slice() : null, sdAp: state.sdAp ? state.sdAp.slice() : null
      };
      sys = OPT.buildSystem(p.surfaces, opt);
    }
    var optCopy = Object.assign({}, opt, {
      lambdas: opt.lambdas ? opt.lambdas.map(function (x) { return { nm: x.nm, w: x.w }; }) : [{ nm: 546.1, w: 1 }],
      sdDraw: opt.sdDraw ? opt.sdDraw.slice() : null,
      sdAp: opt.sdAp ? opt.sdAp.slice() : null
    });
    var entry = state.libId ? idxEntry(state.libId) : null;
    var name = entry ? entry.name : (state.imp && IMPREC ? (IMPREC.name || IMPREC.title || '导入的镜头') : '自定义处方');
    return {
      id: state.libId || (state.imp ? '__imported__' : '__custom__'),
      name: name,
      brand: entry ? brandOf(entry) : '',
      origin: (entry && entry.origin) || '',
      entry: entry || null,
      cfgIdx: state.cfg || 0,
      sys: sys,
      opt: optCopy,
      rec: shotBuildCurrentRec(st),
      st: st
    };
  }
  function shotListCatalog() {
    return LENSDB.index.map(function (e) {
      return Object.assign({}, e, { brand: brandOf(e) });
    });
  }
  function shotLoadLensById(id, cfgIdx) {
    return new Promise(function (resolve, reject) {
      getLens(id, function (err, L) {
        if (err) { reject(err); return; }
        var e = idxEntry(id);
        var ci = (L.cfgs && L.cfgs.length) ? Math.min(Math.max(cfgIdx | 0, 0), L.cfgs.length - 1) : 0;
        var P = cmpPrep(L, ci, { wl: '', freqs: [10, 30], mode: 'diff', ngrid: 16, nfield: 6, vigFile: false });
        if (!P || !P.sys) { reject(new Error('镜头处方解析失败：' + id)); return; }
        resolve({
          id: id,
          name: (e && e.name) || L.name || id,
          brand: e ? brandOf(e) : '',
          origin: (e && e.origin) || '',
          entry: e || null,
          cfgIdx: ci,
          sys: P.sys,
          opt: P.opt,
          rec: L
        });
      });
    });
  }
  function shotDrawMiniLayout(svgEl, sys, opt) {
    var svg = typeof svgEl === 'string' ? $(svgEl) : svgEl;
    if (!svg || !sys || !opt) return;
    try {
      var o2 = Object.assign({}, opt, { nRayViz: 3, nFieldViz: 3, colorBy: 'field' });
      var L = OPT.layoutGeometry(sys, o2);
      var fieldCols = fieldRamp(L.fields.length || 3);
      var inkC = css('--ink'), ink3 = css('--ink-3');
      var glass = css('--glass'), glass2 = css('--glass-2'), gstroke = css('--glass-stroke');
      var minZ = 1e9, maxZ = -1e9, maxY = 0;
      L.elements.forEach(function (e) {
        e.front.concat(e.back).forEach(function (p) {
          minZ = Math.min(minZ, p[0]); maxZ = Math.max(maxZ, p[0]); maxY = Math.max(maxY, Math.abs(p[1]));
        });
      });
      L.bundles.forEach(function (b) {
        b.rays.forEach(function (r) {
          r.forEach(function (p) { minZ = Math.min(minZ, p[0]); maxZ = Math.max(maxZ, p[0]); maxY = Math.max(maxY, Math.abs(p[1])); });
        });
      });
      if (!isFinite(minZ) || minZ > maxZ) { svg.innerHTML = ''; return; }
      maxZ = Math.max(maxZ, sys.zImg); minZ = Math.min(minZ, L.zEnter);
      maxY = Math.max(maxY, (sys.epd || 10) / 2, 1) * 1.16;
      var padZ = (maxZ - minZ) * 0.05 + 1;
      var W = maxZ - minZ + 2 * padZ, H = 2 * maxY;
      var PX = 320, PY = 128;
      var scale = Math.min((PX - 12) / W, (PY - 12) / H);
      var xoff = (PX - W * scale) / 2;
      var X = function (z) { return xoff + (z - minZ + padZ) * scale; };
      var Y = function (y) { return PY / 2 - y * scale; };
      var P = function (z, y) { return X(z).toFixed(2) + ' ' + Y(y).toFixed(2); };
      var g = [];
      g.push('<line x1="' + X(-(L.lead || 0)).toFixed(2) + '" y1="' + Y(0).toFixed(2) + '" x2="' + X(sys.zImg).toFixed(2) + '" y2="' + Y(0).toFixed(2) +
        '" stroke="' + ink3 + '" stroke-width="0.8" stroke-dasharray="5 3" opacity=".55"/>');
      g.push('<g stroke="' + gstroke + '" stroke-width="0.95" stroke-linejoin="round">');
      L.elements.forEach(function (e) {
        var d = 'M' + e.front.map(function (p) { return P(p[0], p[1]); }).join(' L') +
          ' L' + e.back.slice().reverse().map(function (p) { return P(p[0], p[1]); }).join(' L') + ' Z';
        g.push('<path d="' + d + '" fill="' + (e.cemented ? glass2 : glass) + '" fill-opacity=".9"/>');
      });
      g.push('</g>');
      L.bundles.forEach(function (b) {
        var c = fieldCols[b.fi] || fieldCols[fieldCols.length - 1];
        g.push('<g fill="none" stroke="' + c + '" stroke-width="0.8" stroke-opacity=".82">');
        b.rays.forEach(function (r) {
          g.push('<path d="' + r.map(function (p, j) { return (j ? 'L' : 'M') + P(p[0], p[1]); }).join(' ') + '"/>');
        });
        g.push('</g>');
      });
      var si = o2.stopIdx, zs = sys.zVertex[si];
      if (zs !== undefined) {
        var hs = (sys.surfaces[si] && sys.surfaces[si].sd) || (L.sdStop > 0 && Math.max(L.sdStop, (L.maxR && L.maxR[si]) || 0))
          || (L.drawSd && L.drawSd[si]) || Math.max(((L.maxR && L.maxR[si]) || 1) * 1.05, (sys.epd || 2) / 2);
        g.push('<line x1="' + X(zs).toFixed(2) + '" y1="' + Y(hs).toFixed(2) + '" x2="' + X(zs).toFixed(2) + '" y2="' + Y(hs * 1.32 + 0.4).toFixed(2) + '" stroke="' + inkC + '" stroke-width="1.6"/>');
        g.push('<line x1="' + X(zs).toFixed(2) + '" y1="' + Y(-hs).toFixed(2) + '" x2="' + X(zs).toFixed(2) + '" y2="' + Y(-hs * 1.32 - 0.4).toFixed(2) + '" stroke="' + inkC + '" stroke-width="1.6"/>');
      }
      var ih = maxY * 0.65;
      g.push('<line x1="' + X(sys.zImg).toFixed(2) + '" y1="' + Y(ih).toFixed(2) + '" x2="' + X(sys.zImg).toFixed(2) + '" y2="' + Y(-ih).toFixed(2) + '" stroke="' + inkC + '" stroke-width="1.6"/>');
      svg.setAttribute('viewBox', '0 0 ' + PX + ' ' + PY);
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      svg.innerHTML = g.join('');
    } catch (e) {
      svg.innerHTML = '';
    }
  }
  if ($('shotBtn')) {
    $('shotBtn').addEventListener('click', function () {
      if (window.SHOT_UI && SHOT_UI.open) SHOT_UI.open();
    });
  }
  window.LENSBENCH_SHOT_HOST = {
    getCurrentLens: shotGetCurrentLens,
    listCatalog: shotListCatalog,
    loadLensById: shotLoadLensById,
    getOPT: function () { return OPT; },
    getLENSIO: function () { return LENSIO; },
    drawMiniLayout: shotDrawMiniLayout
  };

  if (window.ResizeObserver) {
    var roW = 0, roT = null;
    new ResizeObserver(function (en) {
      var w = Math.round(en[0].contentRect.width);
      if (w === roW) return;                     // 只认宽度变化
      roW = w;
      clearTimeout(roT);
      roT = setTimeout(function () { if (last) { renderLayout(); renderMTF(); renderAber(); renderRI(); renderFan(); } }, 130);
    }).observe(document.querySelector('.viewcol'));
  }
})();
