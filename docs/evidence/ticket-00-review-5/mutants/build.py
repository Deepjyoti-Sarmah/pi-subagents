# build.py ROOT OPS.json OUT.json: collects every mutant, finds its place in today's files, drops doubles (same resulting file).
import ast,glob,hashlib,json,os,re,sys
root,ops,out=sys.argv[1:]; here=os.path.dirname(os.path.abspath(__file__)); ev=os.path.dirname(os.path.dirname(here))
files={os.path.relpath(p,root):open(p).read() for p in glob.glob(root+'/tools/**/*.ts',recursive=True)}
src=[]
for p in sorted(glob.glob(ev+'/ticket-00-*/mutants*.txt')):
    if 'review-5' in p: continue
    for l in open(p):
        m=re.match(r"(CAUGHT|SURVIVED)\s*\| (.*?) \| (tools/\S+) \| (.*) \| \d+/\d+ fail \|",l)
        if not m: continue
        body=m[4]; ok=False
        for c in re.finditer(r' -> ',body):
            try: o,r=ast.literal_eval(body[:c.start()]),ast.literal_eval(body[c.end():]); ok=True; break
            except Exception: pass
        if ok: src.append((os.path.basename(os.path.dirname(p))[10:]+': '+m[2],m[3],o,r,False))
        else: print('UNPARSED',p,l[:100])
ns={}; exec(open(here+'/new5.py').read(),ns); src+=[('r5: '+n,f,o,r,False) for n,f,o,r,_ in ns['N']]
src+=[(n,f,o,r,True) for n,f,o,r in json.load(open(here+'/reviewer-visible.json'))]
seen={};stale={}
def put(n,f,text,o,r):
    if text==files[f]: return
    k=hashlib.sha1((f+text).encode()).hexdigest()
    seen.setdefault(k,dict(key=k,name=n,file=f,old=o,new=r,text=text,origins=[]))['origins'].append(n)
for n,f,o,r,rev in src:
    if not o: continue
    tool='rules' in f
    cand=[f] if o in files.get(f,'') else [p for p in files if ('rules' in p)==tool and o in files[p]]
    if len(cand)!=1 or (not rev and files[cand[0]].count(o)!=1):
        stale[(f,o,r)]=(n,[(c,files[c].count(o)) for c in cand]); continue
    t=files[cand[0]]; put(n,cand[0],t.replace(o,r,1),o,r)
bad=0
for n,f,a,b,r,ok in json.load(open(ops)):
    t=files[f]
    if not ok: bad+=1; continue
    put(n,f,t[:a]+r+t[b:],t[a:b],r)
json.dump(list(seen.values()),open(out,'w'))
with open(here+'/stale.txt','w') as w:
    for (f,o,r),(n,c) in stale.items(): w.write(f'{n} | {f} | {o!r} -> {r!r} | {"not in the code any more" if not c else "found more than once: "+str(c)}\n')
    w.write(f'{bad} operator mutants do not type-check and were not run\n')
from collections import Counter
print('collected',len(src),'distinct',len(seen),Counter('rules' if 'rules' in m['file'] else 'ledger' for m in seen.values()),'stale',len(stale),'untypable',bad)
