"""Build a Hydro import zip from Library Checker and four original problems.
Usage: python3 build.py /path/to/library-checker-problems.zip
Only runs reference programs inside the local go-judge service.
"""
import json
import random
import sys
from sandbox_run import run
import zipfile
from pathlib import Path

here = Path(__file__).resolve().parent
src = zipfile.ZipFile(sys.argv[1])
rev = '3fa0e478c1440b8cf2c0c119a49c3bca70b1cfb8'
if src.comment.decode() != rev:
    raise ValueError('Expected library-checker-problems commit ' + rev)
rnd = random.Random(2027)


def upstream(name):
    return src.read(next(p for p in src.namelist() if p.endswith('/' + name))).decode()


def lines(*rows):
    return ''.join((' '.join(map(str, r)) if isinstance(r, (list, tuple)) else str(r))+'\n' for r in rows)


bank = zipfile.ZipFile(here/'good-oj-demo.zip', 'w', zipfile.ZIP_DEFLATED)
bank.writestr('LICENSE', upstream('LICENSE'))
count = 0


def add(name, title, difficulty, tags, body, fmt, output, cases, answer, code=None):
    global count
    count += 1
    pid = f'DEMO{count:02}'
    credit = 'GOOD-OJ 原创练习'
    if code is None:
        code = upstream(name+'/sol/correct.cpp')
        cases.insert(0, upstream(name+'/gen/example_00.in'))
        credit = (f'改编自 [Library Checker · {name}](https://judge.yosupo.jp/problem/{name})，'
                  f'[源项目](https://github.com/yosupo06/library-checker-problems/tree/{rev})，'
                  'Apache-2.0。中文重写，调整规模，补充测试数据。')
    else:
        code = '#include <bits/stdc++.h>\nusing namespace std; int main(){'+code+'}\n'
    answers = run(code, cases)
    if answers[0].split() != answer.split():
        raise ValueError((name, answers[0], answer))
    md = f'''## 题目描述

{body}

## 输入格式

{fmt}

## 输出格式

{output}

## 样例

```input1
{cases[0].strip()}
```

```output1
{answers[0].strip()}
```

## 来源

{credit}
'''
    meta = dict(pid=pid, title=title, tag=tags.split(), difficulty=difficulty, hidden=True)
    bank.writestr(pid+'/problem.yaml', json.dumps(meta, ensure_ascii=False))
    bank.writestr(pid+'/problem.md', md)
    bank.writestr(pid+'/testdata/config.yaml', 'time: 2s\nmemory: 256m\n')
    for i, data in enumerate(cases, 1):
        bank.writestr(f'{pid}/testdata/{i}.in', data)
        bank.writestr(f'{pid}/testdata/{i}.out', answers[i-1])
    print(pid, title, len(cases), 'OK', flush=True)


add('many_aplusb','批量整数求和',1,'输入输出 循环','依次计算每对非负整数的和。',
    '第一行 T（1 至 10000），接下来 T 行每行两个不超过 10^18 的非负整数。','每行一个和。',
    ['1\n0 0\n','2\n2147483647 1\n0 1\n', lines(10000,*[(i,10**18-i) for i in range(10000)])],
    '3 33 2000000000000000000')
add('factorial','阶乘计算',2,'数学 循环','求 n 的阶乘，0 的阶乘定义为 1。','一个整数 n，0 ≤ n ≤ 20。','输出一个整数。',
    [lines(x) for x in (5,0,1,12,13,20)],'120','long long f=1,n; cin>>n; while(n>1) f*=n--; cout<<f;')
add('digit','数位统计',2,'字符串 循环','统计一串数字中偶数字符出现的次数，0 也是偶数。','一行长度 1 至 10000 的数字串，可能带前导零。','输出次数。',
    [lines(s) for s in ('00134','0','13579','2222','9876543210'*1000)],'3',
    'string s;cin>>s;int c=0;for(char a:s)c+=(a-48)%2==0;cout<<c;')
add('sort','成绩去重',3,'数组 排序','将成绩从小到大排列，并去掉重复值。','第一行人数 n（1 至 10000）。第二行 n 个 0 至 100 的整数成绩。','一行输出不同成绩，以空格分隔。',
    [lines(len(a),a) for a in ([99,2,2,100],[0],[100]*4,[100,1,0], [i%101 for i in range(10000)])],'2 99 100',
    'int n,x;cin>>n;set<int>s;while(n--){cin>>x;s.insert(x);}for(auto i:s)cout<<i<<" ";')
add('associative_array','键值查询',4,'哈希表 模拟','维护一张初始为空的表。操作 0 k v 将键 k 的值设为 v。操作 1 k 查询键 k 的值，未设置时返回 0。',
    '第一行操作数 Q（1 至 10000），随后 Q 行各一个操作。k 和 v 均为 0 至 10^18 的整数。','每次查询输出一行。',
    ['1\n1 0\n','4\n0 1 5\n0 1 0\n1 1\n1 2\n','2\n0 1000000000000000000 1000000000000000000\n1 1000000000000000000\n',
     lines(10000,*[(0,i,i+1) for i in range(5000)],*[(1,i) for i in range(5000)])],'2 0 2 3 1')
add('stairs','台阶方案',4,'动态规划 递推','从第 0 级出发，每次走 1 或 2 级。问恰好到第 n 级的不同走法数。步长顺序不同算不同走法。',
    '一行整数 n（1 至 100000）。','输出走法数对 1000000007 取模的结果。',
    [lines(i) for i in (4,1,2,45,99,100000)],'5','int n,a=1,b=1;cin>>n;while(n--){int t=(a+b)%1000000007;a=b;b=t;}cout<<a;')
for name,title,d,tags,cmd,ans in [
    ('static_range_sum','多次区间求和',5,'数组 前缀和','和','100 111 11100 1000 11111'),
    ('staticrmq','区间最小值',6,'数组 区间查询','最小值','2 2 1 1 10 1 1 1 1 100'),
    ('point_add_range_sum','动态区间求和',8,'数组 树状数组','和','15 7 25 6')]:
    dynamic = name.startswith('point')
    cases=[]
    for n,q in [(1,2),(5,9),(300,300),(20000,20000)]:
        ops=[]
        for i in range(q):
            l=rnd.randrange(n)
            r=rnd.randint(l+1,n)
            ops.append(((0,l,10**9) if i%3==1 else (1,l,r)) if dynamic else (l,r))
        cases.append(lines([n,q],[rnd.randint(0,10**9) for _ in range(n)],*ops))
    add(name,title,d,tags,('操作 0 p x 将下标 p 的元素增加 x（0 ≤ p < N，0 ≤ x ≤ 10^9）。操作 1 l r' if dynamic else '每次操作给出 l r，')+
        '求数组从下标 l 到 r−1 的所有元素的'+cmd+'。下标从 0 开始，0 ≤ l < r ≤ N。',
        '第一行 N Q，均为 1 至 20000 的整数。第二行 N 个 0 至 10^9 的整数。之后 Q 行各一个操作。',
        '每次查询输出一行。',cases,ans)
add('unionfind','网络连通性',6,'并查集 图论','N 个站点最初互不连通，编号 0 至 N−1。操作 0 u v 建立双向连接，操作 1 u v 查询两个站点能否直接或间接到达。',
    '首行 N Q，均为 1 至 20000 的整数，接下来 Q 行各一个操作。u 和 v 是合法站点编号。','每次查询输出一行，连通为 1，否则为 0。站点与自身连通。',
    ['1 1\n1 0 0\n','3 4\n0 0 1\n0 0 1\n1 1 2\n1 1 0\n',lines([20000,20000],*[(0,i,i+1) for i in range(19999)],(1,0,19999))],'0 1 0 1')
for name,title,tags,body,out,ans in [
    ('zalgorithm','前缀与后缀的匹配','字符串 Z算法','对于每个从 0 开始的位置 i，求原串与从 i 开始的后缀的最长公共前缀长度。','一行输出各位置的答案，以空格分隔。','7 0 0 0 0 0 1'),
    ('number_of_substrings','不同子串计数','字符串 后缀数组','求一个字符串中不同非空连续子串的个数。相同内容只计一次。','一行输出不同子串的个数。','21')]:
    add(name,title,9,tags,body,'一行长度为 1 至 20000 的小写英文字母串。',out,
        [lines(s) for s in ('a','aaaa','ababa','abcde','a'*20000,''.join(rnd.choices('abcdef',k=20000)))],ans)
bank.close()

# Single-task non-Hydro example for the web converter.
with zipfile.ZipFile(here/'good-oj-demo.zip') as source, zipfile.ZipFile(here/'external.zip', 'w', zipfile.ZIP_DEFLATED) as external:
    external.writestr('statement.txt', source.read('DEMO02/problem.md'))
    for i in range(1, 7):
        external.writestr(f'data/{i}.in', source.read(f'DEMO02/testdata/{i}.in'))
        external.writestr(f'data/{i}.ans', source.read(f'DEMO02/testdata/{i}.out'))
