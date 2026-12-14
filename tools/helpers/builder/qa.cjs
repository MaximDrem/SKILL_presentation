// qa.cjs — advisory WARN при build (порт builder/qa.py v3.2.1).
'use strict';
const fs = require("fs");
const path = require("path");
const { pyFixed, pyPercent0, pyRound, pySum } = require("../numfmt.cjs");
const { imageInfo } = require("../unpack/image.cjs");
const { CH255 } = require("./srgb_luma_table.cjs");
const { El } = require("../xml.cjs");
const { findL } = require("./xmlbuild.cjs");
const { textW, _wrap, ptPerPx } = require("./textfit.cjs");

const WARN_ALPHA = 0.06;
const GRAD_ALPHA_OK = 0.90;
const CONTRAST_MIN = 2.5;

function _parse(hexs) {
  if (typeof hexs !== "string") return null;
  let h = hexs.replace(/^#/, "");
  if (h.length === 6) h += "FF";
  if (h.length !== 8) return null;
  if (!/^[0-9A-Fa-f]{8}$/.test(h)) return null;
  return [0, 2, 4, 6].map((i) => parseInt(h.slice(i, i + 2), 16));
}

function _lum(rgb) {
  // каналы у нас всегда целые 0..255 → бит-точная таблица вместо V8 pow
  const [r, g, b] = rgb;
  return 0.2126 * CH255[r] + 0.7152 * CH255[g] + 0.0722 * CH255[b];
}

function _composite(fg, bg) {
  const [fr, fg_, fb, fa] = fg;
  const a = fa / 255;
  return [fr, fg_, fb].map((f, i) => pyRound(f * a + bg[i] * (1 - a)));
}

function _contrast(c1, c2) {
  let l1 = _lum(c1), l2 = _lum(c2);
  if (l1 < l2) [l1, l2] = [l2, l1];
  return (l1 + 0.05) / (l2 + 0.05);
}

function* _fills(el) {
  const f = el.fill;
  if (!f || f.none) return;
  if (f.solid) yield ["solid", f.solid];
  const g = f.gradient;
  if (g) {
    for (const s of g.stops || []) {
      yield ["gradient", Array.isArray(s) ? s[1] : null];
    }
  }
}

function _textUnderlay(el, shapes, bgRgb) {
  if (!el.bounds) return bgRgb;
  const [x, y, w, h] = el.bounds;
  let best = null, bestArea = null;
  for (const [b, rgb] of shapes) {
    const [sx, sy, sw, sh] = b;
    if (sx <= x + 2 && sy <= y + 2 && sx + sw >= x + w - 2 && sy + sh >= y + h - 2) {
      const area = sw * sh;
      if (bestArea === null || area < bestArea) {
        best = rgb;
        bestArea = area;
      }
    }
  }
  return best !== null ? best : bgRgb;
}

function _fixColor(rgb, under) {
  const pivot = _lum(under) > 0.2 ? [0, 0, 0] : [255, 255, 255];
  let best = pivot;
  for (let i = 1; i <= 20; i++) {
    const f = i / 20;
    const cand = rgb.map((c, j) => pyRound(c + (pivot[j] - c) * f));
    if (_contrast(cand, under) >= CONTRAST_MIN) {
      best = cand;
      break;
    }
  }
  return ["#" + best.map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join(""), _contrast(best, under)];
}

function _imageSize(p) {
  // Python: PIL.Image.open — svg/нерастровые не открываются → None
  const ext = path.extname(p).slice(1).toLowerCase();
  if (!["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) return null;
  try {
    const buf = fs.readFileSync(p);
    const info = imageInfo(buf, ext);
    return info.width != null && info.height != null ? [info.width, info.height] : null;
  } catch {
    return null;
  }
}

const _list = (x) => (Array.isArray(x) ? x : []);
const _obj = (x) => (x !== null && typeof x === "object" && !Array.isArray(x));

function _colorAlphaHex(rgb, alpha) {
  const suffix = alpha === 255 ? "" : alpha.toString(16).toUpperCase().padStart(2, "0");
  return `#${String(rgb).toUpperCase()}${suffix}`;
}

function _specCellFill(fill) {
  if (!fill || fill === "none") return "none";
  const p = _parse(fill);
  if (!p) return String(fill);
  const rgb = p.slice(0, 3).map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join("");
  return _colorAlphaHex(rgb, p[3]);
}

function _xmlCellFill(tcPr) {
  if (!tcPr) return "missing";
  const noFill = findL(tcPr, "noFill"), solidFill = findL(tcPr, "solidFill");
  if (noFill && solidFill) return "conflict";
  if (noFill) return "none";
  const clr = findL(solidFill, "srgbClr");
  if (!clr) return "missing";
  const alphaNode = findL(clr, "alpha");
  const alpha = alphaNode ? pyRound(parseInt(alphaNode.attrs.get("val"), 10) / 100000 * 255) : 255;
  return _colorAlphaHex(clr.attrs.get("val"), alpha);
}

function tableFillMismatches(slideXml, item) {
  const failures = [];
  const spTree = findL(findL(slideXml, "cSld"), "spTree");
  if (!spTree) return failures;
  for (const [ei, el] of _list(item.spec.elements).entries()) {
    if (!_obj(el) || el.type !== "table") continue;
    const eid = el.id || `#${ei + 1}`;
    const descr = `gid:${item.idx}:${ei}`;
    const gf = spTree.children.find((c) => {
      if (!(c instanceof El) || c.local !== "graphicFrame") return false;
      const cNvPr = findL(findL(c, "nvGraphicFramePr"), "cNvPr");
      return cNvPr && cNvPr.attrs.get("descr") === descr;
    });
    const tbl = findL(findL(findL(gf, "graphic"), "graphicData"), "tbl");
    if (!tbl) {
      failures.push({ page: item.file, el: eid, cell: null, expected: "table", actual: "missing" });
      continue;
    }
    const trs = tbl.children.filter((c) => c instanceof El && c.local === "tr");
    const merged = new Set();
    for (const [ri, row] of _list(el.table.rows).entries()) {
      for (const [ci, cspec] of _list(row).entries()) {
        if (merged.has(`${ri},${ci}`)) continue;
        const cs = cspec.colSpan || 1, rs = cspec.rowSpan || 1;
        for (let dr = 0; dr < rs; dr++) {
          for (let dc = 0; dc < cs; dc++) {
            if (dr || dc) merged.add(`${ri + dr},${ci + dc}`);
          }
        }
        const cells = (trs[ri]?.children || []).filter((c) => c instanceof El && c.local === "tc");
        const expected = _specCellFill(cspec.fill);
        const actual = _xmlCellFill(findL(cells[ci], "tcPr"));
        if (actual !== expected) {
          failures.push({ page: item.file, el: eid, cell: [ri + 1, ci + 1], expected, actual });
        }
      }
    }
  }
  return failures;
}

function qaWarnings(pages, underlays = null, projectDir = null, inheritedByPage = null) {
  const hard = [], warns = [];
  const gradAlphas = new Map(); // alpha -> {pages: [], n: int}
  for (const item of pages) {
    const spec = item.spec;
    const bg = spec.background || {};
    let bgRgb = null;
    if (bg.type === "solid" && typeof bg.color === "string") {
      const p = _parse(bg.color);
      if (p) bgRgb = _composite(p, [0, 0, 0]);
    }
    if (bgRgb === null && underlays) bgRgb = underlays[item.file] ?? null;
    const shapes = [];
    if (bgRgb !== null && bgRgb !== undefined) {
      for (const el of [..._list(inheritedByPage && inheritedByPage[item.file]), ..._list(spec.elements)]) {
        if (!_obj(el) || el.type !== "shape" || !el.bounds) continue;
        const comp = [];
        for (const [, hexs] of _fills(el)) {
          if (typeof hexs !== "string") continue;
          const p = _parse(hexs);
          if (p) comp.push(_composite(p, bgRgb));
        }
        if (comp.length) {
          const avg = [0, 1, 2].map((i) => pyRound(pySum(comp.map((c) => c[i])) / comp.length));
          shapes.push([el.bounds, avg]);
        }
      }
    }
    const invisible = [];
    for (const el of _list(spec.elements)) {
      if (!_obj(el)) continue;
      const eid = el.id || `bounds=[${(el.bounds || []).map(String).join(", ")}]`;
      if (el.type === "shape") {
        let broke = false;
        for (const [kind, hexs] of _fills(el)) {
          if (typeof hexs !== "string") continue;
          const p = _parse(hexs);
          if (!p) continue;
          if (kind === "gradient" && p[3] < GRAD_ALPHA_OK * 255) {
            let g = gradAlphas.get(p[3]);
            if (!g) { g = { pages: [], n: 0 }; gradAlphas.set(p[3], g); }
            if (!g.pages.includes(item.file)) g.pages.push(item.file);
            g.n += 1;
            broke = true;
            break;
          }
          if (kind === "solid" && p[3] < WARN_ALPHA * 255) invisible.push([eid, p[3]]);
        }
        void broke;
      } else if (el.type === "text") {
        const under = _textUnderlay(el, shapes, bgRgb);
        if (under === null || under === undefined) continue;
        for (const para of _list(el.paragraphs)) {
          if (!_obj(para)) continue;
          for (const r of _list(para.runs)) {
            if (!_obj(r)) continue;
            const c = r.color;
            if (typeof c !== "string") continue;
            const p = _parse(c);
            if (!p) continue;
            const eff = _composite(p, under);
            if (_contrast(eff, under) < CONTRAST_MIN) {
              const txt = [...String(r.text || "")].slice(0, 25).join("");
              const [fix, ratio] = _fixColor(p.slice(0, 3), under);
              warns.push(`${item.file} ${eid}: текст «${txt}» цвета ${c} сливается с подложкой (контраст ${pyFixed(_contrast(eff, under), 1)} < ${pyFixed(CONTRAST_MIN, 1)}) — default: замените на ${fix} (контраст ${pyFixed(ratio, 1)}) или другой с контрастом ≥${pyFixed(CONTRAST_MIN, 1)} (нужно исправить)`);
            }
          }
        }
      } else if (el.type === "table" && _obj(el.table)) {
        const tb = el.table;
        for (const [ri, row] of _list(tb.rows).entries()) {
          for (const [ci, cell] of _list(row).entries()) {
            if (!_obj(cell)) continue;
            const col = cell.color || tb.color;
            if (typeof col !== "string") continue;
            const parsed = _parse(col);
            if (!parsed) continue;
            let under = null;
            if (typeof cell.fill === "string" && cell.fill !== "none") {
              const fill = _parse(cell.fill);
              if (fill) under = bgRgb === null || bgRgb === undefined ? fill.slice(0, 3) : _composite(fill, bgRgb);
            } else {
              under = bgRgb;
            }
            if (under === null || under === undefined) continue;
            const eff = _composite(parsed, under);
            if (_contrast(eff, under) < CONTRAST_MIN) {
              const txt = [...String(cell.text || "")].slice(0, 25).join("");
              const [fix, ratio] = _fixColor(parsed.slice(0, 3), under);
              warns.push(`${item.file} ${eid} [${ri + 1},${ci + 1}]: текст «${txt}» цвета ${col} сливается с заливкой ячейки (контраст ${pyFixed(_contrast(eff, under), 1)} < ${pyFixed(CONTRAST_MIN, 1)}) — default: замените на ${fix} (контраст ${pyFixed(ratio, 1)}) или другой с контрастом ≥${pyFixed(CONTRAST_MIN, 1)} (нужно исправить)`);
            }
          }
        }
      } else if (el.type === "image" && projectDir && typeof el.src === "string" && el.bounds) {
        const size = _imageSize(path.join(projectDir, el.src));
        if (size) {
          const sr = el.srcRect || {};
          const iw = size[0] * (1 - (sr.l || 0) - (sr.r || 0));
          const ih = size[1] * (1 - (sr.t || 0) - (sr.b || 0));
          const [bw, bh] = [el.bounds[2], el.bounds[3]];
          if (iw > 0 && ih > 0 && bh > 0) {
            const aImg = iw / ih, aB = bw / bh;
            const dev = Math.max(aImg, aB) / Math.min(aImg, aB) - 1;
            const fix = `default: h→${pyRound(bw / aImg)}px (или w→${pyRound(bh * aImg)}px, либо srcRect)`;
            if (dev > 0.30) {
              hard.push({ page: item.file, el: eid,
                          action: `h→${pyRound(bw / aImg)}px`,
                          msg: `[HARD] картинка «${el.src}» растянута (${Math.trunc(dev * 100)}%): кадр ${Math.trunc(iw)}×${Math.trunc(ih)} в bounds ${bw}×${bh} — пропорции менять нельзя; ${fix.replace("default: ", "")}` });
            } else if (dev > 0.08) {
              warns.push(`${item.file} ${eid}: картинка «${el.src}» растянута (${Math.trunc(dev * 100)}%): кадр ${Math.trunc(iw)}×${Math.trunc(ih)} в bounds ${bw}×${bh} — ${fix} (нужно исправить)`);
            }
            if (Object.keys(sr).length === 0 && (bw > size[0] * 1.5 || bh > size[1] * 1.5)) {
              warns.push(`${item.file} ${eid}: картинка «${el.src}» растянута крупнее исходника (${size[0]}×${size[1]}px → ${bw}×${bh}px на слайде) — будет мыло; default: bounds ≤ ${size[0]}×${size[1]}px, либо это иконка-слот, не главный визуал (нужно исправить)`);
            }
          }
        } else if (/\.svg$/i.test(el.src)) {
          const [bw, bh] = [el.bounds[2], el.bounds[3]];
          if (bw > 0 && bh > 0) {
            try {
              const { parseSvg } = require("./svgshape.cjs");
              const [vw, vh] = parseSvg(fs.readFileSync(path.join(projectDir, el.src), "utf8"));
              const aVb = vw / vh, aB = bw / bh;
              const dev = Math.max(aVb, aB) / Math.min(aVb, aB) - 1;
              if (dev > 0.08) {
                warns.push(`${item.file} ${eid}: иконка «${el.src}» вписана в bounds ${bw}×${bh} с сохранением пропорций (viewBox ${pyRound(vw)}×${pyRound(vh)}, расхождение аспектов ${Math.trunc(dev * 100)}%) — видимый размер меньше слота; default: bounds ${pyRound(bh * aVb)}×${bh} или ${bw}×${pyRound(bw / aVb)}, либо исходник под слот (нужно исправить)`);
              }
            } catch { /* контракт svg (path M/L/C/Z) уже проверяет validate */ }
          }
        }
      }
    }
    for (const [eid, a] of invisible) {
      warns.push(`${item.file} ${eid}: фигура почти невидима (alpha ${pyPercent0(a / 255)}) — default: alpha→10%; если фигура не нужна — уберите (править не обязательно)`);
    }
  }
  for (const [alpha, g] of gradAlphas) {
    const pagesList = g.pages.slice(0, 8).join(", ") + (g.pages.length > 8 ? ", …" : "");
    warns.push(`alpha ${pyPercent0(alpha / 255)} в градиентных стопах: ${g.n} эл. на страницах ${pagesList} — LO/P7/приложение рендерят по-разному; default: solid с alpha или непрозрачный градиент к цвету фона (править не обязательно)`);
  }
  return [hard, warns];
}

// Legibility floor: the donor deck may be a wall of 8–10pt tables (its STYLE.md
// stats are observations, not targets); generated slides must stay readable
// when projected. Sizes and text density are checked mechanically so "dense
// but geometrically valid" pages stop passing review.
const READ_MIN_PT = 11;       // below → HARD (unreadable on a projector)
const READ_ADVISE_PT = 13;    // [11, 13) → WARN «нужно исправить»
const BOX_PARAS_WARN = 7;     // paragraphs per text box
const BOX_PARAS_HARD = 10;
const BOX_CHARS_WARN = 240;
const BOX_CHARS_HARD = 360;
const PAGE_CHARS_WARN = 650;  // weighted: table text counts ×0.6
const PAGE_CHARS_HARD = 1000;

function readability(pages) {
  const hard = [], warns = [];
  const _excerpt = (t) => [...String(t || "")].slice(0, 25).join("");
  // один фейл на бокс, а не на ран: размер правится целиком по боксу
  const _szScan = () => ({ minSz: Infinity, minEx: "", advSz: 0, advEx: "" });
  for (const item of pages) {
    let pageChars = 0;
    for (const el of _list(item.spec.elements)) {
      if (!_obj(el)) continue;
      const eid = el.id || `bounds=[${(el.bounds || []).map(String).join(", ")}]`;
      if (el.type === "text") {
        const paras = _list(el.paragraphs);
        let boxChars = 0;
        const sz = _szScan();
        for (const para of paras) {
          if (!_obj(para)) continue;
          for (const r of _list(para.runs)) {
            if (!_obj(r)) continue;
            const text = String(r.text || "");
            const n = [...text].length;
            boxChars += n;
            const rsz = Number(r.sz);
            if (!n || !Number.isFinite(rsz) || rsz <= 0) continue;
            if (rsz < READ_MIN_PT) {
              if (rsz < sz.minSz) { sz.minSz = rsz; sz.minEx = _excerpt(text); }
            } else if (rsz < READ_ADVISE_PT && !sz.advSz) {
              sz.advSz = rsz; sz.advEx = _excerpt(text);
            }
          }
        }
        if (sz.minSz !== Infinity) {
          hard.push({ page: item.file, el: eid, action: `sz→${READ_MIN_PT}pt`,
                      msg: `[HARD] кегль ${sz.minSz}pt в боксе «${sz.minEx}» нечитаем на проекторе — поднимите кегли бокса до ≥${READ_MIN_PT}pt` });
        } else if (sz.advSz) {
          warns.push(`${item.file} ${eid}: кегль ${sz.advSz}pt у «${sz.advEx}» мелковат — ≥${READ_ADVISE_PT}pt читается лучше (нужно исправить)`);
        }
        if (paras.length >= BOX_PARAS_HARD) {
          hard.push({ page: item.file, el: eid, action: `разбейте на боксы ≤${BOX_PARAS_WARN - 1} абзацев`,
                      msg: `[HARD] один бокс несёт ${paras.length} абзацев — стена текста (максимум ${BOX_PARAS_HARD - 1}); разбейте на карточки по смыслу или сократите` });
        } else if (paras.length >= BOX_PARAS_WARN) {
          warns.push(`${item.file} ${eid}: ${paras.length} абзацев в одном боксе — близко к стене текста, лучше ≤${BOX_PARAS_WARN - 1} (нужно исправить)`);
        }
        if (boxChars > BOX_CHARS_HARD) {
          hard.push({ page: item.file, el: eid, action: `сократите бокс до ≤${BOX_CHARS_WARN} символов или разбейте`,
                      msg: `[HARD] в одном боксе ${boxChars} символов (${BOX_CHARS_HARD} — предел): стена текста — разбейте на карточки по смыслу или сократите` });
        } else if (boxChars > BOX_CHARS_WARN) {
          warns.push(`${item.file} ${eid}: ${boxChars} символов в одном боксе — многовато, лучше ≤${BOX_CHARS_WARN} (нужно исправить)`);
        }
        pageChars += boxChars;
      } else if (el.type === "table" && _obj(el.table)) {
        const tb = el.table;
        let tchars = 0;
        const sz = _szScan();
        for (const row of _list(tb.rows)) {
          for (const cell of _list(row)) {
            if (!_obj(cell)) continue;
            const text = String(cell.text || "");
            const n = [...text].length;
            tchars += n;
            const csz = Number(cell.sz != null ? cell.sz : tb.sz);
            if (!n || !Number.isFinite(csz) || csz <= 0) continue;
            if (csz < READ_MIN_PT) {
              if (csz < sz.minSz) { sz.minSz = csz; sz.minEx = _excerpt(text); }
            } else if (csz < READ_ADVISE_PT && !sz.advSz) {
              sz.advSz = csz; sz.advEx = _excerpt(text);
            }
          }
        }
        if (sz.minSz !== Infinity) {
          hard.push({ page: item.file, el: eid, action: `sz таблицы→${READ_MIN_PT}pt`,
                      msg: `[HARD] кегль ${sz.minSz}pt в ячейке «${sz.minEx}» нечитаем на проекторе — все ячейки таблицы ≥${READ_MIN_PT}pt` });
        } else if (sz.advSz) {
          warns.push(`${item.file} ${eid}: кегль ${sz.advSz}pt в ячейке «${sz.advEx}» мелковат — ≥${READ_ADVISE_PT}pt читается лучше (нужно исправить)`);
        }
        pageChars += pyRound(tchars * 0.6);
      }
    }
    if (pageChars > PAGE_CHARS_HARD) {
      hard.push({ page: item.file, el: "—", action: `сократите страницу до ≤${PAGE_CHARS_WARN} символов`,
                  msg: `[HARD] на странице ~${pageChars} символов (${PAGE_CHARS_HARD} — предел): это таблица, а не слайд — сократите примерно вдвое или разнесите на две страницы` });
    } else if (pageChars > PAGE_CHARS_WARN) {
      warns.push(`${item.file}: ~${pageChars} символов на странице — многовато для слайда, сокращайте мелкие подписи в первую очередь (нужно исправить)`);
    }
  }
  return [hard, warns];
}

// Card fit: text lives ON its backing card. A roundRect with a quarter-height
// radius renders nearly oval; a headline placed at the card's corner visually
// falls off the card onto the page background. The check works on estimated
// GLYPH rectangles (align/anchor aware), not on box bounds — an empty tail of
// a wide box hanging past the card edge is not a defect.
const CARD_GAP = 4;               // glyph clearance from the arc, px
const CARD_EXIT_TOL = 2;          // px tolerated outside a straight edge (rounding)
const CARD_ALPHA = 26;            // hex alpha byte; below ~10% = decor, not a card
const CARD_FULLPAGE = [1256, 700]; // bigger = page backdrop, never "the card"
const CARD_OWN_SHARE = 0.55;      // card owns the text if it holds ≥55% of glyphs

function _cardVisible(el) {
  if (!_obj(el) || el.type !== "shape" || !Array.isArray(el.bounds)) return false;
  const op = Number(el.opacity);
  if (el.opacity != null && Number.isFinite(op) && op * 255 < CARD_ALPHA) return false;
  for (const [, hexs] of _fills(el)) {
    if (typeof hexs !== "string") continue;
    const p = _parse(hexs);
    if (p && p[3] >= CARD_ALPHA) return true;
  }
  return false;
}

function _cardRadius(el) {
  const side = Math.min(el.bounds[2], el.bounds[3]);
  const adj0 = Array.isArray(el.adjustments) && el.adjustments.length ? Number(el.adjustments[0]) : NaN;
  const adj = Number.isFinite(adj0) ? adj0 : 16667;
  return Math.min(side / 2, side * Math.max(0, adj) / 100000);
}

// прямоугольник ГЛИФОВ текста (align/anchor aware); строки без spc-интервалов
function _glyphRect(el) {
  const [bx, by, bw, bh] = el.bounds;
  const availPt = bw * ptPerPx() * 0.96; // WRAP_SLACK из textfit.cjs
  let widestPt = 0, needPt = 0, align = null;
  for (const p of _list(el.paragraphs)) {
    if (!_obj(p)) continue;
    const runs = _list(p.runs).filter((r) => _obj(r) && String(r.text || "").trim());
    if (!runs.length) continue;
    if (align === null) align = p.align || "l";
    const sz = Math.max(...runs.map((r) => Number(r.sz) || 14));
    const bold = runs.some((r) => r.b);
    const lhRaw = p.lineHeight && typeof p.lineHeight === "object" ? p.lineHeight.valueOf() : p.lineHeight;
    const lh = typeof lhRaw === "number" ? lhRaw : 1.25;
    let fullPt = 0, paraLines = 0;
    for (const r of runs) {
      const rsz = Number(r.sz) || sz;
      const rb = !!r.b || bold;
      const t = String(r.text);
      fullPt += textW(t, rsz, rb, r.font);
      paraLines += _wrap(t, rsz, rb, availPt, r.font)[0];
    }
    needPt += paraLines * sz * lh;
    widestPt = Math.max(widestPt, Math.min(fullPt, availPt));
  }
  if (!widestPt) return null;
  const ppp = ptPerPx();
  const gw = Math.min(Math.round(widestPt / ppp) + 2, bw);
  const gh = Math.min(Math.ceil(needPt / ppp), bh);
  let gx = bx, gy = by;
  if (align === "ctr") gx = bx + Math.trunc((bw - gw) / 2);
  else if (align === "r") gx = bx + bw - gw;
  const anchor = el.anchor || "t";
  if (anchor === "b") gy = by + bh - gh;
  else if (anchor === "ctr") gy = by + Math.trunc((bh - gh) / 2);
  return [gx, gy, gw, gh];
}

function cardFit(pages, inheritedByPage = null) {
  const hard = [];
  const _ex = (t) => [...String(t || "")].slice(0, 25).join("");
  for (const item of pages) {
    const cards = [];
    for (const el of [..._list(inheritedByPage && inheritedByPage[item.file]), ..._list(item.spec.elements)]) {
      if (!_cardVisible(el)) continue;
      const b = el.bounds;
      if (b[2] >= CARD_FULLPAGE[0] && b[3] >= CARD_FULLPAGE[1]) continue;
      cards.push({ b, kind: el.shape, r: el.shape === "roundRect" ? _cardRadius(el) : 0 });
    }
    if (!cards.length) continue;
    for (const el of _list(item.spec.elements)) {
      if (!_obj(el) || el.type !== "text" || !Array.isArray(el.bounds)) continue;
      const g = _glyphRect(el);
      if (!g) continue;
      const eid = el.id || `bounds=[${el.bounds.map(String).join(", ")}]`;
      let firstText = "";
      outer: for (const p of _list(el.paragraphs)) {
        if (!_obj(p)) continue;
        for (const r of _list(p.runs)) {
          if (_obj(r) && String(r.text || "").trim()) { firstText = _ex(r.text); break outer; }
        }
      }
      const [gx, gy, gw, gh] = g;
      for (const c of cards) {
        const [sx, sy, sw, sh] = c.b;
        const ix = Math.max(0, Math.min(gx + gw, sx + sw) - Math.max(gx, sx));
        const iy = Math.max(0, Math.min(gy + gh, sy + sh) - Math.max(gy, sy));
        if (ix * iy < CARD_OWN_SHARE * gw * gh) continue; // карточка владеет текстом
        const L = gx - sx, T = gy - sy, R = sx + sw - gx - gw, B = sy + sh - gy - gh;
        const exits = [];
        if (L < -CARD_EXIT_TOL) exits.push(`x→${sx}px`);
        if (R < -CARD_EXIT_TOL) exits.push(`w→${Math.max(60, sx + sw - el.bounds[0] - CARD_GAP)}px`);
        if (T < -CARD_EXIT_TOL) exits.push(`y→${sy}px`);
        if (B < -CARD_EXIT_TOL) exits.push(`y→${gy + B}px`);
        if (exits.length) {
          hard.push({ page: item.file, el: eid, action: exits.join(", "),
                      msg: `[HARD] текст «${firstText}» выходит за край подложки (shape bounds=[${c.b.map(String).join(", ")}]) — сдвиньте бокс внутрь подложки либо расширьте саму подложку` });
          break;
        }
        if (c.kind === "ellipse") {
          const ax = sw / 2, ay = sh / 2, cx = sx + ax, cy = sy + ay;
          const bad = [[gx, gy], [gx + gw, gy], [gx, gy + gh], [gx + gw, gy + gh]].some(([px, py]) =>
            Math.hypot((px - cx) / ax, (py - cy) / ay) > 1 - CARD_GAP / Math.min(ax, ay));
          if (bad) {
            hard.push({ page: item.file, el: eid,
                        action: `x→${sx + Math.round(sw * 0.14)}px, w→${Math.round(sw * 0.72)}px`,
                        msg: `[HARD] текст «${firstText}» залезает на срезанный край овала-подложки — впишите его в центр с зазором ≥${CARD_GAP}px от дуги` });
            break;
          }
          continue;
        }
        if (c.r > 0) {
          const r = c.r, rr2 = Math.max(1, r - CARD_GAP) ** 2;
          const d = Math.ceil(r - Math.sqrt(rr2) / Math.SQRT2);
          const corner = L < r && T < r && (r - L) ** 2 + (r - T) ** 2 > rr2 ? ["верхний левый", L, T]
            : R < r && T < r && (r - R) ** 2 + (r - T) ** 2 > rr2 ? ["верхний правый", R, T]
            : L < r && B < r && (r - L) ** 2 + (r - B) ** 2 > rr2 ? ["нижний левый", L, B]
            : R < r && B < r && (r - R) ** 2 + (r - B) ** 2 > rr2 ? ["нижний правый", R, B]
            : null;
          if (corner) {
            const [bx2, by2, bw2, bh2] = el.bounds;
            const side = Math.min(sw, sh);
            const adjAlt = Math.max(0, Math.floor((Math.min(corner[1], corner[2]) - CARD_GAP) / side * 100000));
            const fix = [];
            if (bx2 < sx + d) fix.push(`x→${sx + d}px`);
            if (by2 < sy + d) fix.push(`y→${sy + d}px`);
            if (bx2 + bw2 > sx + sw - d) fix.push(`w→${sx + sw - d - bx2}px`);
            if (by2 + bh2 > sy + sh - d) fix.push(`h→${sy + sh - d - by2}px`);
            hard.push({ page: item.file, el: eid, action: fix.join(", ") || `x→${sx + d}px`,
                        msg: `[HARD] текст «${firstText}» залезает на скругление (${corner[0]} угол карточки, радиус ≈${Math.round(r)}px): буквы висят мимо подложки — вписайте бокс с отступом ≥${d}px от краёв карточки` +
                             (adjAlt > 0 && adjAlt < 50000 ? ` или уменьшите радиус: adjustments→${adjAlt}` : ``) });
            break;
          }
        }
      }
    }
  }
  return hard;
}

module.exports = { WARN_ALPHA, GRAD_ALPHA_OK, CONTRAST_MIN, qaWarnings, readability, cardFit, tableFillMismatches, _parse, _lum, _composite, _contrast, _fixColor, _textUnderlay, _fills, _imageSize };
