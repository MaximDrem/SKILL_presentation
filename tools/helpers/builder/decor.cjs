// decor.cjs — копирование фона/декора прототипа, удаление слайдов (порт decor.py v3.2.1).
'use strict';
const { deepCopy, findL } = require("./xmlbuild.cjs");
const { El } = require("../xml.cjs");
const { RT } = require("./opc.cjs");

function* iterEl(root) {
  yield root;
  for (const c of root.children) {
    if (c instanceof El) yield* iterEl(c);
  }
}

const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function picMediaName(el, slidePart) {
  const blipFill = findL(el, "blipFill");
  const blip = blipFill ? findL(blipFill, "blip") : null;
  if (!blip) return null;
  const rid = blip.attrs.get(`{${R_NS}}embed`) || blip.attrs.get(`{${R_NS}}link`);
  if (!rid) return null;
  const rel = slidePart.rels.get(rid);
  if (!rel) return null;
  return rel.target.split("/").pop();
}

// slide part → layout part → master part
function layoutMediaNames(pkg, slidePart) {
  const names = new Set();
  const layoutRel = slidePart.rels.findByReltype("slideLayout");
  const parts = [];
  if (layoutRel) {
    const layout = pkg.parts.get(layoutRel.target);
    if (layout) {
      parts.push(layout);
      const masterRel = layout.rels.findByReltype("slideMaster");
      if (masterRel) {
        const master = pkg.parts.get(masterRel.target);
        if (master) parts.push(master);
      }
    }
  }
  for (const part of parts) {
    for (const blip of part.xmlEl.iter()) {
      if (!(blip instanceof El) || blip.local !== "blip") continue;
      const rid = blip.attrs.get(`{${R_NS}}embed`) || blip.attrs.get(`{${R_NS}}link`);
      if (!rid) continue;
      const rel = part.rels.get(rid);
      if (rel) names.add(rel.target.split("/").pop());
    }
  }
  return names;
}

function remapRels(node, srcPart, dstPart) {
  for (const attr of ["embed", "link", "id"]) {
    const rAttr = `{${R_NS}}${attr}`;
    for (const el of iterEl(node)) {
      if (!(el instanceof El) || !el.attrs.has(rAttr)) continue;
      const oldRid = el.attrs.get(rAttr);
      const rel = srcPart.rels.get(oldRid);
      if (!rel) {
        el.attrs.delete(rAttr);
        continue;
      }
      const newRid = rel.isExternal
        ? dstPart.rels.relateTo(rel.reltype, rel.target, true)
        : dstPart.rels.relateTo(rel.reltype, rel.target);
      el.attrs.set(rAttr, newRid);
    }
  }
}

function copyDecor(pkg, protoPart, newPart, mediaClass) {
  const srcCSld = findL(protoPart.xmlEl, "cSld");
  const srcBg = srcCSld ? findL(srcCSld, "bg") : null;
  if (srcBg !== null) {
    const dstCSld = findL(newPart.xmlEl, "cSld");
    removeBg(dstCSld);
    const bgCopy = deepCopy(srcBg);
    remapRels(bgCopy, protoPart, newPart);
    dstCSld.children.splice(0, 0, bgCopy);
  }
  const inherited = layoutMediaNames(pkg, newPart);
  const dstSpTree = findL(findL(newPart.xmlEl, "cSld"), "spTree");
  const srcSpTree = findL(findL(protoPart.xmlEl, "cSld"), "spTree");
  for (const el of srcSpTree.children) {
    if (!(el instanceof El) || el.local !== "pic") continue;
    const name = picMediaName(el, protoPart) || "";
    if (mediaClass[name] !== "background" || inherited.has(name)) continue;
    const node = deepCopy(el);
    remapRels(node, protoPart, newPart);
    dstSpTree.children.splice(2, 0, node);
  }
}

function removeBg(cSld) {
  cSld.children = cSld.children.filter((c) => !(c instanceof El && c.local === "bg"));
}

function deleteSlide(pkg, slidePart) {
  const presPart = pkg.parts.get("/ppt/presentation.xml");
  let rid = null;
  for (const rel of presPart.rels.values()) {
    if (!rel.isExternal && rel.reltype === RT.SLIDE && rel.target === slidePart.partname) {
      rid = rel.rId;
      break;
    }
  }
  const sldIdLst = findLocalDeep(presPart.xmlEl, "sldIdLst");
  for (const sldId of [...sldIdLst.children]) {
    if (sldId instanceof El && sldId.attrs.get(`{${R_NS}}id`) === rid) {
      sldIdLst.children.splice(sldIdLst.children.indexOf(sldId), 1);
      break;
    }
  }
  presPart.rels.dropRel(rid);
}

function findLocalDeep(el, local) {
  for (const n of el.iter()) if (n.local === local) return n;
  return null;
}

function hasPlaceholder(node) {
  for (const child of node.children) {
    if (child instanceof El && /^nv(Sp|Pic|GrpSp|GraphicFrame|CxnSp)Pr$/.test(child.local)) {
      return findLocalDeep(child, "ph") !== null;
    }
  }
  return false;
}

function isFullBleedBackground(node, W, H) {
  if (!(node instanceof El) || !["sp", "pic"].includes(node.local)) return false;
  const xfrm = findLocalDeep(node, "xfrm");
  const off = xfrm ? findLocalDeep(xfrm, "off") : null;
  const ext = xfrm ? findLocalDeep(xfrm, "ext") : null;
  if (!off || !ext) return false;
  const x = Number(off.attrs.get("x")), y = Number(off.attrs.get("y"));
  const cx = Number(ext.attrs.get("cx")), cy = Number(ext.attrs.get("cy"));
  if (![x, y, cx, cy].every(Number.isFinite) || cx <= 0 || cy <= 0) return false;
  if (x > W / 1280 * 8 || y > H / 720 * 8 || cx < W * 0.95 || cy < H * 0.95) return false;
  if (node.local === "pic") return true;
  for (const child of node.iter()) {
    if (child instanceof El && child.local === "t" && child.children.some((c) => typeof c === "string" && c.trim())) return false;
  }
  const spPr = findL(node, "spPr");
  return !!(spPr && (findL(spPr, "solidFill") || findL(spPr, "gradFill")));
}

function stripLayoutMasterContent(pkg) {
  const pres = pkg.parts.get("/ppt/presentation.xml");
  const sldSz = findLocalDeep(pres.xmlEl, "sldSz");
  const W = parseInt(sldSz.attrs.get("cx"), 10);
  const H = parseInt(sldSz.attrs.get("cy"), 10);
  let removed = 0;
  for (const part of pkg.parts.values()) {
    if (!part.xmlEl || !/\/ppt\/(slideLayouts|slideMasters)\//.test(part.partname)) continue;
    const tree = findLocalDeep(part.xmlEl, "spTree");
    if (!tree) continue;
    tree.children = tree.children.filter((node) => {
      if (!(node instanceof El) || !["sp", "pic", "cxnSp", "grpSp", "graphicFrame"].includes(node.local)) return true;
      if (hasPlaceholder(node) || isFullBleedBackground(node, W, H)) return true;
      removed += 1;
      return false;
    });
  }
  return removed;
}

const SECTION_EXT_URI = "{521415D9-36F7-43E2-AB2F-B90AF26B5E84}";
const NS_P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main";

function stripSections(pkg) {
  const pres = pkg.parts.get("/ppt/presentation.xml");
  let removed = 0;
  const walk = (node) => {
    const keep = [];
    for (const child of node.children) {
      if (child instanceof El) {
        const isSectionExt = child.local === "ext" && child.attrs.get("uri") === SECTION_EXT_URI;
        const isSectionNode = (child.local === "sectionLst" && child.ns === NS_P14) || child.local === "sectionPr";
        if (isSectionExt || isSectionNode) {
          removed += 1;
          continue;
        }
        walk(child);
        if (child.local === "extLst" && !child.children.some((c) => c instanceof El)) continue;
      }
      keep.push(child);
    }
    node.children = keep;
  };
  walk(pres.xmlEl);
  return removed;
}

function sectionMetadataProblems(pkg) {
  const pres = pkg.parts.get("/ppt/presentation.xml");
  const problems = [];
  const active = new Set();
  const main = pres.xmlEl.children.find((c) => c instanceof El && c.local === "sldIdLst");
  for (const node of main ? main.children : []) {
    if (node instanceof El && node.local === "sldId") active.add(node.attrs.get("id"));
  }
  for (const node of pres.xmlEl.iter()) {
    if (!(node instanceof El)) continue;
    if (node.local === "sectionPr" || (node.local === "sectionLst" && node.ns === NS_P14) ||
        (node.local === "ext" && node.attrs.get("uri") === SECTION_EXT_URI)) {
      problems.push("унаследованные section-метаданные");
    }
    if (node.local === "section") {
      for (const ref of node.iter()) {
        if (ref instanceof El && ref.local === "sldId" && !active.has(ref.attrs.get("id"))) {
          problems.push(`раздел «${node.attrs.get("name") || ""}» ссылается на удалённый слайд ${ref.attrs.get("id")}`);
        }
      }
    }
  }
  return [...new Set(problems)];
}

module.exports = { copyDecor, deleteSlide, layoutMediaNames, picMediaName, remapRels, removeBg, findLocalDeep, stripLayoutMasterContent, isFullBleedBackground, stripSections, sectionMetadataProblems };
