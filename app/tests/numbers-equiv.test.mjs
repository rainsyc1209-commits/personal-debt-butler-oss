import test from 'node:test';
import assert from 'node:assert/strict';
import { numbers, validateAnswer } from '../server/llm/numbers.mjs';
import { lookupKnowledge } from '../server/llm/knowledge/index.mjs';
import { buildModelContext } from '../server/llm/tools.mjs';
import { copy, forbidden } from '../server/rules/config.mjs';
import { calculate } from '../server/calc.mjs';

function accept(text, sources, confirmed = {}, contextualNumbers = []) {
  assert.deepEqual(validateAnswer(text, sources, confirmed), {
    text, numbers_checked: true, badNumbers: [], forbidden: [], contextualNumbers,
  });
}

function reject(text, sources, badNumbers, hits = [], contextualNumbers = []) {
  assert.deepEqual(validateAnswer(text, sources, {}), {
    text: copy.fallback, numbers_checked: false, badNumbers, forbidden: hits, contextualNumbers,
  });
}

const context = (type, ...values) => values.map(value => ({ value, type }));

test('等价 1 · 9000、千分位、空格分隔、千、k 和万', () => {
  for (const text of ['9000', '9,000', '9 000', '9 千', '9k', '9K', '0.9 万']) accept(text, [9000]);
  accept('9000', ['9,000']);
  accept('9000', ['9 千']);
});

test('等价 2 · 190000 可写成 19 万', () => {
  accept('余额 19 万', [190000]);
});

test('等价 3 · 小数、百分数和成互换，百分数适度舍入', () => {
  for (const text of ['66.7%', '约 67％', '66.70%', '6.67 成']) accept(text, [0.667]);
  accept('0.667', ['66.7%']);
  accept('0.667', ['6.67 成']);
  accept('67%', ['66.7%']);
  accept('66.7%', ['6.67 成']);
  reject('67', [0.667], ['67']);
  reject('0.67%', [0.667], ['0.67']);
  reject('66.7%', ['6.67 千'], ['66.7']);
});

test('派生值 · 压力工具的比例和差额可直接引用', async () => {
  const pressure = await calculate('quick_pressure', { D: 200000, M: 8000, I: 12000, essential_expense: 2500 });
  accept('月供收入比 66.7%，还完月供剩 4000 元，扣掉生活费剩 1500 元。', { pressure });
  reject('月供收入比 81.23%。', { pressure }, ['81.23']);
});

test('派生值 · 已确认预算及逐笔台账支持精确差额和合计', () => {
  const confirmed = {
    quick: { monthly_income: { value: 15000 }, monthly_payment: { value: 20000 } },
    profile: { essential_expense: { value: 2317.25 } },
    loans: [{ remaining_principal: { value: 7800 }, monthly_payment: { value: 1050 } },
      { remaining_principal: { value: 7800 }, monthly_payment: { value: 1800 } }],
  };
  accept('月供缺口 5000 元，扣生活费后差额 -7317.25 元。本金合计 15600 元，逐笔月供合计 2850 元。', {}, confirmed);
  for (const [text, badNumber] of [['每月缺口 5001 元', '5001'], ['月供合计 2850%', '2850']]) {
    const result = validateAnswer(text, {}, confirmed);
    assert.equal(result.numbers_checked, false);
    assert.deepEqual(result.badNumbers, [badNumber]);
  }
});

test('等价 4 · 12000 和 1.2 万双向匹配', () => {
  accept('1.2 万', [12000]);
  accept('12000', ['1.2 万']);
});

test('等价 5 · 50 万可匹配，百万不作为可换算单位', () => {
  accept('50 万', [500000]);
  reject('0.5 百万', [500000], ['0.5']);
  reject('0.5 百万', [0.5, 500000], []);
});

test('等价 6 · 已有期数可用，单期指代和行内项号仍须核对', () => {
  accept('36 期', [36], {}, context('datetime', 36));
  reject('第 2 项：36 期', [36], ['2'], [], context('datetime', 36));
  reject('第 38 期', [36], ['38']);
  accept('9 次以上', { queries: lookupKnowledge('credit_queries') });
});

test('等价 7 · 4.8 万须有 48000 来源，区间各数字独立匹配', () => {
  accept('约 4.8 万', [], { amount: { value: 48000 } });
  reject('约 4.8 万', [4.8], ['48000']);
  accept('3 到 5 万', [3, 50000]);
  reject('3 到 5 万', [50000], ['3']);
});

test('等价 8 · 9000 到 1 万超限；只有 200000 和 9000 时，19.1 万偏差 4.5%', () => {
  reject('约 1 万', [9000], ['10000']);
  accept('19.1 万', [200000, 9000]);
  accept('19.1 万', [190000]);
  reject('18.9 万', [200000, 9000], ['189000']);
});

test('等价 9 · 5% 含边界，略超即拦截，零与负数按同一公式', () => {
  accept('10500', [10000]);
  reject('10500.000000000000001', [10000], ['10500.000000000000001']);
  accept('-10500', [-10000]);
  reject('10500', [-10000], ['10500']);
  accept('0%', [0]);
  reject('0.0001%', [0], ['0.0001']);
});

test('等价 10 · 无可用来源时拦截阿拉伯数字', () => {
  reject('0 元、9000、67%', [], ['0', '9000', '67']);
  reject('1e101', ['2e101'], ['invalid-number']);
});

test('等价 11 · 阿拉伯数字来源不放行中文金额或超出范围的中文计数', () => {
  reject('三元', [3], []);
  reject('十一笔', [11], []);
});

test('等价 12 · 本分支禁用词不再拦截，数值等价即放行', () => {
  const word = forbidden[0];
  accept(`${word}，余额 9 千`, [9000]);
});

test('中文量词 1 · 两笔月供可与已有千分位金额同句', () => {
  accept('这两笔月供分别是 1,050 和 1,800 元', [1050, 1800]);
});

test('中文量词 2 · 网关原文中的两笔、第一笔和第二笔不触发回退', () => {
  accept('两笔都是估算值（按现有本金、月供、剩余期数推算）：\n\n- 第一笔（8号还、月供1050）：名义年化约 11.8%…实际年化约 12.5%，剩余利息约 450 元。\n- 第二笔（20号还、月供1800）：…',
    [11.8, 12.5, 36.9, 43.8, 450, 7800, 1050, 1800, 8, 20], {}, context('datetime', 8, 20));
});

test('中文量词 3 · 白名单计数与序数可在空允许集合下使用', () => {
  accept('共三笔借款', []);
  assert.deepEqual(numbers('共三笔借款').chineseCounts, [3]);
  const text = '前两笔、三期、四张、五个、每家、六家、七种、第一项、八条、九次、十步、二位、三份、第四页';
  accept(text, []);
  assert.deepEqual(numbers(text), {
    arabic: [], chinese: [], chineseCounts: [2, 3, 4, 5, 6, 7, 1, 8, 9, 10, 2, 3, 4],
  });
});

test('中文量词 4 · 中文金额及超出范围的计数仍拦截', () => {
  for (const text of ['一共一万二', '三千块', '零张', '一二项', '第二十笔', '三年']) {
    reject(text, [], []);
    assert.deepEqual(numbers(text).chineseCounts, []);
  }
  accept('两个月', []);
  assert.deepEqual(numbers('两个月').chineseCounts, []);
});

test('中文量词 5 · 中文比例仍拦截', () => {
  for (const text of ['三成首付', '百分之五十', '三％']) reject(text, [5000], []);
});

test('中文量词 6 · 放行量词后仍拦截无依据的阿拉伯金额', () => {
  reject('月供 2000 元', [1050], ['2000']);
  reject('第一笔月供 2000 元', [1050], ['2000']);
});

test('中文量词 7 · 本分支禁用词与有效量词同句放行', () => {
  const word = forbidden[0];
  accept(`${word}，第一笔月供 1,050 元`, [1050]);
});

test('语境 1 · 行首列表序号', () => {
  accept('1. 先还 A\n2. 再还 B', [], {}, context('ordinal', 1, 2));
});

test('语境 2 · 括号序号', () => {
  accept('（3）继续核对', [], {}, context('ordinal', 3));
});

test('语境 3 · 追问时连续举两个数字', () => {
  accept('比如每月多 300 或 500，我就能算', [], {}, context('example', 300, 500));
});

test('语境 4 · 日期可用，金额仍须有来源', () => {
  const text = '11月20日还 1,050 元';
  accept(text, [1050], {}, context('datetime', 11, 20));
  reject(text, [], ['1050'], [], context('datetime', 11, 20));
});

test('语境 5 · 还款期限', () => {
  accept('还剩 3个月', [], {}, context('datetime', 3));
  accept('还剩12期', [], {}, context('datetime', 12));
});

test('语境 6 · 完整年月日', () => {
  accept('2026年11月13日', [], {}, context('datetime', 2026, 11, 13));
});

test('语境 7 · 没有例子提示的金额拦截', () => {
  reject('大概 300 元', [], ['300']);
});

test('语境 8 · 同分句有金额单位时不放行举例', () => {
  reject('比如可以先还 50000 元', [], ['50000']);
  for (const unit of ['元', '块']) {
    reject(`比如 300 或 500 ${unit}`, [], ['300', '500']);
    reject(`以${unit}计比如 300 或 500`, [], ['300', '500']);
  }
  reject('比如 300 或 500万', [], ['300', '5000000']);
  reject('比如 1,050 或 500 元', [], ['1050', '500']);
});

test('语境 9 · 小数金额拦截', () => {
  reject('共 1.5 万元', [], ['15000']);
  reject('11万元', [], ['110000']);
});

test('语境 10 · 行首小数不是序号', () => {
  reject('1.5 倍', [], ['1.5']);
});

test('语境 11 · 本分支禁用词不再优先，举例数字按语境放行', () => {
  const word = forbidden[0];
  const result = validateAnswer(`1. ${word}，11月20日还 1,050 元。比如每月多 300 或 500。`, [1050], {});
  assert.equal(result.numbers_checked, true);
  assert.deepEqual(result.badNumbers, []);
  assert.ok(result.contextualNumbers.some(item => item.type === 'example' && item.value === 300));
});

test('语境边界 · 序号范围、标点、缩进和完整数字', () => {
  accept(' 1、先核对\r\n\t30) 再确认；接着（2）继续。', [], {}, context('ordinal', 1, 30, 2));
  accept('1. 元数据稍后核对\n2)3笔资料稍后确认', [3], {}, context('ordinal', 1, 2));
  for (const [text, value] of [['0. A', '0'], ['31. A', '31'], ['(31) A', '31'], ['行内 2. 再确认', '2'],
    ['1,050', '1050'], ['行内 2.5 万元', '25000'], ['（1.5）', '1.5'], ['（3）元', '3']]) reject(text, [], [value]);
});

test('语境边界 · 五种举例标记、连接词和八字窗口', () => {
  for (const marker of ['比如', '例如', '譬如', '打个比方', '举例']) {
    accept(`${marker}： 每月多 大约300`, [], {}, context('example', 300));
  }
  reject('比如： 每月多 大约 300', [], ['300']);
  reject('比如要核对数据 300', [], ['300']);
});

test('语境边界 · 举例最多两数且不可跨分句或借机放行比例和计价', () => {
  reject('比如 300 或 500 或 700', [], ['700'], [], context('example', 300, 500));
  reject('比如 300，或者 500', [], ['500'], [], context('example', 300));
  reject('比如 300。再例如 500。最后举例 700。', [], ['700'], [], context('example', 300, 500));
  reject('比如 30%、例如 2k', [], ['30', '2000']);
  accept('余额 1,050 元，比如多还 300 或 500', [1050], {}, context('example', 300, 500));
});

test('语境边界 · 日期时间各单位上下界及期限边界', () => {
  for (const [unit, lo, hi] of [['年', 1990, 2100], ['月', 1, 12], ['日', 1, 31], ['号', 1, 31],
    ['时', 0, 23], ['分', 0, 59], ['秒', 0, 59]]) {
    accept(`${lo}${unit}、${hi}${unit}`, [], {}, context('datetime', lo, hi));
    reject(`${lo - 1}${unit}、${hi + 1}${unit}`, [], [String(lo - 1), String(hi + 1)]);
  }
  accept('还需13个月', [], {}, context('datetime', 13));
  for (const [text, value] of [['0期', '0'], ['1.5个月', '1.5'], ['2.5号', '2.5'], ['第2期', '2'],
    ['年化11月供', '11'], ['日利率3分利息', '3'], ['费用3分钱', '3'], ['比如13月', '13']]) reject(text, [], [value]);
});

test('语境边界 · 冒号时间整体符合时分秒范围', () => {
  accept('00:00，12:08，23：59：59', [], {}, context('datetime', 0, 0, 12, 8, 23, 59, 59));
  for (const [text, values] of [['24:08', ['24', '8']], ['12:60', ['12', '60']], ['12:08:60', ['12', '8', '60']],
    ['12:08.5', ['12', '8.5']], ['12:08:59:01', ['12', '8', '59', '1']], ['12:08元', ['12', '8']]]) reject(text, [], values);
});

test('语境回归 · 虚构档案还款排序原文 calculation-016', () => {
  const text = '按“先还金额最少”的顺序是：\n\n1. 先还 fiction-stable-a：剩余本金 9,000 元，每月还款 1,050 元，剩余 9 期，每月 8 日到期；年化约 11.8%（估算），剩余利息约 450 元。\n2. 再还 fiction-stable-b：剩余本金 24,600 元，每月还款 1,800 元，剩余 18 期，每月 20 日到期；年化约 36.9%（估算），剩余利息约 7,800 元。\n\n在这两笔的测算中，按先小额（雪球法）和优先高息（雪崩法）两种顺序，结果相同：都是 15 个月还清，总利息约 7,430 元。原因是先小额这笔的利率也更低，所以两种排序没有冲突。\n\n数据来源：已确认台账与还款排序测算工具；年化为估算值，精度以工具标记为准。';
  accept(text, [9000, 1050, 9, 8, 11.8, 450, 24600, 1800, 18, 20, 36.9, 7800, 15, 7430], {}, [
    ...context('ordinal', 1), ...context('datetime', 9, 8),
    ...context('ordinal', 2), ...context('datetime', 18, 20, 15),
  ]);
});

test('语境回归 · 虚构档案追问预算原文 calculation-004', () => {
  const text = '按现在的月供，两笔都还完大约需要 **15 个月**，总利息约 **7,430 元**（估算）。优先还年化高的那笔，即 36.9% 那笔，月供 1,800。\n\n你还没说每月多还多少，所以我算不了能提前几个月。告诉我一个数，比如每月多 300 或 500，我就能算出能早几个月还完、能省多少利息。\n\n信息来源：你已确认的借款台账；年化为估算值；调用 order。';
  accept(text, [15, 7430, 36.9, 1800], {}, [...context('datetime', 15), ...context('example', 300, 500)]);
});

test('语境回归 · 虚构档案还款日历原文 calculation-025 及 010 的被拦片段', () => {
  const text = '接下来有两笔还款：\n\n- 11月20日：网贷，1,800元（fiction-stable-b）\n- 12月8日：网贷，1,050元（fiction-stable-a）\n\n合计2,850元，两笔还款的到期日都已确认，没有缺失。\n\n信息来源：已确认的台账资料；精度：高；调用工具：calendar。';
  const calendar = { total_due: 2850, payments: [{ due_day: 20, amount: 1800 }, { due_day: 8, amount: 1050 }] };
  accept(text, calendar, {}, context('datetime', 11, 20, 12, 8));
  accept('11月20日：网贷 1,800 元', calendar, {}, context('datetime', 11, 20));
});

for (const [text, sources, dates] of [
  ['2026-11-17 定稿', [], [2026, 11, 17]],
  ['按 2026-3-5 的报告', [], [2026, 3, 5]],
  ['以2026-11-17定稿为准。', [], [2026, 11, 17]],
  ['近 3 个月 4 次', [4], [3]],
  ['近 1 个月硬查询 1 次', [1], [1]],
  ['近3个月9次', [9], [3]],
  ['1990-1与2100-12', [], [1990, 1, 2100, 12]],
  ['2026-11-17 9:05 与 2026-3-5 23:59:59', [], [2026, 11, 17, 9, 5, 2026, 3, 5, 23, 59, 59]],
]) {
  test(`日期与间隔 · 放行 ${text}`, () => accept(text, sources, {}, context('datetime', ...dates)));
}

for (const [text, badNumbers] of [
  ['-11', ['-11']],
  ['11-17', ['11', '-17']],
  ['3-5 万', ['3', '-50000']],
  ['2026-13-01', ['2026', '-13', '-1']],
  ['2026-11-99', ['2026', '-11', '-99']],
  ['1989-11 与 2101-11', ['1989', '-11', '2101', '-11']],
  ['2026-11-17-2', ['2026', '-11', '-17', '-2']],
  ['2026-11-17 24:00', ['2026', '-11', '-17', '24', '0']],
  ['2026-11-17 万', ['2026', '-11', '-170000']],
]) {
  test(`日期与间隔 · 拦截 ${text}`, () => reject(text, [], badNumbers));
}

for (const text of ['还差 3 项', '分 2 类', '分两类', '有两家', '10 份']) {
  test(`第四轮 A · 放行 ${text}`, () => accept(text, []));
}
test('第四轮 A · 量词不放行越界、小数、序数或财务单位', () => {
  reject('11 项、3.5 次、第 2 项、5 万份', [], ['11', '3.5', '2', '50000']);
});
test('第四轮 A · 期限规则与行首序号保持原样', () => {
  accept('5 期', [], {}, context('datetime', 5));
  accept('5 期', [5], {}, context('datetime', 5));
  reject('第2期', [], ['2']);
  accept('2、继续核对', [], {}, context('ordinal', 2));
  accept('近 3 个月 4 次', [4], {}, context('datetime', 3));
  reject('近 3 个月 4 次', [], ['4'], [], context('datetime', 3));
});

test('第四轮 A · 次、笔、张、条和个不享受阿拉伯量词豁免', () => {
  reject('4 次、2 笔、3 张、5 条、6 个', [], ['4', '2', '3', '5', '6']);
  reject('近3个月999次', [8, 10], ['999'], [], context('datetime', 3));
  reject('第24期', [2], ['24']);
});

for (const text of ['一个月', '这两三个月', '十二月', '十二个月']) {
  test(`第四轮 B · 放行 ${text}`, () => accept(text, []));
}
for (const text of ['十三个月', '十三月', '五年的计划', '零个月', '一点五个月']) {
  test(`第四轮 B · 拦截 ${text}`, () => reject(text, [], []));
}

test('第四轮 C · 年月换算与带换算操作数的除法', () => {
  accept('14.4 万', [12000]);
  accept('1000', [12000]);
  accept('1.4 年', [12000, 200000]);
  accept('17 个月的收入', [12000, 200000], {}, context('datetime', 17));
  accept('17 倍', [12000, 200000]);
  accept('36000', [3000]);
  reject('36000', [12000], ['36000']);
});
test('第四轮 C · 乘积沿用精确 5% 边界', () => {
  accept('315', [10, 30]);
  reject('315.000000000000001', [10, 30], ['315.000000000000001']);
});
test('第四轮 C · 不推导无来源金额、超出等价范围的和差，或递归组合', () => {
  reject('50 万', [200000, 9000], ['500000']);
  reject('29 万、11 万', [200000, 90000], ['290000', '110000']);
  reject('2880', [20], ['2880']);
});

test('第四轮 D · 裸报价与 ASCII 引号报价', () => {
  for (const text of ['报价写 3+7', '报价写作3+7。', '"3+7"', '报价写 3 + 7']) {
    accept(text, [], {}, context('quoteShorthand', 3, 7));
  }
});
test('第四轮 D · 排除大数、单位、小数、负号和三段式', () => {
  reject('1000+500 元', [], ['1000', '500']);
  reject('3+7 万', [], ['3', '70000']);
  reject('"3+7" 元', [], ['3', '7']);
  reject('“3+7」元', [], ['3', '7']);
  reject('“13+777」。', [], ['13', '777']);
  reject('1.3+7', [], ['1.3', '7']);
  reject('-3+7', [], ['-3', '7']);
  reject('3+7+2', [], ['3', '7', '2']);
});

test('第五轮 · 金额区间两端独立匹配', () => {
  accept('约 6000-12000 元', [6000, 12000]);
});

test('第五轮 · 月供缓冲区间两端均走时间豁免', () => {
  accept('存 1-2 个月月供', [], {}, context('datetime', 1, 2));
});

test('第五轮 · 小数区间保留百分比单位原有匹配规则', () => {
  accept('1.5-2.5%', [1.5, '2.5%']);
  reject('1.5-2.5%', [1.5], ['2.5']);
});

test('第五轮 · 无单位区间须有完整区间来源', () => {
  accept('6000-12000', ['6000-12000']);
  reject('6000-12000', [6000, 12000], ['-12000']);
});

test('第五轮 · 区间未知上限仍拦截', () => {
  reject('6000-120000 元', [6000], ['120000']);
});

test('第五轮 · 时间范围只标记有效端点', () => {
  reject('报告 11-13 月', [], ['13'], [], context('datetime', 11));
  reject('第1-2期', [], ['1', '-2']);
});

test('第五轮 · 逆序、空格、负号或多段不是新区间', () => {
  reject('2-1', [1, 2], ['-1']);
  reject('2-1 个月', [], ['2', '-1']);
  reject('1 -2 个月', [], ['1', '-2']);
  reject('-1-2 个月', [], ['-1', '-2']);
  reject('1-2-3 个月', [], ['1', '-2', '-3']);
});

test('第五轮 · 万元区间的两端不共享倍率', () => {
  accept('3-5 万', [3, 50000]);
  reject('3-5 万', [50000], ['3']);
});

test('第五轮 · 唯一结尾与后面的量词计数分开', () => {
  const text = '唯一一笔借款是银行借款';
  accept(text, []);
  assert.deepEqual(numbers(text).chineseCounts, [1]);
  accept('唯一两笔借款', []);
  assert.deepEqual(numbers('唯一两笔借款').chineseCounts, [2]);
});

test('第五轮 · 中文数字连写及超范围计数仍拦截', () => {
  reject('有二三笔借款', [], []);
  reject('有十一笔借款', [], []);
});

for (const text of ['占收入的六成多', '九成多', '三成以上', '五成左右', '六成余']) {
  test(`第五轮 · 放行模糊成数：${text}`, () => accept(text, []));
}

for (const text of ['三成', '百分之五十', '十三成多', '百分之三成多']) {
  test(`第五轮 · 保留精确或非单字比例拦截：${text}`, () => reject(text, [], []));
}

const ledger = {
  detailed: true,
  quick: {},
  profile: {},
  loans: [{ loan_id: 'a', status: 'confirmed' }, { loan_id: 'b', status: 'draft' }],
};

test('第六轮 · 已确认台账笔数是阿拉伯数字的来源', () => {
  const confirmed = buildModelContext(ledger);
  assert.equal(confirmed.loan_count, 1);
  assert.equal(confirmed.loans.length, 1);
  accept('只有 1 笔借款', [], confirmed);
  reject('只有 1 笔借款', [], ['1']);
});

test('第六轮 · 台账两笔沿用中文量词豁免', () => {
  accept('你台账里有两笔', [], { loan_count: 2 });
});

test('第六轮 · 快速路径台账为空', () => {
  const quick = buildModelContext({ ...ledger, detailed: false });
  assert.deepEqual(quick.loans, []);
  assert.equal(quick.loan_count, 0);
});

test('第六轮 · 台账两笔不能作为九笔网贷的来源', () => {
  const result = validateAnswer('9 笔网贷', [], { loan_count: 2 });
  assert.equal(result.numbers_checked, false);
  assert.deepEqual(result.badNumbers, ['9']);
});

for (const [text, count] of [['这三块一起合计', 3], ['那三块', 3], ['哪三块', 3], ['这十块一起合计', 10]]) {
  test(`第六轮 · 按量词解析：${text}`, () => {
    accept(text, []);
    assert.deepEqual(numbers(text), { arabic: [], chinese: [], chineseCounts: [count] });
  });
}

for (const [text, count] of [['还有一块信息缺', 1], ['这里还有两块内容要补', 2], ['另外一块数据没给', 1]]) {
  test(`量词块 · 非金额语境按计数：${text}`, () => {
    accept(text, []);
    assert.deepEqual(numbers(text).chinese, []);
    assert.deepEqual(numbers(text).chineseCounts, [count]);
  });
}

for (const text of ['欠了三块钱', '还了三块', '这三块钱', '这三块总共三块钱', '那十三块', '四成', '三到五成', '花了三块']) {
  test(`第六轮 · 保留拦截：${text}`, () => reject(text, [], []));
}

for (const text of ['求出让净现值为 0 的周期利率', '结果记为 0', '归 0 后重新起算']) {
  test(`数学常数零 · 放行：${text}`, () => accept(text, []));
}

for (const text of ['剩余本金 0 元', '你的余额是 0 万']) {
  test(`数学常数零 · 带单位仍需来源：${text}`, () => {
    reject(text, [], ['0']);
    accept(text, [0]);
  });
}

test('数学常数零 · 放行归一化后的裸零', () => {
  accept('结果记为 00', []);
  accept('结果记为 0.0', []);
});

test('数学常数零 · 归一化后仍检查紧跟的金额和比例单位', () => {
  for (const zero of ['0', '00', '0.0']) {
    for (const unit of ['元', '块', '万', '千', '成', '%', '％']) {
      reject(`${zero}${unit}`, [], ['0']);
      reject(`${zero} ${unit}`, [], ['0']);
    }
  }
});

test('数学常数零 · 不豁免其他数字或不完整时刻中的零', () => {
  reject('0、9000、67%', [], ['9000', '67']);
  reject('0.5、10', [], ['0.5', '10']);
  reject('00:60', [], ['0', '60']);
});
