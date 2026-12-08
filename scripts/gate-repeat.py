#!/usr/bin/env python3
"""The gate's repeat test: borderline entries, each sent RUNS times through the real gate.

Opt-in (it calls JEV, Haiku and maybe Opus through the v4 service, about 20 x RUNS writes):

    GATE_REPEAT=1 python3 scripts/gate-repeat.py \
        --helper ~/projects/aimyear/aimyear-v2/.claude/worktrees/app-v4/scripts/demo_accounts.py \
        [--runs 10] [--base https://api.aimyear.com] [--out /tmp/gate-repeat.json]

Every run is its own throwaway account (named gaterepNN, made with the helper's sign-up and
deleted at the end through POST /account/delete), so no run sees another's entries and the
gate's per-account decision cache (src/v4/gate/cache.ts) never answers: each answer is a fresh
gate decision. Each account gets the same aim and path; each entry is added with add_entry and,
when saved, deleted again, so the next entry is judged against the same context. No real
person's data is read or written.

Stable means all RUNS answers the same: the result (done / needs_changes / refused) and, when
saved, toward_aim and hard. The helper keeps the throwaway accounts' passwords in
~/.config/aimyear/demo_accounts.json while the run lasts; deleting removes them again.
"""
import argparse
import importlib.util
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

AIM = {'title': '10 paying clients for my booking service', 'metric': 'paying clients', 'baseline': 0, 'target': 10, 'deadline': '2027-06-30'}
PATH = {'stages': [{'title': 'First 3 paying clients', 'metric': 'paying clients', 'target': 3, 'steps': [
    {'title': 'Send the price list to 10 past clients'}, {'title': 'Ask 3 salons for a 15-minute call'}]}]}

# Borderline on purpose: rule entry.concrete says any ONE of who, what was made, how many, or
# what came back is enough, and "nothing came back yet" is a valid outcome.
ENTRIES = [
    'Built the booking page and a price list; what came back: nothing yet, nobody saw it',
    'Built the booking page and a price list',
    'Sent the price list to 4 past clients; no replies yet',
    'Called Marta about the pilot',
    'Worked on the booking page',
    'Wrote 3 Instagram posts about the new prices, not published yet',
    'Did outreach for an hour',
    'Published the price list on my site; nobody has seen it yet',
    "Researched competitors' prices",
    'Made a list of 20 salons to contact',
    'Followed up with the two clients from last week; nothing back',
    'Fixed bugs on the booking page',
    'Prepared the pitch deck for the salon owners',
    'Talked to a friend about the idea; she liked it',
    'Posted in the local Facebook group about the booking service; 0 comments',
    'Updated the website',
    'Emailed the gym owner about a partnership',
    'Thought about pricing tiers',
    'Recorded a 1-minute video of the booking flow',
    'Sent 10 DMs to past clients, 1 said maybe next month',
]


def load_helper(path):
    spec = importlib.util.spec_from_file_location('demo_accounts', os.path.expanduser(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Account:
    def __init__(self, helper, name, base):
        self.h, self.name, self.base = helper, name, base
        self.token, self.at = None, 0.0

    def bearer(self):
        if not self.token or time.time() - self.at > 45 * 60:
            tok, why = self.h.sign_in(self.name)
            if not tok:
                raise RuntimeError(f'{self.name}: sign-in failed ({why})')
            self.token, self.at = tok, time.time()
        return self.token

    def call(self, tool, args):
        body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': tool, 'arguments': args}}).encode()
        req = urllib.request.Request(f'{self.base}/mcp', data=body, method='POST', headers={
            'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Authorization': f'Bearer {self.bearer()}'})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                raw = r.read().decode()
        except urllib.error.HTTPError as e:
            return {'result': f'http_{e.code}'}
        data = [l[5:] for l in raw.splitlines() if l.startswith('data:')]
        msg = json.loads(data[-1] if data else raw)
        text = ''.join(c.get('text', '') for c in (msg.get('result') or {}).get('content', []) if c.get('type') == 'text')
        try:
            return json.loads(text.split('\n')[0])
        except ValueError:
            return {'result': 'unparsed', 'raw': text[:200]}


def outcome(r):
    res = r.get('result')
    if res in ('done', 'done_with_changes'):
        e = r.get('entry') or {}
        return f"saved toward={e.get('toward_aim')} hard={e.get('hard')}"
    if res == 'needs_changes':
        return 'needs_changes'
    if res == 'refused':
        return f"refused:{r.get('code') or 'reviewer'}"
    return str(res)


def run_account(acc, lock, log):
    setup = {}
    setup['settings'] = acc.call('set_settings', {'timezone': 'Europe/Madrid'}).get('result')
    setup['aim'] = acc.call('set_aim', AIM).get('result')
    if setup['aim'] not in ('done', 'done_with_changes'):
        return setup, {}
    setup['path'] = acc.call('set_path', PATH).get('result')
    out = {}
    for what in ENTRIES:
        r = acc.call('add_entry', {'what': what})
        out[what] = {'outcome': outcome(r), 'level': (r.get('reviewed_by') or {}).get('level'), 'problem': [q.get('problem') for q in r.get('requests', [])][:1], 'rationale': (r.get('entry') or {}).get('rationale')}
        if r.get('entry', {}).get('id'):
            acc.call('delete_entry', {'id': r['entry']['id']})
        with lock:
            log(f'{acc.name}: {out[what]["outcome"]:<34} {what[:60]}')
    return setup, out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--helper', required=True, help='path to demo_accounts.py (used read-only)')
    ap.add_argument('--runs', type=int, default=10)
    ap.add_argument('--base', default=os.environ.get('AIMYEAR_V4', 'https://api.aimyear.com'))
    ap.add_argument('--out', default=None)
    a = ap.parse_args()
    if os.environ.get('GATE_REPEAT') != '1':
        sys.exit('Opt-in: this sends about %d writes through the real gate (models). Set GATE_REPEAT=1.' % (len(ENTRIES) * a.runs))
    os.environ['AIMYEAR_V4'] = a.base.rstrip('/')
    helper = load_helper(a.helper)
    helper.BASE = a.base.rstrip('/')
    names = [f'gaterep{i:02d}' for i in range(1, a.runs + 1)]
    taken = set(helper.load()) & set(names)
    if taken:
        sys.exit(f'Names already in the helper\'s file, not touching them: {sorted(taken)}')
    lock = threading.Lock()
    results = {}
    try:
        helper.create(names)
        accounts = [Account(helper, n, a.base.rstrip('/')) for n in names]
        with ThreadPoolExecutor(max_workers=len(accounts)) as ex:
            futs = {acc.name: ex.submit(run_account, acc, lock, print) for acc in accounts}
            for name, f in futs.items():
                try:
                    results[name] = f.result()
                except Exception as e:  # one account failing does not stop the others
                    results[name] = ({'error': str(e)[:200]}, {})
    finally:
        helper.delete(names)
    print('\nSetup per account:')
    for name, (setup, _) in results.items():
        print(f'  {name}: {setup}')
    print('\nPer entry (stable = all runs the same):')
    report, stable = [], 0
    for what in ENTRIES:
        got = [out[what]['outcome'] for _, out in results.values() if what in out]
        c = Counter(got)
        same = len(c) == 1 and len(got) == a.runs
        stable += same
        report.append({'what': what, 'runs': len(got), 'stable': same, 'outcomes': dict(c),
                       'levels': dict(Counter(out[what]['level'] for _, out in results.values() if what in out)),
                       'problems': sorted({p for _, out in results.values() if what in out for p in out[what]['problem'] if p})})
        print(f"  {'STABLE  ' if same else 'UNSTABLE'} {dict(c)}  {what}")
    print(f'\n{stable} of {len(ENTRIES)} entries stable over {a.runs} runs.')
    if a.out:
        with open(a.out, 'w') as f:
            json.dump({'base': a.base, 'runs': a.runs, 'stable': stable, 'entries': report, 'setup': {k: v[0] for k, v in results.items()}}, f, indent=1, ensure_ascii=False)
        print(f'Written: {a.out}')


if __name__ == '__main__':
    main()
