# run.py ROOT MUT.json WORKDIR ledger|rules [seconds]: one mutant at a time, own test files first, then every other file of the tool. Resumable.
# CAUGHT needs an ERR_ASSERTION whose message is not "no result"; a timeout, a crash or an error of another kind is CRASH, not caught.
import json,os,re,shutil,signal,subprocess,sys,time
W,mut,work,kind=sys.argv[1:5]; end=time.time()+float(sys.argv[5]) if len(sys.argv)>5 else 9e18
here=os.path.dirname(os.path.abspath(__file__)); log=f'{here}/results-{kind}{os.environ.get("RESULTS","")}.jsonl'
M=[m for m in json.load(open(mut)) if ('rules' in m['file'])==(kind=='rules')]
done=[json.loads(l) for l in open(log)] if os.path.exists(log) else []
keys={x['key'] for x in done}; hits={}
for x in done:
    if x['result']=='CAUGHT': hits.setdefault(x['file'],{}).setdefault(x['why'][0],0); hits[x['file']][x['why'][0]]+=1
import fcntl
lock=open(f'{work}/lock-{kind}','w')
try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except OSError: print('another job runs',kind); sys.exit(96)
snap=f'{work}/snap-{kind}'; d=f'{work}/w-{kind}'
def line(m): # where the mutant differs
    a=open(f'{snap}/{m["file"]}').read(); b=m['text']; i=next((i for i,(x,y) in enumerate(zip(a,b)) if x!=y),min(len(a),len(b))); return a.count('\n',0,i)+1
def copy(a,b):
    os.makedirs(b)
    for x in('tools','test'): shutil.copytree(f'{a}/{x}',f'{b}/{x}')
    for x in('package.json','tsconfig.json'): shutil.copy(f'{a}/{x}',b)
if not os.path.exists(snap): copy(W,snap)
allt=sorted(x for x in os.listdir(f'{snap}/test/tools') if re.match(rf'{kind}(-\w+)?\.test\.ts$',x))
own={'leaks':['any'],'project':['rules'],'rules':['rules'],'git':['tree','hidden'],'tree':['tree','hidden'],'repository':['tree','review'],'store':['storage','formats'],'entry':['formats'],'gate':['gate','review'],'record':['run','review'],'ledger':['ledger','hidden'],'refusal':['hidden']}
env={k:v for k,v in os.environ.items() if k!='NODE_TEST_CONTEXT'}
tmp=f'{work}/t-{kind}'; env['TMPDIR']=tmp
ansi=re.compile(r'\x1b\[[0-9;]*m')
def wait():
    for _ in range(120):
        if int(re.search(r'MemAvailable:\s+(\d+)',open('/proc/meminfo').read())[1])>=4194304: return
        time.sleep(5)
    print('STOPPED: less than 4 GiB available for ten minutes; resumable'); sys.exit(97)
def run(x):
    """stops at the first real assertion failure; returns (caught, other failure)"""
    p=subprocess.Popen(['timeout','1200','node','--test','--test-concurrency=1','--test-timeout=300000','--test-reporter=tap',f'test/tools/{x}'],cwd=d,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,errors='replace',env=env,start_new_session=True)
    name=None;body=[];other=None;tail=[]
    for l in p.stdout:
        l=ansi.sub('',l); tail=(tail+[l])[-5:]
        m=re.match(r' *not ok \d+ - (.*)',l)
        if m: name=m[1].strip();body=[];continue
        if name is None: continue
        body.append(l)
        if l.strip()!='...': continue
        t=''.join(body); k=re.search(r'^( *)error:',t,re.M); c=k and re.search(rf"^{k[1]}code: '?(\w+)",t,re.M); e=re.search(r'error: (?:\|-?\s*)?(.*(?:\n.*){0,2})',t)
        msg=re.sub(r'\s+',' ',e[1])[:200] if e else ''; code=c[1] if c else '?'
        if code=='ERR_ASSERTION' and 'no result' not in msg:
            os.killpg(p.pid,signal.SIGTERM); p.stdout.close(); p.wait(); return [x,name,msg],None
        if 'ERR_TEST_FAILURE' not in code or 'subtest' not in msg: other=other or [x,name,code,msg]
        name=None
    rc=p.wait()
    return None,other or ([x,'','exit',str(rc)+' '+''.join(tail)[-200:]] if rc else None)
n=0
for m in M:
    if m['key'] in keys: continue
    if time.time()>end: print('time slice over'); break
    f=m['file']; subprocess.run(['chmod','-R','u+rwX',tmp],capture_output=True); shutil.rmtree(tmp,ignore_errors=True); os.makedirs(tmp); # a stopped test may leave a directory that cannot be listed
    shutil.rmtree(d,ignore_errors=True); copy(snap,d); os.symlink(f'{W}/node_modules',f'{d}/node_modules')
    open(f'{d}/{f}','w').write(m['text'])
    b=os.path.basename(f)[:-3]; first=[f'{kind}.test.ts' if o==kind else f'{kind}-{o}.test.ts' for o in own.get(b,[b])]
    h=hits.get(f,{}); first=sorted(h,key=lambda k:-h[k])+first
    order=[x for x in dict.fromkeys(first+allt) if x in allt]
    st='SURVIVED';why=[];weak=[];t0=time.time()
    for x in order:
        wait(); c,o=run(x)
        if c: st='CAUGHT';why=c;hits.setdefault(f,{}).setdefault(x,0);hits[f][x]+=1;break
        if o: weak.append(o)
    if st=='SURVIVED' and weak: st='CRASH'
    open(log,'a').write(json.dumps(dict(key=m['key'],result=st,name=m['name'],file=f,line=line(m),old=m['old'],new=m['new'],why=why,other=weak,files=len(order) if st!='CAUGHT' else order.index(why[0])+1,seconds=round(time.time()-t0)))+'\n'); n+=1
print('ran',n,'left',len(M)-len(keys)-n)
