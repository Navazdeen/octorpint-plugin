"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const U = require("../kobra_ui/static/js/kobra_objects.js").util;

test("object labels: Klipper's upper-cased names read as the part and its number", () => {
    assert.equal(U.objLabel("CAPS_3_.STL_1_ID_0_COPY_0"), "Caps 3 #1");
    assert.equal(U.objLabel("CAPS_3_.STL_12_ID_4_COPY_0"), "Caps 3 #12");
    assert.equal(U.objLabel("caps_3_.stl_2_id_2_copy_0"), "Caps 3 #2");
    assert.equal(U.objLabel("Bracket_Left.stl_id_0_copy_1"), "Bracket Left copy 2");
    assert.equal(U.objLabel("Cube_id_0_copy_0"), "Cube");
    assert.equal(U.objLabel("PART"), "Part");
    assert.equal(U.objLabel(""), "");
});

test("point in polygon: inside, outside, concave notch", () => {
    const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
    assert.equal(U.pointInPoly(5, 5, sq), true);
    assert.equal(U.pointInPoly(15, 5, sq), false);
    const u = [[0, 0], [10, 0], [10, 10], [7, 10], [7, 3], [3, 3], [3, 10], [0, 10]];
    assert.equal(U.pointInPoly(5, 8, u), false);
    assert.equal(U.pointInPoly(1, 8, u), true);
});

test("hull: convex outline of a prism's top and bottom", () => {
    const h = U.hull([[0, 0], [10, 0], [10, 10], [0, 10], [5, 5], [2, 12], [12, 2]]);
    assert.equal(h.length, 6);
    assert.equal(h.some(p => p[0] === 5 && p[1] === 5), false);
});

test("2D mapping: the canvas matrix, then canvas-to-CSS scale (devicePixelRatio 2, y flipped)", () => {
    const m = { a: 2, b: 0, c: 0, d: -2, e: 20, f: 440 };
    assert.deepEqual(U.map2d(m, 0.5, 0.5, 10, 20), [20, 200]);
});

test("3D projection: identity view, simple perspective, behind the camera is null", () => {
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    // perspective with w = -z (camera looks down -z)
    const P = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, 0, 0];
    assert.deepEqual(U.project(I, P, 200, 100, 0, 0, -5), [100, 50]);
    assert.deepEqual(U.project(I, P, 200, 100, 5, 0, -5), [200, 50]);
    assert.equal(U.project(I, P, 200, 100, 0, 0, 5), null);
});

test("pick: the smallest outline under the point wins; none outside", () => {
    const shapes = [{ name: "big", pts: [[0, 0], [100, 0], [100, 100], [0, 100]] }, { name: "small", pts: [[40, 40], [60, 40], [60, 60], [40, 60]] }];
    assert.equal(U.pick(shapes, 50, 50), "small");
    assert.equal(U.pick(shapes, 10, 10), "big");
    assert.equal(U.pick(shapes, 150, 10), null);
    assert.equal(U.pick([{ name: "flat", pts: [[0, 0], [1, 1]] }], 0, 0), null);
});

test("objects: a name Klipper holds twice is listed once (the latest definition)", () => {
    const objs = [{ name: "A", center: [1, 1] }, { name: "B" }, { name: "A", center: [2, 2] }];
    assert.deepEqual(U.uniqueByName(objs).map(o => o.name), ["B", "A"]);
    assert.deepEqual(U.uniqueByName(objs).filter(o => o.name === "A")[0].center, [2, 2]);
    assert.deepEqual(U.uniqueByName([]), []);
});
