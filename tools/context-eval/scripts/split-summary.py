# split.py <summary.json> <tables.md> <trajectories-checked.json> <outdir>
import json,sys,re
s=json.load(open(sys.argv[1])); t=open(sys.argv[2]).read(); tc=json.load(open(sys.argv[3])); out=sys.argv[4]
common={k:s[k] for k in ("generatedAt","arms","rules")}
common["code"]={"a":"develop 94e65de5c","b":"feat/1212-w3-combined 1a81884116 (CLI, as shipped)","bp":"1a81884116 in-process HostedSessions with pins layered/typed/structured-sync/scoped-v1 (not reachable by users at 1a81884116)","bh":"1a81884116 in-process HostedSessions without pins (control for bp)"}
common["model"]="deepseek-v4.1-flash-1017"
common["pendingRerun"]="rerun on fixed tester build 51d8a9dc6c (preset field contextPipeline) pending"
s02=dict(common,item="02",item02=s["item02"],money=s["money"]["budget02"])
# multi-turn BFCL rows are shared with 03
multi={arm:{k:v for k,v in s["item02"]["byArm"][arm]["byCategory"].items() if k.startswith("multi_turn")} for arm in s["item02"]["byArm"]}
s03=dict(common,item="03",item03=s["item03"],trajectoriesChecked={a:tc["arms"][a]["summary"] for a in tc["arms"]},bfclMultiTurnShared=multi,
         bfclMultiTurnPaired={p:{k:v for k,v in s["item02"]["paired"][p].items() if k.startswith("multi") or "多轮" in k} for p in s["item02"]["paired"]},
         money=s["money"]["budget03"])
json.dump(s02,open(f"{out}/summary-02.json","w"),ensure_ascii=False,indent=1)
json.dump(s03,open(f"{out}/summary-03.json","w"),ensure_ascii=False,indent=1)
secs=re.split(r"(?m)^(?=### )",t)
open(f"{out}/tables-02.md","w").write("".join(x for x in secs if x.startswith("### 02-")))
open(f"{out}/tables-03.md","w").write("".join(x for x in secs if x.startswith("### 03-")))
print("ok", {p:list(s["item02"]["paired"][p].keys()) for p in list(s["item02"]["paired"])[:1]})
