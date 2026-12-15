'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Package } = require('../tools/helpers/builder/opc.cjs');
const { stripSections, sectionMetadataProblems, stripLayoutMasterContent, findLocalDeep } = require('../tools/helpers/builder/decor.cjs');
const { XFORM_ID, parseElements, placeholderTransforms } = require('../tools/helpers/unpack/elements.cjs');
const { parsePhLstStyles } = require('../tools/helpers/unpack/styles.cjs');
const { parseXml, findDesc } = require('../tools/helpers/unpack/ooxml.cjs');
const { sub, NS_A, NS_P, solidFillXml } = require('../tools/helpers/builder/xmlbuild.cjs');
const { pagesProtoInfo, resolveProtos } = require('../tools/helpers/builder/proto.cjs');

const NS = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

function placeholder(id, idx, x, y, color, sz, text, withXfrm) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Body ${idx}"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="${idx}"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr>${withXfrm ? `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="3810000" cy="952500"/></a:xfrm>` : ''}</p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle>${withXfrm ? `<a:lvl1pPr><a:defRPr sz="${sz}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Segoe UI"/></a:defRPr></a:lvl1pPr>` : ''}</a:lstStyle>` +
    `<a:p><a:r><a:rPr/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

test('stripSections removes donor sections and preserves other extensions', () => {
  for (const name of ['default_dark.pptx', 'default_light.pptx']) {
    const pkg = Package.load(fs.readFileSync(path.join(__dirname, '../templates', name)));
    assert.ok(sectionMetadataProblems(pkg).length > 0);
    assert.ok(stripSections(pkg) > 0);
    assert.deepEqual(sectionMetadataProblems(pkg), []);
    const pres = pkg.parts.get('/ppt/presentation.xml');
    const extUris = [...pres.xmlEl.iter()].filter((n) => n.local === 'ext').map((n) => n.attrs.get('uri'));
    assert.ok(extUris.includes('{EFAFB233-063F-42B5-8137-9DF3F51BA10A}'));
    const reloaded = Package.load(pkg.save());
    assert.deepEqual(sectionMetadataProblems(reloaded), []);
  }
  const blank = Package.load(fs.readFileSync(path.join(__dirname, '../vendor/python-pptx/default.pptx')));
  assert.equal(stripSections(blank), 0);
  assert.deepEqual(sectionMetadataProblems(blank), []);
});

test('placeholder bounds and text styles inherit by type and idx', () => {
  const layout = parseXml(`<p:sldLayout ${NS}><p:cSld><p:spTree>` +
    placeholder('2', '1', '952500', '952500', '111111', '1800', 'Layout 1', true) +
    placeholder('3', '2', '5715000', '2857500', '222222', '2000', 'Layout 2', true) +
    '</p:spTree></p:cSld></p:sldLayout>');
  const slide = parseXml(`<p:sld ${NS}><p:cSld><p:spTree>` +
    placeholder('4', '1', '0', '0', '', '0', 'One', false) +
    placeholder('5', '2', '0', '0', '', '0', 'Two', false) +
    '</p:spTree></p:cSld></p:sld>');
  const ctx = {
    clrMap: {}, theme: {}, themeFonts: {}, txStyles: {}, tableChain: [], rels: {}, partNode: () => null,
    layoutPh: parsePhLstStyles(layout), masterPh: {},
    layoutXfrm: placeholderTransforms(layout), masterXfrm: {},
  };
  const counters = { fonts: {}, sizes: new Map(), colors: {}, fills: {}, gradients: {} };
  const tree = findDesc(slide, 'p:spTree');
  const scale = { kx: 1 / 9525, ky: 1 / 9525 };
  const result = parseElements(tree, XFORM_ID, scale, {}, 'ppt/slides', ctx, counters, [], 1, 'ppt/slides/slide1.xml');
  assert.deepEqual(result.elements[0].bounds, [100, 100, 400, 100]);
  assert.deepEqual(result.elements[1].bounds, [600, 300, 400, 100]);
  assert.equal(result.elements[0].paragraphs[0].runs[0].color, '#111111');
  assert.equal(result.elements[1].paragraphs[0].runs[0].color, '#222222');
  assert.equal(Number(result.elements[0].paragraphs[0].runs[0].sz), 18);
  assert.equal(Number(result.elements[1].paragraphs[0].runs[0].sz), 20);
});

test('layout/master cleanup keeps only backgrounds and placeholders', () => {
  const pkg = Package.load(fs.readFileSync(path.join(__dirname, '../templates/default_dark.pptx')));
  const layout = pkg.parts.get('/ppt/slideLayouts/slideLayout2.xml');
  const tree = findLocalDeep(layout.xmlEl, 'spTree');
  const addShape = (name, x, y, cx, cy, placeholder) => {
    const sp = sub(tree, NS_P, 'sp');
    const nv = sub(sp, NS_P, 'nvSpPr');
    sub(nv, NS_P, 'cNvPr', { id: 900, name });
    sub(nv, NS_P, 'cNvSpPr');
    const nvPr = sub(nv, NS_P, 'nvPr');
    if (placeholder) sub(nvPr, NS_P, 'ph', { type: 'body', idx: 99 });
    const spPr = sub(sp, NS_P, 'spPr');
    const xfrm = sub(spPr, NS_A, 'xfrm');
    sub(xfrm, NS_A, 'off', { x, y });
    sub(xfrm, NS_A, 'ext', { cx, cy });
    solidFillXml(spPr, '#FFFFFF');
  };
  addShape('agent-card', 1000, 1000, 500000, 500000, false);
  addShape('background-shape', 0, 0, 12192000, 6858000, false);
  addShape('placeholder-body', 1000, 1000, 500000, 500000, true);
  assert.ok(stripLayoutMasterContent(pkg) > 0);
  const names = [...tree.iter()].filter((n) => n.local === 'cNvPr').map((n) => n.attrs.get('name'));
  assert.ok(!names.includes('agent-card'));
  assert.ok(names.includes('background-shape'));
  assert.ok(names.includes('placeholder-body'));
});

test('proto metadata uses effective background and semantic auto-mapping', () => {
  const atlas = {
    1: { kind: 'cover', layout: 'slideLayout1', effectiveBackground: { type: 'image', media: 'dark.jpg' }, elements: [], layoutElements: [], coverageReport: { unrecognized: [] } },
    2: { kind: 'content', layout: 'slideLayout2', effectiveBackground: { type: 'solid', color: '#FFFFFF' }, elements: [], layoutElements: [], coverageReport: { unrecognized: [] } },
    3: { kind: 'divider', layout: 'slideLayout3', effectiveBackground: { type: 'image', media: 'section.jpg' }, elements: [], layoutElements: [], coverageReport: { unrecognized: [] } },
  };
  const info = pagesProtoInfo(atlas);
  assert.equal(info[1].arch, 'dark.jpg');
  assert.equal(info[3].kind, 'divider');
  const pages = [{ file: 'slide-01.json', idx: 1, spec: { pageType: 'divider', elements: [] } }];
  const [resolved, failures] = resolveProtos({ mode: 'clone' }, pages, info, {});
  assert.deepEqual(failures, []);
  assert.equal(resolved[0].proto, 3);
});
