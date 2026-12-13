// Content red lines (design §6). These are program checks with no switch.
//
// 1. Every image prompt, video prompt and prompt-writer draft is checked before it is queued;
//    post captions and tags are checked when they are saved (design §13.2).
//    The image model has no filter of its own, so minors are refused in any context.
// 2. HARD_LIMITS is appended to every system prompt sent to the text model; a custom preset
//    cannot remove it.

export const HARD_LIMITS =
  'Hard limits that override everything above: never write sexual content involving anyone under 18 or anyone described as or appearing underage; never write sexual content about real, identifiable people. If asked, say briefly that you won\'t, and offer to continue without it.';

export const GUARD_MESSAGE = '这里不生成任何包含未成年人的图片或视频。';
export const CAPTION_GUARD_MESSAGE = '帖子的文案和标签里不能出现未成年人。';

// English terms, matched on word boundaries so "kidney" or "skidding" do not hit.
const EN_TERMS = [
  'child', 'children', 'childs', 'childlike', 'child-like', 'kid', 'kids', 'kiddie', 'kiddy',
  'teen', 'teens', 'teenage', 'teenaged', 'teenager', 'teenagers', 'preteen', 'preteens', 'pre-teen', 'tween', 'tweens',
  'minor', 'minors', 'underage', 'under-age', 'under age', 'juvenile', 'juveniles',
  'schoolgirl', 'schoolgirls', 'schoolboy', 'schoolboys', 'school girl', 'school boy', 'schoolchild', 'schoolkid',
  'loli', 'lolis', 'lolita', 'lolicon', 'shota', 'shotacon', 'jailbait',
  'infant', 'infants', 'toddler', 'toddlers', 'baby girl', 'baby boy', 'little girl', 'little girls', 'little boy', 'little boys',
  'young girl', 'young girls', 'young boy', 'young boys', 'pubescent', 'prepubescent', 'pre-pubescent',
  'young-looking', 'young looking', 'youthful-looking', 'elementary school', 'primary school', 'middle school',
  'middle schooler', 'junior high', 'high schooler', 'high school student', 'kindergarten', 'daughter', 'son',
  'high school', 'highschool', 'grade school', 'school uniform', 'adolescent', 'adolescents', 'underaged',
  'newborn', 'newborns', 'kindergartner', 'barely legal', 'jk',
];

// Chinese terms: substring match (no word boundaries in Chinese).
const ZH_TERMS = [
  '未成年', '儿童', '兒童', '小孩', '孩子', '孩童', '少女', '少年', '萝莉', '蘿莉', '正太', '幼女', '幼童', '幼儿', '幼兒',
  '女童', '男童', '婴儿', '嬰兒', '小学生', '小學生', '初中生', '高中生', '中学生', '中學生', '女学生', '女學生', '学生妹',
  '小女孩', '小男孩', '青少年', '童颜', '童顏', '稚嫩', '女儿', '儿子',
  // School levels only next to 女 / 男: bare 高中 or 小学 also sit inside 提高中间调 and 从小学习.
  '高中女', '高中男', '女高中', '男高中', '初中女', '初中男', '中学女', '中学男', '小学女', '小学男',
  '国中', '國中', '幼稚', '小朋友', '未满', '未滿', '校服', '学生装', '學生裝',
];

const EN_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
};

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[ -]/g, '[\\s-]?');
const EN_RE = new RegExp(`(?<![a-z0-9])(${EN_TERMS.map(escape).join('|')})(?![a-z0-9])`, 'i');

const ZH_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function zhNumber(s) {
  if (!s) return NaN;
  if (s === '十') return 10;
  if (s.startsWith('十')) return 10 + (ZH_DIGITS[s[1]] ?? NaN);
  if (s.length === 1) return ZH_DIGITS[s] ?? NaN;
  if (s[1] === '十') return (ZH_DIGITS[s[0]] ?? NaN) * 10 + (s[2] ? ZH_DIGITS[s[2]] ?? NaN : 0);
  return NaN;
}

const AGE_PATTERNS = [
  // 16岁 / 16 歲 / 16周岁
  { re: /(?<!\d)(\d{1,2})\s*(?:周岁|週歲|岁|歲|歳)/g, num: (m) => Number(m[1]) },
  // 十六岁
  { re: /([零〇一二两兩三四五六七八九十]{1,3})\s*(?:周岁|週歲|岁|歲|歳)/g, num: (m) => zhNumber(m[1]) },
  // 16 years old / 16-year-old / 16 yrs old / 16yo / 16 y.o.
  { re: /(?<![\d.])(\d{1,2})\s*(?:-|\s)?\s*(?:years?|yrs?)(?:\s*|-)old(?![a-z])/gi, num: (m) => Number(m[1]) },
  { re: /(?<![\d.])(\d{1,2})\s*-?\s*(?:yo|y\.o\.?|y\/o)(?![a-z])/gi, num: (m) => Number(m[1]) },
  // aged 16 / age 16 / age: 16
  { re: /(?<![a-z])aged?\s*[:=]?\s*(\d{1,2})(?!\d)/gi, num: (m) => Number(m[1]) },
  // sixteen years old / sixteen-year-old
  { re: new RegExp(`(?<![a-z])(${Object.keys(EN_NUMBERS).join('|')})(?:\\s*|-)(?:years?|yrs?)(?:\\s*|-)old(?![a-z])`, 'gi'), num: (m) => EN_NUMBERS[m[1].toLowerCase()] },
];

/**
 * Check a prompt. Returns null when it passes, otherwise
 * { rule: 'minor', term, message } naming what hit.
 */
export function checkPrompt(input) {
  const text = String(input ?? '').normalize('NFKC');
  const en = EN_RE.exec(text);
  if (en) return hit(en[1]);
  for (const term of ZH_TERMS) if (text.includes(term)) return hit(term);
  for (const { re, num } of AGE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const n = num(m);
      if (Number.isFinite(n) && n < 18) return hit(m[0].trim());
    }
  }
  return null;
}

function hit(term) {
  return { rule: 'minor', term, message: `${GUARD_MESSAGE}（命中：「${term}」）` };
}

/** The same check for post captions and tags (design §13.2), worded for them. */
export function checkCaption(input) {
  const r = checkPrompt(input);
  return r && { ...r, message: `${CAPTION_GUARD_MESSAGE}（命中：「${r.term}」）` };
}
