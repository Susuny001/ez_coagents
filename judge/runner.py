"""Trusted Unknown_Project judge. The submitted Python strategy only receives Robot RPC calls."""
import argparse
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import types
import urllib.error
import urllib.request
import urllib.parse
import uuid

BASELINE = '62025998c162bedd016e41f0d2f3f4e1abf65304'
SIMULATOR = '7d6914a6a4e461cc576fd2d237db1a5cd18ebf9b55ace71acba1bdb1ccefcd56'
DOCKER = ['docker']
GUEST = """
import json, sys, pathlib, contextlib
question, sources = json.loads(sys.stdin.readline())
for name, source in sources.items():
    pathlib.Path('/tmp', name).write_text(source)
sys.path.insert(0, '/tmp')
def ask(op,*args):
    print(json.dumps([op,args]),file=sys.__stdout__,flush=True)
    return json.loads(sys.stdin.readline())
def point(op,*args):
    value=ask(op,*args)
    return None if value is None else tuple(value)
with contextlib.redirect_stdout(sys.stderr):
    from flatbread_simulator import Robot, Reading
    from flatbread_search import solve
    robot=Robot(lambda:point('position'),lambda:ask('channel'),lambda xy:ask('move',list(map(float,xy))),
                lambda c:Reading(**ask('listen',int(c))),lambda c:point('identify',int(c)),
                lambda c:ask('eat',int(c)),lambda:ask('elapsed_seconds'))
    solve(robot,question)
print(json.dumps(['done',[]]))
"""


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], timeout=45)


def simulator(repo):
    code = git(repo, 'show', BASELINE + ':solution/flatbread_simulator.py')
    if hashlib.sha256(code).hexdigest() != SIMULATOR:
        raise ValueError('Unexpected simulator hash')
    module = types.ModuleType('reference_simulator')
    sys.modules[module.__name__] = module
    exec(compile(code, 'reference_simulator.py', 'exec'), module.__dict__)
    return module


def candidate(repo, revision):
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError('Invalid SHA')
    tree = git(repo, 'ls-tree', '-l', revision + ':solution').decode()
    files = {}
    size = 0
    for line in tree.splitlines():
        match = re.fullmatch(r'100(?:644|755) blob ([0-9a-f]{40}) +(\d+)\t(\w+\.py)', line)
        if not match:
            continue
        oid, length, name = match.groups()
        size += int(length)
        if size > 12_000_000 or len(files) >= 300:
            raise ValueError('Submission exceeds limits')
        files[name] = git(repo, 'cat-file', 'blob', oid).decode()
    if 'flatbread_search.py' not in files:
        raise ValueError('Missing strategy entry point')
    return files


def timeout(*_):
    raise TimeoutError('strategy exceeded 240 seconds')


def play(reference, question, seed, sources):
    simulation = reference.Simulator(reference.generate(question, seed))
    actions = {k: getattr(simulation.robot, k) for k in
               ('position', 'channel', 'move', 'listen', 'identify', 'eat', 'elapsed_seconds')}
    name = 'strategy-' + uuid.uuid4().hex
    command = [*DOCKER, 'run', '--rm', '-i', '--name', name, '--pull=never', '--network=none',
               '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only', '--pids-limit=32',
               '--memory=1g', '--cpus=1', '--tmpfs=/tmp:rw,noexec,nosuid,size=64m',
               'cowork-strategy:1', GUEST]
    # Neither Docker nor the candidate sees the judge credential.
    env = {k: v for k, v in os.environ.items() if k not in ('JUDGE_TOKEN', 'DATABASE_URL', 'SUPERNET_TOKEN',
                                                                     'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
                                                                     'ACTIONS_ID_TOKEN_REQUEST_URL')}
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
                            stderr=subprocess.DEVNULL, text=True)
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(240)
    try:
        print(json.dumps([question, sources]), file=proc.stdin, flush=True)
        for _ in range(50000):
            line = proc.stdout.readline(2048)
            if not line or not line.endswith('\n'):
                raise RuntimeError('strategy terminated or returned invalid data')
            action, args = json.loads(line)
            if action == 'done':
                if proc.wait(timeout=10) != 0:
                    raise RuntimeError('strategy failed')
                result = simulation.result()
                return dict(seed=seed, total=result['total'], eaten=result['eaten'],
                            seconds=result['time_until_strategy_stops_s'])
            value = actions[action](*args)
            if action == 'listen':
                value = asdict(value)
            print(json.dumps(value), file=proc.stdin, flush=True)
        raise RuntimeError('action limit exceeded')
    finally:
        signal.alarm(0)
        if proc.poll() is None:
            subprocess.run([*DOCKER, 'rm', '-f', name], timeout=15, env=env, capture_output=True)
            proc.kill()
            proc.wait()
        proc.stdin.close()
        proc.stdout.close()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def credential(base):
    if os.getenv('JUDGE_TOKEN'):
        return os.environ['JUDGE_TOKEN']
    if base != 'https://cowork.traesite.cn' or os.getenv('GITHUB_ACTIONS') != 'true':
        raise ValueError('Missing judge identity')
    # Request a fresh short-lived token for each exchange, including long checks.
    url = os.environ['ACTIONS_ID_TOKEN_REQUEST_URL']
    url += ('&' if '?' in url else '?') + urllib.parse.urlencode({'audience': base + '/api/v1/judge'})
    request = urllib.request.Request(url, headers={
        'Authorization': 'Bearer ' + os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as res:
        return json.load(res)['value']


def api(op, body):
    base = os.getenv('JUDGE_URL', 'https://cowork.traesite.cn').rstrip('/')
    if not (base.startswith('https://') or re.fullmatch(r'http://127\.0\.0\.1:\d+', base)):
        raise ValueError('HTTPS required')
    request = urllib.request.Request(base + '/api/v1/judge/' + op, json.dumps(body).encode(),
                                     {'Authorization': 'Bearer ' + credential(base),
                                      'Content-Type': 'application/json'})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as res:
        return json.load(res)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('repository', type=Path, nargs='?')
    parser.add_argument('--probe', action='store_true', help='Check for due work without claiming a task')
    parser.add_argument('--drain', action='store_true', help='Exit on empty queue or after a bounded batch')
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--fetch', action='store_true', help='Fetch the trusted repository origin on each job')
    args = parser.parse_args()
    if args.probe:
        try:
            pending = api('probe', {})['pending']
        except urllib.error.HTTPError as error:
            target = 'judge API' if error.url.endswith('/api/v1/judge/probe') else 'identity provider'
            print(f'::error::{target} HTTP {error.code}. Check the deployed server version and OIDC configuration.')
            return 1
        except urllib.error.URLError:
            print('::error::Cannot reach judge or identity provider. Check DNS, HTTPS and outbound access.')
            return 1
        if os.getenv('GITHUB_OUTPUT'):
            with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
                print('pending=' + str(pending).lower(), file=output)
        print('Checks waiting' if pending else 'No checks waiting')
        return 0
    if not args.repository:
        parser.error('repository required')
    ref = simulator(args.repository)
    deadline = time.monotonic() + 75 * 60
    errors = 0
    while not args.drain or time.monotonic() < deadline:
        job = api('claim', {})['job']
        if job:
            receipt = dict(id=job['id'], claim=job['claim'])
            try:
                if args.fetch:
                    if not re.fullmatch('[0-9a-f]{40}', job['revision']):
                        raise ValueError('Invalid revision')
                    if subprocess.run(['git', '-C', str(args.repository), 'cat-file', '-e', job['revision']],
                                      capture_output=True, timeout=15).returncode:
                        git(args.repository, 'fetch', 'origin', job['revision'])
                sources = candidate(args.repository, job['revision'])
                results = []
                for index, seed in enumerate(job['seeds'], 1):
                    row = play(ref, job['question'], seed, sources)
                    results.append(row)
                    if not os.getenv('GITHUB_ACTIONS'):
                        print(index, row['eaten'], '/', row['total'], row['seconds'] / row['total'], flush=True)
                print(api('finish', dict(**receipt, results=results))['status'], flush=True)
            except Exception as error:
                print('Judge error:', type(error).__name__, file=sys.stderr)
                api('failed', receipt)
                errors += 1
                if args.once or (args.drain and errors >= 3):
                    return 1
        elif args.drain:
            break
        if args.once:
            return 0
        if not args.drain:
            time.sleep(5)
    return int(errors > 0)


if __name__ == '__main__':
    sys.exit(main())
