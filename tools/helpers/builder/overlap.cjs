// overlap.cjs — HARD-детекция перекрытий (порт builder/overlap.py v3.2.1).
'use strict';
const { pyFixed, pyRound, pySum } = require("../numfmt.cjs");
const { _composite, _contrast, _parse } = require("./qa.cjs");
const { HARD_1LINE, HARD_TOL, estimateNeed, ptPerPx, textW, _list } = require("./textfit.cjs");

const MIN_AREA = 400;
const MIN_FRAC = 0.05;
const IMG_MIN_FRAC = 0.25;
const CANVAS_BG = 0.60;
// Покрытие плашкой bounds текста: инсет-раскладки кладут бокс на пару px внутрь.
const CONTAIN_TOL_PX = 2;
// Сколько глифам дали выйти за край плашки без срабатывания (антиалиас-шум).
const SPILL_TOL_PX = 3;

const _obj = (x) => (x !== null && typeof x === "object" && !Array.isArray(x));

function _spillOver(el) {
  const [needPt, boxPt] = estimateNeed(el);
  const sizes = [];
  for (const p of _list(el.paragraphs)) {
    if (!_obj(p)) continue;
    for (const r of _list(p.runs)) {
      if (_obj(r)) sizes.push(r.sz || 14);
    }
  }
  if (!sizes.length) return false;
  const lineH = Math.max(...sizes) * 1.25;
  const lines = Math.max(1, pyRound(needPt / lineH));
  const tol = lines <= 1 ? HARD_1LINE : HARD_TOL;
  return needPt > boxPt * tol + 1;
}

function _effBox(el) {
  const [x, y, w, h] = el.bounds;
  if (el.type !== "text") return [x, y, x + w, y + h];
  const paras = _list(el.paragraphs).filter(_obj);
  const runsAll = [];
  for (const p of paras) {
    for (const r of _list(p.runs)) {
      if (_obj(r) && String(r.text || "").trim()) runsAll.push(r);
    }
  }
  if (!runsAll.length) return [x, y, x, y];
  const maxSz = Math.max(...runsAll.map((r) => r.sz || 14));
  const [needPt, , , nLines] = estimateNeed(el);
  let glyphH;
  if (_spillOver(el)) {
    glyphH = needPt / ptPerPx();
  } else {
    const lineH = maxSz * 1.25;
    glyphH = ((Math.max(nLines, 1) - 1) * lineH + maxSz * 0.85) / ptPerPx();
  }
  const effH = glyphH < h ? Math.min(h, glyphH) : h + (glyphH - h);
  const anchor = el.anchor || "t";
  let y0;
  if (anchor === "ctr") y0 = y + (h - effH) / 2;
  else if (anchor === "b") y0 = y + h - effH;
  else y0 = y;
  let gx0 = null, gx1 = null;
  for (const p of paras) {
    const runs = _list(p.runs).filter((r) => _obj(r) && String(r.text || "").trim());
    if (!runs.length) continue;
    const sz = Math.max(...runs.map((r) => r.sz || 14));
    const bold = runs.some((r) => r.b);
    let pwPt = 0.0;
    for (const r of runs) {
      // Шрифтозависимая оценка (метрики семейства + консервативный запас для
      // шрифтов вне таблицы) — ранее generic-константы без имени шрифта
      // систематически недооценивали ширину.
      pwPt += textW(String(r.text), r.sz || sz, !!(r.b) || bold, r.font);
    }
    const pw = Math.min(w, pwPt / ptPerPx()) + 10;
    const align = p.align || "l";
    let px0;
    if (align === "ctr") px0 = x + (w - pw) / 2;
    else if (align === "r") px0 = x + w - pw;
    else px0 = x;
    gx0 = gx0 === null ? px0 : Math.min(gx0, px0);
    gx1 = gx1 === null ? px0 + pw : Math.max(gx1, px0 + pw);
  }
  return [gx0, y0, gx1, y0 + effH];
}

function _label(el) {
  for (const p of _list(el.paragraphs)) {
    if (!_obj(p)) continue;
    const t = _list(p.runs).map((r) => (_obj(r) ? String(r.text ?? "") : "")).join("").trim();
    if (t) return [...t].slice(0, 30).join("");
  }
  return "";
}

function _isBgImage(el) {
  const [x, y, w, h] = el.bounds;
  return el.bleed === true || (w * h) >= 1280 * 720 * CANVAS_BG;
}

// Внутренняя («своя») плашка текста: минимальная по площади фигура, целиком
// покрывающая bounds бокса. bleed-подложки и холсто-масштабные панели не
// считаются карточками — вылезание за них не дефект композиции карточек.
function _containerOf(t, shapes) {
  const [x, y, w, h] = t.bounds;
  let best = null;
  let bestArea = null;
  for (let i = 0; i < shapes.length; i++) {
    const sh = shapes[i];
    const [sx, sy, sw, shh] = sh.bounds;
    const area = sw * shh;
    if (area >= 1280 * 720 * CANVAS_BG) continue;
    if (sx <= x + CONTAIN_TOL_PX && sy <= y + CONTAIN_TOL_PX &&
        sx + sw >= x + w - CONTAIN_TOL_PX && sy + shh >= y + h - CONTAIN_TOL_PX &&
        area > w * h * 1.05) {
      if (bestArea === null || area < bestArea) { best = { el: sh, idx: i }; bestArea = area; }
    }
  }
  return best;
}

function _fixHint(elA, elB, aid, bid, ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  const bLower = elB.bounds[1] > elA.bounds[1];
  let shift = Math.trunc(bLower ? (ay1 - by0) : (by1 - ay0));
  if (shift <= 0) shift = Math.trunc(ay1 - ay0);
  const spillA = _spillOver(elA), spillB = _spillOver(elB);
  if (spillA || spillB) {
    const uid = spillA ? aid : bid;
    return `у «${uid}» глифы вылезают за бокс: НЕ растите h вниз — default: сдвиньте верхний бокс ВВЕРХ на ${shift}px (y → y−${shift}) или уменьшите sz верхнего текста`;
  }
  return `default: сдвиньте верхний бокс ВВЕРХ на ≥${shift}px (y → y−${shift}) или уменьшите его sz`;
}

function _shapeFillRgb(el, bgRgb) {
  const f = el.fill;
  if (!_obj(f) || f.none === true) return null;
  let cols = [];
  if (typeof f.solid === "string") cols = [f.solid];
  else if (_obj(f.gradient)) {
    cols = _list(f.gradient.stops).filter((s) => Array.isArray(s) && s.length === 2 && typeof s[1] === "string").map((s) => s[1]);
  }
  const parsed = cols.map(_parse).filter(Boolean);
  if (!parsed.length) return null;
  if (Math.max(...parsed.map((p) => p[3])) < 0.20 * 255) return null;
  const comp = parsed.map((p) => _composite(p, bgRgb));
  return [0, 1, 2].map((i) => pyRound(pySum(comp.map((c) => c[i])) / comp.length));
}

function _pageBgRgb(item, underlays) {
  const bg = item.spec.background || {};
  if (bg.type === "solid" && typeof bg.color === "string") {
    const p = _parse(bg.color);
    if (p) return _composite(p, [0, 0, 0]);
  }
  if (bg.type === "gradient") {
    let cols = _list((bg.gradient || {}).stops).filter((s) => Array.isArray(s) && s.length === 2 && typeof s[1] === "string").map((s) => _parse(s[1]));
    cols = cols.filter(Boolean);
    if (cols.length) {
      const comp = cols.map((c) => _composite(c, [0, 0, 0]));
      return [0, 1, 2].map((i) => pyRound(pySum(comp.map((c) => c[i])) / comp.length));
    }
  }
  if (underlays && underlays[item.file] !== undefined) return underlays[item.file];
  return [255, 255, 255];
}

function _firstTextRgb(el) {
  for (const p of _list(el.paragraphs)) {
    if (!_obj(p)) continue;
    for (const r of _list(p.runs)) {
      if (_obj(r) && String(r.text || "").trim()) {
        const c = r.color;
        if (typeof c === "string") return _parse(c);
      }
    }
  }
  return null;
}

function overlapCheck(pages, underlays = null, inheritedByPage = null) {
  const hard = [], warn = [];
  for (const item of pages) {
    const ownEls = _list(item.spec.elements).filter((e) => _obj(e) && Array.isArray(e.bounds) && e.bounds.length === 4);
    const ownSet = new Set(ownEls);
    const inheritedEls = _list(inheritedByPage && inheritedByPage[item.file])
      .filter((e) => _obj(e) && Array.isArray(e.bounds) && e.bounds.length === 4)
      .map((e, en) => ({ ...e, id: `inherited:${e.id || e.name || en + 1}` }));
    const els = [...inheritedEls, ...ownEls];
    const texts = els.map((e, en) => [`el${en}`, e]).filter(([, e]) => e.type === "text");
    const images = els.map((e, en) => [`el${en}`, e]).filter(([, e]) => e.type === "image" && !_isBgImage(e));
    const boxes = els.map((el, en) => [el.id || `#${en + 1}`, el, _effBox(el)]);
    const textSet = new Set(texts.map(([, e]) => e));
    const imageSet = new Set(images.map(([, e]) => e));

    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const [aid, elA, a] = boxes[i];
        const [bid, elB, b] = boxes[j];
        if (!ownSet.has(elA) && !ownSet.has(elB)) continue;
        if (elA.bleed === true || elB.bleed === true) continue;
        const isTextPair = textSet.has(elA) && textSet.has(elB);
        const isTextImage = (textSet.has(elA) !== textSet.has(elB)) && (imageSet.has(elA) || imageSet.has(elB));
        const isImagePair = imageSet.has(elA) && imageSet.has(elB);
        if (!(isTextPair || isTextImage || isImagePair)) continue;
        const ix0 = Math.max(a[0], b[0]), iy0 = Math.max(a[1], b[1]);
        const ix1 = Math.min(a[2], b[2]), iy1 = Math.min(a[3], b[3]);
        const iw = ix1 - ix0, ih = iy1 - iy0;
        if (iw <= 0 || ih <= 0) continue;
        const inter = iw * ih;
        const areaA = (a[2] - a[0]) * (a[3] - a[1]);
        const areaB = (b[2] - b[0]) * (b[3] - b[1]);
        const small = Math.min(areaA, areaB);
        const frac = small ? inter / small : 0;
        if (isImagePair) {
          const contain = frac >= 0.90;
          if (!contain && frac >= IMG_MIN_FRAC && inter >= MIN_AREA) {
            warn.push(`${item.file}: декор «${aid}» частично наезжает на «${bid}» (${pyFixed(iw, 0)}×${pyFixed(ih, 0)}px, ${pyFixed(frac * 100, 0)}% меньшего) — если это не задуманная композиция, разведите (править не обязательно)`);
          }
          continue;
        }
        if (inter < MIN_AREA || frac < MIN_FRAC) continue;
        const alab = _label(elA), blab = _label(elB);
        const hint = _fixHint(elA, elB, aid, bid, ...a, ...b);
        if (isTextImage) {
          const imgId = imageSet.has(elA) ? aid : bid;
          const txtId = imageSet.has(elA) ? bid : aid;
          hard.push({ page: item.file, el: txtId,
                      action: "разведите текст и картинку",
                      msg: `[HARD] текст «${alab || blab}» (${txtId}) перекрыт картинкой (${imgId}) на ${pyFixed(iw, 0)}×${pyFixed(ih, 0)}px (${pyFixed(frac * 100, 0)}% меньшего) — ${hint}` });
        } else {
          hard.push({ page: item.file, el: aid,
                      action: "разведите боксы",
                      msg: `[HARD] текст «${alab}» (${aid}) наезжает на «${blab}» (${bid}) — пересечение ${pyFixed(iw, 0)}×${pyFixed(ih, 0)}px (${pyFixed(frac * 100, 0)}% меньшего); ${hint}` });
        }
      }
    }

    for (const [si, sh] of els.map((e, en) => [en, e]).filter(([, e]) => e.type === "shape")) {
      const frgb = _shapeFillRgb(sh, _pageBgRgb(item, underlays));
      if (frgb === null || sh.bleed === true) continue;
      const [sx, sy, sw, shh] = sh.bounds;
      for (const [ti, t] of els.map((e, en) => [en, e]).filter(([, e]) => e.type === "text")) {
        if ((!ownSet.has(sh) && !ownSet.has(t)) || t.bleed === true) continue;
        const tb = _effBox(t);
        if (tb[0] === tb[2]) continue;
        const ix0 = Math.max(sx, tb[0]), iy0 = Math.max(sy, tb[1]);
        const ix1 = Math.min(sx + sw, tb[2]), iy1 = Math.min(sy + shh, tb[3]);
        const iw = ix1 - ix0, ih = iy1 - iy0;
        if (iw <= 0 || ih <= 0) continue;
        const inter = iw * ih;
        const garea = (tb[2] - tb[0]) * (tb[3] - tb[1]);
        if (garea <= 0 || inter < MIN_AREA || inter / garea < MIN_FRAC) continue;
        const tid = t.id || `#${ti + 1}`;
        const sid = sh.id || `#${si + 1}`;
        if (si > ti) {
          hard.push({ page: item.file, el: tid,
                      action: "отодвиньте фигуру от текста",
                      msg: `[HARD] текст «${_label(t)}» (${tid}) накрыт фигурой (${sid}) на ${pyFixed(iw, 0)}×${pyFixed(ih, 0)}px — фигура поверх текста; default: сдвиньте фигуру вправо/вниз за глифы текста (x ≥ ${pyRound(tb[2]) + 8} или y ≥ ${pyRound(tb[3]) + 8})` });
        } else {
          const trgb = _firstTextRgb(t);
          if (trgb !== null && trgb !== undefined) {
            const ratio = _contrast(frgb, trgb.slice(0, 3));
            if (ratio < 2.5) {
              const lum = 0.2126 * frgb[0] + 0.7152 * frgb[1] + 0.0722 * frgb[2];
              const anti = lum > 140 ? "#1A1A1A" : "#FFFFFF";
              hard.push({ page: item.file, el: tid,
                          action: `color→${anti}`,
                          msg: `[HARD] текст «${_label(t)}» (${tid}) сливается с фигурой под ним (${sid}, контраст ${pyFixed(ratio, 1)} < 2.5) — default: цвет текста → ${anti} или уберите/перекрасьте фигуру` });
            }
          }
        }
      }
    }

    // ——— Вписанность в свою плашку: глифы текста, вложенного в карточку,
    // обязаны оставаться внутри неё. Пары выше это не ловят (плашка и должна
    // лежать под своим текстом), а рендер-verify клипует только по краям
    // слайда — вылезание за карточку было невидимо для обоих слоёв проверки.
    const cardShapes = els.filter((e) => e.type === "shape" && e.bleed !== true);
    for (const [ti, t] of els.map((e, en) => [en, e]).filter(([, e]) => ownSet.has(e) && e.type === "text")) {
      if (t.bleed === true) continue;
      const c = _containerOf(t, cardShapes);
      if (!c) continue;
      const gx = _effBox(t);
      if (gx[0] === null || gx[2] <= gx[0]) continue;
      const [sx, sy, sw, shh] = c.el.bounds;
      const outR = gx[2] - (sx + sw);
      const outB = gx[3] - (sy + shh);
      const outL = sx - gx[0];
      const outT = sy - gx[1];
      const edges = [];
      if (outR > SPILL_TOL_PX) edges.push(`право на ${pyRound(outR)}px`);
      if (outB > SPILL_TOL_PX) edges.push(`низ на ${pyRound(outB)}px`);
      if (outL > SPILL_TOL_PX) edges.push(`лево на ${pyRound(outL)}px`);
      if (outT > SPILL_TOL_PX) edges.push(`верх на ${pyRound(outT)}px`);
      if (!edges.length) continue;
      const tid = t.id || `#${ti + 1}`;
      const sid = c.el.id || `#${c.idx + 1}`;
      const opts = [];
      if (outB > SPILL_TOL_PX && sy + shh + outB + 2 <= 720) opts.push(`увеличьте h плашки до ≥${pyRound(shh + outB + 2)}px`);
      if (outR > SPILL_TOL_PX && sx + sw + outR + 2 <= 1280) opts.push(`увеличьте w плашки до ≥${pyRound(sw + outR + 2)}px`);
      opts.push("уменьшите sz или сократите текст");
      hard.push({ page: item.file, el: tid,
                  action: `впишите текст внутрь плашки ${sid} (${edges.join(", ")})`,
                  msg: `[HARD] текст «${_label(t)}» (${tid}) вылезает за свою плашку (${sid}): ${edges.join(", ")} — ${opts.join(" ИЛИ ")}` });
    }

    for (const own of ownEls) {
      if (own.type !== "shape" || own.bleed === true) continue;
      const [x, y, w, h] = own.bounds;
      for (const inherited of inheritedEls) {
        if (inherited.type !== "shape" || inherited.shape !== own.shape || inherited.bleed === true) continue;
        const [sx, sy, sw, sh] = inherited.bounds;
        const iw = Math.max(0, Math.min(x + w, sx + sw) - Math.max(x, sx));
        const ih = Math.max(0, Math.min(y + h, sy + sh) - Math.max(y, sy));
        const overlapShare = iw * ih / Math.min(w * h, sw * sh);
        const similarSize = Math.max(w / sw, sw / w) <= 1.4 && Math.max(h / sh, sh / h) <= 1.4;
        if (overlapShare < 0.5 || !similarSize) continue;
        const eid = own.id || `bounds=[${own.bounds.map(String).join(", ")}]`;
        hard.push({ page: item.file, el: eid,
                    action: `уберите дублирующую фигуру — ${inherited.id} уже присутствует в layout`,
                    msg: `[HARD] фигура ${eid} дублирует унаследованную ${inherited.id} (${own.shape}, пересечение ${pyFixed(overlapShare * 100, 0)}%): элементы layout/master уже рендерятся и не должны создаваться повторно` });
      }
    }
  }
  return [hard, warn];
}

function overlapWarnings(pages) {
  return overlapCheck(pages)[1];
}

module.exports = { MIN_AREA, MIN_FRAC, IMG_MIN_FRAC, CANVAS_BG, CONTAIN_TOL_PX, SPILL_TOL_PX, overlapCheck, overlapWarnings, _effBox, _spillOver, _shapeFillRgb, _pageBgRgb, _containerOf };
