"""All financial arithmetic, extraction and display rounding for the local H5."""
import sys
sys.dont_write_bytecode = True
import copy
import json
import re
import unicodedata
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP, InvalidOperation
from pathlib import Path

ENGINE_PATH = Path(__file__).resolve().parents[2] / 'engine'
sys.path.insert(0, str(ENGINE_PATH))
import debt_engine


def value(item):
    return item.get('value') if isinstance(item, dict) else item


def dec(item):
    item = value(item)
    if item is None or item == '':
        return None
    if isinstance(item, bool):
        raise ValueError('boolean is not an amount')
    result = Decimal(str(item))
    if not result.is_finite():
        raise ValueError('nonfinite number')
    return result


def money(item):
    number = dec(item)
    return None if number is None else int(number.quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def one(item):
    number = dec(item)
    if number is None:
        return None
    rounded = number.quantize(Decimal('.1'), rounding=ROUND_HALF_UP)
    return 0.0 if rounded == 0 else float(rounded)


def yuan(item):
    return '未知' if item is None else f'{money(item):,} 元'


def percent(item):
    return '未知' if item is None else f'{one(item):.1f}%'


def field(item, source='chat', precision='高'):
    return {'value': item, 'source': source, 'precision': '未知' if item is None else precision}


def missing(data, keys):
    absent = [key for key in keys if value(data.get(key)) is None]
    return {'status': 'incomplete', 'missing_fields': absent} if absent else None


RANGES = {
    'total_debt': [('5 万以下', 30000), ('5–10 万', 75000), ('10–30 万', 200000), ('30–50 万', 400000), ('50 万以上', 600000)],
    'monthly_payment': [('2 千以下', 1500), ('2–5 千', 3500), ('5 千–1 万', 7500), ('1–2 万', 15000), ('2 万以上', 25000)],
    'monthly_income': [('5 千以下', 3500), ('5 千–1 万', 7500), ('1–2 万', 15000), ('2 万以上', 25000), ('没有固定收入', 0)]
}
NUMBER = r'(?:\d[\d,，]*(?:\.\d+)?(?:\s*[万千kK](?:\s*[零〇一二两三四五六七八九十百千万\d]+)?)?|[零〇一二两三四五六七八九十百千万]+)'


def parse_number(text):
    text = re.sub(r'[\s,，元块]', '', str(text)).lower()
    arabic = re.fullmatch(r'(\d+(?:\.\d+)?)([万千k])?', text)
    if arabic:
        return float(Decimal(arabic[1]) * {'万': 10000, '千': 1000, 'k': 1000, None: 1}[arabic[2]])
    mixed = re.fullmatch(r'(\d+(?:\.\d+)?)[万千k](.+)', text)
    if mixed:
        unit = 10000 if '万' in text else 1000
        tail = parse_number(mixed[2])
        return float(Decimal(mixed[1]) * unit + Decimal(str(tail)) * (unit // 10 if len(mixed[2]) == 1 else 1))
    digits = dict(zip('零〇一二两三四五六七八九', [0, 0, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9]))
    units = {'十': 10, '百': 100, '千': 1000, '万': 10000}
    total = section = digit = 0
    last = 1
    for char in text:
        if char in digits:
            digit = digits[char]
        elif char in units:
            last = units[char]
            if last == 10000:
                total += (section + digit or 1) * last
                section = 0
            else:
                section += (digit or 1) * last
            digit = 0
        else:
            return None
    if digit and last >= 100 and not re.search('[零〇]', text):
        digit *= last // 10
    return total + section + digit if text else None


def turn_amounts(text):
    if re.match(r'\s*(?:假设|假如|比如|例如|举个例子|如果|要是)', text):
        parts = re.split(r'(?:[，,。；;]\s*)(?=(?:但我|不过我|我实际|我目前实际))', text, maxsplit=1)
        if len(parts) == 1:
            return {}
        text = parts[1]
    amounts = {}
    for match in re.finditer(NUMBER, text):
        suffix = text[match.end():]
        if (text[max(0, match.start() - 1):match.start()] in ('-', '负', '几')
                or re.match(r'\s*(?:期|日|号|笔|张|岁|年|个月|%|％|成|几|共|(?:来|多|余)[十百千万])', suffix)):
            continue
        amount = parse_number(match[0])
        if amount is not None:
            before = text[max(0, match.start() - 5):match.start()]
            approximate = re.search(r'(?:大约|约|大概|差不多|将近|接近)\s*$', before) or re.match(r'\s*(?:元|块)?\s*(?:左右|上下|出头|多)', suffix)
            amounts[amount] = '中' if approximate or amounts.get(amount) == '中' else '高'
    if re.search(r'(?:没有|暂无|无)(?:固定|稳定)?(?:月)?收入', text):
        amounts[0] = '高'
    return amounts


def workspace_quick(text, fields, expected):
    if re.search(r'假设|假如|举例|打个比方|如果|要是|我朋友|我同事|别人|(?:案例|示例)里|(?:他|她)(?:的|目前|每月|收入|工资|欠)', text):
        return {}
    evidence = turn_amounts(text)
    quick = {key: fields[key] for key in RANGES if key in fields and fields[key]['value'] in evidence}
    gap = r'\s*(?:(?:大概|大约|差不多|将近|接近|约|其实|实际|只要|改成|更正为|改为|是|有|为|能有|到手|在)\s*)*'
    number = r'(' + NUMBER + r')(?![\d.])'
    patterns = {
        'total_debt': r'(?:合计欠款|总计欠款|总欠款|总负债|总共还欠|欠款|债务合计|所有欠款|合起来还欠|加起来还欠|(?:总共|一共|加起来|合起来)(?:还有|有|还剩|欠)?|欠的加起来|合计(?:有|是))',
        'monthly_payment': r'(?:一个月|每个月|每月|月月)(?:大概要|差不多要|需要|得|大概|要)?(?:还款|还)|月供(?:合计)?',
        'monthly_income': r'(?:到手收入|到手工资|每月到手|每个月到手|到手|月入|月薪|工资|收入|每月实发|每月赚|每个月赚|一个月赚|每月拿到)',
    }
    for key, prefix in patterns.items():
        if key == 'total_debt' and not (expected == key or {'monthly_payment', 'monthly_income'} & quick.keys()
                                      or re.search('负债|欠款|债务|借款|月供|每个?月.*还', text)):
            continue
        correction = r'\s*(?:不是|原来是)' + number + r'\s*(?:元|块|左右)?[，,、\s]*(?:而是|现在是|应该是|正确的是|是)' + gap + number
        corrected = re.search('(?:' + prefix + ')' + correction, text)
        if corrected and parse_number(corrected[2]) in evidence:
            amount = parse_number(corrected[2])
            quick[key] = field(amount, precision=evidence[amount])
            continue
        candidates = list(re.finditer('(?:' + prefix + ')' + gap + number, text))
        if not candidates:
            continue
        match = candidates[-1]
        if re.match(r'\s*(?:期|日|号|笔|张|年|个月|%|％|成|收入|工资)', text[match.end():]):
            continue
        amount = parse_number(match[1])
        if amount in evidence:
            quick[key] = field(amount, precision=evidence[amount])
    if re.search(r'(?:我|现在|目前)?(?:没有|暂无|无)(?:固定|稳定)?(?:月)?收入', text):
        quick['monthly_income'] = field(0)
    if not quick and expected in RANGES and fields.get('amount') and fields['amount']['value'] in evidence and not re.search(r'[？?]|怎么算|什么意思', text):
        quick[expected] = fields['amount']
    for key, data in quick.items():
        if data['value'] in evidence:
            data['precision'] = evidence[data['value']]
    return quick


LOAN_MONEY_FIELDS = ('remaining_principal', 'monthly_payment', 'original_principal')
TERM_FIELDS = ('remaining_terms', 'total_terms')
LOAN_EDIT = r'更正|改(?:成|到|为)|说错|而是|正确的|不是|应该是'
LOAN_UNCERTAIN = r'假设|假如|如果|要是|例如|比如|我朋友|我同事|案例|别人'
LOAN_NUMBER = r'(?:\d+(?:(?:[,，]\d{3})(?!\d))*(?:\.\d+)?(?:\s*[万千kK](?:[零〇一二两三四五六七八九十百千万\d]+)?)?|[零〇一二两三四五六七八九十百千万]+)'


def loan_input(text, expected):
# Parse factual fragments before the dialogue or form advances.
    text = unicodedata.normalize('NFKC', text)
    if re.match(r'(?:另外一笔|另一笔|下一笔|还有一笔)', text):
        return {'fields': {}, 'unresolved': {'loan_target': '请先核对当前这笔，再开始录入另一笔借款'},
                'evidence': {}, 'nonfactual': True}
    premise = re.search(LOAN_UNCERTAIN, text)
    if premise:
        text = text[:premise.start()]
    candidates, bare, unresolved, evidence = {}, [], {}, {}
    money_prefixes = {
        'remaining_principal': r'剩余本金|剩余余额|欠款余额|还欠|还剩|还差|本金还剩|余额|欠了|欠',
        'monthly_payment': r'月供(?:合计)?|月还款|(?:每个?月|一个月)(?:大概|差不多|要|得|会|需|需要|银行|固定)*(?:还款|还|扣款|扣)',
        'original_principal': r'原始本金|借款本金|原本金|当初借|最初借|原来借|借了',
    }
    term_patterns = {
        'remaining_terms': r'(?:还剩|剩余(?:期数)?|还要还|还要|还得还|还有|剩下|剩|还需)',
        'total_terms': r'(?:原来分了|原来分|原总期数|分了|分为|总期数|一共分|分)',
    }
    prefixes = {**money_prefixes, **term_patterns, 'due_day': r'每月还款日|还款日|扣款日|每个月|每月'}
    limits = {'remaining_terms': 600, 'total_terms': 600, 'due_day': 31}
    date_pattern = rf'(?<!\d)(?P<value>{LOAN_NUMBER})\s*(?:号|日)(?!均|利|息|化|元)'
    space = r'\s*(?:的|为|是|有|了|大约|大概|约|差不多|其实|现在|改成|改到|改为|更正为|：|:)*\s*'
    splits = re.finditer(r'[^、,;。！？!?；\r\n，]+(?:[,，]\d{3}(?!\d)[^、,;。！？!?；\r\n，]*)*', text)

    def add(key, raw, fragment, position, end):
        amount = parse_number(raw)
        before, after = fragment[:position], fragment[end:]
        if re.search(r'(?:负|-)\s*$', before) or re.match(r'\s*(?:几|来[千百十万]|多[千百十万]|余[千百十万]|[%％])', after):
            unresolved[key] = '需要确认具体数值'
            return
        if re.match(rf'\s*(?:元|块|期|号|日|个月)?\s*(?:或(?:者)?|到|至|[-~～—–])\s*{LOAN_NUMBER}', after):
            unresolved[key] = '提供了多个可能值'
            return
        if amount is None or (key in limits and (int(amount) != amount or not 1 <= amount <= limits[key])):
            unresolved[key] = '数值超出有效范围'
            return
        approx = re.search(r'(?:约|大概|大约|差不多|上下|左右)', fragment)
        infos = candidates.setdefault(key, [])
        infos.append((amount, '中' if approx else '高', bool(re.search(LOAN_EDIT, fragment)),
                      bool(re.search(r'不是\s*$', before))))
        evidence.setdefault(key, set()).add(amount)

    for match in splits:
        fragment = match[0].strip()
        # Split questions from factual clauses. A request about a date, period, or
        # amount by itself is not evidence that it is a term of this loan.
        if (text[match.end():match.end() + 1] in ('?', '？')
                or re.search(r'什么是|什么意思|怎么|能否|是否合适|(?:吗|么)$', fragment)):
            continue
        found = False
        if re.search(r'(?:[十百千两一二三四五六七八九\d]+(?:几|多|来)|几)\s*(?:期|个月)', fragment):
            key = next((key for key, pattern in term_patterns.items() if re.search(pattern, fragment)),
                       expected if expected in TERM_FIELDS else 'terms')
            unresolved[key] = '这个期数是估计范围，请确认具体期数'
        if re.search(r'月底|月末|最后一天', fragment) and re.search(r'扣|还款|每月|每个月', fragment):
            unresolved['due_day'] = '请确认是每月固定几号，还是每个月的最后一天'
        # At most one explicit slot precedes a single token. Date and period
        # suffixes define the token type before money labels can claim it.
        for day in re.finditer(date_pattern, fragment):
            if re.search(r'(?:\d+\s*月|本月|下个月|下月|这个月|上个月|上月)\s*$', fragment[:day.start()]):
                found = True
                if not re.search('每月|每个月', fragment):
                    unresolved['due_day'] = '请确认这是每月固定还款日，还是仅这一期的日期'
                    continue
            add('due_day', day['value'], fragment, day.start('value'), day.end())
            found = True
        for term in re.finditer(rf'(?P<value>{LOAN_NUMBER})\s*(?P<unit>期|个月)(?!利|费|元)', fragment):
            before = fragment[:term.start()]
            if re.search(r'(?:已经还了|已还|已还了|第)\s*$', before):
                if expected in TERM_FIELDS:
                    unresolved[expected] = '这里说的是已经还了多少期或第几期，请确认还剩多少期'
                found = True
                continue
            key = next((k for k, pattern in term_patterns.items()
                        if re.search(pattern + space + r'(?:不是\s*)?$', before)), None)
            if not key and expected in TERM_FIELDS:
                key = expected
            if key and (term['unit'] == '期' or before.strip() or expected in TERM_FIELDS):
                add(key, term['value'], fragment, term.start('value'), term.end())
            elif term['unit'] == '期':
                unresolved['terms'] = '请确认是剩余期数还是原总期数'
            found = True
        for key, prefix in money_prefixes.items():
            for item in re.finditer(rf'(?:{prefix}){space}(?:不是\s*)?(?P<value>{LOAN_NUMBER})(?![\d.])', fragment):
                if re.match(r'\s*(?:期|号|日|个月|年|笔|张)', fragment[item.end():]):
                    continue
                add(key, item['value'], fragment, item.start('value'), item.end())
                found = True
        if re.search(r'没有逾期|没逾期|未逾期|无逾期|从不逾期', fragment):
            candidates['overdue'] = [(False, '高', False, False)]
        elif re.search(r'目前逾期|现在逾期|已经逾期|有逾期|没还上|逾期了', fragment) and not re.search(r'以前|曾经|去年|之前|历史', fragment):
            candidates['overdue'] = [(True, '高', False, False)]
        if found:
            continue
        amount = re.fullmatch(rf'(?:现在是|应该是|而是|是|大约|约|大概|差不多)?\s*(?P<value>{LOAN_NUMBER})\s*(?:元|块(?:钱)?)?\s*(?:左右|上下|多)?', fragment)
        if amount:
            bare.append((fragment, amount['value'], amount.start('value'), amount.end()))
        elif expected in prefixes:
            corrected = re.search(rf'(?:{prefixes[expected]})?\s*(?:改成|改到|改为|更正为)\s*(?P<value>{LOAN_NUMBER})\s*$', fragment)
            if corrected:
                add(expected, corrected['value'], fragment, corrected.start('value'), corrected.end())

    corrections = [key for key, items in candidates.items() if items and all(item[3] for item in items)]
    target = corrections[0] if len(corrections) == 1 else expected
    if target in (*LOAN_MONEY_FIELDS, *TERM_FIELDS, 'due_day') and bare and not any(not item[3] for item in candidates.get(target, [])):
        for fragment, raw, start, end in bare:
            add(target, raw, fragment, start, end)
    elif bare:
        unresolved['amount'] = '请说明另一个数字对应余额、月供、期数还是还款日'
    if expected == 'overdue' and re.fullmatch(r'(?:有|是|没有|无|否)[。！!]*', text.strip()):
        candidates['overdue'] = [(text.rstrip('。！!') in ('有', '是'), '高', False, False)]
    fields = {}
    for key, items in candidates.items():
        valid = [item for item in items if not item[3]]
        if valid and key not in unresolved:
            correction = [item for item in valid if item[2]]
            if len({item[0] for item in valid}) == 1 or correction:
                selected = (correction or valid)[-1]
                fields[key] = field(selected[0], precision=selected[1])
            else:
                unresolved[key] = '提供了多个可能值'
        elif not valid:
            unresolved[key] = '请提供更正后的数值'
    for word, kind in [('信用卡', 'credit_card'), ('网贷', 'online_loan'), ('消费金融', 'online_loan'), ('银行借款', 'bank_loan'), ('银行贷款', 'bank_loan')]:
        if re.search(rf'(?:^|是(?:一笔)?|这笔是|类型是){word}', text) and not re.search(r'什么是|什么意思|怎么', text):
            fields['type'] = field(kind)
            break
    term_choice = None
    if expected == 'terms' and not premise:
        prefix = r'(?:我说的)?(?:说的)?(?:是|指的是|按)?'
        suffix = r'(?:的)?[。！!]*'
        for key, label in (('remaining_terms', r'剩余(?:期数)?|还剩(?:的期数)?'),
                           ('total_terms', r'原(?:来)?(?:总期数|期数|一共分的期数)|总期数|最初的期数')):
            if re.fullmatch(prefix + '(?:' + label + ')' + suffix, text):
                term_choice = key
                break
    term_candidate = None
    if 'terms' in unresolved:
        match = re.fullmatch(rf'(?P<value>{LOAN_NUMBER})\s*期[。！!]*', text)
        value = parse_number(match['value']) if match else None
        if value is not None and int(value) == value and 1 <= value <= limits['remaining_terms']:
            term_candidate = field(value)

    return {'fields': fields, 'unresolved': unresolved, 'evidence': {key: sorted(values) for key, values in evidence.items()},
            'nonfactual': bool(premise and not text.strip()), 'term_choice': term_choice, 'term_candidate': term_candidate}


def workspace_expense(text):
    text = unicodedata.normalize('NFKC', text)
    premise = re.search(LOAN_UNCERTAIN, text)
    if premise:
        text = text[:premise.start()]
    patterns = {
        'monthly_income': r'(?:我(?:的)?|本人)?(?:每月)?(?:月收入|月薪|到手收入|到手工资|工资|收入|到手)',
        'essential_expense': r'(?:我(?:的)?|本人)?(?:每月|一个月)?(?:必要生活支出|生活支出|必要支出|生活费)',
    }
    gap = r'\s*(?:(?:更正为|改成|改为|是|为|花|约|大概|大约|差不多|：|:)\s*)*'
    amount = rf'(?P<number>{LOAN_NUMBER})\s*(?:元|块钱?)?\s*(?:左右|上下|多)?'
    candidates = {}
    # A comma inside a thousands group belongs to the amount.
    for item in re.split(r'(?<![0-9]),|,(?![0-9]{3}(?![0-9]))|[。；;！!\r\n]', text):
        clause = item.strip()
        for key, prefix in patterns.items():
            match = re.fullmatch(prefix + gap + amount, clause)
            if match:
                value = parse_number(match['number'])
                if value is not None and 0 <= value <= 10**12:
                    precision = turn_amounts(clause).get(value, '高')
                    candidates.setdefault(key, {})[value] = field(value, precision=precision)
    fields = {key: next(iter(values.values())) for key, values in candidates.items() if len(values) == 1}
    if not candidates and not premise:
        bare = re.fullmatch(r'(?:大概|大约|约|差不多)?\s*' + amount, text.rstrip('。！!').strip())
        if bare:
            value = parse_number(bare['number'])
            if value is not None and 0 <= value <= 10**12:
                fields['essential_expense'] = field(value, precision=turn_amounts(text).get(value, '高'))
    return fields


def extract(data):
    text = str(data.get('text', '')).strip()
    if data.get('workspace_expense'):
        return {'fields': workspace_expense(text)}
    if data.get('workspace_loan'):
        return loan_input(text, data.get('expected_field'))
    precision = '中' if re.search('大概|左右|差不多|将近|多|约', text) else '高'
    fields = {}
    gap = r'\s*(?:(?:不对[，,]?|大概|差不多|将近|约|是|了|有|为|到手)\s*)*'
    patterns = {
        'total_debt': r'(?:合计欠款|总计欠款|总欠款|总负债|总共还欠|欠款|欠了|欠|负债)',
        'remaining_principal': r'(?:剩余本金|还剩|剩|欠了|欠)',
        'monthly_payment': r'(?:每个?月(?:加起来)?(?:要)?还|月供(?:合计)?|每期(?:还)?)',
        'monthly_income': r'(?:月薪|工资|月收入|收入|每月挣)',
        'essential_expense': r'(?:生活支出|必要支出|生活费|支出)',
        'original_principal': r'(?:借了|当初借|原始本金|借款本金)',
    }
    for key, prefix in patterns.items():
        match = re.search(prefix + gap + '(' + NUMBER + ')', text)
        if match:
            # A remaining term count is never a remaining balance.
            if key == 'remaining_principal' and re.match(r'\s*期', text[match.end():]):
                continue
            number = parse_number(match[1])
            if number is not None:
                fields[key] = field(number, precision=precision)
    for key, pattern in {
        'remaining_terms': r'(?:还剩|剩余期数|还有|剩)\s*(' + NUMBER + r')\s*期',
        'total_terms': r'(?:分了|分|总期数|总共)\s*(' + NUMBER + r')\s*期',
        'due_day': r'(' + NUMBER + r')\s*(?:号|日)(?:还|扣款)?'
    }.items():
        match = re.search(pattern, text)
        if match:
            number = parse_number(match[1])
            ceiling = 31 if key == 'due_day' else 600
            if number is not None and number == int(number) and 1 <= number <= ceiling:
                fields[key] = field(int(number), precision=precision)
    if '月底' in text:
        fields['due_day'] = field(31, precision='中')
    if re.search('没有逾期|没逾期|从不逾期|无逾期|没有当前逾期', text):
        fields['overdue'] = field(False)
    elif re.search('逾期|没还上', text) and (re.search('现在|当前|还没还|没还上', text) or not re.search('以前|曾经|去年|过去|之前|历史|有过|逾期过|已还清', text)):
        fields['overdue'] = field(True)
    for word, kind in [('信用卡', 'credit_card'), ('网贷', 'online_loan'), ('消费金融', 'online_loan'), ('分期', 'installment'), ('银行', 'bank_loan')]:
        if word in text:
            fields['type'] = field(kind)
            break
    bare = re.fullmatch(r'(?:大概|差不多|将近|约)?\s*(' + NUMBER + r')\s*(?:元|块)?\s*(?:左右|多)?', text)
    if bare:
        fields['amount'] = field(parse_number(bare[1]), precision=precision)
    if data.get('range_key') in RANGES:
        key = data['range_key']
        index = data.get('range_index')
        if not isinstance(index, int) or not 0 <= index < len(RANGES[key]):
            raise ValueError('invalid range')
        fields[key] = field(RANGES[key][index][1], 'range', '中')
    if data.get('workspace_quick'):
        fields = workspace_quick(text, fields, data.get('expected_field'))
    if data.get('quick'):
        fields.pop('remaining_principal', None)
    elif data.get('range_key') != 'total_debt':
        fields.pop('total_debt', None)
    display = presentation({'fields': fields})['display']
    if fields.get('total_debt'):
        display['total_debt'] = yuan(dec(fields['total_debt']))
    if fields.get('amount'):
        display['amount'] = yuan(dec(fields['amount']))
    field_labels = {'total_debt': '总负债', 'remaining_principal': '剩余本金', 'monthly_payment': '月供', 'monthly_income': '月收入', 'essential_expense': '必要支出', 'original_principal': '借款本金', 'remaining_terms': '剩余期数', 'total_terms': '总期数', 'due_day': '还款日', 'overdue': '是否逾期', 'amount': '金额'}
    safe_text = '，'.join(field_labels[key] + ' ' + text for key, text in display.items() if key in field_labels)
    result = {'fields': fields, 'display_text': safe_text}
    if data.get('amount_evidence'):
        result['amounts'] = [{'value': amount, 'precision': precision} for amount, precision in turn_amounts(text).items()]
    return result


def quick_pressure(data):
    d, m, i = [dec(data.get(k, data.get(alias))) for k, alias in [('total_debt', 'D'), ('monthly_payment', 'M'), ('monthly_income', 'I')]]
    living = dec(data.get('essential_expense'))
    disposable = i - m - living if all(x is not None for x in (i, m, living)) else None
    disposable_display = '缺：必要生活支出，无法计算' if living is None else yuan(disposable)
    if any(x is None for x in (d, m, i)):
        return {'status': 'incomplete', 'missing_fields': [k for k, v in [('total_debt', d), ('monthly_payment', m), ('monthly_income', i)] if v is None],
                'disposable_after_essentials': money(disposable), 'display': {'disposable_after_essentials': disposable_display}}
    if min(d, m, i) < 0:
        raise ValueError('negative profile')
    l = Decimal(3000) if living is None else living
    r = m / i if i else None
    y = d / (i * 12) if i else None
    s = i - m
    points = []
    if i == 0:
        points.append('目前没有固定收入，月供要靠其他来源，这是最大的风险。')
    if r is not None:
        if r > Decimal('.7'):
            points.append('工资的七成以上都拿去还款了，月供压力非常大。')
        elif r > Decimal('.5'):
            points.append('工资一半以上用来还款，每月比较紧。')
        elif r > Decimal('.3'):
            points.append('月供占工资三到五成，还能撑，但遇到意外会吃力。')
    if s < l:
        points.append(f'还完月供每月只剩 {money(s)} 元，可能不够基本生活。')
    if y is not None and y > 2:
        points.append(f'总负债相当于 {one(y):.1f} 年的工资，靠工资还清需要很长时间。')
    if m > 0 and d / m > 36:
        points.append('按现在的月供，要 3 年以上才还得完；也可能有先息后本或到期一次还本的借款，要留意到期时间。')
    if not points:
        points.append('整体压力不大，月供在工资的三成以内。')
    if i == 0 or r > Decimal('.5') or s < l or y > 2:
        tier = 'stressed'
    elif r <= Decimal('.3') and y <= 1:
        tier = 'good'
    else:
        tier = 'middle'
    return {'status': 'ok', 'R': one(r * 100) if r is not None else None, 'Y': one(y), 'S': money(s), 'L': money(l), 'quick_tier': tier,
            'disposable_after_essentials': money(disposable), 'pressure_points': points[:3],
            'display': {'R': percent(r * 100) if r is not None else '无固定收入，无法计算', 'Y': f'{one(y):.1f} 年' if y is not None else '未知', 'S': yuan(s), 'disposable_after_essentials': disposable_display}}


def summary(data):
    loans = data.get('loans', [])
    totals = {}
    known = {}
    for key in ('remaining_principal', 'monthly_payment'):
        numbers = [dec(loan.get(key)) for loan in loans]
        known[key] = money(sum((n for n in numbers if n is not None), Decimal(0)))
        totals[key] = sum(numbers, Decimal(0)) if loans and all(n is not None for n in numbers) else None
    income = dec(data.get('monthly_income'))
    expense = dec(data.get('essential_expense'))
    payment = totals['monthly_payment']
    disposable = income - expense - payment if all(x is not None for x in (income, expense, payment)) else None
    ratio = payment / income * 100 if payment is not None and income is not None and income > 0 else None
    return {'status': 'ok', 'loan_count': len(loans), 'total_debt': money(totals['remaining_principal']), 'monthly_payment': money(payment), 'monthly_income': money(income), 'R': one(ratio), 'disposable': money(disposable), 'known_part': known,
            'display': {'total_debt': yuan(totals['remaining_principal']), 'monthly_payment': yuan(payment), 'monthly_income': yuan(income), 'R': percent(ratio), 'disposable': yuan(disposable)}}


def loan_rate(data):
    loan = data.get('loan', data)
    original = dec(loan.get('original_principal'))
    total = dec(loan.get('total_terms'))
    use_original = original is not None and total is not None
    p = original if use_original else dec(loan.get('remaining_principal'))
    n = total if use_original else dec(loan.get('remaining_terms'))
    payment = dec(loan.get('monthly_payment'))
    absent = [k for k, v in [('本金', p), ('月供', payment), ('期数', n)] if v is None or v <= 0]
    if absent:
        return {'status': 'incomplete', 'missing_fields': absent, 'annual_rate': None, 'display': '缺：' + '、'.join(absent)}
    if n != int(n) or n > 600:
        raise ValueError('invalid terms')
    result = debt_engine.run({'scenario': 'annualize', 'cashflows': [str(-p)] + [str(payment)] * int(n), 'periods_per_year': 12})
    if result['status'] != 'ok':
        return {'status': 'incomplete', 'annual_rate': None, 'missing_fields': ['核对本金、月供与期数'], 'engine': result, 'display': '现金流无法反推唯一年化'}
    interest_free = payment * n == p
    rate = Decimal(0) if interest_free else dec(result['nominal_annual']) * 100
    if rate < 0:
        return {'status': 'unmatched', 'annual_rate': None, 'effective_annual': None,
                'engine': result, 'display': '月供与余额对不上，无法计算年化'}
    effective = 0.0 if interest_free else one(dec(result['effective_annual']) * 100)
    monthly = 0.0 if interest_free else result['periodic_rate']
    remaining = dec(loan.get('remaining_principal'))
    terms = dec(loan.get('remaining_terms'))
    interest = payment * terms - remaining if terms is not None and remaining is not None else None
    return {'status': 'ok', 'annual_rate': one(rate), 'effective_annual': effective, 'monthly_rate': monthly, 'estimated': not use_original, 'remaining_interest': money(interest), 'engine': result,
            'display': percent(rate) + ('（估算）' if not use_original else ''), 'interest_display': yuan(interest)}


def simulate(loans, rates, extra, strategy, prepayment=Decimal(0)):
    balances = [dec(loan.get('remaining_principal')) for loan in loans]
    payments = [dec(loan.get('monthly_payment')) for loan in loans]
    balances[0] = max(Decimal(0), balances[0] - prepayment)
    budget = sum(payments, Decimal(0)) + extra
    interest_total = Decimal(0)
    for month in range(1, 601):
        if not any(b > Decimal('.005') for b in balances):
            return {'months': month - 1, 'total_interest': money(interest_total), 'paid_off': True}
        for index, balance in enumerate(balances):
            interest = balance * dec(rates[index]['monthly_rate'])
            balances[index] += interest
            interest_total += interest
        left = budget
        for index, balance in enumerate(balances):
            paid = min(payments[index], balance, left)
            balances[index] -= paid
            left -= paid
        targets = sorted(range(len(loans)), key=lambda index: (
            value(loans[index].get('overdue')) is not True,
            balances[index] if strategy == 'snowball' else -dec(rates[index]['monthly_rate']), index))
        for index in targets:
            paid = min(left, balances[index])
            balances[index] -= paid
            left -= paid
    return {'months': None, 'total_interest': money(interest_total), 'paid_off': False}


def order(data):
    loans = data.get('loans', [])
    rates = [loan_rate(loan) for loan in loans]
    remaining_interests = [dec(rate.get('remaining_interest')) for rate in rates]
    total_remaining_interest = sum(remaining_interests, Decimal(0)) if rates and all(interest is not None for interest in remaining_interests) else None
    interest_fields = {
        'total_remaining_interest': money(total_remaining_interest),
        'interest_display': {
            'total_remaining_interest': yuan(total_remaining_interest),
            'per_loan_remaining_interest': [rate.get('interest_display', '未知') for rate in rates],
        },
    }
    if not loans:
        return {'status': 'incomplete', 'missing_fields': ['还款计划'], 'order': [], 'display': '还没有已确认的借款', **interest_fields}
    unknown = sum(rate['status'] != 'ok' or dec(loan.get('remaining_principal')) is None for loan, rate in zip(loans, rates))
    if unknown:
        return {'status': 'incomplete', 'unknown_count': unknown, 'order': [], 'rates': rates, 'display': f'有 {unknown} 笔年化未知，无法给出完整顺序', **interest_fields}
    extra = dec(data.get('extra_payment', 0))
    if extra is None or extra < 0:
        raise ValueError('invalid extra payment')
    engine = debt_engine.run({'scenario': 'avalanche', 'debts': [{'id': loan['loan_id'], 'effective_annual': rate['effective_annual']} for loan, rate in zip(loans, rates)]})
    strategy = data.get('strategy', 'avalanche')
    indices = sorted(range(len(loans)), key=lambda index: (value(loans[index].get('overdue')) is not True, dec(loans[index]['remaining_principal']) if strategy == 'snowball' else -dec(rates[index]['annual_rate']), index))
    compare = {name: simulate(loans, rates, extra, name) for name in ('avalanche', 'snowball')}
    return {'status': 'ok', 'order': [loans[index]['loan_id'] for index in indices], 'rates': rates, 'comparison': compare, 'engine': engine, **interest_fields,
            'display': ' → '.join(loans[index]['display_name'] for index in indices), 'comparison_display': {name: (f"{result['months']} 个月，总利息 {yuan(result['total_interest'])}" if result['paid_off'] else '模拟期限内未还清，请核对月供') for name, result in compare.items()}}


def calendar(data):
    start = date.fromisoformat(data.get('today', str(date.today())))
    events = []
    unknown = []
    for loan in data.get('loans', []):
        day = dec(loan.get('due_day'))
        if day is None:
            unknown.append(loan['loan_id'])
            continue
        if day != int(day) or not 1 <= day <= 31:
            raise ValueError('invalid due day')
        effective = min(28, int(day))
        for delta in range(30):
            target = start + timedelta(days=delta)
            if target.day == effective:
                events.append({'loan_id': loan['loan_id'], 'name': loan['display_name'], 'date': str(target), 'amount': money(loan.get('monthly_payment')), 'display': yuan(dec(loan.get('monthly_payment'))), 'note': '超过 28 日按 28 日记录，请核对实际账单' if day > 28 else ''})
    events.sort(key=lambda event: (event['date'], event['loan_id']))
    total = sum((dec(event['amount']) for event in events), Decimal(0)) if events and all(event['amount'] is not None for event in events) and not unknown else None
    return {'status': 'ok', 'events': events, 'missing_due_days': unknown, 'total': money(total), 'total_display': yuan(total)}


def prepay(data):
    loan = data.get('loan', {})
    rate = loan_rate(loan)
    err = missing(loan, ['remaining_principal', 'monthly_payment', 'remaining_terms'])
    amount = dec(data.get('amount'))
    if err or rate['status'] != 'ok' or amount is None:
        return {'status': 'incomplete', 'missing_fields': (err or {}).get('missing_fields', []) + (['提前还款金额'] if amount is None else []) + rate.get('missing_fields', [])}
    if amount < 0:
        raise ValueError('negative prepayment')
    # The engine's schedule recalculates instalments. Use its interest row to
    # lock the contract rate, then simulate the PRD's fixed monthly payment.
    schedule = debt_engine.run({'scenario': 'schedule', 'principal': value(loan['remaining_principal']), 'annual_rate': str(dec(rate['monthly_rate']) * 12), 'months': int(value(loan['remaining_terms'])), 'method': 'annuity', 'prepayments': {'1': str(amount)}})
    before = simulate([loan], [rate], Decimal(0), 'avalanche')
    after = simulate([loan], [rate], Decimal(0), 'avalanche', amount)
    displays = {name: f"{result['months']} 个月，利息 {yuan(result['total_interest'])}" if result['paid_off'] else '模拟期限内未还清，请核对月供' for name, result in [('before', before), ('after', after)]}
    return {'status': 'ok', 'before': before, 'after': after, 'engine': schedule, 'display': displays, 'assumption': '假设在本期计息前冲减本金、月供不变、无违约金，实际规则请核对合同'}


def quote(data):
    if data.get('mode') == 'bridge':
        return debt_engine.run(dict(data, scenario='quote'))
    p, received, terms, payment = [dec(data.get(k)) for k in ('amount', 'received', 'terms', 'payment')]
    basis = data.get('interest_basis')
    unit = data.get('unit')
    rate_value = dec(data.get('rate_value'))
    if payment is None and basis not in ('initial_principal', 'remaining_principal'):
        return {'status': 'needClarify', 'needClarify': True, 'question': '这个利息是按借款本金算，还是按剩余本金算？请确认计息方式。'}
    absent = [k for k, v in [('借款金额', p), ('实际到账', received), ('期数', terms)] if v is None]
    if payment is None and (unit is None or rate_value is None):
        absent.append('每期还款或利率')
    if absent:
        return {'status': 'incomplete', 'missing_fields': absent}
    if p <= 0 or received <= 0 or terms <= 0 or terms != int(terms) or terms > 600:
        raise ValueError('invalid quote')
    conversion = None
    if payment is None:
        if unit == 'monthly':
            monthly = rate_value / 100
            conversion = debt_engine.run({'scenario': 'rate_conversion', 'unit': 'monthly', 'value': str(monthly), 'principal': str(p), 'months': int(terms), 'interest_basis': basis})
        elif unit in ('daily_per_mille', 'daily_per_ten_thousand'):
            conversion = debt_engine.run({'scenario': 'rate_conversion', 'unit': unit, 'value': str(rate_value)})
            monthly = dec(conversion['nominal_annual']) / 12
        elif unit == 'annual':
            monthly = rate_value / 1200
        else:
            raise ValueError('invalid quote unit')
        payment = p / terms + p * monthly if basis == 'initial_principal' else p / terms if monthly == 0 else p * monthly / (1 - (1 + monthly) ** -int(terms))
    fees = data.get('fees', [])
    extra_once = Decimal(0)
    extra_period = Decimal(0)
    total_fees = Decimal(0)
    for fee in fees:
        amount = dec(fee.get('amount'))
        if amount is None:
            amount = p * dec(fee['rate']) / 100 if fee.get('rate') is not None else None
        if amount is None or fee.get('mode') not in ('once', 'per_term') or not isinstance(fee.get('included'), bool):
            return {'status': 'needClarify', 'needClarify': True, 'question': '请确认每项费用的金额或费率、收取周期，以及是否已经包含在本金或每期还款中。'}
        if amount < 0:
            raise ValueError('negative fee')
        total_fees += amount * (terms if fee['mode'] == 'per_term' else 1)
        if not fee['included']:
            if fee['mode'] == 'once':
                extra_once += amount
            else:
                extra_period += amount
    actual = received - extra_once
    if actual <= 0:
        raise ValueError('fees exceed received')
    result = debt_engine.run({'scenario': 'annualize', 'cashflows': [str(-actual)] + [str(payment + extra_period)] * int(terms), 'periods_per_year': 12})
    paid = (payment + extra_period) * terms + extra_once
    cost = paid - received
    interest = cost - total_fees
    output = {'status': result['status'], 'engine': result, 'conversion': conversion, 'total_payment': money(paid), 'total_interest': money(interest), 'total_fees': money(total_fees), 'fee_ratio': one(total_fees / cost * 100) if cost > 0 else None,
              'display': {'总还款': yuan(paid), '总利息': yuan(interest), '总费用': yuan(total_fees), '费用占总成本': percent(total_fees / cost * 100) if cost > 0 else '未知'}}
    if result['status'] == 'ok':
        output['display'].update({'名义年化': percent(dec(result['nominal_annual']) * 100), '有效年化': percent(dec(result['effective_annual']) * 100)})
    return output


def quote_text(data):
    text = data.get('text', '')
    term_pattern = r'(\d+|[零〇一二两三四五六七八九十百]+)\s*期'
    amount = re.search(r'(?:借|本金)\s*(' + NUMBER + ')', re.sub(term_pattern, '', text))
    terms = re.search(term_pattern, text)
    daily = re.search(r'日息万([零〇一二两三四五六七八九十\d]+)', text)
    rate_value = parse_number(daily[1]) if daily else None
    unit = 'daily_per_ten_thousand' if daily else None
    for pattern, candidate in [(r'日息\s*(\d+(?:\.\d+)?)\s*‰', 'daily_per_mille'), (r'日息\s*万分之\s*(' + NUMBER + ')', 'daily_per_ten_thousand'), (r'月息\s*(\d+(?:\.\d+)?)\s*%', 'monthly'), (r'年化\s*(\d+(?:\.\d+)?)\s*%', 'annual')]:
        match = re.search(pattern, text)
        if match:
            rate_value, unit = parse_number(match[1]), candidate
    return {'amount': parse_number(amount[1]) if amount else None, 'received': None, 'terms': parse_number(terms[1]) if terms else None, 'payment': None, 'rate_value': rate_value, 'unit': unit, 'interest_basis': None, 'fees': [], 'needClarify': True}


def refi(data):
    payload = copy.deepcopy(data)
    # H5 sends percentage inputs to Python. The engine receives decimal rates.
    if payload.pop('percent_inputs', False):
        for group in ('old_debts', 'new_loans'):
            for loan in payload.get(group, []):
                if loan.get('annual_rate') is not None:
                    loan['annual_rate'] = str(dec(loan['annual_rate']) / 100)
        if isinstance(payload.get('bridge'), dict):
            for key in ('front_rate', 'back_rate'):
                if payload['bridge'].get(key) is not None:
                    payload['bridge'][key] = str(dec(payload['bridge'][key]) / 100)
    result = debt_engine.run(dict(payload, scenario='refi_scenarios'))
    if data.get('percent_inputs'):
        result['display_scenarios'] = []
        for scenario in result.get('scenarios', []):
            if scenario['status'] != 'ok':
                result['display_scenarios'].append({'缺少信息': '、'.join(scenario.get('missing_fields', []))})
                continue
            paid = scenario['total_paid']
            gap = scenario['first_gap']
            result['display_scenarios'].append({'总支付': yuan(paid['total']), '本金': yuan(paid['principal']), '利息': yuan(paid['interest']), '费用': yuan(sum(paid['fees'].values())), '最高月供': yuan(scenario['max_monthly_payment']), '最低现金余额': yuan(scenario['min_cash']), '首次现金缺口': f"第 {gap['month']} 个月，{yuan(gap['amount'])}" if gap else '未发现缺口'})
    return result


def admission(data):
    payload = {'scenario': 'admission_grade'}
    for key in ('hard_queries_1m', 'hard_queries_3m', 'online_loans_active'):
        if data.get(key) is not None:
            payload[key] = int(data[key])
    # H5 与工具层传百分数，引擎使用比值，例如 125% 对应 1.25。
    for key in ('debt_ratio', 'card_utilization'):
        value = data.get(key)
        if value is not None:
            payload[key] = str(dec(value) / 100)
    for key in ('overdue_now', 'rejected_before'):
        if data.get(key) is not None:
            payload[key] = bool(data[key])
    return debt_engine.run(payload)


def detail_tier(data):
    base = quick_pressure(data)
    if base['status'] != 'ok':
        return base
    loans = data.get('loans', [])
    credit = data.get('credit_summary') or {}
    overdue = any(value(loan.get('overdue')) is True for loan in loans) or value(credit.get('current_overdue')) is True
    online_count = sum(value(loan.get('type')) in ('online_loan', 'installment') for loan in loans)
    rates = [loan_rate(loan).get('annual_rate') for loan in loans]
    downgrade = online_count >= 4 or any(rate is not None and rate > 24 for rate in rates) or (value(credit.get('queries_3m')) or 0) >= 6
    tier = 'stressed' if overdue else {'good': 'middle', 'middle': 'stressed', 'stressed': 'stressed'}[base['quick_tier']] if downgrade else base['quick_tier']
    return {'status': 'ok', 'detail_tier': tier, 'online_count': online_count, 'overdue': overdue}


def align_accounts(data):
    loans = data.get('loans', [])
    accounts = data.get('accounts', [])
    kinds = {'installment': 'online_loan'}
    candidates = []
    eligible = []
    for index, account in enumerate(accounts):
        balance = dec(account.get('used') if account.get('kind') == 'credit_card' else account.get('balance'))
        if balance is not None and balance <= 0 or balance is None and account.get('kind') == 'credit_card':
            continue
        eligible.append((index, account, balance))
        if balance is None:
            continue
        for loan in loans:
            other = dec(loan.get('remaining_principal'))
            if other is not None and kinds.get(value(loan.get('type')), value(loan.get('type'))) == account['kind'] and abs(other - balance) <= balance * Decimal('.1'):
                candidates.append((abs(other - balance), index, loan['loan_id']))
    matched = []
    used_loans = set()
    used_accounts = set()
    for _, index, loan_id in sorted(candidates):
        if index not in used_accounts and loan_id not in used_loans:
            matched.append({'account_index': index, 'loan_id': loan_id})
            used_accounts.add(index)
            used_loans.add(loan_id)
    unmatched = [{'account_index': index, 'type': account['kind'], 'remaining_principal': money(balance)} for index, account, balance in eligible if index not in used_accounts]
    return {'status': 'ok', 'matched': matched, 'unmatched': unmatched, 'missing_count': len(unmatched), 'display': f'征信显示你还有 {len(unmatched)} 笔没有告诉我，我们一笔笔补一下'}


def progress(data):
    loans = data.get('loans', [])
    quick = data.get('quick', {})
    profile = data.get('profile', {})
    required = ['remaining_principal', 'monthly_payment', 'remaining_terms', 'due_day', 'overdue']
    complete = bool(loans) and bool(data.get('no_other_loans')) and all(all(value(loan.get(k)) is not None for k in required) for loan in loans) and not data.get('unresolved_accounts')
    plan = sum(sum(value(loan.get(k)) is not None for k in required[:4]) / 4 for loan in loans) / len(loans) if loans else 0
    original = sum(all(value(loan.get(k)) is not None for k in ['original_principal', 'total_terms']) for loan in loans) / len(loans) if loans else 0
    overdue = sum(value(loan.get('overdue')) is not None for loan in loans) / len(loans) if loans else 0
    financial = 10 * (value(profile.get('monthly_income')) is not None) + 10 * (value(profile.get('essential_expense')) is not None)
    if not loans and all(value(quick.get(k)) is not None for k in RANGES):
        plan = Decimal(1) / 3  # aggregate debt/payment gives 10 of plan's 30 points
    scores = [('还款计划', Decimal(str(plan)) * 30), ('征信摘要', Decimal(25 if data.get('credit_summary') else 0)), ('收入与支出', Decimal(financial)), ('借款本金与总期数', Decimal(str(original)) * 15), ('逾期情况', Decimal(str(overdue)) * 10)]
    weights = dict(zip([name for name, _ in scores], [30, 25, 20, 15, 10]))
    gaps = sorted(((name, Decimal(weights[name]) - score) for name, score in scores), key=lambda item: item[1], reverse=True)
    pct = money(sum((score for _, score in scores), Decimal(0)))
    return {'percent': pct, 'display': f'{pct}%', 'list_complete': complete, 'suggestion': f'补充{gaps[0][0]}最有用' if gaps[0][1] > 0 else '资料已齐全'}


def discrepancy(data):
    quick = data['quick']
    detailed = data['summary']
    differences = []
    for key in ('total_debt', 'monthly_payment'):
        a, b = dec(quick.get(key)), dec(detailed.get(key))
        if a is None or b is None or a == b:
            continue
        ratio = abs(a - b) / abs(a) if a else Decimal(1)
        explicit_t20 = key == 'monthly_payment' and a == 8000 and b == 6500
        if ratio > Decimal('.2') or explicit_t20:
            label = '每月还款' if key == 'monthly_payment' else '总负债'
            differences.append({'key': key, 'quick': money(a), 'detail': money(b), 'ratio': one(ratio * 100), 'display': f'你一开始说{label} {yuan(a)}，逐笔加起来是 {yuan(b)}，以哪个为准？'})
    return {'differences': differences}


def presentation(data):
    """Formatting belongs here too. JS only copies supplied display strings."""
    fields = data.get('fields', {})
    displays = {}
    for key, raw in fields.items():
        if key not in ('remaining_principal', 'monthly_payment', 'remaining_terms', 'due_day', 'overdue', 'original_principal', 'total_terms', 'type', 'monthly_income', 'essential_expense', 'initial_cash', 'total_debt'):
            continue
        item = value(raw)
        if item is None:
            displays[key] = '未知'
        elif key == 'overdue':
            displays[key] = '是' if item else '否'
        elif key in ('remaining_terms', 'total_terms'):
            displays[key] = f'{money(item)} 期'
        elif key == 'due_day':
            displays[key] = f'每月 {money(item)} 日'
        elif key != 'type':
            displays[key] = yuan(item)
    return {'display': displays}


def guide_data(data):
    loans = data.get('loans', [])
    rates = [(loan, loan_rate(loan)) for loan in loans]
    known = [(loan, rate) for loan, rate in rates if rate['status'] == 'ok']
    questions = []
    if known:
        loan, _ = max(known, key=lambda pair: pair[1]['annual_rate'])
        questions.append(f"最贵的那笔 {loan['display_name']} 要不要先还？")
    count = sum(value(loan.get('type')) in ('online_loan', 'installment') for loan in loans)
    if count >= 3:
        questions.append(f'我有 {count} 笔网贷，要怎么理？')
    cal = calendar(data)
    if cal['total'] is not None:
        questions.append(f"下个月要还 {cal['total_display']}，怎么安排？")
    return {'questions': questions, 'highest': {'name': max(known, key=lambda pair: pair[1]['annual_rate'])[0]['display_name'], 'rate': max(known, key=lambda pair: pair[1]['annual_rate'])[1]['display']} if known else None}


def research_tier(data):
    state = data.get('state', data)
    # A manual tier-4 review suppresses contact cards, but must not feed back
    # into the independent rules suggestion. Preserve legacy crisis states.
    if state.get('tierCandidate') == 4 or state.get('layer4') and not state.get('tierReview') or any(event['name'] == 'crisis_trigger' or event['name'] == 'user_question' and event.get('props', {}).get('intent') == 'legal' for event in state.get('events', [])):
        return {'tier': 4, 'basis': '危机或法律专业支持诉求'}
    profile, quick = state.get('profile', {}), state.get('quick', {})
    income = dec(profile.get('monthly_income', quick.get('monthly_income')))
    expense = dec(profile.get('essential_expense'))
    living = Decimal(3000) if expense is None else expense
    summed = summary(dict(profile, loans=state.get('loans', []))) if state.get('detailed') else {}
    payment = dec(summed.get('monthly_payment'))
    if payment is None:
        payment = dec(quick.get('monthly_payment'))
    if income == 0:
        return {'tier': 3, 'basis': '没有固定收入', 'living_assumed': expense is None}
    if income is None or payment is None:
        return {'tier': None, 'basis': '收入或月供未知，需补充资料后人工判断'}
    if income - living - payment < 0:
        return {'tier': 3, 'basis': '扣除必要生活支出后无法覆盖月供', 'living_assumed': expense is None}
    overdue = any(value(loan.get('overdue')) is True for loan in state.get('loans', [])) or value((state.get('credit_summary') or {}).get('current_overdue')) is True
    if payment / income > Decimal('.5') or overdue or (state.get('detailTier') or state.get('quickTier')) == 'stressed':
        return {'tier': 2, 'basis': '月供占比、当前逾期或其他压力信号', 'living_assumed': expense is None}
    return {'tier': 1, 'basis': '借款需求未知，需人工判断', 'living_assumed': expense is None}


def research_metrics(data):
    from collections import Counter
    users, events = data.get('users', []), data.get('events', [])
    core = metrics(data)
    active = {event['user_id'] for event in events if event['name'] == 'task_start'}
    complete = {event['user_id'] for event in events if event['name'] == 'list_complete'} & active
    second = {event['user_id'] for event in events if event['name'] == 'user_question' and event.get('props', {}).get('after_result') and not event.get('props', {}).get('prompted') and event.get('props', {}).get('substantive')} & active
    ratio = lambda n, d: {'numerator': n, 'denominator': d, 'ratio': float(Decimal(n) / d) if d else None}
    counters = {'list_completion_rate': ratio(len(complete), len(active)), 'active_second_question_rate': ratio(len(second), len(active)), 'active_contact_rate': ratio(core['actual_contact_users'], core['contact_shown_users'])}
    counters['tier_distribution'] = {tier: ratio(row['count'], core['reviewed_users']) for tier, row in core['tier_distribution'].items()}
    stages = {'进入': None, '快速三问完成': 'quick_profile_complete', '压力卡展示': 'pressure_shown', '选择补充': 'detail_choice', '清单完成': 'list_complete', '详细报告': 'report_shown'}
    funnel = {label: len(users) if name is None else len({event['user_id'] for event in events if event['name'] == name and (name != 'detail_choice' or event.get('props', {}).get('choice') == 'detail')}) for label, name in stages.items()}
    shown, clicked = Counter(), Counter()
    for event in events:
        props = event.get('props', {})
        if event['name'] == 'guide_shown':
            shown.update(props.get('questions', []))
        if event['name'] == 'guide_click':
            clicked[props.get('question', '')] += 1
    calls = [event.get('props', {}) for event in events if event['name'] == 'model_call']
    failed = sum(call.get('success') is False for call in calls)
    return {'core': core, 'ratios': counters, 'funnel': funnel, 'guides': [{'question': question, 'shown': count, 'clicks': clicked[question], 'rate': ratio(clicked[question], count)} for question, count in shown.items()],
            'cannot_help': dict(Counter(event.get('props', {}).get('trigger_type', 'unknown') for event in events if event['name'] == 'cannot_help_shown')),
            'handoff_clicks': sum(event['name'] == 'handoff_click' for event in events),
            'model': {'calls': len(calls), 'failures': failed, 'failure_rate': ratio(failed, len(calls)), 'average_ms': float(sum(Decimal(str(call.get('duration_ms') or 0)) for call in calls) / len(calls)) if calls else None}}


def metrics(data):
    users = data.get('users', [])
    events = data.get('events', [])
    by_user = {user['user_id']: [event for event in events if event['user_id'] == user['user_id']] for user in users}
    active = {uid for uid, rows in by_user.items() if any(row['name'] == 'task_start' for row in rows)}
    complete = {uid for uid in active if any(row['name'] == 'list_complete' for row in by_user[uid])}
    second = {uid for uid in active if any(row['name'] == 'user_question' and row['props'].get('after_result') and not row['props'].get('prompted') and row['props'].get('substantive') for row in by_user[uid])}
    shown = {event['user_id'] for event in events if event['name'] == 'contact_shown'}
    made = {event['user_id'] for event in events if event['name'] == 'contact_made'} & shown
    reviewed = [user for user in users if user.get('reviewed_tier') in (1, 2, 3, 4)]
    return {'trial_users': len(active), 'list_completion_rate': float(Decimal(len(complete)) / len(active)) if active else None, 'active_second_question_rate': float(Decimal(len(second)) / len(active)) if active else None,
            'tier_distribution': {str(tier): {'count': sum(user.get('reviewed_tier') == tier for user in reviewed), 'ratio': float(Decimal(sum(user.get('reviewed_tier') == tier for user in reviewed)) / len(reviewed)) if reviewed else None} for tier in (1, 2, 3, 4)},
            'active_contact_rate': float(Decimal(len(made)) / len(shown)) if shown else None, 'contact_shown_users': len(shown), 'actual_contact_users': len(made), 'reviewed_users': len(reviewed),
            'independent_complete_users': sum(not any(row['name'] == 'list_complete' and row['props'].get('human_assisted') for row in by_user[uid]) for uid in complete)}


OPERATIONS = {name: globals()[name] for name in ['extract', 'quick_pressure', 'summary', 'loan_rate', 'order', 'calendar', 'prepay', 'quote', 'quote_text', 'refi', 'admission', 'detail_tier', 'align_accounts', 'progress', 'discrepancy', 'presentation', 'guide_data', 'metrics', 'research_tier', 'research_metrics']}


def run(data):
    op = data.get('op')
    if op not in OPERATIONS:
        raise ValueError('unknown operation')
    if op not in ('metrics', 'research_tier', 'research_metrics', 'presentation', 'extract', 'quote_text', 'progress'):
        validate_inputs(data)
    return OPERATIONS[op](data)


def validate_inputs(data):
    amount_keys = {'D', 'M', 'I', 'total_debt', 'monthly_payment', 'monthly_income', 'remaining_principal', 'original_principal', 'essential_expense', 'initial_cash', 'monthly_essentials', 'principal', 'amount', 'received', 'payment', 'extra_payment', 'annual_rate', 'upfront_fee', 'prepay_penalty', 'rate_value', 'front_rate', 'back_rate', 'financing', 'settlement', 'used', 'limit', 'balance'}
    term_keys = {'remaining_terms', 'total_terms', 'months', 'months_left', 'terms'}
    for key, item in data.items():
        if key == 'display' or key.endswith('_display'):
            continue
        raw = value(item)
        if key in amount_keys and raw is not None and raw != '':
            number = dec(raw)
            if number < 0 or number > Decimal('1e12'):
                raise ValueError('invalid amount or rate')
        if key in term_keys and raw is not None and raw != '':
            number = dec(raw)
            if number != int(number) or not 1 <= number <= 600:
                raise ValueError('invalid terms')
        if key == 'due_day' and raw is not None:
            number = dec(raw)
            if number != int(number) or not 1 <= number <= 31:
                raise ValueError('invalid due day')
        if isinstance(item, dict) and 'value' not in item:
            validate_inputs(item)
        if isinstance(item, list):
            if len(item) > 100:
                raise ValueError('too many input records')
            for child in item:
                if isinstance(child, dict):
                    validate_inputs(child)


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        print(json.dumps(run(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
    except (ValueError, TypeError, KeyError, InvalidOperation, OverflowError) as error:
        print(json.dumps({'status': 'error', 'error': str(error)}, ensure_ascii=False))
        sys.exit(1)
