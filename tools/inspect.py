# Prints only structure and counts (no names, no student numbers) for debugging. Output goes to the public inspect-status branch.
import json, os, re, urllib.request, collections
u = "https://%s.supabase.co/functions/v1/api?forceFunctionRegion=ap-southeast-1" % os.environ["PROJECT_ID"]
def post(b):
    r = urllib.request.Request(u, data=json.dumps(b).encode(), headers={"Content-Type": "text/plain"})
    return json.load(urllib.request.urlopen(r, timeout=120))
k = os.environ["SUPABASE_DB_PASSWORD"]
l = post({"admin": "list", "key": k})
for t in l.get("v", []): print("%-32s %d" % (t["name"], t["rows"]))
def kind(x):
    if x is None: return "null"
    if isinstance(x, bool): return "bool"
    if isinstance(x, (int, float)): return "num"
    if isinstance(x, dict): return "date" if "$d" in x else "obj"
    if x == "": return "empty"
    return "str"
def mask(s):
    s = re.sub(r"\d", "#", str(s))
    s = re.sub(r"[A-Z][A-Za-zÀ-ɏ.'-]+(,?\s+[A-Z][A-Za-zÀ-ɏ.'-]+)+", "<NAME>", s)
    return s[:160]
print("\n== Tasks ==")
v = post({"admin": "export", "key": k, "sheet": "Tasks"}).get("v", [])
if v:
    head = v[0]; print("header:", head); rows = v[1:]
    print("rows:", len(rows), "row lengths:", dict(collections.Counter(len(r) for r in rows)))
    for i, h in enumerate(head):
        print("  %-18s %s" % (h, dict(collections.Counter(kind(r[i] if i < len(r) else None) for r in rows))))
    H = {h: i for i, h in enumerate(head)}
    g = lambda r, n: r[H[n]] if n in H and H[n] < len(r) else None
    ids = [g(r, "ID") for r in rows]
    print("ID samples (masked shape):", [re.sub(r"[0-9A-F]", "x", str(x)) + ":" + kind(x) for x in ids[:5]])
    sids = set(str(x) for x in ids); tids = set(ids)
    par = [g(r, "PARENT ID") for r in rows if g(r, "PARENT ID") not in ("", None)]
    print("with PARENT ID:", len(par), "parent found (as text):", sum(1 for p in par if str(p) in sids), "parent found (exact):", sum(1 for p in par if p in tids))
    print("STATUS:", dict(collections.Counter(str(g(r, "STATUS")) for r in rows)))
    print("TEAM ROLE:", dict(collections.Counter(str(g(r, "TEAM ROLE")) for r in rows)))
    print("dup IDs:", len(ids) - len(set(str(x) for x in ids)))
print("\n== Error Log (not SLOW, last 40, masked) ==")
e = post({"admin": "export", "key": k, "sheet": "Error Log"}).get("v", [])
def ts(x): return x if not isinstance(x, dict) else "d" + str(x.get("$d"))
print("by fn/type (last 400):", dict(collections.Counter("%s/%s" % (r[1] if len(r) > 1 else "", r[3] if len(r) > 3 else "") for r in e[-400:])))
for r in [r for r in e[1:] if len(r) > 3 and r[3] != "SLOW"][-40:]:
    print(ts(r[0]), "|", r[1], "|", r[3], "|", mask(r[4] if len(r) > 4 else ""), "|", mask(r[6] if len(r) > 6 else "")[:200])
VOC = set("CORPS COMMANDER EXECUTIVE OFFICER EXO XO CXO CC CMO CIVIL MILITARY CIVIL-MILITARY OPERATIONS OPS NCO ADMIN ADMINISTRATIVE TACTICAL TRAINING STAFF INSTRUCTOR CHIEF ASSISTANT DEPUTY PERSONNEL INTELLIGENCE LOGISTICS EDUCATION DOCTRINE & AND OF FOR THE PLATOON COMPANY BATTALION LEADER SERGEANT SGT SERGEANT-MAJOR ADJUTANT INFORMATION PUBLIC AFFAIRS PIO PROVOST MARSHAL HEAD COMMANDANT S1 S2 S3 S4 S5 S6 S7 S-1 S-2 S-3 S-4 S-5 S-6 S-7 G1 G7 / ( ) - ,".split())
def pos_(s):
    import re as _r
    t = _r.findall(r"[A-Za-z0-9&\-]+|[/(),]", str(s).upper())
    return " ".join(x if x in VOC else "*" for x in t)
print("\n== Positions (PERSONNEL, by role) ==")
pv = post({"admin": "export", "key": k, "sheet": "PERSONNEL"}).get("v", [])
if pv:
    H = {h: j for j, h in enumerate(pv[0])}
    acc = post({"admin": "export", "key": k, "sheet": "Accounts"}).get("v", [])
    AA = {h: j for j, h in enumerate(acc[0])} if acc else {}
    ar = {str(r[AA["USERNAME"]]).upper(): (r[AA["ROLE"]], r[AA["APPROVED"]]) for r in acc[1:] if len(r) > AA["APPROVED"]}
    for r in pv[1:]:
        sn = str(r[H["STUDENT NUMBER"]]).upper() if len(r) > H["STUDENT NUMBER"] else ""
        a = ar.get(sn, ("NO ACCOUNT", ""))
        cl = next((x[AA["CLASS"]] for x in acc[1:] if str(x[AA["USERNAME"]]).upper() == sn), "")
        g = lambda n: (r[H[n]] if len(r) > H[n] else "")
        print("  role=%s class=%s approved=%s batt=%r company=%r platoon=%r unit2=%r position=%r" % (g("ROLE"), cl, a[1], g("BATTALION"), g("COMPANY"), g("PLATOON"), g("UNIT 2"), pos_(g("POSITION"))))
if "photos" in open("tools/inspect.txt").read():
    for _ in range(20):
        r = post({"admin": "photosToFiles", "key": k, "max": 100}); print("photos:", r)
        if "e" in r or not r.get("v", {}).get("left"): break
if "setup" in open("tools/inspect.txt").read():
    r = post({"admin": "setup", "key": k}); print("\nsetup:", "ok" if "v" in r else "error: " + str(r.get("e"))[:200])

TXT = open("tools/inspect.txt").read()
if "backups" in TXT:
    r = post({"admin": "backups", "key": k})
    print("\nbackups:"); [print(" ", x.get("id"), x.get("name"), x.get("size"), x.get("created")) for x in r.get("v", [])] if "v" in r else print(r)
RESTORE = {"Tasks": ["ID"], "Task Comments": ["ID"], "Notifications": ["ID"], "ATTENDANCE": ["STUDENT NUMBER"], "Officer Attendance": ["TD", "STUDENT NUMBER"],
           "Staff Attendance": ["TD", "USERNAME"], "Special Attendance": ["TD", "EVENT", "STUDENT NUMBER"], "Time In-Out": ["TD", "STUDENT NUMBER"],
           "APTITUDE LOG": ["TIMESTAMP", "STUDENT NUMBER", "CODE"], "Lecture Attendance": ["LECTURE ID", "STUDENT NUMBER"]}
import re as _re
m = _re.search(r"^restore(-dry)? (backup-[0-9a-z]+)", TXT, _re.M)
if m:
    r = post({"admin": "restoreNew", "key": k, "id": m.group(2), "sheets": RESTORE, "dry": bool(m.group(1))})
    print("\nrestore" + (m.group(1) or "") + ":")
    for n, x in (r.get("v") or {}).items(): print(" ", n, x)
    if "v" not in r: print(r)

if "units" in TXT:
    aer = post({"admin": "export", "key": k, "sheet": "AER"}).get("v") or []
    acc = post({"admin": "export", "key": k, "sheet": "Accounts"}).get("v") or []
    H = [str(x).strip() for x in aer[0]]; ix = lambda n: H.index(n)
    ah = [str(x).strip() for x in acc[0]] if acc else []
    has = set(str(r[0]).strip().upper() for r in acc[1:] if r) if acc else set()
    from collections import Counter
    co, pl, plg, hc, acct, st = Counter(), Counter(), Counter(), Counter(), Counter(), Counter()
    for r in aer[1:]:
        if not r or str(r[ix("ROLE")]).strip() != "CADET" or str(r[ix("DROP TYPE")]).strip(): continue
        b, c, p = [str(r[ix(n)]).strip() for n in ("BATTALION", "COMPANY", "PLATOON")]; g = str(r[ix("GENDER")]).strip().upper()
        co[(b, c)] += 1; pl[(b, c, p)] += 1; plg[(b, c, p, g)] += 1
        if str(r[ix("HARD COPY")]).strip() == "SUBMITTED" or str(r[ix("STATUS")]).strip() == "ACTIVE": hc[(b, c, p)] += 1
        if str(r[ix("STUDENT NUMBER")]).strip().upper() in has: acct[(b, c, p)] += 1
        st[str(r[ix("STATUS")]).strip()] += 1
    print("\nunits (active cadets, not dropped): statuses", dict(st))
    for key in sorted(co): print(" COMPANY", key, co[key], "OVER" if key[1] not in ("HQ", "COCC") and co[key] > 111 else "")
    for key in sorted(pl): print(" PLATOON", key, "all", pl[key], "| hardcopy/active", hc[key], "| with account", acct[key], "| F", plg[key + ("FEMALE",)], "M", plg[key + ("MALE",)], "OVER" if key[1] not in ("HQ", "COCC") and pl[key] > 37 else "")

if "tds" in TXT:
    print("\nTD Schedule:"); [print(" ", r[:3]) for r in (post({"admin": "export", "key": k, "sheet": "TD Schedule"}).get("v") or [])[:8]]

if "grades" in TXT:
    r = post({"admin": "grades", "key": k}); print("\ngrades:", r.get("v") if "v" in r else "ERROR\n" + "\n".join(mask(l) for l in str(r.get("e")).split("\n")[:10]))

if "att" in TXT.split():
    from collections import Counter
    a = post({"admin": "export", "key": k, "sheet": "ATTENDANCE"}).get("v") or []
    print("\nATTENDANCE header:", a[0][:9] if a else None)
    for j, h in enumerate(a[0] if a else []):
        if str(h).startswith("TD"):
            c = Counter(str(r[j]).strip() if j < len(r) else "" for r in a[1:])
            if sum(v for kk, v in c.items() if kk): print(" ", h, dict(c))
    for name, cols in (("Time In-Out", ("TD",)), ("Special Attendance", ("TD", "EVENT", "STATUS")), ("Scan Log", ())):
        v = post({"admin": "export", "key": k, "sheet": name}).get("v") or []
        if not v: continue
        H = [str(x).strip() for x in v[0]]; print(" ", name, "header", H[:8], "rows", len(v) - 1)
        if cols and all(c in H for c in cols): print("   by", cols, dict(Counter(tuple(mask(str(r[H.index(c)])) if c == "EVENT" else (str(r[H.index(c)].get("$d")) if isinstance(r[H.index(c)], dict) else str(r[H.index(c)])) for c in cols) for r in v[1:])))
        if name == "Scan Log": print("   last stamps:", [ (str(r[0].get("$d")) if isinstance(r[0], dict) else mask(r[0])) for r in v[-3:]])

if "orient" in TXT:
    from collections import Counter
    v = post({"admin": "export", "key": k, "sheet": "Special Attendance"}).get("v") or []
    H = [str(x).strip() for x in v[0]]; sn = [str(r[H.index("STUDENT NUMBER")]).strip().upper() for r in v[1:]]
    print("\norientation rows", len(sn), "distinct SN", len(set(sn)), "dup SNs", sum(1 for x, c in Counter(sn).items() if c > 1))
    print(" TD values", dict(Counter(str(r[0]) for r in v[1:])), "STATUS", dict(Counter(str(r[H.index("STATUS")]) for r in v[1:])))
    aer = post({"admin": "export", "key": k, "sheet": "AER"}).get("v") or []; A = [str(x).strip() for x in aer[0]]
    m = {str(r[A.index("STUDENT NUMBER")]).strip().upper(): r for r in aer[1:] if r}
    kinds = Counter()
    for x in set(sn):
        r = m.get(x)
        if not r: kinds["not in AER"] += 1; continue
        kinds[(str(r[A.index("ROLE")]), "dropped" if str(r[A.index("DROP TYPE")]).strip() else "", str(r[A.index("STATUS")]))] += 1
    print(" by role/drop/status:", dict(kinds))
    print(" Special Events tab:", len(post({"admin": "export", "key": k, "sheet": "Special Events"}).get("v") or []))

if "tz" in TXT.split():
    from collections import Counter
    import datetime as _dt
    for name in ("AER", "Voice", "Tasks", "Announcements", "Inquiries", "Holidays", "TD Schedule", "Accounts"):
        v = post({"admin": "export", "key": k, "sheet": name}).get("v") or []
        c = Counter()
        for r in v[1:]:
            for x in r:
                if isinstance(x, dict) and "$d" in x: c[_dt.datetime.utcfromtimestamp(x["$d"] / 1000).strftime("%H:%M")] += 1
        print("tz", name, c.most_common(6))

if "tz2" in TXT.split():
    from collections import Counter
    import datetime as _dt
    def ms(x):
        if isinstance(x, dict) and "$d" in x: return x["$d"], "D"
        try: return (_dt.datetime.strptime(str(x)[:16], "%Y-%m-%d %H:%M") - _dt.timedelta(hours=8)).replace(tzinfo=_dt.timezone.utc).timestamp() * 1000, "S"
        except Exception: return None, None
    for name in ("Notifications", "Messages", "Voice", "Inquiries", "Activity Log", "Email Log", "Scan Log", "Mail Queue"):
        v = post({"admin": "export", "key": k, "sheet": name}).get("v") or []
        H = [str(x) for x in v[0]] if v else []
        j = next((i for i, h in enumerate(H) if h in ("TIMESTAMP", "SENT", "ON", "WHEN", "DATE")), 1)
        kinds = Counter(ms(r[j])[1] for r in v[1:] if j < len(r))
        print("tz2", name, H[:3], "col", H[j] if j < len(H) else j, dict(kinds))
    N = post({"admin": "export", "key": k, "sheet": "Notifications"}).get("v") or []
    M = post({"admin": "export", "key": k, "sheet": "Messages"}).get("v") or []
    nt = sorted(t for t, _ in (ms(r[1]) for r in N[1:]) if t)
    import bisect
    d = Counter()
    for r in M[1:]:
        t, kd = ms(r[1])
        if not t: continue
        best = None
        for h in range(-16, 17):
            tt = t + h * 3600000; i = bisect.bisect_left(nt, tt - 60000)
            if i < len(nt) and abs(nt[i] - tt) <= 60000: best = h; break
        d[(kd, best)] += 1
    print("tz2 message->notification hour shift:", d.most_common(8))

if "tz3" in TXT.split():
    from collections import Counter
    import datetime as _dt
    def ms(x):
        if isinstance(x, dict) and "$d" in x: return x["$d"], "D"
        try: return (_dt.datetime.strptime(str(x)[:16], "%Y-%m-%d %H:%M") - _dt.timedelta(hours=8)).replace(tzinfo=_dt.timezone.utc).timestamp() * 1000, "S"
        except Exception: return None, None
    for name in ("Activity Log", "Messages", "Inquiries", "Voice", "Notifications"):
        v = post({"admin": "export", "key": k, "sheet": name}).get("v") or []
        j = 0 if name == "Activity Log" else 1
        seq = [ms(r[j]) if j < len(r) else (None, None) for r in v[1:]]
        hist = Counter()
        for i, (t, kd) in enumerate(seq):
            if kd != "D": continue
            pv = next((seq[q][0] for q in range(i - 1, -1, -1) if seq[q][1] == "S"), None)
            nx = next((seq[q][0] for q in range(i + 1, len(seq)) if seq[q][1] == "S"), None)
            ok = tuple(h for h in range(-14, 15) if (pv is None or t + h * 3600000 >= pv - 60000) and (nx is None or t + h * 3600000 <= nx + 60000))
            hist[ok if len(ok) < 6 else ("wide", len(ok))] += 1
        print("tz3", name, hist.most_common(6))

if "nf" in TXT.split():
    e = post({"admin": "export", "key": k, "sheet": "Error Log"}).get("v", [])
    print("\nerror log header", e[0] if e else None, "rows", len(e))
    for r in e[-400:]:
        t = " | ".join(str(x) for x in r[:4])
        if "SLOW" in t: continue
        print(" ", ts(r[0]), "|", " | ".join(mask(x)[:120] for x in r[1:4]))
if "mail" in TXT.split():
    from collections import Counter
    import datetime as _dt
    q = post({"admin": "export", "key": k, "sheet": "Mail Queue"}).get("v") or []
    print("\nmail queue status counts:", dict(Counter(str(r[3]) for r in q[1:])))
    e = post({"admin": "export", "key": k, "sheet": "Email Log"}).get("v") or []
    H = [str(x) for x in e[0]] if e else []
    j = next((i for i, h in enumerate(H) if "STATUS" in h.upper()), None)
    def day(x):
        if isinstance(x, dict): return _dt.datetime.utcfromtimestamp(x["$d"] / 1000 + 8 * 3600).strftime("%Y-%m-%d")
        return str(x)[:10]
    print(" email log status by day (last 3 days):", dict(Counter((day(r[0]), str(r[j]) if j is not None else "?") for r in e[1:] if day(r[0]) >= "2026-12-11")))

if "mail2" in TXT.split():
    from collections import Counter
    import datetime as _dt
    e = post({"admin": "export", "key": k, "sheet": "Email Log"}).get("v") or []
    H = [str(x).upper() for x in e[0]]; j = next(i for i, h in enumerate(H) if "STATUS" in h); nt = next((i for i, h in enumerate(H) if "NOTE" in h or "ERROR" in h or "DETAIL" in h), None)
    def when(x):
        if isinstance(x, dict): return _dt.datetime.utcfromtimestamp(x["$d"] / 1000 + 8 * 3600).strftime("%Y-%m-%d %H")
        return str(x)[:13]
    print("\nemail log columns:", H)
    print(" today by hour/status:", sorted(Counter((when(r[0]), str(r[j])) for r in e[1:] if when(r[0]) >= "2026-12-13").items()))
    if nt is not None: print(" failed reasons today:", dict(Counter(mask(r[nt])[:90] for r in e[1:] if when(r[0]) >= "2026-12-13" and str(r[j]) == "FAILED")))

if "mailtest" in TXT.split():
    r = post({"admin": "mailtest", "key": k}); print("\nmailtest:", r)

TZS = {"Voice": ["TIMESTAMP", "REVIEWED ON", "REPLY ON", "SEEN ON"], "Inquiries": ["TIMESTAMP", "LAST UPDATE", "ENDORSED ON"], "Messages": ["TIMESTAMP"]}
if "tzfix" in TXT.split():
    print("\ntzfix dry:", json.dumps(post({"admin": "shiftDates", "key": k, "sheets": TZS, "hours": 0, "dry": True}).get("v")))
for w in TXT.split():
    if w.startswith("tzfix-go"):  # tzfix-go=-15
        h = int(w.split("=")[1]); print("\ntzfix apply", h, ":", json.dumps(post({"admin": "shiftDates", "key": k, "sheets": TZS, "hours": h}).get("v")))

if "tzcmp" in TXT.split():  # date-typed time vs a later text time on the same row (hours; positive = the date is AFTER the later event = wrong)
    import datetime as _dt
    def t(x):
        if isinstance(x, dict) and "$d" in x: return x["$d"] / 3600000.0
        try: return ((_dt.datetime.strptime(str(x)[:16], "%Y-%m-%d %H:%M") - _dt.timedelta(hours=8)).replace(tzinfo=_dt.timezone.utc).timestamp()) / 3600.0
        except Exception: return None
    for name, a, bs in (("Voice", "TIMESTAMP", ("REVIEWED ON", "REPLY ON")), ("Inquiries", "TIMESTAMP", ("LAST UPDATE",)), ("Messages", "TIMESTAMP", ())):
        v = post({"admin": "export", "key": k, "sheet": name}).get("v") or []; H = [str(h) for h in v[0]] if v else []
        for i, r in enumerate(v[1:]):
            x = r[H.index(a)]
            if not (isinstance(x, dict) and "$d" in x): continue
            out = [(b, round(t(x) - t(r[H.index(b)]), 1)) for b in bs if t(r[H.index(b)]) is not None]
            nb = [round(t(x) - t(v[j][H.index(a)]), 1) for j in (i, i + 2) if 0 < j < len(v) and t(v[j][H.index(a)]) is not None]
            print("tzcmp", name, "row", i + 1, "vs same row:", out, "vs rows before/after:", nb, "hour-of-day(Manila):", int((t(x) + 8) % 24))

if "attcheck" in open("tools/inspect.txt").read().split():  # attendance vs time-in/out consistency (counts only, no names / numbers)
    import collections as _c, re as _re
    def _ex(n): return post({"admin": "export", "key": k, "sheet": n}).get("v") or []
    def _n(x): return str(x).strip().upper().replace("-", "")
    A, IO, AE, SL = _ex("ATTENDANCE"), _ex("Time In-Out"), _ex("AER"), _ex("Scan Log")
    print("\n== attcheck ==")
    print("ATTENDANCE header:", A[0] if A else None)
    print("Time In-Out header:", IO[0] if IO else None)
    print("ATTENDANCE SN kinds:", dict(_c.Counter(kind(r[0]) for r in A[1:])))
    HA = {h: i for i, h in enumerate(AE[0])} if AE else {}
    print("AER SN kinds:", dict(_c.Counter(kind(r[HA["STUDENT NUMBER"]]) for r in AE[1:])))
    act = {}; 
    for r in AE[1:]:
        if r[HA["ROLE"]] == "CADET": act[_n(r[HA["STUDENT NUMBER"]])] = (str(r[HA["STATUS"]]), str(r[HA.get("DROP TYPE", 0)]) if "DROP TYPE" in HA else "", r[HA["COMPANY"]], r[HA["PLATOON"]], r[HA["STUDENT NUMBER"]])
    cnt = _c.Counter(_n(r[0]) for r in A[1:] if str(r[0]).strip())
    print("ATTENDANCE duplicate SNs (normalized):", sum(1 for x in cnt.values() if x > 1), "exact-string dups:", sum(1 for x in _c.Counter(str(r[0]) for r in A[1:]).values() if x > 1))
    rows = {}
    for r in A[1:]: rows.setdefault(_n(r[0]), []).append(r)
    print("ATTENDANCE rows not in AER cadets:", sum(1 for s in rows if s not in act))
    print("ATTENDANCE unit differs from AER (company/platoon):", sum(1 for s, rr in rows.items() if s in act and any((str(r[3]), str(r[4])) != (str(act[s][2]), str(act[s][3])) for r in rr)))
    print("ATTENDANCE SN exact text differs from AER text:", sum(1 for s, rr in rows.items() if s in act and any(str(r[0]) != str(act[s][4]) for r in rr)))
    for td in range(1, 16):
        q = [r for r in IO[1:] if str(r[0]).strip() and int(float(r[0])) == td] if IO else []
        if not q: continue
        res = _c.Counter()
        for r in q:
            s = _n(r[1]); rr = rows.get(s, []); codes = [str(x[4 + td]) if len(x) > 4 + td else "" for x in rr]
            tin = str(r[3]); tk = "MANUAL" if tin == "MANUAL" else ("time" if _re.match(r"^\d{1,2}:\d{2}", tin) else kind(r[3]) + ":" + _re.sub(r"[A-Za-z0-9]", "x", tin)[:8])
            by = str(r[4]); bk = "slash(officer)" if "/" in by else ("empty" if not by else "other")
            st = act.get(s, ("NOT IN AER", ""))[0]
            res[(tk, bk, "rows=%d" % len(rr), "codes=" + ",".join(c or "blank" for c in codes), st[:20])] += 1
        print("TD", td, "time-in/out rows:", len(q))
        for kk, v in sorted(res.items(), key=lambda x: -x[1]): print("   ", v, kk)
    pat = _c.Counter(_re.sub(r"\d", "#", str(r[4]))[:30] for r in SL[1:]) if SL else {}
    print("Scan Log result patterns:", dict(pat.most_common(25)))
if "pend" in TXT:   # pending requirements reminder / TD 4 auto drop: dates and counts only
    print("\n== pend ==")
    td = post({"admin": "export", "key": k, "sheet": "TD Schedule"}).get("v") or []
    for r in td[:6]: print("  TD row:", [ts(x) if isinstance(x, dict) else x for x in r[:3]])
    a = post({"admin": "export", "key": k, "sheet": "AER"}).get("v") or []
    acc = post({"admin": "export", "key": k, "sheet": "Accounts"}).get("v") or []
    accs = set(str(r[0]).strip().upper() for r in acc[1:] if r)
    if a:
        H = {h: j for j, h in enumerate(a[0])}; g = lambda r, n: str(r[H[n]]) if n in H and H[n] < len(r) else ""
        cad = [r for r in a[1:] if g(r, "ROLE") == "CADET"]
        reg = [r for r in cad if g(r, "STUDENT NUMBER").strip().upper() in accs]
        pend = [r for r in reg if not g(r, "DROP TYPE") and g(r, "STATUS") not in ("ACTIVE", "NOT REGISTERED ONLINE") and "HOLD" not in g(r, "STATUS")]
        print("  registered cadets:", len(reg), "| pending (not active, not dropped):", len(pend), "| pending with NO hard copy (would be dropped on TD 4):", sum(1 for r in pend if g(r, "HARD COPY") != "SUBMITTED"))
        print("  DROP TYPE counts:", dict(collections.Counter(g(r, "DROP TYPE") for r in cad if g(r, "DROP TYPE"))))
        print("  DROPPED BY AUTO + UNOFFICIALLY DROPPED:", sum(1 for r in cad if g(r, "DROP TYPE") == "UNOFFICIALLY DROPPED"))
    pr = post({"admin": "export", "key": k, "sheet": "Pending Reminders"}).get("v") or []
    print("  Pending Reminders rows:", max(0, len(pr) - 1))
