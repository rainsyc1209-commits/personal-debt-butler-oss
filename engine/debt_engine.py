"""Offline, explicit-input debt arithmetic. Amounts are decimal yuan."""
import calendar
import json
import math
import copy
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

D = lambda x: Decimal(str(x))
THRESHOLDS = json.loads(Path(__file__).with_name('thresholds.json').read_text(encoding='utf-8'), parse_float=Decimal)

def money(x):
    return int(D(x).quantize(Decimal('1'), rounding=ROUND_HALF_UP))

def need(data, fields):
    missing = [k for k in fields if k not in data or data[k] is None]
    return {'status': '无法算出', 'missing_fields': missing, 'known_part': {k: v for k, v in data.items() if v is not None}, 'label': '已知部分'} if missing else None

def add_months(d, n):
    m = d.month - 1 + n
    y = d.year + m // 12
    m = m % 12 + 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))

def annualize(data):
    err = need(data, ['cashflows'])
    if err: return err
    flows = data['cashflows']
    if not flows: return {'status':'无法给出唯一可靠年化','cashflows':flows,'total_fee':0,'label':'现金流及费用'}
    if not isinstance(flows[0], dict):
        err=need(data,['periods_per_year'])
        if err:return err
    values = [float(x['amount'] if isinstance(x, dict) else x) for x in flows]
    base = {'cashflows': flows, 'total_fee': money(sum(map(D, values))), 'label': '现金流及费用', 'rate_convention': '周期复利；XIRR按365天'}
    signs = [1 if x > 0 else -1 for x in values if x]
    changes = sum(a != b for a, b in zip(signs, signs[1:]))
    if not signs or min(signs) == max(signs) or changes != 1:
        return dict(base, status='无法给出唯一可靠年化')
    dated = isinstance(flows[0], dict)
    if dated:
        dates = [date.fromisoformat(x['date']) for x in flows]
        if dates != sorted(dates): return dict(base, status='无法给出唯一可靠年化')
        if len(set(dates)) != len(dates):
            combined={}
            for day,value in zip(dates,values): combined[day]=combined.get(day,0)+value
            return annualize({'cashflows':[{'date':str(day),'amount':value} for day,value in combined.items()]})
        times = [(d-dates[0]).days/365 for d in dates]
    else: times = list(range(len(values)))
    def f(y):
        try: return sum(v * math.exp(-t*y) for v,t in zip(values,times))
        except OverflowError: return math.copysign(math.inf, values[-1])
    # One sign change guarantees at most one positive discount-factor root.
    points = [-40 + i * 0.1 for i in range(801)]
    brackets = [(a,b) for a,b in zip(points,points[1:]) if f(a)*f(b) < 0 or f(a)==0]
    if len(brackets) != 1: return dict(base, status='无法给出唯一可靠年化')
    lo,hi = brackets[0]
    for _ in range(120):
        mid=(lo+hi)/2
        if f(lo)*f(mid)<=0: hi=mid
        else: lo=mid
    rate=math.expm1((lo+hi)/2)
    if dated: return dict(base, status='ok', xirr=rate, effective_annual=rate)
    periods=int(data['periods_per_year'])
    return dict(base, status='ok', periodic_rate=rate, nominal_annual=rate*periods, effective_annual=math.expm1(math.log1p(rate)*periods))

def xirr(cashflows, dates):
    """Annualized dated cash flows, with actual days divided by 365."""
    if cashflows is None or dates is None:
        return {'status':'无法算出','missing_fields':[name for name, value in [('cashflows',cashflows),('dates',dates)] if value is None], 'known_part':{'cashflows':cashflows,'dates':dates},'label':'已知部分'}
    if len(cashflows)!=len(dates):
        return {'status':'无法算出','missing_fields':['matching_cashflows_and_dates'],'known_part':{'cashflows':cashflows,'dates':dates},'label':'已知部分'}
    flows=[{'amount':amount,'date':day.isoformat() if isinstance(day,date) else day} for amount,day in zip(cashflows,dates)]
    return annualize({'cashflows':flows})

def rate_conversion(data):
    err=need(data,['unit','value'])
    if err:return err
    unit=data['unit']; value=D(data['value'])
    if value<0:raise ValueError('negative rate')
    if unit in ('daily_per_mille','daily_per_ten_thousand'):
        daily=value/(1000 if unit=='daily_per_mille' else 10000)
        return {'status':'ok','label':'日息单利口径','daily_rate':float(daily),'nominal_annual':float(daily*365),'rate_convention':'单利，365天'}
    if unit!='monthly':raise ValueError('invalid unit')
    err=need(data,['principal','months','interest_basis'])
    if err:return err
    basis=data['interest_basis']
    if basis not in ('initial_principal','remaining_principal'):raise ValueError('invalid interest basis')
    p=D(data['principal']); n=int(data['months'])
    if p<=0 or n<=0:raise ValueError('invalid principal or months')
    if basis=='initial_principal':
        flows=[-p]+[p/n+p*value]*n
        method='等本等息'
    else:
        # Monthly rate on outstanding balance: fixed instalment amortization.
        pay=p/n if value==0 else p*value/(1-(1+value)**(-n))
        flows=[-p]+[pay]*n
        method='按剩余本金等额本息'
    result=annualize({'cashflows':[str(x) for x in flows],'periods_per_year':12})
    result['label']='费率换算'; result['interest_basis']=method
    return result

def avalanche(data):
    err=need(data,['debts'])
    if err:return err
    missing=[]; known=[]
    for i,debt in enumerate(data['debts']):
        e=need(debt,['id','effective_annual'])
        if e:missing.extend('debts.%s.%s'%(i,k) for k in e['missing_fields'])
        else:known.append(debt)
    ordered=sorted(known,key=lambda x:D(x['effective_annual']),reverse=True)
    if missing:return {'status':'无法算出','missing_fields':missing,'known_part':ordered,'label':'已知部分'}
    return {'status':'ok','label':'雪崩法按真实年化排序','debts':ordered}

def refi_comparison(data):
    fields=['old_remaining_principal','old_remaining_interest','new_principal','new_interest','fees','fees_in_new_principal','old_early_repayment_fee','penalty_in_new_principal','old_monthly_payment','new_monthly_payment']
    err=need(data,fields)
    if err:return err
    old_principal=D(data['old_remaining_principal']); old_interest=D(data['old_remaining_interest'])
    new_principal=D(data['new_principal']); new_interest=D(data['new_interest'])
    fees=data['fees']
    if not isinstance(fees,dict) or any(v is None for v in fees.values()):
        return {'status':'无法算出','missing_fields':['fees'], 'known_part':data,'label':'已知部分'}
    total_fees=sum((D(x) for x in fees.values()),D(0)); penalty=D(data['old_early_repayment_fee'])
    if not isinstance(data['fees_in_new_principal'],bool) or not isinstance(data['penalty_in_new_principal'],bool):raise ValueError('fee inclusion must be boolean')
    old_total=old_principal+old_interest; new_total=new_principal+new_interest+(D(0) if data['fees_in_new_principal'] else total_fees)+(D(0) if data['penalty_in_new_principal'] else penalty)
    increase=new_principal-old_principal
    financed=(total_fees if data['fees_in_new_principal'] else D(0))+(penalty if data['penalty_in_new_principal'] else D(0))
    return {'status':'ok','label':'置换时点剩余还款比较','old_total':money(old_total),'new_total':money(new_total),'saving':money(old_total-new_total),'interest_difference':money(old_interest-new_interest),'monthly_payment_difference':money(D(data['old_monthly_payment'])-D(data['new_monthly_payment'])),'principal_increase':money(increase),'fees':{k:money(v) for k,v in fees.items()},'unexplained_principal_increase':money(increase-financed),'old_early_repayment_fee':money(penalty),'basis':'已还部分为沉没成本；已计入新本金的费用不重复加计'}

def refi_scenarios(data):
    """Monthly refinancing ledger; all contractual assumptions are explicit."""
    required=('initial_cash','monthly_income','monthly_essentials','old_debts','new_loans','bridge','plan2','relies_on_unsecured_refinance')
    missing=[k for k in required if k not in data or (data[k] is None and k!='bridge')]
    for group,fields in [('old_debts',('name','principal','annual_rate','months_left','method','prepay_penalty')),('new_loans',('name','principal','annual_rate','months','method','upfront_fee'))]:
        for i,item in enumerate(data.get(group) or []):
            missing += [f'{group}.{i}.{k}' for k in fields if item.get(k) is None]
    bridge=data.get('bridge')
    if isinstance(bridge,dict):
        missing += ['bridge.'+k for k in ('monthly_payment','months','front_rate','back_rate','financing','basis','settlement') if bridge.get(k) is None]
    plan=data.get('plan2') or {}
    if 'type' not in plan: missing.append('plan2.type')
    if plan.get('type')=='部分获批' and plan.get('approved_ratio') is None: missing.append('plan2.approved_ratio')
    if plan.get('type')=='延迟到账' and plan.get('delay_months') is None: missing.append('plan2.delay_months')
    if bridge is not None and plan.get('back_fee_on_failure') is None: missing.append('plan2.back_fee_on_failure')
    if missing:
        unavailable={'status':'无法算出','missing_fields':missing,'label':'已知部分'}
        return {'status':'无法算出','grade':'无法算出','missing_fields':missing,'known_part':data,'scenarios':[dict(unavailable) for _ in range(3)]}
    methods={'等额本息':'annuity','等额本金':'equal_principal','先息后本':'interest_only','等本等息':'flat'}
    if plan['type'] not in ('拒贷','部分获批','延迟到账'): raise ValueError('invalid plan2 type')
    if not data['old_debts'] or not data['new_loans']: raise ValueError('empty loans')
    def rows(loan, old=False, ratio=D(1)):
        return schedule({'principal':str(D(loan['principal'])*ratio),'annual_rate':loan['annual_rate'],'months':loan['months_left' if old else 'months'],'method':methods[loan['method']],'prepayments':{}})['schedule']
    old=[(x,rows(x,True)) for x in data['old_debts']]
    new=data['new_loans']; original=sum((D(x['principal']) for x in data['old_debts']),D(0))
    new_total=sum((D(x['principal']) for x in new),D(0)); initial=D(data['initial_cash']); net=D(data['monthly_income'])-D(data['monthly_essentials'])
    if plan['type']=='部分获批' and not D(0)<=D(plan['approved_ratio'])<=D(1): raise ValueError('invalid approved ratio')
    delay=int(plan['delay_months']) if plan['type']=='延迟到账' else 0
    if delay<0: raise ValueError('invalid delay')
    if bridge:
        qdata=dict(bridge); qdata['basis']={'当月代还月供':'monthly','累计已垫月供':'cumulative','最后一月一次性结清余额':'settlement','累计月供且最后一月按结清余额':'cumulative_last_settlement'}.get(bridge['basis'],bridge['basis'])
        q=quote(qdata)
        if q['status']!='ok': return {'status':'无法算出','grade':'无法算出','missing_fields':q['missing_fields'],'scenarios':[q,q,q]}
        m=int(bridge['months']); front=[D(v) for v in q['monthly_front']]; back=D(bridge['financing'])*D(bridge['back_rate']); bp=D(bridge['monthly_payment'])*(m-1)+D(bridge['settlement'])
        if m<1: raise ValueError('bridge months must be positive')
    else: m=0; front=[]; back=D(0); bp=D(0)
    horizon=max(max(x['months_left'] for x in data['old_debts']),m+delay+1+max(x['months'] for x in new))
    def make(kind):
        ledger=[{'principal':D(0),'interest':D(0),'upfront_fee':D(0),'prepay_penalty':D(0),'bridge_front':D(0),'bridge_back':D(0),'transfer':D(0),'inflow':D(0)} for _ in range(horizon)]
        def add_old(loan,rs,start=0,stop=None):
            for j,row in enumerate(rs):
                if j<start or (stop is not None and j>=stop): continue
                ledger[j]['principal']+=D(row['principal'])+D(row['prepayment']); ledger[j]['interest']+=D(row['interest'])
        reject=kind==2 and plan['type']=='拒贷'
        ratio=D(plan['approved_ratio']) if kind==2 and plan['type']=='部分获批' else D(1)
        late=delay if kind==2 and plan['type']=='延迟到账' else 0
        grant=(m+1+late) if bridge else (1+late)
        loan_first=grant+1
        if kind==0 or (reject and not bridge):
            for loan,rs in old: add_old(loan,rs)
        else:
            if bridge:
                for i,fee in enumerate(front): ledger[i]['bridge_front']+=fee
                for i in range(late): ledger[m+i]['bridge_front']+=bp*D(bridge['front_rate'])
                ledger[m-1]['prepay_penalty']+=sum((D(x['prepay_penalty']) for x,_ in old),D(0))
                ledger[grant-1]['transfer']+=bp
                if not reject or plan['back_fee_on_failure']: ledger[grant-1]['bridge_back']+=back
            else:
                for loan,rs in old: add_old(loan,rs,stop=late)
                funding=new_total*ratio-sum((D(loan['upfront_fee'])*ratio for loan in new),D(0))
                for loan,rs in sorted(old,key=lambda item:D(item[0]['annual_rate']),reverse=True):
                    remaining=D(loan['principal']) if late==0 else (D(rs[late-1]['balance']) if late<=len(rs) else D(0))
                    penalty=D(loan['prepay_penalty']) if remaining>0 else D(0)
                    if ratio==1 or funding>=remaining+penalty:
                        ledger[grant-1]['transfer']+=remaining; ledger[grant-1]['prepay_penalty']+=penalty; funding-=remaining+penalty
                    else: add_old(loan,rs,start=late)
            if not reject:
                for loan in new:
                    amount=D(loan['principal'])*ratio
                    ledger[grant-1]['inflow']+=amount
                    ledger[grant-1]['upfront_fee']+=D(loan['upfront_fee'])*ratio
                    for i,row in enumerate(rows(loan,ratio=ratio)):
                        target=ledger[loan_first-1+i]; target['principal']+=D(row['principal'])+D(row['prepayment']); target['interest']+=D(row['interest'])
        fee_names=('upfront_fee','prepay_penalty','bridge_front','bridge_back')
        cash=initial; cash_rows=[]; payment_rows=[]
        for i,row in enumerate(ledger):
            out=sum((row[k] for k in ('principal','interest','transfer')+fee_names),D(0)); payment_rows.append(out)
            cash+=net-out+row['inflow']
            cash_rows.append({'month':i+1,'cash':money(cash),'payment':money(out),'loan_received':money(row['inflow'])})
        sums={k:sum((r[k] for r in ledger),D(0)) for k in ('principal','interest')+fee_names}
        if kind==2 and bridge:
            sums['principal']+=max(D(0),bp-(D(0) if reject else new_total*ratio))
        fees={k:money(sums[k]) for k in fee_names}
        total=sum(sums.values(),D(0)); peak=max(payment_rows); low=min(x['cash'] for x in cash_rows); first=next(({'month':x['month'],'amount':-x['cash']} for x in cash_rows if x['cash']<0),None)
        last=next(({'month':i+1,'amount':money(row['principal'])} for i,row in reversed(list(enumerate(ledger))) if row['principal']>0),None)
        result={'status':'ok','total_paid':{'total':money(total),'principal':money(sums['principal']),'interest':money(sums['interest']),'fees':fees},'max_monthly_payment':money(peak),'max_monthly_payment_month':payment_rows.index(peak)+1,'last_balloon':last,'monthly_cash':cash_rows,'min_cash':low,'min_cash_month':next(x['month'] for x in cash_rows if x['cash']==low),'first_gap':first,'_grant':grant,'_loan_first':loan_first}
        if kind==1:
            increase=new_total-original
            retained=new_total-sums['upfront_fee']-sums['bridge_back']-sums['prepay_penalty']-(bp if bridge else original)
            breakdown={'upfront_fee':money(sums['upfront_fee']),'prepay_penalty':money(sums['prepay_penalty']),'bridge_front':0,'bridge_back':money(sums['bridge_back']),'retained_cash':money(retained),'unattributed':0}
            if bridge and money(bp-original): breakdown['bridge_principal_difference']=money(bp-original)
            result['principal_increase']=money(increase); result['breakdown']=breakdown
            dates=[str(date(2026,1,1))]+[str(add_months(date(2026,1,1),i+1)) for i in range(horizon)]
            flows=[0]+[money(r['inflow']-r['principal']-r['interest']-sum((r[k] for k in fee_names),D(0))) for r in ledger]
            result['annualized']=xirr(flows,dates)
            result['annualized']['total_fee']=-sum(flows)
            result['annualized']['cashflow_convention']='借款人视角：放款为正，费用和还款为负'
        return result
    scenarios=[make(i) for i in range(3)]; a,b,c=scenarios
    savings=a['total_paid']['total']-b['total_paid']['total']; first_payment=b['monthly_cash'][b['_loan_first']-1]['payment']
    comp={'savings':savings,'interest_difference':a['total_paid']['interest']-b['total_paid']['interest'],'monthly_difference':a['monthly_cash'][0]['payment']-first_payment}
    sustained=all(net-D(row['payment'])<0 for row in b['monthly_cash'][b['_grant']:])
    if data['relies_on_unsecured_refinance'] or (a['monthly_cash'][-1]['cash']<0 and b['monthly_cash'][-1]['cash']<0 and sustained):
        grade='不成立'; rules=[{'rule':'依赖未落实再融资','value':True} if data['relies_on_unsecured_refinance'] else {'rule':'持续负现金流','value':{'scenario_0_final_cash':a['monthly_cash'][-1]['cash'],'scenario_1_final_cash':b['monthly_cash'][-1]['cash'],'post_grant_net_all_negative':sustained}}]
    elif savings<=0: grade='不划算'; rules=[{'rule':'节省金额不大于零','value':savings}]
    elif b['min_cash']<0 or c['min_cash']<0: grade='风险高'; rules=[{'rule':'方案存在现金缺口','value':{'scenario_1_min_cash':b['min_cash'],'scenario_2_min_cash':c['min_cash']}}]
    else: grade='可能划算'; rules=[{'rule':'节省金额为正且无缺口','value':{'savings':savings,'scenario_1_min_cash':b['min_cash'],'scenario_2_min_cash':c['min_cash']}}]
    total_fees=sum(b['total_paid']['fees'].values()); flags=[]
    if new_total>0 and D(total_fees)/new_total>THRESHOLDS['comprehensive_cost']['value']: flags.append({'name':'comprehensive_cost','user_visible':False})
    for item in scenarios: item.pop('_grant'); item.pop('_loan_first')
    return {'status':'ok','label':'置换三情景','scenarios':scenarios,'comparison':comp,'grade':grade,'triggered_rules':rules,'internal_flags':flags}

def schedule(data):
    err=need(data,['principal','annual_rate','months','method','prepayments'])
    if err: return err
    p=D(data['principal']); r=D(data['annual_rate'])/12; n=int(data['months']); method=data['method']
    if p<0 or r<0 or n<=0 or method not in ('annuity','equal_principal','interest_only','flat'): raise ValueError('invalid schedule')
    extra=data['prepayments']
    bal=p; rows=[]
    for i in range(1,n+1):
        remaining=n-i+1
        interest=(p if method=='flat' else bal)*r
        if method=='annuity': principal=bal/remaining if not r else bal*r/(1-(1+r)**(-remaining))-interest
        elif method in ('equal_principal','flat'): principal=bal/remaining
        else: principal=bal if i==n else D(0)
        if i==n: principal=bal
        pre=D(extra.get(str(i),0)); pre=min(pre,max(D(0),bal-principal))
        if pre<0: raise ValueError('negative prepayment')
        bal-=principal+pre
        rows.append({'month':i,'principal':money(principal),'interest':money(interest),'prepayment':money(pre),'payment':money(principal+interest+pre),'balance':money(bal)})
    return {'status':'ok','label':'还款计划','schedule':rows,'total_payment':sum(x['payment'] for x in rows),'total_interest':sum(x['interest'] for x in rows)}

def quote(data):
    err=need(data,['monthly_payment','months','front_rate','back_rate','financing','basis'])
    if err: return err
    n=int(data['months']); monthly=D(data['monthly_payment']); rate=D(data['front_rate']); bases=[]
    for i in range(1,n+1):
        basis=data['basis']
        if basis=='monthly': base=monthly
        elif basis=='cumulative': base=monthly*i
        elif basis=='settlement':
            if 'settlement' not in data: return need(data,['settlement'])
            base=D(data['settlement'])
        elif basis=='cumulative_last_settlement':
            if 'settlement' not in data: return need(data,['settlement'])
            base=D(data['settlement']) if i==n else monthly*i
        else: raise ValueError('invalid basis')
        bases.append(base)
    front=sum(bases)*rate; back=D(data['financing'])*D(data['back_rate'])
    return {'status':'ok','label':'报价费用','monthly_front':[money(x*rate) for x in bases], 'front_fee':money(front),'back_fee':money(back),'total_fee':money(front+back)}

def ambiguous_quote(data):
    err=need(data,['principal','per_mille','days','months'])
    if err:return err
    p=D(data['principal']); r=D(data['per_mille'])/1000
    day=money(p*r*D(data['days'])); month=money(p*r*D(data['months']))
    return {'status':'ok','label':'周期不明的两种口径','daily_fee':day,'monthly_fee':month,'fee_range':[min(day,month),max(day,month)],'daily_simple_annual':float(r*365),'monthly_simple_annual':float(r*12)}

def balloon(data):
    err=need(data,['principal','months'])
    if err:return err
    n=int(data['months']); p=D(data['principal'])
    if n<=0: raise ValueError('months must be positive')
    base=p/n; cushions=THRESHOLDS['safety_cushion']['values']
    out={'status':'ok','label':'归本储蓄，利息另计','monthly_minimum':money(base),'safety_range':[money(base*(1+x)) for x in cushions]}
    if data.get('primary_income') is not None:
        income=D(data['primary_income']); out['savings_income_ratio']=float(base/income) if income>0 else None
        out['warning']=income>0 and base/income>THRESHOLDS['payment_income']['value']
    else: out['income_ratio_status']=need(data,['primary_income'])
    if data.get('part_time_income') is not None and data.get('part_time_type') is not None:
        out['adjusted_part_time_income']=money(D(data['part_time_income'])*THRESHOLDS['part_time']['values'][data['part_time_type']])
    else: out['part_time_status']=need(data,['part_time_income','part_time_type'])
    if data.get('due_date'):
        due=date.fromisoformat(data['due_date']); out['milestones']={'one_year':str(add_months(due,-12)),'six_months':str(add_months(due,-6))}
    else: out['milestones_status']=need(data,['due_date'])
    return out

def cashflow(data):
    err=need(data,['months'])
    if err:return err
    has_balance=data.get('initial_cash') is not None
    bal=D(data['initial_cash']) if has_balance else None; rows=[]
    for index, m in enumerate(data['months'],1):
        err=need(m,['income','living','business_obligations','emergency_reserve','debt_payment'])
        if err:
            missing=([] if has_balance else ['initial_cash'])+['months.%s.%s'%(index,k) for k in err['missing_fields']]
            return {'status':'无法算出','missing_fields':missing,'known_part':rows,'label':'已知部分'}
        available=D(m['income'])-D(m['living'])-D(m['business_obligations'])-D(m['emergency_reserve'])
        net=available-D(m['debt_payment'])
        row={'month':index,'available_for_debt':money(available),'net_inflow':money(net)}
        if has_balance:
            bal+=net; row.update(balance=money(bal),shortfall=money(max(-bal,D(0))))
        else: row['balance']={'status':'无法算出','missing_fields':['initial_cash']}
        rows.append(row)
    if not has_balance:
        return {'status':'无法算出','label':'已知部分','missing_fields':['initial_cash'],'months':rows,'balance_status':{'status':'无法算出','missing_fields':['initial_cash']},'first_shortfall_month':{'status':'无法算出','missing_fields':['initial_cash']}}
    return {'status':'ok','label':'现金流','months':rows,'first_shortfall_month':next((r['month'] for r in rows if r['shortfall']>0),None)}

def credit(data):
    out={'label':'准入指标','status':'ok'}
    e=need(data,['loan_payment','card_used','income'])
    if e:
        out['debt_ratio']=e
        if data.get('card_used') is None and data.get('loan_payment') is not None and data.get('income') is not None and D(data['income'])>0 and D(data['loan_payment'])>=0:
            out['loan_only_debt_ratio']={'status':'ok','label':'仅贷款部分负债率下限','value':float(D(data['loan_payment'])/D(data['income'])),'lower_bound':True}
    else:
        income=D(data['income'])
        if income<=0: out['debt_ratio']={'status':'无法算出','missing_fields':['income_positive']}
        else:
            v=(D(data['loan_payment'])+D(data['card_used'])*THRESHOLDS['credit_card_debt_factor']['value'])/income
            a,b=THRESHOLDS['debt_ratio']['values']; out['debt_ratio']={'status':'ok','value':float(v),'band':'超过70%' if v>b else '超过50%' if v>a else '不超过50%'}
    e=need(data,['card_used','card_limit'])
    if e:out['card_utilization']=e
    elif D(data['card_limit'])<=0:out['card_utilization']={'status':'无法算出','missing_fields':['card_limit_positive']}
    else:
        v=D(data['card_used'])/D(data['card_limit']); out['card_utilization']={'status':'ok','value':float(v),'band':'超过70%' if v>THRESHOLDS['card_use']['values'][2] else '不超过70%'}
    e=need(data,['queries','target_date'])
    if e:out['queries']=e
    else:
        target=date.fromisoformat(data['target_date']); counts={str(n):0 for n in (1,3,6)}; details=[]
        for q in data['queries']:
            qe=need(q,['date','type'])
            if qe:return dict(out,status='无法算出',queries=qe)
            d=date.fromisoformat(q['date']); hard=q['type'] in ('loan_approval','card_approval')
            exits={}
            for n in (1,3,6):
                candidate=add_months(d,n)
                while add_months(candidate,-n)<=d: candidate+=timedelta(days=1)
                exits[str(n)]=str(candidate)
            if hard:
                for n in (1,3,6):
                    if add_months(target,-n)<=d<=target: counts[str(n)]+=1
            details.append({'date':str(d),'type':q['type'],'hard':hard,'exit_dates':exits})
        bands={}
        for n,c in counts.items():
            limits=THRESHOLDS['hard_queries']['values'][n]; bands[n]=sum(c>=x for x in limits[1:]) if c>limits[0] else 0
        out['queries']={'status':'ok','counts':counts,'bands':bands,'details':details,'source':'专家经验，非银行或监管规则 E05'}
    return out

def admission_grade(data):
    thresholds = THRESHOLDS['admission']
    required = ('hard_queries_1m', 'hard_queries_3m', 'debt_ratio',
                'online_loans_active', 'overdue_now')
    optional_labels = {'card_utilization': '信用卡使用率', 'rejected_before': '曾被拒贷情况'}
    missing_optional = [field for field in optional_labels if data.get(field) is None]
    result = {
        'label': '准入档次',
        'source': thresholds['source'],
        'always_note': '以银行审批为准，办不办得下来由银行独立决定。本服务不推荐具体银行或产品。',
        'triggered_rules': [],
        'good_factors': [],
        'bad_factors': [],
        'improvement_tips': [],
        'missing_fields': missing_optional,
    }
    missing = need(data, required)
    missing_notes = [f'{optional_labels[field]}：该项未提供，未计入。' for field in missing_optional]
    if missing:
        return dict(result, status='无法算出', grade='无法算出',
                    missing_fields=missing['missing_fields'] + missing_optional,
                    user_message='必填信息未提供，无法判定准入档次。' + ''.join(missing_notes))

    queries_1m, queries_3m, online_loans = (
        data[field] for field in ('hard_queries_1m', 'hard_queries_3m', 'online_loans_active')
    )
    if any(type(value) is not int or value < 0 for value in (queries_1m, queries_3m, online_loans)):
        raise ValueError('硬查询次数和在贷网贷笔数须为非负整数')
    overdue = data['overdue_now']
    rejected = data.get('rejected_before')
    if not isinstance(overdue, bool) or (rejected is not None and not isinstance(rejected, bool)):
        raise ValueError('当前逾期和曾被拒贷须为布尔值')
    debt_ratio = D(data['debt_ratio'])
    card = data.get('card_utilization')
    card_ratio = D(card) if card is not None else None
    if not debt_ratio.is_finite() or debt_ratio < 0 or not math.isfinite(debt_ratio):
        raise ValueError('负债率须为非负有限数值')
    if card_ratio is not None and (not card_ratio.is_finite() or not 0 <= card_ratio <= 1):
        raise ValueError('信用卡使用率须为 0 到 1 之间的小数')

    rules = (
        ('查询超', {'hard_queries_1m': queries_1m, 'hard_queries_3m': queries_3m},
         queries_1m >= thresholds['query_1m_limit'] or queries_3m >= thresholds['query_3m_limit']),
        ('负债率高', float(debt_ratio), debt_ratio > thresholds['debt_ratio_limit']),
        ('网贷笔数多', online_loans, online_loans > thresholds['online_loan_limit']),
        ('当前逾期', overdue, overdue),
        ('卡使用率高', float(card_ratio) if card_ratio is not None else None,
         card_ratio is not None and card_ratio > thresholds['card_utilization_limit']),
        ('曾被拒', rejected, rejected is True),
    )
    triggered = [{'rule': rule, 'value': value} for rule, value, active in rules if active]
    bad_factors = [entry['rule'] for entry in triggered]
    good_factors = [
        label for label, active in (
            ('近一个月硬查询少', queries_1m <= thresholds['good_query_max']),
            ('负债率低', debt_ratio < thresholds['good_debt_ratio']),
            ('没有在贷网贷', online_loans == 0),
            ('当前无未结清逾期', not overdue),
        ) if active
    ]
    tips = [
        tip for rule, tip in (
            ('查询超', '停止新增申请，等待硬查询记录逐步移出统计窗口。'),
            ('网贷笔数多', '优先结清小额网贷，减少在贷笔数。'),
            ('卡使用率高', '降低信用卡使用率。'),
        ) if rule in bad_factors
    ]
    grades = (
        ('有希望', '有希望，线上产品就够用。'),
        ('线上有希望额度或偏低', '有希望，线上产品就能满足，但额度可能会偏低。'),
        ('线下有希望', '线上产品走不通了，线下还有希望。'),
        ('线下一点希望', '线下也有一点希望，但额度会低。'),
        ('希望渺茫', '按现在的情况，希望渺茫。'),
    )
    count = len(triggered)
    grade, message = grades[min(count, 4)]
    if count == 0 and len(good_factors) == 4:
        grade, message = '资质很好', '资质很好，银行不会错过这样的客户。'
    if count == 1:
        message += f'触线项：{bad_factors[0]}。'
    return dict(result, status='ok', grade=grade, user_message=message + ''.join(missing_notes),
                triggered_rules=triggered, good_factors=good_factors, bad_factors=bad_factors,
                improvement_tips=tips)

def _run(data):
    name=data.get('scenario'); funcs={'annualize':annualize,'rate_conversion':rate_conversion,'avalanche':avalanche,'refi_comparison':refi_comparison,'refi_scenarios':refi_scenarios,'schedule':schedule,'quote':quote,'ambiguous_quote':ambiguous_quote,'balloon':balloon,'cashflow':cashflow,'credit':credit,'admission_grade':admission_grade}
    if name=='compare_quotes':
        err=need(data,['conditions','quotes'])
        if err:return err
        results=[quote(dict(data['conditions'],**q)) for q in data['quotes']]
        return {'status':'ok' if all(x['status']=='ok' for x in results) else '无法算出','label':'报价对比','quotes':results,'difference':results[1]['total_fee']-results[0]['total_fee'] if len(results)==2 and all(x['status']=='ok' for x in results) else None}
    if name=='refi': return {'status':'无法算出','missing_fields':['three_scenario_implementation'],'known_part':data,'label':'已知部分'}
    if name not in funcs:return {'status':'无法算出','missing_fields':['scenario'],'known_part':data,'label':'已知部分'}
    return funcs[name](data)

def run(data):
    """Apply explicitly permitted assumptions without mutating the input."""
    data=copy.deepcopy(data)
    assumptions=data.pop('assumptions',{})
    if not isinstance(assumptions,dict):
        return {'status':'无法算出','missing_fields':['assumptions_object'],'label':'输入错误'}
    allowed=set(THRESHOLDS['assumable_fields']['values'])
    applied=[]; rejected=[]
    for key,value in assumptions.items():
        parts=key.split('.')
        if parts[-1] not in allowed or value is None:
            rejected.append({'field':key,'value':value}); continue
        targets=[]
        if len(parts)>1:
            obj=data
            try:
                for part in parts[:-1]: obj=obj[int(part)] if isinstance(obj,list) else obj[part]
                if isinstance(obj,dict): targets=[(obj,parts[-1],key)]
            except (KeyError,IndexError,ValueError,TypeError): pass
        elif data.get('scenario')=='cashflow' and key in ('business_obligations','emergency_reserve'):
            targets=[(item,key,'months.%s.%s'%(i,key)) for i,item in enumerate(data.get('months') or []) if isinstance(item,dict)]
        elif data.get('scenario')=='refi_scenarios' and key in ('upfront_fee','prepay_penalty'):
            group='new_loans' if key=='upfront_fee' else 'old_debts'
            targets=[(item,key,'%s.%s.%s'%(group,i,key)) for i,item in enumerate(data.get(group) or []) if isinstance(item,dict)]
        elif data.get('scenario')=='credit' and key=='card_used': targets=[(data,key,key)]
        if not targets:
            rejected.append({'field':key,'value':value}); continue
        for obj,field,path in targets:
            if field not in obj or obj[field] is None:
                obj[field]=value; applied.append({'field':path,'value':value})
    result=_run(data)
    result['assumed_fields']=applied
    result['rejected_assumptions']=rejected
    if applied: result['assumptions_label']='以下字段为假设值，需用户确认'
    return result
