"""Build 28 original exercises, DEMO13–40. Compare Python oracles with C++17 in go-judge."""
from bisect import bisect_left
from collections import Counter
from itertools import accumulate
import json
import math
from pathlib import Path
import random
import zipfile
from sandbox_run import run

here = Path(__file__).resolve().parent
rng = random.Random(1218)
bank = zipfile.ZipFile(here/'extension.zip', 'w', zipfile.ZIP_DEFLATED)
number = 12
checked = 0


def add(title, level, tags, desc, fmt, out, samples, cpp):
    global number, checked
    number += 1
    pid = f'DEMO{number:02}'
    code = '#include <bits/stdc++.h>\nusing namespace std;using ll=long long;\nint main(){ios::sync_with_stdio(false);cin.tie(nullptr);\n' + cpp + '\n}\n'
    cases = [(str(a).rstrip()+'\n', str(b).rstrip()+'\n') for a,b in samples]
    assert len(set(a for a,b in cases)) == len(cases)
    results = run(code, [a for a,b in cases])
    for i, ((a,b), got) in enumerate(zip(cases, results, strict=True),1):
        assert b.split() == got.split(), (title, i, b[:100], got[:100])
        bank.writestr(f'{pid}/testdata/{i}.in',a)
        bank.writestr(f'{pid}/testdata/{i}.out',b)
    meta = dict(pid=pid, title=title, tag=tags.split(), difficulty=level, hidden=True)
    bank.writestr(pid+'/problem.yaml', json.dumps(meta, ensure_ascii=False))
    bank.writestr(pid+'/testdata/config.yaml','time: 2s\nmemory: 256m\n')
    md = f'## 题目描述\n\n{desc}\n\n## 输入格式\n\n{fmt}\n\n## 输出格式\n\n{out}\n\n## 样例\n\n'
    md += '\x60\x60\x60input1\n' + cases[0][0] + '\x60\x60\x60\n\n\x60\x60\x60output1\n' + cases[0][1] + '\x60\x60\x60\n\n## 来源\n\nGOOD-OJ 原创练习\n'
    bank.writestr(pid+'/problem.md',md)
    checked += len(cases)
    print(pid,title,len(cases),'OK',flush=True)


def row(a):
    return ' '.join(map(str,a))


def scalar(title, level, tags, desc, fmt, out, values, solve, cpp):
    add(title,level,tags,desc,fmt,out,[(x,solve(x)) for x in values],'ll n;cin>>n;'+cpp)


scalar('考场排座',1,'整数运算 模拟','每排有 8 个座位。按顺序坐满一排再开下一排，安排 n 人至少需要几排？',
       '一个整数 n，0 ≤ n ≤ 10^12。','输出最少排数。',[19,0,1,7,8,9,16,10**12],lambda n:(n+7)//8,'cout<<(n+7)/8;')
scalar('分秒换算',1,'整数运算 模拟','将非负总秒数拆成完整的小时、分钟和剩余秒数。小时数不按天折算。',
       '一个整数 n，0 ≤ n ≤ 10^10。','按顺序输出三个整数，以空格分隔，分钟和秒数均小于 60。',
       [3671,0,59,60,3599,3600,86400,10**10],lambda n:row((n//3600,n//60%60,n%60)),'cout<<n/3600<<" "<<n/60%60<<" "<<n%60;')
scalar('闰年校对',1,'分支 数学','年份能被 400 整除，或能被 4 整除但不能被 100 整除时是闰年。判断给定年份。',
       '一个整数年份 n，1 ≤ n ≤ 9999。','闰年输出 YES，平年输出 NO。',
       [2024,1,4,100,400,1900,2000,9999],lambda n:'YES' if n%400==0 or n%4==0 and n%100 else 'NO',
       'cout<<((n%400==0||(n%4==0&&n%100))?"YES":"NO");')
scalar('十进制校验和',2,'循环 数学','求 n 的十进制表示中所有数字的和。','一个整数 n，0 ≤ n ≤ 10^18。','输出数字和。',
       [1305,0,9,10,1002003,10**18-1,10**18],lambda n:sum(map(int,str(n))),'int s=0;while(n){s+=n%10;n/=10;}cout<<s;')
scalar('分组因子',2,'数学 枚举','将 n 人分成若干等大的非空小组。统计可选的小组人数有多少种，允许只有一个小组。',
       '一个整数 n，1 ≤ n ≤ 10^9。','输出不同人数的数量。',[12,1,2,36,97,10000,999983,10**9],
       lambda n:sum(1 if x*x==n else 2 for x in range(1,math.isqrt(n)+1) if n%x==0),
       'int ans=0;for(ll i=1;i*i<=n;i++)if(n%i==0)ans+=1+(i*i<n);cout<<ans;')

arr_fmt='第一行一个整数 n（1 ≤ n ≤ 100000）。第二行 n 个整数，每个数均在 −10^9 至 10^9 之间。'
arrays=[[2,-3,2,5,0,1],[0],[-8],[-3,-2,-7],[-1,0,1],[7]*6,[10**9,-10**9,10**9],
        [rng.randint(-30,30) for _ in range(211)],[10**9]*100000]
prefix='int n;cin>>n;vector<ll>a(n);for(auto &x:a)cin>>x;'


def array(title, level, tags, desc, out, solve, cpp, cases=arrays, fmt=arr_fmt):
    add(title,level,tags,desc,fmt,out,[(str(len(a))+'\n'+row(a),solve(a)) for a in cases],prefix+cpp)


array('温度极差',2,'数组 枚举','给定一组温度，求最高温度与最低温度的差。','输出极差。',lambda a:max(a)-min(a),
      'cout<<*max_element(a.begin(),a.end())-*min_element(a.begin(),a.end());')
def above(a):
    total=sum(a)
    return sum(x*len(a)>total for x in a)


array('高于平均值',2,'数组 数学','统计严格大于全体算术平均数的元素个数。','输出个数。',above,
      'll s=accumulate(a.begin(),a.end(),0LL);int c=0;for(ll x:a)c+=x*n>s;cout<<c;')

# 20–28
def pair_task(title,desc,solve,cpp):
    values=[(18,24),(1,1),(7,13),(12,12),(1,10**9),(999999937,10**9),(2**28,2**29)]
    add(title,3,'数学 数论',desc,'一行两个整数 a 和 b，均在 1 至 10^9 之间。','输出一个整数。',
        [(row(v),solve(*v)) for v in values],'ll a,b;cin>>a>>b;'+cpp)


pair_task('正方形铺砖','用尺寸相同的正方形砖恰好铺满长 a、宽 b 的矩形。边长为正整数，砖边平行于矩形边，不允许切割。求最大边长。',
          math.gcd,'cout<<gcd(a,b);')
pair_task('站台重逢','两班车从时刻 0 同时发车，此后分别每隔 a 分钟和 b 分钟发车。求下次同时发车的时刻，单位为分钟。',
          math.lcm,'cout<<a/gcd(a,b)*b;')
array('最常见读数',3,'哈希表 数组','找出出现次数最多的读数。次数相同时选数值最小的。','输出选中的读数。',
      lambda a:min((-v,k) for k,v in Counter(a).items())[1],
      'map<ll,int>c;for(auto x:a)c[x]++;int m=0;ll ans=0;for(auto [x,v]:c)if(v>m)m=v,ans=x;cout<<ans;')
array('下中位数',3,'数组 排序','从小到大排列后取第 (n+1)/2 个元素，除法向下取整，位置从 1 开始。','输出该元素。',
      lambda a:sorted(a)[(len(a)-1)//2],'sort(a.begin(),a.end());cout<<a[(n-1)/2];')


def longest_rise(a):
    starts=[0]+[i for i in range(1,len(a)) if a[i]<=a[i-1]]+[len(a)]
    return max(y-x for x,y in zip(starts,starts[1:]))


array('连续升温',3,'数组 模拟','找出最长的严格递增连续区间。单独一天也算一个区间。','输出最长区间的元素个数。',
      longest_rise,'int m=1,t=1;for(int i=1;i<n;i++){t=a[i]>a[i-1]?t+1:1;m=max(m,t);}cout<<m;',
      arrays+[list(range(100000))])
strings=['abacaba','a','aa','ba','abcde','abbaa','zzzzzz','a'*100000,'abcd'*25000,'a'*49999+'bc'+'a'*49999]
fmt='一行长度为 1 至 100000 的字符串，仅含小写英文字母。'


def string_task(title,level,desc,out,solve,cpp,tags='字符串',values=strings,description=fmt):
    add(title,level,tags,desc,description,out,[(s,solve(s)) for s in values],'string s;cin>>s;'+cpp)


string_task('镜面对称',3,'判断字符串从左往右与从右往左读是否完全相同。','相同输出 YES，否则输出 NO。',
            lambda s:'YES' if s==s[::-1] else 'NO','string t=s;reverse(t.begin(),t.end());cout<<(t==s?"YES":"NO");')
string_task('首个唯一字符',4,'找出字符串中从左到右第一个仅出现一次的字符。','输出它从 1 开始的位置，不存在时输出 0。',
            lambda s:min([s.index(k)+1 for k,v in Counter(s).items() if v==1] or [0]),
            'int c[256]={};for(char x:s)c[(int)x]++;for(int i=0;i<s.size();i++)if(c[(int)s[i]]==1){cout<<i+1;return 0;}cout<<0;')
string_task('压缩后的长度',4,'把每一段相同的连续字符编码为一个字符及其十进制次数。即使只出现一次也写 1。例如 aaab 编为 a3b1。','输出编码后的字符总数。',
            lambda s:sum(1+len(str(len(list(g)))) for _,g in __import__('itertools').groupby(s)),
            'int ans=0;for(int i=0,j;i<s.size();i=j){j=i+1;while(j<s.size()&&s[j]==s[i])j++;ans+=1+to_string(j-i).size();}cout<<ans;',
            values=strings+['a'*9+'b'*10+'c'*100])
scalar('素数核对',4,'数学 枚举','判断 n 是否恰好有两个正因数。','一个整数 n，0 ≤ n ≤ 10^10。','是输出 YES，否则输出 NO。',
       [17,0,1,2,4,49,999983,99991**2,10**10],
       lambda n:'YES' if n>=2 and all(n%i for i in range(2,math.isqrt(n)+1)) else 'NO',
       'bool p=n>=2;for(ll i=2;i*i<=n;i++)if(n%i==0)p=false;cout<<(p?"YES":"NO");')

# 29–37
def max_segment(a):
    best,low=a[0],0
    for x in accumulate(a):
        best=max(best,x-low)
        low=min(low,x)
    return best


array('最佳收益区间',5,'动态规划 数组','必须选择至少一天，连续若干天的收益之和最大能是多少？收益可以为负数。','输出最大收益之和。',
      max_segment,'ll best=a[0],s=0;for(auto x:a){s=max(x,s+x);best=max(best,s);}cout<<best;')
array('净变化为零',5,'前缀和 哈希表','统计元素之和恰好为 0 的非空连续区间数，不同端点视为不同区间。','输出区间总数。',
      lambda a:sum(v*(v-1)//2 for v in Counter(accumulate(a,initial=0)).values()),
      'map<ll,ll> c;c[0]=1;ll ans=0,s=0;for(auto x:a){s+=x;ans+=c[s]++;}cout<<ans;',arrays+[[0]*100000])
array('最少调整量',5,'排序 贪心','一次操作可让某个元素加 1 或减 1。使所有元素相等的最少操作次数是多少？','输出最少次数。',
      lambda a:sum(abs(x-mid) for mid in [sorted(a)[len(a)//2]] for x in a),
      'sort(a.begin(),a.end());ll ans=0;for(int i=0;i<n/2;i++)ans+=a[n-1-i]-a[i];cout<<ans;')


def independent(a):
    dp=[0,0]
    for x in a:
        dp.append(max(dp[-1],dp[-2]+x))
    return dp[-1]


array('错峰取样',5,'动态规划 数组','给定每个站点的价值，相邻站点不能同时选择，允许一个也不选。求最大价值和。','输出最大值。',
      independent,'ll f=0,g=0;for(auto x:a){ll t=f;f=max(f,g);g=t+x;}cout<<max(f,g);')


def window(a):
    seen=set()
    left=best=0
    for i,x in enumerate(a):
        while x in seen:
            seen.remove(a[left])
            left+=1
        seen.add(x)
        best=max(best,i-left+1)
    return best


array('无重复记录段',6,'双指针 哈希表','找出内部没有重复元素的最长连续区间。','输出区间最大长度。',
      window,'map<ll,int>last;int l=0,m=0;for(int i=0;i<n;i++){l=max(l,last[a[i]]);m=max(m,i-l+1);last[a[i]]=i+1;}cout<<m;',
      arrays+[list(range(100000))])
string_task('括号栈深度',5,'每个右括号都与最近的未配对左括号配对。合法串必须全部配对成功。','不合法输出 -1，否则输出最多同时未配对的左括号数量。',
            lambda s:(lambda d:max(d) if min(d)>=0 and d[-1]==0 else -1)(list(accumulate(1 if x=='(' else -1 for x in s))),
            """int d=0,m=0;for(char x:s){d+=x=='('?1:-1;if(d<0){cout<<-1;return 0;}m=max(m,d);}cout<<(d?-1:m);""",
            '栈 字符串',['(())()','(',')','()','())(','((())','()'*50000,'('*50000+')'*50000],
            '一行长度为 1 至 100000 的字符串，仅含左圆括号和右圆括号。')
scalar('首个累计达标日',5,'二分 数学','第 i 天生产 i 件产品，从第 1 天开始。求累计产量首次达到或超过 n 的天数。',
       '一个整数 n，1 ≤ n ≤ 10^18。','输出所需天数。',[11,1,2,3,4,10,15,499999999500000000,10**18],
       lambda n:1+(math.isqrt(8*n-7)-1)//2,
       'll l=1,r=2000000000;while(l<r){ll m=(l+r)/2;if(m*(m+1)/2>=n)r=m;else l=m+1;}cout<<l;')


def lis(a):
    stack=[]
    for x in a:
        i=bisect_left(stack,x)
        stack[i:i+1]=[x]
    return len(stack)


array('递增采样序列',7,'二分 动态规划','允许删除任意个元素并保持剩余元素相对顺序，求能获得的最长严格递增序列长度。','输出最大长度。',
      lis,'vector<ll>v;for(auto x:a){auto i=lower_bound(v.begin(),v.end(),x);if(i==v.end())v.push_back(x);else *i=x;}cout<<v.size();',
      arrays+[list(range(100000))])

# 37–40
def grid_count(grid):
    seen=set()
    count=0
    for r,line in enumerate(grid):
        for c,x in enumerate(line):
            if x=='#' or (r,c) in seen:
                continue
            count+=1
            pending=[(r,c)]
            while pending:
                i,j=pending.pop()
                if (i,j) in seen or not (0<=i<len(grid) and 0<=j<len(line)) or grid[i][j]=='#':
                    continue
                seen.add((i,j))
                pending.extend([(i+1,j),(i-1,j),(i,j+1),(i,j-1)])
    return count


grids=[['..#','##.','...'],['#'],['.'],['.#','#.'],['....#....#..'],['.'*500]*500,
       [''.join(rng.choices('.#',k=250)) for _ in range(300)]]
add('展区连通块',6,'搜索 图论','在长方形地图中，点号表示通道，井号表示障碍。通道格可沿上下左右移动，不能穿过障碍。统计通道格形成的连通块数量。',
    '第一行行数 n、列数 m，各在 1 至 500 之间。随后 n 行，每行 m 个字符，仅含 . 和 #。','输出连通块数量。',
    [(row((len(g),len(g[0])))+'\n'+'\n'.join(g),grid_count(g)) for g in grids],
    """int n,m;cin>>n>>m;vector<string>g(n);for(auto &s:g)cin>>s;int ans=0;
    for(int r=0;r<n;r++)for(int c=0;c<m;c++)if(g[r][c]=='.'){
      ans++;queue<pair<int,int>>q;q.push({r,c});g[r][c]='#';
      while(q.size()){auto [i,j]=q.front();q.pop();int d[]={1,0,-1,0,1};
        for(int k=0;k<4;k++){int x=i+d[k],y=j+d[k+1];
          if(x>=0&&x<n&&y>=0&&y<m&&g[x][y]=='.'){q.push({x,y});g[x][y]='#';}}}}
    cout<<ans;""")


def inversions(a):
    if len(a)<2:
        return 0
    l,r=a[:len(a)//2],a[len(a)//2:]
    ordered = sorted(r)
    return inversions(l)+inversions(r)+sum(bisect_left(ordered,x) for x in l)


array('逆序告警',8,'树状数组 归并排序','统计下标满足 i < j 且第 i 项严格大于第 j 项的数对数量。','输出逆序对数量。',
      inversions,"""auto b=a;sort(b.begin(),b.end());vector<int>c(n+1);ll ans=0;
      for(int i=n-1;i>=0;i--){int k=lower_bound(b.begin(),b.end(),a[i])-b.begin()+1;
        for(int j=k-1;j;j-=j&-j)ans+=c[j];for(int j=k;j<=n;j+=j&-j)c[j]++;}cout<<ans;""",
      arrays+[list(range(100000,0,-1))])


def rectangle(a):
    # For the large constant and ascending cases use their closed forms.
    if len(set(a))==1:
        return a[0]*len(a)
    if a==sorted(a):
        return max((len(a)-i)*x for i,x in enumerate(a))
    return max((j-i)*min(a[i:j]) for i in range(len(a)) for j in range(i+1,len(a)+1))


array('连续展台面积',8,'单调栈 数组','相邻展台宽度均为 1，高度依次给定。选择非空连续的展台，面积等于该段长度乘以该段最小高度。求最大面积。',
      '输出最大面积。',rectangle,"""vector<int>st;ll best=0;a.push_back(0);
      for(int i=0;i<=n;i++){while(st.size()&&a[st.back()]>=a[i]){
        ll h=a[st.back()];st.pop_back();int l=st.empty()?0:st.back()+1;best=max(best,h*(i-l));}st.push_back(i);}cout<<best;""",
      [[2,1,5,6,2,3],[0],[9],[3,3,1,3],[1,0,1],[rng.randrange(100) for _ in range(200)],
       [10**9]*100000,list(range(100000))],arr_fmt.replace('−10^9','0'))


def projects(items):
    from bisect import bisect_right
    ends=[-1]
    dp=[0]
    for start,end,price in sorted(items,key=lambda job:job[1]):
        dp.append(max(dp[-1],price+dp[bisect_right(ends,start)-1]))
        ends.append(end)
    return dp[-1]


jobs=[[(1,3,4),(2,5,7),(3,5,5)],[(0,1,1)],[(1,5,3),(1,5,7),(1,5,4)],
      [(0,1,5),(1,2,6),(0,2,11)],[(0,10**9,10**9),(0,1,10**9),(1,2,1)],
      [(x,x+rng.randint(1,500),rng.randint(1,10**6)) for x in rng.choices(range(10000),k=3000)],
      [(i,i+1,10**9) for i in range(100000)]]
add('机房预约收益',9,'动态规划 二分 贪心','机房同时最多承接一项预约。第 i 项从 s 开始，到 e 结束，收益为 v。上一项结束时刻允许下一项立即开始。求可获得的最大总收益。',
    '第一行 n（1 至 100000）。随后 n 行各三个整数 s e v，满足 0 ≤ s < e ≤ 10^9，1 ≤ v ≤ 10^9。','输出最大总收益。',
    [(str(len(g))+'\n'+'\n'.join(map(row,g)),projects(g)) for g in jobs],
    """int n;cin>>n;vector<array<ll,3>>a(n);for(auto &p:a)cin>>p[0]>>p[1]>>p[2];
    sort(a.begin(),a.end());vector<ll>dp(n+1);
    for(int i=n-1;i>=0;i--){int j=lower_bound(a.begin(),a.end(),array<ll,3>{a[i][1],0,0})-a.begin();
        dp[i]=max(dp[i+1],a[i][2]+dp[j]);}cout<<dp[0];""")
assert number==40
bank.close()
with zipfile.ZipFile(here/'good-oj-40.zip','w',zipfile.ZIP_DEFLATED) as all_tasks:
    for file in ('good-oj-demo.zip','extension.zip'):
        with zipfile.ZipFile(here/file) as part:
            for name in part.namelist():
                all_tasks.writestr(name,part.read(name))
print('Verified',checked,'new cases')
