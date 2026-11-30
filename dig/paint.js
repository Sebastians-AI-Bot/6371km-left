/* Paints a dig world (see makeDig) as line-art with water filled in and
   oil as one smooth shape. draw() and drawOverlay() take the context's
   current transform as the map from window cells to device pixels, so
   the same painter serves the dig page and the cut on the globe.

   The painter keeps its own copy of the cells in a window of the world,
   `view` {W, H, x0, y0} (the world's own by default), and follow() slides
   it. The overlay holds only what digging changed against the untouched
   ground: holes in paper, water and oil in their colours, moved ground
   faint. It is for views too far out for the cells themselves. Changed
   chunks outside the window are drawn on it from sheets, canvases of
   8 × 8 chunks each. */
function makeDigPaint(S, colors, view) {
  "use strict";

  view = view || S.world;
  var CS = S.CS, W = view.W, H = view.H;
  var CW = Math.ceil(W / CS), CH = Math.ceil(H / CS), CB = CS * CS;
  var ox = Math.floor((view.x0 || 0) / CS) * CS, oy = Math.floor((view.y0 || 0) / CS) * CS;
  var mat = new Uint8Array(W * H), flag = new Uint8Array(W * H), shade = new Uint8Array(W * H);
  var base = new Uint8Array(W * H), body = new Int32Array(W * H);
  var dirty = new Uint8Array(CW * CH), edited = new Uint8Array(CW * CH);
  /* Cells of each dirty window chunk to paint again, chunk-local x0, y0,
     x1, y1 at chunk * 4. */
  var dirtyBox = new Int8Array(CW * CH * 4);
  var AIR = S.AIR, SAND = S.SAND, TOPSOIL = S.TOPSOIL, CLAY = S.CLAY, GRAVEL = S.GRAVEL;
  var STONE = S.STONE, WATER = S.WATER, OIL = S.OIL, MAGMA = S.MAGMA;
  var LOOSE = S.LOOSE, WET = S.WET, CRACK = S.CRACK;

  var C, P_INK, P_MID, P_FAINT, P_WATER, P_WET, P_PAPER, P_OIL, P_MAGMA, WATER_RGB;

  function pack(r, g, b, a) {
    return ((a << 24) | (Math.min(255, b) << 16) | (Math.min(255, g) << 8) | Math.min(255, r)) >>> 0;
  }
  function rgb(hex) {
    var v = parseInt(hex.slice(1), 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }
  function packHex(hex, a) {
    var c = rgb(hex);
    return pack(c[0], c[1], c[2], a == null ? 255 : a);
  }

  function setColors(c) {
    C = c;
    P_INK = packHex(c.ink); P_MID = packHex(c.mid); P_FAINT = packHex(c.faint);
    P_WATER = packHex(c.waterInk); P_WET = packHex(c.wet);
    P_PAPER = packHex(c.paper); P_OIL = packHex(c.oil); P_MAGMA = packHex(c.magma);
    WATER_RGB = rgb(c.water);
    catchUp();
    for (var c = 0; c < CW * CH; c++) {
      need(c, 0, 0, CS - 1, CS - 1);
      if (oilKind && oilKind[c] === SHAPE) oilDue[c] = 1;
    }
    sheets.forEach(function (sh) {
      for (var k = 0; k < SHEET * SHEET; k++) if (sh.has[k]) stale(sh.sx * SHEET + k % SHEET, sh.sy * SHEET + ((k / SHEET) | 0));
    });
  }

  function layer() {
    var cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    var c = cv.getContext("2d");
    var img = c.createImageData(W, H);
    return { cv: cv, ctx: c, img: img, px: new Uint32Array(img.data.buffer),
      due: [], over: false, box: [W, H, 0, 0] };
  }
  /* `cells` is the line-art over the fills, for views where a cell is
     a few pixels; closer in only the fills are blitted under strokes. */
  var cells = layer();
  var fills = layer();
  var overlay = layer();
  /* Water's alpha, and its alpha laid over itself as the line pixel
     over the fill pixel. */
  var WATER_A = 215, WATER_TWICE = 255 - Math.round((255 - WATER_A) * (255 - WATER_A) / 255);

  /* Each upload to a canvas has a cost of its own, so a layer's changed
     pixels go up only when it is drawn. Past MAX_DUE rects only their
     bounds are kept. */
  var MAX_DUE = 64;
  function due(l, x, y, w, h) {
    var b = l.box;
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x + w > b[2]) b[2] = x + w;
    if (y + h > b[3]) b[3] = y + h;
    if (l.due.length < MAX_DUE * 4) l.due.push(x, y, w, h);
    else l.over = true;
  }
  function upload(l) {
    var d = l.due, b = l.box;
    if (l.over) l.ctx.putImageData(l.img, 0, 0, b[0], b[1], b[2] - b[0], b[3] - b[1]);
    else for (var k = 0; k < d.length; k += 4) l.ctx.putImageData(l.img, 0, 0, d[k], d[k + 1], d[k + 2], d[k + 3]);
    d.length = 0;
    l.over = false;
    b[0] = W; b[1] = H; b[2] = b[3] = 0;
  }
  var SHEET = 8, SP = SHEET * CS, SHEET_BIAS = 1 << 22;
  var sheets = new Map(), queue = [];
  /* Chunks redrawn on the sheets per frame, oldest change first; the rest
     wait for later frames. */
  var TILES_PER_FRAME = 192;
  /* Far out only the overlay shows: window chunks that change go on the
     sheets like the rest and are copied in once the cells show again. */
  var far = false, behind = new Uint8Array(CW * CH);
  setColors(colors);

  function need(c, x0, y0, x1, y1) {
    var k = c * 4;
    if (!dirty[c]) {
      dirty[c] = 1;
      dirtyBox[k] = x0; dirtyBox[k + 1] = y0; dirtyBox[k + 2] = x1; dirtyBox[k + 3] = y1;
      return;
    }
    if (x0 < dirtyBox[k]) dirtyBox[k] = x0;
    if (y0 < dirtyBox[k + 1]) dirtyBox[k + 1] = y0;
    if (x1 > dirtyBox[k + 2]) dirtyBox[k + 2] = x1;
    if (y1 > dirtyBox[k + 3]) dirtyBox[k + 3] = y1;
  }

  function differs(i, j) {
    if (mat[i] !== mat[j]) return true;
    return body[i] !== body[j];
  }

  function open(m) {
    return m === AIR || m >= WATER;
  }

  function isFluid(m) {
    return m >= WATER;
  }

  function exposed(i, x, y) {
    return (x > 0 && open(mat[i - 1])) || (x < W - 1 && open(mat[i + 1])) ||
      (y > 0 && open(mat[i - W])) || (y < H - 1 && open(mat[i + W]));
  }

  function waterColor(i) {
    return waterTint(shade[i]);
  }

  function waterTint(sh) {
    var f = 1 + (sh - 128) / 128 * 0.03;
    return pack(WATER_RGB[0] * f | 0, WATER_RGB[1] * f | 0, WATER_RGB[2] * f | 0, WATER_A);
  }

  function hatch(m, i, x, y) {
    var f = flag[i];
    if (f & CRACK) return P_INK;
    if ((f & LOOSE) && m !== SAND) return shade[i] < 90 ? P_MID : 0;
    if (m === SAND) {
      if (f & WET) return shade[i] < 24 ? P_WATER : P_WET;
      return shade[i] < 14 ? P_FAINT : 0;
    }
    if (m === TOPSOIL) return shade[i] < 22 ? P_MID : 0;
    if (m === CLAY) return y % 4 === 0 ? P_MID : 0;
    if (m === GRAVEL) return shade[i] < 12 ? P_FAINT : 0;
    if (m === STONE) return (x + y) % 7 === 0 ? P_MID : 0;
    return 0;
  }

  function lineColor(i, x, y) {
    var m = mat[i];
    if (m === AIR || m === OIL) return 0;
    if (m === WATER) return waterColor(i);
    if (m === MAGMA) return P_MAGMA;
    if (exposed(i, x, y)) return P_INK;
    if ((x > 0 && differs(i, i - 1)) || (y > 0 && differs(i, i - W))) return P_INK;
    return hatch(m, i, x, y);
  }

  function changed(i, x, y) {
    if (!edited[((y / CS) | 0) * CW + ((x / CS) | 0)]) return 0;
    var m = mat[i];
    if (m === base[i]) return 0;
    if (m === AIR) return P_PAPER;
    if (m === WATER) return waterColor(i);
    if (m === OIL) return P_OIL;
    if (m === MAGMA) return P_MAGMA;
    return P_FAINT;
  }

  function paintRect(x0, y0, x1, y1) {
    var cp = cells.px, fp = fills.px, op = overlay.px;
    for (var y = y0; y <= y1; y++) {
      var row = y * W;
      for (var x = x0; x <= x1; x++) {
        var i = row + x, lc = lineColor(i, x, y);
        if (mat[i] === WATER) {
          fp[i] = lc;
          cp[i] = (lc & 0xffffff) | (WATER_TWICE << 24);
        } else {
          fp[i] = mat[i] === MAGMA ? P_MAGMA : (flag[i] & WET) ? P_WET : 0;
          cp[i] = lc || fp[i];
        }
        op[i] = changed(i, x, y);
        var oc = oilClass(mat[i]);
        if (oc !== oilSeen[i]) { oilChanged(x, y, oilSeen[i], oc); oilSeen[i] = oc; }
      }
    }
  }

  /* Copies window chunk (lx, ly) from the world, or with `box` (an array
     and offset into it) only those of its cells, chunk-local x0, y0, x1,
     y1. */
  function pull(lx, ly, box, k) {
    var c = ly * CW + lx, sl = S.ensure(ox / CS + lx, oy / CS + ly);
    var w = Math.min(CS, W - lx * CS), h = Math.min(CS, H - ly * CS);
    var j = ly * CS * W + lx * CS;
    behind[c] = 0;
    if (sl < 0 || !box) need(c, 0, 0, w - 1, h - 1);
    if (sl < 0) {
      for (var r = 0; r < h; r++, j += W) {
        mat.fill(STONE, j, j + w); base.fill(STONE, j, j + w);
        flag.fill(0, j, j + w); shade.fill(0, j, j + w); body.fill(0, j, j + w);
      }
      edited[c] = 0;
      return;
    }
    var x0 = 0, y0 = 0, x1 = w - 1, y1 = h - 1;
    if (box) {
      x0 = box[k]; y0 = box[k + 1];
      x1 = Math.min(x1, box[k + 2]); y1 = Math.min(y1, box[k + 3]);
      if (x1 < x0 || y1 < y0) return;
      need(c, x0, y0, x1, y1);
    }
    var sm = S.mat, sf = S.flag, ss = S.shade, sb = S.base, sy = S.body, n = x1 - x0 + 1;
    j += y0 * W + x0;
    for (var y = y0, i = (sl << 10) + y0 * CS + x0; y <= y1; y++, i += CS - n, j += W - n) {
      for (var x = 0; x < n; x++, i++, j++) {
        mat[j] = sm[i]; flag[j] = sf[i]; shade[j] = ss[i]; base[j] = sb[i]; body[j] = sy[i];
      }
    }
    edited[c] = S.isEdited(sl) ? 1 : 0;
  }

  function pullAll() {
    for (var ly = 0; ly < CH; ly++) for (var lx = 0; lx < CW; lx++) pull(lx, ly);
    S.pin(ox / CS, oy / CS, ox / CS + CW - 1, oy / CS + CH - 1);
  }

  /* Window chunk (lx, ly) moves to its sheet: its overlay pixels are
     cleared and it is drawn there now, so it does not blink. */
  function hide(lx, ly) {
    var c = ly * CW + lx, cx = ox / CS + lx, cy = oy / CS + ly;
    if (behind[c]) { stale(cx, cy); return; }
    behind[c] = 1;
    var w = Math.min(CS, W - lx * CS), h = Math.min(CS, H - ly * CS), j = ly * CS * W + lx * CS;
    for (var r = 0; r < h; r++, j += W) overlay.px.fill(0, j, j + w);
    due(overlay, lx * CS, ly * CS, w, h);
    tile(cx, cy, false);
  }

  function catchUp() {
    for (var c = 0; c < CW * CH; c++) {
      if (!behind[c]) continue;
      var lx = c % CW, ly = (c / CW) | 0;
      pull(lx, ly);
      tile(ox / CS + lx, oy / CS + ly, true);
    }
  }

  /* `isFar`: only the overlay is drawn (see drawOverlay). */
  function recolor(isFar) {
    isFar = !!isFar;
    if (far && !isFar) catchUp();
    far = isFar;
    var list = S.takeDirty(), box = S.dirtyBox, k;
    for (k = 0; k < list.length; k++) {
      var sl = list[k];
      if (!S.isLive(sl)) continue;
      var c = S.chunkOf(sl), lx = c.cx - ox / CS, ly = c.cy - oy / CS;
      if (lx >= 0 && ly >= 0 && lx < CW && ly < CH) {
        if (!far) pull(lx, ly, box, sl * 4);
        else if (S.isEdited(sl)) hide(lx, ly);
      } else if (S.isEdited(sl)) stale(c.cx, c.cy);
    }
    /* Each dirty box is painted with a cell's margin, as a cell's lines
       depend on its neighbours; each run of dirty chunks along a row goes
       up as one rect. */
    for (var cy = 0; cy < CH; cy++) {
      var cx = 0;
      while (cx < CW) {
        c = cy * CW + cx;
        if (!dirty[c]) { cx++; continue; }
        var ux0 = W, uy0 = H, ux1 = -1, uy1 = -1;
        for (; cx < CW && dirty[c]; cx++, c++) {
          dirty[c] = 0;
          k = c * 4;
          var x0 = Math.max(0, cx * CS + dirtyBox[k] - 1), y0 = Math.max(0, cy * CS + dirtyBox[k + 1] - 1);
          var x1 = Math.min(W - 1, cx * CS + dirtyBox[k + 2] + 1), y1 = Math.min(H - 1, cy * CS + dirtyBox[k + 3] + 1);
          paintRect(x0, y0, x1, y1);
          if (x0 < ux0) ux0 = x0;
          if (y0 < uy0) uy0 = y0;
          if (x1 > ux1) ux1 = x1;
          if (y1 > uy1) uy1 = y1;
        }
        var w = ux1 - ux0 + 1, h = uy1 - uy0 + 1;
        due(cells, ux0, uy0, w, h);
        due(fills, ux0, uy0, w, h);
        due(overlay, ux0, uy0, w, h);
      }
    }
  }

  /* Oil is drawn as one smooth shape: the cells are blurred into a field
     and its 0.5 contour traced with marching squares. Walls count as half
     oil so the shape meets them flush, and the fill is clipped to air and
     oil cells so it never covers the ground or the water.
     The shape is drawn a window chunk at a time onto tiles, small canvases
     of oilK pixels a cell with a cell of margin, so neighbouring tiles
     overlap and leave no seam. A tile is drawn again only when the cells
     near it change, the visible ones within OIL_BUDGET milliseconds a
     frame; chunks that are all oil are plain rects. */
  var WALL = 0.45, LEVEL = 0.5, OIL_BUDGET = 3;
  /* Tile margin, and the field's: the contour at a cell depends on cells
     up to three away. */
  var TM = 1, FM = TM + 3, FN = CS + 2 * FM;
  var NONE = 0, FULL = 1, SHAPE = 2;
  /* What each cell is to the oil: 1 oil, 2 air, 3 other fluid, 0 wall. */
  var oilSeen = new Uint8Array(W * H);
  var oilKind = new Uint8Array(CW * CH), oilDue = new Uint8Array(CW * CH);
  var oilTiles = new Array(CW * CH).fill(null), oilPool = [];
  var oilK = 4, oilTurn = 0;
  var oilF = new Float32Array(FN * FN), oilT = new Float32Array(FN * FN);
  var SQ_X = [0, 1, 1, 0], SQ_Y = [0, 0, 1, 1];

  function oilClass(m) {
    return m === OIL ? 1 : m === AIR ? 2 : m >= WATER ? 3 : 0;
  }

  /* Cell (x, y) became `now` to the oil from `was`: the tiles it reaches
     are drawn again if they hold oil or the cell is oil. */
  function oilChanged(x, y, was, now) {
    var cx0 = Math.max(0, ((x - FM) / CS) | 0), cx1 = Math.min(CW - 1, ((x + FM) / CS) | 0);
    var cy0 = Math.max(0, ((y - FM) / CS) | 0), cy1 = Math.min(CH - 1, ((y + FM) / CS) | 0);
    var oil = was === 1 || now === 1;
    for (var cy = cy0; cy <= cy1; cy++) {
      for (var cx = cx0; cx <= cx1; cx++) {
        var c = cy * CW + cx;
        if (oil || oilKind[c]) oilDue[c] = 1;
      }
    }
  }

  function dropTile(c) {
    if (oilTiles[c]) oilPool.push(oilTiles[c]);
    oilTiles[c] = null;
  }

  function blur3(a, b, w, h) {
    var x, y, k;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        k = y * w + x;
        b[k] = (a[x > 0 ? k - 1 : k] + a[k] + a[x < w - 1 ? k + 1 : k]) / 3;
      }
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        k = y * w + x;
        a[k] = (b[y > 0 ? k - w : k] + b[k] + b[y < h - 1 ? k + w : k]) / 3;
      }
    }
  }

  function buildTile(c) {
    oilDue[c] = 0;
    var lx = c % CW, ly = (c / CW) | 0, gx = lx * CS - FM, gy = ly * CS - FM;
    var f = oilF, x, y, k, m, any = false, full = true;
    for (y = 0; y < FN; y++) {
      for (x = 0; x < FN; x++) {
        var wx = gx + x, wy = gy + y;
        m = wx < 0 || wy < 0 || wx >= W || wy >= H ? STONE : mat[wy * W + wx];
        f[y * FN + x] = m === OIL ? 1 : open(m) ? 0 : WALL;
        if (m === OIL) any = true;
        else if (x >= FM - TM && x < FM + CS + TM && y >= FM - TM && y < FM + CS + TM) full = false;
      }
    }
    if (!any || full) {
      oilKind[c] = any ? FULL : NONE;
      dropTile(c);
      return;
    }
    oilKind[c] = SHAPE;
    var t = oilTiles[c] || (oilTiles[c] = oilPool.pop() || { cv: document.createElement("canvas"), k: 0 });
    var side = (CS + 2 * TM) * oilK;
    if (t.k !== oilK) { t.cv.width = t.cv.height = side; t.k = oilK; }
    var g = t.cv.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, side, side);
    g.setTransform(oilK, 0, 0, oilK, 0, 0);
    var clip = new Path2D(), d = FM - TM, n = CS + 2 * TM;
    for (y = 0; y < n; y++) {
      var run = -1;
      for (x = 0; x <= n; x++) {
        var cl = x < n ? oilClass(oilCell(gx + d + x, gy + d + y)) : 0;
        var bare = cl === 1 || cl === 2;
        if (bare && run < 0) run = x;
        else if (!bare && run >= 0) { clip.rect(run, y, x - run, 1); run = -1; }
      }
    }
    blur3(f, oilT, FN, FN);
    blur3(f, oilT, FN, FN);
    for (y = 0; y < FN; y++) {
      for (x = 0; x < FN; x++) {
        if (oilCell(gx + x, gy + y) === OIL && f[y * FN + x] < 0.6) f[y * FN + x] = 0.6;
      }
    }
    var p = new Path2D(), v = [0, 0, 0, 0];
    for (y = d - 1; y < d + n; y++) {
      var run2 = -1;
      for (x = d - 1; x < d + n; x++) {
        var inside = 0;
        for (k = 0; k < 4; k++) {
          v[k] = f[(y + SQ_Y[k]) * FN + x + SQ_X[k]];
          if (v[k] >= LEVEL) inside++;
        }
        if (inside === 4) { if (run2 < 0) run2 = x; continue; }
        if (run2 >= 0) { p.rect(run2 - d + 0.5, y - d + 0.5, x - run2, 1); run2 = -1; }
        if (!inside) continue;
        var first = true;
        for (k = 0; k < 4; k++) {
          var b = (k + 1) & 3, inA = v[k] >= LEVEL;
          var px = x - d + 0.5 + SQ_X[k], py = y - d + 0.5 + SQ_Y[k];
          if (inA) {
            if (first) { p.moveTo(px, py); first = false; } else p.lineTo(px, py);
          }
          if (inA !== (v[b] >= LEVEL)) {
            var q = (LEVEL - v[k]) / (v[b] - v[k]);
            var qx = px + q * (SQ_X[b] - SQ_X[k]), qy = py + q * (SQ_Y[b] - SQ_Y[k]);
            if (first) { p.moveTo(qx, qy); first = false; } else p.lineTo(qx, qy);
          }
        }
        p.closePath();
      }
      if (run2 >= 0) p.rect(run2 - d + 0.5, y - d + 0.5, d + n - run2, 1);
    }
    g.save();
    g.clip(clip);
    g.fillStyle = C.oil;
    g.fill(p);
    g.restore();
  }

  function oilCell(x, y) {
    return x < 0 || y < 0 || x >= W || y >= H ? STONE : mat[y * W + x];
  }

  function drawOil(ctx, v) {
    var scale = Math.min(v.sx, v.sy), k = 2;
    while (k < 8 && k < scale) k *= 2;
    if (k !== oilK) {
      oilK = k;
      for (var c = 0; c < CW * CH; c++) if (oilKind[c] === SHAPE) oilDue[c] = 1;
    }
    var cx0 = Math.max(0, Math.floor((v.x0 - TM) / CS)), cx1 = Math.min(CW - 1, Math.floor((v.x1 + TM) / CS));
    var cy0 = Math.max(0, Math.floor((v.y0 - TM) / CS)), cy1 = Math.min(CH - 1, Math.floor((v.y1 + TM) / CS));
    var due = [], cx, cy;
    for (cy = cy0; cy <= cy1; cy++) for (cx = cx0; cx <= cx1; cx++) if (oilDue[cy * CW + cx]) due.push(cy * CW + cx);
    var t0 = performance.now();
    for (var n = 0; n < due.length; n++) {
      if (n && performance.now() - t0 > OIL_BUDGET) break;
      buildTile(due[(oilTurn + n) % due.length]);
    }
    oilTurn += n;
    var rects = new Path2D(), anyFull = false;
    ctx.imageSmoothingEnabled = true;
    for (cy = cy0; cy <= cy1; cy++) {
      for (cx = cx0; cx <= cx1; cx++) {
        var kind = oilKind[cy * CW + cx];
        if (kind === FULL) { rects.rect(cx * CS, cy * CS, CS, CS); anyFull = true; }
        else if (kind === SHAPE) ctx.drawImage(oilTiles[cy * CW + cx].cv, cx * CS - TM, cy * CS - TM, CS + 2 * TM, CS + 2 * TM);
      }
    }
    if (anyFull) {
      ctx.fillStyle = C.oil;
      ctx.fill(rects);
    }
  }

  /* Cells under the canvas, and device pixels per cell across and down. */
  function viewOf(ctx) {
    var t = ctx.getTransform(), inv = t.inverse();
    var cw = ctx.canvas.width, ch = ctx.canvas.height;
    var xs = [0, cw, 0, cw], ys = [0, 0, ch, ch];
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (var k = 0; k < 4; k++) {
      var p = inv.transformPoint({ x: xs[k], y: ys[k] });
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
      y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
    }
    return {
      x0: Math.max(0, Math.floor(x0)), y0: Math.max(0, Math.floor(y0)),
      x1: Math.min(W, Math.ceil(x1)), y1: Math.min(H, Math.ceil(y1)),
      sx: Math.hypot(t.a, t.b), sy: Math.hypot(t.c, t.d)
    };
  }

  function blit(ctx, l, v) {
    if (v.x1 <= v.x0 || v.y1 <= v.y0) return;
    if (l.due.length) upload(l);
    ctx.imageSmoothingEnabled = Math.min(v.sx, v.sy) < 1;
    var w = v.x1 - v.x0, h = v.y1 - v.y0;
    ctx.drawImage(l.cv, v.x0, v.y0, w, h, v.x0, v.y0, w, h);
  }

  /* Edges between air and fluids stay unlined, as the fill shows them. */
  function edge(i, j) {
    if (!differs(i, j)) return false;
    var a = mat[i], b = mat[j];
    return !((a === AIR || isFluid(a)) && (b === AIR || isFluid(b)));
  }

  /* Close up the lines are stroked per cell, so they stay one pixel thin
     however far in the view goes. */
  function strokeLines(ctx, v, dpr) {
    var ink = new Path2D(), mid = new Path2D();
    var dMid = new Path2D(), dFaint = new Path2D(), dWater = new Path2D();
    for (var y = v.y0; y < v.y1; y++) {
      for (var x = v.x0; x < v.x1; x++) {
        var i = y * W + x, m = mat[i];
        if (x < W - 1 && edge(i, i + 1)) {
          ink.moveTo(x + 1, y);
          ink.lineTo(x + 1, y + 1);
        }
        if (y < H - 1 && edge(i, i + W)) {
          ink.moveTo(x, y + 1);
          ink.lineTo(x + 1, y + 1);
        }
        if (m === AIR || isFluid(m)) continue;
        var f = flag[i], sh = shade[i];
        if (f & CRACK) {
          if (sh & 1) { ink.moveTo(x, y); ink.lineTo(x + 1, y + 1); }
          else { ink.moveTo(x, y + 1); ink.lineTo(x + 1, y); }
          continue;
        }
        if ((f & LOOSE) && m !== SAND) {
          if (sh < 90) dMid.rect(x + 0.35, y + 0.35, 0.3, 0.3);
          continue;
        }
        if (m === SAND) {
          if (f & WET) { if (sh < 24) dWater.rect(x + 0.38, y + 0.38, 0.24, 0.24); }
          else if (sh < 14) dFaint.rect(x + 0.38, y + 0.38, 0.24, 0.24);
        } else if (m === TOPSOIL) {
          if (sh < 22) { mid.moveTo(x + 0.1, y + 0.5); mid.lineTo(x + 1.3, y + 0.5); }
        } else if (m === CLAY) {
          if (y % 4 === 0) { mid.moveTo(x, y); mid.lineTo(x + 1, y); }
        } else if (m === GRAVEL) {
          if (sh < 12) dFaint.rect(x + 0.38, y + 0.38, 0.24, 0.24);
        } else if (m === STONE) {
          if ((x + y) % 7 === 0) { mid.moveTo(x, y + 1); mid.lineTo(x + 1, y); }
        }
      }
    }
    var unit = dpr / ((v.sx + v.sy) / 2);
    ctx.save();
    ctx.lineCap = "butt";
    ctx.lineWidth = unit;
    ctx.strokeStyle = C.mid; ctx.stroke(mid);
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.2 * unit; ctx.stroke(ink);
    ctx.fillStyle = C.mid; ctx.fill(dMid);
    ctx.fillStyle = C.faint; ctx.fill(dFaint);
    ctx.fillStyle = C.waterInk; ctx.fill(dWater);
    ctx.restore();
  }

  /* Pixel layers until a cell is `vectorAt` CSS pixels, then strokes. */
  function draw(ctx, vectorAt) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var v = viewOf(ctx);
    if (Math.min(v.sx, v.sy) >= (vectorAt || 4) * dpr) {
      blit(ctx, fills, v);
      drawOil(ctx, v);
      strokeLines(ctx, v, dpr);
    } else {
      blit(ctx, cells, v);
      drawOil(ctx, v);
    }
  }

  function sheetOf(cx, cy, make) {
    var sx = Math.floor(cx / SHEET), sy = Math.floor(cy / SHEET);
    var key = (sx + SHEET_BIAS) * SHEET_BIAS * 4 + sy + SHEET_BIAS, sh = sheets.get(key);
    if (!sh && make) {
      sh = { sx: sx, sy: sy, cv: null, img: null, px: null, has: new Uint8Array(SHEET * SHEET),
        wait: new Uint8Array(SHEET * SHEET), shown: 0, x0: SP, y0: SP, x1: -1, y1: -1 };
      sheets.set(key, sh);
    }
    return sh;
  }

  /* A changed chunk outside the window, queued to be drawn again on its
     sheet from the world. */
  function stale(cx, cy) {
    var sh = sheetOf(cx, cy, true), k = (cy - sh.sy * SHEET) * SHEET + cx - sh.sx * SHEET;
    if (sh.wait[k]) return;
    sh.wait[k] = 1;
    queue.push(cx, cy);
  }

  /* Chunk (cx, cy) drawn on its sheet from the world, or cleared when the
     window shows it or the world no longer holds it. */
  function tile(cx, cy, clear) {
    var sh = sheetOf(cx, cy, !clear);
    if (!sh) return;
    var lx = cx - sh.sx * SHEET, ly = cy - sh.sy * SHEET, k = ly * SHEET + lx;
    sh.wait[k] = 0;
    var sl = clear ? -1 : S.slotAt(cx, cy);
    if (sl < 0 && !sh.has[k]) return;
    if (!sh.img) {
      sh.img = new ImageData(SP, SP);
      sh.px = new Uint32Array(sh.img.data.buffer);
    }
    var px = sh.px, sm = S.mat, sb = S.base, ss = S.shade, any = false;
    var j0 = ly * CS * SP + lx * CS;
    if (sl < 0) {
      for (var r = 0; r < CS; r++) px.fill(0, j0 + r * SP, j0 + r * SP + CS);
    } else {
      for (var y = 0, i = sl << 10; y < CS; y++) {
        for (var x = 0, j = j0 + y * SP; x < CS; x++, i++, j++) {
          var m = sm[i], v = 0;
          if (m !== sb[i]) { v = m === AIR ? P_PAPER : m === WATER ? waterTint(ss[i]) : m === OIL ? P_OIL : m === MAGMA ? P_MAGMA : P_FAINT; any = true; }
          px[j] = v;
        }
      }
    }
    if (any !== !!sh.has[k]) { sh.has[k] = any ? 1 : 0; sh.shown += any ? 1 : -1; }
    var x0 = lx * CS, y0 = ly * CS;
    if (x0 < sh.x0) sh.x0 = x0;
    if (y0 < sh.y0) sh.y0 = y0;
    if (x0 + CS > sh.x1) sh.x1 = x0 + CS;
    if (y0 + CS > sh.y1) sh.y1 = y0 + CS;
  }

  function flushSheets() {
    var n = Math.min(queue.length, TILES_PER_FRAME * 2), k;
    for (k = 0; k < n; k += 2) {
      var lx = queue[k] - ox / CS, ly = queue[k + 1] - oy / CS;
      tile(queue[k], queue[k + 1], !far && lx >= 0 && ly >= 0 && lx < CW && ly < CH);
    }
    queue.splice(0, n);
    sheets.forEach(function (sh, key) {
      if (sh.x1 < 0) return;
      if (!sh.shown) {
        sheets.delete(key);
        return;
      }
      if (!sh.cv) {
        sh.cv = document.createElement("canvas");
        sh.cv.width = SP;
        sh.cv.height = SP;
      }
      sh.cv.getContext("2d").putImageData(sh.img, 0, 0, sh.x0, sh.y0, sh.x1 - sh.x0, sh.y1 - sh.y0);
      sh.x0 = sh.y0 = SP;
      sh.x1 = sh.y1 = -1;
    });
  }

  function drawOverlay(ctx) {
    var v = viewOf(ctx);
    blit(ctx, overlay, v);
    flushSheets();
    var inv = ctx.getTransform().inverse(), cw = ctx.canvas.width, ch = ctx.canvas.height;
    var a = inv.transformPoint({ x: 0, y: 0 }), b = inv.transformPoint({ x: cw, y: ch });
    var vx0 = Math.min(a.x, b.x) + ox, vx1 = Math.max(a.x, b.x) + ox;
    var vy0 = Math.min(a.y, b.y) + oy, vy1 = Math.max(a.y, b.y) + oy;
    sheets.forEach(function (sh) {
      if (!sh.cv || !sh.shown) return;
      var x = sh.sx * SP, y = sh.sy * SP;
      if (x > vx1 || y > vy1 || x + SP < vx0 || y + SP < vy0) return;
      ctx.drawImage(sh.cv, x - ox, y - oy);
    });
  }

  function shiftPx(a, w, h, sx, sy) {
    var len = w - Math.abs(sx);
    if (len <= 0 || Math.abs(sy) >= h) { a.fill(0); return; }
    var d0 = Math.max(0, -sx), s0 = Math.max(0, sx), y;
    if (sy >= 0) {
      for (y = 0; y < h - sy; y++) a.copyWithin(y * w + d0, (y + sy) * w + s0, (y + sy) * w + s0 + len);
    } else {
      for (y = h - 1; y >= -sy; y--) a.copyWithin(y * w + d0, (y + sy) * w + s0, (y + sy) * w + s0 + len);
    }
  }

  /* Slides the window by whole chunks. */
  function slide(scx, scy) {
    var cx, cy, ccx = ox / CS, ccy = oy / CS;
    for (cy = 0; cy < CH; cy++) {
      for (cx = 0; cx < CW; cx++) {
        var nx = cx - scx, ny = cy - scy;
        if ((nx < 0 || ny < 0 || nx >= CW || ny >= CH) && edited[cy * CW + cx]) stale(ccx + cx, ccy + cy);
      }
    }
    ox += scx * CS;
    oy += scy * CS;
    ccx += scx;
    ccy += scy;
    for (cy = 0; cy < CH; cy++) {
      for (cx = 0; cx < CW; cx++) {
        var ox0 = cx + scx, oy0 = cy + scy;
        if (ox0 < 0 || oy0 < 0 || ox0 >= CW || oy0 >= CH) tile(ccx + cx, ccy + cy, true);
      }
    }
    var sx = scx * CS, sy = scy * CS;
    [mat, flag, shade, base, body, oilSeen].forEach(function (a) { shiftPx(a, W, H, sx, sy); });
    shiftPx(edited, CW, CH, scx, scy);
    shiftPx(dirty, CW, CH, scx, scy);
    shiftPx(dirtyBox, CW * 4, CH, scx * 4, scy);
    shiftPx(behind, CW, CH, scx, scy);
    [cells, fills, overlay].forEach(function (l) {
      shiftPx(l.px, W, H, sx, sy);
      due(l, 0, 0, W, H);
      l.over = true;
    });
    var tiles = new Array(CW * CH).fill(null);
    for (cy = 0; cy < CH; cy++) {
      for (cx = 0; cx < CW; cx++) {
        var tx = cx - scx, ty = cy - scy, t = oilTiles[cy * CW + cx];
        if (!t) continue;
        if (tx >= 0 && ty >= 0 && tx < CW && ty < CH) tiles[ty * CW + tx] = t;
        else oilPool.push(t);
      }
    }
    oilTiles = tiles;
    shiftPx(oilKind, CW, CH, scx, scy);
    shiftPx(oilDue, CW, CH, scx, scy);
    for (cy = 0; cy < CH; cy++) {
      for (cx = 0; cx < CW; cx++) {
        var px = cx + scx, py = cy + scy;
        if (px >= 0 && py >= 0 && px < CW && py < CH) continue;
        /* Entering chunks start blank to the oil, as do the tiles beside
           them, which reach into them. */
        var j = cy * CS * W + cx * CS, w = Math.min(CS, W - cx * CS), h = Math.min(CS, H - cy * CS);
        for (var r = 0; r < h; r++, j += W) oilSeen.fill(0, j, j + w);
        oilKind[cy * CW + cx] = NONE;
        oilTiles[cy * CW + cx] = null;
        for (var ny = Math.max(0, cy - 1); ny <= Math.min(CH - 1, cy + 1); ny++) {
          for (var nx = Math.max(0, cx - 1); nx <= Math.min(CW - 1, cx + 1); nx++) oilDue[ny * CW + nx] = 1;
        }
        pull(cx, cy);
      }
    }
    S.pin(ccx, ccy, ccx + CW - 1, ccy + CH - 1);
  }

  /* Keeps world cell (wx, wy) near the middle of the window. */
  function follow(wx, wy) {
    var scx = Math.round((wx - ox - W / 2) / CS);
    var scy = Math.round((wy - oy - H / 2) / CS);
    if (Math.abs(scx) < 2) scx = 0;
    if (Math.abs(scy) < 2) scy = 0;
    if (!scx && !scy) return false;
    slide(scx, scy);
    return true;
  }

  S.onReset(function () {
    sheets.clear();
    queue = [];
    pullAll();
  });
  pullAll();

  return {
    W: W, H: H, CS: CS,
    /* World cell at the window's top left corner. */
    origin: function () { return { x: ox, y: oy }; },
    follow: follow,
    recolor: recolor,
    draw: draw,
    drawOverlay: drawOverlay,
    setColors: setColors
  };
}
