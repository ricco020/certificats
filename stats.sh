#!/bin/sh
# Compteur Certificats Minute : evenements humains (bot=0) par type, et par source. Usage : sh stats.sh [AAAA-MM-JJ debut]
F="$(dirname "$0")/data/events.jsonl"; D="${1:-2026-12-05}"
python3 - "$F" "$D" <<'PY'
import json,sys,collections
c=collections.Counter(); s=collections.Counter()
for l in open(sys.argv[1]):
    r=json.loads(l)
    if r['t'][:10]<sys.argv[2] or r.get('bot') or str(r.get('src','')).startswith(('audit','deploy','test')): continue
    c[r['e']]+=1; s[(r['e'],r.get('src') or r.get('ref') or '-')]+=1
print(dict(c)); [print(k,v) for k,v in s.most_common(30)]
PY
