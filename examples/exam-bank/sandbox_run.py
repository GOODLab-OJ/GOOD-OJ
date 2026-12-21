import json
import urllib.request

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def run(code, cases):
    files = {'main.cpp': {'content': code}}
    for i, data in enumerate(cases):
        files[f'{i}.in'] = {'content': data}
    cmd = 'g++ -O2 -std=c++17 main.cpp -o check && ' + ' && '.join(
        f'./check < {i}.in > {i}.out' for i in range(len(cases)))
    task = dict(args=['/bin/sh', '-c', cmd], env=['PATH=/usr/bin:/bin'],
                files=[{'content': ''}, {'name': 'stdout', 'max': 4096}, {'name': 'stderr', 'max': 4096}],
                cpuLimit=12000000000, clockLimit=20000000000, memoryLimit=536870912,
                procLimit=32, copyIn=files, copyOut=[f'{i}.out' for i in range(len(cases))])
    req = urllib.request.Request('http://127.0.0.1:5050/run', json.dumps({'cmd': [task]}).encode(),
                                 {'Content-Type': 'application/json'})
    result = json.load(opener.open(req, timeout=30))[0]
    if result['status'] != 'Accepted':
        raise RuntimeError(str(result)[:500])
    return [result['files'][f'{i}.out'].rstrip() + '\n' for i in range(len(cases))]
