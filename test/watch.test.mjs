import assert from "node:assert/strict";
import test from "node:test";
import { youtubeVideoId } from "../public/watch.mjs";

test("recognizes supported YouTube video URLs", () => {
  const id = "M7lc1UVf-VE";
  for (const url of [
    `https://www.youtube.com/watch?v=${id}&t=20`,
    `https://youtu.be/${id}`,
    `https://m.youtube.com/shorts/${id}`,
    `https://youtube.com/embed/${id}`,
    `https://youtube.com/live/${id}`,
  ]) {
    assert.equal(youtubeVideoId(url), id);
  }
});

test("rejects malformed, unsupported, or non-YouTube URLs", () => {
  for (const url of [
    "invalid",
    "https://youtube.com.evil.example/watch?v=M7lc1UVf-VE",
    "https://youtube.com/watch?v=short",
    "https://youtube.com/playlist?list=M7lc1UVf-VE",
    "ftp://youtu.be/M7lc1UVf-VE",
  ]) {
    assert.equal(youtubeVideoId(url), null);
  }
});
