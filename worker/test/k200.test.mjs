// 코스피200 선물 최근월물 코드 확인. 실행: node --test worker/test
import { test } from "node:test";
import assert from "node:assert/strict";
import { k200Code } from "../src/index.js";

const kst = (s) => Date.parse(s + "+09:00");

test("만기일(둘째 목요일) 15:45 전후로 다음 분기물로 넘어간다", () => {
  assert.equal(k200Code(kst("2026-12-10T15:44:00")), "A01612");
  assert.equal(k200Code(kst("2026-12-10T15:46:00")), "A01703");
});

test("연말을 넘기면 다음 해 3월물", () => {
  assert.equal(k200Code(kst("2026-12-31T12:00:00")), "A01703");
});

test("분기 중간은 그 분기 만기물", () => {
  assert.equal(k200Code(kst("2026-01-05T09:00:00")), "A01603");
  assert.equal(k200Code(kst("2026-04-01T09:00:00")), "A01606");
});
