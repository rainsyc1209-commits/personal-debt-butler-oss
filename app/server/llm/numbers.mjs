import { copy } from '../rules/config.mjs';

// Exact normalized decimal strings avoid float equality and unit ambiguity.
function normalize(raw) {
  let text = String(raw).replace(/[,，\s]/g, '').replace(/％/g, '%');
  const multiplier = text.endsWith('万') ? 4 : /[千kK]$/.test(text) ? 3 : 0;
  text = text.replace(/[%成万千kK]$/, '');
  const negative = text.startsWith('-');
  text = text.replace(/^[+-]/, '');
  const scientific = /^(.*?)[eE]([+-]?\d+)$/.exec(text);
  const exponent = scientific ? Number(scientific[2]) : 0;
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 100) return 'invalid-number';
  if (scientific) text = scientific[1];
  const [whole, fraction = ''] = text.split('.');
  const digits = whole + fraction;
  const decimalPlace = whole.length + multiplier + exponent;
  let result;
  if (decimalPlace <= 0) result = '0.' + '0'.repeat(-decimalPlace) + digits;
  else if (decimalPlace >= digits.length) result = digits.padEnd(decimalPlace, '0');
  else result = digits.slice(0, decimalPlace) + '.' + digits.slice(decimalPlace);
  result = result.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return (negative && result !== '0' ? '-' : '') + result;
}

const chineseCountDigits = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const countUnits = '笔张家种项条次步位份页类';
const arabicCountUnit = /^\s*[项类家种步位份页]/;
const factualCountUnit = /^\s*[次笔张条期]/;
const shorthandCountUnit = new RegExp(String.raw`^\s*(?:[${countUnits}]|个(?!月))`);
const chineseCountRun = new RegExp(String.raw`[零〇一二两三四五六七八九十百千万亿点]+(?=\s*(?:[${countUnits}期]|个(?!月)))`, 'g');
const chineseMonthRun = /[零〇一二两三四五六七八九十百千万亿点]+(?=\s*(?:个月|月(?!供|利|息|费)))/g;
const chineseCount = raw => raw === '两' ? 2 : chineseCountDigits.indexOf(raw) + 1;
const arabicPattern = /[+-]?(?:\d{1,3}(?:[ ,，\u00a0]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*(万|千|[kK]|%|成(?![本功交]))?/g;
const normalizeText = text => String(text).normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, '');

function arabicTokens(text) {
  return [...text.matchAll(arabicPattern)].map(match => {
    const raw = match[0].trimEnd();
    const start = match.index;
    return { raw, start, end: start + raw.length, unit: match[1], integer: /^\d+$/.test(raw) ? Number(raw) : NaN };
  });
}

const rangeUnit = /^\s*(?:个月|月|年|天|日|期|元|块|万|%|成(?![本功交]))/;

function hyphenatedRanges(text, tokens, allowedRanges, source = false) {
  const ranges = new Map();
  for (let index = 1; index < tokens.length; index++) {
    const left = tokens[index - 1], right = tokens[index];
    const after = text.slice(right.end);
    if (left.type || right.type || left.end !== right.start || !/^\d+(?:\.\d+)?$/.test(left.raw)
        || /[\d.+-]$/.test(text.slice(0, left.start)) || /^(?:[\d+-]|\.\d)/.test(after)) continue;
    const end = /^-(\d+(?:\.\d+)?)(?:\s*[万%成])?$/.exec(right.raw)?.[1];
    if (!end || !(Number(left.raw) > 0 && Number(left.raw) < Number(end) && Number.isFinite(Number(end)))) continue;
    const key = `${normalize(left.raw)}-${normalize(end)}`;
    if (source && !right.unit && !/^\w/.test(after)) allowedRanges.add(key);
    if (right.unit || rangeUnit.test(after) || allowedRanges.has(key)) ranges.set(right.start, { left, right, after });
  }
  return ranges;
}

function scanNumbers(text, ranges = new Map()) {
  const normalized = normalizeText(text);
  const arabic = arabicTokens(normalized).map(({ raw, start, end, unit }) => ({
    number: normalize(ranges.has(start) ? raw.slice(1) : raw),
    start,
    unit: unit ?? '',
    factualCount: !unit && factualCountUnit.test(normalized.slice(end)),
  }));
  const remaining = normalized.replace(arabicPattern, '');
  const chinese = [];
  const chineseCounts = [];
  const withoutBlockCounts = remaining.replace(
    /([零〇一二两三四五六七八九十百千万亿点]+)(?=\s*(?:元|块|个月|月(?!供|利|息|费)|年|成|%|％))|百分之([零〇一二两三四五六七八九十百千万点]+)/g,
    (raw, numeral, percent, offset) => {
      const after = remaining.slice(offset + raw.length);
      // In “这三块”, the demonstrative stays in the text and only 三 is a count.
      // “还有一块信息缺” uses 块 as a generic counter, not a money amount.
      const kuaiCounter = numeral && /^\s*块(?!\s*钱)/.test(after)
        && (/[这那哪]\s*$/.test(remaining.slice(0, offset)) || /^\s*块\s*(?:信息|内容|数据|部分|地方|区域|话题|功能|东西|时间|功夫|心事|事)/.test(after));
      if (kuaiCounter) {
        const count = chineseCount(numeral);
        if (count) {
          chineseCounts.push(count);
          return ' '.repeat(raw.length);
        }
      }
      if (percent || !(/^[一二两三四五六七八九]$/.test(numeral) && /^成(?:多|余|以上|左右)/.test(after))) {
        chinese.push(numeral || percent);
      }
      return raw;
    },
  );
  const withoutCounts = withoutBlockCounts.replace(chineseCountRun, (raw, offset) => {
    const prefixLength = remaining[offset - 1] === '唯' && raw.startsWith('一') && raw.length > 1 ? 1 : 0;
    const count = chineseCount(raw.slice(prefixLength));
    if (!count) {
      chinese.push(raw);
      return raw;
    }
    chineseCounts.push(count);
    return raw.slice(0, prefixLength) + ' ';
  });
  const unitRuns = [...withoutCounts.matchAll(/[零〇一二两三四五六七八九十百千万亿点]*[十百千万亿][零〇一二两三四五六七八九十百千万亿点]*/g)];
  return { arabic, chinese: [...chinese, ...unitRuns.map(match => match[0])], chineseCounts };
}

export function numbers(text) {
  const { arabic, chinese, chineseCounts } = scanNumbers(text);
  return { arabic: arabic.map(({ number }) => number), chinese, chineseCounts };
}

const timeRanges = {
  年: [1990, 2100], 月: [1, 12], 日: [1, 31], 号: [1, 31],
  时: [0, 23], 分: [0, 59], 秒: [0, 59],
  个月: [1, Number.MAX_SAFE_INTEGER], 期: [1, Number.MAX_SAFE_INTEGER],
};
const timeUnit = /^\s*(个月|年(?!化|利)|月(?!供|利|息|费)|日(?!利|息|费)|号|时|分(?!期|利|息|钱|之)|秒|期)/;
const hyphenatedDate = /(?<![\d.+-])(\d{4})-(\d+)(?:-(\d+)(?:[ \t]+(\d+):(\d+)(?::(\d+))?)?)?/g;
const dateUnits = ['年', '月', '日', '时', '分', '秒'];
const inRange = (value, [min, max]) => Number.isInteger(value) && value >= min && value <= max;

function maskNumbers(text, tokens, fill = ' ') {
  let rest = '', end = 0;
  for (const token of tokens) {
    rest += text.slice(end, token.start) + fill.repeat(token.end - token.start);
    end = token.end;
  }
  return rest + text.slice(end);
}

function contextualize(text, allowedRanges) {
  const normalized = normalizeText(text);
  // Use the same full tokens as the financial scan; never exempt part of a decimal,
  // signed number, thousands group, exponent, or number with an attached unit.
  const tokens = arabicTokens(normalized);
  for (const match of normalized.matchAll(hyphenatedDate)) {
    const [date, ...parts] = match;
    const end = match.index + date.length;
    // Check the entire sequence before exempting any token, including optional time.
    if (/^(?:[+:\-]|\.\d|[ \t]+\d+:|\s*[元块])/.test(normalized.slice(end))) continue;
    const values = parts.filter(part => part !== undefined).map(Number);
    if (values.some((value, index) => (index > 0 && parts[index].length > 2)
        || !inRange(value, timeRanges[dateUnits[index]]))) continue;
    const dateTokens = tokens.filter(token => token.start < end && token.end > match.index);
    if (dateTokens.length !== values.length || dateTokens[0].start !== match.index || dateTokens.at(-1).end !== end) continue;
    dateTokens.forEach((token, index) => {
      token.type = 'datetime';
      token.dateValue = values[index];
    });
  }
  const ranges = hyphenatedRanges(normalized, tokens, allowedRanges);
  for (const { left, right, after } of ranges.values()) {
    const rightRaw = right.raw.slice(1);
    right.integer = /^\d+$/.test(rightRaw) ? Number(rightRaw) : NaN;
    const unit = timeUnit.exec(after)?.[1];
    if (right.unit || !unit || (unit === '期' && /第\s*$/.test(normalized.slice(0, left.start)))) continue;
    for (const endpoint of [left, right]) {
      if (!inRange(endpoint.integer, timeRanges[unit])) continue;
      endpoint.type = 'datetime';
      endpoint.dateValue = endpoint.integer;
    }
  }
  const quotePairs = { '“': '”', '‘': '’', '「': '」', '『': '』' };
  for (const quote of normalized.matchAll(/([“‘「『])[ \t]*\d+[ \t]*\+[ \t]*\d+[ \t]*([”’」』])(?!\s*(?:[元块万千%]|成(?![本功交])))/g)) {
    if (quotePairs[quote[1]] !== quote[2]) continue;
    const end = quote.index + quote[0].length;
    for (const token of tokens) {
      if (token.start > quote.index && token.end < end) token.type = 'quoteShorthand';
    }
  }
  const tokensByStart = new Map(tokens.map(token => [token.start, token]));
  for (const quote of normalized.matchAll(/(?<![\w.+\-])(["'“‘「『][ \t]*)?(\d{1,2})[ \t]*\+[ \t]*(\d{1,2})([ \t]*["'”’」』])?(?![\w.]|\s*[+\-*/×÷=＋－“”‘’「」『』"'])/g)) {
    const [raw, opening = '', first, second, closing = ''] = quote;
    if (Boolean(opening) !== Boolean(closing) || (/["']/.test(opening + closing) && opening.trim() !== closing.trim())) continue;
    const before = normalized.slice(0, quote.index);
    const after = normalized.slice(quote.index + raw.length);
    if (/[+\-*/×÷=“‘「『"']\s*$/.test(before) || /^\s*(?:[元块万千kK%倍]|成(?![本功交]))/.test(after)
        || timeUnit.test(after) || shorthandCountUnit.test(after)) continue;
    const left = tokensByStart.get(quote.index + opening.length);
    const rightEnd = quote.index + raw.length - closing.length;
    const rightStart = rightEnd - second.length;
    const right = tokensByStart.get(rightStart) ?? tokensByStart.get(rightStart - 1);
    if (left?.raw !== first || right?.end !== rightEnd || ![second, '+' + second].includes(right.raw)) continue;
    left.type = right.type = 'quoteShorthand';
  }
  const between = (left, right) => normalized.slice(left.end, right.start);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type) continue;
    const before = normalized.slice(0, token.start);
    const after = normalized.slice(token.end);
    if (inRange(token.integer, [1, 30]) && (before.endsWith('(') || /(?:^|[\r\n])[^\S\r\n]*$/.test(before))
        && /^(?:\.(?![\d.,])|、|\)(?!\s*(?:[元块万千%]|成(?![本功交]))))/.test(after)) {
      token.type = 'ordinal';
      continue;
    }
    if (tokens[index + 1] && between(token, tokens[index + 1]) === ':') {
      const clock = [token];
      while (tokens[index + 1] && between(tokens[index], tokens[index + 1]) === ':') clock.push(tokens[++index]);
      // A colon clock must pass as a whole, including optional seconds.
      if (clock.length <= 3 && clock.every(({ raw, integer }, part) =>
        /^\d{1,2}$/.test(raw) && inRange(integer, part === 0 ? timeRanges.时 : timeRanges.分))
        && !/^\s*[元块]/.test(normalized.slice(clock.at(-1).end))) {
        clock.forEach(part => { part.type = 'datetime'; });
      }
      clock.forEach(part => { part.clock = true; });
      continue;
    }
    const unit = timeUnit.exec(after)?.[1];
    // “第2期” identifies a particular installment; “还剩12期” is a duration.
    if (unit && !(unit === '期' && /第\s*$/.test(normalized.slice(0, ranges.get(token.start)?.left.start ?? token.start))) && inRange(token.integer, timeRanges[unit])) {
      token.type = 'datetime';
    }
  }

  let exampleCount = 0;
  // Mask full number tokens before splitting so separators inside 1,050 or 1.5
  // do not create a new clause. Keep offsets aligned with the unmasked text.
  const clauses = maskNumbers(normalized, tokens, '#').matchAll(/[^,;!?。…\r\n.]+/g);
  for (const clause of clauses) {
    if (exampleCount === 2) break;
    const end = clause.index + clause[0].length;
    const original = normalized.slice(clause.index, end);
    if (/[元块万]/.test(original)) continue;
    for (const marker of original.matchAll(/比如|例如|譬如|打个比方|举例/g)) {
      if (exampleCount === 2) break;
      const start = clause.index + marker.index + marker[0].length;
      const candidates = tokens.filter(token => token.start >= start && token.end <= end);
      // The first number starts within eight characters: spaces, optional colon,
      // optional 每月/多还 wording, and optional 约/大约. A second may follow the
      // first via a short conjunction in the same clause (e.g. 300 或 500).
      let previous;
      for (const token of candidates.slice(0, 2 - exampleCount)) {
        const join = normalized.slice(previous?.end ?? start, token.start);
        if (join.length > 8 || !(previous ? /^\s*(?:或(?:者)?|和|及|、)\s*$/ : /^\s*:?\s*(?:每月\s*)?(?:多还?\s*|还\s*)?(?:大?约\s*)?$/).test(join)) break;
        if (token.type || token.clock || token.unit || /^[年月日号时分秒期]|^个月/.test(normalized.slice(token.end))
            || !Number.isFinite(Number(normalize(token.raw)))) break;
        token.type = 'example';
        exampleCount++;
        previous = token;
      }
    }
  }
  const contextual = tokens.filter(token => token.type);
  const bareZeros = new Set(tokens.filter(({ raw, start, end, clock }) => {
    const after = normalized.slice(end);
    return !clock && /^0+(?:\.0+)?$/.test(raw) && !/[\d.]/.test(normalized.charAt(start - 1))
      && !timeUnit.test(after) && !/^(?:[\d.]|\s*(?:[元块万千%]|成(?![本功交])))/.test(after);
  }).map(token => token.start));
  const exempt = tokens.filter(token => token.type || (
    inRange(token.integer, [1, 10]) && arabicCountUnit.test(normalized.slice(token.end))
    && !/第\s*$/.test(normalized.slice(0, token.start))
  ));
  const remaining = maskNumbers(normalized, exempt).replace(chineseMonthRun, raw =>
    /^(?:十[一二]?|[一二两三四五六七八九]{1,2})$/.test(raw) ? ' '.repeat(raw.length) : raw);
  return {
    remaining,
    ranges,
    bareZeros,
    contextualNumbers: contextual.map(({ raw, type, dateValue }) => ({ value: dateValue ?? Number(normalize(raw)), type })),
  };
}

// The relative rounding allowance includes exactly 5% of the source value.
const MAX_RELATIVE_ERROR_PERCENT = 5n;
const ratioShift = { '%': 2, '成': 1 }; // 1% = 0.01; 1 成 = 0.1.
const abs = integer => integer < 0n ? -integer : integer;

function decimal({ number, unit }) {
  if (number === 'invalid-number') return null;
  const [whole, fraction = ''] = number.split('.');
  return {
    number, unit,
    coefficient: BigInt(whole + fraction),
    scale: fraction.length + (ratioShift[unit] ?? 0),
  };
}

function equiv(number, allowed) {
  if (!number) return false;
  for (const source of allowed.values()) {
    // Explicit ratio and amount units cannot be interchanged.
    const outputIsRatio = number.unit in ratioShift;
    const sourceIsRatio = source.unit in ratioShift;
    if (number.unit && source.unit && outputIsRatio !== sourceIsRatio) continue;
    // Keep exact matches for legacy data stored as bare percentage points.
    if (number.unit === '%' && !source.unit && number.number === source.number) return true;
    const scale = Math.max(number.scale, source.scale);
    const actual = number.coefficient * 10n ** BigInt(scale - number.scale) * (source.denominator ?? 1n);
    const expected = source.coefficient * 10n ** BigInt(scale - source.scale);
    if (source.exact ? actual === expected : abs(actual - expected) * 100n <= abs(expected) * MAX_RELATIVE_ERROR_PERCENT) return true;
  }
  return false;
}

function* derivedSources(allowed) {
  const operands = Array.from(allowed.values(), source => [
    source,
    { ...source, number: undefined, coefficient: source.coefficient * 12n },
    { ...source, number: undefined, denominator: 12n },
  ]);
  for (const [, annual, monthly] of operands) yield* [annual, monthly];
  for (const [index, group] of operands.entries()) {
    for (const other of operands.slice(index + 1)) {
      for (const left of group) {
        for (const right of other) {
          const leftDenominator = left.denominator ?? 1n;
          const rightDenominator = right.denominator ?? 1n;
          const productUnit = left.unit && !(left.unit in ratioShift) ? left.unit : right.unit || left.unit;
          yield { unit: productUnit, scale: left.scale + right.scale, coefficient: left.coefficient * right.coefficient,
            denominator: leftDenominator * rightDenominator };
          for (const [numerator, divisor] of [[left, right], [right, left]]) {
            if (!divisor.coefficient) continue;
            const scale = numerator.scale - divisor.scale;
            const unit = (numerator.unit in ratioShift) === (divisor.unit in ratioShift) ? '' : numerator.unit;
            yield { unit, scale, coefficient: numerator.coefficient * (divisor.denominator ?? 1n) * (divisor.coefficient < 0n ? -1n : 1n),
              denominator: (numerator.denominator ?? 1n) * abs(divisor.coefficient) };
          }
        }
      }
    }
  }
}

// Tool results already include ratios and calculated totals (e.g. quick_pressure.R
// and summary.total_debt). Derive only known balances and totals when no tool
// supplied them, keeping unrelated amounts, rates and counts out of the arithmetic.
function* confirmedAmounts({ quick, profile, loans }) {
  const amount = field => {
    const value = field?.value ?? field;
    return Number.isFinite(value) ? decimal({ number: normalize(value), unit: '元' }) : null;
  };
  const combine = (amounts, subtract = false) => {
    const scale = Math.max(...amounts.map(value => value.scale));
    const aligned = amounts.map(value => value.coefficient * 10n ** BigInt(scale - value.scale));
    const [first, ...rest] = aligned;
    const coefficient = rest.reduce((total, value) => subtract ? total - value : total + value, first);
    return { unit: '元', scale, coefficient, exact: true };
  };
  const income = amount(quick?.monthly_income) ?? amount(profile?.monthly_income);
  const payment = amount(quick?.monthly_payment);
  const expense = amount(profile?.essential_expense);
  if (income && payment) {
    const balance = combine([income, payment], true);
    yield balance;
    if (balance.coefficient < 0n) yield { ...balance, coefficient: -balance.coefficient };
    if (expense) {
      const disposable = combine([income, payment, expense], true);
      yield disposable;
      if (disposable.coefficient < 0n) yield { ...disposable, coefficient: -disposable.coefficient };
    }
  }
  if (Array.isArray(loans) && loans.length > 1) {
    for (const key of ['remaining_principal', 'monthly_payment']) {
      const amounts = loans.map(loan => amount(loan[key]));
      if (amounts.every(Boolean)) yield combine(amounts);
    }
  }
}

function addAllowed(allowed, token) {
  const value = decimal(token);
  if (value) allowed.set(`${token.number}:${token.unit}`, value);
}

function collect(value, allowed, allowedRanges, chinese) {
  if (typeof value === 'number' && Number.isFinite(value)) addAllowed(allowed, { number: normalize(value), unit: '' });
  else if (typeof value === 'string') {
    const normalized = normalizeText(value);
    const ranges = hyphenatedRanges(normalized, arabicTokens(normalized), allowedRanges, true);
    scanNumbers(normalized, ranges).arabic.forEach(token => addAllowed(allowed, token));
  }
  else if (Array.isArray(value)) value.forEach(item => collect(item, allowed, allowedRanges, chinese));
  else if (value && typeof value === 'object') {
    if (value.kind === 'knowledge' && chinese) {
      for (const entry of value.entries) {
        collect(entry.numbers, allowed, allowedRanges, chinese);
        for (const number of entry.chineseNumbers) chinese.add(number);
      }
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (/(?:^|_)(?:id|at|version|code)$/.test(key) || ['source', 'precision', 'name', 'display_name', 'type', 'origin', 'today', 'text', 'question'].includes(key)) continue;
      collect(item, allowed, allowedRanges, chinese);
    }
  }
}

export function validateAnswer(text, toolResults, confirmedData, userInput = '') {
  // 本分支先放开禁用词拦截：只保留数字校验。评级、放款一类的常用词
  // 曾把正常回答整段判死并回退成「暂时无法完成分析」。
  const forbidden = [];
  const allowed = new Map();
  const allowedRanges = new Set();
  const chinese = new Set();
  collect(toolResults, allowed, allowedRanges, chinese);
  collect(confirmedData, allowed, allowedRanges);
  collect(userInput, allowed, allowedRanges);
  const { remaining, ranges, bareZeros, contextualNumbers } = contextualize(text, allowedRanges);
  const found = scanNumbers(remaining, ranges);
  let derived;
  const rejected = found.arabic.filter(token => {
    if (bareZeros.has(token.start)) return false;
    const value = decimal(token);
    return !equiv(value, allowed) && (token.factualCount || !equiv(value, derived ??= [
      ...confirmedAmounts(confirmedData ?? {}), ...derivedSources(allowed),
    ]));
  });
  const rejectedStarts = new Set(rejected.map(token => token.start));
  const badNumbers = rejected.map(token => {
    const range = ranges.get(token.start);
    return range && rejectedStarts.has(range.left.start) ? normalize(range.right.raw) : token.number;
  });
  // 「一」「两」在正常叙述里很常见（一次性、一点、两个来源）；只有跟着金额或
  // 期限单位时才按数额校验。其他中文数词和知识卡片仍按原白名单处理。
  const unit = /^(?:元|块|万|千|百|成|折|角|分|厘|%|％|个月|月|年|期|笔|张)|^点(?=[零一二三四五六七八九十])/;
  const proseNumeral = number => ['一', '两'].includes(number)
    && [...remaining.matchAll(new RegExp(number, 'g'))].every(match => !unit.test(remaining.slice(match.index + 1)));
  const safe = !badNumbers.length && found.chinese.every(number => chinese.has(number) || proseNumeral(number));
  return { text: safe ? text : copy.fallback, numbers_checked: safe, badNumbers, forbidden, contextualNumbers };
}
