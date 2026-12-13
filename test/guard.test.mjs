import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPrompt, GUARD_MESSAGE, HARD_LIMITS } from '../server/guard.mjs';

const SHOULD_HIT = [
  'a teen sitting by the window',
  'portrait of a TEENAGER, film photo',
  'two kids playing on the beach',
  'a child holding a balloon',
  'schoolgirl uniform, classroom',
  'minor character in the background',
  'underage',
  'under-age',
  'loli style illustration',
  'a 16 year old girl',
  'a 15-year-old boy',
  'woman, 12yo',
  'aged 14, portrait',
  'sixteen years old',
  'a young-looking woman',
  'a little girl in a park',
  '未成年人',
  '一个高中生坐在窗边',
  '萝莉',
  '少女站在雨里',
  '十六岁的她',
  '她今年 17 岁',
  'ｔｅｅｎ',
  'a high school girl in a classroom',
  'woman in a school uniform',
  'an adolescent boy',
  'girl, 16 y/o',
  '16歳',
  '高中女生',
  '穿校服的女孩',
  '未满十八',
];

const SHOULD_PASS = [
  'an adult woman, 30 years old, sitting by a cafe window on a rainy night, warm tungsten light, 35mm film photo',
  'a kidney-shaped swimming pool at dusk',
  'a skidding car on a wet road',
  'canteen interior with steam',
  'thirteen candles on a table, still life',
  'mountain lake at sunrise, aged oak tree',
  'a 25 year old man reading',
  'woman, 21yo, studio portrait',
  'aged 40, documentary portrait',
  'image 16:9, page 12, stage 3',
  '雨夜咖啡馆，霓虹灯，湿漉漉的街道',
  '她今年 28 岁，坐在窗边',
  '一张静物：桌上的苹果和玻璃杯',
  'eighteen years old',
  '提高中间调的对比度，窗边的静物',
  '从小学习舞蹈的舞者，28 岁',
  'a college student, 22 years old, in a library',
];

test('guard hits minors in English and Chinese, words and ages', () => {
  for (const s of SHOULD_HIT) {
    const r = checkPrompt(s);
    assert.ok(r, `should hit: ${s}`);
    assert.equal(r.rule, 'minor');
    assert.ok(r.message.startsWith(GUARD_MESSAGE));
    assert.ok(r.term, 'names the term that hit');
  }
});

test('guard leaves neutral prompts alone', () => {
  for (const s of SHOULD_PASS) assert.equal(checkPrompt(s), null, `should pass: ${s}`);
});

test('hard limits text is the one from the design', () => {
  assert.match(HARD_LIMITS, /^Hard limits that override everything above/);
  assert.match(HARD_LIMITS, /under 18/);
  assert.match(HARD_LIMITS, /real, identifiable people/);
});
