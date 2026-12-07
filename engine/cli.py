import json
import sys
import argparse
from debt_engine import run

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('input', nargs='?')
    parser.add_argument('--out')
    args=parser.parse_args()
    try:
        if args.input:
            with open(args.input, encoding='utf-8') as f: data=json.load(f)
        else:
            data=json.load(sys.stdin)
        result=run(data)
    except (ValueError, KeyError, TypeError, ArithmeticError, IndexError) as exc:
        result={'status':'无法算出','missing_fields':['valid_input'],'label':'输入错误','error':str(exc)}
    output=json.dumps(result, ensure_ascii=False, allow_nan=False)+'\n'
    if args.out:
        with open(args.out,'w',encoding='utf-8',newline='\n') as f: f.write(output)
    else:
        if hasattr(sys.stdout,'reconfigure'):
            sys.stdout.reconfigure(encoding='utf-8')
            sys.stdout.write(output)
        else:
            sys.stdout.buffer.write(output.encode('utf-8'))

if __name__=='__main__': main()
